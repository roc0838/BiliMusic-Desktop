import {readFileSync} from 'node:fs'
import {open, readFile, stat} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {gunzip} from 'node:zlib'

export const catalogDirectory = process.env.MUSIC_LEXICON_DATA_DIR || fileURLToPath(new URL('./data/music-lexicon/', import.meta.url))
const [traditional, simplified] = JSON.parse(readFileSync(new URL('./music-lexicon-characters.json', import.meta.url), 'utf8'))
const characters = new Map([...traditional].map((character, index) => [character, simplified[index]]))
const MAX_ARTIST_BYTES = 128 * 1024
const unzip = promisify(gunzip)

export function foldLexiconText(text) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\p{Script=Han}/gu, character => characters.get(character) ?? character)
}

export function lexiconKey(text) {
  return foldLexiconText(text).replace(/[^\p{L}\p{N}]/gu, '')
}

export function lexiconJson(res, status, body, headers = {}) {
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers})
  res.end(JSON.stringify(body))
}

function validVersion(version) {
  if (typeof version !== 'string') return false
  const date = version.slice(0, 10)
  const build = version.slice(10)
  return /^\d{4}\.\d{2}\.\d{2}$/.test(date) && (!build || /^\.\d+$/.test(build))
}

export async function readCatalogRange(file, range, dataSize) {
  const [offset, length] = range
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > MAX_ARTIST_BYTES || offset + length > dataSize) {
    throw new Error('Invalid artist song catalog range')
  }
  const buffer = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    const {bytesRead} = await file.read(buffer, read, length - read, offset + read)
    if (!bytesRead) throw new Error('Incomplete artist song catalog range')
    read += bytesRead
  }
  return buffer
}

export function decompressCatalogRecord(bytes) {
  return unzip(bytes, {maxOutputLength: MAX_ARTIST_BYTES})
}

export function createStaticCatalog(directory = catalogDirectory) {
  const indexPath = join(directory, 'artist-songs.idx.json')
  const dataPath = join(directory, 'artist-songs.dat')
  let index
  let stamp

  async function loadIndex() {
    const info = await stat(indexPath)
    const current = `${info.ino}:${info.mtimeMs}:${info.size}`
    if (current === stamp) return index
    const next = JSON.parse(await readFile(indexPath, 'utf8'))
    if (next.schemaVersion !== 1 || !validVersion(next.version) || !next.entries || !next.aliases) {
      throw new Error('Invalid artist song catalog index')
    }
    const lastRange = Object.values(next.entries).at(-1)
    const dataSize = lastRange ? lastRange[0] + lastRange[1] : 0
    index = {...next, dataSize}
    stamp = current
    return index
  }

  async function readRecord(catalog, canonical) {
    const file = await open(dataPath, 'r')
    try {
      if ((await file.stat()).size !== catalog.dataSize) throw new Error('Artist song catalog changed during lookup')
      return await readCatalogRange(file, catalog.entries[canonical], catalog.dataSize)
    } finally {
      await file.close()
    }
  }

  return {loadIndex, readRecord}
}

export function resolveCatalogArtist(catalog, norm) {
  if (Object.hasOwn(catalog.entries, norm)) return norm
  if (Object.hasOwn(catalog.aliases, norm)) return catalog.aliases[norm]
}

export function createLexiconRateLimiter(requestsPerMinute) {
  const requests = new Map()
  let minute
  return address => {
    const now = Math.floor(Date.now() / 60_000)
    if (now !== minute) {
      minute = now
      requests.clear()
    }
    const count = requests.get(address) ?? 0
    if (count >= requestsPerMinute || (!count && requests.size >= 10_000)) return false
    requests.set(address, count + 1)
    return true
  }
}
