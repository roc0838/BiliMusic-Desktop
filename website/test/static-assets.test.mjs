import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash, randomInt} from 'node:crypto'
import {request} from 'node:http'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {dirname, resolve} from 'node:path'
import {mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'

const siteDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function startTestServer(port, env = {}) {
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: siteDir,
    env: {...process.env, PORT: String(port), HOST: '127.0.0.1', PUBLIC_ORIGIN: `http://127.0.0.1:${port}`, DATABASE_URL: '', ...env},
    stdio: ['ignore', 'pipe', 'pipe']
  })
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`)
      if (res.ok) return proc
    } catch {
      /* Server may not be listening yet; retry. */
    }
    await delay(100)
  }
  proc.kill()
  throw new Error('Test server failed to start')
}

test('music lexicon serves only the two published assets with SHA-256 validators', async () => {
  const port = randomInt(33880, 34080)
  const proc = await startTestServer(port)
  const base = `http://127.0.0.1:${port}/music-lexicon`
  try {
    const manifest = JSON.parse(await readFile(resolve(siteDir, 'public/music-lexicon/manifest.json'), 'utf8'))
    for (const [name, type, cache] of [
      ['manifest.json', 'application/json; charset=utf-8', 'no-cache'],
      ['lexicon-v1.json.gz', 'application/gzip', 'public, max-age=86400']
    ]) {
      const bytes = await readFile(resolve(siteDir, 'public/music-lexicon', name))
      const hash = createHash('sha256').update(bytes).digest('hex')
      const etag = `"${hash}"`
      const url = `${base}/${name}`
      const response = await fetch(url + '?v=example')
      assert.equal(response.status, 200, name)
      assert.equal(response.headers.get('content-type'), type)
      assert.equal(response.headers.get('cache-control'), cache)
      assert.equal(response.headers.get('etag'), etag)
      assert.equal(response.headers.get('content-encoding'), null)
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
      if (name === manifest.file) {
        assert.equal(hash, manifest.sha256)
        assert.equal(bytes.length, manifest.size)
      }
      const conditional = await fetch(url, {headers: {'If-None-Match': `"different", W/${etag}`}})
      assert.equal(conditional.status, 304)
      assert.equal(conditional.headers.get('etag'), etag)
      assert.equal(conditional.headers.get('cache-control'), cache)
      assert.equal(await conditional.text(), '')
      const head = await fetch(url, {method: 'HEAD'})
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('etag'), etag)
      assert.equal(await head.text(), '')
    }
    for (const suffix of ['', '/', '/lexicon-v2.json.gz', '/internal.txt', '/.env', '/%6Danifest.json', '/sub%2F..%2Fmanifest.json', '/%zz']) {
      assert.equal((await fetch(base + suffix)).status, 404, suffix)
    }
    const traversalStatus = await new Promise((resolve, reject) => {
      const req = request({host: '127.0.0.1', port, path: '/music-lexicon/../api/policy'}, response => {
        response.resume()
        resolve(response.statusCode)
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(traversalStatus, 404)
  } finally {
    proc.kill()
  }
})

test('feedback admin serves the copy button and its versioned assets', async () => {
  const port = randomInt(33680, 33880)
  const proc = await startTestServer(port)
  const origin = `http://127.0.0.1:${port}`
  try {
    const page = await fetch(origin + '/admin/feedback')
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type'), /^text\/html/)
    const html = await page.text()
    assert.match(html, /<div class="admin-record-actions">\s*<button[^>]+id="admin-copy-id"[^>]*>[^<]+<\/button>\s*<button[^>]+id="admin-copy-link"[^>]*>[^<]+<\/button>\s*<button[^>]+id="admin-copy-markdown"[^>]*>复制 Markdown<\/button>/)

    async function asset(path, type) {
      const response = await fetch(origin + path)
      assert.equal(response.status, 200, path)
      assert.match(response.headers.get('content-type'), type, path)
      const body = await response.text()
      assert.equal(body, await readFile(resolve(siteDir, 'public', new URL(path, origin).pathname.slice(1)), 'utf8'), path)
      return body
    }

    const script = html.match(/src="(\/feedback-admin\.js\?v=\d+)"/)?.[1]
    const stylesheet = html.match(/href="(\/feedback-admin\.css\?v=\d+)"/)?.[1]
    assert.ok(script && stylesheet)
    const js = await asset(script, /javascript/)
    const formatter = js.match(/from '\.(\/feedback-markdown\.js\?v=\d+)'/)?.[1]
    assert.ok(formatter)
    await asset(formatter, /javascript/)
    await asset(stylesheet, /^text\/css/)
  } finally {
    proc.kill()
  }
})

test('static JPEG images return image/jpeg and support ETag 304 caching', async () => {
  const port = randomInt(33180, 33680)
  const proc = await startTestServer(port)
  try {
    const jpg = await fetch(`http://127.0.0.1:${port}/assets/qq-community.jpg`)
    assert.equal(jpg.status, 200)
    assert.equal(jpg.headers.get('content-type'), 'image/jpeg')
    const etag = jpg.headers.get('etag')
    assert.ok(etag, 'ETag should be set on static images')
    assert.match(jpg.headers.get('cache-control') || '', /max-age=86400/)

    const cached = await fetch(`http://127.0.0.1:${port}/assets/qq-community.jpg`, {
      headers: {'If-None-Match': etag}
    })
    assert.equal(cached.status, 304)

    const robots = await fetch(`http://127.0.0.1:${port}/robots.txt`)
    assert.equal(robots.status, 200)
    assert.match(robots.headers.get('content-type') || '', /^text\/plain/)

    const sitemap = await fetch(`http://127.0.0.1:${port}/sitemap.xml`)
    assert.equal(sitemap.status, 200)
    assert.match(sitemap.headers.get('content-type') || '', /^application\/xml/)
  } finally {
    proc.kill('SIGTERM')
  }
})

test('home and market serve the new plugin sections with versioned assets', async () => {
  const port = randomInt(34180, 34680)
  const proc = await startTestServer(port)
  const url = `http://127.0.0.1:${port}`
  try {
    const home = await (await fetch(url)).text()
    assert.match(home, /id="features"[\s\S]*id="plugins"[\s\S]*id="download"/)
    assert.equal([...home.matchAll(/<img src="\/assets\/qq-community\.jpg\?v=2" alt="BiliMusic QQ 2 群二维码（群号 1137265499）" width="576" height="1024"/g)].length, 2)
    for (const id of ['copy-qq-btn', 'copy-qq-modal-btn']) assert.ok(home.includes(`id="${id}" data-qq="1137265499"`))
    assert.match(home, /class="qr-dialog-actions">\s*<a [^>]*href="https:\/\/qm\.qq\.com\/q\/zZSxVQpwf6" target="_blank" rel="noopener noreferrer">打开 QQ 加群 ↗<\/a>/)
    assert.match(home, /开放插件生态/)
    assert.match(home, /隔离沙箱中按声明授权运行/)
    assert.match(home, /官方与社区插件清晰署名/)
    assert.match(home, /仓库发布 Release 后一键 <code>publish<\/code>/)
    assert.match(home, /data-copy-command/)

    const market = await (await fetch(`${url}/plugins`)).text()
    assert.match(market, /清晰区分官方与社区来源，附维护者、源码仓库与独立反馈入口/)
    assert.match(market, /id="plugin-developer"[^>]* hidden>/)
    assert.match(market, /data-copy-command/)
    for (const field of ['sort', 'category', 'platform']) assert.ok(market.includes(`id="plugin-${field}" name="${field}"`))
    const commands = market.match(/<code>(npm install [\s\S]*?)<\/code>/)?.[1]?.split('\n')
    assert.deepEqual(commands, ['npm install @bilimusic/plugin-sdk @bilimusic/plugin-tools', 'npx bilimusic-plugin init my-plugin --id author.my-plugin --min-app-version 0.5.0', 'npx bilimusic-plugin dev my-plugin', 'npx bilimusic-plugin publish my-plugin --release-url &lt;GitHub Release .bmplugin URL&gt;'])

    for (const [page, asset, content] of [
      [home, 'style.css?v=qq-group-2', /\.plugin-capabilities/],
      [home, 'app.js?v=contributors-2', /copy-command\.js\?v=1/],
      [market, 'style.css?v=contributors-3', /\.command-copy/],
      [market, 'plugins.css?v=7', /\.plugin-ownership-badge/],
      [market, 'plugins.js?v=10', /plugin-community-note/]
    ]) {
      assert.ok(page.includes(`"/${asset}"`), asset)
      const response = await fetch(`${url}/${asset}`)
      assert.equal(response.status, 200, asset)
      assert.match(await response.text(), content, asset)
    }
    const filters = await fetch(`${url}/plugin-market-filters.js?v=1`)
    assert.equal(filters.status, 200)
    assert.match(await filters.text(), /export function filterMarketPlugins/)
    const copy = await fetch(`${url}/copy-command.js?v=1`)
    assert.equal(copy.status, 200)
    assert.match(await copy.text(), /navigator\.clipboard\.writeText/)
  } finally {
    proc.kill('SIGTERM')
  }
})

test('plugin pages and published files use their respective static routes and cache rules', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'bili-plugin-site-'))
  const port = randomInt(33680, 34180)
  const url = `http://127.0.0.1:${port}`
  const hash = 'a'.repeat(64)
  const packagePath = `packages/demo.sample/1.0.0/${hash}.json`
  const desktopPackagePath = `packages/demo.sample/2.0.0/${hash}.bmplugin`
  const desktopPackage = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff])
  const metadata = {
    'index.json': {schemaVersion: 1},
    'catalog.json': {payload: 'v1', signature: 'sample'},
    'index-v2.json': {schemaVersion: 2},
    'catalog-v2.json': {payload: 'v2', signature: 'sample'},
    'trust.json': {payload: 'trust', signature: 'sample'},
    'index-v3.json': {schemaVersion: 3},
    'catalog-v3.json': {payload: 'v3', signature: 'sample'},
    'index-v4.json': {schemaVersion: 4},
    'catalog-v4.json': {payload: 'v4', signature: 'sample'},
    'trust-desktop.json': {payload: 'epoch1', signature: 'sample'}
  }
  let proc
  try {
    await mkdir(resolve(directory, dirname(packagePath)), {recursive: true})
    await mkdir(resolve(directory, dirname(desktopPackagePath)), {recursive: true})
    await writeFile(resolve(directory, packagePath), JSON.stringify({id: 'demo.sample'}))
    await writeFile(resolve(directory, desktopPackagePath), desktopPackage)
    await writeFile(resolve(directory, 'internal.txt'), 'This file is outside the public registry paths.')
    proc = await startTestServer(port, {PLUGIN_REGISTRY_PATH: directory})
    assert.equal((await fetch(`${url}/plugin-registry/trust.json`)).status, 404)
    assert.equal((await fetch(`${url}/plugin-registry/index-v2.json`)).status, 404)

    for (const path of ['/plugins', '/plugins/demo.sample?q=demo.sample', '/plugins/authors/demo']) {
      const page = await fetch(url + path)
      assert.equal(page.status, 200)
      assert.match(page.headers.get('content-type') || '', /^text\/html/)
      assert.match(await page.text(), /<title>插件市场 · BiliMusic<\/title>/)
    }
    for (const [name, content] of Object.entries(metadata)) {
      await writeFile(resolve(directory, name), JSON.stringify(content))
      const path = `${url}/plugin-registry/${name}`
      const catalog = await fetch(path)
      assert.equal(catalog.status, 200)
      assert.match(catalog.headers.get('content-type') || '', /^application\/json/)
      assert.equal(catalog.headers.get('cache-control'), 'no-cache')
      assert.deepEqual(await catalog.json(), content)
      const etag = catalog.headers.get('etag')
      assert.ok(etag, name)
      const revalidated = await fetch(path, {headers: {'If-None-Match': etag}})
      assert.equal(revalidated.status, 304)
      assert.equal(revalidated.headers.get('cache-control'), 'no-cache')
    }
    for (const pathname of ['/plugin-registry', '/plugin-registry/']) {
      const index = await fetch(url + pathname)
      assert.equal(index.status, 200)
      assert.equal(index.headers.get('cache-control'), 'no-cache')
      assert.deepEqual(await index.json(), metadata['index-v4.json'])
    }
    const plugin = await fetch(`${url}/plugin-registry/${packagePath}`)
    assert.equal(plugin.status, 200)
    assert.match(plugin.headers.get('cache-control') || '', /immutable/)
    assert.deepEqual(await plugin.json(), {id: 'demo.sample'})
    const desktop = await fetch(`${url}/plugin-registry/${desktopPackagePath}`)
    assert.equal(desktop.status, 200)
    assert.equal(desktop.headers.get('content-type'), 'application/octet-stream')
    assert.match(desktop.headers.get('cache-control') || '', /immutable/)
    assert.deepEqual(Buffer.from(await desktop.arrayBuffer()), desktopPackage)

    const trustFile = resolve(directory, 'trust-desktop.json')
    const trustUrl = `${url}/plugin-registry/trust-desktop.json`
    const stamp = new Date('2026-01-01T00:00:00Z')
    await utimes(trustFile, stamp, stamp)
    const initialTrust = await fetch(trustUrl)
    const previousTag = initialTrust.headers.get('etag')
    assert.deepEqual(await initialTrust.json(), metadata['trust-desktop.json'])
    const nextTrust = {...metadata['trust-desktop.json'], payload: 'epoch2'}
    const staging = resolve(directory, 'next-trust.json')
    await writeFile(staging, JSON.stringify(nextTrust))
    await utimes(staging, stamp, stamp)
    await rename(staging, trustFile)
    const rotatedTrust = await fetch(trustUrl, {headers: {'If-None-Match': previousTag}})
    assert.equal(rotatedTrust.status, 200)
    assert.notEqual(rotatedTrust.headers.get('etag'), previousTag)
    assert.deepEqual(await rotatedTrust.json(), nextTrust)
    const head = await fetch(trustUrl, {method: 'HEAD'})
    assert.equal(head.headers.get('etag'), rotatedTrust.headers.get('etag'))
    assert.equal(await head.text(), '')

    assert.equal((await fetch(`${url}/plugin-registry/internal.txt`)).status, 404)
    const stats = await fetch(`${url}/api/v1/plugin-download-stats`)
    assert.equal(stats.status, 200)
    assert.deepEqual(await stats.json(), {counts: {}, ratings: {}, available: false})
    assert.equal((await fetch(`${url}/api/v1/plugin-downloads`, {method: 'POST'})).status, 503)
    assert.equal((await fetch(`${url}/api/v1/plugin-ratings`, {method: 'POST', headers: {Origin: url}})).status, 403)
  } finally {
    proc?.kill('SIGTERM')
    await rm(directory, {recursive: true, force: true})
  }
})
