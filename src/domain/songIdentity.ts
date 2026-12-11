import {Converter} from 'opencc-js/t2cn'
import {analyzeTitleQuotes, findLexiconArtists, lookupHotSongArtist, matchLexiconArtist, matchTitleEntitiesByGraph, stripNestedWorkTitle} from './musicLexicon'
const simplified = Converter({from: 't', to: 'cn'})
export type ExternalSong = {title: string; artists: string[]; aliases?: string[]; durationSeconds?: number}

/** Shared song text recognition. No network, UI, account or persistence policy. */
export type SongQueryInput = {title: string; artist?: string; source?: {uploaderName?: string}}
export type SongQuery = {title: string; artist: string}

export type SongEdition = 'live' | 'cover' | 'instrumental' | 'orchestral' | 'remix' | 'sped' | 'slowed' | 'remastered' | 'acoustic' | 'short' | 'cantonese' | 'mandarin'
const editions: Record<SongEdition, RegExp> = {
  live: /现场|演唱会|音乐会|\b(?:live|concert|the first take)\b/iu,
  cover: /翻唱|翻弹|歌ってみた|歌ってみました|弾いてみた|\bcover(?:ed)?\b/iu,
  instrumental: /伴奏|纯音乐|无人声|\b(?:instrumental|off[ -]?vocal|karaoke|inst)\b\.?/iu,
  orchestral: /管弦|交响|\b(?:orchestral|orchestra|orch)\b\.?/iu,
  remix: /混音|重混|\b(?:remix|dj)\b/iu,
  sped: /加速|\b(?:sped[ -]?up|nightcore)\b/iu,
  slowed: /降速|慢速|\bslowed\b/iu,
  remastered: /重制|重置|\bremaster(?:ed)?\b/iu,
  acoustic: /不插电|\bacoustic\b/iu,
  short: /片段|剪辑版|\b(?:short ver|tv size|tvサイズ)\b/iu,
  cantonese: /粤语|粵語|\bcantonese\b/iu,
  mandarin: /国语|國語|普通话|\bmandarin\b/iu
}

export function decodeSongText(text: string): string {
  return text
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&#(x[\da-f]+|\d+);/gi, (_, code: string) => {
      const value = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code)
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : ' '
    })
    .replace(
      /&(?:amp|quot|apos|lt|gt|nbsp);/gi,
      entity =>
        ({
          '&amp;': '&',
          '&quot;': '"',
          '&apos;': "'",
          '&lt;': '<',
          '&gt;': '>',
          '&nbsp;': ' '
        })[entity.toLowerCase()] || ' '
    )
    .normalize('NFKC')
}

export const readableSongText = (text: string) => decodeSongText(text).toLowerCase()

export function songWords(text: string): string {
  return simplified(readableSongText(text))
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}
export const songTextIdentity = (text: string) => songWords(text).replace(/ /g, '')

// Match the first opening delimiter through the next closing delimiter in one pass.
// An inner opening delimiter belongs to the label, such as “Live (2024”.
function replaceTitleLabels(text: string, opening: string, closing: string, replace: (whole: string, label: string) => string) {
  const parts: string[] = []
  let labelStart = -1
  let chunkStart = 0
  for (let index = 0; index < text.length; index++) {
    const character = text[index]
    if (labelStart < 0) {
      if (opening.includes(character)) labelStart = index
      continue
    }
    if (!closing.includes(character)) continue
    const whole = text.slice(labelStart, index + 1)
    parts.push(text.slice(chunkStart, labelStart), replace(whole, text.slice(labelStart + 1, index)))
    labelStart = -1
    chunkStart = index + 1
  }
  parts.push(text.slice(chunkStart))
  return parts.join('')
}

export function coreSongTitle(text: string): string {
  return replaceTitleLabels(readableSongText(text), '（(【[', '）)】]', (whole, label) => (Object.values(editions).some(pattern => pattern.test(label)) || /(?:^(?:official\s*|)(?:mv|audio|lyrics?|video))|(?:官方|无损|音质|字幕|\b[248]k\b)/iu.test(label) ? ' ' : whole))
    .replace(/(?:\b(?:live|remix|instrumental|karaoke|cover|sped[ -]?up|slowed)\b|现场版|演唱会版|伴奏版|翻唱版|加速版|降速版)/giu, ' ')
    .trim()
}
export function containsSongTitle(candidate: string, title: string): boolean {
  const phrase = songWords(title)
  if (!phrase) return false
  // Latin titles must match whole words: “Star” must not match “Starlight”.
  // eslint-disable-next-line no-control-regex -- testing whether the phrase is pure ASCII requires the control range
  if (/^[\x00-\x7f]+$/.test(phrase)) return ` ${songWords(candidate)} `.includes(` ${phrase} `)
  return songTextIdentity(candidate).includes(songTextIdentity(title))
}
export function songEditSimilarity(a: string, b: string): number {
  // Fuzzy matches are review-only. Cap input to keep batch matching bounded.
  const left = [...songTextIdentity(a)].slice(0, 160),
    right = [...songTextIdentity(b)].slice(0, 160)
  if (!left.length || !right.length) return 0
  let previous = Array.from({length: right.length + 1}, (_, i) => i)
  left.forEach((letter, i) => {
    const row = [i + 1]
    right.forEach((other, j) => row.push(Math.min(row[j] + 1, previous[j + 1] + 1, previous[j] + (letter === other ? 0 : 1))))
    previous = row
  })
  return 1 - previous[right.length] / Math.max(left.length, right.length)
}
export const songEditions = (text: string) => new Set((Object.keys(editions) as SongEdition[]).filter(key => editions[key].test(readableSongText(text))))

export function songVersionConflict(left: string, right: string) {
  const wanted = songEditions(left),
    actual = songEditions(right)
  return [...new Set([...wanted, ...actual])].some(edition => wanted.has(edition) !== actual.has(edition))
}

const editionLabels: Record<SongEdition, string> = {live: 'Live', cover: 'Cover', instrumental: 'Instrumental', orchestral: 'Orchestral', remix: 'Remix', sped: 'Sped Up', slowed: 'Slowed', remastered: 'Remastered', acoustic: 'Acoustic', short: 'Short Ver', cantonese: '粤语', mandarin: '国语'}
export function versionSuffix(text: string, alreadyIncluded = '') {
  const included = songEditions(alreadyIncluded)
  return [...songEditions(text)]
    .filter(edition => !included.has(edition))
    .map(edition => ` (${editionLabels[edition]})`)
    .join('')
}
export function songTitleIdentity(text: string) {
  return `${songTextIdentity(coreSongTitle(text))}|${[...songEditions(text)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(',')}`
}

/** Catalog-provided aliases and featured credits may improve recall. Edition
 * tags remain in the identity and are never silently converted to aliases. */
const recordingLabel = /版本?|循环|\b(?:loop|demo|edit|mix|part|chapter|take|vol|version)\b/iu

export function primarySongTitle(title: string) {
  const decoded = decodeSongText(title)
  return replaceTitleLabels(decoded, '(', ')', (whole, label) => {
    const main = decoded.replace(whole, '')
    // eslint-disable-next-line no-control-regex -- ASCII includes the control range and normalized whitespace stays neutral.
    const translated = /^[\x00-\x7f]+$/.test(label.replace(/\s/g, ' ')) && /[^\x00-\x7f]/.test(main)
    const chineseSubtitle = /\p{Script=Han}/u.test(label) && /^[\p{Script=Han}\p{P}\s]+$/u.test(label) && /^[a-z\d\p{P}\s]+$/iu.test(main)
    const featured = /^\s*(?:feat\.?|ft\.?|featuring)\s/iu.test(label)
    return !songEditions(label).size && (featured || (!recordingLabel.test(label) && (translated || chineseSubtitle))) ? ' ' : whole
  })
    .replace(/\s(?:feat\.?|ft\.?|featuring)\s.+$/iu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// Dice similarity is used by lyric / metadata result ordering. Playlist ranking
// retains its edit-distance metric and its independent decision thresholds.
export function songTokenSimilarity(left: string, right: string) {
  const a = songTextIdentity(left),
    b = songTextIdentity(right)
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return 0
  const pairs = (s: string) => new Set(Array.from({length: s.length - 1}, (_, i) => s.slice(i, i + 2)))
  const first = pairs(a),
    second = pairs(b)
  return (2 * [...first].filter(pair => second.has(pair)).length) / (first.size + second.size)
}

const edgeChars = /[\s:：|丨/·,，!！—–-]/u
const trimEdges = (text: string) => {
  let start = 0,
    end = text.length
  while (start < end && edgeChars.test(text[start])) start++
  while (end > start && edgeChars.test(text[end - 1])) end--
  return text.slice(start, end).trim()
}
const numberedTitle = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/^\s*(?:P\s*|)\d+\s*[.、)]\s*/i, '')
    .trim()
// Only remove presentation labels. Brackets can also contain the actual song name.
const presentationA = /^(?:私藏馆|音乐分享|音乐推荐|每日一歌|每日推荐|经典老歌|高音质|无损音质|无损|HiRes)[\s\p{P}\p{N}A-Z]*$/iu
const presentationB = /^(?:Hi[ -]?Res|[248]K|高清|歌词版|纯享版|完整版|中字|中英字幕|双语字幕|MV|官方音源|官方MV)/iu
const presentationDetail = /无损|音质|音乐|极品|画质|珍藏|修复|重制|收藏|超清|高清/gu
function isPresentation(text: string) {
  if (presentationA.test(text)) return true
  const prefix = presentationB.exec(text)?.[0]
  return !!prefix && /^[\s\p{P}\p{N}A-Z]*$/iu.test(text.slice(prefix.length).replace(presentationDetail, ''))
}
const cleanLabels = (text: string) =>
  text
    .replace(/【([^】【]*)】|\[([^[\]]*)\]|\(([^()]*)\)/g, (all: string, a?: string, b?: string, c?: string) => {
      const label = a || b || c || ''
      return isPresentation(label) && !versionSuffix(label) ? '' : all
    })
    .trim()
const stripListeningPrefix = (text: string) =>
  text
    .replace(/^百万(?:级)?(?:豪装)?(?:录音棚|录音室|装备|音响|音箱)(?:大声)?(?:试听|听)\s*/u, '')
    .replace(/^.*?(?:录音棚|录音室|音响|音箱|耳机)[里中]?(?:一起)?(?:大声)?(?:聆听|听)(?:一首)?\s*/, '')
    .replace(/^(?:带你|一起|一起来|来|今天来)?(?:欣赏|聆听)(?:一首)?\s*/, '')
    .replace(/^(?:一起来听|听一首|戴上耳机听)\s*/, '')

function artistNearSong(text: string): string {
  const value = trimEdges(
    stripListeningPrefix(cleanLabels(text))
      .replace(/^听\s*/, '')
      .split(/[:：|丨]/)
      .at(-1) || ''
  )
    .replace(/^(?:一首|歌手|原唱|演唱)\s*/, '')
    .replace(/(?:原唱|演唱|演绎|献唱)?的$|(?:原唱|演唱|演绎|献唱)\s*$/u, '')
    .trim()
  // A long caption is not artist metadata. Leave it unconstrained rather than
  // passing the uploader/channel or advertising copy as the singer.
  if (
    !value ||
    value.length > 60 ||
    /(?:版|字幕)$/.test(value) ||
    /(?:\b(?:remaster(?:ed)?|acoustic|studio|karaoke|edit|demo|version)\b|伴奏|钢琴|吉他|器乐|演奏)/i.test(value) ||
    /[《》「」『』“”!?！？:：。]/u.test(value) ||
    /金曲|名曲|bgm|神曲|经典|火遍|全球|不朽|百万级|装备|试听|欧美|华语|粤语|日语|影视|片尾曲|主题曲|原声/iu.test(value) ||
    /爆火|祝大家|节日|录音|翻唱|翻弹|推荐|合集|盘点|这首|歌曲|带你|私藏馆/u.test(value)
  )
    return ''
  return /^[\p{L}\p{N}\s·・.&/＋+_-]+$/u.test(value) ? value : ''
}

export function metadataArtist(track: SongQueryInput) {
  const artist = track.artist?.trim() || ''
  const uploader = track.source?.uploaderName?.trim()
  return artist && !/^(?:未知|歌手未知|未知歌手|unknown(?: artist)?)$/i.test(artist) && (!uploader || songTextIdentity(artist) !== songTextIdentity(uploader)) ? artist : ''
}

export type SongRecognitionConfidence = 'high' | 'medium' | 'low'
type RecognitionAssessment = {queries: SongQuery[]; confidence: SongRecognitionConfidence; compilation: boolean; detectedArtists: string[]}
const listeningSceneSuffix = /(?:在)?百万(?:级)?(?:豪装)?(?:录音棚|录音室|装备|音响|音箱).*$/u
const artistCreditJoin = /\b(?:feat|ft|featuring)\.?(?=\s)|[、&,，/＋+]/iu
const presentationWords = /无损|音质|歌词|画质|完整版|字幕|珍藏|名曲|\b(?:hi[ -]?res|[248]k)\b/iu
const dashPair = /^(.{1,80}?)\s*[-–—]\s*(.{1,80})$/
function cleanArtistName(name: string) {
  if (/^[\p{Script=Han}・·]{2,8}$/u.test(name)) return true
  const parts = name.split(' ')
  return parts.length <= 3 && parts.every(part => /^[A-Z][a-zA-Z.'’]+$/.test(part))
}

function stripJapaneseTranslation(title: string) {
  const start = title.lastIndexOf('(')
  if (start <= 0 || !title.endsWith(')') || !/^\p{Script=Han}+$/u.test(title.slice(start + 1, -1))) return title
  const core = title.slice(0, start).trim()
  return /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(core) ? core : title
}

function cleanPairSong(text: string) {
  const withoutResolution = text.replace(/ \d{3,4}p修复版$/iu, '')
  const video = /\bmv$/iu.test(withoutResolution) || /\p{Script=Han}mv$/iu.test(withoutResolution)
  return stripJapaneseTranslation(primarySongTitle(video ? withoutResolution.slice(0, -2).trim() : withoutResolution))
}

function artistSide(text: string) {
  const clean = trimEdges(cleanLabels(text))
  const exact = matchLexiconArtist(clean)
  if (exact) return {artist: exact, exact: true}
  const credits = clean.split(artistCreditJoin)
  if (credits.length > 1 && credits.every(credit => matchLexiconArtist(credit))) return {artist: clean, exact: true}
  // A short name in a long song title does not establish the pair's orientation.
  for (const hit of findLexiconArtists(clean)) {
    if (songTextIdentity(clean.slice(hit.start, hit.end)).length >= songTextIdentity(clean).length * 0.7) return {artist: hit.artist, exact: false}
  }
}

function artistAfterQuote(after: string) {
  const clean = trimEdges(after.replace(listeningSceneSuffix, ''))
  const creditEnd = clean.startsWith('(') ? clean.indexOf(')') : -1
  const tail = clean.slice(creditEnd + 1).trimStart()
  // Inspect the original separator before trimEdges removes it.
  const separator = /^[-—–:：]|^(?:原唱|演唱)[:：]?/u
  const separated =
    separator.test(tail) ||
    separator.test(
      after
        .trim()
        .replace(/^[|丨]/u, '')
        .trimStart()
    )
  return {text: trimEdges(tail.replace(separator, '')), separated}
}

function bracketedArtist(left: string) {
  const position = '】])'.indexOf(left.at(-1) || ' ')
  const open = position >= 0 ? left.lastIndexOf('【[('[position]) : -1
  const label = open >= 0 ? left.slice(open + 1, -1).trim() : ''
  return label && !isPresentation(label) ? label : ''
}

function artistAroundQuote(before: string, after: string) {
  const left = trimEdges(stripListeningPrefix(before))
  const right = artistAfterQuote(after)
  const bracketed = bracketedArtist(left)
  const canonical = bracketed ? matchLexiconArtist(bracketed) : ''
  if (canonical) return {artist: canonical, confident: true}

  const leftRule = artistNearSong(left)
  const rightRule = right.separated ? artistNearSong(right.text) : ''
  const fullCredit = [leftRule, rightRule].find(name => name && name.split(artistCreditJoin).length > 1 && artistSide(name)?.exact)
  if (fullCredit) return {artist: fullCredit, confident: true}

  const hits = [
    ...findLexiconArtists(left).map(hit => ({...hit, distance: trimEdges(left.slice(hit.end)).length})),
    ...findLexiconArtists(right.text)
      .filter(hit => right.separated || hit.start === 0)
      .map(hit => ({...hit, distance: trimEdges(right.text.slice(0, hit.start)).length}))
  ].sort((a, b) => a.distance - b.distance || b.length - a.length)
  if (hits[0] && (hits[0].distance === 0 || (!cleanArtistName(leftRule) && !cleanArtistName(rightRule)))) return {artist: hits[0].artist, confident: true}
  const artist = leftRule || rightRule
  if (artist) return {artist, confident: cleanArtistName(artist) && !presentationWords.test(artist)}
  const plausible = bracketed && !presentationWords.test(bracketed) ? artistNearSong(bracketed) : ''
  return {artist: plausible.length <= 24 ? plausible : '', confident: false}
}

function splitQuotedCredit(song: string) {
  const parts = song.split('/').map(part => part.trim())
  if (parts.length !== 2 || parts.some(part => !part)) return
  const left = artistSide(parts[0])
  const right = artistSide(parts[1])
  if (left?.exact && !right?.exact) return {title: parts[1], artist: left.artist}
  if (right?.exact && !left?.exact) return {title: parts[0], artist: right.artist}
}

function assessment(title: string, artist: string, confidence: SongRecognitionConfidence, compilation = false): RecognitionAssessment {
  return {queries: [{title, artist}], confidence, compilation, detectedArtists: []}
}

function recognizeQuoted(payload: string, before: string, after: string, artist: string): RecognitionAssessment {
  const split = splitQuotedCredit(payload)
  const song = stripJapaneseTranslation(split?.title || payload)
  const near = artist || split ? undefined : artistAroundQuote(before, after)
  const singer = artist || split?.artist || near?.artist || lookupHotSongArtist(coreSongTitle(song))
  let confidence: SongRecognitionConfidence = singer ? 'medium' : 'low'
  if (artist || split || near?.confident) confidence = 'high'
  // Version information outside the quotes survives presentation cleanup.
  return assessment((song || payload) + versionSuffix(before + ' ' + after, song), singer, confidence)
}

function recognizePair(pair: RegExpExecArray, cleaned: string, artist: string): RecognitionAssessment {
  const left = trimEdges(pair[1])
  const right = trimEdges(pair[2])
  if (!left || !right) return assessment(cleaned, artist, artist ? 'high' : 'low')
  if (artist) return assessment(songWithExplicitArtist(left, right, cleaned, artist), artist, 'high')
  return recognizePairWithoutArtist(left, right, cleaned)
}

function songWithExplicitArtist(left: string, right: string, cleaned: string, artist: string) {
  const identity = songTextIdentity(artist)
  if (songTextIdentity(left) === identity) return right
  if (songTextIdentity(right) === identity) return left
  return cleaned
}

function recognizePairWithoutArtist(left: string, right: string, cleaned: string): RecognitionAssessment {
  const leftHit = artistSide(left)
  const rightHit = artistSide(right)
  const multipleSegments = /\s[-–—]\s/.test(right)
  const disambiguated = !!leftHit !== !!rightHit || !!leftHit?.exact !== !!rightHit?.exact
  const confidence = !multipleSegments && disambiguated ? 'high' : 'low'
  const creditList = (side: string) => side.split(artistCreditJoin).length > 1 && !!artistNearSong(side)
  const defaultArtistFirst = creditList(left) !== creditList(right) ? creditList(left) : !/\s[-–—]\s/.test(cleaned)
  const exactSide = !!leftHit?.exact !== !!rightHit?.exact ? !!leftHit?.exact : undefined
  const artistFirst = exactSide ?? (!!leftHit === !!rightHit ? defaultArtistFirst : !!leftHit)
  const candidate = artistFirst ? right : left
  const credit = artistFirst ? left : right
  const hit = artistFirst ? leftHit : rightHit
  const singer = hit?.exact ? credit : hit?.artist || credit
  const result = assessment(cleanPairSong(candidate) || candidate, singer, confidence)
  if (songTitleIdentity(result.queries[0].title) !== songTitleIdentity(credit) || songTextIdentity(singer) !== songTextIdentity(candidate)) result.queries.push({title: credit, artist: candidate})
  return result
}

function recognizePlain(cleaned: string, artist: string): RecognitionAssessment {
  // Avoid splitting on bare whitespace in English song and artist names.
  const colon = /^([^:：]{1,40})[:：]\s*(\S.*)$/.exec(cleaned)
  const trailingArtist = /^(.+?)\(([^()]+)\)$/.exec(cleaned)
  const primary = primarySongTitle(cleaned)
  const leading = colon ? artistNearSong(colon[1]) : ''
  const trailing = trailingArtist && !versionSuffix(trailingArtist[2]) && !isPresentation(trailingArtist[2]) ? artistNearSong(trailingArtist[2]) : ''
  if (colon && leading) return assessment(colon[2], artist || matchLexiconArtist(leading) || leading, artist ? 'high' : 'medium')
  if (primary === cleaned && trailingArtist && trailing) return assessment(trailingArtist[1].trim(), artist || matchLexiconArtist(trailing) || trailing, artist ? 'high' : 'medium')
  return assessment(primary, artist || lookupHotSongArtist(coreSongTitle(primary)), artist ? 'high' : 'low')
}

function hasCustomEdition(title: string) {
  return [...title.matchAll(/\(([^()]+)\)/gu)].some(([, label]) => recordingLabel.test(label) && !songEditions(label).size)
}

function addPairAlternative(result: RecognitionAssessment, caption: string, title: string, artist: string) {
  const pair = dashPair.exec(caption)
  if (!pair) return
  const [, left, right] = pair.map(trimEdges)
  const matches = (song: string, performer: string) => songTextIdentity(coreSongTitle(song)) === songTextIdentity(coreSongTitle(title)) && matchLexiconArtist(performer) === artist
  if (matches(left, right)) result.queries.push({title: right, artist: left})
  else if (matches(right, left)) result.queries.push({title: left, artist: right})
}

function recognizeStructure(title: string, artist: string): RecognitionAssessment {
  const {
    quotes,
    songQuotes: [quote]
  } = analyzeTitleQuotes(title)
  if (quote) {
    const before = title.slice(0, quote.start)
    const after = title.slice(quote.end).replace(listeningSceneSuffix, '')
    const beyondLabel = quote.leadingLabel ? dashPair.exec(after.trim()) : null
    if (beyondLabel && artistSide(beyondLabel[2])) return recognizePair(beyondLabel, after.trim(), artist)
    return recognizeQuoted(quote.text, before, after, artist)
  }
  const cleaned = trimEdges(stripListeningPrefix(title).replace(listeningSceneSuffix, '')) || title
  const match = dashPair.exec(cleaned)
  const result = match ? recognizePair(match, cleaned, artist) : recognizePlain(cleaned, artist)
  if (quotes.some(item => item.work) && !match) return {...result, confidence: 'low'}
  return result
}

export function assessSongRecognition(track: SongQueryInput): RecognitionAssessment {
  const title = stripNestedWorkTitle(cleanLabels(numberedTitle(decodeSongText(track.title))))
  const artist = metadataArtist(track)
  const graph = matchTitleEntitiesByGraph(title)
  const {detectedArtists, isCompilationTrap} = graph
  if (isCompilationTrap) return {...assessment(title, artist, 'low', true), detectedArtists}
  const compatibleArtist = !artist || songTextIdentity(matchLexiconArtist(artist) || artist) === songTextIdentity(graph.via ? graph.artist : '')
  if (!graph.via || !compatibleArtist || hasCustomEdition(title)) return {...recognizeStructure(title, artist), detectedArtists}
  const caption = stripListeningPrefix(title).replace(listeningSceneSuffix, '')
  const result = assessment(graph.title + versionSuffix(caption, graph.title), artist || graph.artist, artist ? 'high' : graph.confidence)
  if (graph.via === 'kg-pair' && !artist) addPairAlternative(result, caption, graph.title, graph.artist)
  return {...result, detectedArtists}
}

export const songQueries = (track: SongQueryInput): SongQuery[] => assessSongRecognition(track).queries
export const firstSongQuery = (track: SongQueryInput) => songQueries(track)[0]

export type RecognizedSong = {
  titles: string[]
  artists: string[]
  editions: Set<SongEdition>
  queries: SongQuery[]
}

export function stripPerformerEdition(title: string, performers: string[]) {
  return decodeSongText(title).replace(/\(([^()]*)\)/gu, (whole, label: string) => {
    if (songEditions(label).size || !/版$/u.test(label)) return whole
    const performer = songTextIdentity(label.replace(/(?:版本|版)$/u, ''))
    return performers.some(name => songTextIdentity(name) === performer) ? '' : whole
  })
}

/** Parse both catalog identities and noisy video captions. A performer suffix is
 * removable only when it names an artist supplied by the catalog; arbitrary
 * “XX版” labels and all edition requirements remain part of the identity. */
export function recognizeSong(input: {title: string; artists?: string[]; artist?: string; aliases?: string[]; uploaderName?: string; artistHints?: string[]}): RecognizedSong {
  const artists = (input.artists || (input.artist ? [input.artist] : [])).map(a => a.trim()).filter(Boolean)
  const title = stripPerformerEdition(input.title, [...artists, ...(input.artistHints || [])])
    .replace(/\s+/g, ' ')
    .trim()
  const queries = songQueries({title, artist: artists[0] || '', source: {uploaderName: input.uploaderName}})
  const titles = [...new Set([...queries.map(q => coreSongTitle(primarySongTitle(q.title))), ...(input.aliases || []).filter(a => !/电视剧|影视|主题曲|片头曲|片尾曲|插曲|\bOST\b/iu.test(a)).map(a => coreSongTitle(primarySongTitle(a)))].filter(Boolean))]
  return {titles, artists: artists.length ? artists : [...new Set(queries.map(q => q.artist).filter(Boolean))], editions: songEditions(title), queries}
}
