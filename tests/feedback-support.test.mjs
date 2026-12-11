import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'

const require = createRequire(import.meta.url)
const {window} = new JSDOM('<div class="app-shell"></div>', {url: 'http://localhost', pretendToBeVisual: true})
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Node']) {
  Object.defineProperty(globalThis, name, {value: window[name], configurable: true})
}
window.matchMedia = media => ({media, matches: false, addEventListener() {}, removeEventListener() {}})
Object.defineProperty(globalThis, 'localStorage', {value: window.localStorage, configurable: true})
document.execCommand = () => false
globalThis.isTauri = true
const {createElement} = require('react')
const {cleanup, fireEvent, render} = require('@testing-library/react')

const {outputFiles} = await build({
  entryPoints: ['src/features/settings/FeedbackSettings.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  loader: {'.css': 'empty'},
  define: {'import.meta.env': '{}'},
  external: ['react', 'react-dom', '@tanstack/react-query']
})
const compiled = {exports: {}}
new Function('module', 'exports', 'require', outputFiles[0].text)(compiled, compiled.exports, require)
const {FeedbackProvider, FeedbackSettings} = compiled.exports

test.afterEach(cleanup)
test.after(() => window.close())

for (const [copyWorks, jumpWorks, notice] of [
  [true, true, '已复制 QQ 群号 1137265499，正在跳转到 QQ…'],
  [false, true, '正在跳转到 QQ（群号 1137265499）…'],
  [true, false, '已复制 QQ 群号 1137265499，请打开 QQ 搜索加入。'],
  [false, false, '无法打开 QQ，请手动搜索群号 1137265499。']
]) {
  test(`QQ group button reports ${notice}`, async () => {
    const copied = []
    const opened = []
    const clipboard = Promise.withResolvers()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: value => {
          copied.push(value)
          return clipboard.promise
        }
      }
    })
    window.__TAURI_INTERNALS__ = {
      async invoke(command, args) {
        if (command === 'feedback_account') return null
        assert.equal(command, 'feedback_open_link')
        opened.push(args)
        if (!jumpWorks) throw new Error('Unable to open QQ')
      }
    }
    const view = render(createElement(FeedbackProvider, {onLogin() {}}, createElement(FeedbackSettings)))
    fireEvent.click(view.getByRole('button', {name: '填写反馈'}))
    await view.findByText('登录 B 站后可提交反馈')
    const group = view.getByRole('button', {name: /1137265499.*打开 QQ/})
    assert.equal(group.dataset.channel, 'group')
    fireEvent.click(group)
    assert.deepEqual(copied, ['1137265499'])
    assert.deepEqual(opened, [{destination: 'group'}])
    if (copyWorks) clipboard.resolve()
    else clipboard.reject(new Error('Clipboard unavailable'))
    assert.equal((await view.findByRole('status')).textContent.trim(), notice)
  })
}
