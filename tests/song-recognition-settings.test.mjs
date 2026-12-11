import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createRequire} from 'node:module'
import {readFile} from 'node:fs/promises'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'

test('settings disclosure renders the active mode, persists the toggle and reports lexicon update status', async () => {
  const dom = new JSDOM('<main></main>', {url: 'http://localhost'})
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: dom.window.localStorage})
  const {render, fireEvent, waitFor, cleanup} = await import('@testing-library/react')
  const React = await import('react')
  const result = await build({
    stdin: {contents: `export * from './src/features/settings/SongRecognitionSettings'; export * from './src/services/songRecognition'`, resolveDir: process.cwd()},
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    packages: 'external',
    plugins: [
      {
        name: 'native-mock',
        setup(builder) {
          builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'core', namespace: 'mock'}))
          builder.onLoad({filter: /.*/, namespace: 'mock'}, () => ({
            contents: 'export const isTauri = () => true; export const invoke = (command, args) => globalThis.recognitionSettingsIpc(command, args)'
          }))
        }
      }
    ]
  })
  const calls = []
  let complete
  globalThis.recognitionSettingsIpc = async (command, args) => {
    calls.push([command, args])
    if (command === 'music_lexicon_load') return null
    return new Promise(resolve => {
      complete = resolve
    })
  }
  const load = () => {
    const module = {exports: {}}
    new Function('require', 'module', 'exports', result.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
    return module.exports
  }
  try {
    const {SongRecognitionSettings} = load()
    const view = render(React.createElement(SongRecognitionSettings, {large: true}))
    const seed = JSON.parse(await readFile(new URL('../src/domain/musicLexiconSeed.json', import.meta.url), 'utf8'))
    assert.ok(view.getByText(/当前 精准/).textContent.includes(`v${seed.version}`))
    const details = view.getByText('歌曲识别').closest('details')
    assert.equal(details.open, false)
    fireEvent.click(details.querySelector('summary'))
    await waitFor(() => assert.equal(view.getByRole('button', {name: '精准'}).getAttribute('aria-pressed'), 'true'))
    const fast = view.getByRole('button', {name: '快速'})
    fireEvent.click(fast)
    assert.equal(fast.getAttribute('aria-pressed'), 'true')
    assert.equal(fast.dataset.focus, 'song-recognition-fast')
    assert.match(view.getByText(/当前 快速/).textContent, /v2026/)
    assert.ok(view.getByText(/仅使用本地规则/))
    assert.ok(view.getByText(/2,500 位歌手/))
    assert.equal(load().useSongRecognitionSettings.getState().recognitionMode, 'fast')
    fireEvent.click(view.getByRole('button', {name: '检查更新'}))
    assert.equal(view.getByRole('button', {name: '检查中…'}).disabled, true)
    await waitFor(() =>
      assert.deepEqual(calls, [
        ['music_lexicon_load', undefined],
        ['music_lexicon_check_update', {force: true}]
      ])
    )
    complete({status: 'updated', manifest: {version: '2026.12.09.2'}, payloadJson: JSON.stringify({schemaVersion: 1, artists: ['新歌手'], aliases: {}, hotSongs: {}})})
    await waitFor(() => assert.equal(view.getByRole('status').textContent, '已热更新至 v2026.12.09.2'))
    assert.ok(view.getByText(/2026.12.09.2 · 1 位歌手/))
  } finally {
    cleanup()
    dom.window.close()
  }
})
