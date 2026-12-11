import {useQueryClient} from '@tanstack/react-query'
import {applyLinkedTrackOverrides, refreshVideoTrackOverrides, useLinkedMatchedCovers} from '../../services/linkedMatchedCovers'
import {useListRows} from '../../shared/useListRows'
import {useListReveal} from '../../shared/useListMotion'
import {offlineEntries, offlineUnavailable, useOfflinePlayback} from '../player/offlinePlayback'
import {projectSeasonRows, trackHidden, videoScope, visibilityChange} from '../../domain/contentVisibility'
import {saveVisibility, useVisibilityRules} from '../../services/contentVisibility'
import {VisibilityControls} from '../../shared/VisibilityControls'
import {useManagedVisibilityScope} from '../../shared/useManagedVisibilityScope'
import {VideoResultRow} from '../../shared/VideoResultRow'
import {isMobile} from '../../services/platform'
import {Fragment, useMemo, useRef, useState, type MouseEvent, type ReactNode} from 'react'
import {Eye, ListChecks, Play} from '../../shared/icons'
import type {Track} from '../../domain/track'
import {formatDuration} from '../../shared/time'
import {PlayingMark} from '../../shared/PlayingMark'
import {useLocateCurrentRow} from '../../shared/useLocateCurrentRow'
import {useVisibleVideoPages} from '../../shared/useVisibleVideoPages'
import {usePlayerStore, type QueueSource} from '../player/playerStore'
import {TrackMenuButton} from './TrackMenuButton'
import {showTrackMenu} from './trackActionStore'
import {BatchTrackActions, useTrackSelection} from './useTrackSelection'
import {groupVideoParts, selectionScope, useMultipartSelection, type MultipartSelection} from './useMultipartSelection'
import {MultipartSelectionDetails, useMultipartDisclosure} from './MultipartSelectionDetails'
import {resolveSelectedTracks, type ResolveSelectedTracks} from './linkedSelection'
import {TrackSelectionSlot, TrackSelectionToolbar} from './TrackSelectionToolbar'

export function VideoPartsList({
  tracks,
  visibleTracks = tracks,
  renderActions,
  renderDetails,
  videoCollection = false,
  locateCurrent = false,
  onOpenParts,
  onStartSelection,
  playbackTracks = tracks,
  queueSource,
  totalCount,
  managementTracks = tracks,
  savedContainer = false,
  toolbar,
  listActions: extraListActions,
  listHeader,
  footer,
  loading = false,
  linkedFolderId,
  localPlayback,
  probeVideoPages = true
}: {
  readonly linkedFolderId?: number
  readonly localPlayback?: ReturnType<typeof useOfflinePlayback.getState>
  readonly probeVideoPages?: boolean
  readonly loading?: boolean
  readonly toolbar?: {primary: ReactNode; actions: ReactNode}
  readonly listActions?: ReactNode
  readonly listHeader?: ReactNode
  readonly footer?: ReactNode
  readonly savedContainer?: boolean
  readonly managementTracks?: Track[]
  readonly totalCount?: number
  readonly videoCollection?: boolean
  readonly locateCurrent?: boolean
  readonly onOpenParts?: (track: Track) => void
  readonly onStartSelection?: () => void
  readonly queueSource?: QueueSource
  readonly playbackTracks?: Track[]
  readonly tracks: Track[]
  readonly visibleTracks?: Track[]
  readonly renderActions?: (track: Track) => ReactNode
  readonly renderDetails?: (track: Track) => ReactNode
}) {
  const client = useQueryClient()
  const ids = useMemo(() => (linkedFolderId ? [] : tracks.map(track => track.source.bvid)), [tracks, linkedFolderId])
  const overrides = useLinkedMatchedCovers(ids)
  const withOverrides = (track: Track) => applyLinkedTrackOverrides(track, track.resolveParts ? overrides.byVideo.get(track.source.bvid) : overrides.byPart.get(track.id))
  const [expandedVideo, setExpandedVideo] = useState<string>()
  const rules = useVisibilityRules()
  const [shownScope, setShownScope] = useState<string>(),
    [visibilityError, setVisibilityError] = useState('')
  const candidateScope = videoCollection ? (queueSource?.collectionRef?.startsWith('season:') ? queueSource.collectionRef : undefined) : tracks[0] ? videoScope(tracks[0].source.bvid) : undefined
  const scope = useManagedVisibilityScope(candidateScope, tracks, queueSource?.collectionRef, savedContainer)
  const playbackSource = queueSource ? {...queueSource, visibilityManaged: Boolean(scope)} : undefined
  const rowHidden = (track: Track) => Boolean(scope && (videoCollection ? !projectSeasonRows([track], playbackTracks, scope, rules).length : trackHidden(track, scope, rules)))
  const manage = Boolean(scope && shownScope === scope)
  const rawVisible = visibleTracks
  visibleTracks = !scope || manage ? rawVisible : videoCollection ? projectSeasonRows(rawVisible, playbackTracks, scope, rules) : rawVisible.filter(t => !trackHidden(t, scope, rules))
  const change = async (selected: Track[], hidden: boolean) => {
    if (!scope) {
      return
    }
    setVisibilityError('')
    try {
      await saveVisibility(selected.flatMap(t => (!hidden && videoCollection && !rules.some(r => r.scope === scope && r.target === t.source.bvid && r.hidden) ? rules.filter(r => r.scope === videoScope(t.source.bvid) && r.hidden).map(r => ({...r, hidden: false})) : [visibilityChange(t, scope, hidden)])))
    } catch (e) {
      setVisibilityError(String(e))
    }
  }
  const currentId = usePlayerStore(state => state.current?.id)
  const currentBvid = usePlayerStore(state => state.current?.source.bvid)
  const root = useRef<HTMLDivElement>(null)
  const rows = useRef<HTMLDivElement>(null)
  useListReveal(rows, loading, visibleTracks.length > 0)
  const activeTrack = visibleTracks.find(track => track.id === currentId) ?? (videoCollection ? visibleTracks.find(track => track.source.bvid === currentBvid) : undefined)
  const playingIndex = locateCurrent && activeTrack ? visibleTracks.indexOf(activeTrack) : -1
  const rendered = useListRows(visibleTracks, `video-parts:${queueSource?.collectionRef || tracks[0]?.source.bvid || ''}`, {through: playingIndex})
  useLocateCurrentRow(root, locateCurrent, activeTrack?.id)
  const byId = useMemo(() => new Map(playbackTracks.map(track => [track.id, track])), [playbackTracks])
  const include = (part: Track) => !scope || manage || !trackHidden(part, scope, rules)
  const groups = useMemo(() => (videoCollection ? groupVideoParts(playbackTracks) : undefined), [videoCollection, playbackTracks])
  const known = new Map<string, Track[]>()
  if (videoCollection) {
    for (const track of visibleTracks) {
      const bvid = track.source.bvid
      const parts = groups?.get(bvid)
      const count = track.partCount ?? parts?.[0].partCount
      if (localPlayback)
        known.set(
          bvid,
          offlineEntries({...track, resolveParts: true}, localPlayback)
            .filter(include)
            .map(withOverrides)
        )
      else if (parts && count === parts.length) known.set(bvid, parts.filter(include).map(withOverrides))
    }
  }
  const standaloneSelection = useTrackSelection(videoCollection ? [] : visibleTracks.map(withOverrides))
  const multipart = useMultipartSelection(videoCollection ? visibleTracks.map(track => (known.has(track.source.bvid) || track.partCount === 1 ? withOverrides(track) : {...withOverrides(track), resolveParts: true})) : [], known)
  const selection = videoCollection ? multipart : standaloneSelection
  const startSelection = (id?: string) => {
    onStartSelection?.()
    if (id === undefined) selection.enter()
    else selection.enterWith(id)
  }
  const resolveTracks: ResolveSelectedTracks = async (selected, current) => {
    const result = await resolveSelectedTracks(selected, current)
    return result && {...result, tracks: result.tracks.filter(include).map(withOverrides)}
  }
  const exitSelection = () => {
    selection.exit()
    setExpandedVideo(undefined)
  }
  if (!toolbar && !extraListActions && (!tracks.length || (!visibleTracks.length && !scope))) return null
  const listActions = (
    <div className="video-parts-actions inline-action-group">
      {extraListActions}
      {scope && <VisibilityControls scope={scope} rules={rules} shown={manage} exitLabel={toolbar ? '完成' : undefined} onShow={shown => setShownScope(shown ? scope : undefined)} tracks={managementTracks} hiddenCount={tracks.filter(rowHidden).length} />}
      <button type="button" className="collection-flat-button inline-action" aria-label="多选" title="多选" disabled={!visibleTracks.length} onClick={() => startSelection()}>
        <ListChecks />
        <span>多选</span>
      </button>
    </div>
  )
  return (
    <div className={`video-parts-list${videoCollection ? ' video-collection-list video-result-layout' : ' parts-list'}`} ref={root} data-track-selecting={selection.selected.length > 0 || undefined}>
      {visibilityError && (
        <p role="alert" className="inline-error">
          {visibilityError}
        </p>
      )}
      <TrackSelectionToolbar
        selecting={selection.selecting}
        actions={
          <BatchTrackActions
            selection={{...selection, exit: exitSelection}}
            total={visibleTracks.length}
            allSelected={videoCollection ? multipart.allSelected : undefined}
            selectionStatus={videoCollection ? `已选 ${selectionScope(selection.selected)}` : undefined}
            resolveTracks={videoCollection ? resolveTracks : undefined}
            allowAutoMatch
            allowNewTracks
            onMatched={() => refreshVideoTrackOverrides(client)}
            downloadScope={scope}
            linkedFolderId={linkedFolderId}
            onHide={
              scope
                ? async selected => {
                    await change(selected, true)
                    exitSelection()
                  }
                : undefined
            }
          />
        }
      >
        {toolbar ? (
          <div className="collection-detail-toolbar collection-unified-toolbar" data-managing={manage || undefined} role="toolbar" aria-label="合集播放与列表操作">
            <div className="collection-play-actions">{toolbar.primary}</div>
            <div className="collection-list-actions">
              {listActions}
              {toolbar.actions}
            </div>
          </div>
        ) : (
          <div className="video-parts-toolbar">
            <span>
              {totalCount ?? visibleTracks.length} {videoCollection || (tracks.length === 1 && tracks[0].partCount === 1) ? '个视频' : '个分 P'}
            </span>
            {listActions}
          </div>
        )}
      </TrackSelectionToolbar>
      {listHeader}
      {tracks.length > 0 && !visibleTracks.length && <p className="batch-message">{scope && rawVisible.length ? '内容已隐藏，可在管理隐藏中恢复。' : '没有匹配的内容'}</p>}
      <div ref={rows} className={videoCollection ? 'video-result-list' : undefined}>
        {rendered.rows.map(track => (
          <Fragment key={track.id}>
            <VideoPartsRow
              track={withOverrides(track)}
              hidden={rowHidden(track)}
              visibilityScope={scope}
              restore={() => void change([track], false)}
              active={track.id === activeTrack?.id}
              videoCollection={videoCollection}
              selecting={selection.selecting}
              checked={videoCollection ? multipart.state(track) : standaloneSelection.ids.has(track.id)}
              onSelect={() => selection.toggle(track.id)}
              startSelection={() => startSelection(track.id)}
              multipart={videoCollection && selection.selecting ? multipart : undefined}
              knownParts={known.get(track.source.bvid)}
              expanded={expandedVideo === track.source.bvid}
              onExpand={() => setExpandedVideo(expanded => (expanded === track.source.bvid ? undefined : track.source.bvid))}
              applyPartOverride={withOverrides}
              includePart={include}
              actionTrack={withOverrides(byId.get(track.id) ?? track)}
              playbackTracks={playbackTracks}
              queueSource={playbackSource}
              onOpenParts={onOpenParts}
              renderActions={renderActions}
              localPlayback={localPlayback}
              probeVideoPages={probeVideoPages}
              editLyrics={Boolean(linkedFolderId)}
            />
            {!selection.selecting && renderDetails?.(track)}
          </Fragment>
        ))}
        {rendered.more && <div ref={rendered.tail} className="list-render-tail" aria-hidden="true" />}
      </div>
      {!rendered.more && footer}
    </div>
  )
}

function VideoPartsRow({
  visibilityScope,
  hidden,
  restore,
  track,
  active,
  videoCollection,
  selecting,
  checked,
  onSelect,
  startSelection,
  multipart,
  knownParts,
  expanded,
  onExpand,
  applyPartOverride,
  includePart,
  actionTrack,
  playbackTracks,
  queueSource,
  onOpenParts,
  renderActions,
  editLyrics,
  localPlayback,
  probeVideoPages
}: {
  readonly visibilityScope?: string
  readonly hidden: boolean
  readonly restore: () => void
  readonly track: Track
  readonly active: boolean
  readonly videoCollection: boolean
  readonly selecting: boolean
  readonly checked: boolean | 'mixed'
  readonly onSelect: () => void
  readonly startSelection: () => void
  readonly multipart?: MultipartSelection
  readonly knownParts?: Track[]
  readonly expanded: boolean
  readonly onExpand: () => void
  readonly applyPartOverride: (track: Track) => Track
  readonly includePart: (track: Track) => boolean
  readonly actionTrack: Track
  readonly playbackTracks: Track[]
  readonly queueSource?: QueueSource
  readonly onOpenParts?: (track: Track) => void
  readonly renderActions?: (track: Track) => ReactNode
  readonly editLyrics: boolean
  readonly localPlayback?: ReturnType<typeof useOfflinePlayback.getState>
  readonly probeVideoPages: boolean
}) {
  const unavailable = useOfflinePlayback(state => offlineUnavailable(track, localPlayback ?? state, videoCollection || track.resolveParts === true || track.source.cid <= 0))
  const rules = useVisibilityRules()
  const offline = useOfflinePlayback(state => state.offline)
  const {ref, pages, access} = useVisibleVideoPages(track.source.bvid, videoCollection && probeVideoPages && !offline && !localPlayback, true)
  const count = track.partCount ?? (knownParts?.length || pages?.length)
  const openParts = onOpenParts && (count === undefined || count > 1) ? () => onOpenParts(track) : undefined
  const play = () => {
    if (!localPlayback) return void usePlayerStore.getState().playFromList(playbackTracks, track.id, queueSource)
    const allowed = (part: Track) => !visibilityScope || !trackHidden(part, visibilityScope, rules)
    const target = offlineEntries(track, localPlayback).find(allowed)
    if (target) {
      const queue = [
        ...new Map(
          playbackTracks
            .flatMap(row => offlineEntries(row, localPlayback))
            .filter(allowed)
            .map(part => [part.id, part])
        ).values()
      ]
      void usePlayerStore.getState().playFromList(queue, target.id, queueSource)
    }
  }
  const actions = {openParts, play, visibilityScope, editLyrics, startSelection}
  const duration = track.durationSeconds || (count === 1 ? pages?.[0]?.durationSeconds : undefined)
  const title = videoCollection && !track.titleOverridden ? track.videoTitle || track.title : track.title
  const disclosure = useMultipartDisclosure(title, expanded, onExpand, `expand-${track.id}`)
  const canExpand = multipart && (expanded || (knownParts ? knownParts.length > 1 : !offline && !localPlayback && !track.sourceExpired && count !== 1))
  const currentId = active ? track.id : undefined
  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (selecting) return
    showTrackMenu(event, actionTrack, undefined, playbackTracks, actions)
  }
  const rowActions = (
    <TrackSelectionSlot selecting={selecting} checked={checked} title={title} onSelect={onSelect}>
      <>
        {hidden && (
          <button type="button" className="visibility-restore" onClick={restore}>
            <Eye size={16} />
            恢复
          </button>
        )}
        {!isMobile && renderActions?.(track)}
        <TrackMenuButton track={actionTrack} tracks={playbackTracks} actions={actions} />
      </>
    </TrackSelectionSlot>
  )
  if (videoCollection)
    return (
      <div ref={ref} data-multipart-selecting={canExpand || undefined} className={`video-result-card${hidden ? ' visibility-hidden' : ''}`} data-offline-unavailable={unavailable || undefined} data-video-result-context onContextMenu={onContextMenu}>
        <VideoResultRow
          title={title}
          ariaLabel={`${selecting ? '选择' : '播放'} ${title}`}
          coverUrl={track.coverUrl}
          durationSeconds={duration}
          count={count}
          playCount={track.playCount}
          publishedAt={track.publishedAt}
          access={access}
          currentId={currentId}
          disabled={!selecting && (hidden || unavailable)}
          onClick={selecting ? onSelect : play}
          actions={
            canExpand ? (
              <>
                {disclosure.button}
                {rowActions}
              </>
            ) : (
              rowActions
            )
          }
        />
        {canExpand && expanded && <MultipartSelectionDetails id={disclosure.id} video={track} knownParts={knownParts} selection={multipart} apply={applyPartOverride} include={includePart} />}
      </div>
    )

  const label = track.partCount === 1 ? '视频' : `P${track.source.page}`
  return (
    <div ref={ref} data-offline-unavailable={unavailable || undefined} data-current-row={currentId} className={`part-entry video-part-row${selecting ? '' : ' playing-row'}${hidden ? ' visibility-hidden' : ''}`} onContextMenu={onContextMenu}>
      <button type="button" className="video-part-play" disabled={!selecting && (hidden || unavailable)} aria-current={active ? 'true' : undefined} aria-label={`${selecting ? '选择' : '播放'} ${track.title}`} onClick={selecting ? onSelect : play}>
        <span className="video-part-index">{active ? <PlayingMark /> : label}</span>
        <span className="video-part-copy">
          <strong>{track.title}</strong>
          <span className="video-part-meta">
            {editLyrics && track.artist && (
              <small>
                {track.artist}
                {track.album ? ` · ${track.album}` : ''}
              </small>
            )}
            <small className="video-part-inline-duration">{duration ? formatDuration(duration) : '—'}</small>
          </span>
        </span>
        <small className="video-part-duration">{duration ? formatDuration(duration) : '—'}</small>
        <Play size={14} />
      </button>
      {rowActions}
    </div>
  )
}
