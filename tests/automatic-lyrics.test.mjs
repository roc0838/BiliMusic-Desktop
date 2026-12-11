import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'

const compiled = await build({
  stdin: {contents: "export * from './src/features/lyrics/automaticLyrics'; export { firstSongQuery } from './src/domain/songIdentity'", resolveDir: process.cwd()},
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [
    {
      name: 'lyrics-boundary',
      setup(builder) {
        builder.onResolve({filter: /services\/desktopApi$/}, () => ({path: 'api', namespace: 'mock'}))
        builder.onResolve({filter: /player\/playerStore$/}, () => ({path: 'store', namespace: 'mock'}))
        builder.onLoad({filter: /.*/, namespace: 'mock'}, ({path}) => ({
          contents:
            path === 'api'
              ? `
      export const inDesktopShell = true;
      export const getStoredLyrics = async () => ++globalThis.autoTest.reads > 1 && !globalThis.autoTest.allowSave ? { selectedManually: true } : null;
      export const searchLyrics = async (title, artist) => {
        globalThis.autoTest.queries?.push({title,artist});
        if (globalThis.autoTest.failFirst && globalThis.autoTest.queries.length === 1) throw new Error('temporary failure');
        return { candidates: [globalThis.autoTest.candidate] };
      };
      export const saveStoredLyrics = async () => { globalThis.autoTest.writes++; return { saved: true }; };
    `
              : `export const usePlayerStore = { getState: () => globalThis.autoTest.state, subscribe: () => () => {} };`
        }))
      }
    }
  ]
})
const module = {exports: {}}
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
const {firstSongQuery, chooseAutomaticLyrics, startAutomaticLyrics} = module.exports
const track = {id: 'test', title: '001.田馥甄-小幸运', durationSeconds: 260}
const candidate = {provider: 'lrclib', id: 1, trackName: '小幸运', artistName: '田馥甄', duration: 260, syncedLyrics: '[00:01.00]test'}

test('automatic lyrics clean Bilibili part titles and reject unrelated songs, artists and versions', () => {
  assert.deepEqual(firstSongQuery(track), {title: '小幸运', artist: '田馥甄'})
  assert.equal(chooseAutomaticLyrics(track, [candidate]), candidate)
  for (const patch of [{trackName: '其他歌曲'}, {artistName: '其他歌手'}, {duration: 600}, {instrumental: true}]) {
    assert.equal(chooseAutomaticLyrics(track, [{...candidate, ...patch}]), undefined)
  }
})

test('automatic lyrics match any credited performer and canonicalize artist aliases', () => {
  for (const [title, wanted, actual] of [
    ['珊瑚海', '周杰伦', '周杰伦 / 梁心颐'],
    ['珊瑚海', '梁心颐、Jay Chou', '周杰伦'],
    ['如愿', '王菲', 'Faye Wong'],
    ['泡沫', '邓紫棋', 'G.E.M. 邓紫棋'],
    ['泡沫', 'G.E.M.', '邓紫棋'],
    ['修炼爱情', '林俊杰', 'JJ Lin'],
    ...['/', '、', ',', '，', '&', '×', 'feat.', 'ft.'].map(separator => ['晴天', '周杰伦', `主唱 ${separator}Jay Chou`])
  ]) {
    const found = {...candidate, trackName: title, artistName: actual}
    assert.equal(chooseAutomaticLyrics({...track, title, artist: wanted}, [found]), found)
  }
  assert.equal(chooseAutomaticLyrics({...track, title: '晴天', artist: '陈奕迅'}, [{...candidate, trackName: '晴天', artistName: '周杰伦'}]), undefined)
})

test('OST descriptions and bilingual subtitles permit padded recordings with verified credits', () => {
  for (const [title, actual, artist] of [
    ['生生世世爱', '生生世世爱 (《仙剑奇侠传三》电视剧片头曲)', '吴雨霏'],
    ['生生世世爱', '生生世世爱（电视剧插曲）', '吴雨霏'],
    ['Self Doubt', 'Self Doubt (自我怀疑)', 'A Singer'],
    ['如愿', '如愿 (As You Wish)', '王菲']
  ]) {
    const video = {...track, title, artist, durationSeconds: 180}
    const found = {...candidate, trackName: actual, artistName: artist, duration: 200}
    assert.equal(chooseAutomaticLyrics(video, [found]), found)
    const closer = {...found, duration: 185}
    assert.equal(chooseAutomaticLyrics(video, [found, closer]), closer)
    assert.equal(chooseAutomaticLyrics(video, [{...found, duration: 206}]), undefined)
  }
})

test('title-only timing stays strict while artist-credit matches allow twelve percent on longer tracks', () => {
  const title = 'An Unlisted Song'
  const found = {...candidate, trackName: title, artistName: 'A Singer', duration: 225}
  const video = {...track, title, durationSeconds: 200}
  assert.equal(chooseAutomaticLyrics(video, [found]), undefined)
  assert.equal(chooseAutomaticLyrics({...video, title: '晴天'}, [{...found, trackName: '晴天', artistName: '周杰伦'}]), undefined)
  assert.equal(chooseAutomaticLyrics(video, [{...found, duration: 216}])?.duration, 216)
  assert.equal(chooseAutomaticLyrics({...video, artist: 'A Singer'}, [found]), found)
  assert.equal(chooseAutomaticLyrics(video, [found], {title, artist: 'A Singer'}), found)
  const longer = {...video, artist: 'A Singer', durationSeconds: 300}
  assert.equal(chooseAutomaticLyrics(longer, [{...found, duration: 336}])?.duration, 336)
  assert.equal(chooseAutomaticLyrics(longer, [{...found, duration: 337}]), undefined)
})

test('artist and title aliases keep distinct editions, wrong songs, clips and loops out', () => {
  const video = {...track, title: '晴天', artist: '周杰伦', durationSeconds: 260}
  const found = {...candidate, trackName: '晴天 (Sunny Day)', artistName: 'Jay Chou'}
  assert.equal(chooseAutomaticLyrics(video, [found]), found)
  for (const edition of ['Live', 'Cover', 'Remix', 'Instrumental', '粤语', '加速', '降速', 'Part II', '1 Hour Loop']) {
    assert.equal(chooseAutomaticLyrics(video, [{...found, trackName: `晴天 (${edition})`}]), undefined)
  }
  for (const patch of [{trackName: '晴天以后'}, {artistName: '其他翻唱歌手'}, {duration: 18}, {duration: 3600}]) {
    assert.equal(chooseAutomaticLyrics(video, [{...found, ...patch}]), undefined)
  }
  assert.equal(chooseAutomaticLyrics({...video, title: '晴天 (Live)'}, [found], {title: '晴天', artist: '周杰伦'}), undefined)
})

test('similarly matched automatic lyrics prefer QQ, then NetEase, regardless of response order', () => {
  const qq = {...candidate, provider: 'qq', duration: 262}
  const netease = {...candidate, provider: 'netease', duration: 260, translatedLyrics: '[00:01.00]translation', romanizedLyrics: '[00:01.00]romanization'}
  const other = {...candidate, duration: 261}
  for (const results of [
    [qq, netease, other],
    [qq, other, netease],
    [netease, qq, other],
    [netease, other, qq],
    [other, qq, netease],
    [other, netease, qq]
  ]) {
    const original = [...results]
    assert.equal(chooseAutomaticLyrics(track, results), qq)
    assert.deepEqual(results, original)
    assert.equal(
      chooseAutomaticLyrics(
        track,
        results.filter(item => item !== qq)
      ),
      netease
    )
  }
  assert.equal(chooseAutomaticLyrics(track, [other]), other)
})

test('source preference cannot override a clearly better match or timed lyrics', () => {
  const netease = {...candidate, provider: 'netease'}
  const qq = {...candidate, provider: 'qq'}
  assert.equal(chooseAutomaticLyrics(track, [netease, {...qq, duration: 263}]).provider, 'qq')
  assert.equal(chooseAutomaticLyrics(track, [netease, {...qq, duration: 264}]), netease)
  assert.equal(chooseAutomaticLyrics(track, [netease, {...candidate, duration: 263}, {...qq, duration: 266}]), netease)
  assert.equal(chooseAutomaticLyrics(track, [netease, {...qq, syncedLyrics: undefined, plainLyrics: 'plain lyrics'}]), netease)
  const longTrack = {...track, durationSeconds: 2000}
  const longNetease = {...netease, duration: 2061}
  assert.equal(chooseAutomaticLyrics(longTrack, [longNetease, {...qq, duration: 2065}]), longNetease)
  assert.equal(chooseAutomaticLyrics(longTrack, [{...qq, duration: 2000, syncedLyrics: undefined, plainLyrics: 'plain lyrics'}, longNetease]), longNetease)
  for (const patch of [{trackName: '其他歌曲'}, {artistName: '其他歌手'}, {trackName: '小幸运 (Live)'}, {syncedLyrics: '[00:01.00]'}]) {
    assert.equal(chooseAutomaticLyrics(track, [{...qq, ...patch}, netease]), netease)
  }
})

test('a manual selection made during automatic lookup is preserved', async () => {
  globalThis.autoTest = {state: {current: track, status: 'playing'}, candidate, reads: 0, writes: 0}
  const stop = startAutomaticLyrics()
  try {
    await new Promise(resolve => setTimeout(resolve, 700))
    assert.equal(autoTest.reads, 2)
    assert.equal(autoTest.writes, 0)
  } finally {
    stop()
  }
})

test('noisy video captions match the extracted song and singer, not the uploader', () => {
  for (const [title, uploader, song, singer] of [
    ['在百万豪装录音棚听王菲《红豆》', 'JLRS-LeoFM', '红豆', '王菲'],
    ['【私藏馆】孙燕姿 《遇见》 爆火神曲！祝大家节日快乐', '音乐私藏馆', '遇见', '孙燕姿']
  ]) {
    const video = {...track, title, artist: uploader, source: {uploaderName: uploader}}
    const correct = {...candidate, trackName: song, artistName: singer}
    const wrongSinger = {...correct, artistName: '其他歌手'}
    assert.equal(chooseAutomaticLyrics(video, [wrongSinger, correct]), correct)
    assert.equal(chooseAutomaticLyrics(video, [wrongSinger]), undefined)
    assert.equal(chooseAutomaticLyrics(video, [{...correct, duration: 600}]), undefined)
    assert.equal(chooseAutomaticLyrics(video, [{...correct, trackName: song + ' (Live)'}]), undefined)
  }
})

test('version and medley boundaries survive title extraction', () => {
  const original = {...candidate, trackName: '红豆', artistName: '王菲'}
  const live = {...original, trackName: '红豆 (Live)'}
  const video = {...track, title: '王菲《红豆》（现场版）'}
  assert.equal(chooseAutomaticLyrics(video, [original]), undefined)
  assert.equal(chooseAutomaticLyrics(video, [original, live]), live)
  assert.equal(chooseAutomaticLyrics({...video, title: '王菲《红豆》《流年》连唱'}, [original]), undefined)
  assert.equal(chooseAutomaticLyrics({...video, title: '王菲《红豆》'}, [{...original, syncedLyrics: '[00:01.00]', plainLyrics: ''}]), undefined)
})

async function automaticLookup(video, found, extra = {}) {
  globalThis.autoTest = {state: {current: video, status: 'playing'}, candidate: found, reads: 0, writes: 0, queries: [], allowSave: true, ...extra}
  const previousWindow = globalThis.window
  globalThis.window = {dispatchEvent() {}}
  const stop = startAutomaticLyrics()
  try {
    await new Promise(resolve => setTimeout(resolve, 700))
    return globalThis.autoTest
  } finally {
    stop()
    globalThis.window = previousWindow
  }
}

test('automatic lookup searches the extracted metadata and saves once', async () => {
  const result = await automaticLookup({...track, title: '在百万豪装录音棚听王菲《红豆》', artist: 'JLRS-LeoFM', source: {uploaderName: 'JLRS-LeoFM'}}, {...candidate, trackName: '红豆', artistName: '王菲'})
  assert.deepEqual(result.queries, [{title: '红豆', artist: '王菲'}])
  assert.equal(result.writes, 1)
})

test('one failed orientation can try the other without accepting unrelated metadata', async () => {
  const result = await automaticLookup({...track, title: '未知曲名 - 未收录歌手'}, {...candidate, trackName: '未收录歌手', artistName: '未知曲名'}, {failFirst: true})
  assert.deepEqual(result.queries, [
    {title: '未知曲名', artist: '未收录歌手'},
    {title: '未收录歌手', artist: '未知曲名'}
  ])
  assert.equal(result.writes, 1)
})

test('shared edition aliases improve recognition without relaxing automatic lyric identity', () => {
  for (const edition of ['Live', 'Cover', 'Remastered', 'Acoustic', 'Remix', 'Sped Up', 'Slowed', 'Orchestral']) {
    const video = {...track, title: `王菲《红豆》 (${edition})`}
    const correct = {...candidate, trackName: `红豆 (${edition})`, artistName: '王菲'}
    assert.equal(chooseAutomaticLyrics(video, [{...correct, trackName: '红豆'}, correct]), correct)
    assert.equal(chooseAutomaticLyrics({...video, title: '王菲《红豆》'}, [correct]), undefined)
    assert.equal(chooseAutomaticLyrics(video, [{...correct, artistName: '其他歌手'}]), undefined)
    assert.equal(chooseAutomaticLyrics(video, [{...correct, duration: 600}]), undefined)
  }
  const video = {...track, title: '王菲《红豆 (Live)》翻唱'}
  const both = {...candidate, trackName: '红豆 (Live) (Cover)', artistName: '王菲'}
  assert.equal(chooseAutomaticLyrics(video, [{...both, trackName: '红豆 (Live)'}, both]), both)
})

test('performer edition alias improves recall without accepting another recording', () => {
  const wanted = {...track, title: '再遇见 (苏打绿版)', artist: '苏打绿', durationSeconds: 277}
  const good = {...candidate, trackName: '再遇见', artistName: '苏打绿', duration: 277}
  assert.equal(chooseAutomaticLyrics(wanted, [good]), good)
  for (const bad of [{trackName: '再遇见 (Live)'}, {duration: 296}, {artistName: '另一个歌手'}]) {
    assert.equal(chooseAutomaticLyrics(wanted, [{...good, ...bad}]), undefined)
  }
})
