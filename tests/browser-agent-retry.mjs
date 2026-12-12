import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-browser-agent-retry-'))
const models = []
const gateway = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  models.push(JSON.parse(body).model)
  res.writeHead(400, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: '模拟模型不可用' } }))
})
await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve))
const { app, library, settings, orchestrator, scheduler } = await buildApp(root, 'retry-test')
let browser
try {
  const book = library.get(library.create('重试测试').id)
  const ch = book.add('雨夜渡口', '卷一')
  book.saveDraft(ch.id, '雨夜渡口灯火微弱。', '', '')
  const gid = settings.gateway({
    name: '测试网关', protocol: 'chat', url: `http://127.0.0.1:${gateway.address().port}/v1`,
  })
  const add = (name, model) => settings.model({ name, model, gateway: gid, prompt: '', protocol: null })
  const original = add('初次执笔', 'original')
  const alternate = add('备用执笔', 'alternate')
  const run = orchestrator.startRevision(book, ch.id, { mode: 'chapter', instruction: '补充环境描写' })
  await run.done
  assert.equal(scheduler.getGraph(book, run.graphId).status, 'failed')
  settings.bind('writer', add('新绑定', 'new-binding'))
  models.length = 0

  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const page = await browser.newPage()
  await page.request.post(url + '/api/login', { data: { password: 'retry-test' } })
  await page.goto(url + '/agents')
  const retry = page.getByRole('button', { name: '重试工作流' })
  const dialog = page.getByRole('dialog', { name: '选择重试模型' })
  const current = dialog.getByRole('radio', { name: /初次执笔/ })
  const other = dialog.getByRole('radio', { name: /备用执笔/ })
  await retry.click()
  assert.ok(await current.isChecked())
  assert.equal(await current.inputValue(), original)
  await other.check()
  await dialog.getByRole('button', { name: '取消' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(models, [])

  await page.setViewportSize({ width: 375, height: 667 })
  await retry.click()
  assert.ok(await current.isChecked())
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await other.check()
  const response = page.waitForResponse((res) => res.url().endsWith('/retry'))
  await dialog.getByRole('button', { name: '确认重试' }).click()
  const result = await response
  assert.deepEqual(result.request().postDataJSON(), { modelId: alternate })
  await scheduler.waitGraph((await result.json()).graphId)
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(models[0], 'alternate')
  assert.equal(settings.profile('writer').model, 'new-binding')

  // The second failure must remember its own model, even though the binding never changed.
  await page.reload()
  await retry.first().click()
  assert.ok(await other.isChecked())
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  settings.deleteModel(alternate)
  await retry.first().click()
  await dialog.getByText('原模型已删除，请选择其他模型。').waitFor()
  assert.equal(await dialog.getByRole('radio', { checked: true }).count(), 0)
  assert.ok(await dialog.getByRole('button', { name: '确认重试' }).isDisabled())
  await current.check()
  assert.ok(await dialog.getByRole('button', { name: '确认重试' }).isEnabled())
  console.log('Agent retry dialog passed')
} finally {
  await browser?.close()
  await app.close()
  gateway.close()
  rmSync(root, { recursive: true, force: true })
}
