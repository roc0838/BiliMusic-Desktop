import {LocateCurrentButton} from '../../shared/LocateCurrentButton'
import {useListRows} from '../../shared/useListRows'
import {ListActivity, useListDataDuringNavigation, useListReveal} from '../../shared/useListMotion'
import {ListSkeleton} from '../../shared/ListSkeleton'
import {offlineUnavailable, useOfflinePlayback} from '../player/offlinePlayback'
import {accountQueryKey} from '../../services/queryKeys'
import {ListSort, useListSort} from '../../shared/ListSort'
import {sortList} from '../../services/listOrdering'
import {ListSearch, matchesListSearch} from '../../shared/ListSearch'
import {formatDuration} from '../../shared/time'
import {formatPlayCount} from '../../shared/count'
import {useVisibleVideoPages} from '../../shared/useVisibleVideoPages'
import {VideoAccessBadge} from '../../shared/VideoAccessBadge'
import {favoriteVideoExpired, favoriteVideoTrack} from '../../services/mediaSources'
import {seasonPlaybackQueue} from '../player/playerStore'
import {useContext, useEffect, useMemo, useRef, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {ChevronDown, ChevronRight, ListChecks, Play, Plus, RefreshCw} from '../../shared/icons'
import {changeLinkedVideo, commandErrorMessage, getLinkedFolder, getVideoParts} from '../../services/desktopApi'
import type {FavoriteVideo} from '../../domain/bilibili'
import type {Playlist} from '../../domain/library'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {toTrack} from '../../services/collectionTrack'
import {PlayingMark} from '../../shared/PlayingMark'
import {Artwork} from '../../shared/Artwork'
import {useLocateCurrentRow} from '../../shared/useLocateCurrentRow'
import {TrackMenuButton} from './TrackMenuButton'
import {showTrackMenu} from './trackActionStore'
import {ConfirmRemovalDialog} from '../../shared/ConfirmRemovalDialog'
import {linkedFolderKey} from '../../services/linkedFolders'
import {openBiliVerification} from '../../services/biliRequestStatus'
import {applyLinkedTrackOverrides, useLinkedMatchedCovers, type LinkedTrackOverrides} from '../../services/linkedMatchedCovers'
import {VideoPartsList} from './VideoPartsList'
import {usePlayerStore} from '../player/playerStore'
import {PlaylistMenu} from './PlaylistEntry'
import {useMultipartSelection, type MultipartSelection} from './useMultipartSelection'
import {MultipartSelectionDetails, useMultipartDisclosure} from './MultipartSelectionDetails'
import {LinkedMatchStatus, LinkedSelectionActions} from './LinkedSelectionActions'
import {useLinkedFolderRefresh} from './useLinkedFolderRefresh'
import {TrackSelectionSlot, TrackSelectionToolbar} from './TrackSelectionToolbar'

export function LinkedFolderView({playlist, onUnlink}: {readonly playlist: Playlist & {biliFolderId: number}; readonly onUnlink: () => void}) {
  const {biliFolderId: folderId, name} = playlist
  const client = useQueryClient()
  const offline = useOfflinePlayback()
  const folder = useQuery({queryKey: linkedFolderKey(folderId), queryFn: () => getLinkedFolder(folderId)})
  const {refreshing, refresh, error: refreshError, read, message, pause, paused, canRetry} = useLinkedFolderRefresh(folderId, folder.isPending, offline.offline)
  const refreshedAt = folder.data?.refreshedAt
  const visibleFolder = useListDataDuringNavigation(folder.data, folderId)
  const videoIds = useMemo(() => visibleFolder?.videos.map(video => video.bvid) ?? [], [visibleFolder])
  const matchedCovers = useLinkedMatchedCovers(videoIds)
  const loadingFolder = folder.isLoading || Boolean(folder.data && !visibleFolder)
  const [filter, setFilter] = useState('')
  const sortEntity = `linkedFolder:${folderId}`,
    listSort = useListSort(sortEntity)
  const orderedVideos = sortList(visibleFolder?.videos || [], listSort.rule, video => ({id: video.bvid, name: matchedCovers.byVideo.get(video.bvid)?.title || video.title, date: video.pubtime || listSort.dates[video.bvid], playCount: video.cnt_info?.play ?? listSort.playCounts[video.bvid]}))
  const visibleVideos = orderedVideos.filter(video => matchesListSearch(filter, matchedCovers.byVideo.get(video.bvid)?.title || video.title, matchedCovers.byVideo.get(video.bvid)?.artist ?? undefined, video.bvid))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<string>()
  const [confirm, setConfirm] = useState<FavoriteVideo>()
  const [bvid, setBvid] = useState('')
  const [adding, setAdding] = useState(false)
  const currentBvid = usePlayerStore(state => (state.current?.source.provider === 'bilibili' ? state.current.source.bvid : undefined))
  const list = useRef<HTMLDivElement>(null)
  useListReveal(list, loadingFolder, visibleVideos.length > 0)
  const initialVideo = useRef<string | undefined>(usePlayerStore.getState().current?.source.bvid)
  const playingIndex = visibleVideos.findIndex(video => video.bvid === currentBvid)
  const rendered = useListRows(visibleVideos, `linked-folder:${folderId}`, {through: playingIndex})
  const locate = playingIndex >= 0 ? currentBvid : undefined
  const locateCurrent = useLocateCurrentRow(list, true, locate)
  useEffect(() => {
    if (!folder.data || !initialVideo.current || !folder.data.videos.some(video => video.bvid === initialVideo.current)) return
    const bvid = initialVideo.current
    initialVideo.current = undefined
    setExpanded(value => value || bvid)
  }, [folder.data])

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (cause) {
      setError(commandErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  const addVideo = async (videoId: string) => {
    const epoch = accountEpoch()
    const updated = await changeLinkedVideo(folderId, videoId, true)
    if (epoch !== accountEpoch()) return
    setBvid('')
    setAdding(false)
    client.setQueryData(linkedFolderKey(folderId), updated)
    await client.invalidateQueries({queryKey: accountQueryKey('playlists')})
  }

  const toTrack = (video: (typeof orderedVideos)[number]) => applyLinkedTrackOverrides(favoriteVideoTrack(video), matchedCovers.byVideo.get(video.bvid))
  const queue = orderedVideos.map(toTrack)
  const visibleTracks = visibleVideos.map(toTrack)
  const selection = useMultipartSelection(visibleTracks)
  const folderChanged = (updated: import('../../domain/bilibili').LinkedFolder) => {
    client.setQueryData(linkedFolderKey(folderId), updated)
    void client.invalidateQueries({queryKey: accountQueryKey('playlists')})
  }
  return (
    <section className="library-view linked-folder">
      <header>
        <div>
          <span className="eyebrow">BILIBILI</span>
          <div className="linked-folder-title">
            <h2>{folder.data?.name || name}</h2>
            <span className="sync-label" role="status" title={refreshedAt ? new Date(refreshedAt * 1000).toLocaleString('zh-CN') : undefined}>
              {refreshing ? '正在同步…' : paused ? '同步暂停' : refreshError ? '同步失败' : refreshedAt ? '已同步' : '等待同步'}
            </span>
          </div>
          <p>{folder.data?.videos.length ?? playlist.trackCount} 个视频 · 关联 B 站收藏夹</p>
        </div>
      </header>
      <div className="linked-folder-tools playlist-sticky-toolbar">
        <LinkedSelectionActions
          folderId={folderId}
          total={visibleTracks.length}
          selection={selection}
          onFolderChanged={folderChanged}
          renderToolbar={actions => (
            <TrackSelectionToolbar selecting={selection.selecting} actions={actions}>
              <div className="library-list-toolbar">
                <div className="collection-actions">
                  <button type="button" className="collection-primary" disabled={busy} onClick={() => setAdding(value => !value)}>
                    <Plus size={16} />
                    添加视频
                  </button>
                  <button
                    type="button"
                    className="collection-flat-button"
                    disabled={!visibleTracks.length || busy}
                    onClick={() => {
                      setAdding(false)
                      selection.enter()
                    }}
                  >
                    <ListChecks size={16} />
                    多选
                  </button>
                  <PlaylistMenu playlist={playlist} onRefresh={refresh} onRemoved={onUnlink} />
                </div>
                <div className="library-toolbar-icons">
                  <LocateCurrentButton playingIndex={playingIndex} onLocate={locateCurrent} />
                  <ListSort entity={sortEntity} />
                  <ListSearch query={filter} onChange={setFilter} count={visibleVideos.length} label="搜索歌单中的视频" />
                </div>
              </div>
            </TrackSelectionToolbar>
          )}
        />
        {adding && (
          <form
            className="playlist-management"
            onSubmit={event => {
              event.preventDefault()
              if (!busy && bvid.trim()) void run(() => addVideo(bvid.trim()))
            }}
          >
            {/* eslint-disable-next-line jsx-a11y/no-autofocus -- the add-video form focuses its input when it opens */}
            <input autoFocus value={bvid} onChange={event => setBvid(event.target.value)} aria-label="视频 BV 号" placeholder="输入视频 BV 号" maxLength={32} />
            <button type="submit" className="collection-flat-button" disabled={busy || !bvid.trim()}>
              添加到 B 站收藏夹
            </button>
          </form>
        )}
      </div>
      <LinkedMatchStatus folderId={folderId} refreshPause={pause} />
      {filter.trim() && !visibleVideos.length && <p className="collection-empty">没有匹配的视频</p>}
      {message && (
        <div className="linked-refresh-error" role="status">
          <span>
            {message}
            {!refreshedAt && read > 0 && ` · 已读取 ${read} 个视频`}
          </span>
          {pause?.reason === 'verificationRequired' && (
            <button type="button" className="collection-flat-button" onClick={() => void run(openBiliVerification)}>
              前往 B 站
            </button>
          )}
          <button type="button" className="collection-flat-button" disabled={!canRetry} onClick={() => void refresh()}>
            <RefreshCw size={15} />
            {paused ? '继续' : '重试'}
          </button>
        </div>
      )}
      {confirm && (
        <ConfirmRemovalDialog
          title="从 B 站收藏夹移除"
          confirmLabel="移除视频"
          onClose={() => setConfirm(undefined)}
          onConfirm={async current => {
            const updated = await changeLinkedVideo(folderId, confirm.bvid, false)
            if (current()) folderChanged(updated)
          }}
        >
          移除「{confirm.title || confirm.bvid}」及其全部分 P？该视频也会从对应的 B 站收藏夹移除。
        </ConfirmRemovalDialog>
      )}
      {error && !confirm && (
        <p role="alert" className="inline-error">
          {error}
        </p>
      )}
      {((!visibleFolder && loadingFolder) || (!refreshedAt && refreshing)) && <ListSkeleton wide label={read ? `已读取 ${read} 个视频` : '正在读取收藏夹'} />}
      {folder.error && !refreshError && !refreshing && !folder.data && (
        <p role="alert" className="inline-error">
          {commandErrorMessage(folder.error)}
        </p>
      )}
      {refreshedAt && visibleFolder?.videos.length === 0 ? <p className="batch-message">这个收藏夹里还没有视频</p> : null}
      <div className="result-list" ref={list} data-track-selecting={selection.selected.length > 0 || undefined}>
        {rendered.rows.map((video, index) => (
          <LinkedVideoRow
            key={video.bvid}
            folderId={folderId}
            video={video}
            entry={visibleTracks[index]}
            partOverrides={matchedCovers.byPart}
            queue={queue}
            title={name}
            current={currentBvid === video.bvid}
            expanded={expanded === video.bvid}
            selection={selection}
            onOpen={() => setExpanded(value => (value === video.bvid ? undefined : video.bvid))}
            onRemove={() => {
              setError('')
              setConfirm(video)
            }}
          />
        ))}
        {rendered.more && <div ref={rendered.tail} className="list-render-tail" aria-hidden="true" />}
      </div>
    </section>
  )
}

function LinkedVideoRow({
  folderId,
  video,
  entry,
  partOverrides,
  queue,
  title,
  expanded,
  current,
  selection,
  onOpen,
  onRemove
}: {
  readonly folderId: number
  readonly partOverrides: ReadonlyMap<string, LinkedTrackOverrides>
  readonly entry: Track
  readonly queue: Track[]
  readonly title: string
  readonly video: FavoriteVideo
  readonly expanded: boolean
  readonly current: boolean
  readonly selection: MultipartSelection
  readonly onOpen: () => void
  readonly onRemove: () => void
}) {
  const offline = useOfflinePlayback()
  const active = useContext(ListActivity)
  const expired = favoriteVideoExpired(video)
  const {ref, pages, access} = useVisibleVideoPages<HTMLElement>(video.bvid, !expired && !offline.offline, true)
  const unavailable = offline.offline ? offlineUnavailable(entry, offline) : expired
  const multiple = !offline.offline && (pages?.length ?? 0) > 1
  const {selecting} = selection
  const canExpand = !unavailable && (multiple || (selecting && (!pages || expanded)))
  const playVideo = async () => {
    if (unavailable) return
    if (offline.offline) {
      await usePlayerStore.getState().playFromList(queue, entry.id, {kind: 'season', title, origin: 'linked-favorite'})
      return
    }
    const detail = await getVideoParts(video.bvid)
    const tracks = detail.parts.map(part => {
      const track = toTrack(detail, part)
      return applyLinkedTrackOverrides(track, partOverrides.get(track.id))
    })
    if (tracks[0]) await usePlayerStore.getState().playFromList(seasonPlaybackQueue(queue, tracks[0], tracks), tracks[0].id, {kind: 'season', title, origin: 'linked-favorite'})
  }
  const [playError, setPlayError] = useState('')
  const play = () => void playVideo().catch(error => setPlayError(commandErrorMessage(error)))
  const openOrPlay = multiple ? onOpen : play
  const rowTitle = entry.title || video.bvid
  const disclosure = useMultipartDisclosure(rowTitle, expanded, onOpen, `expand-${entry.id}`)
  const playing = current && !expanded
  const actions = {openParts: multiple ? onOpen : undefined, play, linkedVideo: {onRemove, multipart: multiple}, editLyrics: true, startSelection: () => selection.enterWith(entry.id)}
  return (
    <article ref={ref} data-offline-unavailable={unavailable || undefined} className="result-card">
      <div className={expanded || selecting ? 'search-result-heading' : 'search-result-heading playing-row'} data-selecting={selecting || undefined} data-current-row={current ? video.bvid : undefined} onContextMenu={selecting ? undefined : event => showTrackMenu(event, entry, undefined, queue, actions)}>
        <button
          type="button"
          className="result-main"
          disabled={!selecting && unavailable}
          aria-label={selecting ? `选择视频 ${rowTitle}` : undefined}
          aria-current={playing ? 'true' : undefined}
          aria-expanded={!selecting && multiple ? expanded : undefined}
          onClick={selecting ? () => selection.toggle(entry.id) : openOrPlay}
        >
          <span
            className="result-cover"
            role="presentation"
            onClick={event => {
              event.stopPropagation()
              if (selecting) selection.toggle(entry.id)
              else play()
            }}
          >
            <Artwork variant="thumbnail" src={entry.coverUrl || video.cover} />
            <i>
              <Play size={17} />
            </i>
            {playing && <PlayingMark />}
            <VideoAccessBadge access={access} onCover />
          </span>
          <span className="result-copy">
            <strong>{rowTitle}</strong>
            <small className="result-byline">
              <span>{[linkedVideoByline(video, entry.artist, expired), selecting && multiple && `含 ${pages?.length} 个分 P`].filter(Boolean).join(' · ')}</span>
            </small>
          </span>
          {!selecting && multiple && (expanded ? <ChevronDown size={18} /> : <ChevronRight size={18} />)}
        </button>
        {selecting && canExpand && disclosure.button}
        <TrackSelectionSlot selecting={selecting} checked={selection.state(entry)} title={rowTitle} onSelect={() => selection.toggle(entry.id)}>
          <TrackMenuButton track={entry} tracks={queue} actions={actions} label={`操作 ${rowTitle}`} />
        </TrackSelectionSlot>
      </div>
      {playError && (
        <p role="alert" className="inline-error">
          {playError}
        </p>
      )}
      {expanded &&
        (selecting && canExpand ? (
          <MultipartSelectionDetails id={disclosure.id} video={entry} selection={selection} apply={part => applyLinkedTrackOverrides(part, partOverrides.get(part.id))} />
        ) : (
          !selecting &&
          multiple && (
            <ListActivity.Provider value={active}>
              <LinkedVideoParts folderId={folderId} bvid={video.bvid} partOverrides={partOverrides} queue={queue} title={title} />
            </ListActivity.Provider>
          )
        ))}
    </article>
  )
}

function linkedVideoByline(video: FavoriteVideo, artist: string | undefined, expired: boolean) {
  const duration = video.duration ? formatDuration(video.duration) : '时长未知'
  const plays = video.cnt_info?.play
  const playCount = plays === undefined ? undefined : `${formatPlayCount(plays)} 次播放`
  return [artist, expired ? '已失效' : duration, playCount].filter(Boolean).join(' · ')
}

function LinkedVideoParts({folderId, bvid, partOverrides, queue, title}: {readonly folderId: number; readonly bvid: string; readonly partOverrides: ReadonlyMap<string, LinkedTrackOverrides>; readonly queue: Track[]; readonly title: string}) {
  const detail = useQuery({queryKey: accountQueryKey('collection-parts', bvid), queryFn: () => getVideoParts(bvid)})
  if (detail.isLoading) return <p className="batch-message">正在加载分 P…</p>
  if (detail.error)
    return (
      <p role="alert" className="inline-error">
        {commandErrorMessage(detail.error)}
      </p>
    )
  const video = detail.data
  if (!video?.parts.length) return <p className="batch-message">暂无可播放内容</p>
  const tracks = video.parts.map(part => {
    const track = toTrack(video, part)
    return applyLinkedTrackOverrides(track, partOverrides.get(track.id))
  })
  return <VideoPartsList savedContainer locateCurrent linkedFolderId={folderId} queueSource={{kind: 'season', title, origin: 'linked-favorite'}} playbackTracks={seasonPlaybackQueue(queue, tracks[0], tracks)} tracks={tracks} />
}
