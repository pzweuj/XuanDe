import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-reading-mode-'))
const { app, library } = await buildApp(root, 'reading-test')
let browser
try {
  const book = library.get(library.create('阅读模式测试书').id)
  const chapters = [
    {
      title: '第一章 雨夜长街',
      text: Array.from(
        { length: 40 },
        (_, i) => `　　第一章第 ${i + 1} 段正文，雨声敲打青石板。`,
      ).join('\n\n'),
    },
    {
      title: '第二章 孤灯旧卷',
      text: '第二章第一段正文。\n***\n第二章分隔线后的正文。',
    },
    {
      title: '第三章 空白章节',
      text: '',
    },
  ]
  const [firstId, secondId] = book.import('第一卷', chapters, 'reading-test')
  book.addAnnotation({
    chapter: firstId,
    draftHash: '',
    source: 'author',
    quote: '雨声敲打青石板',
    startOffset: 0,
    endOffset: 20,
    issue: '测试批注',
  })

  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch(process.env.BROWSER_PATH ? { executablePath: process.env.BROWSER_PATH } : { channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.request.post(url + '/api/login', { data: { password: 'reading-test' } })
  await page.goto(url + '/?book=' + book.id + '&view=manuscript')

  await page.locator('.app-nav-version-num', { hasText: /^v\d+\./ }).waitFor()
  await page.getByRole('heading', { name: '第一章 雨夜长街', exact: true }).waitFor()

  // Edit draft before entering reading mode to verify auto-flush & fresh text rendering
  const editor = page.getByLabel('章节正文')
  const updatedFirst = chapters[0].text + '\n\n新增的未保存末尾段落。'
  await editor.fill(updatedFirst)

  // Verify edit controls are present before entering reading mode
  assert.equal(await page.locator('.editor-tools').count(), 1)
  assert.equal(await page.locator('.statusbar').count(), 1)
  assert.equal(await page.locator('.app-nav').count(), 1)
  assert.equal(await page.locator('.topbar').count(), 1)

  const draftTop = await editor.evaluate(el => {
    el.scrollTop = 20 * parseFloat(getComputedStyle(el).lineHeight)
    return el.scrollTop
  })
  assert.ok(draftTop > 0)
  // Enter reading mode
  await page.getByRole('button', { name: '阅读模式' }).click()
  await page.locator('.studio.reading-mode').waitFor()
  await page.getByRole('article', { name: '阅读模式正文' }).waitFor()

  // Verify draft was flushed and visible in reading mode
  assert.equal(book.details(firstId).draft.text, updatedFirst)
  assert.ok((await page.locator('.reading-prose').textContent())?.includes('新增的未保存末尾段落。'))

  // Verify ALL edit-mode buttons & panels are hidden
  assert.equal(await page.locator('.app-nav').count(), 0)
  assert.equal(await page.locator('.topbar').count(), 0)
  assert.equal(await page.locator('.editor-tools').count(), 0)
  assert.equal(await page.locator('.statusbar').count(), 0)
  assert.equal(await page.locator('textarea.manuscript').count(), 0)
  assert.equal(await page.locator('.v2-annotation-rail').count(), 0)
  assert.equal(await page.locator('.v2-sb-quick-drawer').count(), 0)
  assert.equal(await page.locator('.assistant').isVisible(), false)
  for (const label of [
    '分镜与小纲',
    '正文与批注',
    '分镜速查',
    '划词审阅',
    'AI 复审',
    '确认本章完成',
    '改名',
    '立项蓝图',
    '设置',
  ]) {
    assert.equal(
      await page.getByRole('button', { name: new RegExp(label) }).count(),
      0,
      `Edit button "${label}" should be hidden in reading mode`,
    )
  }

  const paragraphTop = index => page.locator('.reading-prose p').nth(index).evaluate(el =>
    el.getBoundingClientRect().top - el.closest('.reading-scroll').getBoundingClientRect().top)
  assert.ok(Math.abs(await paragraphTop(10)) < 30)
  await page.keyboard.press('Escape')
  assert.equal(await editor.evaluate(el => el.scrollTop), draftTop)
  await page.locator('.v2-review-toggle').click()
  const review = page.getByLabel('章节正文划词审阅区')
  await review.waitFor()
  await page.getByRole('button', { name: '阅读模式' }).click()
  assert.ok(Math.abs(await paragraphTop(10)) < 35)
  await page.keyboard.press('Escape')
  assert.ok(Math.abs(await review.evaluate(el => el.scrollTop) - draftTop) < 3)
  await page.getByRole('button', { name: '返回编辑', exact: true }).click()
  await editor.waitFor()
  await page.getByRole('button', { name: '阅读模式' }).click()
  await page.locator('.reading-prose p').nth(18).evaluate(el => el.scrollIntoView())
  await page.getByRole('button', { name: '退出阅读模式' }).click()
  const restored = await editor.evaluate(el => el.scrollTop / parseFloat(getComputedStyle(el).lineHeight))
  assert.ok(Math.abs(restored - 36) < 1, 'return to paragraph 19, got line ' + restored)
  await page.getByRole('button', { name: '阅读模式' }).click()
  assert.ok(Math.abs(await paragraphTop(18)) < 30)

  // Test appearance controls (paper theme, font size, indent)
  await page.getByRole('button', { name: '阅读排版' }).click()
  await page.getByRole('button', { name: '松烟', exact: true }).click()
  assert.equal(await page.locator('.editor').getAttribute('data-paper-theme'), 'sepia')
  await page.getByRole('button', { name: '夜灯', exact: true }).click()
  assert.equal(await page.locator('.editor').getAttribute('data-paper-theme'), 'night')
  await page.getByRole('button', { name: '宣纸', exact: true }).click()
  assert.equal(await page.locator('.editor').getAttribute('data-paper-theme'), 'paper')
  await page.getByRole('button', { name: '特大', exact: true }).click()
  assert.equal(
    await page.locator('.reading-prose').evaluate((el) => getComputedStyle(el).fontSize),
    '22px',
  )
  assert.ok(await page.locator('.reading-prose.is-indented').count())
  await page.getByRole('button', { name: '关闭', exact: true }).click()
  assert.equal(await page.locator('.reading-prose.is-indented').count(), 0)
  await page.getByRole('button', { name: '开启', exact: true }).click()
  assert.equal(await page.locator('.reading-prose.is-indented').count(), 1)
  // Close appearance bar with Escape (should stay in reading mode)
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.reading-appearance-bar').count(), 0)
  assert.equal(await page.locator('.studio.reading-mode').count(), 1)

  // Scroll down then navigate to next chapter -> should stay in reading mode and reset scroll
  await page.locator('.reading-scroll').evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await page.locator('.reading-bar').getByRole('button', { name: '下一章', exact: true }).click()
  await page.locator('.reading-header h1', { hasText: '第二章 孤灯旧卷' }).waitFor()
  assert.equal(await page.locator('.reading-scroll').evaluate((el) => el.scrollTop), 0)
  assert.equal(await page.locator('.reading-prose p.reading-divider').count(), 1)

  // Open clean reading TOC drawer and jump to empty chapter 3
  await page.getByRole('button', { name: '章节目录' }).click()
  const tocDrawer = page.getByRole('dialog', { name: '阅读目录' })
  await tocDrawer.waitFor()
  assert.equal(await tocDrawer.getByRole('button', { name: '新建章节' }).count(), 0)
  await tocDrawer.getByRole('button', { name: /第三章 空白章节/ }).click()
  await page.locator('.reading-empty').waitFor()

  // Keyboard ArrowLeft returns to chapter 2
  await page.keyboard.press('ArrowLeft')
  await page.locator('.reading-header h1', { hasText: '第二章 孤灯旧卷' }).waitFor()
  await page.waitForFunction(
    async ([u, bid, cid]) => {
      const res = await fetch(u + '/api/books/' + bid)
      const data = await res.json()
      return data?.meta?.lastChapterId === cid
    },
    [url, book.id, secondId],
  )

  // Press Escape to exit reading mode -> edit UI restored
  await page.keyboard.press('Escape')
  await page.locator('.editor-tools').waitFor()
  assert.equal(await page.locator('.studio.reading-mode').count(), 0)
  assert.equal(await page.locator('.app-nav').count(), 1)
  assert.equal(await page.locator('.topbar').count(), 1)
  assert.equal(await page.locator('.statusbar').count(), 1)
  assert.equal(await page.getByLabel('章节正文').count(), 1)

  // Enter reading mode directly from Book Overview
  await page.getByRole('button', { name: '作品总览' }).click()
  await page.getByRole('button', { name: '阅读模式' }).click()
  await page.locator('.studio.reading-mode').waitFor()
  await page.locator('.reading-header h1', { hasText: '第二章 孤灯旧卷' }).waitFor()
  await page.getByRole('button', { name: '退出阅读模式' }).click()
  await page.locator('.editor-tools').waitFor()

  // Mobile viewport verification
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '阅读模式' }).click()
  await page.locator('.studio.reading-mode').waitFor()
  assert.equal(await page.locator('.v2-chief-drawer-toggle').isVisible(), false)
  assert.equal(await page.locator('.topbar').count(), 0)
  assert.equal(await page.locator('.editor-tools').count(), 0)
  assert.equal(await page.locator('.statusbar').count(), 0)
  assert.equal(await page.locator('.assistant').isVisible(), false)
  await page.getByRole('button', { name: '章节目录' }).click()
  await page.getByRole('dialog', { name: '阅读目录' }).getByRole('button', { name: /第一章 雨夜长街/ }).click()
  await page.locator('.reading-header h1', { hasText: '第一章 雨夜长街' }).waitFor()
  await page.locator('.reading-prose p').nth(12).evaluate(el => el.scrollIntoView())
  await page.getByRole('button', { name: '退出阅读模式' }).click()
  await page.locator('.editor-tools').waitFor()
  assert.ok(await editor.evaluate(el => el.scrollTop > 0))
  await page.getByRole('button', { name: '阅读模式' }).click()
  assert.ok(Math.abs(await paragraphTop(12)) < 45)
  await page.keyboard.press('Escape')
  await page.locator('.editor-tools').waitFor()
  assert.equal(await page.locator('.v2-chief-drawer-toggle').isVisible(), true)
  assert.equal(await page.locator('.topbar').isVisible(), true)

  // A single paragraph spans many screens and wraps differently in the two views.
  await editor.fill('夜里，风吹过长街，雨落在石阶上。'.repeat(300))
  const openReader = page.getByRole('button', { name: '阅读模式' })
  await openReader.click()
  const reader = page.locator('.reading-scroll')
  const middle = await reader.evaluate(el => {
    el.scrollTop = Math.round(el.scrollHeight * 0.57)
    return el.scrollTop
  })
  await page.keyboard.press('Escape')
  assert.ok(await editor.evaluate(el => el.scrollTop > el.scrollHeight * 0.5))
  await openReader.click()
  assert.ok(Math.abs(await reader.evaluate(el => el.scrollTop) - middle) < 100)

  console.log('Reading mode browser test passed on desktop and mobile.')
} finally {
  await browser?.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
}
