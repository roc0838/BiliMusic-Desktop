import {open} from 'node:fs/promises'
import {join} from 'node:path'
import {catalogDirectory, createLexiconRateLimiter, createStaticCatalog, decompressCatalogRecord, foldLexiconText, lexiconJson, lexiconKey, readCatalogRange, resolveCatalogArtist} from './music-lexicon-catalog.mjs'

const BATCH_SIZE = 5000
const ARTIST_BATCH_SIZE = 100
const HOT_ENTRIES = 4000
// Expire results from an older version after an out-of-process CLI import.
const HOT_TTL = 5 * 60_000
const MAX_ARTISTS = 12
const MAX_BODY_BYTES = 2048
const catalogVersionSql = "SELECT value FROM lexicon_meta WHERE key = 'catalog_version'"

async function trigramSchema(db) {
  const {rows} = await db.query(`
    SELECT pg_catalog.quote_ident(n.nspname) AS schema
    FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_trgm'
  `)
  if (!rows.length) throw new Error('pg_trgm is unavailable')
  return rows[0].schema
}

export async function ensureLexiconSchema(pool) {
  await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm')
  const schema = await trigramSchema(pool)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lexicon_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS lexicon_artists (id SERIAL PRIMARY KEY, canonical TEXT NOT NULL UNIQUE, norm TEXT NOT NULL UNIQUE, popularity INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS idx_lexicon_artists_norm_trgm ON lexicon_artists USING gin (norm ${schema}.gin_trgm_ops);
    CREATE TABLE IF NOT EXISTS lexicon_artist_aliases (alias_norm TEXT PRIMARY KEY, artist_id INTEGER NOT NULL REFERENCES lexicon_artists(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS lexicon_songs (id SERIAL PRIMARY KEY, artist_id INTEGER NOT NULL REFERENCES lexicon_artists(id) ON DELETE CASCADE, title TEXT NOT NULL, norm TEXT NOT NULL, popularity INTEGER NOT NULL DEFAULT 0, UNIQUE (artist_id, norm));
    CREATE INDEX IF NOT EXISTS idx_lexicon_songs_artist ON lexicon_songs (artist_id);
    CREATE INDEX IF NOT EXISTS idx_lexicon_songs_norm ON lexicon_songs (norm);
    CREATE INDEX IF NOT EXISTS idx_lexicon_songs_norm_trgm ON lexicon_songs USING gin (norm ${schema}.gin_trgm_ops);
  `)
}

async function catalogVersion(db) {
  return (await db.query(catalogVersionSql)).rows[0]?.value
}

function currentOrNewer(current, incoming) {
  if (current === incoming) return true
  const parts = current?.split('.')
  if (!parts || parts.length < 3 || parts.length > 4 || !parts.every(part => /^\d+$/u.test(part))) return false
  const old = parts.map(Number)
  const next = incoming.split('.').map(Number)
  for (let i = 0; i < 4; i++) {
    const delta = (old[i] ?? 0) - (next[i] ?? 0)
    if (delta) return delta > 0
  }
  return true
}

export async function upsertLexiconArtists(db, artists) {
  const {rows} = await db.query(
    `
      INSERT INTO lexicon_artists (norm, canonical)
      SELECT * FROM unnest($1::text[], $2::text[])
      ON CONFLICT (norm) DO UPDATE SET canonical = EXCLUDED.canonical
      RETURNING norm, id
    `,
    [artists.map(artist => artist.norm), artists.map(artist => artist.name)]
  )
  return new Map(rows.map(({norm, id}) => [norm, id]))
}

export async function upsertLexiconSongs(db, songs) {
  await db.query(
    `
      INSERT INTO lexicon_songs (artist_id, norm, title, popularity)
      SELECT * FROM unnest($1::int[], $2::text[], $3::text[], $4::int[])
      ON CONFLICT (artist_id, norm) DO UPDATE SET
        popularity = GREATEST(lexicon_songs.popularity, EXCLUDED.popularity),
        title = EXCLUDED.title
      WHERE lexicon_songs.title IS DISTINCT FROM EXCLUDED.title
        OR lexicon_songs.popularity < EXCLUDED.popularity
    `,
    [songs.map(song => song.artistId), songs.map(song => song.norm), songs.map(song => song.title), songs.map(song => song.popularity)]
  )
}

export async function withLexiconWrite(db, write) {
  await db.query('BEGIN')
  try {
    await db.query("SET LOCAL statement_timeout = '30s'")
    await db.query('SELECT pg_advisory_xact_lock(1835102837, 1)')
    const result = await write()
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {})
    throw error
  }
}

async function readSeedArtist(file, index, norm, range) {
  const bytes = await readCatalogRange(file, range, index.dataSize)
  const {version, artist: name, songs: titles} = JSON.parse(await decompressCatalogRecord(bytes))
  if (version !== index.version || typeof name !== 'string' || !norm || lexiconKey(name) !== norm || !Array.isArray(titles) || !titles.length || titles.length > 500) {
    throw new Error('Invalid artist song catalog record')
  }
  const seen = new Set()
  const songs = titles.map((title, rank) => {
    const songNorm = typeof title === 'string' && !/\p{Cc}/u.test(title) && lexiconKey(title)
    if (!songNorm || seen.has(songNorm)) throw new Error('Invalid or duplicate artist song catalog title')
    seen.add(songNorm)
    // The published data contains a ranked list per artist, with no play counts.
    return {title, norm: songNorm, popularity: Math.floor(150 / (rank + 1))}
  })
  return {norm, name, songs}
}

async function importRecords(db, file, index) {
  const artistIds = new Map()
  let songs = []
  let songCount = 0

  const entries = Object.entries(index.entries)
  for (let start = 0; start < entries.length; start += ARTIST_BATCH_SIZE) {
    const artists = await Promise.all(entries.slice(start, start + ARTIST_BATCH_SIZE).map(([norm, range]) => readSeedArtist(file, index, norm, range)))
    const ids = await upsertLexiconArtists(db, artists)
    for (const artist of artists) {
      const artistId = ids.get(artist.norm)
      artistIds.set(artist.norm, artistId)
      songCount += artist.songs.length
      for (const song of artist.songs) {
        songs.push({...song, artistId})
        if (songs.length === BATCH_SIZE) {
          await upsertLexiconSongs(db, songs)
          songs = []
        }
      }
    }
  }
  if (songs.length) await upsertLexiconSongs(db, songs)
  if (artistIds.size !== index.artistCount || songCount !== index.songCount) throw new Error('Artist song catalog count mismatch')

  const aliases = Object.entries(index.aliases)
  for (let start = 0; start < aliases.length; start += BATCH_SIZE) {
    const batch = aliases.slice(start, start + BATCH_SIZE)
    if (batch.some(([alias, norm]) => !alias || !artistIds.has(norm) || artistIds.has(alias))) {
      throw new Error('Invalid artist song catalog alias')
    }
    await db.query(
      `
      INSERT INTO lexicon_artist_aliases (alias_norm, artist_id)
      SELECT * FROM unnest($1::text[], $2::int[])
      ON CONFLICT (alias_norm) DO UPDATE SET artist_id = EXCLUDED.artist_id
      WHERE lexicon_artist_aliases.artist_id <> EXCLUDED.artist_id
    `,
      [batch.map(([alias]) => alias), batch.map(([, norm]) => artistIds.get(norm))]
    )
  }
}

export async function syncLexiconCatalogToPg(pool, dataDir = catalogDirectory) {
  const index = await createStaticCatalog(dataDir).loadIndex()
  const existing = await catalogVersion(pool).catch(error => {
    if (error.code !== '42P01') throw error
  })
  if (currentOrNewer(existing, index.version)) return {version: existing, imported: false}

  const db = await pool.connect()
  try {
    return await withLexiconWrite(db, async () => {
      await ensureLexiconSchema(db)
      const current = await catalogVersion(db)
      if (currentOrNewer(current, index.version)) return {version: current, imported: false}

      const file = await open(join(dataDir, 'artist-songs.dat'), 'r')
      try {
        if ((await file.stat()).size !== index.dataSize) throw new Error('Artist song catalog size mismatch')
        await importRecords(db, file, index)
      } finally {
        await file.close()
      }
      await db.query(
        `
      INSERT INTO lexicon_meta (key, value) VALUES ('catalog_version', $1)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
      `,
        [index.version]
      )
      await db.query('ANALYZE lexicon_artists; ANALYZE lexicon_artist_aliases; ANALYZE lexicon_songs')
      return {version: index.version, imported: true}
    })
  } finally {
    db.release()
  }
}

const word = /[\p{L}\p{N}]/u
const latinWord = /[\p{Script=Latin}\p{N}]/u
const asciiLetterOrDigit = /^[a-z0-9]$/u
const shortCjk = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]{2}$/u
const stopwords = new Set('我们 真的 喜欢 音乐 世界 故事 回忆 时间 经典 神曲 现场 完整 原版 新歌 翻唱 歌单 合集 一首 一起 今天 青春 快乐 未来 梦想 热爱 原声 演唱 试听 听见 永远'.split(' '))
// The catalog's name translation does not include every character used in these labels.
const trapWords = '歌单 歌單 合集 合辑 合輯 串烧 串燒 联唱 聯唱 连唱 組曲 组曲 盘点 盤點 排行 连播 猜歌 新专辑 新专輯 預告 预告 采访 採訪 採访 花絮 幕后'.split(' ')
const trapCount = /top\s*\d|\d\s*首|[一1]\s*小[时時]/u
const trapEnglish = /\b(?:trailer|vlog|medley|compilation)\b/u
const mediaMarker = '[动動][画畫]|[电電]影|[电電][视視][剧劇]|[游遊][戏戲]'
const trackMarker = '主[题題]曲|片尾曲|片[头頭]曲|插曲|\\b(?:ost|op|ed)(?:\\s*\\d+)?\\b'
const workMarker = `${mediaMarker}|${trackMarker}`
const workBefore = new RegExp(`(?:${workMarker})[\\s:]*$`, 'u')
const workAfter = new RegExp(`^[\\s:]*(?:${workMarker})`, 'u')
const nextWork = new RegExp(`^[\\s:]*(?:${mediaMarker})[\\s:]*[《「『]`, 'u')
const betweenWorkAndSong = new RegExp(`^[\\s:]*(?:${trackMarker})[\\s:]*$`, 'u')
const workMarkerPattern = new RegExp(workMarker, 'gu')
const quotePattern = /《([^《》]+)》|「([^「」]+)」|『([^『』]+)』/gu
const overlaps = (a, b) => a.start < b.end && b.start < a.end
const edition = /\(\s*(?:live|cover|remix|现场|現場|翻唱|伴奏)(?:\b|版)[^()]*\)\s*$/u

function cleanTitle(folded) {
  const quotes = []
  let previousWorkEnd = -1
  const cleaned = folded.replace(/\([^()]*\)/gu, label => (/^\(\s*[《「『]/u.test(label) && /[》」』]/u.test(label) ? ' ' : label)).replace(/【[^【】]*】/gu, label => (/^【\s*(?:\d+[kp]|hi[- ]?res|官方|高清|无损|live|mv)/u.test(label) ? ' ' : label))
  const text = cleaned.replace(quotePattern, (whole, book, corner, doubleCorner, start) => {
    const end = start + whole.length
    const afterQuote = cleaned.slice(end)
    const previousWorkLabel = previousWorkEnd >= 0 && betweenWorkAndSong.test(cleaned.slice(previousWorkEnd, start))
    const prefix = !previousWorkLabel && workBefore.test(cleaned.slice(0, start))
    const suffix = workAfter.test(afterQuote) && !nextWork.test(afterQuote)
    if (prefix || suffix) {
      previousWorkEnd = end
      return ' '.repeat(whole.length)
    }
    const norm = lexiconKey((book ?? corner ?? doubleCorner).replace(edition, ''))
    if (norm) quotes.push({norm, start, end})
    return whole
  })
  const fuzzy = quotes[0]?.norm ?? lexiconKey(text.replace(workMarkerPattern, ' '))
  return {text, quotes, fuzzy, segments: keyedSegments(text)}
}

// Track source positions while dropping soft punctuation from catalog keys.
function keyedSegments(text) {
  const segments = []
  let previousEnd = 0
  let segment
  for (const run of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!segment || /[^ '’·・&.-]/u.test(text.slice(previousEnd, run.index))) {
      segment = {norm: '', letters: []}
      segments.push(segment)
    }
    segment.norm += run[0]
    let offset = run.index
    for (const letter of run[0]) {
      segment.letters.push(offset)
      offset += letter.length
    }
    previousEnd = offset
  }
  return segments
}

function spanAt(text, segment, start, end) {
  const last = segment.letters[end - 1]
  return {start: segment.letters[start], end: last + (text.codePointAt(last) > 0xffff ? 2 : 1)}
}

function before(text, position) {
  const last = text.charCodeAt(position - 1)
  return text.slice(position - (last >= 0xdc00 && last <= 0xdfff ? 2 : 1), position)
}

function after(text, position) {
  const code = text.codePointAt(position)
  return code === undefined ? '' : String.fromCodePoint(code)
}

function* candidateSpans(text, segment) {
  const letters = [...segment.norm]
  for (let start = 0; start < letters.length; start++) {
    const left = before(text, segment.letters[start])
    if (latinWord.test(letters[start]) && latinWord.test(left)) continue
    let norm = ''
    for (let end = start; end < Math.min(start + 32, letters.length); end++) {
      norm += letters[end]
      const span = spanAt(text, segment, start, end + 1)
      const right = after(text, span.end)
      if (latinWord.test(letters[end]) && latinWord.test(right)) continue
      const edges = Number(!word.test(left)) + Number(!word.test(right))
      if (start === end && edges < 2) continue
      yield {norm, span, weight: edges * 200 + (end - start + 1) * 3}
    }
  }
}

function artistCandidates({text, quotes, segments}) {
  const candidates = new Map()
  for (const segment of segments) {
    for (const {norm, span, weight} of candidateSpans(text, segment)) {
      if (quotes.some(quote => overlaps(quote, span))) continue
      const distance = Math.min(span.start, text.length - span.end, ...quotes.map(quote => Math.min(Math.abs(span.end - quote.start), Math.abs(span.start - quote.end))))
      const priority = weight - distance
      const candidate = candidates.get(norm) ?? {norm, priority, spans: []}
      candidate.priority = Math.max(candidate.priority, priority)
      candidate.spans.push(span)
      candidates.set(norm, candidate)
    }
  }
  return new Map(
    [...candidates.values()]
      .sort((a, b) => b.priority - a.priority)
      .slice(0, 250)
      .map(candidate => [candidate.norm, candidate.spans])
  )
}

function* songSpans({text, segments}, norm) {
  const length = [...norm].length
  for (const segment of segments) {
    for (let offset = segment.norm.indexOf(norm); offset !== -1; offset = segment.norm.indexOf(norm, offset + 1)) {
      const start = [...segment.norm.slice(0, offset)].length
      const span = spanAt(text, segment, start, start + length)
      if ((latinWord.test(norm[0]) && latinWord.test(before(text, span.start))) || (latinWord.test(norm.at(-1)) && latinWord.test(after(text, span.end)))) continue
      yield span
    }
  }
}

function pairScore(context, norm, song, artist) {
  if (overlaps(song, artist)) return
  const {text, quotes} = context
  const length = [...norm].length
  const gap = song.end <= artist.start ? text.slice(song.end, artist.start) : text.slice(artist.end, song.start)
  if (quotes.some(quote => quote.norm === norm && overlaps(quote, song))) return 1000 + length - gap.trim().length
  if (quotes.length) return
  const previous = before(text, song.start)
  const next = after(text, song.end)
  const allowScriptBoundary = length === 2 && !stopwords.has(norm) && shortCjk.test(norm)
  const left = song.start === artist.end || !word.test(previous) || (allowScriptBoundary && asciiLetterOrDigit.test(previous))
  const right = song.end === artist.start || !word.test(next) || (allowScriptBoundary && asciiLetterOrDigit.test(next))
  if (!(left || right) || (length <= 2 && !(left && right))) return
  if (stopwords.has(norm) && !/^[\s:|/·,–—-]+$/u.test(gap)) return
  return length * 4 - Math.min(gap.trim().length, 30)
}

function scoreSong(context, row, artistSpans) {
  let best = -Infinity
  if (!row.norm) return best
  for (const song of songSpans(context, row.norm)) {
    for (const artist of artistSpans) {
      best = Math.max(best, pairScore(context, row.norm, song, artist) ?? -Infinity)
    }
  }
  return best
}

function collapseArtists(context, candidates, rows) {
  let best
  let bestScore = -Infinity
  for (const row of rows) {
    const score = scoreSong(context, row, candidates.get(row.credit))
    if (score > bestScore || (score === bestScore && best && row.popularity > best.popularity)) {
      best = row
      bestScore = score
    }
  }
  return best
}

const matchResult = (version, row, confidence, via) => ({
  version,
  match: row ? {title: row.title, artist: row.artist, confidence} : null,
  via
})

async function findArtistSongs(pool, context, candidates) {
  if (!candidates.size) return
  const {rows} = await pool.query(
    `
      WITH credits AS (
        SELECT a.id, a.norm AS credit, a.popularity FROM lexicon_artists a WHERE a.norm = ANY($1)
        UNION ALL
        SELECT a.id, x.alias_norm, a.popularity FROM lexicon_artist_aliases x
        JOIN lexicon_artists a ON a.id = x.artist_id WHERE x.alias_norm = ANY($1)
      ), selected AS (
        SELECT id, array_agg(credit) AS credits FROM credits GROUP BY id
        ORDER BY min(array_position($1, credit)), max(popularity) DESC, id LIMIT ${MAX_ARTISTS}
      )
      SELECT a.canonical AS artist, c.credits, s.title, s.norm, s.popularity, m.value AS version
      FROM selected c JOIN lexicon_artists a ON a.id = c.id
      LEFT JOIN lexicon_songs s ON s.artist_id = c.id AND strpos($2, s.norm) > 0
      CROSS JOIN (${catalogVersionSql}) m
  `,
    [[...candidates.keys()], context.segments.map(segment => segment.norm).join(' ')]
  )
  if (!rows.length) return
  const best = collapseArtists(
    context,
    candidates,
    rows.flatMap(({credits, ...row}) => credits.map(credit => ({...row, credit})))
  )
  return matchResult(rows[0].version, best, 'high', best ? 'pg-artist-collapse' : 'none')
}

async function findExactQuote(pool, {quotes}) {
  if (!quotes.length) return
  const {rows} = await pool.query(
    `
      SELECT s.title, s.norm, s.popularity, a.canonical AS artist, m.value AS version
      FROM lexicon_songs s JOIN lexicon_artists a ON a.id = s.artist_id
      CROSS JOIN (${catalogVersionSql}) m
      WHERE s.norm = ANY($1) ORDER BY s.popularity DESC, s.id LIMIT 2
  `,
    [quotes.map(quote => quote.norm)]
  )
  const [first, second] = rows
  if (!first) return
  const best = !second || (first.popularity > second.popularity && first.popularity >= 2 * second.popularity) ? first : null
  return matchResult(first.version, best, 'medium', best ? 'pg-song-exact' : 'none')
}

async function findSimilarSong(pool, context, schema) {
  if ([...context.fuzzy].length < 4) return
  const {rows} = await pool.query(
    `
      SELECT s.title, s.norm, a.canonical AS artist, m.value AS version,
        ${schema}.word_similarity(s.norm, $1) AS similarity
      FROM lexicon_songs s JOIN lexicon_artists a ON a.id = s.artist_id
      CROSS JOIN (${catalogVersionSql}) m
      WHERE length(s.norm) >= 4 AND s.norm OPERATOR(${schema}.%) $1 AND ${schema}.word_similarity(s.norm, $1) >= 0.78
      ORDER BY similarity DESC, s.popularity DESC, s.id LIMIT 5
  `,
    [context.fuzzy]
  )
  const [first, second] = rows
  // A second near-tie can name another song or a different performer.
  if (!first || (second && first.similarity - second.similarity < 0.08)) return
  const clean = Array.from(songSpans(context, first.norm)).some(({start, end}) => !word.test(before(context.text, start)) && !word.test(after(context.text, end)))
  if (clean || first.similarity >= 0.92) return matchResult(first.version, first, 'medium', 'pg-trgm')
}

async function recognizeInPg(pool, {version, schema}, context, candidates) {
  return (await findArtistSongs(pool, context, candidates)) ?? (await findExactQuote(pool, context)) ?? (await findSimilarSong(pool, context, schema)) ?? matchResult(version, null, null, 'none')
}

async function recognizeInStaticCatalog(catalog, index, context, candidates) {
  const credits = new Map()
  for (const credit of candidates.keys()) {
    const artist = resolveCatalogArtist(index, credit)
    if (!artist) continue
    const aliases = credits.get(artist)
    if (aliases) aliases.push(credit)
    else if (credits.size < MAX_ARTISTS) credits.set(artist, [credit])
  }
  const rows = []
  for (const [norm, aliases] of credits) {
    const {artist, songs, version} = JSON.parse(await decompressCatalogRecord(await catalog.readRecord(index, norm)))
    if (version !== index.version) throw new Error('Artist song catalog changed during lookup')
    rows.push(
      ...songs.flatMap((title, rank) => {
        const norm = lexiconKey(title)
        const popularity = Math.floor(150 / (rank + 1))
        return aliases.map(credit => ({artist, title, norm, credit, popularity}))
      })
    )
  }
  const best = collapseArtists(context, candidates, rows)
  return matchResult(index.version, best, 'high', best ? 'static-artist-collapse' : 'none')
}

async function readTitle(req) {
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) return {status: 413, error: '识别请求过大'}
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return {status: 415, error: '请提交 JSON 格式'}
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return {status: 413, error: '识别请求过大'}
    chunks.push(chunk)
  }
  try {
    const {title} = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks, size)))
    if (typeof title === 'string' && title.trim() && [...title].length <= 256 && !/[\p{Cc}\p{Cs}]/u.test(title)) {
      return {title}
    }
  } catch {
    // Invalid input uses the same response as a malformed title field.
  }
  return {status: 400, error: '无效的歌曲标题'}
}

export function createLexiconBackend({pool, directory = catalogDirectory, clientAddress = req => req.socket.remoteAddress, requestsPerMinute = 180, onDatabaseError = () => {}} = {}) {
  const catalog = createStaticCatalog(directory)
  const hot = new Map()
  const admitRequest = createLexiconRateLimiter(requestsPerMinute)
  let ready
  let syncing

  function getHot(key) {
    const hit = hot.get(key)
    if (!hit) return
    hot.delete(key)
    if (hit.expires <= Date.now()) return
    hot.set(key, hit)
    return hit.value
  }

  function putHot(key, value) {
    hot.delete(key)
    if (hot.size >= HOT_ENTRIES) hot.delete(hot.keys().next().value)
    hot.set(key, {value, expires: Date.now() + HOT_TTL})
    return value
  }

  function startSync() {
    if (pool && !syncing && !ready) {
      syncing = syncLexiconCatalogToPg(pool, directory)
        .then(async ({version}) => {
          const schema = await trigramSchema(pool)
          hot.clear()
          ready = {version, schema}
          return version
        })
        .catch(onDatabaseError)
        .finally(() => {
          syncing = undefined
        })
    }
    return syncing
  }

  async function recognize(title) {
    const folded = foldLexiconText(title)
    const key = `recognize:${folded}`
    if (ready) {
      const cached = getHot(key)
      if (cached) return cached
    }
    const filtered = trapWords.some(word => folded.includes(word)) || trapCount.test(folded) || trapEnglish.test(folded)
    const context = filtered ? null : cleanTitle(folded)
    const blocked = filtered || context.quotes.length > 1
    if (blocked && ready) return putHot(key, matchResult(ready.version, null, null, 'filtered'))
    const candidates = blocked ? null : artistCandidates(context)
    if (ready) {
      try {
        return putHot(key, await recognizeInPg(pool, ready, context, candidates))
      } catch (error) {
        onDatabaseError(error)
      }
    }
    const index = await catalog.loadIndex().catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!index || blocked) return matchResult(index?.version ?? ready?.version ?? '0.0.0', null, null, blocked ? 'filtered' : 'none')
    const staticKey = `static:${index.version}:${folded}`
    return getHot(staticKey) ?? putHot(staticKey, await recognizeInStaticCatalog(catalog, index, context, candidates))
  }

  async function handleRecognize(req, res) {
    const reject = (status, error, headers) => {
      if (!req.complete) res.setHeader('Connection', 'close')
      return lexiconJson(res, status, {error}, headers)
    }
    if (req.method !== 'POST') return reject(405, '不支持此操作。', {Allow: 'POST'})
    if (!admitRequest(clientAddress(req))) return reject(429, '请求过多，请稍后重试。', {'Retry-After': '60'})
    const {title, status, error} = await readTitle(req)
    if (status) return reject(status, error)
    return lexiconJson(res, 200, await recognize(title))
  }

  return {startSync, handleRecognize}
}
