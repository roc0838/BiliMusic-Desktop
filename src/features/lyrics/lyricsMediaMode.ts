import type {Track} from '../../domain/track'

export type LyricsMediaMode = 'cover' | 'video'

export function nextLyricsMediaPreference(preference: LyricsMediaMode, offline: boolean): LyricsMediaMode | undefined {
  if (preference === 'video') return 'cover'
  return offline ? undefined : 'video'
}

export function shouldLoadLyricsVideo(preference: LyricsMediaMode, offline: boolean, open: boolean, cid: number) {
  return preference === 'video' && !offline && open && cid > 0
}

export function canPlayLyricsVideo(track: Track | null, offline: boolean, resolving: boolean) {
  return Boolean(!offline && track?.source.provider === 'bilibili' && track.source.bvid && (track.source.cid > 0 || (resolving && track.resolveParts)))
}
