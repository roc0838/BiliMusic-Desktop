import {adoptSeasonQueue, logicalPlaybackIdentity, playbackIntent, playbackRates, seasonPlaybackQueue, updatePlaybackQueue, usePlayerStore} from '../player/playerStore'
import {getVideoParts, loadRecognitionUploaderAffinities, searchLyrics, searchMetadataCatalog} from '../../services/desktopApi'
import {isUnavailableBiliVideo} from '../../services/biliRequestStatus'
import {findImportCandidates, searchReplacementVideos} from '../../services/playlistImport'
import {rankImportSongCandidates} from '../../services/externalSongMatch'
import {candidateLines} from '../../domain/lrc'
import {applyEnrichment, issueEnrichment, resolveEnrichment} from './externalEvidence'
import {toTrack} from '../../services/collectionTrack'
import {getSeason, seasonTracks} from '../../services/mediaSources'
import {listOfficialChapters, readSavedChapters, writeSavedChapters, type SavedChapter, type SavedChapterSnapshot} from '../../services/playbackChapters'
import {withTrackTitle} from '../../domain/sourceTitle'
import type {Track} from '../../domain/track'
import type {LyricLine} from '../../domain/lyrics'
import type {Season} from '../../domain/bilibili'
import {type Call, type PluginSession, confirm, failure, integer, list, page, record, requireAction, string} from './context'

export type Handler = (session: PluginSession, call: Call) => unknown
type VideoReference = {bvid: string; cid?: number; page?: number}
type ChapterDraft = {track: Track; identity: string; base: SavedChapterSnapshot; durationMs: number}
type SongOrigin = {title: string; artists: string[]; album?: string; durationMs?: number}

export function artwork(session: PluginSession, source?: string) {
  if (!source || !/^https:\/\//i.test(source)) return undefined
  return session.handle('artwork', source, source)
}

export function trackInfo(session: PluginSession, track: Track) {
  return {
    ref: session.handle('track', track, track.id),
    title: withTrackTitle(track).displayTitle ?? track.title,
    artist: track.artist,
    album: track.album,
    artwork: artwork(session, track.coverUrl),
    durationMs: Math.round(track.durationSeconds * 1000),
    source: {provider: 'bilibili', videoId: track.source.bvid, partId: String(track.source.cid), part: track.source.page}
  }
}

function collectionInfo(session: PluginSession, season: Pick<Season, 'summary'>, itemCount?: number) {
  const {summary} = season
  return {
    ref: session.handle('collection', summary, `${summary.uploaderId}:${summary.id}`),
    source: {provider: 'bilibili', kind: 'season', creatorId: String(summary.uploaderId), collectionId: String(summary.id)},
    title: summary.title,
    itemCount,
    artwork: artwork(session, summary.coverUrl)
  }
}

function videoReference(raw: unknown): VideoReference {
  const source = record(raw)
  if (source.provider !== 'bilibili' || !/^BV[\dA-Za-z]{10}$/.test(string(source.videoId, 12))) failure('unsupported', '不支持这个视频来源')
  return {bvid: source.videoId as string, cid: source.partId === undefined ? undefined : integer(Number(string(source.partId)), 1), page: source.part === undefined ? undefined : integer(source.part, 1)}
}

const bareVideoPath = /^(BV[\da-zA-Z]{10})\/?$/
const schemePath = /^https?:\/\//
const videoHostPath = /^(?:www\.|m\.)?bilibili\.com\/video\//
function bvidFromPath(path: string): string | undefined {
  const bare = bareVideoPath.exec(path)
  if (bare) return bare[1]
  const scheme = schemePath.exec(path)
  const rest = scheme ? path.slice(scheme[0].length) : path
  const host = videoHostPath.exec(rest)
  return host ? bareVideoPath.exec(rest.slice(host[0].length))?.[1] : undefined
}

function resolveReference(session: PluginSession, raw: unknown): VideoReference {
  const input = record(raw)
  if (input.candidate) return session.read<VideoReference>('video', input.candidate)
  if (input.source) return videoReference(input.source)
  const url = string(input.url)
  const path = url.split(/[?#]/, 1)[0]
  const bvid = bvidFromPath(path)
  if (!bvid || /[\r\n]/.test(url)) failure('invalid_argument', '请输入有效的 B 站视频链接或 BV 号')
  const page = /[?&]p=([1-9]\d*)/.exec(url)?.[1]
  return {bvid, page: page ? integer(Number(page), 1) : undefined}
}

function song(raw: unknown): SongOrigin {
  const data = record(raw)
  return {
    title: string(data.title),
    artists: list(data.artists, 24).map(item => string(item, 200)),
    album: data.album ? string(data.album) : undefined,
    durationMs: data.durationMs === undefined ? undefined : integer(data.durationMs, 1)
  }
}

export function lyricLine(value: LyricLine) {
  return {startMs: value.timeMs, endMs: value.endTimeMs, text: value.text, translation: value.translation, romanization: value.romanization, words: value.words?.map(({startTimeMs, endTimeMs, text}) => ({startMs: startTimeMs, endMs: endTimeMs, text}))}
}

export function queueRevision() {
  const queue = usePlayerStore.getState().queue
  return JSON.stringify(queue.map(track => track.id))
}

function playbackMode() {
  const state = usePlayerStore.getState()
  return state.shuffled ? 'shuffle' : state.repeatMode === 'one' ? 'single' : state.repeatMode === 'all' ? 'repeat' : 'ordered'
}

export function playerSnapshot(session: PluginSession) {
  const state = usePlayerStore.getState()
  return {
    track: state.current ? trackInfo(session, state.current) : null,
    mode: playbackMode(),
    status: state.status === 'resolving' || state.status === 'buffering' ? 'loading' : state.status,
    positionMs: Math.round(state.progressSeconds * 1000),
    durationMs: Math.round(state.durationSeconds * 1000),
    speed: state.rate,
    volume: state.volume,
    queueRevision: session.handle('queueRevision', queueRevision(), queueRevision())
  }
}

function queueStatus(session: PluginSession, call: Call) {
  const state = usePlayerStore.getState()
  const rows = state.queue.map(item => ({entryId: session.handle('queueTrack', item.id, item.id), track: trackInfo(session, item), isCurrent: state.current?.id === item.id}))
  return page(rows, call.args[0], session.handle('queueRevision', queueRevision(), queueRevision()))
}

function checkChapterDraft(draft: ChapterDraft) {
  const current = usePlayerStore.getState().current
  if (logicalPlaybackIdentity() !== draft.identity || current?.id !== draft.track.id) failure('stale_context', '播放分 P 已切换，请重新打开编辑')
}

async function chapters(session: PluginSession, call: Call) {
  const state = usePlayerStore.getState()
  if (!state.current) failure('not_found', '当前没有可以查看的章节')
  const track = state.current
  const identity = logicalPlaybackIdentity()
  const durationMs = Math.round((state.durationSeconds || track.durationSeconds) * 1000)
  const part = {bvid: track.source.bvid, cid: track.source.cid}
  const [official, base] = await Promise.all([listOfficialChapters(part), readSavedChapters(part)])
  session.check()
  const draft = {track, identity, base, durationMs}
  checkChapterDraft(draft)
  const editToken = !official.length && durationMs > 0 && session.grants.some(grant => grant.name === 'chapters.write') ? session.viewHandle(call, 'chapterDraft', draft) : undefined
  return {track: trackInfo(session, track), origin: official.length ? 'official' : base.chapters?.length ? 'custom' : 'none', entries: (official.length ? official : (base.chapters ?? [])).map(({startMs, title}) => ({startMs, title})), editToken, limits: {durationMs, maxCount: 200, maxTitleLength: 160}}
}

async function saveChapters(session: PluginSession, call: Call) {
  const input = record(call.args[0])
  const draft = session.read<ChapterDraft>('chapterDraft', input.editToken)
  checkChapterDraft(draft)
  const entries: SavedChapter[] | null =
    input.entries === null
      ? null
      : list(input.entries, 200).map(item => {
          const row = record(item)
          return {startMs: integer(row.startMs, 0, Math.max(0, draft.durationMs - 1)), title: string(row.title, 320).trim()}
        })
  await confirm(session, call, entries === null ? '清除该歌曲的自定义章节' : `保存该歌曲的 ${entries.length} 个章节`)
  checkChapterDraft(draft)
  const part = {bvid: draft.track.source.bvid, cid: draft.track.source.cid}
  if ((await listOfficialChapters(part)).length) failure('read_only', '该视频有官方章节')
  session.check()
  checkChapterDraft(draft)
  await writeSavedChapters(part, draft.base, entries).catch(() => failure('conflict', '章节或账号已变化，请重新读取'))
  session.release(input.editToken)
  window.dispatchEvent(new Event('bilimusic-library-synced'))
  window.dispatchEvent(new Event('bilimusic-data-changed'))
  return chapters(session, call)
}

async function enrichPlayerTracks(session: PluginSession, call: Call, tracks: Track[], enrich: unknown, checkTarget = () => {}) {
  if (enrich === undefined) return
  const indexes = new Map<string, number>()
  tracks.forEach((track, index) => {
    if (!indexes.has(track.id)) indexes.set(track.id, index)
  })
  const actions = list(enrich).map(raw => {
    const item = record(raw)
    const track = session.read<Track>('track', item.track)
    const index = indexes.get(track.id)
    if (index === undefined) failure('invalid_argument', '补全曲目不在操作范围内')
    return {enrichment: resolveEnrichment(session, item), index}
  })
  for (const {enrichment, index} of actions) {
    checkTarget()
    const updated = await applyEnrichment(session, enrichment, call)
    checkTarget()
    if (!updated) continue
    tracks[index] = updated
    const player = usePlayerStore.getState()
    if (player.current?.id === updated.id || player.queue.some(track => track.id === updated.id)) player.updateTrack(updated)
  }
}

async function playAction(session: PluginSession, call: Call) {
  requireAction(call)
  const action = record(call.args[0])
  const kind = action.kind
  const state = usePlayerStore.getState()
  const grantedActions = session.grant('player.control').scope
  if (grantedActions && !list(record(grantedActions).actions).includes(kind)) failure('permission_denied', '未授权此播放动作')
  switch (kind) {
    case 'play': {
      const tracks = list(action.tracks).map(ref => session.read<Track>('track', ref))
      const start = action.startAt === undefined ? 0 : integer(action.startAt, 0, tracks.length - 1)
      if (!tracks[start]) failure('invalid_argument', '请选择播放曲目')
      const summary = action.collection ? session.read<Season['summary']>('collection', action.collection) : undefined
      if (action.enrich !== undefined) await enrichPlayerTracks(session, call, tracks, action.enrich)
      const selected = tracks[start]
      requireAction(call)
      session.check()
      const playing = state.playFromList(tracks, selected.id)
      if (summary) {
        const intent = playbackIntent()
        const {uploaderId, id} = summary
        void Promise.all([playing, getSeason(uploaderId, id)])
          .then(([, season]) => {
            session.check()
            const queue = seasonPlaybackQueue(
              seasonTracks(season),
              selected,
              tracks.filter(item => item.source.bvid === selected.source.bvid)
            )
            adoptSeasonQueue(intent, selected.id, queue, season.summary.title, `season:${uploaderId}:${id}`)
          })
          .catch(() => undefined)
      }
      await playing
      return null
    }
    case 'resume':
      if (state.status === 'paused' || state.status === 'error') await state.toggle()
      return null
    case 'pause':
      if (['playing', 'resolving', 'buffering'].includes(state.status)) await state.toggle()
      return null
    case 'seek':
      state.seek(integer(action.positionMs) / 1000)
      return null
    case 'skip':
      if (action.direction === 'next') await state.next()
      else if (action.direction === 'previous') await state.previous()
      else failure('invalid_argument', '切歌方向无效')
      return null
    case 'setVolume':
      if (typeof action.volume !== 'number' || !(action.volume >= 0 && action.volume <= 1)) failure('invalid_argument', '音量须介于 0 和 1')
      state.setVolume(action.volume)
      return null
    case 'setSpeed':
      if (!playbackRates.some(rate => rate === action.speed)) failure('unsupported', '当前播放器不支持这个倍速')
      await state.setRate(action.speed as number)
      return null
    case 'setMode':
      if (!['ordered', 'repeat', 'single', 'shuffle'].includes(action.mode as string)) failure('invalid_argument', '不支持此播放模式')
      for (let index = 0; index < 4 && playbackMode() !== action.mode; index++) state.cyclePlaybackMode()
      return null
    default:
      return failure('invalid_argument', '播放动作无效')
  }
}

export function queueNextFromWorkspace(session: PluginSession, call: Call, track: unknown, revision: string) {
  return editQueue(session, {...call, args: [{revision, edit: {kind: 'add', tracks: [track]}}]}, true)
}

async function editQueue(session: PluginSession, call: Call, workspaceNext = false) {
  const input = record(call.args[0])
  const edit = record(input.edit)
  const scoped = session.grant('player.queue.write').scope
  if (scoped && !list(record(scoped).actions).includes(edit.kind)) failure('permission_denied', '未授权此队列动作')
  requireAction(call)
  const revision = session.read('queueRevision', input.revision)
  const checkQueue = () => {
    requireAction(call)
    session.check()
    if (revision !== queueRevision()) failure('conflict', '队列已更新，请刷新后再操作')
  }
  checkQueue()
  const state = usePlayerStore.getState()
  switch (edit.kind) {
    case 'add': {
      const tracks = list(edit.tracks).map(ref => session.read<Track>('track', ref))
      if (edit.enrich !== undefined) {
        await enrichPlayerTracks(session, call, tracks, edit.enrich, checkQueue)
        checkQueue()
      }
      if (workspaceNext) {
        state.playNext(tracks)
        break
      }
      const before = new Set(state.queue.map(track => track.id))
      state.enqueue(tracks)
      if (edit.where !== undefined && edit.where !== 'last') {
        const current = usePlayerStore.getState().queue
        const previous = current.filter(track => before.has(track.id))
        const inserted = current.filter(track => !before.has(track.id))
        const position = edit.where === 'next' ? previous.findIndex(track => track.id === state.current?.id) + 1 : Math.min(integer(edit.where), previous.length)
        updatePlaybackQueue(
          current.map(track => track.id),
          [...previous.slice(0, position), ...inserted, ...previous.slice(position)]
        )
      }
      break
    }
    case 'remove':
      state.removeQueueRows(list(edit.entryIds).map(ref => session.read<string>('queueTrack', ref)))
      break
    case 'reorder': {
      const entries = list(edit.entryIds).map(ref => session.read<string>('queueTrack', ref))
      const current = state.queue.map(track => track.id)
      if (new Set(entries).size !== current.length || entries.length !== current.length || entries.some(entry => !current.includes(entry))) failure('invalid_argument', '队列条目不完整')
      if (
        !updatePlaybackQueue(
          current,
          entries.map(id => state.queue.find(track => track.id === id)!)
        )
      )
        failure('conflict', '队列已更新')
      break
    }
    case 'clear':
      state.clearQueue()
      break
    default:
      failure('invalid_argument', '队列动作无效')
  }
  return session.handle('queueRevision', queueRevision(), queueRevision())
}

export const musicHandlers: Record<string, Handler> = {
  'player.getState': playerSnapshot,
  'player.getQueue': queueStatus,
  'player.run': playAction,
  'player.editQueue': (session, call) => editQueue(session, call),
  'chapters.readCurrent': chapters,
  'chapters.commit': saveChapters,
  async 'catalog.search'(session, {args: [raw]}) {
    const input = record(raw)
    session.allow('catalog.search', 'kinds', input.kind)
    const scope = session.grant('catalog.search').scope
    if (input.provider) session.allow('catalog.search', 'providers', input.provider)
    if (input.kind === 'video') {
      session.allow('catalog.search', 'providers', 'bilibili')
      const current = input.cursor ? integer(Number(string(input.cursor)), 1, 1000) : 1
      const results = await searchReplacementVideos(string(input.query), current, session.signal)
      session.check()
      return {
        items: results.items.map(item => ({
          candidate: session.handle('video', {bvid: item.bvid}, item.bvid),
          source: {provider: 'bilibili', videoId: item.bvid},
          title: item.title,
          uploader: item.uploaderName,
          durationMs: Math.round(item.durationSeconds * 1000),
          playCount: item.playCount,
          artwork: artwork(session, item.coverUrl)
        })),
        ...(results.items.length && current * results.pageSize < results.total && {next: String(current + 1)})
      }
    }
    if (input.provider || (scope && record(scope).providers)) failure('unsupported', '此搜索需要不限定来源的授权')
    const identity = song(input.query)
    const artist = identity.artists.join(' / ')
    if (input.kind === 'recording') {
      const candidates = await searchMetadataCatalog(identity.title, artist)
      return page(
        candidates.map(item => ({candidate: session.handle('recording', item), song: {title: item.trackName, artists: [item.artistName], album: item.collectionName}, artwork: artwork(session, item.artworkUrl)})),
        input.cursor
      )
    }
    if (input.kind === 'lyrics') {
      const {candidates} = await searchLyrics(identity.title, artist)
      return page(
        candidates.map(item => ({candidate: session.handle('lyrics', item), song: {title: item.trackName, artists: [item.artistName], album: item.albumName}, instrumental: item.instrumental, lines: candidateLines(item).map(lyricLine)})),
        input.cursor
      )
    }
    return failure('invalid_argument', '目录类型无效')
  },
  async 'catalog.resolve'(session, {args: [raw]}) {
    session.allow('catalog.search', 'kinds', 'video')
    session.allow('catalog.search', 'providers', 'bilibili')
    const {bvid, cid, page: number} = resolveReference(session, raw)
    const detail = await getVideoParts(bvid).catch(error => {
      if (isUnavailableBiliVideo(error)) failure('not_found', '这个视频已失效')
      throw error
    })
    session.check()
    const parts = detail.parts.filter(part => (cid ? part.cid === cid : number ? part.page === number : true))
    if (!parts.length) failure('not_found', '未找到对应的视频分 P')
    return {tracks: parts.map(part => trackInfo(session, toTrack(detail, part))), ...(detail.season && {collection: collectionInfo(session, {summary: detail.season})})}
  },
  async 'catalog.readCollection'(session, {args: [raw, cursor]}) {
    session.allow('catalog.search', 'kinds', 'video')
    session.allow('catalog.search', 'providers', 'bilibili')
    const input = typeof raw === 'string' ? session.read<Season['summary']>('collection', raw) : record(raw)
    const mid = integer(Number('uploaderId' in input ? input.uploaderId : input.creatorId), 1)
    const id = integer(Number('id' in input ? input.id : input.collectionId), 1)
    const season = await getSeason(mid, id)
    session.check()
    const tracks = seasonTracks(season)
    const window = page(tracks, cursor)
    return {collection: collectionInfo(session, season, tracks.length), tracks: {...window, items: window.items.map(track => trackInfo(session, track))}}
  },
  async 'catalog.matchExternal'(session, {args: [raw, options]}) {
    session.allow('catalog.search', 'kinds', 'video')
    session.allow('catalog.search', 'providers', 'bilibili')
    const identity = song(raw)
    const args = options ? record(options) : {}
    const selected = args.candidate
    const origin = args.origin ? record(args.origin) : undefined
    if (selected) {
      const track = session.read<Track>('track', selected)
      return {decision: 'matched', candidates: [{track: trackInfo(session, track), score: 0, evidence: ['manual']}], chosen: selected, ...(await issueEnrichment(session, track, origin, identity))}
    }
    const sourceId = options && record(options).origin ? string(record(record(options).origin).recordId) : identity.title
    const durationSeconds = identity.durationMs === undefined ? undefined : identity.durationMs / 1000
    const importSong = {sourceId, title: identity.title, artists: identity.artists, album: identity.album, durationSeconds}
    const rankingOptions = {uploaderAffinities: await loadRecognitionUploaderAffinities()}
    session.check()
    const choices = await findImportCandidates(importSong, session.signal, undefined, rankingOptions)
    session.check()
    const ranked = rankImportSongCandidates(
      importSong,
      choices.map(choice => choice.evidence),
      rankingOptions
    )
    const candidates = choices.slice(0, 20).map(({track}) => {
      const score = ranked.ranked.find(item => item.candidate.bvid === track.source.bvid && item.candidate.cid === track.source.cid)
      return {track: trackInfo(session, track), score: score?.score ?? 0, evidence: score?.reasons ?? []}
    })
    return {decision: candidates.length ? 'matched' : 'missing', candidates, chosen: candidates[0]?.track.ref, ...(choices.length ? await issueEnrichment(session, choices[0].track, origin, identity) : {})}
  }
}
