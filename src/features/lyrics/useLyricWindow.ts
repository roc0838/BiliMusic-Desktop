import {useLayoutEffect, useRef, useState, type RefObject} from 'react'
import type {LyricLine} from '../../domain/lyrics'
import {LYRIC_WINDOW_THRESHOLD, lyricIndexAtOffset, lyricWindow} from './lyricWindow'

type BrowseAnchor = {lines: readonly LyricLine[]; index: number; fraction: number}

function rowIn(scroll: HTMLDivElement, index: number) {
  return scroll.querySelector<HTMLElement>(`[data-lyric-index="${index}"]`)
}

function rowTop(row: HTMLElement, scroll: HTMLDivElement) {
  // Layout offsets exclude the transforms used during the lyric spring.
  let top = row.offsetTop
  for (let parent = row.offsetParent; parent instanceof HTMLElement && parent !== scroll; parent = parent.offsetParent) top += parent.offsetTop
  return top
}

function nearestLyricRow(rows: NodeListOf<HTMLElement>, anchor: number) {
  let low = 0,
    high = rows.length - 1
  while (low < high) {
    const mid = (low + high) >>> 1
    const current = rows[mid].getBoundingClientRect()
    const next = rows[mid + 1].getBoundingClientRect()
    if (anchor > (current.top + current.height / 2 + next.top + next.height / 2) / 2) low = mid + 1
    else high = mid
  }
  return low
}

export function useLyricWindow(lines: readonly LyricLine[], followIndex: number, browsing: boolean, scrollRef: RefObject<HTMLDivElement | null>, rowHeight: number, anchorRatio: number, releaseFollowMotion?: () => void) {
  const windowed = lines.length > LYRIC_WINDOW_THRESHOLD
  const [browse, setBrowse] = useState<BrowseAnchor>()
  const pendingAnchor = useRef<BrowseAnchor>(undefined)
  const previousFollow = useRef<{lines: readonly LyricLine[]; start: number; index: number; top: number}>(undefined)
  const browseIndex = browsing && browse?.lines === lines ? browse.index : undefined
  const range = lyricWindow(lines.length, browseIndex ?? followIndex, rowHeight)
  const {start, end} = range
  const updateBrowse = () => {
    const scroll = scrollRef.current
    if (!scroll || !windowed) return
    const rows = scroll.querySelectorAll<HTMLElement>('[data-lyric-index]')
    if (!rows.length) return
    const anchor = scroll.getBoundingClientRect().top + scroll.clientHeight * anchorRatio
    const first = rows[0].getBoundingClientRect()
    const last = rows[rows.length - 1].getBoundingClientRect()
    let index: number, fraction: number
    if ((start > 0 && anchor < first.top) || (end < lines.length && anchor >= last.bottom)) {
      // A large drag can land inside a spacer before its rows have mounted.
      const offset = anchor < first.top ? start * rowHeight + anchor - first.top : end * rowHeight + anchor - last.bottom
      index = lyricIndexAtOffset(lines.length, offset, rowHeight)
      fraction = Math.max(0, Math.min(1, offset / rowHeight - index))
    } else {
      const visible = nearestLyricRow(rows, anchor)
      const row = rows[visible].getBoundingClientRect()
      index = start + visible
      fraction = (anchor - row.top) / Math.max(1, row.height)
    }
    if (index === browseIndex) return
    const next = {lines, index, fraction}
    if (lyricWindow(lines.length, index, rowHeight).start !== start) pendingAnchor.current = next
    else pendingAnchor.current = undefined
    setBrowse(next)
  }
  useLayoutEffect(() => {
    const saved = pendingAnchor.current
    pendingAnchor.current = undefined
    if (!browsing || saved?.lines !== lines || saved.index !== browseIndex) return
    const scroll = scrollRef.current
    const row = scroll && rowIn(scroll, saved.index)
    if (!scroll || !row) return
    // Keep the same point on the same lyric under the viewport anchor when
    // estimated spacer height replaces actual wrapped rows (or vice versa).
    const rect = row.getBoundingClientRect()
    const delta = rect.top + rect.height * saved.fraction - scroll.getBoundingClientRect().top - scroll.clientHeight * anchorRatio
    if (Math.abs(delta) >= 1) scroll.scrollTop += delta
  }, [browsing, browseIndex, start, lines, scrollRef, anchorRatio])
  useLayoutEffect(() => {
    const previous = previousFollow.current
    previousFollow.current = undefined
    const scroll = scrollRef.current
    if (!scroll || !windowed || browsing) return
    if (previous?.lines === lines && previous.start !== start && previous.index + 1 === followIndex) {
      const row = rowIn(scroll, previous.index)
      if (row) {
        const delta = rowTop(row, scroll) - previous.top
        if (delta) {
          releaseFollowMotion?.()
          scroll.scrollTop += delta
        }
      }
    }
    const active = rowIn(scroll, Math.max(0, followIndex))
    if (active) previousFollow.current = {lines, start, index: followIndex, top: rowTop(active, scroll)}
  }, [lines, start, followIndex, browsing, windowed, scrollRef, rowHeight, releaseFollowMotion])
  return {...range, windowed, browseIndex, updateBrowse}
}
