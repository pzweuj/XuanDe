import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-browser-reverse-sync-'))
let callSeq = 0

function sendChatSse(res, content) {
  callSeq++
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'mock-' + callSeq,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-model',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      }) +
      '\n\n',
  )
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'mock-' + callSeq,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      }) +
      '\n\n',
  )
  res.write('data: [DONE]\n\n')
  res.end()
}

let outlineRunCount = 0
const mockServer = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    const parsed = JSON.parse(body)
    const rawContent = parsed.messages?.at(-1)?.content ?? parsed.input?.at(-1)?.content ?? ''
    const contentText = Array.isArray(rawContent)
      ? rawContent.map((i) => i?.text ?? '').join('')
      : String(rawContent)
    let payload = {}
    try {
      payload = JSON.parse(contentText)
    } catch {}
    const task = String(payload?.task ?? '')
    if (task.includes('submit_archive_bundle') || task.includes('submit_scene_segments')) {
      sendChatSse(
        res,
        JSON.stringify({
          segments: [{ id: 's1', start: '雨夜渡口灯火微弱', time: '开篇', pov: '林远' }],
          facts: [
            {
              scene: 's1',
              kind: 'event',
              subject: '林远',
              key: '渡口核对旧账',
              value: '林远在雨夜渡口核对旧账并察觉缺页',
              evidence: '雨夜渡口灯火微弱，林远翻开旧账，发现末尾少了一页。',
              topics: ['旧账', '渡口'],
              certainty: 'explicit',
              audience: 'visible',
              action: 'set',
              windowDays: null,
            },
          ],
          uses: [],
          proposals: [],
        }),
      )
      return
    }
    if (task.includes('重新概括一份准确、凝练')) {
      outlineRunCount++
      sendChatSse(
        res,
        JSON.stringify({
          outline: `【归档反推小纲#${outlineRunCount}】雨夜渡口，林远核对旧账时发现末尾缺页，意识到账目被人提前动过手脚。`,
        }),
      )
      return
    }
    if (task.includes('反向拆解出结构清晰的「导演分镜」')) {
      sendChatSse(
        res,
        JSON.stringify({
          chapterIntent: '潮湿冷峻的雨夜查账氛围，突出林远发现账页残缺时的克制警觉。',
          storyboards: [
            {
              title: '渡口挑灯核账',
              detail: '林远在雨夜渡口挑灯翻检旧账册，逐行核对收支。',
              priority: 'must_hit',
              povHint: '林远',
              secretNote: '',
            },
            {
              title: '察觉末页撕痕',
              detail: '翻至账册末尾，林远指尖摸到利器裁切的缺口，发现关键一页失踪。',
              priority: 'must_hit',
              povHint: '林远',
              secretNote: '失踪页记着幕后东家名讳',
            },
          ],
        }),
      )
      return
    }
    sendChatSse(res, '{}')
  })
})

await new Promise((r) => mockServer.listen(0, '127.0.0.1', r))
const mockUrl = `http://127.0.0.1:${mockServer.address().port}/v1`

const { app, library } = await buildApp(root, 'reverse-sync-ui-test')
let browser

try {
  const book = library.get(library.create('闭环UI测试').id)
  const ch1 = book.add('第一章 雨夜渡口', '卷一')
  book.saveDraft(ch1.id, '雨夜渡口灯火微弱，林远翻开旧账，发现末尾少了一页。', '', '')

  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })

  await page.request.post(url + '/api/login', { data: { password: 'reverse-sync-ui-test' } })
  const gw = await (
    await page.request.post(url + '/api/settings/gateways', {
      data: { name: 'MockGW', url: mockUrl, protocol: 'chat', maxConcurrency: 4 },
    })
  ).json()
  await page.request.post(url + '/api/settings/models', {
    data: { name: 'mock-model', gateway: gw.id, model: 'mock-model', prompt: '' },
  })

  await page.goto(url + '/?book=' + book.id + '&view=manuscript')
  await page.getByRole('heading', { name: '第一章 雨夜渡口', exact: true }).waitFor()

  // 1. Switch to 「分镜与小纲」 while chapter is still in draft ('empty') state
  await page.getByRole('tab', { name: /分镜与小纲/ }).click()
  const outlineSyncBtn = page.getByRole('button', { name: '从归档概括小纲', exact: true })
  const sbSyncBtn = page.getByRole('button', { name: '从归档拆分分镜', exact: true })
  await outlineSyncBtn.waitFor()
  await sbSyncBtn.waitFor()

  assert.equal(await outlineSyncBtn.isDisabled(), true, '非归档状态下「从归档概括小纲」按钮必须置灰不可点')
  assert.equal(await sbSyncBtn.isDisabled(), true, '非归档状态下「从归档拆分分镜」按钮必须置灰不可点')

  // 2. Switch to 「正文与批注」, finalize & wait for silent archive to become ready
  await page.getByRole('tab', { name: /正文与批注/ }).click()
  await page.locator('.editor-tools-actions button.primary').click()
  await page.waitForFunction(() => {
    const chip = document.querySelector('.paper-meta .state-chip')
    return chip && chip.getAttribute('data-state') === 'ready'
  })

  // 3. Return to 「分镜与小纲」 -> both reverse-sync buttons are now enabled!
  await page.getByRole('tab', { name: /分镜与小纲/ }).click()
  assert.equal(await outlineSyncBtn.isDisabled(), false, '已归档状态下「从归档概括小纲」按钮应可点击')
  assert.equal(await sbSyncBtn.isDisabled(), false, '已归档状态下「从归档拆分分镜」按钮应可点击')

  // 4. Click 「从归档概括小纲」 (currently empty -> starts directly without confirm modal)
  await outlineSyncBtn.click()
  const outlineArea = page.getByLabel('分镜视图本章小纲')
  await page.waitForFunction(() => {
    const el = document.querySelector('textarea[aria-label="分镜视图本章小纲"]')
    return el && el.value.includes('归档反推小纲#1')
  })
  assert.match(await outlineArea.inputValue(), /归档反推小纲#1/)

  // 5. Clicking 「从归档概括小纲」 again with non-empty outline opens custom confirmation modal
  await outlineSyncBtn.click()
  const confirmDialog = page.getByRole('alertdialog')
  await confirmDialog.waitFor()
  await confirmDialog.getByRole('button', { name: '确认重新概括' }).click()
  await page.waitForFunction(() => {
    const el = document.querySelector('textarea[aria-label="分镜视图本章小纲"]')
    return el && el.value.includes('归档反推小纲#2')
  })

  // 6. Click 「从归档拆分分镜」 (currently empty -> starts directly and populates intent + beats)
  await sbSyncBtn.click()
  await page.waitForFunction(() => {
    const intent = document.querySelector('textarea[aria-label="本章核心想法"]')
    const cards = document.querySelectorAll('.v2-beat-card')
    return intent && intent.value.includes('雨夜查账氛围') && cards.length === 2
  })
  const beat1Title = await page.getByLabel('分镜 1 标题').inputValue()
  const beat2Secret = await page.getByLabel('分镜 2 幕后备注').inputValue()
  assert.equal(beat1Title, '渡口挑灯核账')
  assert.equal(beat2Secret, '失踪页记着幕后东家名讳')

  console.log('browser-archive-reverse-sync: PASS')
} finally {
  if (browser) await browser.close()
  await app.close()
  mockServer.close()
  rmSync(root, { recursive: true, force: true })
}
