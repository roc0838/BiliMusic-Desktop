/**
 * 内置网易云音乐页面：音乐云盘 / 我的歌单 / 每日推荐。
 * 完全走宿主原生能力（extension_service 读取 + 导入引擎匹配 + playerStore 播放），不依赖插件。
 */
import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {Artwork} from '../../shared/Artwork'
import {Select} from '../../shared/Select'
import {ArrowLeft, Check, CircleAlert, Cloud, Disc, FolderHeart, ListMusic, ListPlus, LoaderCircle, LogIn, Music2, Play, RefreshCw, Sparkles} from '../../shared/icons'
import {usePlayerStore} from '../player/playerStore'
import {NeteaseLoginDialog} from '../account/NeteaseLoginDialog'
import {createPlaylist, addTracksToPlaylist, saveLibraryTrack, listPlaylists} from '../../services/desktopApi'
import {
  applyBindings,
  coverThumbnailUrl,
  errorMessage,
  fetchCloud,
  fetchDaily,
  fetchPlaylistSongs,
  fetchPlaylists,
  matchSong,
  neteaseAccounts,
  reportNoSource,
  readBindings,
  trackFromBinding,
  type NeteaseAccount,
  type NeteasePlaylist,
  type NeteaseSong
} from '../../services/neteaseCloud'
import './netease.css'

type Tab = 'cloud' | 'library' | 'daily'

/** 会话内缓存项：原始数据（歌曲 / 歌单）+ 云盘容量 + 写入时间。 */
type CachedList = {items: NeteaseSong[] | NeteasePlaylist[]; size?: number; maxSize?: number; at: number}
/** 缓存键：账号 + 分区（歌单用 playlist:<id>）。 */
const cacheKey = (accountId: string, scope: string) => `${accountId}:${scope}`
const cachedSongs = (entry: CachedList): NeteaseSong[] => entry.items as NeteaseSong[]
const cachedPlaylists = (entry: CachedList): NeteasePlaylist[] => entry.items as NeteasePlaylist[]

/** 记住用户上次所在的分区，避免 App 重载/组件重建后跳回默认云盘。 */
type UiState = {tab: Tab; openPlaylistId: string; playlistName: string}
const UI_KEY = 'bilimusic.netease.ui'
function readUiState(): UiState {
  try {
    const raw = localStorage.getItem(UI_KEY)
    if (raw) {
      const value = JSON.parse(raw) as Partial<UiState>
      if (value.tab === 'cloud' || value.tab === 'library' || value.tab === 'daily') {
        return {
          tab: value.tab,
          openPlaylistId: typeof value.openPlaylistId === 'string' ? value.openPlaylistId : '',
          playlistName: typeof value.playlistName === 'string' ? value.playlistName : ''
        }
      }
    }
  } catch { /* 忽略损坏的本地数据 */ }
  return {tab: 'cloud', openPlaylistId: '', playlistName: ''}
}
function writeUiState(state: UiState) {
  try { localStorage.setItem(UI_KEY, JSON.stringify(state)) } catch { /* 隐私模式忽略 */ }
}

function formatUpdated(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function formatSize(bytes: number): string {
  if (!bytes) return '—'
  const mb = bytes / 1024 / 1024
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`
}

function formatDuration(ms?: number): string {
  if (!ms || ms <= 0) return ''
  const seconds = Math.round(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

type Props = {
  readonly active: boolean
  readonly onClose: () => void
}

export function NeteaseView({active, onClose}: Props) {
  const initialUi = useRef<UiState | null>(null)
  if (!initialUi.current) initialUi.current = readUiState()
  /** 若上次停留在某歌单详情，列表加载完成后据此恢复打开。 */
  const restorePlaylistRef = useRef<string>(
    initialUi.current.tab === 'library' ? initialUi.current.openPlaylistId : ''
  )
  const [accounts, setAccounts] = useState<NeteaseAccount[]>([])
  const [accountId, setAccountId] = useState<string>('')
  const [loadingAccounts, setLoadingAccounts] = useState(true)
  const [loginOpen, setLoginOpen] = useState(false)
  const [tab, setTab] = useState<Tab>(initialUi.current.tab)

  const [songs, setSongs] = useState<NeteaseSong[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [cloudInfo, setCloudInfo] = useState<{size: number; maxSize: number}>({size: 0, maxSize: 0})
  const [playlists, setPlaylists] = useState<NeteasePlaylist[]>([])

  const [openPlaylistId, setOpenPlaylistId] = useState<string>(initialUi.current.openPlaylistId)
  const [playlistName, setPlaylistName] = useState(initialUi.current.playlistName)
  const [busySong, setBusySong] = useState<string>('')
  const [batchBusy, setBatchBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [updatedAt, setUpdatedAt] = useState(0)
  const controller = useRef<AbortController | null>(null)
  /** 会话内缓存：按账号+分区存储，切 Tab / 关闭页面再进入时复用，避免重复读取。 */
  const listCache = useRef(new Map<string, CachedList>())
  const account = useMemo(() => accounts.find(item => item.id === accountId), [accounts, accountId])

  const refreshAccounts = useCallback(async () => {
    setLoadingAccounts(true)
    try {
      const list = await neteaseAccounts()
      setAccounts(list)
      setAccountId(current => list.some(item => item.id === current) ? current : (list[0]?.id ?? ''))
    } catch (cause) {
      setError(errorMessage(cause, '读取账号失败'))
    } finally {
      setLoadingAccounts(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void refreshAccounts()
  }, [active, refreshAccounts])

  const cancelPending = () => {
    controller.current?.abort()
    controller.current = new AbortController()
    return controller.current.signal
  }

  const loadCloud = useCallback(async (force = false) => {
    if (!account) return
    const key = cacheKey(account.id, 'cloud')
    const cached = !force ? listCache.current.get(key) : undefined
    if (cached) {
      setError('')
      setOpenPlaylistId('')
      setPlaylistName('')
      setCloudInfo({size: cached.size ?? 0, maxSize: cached.maxSize ?? 0})
      setSongs(applyBindings(cachedSongs(cached), account.id))
      setUpdatedAt(cached.at)
      return
    }
    const signal = cancelPending()
    setLoading(true)
    setError('')
    setOpenPlaylistId('')
    setPlaylistName('')
    setSongs([])
    setCloudInfo({size: 0, maxSize: 0})
    try {
      const data = await fetchCloud(account)
      const at = Date.now()
      listCache.current.set(key, {items: data.songs, size: data.size, maxSize: data.maxSize, at})
      setCloudInfo({size: data.size, maxSize: data.maxSize})
      setSongs(applyBindings(data.songs, account.id))
      setUpdatedAt(at)
    } catch (cause) {
      if (!signal.aborted) setError(errorMessage(cause, '读取云盘失败'))
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [account])

  const loadDaily = useCallback(async (force = false) => {
    if (!account) return
    const key = cacheKey(account.id, 'daily')
    const cached = !force ? listCache.current.get(key) : undefined
    if (cached) {
      setError('')
      setOpenPlaylistId('')
      setPlaylistName('')
      setSongs(applyBindings(cachedSongs(cached), account.id))
      setUpdatedAt(cached.at)
      return
    }
    const signal = cancelPending()
    setLoading(true)
    setError('')
    setOpenPlaylistId('')
    setPlaylistName('')
    setSongs([])
    try {
      const songs = await fetchDaily(account)
      const at = Date.now()
      listCache.current.set(key, {items: songs, at})
      setSongs(applyBindings(songs, account.id))
      setUpdatedAt(at)
    } catch (cause) {
      if (!signal.aborted) setError(errorMessage(cause, '读取每日推荐失败'))
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [account])

  const loadLibrary = useCallback(async (force = false) => {
    if (!account) return
    const key = cacheKey(account.id, 'library')
    const cached = !force ? listCache.current.get(key) : undefined
    if (cached) {
      setError('')
      setOpenPlaylistId('')
      setPlaylistName('')
      setPlaylists(cachedPlaylists(cached))
      setUpdatedAt(cached.at)
      return
    }
    const signal = cancelPending()
    setLoading(true)
    setError('')
    setOpenPlaylistId('')
    setPlaylistName('')
    setSongs([])
    try {
      const playlists = await fetchPlaylists(account)
      const at = Date.now()
      listCache.current.set(key, {items: playlists, at})
      setPlaylists(playlists)
      setUpdatedAt(at)
    } catch (cause) {
      if (!signal.aborted) setError(errorMessage(cause, '读取歌单失败'))
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [account])

  useEffect(() => {
    if (!account) return
    if (tab === 'cloud') void loadCloud()
    else if (tab === 'library') void loadLibrary()
    else void loadDaily()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account?.id, tab])

  /** 记住当前分区 / 歌单详情，供 App 重载后恢复。 */
  useEffect(() => {
    writeUiState({tab, openPlaylistId, playlistName})
  }, [tab, openPlaylistId, playlistName])

  const openPlaylist = useCallback(async (playlist: NeteasePlaylist, force = false) => {
    if (!account) return
    const key = cacheKey(account.id, `playlist:${playlist.id}`)
    const cached = !force ? listCache.current.get(key) : undefined
    setOpenPlaylistId(playlist.id)
    setPlaylistName(playlist.name)
    if (cached) {
      setError('')
      setSongs(applyBindings(cachedSongs(cached), account.id))
      setUpdatedAt(cached.at)
      return
    }
    const signal = cancelPending()
    setLoading(true)
    setError('')
    setSongs([])
    try {
      const detail = await fetchPlaylistSongs(account, playlist.id)
      const at = Date.now()
      listCache.current.set(key, {items: detail.songs, at})
      setSongs(applyBindings(detail.songs, account.id))
      setUpdatedAt(at)
    } catch (cause) {
      if (!signal.aborted) setError(errorMessage(cause, '读取歌单曲目失败'))
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [account])

  /** App 重载后恢复上次打开的歌单详情（歌单列表就绪后触发一次）。 */
  useEffect(() => {
    const targetId = restorePlaylistRef.current
    if (!targetId || tab !== 'library' || playlists.length === 0 || !account) return
    const target = playlists.find(item => item.id === targetId)
    if (target) {
      restorePlaylistRef.current = ''
      void openPlaylist(target)
    }
  }, [tab, playlists, account, openPlaylist])

  /** 得到一首歌的可播放 Track：优先用绑定还原，其次自动匹配。 */
  const resolveTrack = useCallback(async (song: NeteaseSong, signal: AbortSignal) => {
    if (!account) return undefined
    const binding = readBindings(account.id)[song.id]
    if (binding) {
      const restored = await trackFromBinding(binding)
      if (restored) return restored
    }
    return matchSong(account, song, signal)
  }, [account])

  const playSong = useCallback(async (song: NeteaseSong) => {
    if (!account || busySong) return
    const signal = cancelPending()
    setBusySong(song.id)
    setError('')
    try {
      const track = await resolveTrack(song, signal)
      if (signal.aborted) return
      if (!track) {
        reportNoSource()
        setError('这首歌未匹配到可播放音源。可点「匹配未匹配歌曲」重试，或稍后再试；匹配成功后即可播放。')
        return
      }
      const binding = readBindings(account.id)[song.id]
      const source = {kind: 'recommendation' as const, title: playlistName || (tab === 'cloud' ? '网易云音乐云盘' : tab === 'daily' ? '每日推荐' : '网易云歌单')}
      void usePlayerStore.getState().playFromList([track], track.id, source)
      setNotice(`正在播放：${song.title}${binding ? '' : '（自动匹配）'}`)
    } catch (cause) {
      if (!signal.aborted) setError(errorMessage(cause, '播放失败'))
    } finally {
      setBusySong('')
    }
  }, [account, busySong, playlistName, resolveTrack, tab])

  const addToQueue = useCallback(async (song: NeteaseSong) => {
    if (!account || busySong) return
    const signal = cancelPending()
    setBusySong(song.id)
    setError('')
    try {
      const track = await resolveTrack(song, signal)
      if (signal.aborted || !track) return
      usePlayerStore.getState().enqueue([track])
      setNotice(`已加入播放队列：${song.title}`)
    } catch (cause) {
      if (!signal.aborted) setError(errorMessage(cause, '入队失败'))
    } finally {
      setBusySong('')
    }
  }, [account, busySong, resolveTrack])

  const addToPlaylist = useCallback(async (song: NeteaseSong) => {
    if (!account || busySong) return
    const signal = cancelPending()
    setBusySong(song.id)
    setError('')
    try {
      const track = await resolveTrack(song, signal)
      if (signal.aborted || !track) return
      const local = await listPlaylists()
      const existing = local.find(item => item.name === '网易云音乐')
      const playlist = existing ?? await createPlaylist('网易云音乐')
      if (signal.aborted) return
      const stored = await saveLibraryTrack(track)
      if (signal.aborted) return
      await addTracksToPlaylist(playlist.id, [stored.id], true)
      setNotice(`已加入歌单「网易云音乐」：${song.title}`)
    } catch (cause) {
      if (!signal.aborted) setError(errorMessage(cause, '加入歌单失败'))
    } finally {
      setBusySong('')
    }
  }, [account, busySong, resolveTrack])

  const matchAll = useCallback(async () => {
    if (!account || batchBusy || !songs.length) return
    const signal = cancelPending()
    setBatchBusy(true)
    setError('')
    const pending = songs.filter(song => !song.bvid).slice(0, 25)
    let matched = 0
    try {
      for (const song of pending) {
        if (signal.aborted) break
        try {
          const track = await matchSong(account, song, signal)
          if (track) matched++
        } catch {
          // 单曲匹配失败不影响整批
        }
      }
      if (!signal.aborted) {
        setSongs(current => applyBindings(current, account.id))
        setNotice(`匹配完成，新增 ${matched} 首，剩余 ${songs.filter(song => !song.bvid).length - matched} 首`)
      }
    } finally {
      setBatchBusy(false)
    }
  }, [account, batchBusy, songs])

  useEffect(() => () => controller.current?.abort(), [])

  const matchedCount = songs.filter(song => song.bvid).length

  return (
    <section className="netease-view" hidden={!active} aria-label="内置网易云音乐">
      <header className="netease-header">
        <div className="netease-heading">
          <Cloud size={22} />
          <h1>网易云音乐</h1>
        </div>
        <button className="netease-close" onClick={onClose} aria-label="返回探索">
          <ArrowLeft size={19} />
        </button>
      </header>

      {accounts.length > 1 && (
        <div className="netease-account-picker">
          <Select
            id="netease-account"
            label="网易云账号"
            value={accountId}
            options={accounts.map(item => ({value: item.id, label: item.label || item.nickname}))}
            onChange={setAccountId}
          />
        </div>
      )}

      {!loadingAccounts && !account && (
        <div className="netease-empty netease-login-hint">
          <LogIn size={28} />
          <h2>尚未登录网易云账号</h2>
          <p>登录后即可读取你的音乐云盘、歌单与每日推荐。凭据仅保存在本机，由宿主代为申请。</p>
          <div className="netease-hint-actions">
            <button className="netease-primary" onClick={() => setLoginOpen(true)}>登录网易云</button>
            <button onClick={() => void refreshAccounts()}><RefreshCw size={15} /> 刷新账号</button>
          </div>
        </div>
      )}

      {loginOpen && (
        <NeteaseLoginDialog
          onClose={() => setLoginOpen(false)}
          onAuthorized={() => {
            setLoginOpen(false)
            void refreshAccounts()
          }}
        />
      )}

      {account && (
        <>
          <nav className="netease-tabs" aria-label="网易云音乐分区">
            <button className={tab === 'cloud' ? 'active' : ''} onClick={() => setTab('cloud')}><Cloud size={16} /> 音乐云盘</button>
            <button className={tab === 'library' ? 'active' : ''} onClick={() => setTab('library')}><FolderHeart size={16} /> 我的歌单</button>
            <button className={tab === 'daily' ? 'active' : ''} onClick={() => setTab('daily')}><Sparkles size={16} /> 每日推荐</button>
          </nav>

          {tab === 'cloud' && !openPlaylistId && (
            <div className="netease-capacity">
              <div className="netease-capacity-head">
                <span>云盘容量</span>
                <span>{formatSize(cloudInfo.size)} / {formatSize(cloudInfo.maxSize)}</span>
              </div>
              <div className="netease-capacity-track">
                <div className="netease-capacity-fill" style={{width: cloudInfo.maxSize ? `${Math.min(100, cloudInfo.size / cloudInfo.maxSize * 100)}%` : '0%'}} />
              </div>
            </div>
          )}

          {tab === 'library' && !openPlaylistId && playlists.length > 0 && (
            <div className="netease-playlists">
              {(['liked', 'created', 'subscribed'] as const).map(group => {
                const items = playlists.filter(item => item.group === group)
                if (!items.length) return null
                const label = group === 'liked' ? '我喜欢的音乐' : group === 'created' ? '创建的歌单' : '收藏的歌单'
                return (
                  <div key={group} className="netease-playlist-group">
                    <h2>{label} <small>{items.length}</small></h2>
                    <div className="netease-playlist-grid">
                      {items.map(item => (
                        <button key={item.id} className="netease-playlist" onClick={() => void openPlaylist(item)}>
                          <Artwork src={coverThumbnailUrl(item.cover)} variant="thumbnail" adaptAspect fallback={<ListMusic size={20} />} className="netease-playlist-cover" />
                          <span className="netease-playlist-copy">
                            <strong>{item.name}</strong>
                            <small>{item.trackCount} 首</small>
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {(tab !== 'library' || openPlaylistId) && (
            <>
              <div className="netease-toolbar">
                <span className="netease-count">
                  {openPlaylistId ? playlistName : tab === 'cloud' ? '音乐云盘' : tab === 'daily' ? '每日推荐' : ''}
                  {songs.length > 0 && ` · ${songs.length} 首${matchedCount ? `，已匹配 ${matchedCount}` : ''}`}
                  {updatedAt > 0 && <small className="netease-updated"> · 更新于 {formatUpdated(updatedAt)}</small>}
                </span>
                <div className="netease-toolbar-actions">
                  <button title="强制重新读取" onClick={() => {
                    if (tab === 'cloud') void loadCloud(true)
                    else if (tab === 'daily') void loadDaily(true)
                    else if (openPlaylistId) {
                      const target = playlists.find(item => item.id === openPlaylistId)
                      if (target) void openPlaylist(target, true)
                    } else void loadLibrary(true)
                  }} disabled={loading}><RefreshCw size={15} /> 刷新</button>
                  {songs.some(song => !song.bvid) && (
                    <button onClick={() => void matchAll()} disabled={batchBusy}>
                      {batchBusy ? <LoaderCircle size={15} className="spin" /> : <Sparkles size={15} />} 匹配未匹配歌曲
                    </button>
                  )}
                </div>
              </div>

              {notice && <p className="netease-notice" role="status"><Check size={15} /> {notice}</p>}
              {error && <p className="netease-error" role="alert"><CircleAlert size={15} /> {error}</p>}
              {loading && <div className="netease-loading"><LoaderCircle size={20} className="spin" /> 正在读取…</div>}

              {!loading && songs.length === 0 && !error && (
                <div className="netease-empty"><Music2 size={26} /><p>这里还没有歌曲</p></div>
              )}

              {songs.length > 0 && (
                <div className="netease-songs">
                  {songs.map(song => (
                    <div key={song.id} className="netease-song">
                      <ArtworkCell song={song} />
                      <div className="netease-song-main">
                        <strong>{song.title}</strong>
                        <span>{song.artists.join(' / ') || '未知歌手'}{song.album ? ` · ${song.album}` : ''}</span>
                      </div>
                      <span className="netease-song-meta">
                        {song.bvid ? <em title="已匹配 B 站音源"><Check size={13} /> 已匹配</em> : <em className="unmatched">未匹配</em>}
                        {formatDuration(song.durationMs)}
                      </span>
                      <div className="netease-song-actions">
                        <button title="播放" aria-label={`播放 ${song.title}`} onClick={() => void playSong(song)} disabled={busySong === song.id}>
                          {busySong === song.id ? <LoaderCircle size={16} className="spin" /> : <Play size={16} />}
                        </button>
                        <button title="加入播放队列" aria-label={`将 ${song.title} 加入队列`} onClick={() => void addToQueue(song)} disabled={busySong === song.id}><ListMusic size={16} /></button>
                        <button title="加入歌单" aria-label={`将 ${song.title} 加入歌单`} onClick={() => void addToPlaylist(song)} disabled={busySong === song.id}><ListPlus size={16} /></button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  )
}

function ArtworkCell({song}: {readonly song: NeteaseSong}) {
  return (
    <span className="netease-song-art">
      <Artwork src={coverThumbnailUrl(song.cover)} variant="thumbnail" adaptAspect fallback={<Disc size={18} />} />
    </span>
  )
}
