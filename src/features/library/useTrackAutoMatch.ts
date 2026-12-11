import {useEffect, useRef, useState} from 'react'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {matchBatchTrack, notifyBatchLyrics} from '../../services/batchMatching'
import {commandErrorMessage} from '../../services/userErrors'
import {usePlayerStore} from '../player/playerStore'
import {resolveEditableTrack} from './editableTrack'

type Notice = {message: string; pending?: boolean; tone?: 'error'}

export function useTrackAutoMatch(refresh: () => void) {
  const operations = useRef(new Map<string, AbortController>())
  const [matching, setMatching] = useState<ReadonlySet<string>>(() => new Set())
  const [notice, setNotice] = useState<Notice>()
  useEffect(() => {
    const active = operations.current
    const stop = () => {
      for (const controller of active.values()) controller.abort()
      active.clear()
    }
    const reset = () => {
      stop()
      setMatching(new Set())
      setNotice(undefined)
    }
    window.addEventListener('bilimusic-account-changing', reset)
    return () => {
      window.removeEventListener('bilimusic-account-changing', reset)
      stop()
    }
  }, [])
  useEffect(() => {
    if (!notice || notice.pending) return
    const timer = window.setTimeout(() => setNotice(undefined), 4000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const run = async (track: Track) => {
    const active = operations.current
    if (active.has(track.id)) return
    const controller = new AbortController()
    const epoch = accountEpoch()
    const current = () => epoch === accountEpoch() && !controller.signal.aborted
    const check = () => {
      if (!current()) throw new DOMException('已停止匹配', 'AbortError')
    }
    active.set(track.id, controller)
    setMatching(new Set(active.keys()))
    const title = track.displayTitle || track.title
    setNotice({message: `正在自动匹配「${title}」…`, pending: true})
    let resolvedId = track.id
    try {
      const resolved = await resolveEditableTrack(track, current)
      if (!resolved || !current()) return
      if (resolved.id !== track.id) {
        if (active.has(resolved.id)) {
          setNotice({message: `正在自动匹配「${title}」…`})
          return
        }
        resolvedId = resolved.id
        active.set(resolvedId, controller)
        setMatching(new Set(active.keys()))
      }
      const result = await matchBatchTrack(resolved, check, {allowNewTracks: true, overwriteLegacy: true, forceOverwrite: true, signal: controller.signal})
      check()
      switch (result.outcome) {
        case 'matched':
          usePlayerStore.getState().updateTrack(result.track)
          await notifyBatchLyrics(result.track.id, check)
          window.dispatchEvent(new Event('bilimusic-data-changed'))
          refresh()
          setNotice({message: `已自动匹配：${result.track.title}${result.track.artist ? ' - ' + result.track.artist : ''}`})
          break
        case 'unmatched':
          setNotice({message: `未找到「${title}」的匹配歌曲或歌词`})
          break
        case 'conflict':
        case 'protected':
          setNotice({message: `「${title}」刚刚被修改，请重试自动匹配`, tone: 'error'})
          break
        case 'failed':
          setNotice({message: `自动匹配失败：${commandErrorMessage(result.reason)}`, tone: 'error'})
          break
      }
    } catch (cause) {
      if (current()) setNotice({message: `自动匹配失败：${commandErrorMessage(cause)}`, tone: 'error'})
    } finally {
      if (current()) {
        active.delete(track.id)
        active.delete(resolvedId)
        setMatching(new Set(active.keys()))
      }
    }
  }

  return {run, matching, notice, dismiss: () => setNotice(undefined)}
}
