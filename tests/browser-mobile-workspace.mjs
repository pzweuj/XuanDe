import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-mobile-workspace-'))
const { app, library, scheduler } = await buildApp(root, 'mobile-workspace-test')
let browser
let held = null
let runningGraph = null

function parseRgba(value) {
  const m = String(value || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
  if (!m) return null
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4]),
  }
}

function assertVioletLike(label, style) {
  const color = parseRgba(style.color)
  const bg = parseRgba(style.backgroundColor)
  const border = parseRgba(style.borderTopColor)
  assert.ok(color && bg && border, `${label}: invalid colors ${JSON.stringify(style)}`)
  assert.ok(bg.a > 0.08, `${label}: background should be visibly tinted: ${style.backgroundColor}`)
  assert.ok(
    border.b > border.g && border.b > border.r * 0.9,
    `${label}: border should lean violet: ${style.borderTopColor}`,
  )
  assert.ok(
    color.b > color.g,
    `${label}: text color should lean violet: ${style.color}`,
  )
}

try {
  const book = library.get(library.create('神雕Ver测试作品').id)
  const paragraphs = Array.from(
    { length: 60 },
    (_, i) =>
      `第${i + 1}段：日头翻过东面锯齿般的山脊，雪光骤然亮得扎眼。踩在昨夜新积的厚雪上，脚底先陷后实，咯吱作响。`,
  )
  const baseText = paragraphs.join('\n\n')
  const [ch1] = book.import(
    '卷一 蓉影初入局',
    [
      { title: '第10章 荒坡护命', text: baseText },
      { title: '第11章 古道雪踪', text: '风雪更紧了。' },
    ],
    'mobile-workspace-test',
  )
  const finalized = book.finalize(ch1, baseText, '')
  book.setChapterTargetWords(ch1, 12000)
  const draftState = book.draft(book.chapter(ch1))
  book.saveDraft(
    ch1,
    baseText + '\n\n黄蓉把枣红马的皮缰在左腕多绕半圈，右手垂在月白素缎夹披下轻轻屈伸。',
    finalized.revision ?? draftState.base,
    draftState.version,
  )
  book.addAnnotation({
    chapter: ch1,
    draftHash: '',
    source: 'editor',
    quote: '日头翻过东面锯齿般的山脊',
    startOffset: paragraphs[0].indexOf('日头翻过东面锯齿般的山脊'),
    endOffset: paragraphs[0].indexOf('日头翻过东面锯齿般的山脊') + '日头翻过东面锯齿般的山脊'.length,
    issue: '建议压缩开篇景物描写，尽快切入冲突。',
  })

  held = Promise.withResolvers()
  runningGraph = scheduler.startGraph(book, {
    kind: 'revise_chapter',
    chapter: ch1,
    nodes: [
      {
        nodeKey: 'revise',
        role: 'writer',
        label: '执笔统筹修订',
        run: async (ctx) => {
          ctx.setActivity('执笔正在统筹落实全部有效批注并保持未质疑情节完整…')
          ctx.setLiveState?.({ phase: 'thinking', thinkingChars: 630, stepLabel: '思考中' })
          await held.promise
        },
      },
    ],
  })

  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'chrome' })
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  await page.request.post(url + '/api/login', { data: { password: 'mobile-workspace-test' } })
  await page.addInitScript(() => {
    localStorage.setItem('xuande.colorTheme', 'dark')
    localStorage.setItem('xuande.theme', 'night')
  })
  await page.goto(url + '/?book=' + book.id + '&view=manuscript')
  await page.getByRole('heading', { name: '第10章 荒坡护命', exact: true }).waitFor()
  await page.locator('.v2-rail-toggle.has-annotations').waitFor()
  await page.locator('.wf-trace-card.wf-inline-slim').waitFor()

  // 1. Busy state heights at 390x844 (running workflow + finalized edits + annotations + night theme)
  const busyMetrics = await page.evaluate(() => {
    const h = (sel) => document.querySelector(sel)?.getBoundingClientRect().height ?? 0
    return {
      topbar: h('.topbar'),
      editorTools: h('.editor-tools'),
      inlineWf: h('.v2-inline-wf-bar'),
      paperHead: h('.paper-head'),
      finalizedBar: h('.finalized-revise-bar'),
      manuscript: h('.manuscript'),
      statusbar: h('.statusbar'),
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
      mobileTabsCount: document.querySelectorAll('.mobile-tabs').length,
      primaryText: document.querySelector('.editor-tools-actions button.primary')?.textContent?.trim(),
    }
  })
  assert.equal(busyMetrics.mobileTabsCount, 0, 'mobile-tabs must be removed')
  assert.ok(busyMetrics.pageOverflow <= 1, `horizontal overflow: ${busyMetrics.pageOverflow}`)
  assert.ok(busyMetrics.inlineWf > 0 && busyMetrics.inlineWf <= 44, `inlineWf too tall: ${busyMetrics.inlineWf}`)
  assert.ok(busyMetrics.paperHead > 0 && busyMetrics.paperHead <= 40, `paperHead too tall: ${busyMetrics.paperHead}`)
  assert.ok(
    busyMetrics.finalizedBar > 0 && busyMetrics.finalizedBar <= 44,
    `finalizedBar too tall: ${busyMetrics.finalizedBar}`,
  )
  assert.ok(busyMetrics.statusbar > 0 && busyMetrics.statusbar <= 46, `statusbar too tall: ${busyMetrics.statusbar}`)
  assert.ok(busyMetrics.manuscript >= 420, `manuscript height too small: ${busyMetrics.manuscript} (${JSON.stringify(busyMetrics)})`)
  assert.equal(busyMetrics.primaryText, '更新定稿', 'primary button should sync with finalized edit state')

  if (process.env.CAPTURE_DIR) {
    mkdirSync(process.env.CAPTURE_DIR, { recursive: true })
    await page.screenshot({ path: join(process.env.CAPTURE_DIR, 'mobile-busy-night-390.png') })
  }

  // 2. Violet annotation button highlight across night, paper, and sepia themes
  const readAnnStyle = async () => {
    await page.waitForTimeout(260)
    return page.evaluate(() => {
      const btn = document.querySelector('.v2-rail-toggle')
      const normal = document.querySelector('.editor-tools-actions button:not(.primary):not(.v2-rail-toggle)')
      const cs = getComputedStyle(btn)
      const ncs = getComputedStyle(normal)
      return {
        hasClass: btn.classList.contains('has-annotations'),
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        borderTopColor: cs.borderTopColor,
        normalBg: ncs.backgroundColor,
        normalColor: ncs.color,
      }
    })
  }

  const nightAnn = await readAnnStyle()
  assert.equal(nightAnn.hasClass, true)
  assertVioletLike('night has-annotations', nightAnn)
  assert.notEqual(nightAnn.backgroundColor, nightAnn.normalBg)

  await page.getByRole('button', { name: '更多写作选项' }).click()
  await page.getByRole('button', { name: '纸面与字号排版' }).click()
  await page.getByRole('button', { name: '宣纸', exact: true }).click()
  const paperAnn = await readAnnStyle()
  assertVioletLike('paper has-annotations', paperAnn)
  assert.notEqual(paperAnn.backgroundColor, paperAnn.normalBg)

  await page.getByRole('button', { name: '松烟', exact: true }).click()
  const sepiaAnn = await readAnnStyle()
  assertVioletLike('sepia has-annotations', sepiaAnn)
  assert.notEqual(sepiaAnn.backgroundColor, sepiaAnn.normalBg)

  await page.getByRole('button', { name: '夜灯', exact: true }).click()
  await page.getByRole('button', { name: '更多写作选项' }).click()
  await page.getByRole('button', { name: '纸面与字号排版' }).click()

  // 3. Single-row, zero-overflow, zero-clipping matrix across widths
  for (const width of [320, 350, 360, 375, 390, 393, 430, 431, 520, 521, 768]) {
    await page.setViewportSize({ width, height: 844 })
    await page.waitForTimeout(40)
    const report = await page.evaluate(() => {
      const checkRow = (containerSel, itemSel, expectedCount) => {
        const container = document.querySelector(containerSel)
        if (!container) return { missing: true }
        const bounds = container.getBoundingClientRect()
        const items = [...container.querySelectorAll(itemSel)].filter(
          (el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0,
        )
        const tops = new Set(items.map((el) => Math.round(el.getBoundingClientRect().top)))
        const clipped = items
          .filter((el) => {
            const r = el.getBoundingClientRect()
            return (
              r.left < Math.max(0, bounds.left) - 1.5 ||
              r.right > Math.min(innerWidth, bounds.right) + 1.5 ||
              el.scrollWidth > el.clientWidth + 1.5
            )
          })
          .map((el) => el.textContent?.trim() || el.tagName)
        return {
          count: items.length,
          expectedCount,
          rows: tops.size,
          overflow: container.scrollWidth - container.clientWidth,
          clipped,
        }
      }
      const modeSwitch = document.querySelector('.v2-mode-switch-prominent')
      const chiefBtn = document.querySelector('.v2-chief-drawer-toggle')
      const moreBtn = document.querySelector('.v2-more-btn')
      const row1Items = [modeSwitch, chiefBtn, moreBtn].filter(Boolean)
      const row1Centers = row1Items.map((el) => {
        const r = el.getBoundingClientRect()
        return Math.round(r.top + r.height / 2)
      })
      const row1Spread = row1Centers.length ? Math.max(...row1Centers) - Math.min(...row1Centers) : 999
      return {
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
        row1Spread,
        row1RightOverflow: moreBtn ? moreBtn.getBoundingClientRect().right - innerWidth : 999,
        toolsActions: checkRow('.editor-tools-actions', 'button', 5),
        finalizedActions: checkRow('.finalized-revise-actions', 'button', 3),
        statusbarHeight: document.querySelector('.statusbar')?.getBoundingClientRect().height ?? 0,
        finalizedBarHeight: document.querySelector('.finalized-revise-bar')?.getBoundingClientRect().height ?? 0,
      }
    })
    assert.ok(report.pageOverflow <= 1, `width ${width} pageOverflow: ${JSON.stringify(report)}`)
    assert.ok(report.row1Spread <= 4, `width ${width} row1 misaligned: ${JSON.stringify(report)}`)
    assert.ok(report.row1RightOverflow <= 1, `width ${width} row1 clipped right: ${JSON.stringify(report)}`)
    assert.deepEqual(
      report.toolsActions,
      { count: 5, expectedCount: 5, rows: 1, overflow: 0, clipped: [] },
      `width ${width} toolsActions`,
    )
    assert.deepEqual(
      report.finalizedActions,
      { count: 3, expectedCount: 3, rows: 1, overflow: 0, clipped: [] },
      `width ${width} finalizedActions`,
    )
    assert.ok(report.finalizedBarHeight <= 44, `width ${width} finalizedBarHeight: ${report.finalizedBarHeight}`)
    assert.ok(report.statusbarHeight <= 46, `width ${width} statusbarHeight: ${report.statusbarHeight}`)
  }

  // 4. Mobile Chief drawer open + close back to prose + 目录 drawer open
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.v2-chief-drawer-toggle').click()
  await page.getByRole('heading', { name: '主编指挥台', exact: true }).waitFor()
  const closeChiefBtn = page.getByRole('button', { name: '收起主编指挥台' })
  assert.equal(await closeChiefBtn.isVisible(), true)
  await closeChiefBtn.click()
  await page.getByLabel('章节正文').waitFor()
  await page.getByRole('button', { name: '目录', exact: true }).click()
  await page.locator('.studio.nav-open').waitFor()
  await page.locator('.mobile-nav-backdrop').click({ position: { x: 350, y: 400 } })
  await page.waitForFunction(() => !document.querySelector('.studio.nav-open'))

  // 5. Scroll auto-collapse on user wheel gesture & manual expand
  const editor = page.getByLabel('章节正文')
  const heightBeforeCollapse = await editor.evaluate((el) => el.getBoundingClientRect().height)
  const box = await editor.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, 260)
  await page.locator('.mobile-chrome-reveal-bar').waitFor()
  const heightCollapsed = await editor.evaluate((el) => el.getBoundingClientRect().height)
  assert.ok(
    heightCollapsed >= 600 && heightCollapsed > heightBeforeCollapse + 100,
    `expected expanded manuscript after auto-collapse: before=${heightBeforeCollapse}, after=${heightCollapsed}`,
  )
  await page.locator('.mcr-expand-btn').click()
  await page.locator('.editor-tools').waitFor()
  await page.waitForFunction(() => !document.querySelector('.mobile-chrome-reveal-bar'))

  // 6. Focus mode hides inline workflow bar and finalized revise bar
  await page.getByRole('button', { name: '专注写作' }).click()
  await page.locator('.mobile-focus-bar').waitFor()
  assert.equal(await page.locator('.v2-inline-wf-bar').isVisible(), false)
  assert.equal(await page.locator('.finalized-revise-bar').isVisible(), false)
  assert.equal(await page.locator('.mobile-focus-ann').isVisible(), true)
  await page.getByRole('button', { name: '退出沉浸写作' }).click()
  await page.locator('.editor-tools').waitFor()

  // 6b. Desktop alignment: inline workflow bar must stay flush with prose column and never cross right rail
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(120)
  const ensureRailVisible = async (wantVisible) => {
    const railEl = page.locator('.v2-annotation-rail')
    const isVis = await railEl.isVisible().catch(() => false)
    if (isVis !== wantVisible) {
      await page.locator('.v2-rail-toggle').click()
      await railEl.waitFor({ state: wantVisible ? 'visible' : 'hidden' })
    }
  }
  const assertWfAligned = async (label, expectRail) => {
    await page.waitForTimeout(80)
    const m = await page.evaluate(() => {
      const box = (sel) => {
        const el = document.querySelector(sel)
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width }
      }
      return {
        wf: box('.v2-inline-wf-bar'),
        head: box('.paper-head'),
        manuscript: box('.manuscript'),
        rail: box('.v2-ar-rail-host') ?? box('.v2-annotation-rail'),
      }
    })
    assert.ok(m.wf && m.head && m.manuscript, `${label}: missing elements ${JSON.stringify(m)}`)
    assert.ok(
      Math.abs(m.wf.left - m.head.left) <= 1.5,
      `${label}: wf.left(${m.wf.left}) != head.left(${m.head.left})`,
    )
    assert.ok(
      Math.abs(m.wf.right - m.head.right) <= 1.5,
      `${label}: wf.right(${m.wf.right}) != head.right(${m.head.right})`,
    )
    assert.ok(
      Math.abs(m.wf.left - m.manuscript.left) <= 1.5,
      `${label}: wf.left(${m.wf.left}) != manuscript.left(${m.manuscript.left})`,
    )
    assert.ok(
      Math.abs(m.wf.right - m.manuscript.right) <= 1.5,
      `${label}: wf.right(${m.wf.right}) != manuscript.right(${m.manuscript.right})`,
    )
    if (expectRail) {
      assert.ok(m.rail, `${label}: expected annotation rail visible`)
      assert.ok(
        m.wf.right <= m.rail.left + 1,
        `${label}: wf.right(${m.wf.right}) overlaps rail.left(${m.rail.left})`,
      )
    }
  }

  await ensureRailVisible(true)
  await assertWfAligned('desktop-1440-rail-open', true)
  if (process.env.CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.CAPTURE_DIR, 'desktop-wf-aligned-rail-open-1440.png') })
  }

  const sbDrawerBtn = page.getByRole('button', { name: '分镜速查' })
  await sbDrawerBtn.click()
  await page.locator('.v2-sb-quick-drawer').waitFor()
  await assertWfAligned('desktop-1440-sb-drawer-and-rail-open', true)
  await page.getByRole('button', { name: '关闭分镜速查' }).click()
  await page.locator('.v2-sb-quick-drawer').waitFor({ state: 'hidden' })

  await ensureRailVisible(false)
  await assertWfAligned('desktop-1440-rail-closed', false)
  if (process.env.CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.CAPTURE_DIR, 'desktop-wf-aligned-rail-closed-1440.png') })
  }

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(80)

  // 7. Resolving the last open annotation removes .has-annotations violet highlight
  await page.locator('.v2-rail-toggle').click()
  const rail = page.locator('.v2-annotation-rail')
  await rail.waitFor()
  await rail.getByRole('button', { name: /忽略/ }).first().click()
  const confirmIgnoreBtn = rail.getByRole('button', { name: /确认忽略/ })
  if (await confirmIgnoreBtn.isVisible().catch(() => false)) {
    await confirmIgnoreBtn.click()
  }
  await page.waitForFunction(() => !document.querySelector('.v2-rail-toggle')?.classList.contains('has-annotations'))
  // Close mobile annotation modal so .active blue clears back to normal button background
  await page.keyboard.press('Escape')
  await rail.waitFor({ state: 'hidden' })
  const clearedAnn = await readAnnStyle()
  assert.equal(clearedAnn.hasClass, false)
  assert.equal(clearedAnn.backgroundColor, clearedAnn.normalBg)

  // 8. Mobile reading mode enter/exit check at 390x844
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '阅读模式' }).click()
  await page.locator('.studio.reading-mode').waitFor()
  assert.equal(await page.locator('.v2-chief-drawer-toggle').isVisible(), false)
  assert.equal(await page.locator('.editor-tools').count(), 0)
  await page.getByRole('button', { name: '退出阅读模式' }).click()
  await page.locator('.editor-tools').waitFor()
  assert.equal(await page.locator('.v2-chief-drawer-toggle').isVisible(), true)

  console.log('Mobile workspace layout, violet annotation state, auto-collapse, focus, and reading mode tests passed.')
} finally {
  held?.resolve()
  await runningGraph?.done.catch(() => {})
  await browser?.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
}
