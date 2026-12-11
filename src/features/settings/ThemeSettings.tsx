import {themePreferenceLabel} from '../../domain/theme'
import {systemThemeSupported, useThemeStore, type ThemePreference} from '../../services/theme'
import {Moon, Sun} from '../../shared/icons'
import {ThemeSystemIcon} from '../../shared/ThemeSystemIcon'
import {SettingsDisclosure} from './SettingsDisclosure'

const themes = {
  dark: {Icon: Moon, description: '深色外观，夜间聆听更柔和'},
  light: {Icon: Sun, description: '浅色外观，日间阅读更通透'},
  system: {Icon: ThemeSystemIcon, description: '自动跟随系统明暗外观切换'}
}

export function ThemeSettings({large = false}: Readonly<{large?: boolean}>) {
  const preference = useThemeStore(state => state.preference)
  const setTheme = useThemeStore(state => state.setTheme)
  const followsSystem = systemThemeSupported()
  const choices: ThemePreference[] = followsSystem ? ['dark', 'light', 'system'] : ['dark', 'light']

  return (
    <SettingsDisclosure icon={<Sun aria-hidden="true" />} title="主题" description={`当前 ${themePreferenceLabel(preference)}`} summaryFocus={large ? 'settings-theme-disclosure' : undefined} className={large ? 'theme-setting large-appearance-disclosure' : 'theme-setting'}>
      <div className="theme-options" role="group" aria-label="主题外观">
        {choices.map(choice => {
          const {Icon} = themes[choice]
          return (
            <button key={choice} type="button" className={preference === choice ? 'selected' : undefined} aria-pressed={preference === choice} data-focus={large ? `settings-theme-${choice}` : undefined} onClick={() => setTheme(choice)}>
              <Icon size={14} aria-hidden="true" />
              <span>{themePreferenceLabel(choice)}</span>
            </button>
          )
        })}
      </div>
      <p className="settings-disclosure-note">{themes[preference].description}</p>
    </SettingsDisclosure>
  )
}
