import {SongRecognitionSettings} from './SongRecognitionSettings'
import {ThemeSettings} from './ThemeSettings'
import {TextSizeSettings} from './TextSizeSettings'
import {PluginThemeSetting} from './PluginThemeSetting'
import {PluginIconThemeSetting} from './PluginIconThemeSetting'
import {LocalDataSettings} from './LocalDataSettings'
import {AutoMatchLinkedSetting} from './AutoMatchLinkedSetting'
import {PluginSettingsEntry} from './PluginSettings'
import {ExtensionSettingsEntry} from './ExtensionsSettings'
import {LoudnessSettings} from './LoudnessSettings'
import {AudioFocusSettings} from './AudioFocusSettings'
import {SystemTitleLyricsSettings} from './SystemTitleLyricsSettings'
import {accountQueryKey} from '../../services/queryKeys'
import {WindowCloseSettings} from './WindowCloseSettings'
import {useSyncAttention} from '../../services/syncAttention'
import {TriangleAlert} from '../../shared/icons'
import {ShortcutSettings} from './ShortcutSettings'
import {FloatingLyricsSettings} from './FloatingLyricsSettings'
import {DiagnosticsSettings} from './DiagnosticsSettings'
import {FeedbackSettings} from './FeedbackSettings'
import {UpdateSettings} from './UpdateSettings'
import {PlaybackCacheSettings} from './PlaybackCacheSettings'
import {ResumeSettings} from './ResumeSettings'
import {SyncSettings} from '../sync/SyncSettings'
import {isMobile, isIOS, isOHOS, isAndroid} from '../../services/platform'
import {AndroidDownloadDestinationField} from '../downloads/AndroidDownloadDestination'
import {Cloud, Download, FolderOpen, HardDrive, LoaderCircle} from '../../shared/icons'
import {SettingsDisclosure} from './SettingsDisclosure'
import {useEffect, useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import {commandErrorMessage, inDesktopShell} from '../../services/desktopApi'
import {chooseDownloadDirectory, getDownloadDirectory} from '../../services/settings'
import {syncStatus} from '../../services/sync'

export function SettingsView({embedded = false, onOpenExtensions, onOpenPluginSettings}: {readonly embedded?: boolean; readonly onOpenExtensions: () => void; readonly onOpenPluginSettings: () => void}) {
  const runtimeAttention = useSyncAttention(state => state.library || state.statistics)
  const reveal = useSyncAttention(state => state.reveal)
  const desktopDownloadDirectory = !isMobile && inDesktopShell
  const [downloadDirectory, setDownloadDirectory] = useState('')
  const [loading, setLoading] = useState(true),
    [error, setError] = useState('')
  const sync = useQuery({queryKey: accountQueryKey('sync-status'), queryFn: syncStatus, enabled: inDesktopShell, retry: false})
  const attention = runtimeAttention || (sync.data?.trackRepair || sync.data?.localError || sync.data?.importError || sync.data?.visibilityError || sync.data?.chaptersError || sync.data?.favoriteOrderError || sync.error ? '同步待处理' : '')
  useEffect(() => {
    if (!desktopDownloadDirectory) return
    void getDownloadDirectory()
      .then(setDownloadDirectory)
      .catch(cause => setError(commandErrorMessage(cause)))
      .finally(() => setLoading(false))
  }, [desktopDownloadDirectory])
  const chooseDirectory = async () => {
    setError('')
    try {
      const selected = await chooseDownloadDirectory()
      if (selected) setDownloadDirectory(selected)
    } catch (cause) {
      setError(commandErrorMessage(cause))
    }
  }
  return (
    <section className="settings-view settings-organized">
      {!embedded && (
        <header>
          <h2>设置</h2>
          <p>让音乐按你的习惯播放。</p>
        </header>
      )}
      <section className="settings-group" aria-labelledby="settings-appearance">
        <h3 id="settings-appearance">外观</h3>
        <div className="settings-group-body">
          <ThemeSettings />
          <TextSizeSettings />
          <PluginThemeSetting />
          <PluginIconThemeSetting />
        </div>
      </section>
      <section className="settings-group" aria-labelledby="settings-features">
        <h3 id="settings-features">功能</h3>
        <div className="settings-group-body">
          <ExtensionSettingsEntry onOpen={onOpenExtensions} />
          <PluginSettingsEntry onOpen={onOpenPluginSettings} />
        </div>
      </section>
      <section className="settings-group" aria-labelledby="settings-playback">
        <h3 id="settings-playback">播放与歌词</h3>
        <div className="settings-group-body">
          <WindowCloseSettings />
          <ResumeSettings />
          <LoudnessSettings />
          {isMobile && !isIOS && <AudioFocusSettings />}
          {isMobile && !isIOS && <SystemTitleLyricsSettings />}
          {!isIOS && !isOHOS && <FloatingLyricsSettings />}
          {!isMobile && <ShortcutSettings />}
        </div>
      </section>
      <section className="settings-group" aria-labelledby="settings-library">
        <h3 id="settings-library">音乐资料</h3>
        <div className="settings-group-body">
          <LocalDataSettings />
          <AutoMatchLinkedSetting />
          <SongRecognitionSettings />
          <SettingsDisclosure
            icon={attention ? <TriangleAlert className="sync-warning-icon" /> : <Cloud />}
            title={<span className="sync-entry-title">云同步{attention && <span className="sync-warning-label">待处理</span>}</span>}
            reveal={reveal}
            description={attention || (sync.data?.config.enabled ? `${sync.data.config.provider === 'cloud' ? 'BiliMusic 云' : '坚果云'} · 已开启` : sync.data?.config.initialized ? '已暂停' : '在不同设备间同步音乐资料与听歌统计')}
          >
            <SyncSettings embedded />
          </SettingsDisclosure>
          <SettingsDisclosure icon={<HardDrive />} title="播放缓存" description="管理缓存容量，清理已听片段">
            <PlaybackCacheSettings embedded />
          </SettingsDisclosure>
          {isAndroid ? (
            <SettingsDisclosure icon={<Download />} title="下载目录" description="管理下载音乐的保存文件夹">
              <AndroidDownloadDestinationField />
            </SettingsDisclosure>
          ) : (
            desktopDownloadDirectory && (
              <div className="settings-card">
                <div className="settings-icon">
                  <Download />
                </div>
                <div>
                  <strong>下载目录</strong>
                  <small>{loading ? '正在读取…' : downloadDirectory || '下载时选择保存位置'}</small>
                </div>
                <button className="ui-btn ui-btn-secondary" type="button" onClick={() => void chooseDirectory()} disabled={loading}>
                  {loading ? <LoaderCircle className="spin" /> : <FolderOpen />}
                  更改
                </button>
              </div>
            )
          )}
          {error && (
            <p className="settings-error" role="alert">
              {error}
            </p>
          )}
        </div>
      </section>
      <section className="settings-group" aria-labelledby="settings-about">
        <h3 id="settings-about">关于 BiliMusic</h3>
        <div className="settings-group-body">
          <UpdateSettings />
          <DiagnosticsSettings />
          <FeedbackSettings />
        </div>
      </section>
    </section>
  )
}
