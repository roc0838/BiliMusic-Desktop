import type {SongQuery} from '../domain/songIdentity'
import {resolveSongQueries, type ResolveSongInput} from './songRecognition'

/** Bound ambiguous title lookups to two orientations. Recognition does not
 * choose a result or write metadata; each feature retains that responsibility. */
export async function lookupSongs<T>(input: ResolveSongInput & {resolvedQuery?: boolean}, request: (query: SongQuery) => Promise<{items: T[]; warning?: string}>, identity: (item: T) => string, valid: () => boolean) {
  const items = new Map<string, T>(),
    warnings = new Set<string>()
  let successes = 0,
    failures = 0,
    firstError: unknown
  const check = () => checkAvailable(valid, input.signal)
  check()
  const resolution = input.resolvedQuery ? {queries: [{title: input.title, artist: input.artist || ''}], source: 'local'} : await resolveSongQueries(input)
  check()
  const {queries} = resolution
  for (const query of queries.filter(query => query.title.trim())) {
    check()
    try {
      const result = await request(query)
      check()
      successes++
      for (const item of result.items) if (!items.has(identity(item))) items.set(identity(item), item)
      if (result.warning) warnings.add(result.warning)
    } catch (error) {
      check()
      failures++
      firstError ??= error
    }
  }
  if (failures && !successes) throw firstError
  if (failures) warnings.add('部分查询未完成，可重试获取更多结果')
  return {items: [...items.values()], queries, verifiedQuery: resolution.source === 'local' ? undefined : queries[0], warning: [...warnings].join('；') || undefined}
}

function checkAvailable(valid: () => boolean, signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('已停止匹配', 'AbortError')
  if (!valid()) throw new Error('ACCOUNT_SESSION_EXPIRED')
}
