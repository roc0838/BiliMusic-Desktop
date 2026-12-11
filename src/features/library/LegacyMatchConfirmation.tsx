import {useEffect, useRef, useState} from 'react'
import type {BatchMatchPreflight} from '../../services/batchMatching'
import {accountEpoch} from '../../services/accountScope'
import {CollectionDialog} from '../../shared/CollectionDialog'

type Choice = boolean | undefined
type Confirmation = {reply?: (choice: Choice) => void}

export function useLegacyMatchConfirmation() {
  const active = useRef<Confirmation | null>(null)
  const [pending, setPending] = useState(false)
  const [summary, setSummary] = useState<BatchMatchPreflight | null>(null)
  useEffect(() => {
    const dispose = () => {
      const operation = active.current
      active.current = null
      operation?.reply?.(undefined)
    }
    const reset = () => {
      dispose()
      setSummary(null)
      setPending(false)
    }
    window.addEventListener('bilimusic-account-changing', reset)
    return () => {
      dispose()
      window.removeEventListener('bilimusic-account-changing', reset)
    }
  }, [])

  const confirm = async (loadSummary: (current: () => boolean) => Promise<BatchMatchPreflight>): Promise<Choice> => {
    if (active.current) return
    const operation: Confirmation = {}
    const epoch = accountEpoch()
    const current = () => active.current === operation && epoch === accountEpoch()
    active.current = operation
    setPending(true)
    try {
      const summary = await loadSummary(current)
      if (!current()) return
      if (!summary.legacy) return false
      return await new Promise<Choice>(resolve => {
        operation.reply = resolve
        setSummary(summary)
      })
    } catch (error) {
      if (current()) throw error
    } finally {
      if (active.current === operation) {
        active.current = null
        setSummary(null)
        setPending(false)
      }
    }
  }
  const cancel = () => {
    const operation = active.current
    active.current = null
    operation?.reply?.(undefined)
    setSummary(null)
    setPending(false)
  }
  const dialog = summary && (
    <CollectionDialog title="匹配前确认" mobileSheet stacked onClose={cancel} className="confirm-removal-dialog legacy-match-dialog">
      <p>{summary.protected > 0 ? `本次共选 ${summary.total} 首曲目：${summary.legacy} 首来自旧版本（无法区分手动或自动匹配），另有 ${summary.protected} 首已手动修改信息或歌词，将自动保留并跳过。` : `本次共选 ${summary.total} 首曲目，其中 ${summary.legacy} 首来自旧版本，无法区分是手动修改还是自动匹配。`}</p>
      <footer>
        <button type="button" className="ui-btn ui-btn-ghost" data-focus="legacy-match-cancel" onClick={cancel}>
          取消
        </button>
        <button type="button" className="ui-btn ui-btn-secondary" data-focus="legacy-match-skip" onClick={() => active.current?.reply?.(false)}>
          跳过旧记录
        </button>
        <button type="button" className="ui-btn ui-btn-primary" data-focus="legacy-match-overwrite" data-dialog-autofocus onClick={() => active.current?.reply?.(true)}>
          重新匹配旧记录
        </button>
      </footer>
    </CollectionDialog>
  )
  return {confirm, cancel, dialog, pending}
}
