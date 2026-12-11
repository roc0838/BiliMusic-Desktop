import assert from 'node:assert/strict'
import test from 'node:test'
import {readFile} from 'node:fs/promises'
import {transform} from 'esbuild'
const original = await readFile('src/features/library/TrackActions.tsx', 'utf8')
const states = [],
  effects = []
let playlistId,
  index = 0,
  resolveSave
const track = {id: 'bilibili:BV1oldAccount:42', source: {provider: 'bilibili', bvid: 'BV1oldAccount', cid: 42, page: 1}, title: '旧账号歌曲'}
const scope = {
  useState(initial) {
    const slot = index++
    states[slot] = initial
    return [
      states[slot],
      value => {
        states[slot] = typeof value === 'function' ? value(states[slot]) : value
      }
    ]
  },
  useRef(initial) {
    return {current: initial}
  },
  useEffect(fn) {
    effects.push(fn)
  },
  useLayoutEffect(fn) {
    effects.push(fn)
  },
  useOverlayDismiss() {},
  useVisibilityRules() {
    return []
  },
  useOfflinePlayback() {
    return {offline: false, library: null}
  },
  offlineUnavailable() {
    return false
  },
  useTrackAutoMatch: () => ({matching: new Set()}),
  useQueryClient() {
    return {invalidateQueries: async () => {}}
  },
  videoDescriptionBvid: () => track.source.bvid,
  FAVORITES_PLAYLIST_ID: 'system:favorites',
  useTrackActions: Object.assign(() => ({menu: {track, playlistId, x: 0, y: 0}, adding: null}), {setState() {}}),
  saveLibraryTrack() {
    return new Promise(resolve => {
      resolveSave = resolve
    })
  },
  createPortal: value => value,
  usePlayerStore: {getState: () => ({})},
  React: {createElement: (type, props, ...children) => ({type, props: props || {}, children}), Fragment: 'fragment'},
  accountEpoch: () => 0,
  window: new EventTarget(),
  document: new EventTarget()
}
const icons = ['Download', 'FileText', 'FolderPlus', 'ListMusic', 'ListVideo', 'MoreHorizontal', 'Pencil', 'Play', 'Sparkles', 'Trash2']
const components = ['DownloadDialogHost', 'MetadataDialog', 'PlaylistPicker', 'ExtensionCommands']
for (const key of [...icons, ...components]) scope[key] = key
scope.document.body = {}
scope.commandErrorMessage = String
const source =
  original
    .replace(/^import .*$/gm, '')
    .replace(/^export \{.*$/gm, '')
    .replace(/export /g, '') + '\nreturn TrackActionsHost;'
const js = (await transform(source, {loader: 'tsx', jsx: 'transform'})).code
const component = new Function(...Object.keys(scope), js)(...Object.values(scope))
function nodes(v) {
  if (!v || typeof v !== 'object') {
    return []
  }
  if (Array.isArray(v)) {
    return v.flatMap(nodes)
  }
  return [v, ...(v.children || []).flatMap(nodes)]
}
test('a late song edit cannot open after the account changes', async () => {
  const tree = component()
  for (const effect of effects) effect()
  const edit = nodes(tree).find(n => n.type === 'button' && n.children.includes('编辑歌曲信息'))
  assert(edit)
  edit.props.onClick()
  scope.window.dispatchEvent(new Event('bilimusic-account-changing'))
  assert.equal(states[0], null)
  resolveSave(track)
  await new Promise(setImmediate)
  assert.equal(states[0], null)
})

test('track menus keep video actions outside playlists and only offer removal for custom playlists', () => {
  const labels = id => {
    playlistId = id
    index = 0
    return nodes(component())
      .filter(node => node.props?.role === 'menuitem')
      .flatMap(node => node.children.filter(child => typeof child === 'string'))
  }
  assert.deepEqual(
    labels().filter(label => ['播放', '查看简介'].includes(label)),
    ['播放', '查看简介']
  )
  for (const id of ['system:favorites', 'custom']) {
    const items = labels(id)
    assert.ok(items.includes('下一首播放'))
    assert.equal(items.includes('从当前歌单移除'), id === 'custom')
    assert.ok(!items.some(label => ['播放', '查看简介', '取消喜欢'].includes(label)))
  }
})
