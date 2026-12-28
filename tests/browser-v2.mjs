import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { buildApp } from '../dist/server/app.js'
import { gateway } from './gateway.ts'

const root = mkdtempSync(join(tmpdir(), 'xuande-v2-e2e-'))
const { app, library, scheduler, orchestrator } = await buildApp(root, 'v2-password')

const mock = await gateway(({ payload }) => {
  if (payload === 'OK') return 'OK'
  // Stage 1: Blueprint chief breakdown
  if (payload?.masterOutline && payload?.volumeCount) {
    return JSON.stringify({
      volumes: [
        {
          name: '第一卷 寒夜启程',
          summary: '青玉佩现世，引出十年前旧案。',
          startAnchor: '茶馆试探',
          endAnchor: '雨夜离城',
          chapters: [
            { title: '第一章 雨夜茶馆', brief: '沈砚出示青玉佩试探掌柜' },
            { title: '第二章 暗巷追影', brief: '追踪神秘车夫' },
          ],
        },
        {
          name: '第二卷 帝京迷局',
          summary: '入京查明朝堂暗流。',
          startAnchor: '进京赴任',
          endAnchor: '大案落幕',
          chapters: [
            { title: '第三章 官署夜审', brief: '审讯关键证人' },
            { title: '第四章 玉佩真相', brief: '揭开前朝旧印' },
          ],
        },
      ],
      characters: [{ name: '沈砚', role: 'protagonist', identity: '大理寺少卿' }],
    })
  }
  // Stage 1: Planner batch outlines
  if (Array.isArray(payload?.targetChapters)) {
    return JSON.stringify({
      chapters: payload.targetChapters.map((c) => ({
        chapterId: c.chapterId,
        title: c.title,
        outline: `${c.title}详细小纲：紧扣卷纲推进主线冲突。`,
      })),
    })
  }
  // Stage 3: Planner compiles SceneSpec
  if (payload?.task?.includes('beatIds')) {
    return JSON.stringify([
      {
        pov: '沈砚',
        time: '当晚',
        goal: '在茶馆出示青玉佩试探掌柜反应',
        characters: ['沈砚'],
        topics: ['青玉佩'],
        visible: ['柜台桌面潮湿，掌柜左手小指有旧疤'],
        beatIds: ['beat_1'],
      },
    ])
  }
  // Stage 3: StoryboardCheck
  if (payload?.storyboards && payload?.draft) {
    return JSON.stringify(
      payload.storyboards.map((b) => ({
        beatId: b.beatId,
        title: b.title,
        priority: b.priority,
        status: 'hit',
        quote: '掌柜左手小指的旧疤微微一颤。',
        issue: '',
        suggestion: '',
      })),
    )
  }
  // Stage 3 & 4: Continuity / Editor review
  if (payload?.allowedEdits) {
    if (payload.reviewRole === 'continuity') {
      return JSON.stringify([
        {
          quote: '雨夜茶馆寂静。',
          severity: 'minor',
          type: '细节衔接',
          issue: '可点明茶馆位于城西渡口',
          evidence: '第一卷设定',
          suggestion: '补写城西渡口雨夜氛围',
          edit: '调整句式与叙事节奏',
        },
      ])
    }
    return JSON.stringify([
      {
        quote: '沈砚将青玉佩放在桌上。',
        severity: 'minor',
        type: '动作力度',
        issue: '动作略平，可加强压迫感',
        suggestion: '改为将青玉佩稳稳压在案上',
        edit: '调整句式与叙事节奏',
      },
    ])
  }
  // Stage 4: Local parallel rewrite
  if (payload?.selection && payload?.revisionDirective) {
    if (String(payload.selection).includes('沈砚将青玉佩放在桌上')) {
      return '沈砚将青玉佩稳稳压在湿润的案面上。'
    }
    return String(payload.selection)
  }
  // Stage 5: Archivist segmentation
  if (payload?.task?.includes('按实际正文分场')) {
    return JSON.stringify([{ start: String(payload.text).slice(0, 8), time: '当晚', pov: '沈砚' }])
  }
  // Stage 5: Archivist extraction + auto-merge asset
  if (payload?.parts) {
    const s = payload.parts[0].scene
    return JSON.stringify({
      facts: [
        {
          scene: s,
          kind: 'possession',
          subject: '沈砚',
          key: '青玉佩',
          value: '沈砚随身携带青玉佩试探茶馆掌柜',
          evidence: '青玉佩',
          topics: ['青玉佩'],
          certainty: 'explicit',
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
          reason: '核心信物',
          evidence: '青玉佩',
          data: { title: '前朝青玉佩', category: 'item', summary: '刻有前朝暗纹的玉佩', visibility: 'public' },
        },
      ],
    })
  }
  // Chief chat
  if (payload?.authorMessage) {
    return '主编已查明前文脉络：青玉佩当前在沈砚手中，建议在第二章继续推进掌柜线索。'
  }
  // Stage 3: Writer drafting OR auto-repair
  if (payload?.scene || payload?.scenes || payload?.draft) {
    return '雨夜茶馆寂静。\n\n沈砚将青玉佩放在桌上。\n\n掌柜左手小指的旧疤微微一颤。'
  }
  return '已处理。'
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
  page.setDefaultTimeout(10000)

  // 1. Login & setup gateway/model
  await page.goto(url)
  await page.getByLabel('作者密码').fill('v2-password')
  await page.getByRole('button', { name: '进入工作台' }).click()

  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '模型设置', exact: true }).click()
  await page.getByRole('button', { name: '新增网关' }).click()
  await page.getByLabel('名称', { exact: true }).fill('V2 网关')
  await page.getByLabel('Base URL').fill(mock.url)
  await page.getByRole('button', { name: '保存网关' }).click()
  await page.getByRole('article', { name: 'V2 网关' }).waitFor()

  await page.getByRole('button', { name: '新增模型' }).click()
  await page.getByLabel('显示名称').fill('V2 主力')
  await page.getByLabel('模型 ID').fill('v2-model')
  await page.getByRole('button', { name: '保存模型', exact: true }).click()
  await page.getByRole('article', { name: 'V2 主力' }).waitFor()

  // 2. Create book & run Stage 1 Blueprint Wizard
  await page.getByRole('button', { name: '返回工作台' }).click()
  await page.getByRole('button', { name: '新建作品' }).last().click()
  await page.getByLabel('书名').fill('玄德二世录')
  await page.getByRole('region', { name: '新建作品' }).getByRole('button', { name: '保存', exact: true }).click()

  await page.getByRole('button', { name: '立项蓝图' }).click()
  await page.getByLabel('立项故事总大纲').fill('沈砚携青玉佩查明两卷连环悬案。')
  await page.getByLabel('期望卷数').fill('2')
  await page.getByLabel('期望总章数').fill('4')
  await page.getByRole('button', { name: '开始生成全书立项蓝图' }).click()
  await page.getByText('立项蓝图已完成', { exact: false }).waitFor()
  await page.getByRole('button', { name: /第一章 雨夜茶馆/ }).first().click()

  // Verify Chief drawer defaults to collapsed (focus writing!) and opens cleanly on demand
  assert.equal(await page.locator('.assistant').isVisible(), false)

  // 3. Stage 2 Director Storyboard: blank chapter automatically opens 分镜与小纲!
  await page.getByLabel('本章核心想法').waitFor()
  await page.getByLabel('本章核心想法').fill('雨夜试探掌柜，营造压抑氛围')
  await page.getByRole('button', { name: '新增分镜卡片' }).click()
  await page.getByLabel('分镜 1 标题').fill('茶馆试探')
  await page.getByLabel('分镜 1 详情').fill('沈砚出示青玉佩，观察掌柜左手小指旧疤')
  await page.getByLabel('分镜 1 幕后备注').fill('绝密：掌柜是前朝死士')
  assert.equal(await page.getByLabel('起草方式').inputValue(), 'quick')
  await page.getByLabel('起草方式').selectOption('full')
  await page.getByRole('button', { name: '开始生成本章初稿' }).click()

  // Wait for Mode B pipeline delivery & mounted annotations (without forcing Chief drawer open)!
  const editor = page.getByLabel('章节正文')
  await page.waitForFunction(
    () => document.querySelector('textarea[aria-label="章节正文"]')?.value.includes('青玉佩'),
  )
  assert.match(await editor.inputValue(), /掌柜左手小指的旧疤微微一颤/)
  assert.equal(await page.locator('.assistant').isVisible(), false)

  // Verify Storyboard Quick Reference Drawer works inside prose mode
  await page.getByRole('button', { name: '分镜速查' }).click()
  await page.locator('.v2-sb-quick-drawer').getByText('茶馆试探').waitFor()
  await page.getByRole('button', { name: '关闭分镜速查' }).click()

  // 4. Stage 4 Unified Annotation Rail + Inline Tri-color Highlight Overlay + Wide Diff Modal
  const rail = page.locator('.v2-annotation-rail')
  await rail.waitFor()
  await rail.getByText('动作略平，可加强压迫感').waitFor()

  // Verify inline highlight mark renders in backdrop & stays visible even when closing the annotation rail
  await page.locator('.manuscript-backdrop mark').first().waitFor()
  const openMarkCount = await page.locator('.manuscript-backdrop mark').count()
  assert.ok(openMarkCount > 0)
  await page.locator('.v2-rail-toggle').click()
  assert.equal(await rail.count(), 0)
  assert.equal(await page.locator('.manuscript-backdrop mark').count(), openMarkCount)
  await page.locator('.v2-rail-toggle').click()
  await rail.waitFor()
  await page.locator('.manuscript-backdrop mark').first().waitFor()

  await rail.locator('.v2-ann-card', { hasText: '动作略平' }).getByRole('button', { name: '采纳', exact: true }).click()
  await rail.getByRole('button', { name: '确认局部调整' }).click()
  const diffModal = page.locator('.v2-diff-modal')
  await diffModal.waitFor()
  await diffModal.getByRole('button', { name: '确认应用修改' }).click()
  await page.waitForFunction(
    () => document.querySelector('textarea[aria-label="章节正文"]')?.value.includes('稳稳压在湿润的案面上'),
  )
  // Unannotated paragraph untouched!
  assert.match(await editor.inputValue(), /雨夜茶馆寂静。/)
  assert.match(await editor.inputValue(), /掌柜左手小指的旧疤微微一颤。/)

  // Verify the resolved/dismissed history checkbox layout is compact & horizontally aligned!
  const resolvedBox = await rail.locator('.v2-show-resolved input[type="checkbox"]').boundingBox()
  assert.ok(resolvedBox && resolvedBox.width <= 24 && resolvedBox.height <= 24, `批注历史选框尺寸异常：${JSON.stringify(resolvedBox)}`)
  const resolvedLabelBox = await rail.locator('.v2-show-resolved').boundingBox()
  assert.ok(resolvedLabelBox && resolvedLabelBox.height <= 42, `批注历史选框标签换行异常：${JSON.stringify(resolvedLabelBox)}`)

  // 5. On-demand Chief Drawer: open via topbar toggle, record decision & chat, then close
  await page.locator('.v2-chief-drawer-toggle').click()
  await page.getByRole('heading', { name: '主编指挥台', exact: true }).waitFor()
  assert.equal(await page.locator('.assistant > .tabs').count(), 0)
  await page.getByRole('button', { name: /决议账本/ }).click()
  await page.getByLabel('新增决议内容').fill('全书对话保持冷峻克制')
  await page.getByRole('button', { name: '记录', exact: true }).click()
  await page.getByText('全书对话保持冷峻克制').waitFor()
  await page.getByLabel('主编对话输入').fill('帮我查下青玉佩现在在谁手里？')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.getByText('主编已查明前文脉络', { exact: false }).waitFor()
  await page.getByRole('button', { name: '收起主编指挥台' }).click()
  assert.equal(await page.locator('.assistant').isVisible(), false)

  // 6. Stage 5 Complete Chapter -> silent background auto-merge -> Audit log!
  await page.getByRole('button', { name: '确认本章完成' }).click()
  await page.getByText('后台静默归档完成', { exact: false }).waitFor()

  // Verify auto-merged Lore, Audit Log & DecisionsLedger in Book Assets hub
  await page.locator('.app-nav').getByRole('button', { name: '词条百科', exact: true }).click()
  await page.getByRole('article', { name: '前朝青玉佩' }).waitFor()
  await page.locator('.notes-sections').getByRole('button', { name: '编辑部决议', exact: true }).click()
  await page.getByText('全书对话保持冷峻克制').waitFor()
  await page.locator('.app-nav').getByRole('button', { name: '自动入库审计', exact: true }).click()
  await page.getByText('前朝青玉佩').first().waitFor()

  // 7. Mobile 390px overflow check
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  // The pinned graph is deduplicated from chat, so use two distinct running graphs.
  const book = library.get(library.list()[0].id)
  const chapter = book.chapters()[0]
  const held = Promise.withResolvers()
  const activity = '正在逐段核对前章人物关系与本章伏笔。'.repeat(5)
  const identifier = 'upstream_request_'.repeat(18)
  const startTrace = () => scheduler.startGraph(book, {
    kind: 'annotations_review', chapter: chapter.id,
    nodes: [
      ...['editor', 'continuity'].map(role => ({
        nodeKey: role, role, label: '审稿专员核对叙事线索与人物关系',
        run: async ctx => { ctx.setActivity(activity); await held.promise },
      })),
      { nodeKey: 'lookup', role: 'chief', label: '查阅材料',
        run: async () => { throw new Error('查阅失败：' + identifier) } },
    ],
  })
  const traces = [startTrace(), startTrace()]
  try {
    for (const trace of traces) {
      book.addChiefMessage({ role: 'chief', scope: 'chapter', scopeId: chapter.id,
        content: '本章审稿进度', workflowId: trace.graphId })
    }
    await page.evaluate(() => {
      localStorage.setItem('xuande.assistantWidth', '370')
      localStorage.setItem('xuande.assistantVisible', '1')
    })
    await page.goto(url + '/?view=manuscript&book=' + book.bookId)
    await page.locator('.mobile-tabs').getByRole('button', { name: '主编' }).click()
    const cards = page.locator('.v2-chief-chat .wf-trace-card:visible').filter({ hasText: activity })
    for (const width of [320, 375, 430, 1280]) {
      await page.setViewportSize({ width, height: 844 })
      await cards.nth(1).waitFor()
      for (const card of await cards.all()) {
        const toggle = card.locator('.wf-toggle')
        if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
        const failed = card.locator('.node-failed .wf-node-row')
        if (await failed.getAttribute('aria-expanded') !== 'true') {
          await failed.focus()
          await page.keyboard.press('Enter')
        }
        await card.locator('.wf-node-detail .wf-json').waitFor()
        const metrics = await card.evaluate(el => {
          const rect = selector => el.querySelector(selector).getBoundingClientRect()
          return { width: el.clientWidth, overflow: el.scrollWidth - el.clientWidth,
            titleBottom: rect('.node-running .wf-node-label').bottom,
            activityTop: rect('.node-running .wf-node-subline.is-live').top,
            pageOverflow: document.documentElement.scrollWidth - innerWidth }
        })
        assert.ok(metrics.width > 160 && metrics.width < 480, JSON.stringify({ width, ...metrics }))
        assert.ok(metrics.overflow <= 1 && metrics.pageOverflow <= 1, JSON.stringify({ width, ...metrics }))
        assert.ok(metrics.activityTop >= metrics.titleBottom - 1, '进度应在标题的下一行')
      }
    }
  } finally { held.resolve(); await Promise.all(traces.map(trace => trace.done)) }

  const pending = orchestrator.startDraftPipeline(book, chapter.id, { applyToDraft: false })
  await pending.done
  assert.equal(scheduler.getGraph(book, pending.graphId).summary.appliedToDraft, false)
  await page.reload()
  const candidateBar = page.locator('.pending-revision-bar:visible')
  await candidateBar.getByRole('button', { name: '对照差异并应用' }).click()
  const latest = book.draft(book.chapter(chapter.id))
  book.saveDraft(chapter.id, '另一标签页保存的正文。', latest.base, latest.version)
  await diffModal.getByRole('button', { name: '确认应用修改' }).click()
  await diffModal.waitFor({ state: 'hidden' })
  assert.equal(book.draft(book.chapter(chapter.id)).text, '另一标签页保存的正文。')
  await candidateBar.getByRole('button', { name: '对照差异并应用' }).click()
  await diffModal.getByRole('button', { name: '放弃修订' }).click()
  await page.reload()
  await editor.waitFor()
  assert.equal(await editor.inputValue(), '另一标签页保存的正文。')
  assert.equal(scheduler.getGraph(book, pending.graphId).summary.resolution, 'discarded')
  assert.equal(await candidateBar.count(), 0)
  assert.deepEqual(errors, [])
  console.log(
    'XuanDe V2.0 全链路浏览器 E2E 验收通过：立项蓝图 → 导演分镜 → 方式B初稿闭环 → 统一批注局部精准修订Diff验收 → 主编对话与决议账本 → 完章静默自动资产入库与审计日志。',
  )
} catch (err) {
  try {
    if (browser) {
      const p = browser.contexts()[0]?.pages()[0]
      if (p) {
        console.error('DIAG URL:', p.url())
        console.error('DIAG WF:', await p.locator('.wf-trace-card').allInnerTexts())
        console.error('DIAG TOAST:', await p.locator('[role="status"], [role="alert"]').allInnerTexts())
        console.error('DIAG TEXTAREA:', await p.locator('textarea[aria-label="章节正文"]').inputValue().catch(() => '<missing>'))
      }
    }
  } catch {}
  throw err
} finally {
  await browser?.close()
  await app.close()
  await mock.close()
  rmSync(root, { recursive: true, force: true })
}
