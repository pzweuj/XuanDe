import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-chapter-navigation-'))
const { app, library } = await buildApp(root, 'navigation-test')
let browser
try {
  const book = library.get(library.create('切章测试').id)
  const chapters = ['甲章', '乙章'].map(title => ({
    title,
    text: Array.from({ length: 450 }, (_, i) => `${title}第 ${i + 1} 段。`).join('\n'),
  }))
  const [first, second] = book.import('第一卷', chapters, 'navigation-test')
  book.addAnnotation({
    chapter: first, draftHash: '', source: 'author', quote: '甲章第 1 段。',
    startOffset: 0, endOffset: 8, issue: '测试批注',
  })
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.request.post(url + '/api/login', { data: { password: 'navigation-test' } })
  await page.goto(url + '/?book=' + book.id + '&view=manuscript')
  const editor = page.getByLabel('章节正文')
  const backdrop = page.locator('.manuscript-backdrop')
  const scrollDown = () => editor.evaluate(el => {
    el.scrollTop = el.scrollHeight / 2
    return el.scrollTop
  })
  await backdrop.locator('mark').first().waitFor()
  assert.ok(await scrollDown() > 0)
  await page.waitForFunction(() => document.querySelector('.manuscript-backdrop').scrollTop > 0)
  await page.getByRole('button', { name: '下一章', exact: true }).click()
  await page.getByRole('heading', { name: '乙章', exact: true }).waitFor()
  assert.equal(await editor.evaluate(el => el.scrollTop), 0)
  assert.equal(await backdrop.count(), 0)

  const edited = chapters[1].text + '\n新改的结尾。'
  await editor.fill(edited)
  assert.ok(await scrollDown() > 0)
  await page.locator('.app-nav .chapter').filter({ hasText: '甲章' }).click()
  await page.getByRole('heading', { name: '甲章', exact: true }).waitFor()
  await backdrop.locator('mark').first().waitFor()
  assert.equal(await editor.evaluate(el => el.scrollTop), 0)
  assert.equal(await backdrop.evaluate(el => el.scrollTop), 0)
  assert.equal(book.details(second).draft.text, edited)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await page.getByRole('heading', { name: '甲章', exact: true }).waitFor()
  assert.ok(await scrollDown() > 0)
  await page.getByRole('button', { name: '目录', exact: true }).click()
  await page.locator('.app-nav .chapter').filter({ hasText: '乙章' }).click()
  await page.getByRole('heading', { name: '乙章', exact: true }).waitFor()
  assert.equal(await editor.evaluate(el => el.scrollTop), 0)
  assert.equal(await editor.inputValue(), edited)
  console.log('Chapter navigation passed on desktop and mobile.')
} finally {
  await browser?.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
}
