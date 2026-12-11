import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {mockIPC, clearMocks} from '@tauri-apps/api/mocks'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'

const require = createRequire(import.meta.url)
const dom = new JSDOM('<div class="mobile-page"></div>', {url: 'http://localhost', pretendToBeVisual: true})
for (const name of ['window', 'document', 'HTMLElement', 'Event', 'CustomEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, name, {value: name === 'window' ? dom.window : dom.window[name], configurable: true})
}
window.matchMedia = query => ({media: query, matches: query.includes('prefers-reduced-motion'), addListener() {}, removeListener() {}})
globalThis.IntersectionObserver = class {
  observe() {}
  disconnect() {}
}
globalThis.ResizeObserver = globalThis.IntersectionObserver
globalThis.isTauri = true

const {createElement} = require('react')
const {QueryClient, QueryClientProvider} = require('@tanstack/react-query')
const {act, cleanup, fireEvent, render, waitFor, within} = require('@testing-library/react')
const {
  outputFiles: [bundle]
} = await build({
  stdin: {
    contents: `
      export {CollectionDetail} from './src/features/collections/CollectionDetail'
      export {VideoPartsList} from './src/features/library/VideoPartsList'
      export {TrackActionsHost} from './src/features/library/TrackActions'
      export {useOfflinePlayback} from './src/features/player/offlinePlayback'
      export {LinkedFolderView} from './src/features/library/LinkedFolderView'
      export {LargeCollection} from './src/large-screen/Library'
      export {usePlayerStore} from './src/features/player/playerStore'
      export {useTrackActions} from './src/features/library/trackActionStore'
      export {useDownloadRequest} from './src/features/downloads/downloadRequest'
      export {accountQueryKey} from './src/services/queryKeys'
      export {linkedFolderKey} from './src/services/linkedFolders'
      export {loadCollectionCatalog} from './src/services/collectionSnapshots'
      export {toTrack} from './src/services/collectionTrack'
      export {rememberVideoPages} from './src/services/videoPages'
      export {advanceAccountEpoch} from './src/services/accountScope'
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
const module = {exports: {}}
new Function('exports', 'require', 'module', bundle.text)(module.exports, require, module)
const {CollectionDetail, LinkedFolderView, VideoPartsList, TrackActionsHost, LargeCollection, usePlayerStore, useOfflinePlayback, useTrackActions, useDownloadRequest, accountQueryKey, linkedFolderKey, loadCollectionCatalog, toTrack, rememberVideoPages, advanceAccountEpoch} = module.exports

const page = document.querySelector('.mobile-page')
const client = new QueryClient({defaultOptions: {queries: {staleTime: Infinity, retry: false, gcTime: Infinity}}})
const part = (cid, page, title) => ({cid, page, title, coverUrl: '', durationSeconds: 200})
const video = (bvid, title, parts) => ({bvid, title, parts, aid: parts[0].cid, cid: parts[0].cid, uploaderId: 10, uploaderName: '乐队', coverUrl: '', durationSeconds: 200})
const first = video('BV0000000071', '现场专场', [part(11, 1, '海边来信'), part(12, 2, '城市漫游'), part(13, 3, '夜车')])
const second = video('BV0000000072', '巡演回顾', [part(21, 1, '冬日'), part(22, 2, '春风')])
const summary = {id: 8, uploaderId: 10, title: '现场录音合集', coverUrl: '', uploaderName: '乐队'}
const item = {bvid: 'season:10:8', title: summary.title, uploaderName: summary.uploaderName, coverUrl: '', folderId: ''}
const associated = {id: 'linked:42', name: '现场收藏夹', trackCount: 2, biliFolderId: 42}
const cids = tracks => tracks.map(track => track.source.cid)
const matchButton = () => within(page).getByRole('button', {name: '自动匹配'})

function mount(component, props) {
  return render(createElement(QueryClientProvider, {client}, createElement(component, props)), {container: page.appendChild(document.createElement('main'))})
}

function native({deferred = [], onRead, matchTracks = false, legacyIds = [], protectedIds = [], search, save = () => true} = {}) {
  const snapshots = [],
    commits = [],
    legacyChecks = [],
    starts = [],
    removals = [],
    detailReads = []
  const folder = {
    folderId: 42,
    name: associated.name,
    refreshedAt: Math.floor(Date.now() / 1000),
    videos: [first, second].map(({bvid, title, aid}) => ({bvid, title, aid, duration: 200, cover: ''}))
  }
  mockIPC(
    (cmd, args) => {
      switch (cmd) {
        case 'account_session':
          return 'fixture-session'
        case 'content_visibility':
          return {session: 'fixture-session', rules: []}
        case 'collections_list':
          return {items: [item], folders: []}
        case 'bili_season':
          return {summary, unavailable: 0, tracks: [first, second].map(row => (deferred.includes(row.bvid) ? {...row, parts: undefined} : row))}
        case 'bili_video_parts':
          detailReads.push(args.bvid)
          return onRead ? onRead(args.bvid) : [first, second].find(video => video.bvid === args.bvid)
        case 'batch_match_preflight':
          legacyChecks.push(args.trackIds)
          return {
            total: args.trackIds.length,
            legacy: args.trackIds.filter(id => legacyIds.includes(id) && !protectedIds.includes(id)).length,
            protected: args.trackIds.filter(id => protectedIds.includes(id)).length
          }
        case 'batch_match_prepare':
          snapshots.push(args)
          return {
            session: 'fixture-session',
            protected: !args.forceOverwrite && (!matchTracks || protectedIds.includes(args.trackId) || (legacyIds.includes(args.trackId) && !args.overwriteLegacy)),
            trackExists: protectedIds.includes(args.trackId),
            lyricToken: protectedIds.includes(args.trackId) ? 'manual-token' : null,
            pairVersion: 'version'
          }
        case 'lyrics_search':
          return search ? search(args) : {candidates: [{id: 1, provider: 'lrclib', trackName: args.title, artistName: args.artist || '乐队', albumName: '现场', artworkUrl: 'https://example.test/matched.png', syncedLyrics: '[00:01.00]第一句', duration: 200}]}
        case 'batch_match_commit_v2':
          commits.push(args.request)
          return save()
        case 'lyrics_get': {
          const request = commits.find(request => request.trackId === args.trackId)
          return request ? {trackId: args.trackId, ...request.lyrics, selectedManually: false, biasMs: 0} : null
        }
        case 'bili_linked_matched_covers':
          return [...legacyIds.map(trackId => ({trackId, bvid: trackId.split(':')[1], title: '旧标题', singlePart: false})), ...commits.map(({trackId, metadata}) => ({trackId, bvid: trackId.split(':')[1], singlePart: false, ...metadata, title: `${metadata.title}（已匹配）`}))].filter(row =>
            args.bvids.includes(row.bvid)
          )
        case 'linked_batch_match_start':
          starts.push(args)
          return {runId: 'test', state: 'completed', done: 0, total: args.bvids.length, matched: 0, skipped: 0, failed: 0, protected: 0, unmatched: 0, conflicts: 0}
        case 'bili_linked_remove_selected':
          removals.push(args)
          return {folder: {...folder, videos: folder.videos.filter(video => !args.bvids.includes(video.bvid))}, removed: args.bvids, failed: []}
        default:
          return null
      }
    },
    {shouldMockEvents: true}
  )
  return {folder, snapshots, commits, starts, removals, detailReads, legacyChecks}
}

const bulk = name => fireEvent.click(within(page).getByRole('button', {name}))
const check = (view, title) => view.getByRole('checkbox', {name: `选择 ${title}`})
const enter = view => fireEvent.click(view.getByRole('button', {name: '多选'}))
const expand = (view, title) => fireEvent.click(view.getByRole('button', {name: `展开 ${title} 的分 P`}))
const matchIds = fixture => fixture.snapshots.map(({trackId}) => Number(trackId.split(':').at(-1)))
async function seedCollection() {
  client.setQueryData(accountQueryKey('collections'), {items: [item], folders: []})
  client.setQueryData(accountQueryKey('collection-detail', item.bvid), await loadCollectionCatalog(item.bvid, false, new AbortController().signal, () => {}))
}
function seedLinked(folder) {
  client.setQueryData(linkedFolderKey(42), folder)
  for (const video of [first, second]) rememberVideoPages(video.bvid, video.parts)
}

test.afterEach(async () => {
  cleanup()
  await new Promise(setImmediate)
  client.clear()
  advanceAccountEpoch()
  useTrackActions.setState({menu: null, adding: null})
  useOfflinePlayback.setState({offline: false, library: null})
  clearMocks()
})

test.after(() => dom.window.close())

test('the standalone parts list matches every selected part, saves new tracks, and refreshes displayed metadata', async () => {
  const fixture = native({matchTracks: true})
  const view = mount(VideoPartsList, {tracks: first.parts.map(part => toTrack(first, part))})
  enter(view)
  fireEvent.click(view.getByRole('button', {name: '全选'}))
  assert.ok(view.getByText('已选 3 首'))
  assert.equal(matchButton().textContent.includes('匹配'), true)
  fireEvent.click(matchButton())
  await within(page).findByText('已匹配 3')
  assert.equal(within(document.body).queryByRole('dialog'), null)
  assert.deepEqual(matchIds(fixture), [11, 12, 13])
  assert.ok(fixture.snapshots.every(snapshot => snapshot.allowMissing))
  assert.deepEqual(
    fixture.commits.map(({newTrack}) => newTrack.cid),
    [11, 12, 13]
  )
  await view.findByRole('checkbox', {name: '选择 城市漫游（已匹配）'})
})

test('batch legacy confirmation can cancel, skip, or re-match old records with the primary action focused', async () => {
  const tracks = first.parts.map(part => toTrack(first, part))
  const fixture = native({matchTracks: true, legacyIds: [tracks[0].id]})
  const view = mount(VideoPartsList, {tracks})
  enter(view)
  fireEvent.click(view.getByRole('button', {name: '全选'}))
  const portal = within(document.body)
  const prompt = async () => {
    fireEvent.click(matchButton())
    return within(await portal.findByRole('dialog', {name: '匹配前确认'}))
  }

  let dialog = await prompt()
  assert.ok(dialog.getByText('本次共选 3 首曲目，其中 1 首来自旧版本，无法区分是手动修改还是自动匹配。'))
  assert.equal(document.activeElement, dialog.getByRole('button', {name: '重新匹配旧记录'}))
  assert.deepEqual(
    fixture.legacyChecks[0],
    tracks.map(track => track.id)
  )
  fireEvent.click(dialog.getByRole('button', {name: '取消'}))
  await waitFor(() => assert.ok(matchButton()))
  assert.equal(fixture.snapshots.length, 0)

  dialog = await prompt()
  fireEvent.click(dialog.getByRole('button', {name: '跳过旧记录'}))
  await within(page).findByText('保留已有 1', {exact: false})
  assert.deepEqual(
    fixture.commits.map(request => request.trackId),
    tracks.slice(1).map(track => track.id)
  )
  assert.ok(fixture.snapshots.every(request => request.overwriteLegacy === false))

  dialog = await prompt()
  fireEvent.click(dialog.getByRole('button', {name: '重新匹配旧记录'}))
  await within(page).findByText('已匹配 3')
  assert.deepEqual(
    fixture.commits.slice(2).map(request => request.trackId),
    tracks.map(track => track.id)
  )
  assert.ok(fixture.commits.slice(2).every(request => request.overwriteLegacy && request.expectedPairVersion === 'version'))
})

test('linked matching counts every part of a whole video and excludes protected parts from the legacy choice', async () => {
  const legacyId = toTrack(first, first.parts[1]).id
  const protectedId = toTrack(first, first.parts[2]).id
  const fixture = native({legacyIds: [legacyId, protectedId], protectedIds: [protectedId]})
  seedLinked(fixture.folder)
  const view = mount(LinkedFolderView, {playlist: associated, onUnlink() {}})
  enter(view)
  fireEvent.click(check(view, first.title))
  fireEvent.click(matchButton())
  const dialog = within(await within(document.body).findByRole('dialog', {name: '匹配前确认'}))
  assert.ok(dialog.getByText('本次共选 3 首曲目：1 首来自旧版本（无法区分手动或自动匹配），另有 1 首已手动修改信息或歌词，将自动保留并跳过。'))
  assert.ok(fixture.legacyChecks[0].includes(legacyId))
  assert.equal(fixture.starts.length, 0)
  assert.equal(fixture.detailReads.length, 0)

  fireEvent.click(dialog.getByRole('button', {name: '重新匹配旧记录'}))
  await waitFor(() => assert.equal(fixture.starts.length, 1))
  assert.equal(fixture.starts[0].overwriteLegacy, true)
  assert.equal(fixture.starts[0].tracks, undefined)
})

test('a protected legacy track does not trigger confirmation and is skipped', async () => {
  const track = toTrack(first, first.parts[0])
  const fixture = native({matchTracks: true, legacyIds: [track.id], protectedIds: [track.id]})
  const view = mount(VideoPartsList, {tracks: [track]})
  enter(view)
  fireEvent.click(view.getByRole('button', {name: '全选'}))
  fireEvent.click(matchButton())
  await within(page).findByText('保留已有 1', {exact: false})
  assert.equal(within(document.body).queryByRole('dialog'), null)
  assert.equal(fixture.commits.length, 0)
})

const openAutoMatchMenu = (track, actions = {}) => {
  act(() => useTrackActions.setState({menu: {track, x: 16, y: 16, editLyrics: true, ...actions}}))
  return within(document.body).queryByRole('menuitem', {name: '自动匹配'})
}

test('single-track auto-match bypasses confirmation, blocks duplicate starts, and refreshes saved metadata and lyrics', async t => {
  const track = toTrack(first, first.parts[0])
  let finish
  const fixture = native({protectedIds: [track.id], save: () => new Promise(resolve => (finish = resolve))})
  const portal = within(document.body)
  const changes = []
  const lyrics = []
  const changed = () => changes.push(true)
  const lyricUpdated = event => lyrics.push(event.detail)
  window.addEventListener('bilimusic-data-changed', changed)
  window.addEventListener('bilimusic-lyrics-updated', lyricUpdated)
  t.after(() => {
    window.removeEventListener('bilimusic-data-changed', changed)
    window.removeEventListener('bilimusic-lyrics-updated', lyricUpdated)
    usePlayerStore.setState({current: null})
  })
  usePlayerStore.setState({current: track})
  client.setQueryData(accountQueryKey('library'), [track])
  mount(TrackActionsHost)

  fireEvent.click(openAutoMatchMenu(track))
  assert.equal(portal.queryByRole('menu'), null)
  assert.equal(portal.queryByRole('dialog'), null)
  assert.equal(portal.getByRole('status').textContent, `正在自动匹配「${track.title}」…`)
  await waitFor(() => assert.ok(finish))
  assert.equal(openAutoMatchMenu(track).disabled, true)
  assert.equal(fixture.snapshots.length, 1)
  assert.deepEqual(fixture.snapshots[0], {trackId: track.id, allowMissing: true, overwriteLegacy: true, forceOverwrite: true})
  const [request] = fixture.commits
  assert.equal(request.forceOverwrite, true)
  assert.equal(request.overwriteLegacy, true)
  assert.equal(request.expectedSession, 'fixture-session')
  assert.equal(request.expectedPairVersion, 'version')
  assert.equal(request.expectedLyricToken, 'manual-token')
  assert.equal(fixture.legacyChecks.length, 0)
  await act(async () => finish(true))

  const toast = await portal.findByRole('button', {name: `已自动匹配：${track.title} - 乐队`})
  assert.equal(usePlayerStore.getState().current.artist, '乐队')
  assert.deepEqual(changes, [true])
  assert.equal(lyrics[0].trackId, track.id)
  assert.equal(lyrics[0].selectedManually, false)
  assert.equal(client.getQueryState(accountQueryKey('library')).isInvalidated, true)
  assert.equal(portal.getByRole('menuitem', {name: '自动匹配'}).disabled, false)
  fireEvent.click(toast)
  assert.equal(toast.isConnected, false)
})

test('single-track auto-match resolves linked single-part IDs and applies menu availability rules', async () => {
  const single = video('BV0000000073', '独唱', [part(31, 1, '独唱')])
  const track = {...toTrack(single, single.parts[0]), id: `linked:${single.bvid}`, source: {provider: 'bilibili', bvid: single.bvid, cid: 0, page: 1}}
  const linkedVideo = {multipart: false, onRemove() {}}
  const fixture = native({onRead: () => single})
  mount(TrackActionsHost)
  assert.equal(openAutoMatchMenu(track, {linkedVideo: {...linkedVideo, multipart: true}}), null)
  assert.equal(openAutoMatchMenu({...track, sourceExpired: true}, {linkedVideo}).disabled, true)
  act(() => useOfflinePlayback.setState({offline: true}))
  assert.equal(openAutoMatchMenu(track, {linkedVideo}).disabled, true)
  act(() => useOfflinePlayback.setState({offline: false}))
  fireEvent.click(openAutoMatchMenu(track, {linkedVideo}))
  await within(document.body).findByRole('button', {name: '已自动匹配：独唱 - 乐队'})
  assert.deepEqual(fixture.detailReads, [single.bvid])
  assert.equal(fixture.commits[0].newTrack.cid, 31)
  assert.equal(fixture.commits[0].trackId, `bilibili:${single.bvid}:31`)
})

test('single-track auto-match reports unmatched, conflict and provider failure outcomes', async () => {
  const track = toTrack(first, first.parts[0])
  const portal = within(document.body)
  mount(TrackActionsHost)
  for (const [options, message] of [
    [{search: () => ({candidates: []})}, `未找到「${track.title}」的匹配歌曲或歌词`],
    [{save: () => false}, `「${track.title}」刚刚被修改，请重试自动匹配`],
    [{search: () => ({candidates: [], warning: '连接超时'})}, '自动匹配失败：连接超时，请重试']
  ]) {
    clearMocks()
    native(options)
    fireEvent.click(openAutoMatchMenu(track))
    assert.equal((await portal.findByRole('button', {name: message})).textContent, message)
  }
})

test('an account switch during single-track matching prevents a late commit and clears the toast', async () => {
  const track = toTrack(first, first.parts[0])
  let finish
  const fixture = native({search: () => new Promise(resolve => (finish = resolve))})
  mount(TrackActionsHost)
  fireEvent.click(openAutoMatchMenu(track))
  await waitFor(() => assert.ok(finish))
  await act(async () => {
    advanceAccountEpoch()
    finish({candidates: []})
  })
  assert.equal(fixture.commits.length, 0)
  assert.equal(document.querySelector('.track-auto-match-toast'), null)
})

test('linked favorites keep parent and child checkboxes in sync and persist partial selection after collapse', async () => {
  const fixture = native()
  seedLinked(fixture.folder)
  const view = mount(LinkedFolderView, {playlist: associated, onUnlink() {}})
  enter(view)
  const parent = check(view, first.title)
  fireEvent.click(parent)
  assert.ok(view.getByText('已选 1 个视频（全部分 P）'))
  assert.ok(view.getByText(/含 3 个分 P/))
  expand(view, first.title)
  const group = await view.findByRole('group', {name: `${first.title} 的分 P`})
  assert.equal(group.closest('[inert]'), null)
  const children = await within(group).findAllByRole('checkbox')
  assert.deepEqual(
    children.map(input => input.checked),
    [true, true, true]
  )
  assert.equal(within(group).queryByRole('button', {name: '多选'}), null)
  assert.equal(view.container.querySelectorAll('.track-selection-toolbar').length, 1)

  fireEvent.click(children[0])
  fireEvent.click(children[2])
  assert.equal(parent.indeterminate, true)
  assert.equal(parent.getAttribute('aria-checked'), 'mixed')
  assert.ok(view.getByText('已选 1 个分 P'))
  fireEvent.click(view.getByRole('button', {name: `收起 ${first.title} 的分 P`}))
  assert.equal(parent.indeterminate, true)
  expand(view, first.title)
  await view.findByRole('checkbox', {name: '选择 城市漫游'})
  assert.deepEqual(
    first.parts.map(part => check(view, part.title).checked),
    [false, true, false]
  )
  fireEvent.click(matchButton())
  await waitFor(() => assert.equal(fixture.starts.length, 1))
  assert.equal(within(document.body).queryByRole('dialog'), null)
  assert.deepEqual(fixture.starts[0].bvids, [first.bvid])
  assert.deepEqual(
    fixture.starts[0].tracks.map(track => track.cid),
    [12]
  )

  fireEvent.click(parent)
  assert.deepEqual(
    first.parts.map(part => check(view, part.title).checked),
    [true, true, true]
  )
  fireEvent.click(parent)
  assert.deepEqual(
    first.parts.map(part => check(view, part.title).checked),
    [false, false, false]
  )
  assert.equal(parent.indeterminate, false)
  for (const part of first.parts) fireEvent.click(check(view, part.title))
  assert.equal(parent.indeterminate, false)
  assert.equal(parent.checked, true)
})

test('linked actions combine an unresolved whole video with exact part choices, and removal explains its video scope', async t => {
  const fixture = native()
  seedLinked(fixture.folder)
  const playNext = t.mock.method(usePlayerStore.getState(), 'playNext', () => {})
  const view = mount(LinkedFolderView, {playlist: associated, onUnlink() {}})
  enter(view)
  fireEvent.click(check(view, first.title))
  assert.ok(view.getByText('已选 1 个视频（全部分 P）'))
  fireEvent.click(matchButton())
  await waitFor(() => assert.equal(fixture.starts.length, 1))
  assert.deepEqual(fixture.starts[0].bvids, [first.bvid])
  assert.equal(fixture.starts[0].tracks, undefined)

  expand(view, second.title)
  fireEvent.click(await view.findByRole('checkbox', {name: '选择 春风'}))
  assert.ok(view.getByText('已选 1 个视频（全部分 P） · 1 个分 P'))
  assert.equal(check(view, second.title).indeterminate, true)
  fireEvent.click(matchButton())
  await waitFor(() => assert.equal(fixture.starts.length, 2))
  assert.deepEqual(fixture.starts[1].bvids, [first.bvid, second.bvid])
  assert.deepEqual(
    fixture.starts[1].tracks.map(track => track.cid),
    [22]
  )

  bulk('下一首播放')
  await waitFor(() => assert.equal(playNext.mock.calls.length, 1))
  assert.deepEqual(cids(playNext.mock.calls[0].arguments[0]), [11, 12, 13, 22])
  bulk('加入歌单')
  await waitFor(() => assert.ok(useTrackActions.getState().adding))
  assert.deepEqual(cids(useTrackActions.getState().adding.items.map(item => item.track)), [11, 12, 13, 22])
  bulk('下载所选')
  await waitFor(() => assert.ok(useDownloadRequest.getState().request))
  assert.deepEqual(cids(useDownloadRequest.getState().request.tracks), [11, 12, 13, 22])

  bulk('移除所选')
  const dialog = within(document.body).getByRole('dialog', {name: '从 B 站收藏夹移除'})
  assert.ok(within(dialog).getByText(/2 个完整视频及其全部分 P/))
  assert.ok(within(dialog).getByText(/只勾选了其中几个分 P，也会移除整个视频/))
  fireEvent.click(within(dialog).getByRole('button', {name: '移除视频'}))
  await waitFor(() => assert.equal(fixture.removals.length, 1))
  assert.deepEqual(fixture.removals[0].bvids, [first.bvid, second.bvid])
  await view.findByText('已选 0 个视频')
})

test('saved collection sends all known and deferred parts for collapsed rows and exact parts for selected children', async t => {
  const fixture = native({deferred: [second.bvid]})
  await seedCollection()
  const playNext = t.mock.method(usePlayerStore.getState(), 'playNext', () => {})
  const view = mount(CollectionDetail, {item, onBack() {}})
  enter(view)
  fireEvent.click(check(view, first.title))
  fireEvent.click(check(view, second.title))
  assert.ok(view.getByText('已选 1 个视频（全部分 P） · 3 个分 P'))
  fireEvent.click(matchButton())
  await within(page).findByText('保留已有 5', {exact: false})
  assert.deepEqual(matchIds(fixture), [11, 12, 13, 21, 22])
  assert.deepEqual(fixture.detailReads, [second.bvid])

  expand(view, first.title)
  const group = await view.findByRole('group', {name: `${first.title} 的分 P`})
  assert.equal(group.closest('[inert]'), null)
  assert.equal(within(group).queryByRole('button', {name: '多选'}), null)
  assert.equal(view.container.querySelectorAll('.track-selection-toolbar').length, 1)
  assert.deepEqual(
    within(group)
      .getAllByRole('checkbox')
      .map(input => input.checked),
    [true, true, true]
  )
  fireEvent.click(check(view, '海边来信'))
  fireEvent.click(check(view, '夜车'))
  assert.equal(check(view, first.title).indeterminate, true)
  assert.equal(check(view, first.title).getAttribute('aria-checked'), 'mixed')
  assert.ok(view.getByText('已选 1 个视频（全部分 P） · 1 个分 P'))

  fireEvent.click(check(view, second.title))
  fireEvent.click(matchButton())
  await within(page).findByText('保留已有 1', {exact: false})
  assert.deepEqual(matchIds(fixture).slice(5), [12])
  bulk('下一首播放')
  await waitFor(() => assert.equal(playNext.mock.calls.length, 1))
  assert.deepEqual(cids(playNext.mock.calls[0].arguments[0]), [12])
  bulk('加入歌单')
  await waitFor(() => assert.ok(useTrackActions.getState().adding))
  assert.deepEqual(cids(useTrackActions.getState().adding.items.map(item => item.track)), [12])
  bulk('下载所选')
  await waitFor(() => assert.ok(useDownloadRequest.getState().request))
  assert.deepEqual(cids(useDownloadRequest.getState().request.tracks), [12])

  fireEvent.click(view.getByRole('button', {name: '全选'}))
  assert.equal(check(view, first.title).checked, true)
  fireEvent.click(view.getByRole('button', {name: '取消全选'}))
  assert.equal(check(view, first.title).checked, false)
  assert.equal(within(page).queryByRole('button', {name: '自动匹配'}), null)
})

test('late part resolution after an account switch cannot start matching tracks', async () => {
  let finish
  const fixture = native({
    deferred: [second.bvid],
    onRead: () =>
      new Promise(resolve => {
        finish = resolve
      })
  })
  await seedCollection()
  const view = mount(CollectionDetail, {item, onBack() {}})
  enter(view)
  fireEvent.click(check(view, second.title))
  fireEvent.click(matchButton())
  await waitFor(() => assert.ok(finish))
  await act(async () => {
    advanceAccountEpoch()
    finish(second)
  })
  assert.deepEqual(fixture.snapshots, [])
})

test('large screen collections can batch match multiple individual parts', async () => {
  const fixture = native()
  await seedCollection()
  const view = mount(LargeCollection, {item, onMore() {}, navigate() {}})
  enter(view)
  fireEvent.click(view.getByRole('checkbox', {name: /海边来信/}))
  fireEvent.click(view.getByRole('checkbox', {name: /夜车/}))
  assert.ok(view.getByText('已选 2 个分 P'))
  fireEvent.click(matchButton())
  await within(page).findByText('保留已有 2', {exact: false})
  assert.deepEqual(matchIds(fixture), [11, 13])
})
