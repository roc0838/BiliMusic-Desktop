import {setTimeout as delay} from 'node:timers/promises'
import {lexiconKey} from '../music-lexicon-catalog.mjs'
import {upsertLexiconSongs, withLexiconWrite} from '../music-lexicon-pg.mjs'

const QQ = 'https://y.qq.com/'
const NETEASE = 'https://music.163.com/'
const TOP_SONGS = 200
const SONG_BATCH_SIZE = 5000
const REQUEST_INTERVAL_MS = 200
const REQUEST_TIMEOUT_MS = 15_000

function providerRequests(fetchJson, intervalMs) {
  let next = 0
  return async (url, referer) => {
    const start = Math.max(Date.now(), next)
    next = start + intervalMs
    if (start > Date.now()) await delay(start - Date.now())
    return fetchJson(url, referer)
  }
}

async function fetchJson(url, referer) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {accept: 'application/json', referer, 'user-agent': 'Mozilla/5.0 (compatible; BiliMusic Lexicon/1)'}
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`HTTP ${response.status}`)
  }
  return response.json()
}

function qqApi(request) {
  return async (module, method, param) => {
    const url = new URL('https://u.y.qq.com/cgi-bin/musicu.fcg')
    url.searchParams.set('data', JSON.stringify({req: {module, method, param}}))
    const {req} = await request(url, QQ)
    if (req?.code !== 0 || !req.data) throw new Error(`${method} returned code ${req?.code ?? 'unknown'}`)
    return req.data
  }
}

async function qqArtists(qq, area, page) {
  const {singerlist} = await qq('Music.SingerListServer', 'get_singer_list', {
    area,
    sex: -100,
    genre: -100,
    index: -100,
    sin: (page - 1) * 80,
    cur_page: page
  })
  return singerlist.map(({singer_name: name, singer_mid: id}) => ({name, id}))
}

async function qqSongPages(qq, id, detail) {
  const tracks = []
  const pageSize = detail ? 60 : 100
  for (let begin = 0; begin < TOP_SONGS;) {
    const num = Math.min(TOP_SONGS - begin, pageSize)
    let songs
    let total
    if (detail) {
      // QQ's web singer detail RPC uses the get_singer_detail_info method name.
      const {songlist, total_song} = await qq('music.web_singer_info_svr', 'get_singer_detail_info', {singermid: id, sort: 5, sin: begin, num})
      songs = songlist
      total = total_song
    } else {
      const {songList, totalNum} = await qq('musichall.song_list_server', 'GetSingerSongList', {singerMid: id, begin, num, order: 1})
      songs = songList?.map(row => row.songInfo)
      total = totalNum
    }
    if (!Array.isArray(songs) || (!songs.length && (begin < total || !begin))) throw new Error('missing QQ artist songs')
    tracks.push(...songs.slice(0, num))
    if (!songs.length || (Number.isFinite(total) ? tracks.length >= total : songs.length < num)) break
    begin = tracks.length
  }
  return tracks.map(song => (song?.singer?.some(credit => credit.mid === id) ? song.name : undefined))
}

async function qqSongs(qq, id) {
  try {
    return await qqSongPages(qq, id, false)
  } catch {
    return qqSongPages(qq, id, true)
  }
}

function neteaseApi(request) {
  return async (path, params) => {
    const url = new URL(path, NETEASE)
    url.search = new URLSearchParams(params)
    const data = await request(url, NETEASE)
    if (data.code !== 200) throw new Error(`NetEase returned code ${data.code ?? 'unknown'}`)
    return data
  }
}

async function neteaseArtists(netease) {
  const {artists} = await netease('/api/artist/top', {limit: 100, offset: 0})
  return artists.map(({id, name, alias, trans}) => ({id, name, aliases: [...(alias ?? []), trans]}))
}

async function neteaseSongPages(netease, path, id) {
  const tracks = []
  while (tracks.length < TOP_SONGS) {
    const {songs, more} = await netease(path, {id, order: 'hot', limit: TOP_SONGS - tracks.length, offset: tracks.length})
    if (!Array.isArray(songs) || (!songs.length && more)) throw new Error('missing NetEase artist songs')
    tracks.push(...songs.slice(0, TOP_SONGS - tracks.length))
    if (!more) break
  }
  return tracks
}

async function neteaseSongs(netease, id) {
  let tracks
  try {
    tracks = await neteaseSongPages(netease, '/api/artist/songs', id)
  } catch {
    // Some deployments expose only the v2 route.
  }
  if (!tracks?.length) tracks = await neteaseSongPages(netease, '/api/v2/artist/songs', id)
  return tracks.map(song => {
    const credits = song?.artists ?? song?.ar
    return credits?.some(credit => String(credit.id) === String(id)) ? song.name : undefined
  })
}

function directoryCredit({name, aliases = []}) {
  if (typeof name !== 'string') return []
  const normalized = name.normalize('NFKC')
  const start = normalized.lastIndexOf('(')
  const spellings = [name]
  if (start > 0 && normalized.endsWith(')')) spellings.push(normalized.slice(0, start), normalized.slice(start + 1, -1))
  spellings.push(...aliases)
  return spellings
    .filter(value => typeof value === 'string')
    .map(lexiconKey)
    .filter(Boolean)
}

async function catalogHeadArtists(db, directories) {
  const directoriesWithKeys = directories.map(rows => rows.map(row => ({...row, keys: directoryCredit(row)})))
  const keys = [...new Set(directoriesWithKeys.flatMap(rows => rows.flatMap(row => row.keys)))]
  const {rows} = await db.query(
    `
    SELECT * FROM (
      SELECT norm, id, 0 AS priority FROM lexicon_artists WHERE norm = ANY($1)
      UNION ALL
      SELECT alias_norm AS norm, artist_id AS id, 1 AS priority FROM lexicon_artist_aliases WHERE alias_norm = ANY($1)
    ) credits ORDER BY priority DESC
    `,
    [keys]
  )
  const ids = new Map(rows.map(({norm, id}) => [norm, id]))
  const selected = new Map()
  for (const [provider, directory] of directoriesWithKeys.entries()) {
    const used = new Set()
    for (const {id, keys} of directory) {
      const artistId = keys.map(key => ids.get(key)).find(Boolean)
      if (!id || !artistId || used.has(artistId)) continue
      used.add(artistId)
      const credits = selected.get(artistId) ?? []
      credits.push({provider, id})
      selected.set(artistId, credits)
    }
  }
  return selected
}

export async function expandCnTop200(db, {importedSong, request = fetchJson, intervalMs = REQUEST_INTERVAL_MS, warn = console.warn}) {
  const qq = qqApi(providerRequests(request, intervalMs))
  const netease = neteaseApi(providerRequests(request, intervalMs))
  let failures = 0
  async function fetchSource(label, fetchRows) {
    try {
      return await fetchRows()
    } catch (error) {
      failures++
      warn(`${label}: ${error.message}`)
      return []
    }
  }
  // QQ's area 2 is its ranked Chinese-language singer directory.
  const [qqFirst, qqSecond, ne] = await Promise.all([fetchSource('QQ artist directory (page 1)', () => qqArtists(qq, 2, 1)), fetchSource('QQ artist directory (page 2)', () => qqArtists(qq, 2, 2)), fetchSource('NetEase artist directory', () => neteaseArtists(netease))])
  const selected = await catalogHeadArtists(db, [qqFirst.concat(qqSecond), ne])
  const work = [...selected]
  const sources = [id => qqSongs(qq, id), id => neteaseSongs(netease, id)]
  let artists = 0
  let songs = 0
  let batch = []
  async function flush() {
    await withLexiconWrite(db, () => upsertLexiconSongs(db, batch))
    songs += batch.length
    batch = []
  }
  for (let start = 0; start < work.length; start += 4) {
    const result = await Promise.all(
      work.slice(start, start + 4).map(async ([artistId, credits]) => {
        const lists = await Promise.all(credits.map(({provider, id}) => fetchSource(`${provider === 0 ? 'QQ Music' : 'NetEase'} artist ${id}`, () => sources[provider](id))))
        const unique = new Map()
        for (const titles of lists) {
          for (const [rank, title] of titles.entries()) {
            const song = importedSong(title, Math.max(1, Math.floor(150 / (rank + 1))))
            if (song && (unique.get(song.norm)?.popularity ?? 0) < song.popularity) unique.set(song.norm, {...song, artistId})
          }
        }
        return [...unique.values()]
      })
    )
    for (const rows of result) {
      if (rows.length) artists++
      batch.push(...rows)
      if (batch.length >= SONG_BATCH_SIZE) await flush()
    }
  }
  if (batch.length) await flush()
  return {artists, songs, failures}
}
