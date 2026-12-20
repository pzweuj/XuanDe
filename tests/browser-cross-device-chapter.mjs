import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const root = mkdtempSync(join(tmpdir(), 'xuande-cross-device-'))
const { app, library } = await buildApp(root, 'cross-device-test')
let browser

try {
  const book1 = library.get(library.create('跨设备同步长篇').id)
  const [ch100, ch105, ch106] = book1.import(
    '第一卷',
    [
      { title: '第100章 风起', text: '桌面端原本停在这里。' },
      { title: '第105章 渡江', text: '手机端一路写到了这里。' },
      { title: '第106章 入城', text: '手机端又推进了一章。' },
    ],
    'cross-device-seed-1',
  )

  const book2 = library.get(library.create('另一部新作').id)
  const [b2c1, b2c2] = book2.import(
    '第一卷',
    [
      { title: '第一章 启程', text: '新作开篇。' },
      { title: '第二章 逢敌', text: '手机端切换到了新作第二章。' },
    ],
    'cross-device-seed-2',
  )

  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })

  // Two isolated contexts simulate Desktop Browser and Mobile PWA
  const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })

  const desktopPage = await desktopCtx.newPage()
  const mobilePage = await mobileCtx.newPage()

  await desktopPage.request.post(url + '/api/login', { data: { password: 'cross-device-test' } })
  await mobilePage.request.post(url + '/api/login', { data: { password: 'cross-device-test' } })

  // 1. Desktop edits chapter 100 -> Desktop localStorage holds ch100
  await desktopPage.goto(`${url}/?book=${book1.bookId}&view=manuscript`)
  await desktopPage.getByRole('heading', { name: '第100章 风起', exact: true }).waitFor()
  const desktopEditor = desktopPage.getByLabel('章节正文')
  const desktopSave = desktopPage.waitForResponse(
    (r) => r.url().includes(`/chapters/${ch100}/draft`) && r.request().method() === 'PUT' && r.ok(),
  )
  await desktopEditor.fill('桌面端原本停在这里。补充一句。')
  await desktopSave
  assert.equal(
    await desktopPage.evaluate((bid) => localStorage.getItem('xuande.chapter.' + bid), book1.bookId),
    ch100,
  )

  // 2. Mobile PWA opens app, switches to chapter 105 and edits it
  await mobilePage.goto(url + '/')
  const mobileOverview = mobilePage.getByRole('region', { name: '作品总览' })
  await mobileOverview.getByRole('button', { name: '继续写作' }).click()
  await mobilePage.getByRole('heading', { name: '第100章 风起', exact: true }).waitFor()

  await mobilePage.getByRole('button', { name: '目录', exact: true }).click()
  await mobilePage.locator('.app-nav .chapter').filter({ hasText: '第105章 渡江' }).click()
  await mobilePage.getByRole('heading', { name: '第105章 渡江', exact: true }).waitFor()
  const mobileEditor = mobilePage.getByLabel('章节正文')
  const mobileSave = mobilePage.waitForResponse(
    (r) => r.url().includes(`/chapters/${ch105}/draft`) && r.request().method() === 'PUT' && r.ok(),
  )
  await mobileEditor.fill('手机端一路写到了这里。继续推进情节。')
  await mobileSave

  // 3. Desktop reopens root '/' (with stale localStorage still pointing at ch100) -> clicks "继续写作" -> must enter ch105!
  await desktopPage.goto(url + '/')
  const desktopOverview = desktopPage.getByRole('region', { name: '作品总览' })
  await desktopOverview.getByText('第105章 渡江').first().waitFor()
  await desktopOverview.getByRole('button', { name: '继续写作' }).click()
  await desktopPage.getByRole('heading', { name: '第105章 渡江', exact: true }).waitFor()
  assert.equal(await desktopEditor.inputValue(), '手机端一路写到了这里。继续推进情节。')

  // 4. Simulate stale localStorage on Desktop + direct manuscript URL -> must ignore stale prefetch and open ch106 after Mobile moves to ch106
  await mobilePage.getByRole('button', { name: '目录', exact: true }).click()
  await mobilePage.locator('.app-nav .chapter').filter({ hasText: '第106章 入城' }).click()
  await mobilePage.getByRole('heading', { name: '第106章 入城', exact: true }).waitFor()
  // Wait briefly for keepalive PUT /active-chapter to settle
  await mobilePage.waitForTimeout(150)

  await desktopPage.evaluate(
    ([bid, staleCid]) => localStorage.setItem('xuande.chapter.' + bid, staleCid),
    [book1.bookId, ch100],
  )
  await desktopPage.goto(`${url}/?book=${book1.bookId}&view=manuscript`)
  await desktopPage.getByRole('heading', { name: '第106章 入城', exact: true }).waitFor()

  // 5. Desktop already open on Overview; Mobile switches to Book 2 Chapter 2 -> Desktop reopens '/' and prioritizes Book 2 Chapter 2
  assert.ok(b2c1 && b2c2 && ch105 && ch106)
  const syncBook2 = await mobilePage.request.put(`${url}/api/books/${book2.bookId}/active-chapter`, {
    data: { chapterId: b2c2 },
  })
  assert.equal(syncBook2.status(), 200)

  await desktopPage.goto(url + '/')
  await desktopOverview.getByRole('heading', { name: '另一部新作', exact: true }).waitFor()
  await desktopOverview.getByRole('button', { name: '继续写作' }).click()
  await desktopPage.getByRole('heading', { name: '第二章 逢敌', exact: true }).waitFor()

  await desktopCtx.close()
  await mobileCtx.close()
  console.log('Cross-device active chapter sync passed on desktop and mobile.')
} finally {
  await browser?.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
}
