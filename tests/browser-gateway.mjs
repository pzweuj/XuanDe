import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'
import { gateway } from './gateway.ts'

const root = mkdtempSync(join(tmpdir(), 'xuande-browser-gateway-'))
const { app, settings } = await buildApp(root, 'browser-password')
const mock = await gateway(() => '成功')
let browser
try {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  const sent = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', r => {
    if (r.url().startsWith(origin + '/api/')) sent.push(r.postData() || '')
  })
  page.on('websocket', ws => ws.on('framesent', f => sent.push(String(f.payload))))
  await page.goto(origin + '/settings?section=models')
  await page.getByLabel('作者密码').fill('browser-password')
  const click = name => page.getByRole('button', { name, exact: true }).click()
  await click('进入工作台')
  await click('新增网关')
  const source = page.getByLabel('请求发起方')
  assert.equal(await source.inputValue(), 'server')
  await source.selectOption('client')
  await page.getByLabel('名称', { exact: true }).fill('本机网关')
  await page.getByLabel('Base URL').fill(mock.url + '/')
  await page.getByLabel('浏览器 API Key').fill('browser-only-key')
  await click('保存网关')
  const card = page.getByRole('article', { name: '本机网关' })
  await card.waitFor()
  const gid = settings.list().gateways[0].id
  for (const protocol of ['chat', 'responses']) {
    settings.model({ name: protocol, model: 'mock', gateway: gid, prompt: '', protocol })
  }
  await page.reload()
  for (const protocol of ['chat', 'responses']) {
    const model = page.getByRole('article', { name: protocol, exact: true })
    await model.getByRole('button', { name: '测试模型' }).click()
    const result = model.locator('[role="status"],[role="alert"]').filter({ hasNotText: '测试中' })
    assert.match(await result.innerText(), /模型响应 · 成功/)
  }
  assert.deepEqual(mock.calls.map(c => c.url), ['/custom/v1/chat/completions', '/custom/v1/responses'])
  for (const call of mock.calls) {
    assert.equal(call.headers.origin, origin)
    assert.equal(call.headers.authorization, 'Bearer browser-only-key')
    assert.equal(call.headers.cookie, undefined)
  }
  const model = page.getByRole('article', { name: 'chat', exact: true })
  const chatUrl = mock.url + '/chat/completions'
  await page.route(chatUrl, route => route.abort('connectionrefused'))
  await model.getByRole('button', { name: '测试模型' }).click()
  const connectionError = await model.getByRole('alert').innerText()
  assert.match(connectionError, /浏览器无法连接模型网关.*127\.0\.0\.1:/)
  assert.doesNotMatch(connectionError, /\b400\b/)
  await page.unroute(chatUrl)
  await page.route(mock.url + '/chat/completions', route => route.fulfill({
    status: 401, headers: { 'Access-Control-Allow-Origin': origin },
    json: { error: { message: 'Invalid key browser-only-key' } },
  }))
  await model.getByRole('button', { name: '测试模型' }).click()
  assert.match(await model.getByRole('alert').innerText(), /401.*Invalid key \*\*\*/)
  assert.ok(sent.every(body => !body.includes('browser-only-key')))
  assert.equal(settings.exportGateways(true)[0].key, undefined)
  await card.getByRole('button', { name: '编辑' }).click()
  await page.getByLabel('浏览器 API Key').fill('discard-on-switch')
  await source.selectOption('server')
  assert.equal(await page.getByLabel('服务端 API Key').inputValue(), '')
  await page.getByLabel('服务端 API Key').fill('server-only-key')
  await click('保存网关')
  await card.waitFor()
  const result = page.waitForResponse(r => r.url().endsWith('/test'))
  await model.getByRole('button', { name: '测试模型' }).click()
  assert.equal((await result).status(), 200)
  assert.equal(mock.calls[2].headers.origin, undefined)
  assert.equal(mock.calls[2].headers.authorization, 'Bearer server-only-key')
  assert.deepEqual(errors, [])
  console.log('Browser and server gateway routing passed')
} finally {
  await browser?.close()
  await app.close()
  await mock.close()
  rmSync(root, { recursive: true, force: true })
}
