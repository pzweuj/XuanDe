import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildApp } from '../apps/server/app.js'
import { gateway } from './gateway.js'
import { buildAliasMap, filterFacts, type Scene } from '../apps/server/story.js'
import { jsonResult } from '../apps/server/util.js'
import { findPythonBinary } from '../apps/server/organizer-sandbox.js'
import { AssetOrganizer } from '../apps/server/organizer.js'
import { Settings } from '../apps/server/settings.js'

test('jsonResult 兼容思考标签、内嵌代码块、未转义换行、尾逗号与前置说明', () => {
  const withThinkAndCodeBlock = `<think>先看看大纲，不要受 {占位符} 影响</think>
说明：{示例}
\`\`\`json
{
  "summary": "包含内嵌代码块的大纲",
  "notes": {
    "outline": "第一行
第二行
\`\`\`
内部代码块
\`\`\`"
  },
  "volumes": [{"name": "卷一",},],
}
\`\`\``
  const parsed = jsonResult(withThinkAndCodeBlock) as any
  assert.equal(parsed.summary, '包含内嵌代码块的大纲')
  assert.match(parsed.notes.outline, /内部代码块/)
  assert.equal(parsed.volumes.length, 1)
  assert.throws(() => jsonResult('{"summary": "被截断的开头'), /未闭合|截断/)
})

test('别名映射支持正史跨称谓匹配且严守私有认知边界', () => {
  const canonical = buildAliasMap([
    { name: '陈砚', aliases: ['小砚', '陈大人'] },
    { name: '苏晴', aliases: ['阿晴'] },
  ])
  const scene: Scene = {
    id: randomUUID(),
    pov: '陈大人',
    characters: ['阿晴'],
    time: '当晚',
    goal: '核对账册',
    topics: ['查账'],
    visible: [],
  }
  const facts: any[] = [
    {
      id: 'f1',
      chapter: 'c1',
      revision: 'r1',
      scene: 's1',
      kind: 'condition',
      subject: '小砚',
      key: '左手',
      value: '左手绑着纱布',
      evidence: '小砚左手绑着纱布',
      topics: ['查账'],
      certainty: 'explicit',
      audience: 'visible',
      action: 'set',
      windowDays: null,
      day: 0,
      status: 'accepted',
    },
    {
      id: 'f2',
      chapter: 'c1',
      revision: 'r1',
      scene: 's1',
      kind: 'knowledge',
      subject: '苏晴',
      key: '密信',
      value: '苏晴私下藏着密信',
      evidence: '苏晴把密信藏进袖口',
      topics: ['查账'],
      certainty: 'explicit',
      audience: 'private',
      action: 'set',
      windowDays: null,
      day: 0,
      status: 'accepted',
    },
  ]
  const matched = filterFacts(facts, scene, 0, canonical)
  assert.equal(matched.length, 1)
  assert.equal(matched[0].state, '左手绑着纱布')
})

test('文学资产全生命周期：词条百科、人物档案、正史台账、卷纲、检索、导出与AI安全边界', async (t) => {
  const mock = await gateway(({ payload: p }) => {
    if (p === 'OK') return 'OK'
    if (p.uploadedFiles)
      return JSON.stringify({
        summary: '已整理 1 份设定，忽略 1 份无关提示词。',
        ignoredFiles: [{ name: '改写助手.md', reason: '通用提示词模板' }],
        bookMeta: null,
        noteSources: { outline: ['全书大纲.md'] },
        notes: { world: '江南运河商帮林立。', style: '克制古典武侠风格。' },
        volumes: [{ name: '卷二 · 暗潮', summary: '主角潜入城中查账。' }],
        chapters: [{ volume: '卷二 · 暗潮', title: '第三章 暗巷来客', outline: '深夜有人送来半张旧船单。' }],
        manuscripts: [
          {
            sourceFile: 'draft-03.md',
            volume: '卷二 · 暗潮',
            title: '第三章 暗巷来客',
            mode: 'draft',
            reason: '匹配到第三章正文草稿',
          },
        ],
        characters: [
          {
            name: '周掌柜',
            aliases: ['老周'],
            role: 'supporting',
            faction: '船帮',
            status: 'active',
            tags: ['线人'],
            identity: '茶棚老掌柜',
            appearance: '微胖留须',
            personality: '圆滑谨慎',
            motivation: '保住茶棚',
            relationships: '暗中照应林远',
            background: '十年前沉船案的知情人。',
          },
        ],
        lore: [
          {
            title: '半张旧船单',
            category: 'item',
            aliases: ['船单'],
            tags: ['线索'],
            summary: '盖有前朝盐运使司残印的半张货单。',
            content: '记录了十年前沉船货物的真实去向。',
            relatedCharacters: ['林远'],
            visibility: 'secret',
          },
        ],
      })
    if (p.task?.includes('按实际正文分场'))
      return JSON.stringify([{ start: p.text.slice(0, 6), time: '开篇', pov: '林远' }])
    if (p.parts) return JSON.stringify({ facts: [], uses: [] })
    if (p.task?.includes('每场'))
      return JSON.stringify([
        {
          id: randomUUID(),
          pov: '林远',
          time: '当天',
          goal: '在黑水渡查看旧船票',
          characters: ['苏晴'],
          topics: ['黑水渡', '船票'],
          visible: ['柜台后的账本'],
        },
      ])
    if (p.allowedEdits) return '[]'
    if (p.scene) return '林远立在黑水渡的雨棚下，袖口沾着潮气。'
    return '可以先把渡口的气氛压低，再切入对白。'
  })
  const tmp = mkdtempSync(join(tmpdir(), 'xuande-assets-'))
  const service = await buildApp(join(tmp, 'data'), 'asset-password')
  t.after(async () => {
    await service.app.close()
    await mock.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  const { app, jobs } = service
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'asset-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  async function req(path: string, method: any = 'GET', payload?: any, expected = 200) {
    const r = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(r.statusCode, expected, path + ' ' + r.body)
    return r.headers['content-type']?.includes('json') ? r.json() : r.body
  }

  // Gateway & Model setup + delete guard
  const { id: g1 } = await req('/settings/gateways', 'POST', {
    name: '主网关',
    url: mock.url,
    protocol: 'chat',
    key: 'k',
  })
  const { id: g2 } = await req('/settings/gateways', 'POST', {
    name: '备用网关',
    url: mock.url,
    protocol: 'chat',
  })
  const { id: m1 } = await req('/settings/models', 'POST', {
    gateway: g1,
    name: '主模型',
    model: 'demo',
    prompt: '',
    timeoutSec: 900,
  })
  const initSettings = await req('/settings')
  assert.equal(initSettings.models[0].timeoutSec, 900)
  assert.ok(initSettings.agents.organizer?.defaultPrompt)
  assert.equal(initSettings.agents.writer?.thinkingLevel, 'high')
  assert.equal(initSettings.agents.organizer?.thinkingLevel, 'high')
  assert.equal(initSettings.bindings.organizer, m1)
  await req('/settings/agents/writer', 'PUT', { thinkingLevel: 'medium' })
  assert.equal((await req('/settings')).agents.writer.thinkingLevel, 'medium')
  const { id: m2 } = await req('/settings/models', 'POST', {
    gateway: g2,
    name: '临时模型',
    model: 'demo',
    prompt: '',
  })
  const m2Entry = (await req('/settings')).models.find((x: any) => x.id === m2)
  assert.equal(m2Entry?.timeoutSec, 1200)
  await req('/settings/gateways/' + g2, 'DELETE', undefined, 409)
  await req('/settings/models/' + m2, 'DELETE')
  await req('/settings/gateways/' + g2, 'DELETE')
  assert.equal((await req('/settings')).models.length, 1)
  assert.equal((await req('/settings')).bindings.writer, m1)

  // Book metadata, rename & volume summary
  const { id: bid } = await req('/books', 'POST', { title: '潮声' })
  const bp = '/books/' + bid
  await req(bp, 'PUT', {
    title: '潮声录',
    genre: '历史悬疑',
    synopsis: '一条渡口引发的十年旧案。',
    targetWords: 200000,
    chapterTargetWords: 3000,
    chapterWordTolerance: 20,
  })
  await req(bp + '/volumes', 'PUT', { name: '第一卷', summary: '雨夜渡口起事，引出旧船票。' })
  const c1 = await req(bp + '/chapters', 'POST', { title: '雨夜渡口', volume: '第一卷' })
  const c2 = await req(bp + '/chapters', 'POST', { title: '账房风波', volume: '第一卷' })
  await req(bp + '/chapters/' + c2.id + '/target-words', 'PUT', { targetWords: 2000 })
  await req(bp + '/chapters/' + c1.id + '/draft', 'PUT', {
    text: '林远走进黑水渡，把旧船票压在茶盏底下。',
    base: '',
    version: '',
  })

  // Character cards with extended fields + delete
  const charId1 = randomUUID()
  const charId2 = randomUUID()
  await req(bp + '/characters/' + charId1, 'PUT', {
    version: '',
    name: '林远',
    aliases: ['小林'],
    role: 'protagonist',
    faction: '渡口船帮',
    status: 'active',
    tags: ['视角人物'],
    identity: '经验老到的船工',
    appearance: '左手虎口有旧茧',
    personality: '寡言克制，语速缓慢',
    motivation: '查清十年前沉船真相',
    relationships: '与苏晴互相试探',
    background: '绝密背景：林远其实是当年幸存的船主之子',
  })
  await req(bp + '/characters/' + charId2, 'PUT', {
    version: '',
    name: '路人甲',
    identity: '茶博士',
    appearance: '',
    personality: '',
    motivation: '',
    relationships: '',
    background: '',
  })
  await req(bp + '/characters/' + charId2, 'DELETE')

  // Structured Lore entries: one public, one secret
  const lorePub = randomUUID()
  const loreSec = randomUUID()
  await req(bp + '/lore/' + lorePub, 'PUT', {
    version: '',
    title: '黑水渡',
    category: 'location',
    aliases: ['老渡口'],
    tags: ['北方'],
    summary: '雾气常年不散的古渡口，木栈道湿滑。',
    content: '黑水渡建于前朝，每逢涨潮木桩作响。',
    relatedCharacters: ['林远'],
    visibility: 'public',
  })
  await req(bp + '/lore/' + loreSec, 'PUT', {
    version: '',
    title: '船票暗纹',
    category: 'plot',
    aliases: ['船票'],
    tags: ['伏笔'],
    summary: '船票背面藏着叛徒名单的密码。',
    content: '绝密剧透：密码指向知府幕僚。',
    relatedCharacters: ['林远'],
    visibility: 'secret',
  })

  // Manual canon fact + edit + rejected fact exclusion from planner
  const f1 = await req(bp + '/facts', 'POST', {
    chapter: c1.id,
    kind: 'possession',
    subject: '小林',
    key: '旧船票',
    value: '揣着一张浸水泛黄的旧船票',
    evidence: '把旧船票压在茶盏底下',
    topics: ['船票'],
    audience: 'visible',
  })
  const fBad = await req(bp + '/facts', 'POST', {
    chapter: c1.id,
    kind: 'event',
    subject: '林远',
    key: '错误记录',
    value: '不应出现在策划里的已排除错误事实',
    evidence: '测试排除',
    topics: [],
    audience: 'visible',
  })
  await req(bp + '/facts/' + fBad.id, 'PUT', { status: 'rejected' })
  assert.equal((await req(bp + '/facts')).length, 2)

  // Finalize & archive c1 so c2 can run AI workflows
  const d1 = await req(bp + '/chapters/' + c1.id)
  const fin = await req(bp + '/chapters/' + c1.id + '/finalize', 'POST', d1.draft)
  await jobs.tail
  assert.equal((await req(bp + '/jobs/' + fin.run)).status, 'done')

  // Planner receives volumeSummary, lore, and excludes rejected facts
  const discuss = await req(bp + '/chapters/' + c2.id + '/jobs', 'POST', {
    kind: 'discuss',
    instruction: '这一章节奏怎么铺？',
  })
  await jobs.tail
  const planJob = await req(bp + '/chapters/' + c2.id + '/jobs', 'POST', {
    kind: 'plan',
    instruction: '安排一场渡口查船票',
  })
  await jobs.tail
  const planResult = await req(bp + '/jobs/' + planJob.id)
  const plannerCall = mock.calls.find((c) => c.payload?.volumeSummary === '雨夜渡口起事，引出旧船票。')
  assert.ok(plannerCall, 'planner should receive volumeSummary')
  assert.equal(plannerCall.payload.chapterWordBudget?.target, 2000)
  assert.equal(plannerCall.payload.chapterWordBudget?.min, 1600)
  assert.equal(plannerCall.payload.chapterWordBudget?.max, 2400)
  assert.equal(plannerCall.payload.lore.length, 2)
  assert.doesNotMatch(JSON.stringify(plannerCall.payload.priorFacts), /已排除错误事实/)

  // Discussion thread API
  const thread = await req(bp + '/chapters/' + c2.id + '/discussions')
  assert.equal(thread.length, 1)
  assert.equal(thread[0].instruction, '这一章节奏怎么铺？')
  assert.match(thread[0].reply, /气氛压低/)

  // Writer receives public character traits, public matching lore, alias-matched possession, and ZERO secrets!
  await req(bp + '/chapters/' + c2.id + '/scenes', 'PUT', planResult.result.scenes)
  const writeJob = await req(bp + '/chapters/' + c2.id + '/jobs', 'POST', { kind: 'write' })
  await jobs.tail
  assert.equal((await req(bp + '/jobs/' + writeJob.id)).status, 'done')
  const writerCall = mock.calls.find((c) => c.payload?.scene?.goal?.includes('黑水渡'))
  assert.ok(writerCall, 'writer should be called')
  assert.equal(writerCall.payload.scene.wordBudget?.target, 2000)
  assert.equal(writerCall.payload.scene.wordBudget?.min, 1600)
  assert.equal(writerCall.payload.scene.wordBudget?.max, 2400)
  assert.match(writerCall.raw, /左手虎口有旧茧/)
  assert.match(writerCall.raw, /雾气常年不散的古渡口/)
  assert.match(writerCall.raw, /浸水泛黄的旧船票/)
  assert.doesNotMatch(writerCall.raw, /绝密背景|绝密剧透|叛徒名单/)

  // Continuity reviewer receives characterCards & lore
  await req(bp + '/chapters/' + c2.id + '/draft', 'PUT', {
    text: '林远立在黑水渡。',
    base: '',
    version: '',
  })
  await req(bp + '/chapters/' + c2.id + '/jobs', 'POST', { kind: 'review' })
  await jobs.tail
  const contCall = mock.calls.find((c) => c.payload?.characterCards && c.payload?.allowedEdits)
  assert.ok(contCall, 'continuity reviewer should receive characterCards and lore')
  assert.equal(contCall.payload.lore.length, 2)

  // Timeline, Global Search, Export, Move/Rename Volume, Delete Chapter & Book
  const tl = await req(bp + '/timeline')
  assert.equal(tl.length, 2)
  assert.equal(tl[0].spans.length, 1)

  const hits = await req(bp + '/search?q=' + encodeURIComponent('黑水渡'))
  assert.ok(hits.some((h: any) => h.type === 'chapter'))
  assert.ok(hits.some((h: any) => h.type === 'lore'))

  const exportedMd = await req(bp + '/export?format=md')
  assert.match(exportedMd, /# 潮声录/)
  assert.match(exportedMd, /## 第一卷/)
  assert.match(exportedMd, /旧船票压在茶盏底下/)

  // AI Asset Organizer: upload scattered files + draft prose, poll plan, and apply selectively
  const draftContent = '巷口雨声淅沥，周掌柜把半张旧船单从门缝塞了进来。'
  const orgFiles = [
    { name: '设定.md', content: '卷二：暗潮；周掌柜是知情人；半张旧船单。' },
    { name: '全书大纲.md', content: '# 全书大纲\n\n第一卷渡口起事，第二卷暗潮涌动。' },
    { name: 'draft-03.md', content: draftContent },
    { name: '改写助手.md', content: '# Role: 编辑助手' },
  ]
  const orgStart = await req(bp + '/organize-assets/plan', 'POST', {
    files: orgFiles,
    instruction: '忽略提示词模板，把草稿放进工作稿',
  })
  let orgState = await req(bp + '/organize-assets/' + orgStart.id)
  for (let i = 0; i < 40 && orgState.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 50))
    orgState = await req(bp + '/organize-assets/' + orgStart.id)
  }
  assert.equal(orgState.status, 'done')
  assert.equal(orgState.activity?.phase, 'done')
  assert.equal(orgState.activity?.timeoutSec, 900)
  assert.equal(orgState.activity?.thinkingLevel, 'high')
  assert.ok(orgState.activity?.events?.length >= 2)
  assert.equal(orgState.plan.ignoredFiles.length, 1)
  assert.equal(orgState.plan.volumes[0].name, '卷二 暗潮')
  const applied = await req(bp + '/organize-assets/apply', 'POST', {
    noteMode: 'merge',
    files: orgFiles,
    plan: orgState.plan,
  })
  assert.equal(applied.volumesSaved, 1)
  assert.equal(applied.chaptersCreated, 1)
  assert.equal(applied.outlinesSaved, 1)
  assert.equal(applied.manuscriptsSaved, 1)
  assert.equal(applied.charactersSaved, 1)
  assert.equal(applied.loreSaved, 1)
  const bookOrganized = await req(bp)
  assert.ok(bookOrganized.characters.some((c: any) => c.name === '周掌柜'))
  assert.ok(bookOrganized.lore.some((l: any) => l.title === '半张旧船单' && l.visibility === 'secret'))
  const ch3 = bookOrganized.chapters.find((c: any) => c.title === '第三章 暗巷来客')
  assert.ok(ch3 && ch3.hasOutline)
  const ch3Detail = await req(bp + '/chapters/' + ch3.id)
  assert.equal(ch3Detail.draft.text, draftContent)
  assert.match(bookOrganized.notes.world, /江南运河商帮林立/)
  assert.match(bookOrganized.notes.outline, /第二卷暗潮涌动/)

  // Delete manual fact & lore & chapter & book
  await req(bp + '/facts/' + f1.id, 'DELETE')
  await req(bp + '/lore/' + loreSec, 'DELETE')
  await req(bp + '/volumes/rename', 'PUT', { oldName: '第一卷', newName: '上卷' })
  await req(bp + '/chapters/' + c2.id, 'DELETE')
  const bookAfter = await req(bp)
  assert.equal(bookAfter.chapters.length, 2)
  assert.equal(bookAfter.chapters[0].volume, '上卷')
  assert.equal(bookAfter.lore.length, 2)

  await req(bp, 'DELETE')
  assert.equal((await req('/books')).length, 0)
})

test('收件箱整理一次性 Python 沙箱：160 章完整大纲逐字无损切分、环境隔离与任务结束后彻底销毁', async (t) => {
  if (!findPythonBinary()) {
    t.skip('Python 3 not available in test environment')
    return
  }

  // Generate a complete 160-chapter outline across 5 volumes (~45k chars)
  const expectedOutlines = new Map<string, string>()
  const sections: string[] = ['# 《山河长卷》全书 160 章完整大纲\n']
  for (let v = 1; v <= 5; v++) {
    sections.push(`## 第${v}卷 风起云涌${v}\n本卷主线：第${v}卷跨越三州风云，层层推进主角布局。`)
    for (let j = 1; j <= 32; j++) {
      const num = (v - 1) * 32 + j
      const title = `第${num}章 卷${v}风云之${j}`
      const outline = [
        `核心事件：第${num}章主角在城西茶楼拦截密使，夺回编号#${num}的铜符，并借机试探幕后旧党。`,
        `关键细节：保留原始细节标记 VERBATIM_MARKER_${num}，严禁被模型改写或缩略。`,
        `章末悬念：灯灭之际，窗外传来第${num}声更鼓，旧账册最后一页缺角。`,
      ].join('\n')
      expectedOutlines.set(title, outline)
      sections.push(`### ${title}\n${outline}`)
    }
  }
  const hugeOutline = sections.join('\n\n')
  assert.ok(hugeOutline.length > 15_000)

  const sandboxesBefore = new Set(
    readdirSync(tmpdir()).filter((n) => n.startsWith('xuande-org-')),
  )

  const sseChunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
    'data: ' +
    JSON.stringify({
      id: 'chatcmpl-org-py',
      object: 'chat.completion.chunk',
      model: 'org-py-model',
      choices: [{ index: 0, delta, finish_reason }],
    }) +
    '\n\n'

  let sawLeak = true
  let sawTraversalBlocked = false
  let pyValidatedChapters = 0

  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const messages = body.messages ?? []
    const last = messages.at(-1)
    const toolMsgs = messages.filter((m: any) => m.role === 'tool')
    const textOf = (c: any) =>
      Array.isArray(c) ? c.map((x: any) => x.text ?? '').join('') : String(c ?? '')

    res.writeHead(200, { 'Content-Type': 'text/event-stream' })

    // Turn 1: inspect inbox file + attempt path traversal check
    if (toolMsgs.length === 0) {
      assert.ok(
        Array.isArray(body.tools) && body.tools.some((x: any) => x.function?.name === 'run_python'),
        'organizer should receive run_python tool',
      )
      res.write(
        sseChunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_read_outline',
              type: 'function',
              function: {
                name: 'read_inbox_file',
                arguments: JSON.stringify({ path: 'inbox/160章大纲.md', startLine: 1, lineCount: 30 }),
              },
            },
            {
              index: 1,
              id: 'call_read_escape',
              type: 'function',
              function: {
                name: 'read_inbox_file',
                arguments: JSON.stringify({ path: '../outside.txt' }),
              },
            },
          ],
        }),
      )
      res.write(sseChunk({}, 'tool_calls'))
      res.end('data: [DONE]\n\n')
      return
    }

    // Turn 2: run real Python script in sandbox to parse ALL 160 chapters losslessly into plan.json!
    if (toolMsgs.length === 2) {
      const escapeText = textOf(toolMsgs[1].content)
      sawTraversalBlocked = /禁止访问/.test(escapeText)
      const pyScript = `
import json, os, re
from pathlib import Path

assert 'XUANDE_PASSWORD' not in os.environ, 'secret leaked!'
text = Path('inbox/160章大纲.md').read_text(encoding='utf-8')
volumes = []
chapters = []
cur_vol = '第一卷'
cur_ch = None
cur_lines = []

def flush():
    global cur_ch, cur_lines
    if cur_ch is not None:
        chapters.append({'volume': cur_vol, 'title': cur_ch, 'outline': '\\n'.join(cur_lines).strip()})
        cur_ch = None
        cur_lines = []

for line in text.splitlines():
    m_vol = re.match(r'^##\\s+(.+)$', line)
    m_ch = re.match(r'^###\\s+(.+)$', line)
    if m_vol:
        flush()
        cur_vol = m_vol.group(1).strip()
        volumes.append({'name': cur_vol, 'summary': ''})
    elif m_ch:
        flush()
        cur_ch = m_ch.group(1).strip()
    elif cur_ch is not None:
        cur_lines.append(line)
    elif volumes and line.startswith('本卷主线：'):
        volumes[-1]['summary'] = line
flush()

plan = {
    'summary': f'Python 沙箱逐字无损解析了 {len(volumes)} 卷、{len(chapters)} 章完整小纲',
    'noteSources': {'outline': ['160章大纲.md']},
    'volumes': volumes,
    'chapters': chapters,
}
Path('plan.json').write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding='utf-8')
print('ENV_OK', len(volumes), len(chapters))
`
      res.write(
        sseChunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_py_parse',
              type: 'function',
              function: {
                name: 'run_python',
                arguments: JSON.stringify({ code: pyScript }),
              },
            },
          ],
        }),
      )
      res.write(sseChunk({}, 'tool_calls'))
      res.end('data: [DONE]\n\n')
      return
    }

    // Turn 3: check run_python validation result & finish with concise confirmation (NOT echoing 160 chapters!)
    const pyResult = JSON.parse(textOf(last.content))
    sawLeak = !String(pyResult.stdout).includes('ENV_OK')
    pyValidatedChapters = pyResult.planValidation?.chapters ?? 0
    assert.equal(pyResult.exitCode, 0, pyResult.stderr)
    assert.equal(pyResult.planValidation?.valid, true, JSON.stringify(pyResult))
    assert.equal(pyResult.planValidation?.chapters, 160)
    res.write(
      sseChunk({
        role: 'assistant',
        content: '已通过临时 Python 沙箱将全部 160 章完整小纲逐字无损写入 plan.json。',
      }),
    )
    res.write(sseChunk({}, 'stop'))
    res.end('data: [DONE]\n\n')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const mockUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'

  const prevPwdEnv = process.env.XUANDE_PASSWORD
  process.env.XUANDE_PASSWORD = 'super-secret-env-value'
  const tmp = mkdtempSync(join(tmpdir(), 'xuande-py-test-'))
  const service = await buildApp(join(tmp, 'data'), 'org-py-password')
  t.after(async () => {
    if (prevPwdEnv === undefined) delete process.env.XUANDE_PASSWORD
    else process.env.XUANDE_PASSWORD = prevPwdEnv
    server.closeAllConnections()
    server.close()
    await service.app.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  const { app } = service
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'org-py-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  async function req(path: string, method: any = 'GET', payload?: any, expected = 200) {
    const r = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(r.statusCode, expected, path + ' ' + r.body)
    return r.json()
  }

  const { id: gid } = await req('/settings/gateways', 'POST', {
    name: 'PyOrg网关',
    url: mockUrl,
    protocol: 'chat',
  })
  await req('/settings/models', 'POST', {
    gateway: gid,
    name: '整理模型',
    model: 'org-py-model',
    prompt: '',
  })
  const { id: bid } = await req('/books', 'POST', { title: '山河长卷' })
  const bp = '/books/' + bid

  const started = await req(bp + '/organize-assets/plan', 'POST', {
    files: [{ name: '160章大纲.md', content: hugeOutline }],
    instruction: '完整保留全部 160 章小纲，不要节选或改写',
  })
  let state = await req(bp + '/organize-assets/' + started.id)
  for (let i = 0; i < 80 && state.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 50))
    state = await req(bp + '/organize-assets/' + started.id)
  }

  assert.equal(state.status, 'done', state.error)
  assert.equal(sawTraversalBlocked, true, 'path traversal outside sandbox must be blocked')
  assert.equal(sawLeak, false, 'server secrets must not leak into python sandbox env')
  assert.equal(pyValidatedChapters, 160)
  assert.equal(state.plan.volumes.length, 5)
  assert.equal(state.plan.chapters.length, 160)
  assert.equal(state.plan.chapters[0].outline, expectedOutlines.get('第1章 卷1风云之1'))
  assert.equal(state.plan.chapters[79].outline, expectedOutlines.get('第80章 卷3风云之16'))
  assert.equal(state.plan.chapters[159].outline, expectedOutlines.get('第160章 卷5风云之32'))
  assert.equal(state.plan.notes.outline, hugeOutline)

  // Verify ephemeral sandbox directory was destroyed immediately after job completion!
  const sandboxesAfter = readdirSync(tmpdir()).filter((n) => n.startsWith('xuande-org-'))
  const leakedDirs = sandboxesAfter.filter((n) => !sandboxesBefore.has(n))
  assert.deepEqual(leakedDirs, [], 'ephemeral sandbox directory MUST be destroyed immediately')

  // Apply all 160 chapters to book with jobId so the bulky plan is released immediately from memory!
  const applied = await req(bp + '/organize-assets/apply', 'POST', {
    jobId: started.id,
    noteMode: 'replace',
    plan: state.plan,
    files: [],
  })
  assert.equal(applied.volumesSaved, 5)
  assert.equal(applied.chaptersCreated, 160)
  assert.equal(applied.outlinesSaved, 160)
  // After apply with jobId, the completed job plan must be evicted immediately
  await req(bp + '/organize-assets/' + started.id, 'GET', undefined, 404)
  const bookFinal = await req(bp)
  assert.equal(bookFinal.chapters.length, 160)
  const ch160 = bookFinal.chapters.find((c: any) => c.title === '第160章 卷5风云之32')
  assert.ok(ch160)
  const ch160Detail = await req(bp + '/chapters/' + ch160.id)
  assert.equal(ch160Detail.outline, expectedOutlines.get('第160章 卷5风云之32'))

  // Test volume/chapter natural auto-sorting, deleteVolume (empty / move / delete_chapters), and batch chapter delete!
  const { id: sortBid } = await req('/books', 'POST', { title: '排序与删卷测试' })
  const sbp = '/books/' + sortBid
  await req(sbp + '/volumes', 'PUT', { name: '卷四 终局', summary: '第四卷' })
  await req(sbp + '/volumes', 'PUT', { name: '卷一 起势', summary: '第一卷' })
  await req(sbp + '/volumes', 'PUT', { name: '卷三 劫难', summary: '第三卷' })
  await req(sbp + '/volumes', 'PUT', { name: '卷二 暗流', summary: '第二卷' })
  await req(sbp + '/volumes', 'PUT', { name: '卷三 重复空卷', summary: '' })
  await req(sbp + '/chapters', 'POST', { title: '第10章 风暴', volume: '卷一 起势' })
  await req(sbp + '/chapters', 'POST', { title: '第2章 初逢', volume: '卷一 起势' })
  const ch100 = await req(sbp + '/chapters', 'POST', { title: '第100章 尾声前夜', volume: '卷四 终局' })
  await req(sbp + '/chapters', 'POST', { title: '第1章 启程', volume: '卷一 起势' })
  const ch5 = await req(sbp + '/chapters', 'POST', { title: '第5章 暗巷', volume: '卷一 起势' })
  await req(sbp + '/chapters', 'POST', { title: '第41章 远行', volume: '卷二 暗流' })
  await req(sbp + '/chapters', 'POST', { title: '第81章 迷雾', volume: '卷三 劫难' })

  const sortRes = await req(sbp + '/sort', 'POST')
  assert.ok(sortRes.movedChapters > 0)
  const sortedBook = await req(sbp)
  assert.deepEqual(
    sortedBook.volumes.map((v: any) => v.name),
    ['卷一 起势', '卷二 暗流', '卷三 劫难', '卷三 重复空卷', '卷四 终局'],
  )
  assert.deepEqual(
    sortedBook.chapters.map((c: any) => c.title),
    ['第1章 启程', '第2章 初逢', '第5章 暗巷', '第10章 风暴', '第41章 远行', '第81章 迷雾', '第100章 尾声前夜'],
  )

  // Delete empty duplicate volume
  await req(sbp + '/volumes/delete', 'POST', { name: '卷三 重复空卷', mode: 'empty' })
  assert.equal((await req(sbp)).volumes.some((v: any) => v.name === '卷三 重复空卷'), false)

  // Non-empty volume refuses empty-only delete
  await req(sbp + '/volumes/delete', 'POST', { name: '卷四 终局', mode: 'empty' }, 409)

  // Move volume chapters to another volume and delete volume
  const moveDel = await req(sbp + '/volumes/delete', 'POST', {
    name: '卷四 终局',
    mode: 'move',
    targetVolume: '卷三 劫难',
  })
  assert.equal(moveDel.movedChapters, 1)
  const afterMove = await req(sbp)
  assert.equal(afterMove.volumes.some((v: any) => v.name === '卷四 终局'), false)
  assert.equal(afterMove.chapters.find((c: any) => c.id === ch100.id)?.volume, '卷三 劫难')

  // Cascade delete a non-empty volume with all its chapters
  const cascadeDel = await req(sbp + '/volumes/delete', 'POST', {
    name: '卷三 劫难',
    mode: 'delete_chapters',
  })
  assert.equal(cascadeDel.deletedChapters, 2)
  assert.equal((await req(sbp)).volumes.some((v: any) => v.name === '卷三 劫难'), false)

  // Batch delete chapters
  const batchRes = await req(sbp + '/chapters/batch-delete', 'POST', { ids: [ch5.id] })
  assert.equal(batchRes.deleted, 1)
  assert.equal((await req(sbp)).chapters.some((c: any) => c.id === ch5.id), false)
})

test('AssetOrganizer 按 TTL 自动过期并限制已完成任务驻留上限且不淘汰运行中任务', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-org-mem-'))
  const settings = new Settings(dir, 'testpassword')
  const org = new AssetOrganizer(settings, undefined, {
    maxJobs: 3,
    ttlMs: 60_000,
    sweepIntervalMs: 0,
  })
  try {
    const jobsMap = (org as any).jobs as Map<string, any>
    const controllersMap = (org as any).controllers as Map<string, AbortController>
    const base = 1_700_000_000_000

    const makeJob = (id: string, status: 'running' | 'done' | 'failed', finishedAt?: number) => ({
      id,
      bookId: 'book-1',
      status,
      stage: '',
      error: '',
      plan: { summary: 'x'.repeat(1024), ignoredFiles: [], volumes: [], chapters: [], manuscripts: [], characters: [], lore: [] },
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      activity: { startedAt: base, phase: status, role: 'organizer', model: 'm', protocol: 'chat', timeoutSec: 60, thinkingChars: 0, outputChars: 0, thinkingPreview: '', events: [] },
      created: base,
      finishedAt,
    })

    const runningId = randomUUID()
    const expiredId = randomUUID()
    const done1 = randomUUID()
    const done2 = randomUUID()
    const done3 = randomUUID()

    jobsMap.set(runningId, makeJob(runningId, 'running'))
    controllersMap.set(runningId, new AbortController())
    jobsMap.set(expiredId, makeJob(expiredId, 'done', base))
    jobsMap.set(done1, makeJob(done1, 'done', base + 50_000))
    jobsMap.set(done2, makeJob(done2, 'done', base + 55_000))
    jobsMap.set(done3, makeJob(done3, 'done', base + 58_000))

    // Running job cannot be released manually while active
    assert.equal(org.releaseJob('book-1', runningId), false)

    // At base + 70_000: expiredId is past 60s TTL; remaining 4 jobs exceed maxJobs=3 -> oldest done (done1) evicted, runningId preserved!
    const removed = org.pruneJobs(base + 70_000)
    assert.equal(removed, 2)
    assert.equal(jobsMap.has(expiredId), false)
    assert.equal(jobsMap.has(done1), false)
    assert.equal(jobsMap.has(runningId), true)
    assert.equal(jobsMap.has(done2), true)
    assert.equal(jobsMap.has(done3), true)
    assert.equal(org.jobCount(), 3)

    // Manual release immediately frees completed job & plan
    assert.equal(org.releaseJob('book-1', done2), true)
    assert.equal(jobsMap.has(done2), false)
    assert.equal(org.releaseJob('wrong-book', done3), false)
    assert.equal(jobsMap.has(done3), true)
  } finally {
    org.close()
    settings.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
