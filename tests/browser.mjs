import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'
import { gateway } from './gateway.ts'

const root = mkdtempSync(join(tmpdir(), 'xuande-browser-'))
const { app, library } = await buildApp(root, 'browser-password')
const mock = await gateway(({ payload }) => {
  if (payload?.task?.includes('选择委派步骤'))
    return JSON.stringify({ action: 'write', planFirst: true, reviewAfter: true })
  if (payload?.reviewIssues) return '林远稳步推开木门，门轴轻响。'
  if (payload?.allowedEdits) {
    if (payload?.characterCards !== undefined || payload?.world !== undefined) {
      return JSON.stringify([
        {
          quote: '他推开了门。',
          severity: 'major',
          type: '动作连贯',
          issue: '缺少推门前的细节过渡',
          evidence: '分场要求林远推门进入',
          suggestion: '补写稳步推门的动作细节',
          edit: '调整句式与叙事节奏',
        },
      ])
    }
    return JSON.stringify([
      {
        quote: '他推开了门。',
        severity: 'minor',
        type: '节奏偏促',
        issue: '单句过短，缺少场景质感',
        suggestion: '补足声响或环境细节',
        edit: '调整句式与叙事节奏',
      },
    ])
  }
  if (payload?.task?.includes('每场'))
    return JSON.stringify([
      { pov: '林远', time: '当天', goal: '开门', characters: [], topics: ['门'], visible: [] },
    ])
  return '他推开了门。'
})
let browser
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL ?? 'msedge',
    headless: true,
  })
  const page = await browser.newPage({ viewport: { width: 1320, height: 900 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(7000)
  await page.goto(url)
  const faviconPath = await page.locator('link[rel="icon"]').getAttribute('href')
  const favicon = await page.request.get(new URL(faviconPath, url).href)
  assert.equal(favicon.status(), 200)
  assert.match(favicon.headers()['content-type'], /image\/x-icon/)
  const frames = await favicon.body()
  assert.deepEqual(Array.from({length: frames.readUInt16LE(4)}, (_, i) => frames[6 + 16 * i]), [16, 32, 48])
  await page.locator('.login .brand img').evaluate(img => img.decode())
  await page.getByLabel('作者密码').fill('browser-password')
  await page.getByRole('button', { name: '进入工作台' }).click()
  await page.locator('.app-nav .brand img').evaluate(img => img.decode())
  await page.getByRole('button', { name: '新建作品' }).last().click()
  await page.getByLabel('书名').fill('春水')
  await page.getByRole('region', { name: '新建作品' }).getByRole('button', { name: '保存', exact: true }).click()
  await page.getByRole('button', { name: '导入手稿' }).first().click()
  await page.getByLabel('每个文件导入为一章').setInputFiles([
    { name: '乙.md', mimeType: 'text/markdown', buffer: Buffer.from('乙章原文。') },
    { name: '甲.txt', mimeType: 'text/plain', buffer: Buffer.from('甲章原文。') },
  ])
  await page.getByRole('button', { name: '上移' }).last().click()
  await page.getByRole('button', { name: '导入 2 章' }).click()
  await page.getByRole('heading', { name: '甲', exact: true }).waitFor()
  const editor = page.getByLabel('章节正文')
  assert.equal(await editor.inputValue(), '甲章原文。')
  await page.getByRole('button', {name:'作品总览'}).click()
  const overview = page.getByRole('region', {name:'作品总览'})
  await overview.getByRole('heading', {name:'春水'}).waitFor()
  await overview.getByText('1 卷', {exact:false}).waitFor()
  assert.equal(await overview.locator('.contents-row').count(), 2)
  await page.reload()
  await overview.waitFor()
  const coverUrl = await overview.locator('.book-cover').evaluate(el => getComputedStyle(el).backgroundImage.match(/url\("(.*?)"\)/)[1])
  assert.match((await page.request.get(coverUrl)).headers()['content-type'], /image\/webp/)
  await page.setViewportSize({width:390,height:844})
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await overview.getByRole('button', {name:/作者笔记/}).click()
  await page.getByLabel('作者笔记', {exact:true}).waitFor()
  await page.getByRole('button', {name:'返回作品总览'}).click()
  await overview.getByRole('button', {name:'继续写作'}).click()
  await page.setViewportSize({width:1320,height:900})
  assert.equal(await page.locator('.assistant').isVisible(), false)
  assert.equal(await editor.inputValue(), '甲章原文。')
  await page.getByRole('button', { name: '更多写作选项' }).click()
  await page.getByRole('button', { name: '展开主编指挥台' }).click()
  await page.getByRole('heading', { name: '主编指挥台', exact: true }).waitFor()
  await page.getByRole('button', { name: '收起主编指挥台' }).click()
  assert.equal(await page.locator('.assistant').isVisible(), false)
  await page.locator('.app-nav').getByRole('button', { name: '设定集与时间轴', exact: true }).click()
  await page.getByLabel('世界观', {exact:true}).fill('渡口遵循潮历。')
  await page.getByRole('button', {name:'全书大纲', exact:true}).click()
  await page.getByLabel('全书大纲', {exact:true}).fill('春水初生。')
  await page.getByRole('button', {name:'保存设定'}).click()
  await page.getByText('作品设定已保存', {exact:true}).waitFor()
  await page.locator('.notes-sections').getByRole('button', {name:'人物设定', exact:true}).click()
  await page.getByRole('button', {name:'新增人物卡'}).click()
  await page.getByLabel('人物姓名').fill('林远')
  await page.getByLabel('身份', {exact:true}).fill('渡口的船工。')
  await page.getByRole('button', {name:'保存人物卡'}).click()
  await page.getByRole('article', {name:'林远'}).waitFor()
  await page.reload()
  await page.getByRole('button', {name:'编辑林远'}).click()
  assert.equal(await page.getByLabel('身份', {exact:true}).inputValue(), '渡口的船工。')
  await page.getByLabel('目标与动机').fill('找回船票。')
  await page.getByRole('button', {name:'保存人物卡'}).click()
  await page.getByText('找回船票。', {exact:true}).waitFor()
  await page.getByRole('button', {name:'世界观', exact:true}).click()
  assert.equal(await page.getByLabel('世界观', {exact:true}).inputValue(), '渡口遵循潮历。')
  assert.equal(await page.locator('dialog').count(), 0)
  assert.equal(await editor.isVisible(), false)
  await page.setViewportSize({width:390,height:844})
  await page.getByRole('button', {name:'全书大纲', exact:true}).click()
  assert.equal(await page.getByLabel('全书大纲', {exact:true}).inputValue(), '春水初生。')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.getByRole('button', {name:'返回手稿', exact:true}).click()
  await page.setViewportSize({width:1320,height:900})
  // V2 Storyboard & Chapter Outline auto-save
  await page.getByRole('tab', { name: /分镜与小纲/ }).click()
  const savedOutline = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/outline'))
  await page.getByLabel('分镜视图本章小纲').fill('林远推开门，在账上看到红印。')
  await page.getByLabel('分镜视图本章小纲').blur()
  assert.equal((await savedOutline).status(), 200)
  await page.getByRole('tab', { name: /正文与批注/ }).click()
  await editor.waitFor()
  await editor.fill('作者改过的第一章。')
  await page.getByRole('button', { name: /保存工作稿/ }).click()
  await page.reload()
  await editor.waitFor()
  assert.equal(await editor.inputValue(), '作者改过的第一章。')
  await page.getByRole('button', { name: '更新定稿', exact: true }).click()
  await page.getByText('已确认本章完成', { exact: false }).waitFor()
  await page.getByRole('button', { name: '更多写作选项' }).click()
  await page.getByRole('button', { name: '版本对照' }).click()
  await page.getByLabel('历史版本').selectOption({ index: 2 })
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('.work-page textarea')).some(
      (el) => el.value === '甲章原文。',
    ),
  )
  assert.equal(await page.getByLabel('历史正文').inputValue(), '甲章原文。')
  await page.getByRole('button', { name: '返回手稿', exact: true }).click()
  const b = library.get(library.list()[0].id)
  writeFileSync(b.path(b.chapters()[0]), '外部改过的版本。')
  await editor.fill('浏览器里尚未保存的一段。')
  await page.getByRole('heading', { name: '稿件变更' }).waitFor()
  assert.equal(await page.getByLabel('磁盘正式正文').inputValue(), '外部改过的版本。')
  assert.equal(await page.getByLabel('当前编辑器').inputValue(), '浏览器里尚未保存的一段。')
  await page.getByRole('button', { name: '保存编辑器内容' }).click()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  assert.equal(new URL(page.url()).pathname, '/settings')
  await page.reload()
  await page.getByRole('heading',{name:'协作角色'}).waitFor()
  assert.equal(await page.locator('dialog[open]').count(),0)
  assert.ok((await page.getByLabel('角色系统提示词').boundingBox()).width>700)
  await page.setViewportSize({width:1920,height:920})
  assert.ok(await page.getByRole('navigation', {name:'本页定位'}).isVisible())
  await page.setViewportSize({width:390,height:844})
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await page.getByRole('button', { name: '模型设置', exact:true }).click()
  await page.getByRole('heading', { name: '网关配置' }).waitFor()
  await page.getByRole('heading', { name: '模型配置' }).waitFor()
  await page.reload()
  await page.getByRole('button', {name:'新增网关'}).waitFor()
  assert.equal(await page.getByLabel('Base URL').count(), 0)
  await page.goBack()
  await page.getByRole('heading', { name: '协作角色' }).waitFor()
  await page.setViewportSize({width:1320,height:900})
  await page.getByRole('button', {name:'模型设置',exact:true}).click()
  await page.getByRole('button', {name:'新增模型'}).click()
  await page.getByLabel('显示名称').fill('对白模型')
  assert.equal(await page.getByRole('button', {name:'保存模型',exact:true}).isEnabled(), false)
  await page.getByRole('button', {name:'先添加网关'}).click()
  await page.getByLabel('名称', { exact: true }).fill('本机网关')
  await page.getByLabel('Base URL').fill(mock.url)
  await page.getByRole('button', { name: '保存网关' }).click()
  await page.getByRole('article', {name:'本机网关',exact:true}).waitFor()
  assert.equal(await page.getByLabel('显示名称').inputValue(), '对白模型')
  assert.equal(await page.getByLabel('所属网关').locator('option:checked').innerText(), '本机网关')
  await page.getByLabel('模型 ID').fill('novel-test')
  await page.getByLabel('模型专属系统提示词').fill('保留停顿。')
  await page.getByRole('button', { name: '保存模型', exact: true }).click()
  const writingModel = page.getByRole('article', {name:'对白模型', exact:true})
  await writingModel.waitFor()
  await page.getByRole('button', {name:'新增模型'}).click()
  assert.equal(await page.getByLabel('显示名称').inputValue(), '')
  await page.getByLabel('显示名称').fill('审稿模型')
  await page.getByLabel('模型 ID').fill('novel-test')
  await page.getByLabel('模型专属系统提示词').fill('审稿专用。')
  await page.getByRole('button', {name:'保存模型', exact:true}).click()
  const reviewModel = page.getByRole('article', {name:'审稿模型', exact:true})
  async function checkAddCard(entry, addLabel) {
    const saved = await entry.boundingBox()
    const add = await page.getByRole('button', {name:addLabel, exact:true}).boundingBox()
    assert.ok(Math.abs(saved.height - add.height) < 1)
    assert.ok(Math.abs(saved.width - add.width) < 1)
  }
  await checkAddCard(writingModel, '新增模型')
  assert.doesNotMatch(await writingModel.innerText(), /绑定角色|主编|策划/)
  await reviewModel.getByRole('button', {name:'编辑'}).click()
  await page.getByLabel('显示名称').fill('取消的改名')
  await page.getByRole('button', {name:'取消', exact:true}).click()
  await reviewModel.waitFor()
  await writingModel.getByRole('button', {name:'测试模型'}).click()
  await writingModel.getByRole('status').filter({hasText: '模型响应'}).waitFor()
  const savedGateway = page.getByRole('article', {name:'本机网关',exact:true})
  await checkAddCard(savedGateway, '新增网关')
  assert.doesNotMatch(await savedGateway.innerText(), /关联模型/)
  await savedGateway.getByRole('button', {name:'编辑'}).click()
  assert.equal(await page.getByLabel('请求发起方').inputValue(), 'server')
  assert.equal(await page.getByLabel('Base URL').inputValue(), mock.url)
  await page.getByLabel('名称', {exact:true}).fill('本机网关 A')
  await page.getByRole('button', {name:'保存网关'}).click()
  await page.getByRole('article', {name:'本机网关 A',exact:true}).waitFor()
  await page.setViewportSize({width:390,height:844})
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await page.setViewportSize({width:1320,height:900})
  await page.getByRole('button', { name: 'Agent 设置' }).click()
  await page.getByRole('button',{name:'执笔',exact:true}).click()
  const thinkingSelect = page.getByLabel('思考强度', { exact: true })
  assert.equal(await thinkingSelect.inputValue(), 'high')
  await thinkingSelect.selectOption('medium')
  await page.getByText('角色思考强度已更新', { exact: true }).first().waitFor()
  assert.equal(await thinkingSelect.inputValue(), 'medium')
  await page.getByLabel('角色系统提示词').fill('定制写手指令')
  await page.getByRole('button',{name:'保存角色提示词'}).click()
  await page.getByText('角色提示词已保存',{exact:true}).first().waitFor()
  assert.equal(
    await page.getByLabel('执笔', { exact: true }).locator('option:checked').innerText(),
    '[本机网关 A] 对白模型 · novel-test',
  )
  await page.getByRole('button', { name: '返回工作台', exact: true }).click()
  await page.locator('.v2-chief-drawer-toggle').click()
  await page.getByRole('heading', { name: '主编指挥台', exact: true }).waitFor()
  await page.getByLabel('主编对话输入').fill('请检查本章大纲并给出建议。')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.locator('.v2-chat-msg.role-chief').first().waitFor()
  await page.getByRole('button', { name: '更多写作选项' }).click()
  await page.getByRole('button', { name: '纸面与字号排版' }).click()
  await page.getByRole('button', { name: '夜灯', exact: true }).click()
  assert.equal(await page.locator('.layout').getAttribute('data-paper-theme'), 'night')
  await page.getByRole('button', { name: '宣纸', exact: true }).click()
  await page.getByRole('button', { name: '收起主编指挥台' }).click()
  assert.equal(await page.locator('.assistant').isVisible(), false)
  await page.getByRole('button', { name: '更多写作选项' }).click()
  await page.getByRole('button', { name: '展开主编指挥台' }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '目录', exact: true }).click()
  await page.getByRole('button', { name: '乙', exact: false }).first().click()
  await page.getByRole('heading', { name: '乙', exact: true }).waitFor()
  assert.equal(await editor.inputValue(), '乙章原文。')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({width:1320,height:900})
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: 'Agent 设置' }).click()
  await page.getByRole('button', { name: '执笔', exact: true }).click()
  const promptEditor = page.getByLabel('角色系统提示词')
  assert.equal(await promptEditor.inputValue(), '定制写手指令')
  await page.getByRole('button', { name: '恢复内置提示词' }).click()
  await page.getByText('已恢复内置提示词', {exact:true}).waitFor()
  assert.match(await promptEditor.inputValue(), /九、/)
  assert.deepEqual(errors, [])
  console.log(
    '浏览器验收通过：认证、作品、导入章序、分镜自动保存、完章定稿、版本对照、外部冲突、模型绑定、纯V2主编指挥台与移动端目录。',
  )
} finally {
  await browser?.close()
  await app.close()
  await mock.close()
  rmSync(root, { recursive: true, force: true })
}
