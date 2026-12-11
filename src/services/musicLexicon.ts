import {invoke, isTauri} from '@tauri-apps/api/core'
import {create} from 'zustand'
import {getMusicLexiconStatus, loadMusicLexiconPayload, registerUserLexiconArtists, type MusicLexiconStatus} from '../domain/musicLexicon'
import {accountEpoch} from './accountScope'

type CachedLexicon = {payloadJson: string; manifest?: {version: string}}
type LexiconCheck = Partial<CachedLexicon> & {status: 'updated' | 'up_to_date' | 'skipped' | 'failed'}
type LexiconState = {status: MusicLexiconStatus; checking: boolean; lastMessage: string; checkForUpdate: (force: boolean) => Promise<void>}
type ServerSongRecognition = {version: string; title: string; artist: string; confidence: 'high' | 'medium'; via: string}

export function recognizeTitleOnServer(title: string) {
  return invoke<ServerSongRecognition | null>('plugin:song-recognition|music_lexicon_recognize', {title})
}

let cachedLoad: Promise<void> | undefined
let pendingCheck: Promise<void> | undefined
export const useMusicLexicon = create<LexiconState>(() => ({status: getMusicLexiconStatus(), checking: false, lastMessage: '', checkForUpdate}))

function activate(payloadJson: string, source: 'cached' | 'updated', version?: string) {
  loadMusicLexiconPayload(payloadJson, source, version)
  useMusicLexicon.setState({status: getMusicLexiconStatus()})
}

async function loadCachedPayload() {
  try {
    const cached = await invoke<CachedLexicon | null>('music_lexicon_load')
    if (cached) activate(cached.payloadJson, 'cached', cached.manifest?.version)
  } catch {
    // Continue with the bundled lexicon.
  }
}

function loadCached() {
  cachedLoad ??= loadCachedPayload()
  return cachedLoad
}

async function checkForUpdate(force: boolean) {
  if (!isTauri() || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    if (force) useMusicLexicon.setState({lastMessage: isTauri() ? '网络不可用，继续使用本地词库' : '请在 BiliMusic 应用内检查更新'})
    return
  }
  if (pendingCheck) {
    await pendingCheck
    if (!force) return
    return checkForUpdate(true)
  }
  useMusicLexicon.setState({checking: true, ...(force && {lastMessage: ''})})
  pendingCheck = (async () => {
    try {
      await loadCached()
      const result = await invoke<LexiconCheck>('music_lexicon_check_update', {force})
      if (result.status === 'updated' && result.payloadJson) {
        activate(result.payloadJson, 'updated', result.manifest?.version)
        useMusicLexicon.setState({lastMessage: `已热更新至 v${getMusicLexiconStatus().version}`})
      } else if (result.status === 'up_to_date') {
        useMusicLexicon.setState({lastMessage: '已是最新'})
      } else if (result.status === 'failed') {
        useMusicLexicon.setState({lastMessage: '检查更新失败，继续使用本地词库'})
      }
    } catch {
      useMusicLexicon.setState({lastMessage: '检查更新失败，继续使用本地词库'})
    }
  })()
  try {
    await pendingCheck
  } finally {
    pendingCheck = undefined
    useMusicLexicon.setState({checking: false})
  }
}

export function startMusicLexiconChecks() {
  if (!isTauri()) return () => {}

  let active = true
  let artistRevision = 0
  const loadArtists = async () => {
    const epoch = accountEpoch()
    const revision = ++artistRevision
    try {
      const artists = await invoke<string[]>('plugin:song-recognition|recognition_user_artists')
      if (active && epoch === accountEpoch() && revision === artistRevision && Array.isArray(artists)) registerUserLexiconArtists(artists, true)
    } catch {
      // The previous artist list is still valid for this session.
    }
  }
  const refreshArtists = () => void loadArtists()
  const clearArtists = () => {
    artistRevision++
    registerUserLexiconArtists([], true)
  }
  // The native updater persists the last attempt and throttles automatic checks to 24 hours.
  const wake = () => void checkForUpdate(false)
  const interval = window.setInterval(wake, 60 * 60_000)
  window.addEventListener('online', wake)
  window.addEventListener('bilimusic-account-changing', clearArtists)
  window.addEventListener('bilimusic-account-changed', refreshArtists)
  window.addEventListener('bilimusic-data-changed', refreshArtists)
  void loadCached()
  refreshArtists()
  wake()
  return () => {
    active = false
    window.clearInterval(interval)
    window.removeEventListener('online', wake)
    window.removeEventListener('bilimusic-account-changing', clearArtists)
    window.removeEventListener('bilimusic-account-changed', refreshArtists)
    window.removeEventListener('bilimusic-data-changed', refreshArtists)
  }
}
