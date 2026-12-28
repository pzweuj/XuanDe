import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-archive-guard-'))
let archiveGate = null
let archiveCalls = 0
let archiveStarted = null

function sendChatSse(res, content) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'mock-' + archiveCalls,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-archivist',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      }) +
      '\n\n',
  )
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'mock-' + archiveCalls,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-archivist',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
      }) +
      '\n\n',
  )
  res.write('data: [DONE]\n\n')
  res.end()
}

const mockServer = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', async () => {
    archiveCalls++
    const currentGate = archiveGate
    if (archiveStarted) {
      const resolve = archiveStarted
      archiveStarted = null
      resolve()
    }
    if (currentGate) {
      await currentGate
    }
    const content = JSON.stringify({
      segments: [{ start: '第一章雨夜渡口', time: '第一日夜', pov: '林远' }],
      facts: [],
      uses: [],
      proposals: [],
    })
    sendChatSse(res, content)
  })
})

await new Promise((r) => mockServer.listen(0, '127.0.0.1', r))
const mockUrl = `http://127.0.0.1:${mockServer.address().port}/v1`

const { app, library } = await buildApp(root, 'archive-guard-test')
let browser

try {
  const book = library.get(library.create('归档防重入测试').id)
  const ch1 = book.add('第一章 渡口', '第一卷')
  const ch2 = book.add('第二章 茶棚', '第一卷')
  book.saveDraft(ch1.id, '第一章雨夜渡口，林远提灯站在青石阶旁。', '', '')
  book.saveDraft(ch2.id, '第二章茶棚里灯火微明，掌柜端来热茶。', '', '')

  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.request.post(url + '/api/login', { data: { password: 'archive-guard-test' } })
  const gwRes = await page.request.post(url + '/api/settings/gateways', {
    data: { name: 'MockGW', url: mockUrl, protocol: 'chat', maxConcurrency: 4 },
  })
  assert.equal(gwRes.status(), 200)
  const gw = await gwRes.json()
  const modelRes = await page.request.post(url + '/api/settings/models', {
    data: { name: 'mock-archivist', gateway: gw.id, model: 'mock-archivist', prompt: '' },
  })
  assert.equal(modelRes.status(), 200)

  await page.goto(url + '/?book=' + book.id + '&view=manuscript')
  await page.getByRole('heading', { name: '第一章 渡口', exact: true }).waitFor()

  // 1. Start archiving chapter 1 with a held mock gate -> button must become disabled ("归档中…")
  const gate1 = Promise.withResolvers()
  const started1 = Promise.withResolvers()
  archiveGate = gate1.promise
  archiveStarted = started1.resolve

  const completeBtn = page.locator('.editor-tools-actions button.primary')
  await completeBtn.click()
  await started1.promise
  await page.waitForFunction(() => {
    const btn = document.querySelector('.editor-tools-actions button.primary')
    return btn && btn.hasAttribute('disabled') && btn.textContent?.includes('归档中')
  })

  // 2. Switching to chapter 2 while chapter 1 is archiving -> chapter 2 button stays enabled
  await page.locator('.app-nav .chapter').filter({ hasText: '第二章 茶棚' }).click()
  await page.getByRole('heading', { name: '第二章 茶棚', exact: true }).waitFor()
  assert.equal(await completeBtn.isDisabled(), false, '其他章节的归档按钮不应被置灰')

  // 3. Switching back to chapter 1 -> button is still disabled while archiving
  await page.locator('.app-nav .chapter').filter({ hasText: '第一章 渡口' }).click()
  await page.getByRole('heading', { name: '第一章 渡口', exact: true }).waitFor()
  assert.equal(await completeBtn.isDisabled(), true, '切回正在归档的章节时按钮仍应置灰')

  // Release gate 1 -> archive completes -> state becomes "已归档" and button re-enables
  archiveGate = null
  gate1.resolve()
  await page.locator('.state-chip[data-state="ready"]').waitFor()
  await page.waitForFunction(() => {
    const btn = document.querySelector('.editor-tools-actions button.primary')
    return btn && !btn.hasAttribute('disabled') && btn.textContent?.includes('确认本章完成')
  })
  const callsAfterFirst = archiveCalls

  // 4. Clicking archive again on already-archived chapter pops up secondary confirmation modal
  await completeBtn.click()
  const dialog = page.getByRole('alertdialog')
  await dialog.waitFor()
  assert.match(await dialog.textContent(), /确认重新归档本章/)

  // Clicking "取消" dismisses without triggering a new archive
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(archiveCalls, callsAfterFirst, '取消二次确认不应触发新的归档请求')

  // 5. Clicking archive again and confirming triggers a new archive & disables button during run
  const gate2 = Promise.withResolvers()
  const started2 = Promise.withResolvers()
  archiveGate = gate2.promise
  archiveStarted = started2.resolve

  await completeBtn.click()
  await dialog.waitFor()
  await dialog.getByRole('button', { name: '确认重新归档', exact: true }).click()
  await started2.promise
  await dialog.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => {
    const btn = document.querySelector('.editor-tools-actions button.primary')
    return btn && btn.hasAttribute('disabled') && btn.textContent?.includes('归档中')
  })

  archiveGate = null
  gate2.resolve()
  await page.waitForFunction(() => {
    const btn = document.querySelector('.editor-tools-actions button.primary')
    return btn && !btn.hasAttribute('disabled') && btn.textContent?.includes('确认本章完成')
  })
  assert.ok(archiveCalls > callsAfterFirst, '确认二次弹窗后应正常触发重新归档')

  // 6. Editing already-archived chapter and clicking "更新定稿并静默归档" also opens confirmation modal
  const editor = page.getByLabel('章节正文')
  await editor.fill('第一章雨夜渡口，林远提灯站在青石阶旁，远方传来梆声。')
  const updateBtn = page.getByRole('button', { name: '更新定稿并静默归档' })
  await updateBtn.waitFor()
  // All chapter actions must be reachable without scrolling a toolbar horizontally.
  for (const width of [320, 350, 360, 375, 390, 393, 430, 431, 520, 521, 768]) {
    await page.setViewportSize({ width, height: 844 })
    for (const [selector, count] of [['.editor-tools-actions', 5], ['.finalized-revise-actions', 3]]) {
      const metrics = await page.locator(selector).evaluate(row => {
        const buttons = [...row.querySelectorAll('button')]
        const bounds = row.getBoundingClientRect()
        return {
          count: buttons.length,
          rows: new Set(buttons.map(btn => btn.offsetTop)).size,
          overflow: row.scrollWidth - row.clientWidth,
          clipped: buttons.filter(btn => {
            const rect = btn.getBoundingClientRect()
            return rect.left < Math.max(0, bounds.left) - 1 ||
              rect.right > Math.min(innerWidth, bounds.right) + 1 ||
              btn.scrollWidth > btn.clientWidth + 1
          }).map(btn => btn.textContent.trim()),
        }
      })
      assert.deepEqual(metrics, { count, rows: 1, overflow: 0, clipped: [] }, selector + ' at ' + width)
    }
  }
  await page.setViewportSize({ width: 360, height: 800 })
  if (process.env.CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.CAPTURE_DIR, 'mobile-chapter-actions.png') })
  }
  await completeBtn.click()
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await updateBtn.click()
  await dialog.waitFor()
  assert.match(await dialog.textContent(), /确认更新定稿并重新归档/)
  await dialog.getByRole('button', { name: '确认更新并归档', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.locator('.state-chip[data-state="ready"]').waitFor()
  await page.waitForFunction(() => {
    const btn = document.querySelector('.editor-tools-actions button.primary')
    return btn && !btn.hasAttribute('disabled') && btn.textContent?.includes('确认本章完成')
  })

  console.log('Archive button disable & re-archive confirmation tests passed.')
} finally {
  await browser?.close()
  await app.close()
  mockServer.close()
  rmSync(root, { recursive: true, force: true })
}
