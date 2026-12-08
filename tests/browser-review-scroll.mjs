import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-review-scroll-'))
const { app, library } = await buildApp(root, 'review-scroll-test')
let browser

async function waitFrames(page, count = 3) {
  await page.evaluate(
    (n) =>
      new Promise((resolve) => {
        let left = n
        const step = () => {
          if (--left <= 0) resolve()
          else requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }),
    count,
  )
}

try {
  const book = library.get(library.create('审阅滚动测试').id)
  const chapters = ['甲章', '乙章'].map((title) => ({
    title,
    text: Array.from(
      { length: 450 },
      (_, i) => `${title}第 ${i + 1} 段：长街灯火摇曳，夜风拂过檐角铜铃，细碎的脚步声在青石板上回响。`,
    ).join('\n'),
  }))
  const [first] = book.import('第一卷', chapters, 'review-scroll-test')
  book.addAnnotation({
    chapter: first,
    draftHash: '',
    source: 'author',
    quote: '甲章第 1 段：长街灯火摇曳',
    startOffset: 0,
    endOffset: 13,
    issue: '测试批注底衬同步',
  })

  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.request.post(url + '/api/login', { data: { password: 'review-scroll-test' } })
  await page.goto(url + '/?book=' + book.id + '&view=manuscript')

  const editor = page.getByLabel('章节正文')
  const backdrop = page.locator('.manuscript-backdrop')
  const reviewPane = page.getByLabel('章节正文划词审阅区')
  const reviewToggle = page.locator('.v2-review-toggle')
  const exitReviewBtn = page.getByRole('button', { name: '返回编辑', exact: true })

  // --- Desktop checks ---
  await backdrop.locator('mark').first().waitFor()
  const editorPos1 = await editor.evaluate((el) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.42)
    return el.scrollTop
  })
  assert.ok(editorPos1 > 400, `Expected desktop editorPos1 > 400, got ${editorPos1}`)

  // Enter review mode via topbar toggle -> preserves scrollTop
  await reviewToggle.click()
  await reviewPane.waitFor()
  await waitFrames(page)
  const reviewPos1 = await reviewPane.evaluate((el) => el.scrollTop)
  assert.ok(
    Math.abs(reviewPos1 - editorPos1) <= 2,
    `Desktop enter review mode scroll mismatch: review=${reviewPos1}, editor=${editorPos1}`,
  )

  // Scroll inside review mode -> exit via banner "返回编辑" -> preserves scrollTop on editor & backdrop
  const reviewPos2 = await reviewPane.evaluate((el) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.68)
    return el.scrollTop
  })
  assert.ok(Math.abs(reviewPos2 - reviewPos1) > 400)

  await exitReviewBtn.click()
  await editor.waitFor()
  await waitFrames(page)
  const editorPos2 = await editor.evaluate((el) => el.scrollTop)
  const backdropPos2 = await backdrop.evaluate((el) => el.scrollTop)
  assert.ok(
    Math.abs(editorPos2 - reviewPos2) <= 2,
    `Desktop exit review mode scroll mismatch: editor=${editorPos2}, review=${reviewPos2}`,
  )
  assert.ok(
    Math.abs(backdropPos2 - editorPos2) <= 2,
    `Desktop backdrop scroll mismatch after exit: backdrop=${backdropPos2}, editor=${editorPos2}`,
  )

  // Toggle enter + exit via topbar button -> preserves scrollTop
  const editorPos3 = await editor.evaluate((el) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.25)
    return el.scrollTop
  })
  await reviewToggle.click()
  await reviewPane.waitFor()
  await waitFrames(page)
  assert.ok(Math.abs((await reviewPane.evaluate((el) => el.scrollTop)) - editorPos3) <= 2)

  await reviewToggle.click()
  await editor.waitFor()
  await waitFrames(page)
  assert.ok(Math.abs((await editor.evaluate((el) => el.scrollTop)) - editorPos3) <= 2)
  assert.ok(Math.abs((await backdrop.evaluate((el) => el.scrollTop)) - editorPos3) <= 2)

  // Bottom clamping check: scroll to very bottom in review mode -> exit stays at editor bottom
  await reviewToggle.click()
  await reviewPane.waitFor()
  await waitFrames(page)
  await reviewPane.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await exitReviewBtn.click()
  await editor.waitFor()
  await waitFrames(page)
  const bottomState = await editor.evaluate((el) => ({
    scrollTop: el.scrollTop,
    maxScroll: el.scrollHeight - el.clientHeight,
  }))
  assert.ok(
    Math.abs(bottomState.scrollTop - bottomState.maxScroll) <= 2,
    `Expected editor at bottom after exiting review mode at bottom: ${JSON.stringify(bottomState)}`,
  )

  // Switching to another chapter while in review mode still resets scrollTop to 0
  await reviewToggle.click()
  await reviewPane.waitFor()
  await waitFrames(page)
  assert.ok((await reviewPane.evaluate((el) => el.scrollTop)) > 400)
  await page.getByRole('button', { name: '下一章', exact: true }).click()
  await page.getByRole('heading', { name: '乙章', exact: true }).waitFor()
  await reviewPane.waitFor()
  await waitFrames(page)
  assert.equal(await reviewPane.evaluate((el) => el.scrollTop), 0)

  // --- Mobile checks ---
  await page.locator('.app-nav .chapter').filter({ hasText: '甲章' }).click()
  await page.getByRole('heading', { name: '甲章', exact: true }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await page.getByRole('heading', { name: '甲章', exact: true }).waitFor()
  await editor.waitFor()
  await backdrop.locator('mark').first().waitFor()

  const mobileEditorPos1 = await editor.evaluate((el) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.35)
    return el.scrollTop
  })
  assert.ok(mobileEditorPos1 > 400)

  await reviewToggle.click()
  await reviewPane.waitFor()
  await waitFrames(page)
  const mobileReviewPos1 = await reviewPane.evaluate((el) => el.scrollTop)
  assert.ok(
    Math.abs(mobileReviewPos1 - mobileEditorPos1) <= 2,
    `Mobile enter review mode scroll mismatch: review=${mobileReviewPos1}, editor=${mobileEditorPos1}`,
  )

  const mobileReviewPos2 = await reviewPane.evaluate((el) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.62)
    return el.scrollTop
  })
  await exitReviewBtn.click()
  await editor.waitFor()
  await waitFrames(page)
  const mobileEditorPos2 = await editor.evaluate((el) => el.scrollTop)
  const mobileBackdropPos2 = await backdrop.evaluate((el) => el.scrollTop)
  assert.ok(
    Math.abs(mobileEditorPos2 - mobileReviewPos2) <= 2,
    `Mobile exit review mode scroll mismatch: editor=${mobileEditorPos2}, review=${mobileReviewPos2}`,
  )
  assert.ok(
    Math.abs(mobileBackdropPos2 - mobileEditorPos2) <= 2,
    `Mobile backdrop scroll mismatch after exit: backdrop=${mobileBackdropPos2}, editor=${mobileEditorPos2}`,
  )

  console.log('Review-select scroll preservation passed on desktop and mobile.')
} finally {
  await browser?.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
}
