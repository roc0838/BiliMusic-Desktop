import {ConfirmRemovalDialog} from '../../shared/ConfirmRemovalDialog'
import {VideoDescriptionBody, videoDescriptionBvid} from '../video/VideoDescription'
import {CollectionDialog} from '../../shared/CollectionDialog'
import {useOverlayDismiss} from '../../shared/useOverlayDismiss'
import {offlineUnavailable, useOfflinePlayback} from '../player/offlinePlayback'
import {HideAction} from '../../shared/VisibilityControls'
import {useVisibilityRules} from '../../services/contentVisibility'
import {accountQueryKey} from '../../services/queryKeys'
import {useQueryClient} from '@tanstack/react-query'
import {ExtensionCommands} from '../plugins/Contributions'
import {Captions, Download, FileText, FolderPlus, ListChecks, ListMusic, ListVideo, Pencil, Play, RefreshCw, Sparkles, Trash2} from '../../shared/icons'
import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import type {Track} from '../../domain/track'
import {accountEpoch} from '../../services/accountScope'
import {commandErrorMessage, FAVORITES_PLAYLIST_ID, removeTrackFromPlaylist, saveLibraryTrack} from '../../services/desktopApi'
import {DownloadDialogHost} from '../downloads/DownloadDialog'
import {chooseDownload} from '../downloads/downloadRequest'
import {downloadSelectionMessage, prepareDownloadSelection} from '../downloads/downloadSelection'
import {TrackLyricsDialog} from '../lyrics/TrackLyricsDialog'
import {usePlayerStore} from '../player/playerStore'
import {MetadataDialog} from './MetadataDialog'
import {PlaylistPicker} from './PlaylistPicker'
import {prepareEditableTrack} from './editableTrack'
import {chooseTrackPlaylist, useTrackActions} from './trackActionStore'
import {useTrackAutoMatch} from './useTrackAutoMatch'

export {PlaylistButton, TrackMenuButton} from './TrackMenuButton'
export function TrackActionsHost() {
  const offline = useOfflinePlayback()
  const {menu, adding} = useTrackActions()
  const visibilityRules = useVisibilityRules()
  const [editing, setEditing] = useState<Track | null>(null)
  const [description, setDescription] = useState<{bvid: string; title: string} | null>(null)
  const bvid = menu ? videoDescriptionBvid(menu.track.source) : undefined
  const [matching, setMatching] = useState<Track | null>(null)
  const [error, setError] = useState('')
  const [removal, setRemoval] = useState<{playlistId: string; track: Track}>()
  const element = useRef<HTMLDivElement>(null)
  const menuLayer = useRef<HTMLDivElement>(null)
  const editRequest = useRef(0)
  const client = useQueryClient()
  useEffect(() => {
    const clear = () => {
      ++editRequest.current
      useTrackActions.setState({menu: null, adding: null})
      setEditing(null)
      setRemoval(undefined)
      setMatching(null)
      setDescription(null)
    }
    window.addEventListener('bilimusic-account-changing', clear)
    return () => {
      ++editRequest.current
      window.removeEventListener('bilimusic-account-changing', clear)
    }
  }, [])
  const closeMenu = () => useTrackActions.setState({menu: null})
  useOverlayDismiss(menuLayer, Boolean(menu), closeMenu, true)
  useLayoutEffect(() => {
    const panel = element.current
    if (!panel || !menu) return
    const previous = document.activeElement
    const viewport = window.visualViewport
    const place = () => {
      const left = viewport?.offsetLeft ?? 0
      const top = viewport?.offsetTop ?? 0
      const width = viewport?.width ?? window.innerWidth
      const height = viewport?.height ?? window.innerHeight
      panel.style.left = `${Math.max(left + 8, Math.min(menu.x, left + width - panel.offsetWidth - 8))}px`
      panel.style.top = `${Math.max(top + 8, Math.min(menu.y, top + height - panel.offsetHeight - 8))}px`
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(panel)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    panel.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({preventScroll: true})
    return () => {
      observer.disconnect()
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
      window.removeEventListener('resize', place)
      if (previous instanceof HTMLElement && previous.isConnected && !previous.closest('[inert]')) previous.focus({preventScroll: true})
    }
  }, [menu])
  const refresh = () => {
    void client.invalidateQueries({queryKey: accountQueryKey('library')})
    void client.invalidateQueries({queryKey: accountQueryKey('home-recent')})
    void client.invalidateQueries({queryKey: accountQueryKey('playlists')})
  }
  const autoMatch = useTrackAutoMatch(refresh)
  const edit = async (track: Track, lyrics = false, requireSingle = false) => {
    const epoch = accountEpoch(),
      request = ++editRequest.current
    const current = () => epoch === accountEpoch() && request === editRequest.current
    useTrackActions.setState({menu: null})
    try {
      const saved = requireSingle ? await prepareEditableTrack(track, current) : await saveLibraryTrack(track)
      if (saved && current()) (lyrics ? setMatching : setEditing)(saved)
    } catch (cause) {
      if (current()) setError(commandErrorMessage(cause))
    }
  }
  const download = async (track: Track, scope: string | undefined, allParts: boolean) => {
    closeMenu()
    if (!allParts) {
      chooseDownload([track])
      return
    }
    const epoch = accountEpoch()
    try {
      const result = await prepareDownloadSelection([track], scope)
      if (!result || epoch !== accountEpoch()) return
      chooseDownload(result.tracks)
      const message = downloadSelectionMessage(result.failed, result.tracks.length)
      if (message) setError(message)
    } catch (cause) {
      if (epoch === accountEpoch()) setError(commandErrorMessage(cause))
    }
  }
  return createPortal(
    <>
      {menu && (
        <div className="track-menu-layer" ref={menuLayer}>
          <div
            className="track-menu-scrim"
            role="presentation"
            onClick={event => {
              event.stopPropagation()
              closeMenu()
            }}
          />
          <div
            ref={element}
            className="track-context-menu"
            role="menu"
            aria-label="歌曲操作"
            tabIndex={-1}
            onContextMenu={event => event.preventDefault()}
            onKeyDown={event => {
              if (!['ArrowDown', 'ArrowUp'].includes(event.key)) {
                return
              }
              event.preventDefault()
              const buttons = [...element.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
              buttons[(index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus()
            }}
          >
            <small>{menu.track.title}</small>
            {menu.startSelection && (
              <button
                role="menuitem"
                onClick={() => {
                  closeMenu()
                  menu.startSelection?.()
                }}
              >
                <ListChecks size={17} />
                多选
              </button>
            )}
            {menu.removeDownload && (
              <button
                role="menuitem"
                className="action-danger"
                onClick={() => {
                  closeMenu()
                  menu.removeDownload?.()
                }}
              >
                <Trash2 size={15} />
                删除下载
              </button>
            )}
            {!menu.playlistId && (
              <button
                role="menuitem"
                disabled={offlineUnavailable(menu.track, offline) || Boolean(menu.linkedVideo && menu.track.sourceExpired && !offline.offline)}
                onClick={() => {
                  if (menu.play) {
                    menu.play()
                  } else {
                    void (menu.tracks ? usePlayerStore.getState().playFromList(menu.tracks, menu.track.id) : usePlayerStore.getState().play(menu.track))
                  }
                  useTrackActions.setState({menu: null})
                }}
              >
                <Play size={15} />
                播放
              </button>
            )}
            {menu.openParts && (
              <button
                role="menuitem"
                onClick={() => {
                  useTrackActions.setState({menu: null})
                  menu.openParts?.()
                }}
              >
                <ListVideo size={15} />
                {menu.linkedVideo ? '查看分 P' : '查看分集'}
              </button>
            )}
            {menu.replaceVideo && (
              <button
                role="menuitem"
                onClick={() => {
                  const replace = menu.replaceVideo
                  useTrackActions.setState({menu: null})
                  replace?.()
                }}
              >
                <RefreshCw size={15} />
                更换视频
              </button>
            )}
            <button
              role="menuitem"
              disabled={offlineUnavailable(menu.track, offline) || Boolean(menu.linkedVideo && menu.track.sourceExpired && !offline.offline)}
              onClick={() => {
                if (menu.playNext) {
                  menu.playNext()
                } else {
                  usePlayerStore.getState().playNext([menu.track])
                }
                useTrackActions.setState({menu: null})
              }}
            >
              <ListMusic size={15} />
              下一首播放
            </button>
            {bvid && !menu.playlistId && (
              <button
                role="menuitem"
                onClick={() => {
                  setDescription({bvid, title: menu.track.videoTitle || menu.track.title})
                  closeMenu()
                }}
              >
                <FileText size={15} />
                查看简介
              </button>
            )}
            {menu.visibilityScope && <HideAction track={menu.track} scope={menu.visibilityScope} rules={visibilityRules} onDone={() => useTrackActions.setState({menu: null})} />}
            <ExtensionCommands placement="track.context" menu onInvoke={closeMenu} getSelection={() => ({tracks: [menu.track]})} />
            <button role="menuitem" onClick={() => chooseTrackPlaylist([menu.track])}>
              <FolderPlus size={15} />
              收藏到歌单…
            </button>
            {menu.track.source.provider === 'bilibili' && (
              <button role="menuitem" disabled={Boolean(menu.linkedVideo && menu.track.sourceExpired)} onClick={() => void download(menu.track, menu.visibilityScope, Boolean(menu.linkedVideo))}>
                <Download size={15} />
                下载歌曲
              </button>
            )}
            {!menu.linkedVideo?.multipart && (
              <button role="menuitem" disabled={Boolean(menu.linkedVideo && menu.track.sourceExpired)} onClick={() => void edit(menu.track, false, Boolean(menu.linkedVideo))}>
                <Pencil size={15} />
                编辑歌曲信息
              </button>
            )}
            {menu.editLyrics && !menu.linkedVideo?.multipart && (
              <button role="menuitem" disabled={menu.track.sourceExpired} onClick={() => void edit(menu.track, true, Boolean(menu.linkedVideo))}>
                <Captions size={15} />
                匹配或更换歌词
              </button>
            )}
            {!menu.linkedVideo?.multipart && (
              <button
                type="button"
                role="menuitem"
                disabled={offlineUnavailable(menu.track, offline) || Boolean(menu.linkedVideo && menu.track.sourceExpired) || autoMatch.matching.has(menu.track.id)}
                onClick={() => {
                  closeMenu()
                  void autoMatch.run(menu.track)
                }}
              >
                <Sparkles size={15} />
                自动匹配
              </button>
            )}
            {menu.linkedVideo && (
              <button
                role="menuitem"
                onClick={() => {
                  closeMenu()
                  menu.linkedVideo?.onRemove()
                }}
              >
                <Trash2 size={15} />从 B 站收藏夹移除
              </button>
            )}
            {menu.playlistId && menu.playlistId !== FAVORITES_PLAYLIST_ID && (
              <button
                role="menuitem"
                onClick={() => {
                  setRemoval({playlistId: menu.playlistId!, track: menu.track})
                  closeMenu()
                }}
              >
                <Trash2 size={15} />
                从当前歌单移除
              </button>
            )}
          </div>
        </div>
      )}
      {removal && (
        <ConfirmRemovalDialog
          title="从当前歌单移除"
          confirmLabel="移除歌曲"
          onClose={() => setRemoval(undefined)}
          onConfirm={async current => {
            await removeTrackFromPlaylist(removal.playlistId, removal.track.id)
            if (current()) refresh()
          }}
        >
          从当前歌单移除「{removal.track.displayTitle || removal.track.title}」？歌曲仍会保留在其他歌单和音乐库中。
        </ConfirmRemovalDialog>
      )}
      <DownloadDialogHost />
      {adding && <PlaylistPicker selection={adding} onClose={() => useTrackActions.setState({adding: null})} />}
      {editing && (
        <MetadataDialog
          track={editing}
          onClose={() => setEditing(null)}
          onSaved={track => {
            usePlayerStore.getState().updateTrack(track)
            setEditing(null)
            refresh()
          }}
        />
      )}
      {description && (
        <CollectionDialog title="视频简介" className="video-description-dialog" onClose={() => setDescription(null)} mobileSheet>
          <VideoDescriptionBody bvid={description.bvid} title={description.title} />
        </CollectionDialog>
      )}
      {matching && <TrackLyricsDialog key={matching.id} track={matching} onClose={() => setMatching(null)} />}
      {error && (
        <button className="library-toast" aria-live="assertive" onClick={() => setError('')}>
          {error}
        </button>
      )}
      {autoMatch.notice && (
        <button type="button" className="library-toast track-auto-match-toast" aria-label={autoMatch.notice.message} data-tone={autoMatch.notice.tone} onClick={autoMatch.dismiss}>
          <span role={autoMatch.notice.tone === 'error' ? 'alert' : 'status'}>{autoMatch.notice.message}</span>
        </button>
      )}
    </>,
    document.body
  )
}
