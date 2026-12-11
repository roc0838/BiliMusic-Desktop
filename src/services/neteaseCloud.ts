/**
 * 内置网易云音乐服务：云盘 / 我的歌单 / 每日推荐。
 *
 * 数据读取直接调用宿主内置的 `extension_service` 命令（该命令为全局注册，
 * 前端可信代码可直接调用；插件权限校验仅存在于插件 JS 层）。账号凭证复用
 * 宿主已内置的网易云登录源（RecommendationSource），匹配 / 播放复用宿主原生
 * 引擎，不依赖任何插件。
 */
import {invoke, isTauri} from '@tauri-apps/api/core'
import type {Track} from '../domain/track'
import type {ImportSong} from '../domain/importedEntry'
import {listRecommendationSources} from './recommendations'
import {findImportCandidates} from './playlistImport'
import {chooseImportMatch} from './playlistImportModel'
import {loadRecognitionUploaderAffinities} from './desktopApi'
import {getVideoParts} from './videoPages'
import {toTrack} from './collectionTrack'
import {randomUuid} from '../shared/randomUuid'

type Loose = Record<string, any>

export type NeteaseAccount = {
  /** source.id，作为 extension_service 的 sourceId */
  id: string
  /** source.credentialToken，作为 extension_service 的 credential */
  credential: string
  label: string
  nickname: string
}

export type NeteaseSong = {
  id: string
  title: string
  artists: string[]
  album?: string
  cover?: string
  durationMs?: number
  fileSize?: number
  /** 已绑定的 B 站音源 */
  bvid?: string
  cid?: number
  matchMode?: 'automatic' | 'manual'
}

export type NeteasePlaylist = {
  id: string
  name: string
  trackCount: number
  cover?: string
  creatorId?: string
  updatedAt: number
  group: 'liked' | 'created' | 'subscribed'
}

export type CloudData = {
  songs: NeteaseSong[]
  size: number
  maxSize: number
  hasMore: boolean
}

export type PlaylistDetailData = {
  id: string
  name: string
  cover?: string
  trackCount: number
  songs: NeteaseSong[]
  truncated: boolean
}

const unavailable = () => new Error('内置网易云功能需要在桌面应用中登录网易云账号')

/** 列出已登录的网易云账号（与宿主每日推荐共用同一批账号源）。 */
export async function neteaseAccounts(): Promise<NeteaseAccount[]> {
  if (!isTauri()) return []
  const sources = await listRecommendationSources()
  return sources.map(source => ({
    id: source.id,
    credential: source.credentialToken,
    label: source.name || source.nickname,
    nickname: source.nickname
  }))
}

/** 从 Tauri 后端错误中取出可读文案：Error / {message} / {error} / 纯字符串 / 兜底。 */
export function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) return cause.message
  if (cause && typeof cause === 'object') {
    const record = cause as {message?: unknown; error?: unknown; code?: unknown}
    if (typeof record.message === 'string' && record.message) return record.message
    if (typeof record.error === 'string' && record.error) return record.error
    if (typeof record.code === 'string' && record.code) return `${record.code}`
  }
  if (typeof cause === 'string' && cause) return cause
  return fallback
}

/**
 * 写入一条网易云诊断记录。
 * 宿主 Rust 仅允许 area=playback/video 落盘（sync/startup 等会被判为无效），
 * 故复用 playback + source=cloud 标识网易云数据，路由与失败原因放自由文本字段，
 * 不新增 Rust 枚举。profile 校验需要携带当前 account_session。
 */
function neteaseDiagnostic(operation: string, stepPhase: 'started' | 'succeeded' | 'failed', route: string, detail: Record<string, unknown> = {}) {
  if (!isTauri()) return
  void (async () => {
    const expectedAccountSession = await invoke<string>('account_session').catch(() => undefined)
    const event = {
      operation,
      area: 'playback',
      step: 'exchange',
      outcome: stepPhase,
      source: 'cloud',
      code: route,
      ...detail
    }
    await invoke('diagnostics_record', {event, expectedAccountSession})
  })().catch(() => undefined)
}

/** 调用宿主内置路由。params 仅放置白名单声明的动态参数。 */
async function request(account: NeteaseAccount, route: string, params: Record<string, string> = {}): Promise<Loose> {
  if (!isTauri()) throw unavailable()
  const operation = randomUuid() ?? 'netease-local'
  const started = Date.now()
  neteaseDiagnostic(operation, 'started', route, {pluginId: 'netease.cloud'})
  try {
    const result = await invoke<{status: number; data: Loose}>('extension_service', {
      route,
      sourceId: account.id,
      credential: account.credential,
      params,
      page: undefined,
      session: undefined
    })
    neteaseDiagnostic(operation, 'succeeded', route, {elapsedMs: Date.now() - started, pluginId: 'netease.cloud'})
    return result?.data ?? {}
  } catch (cause) {
    neteaseDiagnostic(operation, 'failed', route, {
      elapsedMs: Date.now() - started,
      pluginId: 'netease.cloud',
      initialCode: errorMessage(cause, '请求失败')
    })
    throw cause
  }
}

function text(value: unknown, limit = 512): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined
}

function identifier(value: unknown): string | undefined {
  const id = String(value ?? '')
  return /^\d{1,20}$/.test(id) ? id : undefined
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

/** 把网易云封面转成 https 缩略图（CSP 已放行 https:）。 */
export function coverThumbnailUrl(cover: unknown, size = 200): string | undefined {
  const raw = text(cover)
  if (!raw) return undefined
  const marker = raw.search(/[?#]/)
  const base = marker === -1 ? raw : raw.slice(0, marker)
  let path = base
  if (/^https?:\/\//i.test(path)) path = path.slice(path.indexOf('//') + 2)
  else if (path.startsWith('//')) path = path.slice(2)
  else return undefined
  const host = /^p[1-4]\.music\.126\.net\//i.exec(path)
  if (!host) return undefined
  const tail = path.slice(host[0].length)
  const separator = tail.lastIndexOf('.')
  if (separator <= 0) return undefined
  const extension = tail.slice(separator + 1).toLowerCase()
  if (!/^[\w/=.-]+$/.test(tail.slice(0, separator)) || !['jpg', 'jpeg', 'png', 'webp'].includes(extension)) return undefined
  return `https://${path}?param=${size}y${size}`
}

/** 归一化一首网易云歌曲；云盘 simpleSong / song-detail songs / 日推结构兼容。 */
export function songOf(row: Loose): NeteaseSong | undefined {
  if (!row || typeof row !== 'object') return undefined
  const id = identifier(row.id)
  const title = text(row.name)
  if (!id || !title) return undefined
  const credits = Array.isArray(row.ar) ? row.ar : Array.isArray(row.artists) ? row.artists : []
  const artists = credits.map((item: Loose) => text(item?.name)).filter(Boolean) as string[]
  const duration = row.dt ?? row.duration
  const album = row.al && typeof row.al === 'object' ? row.al : row.album
  return {
    id,
    title,
    artists: artists.length ? artists : [text(row.artist)].filter(Boolean) as string[],
    album: text(album?.name),
    cover: text(album?.picUrl),
    durationMs: Number.isSafeInteger(duration) && duration > 0 ? duration : undefined
  }
}

export function parseCloud(response: Loose): CloudData {
  const payload = response && typeof response === 'object' ? response : {}
  const rows = Array.isArray(payload.data) ? payload.data : []
  const songs: NeteaseSong[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const detail = row.simpleSong && typeof row.simpleSong === 'object' ? row.simpleSong : {}
    const song = songOf({
      ...detail,
      id: row.songId ?? detail.id,
      name: row.songName ?? detail.name,
      artist: row.artist ?? detail.artist
    })
    if (!song || seen.has(song.id)) continue
    seen.add(song.id)
    songs.push({...song, fileSize: Number.isSafeInteger(row.fileSize) && row.fileSize > 0 ? row.fileSize : undefined})
  }
  return {
    songs,
    size: count(payload.size),
    maxSize: count(payload.maxSize),
    hasMore: payload.hasMore === true
  }
}

export function parseProfile(response: Loose): {userId?: string; nickname?: string} {
  const profile = response && typeof response === 'object' ? response.profile : undefined
  return {userId: identifier(profile?.userId), nickname: text(profile?.nickname, 80)}
}

export function parsePlaylists(response: Loose, userId?: string): NeteasePlaylist[] {
  const rows = Array.isArray(response?.playlist) ? response.playlist : []
  const playlists: NeteasePlaylist[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const id = identifier(row.id)
    const name = text(row.name, 120)
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    const creatorId = identifier(row.creator?.userId)
    const group: NeteasePlaylist['group'] = Number(row.specialType) === 5
      ? 'liked'
      : userId && creatorId === String(userId) ? 'created' : 'subscribed'
    playlists.push({
      id,
      name,
      trackCount: count(row.trackCount),
      cover: text(row.coverImgUrl),
      creatorId,
      updatedAt: Number.isFinite(Number(row.updateTime)) ? Number(row.updateTime) : 0,
      group
    })
  }
  return playlists
}

export function parsePlaylistDetail(response: Loose): {id: string; name: string; cover?: string; trackCount: number; trackIds: string[]} | undefined {
  const playlist = response && typeof response === 'object' ? response.playlist : undefined
  const id = identifier(playlist?.id)
  if (!id) return undefined
  const trackIds: string[] = []
  const seen = new Set<string>()
  for (const row of playlist.trackIds ?? []) {
    const trackId = identifier(row?.id)
    if (!trackId || seen.has(trackId)) continue
    seen.add(trackId)
    trackIds.push(trackId)
  }
  return {
    id,
    name: text(playlist.name, 120) ?? '',
    cover: text(playlist.coverImgUrl),
    trackCount: count(playlist.trackCount) || trackIds.length,
    trackIds
  }
}

export function parseSongs(response: Loose): NeteaseSong[] {
  const rows = Array.isArray(response?.songs) ? response.songs : []
  const songs: NeteaseSong[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const song = songOf(row)
    if (!song || seen.has(song.id)) continue
    seen.add(song.id)
    songs.push(song)
  }
  return songs
}

export function parseDaily(response: Loose): NeteaseSong[] {
  const values = response?.data?.dailySongs ?? response?.data?.recommend ?? response?.recommend ?? response?.dailySongs
  if (!Array.isArray(values)) return []
  return parseSongs({songs: values})
}

// ---------------------------------------------------------------------------
// 高层数据接口
// ---------------------------------------------------------------------------

const CLOUD_PAGE_SIZE = 200
const CLOUD_MAX_PAGES = 25

/**
 * 分批读取云盘，每批 200 首。
 * 宿主后端对上游响应体有 2MB 上限（infrastructure/providers/netease.rs::MAX_BODY），
 * 一次性 limit=1000 会因响应体超限而失败；分批可规避该限制。
 */
export async function fetchCloud(account: NeteaseAccount): Promise<CloudData> {
  const songs: NeteaseSong[] = []
  const seen = new Set<string>()
  let size = 0
  let maxSize = 0
  let hasMore = false
  for (let page = 0; page < CLOUD_MAX_PAGES; page++) {
    const data = parseCloud(await request(account, 'netease.cloud-songs', {
      limit: String(CLOUD_PAGE_SIZE),
      offset: String(page * CLOUD_PAGE_SIZE)
    }))
    size = data.size || size
    maxSize = data.maxSize || maxSize
    hasMore = data.hasMore
    for (const song of data.songs) {
      if (seen.has(song.id)) continue
      seen.add(song.id)
      songs.push(song)
    }
    // 本批为空，或没有更多，或已累计到足够多，停止
    if (!data.songs.length || !data.hasMore) break
  }
  return {songs, size, maxSize, hasMore}
}

export async function fetchProfile(account: NeteaseAccount): Promise<{userId?: string; nickname?: string}> {
  return parseProfile(await request(account, 'netease.account-profile'))
}

export async function fetchPlaylists(account: NeteaseAccount): Promise<NeteasePlaylist[]> {
  const profile = await fetchProfile(account)
  if (!profile.userId) throw new Error('请重新登录网易云账号')
  return parsePlaylists(await request(account, 'netease.user-playlists', {uid: profile.userId}), profile.userId)
}

const SONG_BATCH = 300
const MAX_TRACKS = 2000

export async function fetchPlaylistSongs(account: NeteaseAccount, playlistId: string): Promise<PlaylistDetailData> {
  if (!/^\d{1,20}$/.test(playlistId)) throw new Error('歌单参数无效')
  const detail = parsePlaylistDetail(await request(account, 'netease.playlist-detail', {id: playlistId}))
  if (!detail) throw new Error('歌单不存在或没有访问权限')
  const ids = detail.trackIds.slice(0, MAX_TRACKS)
  const songs: NeteaseSong[] = []
  const seen = new Set<string>()
  for (let index = 0; index < ids.length; index += SONG_BATCH) {
    const batch = ids.slice(index, index + SONG_BATCH)
    const c = JSON.stringify(batch.map(id => ({id: Number(id)})))
    for (const song of parseSongs(await request(account, 'netease.song-detail', {c}))) {
      if (seen.has(song.id)) continue
      seen.add(song.id)
      songs.push(song)
    }
  }
  return {
    id: detail.id,
    name: detail.name,
    cover: detail.cover,
    trackCount: detail.trackCount,
    songs,
    truncated: detail.trackIds.length > ids.length
  }
}

export async function fetchDaily(account: NeteaseAccount): Promise<NeteaseSong[]> {
  return parseDaily(await request(account, 'netease.daily-songs'))
}

// ---------------------------------------------------------------------------
// 绑定持久化：songId -> {bvid, cid, mode}
// ---------------------------------------------------------------------------

type Binding = {bvid: string; cid: number; mode: 'automatic' | 'manual'}

const bindingKey = (accountId: string) => `neteaseCloud.bindings.${accountId}`

export function readBindings(accountId: string): Record<string, Binding> {
  try {
    const raw = localStorage.getItem(bindingKey(accountId))
    return raw ? JSON.parse(raw) as Record<string, Binding> : {}
  } catch {
    return {}
  }
}

function writeBindings(accountId: string, bindings: Record<string, Binding>) {
  try {
    localStorage.setItem(bindingKey(accountId), JSON.stringify(bindings))
  } catch {
    // 存储不可用时仅保留内存态
  }
}

/** 用已保存的 bvid/cid 还原可播放 Track。 */
export async function trackFromBinding(binding: Binding): Promise<Track | undefined> {
  const detail = await getVideoParts(binding.bvid)
  const part = detail.parts.find(item => item.cid === binding.cid) ?? detail.parts[0]
  return part ? toTrack(detail, part) : undefined
}

const toImportSong = (song: NeteaseSong): ImportSong => ({
  sourceId: `netease:${song.id}`,
  title: song.title,
  artists: song.artists,
  durationSeconds: song.durationMs ? Math.round(song.durationMs / 1000) : undefined,
  album: song.album,
  coverUrl: coverThumbnailUrl(song.cover)
})

/** 复用宿主导入引擎自动匹配一首网易云歌曲到 B 站音源。 */
export async function matchSong(account: NeteaseAccount, song: NeteaseSong, signal: AbortSignal): Promise<Track | undefined> {
  const target = toImportSong(song)
  const choices = await findImportCandidates(target, signal, undefined, {
    uploaderAffinities: await loadRecognitionUploaderAffinities()
  })
  if (signal.aborted) return undefined
  const choice = chooseImportMatch(target, choices)
  if (!choice) return undefined
  const binding: Binding = {
    bvid: choice.track.source.bvid,
    cid: choice.track.source.cid,
    mode: 'automatic'
  }
  const bindings = readBindings(account.id)
  bindings[song.id] = binding
  writeBindings(account.id, bindings)
  return choice.track
}

/** 把内存歌曲应用已保存的绑定（用于列表展示匹配状态）。 */
export function applyBindings(songs: NeteaseSong[], accountId: string): NeteaseSong[] {
  const bindings = readBindings(accountId)
  return songs.map(song => {
    const binding = bindings[song.id]
    return binding ? {...song, bvid: binding.bvid, cid: binding.cid, matchMode: binding.mode} : song
  })
}
