import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {build} from 'esbuild'

const output = await build({
  stdin: {
    contents: "export * from './src/features/lyrics/useBiliSubtitles'; export {displaySubtitleChoice} from './src/domain/subtitleLanguage'; export {automaticLyricBias} from './src/features/lyrics/autoAlignment'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['zustand', 'react'],
  plugins: [
    {
      name: 'subtitle-preference-fixture',
      setup(builder) {
        const modules = {
          react: 'export const useState=initial=>fixture.state(initial);export const useEffect=effect=>fixture.effects.push(effect);export const useMemo=fn=>fn();',
          'react-query': 'export const useQuery=options=>fixture.query(options);export const useQueryClient=()=>({});',
          playerStore: 'export const usePlayerStore=selector=>selector(usePlayerStore.getState());usePlayerStore.getState=()=>({current:fixture.track,durationSeconds:180,progressSeconds:1});',
          desktopApi: 'export const inDesktopShell=true;export const getStoredLyrics=(...args)=>fixture.invoke("lyrics",args);export const commandErrorMessage=String;',
          mediaSources: 'export const getSubtitles=(...args)=>fixture.invoke("choices",args);export const getSubtitleLines=(...args)=>fixture.invoke("lines",args);',
          offlinePlayback: 'export const isPlaybackOffline=offline=>offline;export const useOfflinePlayback=selector=>selector(useOfflinePlayback.getState());useOfflinePlayback.getState=()=>({offline:fixture.offline});',
          useAutoLyricAlignment: 'export const useAutoLyricAlignment=options=>fixture.alignment(options);'
        }
        builder.onResolve({filter: /^(?:react|@tanstack\/react-query)$|\/(playerStore|desktopApi|mediaSources|offlinePlayback|useAutoLyricAlignment)$/}, ({path}) => ({path: path.split('/').at(-1), namespace: 'fixture'}))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, ({path}) => ({contents: modules[path]}))
      }
    }
  ]
})
const module = {exports: {}}
new Function('require', 'module', 'exports', 'fixture', output.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports, {
  get effects() {
    return context.effects
  },
  get track() {
    return context.track
  },
  state(initial) {
    const index = context.cursor++
    if (!(index in context.states)) context.states[index] = typeof initial === 'function' ? initial() : initial
    return [context.states[index], value => (context.states[index] = value)]
  },
  get offline() {
    return Boolean(context.offline)
  },
  alignment(options) {
    context.alignment = options
  },
  invoke(name, args) {
    context.calls.push([name, ...args])
    if (name === 'lyrics') return context.lyrics
    if (name === 'choices') return context.choices
    return context.captions?.[args[2]]
  },
  query({queryKey, enabled, queryFn, networkMode}) {
    context.requested.push({queryKey, enabled, networkMode})
    if (queryKey.includes('subtitle-stored-lyrics')) {
      return {data: context.offline && networkMode === 'always' ? queryFn() : context.lyrics, isLoading: context.loading}
    }
    const data = context.offline && enabled && networkMode === 'always' ? queryFn() : undefined
    return {data, isSuccess: data !== undefined}
  }
})
const {SubtitleController, useSubtitleState, subtitleScope} = module.exports
const enabledKey = 'lyrics-subtitles'
const overrideKey = 'lyrics-subtitles-override'
const track = cid => ({id: `bilibili:BVsubtitle:${cid}`, source: {provider: 'bilibili', bvid: 'BVsubtitle', cid}})
const matched = {rawText: '[00:00.00]匹配歌词', parsedJson: '[{"timeMs":0,"text":"匹配歌词"}]'}
let context

function mount() {
  const storage = new Map()
  const session = new Map()
  const mockStorage = target => ({
    getItem: key => target.get(key) ?? null,
    setItem: (key, value) => target.set(key, value),
    removeItem: key => target.delete(key)
  })
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: mockStorage(storage)})
  Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, value: mockStorage(session)})
  globalThis.window = new EventTarget()
  context = {track: track(1), states: [], effects: [], cursor: 0, requested: [], calls: []}
  const render = () => {
    context.cursor = 0
    context.requested = []
    SubtitleController()
    for (const effect of context.effects.splice(0)) effect()?.()
    return useSubtitleState.getState()
  }
  return {storage, session, render}
}

test('saving matched lyrics clears only the song override, and the next song can still load captions', () => {
  const {storage, session, render} = mount()
  render().toggle()
  const enabled = render()
  assert.equal(enabled.active, true)
  assert.equal(session.get(overrideKey), subtitleScope(context.track.source))

  // The metadata save can replace the current source object without changing its identity.
  context.track = track(1)
  context.lyrics = matched
  enabled.clearOverride()
  const saved = render()
  assert.equal(saved.active, false)
  assert.equal(saved.preferred, true)
  assert.equal(session.has(overrideKey), false)
  assert.equal(storage.get(enabledKey), 'true')

  context.track = track(2)
  context.lyrics = undefined
  context.loading = true
  const waiting = render()
  assert.equal(waiting.preferred, true)
  assert.equal(waiting.active, false)
  context.loading = false
  assert.equal(render().active, true)
  assert.ok(context.requested.some(({queryKey, enabled}) => queryKey.includes('bili-subtitles') && queryKey.includes(2) && enabled))
})

test('the car preference can be turned off while matched lyrics are in use', () => {
  const {storage, session, render} = mount()
  context.lyrics = matched
  render().togglePreference()
  const enabled = render()
  assert.equal(enabled.preferred, true)
  assert.equal(enabled.active, false)
  assert.equal(session.get(overrideKey), '')
  assert.equal(storage.get(enabledKey), 'true')

  context.states = []
  assert.equal(render().preferred, true, 'persistent choice is restored when the controller remounts')
  render().togglePreference()
  assert.equal(storage.get(enabledKey), 'false')

  context.track = track(2)
  context.lyrics = undefined
  const next = render()
  assert.equal(next.preferred, false)
  assert.equal(next.active, false)
  assert.ok(context.requested.filter(request => !request.queryKey.includes('subtitle-stored-lyrics')).every(request => !request.enabled))
})

test('playback enables background alignment with timed lyrics and pauses it for subtitles or offline playback', () => {
  const {render} = mount()
  render()
  assert.equal(context.alignment.enabled, false)
  context.lyrics = matched
  assert.equal(render().active, false)
  assert.equal(context.alignment.enabled, true)
  render().toggle()
  assert.equal(render().active, true)
  assert.equal(context.alignment.enabled, false)
  render().toggle()
  context.offline = true
  render()
  assert.equal(context.alignment.enabled, false)
})

test('offline playback loads saved lyrics and lets the listener switch between locally available subtitle tracks', () => {
  const {render, storage} = mount()
  storage.set(enabledKey, 'true')
  context.offline = true
  context.lyrics = matched
  context.choices = [
    {language: 'ai-zh', languageKey: 'zh', label: 'AI 中文', ai: true},
    {language: 'zh-CN', languageKey: 'zh', label: '中文 CC', ai: false},
    {language: 'en', languageKey: 'en', label: 'English', ai: false}
  ]
  context.captions = {
    'zh-CN': [{timeMs: 1000, endTimeMs: 2000, text: '离线 CC 字幕'}],
    'ai-zh': [{timeMs: 1000, endTimeMs: 2000, text: '离线字幕'}],
    en: [{timeMs: 1000, endTimeMs: 2000, text: 'Offline captions'}]
  }
  const lyrics = render()
  assert.deepEqual(context.calls, [['lyrics', context.track.id, true]])
  assert.equal(lyrics.active, false)
  lyrics.toggle()
  const subtitles = render()
  assert.equal(subtitles.active, true)
  assert.deepEqual(subtitles.lines, context.captions['zh-CN'])
  subtitles.select('ai-zh')
  assert.deepEqual(render().lines, context.captions['ai-zh'])
  subtitles.select('en')
  assert.deepEqual(render().lines, context.captions.en)
  assert.ok(context.calls.some(([name, bvid, cid, offline]) => name === 'choices' && bvid === 'BVsubtitle' && cid === 1 && offline === true))
  assert.ok(context.calls.some(([name, , , language, offline]) => name === 'lines' && language === 'en' && offline === true))
  assert.ok(context.requested.every(request => request.networkMode === 'always'))
})

const {displaySubtitleChoice, automaticLyricBias} = module.exports
const choice = (language, languageKey, ai = false) => ({language, languageKey, label: language, ai})

test('default captions prefer native tracks in each language tier and preserve exact AI selections', () => {
  const aiZh = choice('ai-zh', 'zh', true)
  const aiEn = choice('ai-en', 'en', true)
  const en = choice('en-US', 'en')
  const zh = choice('zh-Hans', 'zh')
  assert.equal(displaySubtitleChoice([aiZh, aiEn, en, zh]), zh)
  assert.equal(displaySubtitleChoice([aiZh, aiEn, en, zh], undefined, new Set(['en'])), en)
  assert.equal(displaySubtitleChoice([aiEn, en]), en)
  assert.equal(displaySubtitleChoice([aiZh, en]), aiZh)
  assert.equal(displaySubtitleChoice([aiEn]), aiEn)
  assert.equal(displaySubtitleChoice([aiZh, zh], aiZh), aiZh)
  assert.equal(displaySubtitleChoice([aiZh, zh], choice('ai-cmn', 'zh', true)), zh)
})

test('automatic alignment prefers native cues by default and honors an exact saved choice', async () => {
  const {storage} = mount()
  const tags = [choice('ai-zh', 'zh', true), choice('zh-CN', 'zh')]
  context.choices = tags
  const lines = ['远方依稀还有那山川', '月亮照在我心间', '一片晚霞染红天空', '我们再次出发吧'].map((text, i) => ({text, timeMs: 10_000 + i * 5000}))
  const shifted = offset => lines.map(line => ({...line, timeMs: line.timeMs + offset}))
  context.captions = {'ai-zh': shifted(2000), 'zh-CN': shifted(1000)}
  const calculate = () => automaticLyricBias(context.track.source, lines, () => true)
  assert.equal((await calculate()).biasMs, 1000)
  assert.deepEqual(
    context.calls.filter(([method]) => method === 'lines').map(args => args[3]),
    ['zh-CN']
  )
  context.captions['zh-CN'] = []
  assert.equal((await calculate()).biasMs, 2000)
  assert.deepEqual(
    context.calls.filter(([method]) => method === 'lines').map(args => args[3]),
    ['zh-CN', 'zh-CN', 'ai-zh']
  )

  context.captions['zh-CN'] = shifted(1000)
  storage.set('lyrics-subtitle-language', JSON.stringify(tags[0]))
  context.calls = []
  assert.equal((await calculate()).biasMs, 2000)
  assert.deepEqual(
    context.calls.filter(([method]) => method === 'lines').map(args => args[3]),
    ['ai-zh']
  )
})
