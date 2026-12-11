import {invoke, isTauri} from '@tauri-apps/api/core'
import {create} from 'zustand'
import type {CatalogCandidate} from '../domain/library'
import {assessSongRecognition, primarySongTitle, readableSongText, songEditSimilarity, songTextIdentity, songTitleIdentity, songVersionConflict, versionSuffix, type SongQuery, type SongQueryInput, type SongRecognitionConfidence} from '../domain/songIdentity'
import {accountEpoch} from './accountScope'
import {recognizeTitleOnServer} from './musicLexicon'

export type RecognitionMode = 'fast' | 'accurate'
const storageKey = 'bilimusic-song-recognition-mode'
export const useSongRecognitionSettings = create<{recognitionMode: RecognitionMode}>(() => {
  try {
    return {recognitionMode: localStorage.getItem(storageKey) === 'fast' ? 'fast' : 'accurate'}
  } catch {
    return {recognitionMode: 'accurate'}
  }
})

export function setRecognitionMode(recognitionMode: RecognitionMode) {
  try {
    localStorage.setItem(storageKey, recognitionMode)
  } catch {
    // Keep the selected mode for this session if storage is unavailable.
  }
  useSongRecognitionSettings.setState({recognitionMode})
}

type CachedSongRecognition = SongQuery & {cacheKey: string; sourceTitle: string; provider: 'bilimusic' | 'netease'; confidence: 'high'; updatedAt: number}
export type ResolveSongInput = SongQueryInput & {durationSeconds?: number; signal?: AbortSignal}
type Resolution = {queries: SongQuery[]; confidence: SongRecognitionConfidence; source: 'local' | 'cache' | 'server' | 'online'}

const memoryCache = new Map<string, CachedSongRecognition>()
let memoryEpoch = -1
function remember(entry: CachedSongRecognition) {
  memoryCache.delete(entry.cacheKey)
  memoryCache.set(entry.cacheKey, entry)
  if (memoryCache.size > 256) {
    const oldest = memoryCache.keys().next()
    if (!oldest.done) memoryCache.delete(oldest.value)
  }
}

function bounded<T>(work: Promise<T>, signal?: AbortSignal, timeout = 1100): Promise<T | undefined> {
  return new Promise(resolve => {
    const finish = (result?: T) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolve(result)
    }
    const abort = () => finish()
    const timer = setTimeout(abort, timeout)
    signal?.addEventListener('abort', abort, {once: true})
    if (signal?.aborted) abort()
    void work.then(finish, abort)
  })
}

function strongTitleMatch(wanted: string, actual: string) {
  if (songVersionConflict(wanted, actual)) return false
  if (songTitleIdentity(wanted) === songTitleIdentity(actual)) return true
  const a = primarySongTitle(wanted)
  const b = primarySongTitle(actual)
  return songTextIdentity(a).length >= 5 && songTextIdentity(b).length >= 5 && songEditSimilarity(a, b) >= 0.88
}

function verifiedQuery(candidate: CatalogCandidate | undefined, queries: SongQuery[], duration: number): SongQuery | undefined {
  if (!candidate?.trackName?.trim() || !candidate.artistName?.trim()) return
  const actual = candidate.durationSeconds ?? 0
  if (duration && (!Number.isFinite(actual) || actual <= 0 || Math.abs(duration - actual) > Math.max(20, duration * 0.15))) return
  if (queries.some(query => strongTitleMatch(query.title, candidate.trackName))) return {title: candidate.trackName.trim(), artist: candidate.artistName.trim()}
}

async function resolveFromProvider(queries: SongQuery[], duration: number, signal?: AbortSignal) {
  const {title, artist} = queries[0]
  const items = await bounded(invoke<CatalogCandidate[]>('metadata_catalog_search', {title, artist, source: 'netease', verification: true}), signal)
  return verifiedQuery(items?.[0], queries, duration)
}

async function verifyStageTwo(input: ResolveSongInput, queries: SongQuery[], duration: number, valid: () => boolean) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  const server = await bounded(recognizeTitleOnServer(input.title), input.signal, 5100)
  if (!valid()) return
  if (server) {
    if (input.artist && songTextIdentity(input.artist) !== songTextIdentity(server.artist)) return
    const title = server.title.trim() + versionSuffix(queries[0].title, server.title)
    return {title, artist: server.artist.trim(), provider: 'bilimusic', source: 'server'} as const
  }
  const verified = await resolveFromProvider(queries, duration, input.signal)
  if (verified) return {...verified, provider: 'netease', source: 'online'} as const
}

export async function resolveSongQueries(input: ResolveSongInput): Promise<Resolution> {
  const {queries, confidence, compilation} = assessSongRecognition(input)
  const local: Resolution = {queries, confidence, source: 'local'}
  const mode = () => useSongRecognitionSettings.getState().recognitionMode
  if (mode() === 'fast' || confidence === 'high' || compilation || !queries[0]?.title.trim() || input.title.length > 512 || !isTauri()) return local

  const epoch = accountEpoch()
  const valid = () => epoch === accountEpoch() && !input.signal?.aborted && mode() === 'accurate'
  if (!valid()) return local
  if (memoryEpoch !== epoch) {
    memoryCache.clear()
    memoryEpoch = epoch
  }
  const seconds = input.durationSeconds || 0
  const duration = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0
  const cacheKey = JSON.stringify([1, readableSongText(input.title).replace(/\s+/g, ' ').trim(), duration])
  const resolved = (entry: SongQuery, source: 'cache' | 'server' | 'online'): Resolution => ({
    queries: [{title: entry.title, artist: entry.artist}, ...queries.filter(query => songTitleIdentity(query.title) !== songTitleIdentity(entry.title) || songTextIdentity(query.artist) !== songTextIdentity(entry.artist))],
    confidence: 'high',
    source
  })

  const saved = memoryCache.get(cacheKey)
  if (saved) {
    remember(saved)
    return resolved(saved, 'cache')
  }

  // Even offline, a previously verified identity is available from SQLite.
  const session = await bounded(invoke<string>('account_session'), input.signal, 150)
  if (!valid() || typeof session !== 'string' || !session) return local
  const cached = await bounded(invoke<CachedSongRecognition | null>('plugin:song-recognition|recognition_cache_get', {cacheKey, expectedSession: session}), input.signal, 150)
  if (!valid()) return local
  if (cached?.cacheKey === cacheKey && cached.title && cached.artist && cached.confidence === 'high') {
    remember(cached)
    return resolved(cached, 'cache')
  }
  const verified = await verifyStageTwo(input, queries, duration, valid)
  if (!verified || !valid()) return local
  const {source, ...identity} = verified
  const entry: CachedSongRecognition = {...identity, cacheKey, sourceTitle: input.title, confidence: 'high', updatedAt: Date.now()}
  // The native write checks the session again while holding the database lock.
  await bounded(invoke('plugin:song-recognition|recognition_cache_put', {entry, expectedSession: session}), input.signal, 150)
  if (!valid()) return local
  remember(entry)
  return resolved(entry, source)
}
