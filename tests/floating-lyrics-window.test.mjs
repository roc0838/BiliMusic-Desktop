import assert from 'node:assert/strict'
import test from 'node:test'
import {createStore} from 'zustand/vanilla'
import {loadComponent} from './helpers/component-bundle.mjs'

const track = {id: 'audiobook', title: '有声书', source: {provider: 'bilibili', bvid: 'BVtest', cid: 1}}
const captions = (count, text = '测试字幕') => Array.from({length: count}, (_, index) => ({timeMs: index * 1500, endTimeMs: index * 1500 + 1100, text: `${text} ${index}`}))
const endOfTurn = () => new Promise(resolve => setImmediate(resolve))
Object.assign(globalThis, {window: new EventTarget(), document: new EventTarget(), localStorage: {getItem: () => null}})
test.after(() => {
  delete globalThis.window
  delete globalThis.document
  delete globalThis.localStorage
})

async function startRuntime(t, {ios = false, lines, pauseFirstUpdate = false}) {
  const updates = []
  const player = createStore(() => ({current: track, rate: 1, status: 'playing', progressSeconds: 0}))
  const subtitle = createStore(() => ({scope: 'book-captions', active: true, lines}))
  const platform = {isMobile: true, isIOS: ios, isAndroid: !ios, isOHOS: false}
  const desktop = {inDesktopShell: true, getStoredLyrics: async () => null}
  let release
  const pending = new Promise(resolve => {
    release = resolve
  })
  const {startFloatingLyrics} = await loadComponent('src/features/lyrics/floatingLyricsRuntime.ts', {
    '@tauri-apps/api/core': {
      async invoke(command, args) {
        if (command !== `plugin:${ios ? 'ios' : 'android'}-player|lyrics`) return {}
        const message = JSON.parse(args.data)
        if (message.action !== 'update' || !message.lines.length) return {}
        updates.push({message, bytes: Buffer.byteLength(args.data)})
        if (pauseFirstUpdate && updates.length === 1) await pending
        return {}
      }
    },
    '@tauri-apps/api/event': {listen: async () => () => {}},
    '../../services/platform': platform,
    './platform': platform,
    '../../services/desktopApi': desktop,
    './desktopApi': desktop,
    '../../services/accountScope': {accountEpoch: () => 0},
    './accountScope': {accountEpoch: () => 0},
    '../../services/subtitlePreference': {readSubtitlePreference: () => undefined},
    '../../services/theme': {useThemeStore: createStore(() => ({theme: 'dark'}))},
    '../../services/floatingLyricsPreferences': {useFloatingPreferences: createStore(() => ({fontSize: 18}))},
    '../player/playerStore': {
      usePlayerStore: player,
      playbackClock: () => player.getState().progressSeconds,
      nativeLyricPlaybackSession: () => 'native-session'
    },
    './useBiliSubtitles': {subtitleScope: () => 'book-captions', useSubtitleState: subtitle}
  })
  t.after(startFloatingLyrics())
  await endOfTurn()
  return {
    updates,
    subtitle,
    release,
    async seek(index) {
      player.setState({progressSeconds: index * 1.5})
      await endOfTurn()
    }
  }
}

function assertWindow(update, lines, index, ios = false) {
  const {message, bytes} = update
  assert.ok(message.lines.length <= 300)
  assert.ok(bytes < 30_000, `native payload uses ${bytes} bytes`)
  assert.deepEqual(
    message.lines.find(line => line.timeMs === lines[index].timeMs),
    lines[index]
  )
  assert.equal(message.subtitles, true)
  if (ios) {
    assert.equal(message.lrc, undefined)
  } else {
    assert.equal(message.session, 'native-session')
    assert.equal(message.lrc.split('\n').length, message.lines.length)
    assert.equal((message.lines[0].timeMs / 1500) % 2, 0, 'the Android overlay preserves physical row parity')
  }
}

test('Android sends bounded native subtitle updates at the edge and after forward and backward seeks', async t => {
  const lines = captions(6000)
  const {updates, seek} = await startRuntime(t, {lines})
  assert.equal(updates.length, 1)
  assertWindow(updates[0], lines, 0)
  await seek(10)
  assert.equal(updates.length, 1)
  const edge = updates[0].message.lines.length - 30
  await seek(edge - 1)
  assert.equal(updates.length, 1)
  await seek(edge)
  assert.equal(updates.length, 2)
  assertWindow(updates[1], lines, edge)
  await seek(4000)
  assert.equal(updates.length, 3)
  assertWindow(updates[2], lines, 4000)
  const backwardEdge = updates[2].message.lines[0].timeMs / 1500 + 30
  await seek(backwardEdge)
  assert.equal(updates.length, 3)
  await seek(backwardEdge - 1)
  assert.equal(updates.length, 4)
  assertWindow(updates[3], lines, backwardEdge - 1)
  await seek(5999)
  assertWindow(updates.at(-1), lines, 5999)
  await seek(0)
  assertWindow(updates.at(-1), lines, 0)
})

test('iOS keeps full short timelines and budgets UTF-8 bytes for long captions', async t => {
  const short = captions(400)
  const {updates, seek, subtitle} = await startRuntime(t, {ios: true, lines: short})
  assert.deepEqual(updates[0].message.lines, short)
  await seek(200)
  assert.equal(updates.length, 1)
  const long = captions(6000, '较长的一段人工智能生成的字幕。'.repeat(10))
  subtitle.setState({lines: long})
  await endOfTurn()
  assertWindow(updates.at(-1), long, 200, true)
  await seek(4000)
  assertWindow(updates.at(-1), long, 4000, true)
  assert.ok(updates.at(-1).message.lines.length < 300)
})

test('an in-flight native publish coalesces seeks and sends the latest window', async t => {
  const lines = captions(6000)
  const {updates, seek, release} = await startRuntime(t, {lines, pauseFirstUpdate: true})
  await seek(3000)
  await seek(4000)
  assert.equal(updates.length, 1)
  release()
  await endOfTurn()
  assert.equal(updates.length, 2)
  assertWindow(updates[1], lines, 4000)
})
