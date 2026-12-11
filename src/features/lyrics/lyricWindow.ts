export const LYRIC_WINDOW_THRESHOLD = 300
const WINDOW_SIZE = 160
const WINDOW_STEP = 40

export function lyricWindow(count: number, anchor: number, rowHeight: number) {
  if (count <= LYRIC_WINDOW_THRESHOLD) return {start: 0, end: count, topSpacerPx: 0, bottomSpacerPx: 0}
  const index = Math.max(0, Math.min(count - 1, anchor))
  // Keep both sides mounted as the anchor advances through each block.
  const start = Math.max(0, Math.min(count - WINDOW_SIZE, Math.floor(index / WINDOW_STEP) * WINDOW_STEP - 60))
  const end = start + WINDOW_SIZE
  return {start, end, topSpacerPx: start * rowHeight, bottomSpacerPx: (count - end) * rowHeight}
}

export function lyricIndexAtOffset(count: number, offset: number, rowHeight: number) {
  return Math.max(0, Math.min(count - 1, Math.floor(offset / rowHeight)))
}
