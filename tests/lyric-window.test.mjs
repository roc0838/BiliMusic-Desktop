import assert from 'node:assert/strict'
import test from 'node:test'
import {loadComponent} from './helpers/component-bundle.mjs'

const {lyricWindow, lyricIndexAtOffset} = await loadComponent('src/features/lyrics/lyricWindow.ts')
const {lyricAt, storedLyricLines, systemLrc} = await loadComponent('src/domain/lyricTimeline.ts')
const count = 10_000
const height = 60
const lines = Array.from({length: count}, (_, index) => ({timeMs: index * 1500, text: `第 ${index} 句字幕`}))

test('normal song lyrics keep their full range and neither virtual spacer', () => {
  for (const length of [0, 1, 60, 300]) {
    assert.deepEqual(lyricWindow(length, 204, height), {start: 0, end: length, topSpacerPx: 0, bottomSpacerPx: 0})
  }
})

test('long lyric ranges retain global identity and cover the complete scroll extent', () => {
  for (const index of [-1, 0, 159, 4000, 9700, 9999]) {
    const {start, end, topSpacerPx, bottomSpacerPx} = lyricWindow(count, index, height)
    const active = Math.max(0, index)
    assert.ok(start <= active && active < end)
    assert.equal(topSpacerPx + (end - start) * height + bottomSpacerPx, count * height)
    assert.ok(end - start <= 200)
    assert.equal(lines.slice(start, end)[active - start], lines[active])
    assert.equal(lyricIndexAtOffset(count, active * height + height / 2, height), active)
  }
  assert.equal(lyricWindow(count, 0, height).start, 0)
  assert.equal(lyricWindow(count, 4000, height).start, lyricWindow(count, 4001, height).start)
  assert.equal(lyricWindow(count, 9999, height).end, count)
  assert.equal(lyricIndexAtOffset(count, -height, height), 0)
  assert.equal(lyricIndexAtOffset(count, count * height + height, height), count - 1)
  const veryLong = lyricWindow(20_000, 19_000, height)
  assert.ok(veryLong.end - veryLong.start <= 200)
})

test('repeated seeks and window preparation over 10,000 lines average under 1 ms', t => {
  const prepare = step => {
    const index = lyricAt(lines, ((step * 109) % count) * 1500)
    const range = lyricWindow(count, index, height)
    return lines.slice(range.start, range.end)[index - range.start]
  }
  for (let i = 0; i < 1000; i++) prepare(i)
  let textLength = 0
  const iterations = 10_000
  const start = performance.now()
  for (let i = 0; i < iterations; i++) textLength += prepare(i).text.length
  const perWindow = (performance.now() - start) / iterations
  assert.ok(textLength > 0)
  assert.ok(perWindow < 1, `Average window preparation took ${perWindow.toFixed(3)} ms`)
  t.diagnostic(`Mean seek and slice: ${perWindow.toFixed(4)} ms over ${iterations} windows`)
})

test('cached long timelines retain all timestamps and match repeated text at the original time', () => {
  const repeated = lines.map((line, index) => ({...line, text: index % 2 ? '同一句' : line.text}))
  const rawText = systemLrc(repeated, 0)
  const restored = storedLyricLines({rawText, parsedJson: JSON.stringify(repeated)})
  assert.equal(restored.length, count)
  assert.deepEqual(
    restored.map(({timeMs, text}) => ({timeMs, text})),
    repeated
  )
})
