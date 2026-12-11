export const MAX_BYTES = 3 * 1024 * 1024
export class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}
const fields = {
  collectionFolder: ['id', 'name', 'scope'],
  collection: ['bvid', 'folderId'],
  collectionProgress: ['reference', 'checkpoint'],
  track: ['id', 'bvid', 'cid', 'overrideTitle', 'overrideArtist', 'overrideAlbum', 'overrideCover'],
  playlist: ['id', 'name', 'description', 'coverUrl'],
  item: ['playlistId', 'trackId', 'position'],
  favorite: ['trackId'],
  history: ['trackId', 'playedAt', 'resume'],
  lyric: ['id', 'provider', 'providerLyricId', 'biasMs', 'manual', 'biasSource']
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const maxSafeId = 9223372036854775807n
const folderScopes = ['collections', 'creators']
const lyricProviders = ['lrclib', 'netease', 'qq', 'local']
const urlFields = ['coverUrl', 'overrideCover']
const privateHosts = ['localhost', '127.0.0.1', '[::1]']
const kindLimits = {collectionFolder: 100, collection: 2000, collectionProgress: 2000, playlist: 500, track: 5000, item: 10000, history: 200, lyric: 5000, favorite: 5000}
const checkpointPattern = /^([1-9]\d*):(BV[a-zA-Z0-9]+):([1-9]\d*):(\d+)$/
const resumePattern = /^([1-9]\d*):(\d+)$/
// Played-at timestamps are fixed-width `YYYY-MM-DD HH:MM:SS` with an optional
// `.mmm` suffix. Scanning a template of exact positions keeps matching linear
// and avoids a nested-quantifier regular expression.
const playedAtTemplate = ['d', 'd', 'd', 'd', '-', 'd', 'd', '-', 'd', 'd', ' ', 'd', 'd', ':', 'd', 'd', ':', 'd', 'd']
const asciiDigit = ch => ch >= '0' && ch <= '9'

function failSnapshot() {
  throw new ApiError(400, '同步记录格式无效或包含不允许上传的字段')
}
function validPlaylistId(id) {
  return typeof id === 'string' && uuid.test(id.startsWith('import:') ? id.slice(7) : id)
}
function validCollectionReference(value) {
  if (typeof value !== 'string') return false
  if (/^up:[1-9]\d{0,18}$/.test(value)) return BigInt(value.slice(3)) <= maxSafeId
  if (/^BV[a-zA-Z0-9]+$/.test(value)) return value.length <= 32
  const match = /^season:([1-9]\d{0,18}):([1-9]\d{0,18})$/.exec(value)
  return !!match && BigInt(match[1]) <= maxSafeId && BigInt(match[2]) <= maxSafeId
}
function validPlayedAt(value) {
  if (typeof value !== 'string') return false
  const withMillis = value.length === 23
  if (!withMillis && value.length !== 19) return false
  for (let i = 0; i < playedAtTemplate.length; i++) {
    if (playedAtTemplate[i] === 'd' ? !asciiDigit(value[i]) : value[i] !== playedAtTemplate[i]) return false
  }
  if (!withMillis) return true
  if (value[19] !== '.') return false
  for (let i = 20; i < 23; i++) if (!asciiDigit(value[i])) return false
  return true
}
function validCoverUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    failSnapshot()
  }
  if (url.protocol !== 'https:' || url.username || url.password || privateHosts.includes(url.hostname)) failSnapshot()
}
function validateField(kind, field, value) {
  if (!fields[kind].includes(field)) failSnapshot()
  if (!(value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isSafeInteger(value))) failSnapshot()
  if (typeof value === 'string' && Buffer.byteLength(value) > 4096) failSnapshot()
  if (urlFields.includes(field) && value) validCoverUrl(value)
}
function validateRecordShape(key, record) {
  if (!record || Object.keys(record).sort().join(',') !== 'fields,kind' || !Object.hasOwn(fields, record.kind) || !record.fields || Array.isArray(record.fields) || key.length > 240) failSnapshot()
}
function validateTrackRecord(key, f, {tracks}) {
  if (!/^BV[a-zA-Z0-9]+$/.test(f.bvid) || !Number.isSafeInteger(f.cid) || f.cid <= 0 || f.id !== `bilibili:${f.bvid}:${f.cid}` || key !== `track:${f.id}`) failSnapshot()
  tracks.add(f.id)
}
function validateCollectionFolderRecord(key, f) {
  if (!uuid.test(f.id) || typeof f.name !== 'string' || !f.name.trim() || [...f.name].length > 80 || key !== `collectionFolder:${f.id}` || (f.scope !== undefined && !folderScopes.includes(f.scope))) failSnapshot()
}
function validateCollectionRecord(key, f, {records}) {
  if (!validCollectionReference(f.bvid) || key !== `collection:${f.bvid}` || typeof f.folderId !== 'string') failSnapshot()
  const folder = records[`collectionFolder:${f.folderId}`]
  if (f.folderId !== '' && folder?.kind !== 'collectionFolder') failSnapshot()
  if (f.folderId && folder.fields.scope !== undefined && folder.fields.scope !== (f.bvid.startsWith('up:') ? 'creators' : 'collections')) failSnapshot()
}
function validateCollectionProgressRecord(key, f, {records}) {
  const match = typeof f.checkpoint === 'string' && checkpointPattern.exec(f.checkpoint)
  if (
    !validCollectionReference(f.reference) ||
    key !== `collectionProgress:${f.reference}` ||
    records[`collection:${f.reference}`]?.kind !== 'collection' ||
    !match ||
    !Number.isSafeInteger(+match[1]) ||
    !validCollectionReference(match[2]) ||
    BigInt(match[3]) > maxSafeId ||
    +match[4] > 604800000 ||
    (!f.reference.startsWith('season:') && !f.reference.startsWith('up:') && f.reference !== match[2])
  )
    failSnapshot()
}
function validatePlaylistRecord(key, f) {
  if (!validPlaylistId(f.id) || typeof f.name !== 'string' || !f.name.trim() || key !== `playlist:${f.id}`) failSnapshot()
}
function validateLyricRecord(key, f) {
  if (key !== `lyric:${f.id}` || !lyricProviders.includes(f.provider) || !Number.isSafeInteger(f.biasMs) || (Object.hasOwn(f, 'biasSource') && !['none', 'auto', 'manual'].includes(f.biasSource))) failSnapshot()
}
function validateItemRecord(key, f, records) {
  if (!validPlaylistId(f.playlistId) || key !== `item:${f.playlistId}|${f.trackId}` || !records[`playlist:${f.playlistId}`] || !Number.isSafeInteger(f.position) || f.position < 0) failSnapshot()
}
function validateHistoryRecord(f) {
  if (Object.hasOwn(f, 'resume')) {
    const resume = typeof f.resume === 'string' && resumePattern.exec(f.resume)
    if (!resume || !Number.isSafeInteger(+resume[1]) || +resume[2] > 604800000) failSnapshot()
  }
  if (typeof f.playedAt !== 'string' || !validPlayedAt(f.playedAt)) failSnapshot()
}
function validateReferenceRecord(kind, key, f, {records, referenced}) {
  if (typeof f.trackId !== 'string') failSnapshot()
  referenced.add(f.trackId)
  if (kind === 'item') validateItemRecord(key, f, records)
  else if (key !== `${kind}:${f.trackId}`) failSnapshot()
  if (kind === 'history') validateHistoryRecord(f)
}
const recordValidators = {
  track: validateTrackRecord,
  collectionFolder: validateCollectionFolderRecord,
  collection: validateCollectionRecord,
  collectionProgress: validateCollectionProgressRecord,
  playlist: validatePlaylistRecord,
  lyric: validateLyricRecord,
  item: (key, f, context) => validateReferenceRecord('item', key, f, context),
  favorite: (key, f, context) => validateReferenceRecord('favorite', key, f, context),
  history: (key, f, context) => validateReferenceRecord('history', key, f, context)
}
function validateCrossReferences(records, referenced, tracks) {
  for (const id of referenced) if (!tracks.has(id)) failSnapshot()
  for (const id of tracks) if (!referenced.has(id)) failSnapshot()
  for (const record of Object.values(records)) if (record.kind === 'lyric' && !tracks.has(record.fields.id)) failSnapshot()
}
function validateKindCounts(counts) {
  for (const [kind, max] of Object.entries(kindLimits)) if ((counts[kind] || 0) > max) throw new ApiError(413, `${kind}超过数量上限${max}`)
}
export function validateSnapshot(value, uid) {
  if (!value || value.schema !== 1 || value.uid !== uid || !/^\d+$/.test(uid) || !value.records || Array.isArray(value.records) || Object.keys(value).sort().join(',') !== 'records,schema,uid') failSnapshot()
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES) throw new ApiError(413, '同步数据超过3MB上限')
  const counts = {},
    referenced = new Set(),
    tracks = new Set(),
    records = value.records
  if (Object.keys(records).length > 22000) failSnapshot()
  const context = {records, referenced, tracks}
  for (const [key, record] of Object.entries(records)) {
    validateRecordShape(key, record)
    counts[record.kind] = (counts[record.kind] || 0) + 1
    for (const [field, fieldValue] of Object.entries(record.fields)) validateField(record.kind, field, fieldValue)
    recordValidators[record.kind](key, record.fields, context)
  }
  validateCrossReferences(records, referenced, tracks)
  validateKindCounts(counts)
  return value
}
