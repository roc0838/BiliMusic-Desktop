import {useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore} from 'react'
import type {Track} from '../../domain/track'
import {LyricBiasConflict, type LyricLine, type StoredLyrics} from '../../domain/lyrics'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, setStoredLyricsBias} from '../../services/desktopApi'
import {isPlaybackOffline} from '../player/offlinePlayback'
import {logicalPlaybackIdentity, usePlayerStore} from '../player/playerStore'
import {automaticLyricBias} from './autoAlignment'

type Options = {
  track: Track | null
  stored: StoredLyrics | null | undefined
  lines: readonly LyricLine[]
  enabled: boolean
  manualEnabled: boolean
  biasOpen: boolean
  beforeAlign?: () => Promise<void>
  onAligned: (saved: StoredLyrics) => void
  onConflict?: (latest: StoredLyrics | null) => void
}

// Keep attempts when a lyrics surface unmounts, for example when opening the chapter list.
const sessionAttempts = new Set<string>()
const idle = {busy: false, message: '', failed: false}

const biasEditors = new Set<symbol>()
const editorListeners = new Set<() => void>()
const editingBias = () => biasEditors.size > 0
function watchEditors(listener: () => void) {
  editorListeners.add(listener)
  return () => editorListeners.delete(listener)
}
function setEditing(editor: symbol, open: boolean) {
  const wasEditing = editingBias()
  if (open) biasEditors.add(editor)
  else biasEditors.delete(editor)
  if (editingBias() !== wasEditing) editorListeners.forEach(listener => listener())
}

function claimSilentAttempt(attempted: Set<string>, track: Track, stored: StoredLyrics, hasLines: boolean, epoch: number) {
  const source = stored.biasSource ?? (stored.biasMs !== 0 ? 'manual' : 'none')
  if (source !== 'none' || stored.biasMs !== 0 || !hasLines) return false
  if (track.source.provider !== 'bilibili' || !track.source.bvid || track.source.cid <= 0) return false
  const key = `${epoch}:${track.id}:${stored.writeToken}`
  if (attempted.has(key)) return false
  attempted.add(key)
  return true
}

async function saveAlignment(track: Track, stored: StoredLyrics, lines: readonly LyricLine[], valid: () => boolean, beforeAlign?: () => Promise<void>) {
  await beforeAlign?.()
  if (!valid()) return
  const duration = usePlayerStore.getState().durationSeconds
  const durationSeconds = Number.isFinite(duration) && duration > 0 ? duration : track.durationSeconds
  const result = await automaticLyricBias(track.source, lines, valid, durationSeconds)
  if (result?.ok && valid()) return setStoredLyricsBias(track.id, result.biasMs, stored, 'auto')
}

export function useAutoLyricAlignment(options: Options) {
  const latest = useRef(options)
  useLayoutEffect(() => {
    latest.current = options
  })
  const attempted = useRef(sessionAttempts)
  const running = useRef<{silent: boolean} | null>(null)
  const manualFeedback = useRef(false)
  const [editor] = useState(() => Symbol('lyric-bias'))
  const [state, setState] = useState(idle)
  const editing = useSyncExternalStore(watchEditors, editingBias, editingBias)
  const epoch = accountEpoch()
  const playback = usePlayerStore(logicalPlaybackIdentity)
  const trackId = options.track?.id
  const writeToken = options.stored?.writeToken
  const hasLines = options.lines.length > 0

  const cancelSilent = useCallback(() => {
    if (running.current?.silent) running.current = null
  }, [])

  useEffect(() => {
    setEditing(editor, options.biasOpen)
    return () => setEditing(editor, false)
  }, [editor, options.biasOpen])
  useEffect(
    () => () => {
      running.current = null
      setEditing(editor, false)
    },
    [editor]
  )

  useEffect(() => {
    if (running.current?.silent === false) running.current = null
    if (manualFeedback.current) {
      manualFeedback.current = false
      setState(idle)
    }
  }, [options.manualEnabled, trackId, writeToken, epoch, playback])

  const align = useCallback(async (silent: boolean) => {
    const {track, stored, lines, beforeAlign} = latest.current
    const enabled = () => (silent ? latest.current.enabled && !latest.current.biasOpen && !editingBias() && !isPlaybackOffline() : latest.current.manualEnabled)
    if (!enabled() || !track || stored?.trackId !== track.id || usePlayerStore.getState().current?.id !== track.id || running.current) return

    const epoch = accountEpoch()
    const playback = logicalPlaybackIdentity()
    if (silent && !claimSilentAttempt(attempted.current, track, stored, Boolean(lines.length), epoch)) return
    const operation = {silent}
    running.current = operation
    const valid = () => running.current === operation && epoch === accountEpoch() && playback === logicalPlaybackIdentity() && enabled() && latest.current.stored === stored
    const finish = () => {
      if (running.current !== operation) return
      running.current = null
      if (!silent) setState(value => (value.busy ? {...value, busy: false} : value))
    }
    if (!silent) {
      manualFeedback.current = true
      setState({...idle, busy: true})
    }
    try {
      const saved = await saveAlignment(track, stored, lines, valid, silent ? undefined : beforeAlign)
      if (!saved || !valid()) return
      latest.current.onAligned(saved)
      window.dispatchEvent(new CustomEvent('bilimusic-lyrics-updated', {detail: saved}))
      if (!silent) setState({...idle, message: '歌词已自动对齐'})
    } catch (error) {
      if (!valid()) return
      if (error instanceof LyricBiasConflict) latest.current.onConflict?.(error.lyrics)
      if (!silent) setState({busy: false, message: commandErrorMessage(error), failed: true})
    } finally {
      finish()
    }
  }, [])

  useEffect(() => {
    if (!options.enabled || options.biasOpen || editing || !hasLines) return
    let cancelled = false
    void Promise.resolve().then(() => (cancelled ? undefined : align(true)))
    return () => {
      cancelled = true
      cancelSilent()
    }
  }, [options.enabled, options.biasOpen, options.stored, editing, hasLines, trackId, epoch, playback, align, cancelSilent])

  return {
    ...state,
    run: () => {
      cancelSilent()
      return align(false)
    },
    openBiasEditor: () => setEditing(editor, true)
  }
}
