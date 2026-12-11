import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'
import {createElement as h} from 'react'
import {cleanup, fireEvent, render, waitFor, within} from '@testing-library/react'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const require = createRequire(import.meta.url)
const {QueryClient, QueryClientProvider} = require('@tanstack/react-query')
const dom = installDom()
const {window} = dom
Object.defineProperty(window.navigator, 'userAgent', {value: 'Android Chrome/130'})
window.matchMedia = media => ({media, matches: true, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}})
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
}
globalThis.IntersectionObserver = class {
  constructor(callback) {
    this.callback = callback
  }
  observe(element) {
    if (element.classList.contains('list-render-tail')) this.callback([{isIntersecting: true}])
  }
  disconnect() {}
}
globalThis.sessionStorage = window.sessionStorage
globalThis.isTauri = true

const videos = Array.from({length: 300}, (_, index) => ({bvid: `BV1234567${String(index).padStart(3, '0')}`, aid: index + 1, title: `有声书 ${index + 1}`, duration: 220, cover: '', pic: ''}))
const target = videos[219]
const storedTracks = videos.map((video, index) => ({id: `track-${index}`, bvid: video.bvid, title: video.title, durationSeconds: 220, cid: index + 1, page: index + 1}))
const tracks = storedTracks.map(track => ({...track, source: {provider: 'bilibili', bvid: track.bvid, cid: track.cid, page: track.page}}))
const partDetail = video => ({
  aid: video.aid,
  bvid: video.bvid,
  title: video.title,
  coverUrl: '',
  uploaderName: '测试 UP 主',
  uploaderId: 42,
  parts: ['开篇', '续篇'].map((title, index) => ({title, page: index + 1, cid: index + 1, durationSeconds: 85, coverUrl: ''}))
})
window.__TAURI_INTERNALS__ = {
  async invoke(command, args) {
    if (command === 'bili_video_parts') return partDetail(videos.find(video => video.bvid === args.bvid))
    if (command === 'playlist_tracks') return storedTracks
    if (command === 'account_session') return 'fixture'
    if (command === 'list_preferences') return {preferences: [], dates: {}}
    return []
  },
  transformCallback() {
    return 1
  }
}
const bundle = await build({
  stdin: {
    contents: `
      export {CreatorPage} from './src/features/collections/CreatorsView'
      export {TrackActionsHost} from './src/features/library/TrackActions'
      export {LibraryView} from './src/features/library/LibraryView'
      export {LinkedFolderView} from './src/features/library/LinkedFolderView'
      export {VideoPartsList} from './src/features/library/VideoPartsList'
      export {useTrackActions} from './src/features/library/trackActionStore'
      export {accountQueryKey} from './src/services/queryKeys'
      export {linkedFolderKey} from './src/services/linkedFolders'
      export {installMobileGestures} from './src/shared/mobileGestures'
    `,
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
const {CreatorPage, TrackActionsHost, LibraryView, LinkedFolderView, VideoPartsList, useTrackActions, accountQueryKey, linkedFolderKey, installMobileGestures} = mod.exports
installMobileGestures()
const client = new QueryClient({defaultOptions: {queries: {staleTime: Infinity, retry: false, gcTime: Infinity}}})
const host = within(document.body)
const menu = () => host.getByRole('menu', {name: '歌曲操作'})
const openSelection = () => fireEvent.click(within(menu()).getByRole('menuitem', {name: '多选'}))
const findDeepRow = (view, selector = `[aria-label="播放 ${target.title}"]`) =>
  waitFor(
    () => {
      const row = view.container.querySelector(selector)
      assert.ok(row, `Expected to find the deep row ${selector}`)
      return row
    },
    {timeout: 4000}
  )

function mount(Component, props) {
  client.setQueryData(accountQueryKey('collections'), {folders: [], items: []})
  client.setQueryData(accountQueryKey('list-preferences'), {preferences: [], dates: {}})
  const container = document.body.appendChild(document.createElement('main'))
  container.className = 'mobile-page'
  return render(h(QueryClientProvider, {client}, h(Component, props), h(TrackActionsHost)), {container})
}

function assertOnlyChecked(view, title) {
  assert.equal(host.queryByRole('menu', {name: '歌曲操作'}), null)
  const selected = view.container.querySelectorAll('input.track-select:checked')
  assert.equal(selected.length, 1)
  assert.equal(selected[0].getAttribute('aria-label'), `选择 ${title}`)
}

function creator() {
  const pages = Array.from({length: 10}, (_, index) => ({page: index + 1, data: {page: {count: 300}, list: {vlist: videos.slice(index * 30, (index + 1) * 30)}}}))
  client.setQueryData(accountQueryKey('creator-catalog', 42, 'videos', '', 'pubdate'), {pages, pageParams: pages.map(({page}) => page)})
  client.setQueryData(['creator-profile', 'up:42'], {data: {follower: 1200}})
  return mount(CreatorPage, {item: {bvid: 'up:42', title: '测试 UP 主'}})
}

test.afterEach(async () => {
  cleanup()
  useTrackActions.setState({menu: null})
  client.clear()
  // Let React Query drain notifications scheduled by the multipart query.
  await new Promise(resolve => setTimeout(resolve, 0))
})
test.after(() => {
  removeDom(dom)
  delete globalThis.ResizeObserver
  delete globalThis.IntersectionObserver
  delete globalThis.sessionStorage
  delete globalThis.isTauri
})

test('CreatorPage removes the browse disclosure on toolbar selection and opens the selection disclosure independently', async () => {
  const view = creator()
  fireEvent.contextMenu(await findDeepRow(view))
  fireEvent.click(within(menu()).getByRole('menuitem', {name: '查看分集'}))
  const browse = await view.findByRole('region', {name: `${target.title}的选集`})
  assert.ok(await within(browse).findByText('续篇'))
  const outer = within(view.container.querySelector('.video-collection-list > .track-selection-toolbar'))
  fireEvent.click(outer.getByRole('button', {name: '多选'}))
  assert.equal(browse.isConnected, false)
  assert.equal(view.container.querySelector('.creator-inline-parts'), null)
  assert.equal(view.container.querySelector('.multipart-selection-details'), null)
  const expand = view.getByRole('button', {name: `展开 ${target.title} 的分 P`})
  fireEvent.click(expand)
  const selectionDetails = view.getByRole('group', {name: `${target.title} 的分 P`})
  assert.equal((await within(selectionDetails).findAllByRole('checkbox')).length, 2)
  fireEvent.click(outer.getByRole('button', {name: '完成'}))
  assert.equal(view.container.querySelector('.creator-inline-parts, .multipart-selection-details'), null)
})

test('mobile long-press on the 220th creator video opens both actions and selects only that video in place', async () => {
  const view = creator()
  const row = await findDeepRow(view)
  view.container.scrollTop = 12_000
  const point = {clientX: 120, clientY: 160}
  fireEvent.touchStart(row, {touches: [point]})
  const actions = await host.findByRole('menu', {name: '歌曲操作'})
  fireEvent.touchEnd(row, {touches: [], changedTouches: [point]})
  assert.ok(within(actions).getByRole('menuitem', {name: '查看分集'}))
  const select = within(actions).getByRole('menuitem', {name: '多选'})
  fireEvent.click(select, {detail: 1})
  assert.equal(menu(), actions, 'releasing the hold must leave the menu open')
  fireEvent.touchStart(select, {touches: [point]})
  fireEvent.touchEnd(select, {touches: [], changedTouches: [point]})
  fireEvent.click(select, {detail: 1})
  assertOnlyChecked(view, target.title)
  assert.equal(view.container.scrollTop, 12_000)
  fireEvent.click(view.getByRole('button', {name: `展开 ${target.title} 的分 P`}))
  const parts = await within(view.getByRole('group', {name: `${target.title} 的分 P`})).findAllByRole('checkbox')
  assert.ok(parts.every(part => part.checked))
})

for (const mode of ['linked folder', 'playlist', 'standalone parts']) {
  test(`the ${mode} row menu preselects the intended row`, async () => {
    const playlist = {id: 'row-menu-playlist', name: '通勤电台', trackCount: videos.length}
    let view
    if (mode === 'linked folder') {
      client.setQueryData(linkedFolderKey(42), {folderId: 42, name: playlist.name, refreshedAt: Math.floor(Date.now() / 1000), videos})
      view = mount(LinkedFolderView, {playlist: {...playlist, id: 'linked:42', biliFolderId: 42}, onUnlink() {}})
    } else if (mode === 'playlist') {
      client.setQueryData(accountQueryKey('library', 'saved', playlist.id), tracks)
      view = mount(LibraryView, {playlist})
    } else {
      view = mount(VideoPartsList, {tracks, probeVideoPages: false})
    }
    if (mode === 'linked folder') {
      const name = await view.findByText(target.title, {}, {timeout: 4000})
      fireEvent.contextMenu(name.closest('.result-main'))
    } else fireEvent.contextMenu(await findDeepRow(view))
    openSelection()
    assertOnlyChecked(view, target.title)
  })
}
