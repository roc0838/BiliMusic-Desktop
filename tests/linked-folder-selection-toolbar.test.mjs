import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'

const require = createRequire(import.meta.url)
const dom = new JSDOM('<div class="mobile-page"></div>', {url: 'http://localhost', pretendToBeVisual: true})
for (const name of ['window', 'document', 'HTMLElement', 'Event', 'CustomEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, name, {value: name === 'window' ? dom.window : dom.window[name], configurable: true})
}
window.matchMedia = media => ({media, matches: media === '(prefers-reduced-motion: reduce)', addListener() {}, removeListener() {}})
globalThis.IntersectionObserver = class {
  observe() {}
  disconnect() {}
}
const {createElement, Fragment} = require('react')
const {QueryClient, QueryClientProvider} = require('@tanstack/react-query')
const {cleanup, fireEvent, render, within} = require('@testing-library/react')

const bundle = await build({
  stdin: {
    contents: `export {LinkedFolderView} from './src/features/library/LinkedFolderView'
    export {LibraryView} from './src/features/library/LibraryView'
    export {usePlayerStore} from './src/features/player/playerStore'
    export {useTrackActions} from './src/features/library/trackActionStore'
    export {accountQueryKey} from './src/services/queryKeys'
    export {VideoPartsList} from './src/features/library/VideoPartsList'
    export {linkedFolderKey} from './src/services/linkedFolders'
    export {FloatingListAction, FloatingListActions, FloatingListActionStatus} from './src/shared/FloatingListActions'`,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  define: {'import.meta.env': '{}'},
  external: ['react', 'react-dom', '@tanstack/react-query'],
  loader: {'.css': 'empty'}
})
const mod = {exports: {}}
new Function('exports', 'require', 'module', bundle.outputFiles[0].text)(mod.exports, require, mod)
const {LibraryView, usePlayerStore, useTrackActions, accountQueryKey, LinkedFolderView, VideoPartsList, linkedFolderKey, FloatingListAction, FloatingListActions, FloatingListActionStatus} = mod.exports

const page = document.querySelector('.mobile-page')
const pill = () => page.querySelector('.floating-list-actions')
const client = new QueryClient({defaultOptions: {queries: {staleTime: Infinity, retry: false, gcTime: Infinity}}})

function mount(component, props) {
  return render(createElement(QueryClientProvider, {client}, createElement(component, props)), {container: page.appendChild(document.createElement('main'))})
}

test.afterEach(() => {
  cleanup()
  client.clear()
})
test.after(() => dom.window.close())

test('linked-folder selection preserves its toolbar and cards and portals actions only for checked videos', async () => {
  const videos = ['海边来信', '城市漫游'].map((title, index) => ({bvid: `BV000000000${index}`, title, cover: '', duration: 220}))
  client.setQueryData(linkedFolderKey(42), {folderId: 42, name: '通勤电台', refreshedAt: Math.floor(Date.now() / 1000), videos})
  const view = mount(LinkedFolderView, {playlist: {id: 'linked:42', name: '通勤电台', biliFolderId: 42, trackCount: 2}, onUnlink() {}})
  const toolbar = view.container.querySelector('.track-selection-toolbar')
  const cards = view.getAllByRole('article')
  const cover = cards[0].querySelector('.result-cover')
  const title = view.getByText(videos[0].title)
  const byline = cards[0].querySelector('.result-byline')

  fireEvent.click(within(toolbar).getByRole('button', {name: '多选'}))
  assert.equal(toolbar, view.container.querySelector('.track-selection-toolbar'))
  assert.deepEqual(view.getAllByRole('article'), cards)
  assert.equal(cards[0].querySelector('.result-cover'), cover)
  assert.equal(view.getByText(videos[0].title), title)
  assert.equal(cards[0].querySelector('.result-byline'), byline)
  assert(view.getByText('已选 0 个视频'))
  assert.equal(pill(), null)

  const checkbox = view.getByRole('checkbox', {name: '选择 海边来信'})
  assert(cards[0].querySelector('.track-selection-slot').contains(checkbox))
  assert(cover.compareDocumentPosition(checkbox) & window.Node.DOCUMENT_POSITION_FOLLOWING)
  fireEvent.click(checkbox.closest('label'))
  assert.equal(checkbox.checked, true)
  assert(view.getByText('已选 1 个视频（全部分 P）'))
  assert.equal(pill().parentElement, page)
  const bulk = within(pill()).getByRole('group', {name: '视频批量操作'})
  assert.deepEqual(
    within(bulk)
      .getAllByRole('button')
      .map(button => button.getAttribute('aria-label')),
    ['下一首播放', '加入歌单', '下载所选', '自动匹配', '移除所选']
  )
  assert.equal(toolbar.contains(bulk), false)
  fireEvent.click(within(bulk).getByRole('button', {name: '移除所选'}))
  const dialog = within(document.body).getByRole('dialog', {name: '从 B 站收藏夹移除'})
  fireEvent.click(within(dialog).getByRole('button', {name: '取消'}))
  fireEvent.click(within(bulk).getByRole('button', {name: '下一首播放'}))
  const feedback = await view.findByText('1 个视频未能读取可用分 P。')
  fireEvent.click(checkbox)
  assert.equal(feedback.isConnected, true)
  assert.equal(pill(), null)
  assert(view.getByText('已选 0 个视频'))
  assert(within(toolbar).getByRole('button', {name: '完成'}))
})

test('shared track batch actions appear after select all and disappear after clearing the selection', () => {
  const track = {id: 'song', title: '海边来信', source: {provider: 'bilibili', bvid: 'BV001', cid: 1, page: 1}, partCount: 1, durationSeconds: 220}
  const view = mount(VideoPartsList, {tracks: [track]})
  fireEvent.click(view.getByRole('button', {name: '多选'}))
  assert(view.getByText('已选 0 首'))
  assert.equal(pill(), null)
  fireEvent.click(view.getByRole('button', {name: '全选'}))
  assert(view.getByText('已选 1 首'))
  assert(within(pill()).getByRole('group', {name: '曲目批量操作'}))
  fireEvent.click(view.getByRole('button', {name: '取消全选'}))
  assert.equal(pill(), null)
  assert(view.getByText('已选 0 首'))
  assert(view.getByRole('button', {name: '完成'}))
})

test('floating grid wraps six visible actions and keeps progress outside the action group', () => {
  function Actions({count}) {
    const buttons = Array.from({length: count}, (_, index) => createElement(FloatingListAction, {key: index, label: `操作 ${index + 1}`, short: '操作', icon: createElement('svg')}))
    return createElement(FloatingListActions, {label: '测试操作'}, ...buttons.slice(0, 5), count > 5 && createElement(Fragment, {key: 'last'}, buttons[5], createElement(FloatingListActionStatus, null, createElement('span', {role: 'status'}, '匹配中 1/2'))))
  }
  const view = render(createElement(Actions, {count: 5}), {container: page.appendChild(document.createElement('main'))})
  const group = within(page).getByRole('group', {name: '测试操作'})
  assert.equal(group.hasAttribute('data-wrap'), false)
  view.rerender(createElement(Actions, {count: 6}))
  assert.equal(group.hasAttribute('data-wrap'), true)
  assert.equal(group.querySelectorAll(':scope > button > svg').length, 6)
  assert.equal(within(group).queryByRole('status'), null)
  assert.equal(within(pill()).getByRole('status').textContent, '匹配中 1/2')
})

test('playlist row playback keeps the full sorted queue during search', t => {
  const playlist = {id: 'playlist-1', name: '通勤歌单', trackCount: 3}
  const tracks = ['Charlie', 'Bravo', 'Alpha'].map((title, index) => ({
    id: `track-${index}`,
    title,
    durationSeconds: 200,
    liked: false,
    source: {provider: 'bilibili', bvid: `BV000000000${index}`, cid: index + 1, page: 1}
  }))
  client.setQueryData(accountQueryKey('library', 'saved', playlist.id), tracks)
  client.setQueryData(accountQueryKey('list-preferences'), {preferences: [{entity: `playlist:${playlist.id}`, sortRule: 'name:asc'}], dates: {}})
  const playFromList = t.mock.fn()
  const playAll = t.mock.fn()
  const original = usePlayerStore.getState()
  usePlayerStore.setState({playFromList, playAll})
  t.after(() => {
    usePlayerStore.setState({playFromList: original.playFromList, playAll: original.playAll})
    useTrackActions.setState({menu: null})
  })
  const view = mount(LibraryView, {playlist})
  fireEvent.click(view.getByRole('button', {name: '搜索列表中的音乐'}))
  fireEvent.change(view.getByRole('searchbox'), {target: {value: 'Bravo'}})
  const row = view.getByRole('article')
  const copy = view.getByText('Bravo').closest('[role=button]')
  fireEvent.click(within(row).getByRole('button', {name: '播放 Bravo'}))
  fireEvent.click(copy)
  fireEvent.keyDown(copy, {key: 'Enter'})
  fireEvent.doubleClick(row)
  const sorted = [tracks[2], tracks[1], tracks[0]]
  assert.deepEqual(
    playFromList.mock.calls.map(call => call.arguments),
    Array.from({length: 4}, () => [sorted, tracks[1].id])
  )

  fireEvent.contextMenu(row)
  assert.deepEqual(useTrackActions.getState().menu.tracks, sorted)
  fireEvent.click(view.getByRole('button', {name: '播放搜索结果'}))
  assert.deepEqual(playAll.mock.calls[0].arguments, [[tracks[1]]])
})
