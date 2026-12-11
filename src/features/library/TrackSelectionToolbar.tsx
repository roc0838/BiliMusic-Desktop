import {useLayoutEffect, useRef, type ReactNode} from 'react'

export function TrackSelectionToolbar({selecting, children, actions}: {readonly selecting: boolean; readonly children: ReactNode; readonly actions: ReactNode}) {
  return (
    <div className="track-selection-toolbar">
      <div className="track-selection-normal" inert={selecting}>
        {children}
      </div>
      {selecting && actions}
    </div>
  )
}

export function TrackSelectionSlot({selecting, checked, title, focusId, onSelect, children}: {readonly selecting: boolean; readonly checked: boolean | 'mixed'; readonly title: string; readonly onSelect: () => void; readonly focusId?: string; readonly children?: ReactNode}) {
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (input.current) input.current.indeterminate = checked === 'mixed'
  }, [checked, selecting])
  return (
    <div className="track-selection-slot" data-selecting={selecting || undefined}>
      <div className="track-selection-normal" inert={selecting}>
        {children}
      </div>
      {selecting && (
        <label className="track-selection-checkbox">
          <input ref={input} className="track-select" type="checkbox" aria-label={`选择 ${title}`} aria-checked={checked === 'mixed' ? 'mixed' : undefined} checked={checked === true} data-focus={focusId} onChange={onSelect} />
        </label>
      )}
    </div>
  )
}
