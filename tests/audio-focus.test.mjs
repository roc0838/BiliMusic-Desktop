import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {build} from 'esbuild'
import {renderToStaticMarkup} from 'react-dom/server'

const require = createRequire(import.meta.url)

async function load(contents, env = {}, plugins = []) {
  const output = await build({
    stdin: {contents, loader: 'tsx', resolveDir: process.cwd()},
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    define: {'import.meta.env': JSON.stringify(env)},
    plugins
  })
  const module = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(require, module, module.exports)
  return module.exports
}

test('mixing defaults off, persists monotonic revisions and is sent only to Android and Harmony', async () => {
  const keys = ['localStorage', 'window']
  const original = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key))
  const storage = new Map(),
    calls = []
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: {getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value)}})
  Object.defineProperty(globalThis, 'window', {configurable: true, value: {__TAURI_INTERNALS__: {invoke: (command, args) => calls.push({command, args})}}})
  const entry = `export * from './src/services/audioFocus'; export * from './src/features/player/nativeAudio';`
  const now = Date.now
  try {
    Date.now = () => 123
    const {useAudioFocusSettings, setMixWithOthersPreference, createNativeAudio} = await load(entry)
    assert.deepEqual(useAudioFocusSettings.getState(), {mixWithOthers: false, revision: 0})
    setMixWithOthersPreference(false)
    setMixWithOthersPreference(true)
    assert.deepEqual(JSON.parse(storage.get('bilimusic-audio-focus-v1')), {mixWithOthers: true, revision: 124})
    assert.deepEqual((await load(entry)).useAudioFocusSettings.getState(), {mixWithOthers: true, revision: 124})
    for (const plugin of ['android-player', 'ohos-player', 'ios-player', 'desktop-player']) {
      await createNativeAudio(plugin).play({id: 'song', title: 'Song'}, 'http://localhost/audio', 0, 1)
      const {args} = calls.at(-1)
      if (plugin === 'android-player' || plugin === 'ohos-player') {
        assert.equal(args.mixWithOthersEnabled, true)
        assert.equal(args.mixWithOthersRevision, 124)
      } else {
        assert.equal('mixWithOthersEnabled' in args, false)
        assert.equal('mixWithOthersRevision' in args, false)
      }
    }
  } finally {
    Date.now = now
    for (const [index, key] of keys.entries()) {
      if (original[index]) Object.defineProperty(globalThis, key, original[index])
      else delete globalThis[key]
    }
  }
})

test('both Settings layouts render the default-off switch only on Android and Harmony', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const originalTauri = globalThis.isTauri
  const stub = {
    name: 'stub-native-control',
    setup(builder) {
      builder.onResolve({filter: /playerStore$/}, () => ({path: 'playerStore', namespace: 'stub'}))
      builder.onLoad({filter: /.*/, namespace: 'stub'}, () => ({contents: 'export async function applyAudioFocusSetting() {}'}))
    }
  }
  try {
    for (const path of ['src/features/settings/SettingsView.tsx', 'src/large-screen/Settings.tsx']) {
      const source = await readFile(path, 'utf8')
      const gate = source.match(/<LoudnessSettings(?: large)? \/>\s*({[^\n]*<AudioFocusSettings \/>[^\n]*})/)?.[1]
      assert.ok(gate, path)
      for (const [marker, ua, shell, visible] of [
        ['', 'Android', true, true],
        ['ohos', 'OpenHarmony', true, true],
        ['', 'iPhone', true, false],
        ['', 'Windows', true, false],
        ['', 'Android', false, false]
      ]) {
        globalThis.isTauri = shell
        Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {userAgent: ua, maxTouchPoints: 0}})
        const {render} = await load(`import {isMobile,isIOS} from './src/services/platform'; import {AudioFocusSettings} from './src/features/settings/AudioFocusSettings'; export const render = () => <> ${gate} </>;`, {VITE_BILIMUSIC_PLATFORM: marker}, [stub])
        const html = renderToStaticMarkup(render())
        assert.equal(html.includes('允许与其他应用同时播放'), visible, `${path} ${ua} ${shell}`)
        if (visible) assert.match(html, /role="switch"[^>]*aria-checked="false"/)
      }
    }
  } finally {
    globalThis.isTauri = originalTauri
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  }
})

test('iOS ducking recovery requires a trigger, active playback and a clear audio session', {skip: process.platform !== 'darwin'}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-ducking-'))
  try {
    const main = join(dir, 'main.swift')
    const check = ([prompted, playing, interrupted, other, silenced], expected) => `precondition(shouldRecoverDucking(prompted: ${prompted}, playing: ${playing}, interrupted: ${interrupted}, otherAudioPlaying: ${other}, secondaryAudioSilenced: ${silenced}) == ${expected})`
    const eligible = [true, true, false, false, false]
    await writeFile(
      main,
      [
        check(eligible, true),
        ...eligible.map((_, index) =>
          check(
            eligible.map((v, i) => (i === index ? !v : v)),
            false
          )
        )
      ].join('\n')
    )
    const env = {...process.env, DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer'}
    execFileSync('/usr/bin/xcrun', ['--sdk', 'macosx', 'swiftc', 'native/ios-player/ios/Sources/DuckingRecovery.swift', main, '-o', join(dir, 'test')], {env})
    execFileSync(join(dir, 'test'))
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
})
