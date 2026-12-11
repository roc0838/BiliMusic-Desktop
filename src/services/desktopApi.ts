import type {LoudnessMode} from './loudness'
import type {DiagnosticSource} from './diagnostics'
import {withTrackTitle} from '../domain/sourceTitle'
import {sourceTrack} from '../domain/importedPresentation'
import type {ImportedEntriesSnapshot} from '../domain/importedEntry'
import type {BiliComment, CommentPage} from '../domain/comments'
export type {BiliComment, CommentPage} from '../domain/comments'
import type {QrLogin, QrLoginStatus, AccountProfile} from '../domain/account'
export type {QrLogin, QrLoginStatus, AccountProfile} from '../domain/account'
import type {DownloadOptions, DownloadOutcome, DownloadRecord} from '../domain/downloads'
export type {DownloadRecord} from '../domain/downloads'
import type {StoredTrack, MetadataPatch, Playlist, CatalogSource, CatalogCandidate} from '../domain/library'
export type {StoredTrack, MetadataPatch, Playlist, CatalogSource, CatalogCandidate} from '../domain/library'
import type {LyricLine, LyricCandidate, LyricSearchResult, LyricBiasSource, StoredLyrics} from '../domain/lyrics'
import {LyricBiasConflict} from '../domain/lyrics'
export type {LyricWord, LyricLine, LyricCandidate, LyricSearchResult, StoredLyrics} from '../domain/lyrics'
import type {BiliSearchPage, BiliVideoDescription, CreatorVideoOrder, PlaybackSource, VideoSource, DanmakuItem, FavoriteFolder, FavoritePage, LinkedFolder} from '../domain/bilibili'
export type {BiliSearchItem, BiliSearchPage, BiliVideoPart, BiliVideoParts, PlaybackSource, VideoSource, DanmakuItem, FavoriteFolder, FavoriteVideo, FavoritePage, LinkedFolder} from '../domain/bilibili'
import {accountEpoch} from './accountScope'
import {Channel, invoke, isTauri} from '@tauri-apps/api/core'
import {getVideoParts} from './videoPages'
export {getVideoParts} from './videoPages'
import {toTrack} from './collectionTrack'
import type {Track} from '../domain/track'
import {attachSupplementalLyrics, candidateLines} from '../domain/lrc'
import {rankCatalogCandidates, rankLyricCandidates} from './musicMatchRanking'
import {lookupSongs} from './songLookup'
import {songTextIdentity} from '../domain/songIdentity'
export {recognizeTitleOnServer} from './musicLexicon'

export type DesktopCommandError = {code: string; message: string; retryable: boolean}
export const FAVORITES_PLAYLIST_ID = 'system:favorites'
export const FAVORITES_PLAYLIST: Playlist = {id: FAVORITES_PLAYLIST_ID, name: '我喜欢', description: '点击红心收藏的歌曲 · 默认歌单', trackCount: 0, isSystem: true}

export const inDesktopShell = isTauri()

type UploaderAffinity = {uploaderId: number; uploaderName: string; musicPlays: number}
const EMPTY_UPLOADER_AFFINITIES: ReadonlyMap<string, number> = new Map()
const UPLOADER_AFFINITIES_TTL_MS = 30_000
let uploaderAffinityCache: {session: string; epoch: number; expires: number; request: Promise<ReadonlyMap<string, number>>} | undefined

export async function loadRecognitionUploaderAffinities(): Promise<ReadonlyMap<string, number>> {
  if (!inDesktopShell) return EMPTY_UPLOADER_AFFINITIES
  const epoch = accountEpoch()
  try {
    const session = await invoke<string>('account_session')
    if (!session || epoch !== accountEpoch()) return EMPTY_UPLOADER_AFFINITIES
    let entry = uploaderAffinityCache
    if (!entry || entry.epoch !== epoch || entry.session !== session || entry.expires <= Date.now()) {
      const pending = {
        session,
        epoch,
        expires: Infinity,
        request: invoke<UploaderAffinity[]>('plugin:song-recognition|recognition_uploader_affinities', {expectedSession: session})
          .then(rows => {
            const affinities = new Map<string, number>()
            for (const {uploaderId, uploaderName, musicPlays} of rows) {
              if (!Number.isFinite(musicPlays) || musicPlays <= 0) continue
              if (uploaderId > 0) affinities.set(`id:${uploaderId}`, musicPlays)
              const name = songTextIdentity(uploaderName)
              if (name) affinities.set(`name:${name}`, Math.max(affinities.get(`name:${name}`) ?? 0, musicPlays))
            }
            return affinities
          })
          .finally(() => {
            pending.expires = Date.now() + UPLOADER_AFFINITIES_TTL_MS
          })
      }
      uploaderAffinityCache = entry = pending
    }
    const affinities = await entry.request
    return entry === uploaderAffinityCache && epoch === accountEpoch() ? affinities : EMPTY_UPLOADER_AFFINITIES
  } catch {
    return EMPTY_UPLOADER_AFFINITIES
  }
}

const scopedCommands = new Set(
  'library_save_track library_update_metadata library_toggle_favorite library_history_presence library_remove_history lyrics_save lyrics_clear lyrics_save_with_metadata lyric_match_version lyrics_set_bias playlist_create playlist_add_track playlist_add_tracks playlist_remove_track playlist_remove_tracks playlist_delete playlist_rename playlist_reorder playlist_replace_video bili_linked_create bili_linked_folder bili_linked_refresh bili_linked_change bili_linked_remove_selected bili_linked_unlink search_history_clear download_remove_many download_track download_pause download_cancel mobile_export_download'.split(
    ' '
  )
)
/** Commands that carry the session token inside their `request` object. */
const requestScopedCommands = new Set(['download_track_v2', 'download_run'])
async function scopedInvoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const epoch = accountEpoch()
  const scoped = scopedCommands.has(command) || requestScopedCommands.has(command)
  const expectedAccountSession = scoped ? await invoke<string>('account_session') : undefined
  if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
  const payload: Record<string, unknown> = {...args}
  if (expectedAccountSession) {
    if (requestScopedCommands.has(command)) payload.request = {...(args.request as Record<string, unknown>), expectedAccountSession}
    else payload.expectedAccountSession = expectedAccountSession
  }
  const value = await invoke<T>(command, payload)
  if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
  return value
}
async function write<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const value = await scopedInvoke<T>(command, args)
  if (command === 'lyrics_save' || command === 'lyrics_clear') window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: value}))
  window.dispatchEvent(new Event('bilimusic-data-changed'))
  return value
}

export function getCreatorCatalog<T>(action: string, mid: number | undefined, page: number, keyword: string, order?: CreatorVideoOrder): Promise<T> {
  return invoke<T>('bili_creator_catalog_v2', {request: {action, mid, page, keyword, order: action === 'videos' ? (order ?? 'pubdate') : undefined}})
}

export function getVideoDescription(bvid: string): Promise<BiliVideoDescription> {
  return invoke<BiliVideoDescription>('bili_video_description', {bvid})
}

export async function searchBilibili(keyword: string, page = 1): Promise<BiliSearchPage> {
  if (!inDesktopShell) return {items: [], page, pageSize: 20, total: 0}
  return invoke<BiliSearchPage>('bili_search', {keyword, page, pageSize: 20})
}

export async function getSearchSuggestions(keyword: string): Promise<string[]> {
  if (!inDesktopShell) return []
  return invoke<string[]>('bili_search_suggestions', {keyword})
}

export const getPlaybackSource = (bvid: string, cid: number) => invoke<PlaybackSource>('bili_playback_source', {bvid, cid})
export const getTrackPlaybackUrl = (track: Track, refresh = false, preferOnline = false) => invoke<string>('track_playback_url', {trackId: track.id, refresh, preferOnline})
type PlaybackLoudness = {mode: LoudnessMode; revision: number}
export const configureLoudnessMode = (mode: LoudnessMode, trackId: string | undefined, revision: number) => invoke<{gainDb: number}>('playback_configure_loudness', {mode, trackId, revision})
export const getTrackPlaybackPlan = (track: Track, refresh = false, preferOnline = false, offlineOnly = false, loudness?: PlaybackLoudness) =>
  invoke<{url: string; upgradeUrl?: string; loudnessGainDb?: number; source?: DiagnosticSource; requestedQuality?: number; actualQuality?: number; codec?: string}>('track_playback_plan', {trackId: track.id, refresh, preferOnline, ...(offlineOnly ? {offlineOnly} : {}), loudness})
export async function saveLibraryTrack(track: Track): Promise<Track> {
  if (!inDesktopShell) return track
  if (track.recommendationBinding) {
    const source = {...track}
    delete source.recommendationBinding
    track = source
  }
  if (track.resolveParts && track.source.cid <= 0) {
    const epoch = accountEpoch()
    const detail = await getVideoParts(track.source.bvid)
    if (epoch !== accountEpoch()) throw new Error('账号已切换')
    if (!detail.parts[0]) throw new Error('暂无可播放内容')
    track = toTrack(detail, detail.parts[0])
  }
  return fromStoredTrack(await scopedInvoke<StoredTrack>('library_save_track', {track: toTrackInput(track)}))
}

export async function prepareRecommendationTracks(tracks: Track[]): Promise<Track[]> {
  const bound = tracks.filter(track => track.recommendationBinding)
  if (!inDesktopShell || !bound.length) return tracks
  const epoch = accountEpoch()
  const expectedAccountSession = await invoke<string>('account_session')
  if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
  const results = await invoke<{track: StoredTrack; lyrics?: StoredLyrics | null; changed: boolean}[]>('recommendation_prepare_tracks', {
    expectedAccountSession,
    bindings: bound.map(track => ({track: toTrackInput(track), reference: track.recommendationBinding}))
  })
  if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
  const byId = new Map(results.map(result => [result.track.id, result]))
  for (const {lyrics} of results) {
    if (lyrics) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: lyrics}))
  }
  if (results.some(result => result.changed)) window.dispatchEvent(new Event('bilimusic-data-changed'))
  return tracks.map(track => {
    const result = byId.get(track.id)
    if (!result) return track
    const original = {...track}
    delete original.recommendationBinding
    return {...original, ...fromStoredTrack(result.track), partCount: result.track.sourceTitleContext?.partCount ?? original.partCount}
  })
}
export const getVideoSource = (bvid: string, cid: number, refresh = false, compatible = false) => invoke<VideoSource>('bili_video_source_v2', {request: {bvid, cid, refresh, compatible}})
export const getDanmaku = (cid: number) => invoke<DanmakuItem[]>('bili_danmaku', {cid})

export async function recordPlayedTrack(track: Track): Promise<Track> {
  if (!inDesktopShell) return track
  const stored = await write<StoredTrack>('library_record_play', {track: toTrackInput(track)})
  window.dispatchEvent(new Event('bilimusic-recent-changed'))
  return withTrackTitle({...sourceTrack(track), ...fromStoredTrack(stored), sourceTitleContext: stored.sourceTitleContext || track.sourceTitleContext, videoTitle: stored.sourceVideoTitle || track.videoTitle, partCount: track.partCount})
}

export async function listLibraryTracks(favoritesOnly = false, savedOnly = false): Promise<Track[]> {
  if (!inDesktopShell) return []
  const tracks = await invoke<StoredTrack[]>('library_tracks', {favoritesOnly, savedOnly})
  return tracks.map(fromStoredTrack)
}

export async function listRecentTracks(): Promise<Track[]> {
  if (!inDesktopShell) return []
  return (await invoke<StoredTrack[]>('library_recent')).map(fromStoredTrack)
}

export async function checkHistoryDeletionScope(): Promise<{canSync: boolean}> {
  if (!inDesktopShell) return {canSync: false}
  return scopedInvoke('library_history_presence', {})
}

export async function removeHistoryRecords(trackIds: string[]): Promise<number> {
  if (!inDesktopShell) throw new Error('当前环境不支持删除播放记录')
  const removed = await write<number>('library_remove_history', {trackIds})
  window.dispatchEvent(new Event('bilimusic-recent-changed'))
  return removed
}

export async function listSearchHistory(): Promise<string[]> {
  if (!inDesktopShell) return []
  return invoke<string[]>('search_history_list')
}

export async function clearSearchHistory(): Promise<void> {
  if (!inDesktopShell) return
  await scopedInvoke('search_history_clear', {})
}

export const toggleStoredFavorite = (trackId: string) => write<boolean>('library_toggle_favorite', {trackId})
export async function updateStoredMetadata(trackId: string, patch: MetadataPatch): Promise<Track> {
  return fromStoredTrack(await write<StoredTrack>('library_update_metadata', {trackId, patch}))
}

export async function searchLyrics(title: string, artist?: string, forceRefresh = false, source?: {uploaderName?: string}, recognition?: {durationSeconds?: number; signal?: AbortSignal; resolvedQuery?: boolean}): Promise<LyricSearchResult> {
  if (!inDesktopShell) return {candidates: []}
  const epoch = accountEpoch()
  const result = await lookupSongs(
    {title, artist, source, ...recognition},
    async query => {
      const found = await invoke<LyricSearchResult>('lyrics_search', {...query, forceRefresh})
      return {items: found.candidates, warning: found.warning}
    },
    item => `${item.provider}:${item.id}`,
    () => epoch === accountEpoch()
  )
  return {warning: result.warning, candidates: rankLyricCandidates(result.items, title, artist, recognition?.durationSeconds, result.queries, result.verifiedQuery), ...(result.verifiedQuery && {verifiedQuery: result.verifiedQuery})}
}

const lyricSupplements = new Map<string, Promise<LyricCandidate | null>>()
const lyricRestores = new Map<string, Promise<LyricCandidate | null>>()
function restoreSelectedLyrics(stored: StoredLyrics, epoch: number) {
  const key = `${epoch}:${stored.provider}:${stored.providerLyricId}`
  let request = lyricRestores.get(key)
  if (!request) {
    request = invoke<LyricCandidate | null>('lyrics_restore_selected', {lyricProvider: stored.provider, id: Number(stored.providerLyricId)}).finally(() => lyricRestores.delete(key))
    lyricRestores.set(key, request)
  }
  return request
}
const isStoredLyricLine = (line: unknown): line is LyricLine => {
  if (!line || typeof line !== 'object') return false
  const value = line as {timeMs?: unknown; text?: unknown}
  return Number.isFinite(value.timeMs) && typeof value.text === 'string'
}
export async function enrichStoredLyricLines(stored: StoredLyrics): Promise<LyricLine[] | null> {
  if (globalThis.navigator?.onLine === false) return null
  if (!inDesktopShell || !['netease', 'qq'].includes(stored.provider)) return null
  const epoch = accountEpoch(),
    key = `${epoch}:${stored.provider}:${stored.providerLyricId}`
  let request = lyricSupplements.get(key)
  if (!request) {
    request = restoreSelectedLyrics(stored, epoch)
    lyricSupplements.set(key, request)
    if (lyricSupplements.size > 50) lyricSupplements.delete(lyricSupplements.keys().next().value!)
    void request.catch(() => {
      if (lyricSupplements.get(key) === request) lyricSupplements.delete(key)
    })
  }
  const candidate = await request
  if (epoch !== accountEpoch() || !candidate) return null
  const parsed: unknown = JSON.parse(stored.parsedJson)
  if (!Array.isArray(parsed)) return null
  const rows: unknown[] = parsed
  const lines = rows.filter(isStoredLyricLine)
  if (lines.length !== rows.length) return null
  // Enrich the saved timeline, preserving its original text and the user's bias.
  const timed = candidateLines(candidate)
  const enriched = lines.map(line => {
    const match = timed.find(item => item.words?.length && item.text === line.text && Math.abs(item.timeMs - line.timeMs) <= 120)
    return match ? {...line, words: match.words, endTimeMs: match.endTimeMs ?? line.endTimeMs} : line
  })
  return attachSupplementalLyrics(enriched, candidate.translatedLyrics, candidate.romanizedLyrics)
}

export async function getStoredLyrics(trackId: string, offlineOnly = globalThis.navigator?.onLine === false): Promise<StoredLyrics | null> {
  if (!inDesktopShell) return null
  const epoch = accountEpoch()
  const stored = await invoke<StoredLyrics | null>('lyrics_get', {trackId})
  // Early builds stored Bilibili captions in the lyric slot. Treat that slot as
  // empty so captions cannot appear when the subtitle switch is off.
  if (epoch !== accountEpoch()) return null
  if (stored?.provider === 'bilibili') return null
  if (!offlineOnly && stored && !stored.rawText && stored.provider !== 'local') {
    try {
      const candidate = await restoreSelectedLyrics(stored, epoch)
      if (epoch !== accountEpoch()) return null
      const lines = candidate ? candidateLines(candidate) : []
      if (candidate && lines.length && stored.writeToken && stored.accountSession) {
        const completed = await invoke<StoredLyrics | null>('lyrics_complete_selected', {trackId, expected: stored, rawText: candidate.syncedLyrics || candidate.plainLyrics || '', parsedJson: JSON.stringify(lines)})
        if (epoch !== accountEpoch()) return null
        if (completed?.rawText) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: completed}))
        return completed
      }
    } catch {
      /* Re-read the selection below: it may have changed during the failed request. */
    }
    if (epoch !== accountEpoch()) return null
    const current = await invoke<StoredLyrics | null>('lyrics_get', {trackId})
    return epoch === accountEpoch() ? current : null
  }
  return epoch === accountEpoch() ? stored : null
}

export async function saveStoredLyrics(trackId: string, candidate: LyricCandidate, lines: LyricLine[], manual: boolean): Promise<StoredLyrics> {
  return write<StoredLyrics>('lyrics_save', {
    trackId,
    lyrics: {
      provider: candidate.provider,
      providerLyricId: String(candidate.id),
      rawText: candidate.syncedLyrics || candidate.plainLyrics || '',
      parsedJson: JSON.stringify(lines)
    },
    manual
  })
}

export const clearStoredLyrics = (expected: StoredLyrics) => write<StoredLyrics>('lyrics_clear', {expected})

export const lyricMatchVersion = (trackId: string) => scopedInvoke<string>('lyric_match_version', {trackId})

export async function saveLyricsWithMetadata(trackId: string, candidate: LyricCandidate, lines: LyricLine[], metadata: MetadataPatch, expectedVersion: string) {
  const [stored, track] = await scopedInvoke<[StoredLyrics, StoredTrack]>('lyrics_save_with_metadata', {
    trackId,
    metadata,
    expectedVersion,
    lyrics: {
      provider: candidate.provider,
      providerLyricId: String(candidate.id),
      rawText: candidate.syncedLyrics || candidate.plainLyrics || '',
      parsedJson: JSON.stringify(lines)
    }
  })
  window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: stored}))
  window.dispatchEvent(new Event('bilimusic-data-changed'))
  return {stored, track: fromStoredTrack(track)}
}

export async function setStoredLyricsBias(trackId: string, biasMs: number, expected: StoredLyrics, biasSource?: LyricBiasSource): Promise<StoredLyrics> {
  type Result = {status: 'saved'; lyrics: StoredLyrics} | {status: 'conflict'; lyrics: StoredLyrics | null}
  const result = await scopedInvoke<Result>('lyrics_set_bias', {trackId, biasMs, expected, biasSource})
  if (result.status === 'conflict') {
    throw new LyricBiasConflict(result.lyrics?.provider === 'bilibili' ? null : result.lyrics)
  }
  window.dispatchEvent(new Event('bilimusic-data-changed'))
  return result.lyrics
}

export async function listPlaylists(): Promise<Playlist[]> {
  if (!inDesktopShell) return [{...FAVORITES_PLAYLIST}]
  return invoke<Playlist[]>('playlists_list')
}
export const createPlaylist = (name: string) => write<Playlist>('playlist_create', {name})
export const createLinkedPlaylist = (name: string) => write<Playlist>('bili_linked_create', {name})
export async function listPlaylistTracks(playlistId: string): Promise<Track[]> {
  if (!inDesktopShell) return []
  const epoch = accountEpoch()
  const records = await invoke<StoredTrack[]>('playlist_tracks', {playlistId})
  const snapshot = playlistId.startsWith('import:') ? await invoke<ImportedEntriesSnapshot>('playlist_import_entries', {playlistId}) : undefined
  if (epoch !== accountEpoch()) throw new Error('ACCOUNT_SESSION_EXPIRED')
  const entries = new Map(snapshot?.entries.filter(entry => entry.trackId).map(entry => [entry.trackId!, entry]))
  return records.map(record => withTrackTitle({...fromStoredTrack(record), importedEntry: entries.get(record.id)}))
}
export const addTracksToPlaylist = (playlistId: string, trackIds: string[], append = false) => write<void>('playlist_add_tracks', {playlistId, trackIds, append})
export const addTrackToPlaylist = (playlistId: string, trackId: string) => write<void>('playlist_add_track', {playlistId, trackId})
export const removeTrackFromPlaylist = (playlistId: string, trackId: string) => write<void>('playlist_remove_track', {playlistId, trackId})
export const removeTracksFromPlaylist = (playlistId: string, trackIds: string[]) => write<void>('playlist_remove_tracks', {playlistId, trackIds})
export const reorderPlaylist = (playlistId: string, expected: string[], ordered: string[]) => write<void>('playlist_reorder', {playlistId, expected, ordered})
export async function replacePlaylistVideo(playlistId: string, previous: string, track: Track, keepExisting?: boolean) {
  const saved = await scopedInvoke<boolean>('playlist_replace_video', {playlistId, previous, track: toTrackInput(track), keepExisting})
  if (saved) window.dispatchEvent(new Event('bilimusic-data-changed'))
  return saved
}
export const deletePlaylist = (playlistId: string) => write<void>('playlist_delete', {playlistId})
export const renamePlaylist = (playlistId: string, name: string) => write<void>('playlist_rename', {playlistId, name})
export async function searchMetadataCatalog(title: string, artist: string, source: CatalogSource = 'auto', context?: {uploaderName?: string}, durationSeconds?: number): Promise<CatalogCandidate[]> {
  if (!inDesktopShell) return []
  const epoch = accountEpoch()
  const result = await lookupSongs(
    {title, artist, source: context, durationSeconds},
    async query => ({
      items: await invoke<CatalogCandidate[]>('metadata_catalog_search', {...query, source})
    }),
    item => `${item.source}:${item.trackId}`,
    () => epoch === accountEpoch()
  )
  return rankCatalogCandidates(result.items, title, artist, result.queries, result.verifiedQuery)
}
export async function listDownloads(): Promise<DownloadRecord[]> {
  if (!inDesktopShell) return []
  const records = await scopedInvoke<(Omit<DownloadRecord, 'track'> & {track?: StoredTrack})[]>('downloads_list', {})
  return records.map(record => ({...record, track: record.track ? fromStoredTrack(record.track) : undefined}))
}
export async function listOfflinePlayableTracks(): Promise<Track[]> {
  if (!inDesktopShell) return []
  const epoch = accountEpoch()
  const tracks = await invoke<StoredTrack[]>('offline_playable_tracks')
  return epoch === accountEpoch() ? tracks.map(fromStoredTrack) : []
}
export const exportDownloads = (downloadIds: string[]) => scopedInvoke<void>('mobile_export_download', {downloadIds})
export async function removeDownloads(downloadIds: string[]): Promise<{failed: {id: string; message: string}[]}> {
  const result = await scopedInvoke<{failed: {id: string; message: string}[]}>('download_remove_many', {downloadIds})
  if (result.failed.length < downloadIds.length) window.dispatchEvent(new Event('bilimusic-offline-files-changed'))
  return result
}
export const DOWNLOAD_ACTIVITY_EVENT = 'bilimusic-download-activity'
let activeDownloads = 0
export const hasActiveDownloads = () => activeDownloads > 0

export async function downloadTrack(track: Track, targetDirectory: string, skipExisting = false, audioId = 0, exportFormat: 'auto' | 'original' | 'flac' = 'auto') {
  return monitorDownload(
    () =>
      scopedInvoke<boolean>('download_track_v2', {
        request: downloadRequest(track, {directory: targetDirectory, skipExisting, audioId, exportFormat})
      }),
    Boolean
  )
}

function downloadRequest(track: Track, options: DownloadOptions) {
  return {
    trackId: track.id,
    bvid: track.source.bvid,
    cid: track.source.cid,
    title: track.title,
    targetDirectory: options.directory,
    skipExisting: options.skipExisting,
    audioId: options.audioId,
    exportFormat: options.exportFormat
  }
}

export function runDownload(downloadId: string, track: Track, options: DownloadOptions) {
  return monitorDownload(
    () => scopedInvoke<DownloadOutcome>('download_run', {downloadId, request: downloadRequest(track, options)}),
    outcome => outcome === 'completed'
  )
}

export const pauseDownload = (downloadId: string) => scopedInvoke<boolean>('download_pause', {downloadId})
export const cancelDownload = (downloadId: string) => scopedInvoke<boolean>('download_cancel', {downloadId})

async function monitorDownload<T>(request: () => Promise<T>, saved: (value: T) => boolean) {
  activeDownloads++
  window.dispatchEvent(new Event(DOWNLOAD_ACTIVITY_EVENT))
  try {
    const result = await request()
    if (saved(result)) window.dispatchEvent(new Event('bilimusic-offline-files-changed'))
    return result
  } finally {
    activeDownloads--
    window.dispatchEvent(new Event(DOWNLOAD_ACTIVITY_EVENT))
  }
}
export async function getAccountProfile(): Promise<AccountProfile> {
  if (!inDesktopShell) return {loggedIn: false}
  return invoke<AccountProfile>('bili_account_profile')
}
export const generateLoginQr = () => invoke<QrLogin>('bili_qr_login_generate')
export const pollLoginQr = (key: string) => invoke<QrLoginStatus>('bili_qr_login_poll', {key})
export const logoutBilibili = () => invoke<void>('bili_logout')
export const getFavoriteFolders = () => invoke<FavoriteFolder[]>('bili_favorite_folders')
export const getFavoriteVideos = (folderId: number, page: number) => invoke<FavoritePage>('bili_favorite_videos', {folderId, page})
export const getLinkedFolder = (folderId: number) => scopedInvoke<LinkedFolder | null>('bili_linked_folder', {folderId})
export function refreshLinkedFolder(folderId: number, link = false, background = false, progress?: (read: number) => void) {
  const onProgress = new Channel<number>()
  if (progress) onProgress.onmessage = progress
  return write<LinkedFolder>('bili_linked_refresh', {folderId, link, background, onProgress})
}
export const changeLinkedVideo = (folderId: number, bvid: string, add: boolean) => write<LinkedFolder>('bili_linked_change', {folderId, bvid, add})
export const removeLinkedVideos = (folderId: number, bvids: string[]) => write<{folder: LinkedFolder; removed: string[]; failed: {bvid: string; message: string}[]}>('bili_linked_remove_selected', {folderId, bvids})
export const unlinkBiliFolder = (folderId: number) => write<void>('bili_linked_unlink', {folderId})
export const getComments = (aid: number, next = 1) => invoke<CommentPage>('bili_comments', {aid, next})
export const getCommentReplies = (aid: number, root: number, page = 1) => invoke<BiliComment[]>('bili_comment_replies', {aid, root, page})
export const setCommentLike = (aid: number, replyId: number, liked: boolean) => invoke<void>('bili_comment_like', {aid, replyId, liked})
export const replyComment = (aid: number, message: string, root?: number, parent?: number) => invoke<void>('bili_comment_reply', {aid, message, root, parent})

export function toTrackInput(track: Track) {
  track = sourceTrack(track)
  return {
    id: track.id,
    bvid: track.source.bvid,
    aid: track.source.aid,
    cid: track.source.cid,
    page: track.source.page,
    sourceTitleContext: track.sourceTitleContext,
    sourceTitle: track.videoTitle || track.displayTitle || track.title,
    title: track.displayTitle || track.title,
    artist: track.artist,
    album: track.album,
    coverUrl: track.coverUrl,
    durationSeconds: track.durationSeconds,
    uploaderId: track.source.uploaderId,
    uploaderName: track.source.uploaderName
  }
}

export function fromStoredTrack(track: StoredTrack): Track {
  return withTrackTitle({
    id: track.id,
    source: {provider: 'bilibili', bvid: track.bvid, aid: track.aid, cid: track.cid, page: track.page, uploaderId: track.uploaderId, uploaderName: track.uploaderName},
    displayTitle: track.titleOverridden ? track.title : track.sourceDisplayTitle,
    sourceTitleContext: track.sourceTitleContext,
    titleOverridden: track.titleOverridden,
    videoTitle: track.sourceVideoTitle,
    partCount: track.sourceTitleContext?.partCount,
    title: track.title,
    artist: track.artist,
    album: track.album,
    coverUrl: track.coverUrl?.replace(/^http:\/\//, 'https://'),
    durationSeconds: track.durationSeconds,
    liked: track.liked
  })
}

export {commandErrorMessage} from './userErrors'

export type LocalBackupCounts = {
  playlists: number
  tracks: number
  favorites: number
  collections: number
  chapters: number
  lyrics: number
  listeningRecords: number
}
export type LocalBackupPreview = {
  exportedAt: string
  appVersion: string
  accountScope: 'guest' | 'account'
  counts: LocalBackupCounts
  warnings: string[]
  backupSha256: string
}
export type LocalBackupMode = 'merge' | 'overwrite'
type LocalBackupPayload = {manifestJson: string; backupJson: string}
type LocalBackupBundle = LocalBackupPayload & {folderName: string; counts: LocalBackupCounts}
type LocalBackupSource = {directory: string} | LocalBackupPayload
export type LocalBackupSelection = {preview: LocalBackupPreview; source: LocalBackupSource; expectedEpoch: string; epoch: number}

function assertLocalBackupAccount(epoch: number) {
  if (epoch !== accountEpoch()) throw new Error('账号已切换，请重新选择文件夹')
}

async function localBackupPlatform() {
  const {isAndroid, isIOS, isOHOS} = await import('./platform')
  return isAndroid ? 'android-player' : isIOS ? 'ios-player' : isOHOS ? 'ohos-player' : undefined
}

async function pickBackupDirectory(title: string) {
  const {open} = await import('@tauri-apps/plugin-dialog')
  return open({directory: true, title})
}

export async function exportLocalBackup(): Promise<string | null> {
  const epoch = accountEpoch()
  const expectedEpoch = await invoke<string>('account_session')
  const platform = await localBackupPlatform()
  assertLocalBackupAccount(epoch)
  if (platform) {
    const {folderName, manifestJson, backupJson} = await invoke<LocalBackupBundle>('local_data_build_bundle', {expectedEpoch})
    assertLocalBackupAccount(epoch)
    const result = await invoke<{folderName?: string}>(`plugin:${platform}|export_local_backup_to_directory`, {folderName, manifestJson, backupJson})
    assertLocalBackupAccount(epoch)
    return result.folderName ?? null
  }
  const directory = await pickBackupDirectory('选择导出目标文件夹')
  assertLocalBackupAccount(epoch)
  if (!directory) return null
  const path = await invoke<string>('local_data_export_to_directory', {directory, expectedEpoch})
  assertLocalBackupAccount(epoch)
  return path
}

export async function selectLocalBackup(): Promise<LocalBackupSelection | null> {
  const epoch = accountEpoch()
  const expectedEpoch = await invoke<string>('account_session')
  const platform = await localBackupPlatform()
  assertLocalBackupAccount(epoch)
  let source: LocalBackupSource
  if (platform) {
    const result = await invoke<LocalBackupPayload | {cancelled: true}>(`plugin:${platform}|pick_local_backup_from_directory`)
    if ('cancelled' in result) return null
    source = result
  } else {
    const directory = await pickBackupDirectory('选择 BiliMusic 备份文件夹')
    if (!directory) return null
    source = {directory}
  }
  assertLocalBackupAccount(epoch)
  const preview = await invoke<LocalBackupPreview>('directory' in source ? 'local_data_preview_import_directory' : 'local_data_preview_import_payload', source)
  assertLocalBackupAccount(epoch)
  return {preview, source, expectedEpoch, epoch}
}

export async function importLocalBackup(selection: LocalBackupSelection, mode: LocalBackupMode) {
  const {source, expectedEpoch, epoch, preview} = selection
  assertLocalBackupAccount(epoch)
  const result = await invoke<{safetySnapshotPath: string}>('directory' in source ? 'local_data_import_directory' : 'local_data_import_payload', {
    ...source,
    mode,
    expectedEpoch,
    expectedSha256: preview.backupSha256
  })
  assertLocalBackupAccount(epoch)
  return result
}
