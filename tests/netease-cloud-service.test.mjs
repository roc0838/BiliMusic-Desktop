import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import test from 'node:test'
import {transform} from 'esbuild'

const require = createRequire(import.meta.url)
const source = await readFile(new URL('../src/services/neteaseCloud.ts', import.meta.url), 'utf8')
const {code} = await transform(source, {loader: 'ts', format: 'cjs'})

function fixture(cloudResponses) {
  const calls = []
  const diagnostics = []
  let index = 0
  const stubs = {
    '@tauri-apps/api/core': {
      isTauri: () => true,
      invoke: async (command, args) => {
        if (command === 'diagnostics_record') {
          diagnostics.push(args.event)
          return undefined
        }
        if (command === 'account_session') return 'test-session'
        assert.equal(command, 'extension_service')
        calls.push(args)
        const value = cloudResponses[index++]
        if (value instanceof Error) throw value
        return {status: 200, data: value}
      }
    },
    './recommendations': {listRecommendationSources: async () => []},
    './playlistImport': {findImportCandidates: async () => []},
    './playlistImportModel': {chooseImportMatch: () => undefined},
    './desktopApi': {loadRecognitionUploaderAffinities: async () => ({})},
    './videoPages': {getVideoParts: async () => ({parts: []})},
    './collectionTrack': {toTrack: () => ({})},
    '../shared/randomUuid': {randomUuid: () => 'test-op-id'}
  }
  const module = {exports: {}}
  new Function('module', 'require', code)(module, dependency => stubs[dependency] ?? require(dependency))
  return {api: module.exports, calls, diagnostics}
}

const song = (id) => ({
  songId: id,
  songName: `云盘歌曲 ${id}`,
  artist: '歌手',
  fileSize: 1024,
  simpleSong: {id, name: `云盘歌曲 ${id}`, dt: 200000, ar: [{name: '歌手'}], al: {name: '专辑', picUrl: ''}}
})

test('errorMessage extracts Error, object message, nested error and plain string', async () => {
  const {api} = fixture([])
  assert.equal(api.errorMessage(new Error('后端协议错误'), '兜底'), '后端协议错误')
  assert.equal(api.errorMessage({message: '风控拦截'}, '兜底'), '风控拦截')
  assert.equal(api.errorMessage({error: '响应体过大'}, '兜底'), '响应体过大')
  assert.equal(api.errorMessage('连接被重置', '兜底'), '连接被重置')
  assert.equal(api.errorMessage(undefined, '兜底'), '兜底')
})

test('fetchCloud pages with limit=200 and increasing offset to avoid the 2MB body limit', async () => {
  // 第一批返回 hasMore=true，第二批返回空，验证分页终止与参数递增。
  const responses = [
    {code: 200, data: [song(1), song(2)], size: 2048, maxSize: 10240, hasMore: true},
    {code: 200, data: [song(3)], size: 2048, maxSize: 10240, hasMore: false}
  ]
  const {api, calls} = fixture(responses)
  const account = {id: 'src-1', credential: 'token', label: '账号', nickname: '账号'}
  const data = await api.fetchCloud(account)

  assert.equal(data.songs.length, 3)
  assert.deepEqual(data.songs.map(item => item.id), ['1', '2', '3'])
  assert.equal(data.size, 2048)
  assert.equal(data.maxSize, 10240)
  assert.equal(data.hasMore, false)

  assert.equal(calls.length, 2)
  assert.equal(calls[0].route, 'netease.cloud-songs')
  assert.equal(calls[0].params.limit, '200')
  assert.equal(calls[0].params.offset, '0')
  assert.equal(calls[1].params.limit, '200')
  assert.equal(calls[1].params.offset, '200')
})

test('fetchCloud handles a single empty page gracefully', async () => {
  const {api, calls} = fixture([{code: 200, data: [], size: 0, maxSize: 0, hasMore: false}])
  const data = await api.fetchCloud({id: 'src-1', credential: 'token', label: '', nickname: ''})
  assert.equal(data.songs.length, 0)
  assert.equal(calls.length, 1)
})

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

test('each request emits started/succeeded diagnostics with cloud source and route code', async () => {
  const {api, diagnostics} = fixture([{code: 200, data: [], size: 0, maxSize: 0, hasMore: false}])
  await api.fetchCloud({id: 'src-1', credential: 'token', label: '', nickname: ''})
  await flush()
  const cloud = diagnostics.filter(item => item.source === 'cloud')
  assert.equal(cloud.length, 2)
  assert.equal(cloud[0].area, 'playback')
  assert.equal(cloud[0].step, 'exchange')
  assert.equal(cloud[0].outcome, 'started')
  // 路由编号落 http（Rust safe_code 会清空任意字符串 code），结果语义落白名单 code。
  assert.equal(cloud[0].http, 210)
  assert.equal(cloud[0].code, 'data')
  assert.equal(cloud[1].outcome, 'succeeded')
  assert.equal(cloud[1].http, 210)
  assert.ok(cloud[1].elapsedMs >= 0)
})

test('a failed request emits a failed diagnostic with provider_error code within the allowlist', async () => {
  const {api, diagnostics} = fixture([new Error('响应体过大')])
  await assert.rejects(() => api.fetchCloud({id: 'src-1', credential: 'token', label: '', nickname: ''}), /响应体过大/)
  await flush()
  const failed = diagnostics.find(item => item.outcome === 'failed')
  assert.ok(failed)
  assert.equal(failed.code, 'provider_error') // 白名单内，能真正落盘
  assert.equal(failed.http, 210) // 路由编号仍可区分
  assert.ok(failed.elapsedMs >= 0)
})

test('reportNoSource emits an allowlisted failed diagnostic at source step', async () => {
  const {api, diagnostics} = fixture([])
  api.reportNoSource()
  await flush()
  const event = diagnostics.find(item => item.http === 216)
  assert.ok(event)
  assert.equal(event.outcome, 'failed')
  assert.equal(event.step, 'source')
  assert.equal(event.code, 'source_unavailable') // 白名单内
  assert.equal(event.source, 'cloud')
})
