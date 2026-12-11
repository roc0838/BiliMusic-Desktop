import type {SongQuery} from './songIdentity'

export type LyricWord = {text: string; startTimeMs: number; endTimeMs: number}
export type LyricLine = {words?: LyricWord[]; endTimeMs?: number; timeMs: number; text: string; translation?: string; romanization?: string}
export type LyricCandidate = {
  provider: 'lrclib' | 'netease' | 'qq' | 'local'
  sourceLabel?: string
  id: number
  trackName: string
  artistName: string
  albumName: string
  artworkUrl?: string
  duration: number
  instrumental: boolean
  plainLyrics?: string
  syncedLyrics?: string
  translatedLyrics?: string
  romanizedLyrics?: string
}
export type LyricSearchResult = {candidates: LyricCandidate[]; warning?: string; verifiedQuery?: SongQuery}
export type LyricBiasSource = 'none' | 'auto' | 'manual'

export type StoredLyrics = {trackId: string; provider: string; providerLyricId: string; rawText: string; parsedJson: string; biasMs: number; biasSource: LyricBiasSource; selectedManually: boolean; writeToken?: string; accountSession?: string}

export const lyricsWereCleared = (lyrics?: StoredLyrics | null) => lyrics?.provider === 'local' && lyrics.providerLyricId === 'cleared'

export class LyricBiasConflict extends Error {
  constructor(readonly lyrics: StoredLyrics | null) {
    super('歌词已更新，请重新调整偏移')
  }
}
