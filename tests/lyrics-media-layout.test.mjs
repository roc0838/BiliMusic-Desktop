import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {createElement, useState} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {JSDOM} from 'jsdom'
import {act, fireEvent, render, waitFor} from '@testing-library/react'
const {QueryClient, QueryClientProvider} = createRequire(import.meta.url)('@tanstack/react-query')

const mocks = {
  platform: `export const isMobile=globalThis.mediaLayout.mobile,isIOS=false,isOHOS=false,isAndroid=isMobile,isLargeScreen=false;`,
  ScrollingTrackTitle: `import {createElement} from 'react';export const ScrollingTrackTitle=({enabled})=>createElement('h1',{'data-marquee-enabled':enabled});`,
  useCompactLayout: `export const useCompactLayout=()=>globalThis.mediaLayout.compact;export const useTabletWidth=()=>!globalThis.mediaLayout.compact;`,
  playerStore: `export const usePlayerStore=selector=>selector(globalThis.mediaLayout.state);usePlayerStore.getState=()=>globalThis.mediaLayout.state;export const logicalPlaybackIdentity=()=>globalThis.mediaLayout.session,playbackClock=()=>globalThis.mediaLayout.state.progressSeconds,playbackRates=[1],reloadCurrentAudioSource=()=>{};`,
  floatingLyrics: `export const useFloatingLyrics=selector=>selector({error:''});`,
  useBiliSubtitles: `export const useBiliSubtitles=()=>({choices:[],toggle(){},active:Boolean(globalThis.mediaLayout.captions),preferred:false,lines:globalThis.mediaLayout.captions});`,
  useAutoLyricAlignment: `export const useAutoLyricAlignment=()=>({busy:false,message:'',failed:false,openBiasEditor(){}});`,
  useSourceTitleMetadata: `export const useSourceTitleMetadata=()=>null;`,
  useArtworkFit: `export const useArtworkFit=()=>({stage:{current:null},onRatio(){}});`,
  mobileAudio: `export const controlMobileAudio=async(...args)=>globalThis.mediaLayout.native?.push(args);`,
  offlinePlayback: `export const useOfflinePlayback=selector=>selector(globalThis.mediaLayout);export const isPlaybackOffline=()=>Boolean(globalThis.mediaLayout.offline);`,
  usePlaybackChapters: `export const usePlaybackChapters=()=>({items:[],directoryOpen:false});`,
  danmaku: `export const useLargeDanmaku=()=>({visible:false});export const LargeDanmakuSettings=()=>null;`,
  videoDiagnostics: `export const getDiagnosticVideoSource=(...args)=>globalThis.mediaLayout.loadVideo(...args);export const videoSourceIssue=cause=>({message:cause.message});`,
  SyncedVideo: `import {createElement,useEffect} from 'react';export const SyncedVideo=({src,onReady,onFailed})=>{useEffect(()=>{onReady(src);globalThis.mediaLayout.failFrame=onFailed},[src,onReady,onFailed]);useEffect(()=>()=>{globalThis.mediaLayout.disposedVideo=src},[src]);return createElement('video',{src});};`,
  trackActionStore: `export const chooseTrackPlaylist=()=>{};`,
  desktopApi: `${['getDanmaku', 'getVideoSource', 'getStoredLyrics', 'clearStoredLyrics', 'enrichStoredLyricLines', 'getVideoParts', 'getVideoDescription', 'saveStoredLyrics', 'lyricMatchVersion', 'saveLyricsWithMetadata', 'searchMetadataCatalog', 'searchLyrics', 'setStoredLyricsBias'].map(n => 'export const ' + n + '=async()=>null;').join('')}export const commandErrorMessage=String;export const toTrackInput=track=>track;`
}
for (const [module, names] of Object.entries({
  SeekRange: ['SeekRange'],
  FloatingLyricsToggle: ['FloatingLyricsToggle'],
  SeasonBrowser: ['SeasonBrowser'],
  MobilePlaybackRate: ['MobilePlaybackRate', 'PlaybackRateEntry'],
  PlaybackSettings: ['PlaybackSettings'],
  SleepTimer: ['SleepTimerEntry'],
  MetadataDialog: ['MetadataDialog'],
  PlayingVideoReplacement: ['PlayingVideoReplacement'],
  TouchOptions: ['TouchOptions'],
  MobilePartsPage: ['MobilePartsPage'],
  CommentsPanel: ['CommentsPanel'],
  TrackLyricsDialog: ['TrackLyricsDialog'],
  DanmakuCanvas: ['DanmakuCanvas'],
  LyricsBiasControl: ['LyricsBiasControl'],
  LyricSearch: ['LargeLyricSearch'],
  PlaybackError: ['CopyPlaybackDiagnostics']
}))
  mocks[module] = names.map(n => `export const ${n}=()=>null;`).join('')
mocks.PlaybackError += `export const PlaybackErrorText=({issue})=>issue.message;`

async function mediaModule(mobile, large = false) {
  globalThis.mediaLayout = {mobile, compact: false, mode: 'cover'}
  globalThis.window = Object.assign(new EventTarget(), {setTimeout, clearTimeout, setInterval, clearInterval})
  const bundle = await build({
    entryPoints: [large ? 'src/large-screen/Player.tsx' : 'src/features/lyrics/LyricsView.tsx'],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    loader: {'.css': 'empty'},
    external: ['react', 'react-dom', 'react/jsx-runtime', '@tanstack/react-query'],
    plugins: [
      {
        name: 'media-layout-boundaries',
        setup(b) {
          b.onResolve({filter: /.*/}, args => {
            const name = args.path.split('/').at(-1)
            if (Object.hasOwn(mocks, name)) return {path: name, namespace: 'fixture'}
          })
          b.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: mocks[args.path], loader: 'js'}))
        }
      }
    ]
  })
  const m = {exports: {}}
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), m, m.exports)
  return m.exports
}

async function renderer(mobile) {
  const {LyricsView} = await mediaModule(mobile)
  return (compact, mode, fullscreenRequested = false, chapters = {items: [], directoryOpen: false}, coverUrl) => {
    globalThis.mediaLayout.compact = compact
    globalThis.document = {getElementById: () => null}
    globalThis.localStorage = {getItem: key => (key === 'lyrics-media-mode' ? mode : null)}
    globalThis.mediaLayout.state = {current: {id: 'bilibili:BV1GJ411x7h7:1', source: {provider: 'bilibili', bvid: 'BV1GJ411x7h7', cid: 1, page: 1, aid: 1}, title: '测试歌曲', coverUrl, durationSeconds: 240}, status: 'paused', durationSeconds: 240, progressSeconds: 0}
    const client = new QueryClient({defaultOptions: {queries: {retry: false}}})
    try {
      return renderToStaticMarkup(createElement(QueryClientProvider, {client}, createElement(LyricsView, {chapters, fullscreenRequested, setVideoFullscreen() {}, onOpenSleepTimer() {}, onClose() {}, onFavorite() {}, favoritePending: false, onOpenCollection() {}})))
    } finally {
      client.clear()
    }
  }
}

// Inspect rendered parents, rather than checking a particular JSX spelling.
function nodes(html) {
  const root = {tag: 'root', attrs: '', children: []},
    stack = [root],
    all = []
  for (const match of html.matchAll(/<(\/?)([a-z][\w-]*)([^>]{0,10000})>/gi)) {
    const [, close, tag, attrs] = match
    if (close) {
      if (stack.at(-1).tag === tag) {
        stack.pop()
      }
      continue
    }
    const node = {tag, attrs, parent: stack.at(-1), children: []}
    node.parent.children.push(node)
    all.push(node)
    if (!/^(?:input|img|br|hr|meta|link|source|area|wbr)$/i.test(tag) && !attrs.endsWith('/')) stack.push(node)
  }
  return all
}
// eslint-disable-next-line security/detect-non-literal-regexp -- the class name comes from the fixture markup
const hasClass = (node, name) => new RegExp(`class="[^"]*\\b${name}\\b`).test(node.attrs)
const mobileRender = await renderer(true)
test('the lyrics cover renders a placeholder and requests cold artwork immediately', () => {
  for (const compact of [true, false]) {
    const html = nodes(mobileRender(compact, 'cover', false, undefined, 'https://example.test/cold.jpg'))
    const cover = html.find(n => hasClass(n, 'lyrics-cover'))
    const artwork = cover.children.find(n => hasClass(n, 'artwork'))
    assert.ok(artwork.children.some(n => hasClass(n, 'artwork-placeholder')))
    assert.ok(artwork.children.some(n => n.tag === 'img' && n.attrs.includes('loading="eager"')))
    assert.ok(!artwork.attrs.includes('data-artwork-loaded'))
    assert.ok(html.some(n => hasClass(n, 'lyrics-track-meta')))
  }
})
test('the lyrics cover reuses the list thumbnail and enqueues the original at low priority', () => {
  const original = 'https://i1.hdslb.com/bfs/archive/example.jpg'
  const markup = mobileRender(true, 'cover', false, undefined, original)
  const images = nodes(markup).filter(n => n.tag === 'img')
  assert.ok(images.some(n => hasClass(n, 'artwork-preview') && n.attrs.includes(`${original}@160w.jpg`)))
  assert.ok(images.some(n => hasClass(n, 'artwork-original') && n.attrs.includes(`src="${original}"`) && /fetchpriority="low"/i.test(n.attrs)))
})
test('tablet cover and video controls use the same external media-stage toolbar as desktop', () => {
  const video = nodes(mobileRender(false, 'video')),
    tools = video.find(n => hasClass(n, 'video-tools'))
  assert.ok(hasClass(tools.parent, 'lyrics-media'))
  assert.ok(tools.parent.children.some(n => n !== tools && hasClass(n, 'video-active')))
  assert.equal(tools.children.filter(n => n.tag === 'button').length, 4)
  assert.equal(
    video.some(n => hasClass(n, 'lyrics-meta-actions')),
    false,
    'phone action row must not leak into tablet layout'
  )
  const cover = nodes(mobileRender(false, 'cover')),
    coverTools = cover.find(n => hasClass(n, 'video-tools'))
  assert.ok(hasClass(coverTools.parent, 'lyrics-media'))
  assert.equal(coverTools.children.filter(n => n.tag === 'button').length, 1)
})
test('phone keeps its existing media-stage controls and compact song action row in both modes', () => {
  for (const mode of ['cover', 'video']) {
    const html = nodes(mobileRender(true, mode)),
      tools = html.find(n => hasClass(n, 'video-tools'))
    assert.ok(hasClass(tools.parent, 'lyrics-media'))
    assert.equal(html.filter(n => hasClass(n, 'lyrics-meta-actions')).length, 1)
  }
})
test('mobile fullscreen keeps its media stage and transport together in both layouts', () => {
  for (const compact of [true, false]) {
    const html = nodes(mobileRender(compact, 'video', true))
    const fullscreen = html.find(n => hasClass(n, 'video-fullscreen'))
    const media = fullscreen.children.find(n => hasClass(n, 'lyrics-media'))
    assert.ok(media.children.some(n => hasClass(n, 'video-active')))
    assert.ok(media.children.some(n => hasClass(n, 'video-fullscreen-toolbar') && n.children.some(child => child.attrs.includes('退出全屏'))))
    assert.ok(media.children.some(n => hasClass(n, 'video-fullscreen-transport')))
  }
})
test('desktop keeps its existing media-stage toolbar without the phone-only action row', async () => {
  const render = await renderer(false),
    html = nodes(render(false, 'video')),
    tools = html.find(n => hasClass(n, 'video-tools'))
  assert.ok(hasClass(tools.parent, 'lyrics-media'))
  assert.equal(
    html.some(n => hasClass(n, 'lyrics-meta-actions')),
    false
  )
})

test('desktop and mobile enable the lyrics title marquee while the title is visible', async () => {
  const desktopRender = await renderer(false)
  for (const [render, compact] of [
    [desktopRender, false],
    [mobileRender, true]
  ]) {
    assert.match(render(compact, 'cover'), /data-marquee-enabled="true"/)
    assert.doesNotMatch(render(compact, 'video', true), /data-marquee-enabled="true"/)
  }
})

test('iOS keeps the moving lyric row unfiltered and paints depth on original and translated glyphs', () => {
  const css = readFileSync(new URL('../src/styles/components/lyrics.css', import.meta.url), 'utf8')
  assert.ok(css.includes(':root[data-platform="ios"] .lyrics-scroll p { filter:none; }'))
  assert.ok(css.includes('transform:translateY(var(--lyric-wave-y,0px))'))
  assert.ok(css.includes('text-shadow:0 0 var(--lyric-focus-blur) currentColor;'))
  assert.ok(css.includes('transition:text-shadow 300ms var(--lyric-focus-ease)'))
  assert.ok(css.includes('.lyrics-scroll:is([data-browsing],.lyrics-timing-preview) p { --lyric-focus-blur:0px; }'))
  assert.ok(css.includes('p.active .lyric-word { -webkit-text-fill-color:currentColor;text-shadow:none; }'))
})

test('desktop chapters float beside the original lyrics and media regions in all modes', async () => {
  const render = await renderer(false)
  const chapters = {items: [{startMs: 0, title: '序幕'}], directoryOpen: true, duration: 240, origin: 'official'}
  for (const [compact, mode, fullscreen] of [
    [false, 'cover', false],
    [true, 'cover', false],
    [false, 'video', true]
  ]) {
    const closed = nodes(render(compact, mode, fullscreen)).find(n => hasClass(n, 'lyrics-view'))
    const opened = nodes(render(compact, mode, fullscreen, chapters)).find(n => hasClass(n, 'lyrics-view'))
    const directory = opened.children.find(n => hasClass(n, 'chapter-directory'))
    assert.equal(directory.tag, 'aside')
    assert.equal(opened.attrs, closed.attrs)
    assert.deepEqual(
      opened.children.filter(n => n !== directory).map(n => n.attrs),
      closed.children.map(n => n.attrs)
    )
  }
  const css = readFileSync(new URL('../src/features/chapters/chapters.css', import.meta.url), 'utf8')
  assert.match(css, /\.chapter-directory\s*\{\s*position:absolute\b/)
  assert.doesNotMatch(css, /data-chapter-directory/)
})

test('desktop fades the complete lyrics surface without a second animation on the lyrics panel', () => {
  const css = readFileSync(new URL('../src/styles/interaction-motion.css', import.meta.url), 'utf8')
  const noMotion = css.match(/\.desktop-lyrics-surface > \.lyrics-view\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(noMotion, /opacity:\s*1\s*;/)
  assert.match(noMotion, /transform:\s*none\s*;/)
  assert.match(noMotion, /transition:\s*none\s*;/)
  assert.match(css, /@media\s*\(prefers-reduced-motion:no-preference\)\s*\{[^{}]*\.desktop-lyrics-surface\s*\{[^}]*transition:\s*opacity\s/)
})

test('desktop lyrics use the same transport spacing as the main dock', () => {
  const layout = readFileSync(new URL('../src/styles/components/layout.css', import.meta.url), 'utf8')
  const lyrics = readFileSync(new URL('../src/styles/components/lyrics.css', import.meta.url), 'utf8')
  const immersive = readFileSync(new URL('../src/styles/immersive.css', import.meta.url), 'utf8')
  assert.match(layout, /\.desktop-lyrics-surface\) > \.player-dock \.progress input\[type="range"\] \{ height:16px/)
  assert.match(immersive, /\.desktop-lyrics-surface\.lyrics-immersive > \.player-dock \{ border-top:1px solid transparent/)
  const sharedRows = /grid-template-rows:minmax\(0,1fr\) 92px var\(--desktop-nav-height\)/
  assert.match(layout, sharedRows)
  assert.match(lyrics, sharedRows)
})

test('Android tablet browsing keeps its top inset during the lyrics fade', () => {
  const css = readFileSync(new URL('../src/styles/tablet.css', import.meta.url), 'utf8')
  const shell = ':root[data-android-tablet-insets] .app-shell'
  assert.ok(css.includes(`${shell} {\n  padding-top: var(--safe-area-top);`))
  assert.ok(css.includes(`${shell} > .content-stage { padding-top: 0; }`))
  assert.ok(css.includes(`${shell} > .rail { padding-top: 18px; }`))
  assert.ok(css.includes(`${shell} > .library-panel { padding-top: 22px; }`))
})

test('tablet dock shares one track slot and keeps its action fade target rendered', () => {
  const css = readFileSync(new URL('../src/styles/interaction-motion.css', import.meta.url), 'utf8')
  assert.match(css, /\[data-wide-tablet-dock\] > \.dock-track-group\s*\{\s*grid-area:1\/1/)
  assert.match(css, /\[data-wide-tablet-dock\] \.lyrics-dock-actions:empty\s*\{\s*display:flex/)
  assert.match(css, /\.player-dock\[data-dock-crossfade\]::before\s*\{[^}]*border-top:1px solid var\(--dock-divider\)/)
  assert.match(css, /\[data-wide-tablet-dock\] \.lyrics-dock-actions\s*\{\s*transition:opacity/)
})

test('mobile chapter sheets use the resting comments height and respect the safe area', () => {
  const chapters = readFileSync(new URL('../src/features/chapters/chapters.css', import.meta.url), 'utf8')
  const comments = readFileSync(new URL('../src/styles/components/comments.css', import.meta.url), 'utf8')
  const rule = chapters.match(/:root\[data-layout="mobile"\] \.dialog-backdrop \.collection-dialog:is\(\.chapter-sheet,\.chapter-editor-dialog\)\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(rule, /--chapter-sheet-safe-height:[^;]*--safe-area-top[^;]*--visible-top/)
  assert.match(rule, /max-height:min\(var\(--bottom-sheet-resting-height\),var\(--chapter-sheet-safe-height\)\)/)
  assert.match(comments, /height:var\(--comments-collapsed-height,var\(--bottom-sheet-resting-height\)\)/)
  assert.match(comments, /\[data-chapter-editor\]\s*\{ height:var\(--bottom-sheet-resting-height\)/)
})

test('the replacement sheet caps its resting and keyboard heights below the device safe area', () => {
  const css = readFileSync(new URL('../src/styles/components/import-matching.css', import.meta.url), 'utf8')
  const rule = css.match(/^\.collection-dialog-sheet-layer > \.collection-dialog\.replacement-dialog\.collection-dialog-mobile-sheet\s*\{([^}]+)\}/m)?.[1] ?? ''
  assert.match(rule, /--replacement-safe-height:[^;]*--safe-area-top[^;]*--visible-top/)
  assert.match(rule, /max-height:min\(var\(--bottom-sheet-resting-height,[^;]+var\(--replacement-safe-height\)/)
  assert.match(css, /\[data-keyboard-open\][^{}]*\.replacement-dialog\.collection-dialog-mobile-sheet\s*\{[^}]*max-height:var\(--replacement-safe-height\)/)
})

const playbackTrack = (cid, extra = {}) => ({
  id: `bilibili:BVtest:${cid}`,
  source: {provider: 'bilibili', bvid: 'BVtest', cid, page: cid},
  durationSeconds: 240,
  title: `测试歌曲 ${cid}`,
  ...extra
})

async function fullscreenFixture(platform, captions) {
  const large = platform === 'car'
  const {LyricsView, LargePlayer} = await mediaModule(platform !== 'desktop', large)
  const dom = new JSDOM('<main></main>', {url: 'http://localhost', pretendToBeVisual: true})
  const globals = ['window', 'document', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'HTMLElement', 'HTMLVideoElement', 'ResizeObserver']
  const previous = globals.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  for (const name of globals) {
    Object.defineProperty(globalThis, name, {configurable: true, writable: true, value: name === 'window' ? dom.window : dom.window[name]})
  }
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  }
  window.matchMedia = media => ({media, matches: media === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {}})
  dom.window.HTMLElement.prototype.scrollTo = function ({top}) {
    this.scrollTop = top
  }
  localStorage.setItem('lyrics-media-mode', 'video')
  const fixture = globalThis.mediaLayout
  fixture.compact = platform === 'phone'
  fixture.state = {current: playbackTrack(1), status: 'paused', durationSeconds: 240, progressSeconds: 0, repeatMode: 'all'}
  fixture.captions = captions
  fixture.state.seek = seconds => {
    fixture.state.progressSeconds = seconds
  }
  fixture.state.toggle = () => {}
  fixture.session = 1
  fixture.native = []
  const pending = new Map()
  fixture.loadVideo = (_, cid) =>
    new Promise((resolve, reject) => {
      pending.set(cid, {resolve, reject})
    })
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})
  const noop = () => {}
  const chapters = {items: [], directoryOpen: false}
  function Shell({open}) {
    const [fullscreenRequested, setVideoFullscreen] = useState(false)
    return large
      ? open && createElement(LargePlayer, {onBack: close, onQueue: noop, onFavorite: noop, onMore: noop, onSleep: noop, navigate: noop})
      : createElement(LyricsView, {open, chapters, fullscreenRequested, setVideoFullscreen, onOpenSleepTimer: noop, onClose: close, onFavorite: noop, favoritePending: false, onOpenCollection: noop})
  }
  const tree = open => createElement(QueryClientProvider, {client}, createElement(Shell, {open}))
  const view = render(tree(true), {container: document.querySelector('main')})
  function close() {
    view.rerender(tree(false))
  }
  const query = selector => view.container.querySelector(selector)
  return {
    query,
    fixture,
    pending,
    fullscreen: () => Boolean(query(large ? '.large-video.expanded' : '.lyrics-album-pane.video-fullscreen')),
    openFullscreen: () => fireEvent.click(query(large ? '.large-video-open' : '[aria-label="切换视频全屏"]')),
    closeFullscreen: () => fireEvent.click(query(large ? '.large-video-controls header button' : platform === 'phone' ? '[aria-label="退出全屏"]' : '[aria-label="切换视频全屏"]')),
    showCover: () => fireEvent.click(query(large ? '[data-focus="player-music"]' : '.video-mode-toggle')),
    cover: () => Boolean(query(large ? '.large-player-cover' : '[data-media-mode="cover"]')),
    close,
    setPosition(seconds) {
      fixture.state.progressSeconds = seconds
      view.rerender(tree(true))
    },
    setTrack(track, {offline = false, status = 'paused'} = {}) {
      fixture.state.current = track
      fixture.state.status = status
      fixture.offline = offline
      fixture.session++
      view.rerender(tree(true))
    },
    async resolve(cid) {
      await act(async () => pending.get(cid).resolve({videoUrl: `/video/${cid}`, codecs: 'avc1'}))
      await waitFor(() => assert.equal(query('video')?.getAttribute('src'), `/video/${cid}`))
    },
    cleanup() {
      view.unmount()
      client.clear()
      dom.window.close()
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    }
  }
}

test('car modes expose three stable controls and only video mounts the decoder', async t => {
  const f = await fullscreenFixture('car')
  t.after(() => f.cleanup())
  await f.resolve(1)
  const group = f.query('.large-player-modes')
  const [music, lyrics, video] = [...group.querySelectorAll('button')]
  assert.deepEqual(
    [music, lyrics, video].map(button => button.textContent.trim()),
    ['音乐', '歌词', '视频']
  )
  assert.equal(video.getAttribute('aria-pressed'), 'true')
  const lyricStage = f.query('.large-lyrics')
  fireEvent.click(lyrics)
  assert.equal(lyrics.getAttribute('aria-pressed'), 'true')
  assert.equal(video.getAttribute('aria-pressed'), 'false')
  assert.equal(f.query('video'), null)
  assert.equal(f.fixture.disposedVideo, '/video/1')
  assert.equal(f.query('.large-player-info'), null)
  assert.equal(f.query('.large-player-heading h1').textContent, f.fixture.state.current.title)
  assert.equal(f.query('.large-lyrics'), lyricStage)
  assert.ok(f.query('.large-player-footer .large-progress'))
  assert.ok(f.query('.large-player-footer .large-controls'))
  assert.ok(f.query('.large-player-footer [aria-label="队列"]'))
  assert.ok(f.query('.large-player-footer [aria-label="匹配歌词"]'))
  assert.equal(localStorage.getItem('lyrics-media-mode'), 'lyrics')
  f.close()
  f.setTrack(playbackTrack(2))
  assert.equal(f.query('.large-player').dataset.mode, 'lyrics')
  assert.equal(f.pending.has(2), false)
  fireEvent.click(f.query('[data-focus="player-music"]'))
  assert.ok(f.cover())
  assert.equal(f.pending.has(2), false)
  fireEvent.click(f.query('[data-focus="player-video"]'))
  await f.resolve(2)
  assert.equal(f.query('.large-player').dataset.mode, 'video')
})

for (const platform of ['desktop', 'phone', 'car']) {
  test(`${platform} fullscreen spans queue changes, pending video loads and stale failures`, async t => {
    const f = await fullscreenFixture(platform)
    t.after(() => f.cleanup())
    await f.resolve(1)
    f.openFullscreen()
    assert.ok(f.fullscreen())

    f.setTrack(playbackTrack(2))
    assert.ok(f.fullscreen())
    assert.ok(f.query('.video-startup'))
    assert.equal(f.query('video'), null)
    f.setTrack(playbackTrack(3))
    await act(async () => f.pending.get(2).reject(new Error('stale video failure')))
    assert.ok(f.fullscreen())
    await f.resolve(3)
    assert.ok(f.fullscreen())

    f.setTrack(playbackTrack(0, {resolveParts: true}), {status: 'resolving'})
    assert.ok(f.fullscreen())
    assert.equal(f.pending.has(0), false)
    f.setTrack(playbackTrack(4))
    await f.resolve(4)
    assert.ok(f.fullscreen())

    f.closeFullscreen()
    assert.equal(f.fullscreen(), false)
    f.setTrack(playbackTrack(5))
    await f.resolve(5)
    assert.equal(f.fullscreen(), false)
    if (platform !== 'desktop')
      assert.deepEqual(f.fixture.native, [
        ['videoFullscreen', 1],
        ['videoFullscreen', 0]
      ])
  })

  test(`${platform} exits fullscreen when video is unavailable, fails or the view closes`, async t => {
    const f = await fullscreenFixture(platform)
    t.after(() => f.cleanup())
    await f.resolve(1)
    f.openFullscreen()
    f.setTrack(playbackTrack(0, {source: {provider: 'local', bvid: '', cid: 0, page: 0}}))
    assert.equal(f.fullscreen(), false)
    assert.ok(f.cover())

    f.setTrack(playbackTrack(2))
    await f.resolve(2)
    assert.equal(f.fullscreen(), false)
    f.openFullscreen()
    f.setTrack(playbackTrack(3), {offline: true})
    assert.equal(f.fullscreen(), false)
    assert.equal(f.pending.has(3), false)

    f.setTrack(playbackTrack(4))
    await f.resolve(4)
    f.openFullscreen()
    f.setTrack(playbackTrack(5))
    assert.ok(f.fullscreen())
    await act(async () => f.pending.get(5).reject(new Error('video source unavailable')))
    await waitFor(() => assert.equal(f.fullscreen(), false))
    assert.match(f.query('[role="alert"]').textContent, /video source unavailable/)

    f.setTrack(playbackTrack(6))
    await f.resolve(6)
    assert.equal(f.fullscreen(), false)
    f.openFullscreen()
    await act(async () => f.fixture.failFrame({message: 'video decode failed'}))
    assert.equal(f.fullscreen(), false)
    assert.match(f.query('[role="alert"]').textContent, /video decode failed/)

    f.setTrack(playbackTrack(7))
    await f.resolve(7)
    f.openFullscreen()
    f.close()
    assert.equal(f.fullscreen(), false)
    f.setTrack(playbackTrack(8))
    await f.resolve(8)
    assert.equal(f.fullscreen(), false)
    f.openFullscreen()
    if (platform === 'phone') f.closeFullscreen()
    f.showCover()
    assert.equal(f.fullscreen(), false)
    assert.ok(f.cover())
    assert.equal(localStorage.getItem('lyrics-media-mode'), 'cover')
  })
}

for (const platform of ['phone', 'car']) {
  test(`the ${platform} lyrics viewport mounts only nearby cues and seeks using the browsed global index`, async t => {
    const lines = Array.from({length: 20_000}, (_, index) => ({timeMs: index * 1500, endTimeMs: index * 1500 + 1200, text: `片段 ${index}`}))
    const f = await fullscreenFixture(platform, lines)
    t.after(() => f.cleanup())
    const car = platform === 'car'
    if (car) fireEvent.click(f.query('.large-player-modes > button:nth-child(2)'))
    f.setPosition(6000)
    const scroller = f.query(car ? '.large-lyric-window' : '.lyrics-scroll')
    const selector = '[data-lyric-index]'
    const row = index => scroller.querySelector(`[data-lyric-index="${index}"]`)
    await waitFor(() => assert.ok(row(4000)?.classList.contains('active')))
    assert.equal(row(0), null)
    assert.equal(scroller.querySelectorAll(selector).length, 160)

    // jsdom has no layout. Supply row rectangles and simulate a scroll large
    // enough to leave the mounted window and land well inside a spacer.
    const height = 400
    const pitch = car ? 50 : 60
    const ratio = car ? 0.5 : 0.42
    Object.defineProperty(scroller, 'clientHeight', {value: height})
    const prototype = scroller.ownerDocument.defaultView.HTMLElement.prototype
    const originalRect = prototype.getBoundingClientRect
    prototype.getBoundingClientRect = function () {
      if (!this.hasAttribute('data-lyric-index')) return originalRect.call(this)
      const top = Number(this.dataset.lyricIndex) * pitch - scroller.scrollTop
      return {top, bottom: top + pitch, height: pitch}
    }
    scroller.scrollTop = 4000 * pitch - height * ratio + pitch / 2
    fireEvent.wheel(scroller, {deltaY: 100})
    scroller.scrollTop = 12_000 * pitch - height * ratio + pitch / 2
    fireEvent.scroll(scroller)
    assert.equal(row(4000), null)
    assert.equal(scroller.querySelectorAll(selector).length, 160)
    assert.match(row(12_000).textContent, /片段 12000/)
    fireEvent.click(row(12_000))
    assert.equal(f.fixture.state.progressSeconds, 18_000)
  })
}
