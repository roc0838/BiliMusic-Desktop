import {useState} from 'react'
import {AudioLines} from '../../shared/icons'
import {useLoudnessSettings, setLoudnessMode, type LoudnessMode} from '../../services/loudness'
import {applyLoudnessSetting} from '../player/playerStore'
import {SettingsDisclosure} from './SettingsDisclosure'
import {commandErrorMessage} from '../../services/userErrors'

const modes = [
  {mode: 'off', label: '关闭', description: '保持视频原本音量'},
  {mode: 'global', label: '标准', description: '对齐统一响度标准，跨歌单混播最一致'},
  {mode: 'local', label: '动态', description: '随近期播放轨迹自适应过渡，保留更自然响度'}
] as const

export function LoudnessSettings({large = false}: {readonly large?: boolean}) {
  const mode = useLoudnessSettings(state => state.mode)
  const current = modes.find(option => option.mode === mode) ?? modes[0]
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const select = async (next: LoudnessMode) => {
    if (busy || (next === mode && !error)) return
    setBusy(true)
    setError('')
    try {
      setLoudnessMode(next)
      await applyLoudnessSetting()
    } catch (cause) {
      setError(commandErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsDisclosure icon={<AudioLines aria-hidden="true" />} title="响度均衡" description={`当前 ${current.label}`} summaryFocus={large ? 'loudness-disclosure' : undefined} className={large ? 'loudness-mode-setting loudness-mode-setting-large' : 'loudness-mode-setting'}>
      <div className="theme-options loudness-options" role="group" aria-label="响度均衡模式">
        {modes.map(option => (
          <button key={option.mode} type="button" className={mode === option.mode ? 'selected' : undefined} aria-pressed={mode === option.mode} aria-disabled={busy || undefined} data-focus={large ? `loudness-${option.mode}` : undefined} onClick={() => void select(option.mode)}>
            {option.label}
          </button>
        ))}
      </div>
      <p className="settings-disclosure-note">{current.description}</p>
      {error && (
        <p className="settings-disclosure-error" role="alert">
          {error}
        </p>
      )}
    </SettingsDisclosure>
  )
}
