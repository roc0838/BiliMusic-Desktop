import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {createElement as h} from 'react'
import {act, fireEvent, render, within} from '@testing-library/react'
import {build} from 'esbuild'
import {installDom, removeDom} from './helpers/jsdom.mjs'

const require = createRequire(import.meta.url)
const {QueryClient, QueryClientProvider} = require('@tanstack/react-query')
const {outputFiles} = await build({
  stdin: {
    contents: "export {CommentsPanel} from './src/features/comments/CommentsPanel'; export {accountQueryKey} from './src/services/queryKeys'; export {installOverlayBack} from './src/shared/overlayStack'",
    resolveDir: process.cwd()
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  packages: 'external',
  loader: {'.css': 'empty'},
  define: {'import.meta.env': '{}'}
})

const picture = (index, width = 1200, height = 800) => ({url: `https://i0.hdslb.com/picture-${index}.png`, width, height})
const pictures = count => Array.from({length: count}, (_, index) => picture(index + 1))
const comment = (id, overrides = {}) => ({id, rootId: id, parentId: 0, userId: id, userName: `评论者 ${id}`, avatarUrl: 'https://i0.hdslb.com/avatar.png', message: '喜欢这首歌', createdAt: 1730000000, likeCount: 3, liked: false, replyCount: 0, replies: [], ...overrides})

function fixture(items, run) {
  const dom = installDom()
  const previousResizeObserver = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  }
  window.matchMedia = () => ({matches: false, addEventListener() {}, removeEventListener() {}})
  const module = {exports: {}}
  new Function('require', 'module', 'exports', outputFiles[0].text)(require, module, module.exports)
  const {CommentsPanel, accountQueryKey, installOverlayBack} = module.exports
  installOverlayBack()

  const client = new QueryClient()
  const aid = 42
  const page = {items, next: 2, isEnd: true, total: items.length}
  client.setQueryData(accountQueryKey('comments', aid), {pages: [page], pageParams: [1]})
  client.setQueryData(accountQueryKey('comment-emotes'), [])
  const root = document.createElement('div')
  root.id = 'root'
  document.body.append(root)
  let bubbledClicks = 0
  let panelCloses = 0
  const view = render(h(QueryClientProvider, {client}, h('div', {onClick: () => bubbledClicks++}, h(CommentsPanel, {aid, trackId: 'test', open: true, onClose: () => panelCloses++}))), {container: root, baseElement: document.body})
  try {
    run({...view, root, bubbledClicks: () => bubbledClicks, panelCloses: () => panelCloses})
  } finally {
    view.unmount()
    client.clear()
    if (previousResizeObserver) globalThis.ResizeObserver = previousResizeObserver
    else delete globalThis.ResizeObserver
    removeDom(dom)
  }
}

test('comment galleries choose the requested layout and load thumbnails without a referrer', () => {
  const cases = [
    [1, 1],
    [2, 2],
    [3, 3],
    [4, 2],
    [5, 3],
    [9, 3]
  ]
  const items = cases.map(([count]) => comment(count, {pictures: count === 1 ? [picture(1, 400, 1200)] : pictures(count)}))
  fixture(items, ({getAllByRole}) => {
    const rows = getAllByRole('article')
    for (const [index, [count, columns]] of cases.entries()) {
      const gallery = rows[index].querySelector('.comment-pictures')
      assert.equal(gallery.dataset.columns, String(columns))
      assert.equal(within(gallery).getAllByRole('button').length, count)
      for (const image of gallery.querySelectorAll('img')) {
        assert.equal(image.getAttribute('loading'), 'lazy')
        assert.equal(image.getAttribute('decoding'), 'async')
        assert.equal(image.getAttribute('referrerpolicy'), 'no-referrer')
      }
    }
    assert.equal(rows[0].querySelector('.comment-picture img').style.aspectRatio, '400 / 1200')
    assert.equal(rows[0].querySelector('.comment-picture-long').textContent, '长图')
  })
})

test('nested and picture-only comments show images below the header or text with no empty paragraph', () => {
  const nested = comment(2, {rootId: 1, parentId: 1, pictures: pictures(1)})
  const items = [comment(1, {replyCount: 1, replies: [nested]}), comment(3, {message: '', pictures: pictures(1)})]
  fixture(items, ({getAllByRole, getByRole}) => {
    const [root, reply, pictureOnly] = getAllByRole('article')
    assert.equal(root.querySelector('.comment-row.nested'), reply)
    assert.ok(reply.querySelector('.comment-body-reply + .comment-pictures'))
    assert.equal(pictureOnly.querySelector('.comment-body-reply'), null)
    assert.ok(pictureOnly.querySelector('header + .comment-pictures'))
    fireEvent.click(within(reply).getByRole('button', {name: '预览图片 1'}))
    const dialog = getByRole('dialog', {name: '评论图片预览'})
    assert.equal(within(dialog).getByRole('img').src, nested.pictures[0].url)
    assert.equal(within(dialog).queryByRole('button', {name: '下一张'}), null)
  })
})

test('the lightbox opens at the selected image, cycles by button and arrow key, and restores focus on close', () => {
  fixture([comment(1, {pictures: pictures(3)})], ({getByRole, queryByRole, root, bubbledClicks, panelCloses}) => {
    const trigger = getByRole('button', {name: '预览图片 2'})
    const dialogName = '评论图片预览'
    const open = () => {
      fireEvent.click(trigger)
      const dialog = getByRole('dialog', {name: dialogName})
      assert.equal(dialog.closest('.comment-picture-preview').parentElement, document.body)
      assert.equal(bubbledClicks(), 0)
      assert.equal(root.hasAttribute('inert'), true)
      assert.equal(document.activeElement, within(dialog).getByRole('button', {name: '关闭图片预览'}))
      return dialog
    }
    const closed = () => {
      assert.equal(queryByRole('dialog', {name: dialogName}), null)
      assert.equal(root.hasAttribute('inert'), false)
      assert.equal(document.activeElement, trigger)
      assert.equal(panelCloses(), 0)
    }
    const dialog = open()
    const preview = within(dialog)
    const assertPicture = index => {
      assert.equal(preview.getByText(`${index} / 3`).textContent, `${index} / 3`)
      const image = preview.getByRole('img', {name: `评论图片 ${index}`})
      assert.equal(image.src, picture(index).url)
      assert.equal(image.getAttribute('referrerpolicy'), 'no-referrer')
    }

    assertPicture(2)
    fireEvent.click(preview.getByRole('button', {name: '下一张'}))
    assertPicture(3)
    fireEvent.keyDown(document.activeElement, {key: 'ArrowRight'})
    assertPicture(1)
    fireEvent.keyDown(document.activeElement, {key: 'ArrowLeft'})
    assertPicture(3)
    fireEvent.click(preview.getByRole('button', {name: '上一张'}))
    assertPicture(2)
    fireEvent.click(preview.getByRole('img'))
    assertPicture(2)
    fireEvent.click(preview.getByRole('button', {name: '关闭图片预览'}))
    closed()

    open()
    fireEvent.keyDown(document.activeElement, {key: 'Escape'})
    closed()

    fireEvent.click(open().closest('.comment-picture-preview'))
    closed()

    open()
    const back = new window.Event('bilimusic-back', {cancelable: true})
    act(() => window.dispatchEvent(back))
    assert.equal(back.defaultPrevented, true)
    closed()
  })
})
