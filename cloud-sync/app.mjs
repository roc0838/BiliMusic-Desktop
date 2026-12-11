import {statisticsRequest} from './statistics.mjs'
import {randomBytes, createHash} from 'node:crypto'
import {ApiError, MAX_BYTES, validateSnapshot} from './protocol.mjs'
import {syncPolicy} from './privacy.mjs'
const formatHeader = 'x-bilimusic-sync-format'
const checkpoints = 'checkpoints'
const trackCheckpoints = 'track-checkpoints'
const creators = 'creator-progress'
const creatorGroups = 'creator-groups'
const oldCreators = 'creators'
const wideBiasHeader = 'x-bilimusic-lyric-bias'
const biasSourceHeader = 'x-bilimusic-lyric-bias-source'
const legacyBias = bias => Math.max(-30000, Math.min(30000, bias))
const acceptedFormats = [checkpoints, trackCheckpoints, oldCreators, creators, creatorGroups]
const bearerToken = /^Bearer ([\w-]{43})$/
const revisionTag = /^"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"$/i
const AUTH_LIMIT = 10
const SYNC_LIMIT = 120
const AUTH_WINDOW = 3600000
const SYNC_WINDOW = 60000

function projectLyricBias(snapshot, supportsWideBias, supportsBiasSource) {
  return {
    ...snapshot,
    records: Object.fromEntries(
      Object.entries(snapshot.records).map(([key, record]) => {
        if (record.kind !== 'lyric') return [key, record]
        const fields = {...record.fields}
        if (!supportsWideBias) fields.biasMs = legacyBias(fields.biasMs)
        if (!supportsBiasSource) delete fields.biasSource
        return [key, {...record, fields}]
      })
    )
  }
}
function preserveLyricBias(snapshot, previous, supportsWideBias, supportsBiasSource) {
  for (const [key, record] of Object.entries(previous.records)) {
    const update = snapshot.records[key]
    if (record.kind !== 'lyric' || update?.kind !== 'lyric') continue
    const before = record.fields,
      after = update.fields
    if (after.biasMs === (supportsWideBias ? before.biasMs : legacyBias(before.biasMs)) && after.provider === before.provider && after.providerLyricId === before.providerLyricId && after.manual === before.manual) {
      after.biasMs = before.biasMs
      if (!supportsBiasSource && before.biasSource !== undefined && after.biasSource === undefined) after.biasSource = before.biasSource
    }
  }
}
function projectedView(snapshot, format) {
  if (format === creatorGroups) return snapshot
  if (format === creators) return {...snapshot, records: Object.fromEntries(Object.entries(snapshot.records).map(([k, r]) => (r.kind === 'collectionFolder' ? [k, {...r, fields: Object.fromEntries(Object.entries(r.fields).filter(([f]) => f !== 'scope'))}] : [k, r])))}
  return {
    ...snapshot,
    records: Object.fromEntries(
      Object.entries(snapshot.records)
        .filter(([, record]) => !((format !== oldCreators && record.kind === 'collection' && record.fields.bvid.startsWith('up:')) || (record.kind === 'collectionProgress' && record.fields.reference.startsWith('up:'))))
        .filter(([, record]) => [checkpoints, trackCheckpoints, oldCreators, creators].includes(format) || record.kind !== 'collectionProgress')
        .map(([key, record]) => {
          if (record.kind === 'collectionFolder') {
            const fields = {...record.fields}
            delete fields.scope
            return [key, {...record, fields}]
          }
          if (format === trackCheckpoints || format === oldCreators || record.kind !== 'history') return [key, record]
          const fields = {...record.fields}
          delete fields.resume
          if (format !== checkpoints) fields.playedAt = fields.playedAt.slice(0, 19)
          return [key, {...record, fields}]
        })
    )
  }
}
function restoreFolderScope(records, key, record) {
  if (record.kind !== 'collectionFolder' || !record.fields.scope || records[key]?.kind !== 'collectionFolder') return
  records[key].fields.scope = record.fields.scope
}
function restoreCreatorRecord(records, key, record, format) {
  const collection = format !== oldCreators && record.kind === 'collection' && record.fields.bvid.startsWith('up:')
  const progress = record.kind === 'collectionProgress' && record.fields.reference.startsWith('up:') && Boolean(records[`collection:${record.fields.reference}`])
  if (!collection && !progress) return false
  records[key] = record
  return true
}
function restoreCollectionProgress(records, key, record, format) {
  if (format === oldCreators || format === trackCheckpoints || format === checkpoints) return false
  if (record.kind !== 'collectionProgress' || !records[`collection:${record.fields.reference}`]) return false
  records[key] = record
  return true
}
function restoreHistory(records, key, record, format) {
  if (format === oldCreators || format === trackCheckpoints) return
  if (record.kind !== 'history' || records[key]?.kind !== 'history') return
  const fields = records[key].fields
  if (format !== checkpoints && fields.playedAt === record.fields.playedAt.slice(0, 19)) fields.playedAt = record.fields.playedAt
  if (record.fields.resume !== undefined) fields.resume = record.fields.resume
}
function preserveExtendedRecords(snapshot, previous, format) {
  const records = snapshot.records
  for (const [key, record] of Object.entries(previous.records)) {
    restoreFolderScope(records, key, record)
    if (restoreCreatorRecord(records, key, record, format)) continue
    if (restoreCollectionProgress(records, key, record, format)) continue
    restoreHistory(records, key, record, format)
  }
}
function restoreFolderScopes(snapshot, previous) {
  for (const [key, record] of Object.entries(previous.records)) restoreFolderScope(snapshot.records, key, record)
}
function mergeExistingSnapshot(snapshot, previous, format, supportsWideBias, supportsBiasSource) {
  if (format === creators) restoreFolderScopes(snapshot, previous)
  else if (format !== creatorGroups) preserveExtendedRecords(snapshot, previous, format)
  if (!supportsWideBias || !supportsBiasSource) preserveLyricBias(snapshot, previous, supportsWideBias, supportsBiasSource)
}
const hash = s => createHash('sha256').update(s).digest('hex')
export async function verifyBilibili(cookie) {
  const response = await fetch('https://api.bilibili.com/x/web-interface/nav', {headers: {Cookie: cookie, 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.bilibili.com/'}, redirect: 'error', signal: AbortSignal.timeout(10000)})
  if (!response.ok) throw new ApiError(503, 'B站账号验证暂不可用，请稍后重试')
  const v = await response.json()
  if (v.code !== 0 || !v.data?.isLogin || !Number.isSafeInteger(v.data.mid) || v.data.mid <= 0) throw new ApiError(401, 'B站登录已失效，请重新登录')
  return String(v.data.mid)
}
async function readJson(req, max = MAX_BYTES) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > max) {
      throw new ApiError(413, '请求超过大小限制')
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ApiError(400, 'JSON无效')
  }
}
function sendJson(res, status, value, headers = {}) {
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers})
  res.end(JSON.stringify(value))
}
function clientAddress(req, trustProxy) {
  if (!trustProxy) return req.socket.remoteAddress
  return (
    String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .at(-1)
      ?.trim() || req.socket.remoteAddress
  )
}
function isRateLimited(req, path, trustProxy, limits) {
  const bucket = `${clientAddress(req, trustProxy)}:${path === '/auth' ? 'auth' : 'sync'}`
  const now = Date.now()
  for (const [key, entry] of limits) if (entry.until < now) limits.delete(key)
  if (limits.size > 10000) throw new ApiError(503, '服务繁忙')
  const limit = limits.get(bucket) || {count: 0, until: now + (path === '/auth' ? AUTH_WINDOW : SYNC_WINDOW)}
  limits.set(bucket, limit)
  return ++limit.count > (path === '/auth' ? AUTH_LIMIT : SYNC_LIMIT)
}
async function authenticateRequest(req, store) {
  const token = req.headers.authorization?.match(bearerToken)?.[1]
  if (!token) return null
  const uid = await store.authenticate(hash(token))
  return uid ? {uid, tokenHash: hash(token)} : null
}
async function handleAuth(req, res, store, verify) {
  const body = await readJson(req, 12000)
  if (typeof body.cookie !== 'string' || body.cookie.length > 10000 || !body.cookie.includes('SESSDATA=') || /[\r\n]/.test(body.cookie)) throw new ApiError(400, '登录验证参数无效')
  const uid = await verify(body.cookie)
  body.cookie = ''
  const token = randomBytes(32).toString('base64url')
  await store.session(hash(token), uid)
  sendJson(res, 200, {uid, token, expiresIn: 30 * 86400})
}
async function handleGetVault(req, res, store, uid) {
  const format = req.headers[formatHeader]
  const headers = acceptedFormats.includes(format) ? {[formatHeader]: format} : {}
  const supportsWideBias = req.headers[wideBiasHeader] === 'wide'
  const supportsBiasSource = req.headers[biasSourceHeader] === '1'
  if (supportsWideBias) headers[wideBiasHeader] = 'wide'
  if (supportsBiasSource) headers[biasSourceHeader] = '1'
  const vault = await store.read(uid)
  if (!vault?.snapshot) return sendJson(res, 404, {message: '尚无同步数据'}, headers)
  const view = projectedView(vault.snapshot, format)
  sendJson(res, 200, supportsWideBias && supportsBiasSource ? view : projectLyricBias(view, supportsWideBias, supportsBiasSource), {...headers, ETag: `"${vault.revision}"`})
}
async function handlePutVault(req, res, store, uid, tokenHash) {
  const snapshot = validateSnapshot(await readJson(req), uid)
  const match = req.headers['if-match']
  const create = req.headers['if-none-match'] === '*'
  if (!match && !create) throw new ApiError(428, '必须提供版本条件')
  if (match && !revisionTag.test(match)) throw new ApiError(400, '版本标识无效')
  const expected = match?.replace(/^"|"$/g, '')
  const format = req.headers[formatHeader]
  const supportsWideBias = req.headers[wideBiasHeader] === 'wide'
  const supportsBiasSource = req.headers[biasSourceHeader] === '1'
  if (expected && !create && (format !== creatorGroups || !supportsWideBias || !supportsBiasSource)) {
    const current = await store.read(uid)
    if (current?.revision !== expected) throw new ApiError(412, '云端已更新，请重新合并')
    if (current.snapshot) mergeExistingSnapshot(snapshot, current.snapshot, format, supportsWideBias, supportsBiasSource)
    validateSnapshot(snapshot, uid)
  }
  const revision = await store.write(uid, expected, create, snapshot, tokenHash)
  if (!revision) {
    throw new ApiError(412, '云端已更新，请重新合并')
  }
  sendJson(res, 200, {ok: true}, {ETag: `"${revision}"`})
}
async function handleAuthenticated(req, res, path, store) {
  const auth = await authenticateRequest(req, store)
  if (!auth) throw new ApiError(401, '同步授权已失效')
  if (await statisticsRequest(req, res, store, auth.uid, path, auth.tokenHash)) return
  if (path === '/vault' && req.method === 'GET') return handleGetVault(req, res, store, auth.uid)
  if (path === '/vault' && req.method === 'PUT') return handlePutVault(req, res, store, auth.uid, auth.tokenHash)
  if (path === '/session' && req.method === 'DELETE') {
    await store.revoke(auth.tokenHash)
    return sendJson(res, 200, {ok: true})
  }
  if (path === '/vault' && req.method === 'DELETE') {
    await store.remove(auth.uid)
    return sendJson(res, 200, {ok: true})
  }
  throw new ApiError(404, '接口不存在')
}
export function createHandler(store, {verify = verifyBilibili, trustProxy = false} = {}) {
  const limits = new Map()
  return async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname.replace(/^\/api\/sync\/v1/, '')
      if (path === '/policy' && req.method === 'GET') return sendJson(res, 200, syncPolicy)
      if (path === '/health' && req.method === 'GET') {
        await store.health()
        return sendJson(res, 200, {status: 'ok'})
      }
      if (isRateLimited(req, path, trustProxy, limits)) return sendJson(res, 429, {message: '请求过于频繁'}, {'Retry-After': '60'})
      if (path === '/auth' && req.method === 'POST') {
        await handleAuth(req, res, store, verify)
        return
      }
      return await handleAuthenticated(req, res, path, store)
    } catch (e) {
      if (!res.headersSent) sendJson(res, e.status || 503, {message: e instanceof ApiError ? e.message : '同步服务暂不可用'})
      else res.end()
    }
  }
}
