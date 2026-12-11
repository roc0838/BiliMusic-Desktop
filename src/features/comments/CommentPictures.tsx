import {useEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import type {CommentPicture} from '../../domain/comments'
import {ChevronLeft, ChevronRight, X} from '../../shared/icons'
import {lockAppForPortal} from '../../shared/overlayStack'
import {useOverlayDismiss} from '../../shared/useOverlayDismiss'

export type CommentPictureSelection = {
  pictures: readonly CommentPicture[]
  index: number
  trigger: HTMLButtonElement
}

export function CommentPictures({pictures, onPreview}: {readonly pictures: readonly CommentPicture[]; readonly onPreview: (selection: CommentPictureSelection) => void}) {
  const count = pictures.length
  const gridColumns = count === 2 || count === 4 ? 2 : 3
  const columns = count === 1 ? 1 : gridColumns

  return (
    <div className="comment-pictures" data-columns={columns}>
      {pictures.map(({url, width, height}, index) => {
        const size = columns === 1 && width && height ? {width: Math.min(width, 240, (200 * width) / height), aspectRatio: `${width} / ${height}`} : undefined
        return (
          <button
            type="button"
            className="ui-btn comment-picture"
            key={index}
            aria-label={`预览图片 ${index + 1}`}
            onClick={event => {
              event.stopPropagation()
              onPreview({pictures, index, trigger: event.currentTarget})
            }}
          >
            <img src={url} style={size} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
            {columns === 1 && width && height && height > width * 2.4 ? (
              <span className="comment-picture-long" aria-hidden="true">
                长图
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

export function CommentPicturePreview({selection, onClose}: {readonly selection: CommentPictureSelection; readonly onClose: () => void}) {
  const {pictures, trigger} = selection
  const [index, setIndex] = useState(selection.index)
  const layer = useRef<HTMLDivElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const next = useRef<HTMLButtonElement>(null)
  const multiple = pictures.length > 1
  const step = (direction: number) => setIndex(current => (current + direction + pictures.length) % pictures.length)

  useOverlayDismiss(layer, true, onClose, true)
  useEffect(() => {
    const unlock = lockAppForPortal()
    close.current?.focus({preventScroll: true})
    return () => {
      unlock()
      if (trigger.isConnected && !trigger.closest('[inert]')) trigger.focus({preventScroll: true})
    }
  }, [trigger])

  return createPortal(
    <div
      ref={layer}
      className="comment-picture-preview"
      role="presentation"
      onClick={event => {
        event.stopPropagation()
        if (event.target === event.currentTarget) onClose()
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') onClose()
        else if (multiple && event.key === 'ArrowLeft') step(-1)
        else if (multiple && event.key === 'ArrowRight') step(1)
        else if (event.key === 'Tab') {
          const last = next.current ?? close.current
          if (event.shiftKey && document.activeElement === close.current) last?.focus()
          else if (!event.shiftKey && document.activeElement === last) close.current?.focus()
          else return
        } else return
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      <section className="comment-preview-dialog" role="dialog" aria-modal="true" aria-label="评论图片预览">
        <button ref={close} type="button" className="ui-btn comment-preview-close" aria-label="关闭图片预览" onClick={onClose}>
          <X size={22} aria-hidden="true" />
        </button>
        <div className="comment-preview-content">
          <img src={pictures[index].url} alt={`评论图片 ${index + 1}`} decoding="async" referrerPolicy="no-referrer" />
          {multiple && (
            <div className="comment-preview-nav">
              <button type="button" className="ui-btn" aria-label="上一张" onClick={() => step(-1)}>
                <ChevronLeft size={22} aria-hidden="true" />
              </button>
              <span aria-live="polite">
                {index + 1} / {pictures.length}
              </span>
              <button ref={next} type="button" className="ui-btn" aria-label="下一张" onClick={() => step(1)}>
                <ChevronRight size={22} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      </section>
    </div>,
    document.body
  )
}
