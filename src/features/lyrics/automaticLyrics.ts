import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {getStoredLyrics, inDesktopShell, saveStoredLyrics, searchLyrics} from '../../services/desktopApi'
import type {LyricCandidate} from '../../domain/lyrics'
import {usePlayerStore} from '../player/playerStore'
import {useOfflinePlayback} from '../player/offlinePlayback'
import {candidateLines} from '../../domain/lrc'

import {resolveSongQueries} from '../../services/songRecognition'

export {chooseAutomaticLyrics} from '../../domain/automaticLyrics'
import {chooseAutomaticLyrics} from '../../domain/automaticLyrics'

export function startAutomaticLyrics() {
  if (!inDesktopShell) return
  let active = true
  const attempted = new Map<string, number>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduled = ''
  let pending: AbortController | undefined
  const keyFor = (track: Track) => `${accountEpoch()}:${JSON.stringify([track.id, track.title, track.artist, track.source?.uploaderName, track.durationSeconds])}`
  const run = async (track: Track, key: string, signal: AbortSignal) => {
    const valid = () => {
      const current = usePlayerStore.getState().current
      return active && !signal.aborted && !useOfflinePlayback.getState().offline && current !== null && keyFor(current) === key
    }
    try {
      if ((await getStoredLyrics(track.id)) || !valid()) return
      let candidate: LyricCandidate | undefined
      const {queries} = await resolveSongQueries({...track, signal})
      for (const query of queries) {
        if (!query.title || !valid()) return
        try {
          const result = await searchLyrics(query.title, query.artist || undefined, false, undefined, {durationSeconds: track.durationSeconds, signal, resolvedQuery: true})
          if (!valid()) return
          candidate = chooseAutomaticLyrics(track, result.candidates, query)
          if (candidate) break
        } catch {
          if (!valid()) return
        }
      }
      if (!candidate || !candidateLines(candidate).length) return
      // Recheck after the network request: a manual selection may have won.
      if ((await getStoredLyrics(track.id)) || !valid()) return
      const saved = await saveStoredLyrics(track.id, candidate, candidateLines(candidate), false)
      if (valid()) window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: saved}))
    } catch {
      /* Automatic lookup must never interrupt playback or show an error dialog. */
    }
  }
  const schedule = () => {
    const state = usePlayerStore.getState()
    const key = !useOfflinePlayback.getState().offline && state.current && state.status === 'playing' ? keyFor(state.current) : ''
    if (key === scheduled) return
    scheduled = key
    pending?.abort()
    clearTimeout(timer)
    if (!key || !state.current || Date.now() - (attempted.get(key) || 0) < 120_000) return
    const track = state.current
    const controller = new AbortController()
    pending = controller
    timer = setTimeout(() => {
      attempted.set(key, Date.now())
      if (attempted.size > 100) attempted.delete(attempted.keys().next().value!)
      void run(track, key, controller.signal)
    }, 600)
  }
  const unsubscribe = usePlayerStore.subscribe(schedule)
  const unsubscribeOffline = useOfflinePlayback.subscribe(schedule)
  schedule()
  return () => {
    active = false
    pending?.abort()
    clearTimeout(timer)
    unsubscribe()
    unsubscribeOffline()
  }
}
