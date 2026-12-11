import {FloatingListAction, FloatingListActionStatus} from '../../shared/FloatingListActions'
import {useEffect, useState} from 'react'
import {LoaderCircle, Pause, Play, Sparkles} from '../../shared/icons'
import {useQueryClient} from '@tanstack/react-query'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {biliPauseMessage, openBiliVerification, type BiliPause} from '../../services/biliRequestStatus'
import {cancelLinkedMatch, linkedMatchPreflight, loadLinkedMatch, pauseLinkedMatch, runLinkedMatch, useLinkedMatchJobs} from '../../services/linkedBatchMatching'
import {commandErrorMessage} from '../../services/userErrors'
import {useOfflinePlayback} from '../player/offlinePlayback'
import {linkedMatchCallbacks} from './linkedMatchCallbacks'
import {useLegacyMatchConfirmation} from './LegacyMatchConfirmation'

export function useLinkedMatchControls(folderId: number) {
  const client = useQueryClient()
  const status = useLinkedMatchJobs(state => state[folderId])
  const offline = useOfflinePlayback(state => state.offline)
  const epoch = accountEpoch()
  const legacy = useLegacyMatchConfirmation()
  const [feedback, setFeedback] = useState<{epoch: number; error: string}>()
  const canStart = !legacy.pending && !offline && !status?.working && status?.job?.state !== 'paused' && status?.job?.state !== 'running'
  return {
    canStart,
    dialog: legacy.dialog,
    cancel: legacy.cancel,
    error: feedback?.epoch === epoch ? feedback.error : '',
    start: async (tracks: Track[], partsOnly = false, selectedParts?: Track[]) => {
      if (!canStart || !tracks.length) return
      setFeedback(undefined)
      const selection = {tracks, partsOnly, selectedParts}
      try {
        const overwriteLegacy = await legacy.confirm(current => linkedMatchPreflight(selection, current))
        if (overwriteLegacy !== undefined && epoch === accountEpoch()) {
          await runLinkedMatch(folderId, linkedMatchCallbacks(client), selection, overwriteLegacy)
        }
      } catch (error) {
        if (epoch === accountEpoch()) setFeedback({epoch, error: commandErrorMessage(error)})
      }
    }
  }
}

export function LinkedMatchButton({folderId, tracks}: {readonly folderId: number; readonly tracks: Track[]}) {
  const matching = useLinkedMatchControls(folderId)
  return (
    <>
      <FloatingListAction label="自动匹配" short="匹配" icon={<Sparkles />} disabled={!tracks.length || !matching.canStart} onClick={() => void matching.start(tracks, true)} title="同时匹配歌曲信息与歌词" />
      {matching.error && (
        <FloatingListActionStatus>
          <span role="alert">{matching.error}</span>
        </FloatingListActionStatus>
      )}
      {matching.dialog}
    </>
  )
}

export function LinkedMatchStatus({folderId, large = false, refreshPause}: {readonly folderId: number; readonly large?: boolean; readonly refreshPause?: BiliPause}) {
  const client = useQueryClient()
  const status = useLinkedMatchJobs(state => state[folderId])
  const offline = useOfflinePlayback(state => state.offline)
  const epoch = accountEpoch()
  const [openerError, setOpenerError] = useState('')
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setOpenerError('')
    void loadLinkedMatch(folderId)
  }, [folderId, epoch])
  const job = status?.job
  const retryAt = job?.state === 'paused' ? job.retryAt : undefined
  const wait = Math.max(0, (retryAt ?? 0) - now)
  useEffect(() => {
    if (!retryAt) return
    const remaining = Math.max(0, retryAt - Date.now())
    if (!remaining) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(remaining, 2_147_483_647))
    return () => window.clearTimeout(timer)
  }, [retryAt])

  if (!status || (!job && !status.working && !status.error)) return null
  const working = status.working && job?.state !== 'paused'
  const paused = job && (job.state === 'paused' || (job.state === 'running' && !status.working))
  const reason = job?.reason
  const stage = !job ? (working ? '正在准备匹配…' : '') : working ? '匹配中' : paused ? '匹配已暂停' : job.state === 'cancelled' ? '匹配已取消' : '匹配完成'
  const duplicatePause = refreshPause && refreshPause.reason === reason && refreshPause.retryAt === job?.retryAt
  const detail = reason === 'rateLimited' || reason === 'verificationRequired' || reason === 'authRequired' ? biliPauseMessage({reason, retryAt: job?.retryAt}) : reason === 'network' ? '网络连接中断' : ''
  const finished = job?.state === 'completed' || job?.state === 'cancelled'
  const skipped = job ? job.skipped - job.protected - job.unmatched - job.conflicts : 0
  const feedback = [
    stage,
    job && `${job.done}/${job.total} 个视频`,
    job && `已匹配 ${job.matched} 首`,
    finished && job?.protected && `保留已有 ${job.protected} 首`,
    finished && job?.unmatched && `未匹配 ${job.unmatched} 首`,
    finished && job?.conflicts && `已更新 ${job.conflicts} 首`,
    finished && skipped > 0 && `跳过 ${skipped} 项`,
    finished && job?.failed && `失败 ${job.failed} 项`,
    paused && !duplicatePause && detail,
    status.error || openerError
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <div className={large ? 'large-toolbar linked-match-status' : 'collection-actions linked-match-status'}>
      <span className="batch-match-progress" role="status">
        {working && <LoaderCircle size={13} className="spin" />}
        {feedback}
      </span>
      {working && job?.state === 'running' && (
        <button type="button" onClick={() => void pauseLinkedMatch(folderId)}>
          <Pause size={16} />
          暂停匹配
        </button>
      )}
      {paused && (
        <div className="linked-match-actions">
          {reason === 'verificationRequired' && !duplicatePause && (
            <button
              type="button"
              onClick={() => {
                setOpenerError('')
                void openBiliVerification().catch(error => {
                  if (epoch === accountEpoch()) setOpenerError(commandErrorMessage(error))
                })
              }}
            >
              前往 B 站
            </button>
          )}
          <button
            type="button"
            disabled={Boolean(status.working || offline || wait)}
            onClick={() => {
              setOpenerError('')
              void runLinkedMatch(folderId, linkedMatchCallbacks(client))
            }}
          >
            <Play size={16} />
            继续匹配
          </button>
          <button type="button" disabled={status.working} onClick={() => void cancelLinkedMatch(folderId)}>
            取消任务
          </button>
        </div>
      )}
    </div>
  )
}
