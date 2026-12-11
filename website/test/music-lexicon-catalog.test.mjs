import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp, rename, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {gzipSync} from 'node:zlib'

const indexName = 'artist-songs.idx.json'
const dataName = 'artist-songs.dat'

async function makeCatalog(directory, version, songs = ['晴天', '七里香']) {
  const payload = {version, artist: '周杰伦', songs}
  const other = gzipSync(JSON.stringify({version, artist: 'Aimer', songs: ['残響散歌']}))
  const bytes = gzipSync(JSON.stringify(payload))
  const index = {
    schemaVersion: 1,
    version,
    artistCount: 2,
    songCount: songs.length + 1,
    aliases: {jaychou: '周杰伦', 周董: '周杰伦'},
    entries: {aimer: [0, other.length], 周杰伦: [other.length, bytes.length]}
  }
  for (const [file, contents] of [
    [dataName, Buffer.concat([other, bytes])],
    [indexName, JSON.stringify(index)]
  ]) {
    await writeFile(join(directory, file + '.new'), contents)
    await rename(join(directory, file + '.new'), join(directory, file))
  }
}

test('website recognizes titles from the static catalog and reloads published catalog indexes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bilimusic-catalog-'))
  t.after(() => rm(directory, {recursive: true, force: true}))
  const version = '2026.12.10.1'
  await makeCatalog(directory, version)
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const {port} = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  const processHandle = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: {...process.env, PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: '', MUSIC_LEXICON_DATA_DIR: directory},
    stdio: 'ignore'
  })
  t.after(() => processHandle.kill())
  const base = `http://127.0.0.1:${port}`
  const recognize = title => fetch(base + '/api/v1/lexicon/recognize', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({title})
  })

  let response
  for (let attempt = 0; attempt < 30 && !response; attempt++) {
    response = await recognize('周杰倫《晴天》').catch(() => undefined)
    if (!response) await delay(30)
  }
  assert.equal(response?.status, 200)
  assert.deepEqual(await response.json(), {
    version,
    match: {title: '晴天', artist: '周杰伦', confidence: 'high'},
    via: 'static-artist-collapse'
  })
  assert.equal((await fetch(base + '/api/v1/lexicon/artist-songs?artist=Aimer')).status, 404)
  for (const file of [dataName, indexName]) {
    assert.equal((await fetch(base + '/data/music-lexicon/' + file)).status, 404)
  }

  const nextVersion = '2026.12.10.2'
  await makeCatalog(directory, nextVersion, ['夜曲'])
  assert.deepEqual(await (await recognize('周杰倫《晴天》')).json(), {version: nextVersion, match: null, via: 'none'})
  response = await recognize('ＪＡＹ　ＣＨＯＵ《夜曲》')
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    version: nextVersion,
    match: {title: '夜曲', artist: '周杰伦', confidence: 'high'},
    via: 'static-artist-collapse'
  })
})
