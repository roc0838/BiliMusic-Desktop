import type {Track} from './track'
import type {LyricCandidate} from './lyrics'
import {bestCandidate, candidateLines} from './lrc'
import {matchLexiconArtist} from './musicLexicon'
import {decodeSongText, metadataArtist, primarySongTitle, songEditions, songQueries, songTextIdentity, songTitleIdentity, songVersionConflict, stripPerformerEdition, type SongQuery} from './songIdentity'

function artistIdentities(credits: string) {
  return decodeSongText(credits)
    .split(/[/、,，&×]|\b(?:feat|ft)\./iu)
    .map(credit => songTextIdentity(matchLexiconArtist(credit) || credit))
    .filter(Boolean)
}

const artistMatches = (wanted: string[], actual: string[]) => wanted.some(credit => actual.includes(credit))

function automaticTitleIdentity(title: string) {
  const withoutOst = decodeSongText(title).replace(/\(([^()]*)\)/gu, (whole, label: string) => (/(?:主题曲|片头曲|片尾曲|插曲|\bost)\s*$/iu.test(label) && !songEditions(label).size ? ' ' : whole))
  return songTitleIdentity(primarySongTitle(withoutOst))
}

export function chooseAutomaticLyrics(track: Track, candidates: LyricCandidate[], query?: SongQuery) {
  const queries = (query ? [query] : songQueries(track)).map(q => ({...q, identity: automaticTitleIdentity(q.title), credits: artistIdentities(q.artist)}))
  const explicitCredits = artistIdentities(metadataArtist(track))
  const originalTitle = automaticTitleIdentity(track.title)
  const seconds = track.durationSeconds
  const strictTolerance = Math.max(15, seconds * 0.08)
  const artistTolerance = Math.max(25, seconds * 0.12)
  const eligible = candidates.flatMap(candidate => {
    if (candidate.instrumental || songVersionConflict(track.title, candidate.trackName)) return []
    const actualCredits = artistIdentities(candidate.artistName)
    if (explicitCredits.length && !artistMatches(explicitCredits, actualCredits)) return []
    const identity = automaticTitleIdentity(candidate.trackName)
    if (identity.startsWith('|')) return []
    const delta = seconds > 0 && candidate.duration > 0 ? Math.abs(seconds - candidate.duration) : 0
    const compatible = queries.filter(q => (!q.credits.length || artistMatches(q.credits, actualCredits)) && !songVersionConflict(q.title, candidate.trackName))
    if (!compatible.length || delta > artistTolerance || !candidateLines(candidate).length) return []
    return [{candidate, delta, identity, compatible}]
  })
  const exact = eligible.filter(({delta, identity, compatible}) =>
    compatible.some(q => {
      // A lexicon credit guessed from a bare title still uses title-only timing.
      const hasCredit = q.credits.length && (query?.artist || explicitCredits.length || originalTitle !== q.identity)
      return q.identity === identity && delta <= (hasCredit ? artistTolerance : strictTolerance)
    })
  )
  if (exact.length)
    return bestCandidate(
      exact.map(match => match.candidate),
      seconds
    )

  // Recognized performer suffixes are a weaker title match and still require close timing.
  const performerMatches = eligible.filter(
    ({candidate, delta, compatible}) =>
      seconds > 0 &&
      candidate.duration > 0 &&
      delta <= Math.max(8, seconds * 0.04) &&
      compatible.some(q => {
        if (!q.credits.length) return false
        const identity = (title: string) => automaticTitleIdentity(stripPerformerEdition(title, [q.artist, candidate.artistName]))
        return identity(q.title) === identity(candidate.trackName)
      })
  )
  return bestCandidate(
    performerMatches.map(match => match.candidate),
    seconds
  )
}
