import {songOf} from './cloud.js'

function text(value, limit = 512) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined
}

function identifier(value) {
  const id = String(value ?? '')
  return /^\d{1,20}$/.test(id) ? id : undefined
}

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

/** netease.account-profile → 登录账号的 uid 与昵称。 */
export function parseProfile(response) {
  const profile = response && typeof response === 'object' ? response.profile : undefined
  return {userId: identifier(profile?.userId), nickname: text(profile?.nickname, 80)}
}

/**
 * netease.user-playlists → 我喜欢的音乐、自建歌单、收藏的歌单。
 * specialType 5 是「我喜欢的音乐」，creator.userId 与本人一致即为自建。
 */
export function parsePlaylists(response, userId) {
  const rows = Array.isArray(response?.playlist) ? response.playlist : []
  const liked = []
  const created = []
  const subscribed = []
  const seen = new Set()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const id = identifier(row.id)
    const name = text(row.name, 120)
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    const item = {
      id,
      name,
      trackCount: count(row.trackCount),
      cover: text(row.coverImgUrl),
      creatorId: identifier(row.creator?.userId),
      updatedAt: Number.isFinite(Number(row.updateTime)) ? Number(row.updateTime) : 0
    }
    if (Number(row.specialType) === 5) liked.push(item)
    else if (userId && item.creatorId === String(userId)) created.push(item)
    else subscribed.push(item)
  }
  return {liked: liked[0], created, subscribed}
}

/** netease.playlist-detail → 歌单元信息与完整曲目 id 列表（trackIds 不受登录态截断）。 */
export function parsePlaylistDetail(response) {
  const playlist = response && typeof response === 'object' ? response.playlist : undefined
  const id = identifier(playlist?.id)
  if (!id) return undefined
  const trackIds = []
  const seen = new Set()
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
    specialType: Number(playlist.specialType) || 0,
    trackIds
  }
}

/** netease.song-detail → 歌曲列表，保持接口返回顺序。 */
export function parseSongs(response) {
  const rows = Array.isArray(response?.songs) ? response.songs : []
  const songs = []
  const seen = new Set()
  for (const row of rows) {
    const song = songOf(row)
    if (!song || seen.has(song.id)) continue
    seen.add(song.id)
    songs.push(song)
  }
  return songs
}

/** 把 id 列表切成宿主单次请求可接受的长度，避免一次响应过大。 */
export function idBatches(ids, size) {
  const batches = []
  for (let index = 0; index < ids.length; index += size) batches.push(ids.slice(index, index + size))
  return batches
}
