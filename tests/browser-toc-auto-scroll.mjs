import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-toc-auto-scroll-'))
const { app, library } = await buildApp(root, 'toc-scroll-test')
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

async function getTocVisibility(page, chapterId) {
  return page.evaluate((cid) => {
    const container = document.querySelector('.app-nav .book-contents')
    if (!container) return { ok: false, reason: 'no container' }
    const btn = Array.from(
      container.querySelectorAll('button.chapter[data-chapter-id]'),
    ).find((el) => el.dataset.chapterId === cid)
    if (!btn) return { ok: false, reason: 'no button' }
    const cRect = container.getBoundingClientRect()
    const bRect = btn.getBoundingClientRect()
    const visible =
      cRect.height > 0 &&
      bRect.height > 0 &&
      bRect.top >= cRect.top - 1 &&
      bRect.bottom <= cRect.bottom + 1
    return {
      ok: visible,
      scrollTop: container.scrollTop,
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
      btnTopOffset: Math.round(bRect.top - cRect.top),
      btnBottomOffset: Math.round(bRect.bottom - cRect.top),
    }
  }, chapterId)
}

try {
  const book = library.get(library.create('长篇目录定位测试').id)
  const chapterSeeds = Array.from({ length: 80 }, (_, idx) => ({
    title: `第${idx + 1}章 风起云涌`,
    text: `这是第 ${idx + 1} 章的正文内容。`,
  }))
  const chapterIds = book.import('第一卷', chapterSeeds, 'toc-scroll-seed')
  const ch1 = chapterIds[0]
  const ch50 = chapterIds[49]
  const ch60 = chapterIds[59]
  const ch70 = chapterIds[69]

  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await ctx.newPage()
  await page.request.post(url + '/api/login', { data: { password: 'toc-scroll-test' } })

  // Set server active chapter to ch60
  const setRes = await page.request.put(`${url}/api/books/${book.bookId}/active-chapter`, {
    data: { chapterId: ch60 },
  })
  assert.equal(setRes.status(), 200)

  // 1. Desktop initial page open (manuscript view) -> TOC auto-scrolls to ch60
  await page.goto(`${url}/?book=${book.bookId}&view=manuscript`)
  await page.getByRole('heading', { name: '第60章 风起云涌', exact: true }).waitFor()
  await waitFrames(page, 4)
  const vis1 = await getTocVisibility(page, ch60)
  assert.ok(vis1.ok && vis1.scrollTop > 0, `Desktop manuscript open failed: ${JSON.stringify(vis1)}`)

  // Manual scroll to top should NOT be overridden when toggling 文学资产 or clicking a visible chapter
  await page.evaluate(() => {
    const container = document.querySelector('.app-nav .book-contents')
    if (container) container.scrollTop = 0
  })
  await page.locator('.v2-assets-desktop-toggle').click()
  await waitFrames(page, 3)
  assert.equal(
    await page.evaluate(() => document.querySelector('.app-nav .book-contents')?.scrollTop),
    0,
    'Toggling assets section should not override manual TOC scroll',
  )
  await page.locator(`.app-nav .chapter[data-chapter-id="${ch1}"]`).click()
  await page.getByRole('heading', { name: '第1章 风起云涌', exact: true }).waitFor()
  await waitFrames(page, 3)
  assert.equal(
    await page.evaluate(() => document.querySelector('.app-nav .book-contents')?.scrollTop),
    0,
    'Clicking visible chapter in TOC should not jump TOC scroll',
  )

  // Restore server active chapter back to ch60 for next checks
  await page.request.put(`${url}/api/books/${book.bookId}/active-chapter`, {
    data: { chapterId: ch60 },
  })

  // 2. Desktop initial page open on '/' (Book Overview) -> TOC auto-scrolls to active chapter ch60
  await page.goto(`${url}/`)
  await page.getByRole('region', { name: '作品总览' }).waitFor()
  await waitFrames(page, 4)
  const vis2 = await getTocVisibility(page, ch60)
  assert.ok(vis2.ok && vis2.scrollTop > 0, `Desktop overview open failed: ${JSON.stringify(vis2)}`)

  // 3. Desktop initial page open with sidebar collapsed -> first expand auto-scrolls to ch60
  await page.evaluate(() => localStorage.setItem('xuande.desktopNavCollapsed', '1'))
  await page.goto(`${url}/?book=${book.bookId}&view=manuscript`)
  await page.getByRole('heading', { name: '第60章 风起云涌', exact: true }).waitFor()
  await waitFrames(page, 3)
  await page.getByRole('button', { name: '展开左侧边栏', exact: true }).click()
  await waitFrames(page, 4)
  const vis3 = await getTocVisibility(page, ch60)
  assert.ok(vis3.ok && vis3.scrollTop > 0, `Desktop first sidebar expand failed: ${JSON.stringify(vis3)}`)

  // Collapse again, switch to next chapter (ch61) via button, expand again -> locates ch61
  await page.getByRole('button', { name: '收起左侧边栏', exact: true }).click()
  await page.getByRole('button', { name: '下一章', exact: true }).click()
  await page.getByRole('heading', { name: '第61章 风起云涌', exact: true }).waitFor()
  await page.getByRole('button', { name: '展开左侧边栏', exact: true }).click()
  await waitFrames(page, 4)
  const vis3b = await getTocVisibility(page, chapterIds[60])
  assert.ok(vis3b.ok && vis3b.scrollTop > 0, `Desktop re-expand after chapter advance failed: ${JSON.stringify(vis3b)}`)

  // 4. Desktop explicit ?chapter=ch70 override on initial open -> TOC locates ch70
  await page.evaluate(() => localStorage.setItem('xuande.desktopNavCollapsed', '0'))
  await page.goto(`${url}/?book=${book.bookId}&view=manuscript&chapter=${ch70}`)
  await page.getByRole('heading', { name: '第70章 风起云涌', exact: true }).waitFor()
  await waitFrames(page, 4)
  const vis4 = await getTocVisibility(page, ch70)
  assert.ok(vis4.ok && vis4.scrollTop > 0, `Desktop explicit chapter open failed: ${JSON.stringify(vis4)}`)

  // 5. Mobile initial open -> first open of 目录 drawer locates ch70
  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const mobilePage = await mobileCtx.newPage()
  await mobilePage.request.post(url + '/api/login', { data: { password: 'toc-scroll-test' } })
  await mobilePage.goto(`${url}/?book=${book.bookId}&view=manuscript`)
  await mobilePage.getByRole('heading', { name: '第70章 风起云涌', exact: true }).waitFor()
  await waitFrames(mobilePage, 3)

  await mobilePage.getByRole('button', { name: '目录', exact: true }).click()
  await waitFrames(mobilePage, 4)
  const vis5 = await getTocVisibility(mobilePage, ch70)
  assert.ok(vis5.ok && vis5.scrollTop > 0, `Mobile first TOC drawer open failed: ${JSON.stringify(vis5)}`)
  const mobileLayerCheck = await mobilePage.evaluate(() => {
    const nav = document.querySelector('.app-nav')
    const backdrop = document.querySelector('.mobile-nav-backdrop')
    const tools = document.querySelector('.editor-tools-host')
    if (!nav || !backdrop || !tools) return { ok: false, reason: 'missing elements' }
    const navRect = nav.getBoundingClientRect()
    const toolsRect = tools.getBoundingClientRect()
    const y = Math.round((toolsRect.top + toolsRect.bottom) / 2)
    const navHit = document.elementFromPoint(Math.round(navRect.left + 20), y)
    const backdropX = Math.round(Math.min(window.innerWidth - 10, navRect.right + 20))
    const backdropHit = document.elementFromPoint(backdropX, y)
    return {
      ok: Boolean(navHit && nav.contains(navHit) && backdropHit === backdrop),
      navHitTag: navHit?.tagName,
      navHitClass: String(navHit?.className ?? ''),
      backdropHitClass: String(backdropHit?.className ?? ''),
    }
  })
  assert.ok(
    mobileLayerCheck.ok,
    `Mobile TOC drawer/backdrop should stack above writing toolbar: ${JSON.stringify(mobileLayerCheck)}`,
  )

  // Mobile switch to ch50, close drawer, open via hamburger button -> locates ch50
  await mobilePage.goto(`${url}/?book=${book.bookId}&view=manuscript&chapter=${ch50}`)
  await mobilePage.getByRole('heading', { name: '第50章 风起云涌', exact: true }).waitFor()
  await waitFrames(mobilePage, 3)
  await mobilePage.getByRole('button', { name: '主导航', exact: true }).click()
  await waitFrames(mobilePage, 4)
  const vis5b = await getTocVisibility(mobilePage, ch50)
  assert.ok(vis5b.ok && vis5b.scrollTop > 0, `Mobile hamburger drawer open failed: ${JSON.stringify(vis5b)}`)

  // 6. Mobile initial open (drawer never opened) -> resize to desktop -> TOC locates ch50
  const resizeCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const resizePage = await resizeCtx.newPage()
  await resizePage.request.post(url + '/api/login', { data: { password: 'toc-scroll-test' } })
  await resizePage.goto(`${url}/?book=${book.bookId}&view=manuscript`)
  await resizePage.getByRole('heading', { name: '第50章 风起云涌', exact: true }).waitFor()
  await waitFrames(resizePage, 3)
  await resizePage.setViewportSize({ width: 1280, height: 800 })
  await waitFrames(resizePage, 4)
  const vis6 = await getTocVisibility(resizePage, ch50)
  assert.ok(vis6.ok && vis6.scrollTop > 0, `Mobile-to-desktop resize TOC locate failed: ${JSON.stringify(vis6)}`)

  await ctx.close()
  await mobileCtx.close()
  await resizeCtx.close()
  console.log('TOC auto-scroll passed on desktop, overview, collapsed expand, mobile drawer, and resize.')
} finally {
  await browser?.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
}
