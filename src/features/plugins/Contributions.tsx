import {DialogScrollRegion} from '../../shared/DialogScrollRegion'
import {Fragment, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode} from 'react'
import {ChevronRight, Puzzle, X} from '../../shared/icons'
import {executeExtension, extensionSlotVisibility, hasExtensionHost, slotArtwork, slotKey, useDesktopExtensions, type SlotModel} from './host'
import {useExtensionTools} from './workspace'
import type {ExtensionSelection} from './selection'
import {accountEpoch} from '../../services/accountScope'
import {isLargeScreen, isMobile} from '../../services/platform'
import {useTabletWidth} from '../../shared/useCompactLayout'
import {useOverlayDismiss} from '../../shared/useOverlayDismiss'
import {NeteaseLoginDialog} from '../account/NeteaseLoginDialog'
import './contributions.css'

type Slot = NonNullable<NonNullable<import('./context').PluginManifest['contributes']>['slots']>[number]

const slotTemplates: Readonly<Partial<Record<Slot['placement'], Slot['template']>>> = {
  'explore.cards': 'card',
  'explore.rankings': 'rankedList'
}

// Installation rejects mismatched slots, but packages installed by older
// builds can still reach the UI; render only the placements they declare.
function isRenderableSlot(slot: Slot): boolean {
  return slotTemplates[slot.placement] === slot.template
}

export function useHasExploreSlots() {
  return useDesktopExtensions(state => state.extensions.some(({manifest}) => manifest.contributes?.slots?.some(isRenderableSlot)))
}

export function ExploreExtensionSlots({placement, active}: Readonly<{placement: Slot['placement']; active: boolean}>) {
  const extensions = useDesktopExtensions(state => state.extensions)
  if (!hasExtensionHost) return null
  return extensions.flatMap(({manifest}) => (manifest.contributes?.slots ?? []).filter(slot => slot.placement === placement && isRenderableSlot(slot)).map(slot => <ExtensionSlot key={slotKey(manifest.id, slot.id)} plugin={manifest.id} slot={slot} active={active} />))
}

type ExploreRanking = {
  id: string
  source: string
  label: string
  span: 'auto' | 'full'
  content: ReactNode
}

function rankingSpan(layout: SlotModel['layout']): ExploreRanking['span'] {
  return layout?.span ?? (layout?.maxColumns === 2 ? 'full' : 'auto')
}

export function ExploreRankings({active}: Readonly<{active: boolean}>) {
  const extensions = useDesktopExtensions(state => state.extensions)
  const slots = useDesktopExtensions(state => state.slots)
  const tablet = useTabletWidth()
  const id = useId()
  const [choice, setChoice] = useState<Pick<ExploreRanking, 'id' | 'source'>>()
  const boards: ExploreRanking[] = hasExtensionHost
    ? extensions.flatMap(({manifest}) =>
        (manifest.contributes?.slots ?? [])
          .filter(slot => slot.placement === 'explore.rankings' && slot.template === 'rankedList')
          .map(slot => {
            const plugin = manifest.id
            const key = slotKey(plugin, slot.id)
            return {
              id: key,
              source: plugin,
              label: slot.tabLabel ?? slot.title,
              span: rankingSpan(slots[key]?.layout),
              content: <ExtensionSlot plugin={plugin} slot={slot} active={active} />
            }
          })
      )
    : []
  const singleColumn = !isLargeScreen && !tablet
  const selected = boards.find(board => board.id === choice?.id) ?? boards.find(board => board.source === choice?.source) ?? boards[0]
  const selectedId = selected?.id
  const selectedSource = selected?.source
  useEffect(() => {
    setChoice(previous => {
      if (selectedId && selectedSource) return previous?.id === selectedId ? previous : {id: selectedId, source: selectedSource}
      return undefined
    })
  }, [selectedId, selectedSource])

  if (!boards.length) return null
  const tabs = isMobile && singleColumn && boards.length > 1
  if (!singleColumn) boards.sort((first, second) => Number(second.span === 'full') - Number(first.span === 'full'))
  const moveTabFocus = (event: ReactKeyboardEvent<HTMLButtonElement>, at: number) => {
    let next: number
    switch (event.key) {
      case 'Home':
        next = 0
        break
      case 'End':
        next = boards.length - 1
        break
      case 'ArrowLeft':
        next = (at - 1 + boards.length) % boards.length
        break
      case 'ArrowRight':
        next = (at + 1) % boards.length
        break
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
  }

  return (
    <section className="explore-hot" aria-label="榜单" data-single-column={singleColumn}>
      {tabs && (
        <div className="explore-hot-sources extension-ranking-tabs" role="tablist" aria-label="榜单来源">
          {boards.map((board, index) => (
            <button
              type="button"
              key={board.id}
              role="tab"
              id={`${id}-tab-${board.id}`}
              aria-controls={`${id}-panel-${board.id}`}
              aria-selected={board.id === selectedId}
              tabIndex={board.id === selectedId ? 0 : -1}
              onClick={() => setChoice({id: board.id, source: board.source})}
              onKeyDown={event => moveTabFocus(event, index)}
            >
              {board.label}
            </button>
          ))}
        </div>
      )}
      <div className="explore-hot-charts">
        {boards.map(board =>
          tabs ? (
            <div key={board.id} role="tabpanel" id={`${id}-panel-${board.id}`} aria-labelledby={`${id}-tab-${board.id}`} hidden={board.id !== selectedId} tabIndex={0}>
              {board.id === selectedId && board.content}
            </div>
          ) : (
            <Fragment key={board.id}>{board.content}</Fragment>
          )
        )}
      </div>
    </section>
  )
}

function ExtensionSlot({plugin, slot, active}: Readonly<{plugin: string; slot: Slot; active: boolean}>) {
  const key = slotKey(plugin, slot.id)
  const model = useDesktopExtensions(state => state.slots[key])
  const error = useDesktopExtensions(state => state.errors[plugin])
  useEffect(() => {
    if (!active) return
    extensionSlotVisibility(plugin, slot.id, true)
    return () => extensionSlotVisibility(plugin, slot.id, false)
  }, [plugin, slot.id, active])
  if (slot.template === 'card') {
    const action = model?.action ?? (slot.command ? {command: slot.command} : undefined)
    const cover = slotArtwork(plugin, model?.artwork)
    return (
      <button
        type="button"
        id={`extension-card-${key}`}
        data-focus={`extension-card-${key}`}
        className="explore-card extension-explore-card"
        disabled={!action}
        onClick={event => {
          if (!action) return
          event.currentTarget.focus({preventScroll: true})
          void executeExtension(plugin, action)
        }}
      >
        <span className="explore-card-mark" aria-hidden="true">
          {cover ? <img src={cover} alt="" /> : (model?.label ?? <Puzzle size={24} />)}
        </span>
        <span className="explore-card-copy">
          <strong>{model?.title ?? slot.title}</strong>
          {(model?.description || error) && <small>{error || model?.description}</small>}
        </span>
        <ChevronRight size={19} aria-hidden="true" />
      </button>
    )
  }
  const rows = model?.rows ?? []
  const visible = model?.layout?.initialVisibleRows ? rows.slice(0, model.layout.initialVisibleRows) : rows
  const retry = model?.retry
  return (
    <section className="explore-hot-board" data-columns={model?.layout?.maxColumns ?? 1} data-span={rankingSpan(model?.layout)}>
      <h2>{slot.title}</h2>
      {rows.length > 0 && (
        <ol className="explore-ranks">
          {visible.map((row, index) => (
            <li key={row.id}>
              <button
                type="button"
                id={`extension-ranking-${key}-row-${row.id}`}
                data-focus={`extension-ranking-${key}-row-${row.id}`}
                title={row.title}
                disabled={!row.action}
                onClick={event => {
                  event.currentTarget.focus({preventScroll: true})
                  if (row.action) void executeExtension(plugin, row.action)
                }}
              >
                <span className="explore-rank" aria-hidden="true">
                  {index + 1}
                </span>
                <span className="explore-rank-copy">
                  <span className="explore-word">{row.title}</span>
                  {row.badge && (
                    <span className="explore-hot-badge" data-badge={row.badge.kind}>
                      {row.badge.label ?? {hot: '热', new: '新', rising: '↑', info: '·'}[row.badge.kind]}
                    </span>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}
      {(model?.message || error || !rows.length) && (
        <p className="explore-hot-status" role="status">
          {error || model?.message || (model?.status === 'empty' ? '暂无榜单' : '正在读取榜单…')}
        </p>
      )}
      {(retry || error) && (
        <button
          type="button"
          id={`extension-ranking-${key}-retry`}
          data-focus={`extension-ranking-${key}-retry`}
          className="explore-hot-action"
          onClick={event => {
            event.currentTarget.focus({preventScroll: true})
            if (retry) void executeExtension(plugin, retry)
            else extensionSlotVisibility(plugin, slot.id, true)
          }}
        >
          重试
        </button>
      )}
      {model?.more && (
        <button
          type="button"
          id={`extension-ranking-${key}-more`}
          data-focus={`extension-ranking-${key}-more`}
          className="explore-hot-action"
          onClick={event => {
            event.currentTarget.focus({preventScroll: true})
            if (model.more) void executeExtension(plugin, model.more)
          }}
        >
          {visible.length < rows.length ? '更多' : '收起'}
        </button>
      )}
    </section>
  )
}

export function ExtensionCommands({placement, plugin, getSelection, onInvoke, menu}: Readonly<{placement: string; plugin?: string; getSelection?: () => ExtensionSelection | Promise<ExtensionSelection>; onInvoke?: () => void; menu?: boolean}>) {
  const items = useDesktopExtensions(state => state.extensions)
  if (!hasExtensionHost) return null
  const commands = items.flatMap(({manifest}) => (manifest.id === plugin || !plugin ? (manifest.contributes?.commands ?? []).filter(command => command.placements?.includes(placement)).map(command => ({...command, plugin: manifest.id})) : []))
  if (!commands.length) return null
  const buttons = commands.map(command => (
    <button
      type="button"
      role={menu ? 'menuitem' : undefined}
      className={menu ? undefined : 'plugin-secondary'}
      key={slotKey(command.plugin, command.id)}
      title={command.title}
      onClick={() => {
        const epoch = accountEpoch()
        onInvoke?.()
        void Promise.resolve(getSelection?.())
          .then(selection => {
            if (epoch === accountEpoch()) return executeExtension(command.plugin, {command: command.id}, selection)
          })
          .catch(() => undefined)
      }}
    >
      {menu && <Puzzle size={15} />}
      {command.title}
    </button>
  ))
  return menu ? buttons : <div className="extension-command-list">{buttons}</div>
}

function shortcutFor(event: KeyboardEvent) {
  return [event.metaKey && 'meta', event.ctrlKey && 'ctrl', event.altKey && 'alt', event.shiftKey && 'shift', event.key.toLowerCase()].filter(Boolean).join('+')
}

export function ExtensionTools() {
  const {prompt, sampling, progress, notices} = useExtensionTools()
  const [palette, setPalette] = useState(false)
  const paletteLayer = useRef<HTMLDivElement>(null)
  const paletteOpen = palette && !prompt
  useOverlayDismiss(paletteLayer, paletteOpen, () => setPalette(false), true)
  useEffect(() => {
    if (!hasExtensionHost) return
    function route(event: KeyboardEvent) {
      if (!event.isTrusted || event.repeat || event.isComposing) return
      const sampling = useExtensionTools.getState().sampling
      if (event.key === 'Escape' && sampling) {
        event.preventDefault()
        sampling.stop()
        return
      }
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return
      const key = shortcutFor(event)
      if (['meta+shift+p', 'ctrl+shift+p'].includes(key)) {
        event.preventDefault()
        setPalette(value => !value)
        return
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey) return
      const candidates = useDesktopExtensions.getState().extensions.flatMap(({manifest}) => (manifest.contributes?.commands ?? []).filter(command => command.shortcut?.toLowerCase().replaceAll(' ', '') === key).map(command => ({plugin: manifest.id, command: command.id})))
      if (candidates.length !== 1) return
      event.preventDefault()
      const [{plugin, command}] = candidates
      void executeExtension(plugin, {command}, undefined, 'shortcut')
    }
    window.addEventListener('keydown', route)
    return () => window.removeEventListener('keydown', route)
  }, [])
  return (
    <>
      {prompt?.kind === 'netease-login' ? <NeteaseLoginDialog key={prompt.token} onAuthorized={prompt.finish} onClose={() => prompt.finish(null)} /> : prompt && <ExtensionPrompt key={prompt.token} prompt={prompt} />}
      {paletteOpen && (
        <div ref={paletteLayer} className="extension-dialog-backdrop dialog-scroll-layer">
          <section className="extension-dialog dialog-scroll-panel" role="dialog" aria-modal="true" aria-label="插件命令">
            <header className="extension-palette-heading">
              <h2>插件命令</h2>
              <button type="button" aria-label="关闭插件命令" onClick={() => setPalette(false)}>
                <X size={16} />
              </button>
            </header>
            <DialogScrollRegion label="插件命令列表">
              <ExtensionCommands placement="commandPalette" onInvoke={() => setPalette(false)} />
            </DialogScrollRegion>
          </section>
        </div>
      )}
      {Boolean(sampling || progress.length || notices.length) && (
        <div className="extension-notices" role="status">
          {sampling && (
            <div className="extension-notice" data-severity="warning">
              <strong>插件正在采样</strong>
              <button type="button" className="plugin-secondary" onClick={sampling.stop} title="Esc">
                停止
              </button>
              <span className="extension-sampling-detail">
                {sampling.plugin} · {sampling.detail}
              </span>
            </div>
          )}
          {progress.map(item => (
            <div key={item.token} className="extension-notice">
              <strong>{item.title}</strong>
              <span>{item.detail}</span>
              <progress max={item.total || 1} value={item.total ? (item.completed ?? 0) : undefined} />
            </div>
          ))}
          {notices.map(item => (
            <div key={item.token} className="extension-notice" data-severity={item.severity}>
              <strong>{item.message}</strong>
              {item.command && (
                <button
                  type="button"
                  onClick={() => {
                    if (item.command) void executeExtension(item.plugin, {command: item.command})
                  }}
                >
                  查看
                </button>
              )}
              <button type="button" aria-label="关闭插件消息" onClick={() => useExtensionTools.setState(state => ({notices: state.notices.filter(value => value !== item)}))}>
                <X size={16} />
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

function ExtensionPrompt({prompt}: Readonly<{prompt: NonNullable<ReturnType<typeof useExtensionTools.getState>['prompt']>}>) {
  const [value, setValue] = useState('')
  const layer = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const pickingFiles = prompt.kind === 'files'
  useOverlayDismiss(layer, true, () => prompt.finish(null), true)
  const rawOptions: unknown[] = Array.isArray(prompt.options?.items) ? prompt.options.items : []
  const options = rawOptions.filter((item): item is {label: string; value: unknown} => typeof item === 'object' && item !== null && 'label' in item && typeof item.label === 'string' && 'value' in item)
  return (
    <div ref={layer} className="extension-dialog-backdrop dialog-scroll-layer">
      <form
        className="extension-dialog dialog-scroll-panel"
        role="dialog"
        aria-modal="true"
        aria-label={prompt.title}
        onSubmit={event => {
          event.preventDefault()
          if (pickingFiles) fileInput.current?.click()
          else prompt.finish(prompt.kind === 'input' || prompt.kind === 'secret' ? value : true)
        }}
      >
        <header>
          <p className="extension-dialog-author">{prompt.plugin}</p>
          <h2>{prompt.title}</h2>
        </header>
        <DialogScrollRegion label="插件请求内容">
          {prompt.detail && <p>{prompt.detail}</p>}
          {pickingFiles && (
            <input
              ref={fileInput}
              hidden
              type="file"
              accept={typeof prompt.options?.accept === 'string' ? prompt.options.accept : undefined}
              multiple={prompt.options?.multiple === true}
              onChange={event => {
                const selected = Array.from(event.currentTarget.files ?? [])
                if (selected.length) prompt.finish(selected)
              }}
            />
          )}
          {(prompt.kind === 'input' || prompt.kind === 'secret') && <input type={prompt.kind === 'secret' ? 'password' : 'text'} aria-label={prompt.title} value={value} required maxLength={2048} onChange={event => setValue(event.target.value)} />}
          {prompt.kind === 'select' && (
            <div className="extension-dialog-options">
              {options.map((item, index) => (
                <button type="button" key={index} onClick={() => prompt.finish(item.value)}>
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </DialogScrollRegion>
        <div className="dialog-scroll-footer">
          <button type="button" onClick={() => prompt.finish(null)}>
            取消
          </button>
          {prompt.kind !== 'select' && (
            <button type="submit" className="plugin-primary">
              {pickingFiles ? '浏览文件' : '确认'}
            </button>
          )}
        </div>
      </form>
    </div>
  )
}
