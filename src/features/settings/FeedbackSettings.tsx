import {useCallback, useEffect, useId, useRef, useState, type SyntheticEvent, type ReactNode} from 'react'
import {isTauri} from '@tauri-apps/api/core'
import {ArrowRight, ArrowUpRight, Check, ChevronDown, CircleCheck, Copy, Globe, Headphones, LoaderCircle, MessageSquareText, Tv} from '../../shared/icons'
import {LargeDialog} from '../../large-screen/LargeDialog'
import {accountEpoch} from '../../services/accountScope'
import {formatDiagnosticEnvironment, readDiagnosticEnvironment, type DiagnosticEnvironment} from '../../services/diagnosticEnvironment'
import {openFeedbackLink, previewFeedbackDiagnostic, readFeedbackAccount, readFeedbackPolicy, sendFeedback, type FeedbackAccount, type FeedbackCategory, type FeedbackDiagnostic, type FeedbackPolicy} from '../../services/feedback'
import {reportFeedbackStatus, useFeedbackUpdates} from '../../services/feedbackUpdates'
import {feedbackNotificationsEnabled, feedbackNotificationsSupported, setFeedbackNotificationsEnabled} from '../../services/feedbackNotifications'
import {FEEDBACK_IMAGE_MAX_COUNT, feedbackClipboardImages, readFeedbackImages, type FeedbackImage} from '../../services/feedbackImages'
import {isLargeScreen, isMobile} from '../../services/platform'
import {commandErrorMessage} from '../../services/userErrors'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {copyText} from '../../shared/copyText'
import {MobilePage} from '../../shared/MobilePage'
import {Select} from '../../shared/Select'
import {currentDisplayVersion} from '../../shared/version'
import {FeedbackHistory} from './FeedbackHistory'
import {FeedbackDiagnosticAttachment} from './FeedbackDiagnosticAttachment'
import {FeedbackImageAttachment} from './FeedbackImageAttachment'
import {FeedbackEntryContext, useOpenFeedback, type FeedbackEntry} from './feedbackEntry'
import './feedback-settings.css'

const categories: Record<FeedbackCategory, string> = {
  bug: '问题反馈',
  suggestion: '功能建议',
  copyright: '版权与权利',
  other: '其他'
}
type AccountView = FeedbackAccount & {epoch: number}
const supportGroup = '1137265499'

type FeedbackDraft = FeedbackEntry & {epoch: number}

export function FeedbackProvider({children, onLogin}: {readonly children: ReactNode; readonly onLogin: () => void}) {
  const [draft, setDraft] = useState<FeedbackDraft>()
  const afterLogin = useRef<FeedbackEntry | undefined>(undefined)
  const open = useCallback((entry: FeedbackEntry = {}) => {
    if (!isTauri()) return
    afterLogin.current = undefined
    setDraft({...entry, epoch: accountEpoch()})
  }, [])
  useEffect(() => {
    const onAccountChanged = () => {
      const entry = afterLogin.current
      if (!entry) return
      const epoch = accountEpoch()
      void readFeedbackAccount()
        .then(account => {
          if (afterLogin.current !== entry || epoch !== accountEpoch()) return
          afterLogin.current = undefined
          if (account) setDraft(current => current ?? {...entry, epoch})
        })
        .catch(() => {
          if (afterLogin.current === entry && epoch === accountEpoch()) afterLogin.current = undefined
        })
    }
    window.addEventListener('bilimusic-account-changed', onAccountChanged)
    return () => window.removeEventListener('bilimusic-account-changed', onAccountChanged)
  }, [])
  const close = () => setDraft(undefined)
  const title = '意见反馈'
  const form = draft && (
    <FeedbackForm
      draft={draft}
      onClose={close}
      onLogin={() => {
        afterLogin.current = {title: draft.title}
        close()
        onLogin()
      }}
    />
  )
  return (
    <FeedbackEntryContext.Provider value={open}>
      {children}
      {draft &&
        (isLargeScreen ? (
          <LargeDialog title={title} onClose={close} className="feedback-dialog">
            {form}
          </LargeDialog>
        ) : isMobile ? (
          <MobilePage title={title} onBack={close} className="feedback-mobile-page">
            {form}
          </MobilePage>
        ) : (
          <CollectionDialog title={title} onClose={close} className="feedback-dialog">
            {form}
          </CollectionDialog>
        ))}
    </FeedbackEntryContext.Provider>
  )
}

export function FeedbackSettings() {
  const open = useOpenFeedback()
  const unread = useFeedbackUpdates(state => state.unreadIds.size > 0)
  if (!isTauri()) return null
  const title = '意见反馈'
  return (
    <section className="settings-card feedback-settings-entry" aria-label={title}>
      <div className="settings-icon">
        <MessageSquareText />
      </div>
      <div>
        <strong>{title}</strong>
        <small>{unread ? '反馈有新进展' : '报告问题或提出建议'}</small>
      </div>
      <button type="button" onClick={() => open(unread ? {view: 'history'} : undefined)}>
        {unread ? '查看反馈' : '填写反馈'}
        {unread && <span className="feedback-unread-dot" aria-hidden="true" />}
      </button>
    </section>
  )
}

function FeedbackForm({draft, onClose, onLogin}: {readonly draft: FeedbackDraft; readonly onClose: () => void; readonly onLogin: () => void}) {
  const id = useId()
  const form = useRef<HTMLFormElement>(null)
  const attachmentRead = useRef<symbol | undefined>(undefined)
  const diagnosticSeed = useRef<FeedbackDraft | undefined>(draft)
  const diagnosticRead = useRef<symbol | undefined>(undefined)
  const submitting = useRef(false)
  const [category, setCategory] = useState<FeedbackCategory>('bug')
  const [title, setTitle] = useState(draft.title ?? '')
  const [message, setMessage] = useState('')
  const [anonymous, setAnonymous] = useState(false)
  const [view, setView] = useState<'submit' | 'history'>(draft.view ?? 'submit')
  const [email, setEmail] = useState('')
  const [contact, setContact] = useState('')
  const [account, setAccount] = useState<AccountView | null>()
  const unreadIds = useFeedbackUpdates(state => (state.accountSession === account?.accountSession ? state.unreadIds : undefined))
  const updateRevisions = useFeedbackUpdates(state => (view === 'history' && state.accountSession === account?.accountSession ? state.updates : undefined))
  const hasUnread = Boolean(unreadIds?.size)
  const onStatusLoaded = useCallback(
    (id: string, revision: string) => {
      if (account) reportFeedbackStatus(account.accountSession, id, revision)
    },
    [account]
  )
  const onStatusSeen = useCallback(
    (id: string, revision: string) => {
      if (account) reportFeedbackStatus(account.accountSession, id, revision, true)
    },
    [account]
  )
  const [accountError, setAccountError] = useState(false)
  const [accountReload, setAccountReload] = useState(0)
  const [includeEnvironment, setIncludeEnvironment] = useState(true)
  const [environmentOpen, setEnvironmentOpen] = useState(false)
  const [environment, setEnvironment] = useState<DiagnosticEnvironment>()
  const [environmentError, setEnvironmentError] = useState(false)
  const [images, setImages] = useState<FeedbackImage[]>([])
  const [readingImages, setReadingImages] = useState(false)
  const [imageError, setImageError] = useState('')
  const [diagnostic, setDiagnostic] = useState<FeedbackDiagnostic>()
  const [diagnosticBusy, setDiagnosticBusy] = useState(false)
  const [diagnosticError, setDiagnosticError] = useState('')
  const [policy, setPolicy] = useState<FeedbackPolicy>()
  const [policyOpen, setPolicyOpen] = useState(false)
  const [policyError, setPolicyError] = useState(false)
  const [policyReload, setPolicyReload] = useState(0)
  const [consent, setConsent] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState<{id: string; anonymous: boolean}>()
  const [openInHistory, setOpenInHistory] = useState<string>()
  const [copyStatus, setCopyStatus] = useState('')
  const [notificationsEnabled, setNotificationsEnabledState] = useState(feedbackNotificationsEnabled)
  const [notificationsBusy, setNotificationsBusy] = useState(false)
  const [notificationsNotice, setNotificationsNotice] = useState('')
  const attachEnvironment = category === 'bug' && includeEnvironment
  const toggleNotifications = async () => {
    if (notificationsBusy) return
    setNotificationsBusy(true)
    setNotificationsNotice('')
    try {
      if (notificationsEnabled) {
        await setFeedbackNotificationsEnabled(false)
        setNotificationsEnabledState(false)
        return
      }
      const result = await setFeedbackNotificationsEnabled(true)
      setNotificationsEnabledState(result.enabled)
      if (!result.enabled) setNotificationsNotice(result.reason === 'denied' ? '系统未允许通知，请在系统设置中允许 BiliMusic 发送通知后重试。' : '当前平台暂不支持应用通知。')
    } finally {
      setNotificationsBusy(false)
    }
  }

  useEffect(() => {
    let generation = 0
    const load = () => {
      const request = ++generation
      const epoch = accountEpoch()
      void readFeedbackAccount().then(
        value => {
          if (request === generation && epoch === accountEpoch()) setAccount(value ? {...value, epoch} : null)
        },
        () => {
          if (request === generation && epoch === accountEpoch()) {
            setAccountError(true)
            setAccount(null)
          }
        }
      )
    }
    const reset = () => {
      generation++
      setAccount(undefined)
      setAccountError(false)
      setAnonymous(false)
      setView('submit')
      setReceipt(undefined)
      setOpenInHistory(undefined)
      setTitle('')
      setMessage('')
      setEmail('')
      setContact('')
      setImages([])
      attachmentRead.current = undefined
      setReadingImages(false)
      setImageError('')
      diagnosticSeed.current = undefined
      diagnosticRead.current = undefined
      setDiagnostic(undefined)
      setDiagnosticBusy(false)
      setDiagnosticError('')
      setConsent(false)
      setCopyStatus('')
      setError('')
    }
    const changed = () => {
      reset()
      load()
    }
    load()
    window.addEventListener('bilimusic-account-changing', reset)
    window.addEventListener('bilimusic-account-changed', changed)
    return () => {
      generation++
      diagnosticRead.current = undefined
      window.removeEventListener('bilimusic-account-changing', reset)
      window.removeEventListener('bilimusic-account-changed', changed)
    }
  }, [accountReload])

  useEffect(() => {
    if (!account) return
    let active = true
    void readFeedbackPolicy().then(
      value => {
        if (active) setPolicy(value)
      },
      () => {
        if (active) setPolicyError(true)
      }
    )
    return () => {
      active = false
    }
  }, [account, policyReload])

  useEffect(() => {
    if (!account || !attachEnvironment || environment) return
    let active = true
    void readDiagnosticEnvironment().then(
      value => {
        if (active) setEnvironment(value)
      },
      () => {
        if (active) setEnvironmentError(true)
      }
    )
    return () => {
      active = false
    }
  }, [account, attachEnvironment, environment])

  const contactRequired = category === 'copyright'
  const reloadPolicy = () => {
    setConsent(false)
    setPolicy(undefined)
    setPolicyError(false)
    setPolicyReload(value => value + 1)
  }
  const confirmAccountAgain = () => {
    setAnonymous(false)
    setConsent(false)
    setAccountError(false)
    setAccount(undefined)
    diagnosticSeed.current = undefined
    diagnosticRead.current = undefined
    setDiagnostic(undefined)
    setDiagnosticBusy(false)
    setDiagnosticError('')
    setAccountReload(value => value + 1)
  }

  const selectDiagnostic = useCallback(
    (operation: string) => {
      if (!account || account.epoch !== accountEpoch() || submitting.current) return
      const request = Symbol()
      const current = () => diagnosticRead.current === request && account.epoch === accountEpoch()
      diagnosticRead.current = request
      setDiagnosticBusy(true)
      setDiagnosticError('')
      void previewFeedbackDiagnostic(account.accountSession, operation)
        .then(
          snapshot => {
            if (current()) setDiagnostic(snapshot)
          },
          cause => {
            if (current()) setDiagnosticError(commandErrorMessage(cause, '无法读取这次诊断，可以选择其他记录'))
          }
        )
        .finally(() => {
          if (!current()) return
          diagnosticRead.current = undefined
          setDiagnosticBusy(false)
        })
    },
    [account]
  )

  useEffect(() => {
    const seed = diagnosticSeed.current
    if (!account || !seed?.operation || seed.epoch !== account.epoch) return
    diagnosticSeed.current = undefined
    selectDiagnostic(seed.operation)
  }, [account, selectDiagnostic])

  const addImages = useCallback(
    async (files: File[]) => {
      if (!files.length || submitting.current || attachmentRead.current) return
      const request = Symbol()
      const epoch = accountEpoch()
      const currentRead = () => attachmentRead.current === request && epoch === accountEpoch()
      attachmentRead.current = request
      setReadingImages(true)
      setImageError('')
      try {
        const result = await readFeedbackImages(files, images.length)
        if (!currentRead()) return
        setImages(current => [...current, ...result.images].slice(0, FEEDBACK_IMAGE_MAX_COUNT))
        setImageError(result.errors.join('。'))
      } catch {
        if (currentRead()) setImageError('无法读取图片，请重试')
      } finally {
        if (currentRead()) {
          attachmentRead.current = undefined
          setReadingImages(false)
        }
      }
    },
    [images.length]
  )

  useEffect(() => {
    if (!account || view !== 'submit' || receipt) return
    const paste = (event: ClipboardEvent) => {
      const container = form.current?.closest('.feedback-dialog, .feedback-mobile-page')
      if (!container || event.defaultPrevented || container.getAttribute('data-closing') === 'true') return
      const target = event.target
      if (target instanceof Node && target !== document.body && target !== document && !container.contains(target)) return
      const files = feedbackClipboardImages(event.clipboardData)
      if (!files.length) return
      event.preventDefault()
      void addImages(files)
    }
    document.addEventListener('paste', paste)
    return () => document.removeEventListener('paste', paste)
  }, [account, addImages, receipt, view])

  const submit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting.current || attachmentRead.current || diagnosticRead.current || !consent || !policy || (attachEnvironment && !environment)) return
    const epoch = accountEpoch()
    if (!account || account.epoch !== epoch) {
      confirmAccountAgain()
      setError('B 站账号已变更，请重新确认后提交')
      return
    }
    const cleanedTitle = title.trim()
    const cleanedMessage = message.trim()
    const reply = contactRequired ? contact.trim() : ''
    const replyEmail = contactRequired ? email.trim() : ''
    if (cleanedTitle.length < 3) {
      setError('标题至少填写 3 个字符')
      return
    }
    if (cleanedMessage.length < 10) {
      setError('请填写至少 10 个字符，方便我们了解情况')
      return
    }
    if (replyEmail && !event.currentTarget.querySelector<HTMLInputElement>('input[type="email"]')?.validity.valid) {
      setError('请填写有效的邮箱')
      return
    }
    if (contactRequired && !reply && !replyEmail) {
      setError('版权反馈请留下邮箱或其他联系方式')
      return
    }
    setError('')
    submitting.current = true
    setSending(true)
    try {
      const result = await sendFeedback({
        category,
        title: cleanedTitle,
        message: cleanedMessage,
        contact: reply,
        consent: true,
        anonymous,
        policyVersion: policy.version,
        accountSession: account.accountSession,
        images,
        ...(replyEmail ? {email: replyEmail} : {}),
        ...(attachEnvironment && environment ? {environment} : {}),
        ...(diagnostic ? {diagnostic} : {})
      })
      if (epoch !== accountEpoch()) return
      setReceipt({id: result.id, anonymous})
      setTitle('')
      setMessage('')
      setEmail('')
      setContact('')
      setAnonymous(false)
      setConsent(false)
      setCopyStatus('')
      setImages([])
      setDiagnostic(undefined)
      setDiagnosticError('')
    } catch (cause) {
      if (epoch !== accountEpoch()) return
      const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
      if (code === 'feedback_account_changed') confirmAccountAgain()
      if (code === 'feedback_login_required') {
        setAnonymous(false)
        setConsent(false)
        setAccount(null)
      }
      if (code === 'feedback_policy_changed') {
        reloadPolicy()
        setPolicyOpen(true)
      }
      setError(commandErrorMessage(cause, '反馈提交失败，请重试'))
    } finally {
      submitting.current = false
      setSending(false)
    }
  }

  if (!account)
    return (
      <div className="feedback-page-content">
        <div className="feedback-account-state">
          <span className="feedback-account-icon" aria-hidden="true">
            {account === undefined ? <LoaderCircle size={25} className="spin" /> : <MessageSquareText size={27} />}
          </span>
          {account === undefined ? (
            <p role="status">正在确认 B 站登录状态…</p>
          ) : (
            <>
              <strong>{accountError ? '暂时无法确认登录状态' : error || '登录 B 站后可提交反馈'}</strong>
              <button type="button" className="collection-primary feedback-primary" onClick={accountError ? confirmAccountAgain : onLogin}>
                {accountError ? '重试' : '登录 B 站'}
                <ArrowRight size={16} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
        <FeedbackSupport standalone />
      </div>
    )

  const navigation = (
    <nav className="feedback-navigation" aria-label="意见反馈">
      <button type="button" aria-pressed={view === 'submit'} disabled={sending} onClick={() => setView('submit')}>
        提交反馈
      </button>
      <button
        type="button"
        aria-pressed={view === 'history'}
        aria-label={hasUnread ? '我的反馈，有未读进展' : undefined}
        disabled={sending}
        onClick={() => {
          setReceipt(undefined)
          setOpenInHistory(undefined)
          setView('history')
        }}
      >
        我的反馈
        {hasUnread && <span className="feedback-unread-dot" aria-hidden="true" />}
      </button>
    </nav>
  )
  const notificationPreference = feedbackNotificationsSupported() ? (
    <div className="feedback-notification-preference">
      <FeedbackCheck checked={notificationsEnabled} onToggle={() => void toggleNotifications()}>
        反馈有新进展时发送应用通知
      </FeedbackCheck>
      {notificationsNotice && <small role="status">{notificationsNotice}</small>}
    </div>
  ) : null

  if (view === 'history')
    return (
      <div className="feedback-page-content">
        {navigation}
        {notificationPreference}
        <FeedbackHistory key={account.accountSession} accountSession={account.accountSession} initiallyExpanded={openInHistory} unreadIds={unreadIds} updateRevisions={updateRevisions} pasteHint={!isMobile} onStatusLoaded={onStatusLoaded} onStatusSeen={onStatusSeen} />
      </div>
    )

  if (receipt)
    return (
      <div className="feedback-receipt">
        <CircleCheck size={34} aria-hidden="true" />
        <strong role="status">反馈已收到</strong>
        <div className="feedback-receipt-number">
          <span>反馈编号</span>
          <code>{receipt.id}</code>
        </div>
        <div className="feedback-actions">
          <button
            type="button"
            className="collection-flat-button"
            onClick={() => {
              void copyText(receipt.id).then(
                () => setCopyStatus('已复制编号'),
                () => setCopyStatus('复制失败，请重试')
              )
            }}
          >
            <Copy size={16} />
            复制编号
          </button>
          {receipt.anonymous ? (
            <button type="button" className="collection-primary feedback-primary" onClick={onClose}>
              完成
            </button>
          ) : (
            <button
              type="button"
              className="collection-primary feedback-primary"
              onClick={() => {
                setOpenInHistory(receipt.id)
                setReceipt(undefined)
                setView('history')
              }}
            >
              查看进度
            </button>
          )}
        </div>
        {copyStatus && <small role="status">{copyStatus}</small>}
      </div>
    )

  return (
    <div className="feedback-page-content">
      {navigation}
      {notificationPreference}
      <form ref={form} className="feedback-form" noValidate onSubmit={event => void submit(event)}>
        <fieldset disabled={sending} className="feedback-fieldset">
          <div className="feedback-fields">
            <div className="feedback-subject">
              <div className="feedback-field">
                <span>类型</span>
                <span className="feedback-select">
                  <Select label="类型" value={category} options={Object.entries(categories).map(([value, label]) => ({value, label}))} onChange={value => setCategory(value as FeedbackCategory)} />
                </span>
              </div>
              <label className="feedback-field">
                <span>标题</span>
                <input value={title} maxLength={120} onChange={event => setTitle(event.target.value)} placeholder="用一句话概括" />
              </label>
            </div>
            <label className="feedback-field">
              <span>描述</span>
              <textarea tabIndex={0} value={message} maxLength={5000} onChange={event => setMessage(event.target.value)} rows={4} placeholder={category === 'bug' ? '你进行了什么操作？遇到了什么问题？' : '写下你想反馈的内容'} />
            </label>
            <FeedbackDiagnosticAttachment
              diagnostic={diagnostic}
              busy={diagnosticBusy}
              error={diagnosticError}
              onSelect={selectDiagnostic}
              onRemove={() => {
                setDiagnostic(undefined)
                setDiagnosticError('')
                setError('')
              }}
            />
            <FeedbackImageAttachment
              images={images}
              reading={readingImages}
              error={imageError}
              pasteHint={!isMobile}
              onAdd={files => void addImages(files)}
              onRemove={index => {
                setImages(current => current.filter((_, position) => position !== index))
                setImageError('')
              }}
            />
            <div className="feedback-disclosure-fields">
              {contactRequired && (
                <div className="feedback-copyright-contact">
                  <div className="feedback-section-heading">
                    <strong>联系方式</strong>
                    <small>至少填写一项，用于核实权属</small>
                  </div>
                  <label className="feedback-field">
                    <span>邮箱</span>
                    <input type="email" autoComplete="email" value={email} maxLength={254} onChange={event => setEmail(event.target.value)} placeholder="接收核实结果的邮箱" />
                  </label>
                  <label className="feedback-field">
                    <span>其他联系方式</span>
                    <input value={contact} maxLength={200} onChange={event => setContact(event.target.value)} placeholder="例如 QQ 号" />
                  </label>
                </div>
              )}
              <div className="feedback-anonymity">
                <FeedbackCheck
                  checked={anonymous}
                  onToggle={() => {
                    setAnonymous(value => !value)
                    setConsent(false)
                  }}
                >
                  匿名反馈
                </FeedbackCheck>
                {anonymous ? (
                  <small className="feedback-anonymous-notice">匿名提交后，无法在「我的反馈」查看处理进度。</small>
                ) : (
                  <small className="feedback-uid">
                    将关联 B 站 UID <strong>{account.uid}</strong>，可在本机查看进度。
                  </small>
                )}
              </div>
              {category === 'bug' && (
                <div className="feedback-environment">
                  <div className="feedback-environment-row">
                    <FeedbackCheck
                      checked={includeEnvironment}
                      onToggle={() => {
                        setEnvironmentError(false)
                        setIncludeEnvironment(value => !value)
                      }}
                    >
                      附上本机环境
                    </FeedbackCheck>
                    {includeEnvironment &&
                      (environment ? (
                        <button type="button" className="feedback-policy-link" aria-expanded={environmentOpen} aria-controls={`${id}-environment`} onClick={() => setEnvironmentOpen(value => !value)}>
                          {environmentOpen ? '收起环境' : '查看环境'}
                        </button>
                      ) : (
                        <small role="status">{environmentError ? '读取失败，可取消勾选后提交' : '正在读取本机环境…'}</small>
                      ))}
                  </div>
                  {includeEnvironment && environment && (
                    <pre id={`${id}-environment`} className="feedback-environment-preview" hidden={!environmentOpen}>
                      {formatDiagnosticEnvironment(currentDisplayVersion, environment)}
                    </pre>
                  )}
                </div>
              )}
            </div>
            <div className="feedback-consent">
              {policy ? (
                <>
                  <div className="feedback-consent-row">
                    <FeedbackCheck checked={consent} onToggle={() => setConsent(value => !value)}>
                      {anonymous ? '我已阅读并同意' : '同意附上 B 站 UID，并接受'}
                    </FeedbackCheck>
                    <button type="button" className="feedback-policy-link" aria-expanded={policyOpen} aria-controls={`${id}-policy`} onClick={() => setPolicyOpen(value => !value)}>
                      {policy.title}
                    </button>
                  </div>
                  <div className="feedback-policy" id={`${id}-policy`} hidden={!policyOpen}>
                    {policy.sections.map(([heading, body]) => (
                      <section key={heading}>
                        <strong>{heading}</strong>
                        <p>{body}</p>
                      </section>
                    ))}
                  </div>
                </>
              ) : policyError ? (
                <div className="feedback-consent-row">
                  <small role="status">暂时无法读取隐私说明</small>
                  <button type="button" className="feedback-policy-link" onClick={reloadPolicy}>
                    重试
                  </button>
                </div>
              ) : (
                <small role="status">正在读取隐私说明…</small>
              )}
            </div>
          </div>
        </fieldset>
        {error && (
          <p className="feedback-error" role="alert">
            {error}
          </p>
        )}
        <div className="feedback-actions">
          <button type="submit" className="collection-primary feedback-primary" disabled={!consent || !policy || sending || readingImages || diagnosticBusy || (attachEnvironment && !environment)}>
            {sending && <LoaderCircle className="spin" size={16} />}
            {sending ? '正在提交…' : '提交反馈'}
          </button>
        </div>
      </form>
      <FeedbackSupport />
    </div>
  )
}

function FeedbackSupport({standalone = false}: {readonly standalone?: boolean}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const linkRequest = useRef(0)
  const openLink = async (destination: 'author' | 'website' | 'group') => {
    const request = ++linkRequest.current
    const epoch = accountEpoch()
    const showNotice = (message: string) => {
      if (request === linkRequest.current && epoch === accountEpoch()) setNotice(message)
    }
    setNotice('')
    if (destination !== 'group') {
      await openFeedbackLink(destination).catch(() => showNotice('无法打开链接，请在浏览器中访问。'))
      return
    }

    const [copy, jump] = await Promise.allSettled([copyText(supportGroup), openFeedbackLink('group')])
    if (jump.status === 'fulfilled') {
      showNotice(copy.status === 'fulfilled' ? `已复制 QQ 群号 ${supportGroup}，正在跳转到 QQ…` : `正在跳转到 QQ（群号 ${supportGroup}）…`)
    } else {
      showNotice(copy.status === 'fulfilled' ? `已复制 QQ 群号 ${supportGroup}，请打开 QQ 搜索加入。` : `无法打开 QQ，请手动搜索群号 ${supportGroup}。`)
    }
  }
  return (
    <section className="feedback-support" data-standalone={standalone || undefined} aria-label="人工联系">
      {standalone ? (
        <h3 className="feedback-support-heading">人工联系</h3>
      ) : (
        <button type="button" className="feedback-support-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
          <Headphones size={17} aria-hidden="true" />
          <span>人工联系</span>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      )}
      {(standalone || open) && (
        <div className="feedback-support-list" id={id}>
          <button type="button" data-channel="author" title="space.bilibili.com/295967580" onClick={() => void openLink('author')}>
            <span className="feedback-support-icon" aria-hidden="true">
              <Tv size={19} />
            </span>
            <span className="feedback-support-copy">
              <strong>作者 B 站主页</strong>
              <small>space.bilibili.com</small>
            </span>
            <ArrowUpRight size={16} className="feedback-support-action" aria-hidden="true" />
          </button>
          <button type="button" data-channel="website" onClick={() => void openLink('website')}>
            <span className="feedback-support-icon" aria-hidden="true">
              <Globe size={19} />
            </span>
            <span className="feedback-support-copy">
              <strong>BiliMusic 官网</strong>
              <small>bilimusic.cn</small>
            </span>
            <ArrowUpRight size={16} className="feedback-support-action" aria-hidden="true" />
          </button>
          <button type="button" data-channel="group" title="复制群号并打开 QQ" aria-label={`复制 QQ 2 群群号 ${supportGroup} 并打开 QQ`} onClick={() => void openLink('group')}>
            <span className="feedback-support-icon" aria-hidden="true">
              <MessageSquareText size={19} />
            </span>
            <span className="feedback-support-copy">
              <strong>QQ 群（2 群）</strong>
              <small>{supportGroup} · 打开 QQ</small>
            </span>
            <ArrowUpRight size={16} className="feedback-support-action" aria-hidden="true" />
          </button>
        </div>
      )}
      {notice && (standalone || open) && (
        <small className="feedback-support-status" role="status">
          {notice}
        </small>
      )}
    </section>
  )
}

function FeedbackCheck({checked, onToggle, children}: {readonly checked: boolean; readonly onToggle: () => void; readonly children: string}) {
  return (
    <button type="button" className="feedback-check" role="checkbox" aria-checked={checked} onClick={onToggle}>
      <span className="feedback-check-mark" aria-hidden="true">
        <Check size={14} />
      </span>
      <span>{children}</span>
    </button>
  )
}
