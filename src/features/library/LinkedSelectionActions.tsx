import {ConfirmRemovalDialog} from '../../shared/ConfirmRemovalDialog'
import {useEffect, useRef, useState, type ReactNode} from 'react'
import {Download, FolderPlus, ListPlus, Sparkles, Trash2} from '../../shared/icons'
import {FloatingListAction, FloatingListActions} from '../../shared/FloatingListActions'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, removeLinkedVideos} from '../../services/desktopApi'
import type {LinkedFolder} from '../../domain/bilibili'
import type {Track} from '../../domain/track'
import {chooseDownload} from '../downloads/downloadRequest'
import {downloadSelectionMessage, prepareDownloadSelection} from '../downloads/downloadSelection'
import {playbackIntent, usePlayerStore} from '../player/playerStore'
import {chooseTrackPlaylist} from './trackActionStore'
import {useTrackSelection} from './useTrackSelection'
import {resolveSelectedTracks} from './linkedSelection'
import {selectionScope, type MultipartSelection} from './useMultipartSelection'
import {useLinkedMatchControls} from './LinkedMatchControls'
export {LinkedMatchStatus} from './LinkedMatchControls'

export function LinkedSelectionActions({
  folderId,
  selection,
  total,
  onFolderChanged,
  onChoosePlaylist = chooseTrackPlaylist,
  toolbarClass = 'track-selection-controls',
  renderToolbar
}: {
  readonly folderId: number
  readonly selection: Pick<ReturnType<typeof useTrackSelection>, 'selected' | 'selecting' | 'all' | 'exit' | 'forget'> | MultipartSelection
  readonly total: number
  readonly onFolderChanged: (folder: LinkedFolder) => void
  readonly onChoosePlaylist?: (tracks: Track[]) => void
  readonly toolbarClass?: string
  readonly renderToolbar?: (controls: ReactNode) => ReactNode
}) {
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const matching = useLinkedMatchControls(folderId)
  const [confirmed, setConfirmed] = useState<string[]>()
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const run = async (action: () => Promise<void>) => {
    const epoch = accountEpoch()
    setBusy(true)
    setMessage('')
    try {
      await action()
    } catch (cause) {
      if (alive.current && epoch === accountEpoch()) setMessage(commandErrorMessage(cause))
    } finally {
      if (alive.current && epoch === accountEpoch()) setBusy(false)
    }
  }
  const apply = (target: 'queue' | 'playlist' | 'download') =>
    run(async () => {
      const epoch = accountEpoch()
      const intent = playbackIntent()
      const current = () => alive.current && epoch === accountEpoch()
      const result = await resolveSelectedTracks(selection.selected, current)
      if (!result || !current()) return
      const {tracks, failed} = result
      if (target === 'download') {
        const download = await prepareDownloadSelection(tracks, undefined, current)
        if (!download || !current()) return
        chooseDownload(download.tracks)
        setMessage(downloadSelectionMessage(failed + download.failed, download.tracks.length))
        return
      }
      if (tracks.length) {
        if (target === 'playlist') onChoosePlaylist(tracks)
        else if (intent === playbackIntent()) {
          usePlayerStore.getState().playNext(tracks)
          setMessage(`已将 ${tracks.length} 首设为下一首播放`)
        }
      }
      if (failed) setMessage(`${failed} 个视频未能读取可用分 P。`)
    })
  const remove = async (ids: string[], current: () => boolean) => {
    const result = await removeLinkedVideos(folderId, ids)
    if (!current()) return
    onFolderChanged(result.folder)
    selection.forget(result.removed)
    if (result.failed.length) {
      setConfirmed(result.failed.map(item => item.bvid))
      throw new Error(`已移除 ${result.removed.length} 个，失败 ${result.failed.length} 个：${result.failed[0].message}`)
    }
    setMessage(`已从 B 站收藏夹移除 ${result.removed.length} 个视频`)
  }
  const videoIds = [...new Set(selection.selected.map(track => track.source.bvid))]
  const allSelected = 'allSelected' in selection ? selection.allSelected : videoIds.length === total
  const scope = selection.selected.length ? selectionScope(selection.selected) : '0 个视频'
  const controls = (
    <div className={toolbarClass} role="group" aria-label="视频选择">
      <button type="button" className="ui-btn ui-btn-ghost" data-focus="linked-select-all" onClick={selection.all} disabled={!total || busy}>
        {allSelected && total > 0 ? '取消全选' : '全选'}
      </button>
      <span role="status">已选 {scope}</span>
      <button
        type="button"
        className="ui-btn ui-btn-ghost track-selection-done"
        data-focus="linked-selection-done"
        disabled={busy}
        onClick={() => {
          setMessage('')
          matching.cancel()
          selection.exit()
        }}
      >
        完成
      </button>
    </div>
  )
  const feedback = busy ? '正在处理…' : matching.error || message
  return (
    <>
      {renderToolbar ? renderToolbar(controls) : selection.selecting && controls}
      {selection.selecting && videoIds.length > 0 && (
        <FloatingListActions label="视频批量操作">
          <FloatingListAction label="下一首播放" short="下一首" icon={<ListPlus />} data-focus="linked-play-next" disabled={busy} onClick={() => void apply('queue')} />
          <FloatingListAction label="加入歌单" short="加歌单" icon={<FolderPlus />} data-focus="linked-add-to-playlist" disabled={busy} onClick={() => void apply('playlist')} />
          <FloatingListAction label="下载所选" short="下载" icon={<Download />} data-focus="linked-download" disabled={busy} onClick={() => void apply('download')} />
          <FloatingListAction
            label="自动匹配"
            short="匹配"
            icon={<Sparkles />}
            data-focus="linked-auto-match"
            title="同时匹配歌曲信息与歌词"
            disabled={busy || !matching.canStart}
            onClick={() => {
              setMessage('')
              const exact = selection.selected.filter(track => !track.resolveParts && track.source.cid > 0)
              void matching.start(selection.selected, false, exact)
            }}
          />
          <FloatingListAction danger label="移除所选" short="移除" icon={<Trash2 />} data-focus="linked-remove-selected" title="每次最多移除 50 个视频" disabled={busy || videoIds.length > 50} onClick={() => setConfirmed(videoIds)} />
        </FloatingListActions>
      )}
      {selection.selecting && feedback && (
        <p className="batch-message" role="status">
          {feedback}
        </p>
      )}
      {matching.dialog}
      {confirmed && (
        <ConfirmRemovalDialog title="从 B 站收藏夹移除" confirmLabel="移除视频" onClose={() => setConfirmed(undefined)} onConfirm={current => remove(confirmed, current)}>
          从 B 站收藏夹移除 {confirmed.length} 个完整视频及其全部分 P？即使只勾选了其中几个分 P，也会移除整个视频。
        </ConfirmRemovalDialog>
      )}
    </>
  )
}
