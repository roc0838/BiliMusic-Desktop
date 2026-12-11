import {Converter} from 'opencc-js/t2cn'
import seed from './musicLexiconSeed.json'

type MusicLexicon = {
  schemaVersion: number
  version?: string
  artists: string[]
  aliases: Record<string, string>
  hotSongs: Record<string, string>
  artistSongs?: Record<string, string[]>
}

type LexiconSource = 'seed' | 'cached' | 'updated'
export type MusicLexiconStatus = {version: string; source: LexiconSource; artistCount: number; aliasCount: number; hotSongCount: number}
type ArtistSpan = {start: number; end: number; artist: string; length: number}
type TrieNode<T> = {children?: Map<string, TrieNode<T>>; terminal?: T}
type ArtistTerminal = {artist: string; ascii: boolean}
type SongTerminal = {norm: string; ascii: boolean; short: boolean; generic: boolean}
type Span = {start: number; end: number}
type SongSpan = Span & SongTerminal

const simplify = Converter({from: 't', to: 'cn'})
const normalize = (text: string) => simplify(text.normalize('NFKC').toLowerCase())
const compact = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, '')
const key = (text: string) => compact(normalize(text))
const asciiWord = /[a-z0-9_]/i
const ascii = /^[\u0020-\u007e]+$/
const asciiLetterOrDigit = /^[a-z0-9]$/u
const shortCjk = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]{2}$/u
const songStopwords = new Set('我们 真的 喜欢 音乐 世界 故事 回忆 时间 经典 神曲 现场 完整 原版 新歌 翻唱 歌单 合集 一首 一起 今天 青春 快乐 未来 梦想 热爱 原声 演唱 试听 听见 永远 片尾曲 主题曲 片头曲 live cover music world love time life'.split(' '))

function trimSongPunctuation(normalized: string) {
  let end = normalized.length
  const keep = /[\p{L}\p{N})]/u
  while (end > 0) {
    const last = normalized.charCodeAt(end - 1)
    const width = last >= 0xdc00 && last <= 0xdfff && end > 1 ? 2 : 1
    if (keep.test(normalized.slice(end - width, end))) break
    end -= width
  }
  return normalized.slice(0, end)
}

function hotSongKey(text: string) {
  let core = trimSongPunctuation(normalize(text))
  while (core.endsWith(')')) {
    let depth = 1
    let start = core.length - 1
    while (--start >= 0 && depth) {
      if (core[start] === ')') depth++
      if (core[start] === '(') depth--
      if (!depth) break
    }
    if (depth || start <= 0) break
    core = core.slice(0, start).trimEnd()
  }
  return compact(core)
}

function addTrieEntry<T>(node: TrieNode<T>, spelling: string, terminal: T) {
  for (let i = 0; i < spelling.length; i++) {
    const letter = spelling[i]
    const children = (node.children ??= new Map<string, TrieNode<T>>())
    let next = children.get(letter)
    if (!next) {
      next = {}
      children.set(letter, next)
    }
    node = next
  }
  node.terminal ??= terminal
}

function addSong(root: TrieNode<SongTerminal>, norm: string) {
  const length = [...norm].length
  const latin = ascii.test(norm)
  if (length < 2 || (latin && length === 2) || length > 120) return
  addTrieEntry(root, norm, {norm, ascii: latin, short: length === 2, generic: songStopwords.has(norm)})
}

function index(lexicon: MusicLexicon, source: LexiconSource, version: string) {
  const root: TrieNode<ArtistTerminal> = {}
  const songRoot: TrieNode<SongTerminal> = {}
  const artists = new Map<string, string>()
  const add = (spelling: string, artist: string) => {
    const normalized = normalize(spelling).trim()
    const compacted = compact(normalized)
    if (!compacted || normalized.length > 120) return
    if (!artists.has(compacted)) artists.set(compacted, artist)
    addTrieEntry(root, compacted, {artist, ascii: ascii.test(compacted)})
  }
  for (const artist of lexicon.artists) add(artist, artist)
  for (const [alias, artist] of Object.entries(lexicon.aliases)) add(alias, artist)
  for (const artist of userArtists.values()) add(artist, artist)
  const hotSongs = new Map(Object.entries(lexicon.hotSongs).map(([song, artist]) => [hotSongKey(song), artists.get(key(artist)) || artist]))
  const songToArtists = new Map<string, Set<string>>()
  const artistToSongs = new Map<string, Map<string, string>>()
  const addEdge = (artist: string, norm: string, title?: string) => {
    if (!norm) return
    let credits = songToArtists.get(norm)
    if (!credits) {
      credits = new Set<string>()
      songToArtists.set(norm, credits)
      addSong(songRoot, norm)
    }
    credits.add(artist)
    if (title) {
      let songs = artistToSongs.get(artist)
      if (!songs) {
        songs = new Map<string, string>()
        artistToSongs.set(artist, songs)
      }
      if (!songs.has(norm)) songs.set(norm, title)
    }
  }
  for (const [position, songs] of Object.entries(lexicon.artistSongs ?? {})) {
    const name = lexicon.artists[Number(position)]
    if (name) for (const song of songs) addEdge(artists.get(key(name)) || name, key(song), song)
  }
  for (const [song, artist] of hotSongs) addEdge(artist, song)
  const status: MusicLexiconStatus = {version, source, artistCount: lexicon.artists.length, aliasCount: Object.keys(lexicon.aliases).length, hotSongCount: Object.keys(lexicon.hotSongs).length}
  return {root, songRoot, artists, hotSongs, songToArtists, artistToSongs, status}
}

const userArtists = new Map<string, string>()
let payload: MusicLexicon = seed
let active: ReturnType<typeof index> | undefined

function currentIndex() {
  active ??= index(payload, 'seed', payload.version || '离线种子')
  return active
}

export function loadMusicLexiconPayload(json: string, source: LexiconSource = 'updated', version?: string) {
  const lexicon = JSON.parse(json) as MusicLexicon
  if (lexicon.schemaVersion !== 1) return
  const revision = version || lexicon.version || '未知'
  active = index(lexicon, source, revision)
  payload = lexicon
}

export function registerUserLexiconArtists(artists: string[], replace = false) {
  const changes = new Map(replace ? [] : userArtists)
  for (const value of artists) {
    const credits = value.split(/\b(?:feat|ft|featuring)\.?(?=\s)|[、，]|(?<=\s)[/&](?=\s)/iu)
    for (const name of [value, ...credits]) {
      const artist = name.trim()
      const identity = key(artist)
      if (identity && !/^(?:未知|歌手未知|未知歌手|unknown(?:artist)?)$/iu.test(identity)) changes.set(identity, artist)
    }
  }
  if (changes.size === userArtists.size && [...changes].every(([identity, name]) => userArtists.get(identity) === name)) return
  userArtists.clear()
  for (const [identity, name] of changes) userArtists.set(identity, name)
  if (active) active = index(payload, active.status.source, active.status.version)
}

export const matchLexiconArtist = (text: string) => currentIndex().artists.get(key(text)) || ''

export const getMusicLexiconStatus = () => currentIndex().status

export function lookupHotSongArtist(songTitle: string): string {
  const song = hotSongKey(songTitle)
  return [...song].length >= 3 ? currentIndex().hotSongs.get(song) || '' : ''
}

// Convert normalized offsets to UTF-16 offsets in the input when a compatibility
// character expanded or a combining sequence contracted during normalization.
function sourceOffsets(text: string, normalizedLength: number) {
  if (text.length === normalizedLength && /^[^\p{M}]*$/u.test(text)) return
  const starts: number[] = []
  const ends: number[] = []
  let start = 0
  let offset = 0
  const mark = /\p{M}/u
  const record = (end: number) => {
    for (let i = 0, length = normalize(text.slice(start, end)).length; i < length; i++) {
      starts.push(start)
      ends.push(end)
    }
    start = end
  }
  for (const character of text) {
    if (offset > start && !mark.test(character)) record(offset)
    offset += character.length
  }
  record(offset)
  if (starts.length === normalizedLength) return {starts, ends}
}

function hasWordBoundaries(text: string, start: number, end: number) {
  return !asciiWord.test(text[start - 1] || '') && !asciiWord.test(text[end + 1] || '')
}

function longestArtistAt(root: TrieNode<ArtistTerminal>, normalized: string, start: number) {
  let node = root
  let longest: ArtistSpan | undefined
  for (let end = start; end < normalized.length && end - start < 150; end++) {
    const letter = normalized[end]
    if (end > start && /[ .’'·・/&-]/u.test(letter)) continue
    const next = node.children?.get(letter)
    if (!next) break
    node = next
    const hit = node.terminal
    if (!hit || (hit.ascii && !hasWordBoundaries(normalized, start, end))) continue
    const length = end + 1 - start
    longest = {start, end: end + 1, artist: hit.artist, length}
  }
  return longest
}

function trieMatches(root: TrieNode<ArtistTerminal>, normalized: string) {
  const matches: ArtistSpan[][] = []
  for (let start = 0; start < normalized.length; start++) {
    const longest = longestArtistAt(root, normalized, start)
    if (longest) {
      const sameLength = (matches[longest.length] ??= [])
      sameLength.push(longest)
    }
  }
  return matches
}

/** End is exclusive. Offsets address the original string, length the matched spelling. */
export function findLexiconArtists(text: string): ArtistSpan[] {
  if (!text) return []
  const normalized = normalize(text)
  const result = findArtists(normalized)
  const offsets = result.length ? sourceOffsets(text, normalized.length) : undefined
  return offsets ? result.map(hit => ({...hit, start: offsets.starts[hit.start], end: offsets.ends[hit.end - 1]})) : result
}

function findArtists(normalized: string): ArtistSpan[] {
  const matches = trieMatches(currentIndex().root, normalized)
  const occupied = new Uint8Array(normalized.length)
  const byStart: ArtistSpan[] = []
  for (let length = matches.length - 1; length > 0; length--) {
    for (const hit of matches[length] || []) {
      if (occupied.subarray(hit.start, hit.end).includes(1)) continue
      occupied.fill(1, hit.start, hit.end)
      byStart[hit.start] = hit
    }
  }
  return byStart.filter(Boolean)
}

type TitleQuote = Span & {text: string; work: boolean; song: boolean; leadingLabel: boolean}
const quotePattern = /《([^《》]+)》|「([^「」]+)」|『([^『』]+)』|“([^“”]+)”|"([^"\n]+)"/g
const mediaMarker = '动画|动漫|番剧|电影|电视剧|游戏|漫画|原声|专辑|日剧|韩剧|国漫|影视|剧场版'
const trackMarker = '主题曲|片尾曲|片头曲|插曲|\\b(?:ost|op|ed)(?:\\s*\\d+)?\\b'
const workBefore = new RegExp(`(?:${mediaMarker})[\\s:：]*$`, 'iu')
const workAfter = new RegExp(`^[\\s:：]*(?:${mediaMarker}|${trackMarker})`, 'iu')
const compilationWords = '歌单 合集 合辑 串烧 联唱 连唱 组曲 盘点 排行 一小时 连播 猜歌 新专辑 预告 采访 花絮 幕后'.split(' ')
const compilationCount = /\btop\s*\d|\d\s*首|1\s*小时|1\s*hours?\b/iu
const compilationEnglish = /\b(?:trailer|vlog|medley|compilation)\b/iu

function isWorkQuote(before: string, after: string) {
  if (workBefore.test(before)) return true
  const suffix = workAfter.exec(after)?.[0]
  if (!suffix) return false
  const following = after.slice(suffix.length).trimStart()
  // A media label can introduce the following quote, as in
  // 《Young and Beautiful》电影“了不起的盖茨比”插曲.
  return !workBefore.test(suffix) || (!/^[《「『“"]/u.test(following) && !following.startsWith('同名'))
}

export function stripNestedWorkTitle(title: string) {
  return title.replace(/\((?=\s*[《「『])[^()]*[》」』]\s*(?:主题曲|片尾曲|片头曲|插曲|原声|OST|OP|ED)[^()]*\)/giu, '')
}

export function analyzeTitleQuotes(title: string) {
  const quotes: TitleQuote[] = []
  const hasBookQuote = title.includes('《')
  let rest = ''
  let cursor = 0
  for (const match of title.matchAll(quotePattern)) {
    const start = match.index
    const next = start + match[0].length
    const after = normalize(title.slice(next, next + 30))
    const work = isWorkQuote(normalize(title.slice(Math.max(0, start - 30), start)), after)
    const hasSlogan = hasBookQuote && (match[4] || (match[5] && /[，,。！!?？]/u.test(match[5])))
    const song = !work && !hasSlogan
    quotes.push({start, end: next, text: match.slice(1).find(Boolean)?.trim() ?? '', work, song, leadingLabel: start === 0 && !!(match[2] || match[3])})
    rest += title.slice(cursor, start) + ' '
    cursor = next
  }
  rest = normalize(rest + title.slice(cursor))
  const songQuotes = quotes.filter(quote => quote.song)
  const isCompilationTrap = songQuotes.length > 1 || compilationWords.some(word => rest.includes(word)) || compilationCount.test(rest) || compilationEnglish.test(rest)
  return {quotes, songQuotes, isCompilationTrap}
}

const overlaps = (left: Span, right: Span) => left.start < right.end && right.start < left.end
const word = /[\p{L}\p{N}]/u
const inside = (hit: Span, quote: TitleQuote) => hit.start > quote.start && hit.end < quote.end

function songScan(root: TrieNode<SongTerminal>, text: string) {
  const hits: SongSpan[] = []
  for (let start = 0; start < text.length; start++) {
    let node = root
    // Catalog keys omit soft punctuation. Hard title separators and quote
    // delimiters break the walk, and skipped characters still count toward its cap.
    for (let end = start; end < text.length && end - start < 180; end++) {
      const letter = text[end]
      if (end > start && /[ '’·・-]/u.test(letter)) continue
      const next = node.children?.get(letter)
      if (!next) break
      node = next
      const hit = node.terminal
      if (hit && (!hit.ascii || hasWordBoundaries(text, start, end))) hits.push({...hit, start, end: end + 1})
    }
  }
  return hits
}

function songQuote(song: SongSpan, quote: TitleQuote | undefined, title: string, artist?: Span) {
  if (!quote || !inside(song, quote)) return false
  const before = title.slice(quote.start + 1, song.start).trim()
  const after = title.slice(song.end, quote.end - 1).trim()
  const localCredit = artist && inside(artist, quote)
  if (before && !(localCredit && artist.start === quote.start + 1 && artist.end <= song.start && /^\s*[/／-]\s*$/u.test(title.slice(artist.end, song.start)))) return false
  return !after.replace(/\([^()]+\)/gu, '').trim() || !!(localCredit && artist.start >= song.end && /^\s*[/／-]\s*$/u.test(title.slice(song.end, artist.start)))
}

function boundedSong(hit: SongSpan, title: string, artist: Span) {
  const previousUnit = title.charCodeAt(hit.start - 1)
  const previous = title.slice(hit.start - (previousUnit >= 0xdc00 && previousUnit <= 0xdfff ? 2 : 1), hit.start)
  const nextPoint = title.codePointAt(hit.end)
  const next = nextPoint === undefined ? '' : String.fromCodePoint(nextPoint)
  const allowScriptBoundary = hit.short && !hit.generic && shortCjk.test(hit.norm)
  const before = artist.end === hit.start || !word.test(previous) || (allowScriptBoundary && asciiLetterOrDigit.test(previous))
  const after = artist.start === hit.end || !word.test(next) || (allowScriptBoundary && asciiLetterOrDigit.test(next))
  if (hit.short) return before && after
  return before || after
}

function pairGap(title: string, song: Span, artist: Span) {
  return artist.end <= song.start ? title.slice(artist.end, song.start) : title.slice(song.end, artist.start)
}

function supportsSongPair(song: SongSpan, quote: TitleQuote | undefined, title: string, artist: Span) {
  if (songQuote(song, quote, title, artist)) return true
  const gap = pairGap(title, song, artist)
  const separated = /^[\s:：|丨/·,，—–-]+$/u.test(gap)
  if (quote && !(quote.leadingLabel && song.start >= quote.end && artist.start >= quote.end && separated)) return false
  return boundedSong(song, title, artist) && (!song.generic || separated)
}

function rankDetectedArtists(artists: ArtistSpan[], quote: TitleQuote | undefined, title: string) {
  const distance = (artist: ArtistSpan) => {
    if (quote) return pairGap(title, quote, artist).trim().length
    return word.test(title[artist.start - 1] || '') && word.test(title[artist.end] || '') ? 1 : 0
  }
  return [
    ...new Set(
      artists
        .slice()
        .sort((a, b) => distance(a) - distance(b) || b.length - a.length)
        .map(hit => hit.artist)
    )
  ]
}

type GraphMatch = {
  detectedArtists: string[]
  isCompilationTrap: boolean
} & ({title: string; artist: string; confidence: 'high' | 'medium'; via: 'kg-pair' | 'kg-song'} | {via?: undefined})

function bestVerifiedPair(title: string, hits: SongSpan[], artists: ArtistSpan[], creditsBySong: ReadonlyMap<string, Set<string>>, quote?: TitleQuote) {
  let best: {song: SongSpan; artist: ArtistSpan; score: number} | undefined
  for (const song of hits) {
    const credits = creditsBySong.get(song.norm)
    const performers = artists.filter(hit => credits?.has(hit.artist) && !overlaps(song, hit) && supportsSongPair(song, quote, title, hit))
    for (const artist of performers) {
      const quoted = songQuote(song, quote, title, artist)
      const gap = pairGap(title, song, artist)
      const score = 100 + (quoted ? 25 : 0) + Math.min(song.norm.length, 40) * 2 + Math.min(artist.length, 16) + Math.max(0, 16 - gap.length)
      if (!best || score > best.score) best = {song, artist, score}
    }
  }
  return best
}

function distinctiveSong(song: SongSpan, title: string, quote?: TitleQuote) {
  if (songQuote(song, quote, title)) return true
  if (quote || song.short || song.generic || word.test(title[song.start - 1] || '') || word.test(title[song.end] || '')) return false
  const spelling = title.slice(song.start, song.end)
  return !song.ascii || spelling.includes(' ') || title.trim() === spelling
}

function bestUnambiguousSong(title: string, hits: SongSpan[], creditsBySong: ReadonlyMap<string, Set<string>>, quote?: TitleQuote) {
  let best: {song: SongSpan; artist: string; score: number} | undefined
  let tied = false
  for (const song of hits) {
    if (!distinctiveSong(song, title, quote)) continue
    const credits = creditsBySong.get(song.norm)
    const artist = credits?.size === 1 ? credits.values().next().value : undefined
    if (!artist) continue
    const score = song.norm.length
    if (!best || score > best.score) {
      best = {song, artist, score}
      tied = false
    } else if (score === best.score && song.norm !== best.song.norm) tied = true
  }
  return tied ? undefined : best
}

export function matchTitleEntitiesByGraph(text: string): GraphMatch {
  text = stripNestedWorkTitle(text.normalize('NFKC'))
  const title = normalize(text)
  const {
    quotes,
    songQuotes: [quote],
    isCompilationTrap
  } = analyzeTitleQuotes(title)
  const artists = findArtists(title).filter(hit => !quotes.some(span => !span.song && overlaps(span, hit)))
  const detectedArtists = rankDetectedArtists(
    artists.filter(hit => !quote || !inside(hit, quote)),
    quote,
    title
  )
  const context = {detectedArtists, isCompilationTrap}
  if (isCompilationTrap) return context

  const {songRoot, songToArtists, artistToSongs} = currentIndex()
  const hits = songScan(songRoot, title).filter(hit => !quotes.some(span => !span.song && overlaps(span, hit)))
  const display = (song: SongSpan, artist: string) => {
    const offsets = sourceOffsets(text, title.length)
    const raw = text.slice(offsets?.starts[song.start] ?? song.start, offsets?.ends[song.end - 1] ?? song.end)
    return artistToSongs.get(artist)?.get(song.norm) ?? raw
  }
  const bestPair = bestVerifiedPair(title, hits, artists, songToArtists, quote)
  if (bestPair) {
    const {song, artist} = bestPair
    return {...context, detectedArtists: [...new Set([artist.artist, ...detectedArtists])], title: display(song, artist.artist), artist: artist.artist, confidence: 'high', via: 'kg-pair'}
  }
  if (detectedArtists.length) return context

  const bestSong = bestUnambiguousSong(title, hits, songToArtists, quote)
  if (bestSong) return {...context, title: display(bestSong.song, bestSong.artist), artist: bestSong.artist, confidence: 'medium', via: 'kg-song'}
  return context
}
