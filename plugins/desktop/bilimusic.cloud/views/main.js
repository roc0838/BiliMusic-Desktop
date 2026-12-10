import {createArtworkObserver, view} from '@bilimusic/plugin-sdk/view'
import {replaceContent} from '../../shared/replace-content.mjs'

const nodes = Object.create(null)
for (const node of document.querySelectorAll('[id]')) nodes[node.id] = node
const actionsBySong = new Map()
const matchState = new Map()
const PAGE = 120
let revision = 0
let connection = ''
let sources = []
let tab = 'cloud'
let activeList
let library = {liked: undefined, created: [], subscribed: []}
let libraryNickname = ''
let openPlaylistEntry
let replacement
let replacementOperation = 0
let managementAction
let openMenu

const icons = {
  play: ['M7 5.2v13.6c0 .8.9 1.3 1.6.9l10.8-6.8c.7-.4.7-1.4 0-1.8L8.6 4.3C7.9 3.9 7 4.4 7 5.2Z'],
  more: ['M5 12h.01M12 12h.01M19 12h.01'],
  music: ['M9 18V5l11-2v13M9 18c0 1.1-1.3 2-3 2s-3-.9-3-2 1.3-2 3-2 3 .9 3 2Zm11-2c0 1.1-1.3 2-3 2s-3-.9-3-2 1.3-2 3-2 3 .9 3 2Z'],
  plus: ['M12 5v14M5 12h14'],
  list: ['M4 6h16M4 12h12M4 18h7m8-4v8m-4-4h8'],
  refresh: ['M20 7v5h-5M4 17v-5h5m9-5A7 7 0 0 0 6 6l-2 6m2 5a7 7 0 0 0 12 1l2-6'],
  repeat: ['m17 2 4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4m14-1v2a3 3 0 0 1-3 3H3'],
  close: ['M6 6l12 12M18 6 6 18'],
  check: ['m5 12 4 4L19 6'],
  search: ['M20 20l-4.3-4.3', 'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z'],
  down: ['m6 9 6 6 6-6'],
  clock: ['M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z', 'M12 6v6l4 2'],
  cloud: ['M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 17.9 8.2 4.4 4.4 0 0 1 17.5 18H7Z'],
  disc: ['M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z', 'M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z']
}

const lists = {
  cloud: {
    node: nodes.songs,
    songs: [],
    rendered: 0,
    section: nodes.tracks,
    empty: nodes['no-songs'],
    count: nodes['song-count'],
    notice: nodes['track-notice'],
    summary: nodes['match-count'],
    play: nodes.play,
    queue: nodes.queue,
    add: nodes.playlist,
    match: nodes.match
  },
  playlist: {
    node: nodes['playlist-songs'],
    songs: [],
    rendered: 0,
    section: nodes['playlist-tracks'],
    empty: nodes['playlist-empty'],
    count: nodes['playlist-song-count'],
    notice: nodes['playlist-notice'],
    summary: nodes['playlist-match-count'],
    play: nodes['playlist-play'],
    queue: nodes['playlist-queue'],
    add: nodes['playlist-add'],
    match: nodes['playlist-match']
  }
}

function icon(name, size = 16) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  for (const [key, value] of Object.entries({
    width: size, height: size, viewBox: '0 0 24 24',
    fill: name === 'play' ? 'currentColor' : 'none',
    stroke: 'currentColor', 'stroke-width': name === 'more' ? 3 : 1.9,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true'
  })) svg.setAttribute(key, value)
  for (const path of icons[name]) {
    const child = document.createElementNS(ns, 'path')
    child.setAttribute('d', path)
    svg.append(child)
  }
  return svg
}

function element(tag, content, className) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (content) node.textContent = content
  return node
}

function button(label, action, className, glyph, errorNode) {
  const node = element('button', label, className)
  node.type = 'button'
  if (glyph) node.prepend(icon(glyph))
  node.addEventListener('click', () => void run(node, action, errorNode))
  return node
}

function setNotice(message = '', {retry = false, confirm = false} = {}) {
  nodes.status.textContent = message
  nodes.notice.hidden = !message
  nodes.notice.dataset.tone = retry || confirm ? 'alert' : 'quiet'
  nodes.retry.hidden = !retry
  nodes.confirm.hidden = !confirm
  nodes.keep.hidden = !confirm
}

async function run(node, action, errorNode) {
  const token = revision
  if (node) {
    node.disabled = true
    node.dataset.running = 'true'
  }
  try {
    await action()
  } catch (error) {
    if (token === revision) {
      const message = error?.code === 'rate_limited' ? '请求较多，请稍后重试。' : error?.message || '操作失败，请重试。'
      if (errorNode) errorNode.textContent = message
      else if (error?.code !== 'user_cancelled') setNotice(message, {retry: Boolean(connection)})
    }
  } finally {
    if (node) {
      delete node.dataset.running
      node.disabled = false
    }
    syncControls()
  }
}

function matchedOf(list, item) {
  return Boolean(item.bvid) || Boolean(matchState.get(item.id)?.matched)
}

function counts(list = activeList) {
  const rows = list?.songs ?? []
  let matched = 0
  for (const item of rows) if (matchedOf(list, item)) matched++
  return {total: rows.length, matched}
}

function syncControls() {
  for (const list of Object.values(lists)) {
    const {total, matched} = counts(list)
    list.summary.textContent = total ? `${matched} / ${total} 首已匹配` : ''
    const hint = matched < total ? '「播放全部」只会播放已匹配的歌曲；未匹配的可先点「匹配歌曲」。' : ''
    if (list.notice.dataset.locked !== 'true') {
      list.notice.textContent = hint
      list.notice.hidden = !hint
    }
    for (const node of [list.play, list.queue, list.add, list.match]) {
      if (!node || node.dataset.running) continue
      node.disabled = node === list.match ? total === matched : matched === 0
    }
  }
  const liked = library.liked
  nodes['liked-open'].disabled = !liked
}

function updateMatch(row, title, available, pending = false) {
  row.matched = available
  row.item.dataset.state = available ? 'matched' : pending ? 'pending' : 'missing'
  replaceContent(row.badge, ...(available ? [icon('check', 12), '已匹配'] : pending ? [icon('clock', 12), '待匹配'] : ['未找到']))
  row.matchTitle.hidden = !title || !available
  row.matchTitle.title = title || ''
  row.matchTitle.textContent = title || ''
}

function paintMatch(id, title, available) {
  const state = matchState.get(id) ?? {matched: false}
  state.matched = Boolean(available)
  state.title = title
  matchState.set(id, state)
  const row = actionsBySong.get(id)
  if (row) {
    if (available && (!row.matched || row.matchTitle.textContent !== title) && (!row.albumCover || !row.cover.querySelector('img'))) observeSongCover(row.cover, id)
    updateMatch(row, title, available)
  }
  syncControls()
}

function collapseMenus(except) {
  if (openMenu && openMenu !== except) openMenu.open = false
  openMenu = except
}

function configureMenu(menu) {
  menu.addEventListener('toggle', () => {
    if (menu.open) collapseMenus(menu)
    else if (openMenu === menu) openMenu = undefined
  })
  menu.addEventListener('click', event => {
    if (event.target.closest('button')) {
      menu.open = false
      if (!document.querySelector('dialog[open]')) menu.querySelector('summary')?.focus({preventScroll: true})
    }
  })
}

function renderSources() {
  const hadFocus = nodes.sources.contains(document.activeElement)
  const currentLabel = sources.find(row => row.ref === connection)?.label ?? ''
  nodes['current-source'].textContent = currentLabel
  nodes['current-source'].title = currentLabel
  nodes['source-strip'].hidden = !connection
  nodes.tabs.hidden = !connection
  nodes.hero.hidden = !connection
  nodes['connect-state'].hidden = Boolean(connection)
  const chips = sources.map(row => {
    const chip = button('', async () => {
      if (connection === row.ref) return
      const previous = connection
      connection = row.ref
      const token = ++revision
      renderSources()
      clearPanels()
      setNotice('正在读取…')
      try {
        await view.request('select', {connection: row.ref})
      } catch (error) {
        if (token !== revision) return
        connection = previous
        renderSources()
        await refresh(true)
        if (revision === token + 1) setNotice(error?.message || '暂时无法切换账号。', {retry: true})
        return
      }
      if (token === revision) await refresh()
    }, 'recommendation-source-chip')
    chip.append(icon('music', 14), element('span', row.label))
    chip.title = row.label
    chip.setAttribute('aria-pressed', String(row.ref === connection))
    return chip
  })
  replaceContent(nodes.sources, ...chips)
  if (hadFocus) chips.find(chip => chip.getAttribute('aria-pressed') === 'true')?.focus({preventScroll: true})
}

function setSources(rows) {
  sources = rows
  connection = rows.find(row => row.preferred)?.ref ?? rows[0]?.ref ?? ''
  renderSources()
  if (!connection) {
    clearPanels()
    setNotice()
  }
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value <= 0) return '0 MB'
  const gb = value / 1_073_741_824
  if (gb >= 1) return `${gb.toFixed(1).replace(/\.0$/, '')} GB`
  return `${Math.max(1, Math.round(value / 1_048_576))} MB`
}

function setCapacity(size, maxSize) {
  const used = Number.isFinite(size) ? size : 0
  const total = Number.isFinite(maxSize) ? maxSize : 0
  nodes.used.textContent = formatBytes(used).replace(/ (GB|MB)$/, '')
  nodes.total.textContent = total > 0 ? `/ ${formatBytes(total)}` : ''
  const percent = total > 0 ? Math.min(100, Math.round(used / total * 100)) : 0
  nodes['meter-fill'].style.width = `${percent}%`
  const meter = nodes['meter-fill'].parentElement
  meter.setAttribute('aria-valuenow', String(percent))
  nodes['capacity-note'].textContent = total > 0 ? `已使用 ${percent}%` : ''
}

function formatDuration(value) {
  if (!Number.isFinite(value) || value <= 0) return '--:--'
  const seconds = Math.floor(value / 1000)
  const minutes = Math.floor(seconds / 60)
  const remain = String(seconds % 60).padStart(2, '0')
  return minutes < 60 ? `${minutes}:${remain}` : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${remain}`
}

const coverObserver = createArtworkObserver()
const heroObserver = createArtworkObserver({rootMargin: '80px'})
const cardObserver = createArtworkObserver({root: nodes['library-groups'], rootMargin: '120px'})

function observeSongCover(cover, id) {
  let references
  coverObserver.observe(cover, async signal => references ??= await view.request('cover', id, {signal}))
}

function paintArtwork(observer, node, url, glyph, size) {
  replaceContent(node, icon(glyph, size))
  if (!url) return
  observer.observe(node, async signal => {
    const references = await view.request('coverUrl', {url}, {signal})
    return Array.isArray(references) ? references : []
  })
}

async function playSong(song) {
  const token = revision
  const count = await view.request('play', {id: song.id})
  if (token !== revision) return
  if (!count) setNotice('这首歌还没有匹配到可播放的视频，可在行内的「更换视频」里手动选择。')
}

function songRow(list, item, index) {
  const li = element('li')
  const play = button('', () => playSong(item), 'recommendation-play')
  play.append(element('span', String(index + 1)), icon('play', 14))
  play.setAttribute('aria-label', `播放 ${item.title}`)
  const cover = element('span', '', 'recommendation-cover')
  cover.setAttribute('aria-hidden', 'true')
  cover.append(icon('music', 17))
  if (item.cover || item.bvid) observeSongCover(cover, item.id)
  const title = element('strong', item.title)
  title.title = item.title
  const credit = element('small', [item.artists?.join(' / ') || '歌手未知', item.album].filter(Boolean).join(' · '))
  credit.title = credit.textContent
  const info = element('div', '', 'recommendation-song')
  info.append(title, credit)
  const badge = element('span', '', 'recommendation-badge')
  const matchTitle = element('small')
  const match = element('div', '', 'recommendation-match')
  match.append(badge, matchTitle)

  const menu = element('details', '', 'action-menu')
  const trigger = element('summary', '', 'row-action')
  trigger.setAttribute('aria-label', `${item.title} 的歌曲操作`)
  trigger.title = '歌曲操作'
  trigger.append(icon('more', 17))
  const options = element('div', '', 'action-menu-panel')
  options.append(button('加入队列', async () => {
    const token = revision
    const count = await view.request('queue', {id: item.id})
    if (token === revision) setNotice(count ? '已加入队列。' : '这首歌还没有匹配到可加入队列的视频。')
  }, '', 'list'), button('添加到歌单', async () => {
    const token = revision
    const count = await view.request('addToPlaylist', {id: item.id})
    if (token === revision) setNotice(count ? '已添加到歌单。' : '这首歌还没有匹配到可保存的视频。')
  }, '', 'list'), button('匹配歌曲', async () => {
    const token = revision
    const result = await view.request('match', {id: item.id})
    if (token === revision) paintMatch(item.id, result?.title, Boolean(result))
  }, '', 'repeat'))
  menu.append(trigger, options)
  configureMenu(menu)
  const replace = element('button', '', 'row-action')
  replace.type = 'button'
  replace.append(icon('repeat'))
  replace.addEventListener('click', () => openReplacement(item, matchTitle.textContent))
  replace.setAttribute('aria-label', `为 ${item.title} 更换 B 站视频`)
  replace.title = '更换 B 站视频'
  const actions = element('div', '', 'recommendation-row-actions')
  actions.append(menu, replace)
  const state = matchState.get(item.id) ?? {matched: false, title: undefined}
  const row = {item: li, cover, albumCover: Boolean(item.cover), badge, matchTitle, matched: matchedOf(list, item)}
  updateMatch(row, item.videoTitle ?? state.title, matchedOf(list, item), !matchedOf(list, item))
  actionsBySong.set(item.id, row)
  li.append(play, cover, info, match, element('span', formatDuration(item.durationMs), 'recommendation-duration'), actions)
  li.addEventListener('dblclick', event => {
    if (!event.target.closest('button, summary')) void run(null, () => playSong(item))
  })
  return li
}

function appendPage(list) {
  if (list.rendered >= list.songs.length) return
  list.node.querySelector('.cloud-more-row')?.remove()
  const end = Math.min(list.songs.length, list.rendered + PAGE)
  const fragment = document.createDocumentFragment()
  for (let index = list.rendered; index < end; index++) fragment.append(songRow(list, list.songs[index], index))
  list.rendered = end
  list.node.append(fragment)
  syncLoadMore(list)
}

function syncLoadMore(list) {
  list.node.querySelector('.cloud-more-row')?.remove()
  if (list.rendered >= list.songs.length) return
  const row = element('li', '', 'cloud-more-row')
  row.append(button(`显示更多（还剩 ${list.songs.length - list.rendered} 首）`, () => appendPage(list), 'cloud-more'))
  list.node.append(row)
}

function show(list, rows, ready) {
  if (list === activeList) {
    coverObserver.disconnect()
    collapseMenus()
    actionsBySong.clear()
  }
  list.songs = rows
  list.rendered = 0
  replaceContent(list.node)
  for (const item of rows) {
    const known = matchState.get(item.id)
    if (item.bvid) matchState.set(item.id, {matched: true, title: item.videoTitle ?? known?.title})
    else if (!known) matchState.set(item.id, {matched: false})
  }
  appendPage(list)
  list.section.hidden = !ready
  list.count.textContent = `${rows.length} 首`
  list.empty.hidden = rows.length > 0
  syncControls()
}

function setTab(next) {
  tab = next
  nodes['cloud-panel'].hidden = next !== 'cloud'
  nodes['library-panel'].hidden = next !== 'library'
  nodes['playlist-panel'].hidden = next !== 'playlist'
  activeList = next === 'playlist' ? lists.playlist : lists.cloud
  nodes['tab-cloud'].setAttribute('aria-selected', String(next === 'cloud'))
  nodes['tab-library'].setAttribute('aria-selected', String(next === 'library' || next === 'playlist'))
  if (next !== 'playlist') coverObserver.disconnect()
}

function clearPanels() {
  show(lists.cloud, [], false)
  show(lists.playlist, [], false)
  replaceContent(nodes['library-groups'])
  nodes['liked-hero'].hidden = true
  nodes['library-empty'].hidden = true
  library = {liked: undefined, created: [], subscribed: []}
  openPlaylistEntry = undefined
  syncControls()
}

async function load(force = false) {
  const token = ++revision
  setTab('cloud')
  if (nodes.choices.open) nodes.choices.close()
  if (!connection) {
    show(lists.cloud, [], false)
    setNotice()
    return
  }
  if (!force) show(lists.cloud, [], false)
  setNotice(force ? '正在刷新云盘…' : '正在读取云盘…')
  let result
  try {
    result = await view.request('load', {connection, force})
  } catch (error) {
    if (token === revision) setNotice(error?.message || '暂时无法读取云盘。', {retry: true})
    return
  }
  if (token !== revision) return
  setCapacity(result.size, result.maxSize)
  const message = {
    ready: '',
    stale: '当前无法刷新，正在显示上次读取的云盘列表。',
    empty: '',
    auth_required: '网易云登录已失效，需要重新连接。',
    verification_required: '网易云要求安全验证，请稍后重试或重新登录。',
    rate_limited: '读取较频繁，请稍后重试。'
  }[result.status] ?? '暂时无法读取云盘。'
  const requiresLogin = result.status === 'auth_required' || result.status === 'verification_required'
  nodes.retry.textContent = requiresLogin ? '重新连接' : '重试'
  setNotice(message, {retry: Boolean(message)})
  show(lists.cloud, result.items, result.items.length > 0 || result.status === 'ready' || result.status === 'empty')
  if (result.status === 'ready' && result.hasMore) setNotice('云盘歌曲超过单次读取上限，当前只显示前 1000 首。', {retry: false})
}

function playlistCards(rows) {
  return rows.map(entry => {
    const card = element('button', '', 'library-card')
    card.type = 'button'
    const art = element('span', '', 'library-card-art')
    art.setAttribute('aria-hidden', 'true')
    paintArtwork(cardObserver, art, entry.cover, 'disc', 26)
    const name = element('strong', entry.name)
    name.title = entry.name
    card.append(art, name, element('small', entry.trackCount > 0 ? `${entry.trackCount} 首` : '歌单'))
    card.addEventListener('click', () => void run(card, () => openPlaylist(entry)))
    return card
  })
}

function group(title, rows) {
  if (!rows.length) return undefined
  const section = element('section', '', 'library-group')
  const header = element('header')
  header.append(element('h3', title), element('span', `${rows.length} 个`))
  const grid = element('ul', '', 'library-grid')
  for (const card of playlistCards(rows)) {
    const item = element('li')
    item.append(card)
    grid.append(item)
  }
  section.append(header, grid)
  return section
}

function renderLibrary() {
  cardObserver.disconnect()
  const liked = library.liked
  nodes['liked-hero'].hidden = !liked
  if (liked) {
    paintArtwork(heroObserver, nodes['liked-cover'], liked.cover, 'disc', 30)
    nodes['liked-name'].textContent = liked.name || '我喜欢的音乐'
    nodes['liked-count'].textContent = liked.trackCount > 0 ? `${liked.trackCount} 首` : ''
    nodes['liked-note'].textContent = '来自网易云账号'
  }
  const groups = [
    group('创建的歌单', library.created),
    group('收藏的歌单', library.subscribed)
  ].filter(Boolean)
  replaceContent(nodes['library-groups'], ...groups)
  const empty = !liked && !library.created.length && !library.subscribed.length
  nodes['library-empty'].hidden = !empty
  syncControls()
}

async function loadLibrary(force = false) {
  const token = ++revision
  setTab('library')
  if (!connection) return
  setNotice(force ? '正在刷新收藏夹…' : '正在读取收藏夹…')
  let result
  try {
    result = await view.request('library', {connection, force})
  } catch (error) {
    if (token === revision) setNotice(error?.message || '暂时无法读取收藏夹。', {retry: true})
    return
  }
  if (token !== revision) return
  library = {liked: result.liked, created: result.created ?? [], subscribed: result.subscribed ?? []}
  libraryNickname = result.nickname || ''
  renderLibrary()
  const message = {
    stale: '当前无法刷新，正在显示上次读取的收藏夹。',
    auth_required: '网易云登录已失效，需要重新连接。',
    verification_required: '网易云要求安全验证，请稍后重试或重新登录。'
  }[result.status] ?? ''
  setNotice(message, {retry: Boolean(message)})
}

function renderPlaylistHeader() {
  const entry = openPlaylistEntry ?? {}
  nodes['playlist-name'].textContent = entry.name || '歌单'
  nodes['playlist-heading'].textContent = entry.name || '歌单歌曲'
  nodes['playlist-count'].textContent = entry.trackCount > 0 ? `${entry.trackCount} 首` : ''
  nodes['playlist-owner'].textContent = entry.owner ?? libraryNickname ?? ''
  nodes['playlist-owner'].parentElement.hidden = !nodes['playlist-owner'].textContent
  paintArtwork(heroObserver, nodes['playlist-cover'], entry.cover, 'disc', 30)
}

async function openPlaylist(entry, force = false) {
  const token = ++revision
  setTab('playlist')
  openPlaylistEntry = {...entry, items: []}
  renderPlaylistHeader()
  show(lists.playlist, [], false)
  setNotice(force ? '正在刷新歌单…' : '正在读取歌单…')
  let result
  try {
    result = await view.request('openPlaylist', {connection, id: entry.id, force})
  } catch (error) {
    if (token === revision) setNotice(error?.message || '暂时无法读取这个歌单。', {retry: true})
    return
  }
  if (token !== revision) return
  openPlaylistEntry = {
    id: result.id,
    name: result.name,
    cover: result.cover,
    trackCount: result.trackCount,
    owner: entry.owner ?? libraryNickname,
    items: result.items
  }
  renderPlaylistHeader()
  const notes = []
  if (result.truncated) notes.push('歌单曲目较多，当前只读取前 2000 首。')
  if (result.status === 'stale') notes.push('当前无法刷新，显示的是本次会话已读取的曲目。')
  show(lists.playlist, result.items, true)
  listNotice(lists.playlist, notes.join(' '))
  setNotice(result.status === 'auth_required' ? '网易云登录已失效，需要重新连接。' : '', {retry: result.status === 'auth_required'})
}

function listNotice(list, text) {
  list.notice.dataset.locked = text ? 'true' : 'false'
  list.notice.textContent = text
  list.notice.hidden = !text
}

function refresh(force = false) {
  if (tab === 'library') return loadLibrary(force)
  if (tab === 'playlist' && openPlaylistEntry) return openPlaylist(openPlaylistEntry, force)
  return load(force)
}

function replacementIsOpen(current) {
  return Boolean(current && replacement === current && current.revision === revision && nodes.choices.open)
}

function replaceRequest(current, action, input = {}) {
  return view.request(action, {id: current.song.id, operation: current.operation, ...input})
}

function replacementError(message = '') {
  nodes['search-error'].textContent = message
  nodes['search-error'].hidden = !message
}

function syncReplacementControls() {
  const {saving, busy, cursor} = replacement ?? {}
  nodes['clear-query'].hidden = !nodes.query.value
  nodes['clear-query'].disabled = Boolean(saving)
  nodes.query.disabled = Boolean(saving)
  nodes['submit-search'].disabled = Boolean(busy || saving || !nodes.query.value.trim())
  nodes['more-results'].hidden = !cursor
  nodes['more-results'].disabled = Boolean(busy || saving)
  nodes['close-choices'].disabled = Boolean(saving)
  nodes['cancel-choices'].disabled = Boolean(saving)
  nodes['replacement-saving'].hidden = !saving
  for (const action of nodes.results.querySelectorAll('button')) action.disabled = Boolean(busy || saving || action.dataset.selected)
}

function replaceButton(label, name, title, className, callback) {
  const control = element('button', '', className)
  control.type = 'button'
  control.append(icon(name, 16))
  if (label) control.append(element('span', label))
  control.setAttribute('aria-label', title)
  control.title = title
  control.addEventListener('click', callback)
  return control
}

const originArtwork = createArtworkObserver()
const resultCoverObserver = createArtworkObserver({root: nodes['replacement-scroll'], rootMargin: '64px'})

function openReplacement(song, videoTitle) {
  replacement = {song, revision}
  nodes['replacement-title'].textContent = song.title
  nodes['replacement-artist'].textContent = [song.artists?.join(' / ') || '歌手未知', song.durationMs > 0 && formatDuration(song.durationMs)].filter(Boolean).join(' · ')
  const currentVideo = videoTitle || song.videoTitle || song.bvid
  nodes['replacement-current'].textContent = currentVideo ? `当前视频：${currentVideo}` : ''
  nodes['replacement-current'].title = currentVideo || ''
  nodes['replacement-current'].hidden = !currentVideo
  replaceContent(nodes['replacement-cover'], icon('music', 21))
  nodes.query.value = [song.title, song.artists?.[0]].filter(Boolean).join(' ').slice(0, nodes.query.maxLength)
  nodes.choices.showModal()
  nodes.query.focus({preventScroll: true})
  if (song.cover || song.bvid) {
    originArtwork.observe(nodes['replacement-cover'], signal => view.request('cover', song.id, {signal}))
  }
  void searchReplacement()
}

async function runReplacement(current, operation) {
  if (!replacementIsOpen(current) || current.busy || current.saving) return
  current.busy = true
  replacementError()
  syncReplacementControls()
  try {
    await operation()
  } catch (error) {
    if (replacementIsOpen(current) && error?.code !== 'cancelled') {
      replacementError(error?.code === 'rate_limited' ? '请求较多，请稍后重试。' : error?.message || '操作失败，请重试。')
    }
  } finally {
    current.busy = false
    if (replacementIsOpen(current)) syncReplacementControls()
  }
}

function formatPlayCount(value) {
  if (!Number.isFinite(value) || value < 0) return ''
  const [unit, size] = value >= 100_000_000 ? ['亿', 100_000_000] : value >= 10_000 ? ['万', 10_000] : ['', 1]
  return `${(value / size).toFixed(size === 1 ? 0 : 1).replace(/\.0$/, '')}${unit} 次播放`
}

function appendReplacementResult(current, item) {
  const result = element('li', '', 'replacement-result')
  const row = element('div', '', 'replacement-video')
  const parts = element('div', '', 'replacement-parts')
  parts.hidden = true
  const select = replaceButton('选择', 'check', `选择视频 ${item.title}`, 'replacement-select', () => void resolveReplacement(current, item, parts, false))
  const preview = replaceButton('', 'play', `试听 ${item.title}`, 'replacement-preview', () => void resolveReplacement(current, item, parts, true))
  preview.firstChild.classList.add('replacement-preview-icon')
  const art = element('span', '', 'replacement-art')
  art.setAttribute('aria-hidden', 'true')
  art.append(icon('play', 18))
  preview.prepend(art)
  const copy = element('div', '', 'replacement-copy')
  const title = element('strong', item.title)
  title.title = item.title
  copy.append(title)
  if (item.uploader) copy.append(element('span', item.uploader))
  const facts = [formatPlayCount(item.playCount), item.durationMs > 0 && formatDuration(item.durationMs)].filter(Boolean)
  if (facts.length) copy.append(element('small', facts.join(' · ')))
  row.append(preview, copy, select)
  result.append(row, parts)
  nodes.results.append(result)
  if (item.artwork) resultCoverObserver.observe(art, async () => item.artwork)
}

async function searchReplacement(append = false) {
  const current = replacement
  const query = nodes.query.value.trim()
  if (!current || (append ? !current.cursor : !query)) return
  await runReplacement(current, async () => {
    if (!append) {
      current.operation = ++replacementOperation
      current.cursor = undefined
      current.expanded = undefined
      resultCoverObserver.disconnect()
      replaceContent(nodes.results)
      nodes['replacement-scroll'].scrollTop = 0
    }
    nodes['search-status'].textContent = '正在搜索…'
    nodes.results.setAttribute('aria-busy', 'true')
    try {
      const result = await replaceRequest(current, 'search', append ? {cursor: current.cursor} : {query})
      if (!replacementIsOpen(current)) return
      current.cursor = result.next
      for (const row of result.items) appendReplacementResult(current, row)
      nodes['search-status'].textContent = nodes.results.childElementCount ? '' : '没有找到视频，试试其他关键词。'
    } catch (error) {
      if (replacementIsOpen(current)) nodes['search-status'].textContent = ''
      throw error
    } finally {
      if (replacementIsOpen(current)) nodes.results.removeAttribute('aria-busy')
    }
  })
}

async function useReplacement(current, {ref}, preview) {
  if (preview) {
    await replaceRequest(current, 'preview', {ref})
    return
  }
  current.saving = true
  syncReplacementControls()
  try {
    const match = await replaceRequest(current, 'bind', {ref})
    if (!replacementIsOpen(current)) return
    Object.assign(current.song, {videoTitle: match.title, bvid: match.bvid, cid: match.cid})
    paintMatch(current.song.id, match.title, true)
    nodes.choices.close()
  } finally {
    current.saving = false
  }
}

function showReplacementParts(current, container, parts) {
  replaceContent(container, element('p', '选择分 P'))
  for (const part of parts) {
    const row = element('div', '', 'replacement-part')
    const preview = replaceButton('', 'play', `试听 ${part.title}`, 'replacement-part-preview', () => void runReplacement(current, () => useReplacement(current, part, true)))
    const title = element('strong', part.title)
    const copy = element('div', '', 'replacement-copy')
    copy.append(title)
    if (part.durationMs > 0) copy.append(element('small', formatDuration(part.durationMs)))
    const select = replaceButton(part.selected ? '已选' : '使用', 'check', part.selected ? `当前分 P ${part.title}` : `使用 ${part.title}`, 'replacement-select', () => void runReplacement(current, () => useReplacement(current, part, false)))
    if (part.selected) select.dataset.selected = 'true'
    row.append(preview, copy, select)
    container.append(row)
  }
  container.hidden = false
}

function resolveReplacement(current, item, container, preview) {
  return runReplacement(current, async () => {
    const previous = current.expanded
    current.expanded = container
    if (previous) previous.hidden = true
    const parts = await replaceRequest(current, 'parts', {candidate: item.candidate, preview})
    if (!replacementIsOpen(current)) return
    if (!parts.length) {
      replacementError('这个视频暂时没有可用的分 P。')
    } else if (parts.length > 1) {
      showReplacementParts(current, container, parts)
    } else if (!preview) {
      await useReplacement(current, parts[0], false)
    }
  })
}

nodes['search-form'].addEventListener('submit', event => {
  event.preventDefault()
  void searchReplacement()
})
nodes.query.addEventListener('input', syncReplacementControls)
nodes['clear-query'].addEventListener('click', () => {
  nodes.query.value = ''
  syncReplacementControls()
  nodes.query.focus()
})
nodes['more-results'].addEventListener('click', () => void searchReplacement(true))
for (const id of ['close-choices', 'cancel-choices']) nodes[id].addEventListener('click', () => nodes.choices.close())
nodes.choices.addEventListener('cancel', event => {
  if (replacement?.saving) event.preventDefault()
})
nodes.choices.addEventListener('close', () => {
  if (nodes.choices.open) return
  const current = replacement
  replacement = undefined
  originArtwork.disconnect()
  resultCoverObserver.disconnect()
  if (current?.operation) void replaceRequest(current, 'closeReplacement').catch(() => undefined)
})

async function connectSource() {
  setSources(await view.request('connect', null))
  if (connection) await refresh()
}

nodes.connect.addEventListener('click', () => void run(nodes.connect, connectSource))
nodes['add-source'].addEventListener('click', () => void run(nodes['add-source'], connectSource))
nodes['tab-cloud'].addEventListener('click', () => void run(nodes['tab-cloud'], () => load()))
nodes['tab-library'].addEventListener('click', () => void run(nodes['tab-library'], () => loadLibrary()))
nodes['playlist-back'].addEventListener('click', () => void run(nodes['playlist-back'], () => loadLibrary()))
nodes.manage.addEventListener('click', () => {
  nodes['source-label'].value = sources.find(row => row.ref === connection)?.label ?? ''
  nodes['source-status'].textContent = ''
  nodes['confirm-source'].hidden = true
  nodes['source-settings'].showModal()
})
nodes.rename.addEventListener('submit', event => {
  event.preventDefault()
  void run(event.submitter, async () => {
    setSources(await view.request('manageSource', {connection, action: 'rename', label: nodes['source-label'].value}))
    nodes['source-status'].textContent = '已保存显示名称。'
  }, nodes['source-status'])
})
for (const [id, action, text] of [
  ['clear-source', 'clear', '清除后，会重新从网易云读取该账号的云盘、收藏夹和匹配记录。'],
  ['remove-source', 'remove', '确定移除该账号的本地记录？重新登录后可以再次使用。']
]) {
  nodes[id].addEventListener('click', () => {
    managementAction = action
    nodes['confirm-note'].textContent = text
    nodes['confirm-source'].hidden = false
    nodes['cancel-source'].focus()
  })
}
nodes['cancel-source'].addEventListener('click', () => {
  nodes['confirm-source'].hidden = true
})
nodes['apply-source'].addEventListener('click', () => {
  void run(nodes['apply-source'], async () => {
    setSources(await view.request('manageSource', {connection, action: managementAction}))
    nodes['source-settings'].close()
    await refresh(true)
  }, nodes['source-status'])
})
nodes.refresh.addEventListener('click', () => void run(nodes.refresh, () => load(true)))
nodes['playlist-refresh'].addEventListener('click', () => void run(nodes['playlist-refresh'], () => refresh(true)))
nodes.retry.addEventListener('click', () => void run(nodes.retry, nodes.retry.textContent === '重新连接' ? connectSource : () => refresh(true)))
nodes.confirm.addEventListener('click', () => void run(nodes.confirm, () => refresh(true)))
nodes.keep.addEventListener('click', () => setNotice())

function matchCurrent(list) {
  return async () => {
    const {total, matched} = counts(list)
    if (matched === total) return
    setNotice(`正在匹配歌曲，共 ${total - matched} 首待处理…`)
    const token = revision
    for (;;) {
      const result = await view.request('matchAll', null)
      if (token !== revision) return
      setNotice(`正在匹配歌曲：本批 ${result.count} 首，剩余 ${result.remaining} 首…`)
      if (!result.remaining) break
    }
    if (token === revision) {
      const now = counts(list)
      setNotice(`匹配完成，${now.matched} / ${now.total} 首已匹配。`)
    }
  }
}

function bulkAction(list, action, {preparing = '', done = ''} = {}) {
  return async () => {
    const token = revision
    if (preparing) setNotice(preparing)
    const count = await view.request(action, null)
    if (token !== revision) return
    if (!count) {
      setNotice('还没有已匹配的歌曲，请先点「匹配歌曲」。')
      return
    }
    if (done) setNotice(`${done}（${count} 首）`)
  }
}

for (const list of Object.values(lists)) {
  list.play.addEventListener('click', () => void run(list.play, bulkAction(list, 'play', {preparing: '正在准备播放列表…'})))
  list.queue.addEventListener('click', () => void run(list.queue, bulkAction(list, 'queue', {done: '已加入队列'})))
  list.add.addEventListener('click', () => void run(list.add, bulkAction(list, 'addToPlaylist', {done: '已添加到歌单'})))
  list.match.addEventListener('click', () => void run(list.match, matchCurrent(list)))
}

nodes['liked-open'].addEventListener('click', () => void run(nodes['liked-open'], () => {
  if (library.liked) return openPlaylist(library.liked)
}))

for (const [id, glyph, size] of [
  ['play', 'play', 17], ['playlist', 'list', 16], ['queue', 'list', 16], ['refresh', 'refresh', 16],
  ['match', 'repeat', 16], ['manage', 'music', 16], ['add-source', 'plus', 16],
  ['liked-open', 'disc', 15],
  ['playlist-play', 'play', 17], ['playlist-queue', 'list', 16], ['playlist-add', 'list', 16],
  ['playlist-refresh', 'refresh', 16], ['playlist-match', 'repeat', 16]
]) nodes[id].prepend(icon(glyph, size))
for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon, node.dataset.icon === 'cloud' ? 28 : 18))
nodes.tools.querySelector('summary').append(icon('more', 19))
nodes['playlist-tools'].querySelector('summary').append(icon('more', 19))
configureMenu(nodes.tools)
configureMenu(nodes['playlist-tools'])
document.addEventListener('pointerdown', event => {
  if (!openMenu?.contains(event.target)) collapseMenus()
})
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !openMenu) return
  event.preventDefault()
  openMenu.querySelector('summary')?.focus()
  collapseMenus()
})

const applyAppearance = appearance => {
  document.documentElement.dataset.mode = appearance.mode
}
view.on('appearanceChanged', applyAppearance)
view.on('matched', ({id, title, available}) => paintMatch(id, title, available))
window.addEventListener('pagehide', () => {
  coverObserver.disconnect()
  heroObserver.disconnect()
  cardObserver.disconnect()
  originArtwork.disconnect()
  resultCoverObserver.disconnect()
}, {once: true})

void run(null, async () => {
  const context = await view.getContext()
  if (context.presentation === 'page') document.documentElement.dataset.presentation = 'page'
  applyAppearance(context.appearance)
  setTab('cloud')
  setSources(await view.request('sources', null))
  if (connection) await load()
})
