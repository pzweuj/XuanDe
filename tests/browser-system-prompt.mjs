import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-system-ui-'))
const { app, settings } = await buildApp(root, 'system-ui-password')
let browser
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge', headless: true })
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  await page.request.post(url + '/api/login', { data: { password: 'system-ui-password' } })
  await page.goto(url + '/settings')
  await page.locator('.settings-hub-tab').filter({ hasText: '全局提示词' }).click()
  const field = page.getByLabel('全局系统提示词')
  const original = await field.inputValue()
  assert.match(original, /不重复报岁数/)
  const preview = page.locator('.system-grid pre')
  await field.fill('全局草稿测试')
  await preview.filter({ hasText: '全局草稿测试' }).waitFor()
  assert.equal(settings.systemPrompt(), original)
  await page.getByRole('combobox', { name: '任务' }).selectOption('chat')
  await preview.filter({ hasText: '作者主动对话' }).waitFor()
  await page.getByRole('combobox', { name: '角色' }).selectOption('writer')
  await preview.filter({ hasText: 'result.md' }).waitFor()
  await page.getByRole('button', { name: '保存全局提示词' }).click()
  await page.locator('.system-grid header').filter({ hasText: '已保存' }).waitFor()
  await page.reload()
  assert.equal(await field.inputValue(), '全局草稿测试')
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.locator('.settings-page').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('button', { name: '恢复默认值', exact: true }).click()
  await page.locator('.system-grid header').filter({ hasText: '内置默认值' }).waitFor()
  assert.equal(await field.inputValue(), original)
  assert.equal(settings.systemPromptOverride(), null)
  assert.deepEqual(errors, [])
  console.log('Global prompt desktop and mobile checks passed')
} finally {
  await browser?.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
}
