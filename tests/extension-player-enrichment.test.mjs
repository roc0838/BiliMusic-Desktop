import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'

const stubs = {
  '@tauri-apps/api/core': 'export const invoke = async (...args) => globalThis.extensionPlayerFixture.invoke(...args)',
  '@tauri-apps/plugin-dialog': 'export const ask = () => false',
  '../../services/accountScope': 'export const accountEpoch = () => 0',
  '../../services/desktopApi': `
    export const toTrackInput = track => track
    export const fromStoredTrack = track => track
    export const lyricMatchVersion = async () => 'first'
    export const getVideoParts = () => Promise.resolve(globalThis.extensionPlayerFixture.detail ?? null)
    export const loadRecognitionUploaderAffinities = async () => globalThis.extensionPlayerFixture.uploaderAffinities
    export const searchLyrics = () => null
    export const searchMetadataCatalog = () => null
  `,
  '../player/playerStore': `
    export const usePlayerStore = {getState: () => globalThis.extensionPlayerFixture.player}
    export const playbackRates = []
    export const adoptSeasonQueue = () => null
    export const logicalPlaybackIdentity = () => null
    export const playbackIntent = () => null
    export const seasonPlaybackQueue = () => null
    export const updatePlaybackQueue = () => false
  `,
  '../../services/playlistImport': `
    export const findImportCandidates = (...args) => globalThis.extensionPlayerFixture.findImportCandidates(...args)
    export const searchReplacementVideos = () => []
  `,
  '../../services/mediaSources': 'export const getSeason = () => null; export const seasonTracks = () => []',
  '../../services/playbackChapters': 'export const listOfficialChapters = () => []; export const readSavedChapters = () => null; export const writeSavedChapters = () => null'
}

const {outputFiles} = await build({
  stdin: {
    contents:
      "export {musicHandlers, playerSnapshot} from './src/features/plugins/music'; export {PluginSession} from './src/features/plugins/context'; export {rememberExternalSongs, issueEnrichment} from './src/features/plugins/externalEvidence'; export {applicationRoutes} from './src/features/plugins/serviceRoutes'; export {chooseImportMatch} from './src/services/playlistImportModel'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  plugins: [
    {
      name: 'extension-player-test',
      setup(plugin) {
        plugin.onResolve({filter: /.*/}, args => (Object.hasOwn(stubs, args.path) ? {path: args.path, namespace: 'fixture'} : null))
        plugin.onLoad({filter: /.*/, namespace: 'fixture'}, args => ({contents: stubs[args.path]}))
      }
    }
  ]
})
const {musicHandlers, playerSnapshot, PluginSession, rememberExternalSongs, issueEnrichment, applicationRoutes, chooseImportMatch} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

async function fixture(complete) {
  const invokeCalls = []
  const events = []
  const player = {
    queue: [],
    progressSeconds: 0,
    durationSeconds: 0,
    playNext() {
      assert.fail('The SDK default queue action must append at the tail')
    },
    enqueue(tracks) {
      this.queue.push(...tracks)
    }
  }
  const track = {id: 'track-id', title: 'Source title', durationSeconds: 180, source: {bvid: 'BV1234567890', cid: 123}}
  const lyrics = {trackId: track.id, provider: 'netease', providerLyricId: '42'}
  globalThis.window = new EventTarget()
  window.addEventListener('bilimusic-lyrics-updated', event => events.push(event.detail))
  window.addEventListener('bilimusic-data-changed', () => events.push('library'))
  globalThis.extensionPlayerFixture = {
    player,
    invoke(name, input) {
      invokeCalls.push({name, input})
      if (name === 'account_session') return 'authorized-account'
      assert.equal(name, 'extension_enrich_track')
      return complete ? complete(player) : {track: {...track, title: 'Catalog title'}, lyrics, changed: true}
    }
  }
  const session = new PluginSession('test', {id: 'test.extension'}, [{name: 'player.queue.write'}, {name: 'metadata.write'}, {name: 'lyrics.write'}])
  const connection = session.handle('connection', {provider: 'netease'})
  const trackRef = session.handle('track', track, track.id)
  rememberExternalSongs(session, connection, 'netease', {dailySongs: [{id: 42, name: 'Catalog title', ar: [{name: 'Artist'}], al: {picUrl: 'http://p1.music.126.net/art.jpg'}}]}, applicationRoutes.get('netease.daily-songs').musicRecords)
  rememberExternalSongs(session, connection, 'netease', {songs: [{id: '42', title: 'Old title', artists: ['Artist']}]}, applicationRoutes.get('netease.legacy-daily').musicRecords)
  const proof = await issueEnrichment(session, track, {provider: 'netease', recordId: '42', connection}, {title: 'Catalog title', artists: ['Artist']})
  const enrichment = {track: trackRef, revision: proof.revision, evidence: proof.enrichmentEvidence, fields: ['metadata', 'lyrics']}
  const {queueRevision: revision} = playerSnapshot(session)
  const execute = (enrich = [enrichment]) =>
    musicHandlers['player.editQueue'](session, {
      args: [{revision, edit: {kind: 'add', tracks: [trackRef], enrich}}],
      context: {userInitiated: true},
      signal: new AbortController().signal
    })
  return {execute, invokeCalls, player, track, events, lyrics, session, enrichment}
}

test('adding a verified track uses its exact source metadata and dispatches the stored lyric selection', async () => {
  const env = await fixture()
  await env.execute()
  const write = env.invokeCalls.at(-1).input
  assert.equal(write.expectedAccountSession, 'authorized-account')
  assert.equal(write.expectedVersion, 'first')
  assert.equal(write.song.songId, '42')
  assert.equal(write.song.coverUrl, 'https://p1.music.126.net/art.jpg')
  assert.equal(env.player.queue[0].title, 'Catalog title')
  assert.deepEqual(env.events, [env.lyrics, 'library'])
})

test('a native metadata version conflict allows normal queue addition without replacing data', async () => {
  const env = await fixture(() => {
    throw {code: 'conflict'}
  })
  await env.execute()
  assert.deepEqual(env.player.queue, [env.track])
  assert.deepEqual(env.events, [])
})

test('a competing queue edit wins over pending asynchronous enrichment', async () => {
  const env = await fixture(player => {
    player.queue.push({id: 'different'})
    throw {code: 'conflict'}
  })
  await assert.rejects(env.execute(), {code: 'conflict'})
  assert.deepEqual(env.player.queue, [{id: 'different'}])
})

test('forged enrichment proofs and unrelated tracks cannot use the queue to write data', async () => {
  const env = await fixture()
  const other = env.session.handle('track', {...env.track, id: 'different'})
  await assert.rejects(env.execute([env.enrichment, {...env.enrichment, evidence: 'forged'}]), {code: 'stale_context'})
  await assert.rejects(env.execute([env.enrichment, {...env.enrichment, track: other}]), {code: 'invalid_argument'})
  assert.deepEqual(env.invokeCalls, [])
  assert.deepEqual(env.player.queue, [])
})

test('the SDK default add still appends to the end of an existing queue', async () => {
  const env = await fixture()
  env.player.queue.push({id: 'current'}, {id: 'existing-tail'})
  env.player.current = {...env.track, id: 'current'}
  const {queueRevision} = playerSnapshot(env.session)
  await musicHandlers['player.editQueue'](env.session, {
    args: [{revision: queueRevision, edit: {kind: 'add', tracks: [env.session.handle('track', env.track, env.track.id)]}}],
    context: {userInitiated: true},
    signal: new AbortController().signal
  })
  assert.deepEqual(
    env.player.queue.map(track => track.id),
    ['current', 'existing-tail', env.track.id]
  )
})

test('catalog.matchExternal uses comments and local uploader affinity in the choice and reported score', async () => {
  const session = new PluginSession('test', {id: 'test.extension'}, [{name: 'catalog.search', scope: {kinds: ['video'], providers: ['bilibili']}}])
  const song = {title: '再遇见', artists: ['苏打绿'], durationMs: 277_000}
  const choices = [
    {bvid: 'BV1234567891', uploaderId: 1, commentCount: 0},
    {bvid: 'BV1234567892', uploaderId: 2, commentCount: 900},
    {bvid: 'BV1234567893', uploaderId: 3, commentCount: 500}
  ].map(({bvid, uploaderId, commentCount}) => {
    const title = '苏打绿《再遇见》'
    return {
      track: {id: bvid, title, artist: '苏打绿', durationSeconds: 277, source: {bvid, cid: 123, uploaderId}},
      evidence: {bvid, cid: 123, title, partCount: 1, detailsVerified: true, durationSeconds: 277, playCount: 10_000, commentCount, uploaderId}
    }
  })
  const match = uploaderAffinities => {
    globalThis.extensionPlayerFixture = {
      uploaderAffinities,
      findImportCandidates(source, signal, manualKeyword, options) {
        assert.equal(signal, session.signal)
        return [chooseImportMatch(source, choices, options)]
      }
    }
    return musicHandlers['catalog.matchExternal'](session, {args: [song]})
  }
  const comments = await match(new Map())
  assert.equal(comments.candidates[0].track.source.videoId, choices[1].track.id)
  assert.ok(comments.candidates[0].evidence.includes('互动热度高'))
  const preferred = await match(new Map([['id:3', 20]]))
  assert.equal(preferred.decision, 'matched')
  assert.equal(preferred.chosen, preferred.candidates[0].track.ref)
  assert.equal(preferred.candidates[0].track.source.videoId, choices[2].track.id)
  assert.ok(preferred.candidates[0].evidence.includes('互动热度高'))
  assert.ok(preferred.candidates[0].evidence.includes('偏好 UP 主'))
  assert.ok(preferred.candidates[0].score > comments.candidates[0].score)
})

test('catalog.resolve accepts the same bare IDs and Bilibili link shapes', async () => {
  const session = new PluginSession('test', {id: 'test.extension'}, [{name: 'catalog.search', scope: {kinds: ['video'], providers: ['bilibili']}}])
  const detail = {
    bvid: 'BV1234567890',
    title: '视频',
    parts: [
      {cid: 1, page: 1, title: '分P一', durationSeconds: 60, coverUrl: 'https://example.org/a.jpg'},
      {cid: 2, page: 2, title: '分P二', durationSeconds: 60, coverUrl: 'https://example.org/b.jpg'}
    ]
  }
  globalThis.extensionPlayerFixture = {detail}
  const resolve = url => musicHandlers['catalog.resolve'](session, {args: [{url}], context: {}, signal: new AbortController().signal})
  for (const url of ['BV1234567890', 'https://www.bilibili.com/video/BV1234567890', 'm.bilibili.com/video/BV1234567890/', 'https://bilibili.com/video/BV1234567890/?p=2']) {
    const result = await resolve(url)
    assert.equal(result.tracks.length, url.endsWith('p=2') ? 1 : 2, url)
    assert.equal(result.tracks[0].source.videoId, 'BV1234567890', url)
  }
  for (const url of ['BV123456789', 'https://bilibili.com/video/BV1234567890 extra', '//bilibili.com/video/BV1234567890', 'https://evil.test/bilibili.com/video/BV1234567890', 'HTTPS://bilibili.com/video/BV1234567890']) await assert.rejects(resolve(url), {code: 'invalid_argument'}, url)
})
