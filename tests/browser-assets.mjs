import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'
import { gateway } from './gateway.ts'

const root = mkdtempSync(join(tmpdir(), 'xuande-assets-e2e-'))
const captureDir = process.env.CAPTURE_DIR || ''
if (captureDir) mkdirSync(captureDir, { recursive: true })

const { app } = await buildApp(root, 'assets-password')
const mock = await gateway(({ payload }) => {
  if (payload === 'OK') return 'OK'
  if (payload?.task?.includes('按实际正文分场'))
    return JSON.stringify([{ start: payload.text.slice(0, 8), time: '开篇', pov: '林远' }])
  if (payload?.parts) {
    const s = payload.parts[0].scene
    return JSON.stringify({
      facts: [
        {
          scene: s,
          kind: 'possession',
          subject: '林远',
          key: '旧船票',
          value: '林远怀里揣着一张浸水泛黄的旧船票',
          evidence: '把旧船票压在茶盏底下',
          topics: ['船票', '查账'],
          certainty: 'explicit',
          audience: 'visible',
          action: 'set',
          windowDays: null,
        },
        {
          scene: s,
          kind: 'temporary',
          subject: '林远',
          key: '手背伤',
          value: '右手背被缆绳勒出一道血口',
          evidence: '右手背被缆绳勒出一道血口',
          topics: ['洗手', '船票'],
          certainty: 'explicit',
          audience: 'visible',
          action: 'set',
          windowDays: 3,
        },
        {
          scene: s,
          kind: 'disclosure',
          subject: '读者',
          key: '红印账册',
          value: '读者看见账册末页盖着前朝官印',
          evidence: '账册末页盖着前朝官印',
          topics: ['账册'],
          certainty: 'inferred',
          audience: 'visible',
          action: 'set',
          windowDays: null,
        },
      ],
      uses: [],
      proposals: [
        {
          kind: 'lore',
          mode: 'create',
          reason: '第一章定稿中出现的关键旧物，后续剧情多次依赖',
          evidence: '把旧船票压在茶盏底下',
          data: {
            title: '浸水旧船票',
            category: 'item',
            summary: '十年前沉船留下的泛黄船票，被林远贴身保存。',
            visibility: 'public',
          },
        },
      ],
    })
  }
  if (payload?.storyboards && payload?.draft)
    return JSON.stringify([])
  if (
    (payload?.task?.includes('每场') && !payload?.scenes) ||
    payload?.task?.includes('beatIds') ||
    payload?.task?.includes('分场单')
  )
    return JSON.stringify([
      {
        pov: '林远',
        time: '当晚',
        goal: '在黑水渡茶棚与苏晴核对旧船票',
        characters: ['苏晴'],
        topics: ['黑水渡', '船票', '洗手'],
        visible: ['柜台后压着半截红印账册'],
        beatIds: [],
      },
    ])
  if (payload?.allowedEdits) return '[]'
  if (payload?.scene || payload?.scenes || payload?.revisionDirective || payload?.repairDirectives || payload?.draft)
    return '夜雨拍打着黑水渡的木栈道。林远把旧船票摊在桌面，指节因手背的血口微微一滞。\n\n苏晴只扫了一眼，便将茶盏推向账册边缘。'
  return '建议先用渡口潮声起笔，让林远摸到旧船票时自然带出旧伤，再切入苏晴的试探。'
})

let browser
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL ?? 'msedge',
    headless: true,
  })
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(8000)

  async function shot(name) {
    if (captureDir) await page.screenshot({ path: join(captureDir, name + '.png') })
  }

  // 1. Login & configure gateway + model
  await page.goto(url)
  await page.getByLabel('作者密码').fill('assets-password')
  await page.getByRole('button', { name: '进入工作台' }).click()

  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '模型设置', exact: true }).click()
  await page.getByRole('button', { name: '新增网关' }).click()
  await page.getByLabel('名称', { exact: true }).fill('演示网关')
  await page.getByLabel('Base URL').fill(mock.url)
  await page.getByRole('button', { name: '保存网关' }).click()
  await page.getByRole('article', { name: '演示网关' }).waitFor()

  await page.getByRole('button', { name: '新增模型' }).click()
  await page.getByLabel('显示名称').fill('玄德主力')
  await page.getByLabel('模型 ID').fill('xuande-demo')
  await page.getByRole('button', { name: '保存模型', exact: true }).click()
  await page.getByRole('article', { name: '玄德主力' }).waitFor()

  // 2. Create book, edit book metadata, import chapters, archive chapter 1 via V2 Complete
  await page.getByRole('button', { name: '返回工作台' }).click()
  await page.getByRole('button', { name: '新建作品' }).last().click()
  await page.getByLabel('书名').fill('潮声录')
  await page.getByRole('region', { name: '新建作品' }).getByRole('button', { name: '保存', exact: true }).click()

  await page.getByRole('button', { name: '编辑作品信息' }).click()
  await page.getByLabel('题材 / 类型').fill('历史悬疑')
  await page.getByLabel('目标总字数').fill('200000')
  await page.getByLabel('单章基准字数（0 表示不限）').fill('3000')
  await page.getByLabel('允许上下浮动幅度（%）').fill('20')
  await page.getByText('单章允许区间：2,400 ～ 3,600 字').waitFor()
  await page.getByLabel('一句话梗概 / 作品简介').fill('一条常年大雾的古渡口，一张浸水的旧船票，揭开十年前沉船旧案。')
  await page.getByRole('button', { name: '保存信息' }).click()
  await page.getByText('作品信息已更新').waitFor()
  await page.getByText('每章基准 3,000 字（±20%，2,400–3,600）').waitFor()

  // Verify bookshelf card switching replaces native <select>
  assert.equal(await page.locator('.book-switch select').count(), 0)
  await page.getByRole('button', { name: '打开我的书架切换作品' }).click()
  await page.getByRole('region', { name: '我的书架' }).getByRole('article', { name: '潮声录' }).waitFor()
  await page.getByRole('button', { name: '进入总览' }).click()

  await page.getByRole('button', { name: '导入手稿' }).first().click()
  await page.getByLabel('每个文件导入为一章').setInputFiles([
    {
      name: '第一章 雨夜渡口.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from(
        '黑水渡的夜雾压得很低。林远右手背被缆绳勒出一道血口，却仍稳稳把旧船票压在茶盏底下。账册末页盖着前朝官印，无人察觉。',
      ),
    },
    {
      name: '第二章 账房试探.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('雨声未歇，林远推开了茶棚的木门。'),
    },
  ])
  await page.getByRole('button', { name: '导入 2 章' }).click()
  await page.getByRole('heading', { name: '第一章 雨夜渡口', exact: true }).waitFor()
  await page.getByRole('button', { name: /目标 3,000（2,400–3,600）/ }).click()
  await page.getByLabel('本章基准字数').fill('2000')
  await page.locator('.word-target-bar').getByRole('button', { name: '保存', exact: true }).click()
  await page.getByRole('button', { name: /目标 2,000（1,600–2,400）/ }).waitFor()

  // Archive chapter 1 via V2 Complete (silent background auto-merge)
  await page.getByRole('button', { name: '确认本章完成' }).click()
  await page.getByText('后台静默归档完成', { exact: false }).waitFor()

  // 3. Build rich Literary Assets: Characters + Lore + Volume Summary
  await page.locator('.app-nav').getByRole('button', { name: '人物设定', exact: true }).click()
  await page.getByRole('button', { name: '新增人物卡' }).first().click()
  await page.getByLabel('人物姓名').fill('林远')
  await page.getByLabel('身份', { exact: true }).fill('黑水渡资深船工')
  await page.getByLabel('角色定位').selectOption('protagonist')
  await page.getByLabel('别名 / 称谓（逗号分隔，自动联动正史）').fill('小林，远哥')
  await page.getByLabel('所属阵营 / 势力').fill('渡口船帮')
  await page.getByLabel('外貌特征').fill('身材精瘦，左手虎口有常年拉纤磨出的厚茧。')
  await page.getByLabel('性格与说话方式').fill('寡言沉稳，习惯先观察再开口。')
  await page.getByLabel('目标与动机').fill('借旧船票查清十年前沉船真相。')
  await page.getByLabel('背景与秘密').fill('绝密：林远其实是当年沉船船主遗孤。')
  await page.getByRole('button', { name: '保存人物卡' }).click()
  await page.getByRole('article', { name: '林远' }).waitFor()

  await page.getByRole('button', { name: '新增人物卡' }).first().click()
  await page.getByLabel('人物姓名').fill('苏晴')
  await page.getByLabel('身份', { exact: true }).fill('茶棚女东家')
  await page.getByLabel('角色定位').selectOption('major')
  await page.getByLabel('所属阵营 / 势力').fill('商行旧部')
  await page.getByLabel('性格与说话方式').fill('言辞温和却滴水不漏。')
  await page.getByRole('button', { name: '保存人物卡' }).click()
  await page.getByRole('article', { name: '苏晴' }).waitFor()

  // Inspect dynamic character dossier with canon facts!
  await page.getByRole('button', { name: '查看林远档案' }).click()
  await page.getByText('林远怀里揣着一张浸水泛黄的旧船票').first().waitFor()
  await shot('01-character-dossier')
  await page.getByRole('button', { name: '返回列表' }).click()

  // Add Lore entries
  await page.locator('.notes-sections').getByRole('button', { name: '词条百科', exact: true }).click()
  await page.getByRole('button', { name: '新增词条' }).click()
  await page.getByLabel('词条名称').fill('黑水渡')
  await page.getByLabel('词条分类').selectOption('location')
  await page.getByLabel('别名 / 检索触发词（逗号分隔）').fill('老渡口')
  await page.getByLabel('一句话摘要').fill('大雾常年不散的古渡口，木栈道湿滑，夜间停靠私船。')
  await page.getByRole('button', { name: '保存词条' }).click()
  await page.getByRole('article', { name: '黑水渡' }).waitFor()

  await page.getByRole('button', { name: '新增词条' }).click()
  await page.getByLabel('词条名称').fill('官印账册暗纹')
  await page.getByLabel('词条分类').selectOption('plot')
  await page.getByLabel('信息边界（是否对执笔可见）').selectOption('secret')
  await page.getByLabel('一句话摘要').fill('官印缺角暗指幕后主使与知府有关。')
  await page.getByRole('button', { name: '保存词条' }).click()
  await page.getByRole('article', { name: '官印账册暗纹' }).waitFor()
  await shot('02-lore-vault')

  // Canon Ledger: auto-accepted facts, possessions, threads
  await page.locator('.notes-sections').getByRole('button', { name: '正史台账', exact: true }).click()
  await page.getByText('读者看见账册末页盖着前朝官印').waitFor()
  await shot('03-canon-ledger')

  await page.getByRole('button', { name: /物品流转/ }).click()
  await page.getByText('当前：林远').waitFor()
  await page.getByRole('button', { name: /伏笔与认知差/ }).click()
  await page.getByText('红印账册').waitFor()

  // Cross-chapter Story Timeline
  await page.locator('.notes-sections').getByRole('button', { name: '故事时间轴', exact: true }).click()
  await page.getByText('开篇日 (第 0 天)').first().waitFor()
  await shot('04-timeline')

  // Volume & Chapter Structure Board
  await page.locator('.notes-sections').getByRole('button', { name: '卷章结构', exact: true }).click()
  await page.getByRole('button', { name: '编辑卷名与卷纲' }).click()
  await page.getByLabel('本卷大纲 / 核心弧光').fill('雨夜渡口起事，旧船票与红印账册初现端倪。')
  await page.getByRole('button', { name: '保存卷纲' }).click()
  await page.getByText('卷纲与卷信息已保存').waitFor()
  await shot('05-outline-board')

  // Auto-Merge Audit Log (replaces legacy Proposal approval!)
  await page.locator('.notes-sections').getByRole('button', { name: '自动入库审计', exact: true }).click()
  await page.getByText('浸水旧船票').first().waitFor()
  await shot('12-audit-log')

  // Book Overview Dashboard
  await page.getByRole('button', { name: '作品总览' }).click()
  await page.getByText('2 位人物档案').waitFor()
  await page.getByText('3 条世界/势力/道具词条').waitFor()
  await shot('06-book-overview')

  // Global Search
  await page.getByRole('button', { name: '全书检索' }).first().click()
  await page.getByLabel('检索全书资产与正文').fill('黑水渡')
  await page.getByRole('button', { name: '检索', exact: true }).click()
  await page.getByText('找到', { exact: false }).waitFor()
  await shot('07-global-search')

  // Draft directly from the latest outline and storyboard with the default two requests.
  await page.locator('.app-nav').getByRole('button', { name: /第二章 账房试探/ }).click()
  await page.getByRole('tab', { name: /分镜与小纲/ }).click()
  await page.getByLabel('本章核心想法').fill('林远和苏晴在茶棚交锋，控制节奏。')
  assert.equal(await page.getByLabel('起草方式').inputValue(), 'quick')
  const outline = '林远与苏晴在茶棚核对旧船票。'
  await page.getByLabel('分镜视图本章小纲').fill(outline)
  const beforeDraft = mock.calls.length
  await page.getByRole('button', { name: '开始生成本章初稿' }).click()
  await page.waitForFunction(
    () => document.querySelector('textarea[aria-label="章节正文"]')?.value.includes('木栈道'),
  )
  const drafting = mock.calls.slice(beforeDraft)
  assert.equal(drafting.length, 2)
  assert.equal(drafting[0].payload.chapterOutline, outline)
  assert.match(drafting[0].payload.intent, /茶棚交锋/)
  assert.ok(drafting[1].payload.scenes.length)
  await shot('08-manuscript-v2')

  // Mobile 390px overflow check across Literary Asset Center
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '主导航' }).click()
  await page.getByRole('button', { name: /文学资产/, expanded: false }).click()
  await page.locator('.app-nav').getByRole('button', { name: '正史台账', exact: true }).click()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await shot('11-mobile-canon')

  assert.deepEqual(errors, [])
  console.log('文学资产工作台 V2 全链路浏览器验收通过：人物动态档案、词条百科、正史台账、物品流转、伏笔追踪、时间轴、卷章结构、免审批自动入库审计、全书检索与移动端适配。')
} finally {
  await browser?.close()
  await app.close()
  await mock.close()
  rmSync(root, { recursive: true, force: true })
}
