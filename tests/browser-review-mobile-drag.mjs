import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-review-mobile-drag-'))
const { app, library } = await buildApp(root, 'review-mobile-drag-test')
let browser

async function waitFrames(page, count = 4) {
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

async function touchPoint(cdp, type, x, y, id = 1) {
  const touchPoints =
    type === 'touchEnd' || type === 'touchCancel'
      ? []
      : [{ x: Math.round(x), y: Math.round(y), id, radiusX: 12, radiusY: 12, force: 1 }]
  await cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints,
  })
}

async function touchDrag(cdp, page, points, stepDelayMs = 16) {
  assert.ok(points.length >= 2, 'touchDrag needs at least 2 points')
  await touchPoint(cdp, 'touchStart', points[0][0], points[0][1])
  for (let i = 1; i < points.length; i++) {
    await page.waitForTimeout(stepDelayMs)
    await touchPoint(cdp, 'touchMove', points[i][0], points[i][1])
  }
  await page.waitForTimeout(stepDelayMs)
  await touchPoint(cdp, 'touchEnd', points[points.length - 1][0], points[points.length - 1][1])
  await waitFrames(page, 4)
}

function interpolate(x0, y0, x1, y1, steps = 10) {
  const out = []
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    out.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t])
  }
  return out
}

async function getSelectedText(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.review-select-content .review-sel-mark'))
      .map((el) => el.textContent ?? '')
      .join(''),
  )
}

async function getHandleBox(page, which) {
  return page.locator(`.review-sel-handle-${which}`).boundingBox()
}

try {
  const book = library.get(library.create('移动端划词测试').id)
  const paragraphs = Array.from(
    { length: 80 },
    (_, i) =>
      `第${i + 1}段：秋风吹过长街，灯影在青石板上摇晃不止。少年停下脚步，抬眼望向高耸的城楼与渐暗的天色。`,
  )
  book.import('第一卷', [{ title: '第一章', text: paragraphs.join('\n') }], 'review-mobile-drag-test')

  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  })
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)

  await page.request.post(url + '/api/login', { data: { password: 'review-mobile-drag-test' } })
  await page.goto(url + '/?book=' + book.id + '&view=manuscript')

  const reviewToggle = page.locator('.v2-review-toggle')
  const reviewPane = page.getByLabel('章节正文划词审阅区')
  const toolbar = page.locator('.selection-toolbar')

  await reviewToggle.click()
  await reviewPane.waitFor()
  await waitFrames(page, 4)

  // Scroll down a bit so scrollTop is non-zero (so any accidental upward or downward scroll is measurable)
  await reviewPane.evaluate((el) => {
    el.scrollTop = 260
  })
  await waitFrames(page, 3)

  const paneBox = await reviewPane.boundingBox()
  assert.ok(paneBox && paneBox.width > 300 && paneBox.height > 400)

  // --- Test 1: Tap selects a sentence and shows handles + toolbar ---
  const tapX = paneBox.x + 120
  const tapY = paneBox.y + 160
  await touchPoint(cdp, 'touchStart', tapX, tapY)
  await page.waitForTimeout(40)
  await touchPoint(cdp, 'touchEnd', tapX, tapY)
  await waitFrames(page, 5)

  const tappedText = await getSelectedText(page)
  assert.ok(tappedText.length >= 10, `Expected sentence selection on tap, got "${tappedText}"`)
  await toolbar.waitFor({ state: 'visible' })
  const startBox1 = await getHandleBox(page, 'start')
  const endBox1 = await getHandleBox(page, 'end')
  assert.ok(startBox1 && endBox1, 'Expected both selection handles visible after tap')

  // --- Test 2: Drag end handle via proximity grab near pin across multiple lines with ZERO accidental scroll ---
  const scrollBeforeHandleDrag = await reviewPane.evaluate((el) => el.scrollTop)
  // Aim 12px below end handle bottom (right on/around the enlarged bottom pin)
  const grabX = endBox1.x + endBox1.width / 2 + 8
  const grabY = endBox1.y + endBox1.height + 14
  await touchDrag(cdp, page, interpolate(grabX, grabY, grabX - 40, grabY + 95, 14), 16)

  const scrollAfterHandleDrag = await reviewPane.evaluate((el) => el.scrollTop)
  const extendedText = await getSelectedText(page)
  assert.equal(
    scrollAfterHandleDrag,
    scrollBeforeHandleDrag,
    `Handle drag accidentally scrolled pane: before=${scrollBeforeHandleDrag}, after=${scrollAfterHandleDrag}`,
  )
  assert.ok(
    extendedText.length > tappedText.length + 12,
    `Expected handle drag to extend selection across lines: before=${tappedText.length}, after=${extendedText.length}`,
  )
  assert.ok(extendedText.includes('\n'), `Expected selection to cross paragraph break, got "${extendedText}"`)
  await toolbar.waitFor({ state: 'visible' })

  // --- Test 3: Drag end handle UP past start handle (handle crossover) without losing drag or scrolling ---
  const endBox2 = await getHandleBox(page, 'end')
  const startBox2 = await getHandleBox(page, 'start')
  assert.ok(endBox2 && startBox2)
  const scrollBeforeCrossover = await reviewPane.evaluate((el) => el.scrollTop)
  const crossStartX = endBox2.x + endBox2.width / 2
  const crossStartY = endBox2.y + endBox2.height + 10
  const crossTargetX = startBox2.x + startBox2.width / 2
  const crossTargetY = Math.max(paneBox.y + 70, startBox2.y - 45)
  await touchDrag(cdp, page, interpolate(crossStartX, crossStartY, crossTargetX, crossTargetY, 16), 16)

  const scrollAfterCrossover = await reviewPane.evaluate((el) => el.scrollTop)
  const crossedText = await getSelectedText(page)
  assert.equal(
    scrollAfterCrossover,
    scrollBeforeCrossover,
    `Handle crossover accidentally scrolled pane: before=${scrollBeforeCrossover}, after=${scrollAfterCrossover}`,
  )
  assert.ok(crossedText.length >= 5, `Expected non-empty selection after handle crossover, got "${crossedText}"`)
  assert.notEqual(crossedText, extendedText, 'Expected selection to update after handle crossover')
  assert.equal(
    await reviewPane.evaluate((el) => el.classList.contains('is-dragging')),
    false,
    'is-dragging class should clear after handle crossover drag ends',
  )

  // Clear selection via banner button
  await page.locator('.review-select-banner').getByRole('button', { name: '清除选区', exact: true }).click()
  await waitFrames(page, 3)
  assert.equal(await getSelectedText(page), '')

  // --- Test 4: Direct horizontal swipe-to-select ("横划选词") + continue downward without scrolling ---
  const scrollBeforeHSwipe = await reviewPane.evaluate((el) => el.scrollTop)
  const hStartX = paneBox.x + 70
  const hStartY = paneBox.y + 190
  const hPath = [
    ...interpolate(hStartX, hStartY, hStartX + 140, hStartY + 4, 8),
    ...interpolate(hStartX + 140, hStartY + 4, hStartX + 120, hStartY + 75, 8).slice(1),
  ]
  await touchDrag(cdp, page, hPath, 16)

  const scrollAfterHSwipe = await reviewPane.evaluate((el) => el.scrollTop)
  const hSwipeText = await getSelectedText(page)
  assert.equal(
    scrollAfterHSwipe,
    scrollBeforeHSwipe,
    `Horizontal swipe-select accidentally scrolled pane: before=${scrollBeforeHSwipe}, after=${scrollAfterHSwipe}`,
  )
  assert.ok(
    hSwipeText.length >= 10,
    `Expected direct horizontal swipe to select words across lines, got "${hSwipeText}"`,
  )
  await toolbar.waitFor({ state: 'visible' })

  await page.locator('.review-select-banner').getByRole('button', { name: '清除选区', exact: true }).click()
  await waitFrames(page, 3)

  // --- Test 5: Long-press with slight finger micro-jitter (2px) then drag straight down without scrolling ---
  const scrollBeforeLongPress = await reviewPane.evaluate((el) => el.scrollTop)
  const lpX = paneBox.x + 110
  const lpY = paneBox.y + 180
  await touchPoint(cdp, 'touchStart', lpX, lpY)
  await page.waitForTimeout(80)
  // Simulate natural 2px thumb jitter during long-press hold
  await touchPoint(cdp, 'touchMove', lpX + 1, lpY + 2)
  await page.waitForTimeout(210) // > 240ms total hold
  for (const [x, y] of interpolate(lpX + 1, lpY + 2, lpX + 35, lpY + 95, 10).slice(1)) {
    await touchPoint(cdp, 'touchMove', x, y)
    await page.waitForTimeout(16)
  }
  await touchPoint(cdp, 'touchEnd', lpX + 35, lpY + 95)
  await waitFrames(page, 5)

  const scrollAfterLongPress = await reviewPane.evaluate((el) => el.scrollTop)
  const lpText = await getSelectedText(page)
  assert.equal(
    scrollAfterLongPress,
    scrollBeforeLongPress,
    `Long-press drag accidentally scrolled pane: before=${scrollBeforeLongPress}, after=${scrollAfterLongPress}`,
  )
  assert.ok(
    lpText.length >= 12,
    `Expected long-press drag to select text smoothly, got "${lpText}"`,
  )

  // --- Test 6: Edge auto-scroll when dragging end handle to the bottom edge ---
  const endBoxEdge = await getHandleBox(page, 'end')
  assert.ok(endBoxEdge)
  const scrollBeforeAuto = await reviewPane.evaluate((el) => el.scrollTop)
  const autoStartX = endBoxEdge.x + endBoxEdge.width / 2
  const autoStartY = endBoxEdge.y + endBoxEdge.height + 10
  const nearBottomY = paneBox.y + paneBox.height - 12
  await touchPoint(cdp, 'touchStart', autoStartX, autoStartY)
  for (const [x, y] of interpolate(autoStartX, autoStartY, autoStartX, nearBottomY, 8).slice(1)) {
    await touchPoint(cdp, 'touchMove', x, y)
    await page.waitForTimeout(16)
  }
  // Hold near bottom edge for 320ms so smooth edge auto-scroll advances scrollTop
  await page.waitForTimeout(320)
  await touchPoint(cdp, 'touchEnd', autoStartX, nearBottomY)
  await waitFrames(page, 4)

  const scrollAfterAuto = await reviewPane.evaluate((el) => el.scrollTop)
  const autoText = await getSelectedText(page)
  assert.ok(
    scrollAfterAuto > scrollBeforeAuto + 20,
    `Expected edge auto-scroll to advance scrollTop: before=${scrollBeforeAuto}, after=${scrollAfterAuto}`,
  )
  assert.ok(
    autoText.length > lpText.length,
    `Expected edge auto-scroll to expand selection: before=${lpText.length}, after=${autoText.length}`,
  )

  await page.locator('.review-select-banner').getByRole('button', { name: '清除选区', exact: true }).click()
  await waitFrames(page, 3)

  // --- Test 7: Vertical swipe scrolls the pane smoothly without creating a false selection ---
  const scrollBeforeVSwipe = await reviewPane.evaluate((el) => el.scrollTop)
  const vX = paneBox.x + 190
  const vStartY = paneBox.y + 420
  await touchDrag(cdp, page, interpolate(vX, vStartY, vX - 8, vStartY - 220, 12), 14)
  await page.waitForTimeout(120)

  const scrollAfterVSwipe = await reviewPane.evaluate((el) => el.scrollTop)
  const vSwipeText = await getSelectedText(page)
  assert.ok(
    scrollAfterVSwipe > scrollBeforeVSwipe + 60,
    `Expected vertical swipe to scroll pane: before=${scrollBeforeVSwipe}, after=${scrollAfterVSwipe}`,
  )
  assert.equal(vSwipeText, '', `Vertical swipe should not accidentally create selection, got "${vSwipeText}"`)

  // --- Test 8: Desktop mouse drag selection & handle fine-tuning still work cleanly ---
  const desktopPage = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await desktopPage.request.post(url + '/api/login', { data: { password: 'review-mobile-drag-test' } })
  await desktopPage.goto(url + '/?book=' + book.id + '&view=manuscript')
  await desktopPage.locator('.v2-review-toggle').click()
  const desktopPane = desktopPage.getByLabel('章节正文划词审阅区')
  await desktopPane.waitFor()
  await waitFrames(desktopPage, 4)

  const dBox = await desktopPane.boundingBox()
  assert.ok(dBox)
  await desktopPage.mouse.move(dBox.x + 80, dBox.y + 80)
  await desktopPage.mouse.down()
  await desktopPage.mouse.move(dBox.x + 260, dBox.y + 115, { steps: 10 })
  await desktopPage.mouse.up()
  await waitFrames(desktopPage, 4)

  const desktopSelected = await getSelectedText(desktopPage)
  assert.ok(
    desktopSelected.length >= 10,
    `Expected desktop mouse drag selection >= 10 chars, got "${desktopSelected}"`,
  )
  await desktopPage.locator('.selection-toolbar').waitFor({ state: 'visible' })
  await desktopPage.close()

  console.log('Mobile review-select touch drag & anti-scroll-leak checks passed.')
} finally {
  await browser?.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
}
