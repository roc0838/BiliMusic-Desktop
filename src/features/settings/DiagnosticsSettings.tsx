import {SettingsDisclosure} from './SettingsDisclosure'
import {useEffect, useState} from 'react'
import {Activity, Copy, Download, RefreshCw, Trash2} from '../../shared/icons'
import {isTauri} from '@tauri-apps/api/core'
import {accountEpoch} from '../../services/accountScope'
import {clearDiagnostics, diagnosticsRecent, saveDiagnosticsReport, type DiagnosticArea, type DiagnosticRecord} from '../../services/diagnostics'
import {formatDiagnosticEnvironment, readDiagnosticEnvironment, type DiagnosticEnvironment} from '../../services/diagnosticEnvironment'
import {isMobile} from '../../services/platform'
import {copyText} from '../../shared/copyText'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {currentDisplayVersion} from '../../shared/version'
import {LargeDialog} from '../../large-screen/LargeDialog'
import {DiagnosticFilters, DiagnosticTimeline, diagnosticHeading} from './DiagnosticTimeline'
import {useOpenFeedback} from './feedbackEntry'

export function DiagnosticsViewer({onClose, large = false, operation, initialArea}: {readonly onClose: () => void; readonly large?: boolean; readonly operation?: string; readonly initialArea?: DiagnosticArea}) {
  const openFeedback = useOpenFeedback()
  const [area, setArea] = useState<DiagnosticArea | undefined>(initialArea)
  const [revision, reload] = useState(0)
  const [records, setRecords] = useState<DiagnosticRecord[]>()
  const [environment, setEnvironment] = useState<DiagnosticEnvironment>()
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [trace, setTrace] = useState(operation)
  const visibleRecords = trace ? records?.filter(record => record.event.operation === trace) : records
  useEffect(() => {
    let alive = true
    void readDiagnosticEnvironment().then(value => {
      if (alive) setEnvironment(value)
    })
    return () => {
      alive = false
    }
  }, [])
  useEffect(() => {
    const close = () => {
      setRecords(undefined)
      onClose()
    }
    window.addEventListener('bilimusic-account-changing', close)
    return () => window.removeEventListener('bilimusic-account-changing', close)
  }, [onClose])
  useEffect(() => {
    let alive = true
    setRecords(undefined)
    setError('')
    void diagnosticsRecent(trace, area).then(
      value => {
        if (alive) setRecords(value)
      },
      () => {
        if (alive) setError('暂时无法读取记录')
      }
    )
    return () => {
      alive = false
    }
  }, [trace, area, revision])

  const report = () => JSON.stringify({schemaVersion: 1, version: currentDisplayVersion, environment, exportedAt: new Date().toISOString(), records: records?.slice().reverse()}, null, 2)
  const copy = async () => {
    const epoch = accountEpoch()
    try {
      await copyText(report())
      if (epoch === accountEpoch()) setNotice('诊断已复制')
    } catch {
      if (epoch === accountEpoch()) setNotice('复制失败，请重试')
    }
  }
  const exportAll = async () => {
    const epoch = accountEpoch()
    setBusy(true)
    try {
      // 不受当前 operation / area 筛选影响，导出全部诊断记录。
      const all = await diagnosticsRecent(undefined, undefined)
      if (epoch !== accountEpoch()) return
      if (!all.length) {
        setNotice('暂无诊断记录')
        return
      }
      const full = JSON.stringify({schemaVersion: 1, version: currentDisplayVersion, environment, exportedAt: new Date().toISOString(), records: all.slice().reverse()}, null, 2)
      await copyText(full)
      if (epoch === accountEpoch()) setNotice(`已复制全部 ${all.length} 条日志`)
    } catch {
      if (epoch === accountEpoch()) setNotice('导出全部日志失败，请重试')
    } finally {
      if (epoch === accountEpoch()) setBusy(false)
    }
  }
  const save = async () => {
    const epoch = accountEpoch()
    try {
      if ((await saveDiagnosticsReport(trace, area)) && epoch === accountEpoch()) setNotice('诊断已保存')
    } catch {
      if (epoch === accountEpoch()) setNotice('无法保存诊断，请重试')
    }
  }
  const clear = async () => {
    setBusy(true)
    const epoch = accountEpoch()
    try {
      await clearDiagnostics()
      if (epoch !== accountEpoch()) return
      setConfirm(false)
      setTrace(undefined)
      reload(value => value + 1)
      setNotice('诊断已清空')
    } catch {
      if (epoch === accountEpoch()) setNotice('无法清空记录，请重试')
    } finally {
      if (epoch === accountEpoch()) setBusy(false)
    }
  }
  const Dialog = large ? LargeDialog : CollectionDialog
  return (
    <Dialog title="诊断记录" onClose={onClose} className="diagnostics-dialog">
      <p className="diagnostics-environment">{environment ? [`BiliMusic ${currentDisplayVersion}`, environment.system, environment.webview].join(' · ') : '正在读取设备信息…'}</p>
      <DiagnosticFilters
        area={trace ? null : area}
        onSelect={filter => {
          setTrace(undefined)
          setArea(filter)
          setNotice('')
        }}
      >
        {trace && <span>单次诊断 · {trace.slice(0, 8)}</span>}
      </DiagnosticFilters>
      <DiagnosticTimeline
        records={visibleRecords}
        error={error}
        detailed={Boolean(trace)}
        onOpen={
          trace
            ? undefined
            : id => {
                setArea(undefined)
                setTrace(id)
                setNotice('')
              }
        }
      />
      {confirm ? (
        <div className="diagnostics-actions">
          <span>清空本机诊断记录？</span>
          <button type="button" disabled={busy} onClick={() => setConfirm(false)}>
            取消
          </button>
          <button className="ui-btn ui-btn-danger" type="button" disabled={busy} onClick={() => void clear()}>
            清空
          </button>
        </div>
      ) : (
        <div className="diagnostics-actions">
          {trace && !!visibleRecords?.length && (
            <button
              className="diagnostics-feedback-button"
              type="button"
              onClick={() => {
                const record = visibleRecords.find(item => item.event.outcome === 'failed') ?? visibleRecords[0]
                onClose()
                openFeedback({operation: trace, title: diagnosticHeading(record)})
              }}
            >
              用这次诊断反馈
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setNotice('')
              reload(value => value + 1)
            }}
            aria-label="刷新记录"
          >
            <RefreshCw />
          </button>
          <button type="button" disabled={!records?.length} onClick={() => setConfirm(true)} aria-label="清空记录">
            <Trash2 />
          </button>
          <button type="button" disabled={!records?.length || !environment || busy} onClick={() => void exportAll()}>
            <Copy />
            导出全部日志
          </button>
          <button type="button" disabled={!records?.length || !environment} onClick={() => void copy()}>
            <Copy />
            复制报告
          </button>
          {!isMobile && (
            <button type="button" disabled={!records?.length || !environment} onClick={() => void save()}>
              <Download />
              保存报告
            </button>
          )}
        </div>
      )}
      {notice && (
        <p className="diagnostics-notice" role="status">
          {notice}
        </p>
      )}
    </Dialog>
  )
}

export function DiagnosticsSettings({large = false}: {readonly large?: boolean}) {
  const [open, setOpen] = useState(false)
  const [environment, setEnvironment] = useState<DiagnosticEnvironment>()
  const [copied, setCopied] = useState('')
  const app = isTauri()
  useEffect(() => {
    if (!app) return
    let active = true
    void readDiagnosticEnvironment().then(value => {
      if (active) setEnvironment(value)
    })
    return () => {
      active = false
    }
  }, [app])
  if (!app) return null
  const copyEnvironment = async () => {
    if (!environment) return
    try {
      await copyText(formatDiagnosticEnvironment(currentDisplayVersion, environment))
      setCopied('设备环境已复制')
    } catch {
      setCopied('复制失败，请重试')
    }
  }
  const copyPlayback = async () => {
    if (!environment) return
    const epoch = accountEpoch()
    try {
      const records = await diagnosticsRecent(undefined, 'playback')
      if (epoch !== accountEpoch()) return
      if (!records.length) {
        setCopied('暂无播放诊断记录')
        return
      }
      await copyText(JSON.stringify({schemaVersion: 1, version: currentDisplayVersion, environment, exportedAt: new Date().toISOString(), records: records.slice().reverse()}, null, 2))
      if (epoch === accountEpoch()) setCopied('播放诊断已复制')
    } catch {
      if (epoch === accountEpoch()) setCopied('复制失败，请重试')
    }
  }
  const copyAll = async () => {
    if (!environment) return
    const epoch = accountEpoch()
    try {
      const records = await diagnosticsRecent(undefined, undefined)
      if (epoch !== accountEpoch()) return
      if (!records.length) {
        setCopied('暂无诊断记录')
        return
      }
      await copyText(JSON.stringify({schemaVersion: 1, version: currentDisplayVersion, environment, exportedAt: new Date().toISOString(), records: records.slice().reverse()}, null, 2))
      if (epoch === accountEpoch()) setCopied(`已复制全部 ${records.length} 条日志`)
    } catch {
      if (epoch === accountEpoch()) setCopied('复制失败，请重试')
    }
  }
  return (
    <>
      <SettingsDisclosure icon={<Activity />} title="诊断记录" description="播放、下载、同步与启动">
        <div className="diagnostics-settings-actions">
          <button className="ui-btn ui-btn-secondary" type="button" onClick={() => setOpen(true)}>
            查看记录
          </button>
          <button className="ui-btn ui-btn-secondary" type="button" disabled={!environment} onClick={() => void copyAll()}>
            导出全部日志
          </button>
          <button className="ui-btn ui-btn-secondary" type="button" disabled={!environment} onClick={() => void copyPlayback()}>
            复制播放诊断
          </button>
          <button className="ui-btn ui-btn-secondary" type="button" disabled={!environment} onClick={() => void copyEnvironment()}>
            复制设备环境
          </button>
        </div>
        {copied && (
          <small className="diagnostics-settings-feedback" role="status">
            {copied}
          </small>
        )}
      </SettingsDisclosure>
      {open && <DiagnosticsViewer large={large} onClose={() => setOpen(false)} />}
    </>
  )
}
