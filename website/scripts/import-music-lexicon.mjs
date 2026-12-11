import {createReadStream} from 'node:fs'
import {posix} from 'node:path'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {parseArgs} from 'node:util'
import * as zlib from 'node:zlib'
import {parse} from 'csv-parse'
import pg from 'pg'
import tar from 'tar-stream'
import {lexiconKey} from '../music-lexicon-catalog.mjs'
import {ensureLexiconSchema, syncLexiconCatalogToPg, upsertLexiconArtists, upsertLexiconSongs, withLexiconWrite} from '../music-lexicon-pg.mjs'
import {expandCnTop200} from './music-lexicon-cn.mjs'

const csvName = 'canonical_musicbrainz_data.csv'
const csvColumns = ['artist_credit_name', 'recording_name', 'score']
const unknownArtist = /^(?:variousartists?|unknown(?:artist)?|anonymous|norecordingartist|artistunknown|群星|未知(?:歌手)?)$/u
const placeholderTitle = /^(?:unknown(?:title)?|blanktrack|(?:track|audio)\d+)$/u

function cleanName(value) {
  if (typeof value !== 'string') return ''
  const name = value.normalize('NFKC').replace(/\s+/gu, ' ').trim()
  return name.length <= 256 && !/[\p{Cc}\p{Cs}\uFFFD]/u.test(name) ? name : ''
}

function importedSong(value, popularity) {
  const title = cleanName(value)
  const norm = lexiconKey(title)
  if (!norm || placeholderTitle.test(norm)) return
  return {title, norm, popularity}
}

async function* inspectStream(source, size, read) {
  const iterator = source[Symbol.asyncIterator]()
  const chunks = []
  let bytes = 0
  try {
    while (bytes < size) {
      const {value, done} = await iterator.next()
      if (done) break
      chunks.push(value)
      bytes += value.length
    }
    async function* replay() {
      yield* chunks
      for (;;) {
        const {value, done} = await iterator.next()
        if (done) return
        yield value
      }
    }
    yield* read(Buffer.concat(chunks, bytes).subarray(0, size), Readable.from(replay()))
  } finally {
    await iterator.return?.()
  }
}

async function* decompress(prefix, source) {
  if (prefix[0] === 0x1f && prefix[1] === 0x8b) {
    yield* source.compose(zlib.createGunzip())
  } else if (prefix.length === 4 && prefix.readUInt32LE() === 0xfd2fb528) {
    if (!zlib.createZstdDecompress) throw new Error('Zstandard input requires Node.js 22.15 or newer; pipe the decompressed CSV into stdin on older Node.js')
    yield* source.compose(zlib.createZstdDecompress())
  } else {
    yield* source
  }
}

async function* extractCsv(prefix, source) {
  if (prefix.toString('ascii', 257, 262) !== 'ustar') {
    yield* source
    return
  }
  const extractor = tar.extract()
  const extraction = pipeline(source, extractor)
  // Observe errors here too, including a truncated archive before its first file.
  extraction.catch(() => {})
  let found = false
  try {
    for await (const entry of extractor) {
      if (!found && entry.header.type === 'file' && posix.basename(entry.header.name) === csvName) {
        found = true
        yield* entry
      } else {
        entry.resume()
      }
    }
    await extraction
    if (!found) throw new Error(`Archive does not contain ${csvName}`)
  } finally {
    extractor.destroy()
    await extraction.catch(() => {})
  }
}

async function importMusicBrainz(db, path, maxSongs, batchSize) {
  await db.query('CREATE TEMP TABLE lexicon_import_seen (artist_id INTEGER, norm TEXT, PRIMARY KEY (artist_id, norm))')
  const abort = new AbortController()
  const source = path === '-' ? process.stdin : createReadStream(path)
  let songs = new Map()
  let total = 0
  let hasHeader = false

  async function writeBatch() {
    const batch = [...songs.values()]
    const artists = new Map(batch.map(song => [song.artistNorm, {norm: song.artistNorm, name: song.artist}]))
    total += await withLexiconWrite(db, async () => {
      const ids = await upsertLexiconArtists(db, [...artists.values()])
      const indexed = batch.map(song => ({...song, artistId: ids.get(song.artistNorm)}))
      const {rowCount} = await db.query(
        `
        INSERT INTO pg_temp.lexicon_import_seen (artist_id, norm)
        SELECT * FROM unnest($1::int[], $2::text[]) ON CONFLICT DO NOTHING
        `,
        [indexed.map(song => song.artistId), indexed.map(song => song.norm)]
      )
      await upsertLexiconSongs(db, indexed)
      return rowCount
    })
    songs = new Map()
  }

  const parser = parse({
    bom: true,
    skip_empty_lines: true,
    max_record_size: 256 * 1024,
    columns(header) {
      if (csvColumns.some(name => !header.includes(name))) throw new Error(`CSV requires ${csvColumns.join(', ')}`)
      hasHeader = true
      return header.map(name => (csvColumns.includes(name) ? name : false))
    }
  })
  try {
    await pipeline(
      source,
      input => inspectStream(input, 4, decompress),
      input => inspectStream(input, 512, extractCsv),
      parser,
      async records => {
        for await (const row of records) {
          const artist = cleanName(row.artist_credit_name)
          const artistNorm = lexiconKey(artist)
          const score = Number(row.score)
          const song = importedSong(row.recording_name, Math.min(Math.max(0, score), 2_147_483_647))
          if (!/\p{L}/u.test(artistNorm) || unknownArtist.test(artistNorm) || !song || !/^-?\d+$/u.test(row.score) || !Number.isSafeInteger(score)) continue
          const key = `${artistNorm}:${song.norm}`
          if ((songs.get(key)?.popularity ?? -1) <= song.popularity) songs.set(key, {...song, artist, artistNorm})
          if (songs.size >= Math.min(batchSize, maxSongs - total)) await writeBatch()
          if (total === maxSongs) {
            abort.abort()
            return
          }
        }
        if (!hasHeader) throw new Error('MusicBrainz CSV is empty')
        if (songs.size) await writeBatch()
      },
      {signal: abort.signal}
    )
  } catch (error) {
    if (!abort.signal.aborted || error.name !== 'AbortError') throw error
  }
  return total
}

function positiveInteger(value, name) {
  const number = Number(value)
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < 1) throw new Error(`${name} requires a positive integer`)
  return number
}

async function main() {
  const {values, positionals} = parseArgs({
    allowPositionals: true,
    options: {
      'musicbrainz-csv': {type: 'string'},
      'expand-cn-top200': {type: 'boolean'},
      'max-songs': {type: 'string'},
      'batch-size': {type: 'string'},
      help: {type: 'boolean', short: 'h'}
    }
  })
  if (values.help) {
    console.log(`Usage:
  node website/scripts/import-music-lexicon.mjs [seed-directory]
  node website/scripts/import-music-lexicon.mjs --musicbrainz-csv <path|-> [--max-songs 1000000] [--batch-size 5000]
  node website/scripts/import-music-lexicon.mjs --expand-cn-top200

Set DATABASE_URL to the target PostgreSQL database.`)
    return
  }
  const csv = values['musicbrainz-csv']
  const expand = values['expand-cn-top200']
  if (positionals.length > 1 || (positionals.length && (csv !== undefined || expand)) || (csv !== undefined && (!csv || expand))) {
    throw new Error('Choose one import mode. Use --help for usage')
  }
  if (csv === undefined && (values['max-songs'] !== undefined || values['batch-size'] !== undefined)) {
    throw new Error('--max-songs and --batch-size require --musicbrainz-csv')
  }
  const maxSongs = positiveInteger(values['max-songs'] ?? '1000000', '--max-songs')
  const batchSize = positiveInteger(values['batch-size'] ?? '5000', '--batch-size')
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL before importing the music lexicon')

  const pool = new pg.Pool({connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000})
  try {
    if (csv === undefined && !expand) {
      const {version, imported} = await syncLexiconCatalogToPg(pool, positionals[0])
      console.log(`Music lexicon ${version} ${imported ? 'imported' : 'already current'}.`)
      return
    }
    const db = await pool.connect()
    try {
      await withLexiconWrite(db, () => ensureLexiconSchema(db))
      if (csv !== undefined) {
        const count = await importMusicBrainz(db, csv, maxSongs, batchSize)
        console.log(`MusicBrainz import upserted ${count} distinct tracks.`)
      } else {
        const {artists, songs, failures} = await expandCnTop200(db, {importedSong})
        console.log(`QQ Music and NetEase upserted ${songs} tracks across ${artists} artists (${failures} failed requests).`)
        if (failures) process.exitCode = 1
      }
    } finally {
      db.release()
    }
    await pool.query('ANALYZE lexicon_artists; ANALYZE lexicon_songs')
  } finally {
    await pool.end()
  }
}

main().catch(error => {
  const code = error.code ? error.code + ': ' : ''
  console.error(`Music lexicon import failed (${code}${error.message}).`)
  process.exitCode = 1
})
