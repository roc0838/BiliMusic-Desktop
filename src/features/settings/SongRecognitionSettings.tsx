import {ScanSearch} from '../../shared/icons'
import {useMusicLexicon} from '../../services/musicLexicon'
import {setRecognitionMode, useSongRecognitionSettings, type RecognitionMode} from '../../services/songRecognition'
import {SettingsDisclosure} from './SettingsDisclosure'

const modes: Record<RecognitionMode, {label: string; description: string}> = {
  fast: {label: '快速', description: '仅使用本地规则与歌手词库，零延迟识别，不额外联网。'},
  accurate: {label: '精准', description: '本地高置信秒出，仅对疑难标题异步联网校验并永久缓存。'}
}
const choices = ['fast', 'accurate'] as const

export function SongRecognitionSettings({large = false}: {readonly large?: boolean}) {
  const mode = useSongRecognitionSettings(state => state.recognitionMode)
  const {status, checking, lastMessage, checkForUpdate} = useMusicLexicon()
  const format = (count: number) => count.toLocaleString('zh-CN')
  return (
    <SettingsDisclosure icon={<ScanSearch aria-hidden="true" />} title="歌曲识别" description={`当前 ${modes[mode].label} · 词库 v${status.version}`} summaryFocus={large ? 'song-recognition-disclosure' : undefined}>
      <div className="theme-options" role="group" aria-label="歌曲识别模式">
        {choices.map(choice => (
          <button key={choice} type="button" className={choice === mode ? 'selected' : undefined} aria-pressed={choice === mode} data-focus={large ? `song-recognition-${choice}` : undefined} onClick={() => setRecognitionMode(choice)}>
            {modes[choice].label}
          </button>
        ))}
      </div>
      <p className="settings-disclosure-note">{modes[mode].description}</p>
      <div className="song-recognition-lexicon">
        <div>
          <span>
            本地词库 {status.version} · {format(status.artistCount)} 位歌手
          </span>
          <small>
            {format(status.aliasCount)} 个别名 · {format(status.hotSongCount)} 首热歌
          </small>
        </div>
        <button type="button" className="ui-btn ui-btn-secondary" data-focus={large ? 'song-recognition-update' : undefined} disabled={checking} onClick={() => void checkForUpdate(true)}>
          {checking ? '检查中…' : '检查更新'}
        </button>
      </div>
      <p className="settings-disclosure-note" role="status" hidden={!lastMessage || checking}>
        {lastMessage}
      </p>
    </SettingsDisclosure>
  )
}
