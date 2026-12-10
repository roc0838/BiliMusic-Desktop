import routes from '../../services/applicationServiceRoutes.json'
import {failure} from './context'

export type MusicRecordFields = {
  lists: string[]
  title: string[]
  artists: string[]
  album: string[]
  cover: string[]
  durationMs: string[]
  historical?: boolean
}

type BuiltinRoute = {
  label: string
  provider: string
  /** 允许插件在 accounts.request 中给出的参数名。 */
  paramParameters?: string[]
  musicRecords?: MusicRecordFields
} & (
  | {kind: 'public' | 'account'}
  | {
      kind: 'local'
      command: string
      selectionKey: string
      identity: {credential: string; accountArg: string}
      request: string[]
      response: ReadProjection
    }
)

type ReadProjection = Record<string, [string, number?] | {rows: string; fields: ReadProjection}>

export const applicationRoutes = new Map<string, BuiltinRoute>(Object.entries(routes) as [string, BuiltinRoute][])

export function dataAt(value: unknown, path: string): unknown {
  for (const segment of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, segment)) return undefined
    value = (value as Record<string, unknown>)[segment]
  }
  return value
}

export function projectReadOnlyData(raw: unknown, mapping: ReadProjection): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(mapping).flatMap(([key, selector]) => {
      if (!Array.isArray(selector)) {
        const rows = dataAt(raw, selector.rows)
        return Array.isArray(rows) ? [[key, rows.slice(0, 500).map(row => projectReadOnlyData(row, selector.fields))]] : []
      }
      const [path, factor] = selector
      const value = dataAt(raw, path)
      if (factor !== undefined) return typeof value === 'number' && Number.isFinite(value) ? [[key, Math.round(value * factor)]] : []
      if (Array.isArray(value)) return [[key, value.filter(item => typeof item === 'string').slice(0, 24)]]
      return ['string', 'number', 'boolean'].includes(typeof value) ? [[key, value]] : []
    })
  )
}

export function localReadArguments(route: Extract<BuiltinRoute, {kind: 'local'}>, query: Record<string, unknown>, account: string) {
  if (Object.keys(query).some(key => !route.request.includes(key) && key !== 'selectionOnly')) failure('invalid_argument', '资料查询参数无效')
  const args: Record<string, string> = {[route.identity.accountArg]: account}
  for (const key of route.request) {
    const value = query[key]
    if (typeof value !== 'string' || value.length > 80) failure('invalid_argument', '资料查询参数无效')
    args[key] = value
  }
  return args
}
