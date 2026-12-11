import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {JSDOM} from 'jsdom'

const dom = new JSDOM()
const [statistics, extension] = await Promise.all(
  ['listening-statistics', 'extension-theme'].map(async name => {
    const style = dom.window.document.createElement('style')
    style.textContent = await readFile(`src/styles/${name}.css`, 'utf8')
    dom.window.document.head.append(style)
    return new Map([...style.sheet.cssRules].filter(rule => rule.selectorText).map(rule => [rule.selectorText, rule.style]))
  })
)

test('plugin themes keep a separate palette for the three listening preference categories', () => {
  const kinds = ['artists', 'uploaders', 'themes']
  for (const kind of kinds) {
    assert.equal(statistics.get(`.listening-preferences [data-kind="${kind}"]`).getPropertyValue('--pref-accent').trim(), `var(--pref-${kind})`)
  }
  for (const root of [':root[data-extension-theme]', ':root[data-extension-theme][data-theme="light"]']) {
    const palette = extension.get(`${root} .listening-preferences`)
    const colors = kinds.map(kind => palette.getPropertyValue(`--pref-${kind}`).trim())
    assert.equal(new Set(colors).size, kinds.length)
    for (const color of colors) assert.match(color, /^#[\da-f]{6}$/i)
  }
  const dots = statistics.get('.listening-preference-filters button[data-kind] i,\n.listening-preference-spotlight[data-kind] .spotlight-eyebrow i,\n.preference-capsule[data-kind] i')
  assert.equal(dots.getPropertyValue('background'), 'var(--pref-accent)')
  assert.match(statistics.get('.detail-kind-chip').getPropertyValue('color'), /var\(--pref-accent,/)
})

test('preference rows size to their content with one line per capsule and selection', () => {
  const list = statistics.get('.listening-preference-constellation')
  assert.equal(list.getPropertyValue('flex'), '0 0 auto')
  assert.equal(list.getPropertyValue('align-items'), 'flex-start')
  assert.equal(list.getPropertyValue('align-content'), 'flex-start')
  const capsule = statistics.get('.preference-capsule')
  assert.equal(capsule.getPropertyValue('flex'), '0 0 auto')
  assert.equal(capsule.getPropertyValue('min-height'), '34px')
  for (const selector of ['.preference-capsule span', '.listening-preference-detail strong']) {
    const label = statistics.get(selector)
    assert.equal(label.getPropertyValue('min-width'), '0')
    assert.equal(label.getPropertyValue('white-space'), 'nowrap')
    assert.equal(label.getPropertyValue('text-overflow'), 'ellipsis')
  }
  for (const [selector, style] of statistics) {
    if (selector.startsWith('.preference-capsule[data-tier=')) {
      assert.equal(style.getPropertyValue('padding'), '')
      assert.equal(style.getPropertyValue('font-size'), '')
    }
  }
})
