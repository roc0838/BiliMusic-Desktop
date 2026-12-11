import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
const mocks = {
  react:
    'export const useRef=(v)=>globalThis.alignFixture.react.useRef(v);export const useState=(v)=>globalThis.alignFixture.react.useState(v);export const useEffect=(f,d)=>globalThis.alignFixture.react.useEffect(f,d);export const useLayoutEffect=(f,d)=>globalThis.alignFixture.react.useEffect(f,d);export const useCallback=f=>globalThis.alignFixture.react.useCallback(f);export const useSyncExternalStore=(_,read)=>read();',
  account: 'export const accountEpoch=()=>globalThis.alignFixture.epoch;',
  player: 'export const logicalPlaybackIdentity=()=>globalThis.alignFixture.playback;export const usePlayerStore=select=>select();usePlayerStore.getState=()=>({current:globalThis.alignFixture.playback, durationSeconds:globalThis.alignFixture.duration});',
  offline: 'export const isPlaybackOffline=()=>Boolean(globalThis.alignFixture.offline);',
  api: 'export const commandErrorMessage=String;export const setStoredLyricsBias=(...a)=>globalThis.alignFixture.save(...a);',
  alignment: 'export const automaticLyricBias=(...a)=>globalThis.alignFixture.calculate(...a);'
}
const built = await build({
  stdin: {
    contents: "export {useAutoLyricAlignment} from './src/features/lyrics/useAutoLyricAlignment';export {LyricBiasConflict} from './src/domain/lyrics'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'alignment-races',
      setup(b) {
        for (const [filter, path] of [
          [/^react$/, 'react'],
          [/services\/accountScope$/, 'account'],
          [/player\/playerStore$/, 'player'],
          [/player\/offlinePlayback$/, 'offline'],
          [/services\/desktopApi$/, 'api'],
          [/\/autoAlignment$/, 'alignment']
        ]) {
          b.onResolve({filter}, () => ({path, namespace: 'mock'}))
        }
        b.onLoad({filter: /.*/, namespace: 'mock'}, ({path}) => ({contents: mocks[path]}))
      }
    }
  ]
})
const m = {exports: {}}
new Function('require', 'module', 'exports', built.outputFiles[0].text)(createRequire(import.meta.url), m, m.exports)
const deferred = () => {
  let resolve, reject
  const promise = new Promise((_resolve, _reject) => {
    resolve = _resolve
    reject = _reject
  })
  return {promise, resolve, reject}
}
let sequence = 0
const turn = () => new Promise(setImmediate)
function setup(overrides = {}) {
  const slots = [],
    effects = []
  let cursor = 0
  const f = (globalThis.alignFixture = {
    epoch: 0,
    playback: {id: 'a'},
    writes: [],
    applied: [],
    updates: [],
    conflicts: [],
    stateWrites: 0,
    calculate: async () => ({ok: true, biasMs: 2500}),
    save: async (id, value, expected, biasSource) => {
      f.writes.push({id, value, expected, biasSource})
      return {...expected, biasMs: value, biasSource}
    }
  })
  f.react = {
    useRef(v) {
      const i = cursor++
      slots[i] ??= {current: v}
      return slots[i]
    },
    useState(v) {
      const i = cursor++
      slots[i] ??= {value: typeof v === 'function' ? v() : v}
      return [
        slots[i].value,
        v => {
          f.stateWrites++
          slots[i].value = typeof v === 'function' ? v(slots[i].value) : v
        }
      ]
    },
    useCallback(fn) {
      const i = cursor++
      slots[i] ??= fn
      return slots[i]
    },
    useEffect(fn, deps) {
      const i = cursor++,
        previous = slots[i]
      if (!previous || !deps || deps.some((d, j) => d !== previous.deps[j])) {
        effects.push(() => {
          previous?.cleanup?.()
          slots[i] = {deps, cleanup: fn()}
        })
      }
    }
  }
  f.options = {
    track: {id: 'a', durationSeconds: 255, source: {provider: 'bilibili', bvid: 'BV1', cid: 1}},
    stored: {trackId: 'a', writeToken: `choice-${++sequence}`, biasMs: 0, biasSource: 'none'},
    lines: [{timeMs: 1000, text: 'line'}],
    enabled: true,
    manualEnabled: true,
    biasOpen: true,
    onAligned: saved => f.applied.push(saved),
    onConflict: latest => f.conflicts.push(latest),
    ...overrides
  }
  f.render = () => {
    cursor = 0
    const h = m.exports.useAutoLyricAlignment(f.options)
    while (effects.length) {
      effects.shift()()
    }
    return h
  }
  f.unmount = () => {
    for (const slot of slots) slot?.cleanup?.()
  }
  globalThis.window = new EventTarget()
  window.addEventListener('bilimusic-lyrics-updated', event => f.updates.push(event.detail))
  globalThis.CustomEvent ??= class extends Event {
    constructor(type, {detail}) {
      super(type)
      this.detail = detail
    }
  }
  f.render()
  return f
}
test('automatic offset saves once with the expected lyric snapshot and ignores repeated clicks', async () => {
  const f = setup(),
    calculation = deferred()
  f.calculate = () => calculation.promise
  const h = f.render(),
    first = h.run()
  await h.run()
  assert.equal(f.render().busy, true)
  assert.equal(f.writes.length, 0)
  calculation.resolve({ok: true, biasMs: 2500})
  await first
  assert.equal(f.writes.length, 1)
  assert.equal(f.writes[0].expected, f.options.stored)
  assert.equal(f.writes[0].biasSource, 'auto')
  assert.equal(f.applied[0].biasMs, 2500)
  assert.equal(f.render().busy, false)
  assert.equal(f.render().message, '歌词已自动对齐')
  f.unmount()
})
test('automatic alignment uses the playable duration and falls back to the track duration', async () => {
  for (const [duration, expected] of [
    [253.5, 253.5],
    [0, 255],
    [Infinity, 255]
  ]) {
    const f = setup()
    f.duration = duration
    f.calculate = async (_source, _lines, _valid, durationSeconds) => {
      assert.equal(durationSeconds, expected)
      return {ok: true, biasMs: -100}
    }
    await f.render().run()
    assert.equal(f.writes[0]?.value, -100)
    f.unmount()
  }
})
test('account, lyric, manual bias and playback ABA changes never apply stale results', async () => {
  for (const change of [
    f => f.epoch++,
    f => {
      f.options = {...f.options, stored: {...f.options.stored, writeToken: 'replacement'}}
      f.render()
    },
    f => {
      f.options = {...f.options, stored: {...f.options.stored, biasMs: 500}}
      f.render()
    },
    f => {
      f.playback = {id: 'b'}
      f.playback = {id: 'a'}
    },
    f => {
      f.options = {...f.options, manualEnabled: false}
      f.render()
    }
  ]) {
    const f = setup(),
      calculation = deferred()
    f.calculate = () => calculation.promise
    const pending = f.render().run()
    await new Promise(setImmediate)
    change(f)
    calculation.resolve({ok: true, biasMs: 2500})
    await pending
    assert.equal(f.writes.length, 0)
    assert.equal(f.applied.length, 0)
    f.unmount()
  }
})
test('closing during save or unmounting prevents late UI changes and late errors', async () => {
  for (const unmount of [false, true]) {
    const f = setup(),
      saving = deferred()
    let entered = false
    f.save = () => {
      entered = true
      return saving.promise
    }
    const pending = f.render().run()
    while (!entered) await new Promise(setImmediate)
    if (unmount) f.unmount()
    else {
      f.options = {...f.options, manualEnabled: false}
      f.render()
    }
    saving.reject(new Error('old request failed'))
    await pending
    assert.equal(f.applied.length, 0)
    if (!unmount) {
      assert.equal(f.render().message, '')
      f.unmount()
    }
  }
})

test('background alignment tries a fresh selection once and persists an auto result of zero without any UI feedback', async () => {
  const f = setup({biasOpen: false, manualEnabled: false})
  const calculation = deferred()
  let attempts = 0
  f.calculate = () => {
    attempts++
    return calculation.promise
  }
  assert.equal(f.render().busy, false)
  await turn()
  assert.equal(f.render().busy, false)
  calculation.resolve({ok: true, biasMs: 0})
  await turn()
  assert.equal(attempts, 1)
  assert.deepEqual(f.writes, [{id: 'a', value: 0, expected: f.options.stored, biasSource: 'auto'}])
  assert.deepEqual(f.applied, [{...f.options.stored, biasSource: 'auto'}])
  assert.deepEqual(f.updates, f.applied)
  f.options = {...f.options, stored: {...f.options.stored}}
  assert.equal(f.render().message, '')
  assert.equal(f.render().failed, false)
  await turn()
  assert.equal(attempts, 1)
  assert.equal(f.stateWrites, 0)
  const {options} = f
  f.unmount()
  const reopened = setup(options)
  reopened.calculate = async () => assert.fail('reopened lyrics should not retry the selection')
  await turn()
  assert.deepEqual(reopened.writes, [])
  reopened.unmount()
})

test('background alignment skips auto and manual offsets even at zero, and infers legacy unmarked offsets', async () => {
  for (const [biasSource, biasMs] of [
    ['auto', 0],
    ['manual', 0],
    [undefined, 500],
    ['none', 500],
    [undefined, 0]
  ]) {
    const f = setup({biasOpen: false, manualEnabled: false})
    f.options.stored = {...f.options.stored, biasSource, biasMs}
    let attempts = 0
    f.calculate = async () => {
      attempts++
      return {ok: true, biasMs: 0}
    }
    f.render()
    await turn()
    assert.equal(attempts, biasSource === undefined && biasMs === 0 ? 1 : 0)
    assert.equal(f.stateWrites, 0)
    f.unmount()
  }
})

test('background failures stay silent and only retry after a new lyric token', async () => {
  const f = setup({biasOpen: false, manualEnabled: false})
  let attempts = 0
  f.calculate = async () => {
    attempts++
    throw new Error('subtitle request failed')
  }
  await turn()
  f.options = {...f.options, stored: {...f.options.stored}}
  await turn()
  assert.equal(f.render().message, '')
  await turn()
  assert.equal(attempts, 1)
  f.options = {...f.options, stored: {...f.options.stored, writeToken: 'new-selection'}}
  f.render()
  await turn()
  assert.equal(attempts, 2)
  assert.equal(f.stateWrites, 0)
  assert.deepEqual(f.writes, [])
  f.unmount()
})

test('opening bias controls cancels an in-flight background calculation and allows explicit alignment', async () => {
  const f = setup({biasOpen: false, manualEnabled: false})
  const silent = deferred()
  f.calculate = () => silent.promise
  await turn()
  f.options = {...f.options, biasOpen: true, manualEnabled: true}
  f.render()
  f.calculate = async () => ({ok: true, biasMs: 400})
  await f.render().run()
  silent.resolve({ok: true, biasMs: 300})
  await turn()
  assert.deepEqual(
    f.writes.map(write => write.value),
    [400]
  )
  assert.equal(f.render().message, '歌词已自动对齐')
  f.unmount()
})

test('background conflicts refresh the current snapshot with zero feedback', async () => {
  const f = setup({biasOpen: false, manualEnabled: false})
  const current = {...f.options.stored, biasSource: 'manual'}
  f.save = async () => {
    throw new m.exports.LyricBiasConflict(current)
  }
  await turn()
  assert.deepEqual(f.conflicts, [current])
  assert.deepEqual(f.applied, [])
  assert.deepEqual(f.updates, [])
  assert.equal(f.stateWrites, 0)
  f.unmount()
})

test('manual alignment on auto or manual offsets remains available and reports errors', async () => {
  for (const biasSource of ['auto', 'manual']) {
    const f = setup()
    f.options.stored = {...f.options.stored, biasSource}
    f.calculate = async () => {
      throw new Error('no subtitles')
    }
    const pending = f.render().run()
    assert.equal(f.render().busy, true)
    await pending
    assert.equal(f.render().busy, false)
    assert.equal(f.render().failed, true)
    assert.match(f.render().message, /no subtitles/)
    f.calculate = async () => ({ok: true, biasMs: 0})
    await f.render().run()
    assert.equal(f.render().message, '歌词已自动对齐')
    assert.equal(f.writes[0].biasSource, 'auto')
    f.unmount()
  }
})
