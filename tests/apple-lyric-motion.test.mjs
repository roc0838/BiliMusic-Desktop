import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {build} from 'esbuild'

async function moduleAt(path) {
  const result = await build({
    entryPoints: [path],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node'
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const {createLyricSpringController, stepSpring, lyricAnchorRatio, lyricScrollTarget, staggerDelayMs, lyricLineVisual, wordMotion, lyricInterludeState} = await moduleAt('src/features/lyrics/appleLyricMotion.ts')

function lyricMotionFixture(t) {
  let now = 0
  let callback
  t.mock.method(performance, 'now', () => now)
  globalThis.requestAnimationFrame = schedule => {
    callback = schedule
    return 1
  }
  globalThis.cancelAnimationFrame = () => {
    callback = undefined
  }
  t.after(() => {
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
  })
  const scroll = {clientHeight: 400, scrollHeight: 2200, scrollTop: 200}
  const content = {
    style: {
      transform: '',
      removeProperty() {
        this.transform = ''
      }
    }
  }
  const lines = Array.from({length: 32}, () => ({
    style: {
      value: 0,
      setProperty(_name, value) {
        this.value = parseFloat(value)
      },
      removeProperty() {
        this.value = 0
      }
    }
  }))
  return {
    scroll,
    content,
    lines,
    getLine: index => lines[index],
    motion: createLyricSpringController(),
    position: index => scroll.scrollTop - (parseFloat(content.style.transform.split(',')[1]) || 0) - lines[index].style.value,
    advance(ms = 16) {
      now += ms
      const tick = callback
      callback = undefined
      tick?.(now)
    }
  }
}

test('stagger starts without moving upcoming lines backwards and keeps position through a fast handoff', t => {
  const {scroll, content, getLine, lines, motion, position, advance} = lyricMotionFixture(t)
  motion.animate(scroll, content, 272, getLine, 7, 6, false, 260)
  advance()
  assert.ok(position(7) > 200)
  assert.ok(position(8) >= 199.99, 'an upcoming line must not jump away before entering')
  for (let i = 0; i < 5; i++) advance()
  const before = position(8)
  motion.animate(scroll, content, 344, getLine, 8, 7, false, 260)
  advance()
  assert.ok(position(8) >= before, 'the newly active line keeps its upward momentum')
  assert.ok(position(8) - before < 15, 'retargeting should not teleport the line forward')
  for (let i = 0; i < 80; i++) advance()
  assert.equal(scroll.scrollTop, 344)
  assert.ok(lines.every(line => line.style.value === 0))
})

test('natural handoffs retain fractional positions without scrolling the container each frame', t => {
  const {scroll, content, getLine, motion, position, advance} = lyricMotionFixture(t)
  motion.animate(scroll, content, 320, getLine, 7, 6, false, 1200)
  for (let i = 0; i < 10; i++) advance()
  const drawn = position(7)
  assert.ok(drawn > 200 && drawn < 320 && !Number.isInteger(drawn))
  assert.equal(scroll.scrollTop, 200)
  for (let i = 0; i < 70; i++) advance()
  assert.equal(scroll.scrollTop, 320)
  assert.equal(content.style.transform, '')
  assert.equal(position(7), 320)
})

test('a fractional anchor settles without jumping on a native scroller that truncates scrollTop', t => {
  const {scroll, content, getLine, motion, position, advance} = lyricMotionFixture(t)
  const initialTop = scroll.scrollTop
  let nativeTop = initialTop
  const handoff = []
  Object.defineProperty(scroll, 'scrollTop', {
    get: () => nativeTop,
    set: value => {
      handoff.push('commit')
      nativeTop = Math.trunc(value)
    }
  })
  let finalDrawnTop
  const clearTransform = content.style.removeProperty
  t.mock.method(content.style, 'removeProperty', function (...args) {
    handoff.push('clear')
    finalDrawnTop = initialTop - parseFloat(this.transform.split(',')[1])
    clearTransform.apply(this, args)
  })

  motion.animate(scroll, content, 320.68, getLine, 7, 6, false, 1200)
  advance()
  assert.ok(!Number.isInteger(position(7)), 'intermediate frames retain subpixel motion')
  assert.equal(scroll.scrollTop, initialTop)
  for (let i = 0; i < 120; i++) advance()
  assert.equal(content.style.transform, '')
  assert.equal(scroll.scrollTop, finalDrawnTop, 'native scroll and the final transform must draw at the same position')
  assert.equal(scroll.scrollTop, 321)
  assert.deepEqual(handoff, ['commit', 'clear'])

  scroll.scrollHeight = 720.68
  motion.animate(scroll, content, 400, getLine, 7, 6, true)
  assert.equal(scroll.scrollTop, 320, 'the snapped position must stay inside the scroll range')
})

test('the lyric scroll wrapper keeps its transform compositing hint at rest', () => {
  const css = readFileSync(new URL('../src/styles/components/lyrics.css', import.meta.url), 'utf8')
  assert.match(css, /\.lyric-scroll-content\s*\{[^}]*will-change:\s*transform\s*;/)
})

test('reduced motion keeps the viewport spring and drops only the per-line cascade', t => {
  const {scroll, content, getLine, lines, motion, position, advance} = lyricMotionFixture(t)
  // Windows "best performance" (VisualFXSetting=2) reports prefers-reduced-motion.
  motion.animate(scroll, content, 320, getLine, 7, 6, false, 1200, true)
  advance()
  const drawn = position(7)
  assert.ok(drawn > 200 && drawn < 320, 'the active line must move towards its anchor instead of snapping')
  assert.ok(!Number.isInteger(drawn), 'the viewport must animate fractionally, not jump')
  assert.equal(scroll.scrollTop, 200, 'the native scroll commits only when the transition settles')
  assert.ok(
    lines.every(line => line.style.value === 0),
    'reduced motion must not stage the decorative cascade'
  )
  for (let i = 0; i < 120; i++) advance()
  assert.equal(scroll.scrollTop, 320)
  assert.equal(content.style.transform, '')
})

test('HarmonyOS scrolls with the viewport spring only and does not publish row blur', () => {
  const view = readFileSync(new URL('../src/features/lyrics/LyricsView.tsx', import.meta.url), 'utf8')
  const gate = view.match(/const instant = ([^\n]+)/)
  assert.ok(gate)
  assert.doesNotMatch(gate[1], /isOHOS/)
  assert.match(view, /\.animate\(scroll, content, target, getLine, activeIndex, prevActiveRef\.current, instant \|\| distant, intervalMs, reduced \|\| isOHOS\)/)
  assert.match(view, /'--lyric-blur': isOHOS \? undefined :/)
  assert.match(view, /'--lyric-opacity': String\(visual\.opacity\)/)
})

test('HarmonyOS omits row filters and preserves the lyric body scale transition', () => {
  const css = readFileSync(new URL('../src/styles/components/lyrics.css', import.meta.url), 'utf8')
  const rule = css.match(/:root\[data-platform="ohos"\] \.lyrics-scroll p\s*\{([^}]*)\}/)
  assert.ok(rule, 'HarmonyOS needs a row styling override')
  assert.match(rule[1], /filter:\s*none\s*;/)
  assert.match(rule[1], /transition:\s*opacity 240ms var\(--lyric-focus-ease\),\s*color 220ms ease,\s*background-color 180ms ease;/)
  assert.match(css, /\.lyrics-scroll \.lyric-line-body\s*\{[^}]*transition:\s*transform /)
  assert.match(css, /\.lyrics-scroll p\.active \.lyric-line-body\s*\{[^}]*transform:\s*scale\(1\.018\)/)
})

test('reduced motion never turns lyric auto-scroll into a jump', () => {
  const view = readFileSync(new URL('../src/features/lyrics/LyricsView.tsx', import.meta.url), 'utf8')
  const gate = view.match(/const instant = ([^\n]+)/)
  assert.ok(gate, 'the lyric scroll effect must keep an explicit instant gate')
  assert.doesNotMatch(gate[1], /reduc/i, 'the viewport follows the song; reduced motion must not snap it (feedback 8f2fba6a)')
  const car = readFileSync(new URL('../src/large-screen/Player.tsx', import.meta.url), 'utf8')
  const behavior = car.match(/scrollTo\(\{top: next, behavior: ([^}]+)\}\)/)
  assert.ok(behavior, 'the car lyric view must keep its centering call')
  assert.doesNotMatch(behavior[1], /reduc/i, 'car lyric line changes must stay smooth as well')
})

test('reduced motion keeps the highlight crossfade so a smooth handoff does not flash', () => {
  const css = readFileSync(new URL('../src/styles/components/lyrics.css', import.meta.url), 'utf8')
  const media = css.indexOf('@media(prefers-reduced-motion:reduce)')
  const ruleStart = css.indexOf('.lyrics-scroll p {', media)
  const rule = css.slice(ruleStart, css.indexOf('}', ruleStart))
  assert.ok(media >= 0 && ruleStart > media, 'lyrics.css must keep its reduced-motion lyric rule')
  // The global reduced-motion rule truncates every transition to .01ms with
  // !important; without this override the active line and dimmed lines change
  // brightness in a single frame while the viewport keeps scrolling, which
  // reads as a flash at every handoff. Motion stays off; only the fade stays.
  assert.ok(rule.includes('transition:color 120ms ease,opacity 120ms ease!important'))
  assert.ok(rule.includes('transform:none !important'))
})

test('stepSpring has the same trajectory with different frame rates and settles after suspension', () => {
  const initial = {value: 0, velocity: 0}
  const direct = stepSpring(initial, 240, 0.15)
  let stepped = initial
  for (let i = 0; i < 18; i++) stepped = stepSpring(stepped, 240, 1 / 120)
  assert.ok(Math.abs(stepped.value - direct.value) < 1e-9)
  assert.ok(Math.abs(stepped.velocity - direct.velocity) < 1e-9)
  assert.deepEqual(stepSpring(initial, 240, 10), {value: 240, velocity: 0})
})

test('lyricAnchorRatio and lyricScrollTarget place active lines at Apple Music golden focal point', () => {
  assert.equal(lyricAnchorRatio(false), 0.34)
  assert.equal(lyricAnchorRatio(true), 0.42)
  // Viewport 1000px -> anchor at 340px; line top 500, height 60 -> center 530 -> scrollTop 190.
  assert.equal(lyricScrollTarget(500, 60, 1000, 0.34), 190)
  // Clamps to 0 near top of document.
  assert.equal(lyricScrollTarget(20, 40, 1000, 0.34), 0)
})

test('staggerDelayMs trails upcoming lines, caps distant rows and responds to shorter intervals', () => {
  assert.equal(staggerDelayMs(3, 3, 900), 0)
  assert.equal(staggerDelayMs(4, 3, 900), 16)
  assert.equal(staggerDelayMs(2, 3, 900), 0)
  assert.equal(staggerDelayMs(50, 3, 900), 66)
  assert.equal(staggerDelayMs(4, 3, 325), 8)
  assert.equal(staggerDelayMs(0, -1, 900), 0)
})

test('browsing takes over the native scroll and seeking drops any remaining stagger', t => {
  const {scroll, content, getLine, lines, motion, position, advance} = lyricMotionFixture(t)
  motion.animate(scroll, content, 272, getLine, 7, 6, false, 1200)
  advance(60)
  assert.ok(position(10) < position(7))
  const drawn = position(7)
  motion.releaseForUserScroll()
  assert.equal(scroll.scrollTop, drawn)
  assert.equal(content.style.transform, '')
  scroll.scrollTop += 22
  const manualTop = scroll.scrollTop
  for (let i = 0; i < 80; i++) advance()
  assert.equal(scroll.scrollTop, manualTop)
  assert.ok(lines.every(line => line.style.value === 0))

  motion.animate(scroll, content, 344, getLine, 8, 7, false, 1200)
  advance()
  motion.animate(scroll, content, 1080, getLine, 18, 8, false)
  assert.equal(scroll.scrollTop, 1080)
  assert.ok(lines.every(line => line.style.value === 0))
  advance()
  assert.equal(scroll.scrollTop, 1080)
})

test('lyricLineVisual computes distance depth-of-field blur/opacity and clears blur on focus', () => {
  const active = lyricLineVisual(5, 5, false)
  assert.deepEqual(active, {distance: 0, blurPx: 0, opacity: 1})

  const next1 = lyricLineVisual(6, 5, false)
  const next3 = lyricLineVisual(8, 5, false)
  assert.ok(next1.blurPx > 0 && next3.blurPx > next1.blurPx)
  assert.ok(next1.opacity < 1 && next3.opacity < next1.opacity)

  const prev1 = lyricLineVisual(4, 5, false)
  assert.ok(prev1.opacity < next1.opacity, 'past lines dim slightly more than upcoming lines')

  const cleared = lyricLineVisual(8, 5, true)
  assert.equal(cleared.blurPx, 0)
  assert.ok(cleared.opacity > next3.opacity)

  // Far off-screen lines skip Gaussian blur to protect mobile/WebView GPU memory while retaining dim opacity.
  const far = lyricLineVisual(20, 5, false)
  assert.equal(far.blurPx, 0)
  assert.equal(far.opacity, 0.17)
})

test('wordMotion lifts monotonically and holds while the separate glow fades', () => {
  assert.deepEqual(wordMotion(0, 400), {liftPx: 0, glow: 0})
  for (const duration of [90, 350, 800, 1600]) {
    let previous = 0
    for (let elapsed = 10; elapsed <= duration + 700; elapsed += 10) {
      const {liftPx} = wordMotion(elapsed, duration)
      assert.ok(liftPx <= previous && liftPx >= -1.15)
      previous = liftPx
    }
    const completed = wordMotion(duration + 650, duration)
    assert.equal(completed.glow, 0)
    assert.ok(completed.liftPx < 0)
    assert.deepEqual(wordMotion(duration + 1500, duration), completed)
    assert.ok(wordMotion(duration / 2, duration).glow > 0)
  }
})

test('word lift starts gently and spreads its travel across the sung timing', () => {
  for (const duration of [90, 350, 800, 1600]) {
    const liftTime = Math.max(650, duration)
    const peak = wordMotion(liftTime, duration).liftPx
    const travel = elapsed => wordMotion(elapsed, duration).liftPx / peak
    assert.equal(wordMotion(1, duration).liftPx, 0)
    assert.ok(travel(liftTime * 0.1) < 0.05)
    assert.ok(travel(liftTime * 0.5) > 0.45 && travel(liftTime * 0.5) < 0.55)
    assert.ok(travel(liftTime * 0.8) > 0.85 && travel(liftTime * 0.8) < 0.93)
    assert.equal(wordMotion(liftTime + 1000, duration).liftPx, peak)
  }
})

test('lyricInterludeState detects long intros, timed interludes, untimed gaps, and exit window', () => {
  const timedLines = [
    {timeMs: 6000, endTimeMs: 9000, text: 'First line'},
    {timeMs: 16000, endTimeMs: 19000, text: 'After interlude'},
    {timeMs: 20500, endTimeMs: 23000, text: 'Immediate next line'}
  ]

  // Before intro grace start -> null
  assert.equal(lyricInterludeState(timedLines, 100), null)

  // Mid-intro -> dots before line 0
  const intro = lyricInterludeState(timedLines, 3200)
  assert.ok(intro)
  assert.equal(intro.beforeIndex, 0)
  assert.equal(intro.exiting, false)
  assert.ok(intro.dots[0] > 0 && intro.dots[0] <= 1)

  // Right before vocals enter -> exiting flag turns true
  const introExit = lyricInterludeState(timedLines, 5850)
  assert.ok(introExit?.exiting)

  // During active line 0 -> null
  assert.equal(lyricInterludeState(timedLines, 7500), null)

  // During 7s timed instrumental gap -> dots before line 1
  const midGap = lyricInterludeState(timedLines, 12500)
  assert.ok(midGap)
  assert.equal(midGap.beforeIndex, 1)
  assert.ok(midGap.dots[0] === 1 && midGap.dots[1] > 0)

  // Short 1.5s gap between line 1 & 2 -> no interlude dots
  assert.equal(lyricInterludeState(timedLines, 19800), null)

  // Untimed lyrics with >=10s gap
  const untimed = [
    {timeMs: 1000, text: 'Hello'},
    {timeMs: 15000, text: 'Later'}
  ]
  assert.equal(lyricInterludeState(untimed, 2000), null)
  const untimedGap = lyricInterludeState(untimed, 9500)
  assert.ok(untimedGap)
  assert.equal(untimedGap.beforeIndex, 1)
})

test('shared lyric styles preserve Chromium WebView 66 car fallbacks and responsive tablet landscape alignment', () => {
  const css = readFileSync(new URL('../src/styles/components/lyrics.css', import.meta.url), 'utf8')
  // WebView 66 fallback without color-mix must precede the @supports enhancement.
  const fallbackIdx = css.indexOf('background-image:linear-gradient(to right,var(--lyric-active) var(--word-progress,0%),var(--lyric-unsung) var(--word-progress,0%))')
  const enhancedIdx = css.indexOf('@supports (color: color-mix(in srgb, #fff, #000))')
  assert.ok(fallbackIdx > 0 && enhancedIdx > fallbackIdx, 'plain linear-gradient fallback must appear before @supports color-mix')
  // Car / large-screen layout must not promote every lyric word into a composited inline-block layer.
  assert.match(css, /:root:not\(\[data-layout="large"\]\)\s+\.lyric-word\s*\{[^}]*display:inline-block/)
  // Tablet landscape aligns left like iPadOS Apple Music; phone/portrait stays centered.
  assert.match(css, /@media\(min-width:961px\)\s*\{[^}]*:root\[data-layout="mobile"\]\s+\.lyrics-scroll\s+p\s*\{[^}]*text-align:left/)
  assert.match(css, /@media\(max-width:960px\)\s*\{[^}]*:root\[data-layout="mobile"\]\s+\.lyrics-scroll\s+p\s*\{[^}]*text-align:center/)
})
