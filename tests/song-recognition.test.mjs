import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {createRequire} from 'node:module'
const compiled = await build({
  stdin: {
    contents: `export * from './src/domain/songIdentity'; export * from './src/services/desktopApi'; export * from './src/services/accountScope'; export * from './src/services/externalSongMatch'; export * from './src/services/musicMatchRanking'; export * from './src/features/lyrics/lyricSearchQuery'; export * from './src/services/musicLexicon'; export * from './src/services/songRecognition'; export * from './src/domain/musicLexicon'`,
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  plugins: [
    {
      name: 'ipc',
      setup(builder) {
        builder.onResolve({filter: /^@tauri-apps\/api\/core$/}, () => ({path: 'core', namespace: 'mock'}))
        builder.onLoad({filter: /.*/, namespace: 'mock'}, () => ({contents: `export const isTauri=()=>true; export const invoke=(command,args)=>globalThis.songIpc(command,args); export class Channel {}`}))
      }
    },
    {
      name: 'offline-lexicon',
      setup(builder) {
        builder.onResolve({filter: /musicLexiconSeed\.json$/}, () => ({path: 'seed', namespace: 'lexicon'}))
        builder.onLoad({filter: /.*/, namespace: 'lexicon'}, () => ({
          loader: 'json',
          contents: JSON.stringify({
            schemaVersion: 1,
            artists: ['Offline Artist'],
            aliases: {offlinealias: 'Offline Artist'},
            hotSongs: {offlinesong: 'Offline Artist'}
          })
        }))
      }
    }
  ]
})
const module = {exports: {}}
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
const api = module.exports
api.setRecognitionMode('fast')
const lyric = (trackName = '红豆', artistName = '王菲', provider = 'netease', id = 1) => ({trackName, artistName, provider, id, syncedLyrics: '[00:01]红豆', duration: 240})
const catalog = (trackName = '红豆', artistName = '王菲', source = '网易云', trackId = '1') => ({trackName, artistName, source, trackId, artworkUrl: 'https://example.com/cover.jpg'})

test('uploader affinity cache expires, coalesces reads, and rejects stale account replies', async t => {
  const previousWindow = globalThis.window
  globalThis.window = new EventTarget()
  t.after(() => {
    globalThis.window = previousWindow
  })
  let now = 10_000,
    session = 'profile-a',
    reads = 0
  t.mock.method(Date, 'now', () => now)
  const waitForOldRead = Promise.withResolvers()
  const releaseOldRead = Promise.withResolvers()
  globalThis.songIpc = async (command, args) => {
    if (command === 'account_session') return session
    assert.equal(command, 'plugin:song-recognition|recognition_uploader_affinities')
    assert.deepEqual(args, {expectedSession: session})
    reads++
    if (reads === 2) {
      waitForOldRead.resolve()
      await releaseOldRead.promise
    } else if (session === 'unsupported') {
      throw new Error('unknown command')
    }
    return [{uploaderId: 7, uploaderName: ' Ｍusic UP ', musicPlays: reads}]
  }
  const [first, concurrent] = await Promise.all([api.loadRecognitionUploaderAffinities(), api.loadRecognitionUploaderAffinities()])
  assert.deepEqual(
    [...first],
    [
      ['id:7', 1],
      ['name:musicup', 1]
    ]
  )
  assert.equal(first, concurrent)
  assert.equal(reads, 1)

  now += 31_000
  const stale = api.loadRecognitionUploaderAffinities()
  await waitForOldRead.promise
  session = 'profile-b'
  api.advanceAccountEpoch()
  assert.equal((await api.loadRecognitionUploaderAffinities()).get('id:7'), 3)
  releaseOldRead.resolve()
  assert.equal((await stale).size, 0)

  session = 'profile-a-new-session'
  assert.equal((await api.loadRecognitionUploaderAffinities()).get('id:7'), 4)
  session = 'unsupported'
  assert.equal((await api.loadRecognitionUploaderAffinities()).size, 0)
  assert.equal((await api.loadRecognitionUploaderAffinities()).size, 0)
  assert.equal(reads, 5)
})

test('playlist, lyric and catalog matching share noisy title / entity recognition', async () => {
  for (const [title, uploader, song, singer] of [
    ['在百万豪装录音棚听王菲《红豆》', 'JLRS-LeoFM', '红豆', '王菲'],
    ['【私藏馆】孙燕姿 《遇见》 爆火神曲！祝大家节日快乐', '音乐私藏馆', '遇见', '孙燕姿'],
    ['【4K60FPS】Adele &quot;Someone Like You&quot;', '频道', 'Someone Like You', 'Adele']
  ]) {
    const calls = []
    globalThis.songIpc = async (command, args) => {
      calls.push({command, ...args})
      return command === 'lyrics_search' ? {candidates: [lyric('其他歌曲', '其他歌手', 'qq', 2), lyric(song, singer)]} : [catalog('其他歌曲', '其他歌手', 'QQ', '2'), catalog(song, singer)]
    }
    const lyrics = await api.searchLyrics(title, undefined, true)
    const metadata = await api.searchMetadataCatalog(title, uploader, 'auto', {uploaderName: uploader})
    assert.equal(lyrics.candidates[0].trackName, song)
    assert.equal(metadata[0].trackName, song)
    assert.equal(calls.length, 2)
    for (const call of calls) assert.deepEqual({title: call.title, artist: call.artist}, {title: song, artist: singer})
    assert.equal(calls[0].forceRefresh, true)
    assert.equal(calls[1].source, 'auto')
    const result = api.rankSongCandidates({title: song, artists: [singer], durationSeconds: 240}, [{bvid: 'BV1', cid: 1, title, durationSeconds: 240, partCount: 1, detailsVerified: true, uploaderName: uploader}])
    assert.equal(result.decision, 'automatic')
  }
})

test('shared edition identity retains every edition and never uses bilingual aliases as artists', () => {
  for (const [input, expected] of [
    ['王菲《红豆 (Live)》翻唱', '红豆 (Live) (Cover)'],
    ['王菲《红豆》粤语不插电版', '红豆 (Acoustic) (粤语)'],
    ['王菲《红豆》Inst. Orch.', '红豆 (Instrumental) (Orchestral)']
  ])
    assert.equal(api.firstSongQuery({title: input}).title, expected)
  assert.equal(api.songTitleIdentity('红豆（现场版）'), api.songTitleIdentity('红豆 (Live)'))
  assert.notEqual(api.songTitleIdentity('红豆'), api.songTitleIdentity('红豆 (Live)'))
  assert.deepEqual(api.firstSongQuery({title: '日日 (Days)', artist: '陈粒'}), {title: '日日', artist: '陈粒'})
  assert.equal(api.firstSongQuery({title: 'Hello (feat. Adele)'}).title, 'Hello')
  assert.equal(api.firstSongQuery({title: '1979'}).title, '1979')
  assert.equal(api.containsSongTitle('Starlight', 'Star'), false)
  assert.equal(api.firstSongQuery({title: '王菲《红豆》《流年》连唱'}).title, '王菲《红豆》《流年》连唱')
})

test('nested edition labels stay intact and bilingual aliases allow Unicode whitespace', () => {
  const nested = '雨 (Live (2024))'
  assert.equal(api.firstSongQuery({title: nested}).title, nested)
  assert.equal(api.songTitleIdentity(nested), api.songTitleIdentity('雨 (Live)'))
  assert.equal(api.firstSongQuery({title: '君の名は (Your\u2028Name)'}).title, '君の名は')
})

test('reopening lyric search keeps exact selected inputs, including a cleared artist', () => {
  const current = {id: 'bilibili:BV1:1', title: '试听王菲《红豆》', artist: '王菲'}
  const session = api.accountEpoch()
  assert.deepEqual(api.lyricSearchQuery(current, session), {title: '红豆', artist: '王菲'})
  const edited = {title: '红豆 (Live)', artist: ''}
  api.rememberLyricSearchQuery(current, session, edited)
  assert.deepEqual(api.lyricSearchQuery({...current, title: '红豆现场版'}, session), edited)
  assert.deepEqual(api.lyricSearchQuery({...current, id: 'bilibili:BV1:2'}, session), {title: '红豆', artist: '王菲'})
  const next = {title: '红豆', artist: '另一个歌手'}
  api.rememberLyricSearchQuery(current, session, next)
  assert.deepEqual(api.lyricSearchQuery(current, session), next)
})

test('automatic suggestions remain fresh and a previous account session cannot restore or write lyric inputs', () => {
  globalThis.window = new EventTarget()
  const current = {id: 'bilibili:BV2:1', title: '红豆', artist: '王菲'}
  const previousSession = api.accountEpoch()
  api.rememberLyricSearchQuery(current, previousSession, {title: '红豆', artist: '王菲'})
  assert.deepEqual(api.lyricSearchQuery({...current, title: '流年'}, previousSession), {title: '流年', artist: '王菲'})
  api.rememberLyricSearchQuery(current, previousSession, {title: '红豆 (Live)', artist: ''})
  api.advanceAccountEpoch()
  api.advanceAccountEpoch()
  assert.deepEqual(api.lyricSearchQuery(current, previousSession), {title: '红豆', artist: '王菲'})
  api.rememberLyricSearchQuery(current, previousSession, {title: '延迟结果', artist: ''})
  assert.deepEqual(api.lyricSearchQuery(current, api.accountEpoch()), {title: '红豆', artist: '王菲'})
})

test('manual result ranking uses extracted identity but retains duration / source preferences', () => {
  const title = '在百万豪装录音棚听王菲《红豆》'
  assert.equal(api.rankLyricCandidates([lyric('红豆', '其他歌手', 'qq', 2), lyric()], title)[0].id, 1)
  assert.equal(api.rankCatalogCandidates([catalog('红豆', '其他歌手', 'QQ', '2'), catalog()], title)[0].trackId, '1')
  const original = lyric(),
    live = lyric('红豆 (Live)', '王菲', 'qq', 2)
  assert.equal(api.rankLyricCandidates([original, live], '红豆（现场版）', '王菲')[0].id, 2)
  const request = {title: '红豆', artists: ['王菲'], durationSeconds: 240}
  assert.equal(api.rankSongCandidates(request, [{bvid: 'BV1', cid: 1, title: '王菲《红豆》（现场版）', detailsVerified: true, partCount: 1, durationSeconds: 240}]).decision, 'review')
})

test('ambiguous lookups are bounded, deduplicated by provider and keep partial-source warnings', async () => {
  const calls = []
  globalThis.songIpc = async (command, args) => {
    calls.push(args)
    return command === 'lyrics_search' ? {candidates: [lyric(), lyric('红豆', '王菲', 'qq')], warning: 'QQ 暂不可用'} : [catalog(), catalog('红豆', '王菲', 'QQ')]
  }
  const found = await api.searchLyrics('王菲 - 红豆')
  assert.equal(calls.length, 2)
  assert.deepEqual(
    calls.map(({title, artist}) => ({title, artist})),
    [
      {title: '王菲', artist: '红豆'},
      {title: '红豆', artist: '王菲'}
    ]
  )
  assert.equal(found.candidates.length, 2)
  assert.equal(found.warning, 'QQ 暂不可用')
  calls.length = 0
  assert.equal((await api.searchMetadataCatalog('王菲 - 红豆', '', 'qq')).length, 2)
  assert.equal(calls.length, 2)
  assert(calls.every(call => call.source === 'qq'))
})

test('an offline alias guides the first lookup and a native refresh replaces the lexicon in memory', async () => {
  assert.deepEqual(api.songQueries({title: 'Offline Alias - Offline Song'}), [
    {title: 'Offline Song', artist: 'Offline Artist'},
    {title: 'Offline Alias', artist: 'Offline Song'}
  ])
  const title = 'Synthetic Voice Fixture - Synthetic Song Fixture'
  const queries = []
  const payloadJson = JSON.stringify({schemaVersion: 1, artists: ['Synthetic Voice Fixture'], aliases: {}, hotSongs: {syntheticsongfixture: 'Synthetic Voice Fixture'}})
  const previousWindow = globalThis.window
  globalThis.window = {setInterval, clearInterval, addEventListener() {}, removeEventListener() {}}
  globalThis.songIpc = async (command, args) => {
    queries.push([command, args])
    if (command === 'music_lexicon_load') return null
    if (command === 'plugin:song-recognition|recognition_user_artists') return ['Native Override Fixture']
    return {status: 'updated', payloadJson}
  }
  assert.equal(api.firstSongQuery({title}).title, 'Synthetic Voice Fixture')
  const stop = api.startMusicLexiconChecks()
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(queries, [
      ['music_lexicon_load', undefined],
      ['plugin:song-recognition|recognition_user_artists', undefined],
      ['music_lexicon_check_update', {force: false}]
    ])
    assert.deepEqual(api.firstSongQuery({title}), {title: 'Synthetic Song Fixture', artist: 'Synthetic Voice Fixture'})
    assert.equal(api.findLexiconArtists('试听 Native Override Fixture')[0].artist, 'Native Override Fixture')
  } finally {
    stop()
    globalThis.window = previousWindow
  }
})

test('query failures keep successful results; all failures keep the original error', async () => {
  let count = 0
  const error = {code: 'NETWORK', message: 'source failed'}
  globalThis.songIpc = async () => {
    if (++count === 1) {
      throw error
    }
    return {candidates: [lyric()]}
  }
  const result = await api.searchLyrics('王菲 - 红豆')
  assert.equal(result.candidates.length, 1)
  assert.match(result.warning, /部分查询/)
  globalThis.songIpc = async () => {
    throw error
  }
  await assert.rejects(api.searchLyrics('王菲 - 红豆'), caught => caught === error)
  let calls = 0
  globalThis.songIpc = async () => {
    calls++
    return {candidates: []}
  }
  assert.deepEqual((await api.searchLyrics('  ')).candidates, [])
  assert.equal(calls, 0)
})

test('account changes discard late results and never launch another orientation', async () => {
  globalThis.window = new EventTarget()
  for (const kind of ['lyrics', 'catalog'])
    for (const reject of [false, true]) {
      let finish,
        calls = 0
      globalThis.songIpc = () => {
        calls++
        return new Promise((resolve, _reject) => {
          finish = () => (reject ? _reject(new Error('network')) : resolve(kind === 'lyrics' ? {candidates: [lyric()]} : [catalog()]))
        })
      }
      const pending = kind === 'lyrics' ? api.searchLyrics('王菲 - 红豆') : api.searchMetadataCatalog('王菲 - 红豆', '')
      await Promise.resolve()
      api.advanceAccountEpoch()
      api.advanceAccountEpoch() // A -> B -> A is still a new session.
      finish()
      await assert.rejects(pending, /ACCOUNT_SESSION_EXPIRED/)
      assert.equal(calls, 1)
    }
})

test('official markers and numbered prefixes keep the same matches without nested optional groups', () => {
  for (const title of ['红豆【Official MV】', '红豆【officialmv】', '红豆【Official  Audio】', '红豆【Official Video】']) assert.equal(api.coreSongTitle(title), '红豆', title)
  assert.equal(api.coreSongTitle('红豆【Official Song】'), '红豆【official song】')
  for (const [title, expected] of [
    ['P1. 红豆', '红豆'],
    ['P 1、红豆', '红豆'],
    ['1. 红豆', '红豆']
  ])
    assert.equal(api.firstSongQuery({title}).title, expected, title)
  assert.equal(api.firstSongQuery({title: 'P1 红豆'}).title, 'P1 红豆')
  assert.ok(api.coreSongTitle('【' + 'official '.repeat(3000) + 'mv】x').endsWith('x'))
})

test('Trie canonicalizes aliases and Traditional Chinese, maps original spans and keeps longest matches', () => {
  api.loadMusicLexiconPayload(
    JSON.stringify({
      schemaVersion: 1,
      version: '2026.12.09.1',
      artists: ['周杰伦', '杰伦', 'Ado', 'IU', 'Sea', 'Michael Jackson', 'Jackson', 'ANZA'],
      aliases: {'周董': '周杰伦', 'ＭＪ': 'Michael Jackson'},
      hotSongs: {'七里香': '周杰伦', '晴天': '周杰伦'}
    }),
    'cached'
  )
  assert.deepEqual(api.getMusicLexiconStatus(), {version: '2026.12.09.1', source: 'cached', artistCount: 8, aliasCount: 2, hotSongCount: 2})
  assert.deepEqual(api.findLexiconArtists('audio studio shadow seadog'), [])
  assert.deepEqual(api.findLexiconArtists('歌ＩＵ / Ado_1, Ado'), [
    {start: 1, end: 3, artist: 'IU', length: 2},
    {start: 13, end: 16, artist: 'Ado', length: 3}
  ])
  assert.deepEqual(api.findLexiconArtists('𝕏 周杰倫和周董 - ＭＪ'), [
    {start: 3, end: 6, artist: '周杰伦', length: 3},
    {start: 7, end: 9, artist: '周杰伦', length: 2},
    {start: 12, end: 14, artist: 'Michael Jackson', length: 2}
  ])
  assert.deepEqual(
    api.findLexiconArtists('Michael Jackson').map(hit => hit.artist),
    ['Michael Jackson']
  )
  api.registerUserLexiconArtists(['笙霧樂隊 feat. Drift'])
  assert.equal(api.findLexiconArtists('舊歌：笙霧樂隊')[0].artist, '笙霧樂隊')
  api.registerUserLexiconArtists([], true)
  assert.equal(api.findLexiconArtists('笙霧樂隊').length, 0)
  assert.equal(api.lookupHotSongArtist('七里。香（現場版 (2021)）！'), '周杰伦')
  assert.equal(api.lookupHotSongArtist('晴天'), '')
})

test('recognizes listening scenes, bracketed artist, source quotes, and nearby performer credits', () => {
  api.registerUserLexiconArtists(['司南', '吴雨霏', '房东的猫', '油壶', 'DrIft'])
  for (const [title, song, artist] of [
    ['司南《冬眠》百万豪装录音棚大声听', '冬眠', '司南'],
    ['在百万豪装录音棚大声听 仙剑奇侠传ost 吴雨霏《生生世世爱》【Hi-res】', '生生世世爱', '吴雨霏'],
    ['【房东的猫】《下一站茶山刘》MV', '下一站茶山刘', '房东的猫'],
    ['【4K极品画质】TV动画《魔卡少女樱》OP2「扉をあけて/ANZA」MAD', '扉をあけて', 'ANZA'],
    ['【4K珍藏】剧场版《魔卡少女樱》OP2「ANZA/扉をあけて」MAD', '扉をあけて', 'ANZA'],
    ['【Hi-Res无损音质】｜《晴天》- 周杰伦 - ‘故事的小黄花’', '晴天', '周杰伦'],
    ['【无损音乐4K MV】《晴天》—周杰伦', '晴天', '周杰伦'],
    ['【中英歌词/完整版/无限大】「Billie Jean」- Michael Jackson', 'Billie Jean', 'Michael Jackson'],
    ['《Whatever Happens》- Michael Jackson, Ado also mentioned', 'Whatever Happens', 'Michael Jackson'],
    ['推荐周杰伦和司南《冬眠》', '冬眠', '司南'],
    ['7854 Sea Mistt Beat-油壶&DrIft', '7854 Sea Mistt Beat', '油壶&DrIft']
  ]) {
    const result = api.assessSongRecognition({title})
    assert.deepEqual(result.queries[0], {title: song, artist}, title)
    assert.equal(result.confidence, 'high', title)
  }
  api.registerUserLexiconArtists([], true)
  assert.deepEqual(api.firstSongQuery({title: '7854 Sea Mistt Beat-油壶&DrIft'}), {title: '7854 Sea Mistt Beat', artist: '油壶&DrIft'})
  assert.deepEqual(api.firstSongQuery({title: '【未录艺人】《好天气》MV'}), {title: '好天气', artist: '未录艺人'})
  assert.equal(api.assessSongRecognition({title: '【未录艺人】《好天气》MV'}).confidence, 'medium')
  assert.deepEqual(api.assessSongRecognition({title: '《七里香》'}), {queries: [{title: '七里香', artist: '周杰伦'}], confidence: 'medium', compilation: false, detectedArtists: []})
  assert.equal(api.assessSongRecognition({title: '没格式的标题'}).confidence, 'low')
  assert.equal(api.assessSongRecognition({title: '没格式的标题', artist: '已知歌手'}).confidence, 'high')
  assert.deepEqual(api.assessSongRecognition({title: '《晴天》+《七里香》串烧'}), {queries: [{title: '《晴天》+《七里香》串烧', artist: ''}], confidence: 'low', compilation: true, detectedArtists: []})
})

const cacheGet = 'plugin:song-recognition|recognition_cache_get'
const cachePut = 'plugin:song-recognition|recognition_cache_put'
const serverRecognize = 'plugin:song-recognition|music_lexicon_recognize'
const stageTwoInput = {title: '《偏远星系》', durationSeconds: 200}
const stageTwoResult = {...catalog('偏远星系', '星空乐队'), durationSeconds: 220}

test('fast mode and high-confidence accurate queries skip all Stage 2 IPC', async () => {
  globalThis.songIpc = async () => assert.fail('Stage 2 should not use IPC')
  api.setRecognitionMode('fast')
  assert.equal((await api.resolveSongQueries(stageTwoInput)).source, 'local')
  api.setRecognitionMode('accurate')
  assert.equal((await api.resolveSongQueries({title: '周杰伦《晴天》'})).source, 'local')
  assert.equal((await api.resolveSongQueries({title: '《晴天》《七里香》串烧'})).source, 'local')
})

test('accurate Stage 2 recognizes an artist-absent title on the server and persists it in SQLite', async () => {
  const input = {title: '试听《遥远的轨道》', durationSeconds: 213}
  const calls = []
  let row
  api.setRecognitionMode('accurate')
  const {confidence, detectedArtists} = api.assessSongRecognition(input)
  assert.notEqual(confidence, 'high')
  assert.deepEqual(detectedArtists, [])
  globalThis.songIpc = async (command, args) => {
    calls.push(command)
    if (command === 'account_session') return 'server-test-session'
    if (command === cacheGet) return row
    if (command === serverRecognize) {
      assert.deepEqual(args, {title: input.title})
      return {version: '2026.12.10.1', confidence: 'medium', via: 'pg-song-exact', title: '遥远的轨道', artist: '轨道乐团'}
    }
    assert.equal(command, cachePut)
    assert.equal(args.expectedSession, 'server-test-session')
    row = args.entry
  }
  const recognized = await api.resolveSongQueries(input)
  assert.equal(recognized.source, 'server')
  assert.deepEqual(recognized.queries[0], {title: '遥远的轨道', artist: '轨道乐团'})
  assert.deepEqual(calls, ['account_session', cacheGet, serverRecognize, cachePut])
  assert.equal(row.provider, 'bilimusic')
  assert.equal(row.confidence, 'high')
  assert.equal(row.sourceTitle, input.title)

  calls.length = 0
  api.advanceAccountEpoch()
  assert.equal((await api.resolveSongQueries(input)).source, 'cache')
  assert.deepEqual(calls, ['account_session', cacheGet])
})

test('accurate mode saves a verified top candidate, reuses memory and reads SQLite after a new session', async () => {
  const calls = []
  let row
  globalThis.songIpc = async (command, args) => {
    calls.push(command)
    if (command === 'account_session') return 'test-session'
    if (command === cacheGet) return row
    if (command === serverRecognize) return null
    if (command === cachePut) {
      assert.equal(args.expectedSession, 'test-session')
      row = args.entry
      return
    }
    assert.deepEqual(args, {title: '偏远星系', artist: '', source: 'netease', verification: true})
    return [stageTwoResult]
  }
  assert.deepEqual(await api.resolveSongQueries(stageTwoInput), {
    queries: [
      {title: '偏远星系', artist: '星空乐队'},
      {title: '偏远星系', artist: ''}
    ],
    confidence: 'high',
    source: 'online'
  })
  assert.deepEqual(calls, ['account_session', cacheGet, serverRecognize, 'metadata_catalog_search', cachePut])
  assert.equal(row.sourceTitle, stageTwoInput.title)
  calls.length = 0
  assert.equal((await api.resolveSongQueries(stageTwoInput)).source, 'cache')
  assert.deepEqual(calls, [])
  api.advanceAccountEpoch()
  assert.equal((await api.resolveSongQueries(stageTwoInput)).source, 'cache')
  assert.deepEqual(calls, ['account_session', cacheGet])
})

test('verification rejects mismatched, edition-conflicting, or duration-incompatible results and does not use a lower-ranked result', async () => {
  for (const candidate of [
    {...stageTwoResult, trackName: '无关星系'},
    {...stageTwoResult, trackName: '偏远星系 (Live)'},
    {...stageTwoResult, durationSeconds: 231},
    {...stageTwoResult, durationSeconds: undefined}
  ]) {
    let searches = 0
    globalThis.songIpc = async command => {
      if (command === 'account_session') return 'test-session'
      if (command === cacheGet || command === serverRecognize) return null
      assert.equal(command, 'metadata_catalog_search')
      searches++
      return [candidate, stageTwoResult]
    }
    const result = await api.resolveSongQueries({...stageTwoInput, title: '《偏远星系》【4K】'})
    assert.deepEqual(result, {queries: [{title: '偏远星系', artist: ''}], confidence: 'low', source: 'local'})
    assert.equal(searches, 1)
  }
})

test('offline and cancelled lookups fall back to local, without writing a late verification', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {onLine: false}})
  const input = {...stageTwoInput, title: '《偏远星系》【高清】'}
  const calls = []
  let complete
  let searched
  const started = new Promise(resolve => {
    searched = resolve
  })
  globalThis.songIpc = async command => {
    calls.push(command)
    if (command === 'account_session') return 'test-session'
    if (command === cacheGet) return null
    searched()
    return new Promise(resolve => {
      complete = resolve
    })
  }
  try {
    assert.equal((await api.resolveSongQueries(input)).source, 'local')
    assert.deepEqual(calls, ['account_session', cacheGet])
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  }
  const abort = new AbortController()
  const result = api.resolveSongQueries({...input, signal: abort.signal})
  await started
  abort.abort()
  assert.equal((await result).source, 'local')
  complete({title: '偏远星系', artist: '星空乐队', confidence: 'high', via: 'pg-artist-collapse'})
  await Promise.resolve()
  assert.deepEqual(calls, ['account_session', cacheGet, 'account_session', cacheGet, serverRecognize])
})

test('lyrics and catalog lookups rank the verified performer above same-title results', async () => {
  let row
  let verifications = 0
  globalThis.songIpc = async (command, args) => {
    if (command === 'account_session') return 'lookup-session'
    if (command === cacheGet) return row
    if (command === serverRecognize) return null
    if (command === cachePut) {
      row = args.entry
      return
    }
    if (args.verification) {
      verifications++
      return [{...catalog('更远的星系', '星空乐队'), durationSeconds: 220}]
    }
    if (command === 'lyrics_search') return {candidates: [lyric('更远的星系', '其他歌手', 'qq', 1), lyric('更远的星系', '星空乐队', 'netease', 2)]}
    return [catalog('更远的星系', '其他歌手', 'QQ', '1'), catalog('更远的星系', '星空乐队', '网易云', '2')]
  }
  const title = '《更远的星系》'
  const lyrics = await api.searchLyrics(title, '', false, undefined, {durationSeconds: 220})
  const catalogItems = await api.searchMetadataCatalog(title, '', 'auto', undefined, 220)
  assert.equal(lyrics.candidates[0].artistName, '星空乐队')
  assert.equal(catalogItems[0].artistName, '星空乐队')
  assert.deepEqual(lyrics.verifiedQuery, {title: '更远的星系', artist: '星空乐队'})
  assert.equal(verifications, 1)
})

test('dual tries jointly resolve artist aliases, same-title artists and entries anywhere in noisy captions', () => {
  api.loadMusicLexiconPayload(
    JSON.stringify({
      schemaVersion: 1,
      version: '2026.12.10.1',
      artists: ['周杰伦', '周深', '买辣椒也用券'],
      aliases: {周董: '周杰伦', jaychou: '周杰伦'},
      hotSongs: {起风了: '买辣椒也用券'},
      artistSongs: {
        0: ['光', '晴天', '说好不哭', '喜欢', 'Star', 'Go'],
        1: ['晴天', '光亮', '我们'],
        2: ['起风了']
      }
    })
  )
  assert.deepEqual(api.matchTitleEntitiesByGraph('“特别好听！”【周董】演唱《說好不哭》'), {
    title: '说好不哭',
    artist: '周杰伦',
    confidence: 'high',
    via: 'kg-pair',
    detectedArtists: ['周杰伦'],
    isCompilationTrap: false
  })
  assert.equal(api.matchTitleEntitiesByGraph('《晴天》').via, undefined)
  for (const text of ['周杰伦晴天4K无损音质', '4K晴天周杰伦']) {
    const {title, artist, confidence} = api.matchTitleEntitiesByGraph(text)
    assert.deepEqual({title, artist, confidence}, {title: '晴天', artist: '周杰伦', confidence: 'high'})
  }
  assert.equal(api.matchTitleEntitiesByGraph('《晴天》周深').artist, '周深')
  assert.equal(api.matchTitleEntitiesByGraph('《说好不哭》').via, 'kg-song')
  assert.equal(api.matchTitleEntitiesByGraph('周杰倫 - 喜歡').title, '喜欢')
  assert.equal(api.matchTitleEntitiesByGraph('周深《我们》').title, '我们')
  for (const text of ['周深说我们的故事', '周杰伦很喜欢音乐', '周杰伦喜欢4K', '周杰伦晴天真的很好听', '周杰伦《光》', '周杰伦《Go》', '周杰伦 - Starlight', '周杰伦 - Megastar']) {
    assert.equal(api.matchTitleEntitiesByGraph(text).via, undefined, text)
  }
  assert.deepEqual(api.firstSongQuery({title: '起风了-买辣椒也用券'}), {title: '起风了', artist: '买辣椒也用券'})
  assert.deepEqual(api.firstSongQuery({title: '周董《說好不哭 (Live)》粤语翻唱'}), {title: '说好不哭 (Live) (Cover) (粤语)', artist: '周杰伦'})
})

test('work titles, spoken slogans and compilations cannot stand in for a song', () => {
  for (const text of ['【周杰伦歌单】“中国风有两种...”', '陶喆新專輯❗️這次是真的']) {
    const result = api.matchTitleEntitiesByGraph(text)
    assert.equal(result.isCompilationTrap, true)
    assert.equal(result.via, undefined)
  }
  assert.equal(api.matchTitleEntitiesByGraph('动画《说好不哭》周杰伦幕后花絮').via, undefined)
  assert.equal(api.matchTitleEntitiesByGraph('周杰伦《说好不哭》片尾曲').via, undefined)
  assert.equal(api.matchTitleEntitiesByGraph('动画《说好不哭》片尾曲「晴天」周深').title, '晴天')
  assert.equal(api.matchTitleEntitiesByGraph('周深《光亮（《说好不哭》主题曲）》').title, '光亮')
  assert.deepEqual(api.firstSongQuery({title: '华语不朽经典金曲《生僻标题》百万级豪装录音室试听'}), {title: '生僻标题', artist: ''})
  for (const label of ['循环歌单', 'TOP 10', '1小时', '15 首', '新专辑 trailer', '采访', '花絮', 'Vlog']) {
    const input = {title: `周董《说好不哭》 ${label}`, artist: '周杰伦'}
    assert.equal(api.matchTitleEntitiesByGraph(input.title).isCompilationTrap, true, label)
    assert.equal(api.assessSongRecognition(input).confidence, 'low', label)
  }
})

test('an unreachable recognition server falls back directly to the provider for a known artist', async () => {
  api.registerUserLexiconArtists(['长尾艺人'])
  const input = {title: '长尾艺人奔向远方'}
  const local = api.assessSongRecognition(input)
  assert.equal(local.confidence, 'low')
  assert.deepEqual(local.detectedArtists, ['长尾艺人'])
  const calls = []
  let providerRequest
  globalThis.songIpc = async (command, args) => {
    calls.push(command)
    if (command === 'account_session') return 'artist-session'
    if (command === cacheGet) return null
    if (command === serverRecognize) throw new Error('server unavailable')
    if (command === 'metadata_catalog_search') {
      providerRequest = args
      return []
    }
    assert.fail(command)
  }
  assert.equal((await api.resolveSongQueries(input)).source, 'local')
  assert.deepEqual(calls, ['account_session', cacheGet, serverRecognize, 'metadata_catalog_search'])
  assert.deepEqual(providerRequest, {...local.queries[0], source: 'netease', verification: true})
  assert.equal(api.matchTitleEntitiesByGraph(input.title).via, undefined)
})
