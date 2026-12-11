import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp, rename, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import * as zlib from 'node:zlib'
import pg from 'pg'
import tar from 'tar-stream'
import {lexiconKey} from '../music-lexicon-catalog.mjs'
import {createLexiconBackend, syncLexiconCatalogToPg} from '../music-lexicon-pg.mjs'
import {expandCnTop200} from '../scripts/music-lexicon-cn.mjs'

const version = '2026.12.10.1'
const nextVersion = '2026.12.10.2'
const artists = {
  周杰伦: ['晴天', '共同歌名', '深海回音', '喜欢', '说好不哭', '遥远的星际线', '海边剧场', '光亮'],
  周深: ['深海回音', '共同歌名', '光亮'],
  深空乐团: ['Northern Lights Anthem', '星际航行日志'],
  Aimer: ['残響散歌']
}

async function writeCatalog(directory, catalogVersion, records = artists) {
  const chunks = []
  const entries = {}
  let offset = 0
  let songCount = 0
  for (const [artist, songs] of Object.entries(records)) {
    const bytes = zlib.gzipSync(JSON.stringify({version: catalogVersion, artist, songs}))
    entries[lexiconKey(artist)] = [offset, bytes.length]
    chunks.push(bytes)
    offset += bytes.length
    songCount += songs.length
  }
  const aliases = {jaychou: '周杰伦', 周董: '周杰伦'}
  const index = {schemaVersion: 1, version: catalogVersion, entries, aliases, artistCount: chunks.length, songCount}
  for (const [file, bytes] of [
    ['artist-songs.dat', Buffer.concat(chunks)],
    ['artist-songs.idx.json', JSON.stringify(index)]
  ]) {
    await writeFile(join(directory, file + '.tmp'), bytes)
    await rename(join(directory, file + '.tmp'), join(directory, file))
  }
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-lexicon-pg-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  await writeCatalog(directory, version)
  return directory
}

async function routes(t, backend) {
  const server = createServer(async (req, res) => {
    try {
      await backend.handleRecognize(req, res)
    } catch (error) {
      res.writeHead(500)
      res.end(error.message)
    }
  }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/api/v1/lexicon/`
  const json = (body, options = {}) => fetch(base + 'recognize', {method: 'POST', headers: {'Content-Type': 'application/json'}, body, ...options})
  const recognize = async title => {
    const response = await json(JSON.stringify({title}))
    assert.equal(response.status, 200)
    return response.json()
  }
  return {url: base + 'recognize', json, recognize}
}

const match = (title, artist, confidence, via, catalogVersion = version) => ({version: catalogVersion, match: {title, artist, confidence}, via})
const miss = (via = 'none') => ({version, match: null, via})

test('static recognition collapses aliased artist songs and excludes traps and work quotes', async t => {
  const directory = await fixture(t)
  const api = await routes(t, createLexiconBackend({directory}))
  assert.deepEqual(await api.recognize('試聽 Ｊａｙ Ｃｈｏｕ「晴天」'), match('晴天', '周杰伦', 'high', 'static-artist-collapse'))
  assert.deepEqual(await api.recognize('周深『光亮（《说好不哭》主题曲）』'), match('光亮', '周深', 'high', 'static-artist-collapse'))
  assert.deepEqual(await api.recognize('电影《海边剧场》主题曲 周董《說好不哭》'), match('说好不哭', '周杰伦', 'high', 'static-artist-collapse'))
  assert.deepEqual(await api.recognize('周董演唱電視劇《海边剧场》片尾曲《說好不哭》'), match('说好不哭', '周杰伦', 'high', 'static-artist-collapse'))
  assert.deepEqual(await api.recognize('周董演唱遥远的星际线'), match('遥远的星际线', '周杰伦', 'high', 'static-artist-collapse'))
  for (const title of ['周杰伦晴天4K无损音质', '4K晴天周杰伦']) {
    assert.deepEqual(await api.recognize(title), match('晴天', '周杰伦', 'high', 'static-artist-collapse'))
  }
  for (const title of ['周董很喜欢你', '周董《海边剧场》OST', 'Aimerica《残響散歌》', '《无关标题》']) {
    assert.deepEqual(await api.recognize(title), miss(), title)
  }
  for (const title of ['周董《晴天》TOP 10', '周董《晴天》３ 首', 'Vlog 周董《晴天》', '周董《晴天》《光亮》', '周董《晴天》採訪', '【周杰伦歌单】“中国风有两种...”', '陶喆新專輯❗️這次是真的']) {
    const result = await api.recognize(title)
    assert.deepEqual(result, miss('filtered'), title)
  }
})

test('recognition validates HTTP method, Unicode title and body size and limits each IP', async t => {
  const directory = await fixture(t)
  const api = await routes(t, createLexiconBackend({directory}))
  const response = await fetch(api.url)
  assert.equal(response.status, 405)
  assert.equal(response.headers.get('allow'), 'POST')
  assert.equal((await api.json('x', {headers: {'Content-Type': 'text/plain'}})).status, 415)
  for (const body of ['{', 'null', '{}', '{"title":42}', '{"title":" "}', '{"title":"abc\\u0000"}', '{"title":"abc\\u0085"}', '{"title":"\\ud800"}', JSON.stringify({title: '字'.repeat(257)})]) {
    assert.equal((await api.json(body)).status, 400, body)
  }
  const longBody = Buffer.from(JSON.stringify({title: '🎵'.repeat(256)}))
  const padded = size => Buffer.concat([longBody, Buffer.alloc(size - longBody.length, 32)])
  assert.equal((await api.json(padded(2048))).status, 200)
  assert.equal((await api.json(padded(2049))).status, 413)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.alloc(2000, 32))
      controller.enqueue(Buffer.alloc(2000, 32))
      controller.close()
    }
  })
  assert.equal((await api.json(stream, {duplex: 'half'})).status, 413)

  const limited = await routes(t, createLexiconBackend({directory, requestsPerMinute: 1, clientAddress: req => req.headers['x-test-ip']}))
  const headers = ip => ({'Content-Type': 'application/json', 'X-Test-IP': ip})
  const payload = JSON.stringify({title: '未知曲目'})
  assert.equal((await limited.json(payload, {headers: headers('a')})).status, 200)
  const over = await limited.json(payload, {headers: headers('a')})
  assert.equal(over.status, 429)
  assert.equal(over.headers.get('retry-after'), '60')
  assert.equal((await limited.json(payload, {headers: headers('b')})).status, 200)
})

test('requests fall back during sync and PG errors; cached hits and traps bypass PostgreSQL', async t => {
  const directory = await fixture(t)
  const gate = Promise.withResolvers()
  let queries = 0
  let unavailable = false
  const pool = {
    async query(sql, args) {
      if (sql.startsWith('SELECT value')) return gate.promise
      if (sql.includes('pg_catalog.pg_extension')) return {rows: [{schema: 'public'}]}
      queries++
      if (unavailable) throw Object.assign(new Error('offline'), {code: '08006'})
      assert.match(sql, /WITH credits/)
      assert.ok(args[0].length <= 250)
      return {rows: [{artist: '周杰伦', credits: ['周董'], title: '晴天', norm: '晴天', popularity: 10, version}]}
    }
  }
  const errors = []
  const backend = createLexiconBackend({pool, directory, onDatabaseError: error => errors.push(error.code)})
  const syncing = backend.startSync()
  const api = await routes(t, backend)
  assert.deepEqual(await api.recognize('周董《晴天》'), match('晴天', '周杰伦', 'high', 'static-artist-collapse'))
  gate.resolve({rows: [{value: version}]})
  await syncing
  assert.equal(queries, 0)
  assert.deepEqual(await api.recognize('周董《晴天》花絮'), miss('filtered'))
  assert.equal(queries, 0)
  assert.deepEqual(await api.recognize('周董《晴天》'), match('晴天', '周杰伦', 'high', 'pg-artist-collapse'))
  assert.deepEqual(await api.recognize('周董《晴天》'), match('晴天', '周杰伦', 'high', 'pg-artist-collapse'))
  assert.equal(queries, 1)
  unavailable = true
  assert.deepEqual(await api.recognize('周董《說好不哭》'), match('说好不哭', '周杰伦', 'high', 'static-artist-collapse'))
  assert.equal(queries, 2)
  assert.deepEqual(errors, ['08006'])
})

async function pgFixture(t) {
  const schema = 'lexicon_test_' + randomUUID().replaceAll('-', '')
  const connection = new URL(process.env.DATABASE_URL)
  const admin = new pg.Pool({connectionString: connection.href})
  await admin.query(`CREATE SCHEMA ${schema}`)
  connection.searchParams.set('options', `-c search_path=${schema}`)
  const databaseUrl = connection.href
  const pool = new pg.Pool({connectionString: databaseUrl})
  t.after(async () => {
    await pool.end()
    try {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    } finally {
      await admin.end()
    }
  })
  return {pool, schema, databaseUrl}
}

const pgOptions = {skip: !process.env.DATABASE_URL, timeout: 30_000}

test('PostgreSQL imports transactionally and additively, and recognizes with B-tree and pg_trgm', pgOptions, async t => {
  const directory = await fixture(t)
  const {pool, schema} = await pgFixture(t)
  const imports = await Promise.all([syncLexiconCatalogToPg(pool, directory), syncLexiconCatalogToPg(pool, directory)])
  assert.deepEqual(imports.map(result => result.imported).sort(), [false, true])
  const fastPath = {query: (...args) => pool.query(...args)}
  assert.deepEqual(await syncLexiconCatalogToPg(fastPath, directory), {version, imported: false})
  const counts = await pool.query(`SELECT (SELECT count(*) FROM lexicon_artists)::int AS artists,
    (SELECT count(*) FROM lexicon_songs)::int AS songs, (SELECT count(*) FROM lexicon_artist_aliases)::int AS aliases`)
  assert.deepEqual(counts.rows[0], {artists: 4, songs: 14, aliases: 2})
  const {rows: indexes} = await pool.query('SELECT indexname FROM pg_indexes WHERE schemaname = $1', [schema])
  assert.ok(indexes.some(row => row.indexname === 'idx_lexicon_songs_norm_trgm'))
  assert.ok(indexes.some(row => row.indexname === 'idx_lexicon_songs_norm'))

  const errors = []
  const backend = createLexiconBackend({pool, directory, onDatabaseError: error => errors.push(error)})
  await backend.startSync()
  const api = await routes(t, backend)
  assert.deepEqual(await api.recognize('周董《晴天》'), match('晴天', '周杰伦', 'high', 'pg-artist-collapse'))
  assert.deepEqual(await api.recognize('周杰伦晴天4K无损音质'), match('晴天', '周杰伦', 'high', 'pg-artist-collapse'))
  assert.deepEqual(await api.recognize('周杰伦喜欢4K'), miss())
  assert.deepEqual(await api.recognize('【周杰伦歌单】“中国风有两种...”'), miss('filtered'))
  assert.deepEqual(await api.recognize('陶喆新專輯❗️這次是真的'), miss('filtered'))
  assert.deepEqual(await api.recognize('『残響散歌』'), match('残響散歌', 'Aimer', 'medium', 'pg-song-exact'))
  assert.deepEqual(await api.recognize('《說好不哭》'), match('说好不哭', '周杰伦', 'medium', 'pg-song-exact'))
  assert.deepEqual(await api.recognize('《深海回音》'), match('深海回音', '周深', 'medium', 'pg-song-exact'))
  assert.deepEqual(await api.recognize('《共同歌名》'), miss())
  assert.deepEqual(await api.recognize('【4K】 Northern Lights Anthem'), match('Northern Lights Anthem', '深空乐团', 'medium', 'pg-trgm'))
  assert.deepEqual(await api.recognize('星际航行日志'), match('星际航行日志', '深空乐团', 'medium', 'pg-trgm'))
  assert.deepEqual(await api.recognize('周董很喜欢你'), miss())
  assert.deepEqual(await api.recognize('周董《星际航行日志》'), miss())
  assert.deepEqual(await api.recognize('电影《海边剧场》主题曲'), miss())
  assert.deepEqual(await api.recognize('ＪＡＹ ＣＨＯＵ《晴天》'), match('晴天', '周杰伦', 'high', 'pg-artist-collapse'))
  assert.deepEqual(errors, [])

  await writeCatalog(directory, nextVersion, {...artists, 周杰伦: ['同一首歌', '同一首歌']})
  await assert.rejects(syncLexiconCatalogToPg(pool, directory), /Invalid or duplicate artist song catalog title/)
  const countAfterFailure = await pool.query('SELECT count(*)::int AS count FROM lexicon_songs')
  assert.equal(countAfterFailure.rows[0].count, 14)
  const versionAfterFailure = await pool.query("SELECT value FROM lexicon_meta WHERE key = 'catalog_version'")
  assert.equal(versionAfterFailure.rows[0].value, version)

  const jay = (await pool.query("SELECT id FROM lexicon_artists WHERE norm = '周杰伦'")).rows[0].id
  const extra = (await pool.query("INSERT INTO lexicon_artists (norm, canonical) VALUES ('extraartist', 'Extra Artist') RETURNING id")).rows[0].id
  await pool.query(
    `INSERT INTO lexicon_songs (artist_id, norm, title, popularity)
     VALUES ($1, '晴天', '晴 天', 800), ($1, '未收录歌曲', '未收录歌曲', 500), ($2, 'extratrack', 'Extra Track', 30)
     ON CONFLICT (artist_id, norm) DO UPDATE SET title = EXCLUDED.title, popularity = EXCLUDED.popularity`,
    [jay, extra]
  )
  await pool.query("INSERT INTO lexicon_artist_aliases (alias_norm, artist_id) VALUES ('musicbrainzalias', $1)", [extra])
  const fullDiscography = Array.from({length: 498}, (_, i) => `其他录音 ${i + 1}`)
  await writeCatalog(directory, nextVersion, {...artists, 周杰伦: ['夜曲', '晴天', ...fullDiscography]})
  assert.deepEqual(await syncLexiconCatalogToPg(pool, directory), {version: nextVersion, imported: true})
  assert.deepEqual(await api.recognize('周董《夜曲》'), match('夜曲', '周杰伦', 'high', 'pg-artist-collapse', nextVersion))
  assert.deepEqual(await api.recognize('MusicBrainzAlias《Extra Track》'), match('Extra Track', 'Extra Artist', 'high', 'pg-artist-collapse', nextVersion))
  const {rows: preserved} = await pool.query(`SELECT artist_id, title, popularity FROM lexicon_songs WHERE norm IN ('晴天', '未收录歌曲', 'extratrack', '其他录音498') ORDER BY popularity DESC`)
  assert.deepEqual(preserved, [
    {artist_id: jay, title: '晴天', popularity: 800},
    {artist_id: jay, title: '未收录歌曲', popularity: 500},
    {artist_id: extra, title: 'Extra Track', popularity: 30},
    {artist_id: jay, title: '其他录音 498', popularity: 0}
  ])
  await writeCatalog(directory, version)
  assert.deepEqual(await syncLexiconCatalogToPg(fastPath, directory), {version: nextVersion, imported: false})
})

const run = promisify(execFile)
const importer = fileURLToPath(new URL('../scripts/import-music-lexicon.mjs', import.meta.url))

async function runImport(databaseUrl, args, input) {
  const child = run(process.execPath, [importer, ...args], {env: {...process.env, DATABASE_URL: databaseUrl}})
  child.child.stdin.end(input)
  return (await child).stdout
}

test('MusicBrainz CLI streams CSV, gzip and tar.zst and caps distinct normalized tracks', pgOptions, async t => {
  const {pool, databaseUrl} = await pgFixture(t)
  const directory = await fixture(t)
  const header = 'id,artist_credit_name,recording_name,score\r\n'
  const csv =
    '\uFEFF' +
    header +
    [
      '1,Jay Example,"Hello, ""World""",8',
      '2,Various Artists,Unknown Credit,500',
      '3,Jay Example,Other Song,3',
      '4,JAY EXAMPLE,Hello World,17',
      '5,Another Artist,Hello World,5',
      '6,Another Artist,Track 01,5',
      '7,Another Artist,Invalid Score,bad',
      ...Array.from({length: 55}, (_, i) => `8,Long Discography,Recording #${i + 1},1`)
    ].join('\r\n')
  const csvPath = join(directory, 'fixture.csv')
  const gzipPath = join(directory, 'fixture.csv.gz')
  await writeFile(csvPath, csv)
  await writeFile(gzipPath, zlib.gzipSync(csv))
  assert.match(await runImport(databaseUrl, ['--musicbrainz-csv', csvPath, '--max-songs', '3', '--batch-size', '2']), /3 distinct tracks/)
  const capped = await pool.query('SELECT count(*)::int AS count FROM lexicon_songs')
  assert.equal(capped.rows[0].count, 3)
  assert.match(await runImport(databaseUrl, ['--musicbrainz-csv', gzipPath, '--batch-size', '2']), /58 distinct tracks/)

  if (zlib.zstdCompressSync) {
    const contents = tar.pack()
    contents.entry({name: 'README'}, 'fixture')
    contents.entry({name: 'nested/canonical_musicbrainz_data.csv'}, header + '9,Archive Artist,Archive Song,6\r\n10,Archive Artist,Another Archive Track,4')
    contents.finalize()
    const parts = []
    for await (const chunk of contents) parts.push(chunk)
    const archive = zlib.zstdCompressSync(Buffer.concat(parts))
    const archivePath = join(directory, 'fixture.tar.zst')
    await writeFile(archivePath, archive)
    assert.match(await runImport(databaseUrl, ['--musicbrainz-csv', archivePath]), /2 distinct tracks/)
    assert.match(await runImport(databaseUrl, ['--musicbrainz-csv', '-', '--max-songs', '1'], archive), /1 distinct tracks/)
  }
  assert.match(await runImport(databaseUrl, ['--musicbrainz-csv', '-'], header + '11,Stdin Artist,Stdin Song,7'), /1 distinct tracks/)
  assert.match(await runImport(databaseUrl, [directory]), /imported/)
  const {rows} = await pool.query(
    `SELECT a.norm AS artist, s.title, s.popularity FROM lexicon_songs s
     JOIN lexicon_artists a ON a.id = s.artist_id WHERE s.norm = 'helloworld' ORDER BY a.norm`
  )
  assert.deepEqual(rows, [
    {artist: 'anotherartist', title: 'Hello World', popularity: 5},
    {artist: 'jayexample', title: 'Hello World', popularity: 17}
  ])
  const {rows: counts} = await pool.query(
    `SELECT a.norm, COUNT(*)::int AS count FROM lexicon_artists a
     JOIN lexicon_songs s ON s.artist_id = a.id
     WHERE a.norm IN ('variousartists', 'longdiscography', 'anotherartist', 'stdinartist')
     GROUP BY a.norm ORDER BY a.norm`
  )
  assert.deepEqual(counts, [
    {norm: 'anotherartist', count: 1},
    {norm: 'longdiscography', count: 55},
    {norm: 'stdinartist', count: 1}
  ])
})

test('CN expansion matches existing artists and paginates QQ and NetEase hot songs', pgOptions, async t => {
  const {pool} = await pgFixture(t)
  await syncLexiconCatalogToPg(pool, await fixture(t))
  const requests = []
  async function request(url) {
    if (url.hostname === 'u.y.qq.com') {
      const {
        req: {method, param}
      } = JSON.parse(url.searchParams.get('data'))
      if (method === 'get_singer_list') {
        return {
          req: {
            code: 0,
            data: {
              singerlist: [
                {singer_name: 'Jay Chou', singer_mid: 'jay'},
                {singer_name: '周深', singer_mid: 'zhou'},
                {singer_name: 'Missing Artist', singer_mid: 'missing'}
              ]
            }
          }
        }
      }
      if (method === 'GetSingerSongList') {
        assert.notEqual(param.singerMid, 'missing')
        if (param.singerMid === 'zhou') return {req: {code: 1}}
        requests.push(['QQ', param.begin, param.num])
        const songList = Array.from({length: param.num}, (_, i) => ({songInfo: {name: `QQ Song ${param.begin + i + 1}`, singer: [{mid: 'jay'}]}}))
        return {req: {code: 0, data: {songList, totalNum: 250}}}
      }
      assert.equal(method, 'get_singer_detail_info')
      assert.equal(param.singermid, 'zhou')
      requests.push(['detail', param.sin, param.num])
      const songlist = Array.from({length: param.num}, (_, i) => ({name: `QQ Detail ${param.sin + i + 1}`, singer: [{mid: 'zhou'}]}))
      return {req: {code: 0, data: {songlist, total_song: 200}}}
    }
    if (url.pathname === '/api/artist/top') return {code: 200, artists: [{id: 6452, name: '周杰倫'}]}
    assert.equal(url.searchParams.get('id'), '6452')
    assert.equal(url.searchParams.get('order'), 'hot')
    const offset = Number(url.searchParams.get('offset'))
    requests.push([url.pathname, offset, Number(url.searchParams.get('limit'))])
    if (url.pathname === '/api/artist/songs') return {code: 200, songs: []}
    assert.equal(url.pathname, '/api/v2/artist/songs')
    return {code: 200, more: offset === 0, songs: Array.from({length: 100}, (_, i) => ({name: `NetEase Song ${offset + i + 1}`, artists: [{id: i === 0 ? 0 : 6452}]}))}
  }

  const db = await pool.connect()
  try {
    const stats = await expandCnTop200(db, {
      request,
      intervalMs: 0,
      importedSong: (title, popularity) => title && {title, norm: lexiconKey(title), popularity},
      warn: message => assert.fail(message)
    })
    assert.deepEqual(stats, {artists: 2, songs: 598, failures: 0})
  } finally {
    db.release()
  }
  assert.deepEqual(
    requests.filter(([source]) => source === 'QQ'),
    [
      ['QQ', 0, 100],
      ['QQ', 100, 100]
    ]
  )
  assert.deepEqual(
    requests.filter(([source]) => source === 'detail'),
    [
      ['detail', 0, 60],
      ['detail', 60, 60],
      ['detail', 120, 60],
      ['detail', 180, 20]
    ]
  )
  assert.deepEqual(
    requests.filter(([source]) => source.startsWith('/')),
    [
      ['/api/artist/songs', 0, 200],
      ['/api/v2/artist/songs', 0, 200],
      ['/api/v2/artist/songs', 100, 100]
    ]
  )
  const {rows} = await pool.query("SELECT norm FROM lexicon_songs WHERE norm IN ('qqsong200', 'qqdetail200', 'neteasesong200', 'neteasesong1', '晴天') ORDER BY norm COLLATE \"C\"")
  assert.deepEqual(
    rows.map(({norm}) => norm),
    ['neteasesong200', 'qqdetail200', 'qqsong200', '晴天']
  )
})
