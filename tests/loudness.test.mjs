import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {readFile, writeFile, mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
async function load(path, loader = {}) {
  const built = await build({entryPoints: [path], bundle: true, write: false, format: 'esm', platform: 'node', loader, resolveExtensions: ['.ets', '.ts', '.js']})
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)
}
const {safeGainDb, outputVolume, createOutputGain} = await load('src/features/player/outputGain.ts')
const {OutputGain} = await load('native/ohos-player/ohos/OutputGain.ets', {'.ets': 'ts'})
const fixtures = JSON.parse(await readFile('tests/fixtures/loudness.json', 'utf8'))
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`)
test('desktop and Harmony use player headroom before ducking', () => {
  for (const {gainDb} of fixtures) {
    const gain = new OutputGain()
    gain.configure(true, 1)
    gain.plan(gainDb)
    gain.transition(0, false)
    for (const volume of [0, 0.2, 0.7, 0.9, 1]) {
      const expected = Math.min(1, volume * Math.pow(10, gainDb / 20))
      near(gain.level(volume, 1, 0), expected)
      near(gain.level(volume, 0.2, 0), expected * 0.2)
      near(outputVolume(volume, gainDb), expected)
      near(outputVolume(volume, gainDb, 0.2), expected * 0.2)
    }
  }
  for (const bad of [undefined, NaN, Infinity, -Infinity]) assert.equal(safeGainDb(bad), 0)
  assert.equal(safeGainDb(9), 6)
})
test('toggles ramp in dB, rapid toggles start at the current level, new tracks do not inherit old attenuation', () => {
  let now = 0
  const desktop = createOutputGain(() => now),
    native = new OutputGain()
  native.configure(true, 1)
  native.plan(-12)
  native.transition(now, true)
  desktop.set(-12, true)
  for (now = 0; now <= 300; now += 30) near(native.level(1, 1, now), outputVolume(1, desktop.current()))
  now = 300
  near(desktop.current(), -12)
  native.configure(false, 2)
  native.transition(now, true)
  desktop.set(0, true)
  now = 400
  near(native.current(now), desktop.current())
  near(desktop.current(), -8)
  assert.equal(native.configure(true, 1), false) // delayed old play cannot re-enable normalization
  native.configure(true, 3)
  native.transition(now, true)
  desktop.set(-12, true)
  now = 700
  near(native.current(now), -12)
  near(desktop.current(), -12)
  assert.equal(native.plan(-18, 2), false)
  near(native.gainDb, -12)
  native.plan(0)
  native.transition(now, false)
  desktop.set(0)
  near(native.level(0.7, 1, now), 0.7)
  near(outputVolume(0.7, desktop.current()), 0.7)
})
test('iOS output renders the same plans and rejects stale settings', {skip: process.platform !== 'darwin'}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bilimusic-loudness-'))
  try {
    const source = await readFile('native/ios-player/ios/Sources/OutputGain.swift', 'utf8')
    const cases = fixtures.map(f => `check(${f.gainDb},${Math.pow(10, f.gainDb / 20)})`).join('\n')
    await writeFile(
      join(dir, 'main.swift'),
      source +
        `
func near(_ a:Float,_ b:Float){precondition(abs(a-b)<0.000001)}
func check(_ db:Double,_ expected:Double){
    var g=OutputGain()
    precondition(g.configure(true,1))
    g.plan(db)
    g.transition(0,smooth:false)
    for volume: Float in [0,0.2,0.7,0.9,1] {
        near(g.level(volume,0),min(1,Float(expected)*volume))
    }
}
${cases}
var g=OutputGain();precondition(g.configure(true,2));g.plan(-12);g.transition(0,smooth:true);near(g.level(1,150),Float(pow(10.0,-6.0/20)))
precondition(!g.configure(false,1));g.transition(300,smooth:false);near(g.level(1,300),Float(pow(10.0,-12.0/20)))
precondition(!g.plan(-18,version:1));near(g.level(1,300),Float(pow(10.0,-12.0/20)))
precondition(g.configure(false,3));g.transition(300,smooth:true);near(g.level(1,600),1)
g.plan(Double.nan);g.configure(true,4);g.transition(600,smooth:false);near(g.level(1,600),1)
`
    )
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- test helper intentionally uses PATH
    const compile = spawnSync('swiftc', [join(dir, 'main.swift'), '-o', join(dir, 'check')], {encoding: 'utf8'})
    assert.equal(compile.status, 0, compile.stderr)
    const run = spawnSync(join(dir, 'check'), [], {encoding: 'utf8'})
    assert.equal(run.status, 0, run.stderr)
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
})

test('loudness defaults off and persists as an independent device preference', async () => {
  const saved = globalThis.localStorage,
    values = new Map()
  globalThis.localStorage = {getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value)}
  try {
    const built = await build({entryPoints: ['src/services/loudness.ts'], bundle: true, write: false, format: 'cjs', platform: 'node'})
    const create = () => {
      const m = {exports: {}}
      new Function('module', 'exports', built.outputFiles[0].text)(m, m.exports)
      return m.exports
    }
    const first = create()
    assert.equal(first.useLoudnessSettings.getState().enabled, false)
    values.set('bilimusic-loudness-v1', JSON.stringify({enabled: true, revision: 42}))
    const legacy = create()
    assert.deepEqual(legacy.useLoudnessSettings.getState(), {enabled: true, mode: 'global', revision: 42})
    legacy.setLoudnessMode('local')
    const revision = legacy.useLoudnessSettings.getState().revision
    const restarted = create()
    assert.deepEqual(restarted.useLoudnessSettings.getState(), {enabled: true, mode: 'local', revision})
    restarted.setLoudnessMode('off')
    assert.equal(restarted.useLoudnessSettings.getState().enabled, false)
    assert.ok(restarted.useLoudnessSettings.getState().revision > revision)
    assert.deepEqual([...values.keys()], ['bilimusic-loudness-v1'])
  } finally {
    globalThis.localStorage = saved
  }
})

test('playback commands send loudness mode and revision with the track ID', async () => {
  const {configureLoudnessMode, getTrackPlaybackPlan} = await load('src/services/desktopApi.ts')
  const saved = globalThis.window
  const calls = []
  globalThis.window = {__TAURI_INTERNALS__: {invoke: (command, args) => calls.push({command, args})}}
  try {
    const track = {id: 'bilibili:BVtest:1'}
    const loudness = {mode: 'local', revision: 42}
    await getTrackPlaybackPlan(track, false, false, false, loudness)
    await configureLoudnessMode(loudness.mode, track.id, loudness.revision)
    assert.deepEqual(calls, [
      {command: 'track_playback_plan', args: {trackId: track.id, refresh: false, preferOnline: false, loudness}},
      {command: 'playback_configure_loudness', args: {mode: 'local', trackId: track.id, revision: 42}}
    ])
  } finally {
    globalThis.window = saved
  }
})
