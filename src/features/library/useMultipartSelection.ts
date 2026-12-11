import {useState} from 'react'
import type {Track} from '../../domain/track'

export type PartsByVideo = ReadonlyMap<string, Track[]>
type Selection = Map<string, Track[] | null>

export function groupVideoParts(tracks: Track[]) {
  const groups = new Map<string, Track[]>()
  for (const track of tracks) {
    if (track.resolveParts || track.source.cid <= 0) continue
    const parts = groups.get(track.source.bvid)
    if (parts) parts.push(track)
    else groups.set(track.source.bvid, [track])
  }
  return groups
}

export function selectionScope(tracks: Track[]) {
  const whole = tracks.filter(track => track.resolveParts || track.source.cid <= 0).length
  const parts = tracks.length - whole
  return [whole > 0 && `${whole} 个视频（全部分 P）`, (parts > 0 || !whole) && `${parts} 个分 P`].filter(Boolean).join(' · ')
}

export function useMultipartSelection(videos: Track[], knownParts?: PartsByVideo) {
  const [selecting, setSelecting] = useState(false)
  // A whole video stays selected while its parts load or its row is collapsed.
  const [choices, setChoices] = useState<Selection>(() => new Map())
  const parents = videos.filter(video => choices.has(video.id))
  const allSelected = videos.length > 0 && videos.every(video => choices.get(video.id) === null)
  const selected = parents.flatMap(video => choices.get(video.id) ?? knownParts?.get(video.source.bvid) ?? [video])
  return {
    selecting,
    selected,
    parents,
    allSelected,
    state: (video: Track) => {
      const choice = choices.get(video.id)
      return choice ? ('mixed' as const) : choice === null
    },
    partChecked: (video: Track, part: Track) => {
      const choice = choices.get(video.id)
      return choice === null || Boolean(choice?.some(track => track.id === part.id))
    },
    toggle: (id: string) =>
      setChoices(previous => {
        const next = new Map(previous)
        if (next.get(id) === null) next.delete(id)
        else next.set(id, null)
        return next
      }),
    togglePart: (video: Track, part: Track, parts: Track[]) =>
      setChoices(previous => {
        const choice = previous.get(video.id)
        const ids = new Set((choice === null ? parts : choice)?.map(track => track.id))
        if (ids.has(part.id)) ids.delete(part.id)
        else ids.add(part.id)
        const next = new Map(previous)
        const selected = parts.filter(track => ids.has(track.id))
        if (selected.length === 0) next.delete(video.id)
        else next.set(video.id, selected.length === parts.length ? null : selected)
        return next
      }),
    all: () => setChoices(allSelected ? new Map() : new Map(videos.map(video => [video.id, null]))),
    forget: (bvids: string[]) => {
      const removed = new Set(bvids)
      setChoices(previous => {
        const next = new Map(previous)
        for (const video of videos) if (removed.has(video.source.bvid)) next.delete(video.id)
        return next
      })
    },
    enter: () => setSelecting(true),
    enterWith: (id: string) => {
      setSelecting(true)
      setChoices(new Map([[id, null]]))
    },
    exit: () => {
      setSelecting(false)
      setChoices(new Map())
    }
  }
}

export type MultipartSelection = ReturnType<typeof useMultipartSelection>
