import assert from 'node:assert/strict'
import {createElement} from 'react'
import test, {after, afterEach, before} from 'node:test'
import {installDom, removeDom} from './helpers/jsdom.mjs'
import {create} from 'zustand'
import {loadComponent} from './helpers/component-bundle.mjs'

let dom
let testing
let TextSizeSettings
let SettingsDisclosure
let PluginAppearanceDisclosure
let ThemeSettings
let LoudnessSettings
let followsSystem
const useThemeStore = create(set => ({preference: 'dark', setTheme: preference => set({preference})}))
const useLoudnessSettings = create(() => ({mode: 'off'}))

before(async () => {
  dom = installDom()
  testing = await import('@testing-library/react')
  ;({TextSizeSettings} = await loadComponent('src/features/settings/TextSizeSettings.tsx'))
  ;({SettingsDisclosure} = await loadComponent('src/features/settings/SettingsDisclosure.tsx'))
  ;({PluginAppearanceDisclosure} = await loadComponent('src/features/settings/PluginAppearanceDisclosure.tsx'))
  ;({ThemeSettings} = await loadComponent('src/features/settings/ThemeSettings.tsx', {
    '../../services/theme': {useThemeStore, systemThemeSupported: () => followsSystem}
  }))
  ;({LoudnessSettings} = await loadComponent('src/features/settings/LoudnessSettings.tsx', {
    '../../services/loudness': {useLoudnessSettings, setLoudnessMode: mode => useLoudnessSettings.setState({mode})},
    '../player/playerStore': {applyLoudnessSetting: async () => {}}
  }))
})

after(() => {
  removeDom(dom)
})

afterEach(() => {
  testing.cleanup()
})

/** jsdom does not run the summary activation behaviour, so drive the same
 * toggle event React listens to after flipping the details state. */
function toggleDisclosure(container, open) {
  const details = container.querySelector('details')
  assert.ok(details, 'the row is a details element')
  details.open = open
  testing.fireEvent(details, new Event('toggle', {bubbles: false}))
  return details
}

test('收起的配置行只渲染摘要，首次展开才挂载内容', () => {
  const {container, queryByText} = testing.render(createElement(SettingsDisclosure, {icon: null, title: '断点续播', description: '仅续播不少于 5 分钟的视频'}, createElement('span', null, '展开后的编辑器')))
  const details = container.querySelector('details')
  assert.ok(details.classList.contains('settings-card'), 'disclosures use the shared settings row')
  assert.equal(details.open, false, 'collapsed by default')
  assert.equal(queryByText('展开后的编辑器'), null, 'the body is not in the DOM before the first expansion')

  toggleDisclosure(container, true)
  assert.ok(queryByText('展开后的编辑器'))

  toggleDisclosure(container, false)
  assert.ok(queryByText('展开后的编辑器'), 'a collapsed disclosure keeps its mounted body')
})

test('文字大小摘要在收起时展示当前百分比，展开后可以调整并重置', () => {
  const {container, getByText, queryByRole, getByRole} = testing.render(createElement(TextSizeSettings))
  const details = container.querySelector('details')
  assert.ok(details.classList.contains('settings-card'), 'the text size row uses the shared settings row')
  assert.ok(details.classList.contains('settings-disclosure'))
  assert.equal(details.open, false, '文字大小 starts collapsed')
  assert.ok(getByText('当前 100%'), 'the summary carries the current scale')
  assert.equal(queryByRole('slider'), null, 'the slider is not mounted while collapsed')

  toggleDisclosure(container, true)
  const slider = getByRole('slider')
  assert.ok(slider.classList.contains('settings-range-slider'))
  assert.equal(slider.getAttribute('aria-valuetext'), '100%')
  testing.fireEvent.change(slider, {target: {value: '120'}})
  assert.equal(document.documentElement.style.getPropertyValue('--text-scale'), '1.2')
  assert.equal(localStorage.getItem('bilimusic-text-scale'), '120')
  assert.ok(getByText('当前 120%'), 'the summary follows the slider')

  testing.fireEvent.click(getByRole('button', {name: '重置文字大小为 100%'}))
  assert.equal(document.documentElement.style.getPropertyValue('--text-scale'), '1')
  assert.equal(localStorage.getItem('bilimusic-text-scale'), '100')
  assert.ok(getByText('当前 100%'))
})

test('插件主题与文字大小共用同一行结构，展开前不渲染选项', () => {
  const changes = []
  const {container, getByText, queryByRole, getByRole} = testing.render(
    createElement(PluginAppearanceDisclosure, {
      large: false,
      icon: null,
      title: '插件主题',
      focus: 'settings-plugin-theme',
      value: '',
      options: [
        {value: '', label: '默认'},
        {value: 'night', label: '夜间主题'}
      ],
      busy: false,
      onChange: value => changes.push(value)
    })
  )
  const details = container.querySelector('details')
  assert.ok(details.classList.contains('settings-card'), '插件主题 uses the shared settings row')
  assert.ok(details.classList.contains('settings-disclosure'), '插件主题 is a disclosure')
  assert.equal(details.open, false, '插件主题 starts collapsed')
  assert.ok(getByText('默认'), 'the summary shows the selected theme')
  assert.equal(queryByRole('button', {name: '夜间主题'}), null, 'options are not mounted while collapsed')

  toggleDisclosure(container, true)
  const option = getByRole('button', {name: '夜间主题'})
  assert.equal(option.getAttribute('aria-pressed'), 'false')
  testing.fireEvent.click(option)
  assert.deepEqual(changes, ['night'])
})

test('主题展开后显示平台支持的模式，切换时更新摘要和说明', () => {
  for (const large of [false, true]) {
    for (const supported of [false, true]) {
      followsSystem = supported
      useThemeStore.setState({preference: 'dark'})
      const view = testing.render(createElement(ThemeSettings, {large}))
      assert.ok(view.getByText('当前 深色'))
      assert.equal(view.queryByRole('group', {name: '主题外观'}), null)
      const details = toggleDisclosure(view.container, true)
      assert.equal(details.querySelector('summary').getAttribute('data-focus'), large ? 'settings-theme-disclosure' : null)
      const group = testing.within(view.getByRole('group', {name: '主题外观'}))
      assert.deepEqual(
        group.getAllByRole('button').map(button => button.textContent),
        supported ? ['深色', '浅色', '跟随系统'] : ['深色', '浅色']
      )
      testing.fireEvent.click(group.getByRole('button', {name: '浅色'}))
      assert.ok(view.getByText('当前 浅色'))
      assert.ok(view.getByText('浅色外观，日间阅读更通透'))
      assert.equal(group.getByRole('button', {name: '浅色'}).getAttribute('aria-pressed'), 'true')
      view.unmount()
    }
  }
})

test('响度均衡展开后保留模式顺序，切换时更新摘要和说明', async () => {
  const view = testing.render(createElement(LoudnessSettings, {large: true}))
  assert.ok(view.getByText('当前 关闭'))
  assert.equal(view.queryByRole('group', {name: '响度均衡模式'}), null)
  const details = toggleDisclosure(view.container, true)
  assert.equal(details.querySelector('summary').getAttribute('data-focus'), 'loudness-disclosure')
  const group = testing.within(view.getByRole('group', {name: '响度均衡模式'}))
  assert.deepEqual(
    group.getAllByRole('button').map(button => button.textContent),
    ['关闭', '标准', '动态']
  )
  await testing.act(async () => testing.fireEvent.click(group.getByRole('button', {name: '动态'})))
  assert.ok(view.getByText('当前 动态'))
  assert.ok(view.getByText('随近期播放轨迹自适应过渡，保留更自然响度'))
  assert.equal(group.getByRole('button', {name: '动态'}).getAttribute('aria-pressed'), 'true')
})
