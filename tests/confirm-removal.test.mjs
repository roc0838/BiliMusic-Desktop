import assert from 'node:assert/strict'
import {test} from 'node:test'
import {componentHooks, loadComponent} from './helpers/component-fixture.mjs'

const hooks = componentHooks()
const dialogHooks = componentHooks()
const client = {invalidateQueries: async () => {}}
const query = {data: {items: [{bvid: 'season:10:12'}], folders: []}}
const queryMocks = {useQueryClient: () => client, useQuery: () => query}
const calls = []
const changeCollection = async (...args) => {
  calls.push(args)
}
const removeTrackFromPlaylist = async (...args) => {
  calls.push(args)
}
const commandErrorMessage = cause => cause.message
const track = {id: 'track:1', title: '测试歌曲', source: {provider: 'bilibili', bvid: 'BVtest'}}
const item = {bvid: 'season:10:12', title: '测试合集'}
const menu = {track, playlistId: 'playlist-1'}
let menuOpen = true

const {ConfirmRemovalDialog} = await loadComponent('src/shared/ConfirmRemovalDialog.tsx', {
  react: dialogHooks.react,
  '../services/desktopApi': {commandErrorMessage},
  '../services/accountScope': {accountEpoch: () => 1},
  './CollectionDialog': {CollectionDialog: 'collection-dialog'}
})
const {CollectionRemovalDialog} = await loadComponent('src/features/collections/CollectionRemovalDialog.tsx', {
  '@tanstack/react-query': queryMocks,
  '../../shared/ConfirmRemovalDialog': {ConfirmRemovalDialog},
  '../../services/collections': {changeCollection}
})
const collectionMocks = {
  react: hooks.react,
  '@tanstack/react-query': queryMocks,
  '../../shared/ActionMenu': {ActionMenu: 'action-menu'},
  '../../shared/CollectionDialog': {CollectionDialog: 'collection-dialog'},
  './CollectionRemovalDialog': {CollectionRemovalDialog},
  '../../shared/icons': Object.fromEntries(['Play', 'FolderInput', 'Bookmark', 'Folder', 'Check', 'ChevronDown', 'ChevronRight', 'UserRoundPlus', 'UserRoundMinus', 'FolderPlus', 'Pencil', 'Plus'].map(name => [name, 'svg'])),
  '../../services/collections': {changeCollection},
  '../../services/desktopApi': {commandErrorMessage},
  './CollectionFolderControls': {FolderEditor: 'folder-editor'}
}
const {CollectionMenu} = await loadComponent('src/features/collections/CollectionMenu.tsx', collectionMocks)
const {CreatorActions} = await loadComponent('src/features/collections/CreatorTools.tsx', {
  ...collectionMocks,
  './FollowingImport': {},
  '../library/HubToolbar': {}
})
const {TrackActionsHost} = await loadComponent('src/features/library/TrackActions.tsx', {
  react: hooks.react,
  'react-dom': {createPortal: node => node},
  '@tanstack/react-query': queryMocks,
  '../../shared/ConfirmRemovalDialog': {ConfirmRemovalDialog},
  '../../shared/CollectionDialog': {CollectionDialog: 'collection-dialog'},
  '../../shared/useOverlayDismiss': {useOverlayDismiss() {}},
  '../video/VideoDescription': {videoDescriptionBvid() {}},
  '../player/offlinePlayback': {useOfflinePlayback() {}, offlineUnavailable: () => false},
  '../../shared/VisibilityControls': {},
  '../../services/contentVisibility': {useVisibilityRules() {}},
  '../plugins/Contributions': {ExtensionCommands: 'extension-commands'},
  '../../shared/icons': Object.fromEntries(['Captions', 'Download', 'FileText', 'FolderPlus', 'ListMusic', 'ListVideo', 'Pencil', 'Play', 'RefreshCw', 'Sparkles', 'Trash2'].map(name => [name, 'svg'])),
  '../../services/desktopApi': {removeTrackFromPlaylist, FAVORITES_PLAYLIST_ID: 'favorites', commandErrorMessage},
  '../downloads/DownloadDialog': {DownloadDialogHost: 'download-host'},
  '../downloads/downloadRequest': {},
  '../downloads/downloadSelection': {},
  '../lyrics/TrackLyricsDialog': {},
  '../player/playerStore': {},
  './MetadataDialog': {},
  './PlaylistPicker': {},
  './editableTrack': {},
  './TrackMenuButton': {},
  './useTrackAutoMatch': {useTrackAutoMatch: () => ({matching: new Set()})},
  './trackActionStore': {
    useTrackActions: Object.assign(() => ({menu: menuOpen ? menu : null, adding: null}), {
      setState: () => {
        menuOpen = false
      }
    })
  }
})

function find(tree, predicate) {
  if (!tree || typeof tree !== 'object') return
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const match = find(child, predicate)
      if (match) return match
    }
  } else {
    return predicate(tree) ? tree : find(tree.props?.children, predicate)
  }
}

function button(tree, label) {
  return find(tree, node => node.type === 'button' && [].concat(node.props.children).includes(label))
}

function setup(t) {
  calls.length = 0
  const previous = globalThis.window
  const previousDocument = globalThis.document
  globalThis.document = {body: {}}
  globalThis.window = new EventTarget()
  t.after(() => {
    dialogHooks.unmount()
    hooks.unmount()
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  })
}

for (const scenario of [
  {name: 'removing a playlist track', render: TrackActionsHost, label: '从当前歌单移除', confirm: '移除歌曲', args: [menu.playlistId, track.id]},
  {name: 'removing a collection', render: () => CollectionMenu({item}), label: '取消收藏', confirm: '取消收藏', args: ['remove', item.bvid]},
  {name: 'unfollowing a creator', render: () => CreatorActions({item: {bvid: 'up:10', title: '测试 UP 主'}, folders: []}), label: '取消关注', confirm: '取消关注', args: ['remove', 'up:10']}
]) {
  test(`${scenario.name} waits for explicit confirmation`, async t => {
    setup(t)
    menuOpen = true
    const render = () => hooks.render(scenario.render)
    const tree = render()
    const actions = find(tree, node => node.type === 'action-menu')?.props.children(() => {}) ?? tree
    button(actions, scenario.label).props.onClick()
    assert.deepEqual(calls, [])
    const pending = find(render(), node => node.type === CollectionRemovalDialog || node.type === ConfirmRemovalDialog)
    assert.ok(pending)
    const request = pending.type === CollectionRemovalDialog ? CollectionRemovalDialog(pending.props) : pending
    const dialog = dialogHooks.render(() => ConfirmRemovalDialog(request.props))
    dialogHooks.commit()
    const confirm = button(dialog, scenario.confirm)
    confirm.props.onClick()
    confirm.props.onClick()
    await Promise.resolve()
    assert.deepEqual(calls, [scenario.args])
  })
}

test('a failed removal keeps the dialog open and allows retry', async t => {
  setup(t)
  const onClose = t.mock.fn()
  let failRemoval
  const onConfirm = t.mock.fn(
    () =>
      new Promise((_resolve, reject) => {
        failRemoval = reject
      })
  )
  const render = () => dialogHooks.render(() => ConfirmRemovalDialog({title: '移除', confirmLabel: '确认移除', onClose, onConfirm}))
  const dialog = render()
  dialogHooks.commit()
  button(dialog, '确认移除').props.onClick()
  assert.equal(dialog.props.canClose(), false)
  failRemoval(new Error('操作失败'))
  await Promise.resolve()
  assert.equal(onClose.mock.callCount(), 0)
  const recovered = render()
  assert.equal(recovered.props.canClose(), true)
  assert.equal(find(recovered, node => node.props?.role === 'alert').props.children, '操作失败')
  button(recovered, '确认移除').props.onClick()
  assert.equal(onConfirm.mock.callCount(), 2)
})
