import {useEffect, useRef, useState} from 'react'
import {FloatingListAction, FloatingListActionStatus} from '../../shared/FloatingListActions'
import {LoaderCircle, Sparkles, Square} from '../../shared/icons'
import {useQueryClient} from '@tanstack/react-query'
import type {Track} from '../../domain/track'
import {batchMatchPreflight, matchTracksAutomatically, type BatchMatchProgress} from '../../services/batchMatching'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage} from '../../services/userErrors'
import {accountQueryKey} from '../../services/queryKeys'
import type {ResolveSelectedTracks} from './linkedSelection'
import {useLegacyMatchConfirmation} from './LegacyMatchConfirmation'
import {usePlayerStore} from '../player/playerStore'

function useBatchMatch(tracks: Track[], onMatched: ((ids: ReadonlySet<string>) => void) | undefined, allowNewTracks: boolean, resolveTracks?: ResolveSelectedTracks) {
  const client = useQueryClient()
  const abort = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [state, setState] = useState<BatchMatchProgress>()
  const [message, setMessage] = useState('')
  const legacy = useLegacyMatchConfirmation()
  useEffect(() => {
    const reset = () => {
      abort.current?.abort()
      abort.current = null
      setBusy(false)
      setState(undefined)
      setMessage('')
    }
    window.addEventListener('bilimusic-account-changing', reset)
    return () => {
      abort.current?.abort()
      window.removeEventListener('bilimusic-account-changing', reset)
    }
  }, [])
  const run = async () => {
    if (abort.current || !tracks.length) return
    const controller = new AbortController()
    const epoch = accountEpoch()
    const current = () => epoch === accountEpoch() && !controller.signal.aborted
    abort.current = controller
    setBusy(true)
    setState(undefined)
    setMessage('')
    const matched = new Set<string>()
    try {
      const resolved = resolveTracks ? await resolveTracks(tracks, current) : {tracks, failed: 0}
      if (!resolved || !current()) return
      if (resolved.failed) setMessage(`${resolved.failed} 个视频未能读取可用分 P`)
      if (resolved.tracks.length === 0) return
      const overwriteLegacy = await legacy.confirm(() => batchMatchPreflight(resolved.tracks.map(track => track.id)))
      if (overwriteLegacy === undefined || !current()) return
      await matchTracksAutomatically(
        resolved.tracks,
        controller.signal,
        setState,
        track => {
          if (current()) {
            matched.add(track.id)
            usePlayerStore.getState().updateTrack(track)
          }
        },
        {allowNewTracks, overwriteLegacy}
      )
    } catch (cause) {
      if (current()) setMessage(commandErrorMessage(cause))
    } finally {
      if (abort.current === controller) {
        abort.current = null
        if (epoch === accountEpoch()) {
          setBusy(false)
          if (matched.size) onMatched?.(matched)
          void client.invalidateQueries({queryKey: accountQueryKey('library')}, {cancelRefetch: false})
          void client.invalidateQueries({queryKey: accountQueryKey('playlists')})
        }
      }
    }
  }
  const progress = state ? `匹配中 ${state.done}/${state.total}` : '正在读取所选歌曲…'
  const feedback = busy ? progress : [state && `已匹配 ${state.matched}`, state?.protected && `保留已有 ${state.protected}`, state?.unmatched && `未找到 ${state.unmatched}`, state?.conflicts && `期间已更新 ${state.conflicts}`, state?.failed && `请求失败 ${state.failed}`, message].filter(Boolean).join(' · ')
  return {
    busy,
    feedback,
    run,
    dialog: legacy.dialog,
    stop: () => {
      abort.current?.abort()
      legacy.cancel()
    }
  }
}

export function BatchMatchButton({
  tracks,
  onMatched,
  floating = false,
  allowNewTracks = false,
  resolveTracks,
  disabled: unavailable = false
}: {
  readonly tracks: Track[]
  readonly onMatched?: (ids: ReadonlySet<string>) => void
  readonly floating?: boolean
  readonly allowNewTracks?: boolean
  readonly resolveTracks?: ResolveSelectedTracks
  readonly disabled?: boolean
}) {
  const matching = useBatchMatch(tracks, onMatched, allowNewTracks, resolveTracks)
  const label = matching.busy ? '停止匹配' : '自动匹配'
  const icon = matching.busy ? <Square size={16} /> : <Sparkles size={16} />
  const disabled = !matching.busy && (!tracks.length || unavailable)
  const onClick = matching.busy ? matching.stop : () => void matching.run()
  const feedback = matching.feedback && (
    <span className="batch-match-progress" role="status">
      {matching.busy && <LoaderCircle size={13} className="spin" />}
      {matching.feedback}
    </span>
  )
  if (floating) {
    return (
      <>
        <FloatingListAction label={label} short={matching.busy ? '停止' : '匹配'} icon={icon} disabled={disabled} onClick={onClick} title="同时匹配歌曲信息与歌词" />
        <FloatingListActionStatus>{feedback}</FloatingListActionStatus>
        {matching.dialog}
      </>
    )
  }
  return (
    <span className="batch-match-control">
      <button type="button" disabled={disabled} onClick={onClick} title="同时匹配歌曲信息与歌词">
        {icon}
        <span>{label}</span>
      </button>
      {feedback}
      {matching.dialog}
    </span>
  )
}
