import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {readFile} from 'node:fs/promises'
const output = await build({
  entryPoints: ['src/features/player/playerStore.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand', 'zustand/middleware'],
  plugins: [
    {
      name: 'visibility-boundary',
      setup(b) {
        b.onResolve({filter: /services\/contentVisibility$/}, () => ({path: 'visibility', namespace: 'visibility-test'}))
        b.onLoad({filter: /.*/, namespace: 'visibility-test'}, () => ({contents: `import {create} from 'zustand'; export const useContentVisibility=create(()=>({session:'test-session',rules:[]})); export const ensureVisibility=async()=>{};`}))
      }
    },
    {
      name: 'ios-boundary',
      setup(b) {
        b.onResolve({filter: /services\/desktopApi$/}, () => ({path: 'api', namespace: 'mock'}))
        b.onResolve({filter: /services\/platform$/}, () => ({path: 'platform', namespace: 'mock'}))
        b.onResolve({filter: /^\.\/(mobileAudio|iosAudio)$/}, args => ({path: args.path, namespace: 'mock'}))
        b.onLoad({filter: /.*/, namespace: 'mock'}, ({path}) => ({
          contents:
            path === 'api'
              ? `
      export const inDesktopShell = true;
      export const recordPlayedTrack = async t => t;
      export const getVideoParts = async () => ({ parts: [] });
      export const getTrackPlaybackUrl = t => globalThis.iosTest.resolve(t);
      export const configureLoudnessMode = async () => ({gainDb: 0});
      export const getTrackPlaybackPlan = async (t,r) => globalThis.iosTest?.plan ? globalThis.iosTest.plan(t,r) : ({url:await getTrackPlaybackUrl(t,r)});
    `
              : path === 'platform'
                ? 'export const isAndroid = false; export const isMobile = true; export const isIOS = true; export const isOHOS = false'
                : path === './iosAudio'
                  ? `
      export const syncIOSQueue = async (...args) => { globalThis.iosTest.queues.push(args); if(globalThis.iosTest.queueDelay) await globalThis.iosTest.queueDelay; };
      export const playIOSAudio = async (...args) => globalThis.iosTest.plays.push(args);
      export const iosListenerAge = () => globalThis.iosTest.listenerAge ?? 0;
      export const restartIOSAudioObservation = async () => { globalThis.iosTest.rebinds++ };
    `
                  : `
      export const setMobileCollection = async () => {};
      export const observeMobileAudio = cb => { globalThis.iosTest.event = state => { globalThis.iosTest.state = state; cb(state) }; return Promise.resolve() };
      export const snapshotMobileAudio = async () => globalThis.iosTest.snapshot ? globalThis.iosTest.snapshot() : globalThis.iosTest.state || ({});
      export const mobilePlaybackClock = () => 0;
      export const controlMobileAudio = async (...args) => { globalThis.iosTest.controls.push(args); if (args[0] === 'stop' && globalThis.iosTest.stop) await globalThis.iosTest.stop(); };
      export const prepareMobileAudio = async t => globalThis.iosTest.controls.push(['prepare', t.id]);
      export const playMobileAudio = async (...args) => globalThis.iosTest.plays.push(args);
    `
        }))
      }
    }
  ]
})
function setup() {
  const listeners = new Map()
  globalThis.window = {
    addEventListener(type, callback) {
      listeners.set(type, callback)
    },
    dispatchEvent(event) {
      globalThis.iosTest.events.push(event.type)
    },
    setInterval() {
      return 0
    }
  }
  globalThis.document = {addEventListener() {}}
  globalThis.localStorage = {getItem: () => null, setItem() {}, removeItem() {}}
  globalThis.Audio = class {
    constructor() {
      throw new Error('iOS must not create WebView audio')
    }
  }
  globalThis.iosTest = {events: [], controls: [], plays: [], queues: [], listeners, rebinds: 0, resolve: async t => `http://127.0.0.1:1234/token/${t.id}`}
  const m = {exports: {}}
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(createRequire(import.meta.url), m, m.exports)
  return m.exports
}
const track = id => ({id, title: `song ${id}`, artist: '歌手', durationSeconds: 120, source: {provider: 'bilibili', bvid: 'BV123', cid: Number(id), page: Number(id)}})

test('iOS sends its full queue, playback mode, audio, seek and volume to native playback', async () => {
  const {usePlayerStore: s} = setup()
  await s.getState().playFromList([track('1'), track('2')], '1')
  assert.equal(iosTest.plays.length, 1)
  assert.deepEqual(
    iosTest.queues.at(-1)[0].map(t => t.id),
    ['1', '2']
  )
  assert.equal(iosTest.queues.at(-1)[1], 'all')
  iosTest.event({id: '1', status: 'playing', position: 12, duration: 120, stopped: false})
  s.getState().seek(20)
  s.getState().setVolume(0.3)
  await s.getState().toggle()
  assert.deepEqual(iosTest.controls.slice(-3), [['seek', 20], ['volume', 0.3], ['pause']])
  s.getState().cyclePlaybackMode()
  await Promise.resolve()
  assert.equal(iosTest.queues.at(-1)[1], 'one')
})
test('iOS reconciles background native track changes without resolving or playing twice', async () => {
  const {usePlayerStore: s} = setup()
  await s.getState().playFromList([track('1'), track('2')], '1')
  iosTest.event({id: '1', status: 'playing', position: 100, stopped: false})
  iosTest.event({id: '2', track: track('2'), status: 'buffering', stopped: true})
  assert.equal(s.getState().current.id, '2')
  iosTest.event({id: '2', track: track('2'), status: 'playing', position: 3, duration: 120, stopped: false})
  assert.equal(s.getState().status, 'playing')
  assert.equal(s.getState().progressSeconds, 3)
  assert.equal(iosTest.plays.length, 1)
})

test('iOS coalesces foreground notification and preserves its rebind request during a pending snapshot', async () => {
  const {usePlayerStore: store} = setup()
  await store.getState().play(track('1'))
  let finishProbe
  iosTest.snapshot = () =>
    new Promise(resolve => {
      finishProbe = resolve
    })
  iosTest.listeners.get('focus')()
  await new Promise(resolve => setImmediate(resolve))
  iosTest.listenerAge = 3000
  iosTest.listeners.get('pageshow')()
  iosTest.listeners.get('focus')()
  iosTest.snapshot = async () => ({id: '1', status: 'playing', position: 9})
  finishProbe({id: '1', status: 'playing', position: 8})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(iosTest.rebinds, 1)
  assert.equal(store.getState().progressSeconds, 9)
  assert.equal(iosTest.events.filter(event => event === 'bilimusic-playback-reconciled').length, 1)
})
test('iOS cancelling URL resolution prevents late native autoplay', async () => {
  const {usePlayerStore: s} = setup()
  let resolve
  iosTest.resolve = () =>
    new Promise(_resolve => {
      resolve = _resolve
    })
  const pending = s.getState().play(track('1'))
  while (!resolve) await Promise.resolve()
  await s.getState().toggle()
  resolve('http://127.0.0.1:1234/token/late')
  await pending
  assert.equal(iosTest.plays.length, 0)
  assert.equal(s.getState().status, 'paused')
})
test('iOS account reset cannot revive a background track from the previous account', async () => {
  const {usePlayerStore: s, resetPlayerForAccount} = setup()
  await s.getState().playFromList([track('1'), track('2')], '1')
  await resetPlayerForAccount()
  iosTest.event({id: '2', track: track('2'), status: 'playing', position: 3, stopped: false})
  assert.equal(s.getState().current, null)
  assert.deepEqual(s.getState().queue, [])
  assert.equal(s.getState().status, 'paused')
})

test('iOS restores the parts of a video expanded during background queue playback', async () => {
  const {usePlayerStore: store} = setup()
  const episode = {...track('2'), resolveParts: true}
  await store.getState().playFromList([track('1'), episode], '1')
  iosTest.event({id: '2', track: track('2'), status: 'playing', position: 8, stopped: false, expandedEntries: {'2': [track('2'), track('3')]}})
  assert.deepEqual(
    store.getState().queue.map(t => t.id),
    ['1', '2', '3']
  )
  assert.equal(store.getState().current.id, '2')
  assert.equal(store.getState().progressSeconds, 8)
  assert.equal(iosTest.plays.length, 1)
})

test('iOS background queue receives automatic resume preference changes', async () => {
  const {usePlayerStore: store} = setup()
  await store.getState().playFromList([track('1'), track('2')], '1')
  assert.equal(iosTest.queues.at(-1)[3], 0)
  store.getState().setResumeThreshold(null)
  await Promise.resolve()
  assert.equal(iosTest.queues.at(-1)[3], null)
  store.getState().setResumeThreshold(600)
  await Promise.resolve()
  assert.equal(iosTest.queues.at(-1)[3], 600)
  await store.getState().playFromList([track('1'), track('2')], '1', {kind: 'season', title: '合集', collectionRef: 'season:42'})
  await Promise.resolve()
  assert.equal(iosTest.queues.at(-1)[4].collectionRef, 'season:42')
})

test('iOS native recovery is bounded and a later user retry retains the current position', async () => {
  const {usePlayerStore: store} = setup()
  let resolutions = 0
  iosTest.resolve = async t => {
    resolutions++
    return `http://127.0.0.1:1234/token/${t.id}`
  }
  await store.getState().playFromList([track('1'), track('2')], '1')
  iosTest.event({id: '1', status: 'playing', position: 42, duration: 120, stopped: false})
  // The native player has already refreshed the source. The WebView must not
  // launch another recovery cycle if that bounded attempt failed offline.
  iosTest.event({id: '1', status: 'error', position: 42, stopped: false, error: 'Could not connect to the server', recoveryAttempted: true})
  await new Promise(setImmediate)
  assert.equal(resolutions, 1)
  assert.equal(store.getState().status, 'error')
  store.getState().setResumeThreshold(null)
  await store.getState().toggle()
  assert.equal(resolutions, 2)
  assert.equal(iosTest.plays.at(-1)[2], 42)
  assert.deepEqual(
    store.getState().queue.map(t => t.id),
    ['1', '2']
  )
})

test('account reset clears immediately and ignores native events until stop completes', async () => {
  const {usePlayerStore: store, resetPlayerForAccount} = setup()
  await store.getState().playFromList([track('1'), track('2')], '1')
  let finishStop
  iosTest.stop = () =>
    new Promise(resolve => {
      finishStop = resolve
    })
  const reset = resetPlayerForAccount()
  assert.equal(store.getState().current, null)
  assert.deepEqual(store.getState().queue, [])
  assert.equal(resetPlayerForAccount(), reset)
  iosTest.event({id: '1', track: track('1'), status: 'playing', position: 30, sleepDeadline: 99999})
  assert.equal(store.getState().sleep.deadline, 0)
  await store.getState().playFromList([track('2')], '2')
  assert.deepEqual(store.getState().queue, [])
  finishStop()
  await reset
  assert.equal(iosTest.controls.filter(([action]) => action === 'stop').length, 1)
  await store.getState().playFromList([track('2')], '2')
  assert.equal(store.getState().current.id, '2')
})

test('mobile startup hands the native player both sources without starting a second track or recording twice', async () => {
  const {usePlayerStore: store} = setup()
  iosTest.plan = async () => ({url: 'http://127.0.0.1:1234/fast', upgradeUrl: 'http://127.0.0.1:1234/high'})
  await store.getState().play(track('1'))
  assert.equal(iosTest.plays.length, 1)
  assert.equal(iosTest.plays[0][1], 'http://127.0.0.1:1234/fast')
  assert.equal(iosTest.plays[0][8], 'http://127.0.0.1:1234/high')
  assert.equal(store.getState().queue.length, 1)
})

test('iOS defers automatic duration decisions to native readiness and leaves explicit starts untouched', async () => {
  const {usePlayerStore: s} = setup()
  s.getState().setResumeThreshold(600)
  const unknown = {...track('1'), durationSeconds: 0}
  await s.getState().play(unknown)
  assert.deepEqual(iosTest.plays.at(-1)[9], {enabled: true, thresholdSeconds: 600, collection: false, durationSeconds: 0})
  await s.getState().play({...track('2'), source: {...track('2').source, page: 1}}, 42)
  assert.equal(iosTest.plays.at(-1)[2], 42)
  assert.equal(iosTest.plays.at(-1)[9], undefined)
})

test('native same-track repeats refresh recents once per logical session; source switches do not duplicate it', async () => {
  const {usePlayerStore: s} = setup()
  await new Promise(setImmediate)
  const a = track('1')
  await s.getState().play(a)
  const sample = {id: a.id, track: a, engineInstanceId: 'native-engine', sessionId: 'first-play', sourceRevision: 1, status: 'playing', position: 1}
  iosTest.event(sample)
  iosTest.event({...sample, position: 2})
  iosTest.event({...sample, sourceRevision: 2, position: 3})
  assert.equal(iosTest.events.filter(e => e === 'bilimusic-recent-changed').length, 1)
  iosTest.event({...sample, sessionId: 'second-play', sourceRevision: 3, position: 0})
  assert.equal(iosTest.events.filter(e => e === 'bilimusic-recent-changed').length, 2)
})
test('iOS fallback previous switches on the first tap without seeking the current track', async () => {
  const {usePlayerStore: store} = setup()
  await store.getState().playFromList([track('1'), track('2')], '2')
  iosTest.event({id: '2', position: 30, status: 'playing'})
  assert.equal(store.getState().progressSeconds, 30)
  await store.getState().previous()
  assert.equal(store.getState().current.id, '1')
  assert.equal(iosTest.plays.at(-1)[0].id, '1')
  assert.ok(!iosTest.controls.some(([action]) => action === 'seek'))
})

test('mobile foreground transport shares the autonomous native shuffle history and ignores echoed actions', async () => {
  const {usePlayerStore: s} = setup()
  await s.getState().playFromList([track('1'), track('2')], '1')
  iosTest.event({id: '1', status: 'playing', position: 12, capabilities: {autonomousQueue: true}})
  const plays = iosTest.plays.length
  await s.getState().next()
  await s.getState().previous()
  assert.deepEqual(iosTest.controls.slice(-2), [['next'], ['previous']])
  assert.equal(iosTest.plays.length, plays)
  const controls = iosTest.controls.length
  iosTest.event({id: '1', action: 'next', autonomousQueue: true})
  assert.equal(iosTest.controls.length, controls)
})
test('mobile next waits for the latest shuffle mode mirror before asking native to select', async () => {
  const {usePlayerStore: s} = setup()
  await s.getState().playFromList([track('1'), track('2')], '1')
  iosTest.event({id: '1', status: 'playing', capabilities: {autonomousQueue: true}})
  let release
  iosTest.queueDelay = new Promise(resolve => {
    release = resolve
  })
  s.getState().toggleShuffle()
  await Promise.resolve()
  const pending = s.getState().next()
  await Promise.resolve()
  assert.ok(!iosTest.controls.some(row => row[0] === 'next'))
  release()
  await pending
  assert.equal(iosTest.queues.at(-1)[2], true)
  assert.equal(iosTest.controls.at(-1)[0], 'next')
})

test('iOS quality handoff keeps the original Now Playing session and both of its player bindings', async () => {
  const sources = new URL('../native/ios-player/ios/Sources/', import.meta.url)
  const [transport, session] = await Promise.all(['PlayerPlugin.swift', 'SystemMediaSession.swift'].map(name => readFile(new URL(name, sources), 'utf8')))
  // Removing a player from a manually published session throws in MediaPlayer
  // on iOS 27. The standby player must be bound before either slot is used.
  assert.match(transport, /SystemMediaSession\(players: \[player, standbyPlayer\]\)/)
  assert.doesNotMatch(transport + session, /\.(?:removePlayer|addPlayer)\(/)
  assert.match(transport, /candidate\.status == \.readyToPlay, candidate\.rate == 0/)
})
