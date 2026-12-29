import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-browser-mcp-'))
const { app, settings } = await buildApp(root, 'browser-password')
let browser
try {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: text => { window.copied = text } } })
  })
  const click = name => page.getByRole('button', { name, exact: true }).click()
  const copied = () => page.evaluate(() => window.copied)
  await page.goto(origin + '/settings?section=mcp')
  await page.getByLabel('作者密码').fill('browser-password')
  await click('进入工作台')
  const panel = page.locator('.mcp-page')
  await panel.waitFor()
  const advanced = /高级设置|接管|接单|桥接|Sampling|model_task_wait|xuande-bridge/
  assert.doesNotMatch(await panel.textContent(), advanced)
  assert.equal(await panel.locator('details[open]').count(), 0)
  assert.equal(await panel.locator('.example').count(), 2)
  for (const row of await panel.locator('.example').all()) {
    await row.getByRole('button').click()
    assert.equal(await copied(), await row.locator('blockquote').innerText())
  }
  assert.equal(settings.externalTakeover().mode, 'off')
  assert.equal(settings.listMcpKeys().length, 0)

  await click('Codex')
  await click('生成密钥和配置')
  await click('仅复制密钥')
  const key = await copied()
  assert.ok(key)
  for (const [client, marker] of [['Codex', '[mcp_servers.xuande]'], ['Claude Code', 'claude mcp add'], ['Antigravity / JSON', 'serverUrl']]) {
    await click(client)
    await click('复制配置')
    const config = await copied()
    assert.ok(config.includes(marker) && config.includes(origin + '/mcp') && config.includes('Bearer ' + key))
  }
  assert.equal(settings.listMcpKeys().length, 1)
  const { serverUrl, headers } = JSON.parse(await copied()).mcpServers.xuande
  const init = await page.request.post(serverUrl, {
    headers,
    data: {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test-agent', version: '1' }, capabilities: {} },
    },
  })
  assert.equal(init.status(), 200)
  const { result } = await init.json()
  assert.match(result.instructions, /manage_workflow/)
  assert.match(result.instructions, /get_role_brief/)
  await click('完成并隐藏')
  assert.ok(!(await panel.textContent()).includes(key))
  assert.equal(settings.externalTakeover().mode, 'off')
  await panel.getByText('密钥与连接', { exact: false }).click()
  await click('刷新状态')
  await panel.getByText('test-agent').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth))
  let nativeDialogFired = false
  page.on('dialog', async (d) => {
    nativeDialogFired = true
    await d.dismiss()
  })
  await click('吊销')
  const revokeDialog = page.getByRole('alertdialog')
  await revokeDialog.waitFor()
  assert.match(await revokeDialog.textContent(), /吊销 MCP 密钥/)
  await revokeDialog.getByRole('button', { name: '确认吊销', exact: true }).click()
  await revokeDialog.waitFor({ state: 'hidden' })
  assert.equal(nativeDialogFired, false, '吊销密钥不应触发浏览器原生弹窗')
  await panel.getByText('暂无密钥。').waitFor()
  assert.equal(await panel.getByText('test-agent').count(), 0)
  assert.equal(settings.listMcpKeys().length, 0)

  // An existing installation can retain an external binding without exposing its settings.
  const setup = await page.request.post(origin + '/api/mcp/quick-setup', {
    data: { mode: 'mcp', target: 'legacy-worker', bindAll: true },
  })
  assert.equal(setup.status(), 200)
  const { modelId } = await setup.json()
  await page.goto(origin + '/settings?section=agents')
  const roles = page.locator('#role-model')
  await roles.waitFor()
  assert.doesNotMatch(await roles.textContent(), advanced)
  assert.equal(await roles.locator('option:enabled').count(), 0)
  await page.getByRole('navigation', { name: '配置与状态' }).getByRole('button', { name: '模型设置' }).click()
  await click('新增网关')
  const sources = page.getByLabel('请求发起方').locator('option')
  assert.deepEqual(await sources.evaluateAll(opts => opts.map(o => o.value)), ['server', 'client'])
  assert.doesNotMatch(await page.locator('.settings-page').textContent(), /legacy-worker|接管|接单|桥接/)
  assert.equal(settings.list().bindings.chief, modelId)
  assert.deepEqual(errors, [])
  console.log('MCP setup, examples, key management and legacy binding compatibility passed')
} finally {
  await browser?.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
}
