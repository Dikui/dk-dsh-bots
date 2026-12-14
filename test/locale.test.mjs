// 2026-12-14 Bot UI localization request. Uses the installed DSH locale service.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const require = createRequire(import.meta.url)
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')

test('Chinese and English Bot messages accept the same parameters [small spec]', () => {
  const zh = JSON.parse(read('locale/zh.json'))
  const en = JSON.parse(read('locale/en.json'))
  const params = s => (s.match(/\{\w+\}/g) || []).sort()
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  for (const key of Object.keys(zh)) {
    if (key === 'meta') continue
    assert.deepEqual(params(en[key]), params(zh[key]), key)
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, key)
  }
})

test('Mounted Bot surfaces follow DSH language without losing edits [medium regression]', async () => {
  const { chromium } = require('playwright')
  const runtime = join(process.env.DSH_INSTALL_DIR, '../dsh-client-locale/lib/client.js')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(4000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.setContent('<div id="root"></div>')
    await page.evaluate(() => {
      window.mods = {}
      window.require = id => mods[id] ?? {}
      window.__ModuleLoader__ = { load: m => { mods[m.id] = m.factory(require) } }
      window.fetch = async () => ({ ok: false, status: 503 })
    })
    for (const id of ['scheduler', 'react', 'react-dom', 'react-dom/client']) {
      const js = readFileSync(join(dirname(require.resolve(id.split('/')[0])), 'cjs', id.replace('/', '-') + '.production.js'), 'utf8')
      await page.addScriptTag({ content: `((exports)=>{${js}\n})(mods['${id}']={})` })
    }
    await page.addScriptTag({ path: runtime })
    await page.addScriptTag({ content: read('client.js') })
    // Substitute the shell slot registry and unavailable session service, not i18n.
    await page.evaluate(() => {
      const { LocaleRuntime } = mods['@deepseek-ai/dsh-client-locale']
      const locale = window.locale = new LocaleRuntime({ emit() {} })
      locale.setLocale('zh')
      const entries = {}
      const ctx = { get: k => k === 'locale' ? locale : undefined,
        slots: { inject: (_, f) => f(), register: (o, c) => { entries[o.name] = c } },
        inject: (_, f) => f(ctx), sidebarRightTabs: { register() {} }, effect: f => f() }
      mods['dk-dsh-bots'].apply(ctx)
      const root = mods['react-dom/client'].createRoot(document.querySelector('#root'))
      const h = mods.react.createElement
      window.show = (...names) => root.render(names.map(key => h(entries[key], { key, wide: true, useSession: () => false, useConversation: () => true })))
      show('sidebar.footer.action')
    })
    const switchTo = id => page.evaluate(lang => locale.setLocale(lang), id)
    const click = selector => page.locator(selector).first().evaluate(el => el.click())
    const visible = text => page.getByText(text, { exact: true }).first().waitFor({ state: 'attached' })
    await click('[title*="待处理"]')
    await page.evaluate(() => show('shell.overlay'))
    await page.locator('.bt-threads[role=alert]').waitFor()
    await click('.bt-island')
    await click('[title="新建助手"]')
    await click('.bt-dialog [type=submit]')
    await visible('请填写此项。')
    await switchTo('en')
    await visible('Please fill in this field.')
    assert.match(await page.locator('.bt-threads[role=alert]').textContent(), /Bot service unavailable/)
    await visible('Pebble')
    await visible('Global board')
    assert.doesNotMatch(await page.locator('body').innerText(), /\p{Script=Han}/u)
    const input = page.locator('.bt-dialog input').first()
    await input.fill('我的 Bot {name}')
    await switchTo('zh')
    await visible('新建协作助手')
    assert.equal(await input.inputValue(), '我的 Bot {name}')
    await click('.bt-dialog [title="关闭窗口"]')
    await page.getByRole('tab').last().click()
    await page.locator('.bt-panel .bt-card-head button').last().click()
    await visible('同步状态失败')
    const raw = await page.locator('dialog pre').textContent()
    await switchTo('en')
    await visible('Could not refresh status')
    assert.equal(await page.locator('dialog pre').textContent(), raw)
    await click('.bt-dialog [title="Close dialog"]')
    for (const [tab, label] of [['Memory', 'No memories'], ['Wiki', 'No knowledge pages'], ['Checks', 'Open diagnostics']]) {
      await page.getByRole('tab', { name: tab, exact: true }).evaluate(el => el.click())
      await visible(label)
    }
    await click('.bt-side-nav')
    await visible('No tasks')
    await click('.bt-global-board .bt-btn-primary')
    await page.getByRole('combobox', { name: 'Assign bot' }).waitFor()
    await switchTo('zh')
    await page.getByRole('combobox', { name: '指派给助手' }).waitFor()
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})
