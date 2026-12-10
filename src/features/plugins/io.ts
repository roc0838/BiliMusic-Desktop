import {invoke} from '@tauri-apps/api/core'
import {open, save} from '@tauri-apps/plugin-dialog'
import {getAccountProfile, getTrackPlaybackPlan} from '../../services/desktopApi'
import {legacyPluginRows} from '../../services/pluginPrivateStorage'
import {listRecommendationSources} from '../../services/recommendations'
import {logicalPlaybackIdentity, usePlayerStore} from '../player/playerStore'
import {isLargeScreen, isMobile} from '../../services/platform'
import type {RecommendationSource} from '../../domain/recommendation'
import type {Track} from '../../domain/track'
import {FILE_CHUNK_BYTES} from '../../../packages/plugin-sdk/contract.mjs'
import {checkCall, confirm, failure, integer, list, PluginCallError, record, requireAction, string, type Call, type PluginSession} from './context'
import type {Handler} from './music'
import {rememberExternalSongs} from './externalEvidence'
import {applicationRoutes, dataAt, localReadArguments, projectReadOnlyData} from './serviceRoutes'
import {requestNeteaseLogin, requestPluginFiles, requestServiceSecret, showAudioSampling} from './workspace'
import {fileExtensions, matchesExtension} from './fileTypes'

type Bytes = {$bytes: string}
type FileRef = {mode: 'read'; name: string; read(offset: number, length: number, signal: AbortSignal): Promise<Bytes>} | {mode: 'write'; path: string; chunks: string[]; size: number; committing?: boolean; committed?: boolean}
type Connection = {provider: string; uid: string; label: string; session?: string; credential?: string; reference?: string}
type NativeConnection = {provider: string; reference: string; storageKey: string; label: string}
const extensionConnection = (row: NativeConnection): Connection => ({...row, uid: row.storageKey})
const chunkLimit = FILE_CHUNK_BYTES
const fileLimit = 16 * 1024 * 1024
const connectionsRevoked = new WeakMap<PluginSession, Set<string>>()

/**
 * 路由参数取自插件，只能落在已声明的位置上：键必须在 route.paramParameters 内，
 * 值只接受可打印 ASCII 与 8192 字节上限，随后由宿主放进表单正文。
 */
function routeParameters(value: unknown, declared: string[]): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined
  const source = record(value)
  const output: Record<string, string> = {}
  for (const [key, item] of Object.entries(source)) {
    if (!declared.includes(key)) failure('permission_denied', '服务操作未获该参数授权')
    if (typeof item !== 'string' && typeof item !== 'number') failure('invalid_argument', '服务参数无效')
    const text = String(item)
    if (!text || text.length > 8192 || /[^\x20-\x7e]/.test(text)) failure('invalid_argument', '服务参数无效')
    output[key] = text
  }
  return output
}

function fromBytes(raw: unknown) {
  const encoded = record(raw).$bytes
  if (typeof encoded !== 'string' || encoded.length > fileLimit * 2) failure('invalid_argument', '无效的二进制数据')
  const str = atob(encoded)
  const value = new Uint8Array(str.length)
  for (let index = 0; index < str.length; index++) value[index] = str.charCodeAt(index)
  return value
}

function toBytes(value: Uint8Array): Bytes {
  let chars = ''
  for (let index = 0; index < value.length; index += 8192) chars += String.fromCharCode(...value.subarray(index, index + 8192))
  return {$bytes: btoa(chars)}
}

function basename(path: string) {
  return path.split(/[\\/]/).pop() || '未命名'
}

function readFileSelection(file: File, offset: number, length: number, signal: AbortSignal): Promise<Bytes> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new PluginCallError('cancelled', '读取已取消'))
    const reader = new FileReader()
    const stop = () => reader.abort()
    signal.addEventListener('abort', stop, {once: true})
    reader.onloadend = () => {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(new PluginCallError('cancelled', '读取已取消'))
      else if (reader.result instanceof ArrayBuffer) resolve(toBytes(new Uint8Array(reader.result)))
      else reject(new PluginCallError('internal', '无法读取所选文件'))
    }
    try {
      reader.readAsArrayBuffer(file.slice(offset, offset + length))
    } catch {
      signal.removeEventListener('abort', stop)
      reject(new PluginCallError('internal', '无法读取所选文件'))
    }
  })
}

async function pickFiles(session: PluginSession, call: Call) {
  const input = record(call.args[0])
  const mode = input.mode === 'save' ? 'write' : 'read'
  const grant = session.grant(`files.${mode}`)
  requireAction(call)
  const scope = grant.scope ? record(grant.scope).types : undefined
  const types = input.types ? list(input.types, 48) : []
  const expand = (rows: unknown[]) => [
    ...new Set(
      rows.flatMap(value => {
        const extensions = fileExtensions(string(value, 128))
        if (!extensions.length) failure('invalid_argument', '此文件类型未知，请使用文件后缀')
        return extensions
      })
    )
  ]
  const allowed = scope === undefined ? undefined : expand(list(scope))
  const extensions = types.length ? expand(types) : (allowed ?? [])
  if (allowed && (!allowed.length || extensions.some(extension => !allowed.includes(extension)))) {
    failure('permission_denied', '文件类别超出授权范围')
  }
  if (mode === 'read' && (isMobile || isLargeScreen)) {
    const files = await requestPluginFiles(session, call, extensions, input.multiple === true)
    if (files.some(file => !matchesExtension(file.name, extensions))) failure('permission_denied', '所选文件超出插件获准的类型范围')
    return files.slice(0, 100).map(file => {
      const reference: FileRef = {name: file.name, mode, read: (offset, length, signal) => readFileSelection(file, offset, length, signal)}
      return {file: session.viewHandle(call, 'file', reference), name: file.name, size: file.size, mime: file.type || undefined}
    })
  }
  const filters = extensions.length ? [{name: '插件支持的文件', extensions}] : undefined
  const options = {title: `为 ${session.manifest.id} ${mode === 'read' ? '选择文件' : '导出文件'}`, filters}
  await invoke('extension_focus_main', {request: call.request})
  checkCall(call)
  const selected = mode === 'read' ? await open({...options, multiple: input.multiple === true}) : await save({...options, defaultPath: typeof input.suggestedName === 'string' ? basename(input.suggestedName) : undefined})
  session.check()
  checkCall(call)
  if (!selected) failure('user_cancelled', '已取消文件操作')
  const paths = (Array.isArray(selected) ? selected.flat() : [selected]) as string[]
  if (paths.some(path => !matchesExtension(basename(path), extensions))) {
    failure('permission_denied', '所选文件超出插件获准的类型范围')
  }
  return paths.slice(0, 100).map(path => {
    const name = basename(path)
    const file: FileRef = mode === 'read' ? {name, mode, read: (offset, length) => invoke('extension_read_file', {path, offset, length})} : {path, mode, size: 0, chunks: []}
    return {
      file: session.viewHandle(call, 'file', file, () => {
        if (file.mode === 'write') file.chunks.length = 0
      }),
      name
    }
  })
}

async function readChunk(session: PluginSession, call: Call, file: FileRef, offset: number, length: number) {
  session.check()
  checkCall(call)
  if (file.mode !== 'read') failure('permission_denied', '需要一个已授权的输入文件')
  const bytes = await file.read(offset, length, call.signal)
  session.check()
  checkCall(call)
  return bytes
}

function audioFile(session: PluginSession, ref: unknown) {
  const file = session.read<FileRef>('file', ref)
  if (file.mode !== 'read') failure('permission_denied', '需要一个已授权的输入文件')
  const scope = session.grant('audio.decode').scope
  const types = scope && record(scope).types
  if (
    types &&
    !list(types).some(value => {
      const extensions = fileExtensions(string(value, 128))
      return extensions.length && matchesExtension(file.name, extensions)
    })
  )
    failure('permission_denied', '音频文件类型超出插件授权范围')
  return file
}

async function readLimitedFile(session: PluginSession, call: Call, file: FileRef) {
  const parts: Uint8Array[] = []
  let offset = 0
  while (offset <= fileLimit) {
    checkCall(call)
    const bytes = fromBytes(await readChunk(session, call, file, offset, chunkLimit))
    checkCall(call)
    offset += bytes.length
    if (offset > fileLimit) failure('limit_exceeded', '音频文件超出插件解码限额')
    parts.push(bytes)
    if (bytes.length < chunkLimit) break
  }
  const result = new Uint8Array(offset)
  let at = 0
  for (const bytes of parts) {
    result.set(bytes, at)
    at += bytes.length
  }
  return result.buffer
}

function checkPlayback(identity: string) {
  if (identity !== logicalPlaybackIdentity()) failure('stale_context', '播放曲目已切换')
}

async function mediaBuffer(session: PluginSession, call: Call, track: Track, identity: string) {
  checkPlayback(identity)
  const {url} = await getTrackPlaybackPlan(track)
  session.check()
  checkCall(call)
  checkPlayback(identity)
  const response = await fetch(url, {signal: call.signal})
  if (!response.ok || !response.body) failure('upstream_error', '无法读取当前音频')
  const reader = response.body.getReader()
  let total = 0
  const chunks: Uint8Array<ArrayBufferLike>[] = []
  try {
    while (true) {
      const {value, done} = await reader.read()
      if (done) break
      checkPlayback(identity)
      total += value.length
      if (total > fileLimit) failure('limit_exceeded', '当前音频超出插件采样限额')
      chunks.push(value)
    }
  } finally {
    void reader.cancel().catch(() => undefined)
  }
  checkPlayback(identity)
  const result = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    result.set(chunk, at)
    at += chunk.length
  }
  return result.buffer
}

async function decode(input: ArrayBuffer) {
  const context = new AudioContext()
  try {
    return await context.decodeAudioData(input)
  } catch {
    return failure('unsupported', '当前环境无法解码此音频')
  } finally {
    void context.close().catch(() => undefined)
  }
}

const sampleRate = 16000

function pcm(samples: Float32Array, rate: number, durationMs: number, startMs = 0) {
  const first = Math.floor((rate * startMs) / 1000)
  const length = Math.min(Math.max(0, Math.floor(((samples.length - first) * sampleRate) / rate)), Math.round((sampleRate * durationMs) / 1000))
  const result = new DataView(new ArrayBuffer(length * 2))
  for (let index = 0; index < length; index++) {
    const value = Math.max(-1, Math.min(1, samples[first + Math.floor((index * rate) / sampleRate)] ?? 0))
    result.setInt16(index * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
  }
  return {bytes: toBytes(new Uint8Array(result.buffer)), encoding: 'pcm-s16le', sampleRate, channels: 1, durationMs: Math.round((length * 1000) / sampleRate)}
}

export function audioCaptureAvailable() {
  return typeof AudioContext === 'function' && 'audioWorklet' in AudioContext.prototype && typeof AudioWorkletNode === 'function' && typeof navigator.mediaDevices?.getUserMedia === 'function'
}

function microphone(call: Call) {
  if (!navigator.mediaDevices?.getUserMedia) failure('unsupported', '当前环境未提供麦克风')
  checkCall(call)
  return new Promise<MediaStream>((resolve, reject) => {
    const cancel = () => reject(new PluginCallError('cancelled', '麦克风采样已停止'))
    call.signal.addEventListener('abort', cancel, {once: true})
    void navigator.mediaDevices
      .getUserMedia({audio: {channelCount: 1}, video: false})
      .then(
        media => {
          if (call.signal.aborted) media.getTracks().forEach(track => track.stop())
          else resolve(media)
        },
        () => reject(new PluginCallError('permission_denied', '系统未允许使用麦克风'))
      )
      .finally(() => call.signal.removeEventListener('abort', cancel))
  })
}

async function capture(session: PluginSession, duration: number, call: Call) {
  let stream: MediaStream | undefined
  let context: AudioContext | undefined
  try {
    if (!audioCaptureAvailable()) failure('unsupported', '当前环境无法采样麦克风')
    stream = await microphone(call)
    session.check()
    checkCall(call)
    context = new AudioContext()
    const module = new URL('worklets/plugin-audio-capture.js', document.baseURI)
    await context.audioWorklet.addModule(module.href)
    session.check()
    checkCall(call)
    const source = context.createMediaStreamSource(stream)
    const processor = new AudioWorkletNode(context, 'bilimusic-plugin-audio-capture')
    const mute = context.createGain()
    mute.gain.value = 0
    const audio = context
    const rate = audio.sampleRate
    const buffer = new Float32Array(Math.round((rate * duration) / 1000))
    let at = 0
    await new Promise<void>((resolve, reject) => {
      let finished = false
      const finish = (error?: Error) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        call.signal.removeEventListener('abort', onAbort)
        processor.port.close()
        source.disconnect()
        processor.disconnect()
        mute.disconnect()
        if (error) reject(error)
        else resolve()
      }
      const onAbort = () => finish(new PluginCallError('cancelled', '麦克风采样已取消'))
      const timer = setTimeout(finish, duration + 300)
      call.signal.addEventListener('abort', onAbort, {once: true})
      processor.port.onmessage = ({data}: MessageEvent<unknown>) => {
        if (!(data instanceof Float32Array)) return
        const channel = data.subarray(0, buffer.length - at)
        buffer.set(channel, at)
        at += channel.length
        if (at === buffer.length) finish()
      }
      try {
        source.connect(processor)
        processor.connect(mute)
        mute.connect(audio.destination)
        void audio.resume().catch((error: unknown) => finish(error instanceof Error ? error : new Error('无法启动麦克风采样')))
      } catch (error) {
        finish(error instanceof Error ? error : new Error('无法连接麦克风'))
      }
    })
    session.check()
    if (!at) failure('not_found', '没有取得可用的麦克风数据')
    return pcm(buffer.subarray(0, at), rate, duration)
  } finally {
    stream?.getTracks().forEach(track => track.stop())
    void context?.close().catch(() => undefined)
  }
}

function audioNetworkDetail(session: PluginSession) {
  const http = session.grants.find(grant => grant.name === 'http.request')?.scope
  const services = session.grants.find(grant => grant.name === 'accounts.request')?.scope
  const origins = http ? list(record(http).allow).map(rule => string(record(rule).origin, 8192)) : []
  const routes = services ? list(record(services).routes).map(route => string(route, 128)) : []
  const destinations = [...new Set([...origins, ...routes])]
  if (!destinations.length) return '此插件没有直接联网权限。'
  const visible = destinations.slice(0, 6).join('、')
  const remaining = destinations.length > 6 ? `。另有 ${destinations.length - 6} 项，可在插件权限查看` : ''
  return `已授权访问 ${visible}${remaining}。`
}

async function withAudioSampling<T>(session: PluginSession, call: Call, detail: string, sample: (call: Call) => Promise<T>) {
  const controller = new AbortController()
  const stop = () => controller.abort()
  const hide = showAudioSampling(session.manifest.id, detail, stop)
  const detach = session.onStop(stop)
  call.signal.addEventListener('abort', stop, {once: true})
  try {
    checkCall(call)
    return await sample({...call, signal: controller.signal})
  } finally {
    call.signal.removeEventListener('abort', stop)
    detach()
    hide()
  }
}

function accountView(session: PluginSession, connection: Connection) {
  return {ref: session.handle('connection', connection, `${connection.provider}:${connection.uid}:${connection.session ?? connection.credential ?? ''}`), provider: connection.provider, label: connection.label, state: 'connected'}
}

export function disconnectedAccountView(session: PluginSession, raw: unknown) {
  const ref = string(raw, 64)
  const {provider, label} = session.read<Connection>('connection', ref)
  return {ref, provider, label, state: 'auth_required'}
}

function neteaseConnection(row: RecommendationSource): Connection {
  return {provider: 'netease', uid: row.id, label: row.name, credential: row.credentialToken}
}

function requireAccountProvider(session: PluginSession, provider: unknown) {
  const allowed = list(record(session.grant('accounts.connect').scope).providers)
  if (!allowed.includes(provider)) failure('permission_denied', '服务未获授权')
}

async function listAccounts(session: PluginSession, provider: unknown) {
  requireAccountProvider(session, provider)
  const denied = connectionsRevoked.get(session)
  if (provider === 'netease') return (await listRecommendationSources()).map(neteaseConnection).filter(connection => !denied?.has(`${provider}:${connection.uid}`))
  if (provider === 'bilibili') {
    const profile = await getAccountProfile()
    const uid = String(profile.userId ?? '')
    if (!profile.loggedIn || denied?.has(`${provider}:${uid}`)) return []
    return [{provider, uid, label: profile.name || 'B 站账号', session: await invoke<string>('account_session')} satisfies Connection]
  }
  return (await invoke<NativeConnection[]>('extension_account_list', {instance: session.instance, provider})).map(extensionConnection)
}

async function partitionKey(session: PluginSession, value: unknown) {
  if (!value || value === 'device') return 'device'
  if (value === 'account') {
    const profile = await getAccountProfile()
    session.check()
    return 'account:' + (profile.loggedIn ? (profile.userId ?? 'guest') : 'guest')
  }
  const p = record(value)
  if (p.connection) {
    const account = session.read<Connection>('connection', p.connection)
    return 'connection:' + account.provider + ':' + account.uid
  }
  return failure('invalid_argument', '存储分区无效')
}

type StorageOperation = {kind: 'get'; keys: unknown} | {kind: 'scan'; prefix: unknown; cursor: unknown} | {kind: 'commit'; patch: Record<string, unknown>}

async function storageOperation(session: PluginSession, call: Call, rawPartition: unknown, operation: StorageOperation) {
  const partition = await partitionKey(session, rawPartition)
  session.check()
  checkCall(call)
  const legacy = legacyPluginRows(session.manifest.id, partition)
  const result = await invoke('plugin_storage', {request: call.request, partition, operation, legacy})
  session.check()
  checkCall(call)
  return result
}

export const ioHandlers: Record<string, Handler> = {
  'files.pick': pickFiles,
  'files.read'(session, call) {
    const [ref, options] = call.args
    const data = options ? record(options) : {}
    return readChunk(session, call, session.read<FileRef>('file', ref), data.offset === undefined ? 0 : integer(data.offset), data.length === undefined ? chunkLimit : integer(data.length, 0, chunkLimit))
  },
  async 'files.write'(session, call) {
    const [ref, value, options] = call.args
    const file = session.read<FileRef>('file', ref)
    const data = options ? record(options) : {}
    const bytes = fromBytes(value)
    if (file.mode !== 'write' || file.committed) failure('permission_denied', '需要有效的导出文件授权')
    if (file.committing) failure('busy', '正在导出这个文件')
    if (data.offset !== undefined && integer(data.offset) !== file.size) failure('conflict', '请按顺序提交文件块')
    if (bytes.length > chunkLimit || bytes.length + file.size > fileLimit) failure('limit_exceeded', '导出内容超出大小限额')
    const nextChunk = string(record(value).$bytes || '=', chunkLimit * 2).replace(/^=$/, '')
    if (!options || data.commit === true) {
      session.check()
      checkCall(call)
      file.committing = true
      try {
        await invoke('extension_write_file', {path: file.path, chunks: [...file.chunks, nextChunk]})
        file.committed = true
        file.chunks.length = 0
      } finally {
        file.committing = false
      }
    } else file.chunks.push(nextChunk)
    file.size += bytes.length
    return {size: file.size, committed: Boolean(file.committed)}
  },
  'files.release'(session, {args: [ref]}) {
    session.read('file', ref)
    session.release(ref)
    return null
  },
  async 'clipboard.read'(session, call) {
    const {type} = record(call.args[0])
    session.allow('clipboard.read', 'types', type)
    await confirm(session, call, '读取此设备的剪贴板')
    return invoke('extension_clipboard', {request: call.request, action: 'read', kind: type})
  },
  async 'clipboard.write'(session, call) {
    const {type, value} = record(call.args[0])
    session.allow('clipboard.write', 'types', type)
    await confirm(session, call, '写入此设备的剪贴板')
    return invoke('extension_clipboard', {request: call.request, action: 'write', kind: type, value})
  },
  async 'audio.probe'(session, call) {
    const file = audioFile(session, record(call.args[0]).file)
    const decoded = await decode(await readLimitedFile(session, call, file))
    session.check()
    checkCall(call)
    return {durationMs: Math.round(decoded.duration * 1000), channels: decoded.numberOfChannels, sampleRate: decoded.sampleRate}
  },
  async 'audio.sample'(session, call) {
    const input = record(call.args[0])
    const duration = integer(input.durationMs, 20, 15000)
    const permission = input.source === 'microphone' ? 'audio.capture' : input.source === 'current' ? 'audio.current' : 'audio.decode'
    const grant = session.grant(permission)
    const maximum = grant.scope ? record(grant.scope).maxDurationMs : undefined
    if (typeof maximum === 'number' && duration > maximum) failure('permission_denied', '采样时长超出获准范围')
    const file = input.source === 'file' ? audioFile(session, input.file) : undefined
    const identity = input.source === 'current' ? logicalPlaybackIdentity() : undefined
    const track = identity === undefined ? undefined : usePlayerStore.getState().current
    if (identity !== undefined && !track) failure('not_found', '当前没有播放中的曲目')
    const source = input.source === 'microphone' ? '麦克风' : track ? '当前播放' : '选中的文件'
    const detail = `${source} · ${duration / 1000} 秒`
    await confirm(session, call, `获取音频样本（${detail}）。${audioNetworkDetail(session)}`)
    return withAudioSampling(session, call, detail, async sampling => {
      if (input.source === 'microphone') return capture(session, duration, sampling)
      const bytes = file ? await readLimitedFile(session, sampling, file) : track && identity !== undefined ? await mediaBuffer(session, sampling, track, identity) : failure('invalid_argument', '音频来源无效')
      const sample = await decode(bytes)
      session.check()
      checkCall(sampling)
      if (identity !== undefined) checkPlayback(identity)
      return pcm(sample.getChannelData(0), sample.sampleRate, duration, input.startMs === undefined ? 0 : integer(input.startMs))
    })
  },
  'http.request'(session, {args: [input]}) {
    return invoke('extension_http', {input, scope: session.grant('http.request').scope})
  },
  async 'accounts.list'(session, {args: [provider]}) {
    return (await listAccounts(session, provider)).map(item => accountView(session, item))
  },
  async 'accounts.connect'(session, call) {
    const provider = string(call.args[0], 80)
    if (provider === 'netease') {
      requireAccountProvider(session, provider)
      const connection = neteaseConnection(await requestNeteaseLogin(session, call))
      connectionsRevoked.get(session)?.delete(`${provider}:${connection.uid}`)
      return accountView(session, connection)
    }
    await confirm(session, call, `连接 ${provider} 账号`)
    const existing = await listAccounts(session, provider)
    if (existing.length) return accountView(session, existing[0])
    if (provider === 'bilibili') failure('auth_required', '请在客户端账号页登录 B 站')
    const descriptor = await invoke<{label: string; kind: string; promptLabel?: string}>('extension_account_info', {instance: session.instance, provider})
    const apiKey = descriptor.kind === 'api-key' ? await requestServiceSecret(session, call, descriptor.promptLabel ?? '输入 API 密钥', descriptor.label) : undefined
    if (descriptor.kind === 'api-key' && !apiKey) failure('user_cancelled', '已取消连接')
    session.check()
    return accountView(session, extensionConnection(await invoke<NativeConnection>('extension_account_connect', {instance: session.instance, provider, apiKey})))
  },
  async 'accounts.disconnect'(session, call) {
    const ref = call.args[0]
    const connection = session.read<Connection>('connection', ref)
    await confirm(session, call, '撤回本插件的账号连接')
    if (connection.reference) await invoke('extension_account_disconnect', {instance: session.instance, connection: connection.reference})
    const revoked = connectionsRevoked.get(session) ?? new Set()
    revoked.add(`${connection.provider}:${connection.uid}`)
    connectionsRevoked.set(session, revoked)
    session.release(ref)
    return null
  },
  async 'accounts.request'(session, call) {
    const input = record(call.args[0])
    const route = string(input.route, 96)
    if (!list(record(session.grant('accounts.request').scope).routes).includes(route)) failure('permission_denied', '服务操作未获授权')
    const connectionRef = input.connection === undefined ? undefined : string(input.connection, 64)
    const connection = connectionRef ? session.read<Connection>('connection', connectionRef) : undefined
    const operation = applicationRoutes.get(route)
    if (!operation) {
      return invoke('extension_account_request', {instance: session.instance, route, connection: connection?.reference, params: input.params, query: input.query, body: input.body})
    }
    if ((connection && connection.provider !== operation.provider) || (operation.kind !== 'public' && !connection)) failure('auth_required', '请先连接对应服务账号')

    const params = routeParameters(input.params, operation.paramParameters ?? [])
    const query = input.query ? record(input.query) : {}
    const check = () => {
      session.check()
      checkCall(call)
      if (connectionRef) session.read('connection', connectionRef)
    }
    if (operation.kind === 'local' && connection && connectionRef) {
      const args = localReadArguments(operation, query, connection.uid)
      check()
      if (query.selectionOnly === true) return {status: 200, data: {selected: localStorage.getItem(operation.selectionKey) === connection.uid}}
      const result = await invoke<unknown>(operation.command, args)
      check()
      if (result && dataAt(result, operation.identity.credential) !== connection.credential) failure('stale_context', '服务账号已变更')
      const data = result ? projectReadOnlyData(result, operation.response) : null
      if (operation.musicRecords) rememberExternalSongs(session, connectionRef, operation.provider, data, operation.musicRecords)
      return {status: 200, data}
    }

    const result = await invoke<{status: number; data: unknown}>('extension_service', {route, page: query.page, params, session: connection?.session, sourceId: connection?.uid, credential: connection?.credential})
    check()
    if (connectionRef && operation.musicRecords) rememberExternalSongs(session, connectionRef, operation.provider, result.data, operation.musicRecords)
    return result
  },
  'storage.get'(session, call) {
    const [keys, options] = call.args
    return storageOperation(session, call, options ? record(options).partition : undefined, {kind: 'get', keys})
  },
  'storage.scan'(session, call) {
    const [raw] = call.args
    const input = raw ? record(raw) : {}
    return storageOperation(session, call, input.partition, {kind: 'scan', prefix: input.prefix ?? '', cursor: input.cursor})
  },
  'storage.commit'(session, call) {
    const {partition, ...patch} = record(call.args[0])
    return storageOperation(session, call, partition, {kind: 'commit', patch})
  }
}
