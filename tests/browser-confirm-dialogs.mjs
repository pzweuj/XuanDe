import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'

const captureDir = process.env.CAPTURE_DIR
if (captureDir) mkdirSync(captureDir, { recursive: true })

const root = mkdtempSync(join(tmpdir(), 'xuande-browser-dialogs-'))
const { app } = await buildApp(root, 'dialog-password')
let browser

async function shot(page, name) {
  if (!captureDir) return
  await page.waitForTimeout(260)
  await page.screenshot({ path: join(captureDir, name) })
}

try {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } })
  page.setDefaultTimeout(10000)

  const errors = []
  const nativeDialogs = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('dialog', async (d) => {
    nativeDialogs.push(`${d.type()}: ${d.message()}`)
    await d.dismiss()
  })

  const click = (name) => page.getByRole('button', { name, exact: true }).click()

  // Seed a book with existing notes, chapters, character, lore, manual fact, gateway, and model
  await page.goto(origin)
  await page.getByLabel('作者密码').fill('dialog-password')
  await click('进入工作台')
  await page.locator('.app-nav').waitFor()

  const seeded = await page.evaluate(async () => {
    const req = async (url, method = 'GET', body) => {
      const r = await fetch('/api' + url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      })
      if (!r.ok) throw new Error(`${method} ${url} -> ${r.status}`)
      return r.json()
    }
    const book = await req('/books', 'POST', { title: '山海遗卷' })
    await req(`/books/${book.id}/notes`, 'PUT', {
      world: '潮汐由铜钟定刻，朔望之间禁渡黑水。',
      outline: '第一卷：寻钥。',
      characters: '',
      notes: '',
      style: '清峻节制。',
    })
    const ch1 = await req(`/books/${book.id}/chapters`, 'POST', {
      title: '第一章 雨夜渡口',
      volume: '第一卷',
    })
    await req(`/books/${book.id}/chapters/${ch1.id}/draft`, 'PUT', {
      text: '雨丝斜织在石阶上，林远提灯站在渡口。',
      base: '',
      version: '',
    })
    const ch2 = await req(`/books/${book.id}/chapters`, 'POST', {
      title: '第二章 铜钥微响',
      volume: '第一卷',
    })
    await req(`/books/${book.id}/characters/${crypto.randomUUID()}`, 'PUT', {
      version: '',
      name: '林远',
      role: 'protagonist',
      status: 'active',
      identity: '渡口守灯人',
      motivation: '查清父亲失踪真相',
    })
    await req(`/books/${book.id}/lore/${crypto.randomUUID()}`, 'PUT', {
      version: '',
      title: '黑水渡',
      category: 'location',
      summary: '朔望涨潮时禁止渡船通行。',
    })
    await req(`/books/${book.id}/facts`, 'POST', {
      chapter: ch1.id,
      kind: 'possession',
      subject: '林远',
      key: '随身物',
      value: '青铜旧钥',
    })
    const gw = await req('/settings/gateways', 'POST', {
      name: '测试网关',
      url: 'https://example.invalid/v1',
      protocol: 'chat',
      requestFrom: 'server',
      key: 'sk-test-1234',
      maxConcurrency: 2,
    })
    await req('/settings/models', 'POST', {
      name: '测试模型',
      model: 'test-model',
      gateway: gw.id,
      protocol: null,
    })
    return { bookId: book.id, ch1Id: ch1.id, ch2Id: ch2.id, gwId: gw.id }
  })

  // 1. Open seeded book with non-empty notes and reload cleanly (zero false beforeunload)
  await page.goto(`${origin}/?book=${seeded.bookId}&view=book`)
  await page.locator('.book-overview').waitFor()
  await page.reload()
  await page.locator('.book-overview').waitFor()
  assert.deepEqual(nativeDialogs, [], '打开已保存设定的作品后刷新不应触发 beforeunload')

  // 2. Logout dialog WITHOUT unsaved notes: no false warning!
  await page.getByRole('button', { name: '退出' }).click()
  const logoutDialog = page.getByRole('alertdialog')
  await logoutDialog.waitFor()
  assert.match(await logoutDialog.textContent(), /确认退出登录/)
  assert.doesNotMatch(await logoutDialog.textContent(), /存在未保存修改/)
  await shot(page, '01-logout-clean-light.png')
  await page.keyboard.press('Escape')
  await logoutDialog.waitFor({ state: 'hidden' })

  // 3. BookOverview delete chapter dialog: cancel via Esc, then capture + confirm
  const delCh2 = page.getByRole('button', { name: '删除第二章 铜钥微响' })
  await delCh2.click()
  const dialog = page.getByRole('alertdialog')
  await dialog.waitFor()
  assert.match(await dialog.textContent(), /删除章节/)
  assert.match(await dialog.textContent(), /第二章 铜钥微响/)
  await shot(page, '02-delete-chapter-light.png')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  // Dark theme visual check on delete book danger dialog
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark'
  })
  await page.getByRole('button', { name: '编辑作品信息' }).click()
  await page.getByRole('button', { name: '删除整部作品' }).click()
  await dialog.waitFor()
  assert.match(await dialog.textContent(), /彻底删除整部作品/)
  await shot(page, '03-delete-book-dark.png')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.locator('.meta-editor').getByRole('button', { name: '取消', exact: true }).click()

  // Mobile overflow check on danger dialog (390x844)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light'
  })
  await delCh2.click()
  await dialog.waitFor()
  const mobileOverflow = await dialog.evaluate((el) => el.scrollWidth > el.clientWidth)
  assert.equal(mobileOverflow, false, '移动端弹窗不应横向溢出')
  await shot(page, '04-delete-chapter-mobile.png')
  await dialog.getByRole('button', { name: '确认删除', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText('已删除章节「第二章 铜钥微响」').waitFor()
  await page.setViewportSize({ width: 1360, height: 900 })

  // 4. CharacterCards delete dialog (info note callout)
  await page.locator('.app-nav').getByRole('button', { name: '设定集与时间轴', exact: true }).click()
  await page.locator('.notes-sections').getByRole('button', { name: '人物设定', exact: true }).click()
  await page.getByRole('button', { name: '删除林远' }).click()
  await dialog.waitFor()
  assert.match(await dialog.textContent(), /删除人物卡/)
  assert.match(await dialog.textContent(), /正史台账与章节正文记录不会被删除/)
  await shot(page, '05-delete-character-light.png')
  await dialog.getByRole('button', { name: '确认删除', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText('人物卡已删除').waitFor()

  // 5. LoreVault delete dialog
  await page.locator('.notes-sections').getByRole('button', { name: '词条百科', exact: true }).click()
  await page.getByRole('button', { name: '删除黑水渡' }).click()
  await dialog.waitFor()
  assert.match(await dialog.textContent(), /删除词条/)
  await dialog.getByRole('button', { name: '确认删除', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText('词条已删除').waitFor()

  // 6. CanonLedger delete manual fact dialog
  await page.locator('.notes-sections').getByRole('button', { name: '正史台账', exact: true }).click()
  await page.locator('.canon-ledger').getByRole('button', { name: '删除', exact: true }).first().click()
  await dialog.waitFor()
  assert.match(await dialog.textContent(), /删除手动正史记录/)
  await dialog.getByRole('button', { name: '确认删除', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText('手动记录已删除').waitFor()

  // 7. OutlineBoard delete volume modal
  await page.locator('.notes-sections').getByRole('button', { name: '卷章结构', exact: true }).click()
  await page.getByRole('button', { name: '删除分卷第一卷' }).click()
  await dialog.waitFor()
  assert.match(await dialog.textContent(), /删除分卷「第一卷」/)
  await shot(page, '06-delete-volume-light.png')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })

  // 8. Genuine unsaved 作品设定 -> logout shows warning + 保存设定并退出
  await page.getByRole('button', { name: '世界观', exact: true }).click()
  const updatedWorld = '潮汐由铜钟定刻，朔望之间禁渡黑水；冬至夜另开暗渠。'
  await page.getByLabel('世界观', { exact: true }).fill(updatedWorld)
  await page.getByRole('button', { name: '退出' }).click()
  await logoutDialog.waitFor()
  assert.match(await logoutDialog.textContent(), /存在未保存修改/)
  assert.ok(await logoutDialog.getByRole('button', { name: '保存设定并退出', exact: true }).isVisible())
  assert.ok(await logoutDialog.getByRole('button', { name: '直接退出', exact: true }).isVisible())
  await shot(page, '07-logout-unsaved-light.png')
  await logoutDialog.getByRole('button', { name: '保存设定并退出', exact: true }).click()
  await page.getByLabel('作者密码').waitFor()

  // Re-login and confirm updated world persisted
  await page.getByLabel('作者密码').fill('dialog-password')
  await click('进入工作台')
  await page.goto(`${origin}/?book=${seeded.bookId}&view=notes&section=world`)
  await page.getByLabel('世界观', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('世界观', { exact: true }).inputValue(), updatedWorld)

  // 9. Settings: ModelCard & GatewayCard delete dialogs
  await page.goto(origin + '/settings?section=models')
  const delModelBtn = page.locator('[aria-label="模型列表"]').getByRole('button', { name: '删除' })
  await delModelBtn.waitFor()
  await delModelBtn.click()
  await dialog.waitFor()
  assert.match(await dialog.textContent(), /删除模型配置/)
  await dialog.getByRole('button', { name: '确认删除', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText('模型已删除').waitFor()

  await page.locator('[aria-label="网关列表"]').getByRole('button', { name: '删除' }).click()
  await dialog.waitFor()
  assert.match(await dialog.textContent(), /删除模型网关/)
  await dialog.getByRole('button', { name: '确认删除', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText('网关已删除').waitFor()

  assert.equal(await page.locator('dialog').count(), 0, '确认弹窗不应使用原生 <dialog> 标签')
  assert.deepEqual(nativeDialogs, [], '不应触发任何浏览器原生 alert/confirm/beforeunload 弹窗')
  assert.deepEqual(errors, [], '页面不应出现未捕获异常')
  console.log('browser-confirm-dialogs: PASS')
} finally {
  await browser?.close()
  await app.close()
  rmSync(root, { recursive: true, force: true })
}
