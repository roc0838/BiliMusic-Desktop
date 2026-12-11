import {ConfirmRemovalDialog} from '../../shared/ConfirmRemovalDialog'
import {BatchMatchButton} from './BatchMatchButton'
import {LinkedMatchButton} from './LinkedMatchControls'
import {accountEpoch} from '../../services/accountScope'
import {useEffect, useRef, useState} from 'react'
import {FloatingListAction, FloatingListActions} from '../../shared/FloatingListActions'
import {Download, EyeOff, FolderPlus, ListPlus, Trash2} from '../../shared/icons'
import type {Track} from '../../domain/track'
import {commandErrorMessage} from '../../services/desktopApi'
import {useDownloadBatch} from '../downloads/downloadBatch'
import {chooseDownload} from '../downloads/downloadRequest'
import {downloadSelectionMessage, prepareDownloadSelection} from '../downloads/downloadSelection'
import type {ResolveSelectedTracks} from './linkedSelection'
import {playbackIntent, usePlayerStore} from '../player/playerStore'
import {chooseTrackPlaylist} from './trackActionStore'

export function useTrackSelection(tracks: Track[]) {
  const [selecting, setSelecting] = useState(false)
  const [ids, setIds] = useState<Set<string>>(() => new Set())
  const selected = tracks.filter(track => ids.has(track.id))
  const toggle = (id: string) =>
    setIds(existing => {
      const next = new Set(existing)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const exit = () => {
    setSelecting(false)
    setIds(new Set())
  }
  return {
    selecting,
    ids,
    selected,
    toggle,
    exit,
    forget: (removed: string[]) => {
      const exclude = new Set(removed)
      setIds(existing => new Set([...existing].filter(id => !tracks.some(track => track.id === id && exclude.has(track.source.bvid)))))
    },
    enter: () => setSelecting(true),
    enterWith: (id: string) => {
      setSelecting(true)
      setIds(new Set([id]))
    },
    all: () => setIds(selected.length === tracks.length ? new Set() : new Set(tracks.map(track => track.id)))
  }
}

export function BatchTrackActions({
  selection,
  total,
  allSelected,
  selectionStatus,
  toolbarClass = 'track-selection-controls',
  resolveTracks,
  allowNewTracks = false,
  onRemove,
  onDelete,
  onHide,
  onMatched,
  downloadScope,
  allowAutoMatch = false,
  linkedFolderId,
  onChoosePlaylist = chooseTrackPlaylist
}: {
  readonly selection: Pick<ReturnType<typeof useTrackSelection>, 'selected' | 'all' | 'exit'>
  readonly allSelected?: boolean
  readonly selectionStatus?: string
  readonly toolbarClass?: string
  readonly resolveTracks?: ResolveSelectedTracks
  readonly allowNewTracks?: boolean
  readonly total: number
  readonly allowAutoMatch?: boolean
  readonly linkedFolderId?: number
  readonly onChoosePlaylist?: (tracks: Track[]) => void
  readonly downloadScope?: string
  readonly onHide?: (tracks: Track[]) => Promise<void>
  readonly onRemove?: (tracks: Track[]) => Promise<void>
  readonly onDelete?: (tracks: Track[]) => void
  readonly onMatched?: (ids: ReadonlySet<string>) => void
}) {
  const {selected, all, exit} = selection
  const downloading = useDownloadBatch(state => state.busy)
  const [message, setMessage] = useState('')
  const [removing, setRemoving] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState<Track[]>()
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const apply = async (target: 'queue' | 'playlist' | 'download') => {
    const epoch = accountEpoch()
    const intent = playbackIntent()
    const current = () => alive.current && accountEpoch() === epoch
    setRemoving(true)
    setMessage('')
    try {
      const resolved = resolveTracks ? await resolveTracks(selected, current) : {tracks: selected, failed: 0}
      if (!resolved || !current()) return
      const {tracks, failed} = resolved
      if (target === 'download') {
        const result = await prepareDownloadSelection(tracks, downloadScope, current)
        if (!result || !current()) return
        chooseDownload(result.tracks)
        setMessage(downloadSelectionMessage(failed + result.failed, result.tracks.length))
        return
      }
      if (tracks.length) {
        if (target === 'playlist') onChoosePlaylist(tracks)
        else if (intent === playbackIntent()) {
          usePlayerStore.getState().playNext(tracks)
          setMessage(`已将 ${tracks.length} 首设为下一首播放`)
        }
      }
      if (failed) setMessage(`${failed} 个视频未能读取可用分 P`)
    } catch (cause) {
      if (current()) setMessage(commandErrorMessage(cause))
    } finally {
      if (current()) setRemoving(false)
    }
  }
  return (
    <>
      <div className={toolbarClass} role="group" aria-label="曲目选择">
        <button className="ui-btn ui-btn-ghost" data-focus="batch-select-all" onClick={all} disabled={removing}>
          {(allSelected ?? (total > 0 && selected.length === total)) ? '取消全选' : '全选'}
        </button>
        <span role="status">{selectionStatus ?? `已选 ${selected.length} 首`}</span>
        <button className="ui-btn ui-btn-ghost track-selection-done" data-focus="batch-selection-done" onClick={exit} disabled={removing}>
          完成
        </button>
      </div>
      {selected.length > 0 && (
        <FloatingListActions label="曲目批量操作" status={message}>
          <FloatingListAction label="下一首播放" short="下一首" icon={<ListPlus />} disabled={removing} onClick={() => void apply('queue')} />
          <FloatingListAction label="加入歌单" short="加歌单" icon={<FolderPlus />} disabled={removing} onClick={() => void apply('playlist')} />
          {selected.some(track => track.source.provider === 'bilibili') && <FloatingListAction label="下载所选" short="下载" icon={<Download />} disabled={downloading || removing} onClick={() => void apply('download')} />}
          {linkedFolderId ? <LinkedMatchButton folderId={linkedFolderId} tracks={selected} /> : allowAutoMatch && <BatchMatchButton floating tracks={selected} onMatched={onMatched} allowNewTracks={allowNewTracks} resolveTracks={resolveTracks} disabled={removing} />}
          {onHide && (
            <FloatingListAction
              label="隐藏所选"
              short="隐藏"
              icon={<EyeOff />}
              disabled={removing}
              onClick={() => {
                setRemoving(true)
                void onHide(selected)
                  .catch(e => {
                    setMessage(commandErrorMessage(e))
                  })
                  .finally(() => {
                    setRemoving(false)
                  })
              }}
            />
          )}
          {onRemove && <FloatingListAction danger label="移除所选" short="移除" icon={<Trash2 />} disabled={removing} onClick={() => setConfirmRemove(selected)} />}
          {onDelete && <FloatingListAction danger label="删除" short="删除" icon={<Trash2 />} disabled={removing} onClick={() => onDelete(selected)} />}
        </FloatingListActions>
      )}
      {confirmRemove && onRemove && (
        <ConfirmRemovalDialog
          title="从当前歌单移除"
          confirmLabel="移除所选"
          onClose={() => setConfirmRemove(undefined)}
          onConfirm={async current => {
            await onRemove(confirmRemove)
            if (current()) exit()
          }}
        >
          从当前歌单移除已选的 {confirmRemove.length} 首歌曲？
        </ConfirmRemovalDialog>
      )}
    </>
  )
}
