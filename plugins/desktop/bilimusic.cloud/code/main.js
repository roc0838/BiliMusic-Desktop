import {PluginError} from '@bilimusic/plugin-sdk'
import {coverThumbnailUrl, identity, mergeBindings, parseCloud} from './cloud.js'
import {idBatches, parsePlaylistDetail, parsePlaylists, parseProfile, parseSongs} from './library.js'

const VIEW = 'cloud'
const CACHE_TTL = 5 * 60_000
const LIBRARY_TTL = 10 * 60_000
const PLAYLIST_TTL = 10 * 60_000
const SONG_BATCH = 300
const MAX_TRACKS = 2000
const MAX_PLAYLIST_ENRICHMENTS = 199
const PAUSE = 300
const PREFERENCE = 'source-selection-v1'

export function activate(sdk) {
  const connections = new Map()
  const windows = new Map()
  const refreshing = new Map()
  let preferenceTime = 0

  sdk.commands.bind('open', () => sdk.views.open(VIEW))
  sdk.views.on('slotVisibilityChanged', ({value}) => {
    if (value.id !== VIEW || !value.visible) return
    return sdk.views.publishSlot(VIEW, {
      title: '云盘与收藏',
      description: '网易云音乐',
      action: {command: 'open'}
    })
  })
  sdk.views.on('closed', ({value}) => {
    if (value.id !== VIEW) return
    const current = windows.get(value.instance)
    if (current) {
      closeReplacement(current)
      current.abort.abort()
    }
    windows.delete(value.instance)
  })

  function opts(connection) {
    return {partition: {connection}}
  }

  async function sources() {
    const rows = await sdk.accounts.list('netease')
    const choices = []
    for (const connection of rows) {
      const {ref, label, state} = connection
      const stored = (await sdk.storage.get([PREFERENCE], opts(ref)))[0]?.value
      if (stored?.removed) continue
      choices.push({ref, label: stored?.label || label, state, chosen: Number(stored?.selectedAt) || 0, connection})
    }
    connections.clear()
    for (const item of choices) connections.set(item.ref, item.connection)
    const preferred = choices.reduce((best, item) => item.chosen > (best?.chosen ?? 0) ? item : best, undefined)
    preferenceTime = Math.max(preferenceTime, preferred?.chosen ?? 0)
    return choices.map(({ref, label, state}) => ({ref, label, state, ...(ref === preferred?.ref && {preferred: true})}))
  }

  async function select(connection) {
    if (!connections.has(connection)) throw new PluginError('stale_context', '账号连接已失效。')
    preferenceTime = Math.max(Date.now(), preferenceTime + 1)
    await changeSource(connection, {selectedAt: preferenceTime})
  }

  async function changeSource(connection, change, clear = false) {
    const partition = opts(connection)
    for (let attempt = 0; attempt < 2; attempt++) {
      const rows = await sdk.storage.get(clear ? [PREFERENCE, 'cloud', 'bindings', 'library'] : [PREFERENCE], partition)
      const old = rows.find(row => row.key === PREFERENCE)
      if (old?.value?.removed && change.removed !== false) throw new PluginError('stale_context', '云盘账号已移除，请重新登录。')
      const expected = Object.fromEntries(rows.map(row => [row.key, row.revision]))
      expected[PREFERENCE] = old?.revision ?? null
      if (clear) for (const key of ['cloud', 'bindings', 'library']) expected[key] ??= null
      try {
        await sdk.storage.commit({
          ...partition,
          expected,
          set: {[PREFERENCE]: {...old?.value, ...change}},
          ...(clear && {delete: ['cloud', 'bindings', 'library']})
        })
        return
      } catch (error) {
        if (error?.code !== 'conflict' || attempt === 1) throw error
      }
    }
  }

  async function manageSource(input) {
    const {connection, action} = input
    if (!connections.has(connection)) throw new PluginError('stale_context', '账号连接已失效。')
    if (action === 'rename') {
      const label = typeof input.label === 'string' ? input.label.trim() : ''
      if (label.length > 40 || [...label].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
        throw new PluginError('invalid_argument', '名称最多 40 个字。')
      }
      await changeSource(connection, {label})
    } else if (action === 'clear' || action === 'remove') {
      for (const [window, current] of windows) {
        if (current.connection !== connection) continue
        closeReplacement(current)
        current.abort.abort()
        windows.delete(window)
      }
      await changeSource(connection, action === 'remove' ? {label: '', selectedAt: 0, removed: true} : {}, true)
    } else {
      throw new PluginError('invalid_argument', '请选择云盘账号操作。')
    }
    return sources()
  }

  function state(window) {
    if (!windows.has(window)) {
      windows.set(window, {
        abort: new AbortController(),
        tracks: new Map(),
        attempted: new Set(),
        playlists: new Map(),
        songs: [],
        kind: 'cloud'
      })
    }
    return windows.get(window)
  }

  function selected(window) {
    const current = state(window)
    if (!current.connection || !connections.has(current.connection)) throw new Error('先选择网易云账号')
    return current
  }

  /** 任何一次列表读取都要同步到 current，后续播放、队列、匹配都以它为准。 */
  function adopt(current, songs, kind, playlistId) {
    current.songs = songs
    current.kind = kind
    current.playlistId = playlistId
  }

  function fetchCloud(connection) {
    if (!refreshing.has(connection)) {
      const request = sdk.accounts.request({route: 'netease.cloud-songs', connection})
        .then(result => parseCloud(result.data))
        .finally(() => refreshing.delete(connection))
      refreshing.set(connection, request)
    }
    return refreshing.get(connection)
  }

  function itemsOf(snapshot, bindings) {
    return snapshot?.songs ? mergeBindings(snapshot.songs, bindings) : []
  }

  async function load(window, connection, force = false) {
    if (!connections.has(connection)) throw new Error('账号连接已失效')
    const current = state(window)
    closeReplacement(current)
    if (current.connection !== connection) {
      current.abort.abort()
      current.abort = new AbortController()
      current.tracks.clear()
      current.attempted.clear()
      current.playlists.clear()
    }
    current.connection = connection
    const signal = current.abort.signal
    const partition = opts(connection)
    const rows = await sdk.storage.get(['cloud', 'bindings'], partition, {signal})
    const cached = rows.find(row => row.key === 'cloud')
    const bindings = rows.find(row => row.key === 'bindings')?.value ?? {}
    signal.throwIfAborted()
    const snapshot = cached?.value

    if (!force && snapshot) {
      const fresh = Date.now() - (snapshot.fetchedAt ?? 0) < CACHE_TTL
      const items = itemsOf(snapshot, bindings)
      adopt(current, items, 'cloud')
      return {
        items,
        size: snapshot.size ?? 0,
        maxSize: snapshot.maxSize ?? 0,
        hasMore: snapshot.hasMore === true,
        fetchedAt: snapshot.fetchedAt,
        status: fresh ? 'ready' : 'stale'
      }
    }

    try {
      const result = await fetchCloud(connection)
      signal.throwIfAborted()
      const fresh = {...result, fetchedAt: Date.now()}
      const latest = (await sdk.storage.get(['cloud'], partition, {signal}))[0]
      signal.throwIfAborted()
      await sdk.storage.commit({...partition, set: {cloud: fresh}, expected: {cloud: latest?.revision ?? null}}, {signal})
      signal.throwIfAborted()
      current.attempted.clear()
      const latestBindings = (await sdk.storage.get(['bindings'], partition, {signal}))[0]?.value ?? bindings
      signal.throwIfAborted()
      const items = itemsOf(fresh, latestBindings)
      adopt(current, items, 'cloud')
      return {
        items,
        size: fresh.size,
        maxSize: fresh.maxSize,
        hasMore: fresh.hasMore,
        fetchedAt: fresh.fetchedAt,
        status: fresh.songs.length ? 'ready' : 'empty'
      }
    } catch (error) {
      signal.throwIfAborted()
      const items = itemsOf(snapshot, bindings)
      adopt(current, items, 'cloud')
      return {
        items,
        size: snapshot?.size ?? 0,
        maxSize: snapshot?.maxSize ?? 0,
        hasMore: snapshot?.hasMore === true,
        fetchedAt: snapshot?.fetchedAt,
        status: items.length ? 'stale' : (error?.code ?? 'error')
      }
    }
  }

  function groupsOf(snapshot) {
    return {liked: snapshot.liked, created: snapshot.created ?? [], subscribed: snapshot.subscribed ?? []}
  }

  async function loadLibrary(window, connection, force = false) {
    if (!connections.has(connection)) throw new Error('账号连接已失效')
    const current = state(window)
    const signal = current.abort.signal
    const partition = opts(connection)
    const rows = await sdk.storage.get(['library'], partition, {signal})
    signal.throwIfAborted()
    const snapshot = rows.find(row => row.key === 'library')?.value

    if (!force && snapshot) {
      const fresh = Date.now() - (snapshot.fetchedAt ?? 0) < LIBRARY_TTL
      return {
        userId: snapshot.userId,
        nickname: snapshot.nickname,
        ...groupsOf(snapshot),
        fetchedAt: snapshot.fetchedAt,
        status: fresh ? 'ready' : 'stale'
      }
    }

    try {
      const profile = snapshot?.userId
        ? {userId: snapshot.userId, nickname: snapshot.nickname}
        : await (async () => parseProfile((await sdk.accounts.request({route: 'netease.account-profile', connection})).data))()
      signal.throwIfAborted()
      if (!profile.userId) throw new PluginError('auth_required', '请重新连接网易云账号。')
      const result = await sdk.accounts.request({route: 'netease.user-playlists', connection, params: {uid: profile.userId}})
      signal.throwIfAborted()
      const groups = parsePlaylists(result.data, profile.userId)
      const stored = {userId: profile.userId, nickname: profile.nickname, ...groups, fetchedAt: Date.now()}
      const latest = (await sdk.storage.get(['library'], partition, {signal}))[0]
      signal.throwIfAborted()
      await sdk.storage.commit({...partition, set: {library: stored}, expected: {library: latest?.revision ?? null}}, {signal})
      signal.throwIfAborted()
      const empty = !groups.liked && !groups.created.length && !groups.subscribed.length
      return {userId: stored.userId, nickname: stored.nickname, ...groups, fetchedAt: stored.fetchedAt, status: empty ? 'empty' : 'ready'}
    } catch (error) {
      signal.throwIfAborted()
      if (!snapshot) throw error
      return {
        userId: snapshot.userId,
        nickname: snapshot.nickname,
        ...groupsOf(snapshot),
        fetchedAt: snapshot.fetchedAt,
        status: 'stale'
      }
    }
  }

  /** 歌单曲目只保留在内存：一个歌单可达两千首，写入 2 MB 的账号存储会挤掉其它缓存。 */
  function rememberPlaylist(current, id, result) {
    current.playlists.delete(id)
    current.playlists.set(id, result)
    for (const key of current.playlists.keys()) {
      if (current.playlists.size <= 6) break
      current.playlists.delete(key)
    }
  }

  async function loadPlaylist(window, connection, input, force = false) {
    if (!connections.has(connection)) throw new Error('账号连接已失效')
    const id = String(input?.id ?? '')
    if (!/^\d{1,20}$/.test(id)) throw new PluginError('invalid_argument', '歌单参数无效。')
    const current = state(window)
    const signal = current.abort.signal
    const cached = current.playlists.get(id)
    if (!force && cached && Date.now() - cached.fetchedAt < PLAYLIST_TTL) {
      adopt(current, cached.items, 'playlist', id)
      return {...cached, status: 'ready'}
    }

    const bindings = (await sdk.storage.get(['bindings'], opts(connection), {signal}))[0]?.value ?? {}
    signal.throwIfAborted()
    try {
      const detail = parsePlaylistDetail((await sdk.accounts.request({route: 'netease.playlist-detail', connection, params: {id}})).data)
      signal.throwIfAborted()
      if (!detail) throw new PluginError('not_found', '歌单不存在或没有访问权限。')
      const trackIds = detail.trackIds.slice(0, MAX_TRACKS)
      const songs = []
      for (const batch of idBatches(trackIds, SONG_BATCH)) {
        signal.throwIfAborted()
        const c = JSON.stringify(batch.map(trackId => ({id: Number(trackId)})))
        const result = await sdk.accounts.request({route: 'netease.song-detail', connection, params: {c}})
        signal.throwIfAborted()
        songs.push(...parseSongs(result.data))
      }
      const items = mergeBindings(songs, bindings)
      const loaded = {
        id,
        name: detail.name,
        cover: detail.cover,
        trackCount: detail.trackCount,
        truncated: detail.trackIds.length > trackIds.length,
        items,
        fetchedAt: Date.now(),
        status: items.length ? 'ready' : 'empty'
      }
      rememberPlaylist(current, id, loaded)
      adopt(current, items, 'playlist', id)
      return loaded
    } catch (error) {
      signal.throwIfAborted()
      if (!cached) throw error
      adopt(current, cached.items, 'playlist', id)
      return {...cached, status: 'stale'}
    }
  }

  function boundedBindings(bindings) {
    const sorted = Object.entries(bindings).sort(([, a], [, b]) => Number(b.matchMode === 'manual') - Number(a.matchMode === 'manual') || b.at - a.at)
    return Object.fromEntries(sorted.slice(0, 2000))
  }

  async function persist(current, song, track, mode, signal = current.abort.signal) {
    const partition = opts(current.connection)
    for (let attempt = 0; attempt < 2; attempt++) {
      const base = (await sdk.storage.get(['bindings'], partition, {signal}))[0]
      const map = Object.assign(Object.create(null), base?.value)
      if (mode === 'automatic' && map[song.id]?.matchMode === 'manual') return false
      map[song.id] = {bvid: track.source.videoId, cid: Number(track.source.partId) || null, matchMode: mode, at: Date.now()}
      try {
        await sdk.storage.commit({...partition, set: {bindings: boundedBindings(map)}, expected: {bindings: base?.revision ?? null}}, {signal})
        signal.throwIfAborted()
        current.tracks.set(song.id, track)
        Object.assign(song, map[song.id])
        return true
      } catch (error) {
        if (error?.code !== 'conflict' || attempt === 1) throw error
      }
    }
  }

  function findSong(current, id) {
    const song = current.songs?.find(song => song.id === id)
    if (!song) throw new Error('歌曲已失效')
    return song
  }

  function closeReplacement(current) {
    current.replacement?.abort.abort()
    current.replacement = undefined
  }

  function activeReplacement(current, input) {
    const search = current.replacement
    if (!search || search.id !== input.id || search.operation !== input.operation) {
      throw new PluginError('stale_context', '搜索结果已失效，请重新搜索。')
    }
    return search
  }

  async function resolveBinding(current, song, options) {
    const existing = current.tracks.get(song.id)
    if (existing && existing.source.videoId === song.bvid && String(existing.source.partId) === String(song.cid || existing.source.partId)) return existing
    if (!song.bvid) return
    const result = await sdk.catalog.resolve({source: {provider: 'bilibili', videoId: song.bvid, ...(song.cid ? {partId: String(song.cid)} : {})}}, options)
    options.signal.throwIfAborted()
    const track = result.tracks[0]
    if (!track) return
    current.tracks.set(song.id, track)
    return track
  }

  async function trackFor(current, song) {
    const options = {signal: current.abort.signal}
    const bound = await resolveBinding(current, song, options)
    if (bound || song.matchMode === 'manual') return bound
    const match = await sdk.catalog.matchExternal(identity(song), {origin: {provider: 'netease', recordId: song.id, connection: current.connection}}, options)
    options.signal.throwIfAborted()
    if (match.decision !== 'matched' || !match.chosen) return null
    const track = match.candidates.find(item => item.track.ref === match.chosen)?.track
    return track && await persist(current, song, track, 'automatic') ? track : null
  }

  async function matchedEntries(current) {
    const options = {signal: current.abort.signal}
    const entries = []
    const seen = new Set()
    for (const song of current.songs ?? []) {
      if (!song.bvid) continue
      const track = await resolveBinding(current, song, options).catch(error => {
        if (error?.code === 'not_found') return undefined
        throw error
      })
      if (!track || seen.has(track.ref)) continue
      seen.add(track.ref)
      entries.push({track, song})
    }
    return entries
  }

  async function playSongs(current, id) {
    const {signal} = current.abort
    if (id) {
      const song = findSong(current, id)
      const track = await trackFor(current, song)
      if (!track) return 0
      const enrich = await enrichment(current, [{track, song}], signal)
      signal.throwIfAborted()
      await sdk.player.run({kind: 'play', tracks: [track.ref], ...(enrich.length && {enrich})}, {signal})
      return 1
    }
    const entries = await matchedEntries(current)
    if (!entries.length) return 0
    const enrich = await enrichment(current, entries, signal)
    signal.throwIfAborted()
    await sdk.player.run({kind: 'play', tracks: entries.map(({track}) => track.ref), ...(enrich.length && {enrich})}, {signal})
    return entries.length
  }

  async function enrichment(current, entries, signal) {
    // 列表可能有上千首，播放全部时逐首取证会拖慢起播；只对少量曲目做补全。
    if (entries.length > 40) return []
    const info = await sdk.host.getInfo()
    signal.throwIfAborted()
    const fields = ['metadata', 'lyrics'].filter(field => info.capabilities[field + '.write']?.granted)
    if (!fields.length) return []
    const actions = new Map()
    for (const {track, song} of entries) {
      signal.throwIfAborted()
      if (current.tracks.get(song.id) !== track) continue
      const proof = await sdk.catalog.matchExternal(identity(song), {
        origin: {provider: 'netease', recordId: song.id, connection: current.connection},
        candidate: track.ref
      }, {signal}).catch(() => null)
      signal.throwIfAborted()
      if (proof?.enrichmentEvidence && proof.revision) {
        actions.set(track.ref, {track: track.ref, evidence: proof.enrichmentEvidence, revision: proof.revision, fields})
      }
    }
    return entries.map(({track}) => actions.get(track.ref)).filter(Boolean)
  }

  sdk.views.handle(VIEW, {
    sources,
    select(input) {
      return select(input.connection)
    },
    manageSource,
    async connect() {
      const connection = await sdk.accounts.connect('netease')
      preferenceTime = Math.max(Date.now(), preferenceTime + 1)
      await changeSource(connection.ref, {removed: false, selectedAt: preferenceTime})
      return sources()
    },
    load(input, window) {
      return load(window, input.connection, input.force === true)
    },
    library(input, window) {
      return loadLibrary(window, input.connection, input.force === true)
    },
    openPlaylist(input, window) {
      return loadPlaylist(window, input.connection, input, input.force === true)
    },
    async cover(id, window) {
      const current = selected(window)
      const song = findSong(current, id)
      const {signal} = current.abort
      const fallback = current.tracks.get(id)?.artwork
      const references = []
      const url = coverThumbnailUrl(song.cover)
      if (url) {
        try {
          references.push(await sdk.views.referenceArtwork({url}, {signal}))
        } catch (error) {
          if (error?.code !== 'permission_denied') throw error
        }
      }
      if (signal.aborted) return []
      if (fallback) references.push(fallback)
      return references
    },
    async coverUrl(input, window) {
      const {signal} = selected(window).abort
      const url = coverThumbnailUrl(input?.url)
      if (!url) return []
      try {
        const reference = await sdk.views.referenceArtwork({url}, {signal})
        return signal.aborted ? [] : [reference]
      } catch (error) {
        if (error?.code === 'permission_denied') return []
        throw error
      }
    },
    async match(input, window) {
      const current = selected(window)
      const song = findSong(current, input.id)
      const track = await trackFor(current, song)
      return track ? {title: track.title} : null
    },
    async matchAll(_input, window) {
      const current = selected(window)
      if (current.matchingAll) throw new PluginError('busy', '正在匹配歌曲。')
      const signal = current.abort.signal
      current.matchingAll = signal
      try {
        await current.matching
        signal.throwIfAborted()
        const pending = (current.songs ?? []).filter(song => !song.bvid && !current.attempted.has(song.id))
        let count = 0
        for (const song of pending.slice(0, 25)) {
          signal.throwIfAborted()
          current.attempted.add(song.id)
          const track = await trackFor(current, song).catch(error => {
            if (error?.code === 'rate_limited') throw error
            signal.throwIfAborted()
            return null
          })
          if (track) {
            count++
            await sdk.views.post(window, 'matched', {id: song.id, title: track.title, available: true})
          }
          await new Promise(resolve => setTimeout(resolve, PAUSE))
        }
        const remaining = (current.songs ?? []).filter(song => !song.bvid && !current.attempted.has(song.id)).length
        return {count, remaining}
      } finally {
        if (current.matchingAll === signal) current.matchingAll = undefined
      }
    },
    async search(input, window) {
      const current = selected(window)
      findSong(current, input.id)
      if (!input.cursor) {
        const query = typeof input.query === 'string' ? input.query.trim() : ''
        if (!query || query.length > 512 || !Number.isSafeInteger(input.operation)) throw new PluginError('invalid_argument', '请输入有效的搜索词。')
        closeReplacement(current)
        current.replacement = {id: input.id, operation: input.operation, query, abort: new AbortController(), candidates: new Set(), choices: new Map()}
      }
      const search = activeReplacement(current, input)
      if (input.cursor && input.cursor !== search.next) throw new PluginError('stale_context', '搜索结果已失效，请重新搜索。')
      const {signal} = search.abort
      const results = await sdk.catalog.search({kind: 'video', query: search.query, ...(input.cursor && {cursor: input.cursor})}, {signal})
      signal.throwIfAborted()
      search.next = results.next
      const items = []
      for (const {candidate, title, uploader, durationMs, playCount, artwork} of results.items) {
        if (search.candidates.has(candidate)) continue
        search.candidates.add(candidate)
        items.push({candidate, title, uploader, durationMs, playCount, artwork})
      }
      return {items, next: search.next}
    },
    async parts(input, window) {
      const current = selected(window)
      const search = activeReplacement(current, input)
      const song = findSong(current, input.id)
      if (!search.candidates.has(input.candidate)) throw new PluginError('stale_context', '候选视频已失效。')
      const {signal} = search.abort
      const result = await sdk.catalog.resolve({candidate: input.candidate}, {signal})
      signal.throwIfAborted()
      search.choices = new Map(result.tracks.map(track => [track.ref, track]))
      if (input.preview && result.tracks.length === 1) await sdk.player.run({kind: 'play', tracks: [result.tracks[0].ref]}, {signal})
      return result.tracks.map(({ref, title, durationMs, source}) => ({
        ref,
        title,
        durationMs,
        selected: source.videoId === song.bvid && String(source.partId) === String(song.cid)
      }))
    },
    async bind(input, window) {
      const current = selected(window)
      const search = activeReplacement(current, input)
      const track = search.choices.get(input.ref)
      if (!track) throw new PluginError('stale_context', '候选视频已失效。')
      await persist(current, findSong(current, input.id), track, 'manual', search.abort.signal)
      return {title: track.title, bvid: track.source.videoId, cid: Number(track.source.partId) || null}
    },
    async preview(input, window) {
      const search = activeReplacement(selected(window), input)
      const track = search.choices.get(input.ref)
      if (!track) throw new PluginError('stale_context', '候选视频已失效。')
      await sdk.player.run({kind: 'play', tracks: [track.ref]}, {signal: search.abort.signal})
    },
    closeReplacement(input, window) {
      const current = windows.get(window)
      if (current?.replacement?.operation === input.operation) closeReplacement(current)
    },
    play(input, window) {
      return playSongs(selected(window), input?.id)
    },
    async queue(input, window) {
      const current = selected(window)
      const {signal} = current.abort
      let entries
      if (input?.id) {
        const song = findSong(current, input.id)
        const track = await trackFor(current, song)
        entries = track ? [{track, song}] : []
      } else {
        entries = await matchedEntries(current)
      }
      signal.throwIfAborted()
      if (entries.length) {
        const enrich = await enrichment(current, entries, signal)
        const player = await sdk.player.getState()
        signal.throwIfAborted()
        await sdk.player.editQueue({
          revision: player.queueRevision,
          edit: {kind: 'add', tracks: entries.map(({track}) => track.ref), ...(enrich.length && {enrich})}
        }, {signal})
      }
      return entries.length
    },
    async addToPlaylist(input, window) {
      const current = selected(window)
      const {signal} = current.abort
      let entries
      if (input?.id) {
        const song = findSong(current, input.id)
        const track = await trackFor(current, song)
        entries = track ? [{track, song}] : []
      } else {
        entries = await matchedEntries(current)
      }
      signal.throwIfAborted()
      if (!entries.length) return 0
      const playlist = await sdk.library.choosePlaylist({allowCreate: true}, {signal})
      if (!playlist) throw new PluginError('user_cancelled', '已取消选择歌单。')
      const enrich = await enrichment(current, entries, signal)
      const prepared = enrich.slice(0, MAX_PLAYLIST_ENRICHMENTS).map(action => ({kind: 'track.enrich', ...action, skipIfChanged: true}))
      const result = await sdk.library.commit({
        operationId: `cloud-${Date.now()}-${window}`,
        actions: [...prepared, {kind: 'playlist.add', playlist: playlist.ref, revision: playlist.revision, tracks: entries.map(({track}) => track.ref)}]
      }, {signal})
      const addition = result.applied.find(item => item.index === prepared.length)
      if (!addition) {
        const error = result.rejected.find(item => item.code !== 'cancelled')
        throw new PluginError(error?.code ?? 'conflict', '歌单未更新，请重新选择后再试。')
      }
      if (addition.items) {
        const failed = addition.items.filter(item => item.code)
        if (failed.length) throw new PluginError(failed[0].code, `有 ${failed.length} 个视频未能加入 B 站收藏夹。`)
        return addition.items.length
      }
      return entries.length
    }
  })
}
