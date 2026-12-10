function text(value, limit = 512) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined
}

function bytes(value) {
  const number = typeof value === 'string' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 ? number : 0
}

/**
 * 网易云封面走 p1–p4.music.126.net，转成 https 缩略图地址。
 * 只有符合宿主 http.request 白名单的形状才返回，其余交给调用方回退。
 */
export function coverThumbnailUrl(cover) {
  const raw = String(cover ?? '')
  const marker = raw.search(/[?#]/)
  const base = marker === -1 ? raw : raw.slice(0, marker)
  if (marker !== -1 && /\s/.test(raw.slice(marker + 1))) return undefined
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
  return `https://${path}?param=200y200`
}

/**
 * 归一化一首网易云歌曲。云盘的 simpleSong、song-detail 的 songs[] 结构一致，
 * 都带 {id, name, dt, ar[].name, al.name, al.picUrl}；旧接口用 artists / album 命名。
 */
export function songOf(row) {
  if (!row || typeof row !== 'object') return undefined
  const id = String(row.id ?? '')
  if (!/^\d{1,20}$/.test(id)) return undefined
  const title = text(row.name)
  if (!title) return undefined
  const credits = Array.isArray(row.ar) ? row.ar : Array.isArray(row.artists) ? row.artists : []
  const artists = credits.map(item => text(item?.name)).filter(Boolean)
  const duration = row.dt ?? row.duration
  const album = row.al && typeof row.al === 'object' ? row.al : row.album
  return {
    id,
    title,
    artists: artists.length ? artists : [text(row.artist)].filter(Boolean),
    album: text(album?.name),
    durationMs: Number.isSafeInteger(duration) && duration > 0 ? duration : undefined,
    cover: text(album?.picUrl)
  }
}

/**
 * 解析 netease.cloud-songs 路由返回体。
 * 已由宿主按字段白名单投影，形如 {code, data: [...], size, maxSize, hasMore}。
 */
export function parseCloud(response) {
  const payload = response && typeof response === 'object' ? response : {}
  const rows = Array.isArray(payload.data) ? payload.data : []
  const songs = []
  const seen = new Set()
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
  return {songs, size: bytes(payload.size), maxSize: bytes(payload.maxSize), hasMore: payload.hasMore === true}
}

export function mergeBindings(songs, bindings) {
  return songs.map(song => {
    const choice = bindings[song.id]
    return choice?.bvid ? {...song, ...choice} : song
  })
}

export function identity(song) {
  const {title, artists, album, durationMs} = song
  return {title, artists, ...(album ? {album} : {}), ...(durationMs ? {durationMs} : {})}
}
