// Static policy guard for the things dependency scanners cannot see: the
// Tauri content-security policy and capabilities, injection sinks in the
// renderer, the Rust `unsafe` surface, workflow permissions and the updater
// key. Dependency advisories stay with `npm audit` and `cargo deny`; leaked
// credentials are covered by `npm run security:secrets`.
//
//   node scripts/security-audit.mjs [--root=<dir>] [--json]
//
// Every check fails closed: a new capability namespace, a new file using
// `unsafe`, or a new CSP directive has to be reviewed and added here
// deliberately rather than slipping in unnoticed.
import {execFileSync} from 'node:child_process'
import {isIPv4} from 'node:net'
import {existsSync, readFileSync, readdirSync} from 'node:fs'
import {join, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {validateIconThemeDocument} from '../packages/plugin-sdk/theme.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

// Permission namespaces the app is allowed to expose to a WebView. Anything
// else (shell, fs, http, process, opener, ...) has no reason to reach page
// JavaScript and must be a deliberate addition, not an accident.
export const ALLOWED_PERMISSION_PREFIXES = ['core:', 'dialog:', 'notification:', 'store:', 'android-player:', 'ios-player:', 'ohos-player:']

const ALLOWED_APP_PERMISSIONS = new Set(['song-recognition:allow-recognition-cache-get', 'song-recognition:allow-recognition-cache-put', 'song-recognition:allow-recognition-user-artists', 'song-recognition:allow-recognition-uploader-affinities', 'song-recognition:allow-music-lexicon-recognize'])

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', 'ipc.localhost'])
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.jsx']
const SINKS = [
  [/dangerouslySetInnerHTML/, 'dangerouslySetInnerHTML'],
  [/\b(?:innerHTML|outerHTML)\s*=/, 'an HTML string assignment'],
  [/\binsertAdjacentHTML\s*\(/, 'insertAdjacentHTML'],
  [/\beval\s*\(/, 'eval()'],
  [/\bnew\s+Function\s*\(/, 'new Function()']
]

const issue = (check, message) => ({check, message})

/** Files under `directory` whose name ends with one of `extensions`. */
export function sourceFiles(directory, extensions = SOURCE_EXTENSIONS) {
  if (!existsSync(directory)) return []
  const found = []
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      found.push(...sourceFiles(path, extensions))
    } else if (extensions.some(extension => entry.name.endsWith(extension))) {
      found.push(path)
    }
  }
  return found
}

/** Drop comments so prose about a sink is not reported as one. */
function codeLines(text) {
  return (
    text
      // Keep the newlines of a block comment so later line numbers stay correct.
      .replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ''))
      .split(/\r?\n/)
      .map((line, index) => ({line, number: index + 1}))
      .filter(({line}) => {
        const trimmed = line.trim()
        return trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('*')
      })
  )
}

export function cspIssues(csp) {
  if (typeof csp !== 'string' || !csp.trim()) return ['the CSP is missing']
  const directives = new Map()
  for (const part of csp.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/)
    if (name) directives.set(name, values)
  }
  const found = []
  if (/\bunsafe-eval\b/.test(csp)) found.push('the CSP allows unsafe-eval')
  const defaultSrc = directives.get('default-src') ?? []
  if (!defaultSrc.includes("'self'")) found.push("default-src does not include 'self'")
  if (defaultSrc.includes('*')) found.push('default-src allows every origin')
  for (const name of ['script-src', 'object-src', 'frame-src', 'connect-src']) {
    if (directives.get(name)?.includes('*')) found.push(`${name} allows every origin`)
  }
  for (const value of directives.get('script-src') ?? []) {
    if (value === 'http:' || value === 'https:') found.push(`script-src allows ${value} scripts`)
  }
  return found
}

export function capabilityIssues(capability, label = 'capability') {
  const found = []
  if (!capability.identifier || typeof capability.identifier !== 'string') {
    found.push(`${label}: identifier is missing`)
  }
  if (!capability.description || typeof capability.description !== 'string') {
    found.push(`${label}: description is missing`)
  }
  if (capability.remote) found.push(`${label}: grants IPC to remote content`)
  if (!Array.isArray(capability.windows) || !capability.windows.length) {
    found.push(`${label}: windows is empty`)
  }
  if (!Array.isArray(capability.permissions) || !capability.permissions.length) {
    found.push(`${label}: permissions is empty`)
  }
  for (const permission of capability.permissions ?? []) {
    if (typeof permission !== 'string' || permission === '*' || permission.endsWith(':*')) {
      found.push(`${label}: wildcard permission ${JSON.stringify(permission)}`)
      continue
    }
    const prefix = `${permission.split(':')[0]}:`
    if (!ALLOWED_PERMISSION_PREFIXES.includes(prefix) && !ALLOWED_APP_PERMISSIONS.has(permission)) {
      found.push(`${label}: permission ${permission} is in an unreviewed namespace ${prefix}`)
    }
  }
  return found
}

export function sourceIssues(file, text) {
  const found = []
  for (const {line, number} of codeLines(text)) {
    for (const [pattern, what] of SINKS) {
      if (pattern.test(line)) found.push(`${file}:${number}: ${what}`)
    }
    for (const match of line.matchAll(/\bhttp:\/\/([^\s"'`)<]+)/g)) {
      const host = match[1].split(/[/:]/)[0]
      if (!LOCAL_HOSTS.has(host) && !LOCAL_HOSTS.has(host.toLowerCase())) {
        found.push(`${file}:${number}: plain-HTTP origin ${host}`)
      }
    }
  }
  return found
}

export function workflowIssues(file, text) {
  const found = []
  if (/\bpull_request_target\s*:/.test(text)) {
    found.push(`${file}: uses pull_request_target`)
  }
  if (!/^permissions\s*:/m.test(text)) {
    found.push(`${file}: no top-level permissions block`)
  }
  if (text.split(/\r?\n/).some(line => line.trim() === 'permissions: write-all')) {
    found.push(`${file}: grants write-all permissions`)
  }
  return found
}

const UNSAFE = /\bunsafe\s*(?:\{|extern\b|fn\b|impl\b)|#\[unsafe\s*\(/

/** Files that contain a real `unsafe` construct. */
export function unsafeFiles(directory) {
  return sourceFiles(directory, ['.rs'])
    .filter(file => codeLines(readFileSync(file, 'utf8')).some(({line}) => UNSAFE.test(line)))
    .map(file => relative(directory, file).split('\\').join('/'))
}

export function unsafeIssues(files, allowlist) {
  const found = []
  for (const file of files) {
    if (!Object.hasOwn(allowlist, file)) {
      found.push(`${file}: uses unsafe without an entry in src-tauri/unsafe-allowlist.json`)
    }
  }
  for (const file of Object.keys(allowlist)) {
    if (!files.includes(file)) {
      found.push(`${file}: allowlist entry is stale (no unsafe construct remains)`)
    }
  }
  return found
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function walk(directory, match) {
  return readdirSync(directory, {withFileTypes: true})
    .filter(entry => entry.isFile() && match(entry.name))
    .map(entry => join(directory, entry.name))
}

const ipv4Candidate = '([0-9]{1,3}\\.){3}[0-9]{1,3}'
const dottedQuad = /(?<![\d.])\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?!\d|\.\d)/gu
const browserVersion = /\b(?:Chrome|Chromium|ArkWeb|WebKit|WKWebView|HarmonyOS)[ /]+$/iu
const versionLabel = /\bversion(?:\s*[:=]|)$/iu
// These tests pass bare version strings to WebView APIs without a version label.
const bareVersionFixtures = new Map([
  ['src-tauri/src/infrastructure/plugins/tests.rs', new Set([[7, 0, 0, 105].join('.')])],
  ['src-tauri/src/infrastructure/plugins/webview.rs', new Set([[74, 0, 1, 0].join('.'), [144, 0, 5, 0].join('.')])]
])

function localOrExample(address) {
  const [first, second, third] = address.split('.').map(Number)
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254) ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 192 && second === 0 && third === 2) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113)
  )
}

function isVectorThemeResource(file, text) {
  if (!/^plugins\/desktop\/[^/]+\/(?:themes|icons)\/.+\.json$/u.test(file)) return false
  try {
    validateIconThemeDocument(JSON.parse(text), Buffer.byteLength(text))
    return true
  } catch {
    return false
  }
}

export function publicIpv4Issues(file, text) {
  // Adjacent fractional SVG coordinates can form a dotted quad. Valid vector theme files contain no network fields.
  if (isVectorThemeResource(file, text)) return []
  const findings = []
  for (const [index, line] of text.split('\n').entries()) {
    for (const match of line.matchAll(dottedQuad)) {
      const [address] = match
      if (!isIPv4(address) || localOrExample(address)) continue
      const before = line.slice(0, match.index)
      const after = line.slice(match.index + address.length)
      const endpoint = /(?:@|:\/\/)$/u.test(before) || /^[:/]/u.test(after)
      const fixture = before.endsWith('"') && /^(?:"| beta")/u.test(after) && bareVersionFixtures.get(file)?.has(address)
      const label = before.replace(/["'`]$/u, '').trimEnd()
      if (!endpoint && (browserVersion.test(before) || versionLabel.test(label) || /\bv$/iu.test(before) || fixture)) continue
      findings.push(`${file}:${index + 1}: hardcoded public IPv4 address; use private deployment settings or a documentation address`)
      break
    }
  }
  return findings
}

function trackedIpv4Candidates(root) {
  try {
    return execFileSync('git', ['grep', '-IlzE', ipv4Candidate, '--'], {cwd: root, encoding: 'utf8'}).split('\0').filter(Boolean)
  } catch (error) {
    if (error.status === 1) return []
    throw new Error('Unable to scan tracked files for public IPv4 addresses')
  }
}

export function audit(root = ROOT) {
  const issues = []
  const checks = []
  const pass = (check, detail) => checks.push({check, ok: true, detail})
  const fail = (check, items) => {
    checks.push({check, ok: false, detail: `${items.length} issue(s)`})
    issues.push(...items.map(message => issue(check, message)))
  }

  // Tauri: CSP, capabilities and the updater key.
  const tauriDir = join(root, 'src-tauri')
  const configs = walk(tauriDir, name => /^tauri(?:\.[a-z-]+|)\.conf\.json$/.test(name))
  const cspFiles = configs.filter(file => readJson(file).app?.security?.csp !== undefined)
  const cspProblems = cspFiles.flatMap(file => cspIssues(readJson(file).app.security.csp).map(message => `${relative(root, file)}: ${message}`))
  if (cspProblems.length) fail('tauri CSP', cspProblems)
  else pass('tauri CSP', `${cspFiles.length} configuration(s)`)

  const capabilityDir = join(tauriDir, 'capabilities')
  const capabilityFiles = walk(capabilityDir, name => name.endsWith('.json'))
  const capabilityProblems = capabilityFiles.flatMap(file => capabilityIssues(readJson(file), relative(root, file)))
  if (capabilityProblems.length) fail('tauri capabilities', capabilityProblems)
  else pass('tauri capabilities', `${capabilityFiles.length} capability file(s)`)

  const baseConfig = readJson(join(tauriDir, 'tauri.conf.json'))
  const pubkey = baseConfig.plugins?.updater?.pubkey
  const keyFile = join(tauriDir, 'update-public-key.txt')
  const keyProblems = []
  if (typeof pubkey !== 'string' || !pubkey.trim()) keyProblems.push('plugins.updater.pubkey is missing')
  if (!existsSync(keyFile)) keyProblems.push('update-public-key.txt is missing')
  else if (pubkey?.trim() !== readFileSync(keyFile, 'utf8').trim()) keyProblems.push('plugins.updater.pubkey differs from update-public-key.txt')
  if (keyProblems.length) fail('updater key', keyProblems)
  else pass('updater key', 'pinned in config and key file')

  // Renderer: injection sinks and plain-HTTP origins.
  const srcDir = join(root, 'src')
  const rendererProblems = sourceFiles(srcDir).flatMap(file => sourceIssues(relative(root, file).split('\\').join('/'), readFileSync(file, 'utf8')))
  if (rendererProblems.length) fail('renderer sinks', rendererProblems)
  else pass('renderer sinks', `${sourceFiles(srcDir).length} file(s)`)

  // Rust: every file touching unsafe must be a reviewed FFI boundary.
  const allowlistFile = join(tauriDir, 'unsafe-allowlist.json')
  if (!existsSync(allowlistFile)) {
    fail('rust unsafe', ['src-tauri/unsafe-allowlist.json is missing'])
  } else {
    const allowlist = readJson(allowlistFile)
    const used = unsafeFiles(join(tauriDir, 'src'))
    const unsafeProblems = unsafeIssues(used, allowlist)
    if (unsafeProblems.length) fail('rust unsafe', unsafeProblems)
    else pass('rust unsafe', `${used.length} allowlisted file(s)`)
  }

  // Workflows: least privilege and no pull_request_target.
  const workflowDir = join(root, '.github', 'workflows')
  const workflowProblems = walk(workflowDir, name => /\.ya?ml$/.test(name)).flatMap(file => workflowIssues(relative(root, file).split('\\').join('/'), readFileSync(file, 'utf8')))
  if (workflowProblems.length) fail('workflows', workflowProblems)
  else pass('workflows', `${walk(workflowDir, name => /\.ya?ml$/.test(name)).length} workflow(s)`)

  // Android: the WebView must not silently fall back to cleartext http.
  const androidProblems = []
  for (const file of configs) {
    const config = readJson(file)
    if (!config.bundle?.android) continue
    for (const window of config.app?.windows ?? []) {
      if (window.useHttpsScheme !== true) androidProblems.push(`${relative(root, file)}: window ${window.label} does not set useHttpsScheme`)
    }
  }
  if (androidProblems.length) fail('android https scheme', androidProblems)
  else pass('android https scheme', 'all Android WebViews')

  const addressProblems = trackedIpv4Candidates(root).flatMap(file => publicIpv4Issues(file, readFileSync(join(root, file), 'utf8')))
  if (addressProblems.length) fail('public IPv4 literals', addressProblems)
  else pass('public IPv4 literals', 'tracked text files')

  return {checks, issues}
}

function print(result) {
  const width = Math.max(...result.checks.map(item => item.check.length))
  for (const check of result.checks) {
    console.log(`${check.ok ? 'PASS' : 'FAIL'}  ${check.check.padEnd(width)}  ${check.detail}`)
  }
  for (const item of result.issues) console.log(`  - [${item.check}] ${item.message}`)
  const failed = result.checks.filter(item => !item.ok).length
  console.log(`\n${result.checks.length - failed}/${result.checks.length} checks passed`)
  return failed ? 1 : 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const rootArg = args.find(arg => arg.startsWith('--root='))?.slice('--root='.length)
  const result = audit(rootArg ? resolve(rootArg) : ROOT)
  if (args.includes('--json')) {
    console.log(JSON.stringify(result, null, 2))
    process.exitCode = result.issues.length ? 1 : 0
  } else {
    process.exitCode = print(result)
  }
}
