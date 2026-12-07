import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

function startControlledGateway(handler) {
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let parsed = {}
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {}
      handler(req, res, parsed)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections()
            server.close(() => r())
          }),
      })
    })
  })
}

function writeChatSseDone(res, content = '[]') {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'chatcmpl-browser-notify',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      }) +
      '\n\n',
  )
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'chatcmpl-browser-notify',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      }) +
      '\n\n',
  )
  res.write('data: [DONE]\n\n')
  res.end()
}

async function waitFor(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error('Timed out waiting for condition')
}

const root = mkdtempSync(join(tmpdir(), 'xuande-browser-notify-'))
const pending = []
const gw = await startControlledGateway((_req, res, body) => {
  const sysPrompt = String(body?.messages?.[0]?.content ?? '')
  pending.push({
    sysPrompt,
    res,
    finish: (content = '[]') => writeChatSseDone(res, content),
  })
})

const { app, agentRegistry } = await buildApp(root, 'notify-browser-pass')
let browser
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })

  // Spy on Notification API without altering real UI rendering
  await context.addInitScript(() => {
    window.__notifySpy = {
      permission: 'default',
      requestCount: 0,
      nativeCalls: [],
      fakeVisibility: null,
    }
    class FakeNotification {
      static get permission() {
        return window.__notifySpy.permission
      }
      static async requestPermission() {
        window.__notifySpy.requestCount++
        window.__notifySpy.permission = 'granted'
        return 'granted'
      }
      constructor(title, options) {
        this.title = title
        this.options = options
        this.closed = false
        window.__notifySpy.nativeCalls.push({ title, options })
      }
      close() {
        this.closed = true
      }
    }
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      writable: true,
      value: FakeNotification,
    })
    const origVis = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get() {
        return window.__notifySpy.fakeVisibility ?? (origVis?.get ? origVis.get.call(document) : 'visible')
      },
    })
  })

  const page = await context.newPage()
  await page.request.post(url + '/api/login', { data: { password: 'notify-browser-pass' } })

  const gwId = (
    await (
      await page.request.post(url + '/api/settings/gateways', {
        data: { name: '浏览器测试网关', url: gw.url, protocol: 'chat', key: 'k', maxConcurrency: 4 },
      })
    ).json()
  ).id
  const modelId = (
    await (
      await page.request.post(url + '/api/settings/models', {
        data: { gateway: gwId, name: '测试模型', model: 'gpt-browser-notify', prompt: '', protocol: 'chat', timeoutSec: 60 },
      })
    ).json()
  ).id
  for (const role of ['chief', 'planner', 'writer', 'continuity', 'editor', 'archivist', 'organizer']) {
    await page.request.post(url + '/api/settings/bindings', { data: { role, model: modelId } })
  }

  const book = await (
    await page.request.post(url + '/api/books', { data: { title: '山河纪' } })
  ).json()
  const ch = await (
    await page.request.post(url + `/api/books/${book.id}/chapters`, {
      data: { title: '夜雨长亭', volume: '第一卷' },
    })
  ).json()
  const draftResp = await page.request.put(url + `/api/books/${book.id}/chapters/${ch.id}/draft`, {
    data: { text: '细雨斜织，长亭外灯火明灭，林青缓缓按住腰间长剑。', base: '', version: '' },
  })
  assert.equal(draftResp.status(), 200)

  // 1. Open Settings -> permission MUST NOT be requested yet, switch starts OFF
  await page.goto(url + '/settings')
  const toggle = page.getByRole('switch', { name: '开启 Agent 任务完成通知' })
  await toggle.waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  assert.equal(await page.evaluate(() => window.__notifySpy.requestCount), 0)

  // 2. Toggle switch ON -> requests permission RIGHT THEN (once)
  await toggle.click()
  await waitFor(async () => (await toggle.getAttribute('aria-checked')) === 'true')
  assert.equal(await page.evaluate(() => window.__notifySpy.requestCount), 1)
  await page.locator('.notify-pref-status').filter({ hasText: '已授权' }).waitFor()

  // 3. Preview button renders custom editorial card (NOT native Notification)
  await page.getByRole('button', { name: '预览样式' }).click()
  const previewCard = page.locator('.xn-card').first()
  await previewCard.waitFor()
  assert.match(await previewCard.textContent(), /最后完成 · 执笔/)
  assert.match(await previewCard.textContent(), /共 4 个 Agent/)
  assert.equal(await page.evaluate(() => window.__notifySpy.nativeCalls.length), 0)
  await previewCard.getByRole('button', { name: '关闭提醒' }).click()
  await waitFor(async () => (await page.locator('.xn-card').count()) === 0)

  // 4. Real multi-agent task while foreground visible -> custom card ONCE after LAST agent, zero native popup
  pending.length = 0
  const rev1 = await page.request.post(
    url + `/api/books/${book.id}/chapters/${ch.id}/annotations/review`,
    { data: {} },
  )
  assert.equal(rev1.status(), 200)
  await waitFor(() => pending.length === 2)
  const contIdx = pending.findIndex((p) => p.sysPrompt.includes('连续性'))
  const edIdx = contIdx === 0 ? 1 : 0
  pending[contIdx].finish('[]')
  await waitFor(() => agentRegistry.getSnapshot().active.length === 1)
  await page.waitForTimeout(150)
  assert.equal(await page.locator('.xn-card').count(), 0, 'Intermediate agent must not trigger card')

  pending[edIdx].finish('[]')
  const liveCard = page.locator('.xn-card').first()
  await liveCard.waitFor({ timeout: 5000 })
  const cardText = await liveCard.textContent()
  assert.match(cardText, /章节双审稿已完成/)
  assert.match(cardText, /最后完成 · 文学审稿/)
  assert.match(cardText, /共 2 个 Agent/)
  assert.match(cardText, /山河纪/)
  assert.match(cardText, /夜雨长亭/)
  assert.equal(await page.locator('.xn-card').count(), 1)
  assert.equal(
    await page.evaluate(() => window.__notifySpy.nativeCalls.length),
    0,
    'Foreground must use custom styled card instead of ugly browser default notification',
  )

  // 5. Reload page -> strictly single-shot, must NOT reappear
  await page.reload()
  await page.getByRole('switch', { name: '开启 Agent 任务完成通知' }).waitFor()
  await page.waitForTimeout(250)
  assert.equal(await page.locator('.xn-card').count(), 0, 'Reload must not replay notification')

  // 6. Hidden tab -> fires ONE background browser notification with XuanDe icon, and no duplicate card on return
  await page.evaluate(() => {
    window.__notifySpy.permission = 'granted'
    window.__notifySpy.fakeVisibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  pending.length = 0
  const rev2 = await page.request.post(
    url + `/api/books/${book.id}/chapters/${ch.id}/annotations/review`,
    { data: {} },
  )
  assert.equal(rev2.status(), 200)
  await waitFor(() => pending.length === 2)
  pending[0].finish('[]')
  await waitFor(() => agentRegistry.getSnapshot().active.length === 1)
  pending[1].finish('[]')

  await waitFor(
    async () => (await page.evaluate(() => window.__notifySpy.nativeCalls.length)) === 1,
    5000,
  )
  const nativeCall = await page.evaluate(() => window.__notifySpy.nativeCalls[0])
  assert.match(nativeCall.title, /章节双审稿已完成/)
  assert.equal(nativeCall.options.icon, '/xuande-192.png')
  assert.match(nativeCall.options.tag, /^xuande-task-/)
  assert.match(nativeCall.options.body, /最后完成/)

  // Return to visible -> must NOT show a duplicate in-page card for the same task
  await page.evaluate(() => {
    window.__notifySpy.fakeVisibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.waitForTimeout(250)
  assert.equal(await page.locator('.xn-card').count(), 0, 'Returning from background must not duplicate')

  // 7. Toggle OFF -> future task completions show nothing
  await page.getByRole('switch', { name: '开启 Agent 任务完成通知' }).click()
  await waitFor(
    async () =>
      (await page.getByRole('switch', { name: '开启 Agent 任务完成通知' }).getAttribute('aria-checked')) ===
      'false',
  )
  pending.length = 0
  const rev3 = await page.request.post(
    url + `/api/books/${book.id}/chapters/${ch.id}/annotations/review`,
    { data: {} },
  )
  assert.equal(rev3.status(), 200)
  await waitFor(() => pending.length === 2)
  pending[0].finish('[]')
  pending[1].finish('[]')
  await waitFor(() => agentRegistry.getSnapshot().active.length === 0)
  await page.waitForTimeout(250)
  assert.equal(await page.locator('.xn-card').count(), 0)
  assert.equal(await page.evaluate(() => window.__notifySpy.nativeCalls.length), 1)

  console.log('Browser notification E2E test passed!')
} finally {
  for (const p of pending) {
    if (!p.res.destroyed && !p.res.writableEnded) p.res.destroy()
  }
  await browser?.close()
  await app.close()
  await gw.close()
  rmSync(root, { recursive: true, force: true })
}
