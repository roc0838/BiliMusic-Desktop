import {useId} from 'react'
import {useQuery} from '@tanstack/react-query'
import type {Track} from '../../domain/track'
import {getVideoParts, commandErrorMessage} from '../../services/desktopApi'
import {accountQueryKey} from '../../services/queryKeys'
import {toTrack} from '../../services/collectionTrack'
import {ChevronDown, ChevronRight} from '../../shared/icons'
import {formatDuration} from '../../shared/time'
import {TrackSelectionSlot} from './TrackSelectionToolbar'
import type {MultipartSelection} from './useMultipartSelection'

export function useMultipartDisclosure(title: string, expanded: boolean, toggle: () => void, focusId: string) {
  const id = useId()
  const Chevron = expanded ? ChevronDown : ChevronRight
  const button = (
    <button type="button" className="ui-btn ui-btn-ghost multipart-disclosure" aria-label={`${expanded ? '收起' : '展开'} ${title} 的分 P`} aria-expanded={expanded} aria-controls={expanded ? id : undefined} data-focus={focusId} onClick={toggle}>
      <Chevron size={18} />
    </button>
  )
  return {id, button}
}

export function MultipartSelectionDetails({
  id,
  video,
  knownParts,
  selection,
  apply = track => track,
  include = () => true
}: {
  readonly id: string
  readonly video: Track
  readonly knownParts?: Track[]
  readonly selection: MultipartSelection
  readonly apply?: (track: Track) => Track
  readonly include?: (track: Track) => boolean
}) {
  const detail = useQuery({queryKey: accountQueryKey('collection-parts', video.source.bvid), queryFn: () => getVideoParts(video.source.bvid), enabled: !knownParts})
  const data = detail.data
  const parts = (knownParts ?? data?.parts.map(part => toTrack(data, part)) ?? []).filter(part => part.source.cid > 0 && include(part)).map(apply)
  const empty = detail.error && !knownParts ? (
    <button type="button" className="ui-btn ui-btn-ghost" onClick={() => void detail.refetch()}>
      {commandErrorMessage(detail.error)} · 重试
    </button>
  ) : (
    <p className="batch-message" role="status">
      {!knownParts && detail.isLoading ? '正在加载分 P…' : '暂无可选分 P'}
    </p>
  )
  return (
    <div id={id} className="multipart-selection-details" role="group" aria-label={`${video.videoTitle || video.title} 的分 P`}>
      {parts.length > 0 ? (
        parts.map(part => (
          <div className="multipart-selection-part" key={part.id}>
            <span className="multipart-selection-page">P{part.source.page}</span>
            <strong title={part.title}>{part.title}</strong>
            <small>{part.durationSeconds ? formatDuration(part.durationSeconds) : '—'}</small>
            <TrackSelectionSlot selecting checked={selection.partChecked(video, part)} title={part.title} focusId={`select-part-${part.id}`} onSelect={() => selection.togglePart(video, part, parts)} />
          </div>
        ))
      ) : (
        empty
      )}
    </div>
  )
}
