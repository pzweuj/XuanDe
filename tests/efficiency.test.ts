import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { Library, wordCount } from '../apps/server/storage.js'
import { diffText } from '../apps/web/diff.js'
import {
  buildArchiveExtractionUnits,
  buildArchiveSources,
  buildPlannerPayload,
  compactChapterIndex,
  compactFacts,
  reviewAssetsForChunks,
  resolveArchiveSegments,
  splitReviewChunks,
  verifyFacts,
} from '../apps/server/context.js'
import { buildApp } from '../apps/server/app.js'
import { gateway } from './gateway.js'
import { runAgent, systemText } from '../apps/server/runtime-pi.js'
import { capThinkingLevel, defaultRoleThinking } from '../apps/server/settings.js'
import { normalizeLoreCategory, normalizeProposalData } from '../apps/server/story.js'

test('Library LRU 缓存有界淘汰与历史任务裁剪控制内存与库体积', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-lru-'))
  const lib = new Library(dir, 2)
  t.after(() => {
    lib.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const b1 = lib.create('书一')
  const b2 = lib.create('书二')
  lib.isBusy = (bid) => bid === b1.id
  const b3 = lib.create('书三')
  // b1 is busy so b2 gets evicted instead of b1; cache size stays capped at 2.
  assert.equal(lib.cache.size, 2)
  assert.ok(lib.cache.has(b1.id))
  assert.ok(lib.cache.has(b3.id))
  assert.ok(!lib.cache.has(b2.id))
  // Evicted book can still be transparently reopened.
  assert.equal(lib.get(b2.id).title, '书二')

  // Verify pruneRuns drops old calls payloads while retaining recent ones.
  const book = lib.get(b1.id)
  const ch = book.add('第一章', '第一卷')
  for (let i = 0; i < 6; i++) {
    const rid = randomUUID()
    book.db
      .prepare("INSERT INTO runs(id,chapter,kind,status,input,created) VALUES(?,?,'discuss','done','{}',?)")
      .run(rid, ch.id, i)
    book.db
      .prepare("INSERT INTO calls(run,role,profile,instructions,material,tools) VALUES(?,'planner','{}','sys','mat','[]')")
      .run(rid)
  }
  book.pruneRuns(ch.id, 4, 2)
  const runsCount = Number(book.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE chapter=?').get(ch.id)?.n)
  const callsCount = Number(book.db.prepare('SELECT COUNT(*) AS n FROM calls').get()?.n)
  assert.equal(runsCount, 4)
  assert.equal(callsCount, 2)
})

test('长篇超预算自适应上下文压缩、状态去重与前缀缓存键顺序', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-compact-'))
  const lib = new Library(dir, 2)
  t.after(() => {
    lib.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id: bid } = lib.create('大长篇')
  const book = lib.get(bid)
  const c1 = book.add('第一章', '第一卷')
  const c2 = book.add('第二章', '第一卷')

  // Save 1 mentioned character + 1 off-screen character with huge background
  book.saveCharacter(
    randomUUID(),
    {
      name: '林远',
      aliases: [],
      role: 'protagonist',
      faction: '船帮',
      status: 'active',
      tags: [],
      identity: '船工',
      appearance: '虎口有茧',
      personality: '寡言',
      motivation: '查案',
      relationships: '',
      background: '林远的完整详细背景，必须完整保留。',
    },
    '',
  )
  book.saveCharacter(
    randomUUID(),
    {
      name: '远方配角',
      aliases: [],
      role: 'supporting',
      faction: '京城',
      status: 'active',
      tags: [],
      identity: '御史',
      appearance: '长须',
      personality: '严厉',
      motivation: '',
      relationships: '',
      background: '超长离场配角背景：' + '京城旧事'.repeat(200),
    },
    '',
  )
  book.saveLore(
    randomUUID(),
    {
      title: '离场秘境',
      category: 'location',
      aliases: [],
      tags: [],
      summary: '遥远南方的禁地。',
      content: '详细历史：' + '禁地传说'.repeat(200),
      relatedCharacters: [],
      visibility: 'public',
    },
    '',
  )

  // Add superseded manual facts for same key -> compactFacts should keep only latest active state
  book.addManualFact({
    chapter: c1.id,
    kind: 'condition',
    subject: '林远',
    key: '伤势',
    value: '旧伤未愈',
    evidence: '初章旧伤',
    topics: [],
    certainty: 'explicit',
    audience: 'visible',
    action: 'set',
    windowDays: null,
  })
  book.addManualFact({
    chapter: c1.id,
    kind: 'condition',
    subject: '林远',
    key: '伤势',
    value: '已结痂好转',
    evidence: '二场好转',
    topics: [],
    certainty: 'explicit',
    audience: 'visible',
    action: 'set',
    windowDays: null,
  })

  const deduped = compactFacts(book.facts(c2.id))
  assert.equal(deduped.length, 1)
  assert.equal(deduped[0].value, '已结痂好转')

  const payload = buildPlannerPayload(book, c2.id, {
    task: '讨论作者的问题',
    intent: '写林远在渡口查案',
    scenes: [],
    history: [],
    previous: '',
    compactBudget: 500, // Force compaction mode
  })

  // Prefix cache stability: static notes/characterCards precede volatile intent/task
  const keys = Object.keys(payload)
  assert.ok(keys.indexOf('characterCards') < keys.indexOf('intent'))
  assert.ok(keys.indexOf('lore') < keys.indexOf('task'))
  assert.ok(payload.assetHint, 'should include tool hint when compacted')

  const cards = payload.characterCards as any[]
  const linyuan = cards.find((c) => c.name === '林远')
  const offscreen = cards.find((c) => c.name === '远方配角')
  assert.match(linyuan.background, /必须完整保留/)
  assert.equal(offscreen.background, undefined, 'off-screen character background should be compacted')
  assert.equal(offscreen.identity, '御史')
  const loreList = payload.lore as any[]
  assert.equal(loreList[0].content, undefined, 'off-screen lore content should be compacted')
  assert.equal(loreList[0].summary, '遥远南方的禁地。')
})

test('Pi Prompt Cache 命中统计透传到任务结果并开启流式缓冲', async (t) => {
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'u1',
          object: 'chat.completion.chunk',
          model: 'cache-demo',
          choices: [{ index: 0, delta: { role: 'assistant', content: '可以先压低氛围，再切入对白。' }, finish_reason: null }],
        }) +
        '\n\n',
    )
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'u1',
          object: 'chat.completion.chunk',
          model: 'cache-demo',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 180,
            total_tokens: 1380,
            prompt_tokens_details: { cached_tokens: 900 },
          },
        }) +
        '\n\n',
    )
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const mockUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
  const tmp = mkdtempSync(join(tmpdir(), 'xuande-cache-'))
  const service = await buildApp(join(tmp, 'data'), 'cache-password')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await service.app.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  const { app, jobs } = service
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'cache-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (path: string, method: any = 'GET', payload?: any) => {
    const r = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(r.statusCode, 200, path + ' ' + r.body)
    return r.json()
  }
  const { id: gid } = await req('/settings/gateways', 'POST', {
    name: 'Cache网关',
    url: mockUrl,
    protocol: 'chat',
  })
  await req('/settings/models', 'POST', { gateway: gid, name: '模型', model: 'cache-demo', prompt: '' })
  const { id: bid } = await req('/books', 'POST', { title: '缓存测试' })
  const ch = await req(`/books/${bid}/chapters`, 'POST', { title: '第一章', volume: '第一卷' })
  const { id: rid } = await req(`/books/${bid}/chapters/${ch.id}/jobs`, 'POST', {
    kind: 'discuss',
    instruction: '测试缓存',
  })
  await jobs.tail
  const detail = await req(`/books/${bid}/jobs/${rid}`)
  assert.equal(detail.status, 'done')
  assert.equal(detail.result.usage.cacheRead, 900)
  assert.equal(detail.result.usage.output, 180)
  assert.equal(detail.result.usage.input, 300)
  assert.equal(jobs.liveStreams.size, 0, 'liveStreams should be freed after job finishes')

  // Verify single-roundtrip /assistant endpoint returns compact calls while full /jobs/:rid retains materials
  const assistant = await req(`/books/${bid}/chapters/${ch.id}/assistant`)
  assert.equal(assistant.runs.length, 1)
  assert.equal(assistant.discussions.length, 1)
  assert.equal(assistant.latest.id, rid)
  assert.ok(assistant.latest.calls.length >= 1)
  assert.equal(assistant.latest.calls[0].material, undefined)
  assert.equal(assistant.latest.calls[0].instructions, undefined)
  assert.ok(detail.calls[0].material, 'full job endpoint must still return material')
})

test('零分配字数统计等价性与 stat 缓存一致性', (t) => {
  const samples = [
    '',
    '   \t\r\n\u3000\u00a0\ufeff',
    '夜雨拍打着黑水渡的木栈道。\n\n\u3000\u3000林远推开门。',
    'Hello world! 📖 𠀀𠀁 test\u2003space',
  ]
  for (const s of samples) {
    assert.equal(wordCount(s), Array.from(s.replace(/\s/g, '')).length)
  }

  const dir = mkdtempSync(join(tmpdir(), 'xuande-stat-cache-'))
  const lib = new Library(dir, 2)
  t.after(() => {
    lib.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id: bid } = lib.create('缓存一致性')
  const book = lib.get(bid)
  const ch = book.add('第一章', '第一卷')

  assert.equal(book.chapterSummaries()[0].wordCount, 0)
  assert.equal(book.chapterSummaries()[0].hasOutline, false)

  const d1 = book.saveDraft(ch.id, '第一段正文。', '', '')
  assert.equal(book.chapterSummaries()[0].wordCount, 6)
  book.saveDraft(ch.id, '第一段正文，加上第二段。', '', d1.version)
  assert.equal(book.chapterSummaries()[0].wordCount, 12)

  book.saveOutline(ch.id, '本章推进主线。', book.chapterOutline(ch.id) ? '' : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.equal(book.chapterSummaries()[0].hasOutline, true)

  const cid = randomUUID()
  const savedChar = book.saveCharacter(
    cid,
    {
      name: '苏晴',
      aliases: [],
      role: 'major',
      faction: '',
      status: 'active',
      tags: [],
      identity: '掌柜',
      appearance: '',
      personality: '',
      motivation: '',
      relationships: '',
      background: '',
    },
    '',
  )
  assert.equal(book.characters().length, 1)
  assert.equal(book.stats().characterCount, 1)
  book.saveCharacter(cid, { ...savedChar, identity: '茶棚掌柜' }, savedChar.version)
  assert.equal(book.characters()[0].identity, '茶棚掌柜')
  book.deleteCharacter(cid)
  assert.equal(book.characters().length, 0)
  assert.equal(book.stats().characterCount, 0)
})

test('Pi 分层系统提示词：APPEND_SYSTEM.md -> AGENTS.md -> style.md 叠加互不覆盖', () => {
  const full = systemText('writer', { prompt: '模型级追加约束：少用排比。' }, '冷峻克制', '执笔角色指令')
  const iAppend = full.indexOf('# System Instructions (APPEND_SYSTEM.md)')
  const iProject = full.indexOf('# Project Context')
  const iAgents = full.indexOf('## AGENTS.md (role: writer)')
  const iStyle = full.indexOf('## style.md (本书文风)')
  assert.ok(iAppend >= 0 && iProject > iAppend && iAgents > iProject && iStyle > iAgents)
  assert.match(full, /模型级追加约束：少用排比。/)
  assert.match(full, /执笔角色指令/)
  assert.match(full, /冷峻克制/)

  const withoutModelPrompt = systemText('planner', { prompt: '   ' }, '', '策划角色指令')
  assert.equal(withoutModelPrompt.includes('APPEND_SYSTEM.md'), false)
  assert.equal(withoutModelPrompt.includes('style.md'), false)
  assert.ok(withoutModelPrompt.includes('## AGENTS.md (role: planner)'))
  assert.ok(withoutModelPrompt.includes('策划角色指令'))
})

test('归档防过度思考：默认低思考、sources 去重限流、引文容错与词条分类归一化', (t) => {
  assert.equal(defaultRoleThinking.archivist, 'low')
  assert.equal(defaultRoleThinking.writer, 'high')
  assert.equal(capThinkingLevel('high', 'minimal'), 'minimal')
  assert.equal(capThinkingLevel('off', 'low'), 'off')
  assert.equal(capThinkingLevel('minimal', 'low'), 'minimal')

  // buildArchiveSources: deduplicate superseded states, drop ended states, match via alias, and cap count
  const baseFacts: any[] = [
    {
      id: 'f-old',
      chapter: 'c1',
      revision: 'r1',
      scene: 's1',
      kind: 'condition',
      subject: '小林',
      key: '伤势',
      value: '左肩流血',
      evidence: 'e',
      topics: [],
      certainty: 'explicit',
      audience: 'visible',
      action: 'set',
      windowDays: null,
      day: 0,
      status: 'accepted',
    },
    {
      id: 'f-new',
      chapter: 'c1',
      revision: 'r1',
      scene: 's2',
      kind: 'condition',
      subject: '林远',
      key: '伤势',
      value: '伤口已包扎',
      evidence: 'e',
      topics: [],
      certainty: 'explicit',
      audience: 'visible',
      action: 'set',
      windowDays: null,
      day: 1,
      status: 'accepted',
    },
    {
      id: 'f-ended',
      chapter: 'c1',
      revision: 'r1',
      scene: 's2',
      kind: 'possession',
      subject: '林远',
      key: '旧伞',
      value: '已归还旧伞',
      evidence: 'e',
      topics: [],
      certainty: 'explicit',
      audience: 'visible',
      action: 'end',
      windowDays: null,
      day: 1,
      status: 'accepted',
    },
    ...Array.from({ length: 10 }, (_, idx) => ({
      id: `ev-${idx}`,
      chapter: 'c1',
      revision: 'r1',
      scene: 's2',
      kind: 'event',
      subject: '林远',
      key: `事件${idx}`,
      value: `往事${idx}`,
      evidence: 'e',
      topics: [],
      certainty: 'explicit',
      audience: 'visible',
      action: 'set',
      windowDays: null,
      day: idx,
      status: 'accepted',
    })),
  ]
  const sources = buildArchiveSources(
    baseFacts,
    '小林推门而入，袖口还带着湿气。',
    [{ name: '林远', aliases: ['小林'] }],
    5,
  )
  assert.equal(sources.length, 5)
  assert.ok(sources.some((s) => s.id === 'f-new'), 'latest active state must be retained')
  assert.ok(!sources.some((s) => s.id === 'f-old'), 'superseded state must be deduplicated')
  assert.ok(!sources.some((s) => s.id === 'f-ended'), 'ended state must be excluded')

  // verifyFacts: tolerate fullwidth/halfwidth punctuation & ellipsis-abbreviated evidence, plus minor 1/4 miss
  const sceneId = randomUUID()
  const parts = [
    {
      scene: sceneId,
      day: 0,
      text: '林远推开木门，低声说：“账册已经烧了一半，残页藏在佛龛底下。”说完他转身吹灭油灯，握紧腰间短刀。',
    },
  ]
  const makeFact = (key: string, evidence: string): any => ({
    scene: sceneId,
    kind: 'event',
    subject: '林远',
    key,
    value: key,
    evidence,
    topics: [],
    certainty: 'explicit',
    audience: 'visible',
    action: 'set',
    windowDays: null,
  })
  const verified = verifyFacts(
    [
      makeFact('说话', '低声说:"账册已经烧了一半,残页藏在佛龛底下."'),
      makeFact('藏匿', '账册已经烧了一半……握紧腰间短刀'),
      makeFact('吹灯', '转身吹灭油灯'),
      makeFact('轻微幻觉', '完全不存在于原文里的那一句'),
    ],
    parts,
    'c1',
    'r1',
  )
  assert.equal(verified.length, 3, 'should keep 3 matched facts and drop 1 minor straggler')
  assert.match(verified[0].evidence, /低声说：“账册已经烧了一半/)
  assert.match(verified[1].evidence, /账册已经烧了一半.*握紧腰间短刀/)

  // Proposal normalization & acceptProposal resilience against Chinese/invalid enum values
  assert.equal(normalizeLoreCategory('地点'), 'location')
  assert.equal(normalizeLoreCategory('Organization'), 'faction')
  assert.equal(normalizeLoreCategory('关键道具'), 'item')
  assert.equal(normalizeLoreCategory('未知自定义分类'), 'other')
  const normLore = normalizeProposalData('lore', {
    title: '青石巷',
    category: '场景/地点',
    visibility: '隐藏真相',
    aliases: '老巷、后巷',
  })
  assert.equal(normLore.category, 'location')
  assert.equal(normLore.visibility, 'secret')
  assert.deepEqual(normLore.aliases, ['老巷', '后巷'])

  const dir = mkdtempSync(join(tmpdir(), 'xuande-prop-norm-'))
  const lib = new Library(dir, 2)
  t.after(() => {
    lib.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id: bid } = lib.create('提案测试')
  const book = lib.get(bid)
  const ch = book.add('第一章', '第一卷')
  // Simulate a legacy pending proposal in DB with raw non-enum Chinese category
  const legacyPid = randomUUID()
  book.db
    .prepare('INSERT INTO asset_proposals VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(
      legacyPid,
      'lore',
      'create',
      '',
      ch.id,
      '测试旧提案',
      '原文依据',
      'pending',
      JSON.stringify({ title: '玄铁令', category: '信物道具', visibility: '秘密', summary: '船帮信物' }),
      Date.now(),
    )
  const accepted = book.acceptProposal(legacyPid)
  assert.equal((accepted.saved as any).category, 'item')
  assert.equal((accepted.saved as any).visibility, 'secret')
  assert.equal(book.lore().length, 1)

  // Update proposal without category must NOT clobber existing category ('item')
  const updateProp = book.addProposal({
    kind: 'lore',
    chapter: ch.id,
    reason: '补充说明',
    data: { title: '玄铁令', content: '正面刻有玄字。' },
  })
  const updated = book.acceptProposal(updateProp.id)
  assert.equal((updated.saved as any).category, 'item')
  assert.equal((updated.saved as any).content, '正面刻有玄字。')
})

test('定稿再次修订闭环与一键扩写/精简到目标字数区间', async (t) => {
  const expandedText = '林远立在雨棚下，指尖顺着旧木栏缓缓滑过，听着江面渡船撞击木桩的闷响。'.repeat(28)
  const condensedText = '林远立在雨棚下听江声，转身收好船票。'.repeat(55)
  const mock = await gateway(({ payload: p }) => {
    if (p === 'OK') return 'OK'
    if (p.task?.includes('按实际正文分场'))
      return JSON.stringify([{ start: p.text.slice(0, 6), time: '当天', pov: '林远' }])
    if (p.parts) return JSON.stringify({ facts: [], uses: [] })
    if (p.lengthAdjust) {
      return p.lengthAdjust.mode === 'expand' ? expandedText : condensedText
    }
    if (p.draft && p.authorInstruction) {
      return '林远压低帽檐，指尖紧扣旧船票，听雨声砸在黑水渡的木栈道上。'
    }
    return '收到。'
  })

  const tmp = mkdtempSync(join(tmpdir(), 'xuande-revise-len-'))
  const service = await buildApp(join(tmp, 'data'), 'revise-password')
  t.after(async () => {
    await service.app.close()
    await mock.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  const { app, jobs } = service
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'revise-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  async function req(path: string, method: any = 'GET', payload?: any, expected = 200) {
    const r = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(r.statusCode, expected, path + ' ' + r.body)
    return r.json()
  }

  const { id: gid } = await req('/settings/gateways', 'POST', {
    name: '测试网关',
    url: mock.url,
    protocol: 'chat',
  })
  await req('/settings/models', 'POST', { gateway: gid, name: '模型', model: 'demo', prompt: '' })

  const { id: bid } = await req('/books', 'POST', { title: '江雨录' })
  const bp = '/books/' + bid
  const c1 = await req(bp + '/chapters', 'POST', { title: '第一章 雨渡', volume: '第一卷' })
  const c2 = await req(bp + '/chapters', 'POST', { title: '第二章 暗潮', volume: '第一卷' })

  // Add a secret character background & secret lore to verify writer isolation during direct revise / adjust_length
  await req(bp + '/characters/' + randomUUID(), 'PUT', {
    version: '',
    name: '林远',
    identity: '船工',
    appearance: '指节粗大',
    personality: '寡言',
    background: '绝密身世不可泄露',
  })
  await req(bp + '/lore/' + randomUUID(), 'PUT', {
    version: '',
    title: '黑水渡',
    category: 'location',
    summary: '雾气弥漫的旧渡口',
    visibility: 'public',
  })
  await req(bp + '/lore/' + randomUUID(), 'PUT', {
    version: '',
    title: '旧船票',
    category: 'plot',
    summary: '绝密暗线不可泄露',
    visibility: 'secret',
  })

  // Draft & finalize both c1 and c2
  await req(bp + '/chapters/' + c1.id + '/draft', 'PUT', {
    text: '林远在黑水渡收起旧船票。',
    base: '',
    version: '',
  })
  const d1Init = await req(bp + '/chapters/' + c1.id)
  const fin1 = await req(bp + '/chapters/' + c1.id + '/finalize', 'POST', d1Init.draft)
  assert.equal(fin1.isRevision, false)
  assert.equal(fin1.downstreamStale, 0)
  await jobs.tail

  await req(bp + '/chapters/' + c2.id + '/draft', 'PUT', {
    text: '次日清晨，林远启程。',
    base: '',
    version: '',
  })
  const d2Init = await req(bp + '/chapters/' + c2.id)
  await req(bp + '/chapters/' + c2.id + '/finalize', 'POST', d2Init.draft)
  await jobs.tail

  // 1. Direct revision of finalized c1 WITHOUT review issues
  const reviseRun = await req(bp + '/chapters/' + c1.id + '/jobs', 'POST', {
    kind: 'revise',
    instruction: '增强雨夜压迫感与动作细节',
  })
  await jobs.tail
  const reviseDetail = await req(bp + '/jobs/' + reviseRun.id)
  assert.equal(reviseDetail.status, 'done', reviseDetail.error)
  const reviseCall = mock.calls.find((c) => c.payload?.authorInstruction === '增强雨夜压迫感与动作细节')
  assert.ok(reviseCall, 'writer should receive direct revision request')
  assert.match(reviseCall!.raw, /指节粗大/)
  assert.match(reviseCall!.raw, /雾气弥漫的旧渡口/)
  assert.doesNotMatch(reviseCall!.raw, /绝密身世不可泄露|绝密暗线不可泄露/)

  // Accept revision into working draft -> formal text unchanged yet, draft updated
  const d1BeforeAccept = await req(bp + '/chapters/' + c1.id)
  await req(bp + '/chapters/' + c1.id + '/accept/' + reviseRun.id, 'POST', {
    base: d1BeforeAccept.revision,
    version: d1BeforeAccept.draft.version,
  })
  const d1AfterAccept = await req(bp + '/chapters/' + c1.id)
  assert.notEqual(d1AfterAccept.draft.text, d1AfterAccept.text)
  assert.match(d1AfterAccept.draft.text, /压低帽檐/)

  // Re-finalize c1 -> creates new revision, keeps old history, marks downstream c2 stale
  const refin1 = await req(bp + '/chapters/' + c1.id + '/finalize', 'POST', d1AfterAccept.draft)
  assert.equal(refin1.isRevision, true)
  assert.equal(refin1.changed, true)
  assert.equal(refin1.downstreamStale, 1)
  await jobs.tail
  const d1Final = await req(bp + '/chapters/' + c1.id)
  assert.equal(d1Final.history.length, 2)
  assert.equal((await req(bp + '/chapters/' + c2.id)).archive, 'stale')

  // 2. adjust_length without word budget fails gracefully with 400
  const noBudgetRun = await req(bp + '/chapters/' + c1.id + '/jobs', 'POST', {
    kind: 'adjust_length',
    lengthMode: 'auto',
  })
  await jobs.tail
  const noBudgetDetail = await req(bp + '/jobs/' + noBudgetRun.id)
  assert.equal(noBudgetDetail.status, 'failed')
  assert.match(noBudgetDetail.error, /基准字数/)

  // Set chapter targetWords = 1000 (default ±20% -> 800-1200) and run auto expand
  await req(bp + '/chapters/' + c1.id + '/target-words', 'PUT', { targetWords: 1000 })
  const expandRun = await req(bp + '/chapters/' + c1.id + '/jobs', 'POST', {
    kind: 'adjust_length',
    lengthMode: 'auto',
    instruction: '重点补足环境感官',
  })
  await jobs.tail
  const expandDetail = await req(bp + '/jobs/' + expandRun.id)
  assert.equal(expandDetail.status, 'done', expandDetail.error)
  assert.equal(expandDetail.result.lengthAdjust.mode, 'expand')
  assert.equal(expandDetail.result.lengthAdjust.inRange, true)
  assert.ok(expandDetail.result.lengthAdjust.afterWords >= 800)
  const expandCall = mock.calls.find((c) => c.payload?.lengthAdjust?.mode === 'expand')
  assert.ok(expandCall)
  assert.doesNotMatch(expandCall!.raw, /绝密身世不可泄露|绝密暗线不可泄露/)

  // Accept expanded draft into chapter & verify history summary fields
  const d1PreExpand = await req(bp + '/chapters/' + c1.id)
  await req(bp + '/chapters/' + c1.id + '/accept/' + expandRun.id, 'POST', {
    base: d1PreExpand.revision,
    version: d1PreExpand.draft.version,
  })
  const runsList = await req(bp + '/chapters/' + c1.id + '/jobs')
  const expandSummary = runsList.find((r: any) => r.id === expandRun.id)
  assert.equal(expandSummary?.lengthMode, 'expand')
  assert.equal(expandSummary?.afterWords, expandDetail.result.lengthAdjust.afterWords)

  // Over-budget draft auto-selects condense
  const overText = '雨夜渡口灯火明灭，林远在木栈道旁静候渡船归来。'.repeat(80)
  const d1Curr = await req(bp + '/chapters/' + c1.id)
  await req(bp + '/chapters/' + c1.id + '/draft', 'PUT', {
    text: overText,
    base: d1Curr.revision,
    version: d1Curr.draft.version,
  })
  const condenseRun = await req(bp + '/chapters/' + c1.id + '/jobs', 'POST', {
    kind: 'adjust_length',
    lengthMode: 'auto',
  })
  await jobs.tail
  const condenseDetail = await req(bp + '/jobs/' + condenseRun.id)
  assert.equal(condenseDetail.status, 'done', condenseDetail.error)
  assert.equal(condenseDetail.result.lengthAdjust.mode, 'condense')
  assert.equal(condenseDetail.result.lengthAdjust.inRange, true)

  // Verify archive step 1 did NOT force minimal when archivist is low
  const segCall = mock.calls.find((c) => c.payload?.task?.includes('按实际正文分场'))
  assert.ok(segCall)
  assert.notEqual(segCall!.body?.reasoning_effort, 'minimal')
})

test('模型不支持 minimal 思考强度时自动回退到 low 重试', async (t) => {
  const seenEfforts: (string | undefined)[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const effort = body.reasoning_effort ?? body.reasoning?.effort
    seenEfforts.push(effort)
    if (effort === 'minimal') {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          error: {
            message:
              "Unsupported value: 'minimal' is not supported with this model. Supported values are: 'low', 'medium', and 'high'.",
          },
        }),
      )
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'fallback-1',
          object: 'chat.completion.chunk',
          model: 'demo',
          choices: [{ index: 0, delta: { role: 'assistant', content: '回退成功' }, finish_reason: null }],
        }) +
        '\n\n',
    )
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'fallback-1',
          object: 'chat.completion.chunk',
          model: 'demo',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        }) +
        '\n\n',
    )
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const mockUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })

  const res = await runAgent(
    {
      id: 'm1',
      name: 'demo',
      model: 'demo',
      prompt: '',
      protocol: 'chat',
      url: mockUrl,
      key: 'k',
    },
    '系统指令',
    '测试',
    AbortSignal.timeout(10000),
    { thinkingLevel: 'minimal' },
  )
  assert.equal(res.text, '回退成功')
  assert.deepEqual(seenEfforts, ['minimal', 'low'])
})

test('定稿分场开头容错定位：兼容章标题、引号/省略号、标点差异与前缀锚点', () => {
  const manuscript =
    '## 第十章 暗雨\n\n　　林远推开茶棚木门，说：“这雨怕是要下到天亮。”\n\n　　次日清晨，苏晴在渡口码头清点货箱，忽然看见水面上漂来半块木牌。\n\n　　傍晚时分，两人回到旧账房对账。'

  const resolved = resolveArchiveSegments(manuscript, [
    { start: '“林远推开茶棚木门,说:"这雨怕是要下到天亮……"”', time: '当夜', pov: '林远' },
    { start: '次日清晨，苏晴在渡口码头清点货箱，忽然发现了一只铜盒', time: '次日', pov: '苏晴' },
    { start: '傍晚时分，两人回到旧账房对账。', time: '当天傍晚', pov: '林远' },
  ])
  assert.equal(resolved.segments.length, 3)
  assert.equal(resolved.starts[0], 0, 'opening scene after short heading should snap to 0')
  assert.ok(manuscript.slice(resolved.starts[1]).startsWith('次日清晨，苏晴'))
  assert.ok(manuscript.slice(resolved.starts[2]).startsWith('傍晚时分，两人'))

  // Completely unmatched opening still throws 422 so Pi self-repair is triggered inside validate
  assert.throws(
    () =>
      resolveArchiveSegments(manuscript, [
        { start: '完全不存在于正文的虚构开篇句子', time: '未知', pov: '林远' },
      ]),
    /场景开头与定稿不匹配/,
  )
})

test('思考耗尽输出预算时重置会话并阶梯降级（high→low→off），降级后遇 Body Timeout Error 自动重试恢复', async (t) => {
  const seen: { effort: string | undefined; msgCount: number }[] = []
  let reqIdx = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const effort = body.reasoning_effort ?? body.reasoning?.effort
    seen.push({ effort, msgCount: Array.isArray(body.messages) ? body.messages.length : 0 })
    const cur = ++reqIdx

    if (cur === 1) {
      // Pass 1 (high): reasoning exhausts output budget without emitting any text
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'r1',
            object: 'chat.completion.chunk',
            model: 'demo',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', reasoning_content: '冗长思考过程'.repeat(50) },
                finish_reason: null,
              },
            ],
          }) +
          '\n\n',
      )
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'r1',
            object: 'chat.completion.chunk',
            model: 'demo',
            choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
          }) +
          '\n\n',
      )
      res.end('data: [DONE]\n\n')
      return
    }

    if (cur === 2) {
      // Pass 2 (low): simulate Body Timeout Error / abrupt connection drop after downgrade
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Body Timeout Error' } }))
      return
    }

    if (cur === 3) {
      // Pass 3 (low retry): exhausts budget again -> should step down further to off
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'r3',
            object: 'chat.completion.chunk',
            model: 'demo',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', reasoning_content: '再次耗尽思考' },
                finish_reason: null,
              },
            ],
          }) +
          '\n\n',
      )
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'r3',
            object: 'chat.completion.chunk',
            model: 'demo',
            choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
          }) +
          '\n\n',
      )
      res.end('data: [DONE]\n\n')
      return
    }

    // Pass 4 (off): succeeds cleanly
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'r4',
          object: 'chat.completion.chunk',
          model: 'demo',
          choices: [
            { index: 0, delta: { role: 'assistant', content: '[]' }, finish_reason: null },
          ],
        }) +
        '\n\n',
    )
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'r4',
          object: 'chat.completion.chunk',
          model: 'demo',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        }) +
        '\n\n',
    )
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const mockUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })

  const activities: string[] = []
  const res = await runAgent(
    {
      id: 'm-downgrade',
      name: 'demo',
      model: 'demo',
      prompt: '',
      protocol: 'chat',
      url: mockUrl,
      key: 'k',
    },
    '系统指令',
    '请审稿整章内容',
    AbortSignal.timeout(10000),
    {
      thinkingLevel: 'high',
      retryBackoffMs: [10, 10, 10],
      onActivity: (evt) => {
        if (evt.log?.text) activities.push(evt.log.text)
      },
      validate: (txt) => JSON.parse(txt),
    },
  )

  assert.deepEqual(res.data, [])
  assert.deepEqual(
    seen.map((s) => s.effort),
    ['high', 'low', 'low', undefined],
    'should step down high -> low (retry after Body Timeout) -> off',
  )
  for (const s of seen) {
    assert.equal(
      s.msgCount,
      2,
      'each downgrade/retry must reset conversation history instead of carrying truncated thinking block',
    )
  }
  assert.ok(activities.some((a) => a.includes('high → low')))
  assert.ok(activities.some((a) => a.includes('Body Timeout Error')))
  assert.ok(activities.some((a) => a.includes('low → off')))
})

test('15000字长章审稿自动分段、有界并发、默认低/中思考、标点容错对齐与合并去重', async (t) => {
  assert.equal(defaultRoleThinking.continuity, 'low')
  assert.equal(defaultRoleThinking.editor, 'medium')

  const para = (idx: number, anchor: string) =>
    `第${idx}段：夜雨顺着黑水渡的青瓦缓缓滴落，林远立在廊檐下盯着水面浮木，耳畔只有潮声与风声交错。${anchor}随后他按住袖中竹牌，沿着湿滑的石阶一步步走向渡口深处，灯笼微光在雾气中拉出一道暗黄色的弧线。\n\n`
  const paragraphs: string[] = []
  for (let i = 1; i <= 165; i++) {
    const anchor =
      i === 10
        ? '林远低声说：“昨日账册已经全数焚毁。”'
        : i === 85
          ? '苏晴忽然抬手递出一把生锈的铜钥匙。'
          : i === 155
            ? '此时窗外空气仿佛凝固，林远瞳孔微缩。'
            : ''
    paragraphs.push(para(i, anchor))
  }
  const longText = paragraphs.join('')
  assert.ok(longText.length >= 15000, `expected >=15000 chars, got ${longText.length}`)

  const chunks = splitReviewChunks(longText)
  assert.ok(chunks.length >= 3 && chunks.length <= 5, `unexpected chunk count: ${chunks.length}`)
  assert.equal(chunks.map((c) => c.text).join(''), longText, 'chunks must cover manuscript losslessly')
  assert.equal(chunks[0].contextBefore, '')
  for (let i = 1; i < chunks.length; i++) {
    assert.ok(chunks[i].contextBefore.length > 0, 'later chunks must include contextBefore')
    assert.ok(chunks[i].text.length <= 5600, `chunk ${i} too large: ${chunks[i].text.length}`)
  }

  let activeInFlight = 0
  let maxInFlight = 0
  const seenTextLens: number[] = []
  const seenRoles: string[] = []
  const mock = await gateway(async ({ payload: p, body }) => {
    activeInFlight++
    maxInFlight = Math.max(maxInFlight, activeInFlight)
    await new Promise((r) => setTimeout(r, 15))
    try {
      seenTextLens.push(String(p?.text ?? '').length)
      const isContinuity = body?.tools?.some((t: any) => t.function.name === 'search_book')
      seenRoles.push(isContinuity ? 'continuity' : 'editor')
      const chunkText = String(p?.text ?? '')
      if (isContinuity) {
        const items: any[] = []
        if (chunkText.includes('昨日账册已经全数焚毁')) {
          // Deliberately use halfwidth punctuation to test verbatim alignment
          items.push({
            quote: '林远低声说:"昨日账册已经全数焚毁."',
            severity: 'major',
            type: '道具矛盾',
            issue: '账册状态前后不一致',
            evidence: '前章记载账册仍在',
            suggestion: '改为残页尚存',
            edit: '修正与本场状态矛盾的动作',
          })
        }
        if (chunkText.includes('生锈的铜钥匙')) {
          items.push({
            quote: '苏晴忽然抬手递出一把生锈的铜钥匙。',
            severity: 'critical',
            type: '物品来源',
            issue: '铜钥匙未曾交代来源',
            evidence: '前文无持钥记录',
            suggestion: '补写此前拾取细节',
            edit: '修正与本场状态矛盾的动作',
          })
        }
        return JSON.stringify(items)
      }
      if (chunkText.includes('空气仿佛凝固')) {
        return JSON.stringify([
          {
            quote: '此时窗外空气仿佛凝固，林远瞳孔微缩。',
            severity: 'minor',
            type: 'AI腔套话',
            issue: '使用了高频套词',
            evidence: '空气仿佛凝固/瞳孔微缩',
            suggestion: '改写为具体停顿动作',
            edit: '调整句式与叙事节奏',
          },
        ])
      }
      return '[]'
    } finally {
      activeInFlight--
    }
  })

  const tmp = mkdtempSync(join(tmpdir(), 'xuande-long-review-'))
  const service = await buildApp(join(tmp, 'data'), 'review-password')
  t.after(async () => {
    await service.app.close()
    await mock.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  const { app, jobs } = service
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'review-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (path: string, method: any = 'GET', payload?: any) => {
    const r = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(r.statusCode, 200, path + ' ' + r.body)
    return r.json()
  }

  const { id: gid } = await req('/settings/gateways', 'POST', {
    name: '长章审稿网关',
    url: mock.url,
    protocol: 'chat',
  })
  await req('/settings/models', 'POST', { gateway: gid, name: '模型', model: 'demo', prompt: '' })

  const { id: bid } = await req('/books', 'POST', { title: '长章测试书' })
  const ch = await req(`/books/${bid}/chapters`, 'POST', { title: '第一章 长夜', volume: '第一卷' })
  await req(`/books/${bid}/chapters/${ch.id}/draft`, 'PUT', {
    text: longText,
    base: '',
    version: '',
  })

  const { id: rid } = await req(`/books/${bid}/chapters/${ch.id}/jobs`, 'POST', {
    kind: 'review',
  })
  await jobs.tail
  const detail = await req(`/books/${bid}/jobs/${rid}`)
  assert.equal(detail.status, 'done', detail.error)

  assert.equal(seenRoles.length, chunks.length * 2, 'both continuity and editor should review each chunk')
  assert.ok(maxInFlight <= 2, `bounded concurrency violated: maxInFlight=${maxInFlight}`)
  assert.ok(
    seenTextLens.every((len) => len > 0 && len < 6000),
    `every review slice should be bounded, got lengths: ${seenTextLens.join(',')}`,
  )

  const continuity = detail.result.continuity as any[]
  const editor = detail.result.editor as any[]
  assert.equal(continuity.length, 2)
  assert.equal(continuity[0].severity, 'critical', 'merged issues should sort critical before major')
  assert.equal(
    continuity[1].quote,
    '林远低声说：“昨日账册已经全数焚毁。”',
    'halfwidth punctuation quote should align back to exact manuscript substring',
  )
  assert.equal(editor.length, 1)
  assert.equal(editor[0].quote, '此时窗外空气仿佛凝固，林远瞳孔微缩。')
})

test('模型自定义 maxTokens 持久化、透传大上限（不被128K截断）、留空回退角色默认及超限阶梯降级', async (t) => {
  const seenMaxTokens: number[] = []
  const mock = await gateway(async ({ body }) => {
    const sent = Number(body?.max_completion_tokens ?? body?.max_tokens ?? 0)
    seenMaxTokens.push(sent)
    return JSON.stringify({
      action: 'discuss',
      planFirst: false,
      reviewAfter: false,
      brief: '直接讨论',
      reason: '测试',
    })
  })

  const tmp = mkdtempSync(join(tmpdir(), 'xuande-model-maxtok-'))
  const service = await buildApp(join(tmp, 'data'), 'maxtok-password')
  t.after(async () => {
    await service.app.close()
    await mock.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  const { app, jobs } = service
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'maxtok-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (path: string, method: any = 'GET', payload?: any) => {
    const r = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(r.statusCode, 200, path + ' ' + r.body)
    return r.json()
  }

  const { id: gid } = await req('/settings/gateways', 'POST', {
    name: '大输出网关',
    url: mock.url,
    protocol: 'chat',
  })
  const { id: mid } = await req('/settings/models', 'POST', {
    gateway: gid,
    name: 'DeepSeek V4.1 Flash',
    model: 'deepseek-v4.1-flash',
    prompt: '',
    maxTokens: 393216,
  })

  const s1 = await req('/settings')
  assert.equal(s1.models[0].maxTokens, 393216)

  const { id: bid } = await req('/books', 'POST', { title: '大输出测试书' })
  const ch = await req(`/books/${bid}/chapters`, 'POST', { title: '第一章', volume: '第一卷' })

  await req(`/books/${bid}/chapters/${ch.id}/jobs`, 'POST', {
    kind: 'coordinate',
    instruction: '讨论一下开篇冲突',
  })
  await jobs.tail
  assert.equal(
    seenMaxTokens[0],
    393216,
    'custom model maxTokens=393216 must override chief 16K default and not be clamped by 128K contextWindow',
  )

  // Clear custom maxTokens -> should fall back to role default (chief = 16384)
  await req('/settings/models', 'POST', {
    id: mid,
    gateway: gid,
    name: 'DeepSeek V4.1 Flash',
    model: 'deepseek-v4.1-flash',
    prompt: '',
    maxTokens: null,
  })
  const s2 = await req('/settings')
  assert.equal(s2.models[0].maxTokens, null)

  seenMaxTokens.length = 0
  await req(`/books/${bid}/chapters/${ch.id}/jobs`, 'POST', {
    kind: 'coordinate',
    instruction: '再讨论一次',
  })
  await jobs.tail
  assert.equal(seenMaxTokens[0], 16384, 'clearing model maxTokens should restore chief 16K default')

  // Upstream max_tokens limit error should step down smoothly: 393216 -> 65536 -> 32768
  const ladderSeen: number[] = []
  const ladderServer = createServer((reqHttp, resHttp) => {
    let raw = ''
    reqHttp.on('data', (c) => (raw += c))
    reqHttp.on('end', () => {
      const body = JSON.parse(raw)
      const sent = Number(body.max_completion_tokens ?? body.max_tokens ?? 0)
      ladderSeen.push(sent)
      if (sent > 32768) {
        resHttp.statusCode = 400
        resHttp.setHeader('content-type', 'application/json')
        resHttp.end(
          JSON.stringify({
            error: { message: 'max_completion_tokens exceeds maximum limit of 32768' },
          }),
        )
        return
      }
      resHttp.setHeader('content-type', 'text/event-stream')
      resHttp.write(
        'data: ' +
          JSON.stringify({
            id: 'c',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: null }],
          }) +
          '\n\n',
      )
      resHttp.write(
        'data: ' +
          JSON.stringify({
            id: 'c',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          }) +
          '\n\n',
      )
      resHttp.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => ladderServer.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => ladderServer.close(() => resolve())))
  const port = (ladderServer.address() as { port: number }).port

  const res = await runAgent(
    {
      id: 'm1',
      name: 'ladder',
      model: 'deepseek-v4.1-flash',
      prompt: '',
      protocol: 'chat',
      url: `http://127.0.0.1:${port}`,
      key: 'k',
      maxTokens: 393216,
    },
    'system',
    'hi',
    new AbortController().signal,
    { thinkingLevel: 'off', retryBackoffMs: [10] },
  )
  assert.equal(res.text, 'OK')
  assert.deepEqual(ladderSeen, [393216, 65536, 32768])
})

test('单章保存、增量检索与分卷目录边界', t => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-storage-'))
  const lib = new Library(dir)
  t.after(() => { lib.close(); rmSync(dir, { recursive: true, force: true }) })
  const book = lib.get(lib.create('索引与清理').id)
  const [first, second] = book.import('旧卷', [
    { title: '一', text: '雨中 Alias' }, { title: '二', text: '雨夜' },
  ], randomUUID())
  const chapters = book.chapters()
  const current = book.draft(chapters[0])
  assert.deepEqual(book.search('雨').map(x => x.id), [first, second])
  assert.equal(book.search('alias')[0].matchText, 'Alias')
  const initial = book.search('雨')
  const draftReader = t.mock.method(book, 'draft')
  assert.deepEqual(book.search('雨'), initial)
  assert.equal(draftReader.mock.callCount(), 0)
  const secondPath = book.path(chapters[1])
  writeFileSync(secondPath, '新词 abc')
  book.saveDraft(first, '手改', chapters[0].revision, current.version)
  assert.equal(book.chapter(second).revision, chapters[1].revision)
  book.sync()
  assert.deepEqual(book.search('新词').map(x => x.id), [second])
  assert.deepEqual(book.search('雨'), [])
  book.moveChapterVolume(first, '新卷')
  assert.equal(book.search('手改')[0].subtitle, '新卷 · 正文')
  book.db.prepare('DELETE FROM volumes WHERE name=?').run('旧卷')
  assert.throws(() => book.deleteVolume('无记录'), /不存在/)
  assert.throws(() => book.deleteVolume('无效.卷名'), /卷名/)
  const volume = join(book.root, 'manuscript', '旧卷')
  writeFileSync(join(volume, '作者笔记.txt'), '保留')
  book.deleteVolume('旧卷', { mode: 'delete_chapters' })
  assert.ok(existsSync(join(volume, '作者笔记.txt')))
  assert.equal(book.search('新词').length, 0)
  book.saveVolume('联接卷', '')
  const link = join(book.root, 'manuscript', '联接卷')
  const target = join(dir, '外部资料')
  mkdirSync(target)
  symlinkSync(target, link, 'junction')
  assert.throws(() => book.deleteVolume('联接卷'), /目录/)
  assert.ok(existsSync(target))
  unlinkSync(link)
})

test('长章静默归档分段并发抽取、单章定稿隔离 sync 与批量聚合摘要', async (t) => {
  // 1. Unit tests for buildArchiveExtractionUnits
  const shortUnits = buildArchiveExtractionUnits([
    { scene: 's1', text: '短章第一场。'.repeat(50), day: 1 },
    { scene: 's2', text: '短章第二场。'.repeat(50), day: 1 },
  ])
  assert.equal(shortUnits.length, 1, '短章应保持单次调用')

  const singleHugeScene = Array.from({ length: 100 }, (_, i) => `第${i + 1}段：林远在夜雨渡口逐一盘点账册与铁令，水声拍打木栈道，灯笼在风中微微摇晃，远岸传来更夫报时声，船帮伙计低声核对货箱编号。`).join('\n\n')
  assert.ok(singleHugeScene.length > 6000)
  const hugeSceneUnits = buildArchiveExtractionUnits([{ scene: 's-huge', text: singleHugeScene, day: 2 }])
  assert.ok(hugeSceneUnits.length >= 2, `单场超大正文应拆分为多段，实际 ${hugeSceneUnits.length}`)
  for (const unit of hugeSceneUnits) {
    assert.equal(unit.length, 1)
    assert.equal(unit[0].scene, 's-huge')
    assert.equal(unit[0].day, 2)
    assert.ok(unit[0].text.length <= 4000, `每段长度应受控，实际 ${unit[0].text.length}`)
  }

  const manySmallScenes = Array.from({ length: 10 }, (_, i) => ({
    scene: `s-${i}`,
    text: `场景${i}正文。`.repeat(140), // ~980 chars each -> ~9800 chars total
    day: 3,
  }))
  const packedUnits = buildArchiveExtractionUnits(manySmallScenes)
  assert.ok(packedUnits.length >= 3 && packedUnits.length <= 5, `10 个小场应打包为 3~5 组，实际 ${packedUnits.length}`)
  assert.equal(packedUnits.flat().length, 10, '打包不得丢场')

  // 2. End-to-end V2 complete_archive on a ~10,000-char chapter with concurrent extraction
  const dir = mkdtempSync(join(tmpdir(), 'xuande-long-archive-'))
  let inFlight = 0
  let maxInFlight = 0
  let extractCalls = 0

  const gw = await gateway(async (req) => {
    const payload = req.payload
    if (payload?.task?.includes('按实际正文分场')) {
      const full = String(payload.text)
      const s2Idx = full.indexOf('【第二场】')
      const s3Idx = full.indexOf('【第三场】')
      return JSON.stringify([
        { start: full.slice(0, 18), time: '次日清晨', pov: '林远' },
        { start: full.slice(s2Idx, s2Idx + 18), time: '同日午后', pov: '林远' },
        { start: full.slice(s3Idx, s3Idx + 18), time: '同日入夜', pov: '顾长风' },
      ])
    }
    if (payload?.parts) {
      extractCalls++
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 40))
      inFlight--
      const part = payload.parts[0]
      const snippet = String(part.text).trim().slice(0, 24)
      return JSON.stringify({
        facts: [
          {
            scene: part.scene,
            kind: 'event',
            subject: '林远',
            key: `事件_${extractCalls}`,
            value: `完成片段 ${extractCalls} 推进`,
            evidence: snippet,
            topics: ['渡口'],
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
            reason: '关键道具',
            evidence: snippet,
            data: { title: '黑水渡铁令', category: 'item', summary: '船帮暗记铁令', visibility: 'public' },
          },
        ],
      })
    }
    return 'OK'
  })

  const service = await buildApp(join(dir, 'data'), 'long-archive-pw')
  t.after(async () => {
    await service.app.close()
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const { app, library, scheduler } = service
  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'long-archive-pw' } })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
    const r = await app.inject({ method, url: '/api' + url, headers: { cookie }, payload })
    assert.equal(r.statusCode, 200, `${method} ${url} failed: ${r.body}`)
    return r.json()
  }

  const g = await req('POST', '/settings/gateways', {
    name: 'FastGW',
    url: gw.url,
    protocol: 'chat',
    maxConcurrency: 3,
  })
  await req('POST', '/settings/models', { gateway: g.id, name: 'Arch', model: 'arch-fast', prompt: '' })

  const { id: bid } = await req('POST', '/books', { title: '长篇性能验证' })
  const book = library.get(bid)
  const ch1 = book.add('第一章', '第一卷')
  const ch2 = book.add('第二章', '第一卷')
  const ch3 = book.add('第三章', '第一卷')
  book.finalize(ch1.id, '第一章定稿正文，林远初到黑水渡。', '')
  book.finalize(ch3.id, '第三章既有定稿正文。', '')

  // Verify chapterSummaries aggregated openAnnotationCount matches per-chapter annotations
  book.addAnnotation({
    chapter: ch2.id,
    draftHash: 'h',
    source: 'author',
    quote: '测试',
    startOffset: 0,
    endOffset: 2,
    issue: '批注1',
    status: 'open',
  })
  book.addAnnotation({
    chapter: ch2.id,
    draftHash: 'h',
    source: 'author',
    quote: '测试2',
    startOffset: 2,
    endOffset: 5,
    issue: '批注2',
    status: 'resolved',
  })
  const summaries = book.chapterSummaries()
  assert.equal(summaries.find((c) => c.id === ch2.id)?.openAnnotationCount, 1)
  assert.equal(summaries.find((c) => c.id === ch3.id)?.openAnnotationCount, 0)

  // Modify ch3 on disk without syncing -> completing ch2 must NOT scan/sync ch3
  const ch3RevBefore = book.chapter(ch3.id).revision
  writeFileSync(book.path(book.chapter(ch3.id)), '外部静默修改第三章')

  const notesSpy = t.mock.method(book, 'notes')
  const filler = '黑水渡码头雾气沉沉，林远提灯巡查货栈与船舱，记录每一箱盐铁的去向与交接人姓名。'.repeat(85)
  const longText = `【第一场】晨雾未散，林远踏上木栈道。\n\n${filler}\n\n【第二场】午后潮涨，林远在账房核对黑水渡铁令。\n\n${filler}\n\n【第三场】入夜风急，顾长风按刀守在北岸石碑旁。\n\n${filler}`
  assert.ok(longText.length > 9000, `测试正文应接近万字，实际 ${longText.length}`)

  const draft = await req('PUT', `/books/${bid}/chapters/${ch2.id}/draft`, {
    text: longText,
    base: '',
    version: '',
  })
  const completed = await req('POST', `/books/${bid}/chapters/${ch2.id}/complete`, {
    text: draft.text,
    base: draft.base,
    version: draft.version,
  })
  assert.ok(completed.graphId)
  await scheduler.waitGraph(completed.graphId)

  const graph = await req('GET', `/books/${bid}/workflows/${completed.graphId}`)
  assert.equal(graph.status, 'done', `静默归档应成功，实际: ${JSON.stringify(graph.summary)}`)
  assert.ok(extractCalls >= 3, `万字三场应拆分为至少 3 次分段抽取，实际 ${extractCalls}`)
  assert.ok(maxInFlight >= 2, `分段抽取应并发执行，实际最大并发 ${maxInFlight}`)
  assert.equal(notesSpy.mock.callCount(), 0, '归档专员调用不应读取全书 notes 文件')
  assert.equal(book.chapter(ch3.id).revision, ch3RevBefore, '定稿第 2 章不应顺带全书 sync 扫描第 3 章')
  assert.equal(book.lore().filter((l) => l.title === '黑水渡铁令').length, 1, '重复词条提案应去重仅建档一次')
  assert.ok(book.auditLogs(ch2.id).length >= extractCalls, '正史与词条审计日志应完整落库')
})

test('归档提速：中短章单轮合并分场与抽取（1次LLM调用）+ stale重建复用scene_spans跳过分场', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-fast-archive-'))
  let combinedCalls = 0
  let step2Calls = 0

  const gw = await gateway(({ payload }) => {
    if (payload?.task?.includes('按实际正文分场') && payload?.sources !== undefined) {
      combinedCalls++
      const text = String(payload.text)
      return JSON.stringify({
        segments: [{ id: 's1', start: text.slice(0, 12), time: '次日清晨', pov: '林远' }],
        facts: [
          {
            scene: 's1',
            kind: 'event',
            subject: '林远',
            key: '拿到铜钥',
            value: '林远在渡口拾获旧铜钥',
            evidence: '拾起一枚生锈的铜钥',
            topics: ['渡口', '铜钥'],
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
            reason: '关键信物',
            evidence: '拾起一枚生锈的铜钥',
            data: { title: '旧铜钥', category: 'item', summary: '渡口遗落的铜钥匙', visibility: 'public' },
          },
        ],
      })
    }
    if (payload?.parts) {
      step2Calls++
      const part = payload.parts[0]
      return JSON.stringify({
        facts: [
          {
            scene: part.scene,
            kind: 'event',
            subject: '林远',
            key: '重检铜钥',
            value: '林远确认铜钥刻有编号',
            evidence: '拾起一枚生锈的铜钥',
            topics: ['铜钥'],
            certainty: 'explicit',
            audience: 'visible',
            action: 'set',
            windowDays: null,
          },
        ],
        uses: [],
        proposals: [],
      })
    }
    return 'OK'
  })

  const service = await buildApp(join(dir, 'data'), 'fast-archive-pw')
  t.after(async () => {
    await service.app.close()
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const { app, library, scheduler, jobs } = service
  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'fast-archive-pw' } })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
    const r = await app.inject({ method, url: '/api' + url, headers: { cookie }, payload })
    assert.equal(r.statusCode, 200, `${method} ${url} failed: ${r.body}`)
    return r.json()
  }

  const g = await req('POST', '/settings/gateways', { name: 'GW', url: gw.url, protocol: 'chat', maxConcurrency: 3 })
  await req('POST', '/settings/models', { gateway: g.id, name: 'Arch', model: 'arch-single', prompt: '' })
  const { id: bid } = await req('POST', '/books', { title: '单轮归档测试' })
  const book = library.get(bid)
  const ch1 = book.add('第一章', '第一卷')
  const ch2 = book.add('第二章', '第一卷')

  // 1. V2 complete_archive on a normal chapter finishes in ONE single LLM call!
  const text1 = '晨雾未散，林远沿着湿滑的木栈道走到渡口边，弯腰拾起一枚生锈的铜钥，指腹摸到上面斑驳的刻痕。'
  const d1 = await req('PUT', `/books/${bid}/chapters/${ch1.id}/draft`, { text: text1, base: '', version: '' })
  const comp1 = await req('POST', `/books/${bid}/chapters/${ch1.id}/complete`, d1)
  assert.ok(comp1.graphId)
  await scheduler.waitGraph(comp1.graphId)

  const g1 = await req('GET', `/books/${bid}/workflows/${comp1.graphId}`)
  assert.equal(g1.status, 'done')
  const extractNode1 = g1.nodes.find((n: any) => n.nodeKey === 'archivist_extract')
  assert.equal(extractNode1.result.singlePass, true, '中短章应走单轮合并归档')
  assert.equal(combinedCalls, 1, '第1章仅需1次LLM调用完成分场+抽取')
  assert.equal(step2Calls, 0, '单轮合并成功后不应发起第2步调用')
  assert.equal(book.chapter(ch1.id).archive, 'ready')
  assert.equal(book.facts().length, 1)
  assert.equal(book.lore().filter((l) => l.title === '旧铜钥').length, 1)

  // 2. Legacy batch archive (workflows.ts) on ch2 also finishes in ONE single LLM call!
  const text2 = '次日午后，林远回到渡口，再次拾起一枚生锈的铜钥对照账簿。'
  const d2 = await req('PUT', `/books/${bid}/chapters/${ch2.id}/draft`, { text: text2, base: '', version: '' })
  book.finalize(ch2.id, d2.text, '')
  const range = await req('POST', `/books/${bid}/archive-range`, { first: ch2.id, last: ch2.id })
  assert.equal(range.ids.length, 1)
  await jobs.tail
  const job2 = await req('GET', `/books/${bid}/jobs/${range.ids[0]}`)
  assert.equal(job2.status, 'done', job2.error)
  assert.equal(combinedCalls, 2, '按章归档中短章同样仅需1次LLM调用')
  assert.equal(step2Calls, 0)
  assert.equal(book.chapter(ch2.id).archive, 'ready')

  // 3. Mark ch2 stale (without changing ch2 revision) -> re-archive reuses cached scene_spans and skips Step 1!
  book.invalidate(book.chapter(ch2.id).position)
  assert.equal(book.chapter(ch2.id).archive, 'stale')
  const beforeCombined = combinedCalls
  const rangeRebuild = await req('POST', `/books/${bid}/archive-range`, { first: ch2.id, last: ch2.id })
  await jobs.tail
  const jobRebuild = await req('GET', `/books/${bid}/jobs/${rangeRebuild.ids[0]}`)
  assert.equal(jobRebuild.status, 'done', jobRebuild.error)
  assert.equal(combinedCalls, beforeCombined, 'stale重建且revision未变时应复用scene_spans跳过第1步分场')
  assert.equal(step2Calls, 1, '复用scene_spans后直接执行第2步抽取')
  assert.equal(book.chapter(ch2.id).archive, 'ready')
})

test('FTS5 trigram 全文检索、批量正史更新、V2 工作流裁剪与级联清理', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-storage-opt-'))
  const lib = new Library(dir, 4)
  t.after(() => {
    lib.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Book title with YAML special chars tests inline stringifyBookManifest
  const created = lib.create('风起：黑水渡 "外传"')
  const book = lib.get(created.id)
  const manifest = readFileSync(join(book.root, 'book.yaml'), 'utf8')
  assert.match(manifest, /title: "风起：黑水渡 \\"外传\\""/)

  const c1 = book.add('第一章：雨夜渡口', '第一卷')
  const c2 = book.add('第二章：旧账房', '第一卷')
  book.saveDraft(c1.id, '林远在黑水渡口拾起半枚青铜印，又翻开“旧账册”核对。', '', '')
  book.saveDraft(c2.id, '苏晴提着灯笼走进旧账房，听见屋檐滴雨。', '', '')

  // >= 3 chars hits FTS5 trigram index
  const hitLong = book.search('青铜印')
  assert.equal(hitLong.length, 1)
  assert.equal(hitLong[0].id, c1.id)
  // Quoted/punctuation query works cleanly with FTS5 escaping
  const hitQuoted = book.search('“旧账册”')
  assert.equal(hitQuoted.length, 1)
  assert.equal(hitQuoted[0].id, c1.id)
  // < 3 chars falls back to instr
  const hitShort = book.search('灯笼')
  assert.equal(hitShort.length, 1)
  assert.equal(hitShort[0].id, c2.id)

  // Incremental update refreshes search_fts
  const d1 = book.draft(book.chapter(c1.id))
  book.saveDraft(c1.id, '林远在渡口换成了铁钥匙。', '', d1.version)
  assert.equal(book.search('青铜印').length, 0)
  assert.equal(book.search('铁钥匙').length, 1)

  // Batch fact status update + single-row updateFact + SQL aggregated summaries/stats
  const f1 = book.addManualFact({
    chapter: c1.id,
    kind: 'item',
    subject: '林远',
    key: '铁钥匙',
    value: '带在身上',
    evidence: '换成了铁钥匙',
    topics: [],
    certainty: 'explicit',
    audience: 'visible',
    action: 'set',
    windowDays: null,
  })
  const f2 = book.addManualFact({
    chapter: c1.id,
    kind: 'event',
    subject: '林远',
    key: '夜行',
    value: '冒雨赴约',
    evidence: '渡口',
    topics: [],
    certainty: 'explicit',
    audience: 'visible',
    action: 'set',
    windowDays: null,
  })
  assert.equal(book.chapterSummaries()[0].factCount, 2)
  assert.equal(book.stats().acceptedFacts, 2)
  assert.equal(book.batchUpdateFactsStatus([f1.id, f2.id], 'rejected'), 2)
  assert.equal(book.stats().acceptedFacts, 0)
  const updated = book.updateFact(f1.id, { status: 'accepted', value: '贴身藏好' })
  assert.equal(updated.value, '贴身藏好')
  assert.equal(book.stats().acceptedFacts, 1)

  // V2 workflow pruning: keep active + unresolved revision candidate, compact older graphs, prune excess
  const now = Date.now()
  const insertGraph = (id: string, chapter: string, status: string, kind: string, updated: number, summary: any, nodeRes: any) => {
    book.db
      .prepare(
        'INSERT INTO workflow_graphs(id,book_id,chapter,kind,status,input_json,summary_json,created,updated) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(id, created.id, chapter, kind, status, '{}', JSON.stringify(summary), updated - 10, updated)
    const nid = randomUUID()
    book.db
      .prepare(
        'INSERT INTO workflow_nodes(id,graph_id,node_key,role,label,depends_on_json,status,input_summary,result_json,error,call_ids_json,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(nid, id, 'draft_scenes', 'writer', '执笔', '[]', status, '', JSON.stringify(nodeRes), '', '[]', updated - 10, updated)
    book.db
      .prepare("INSERT INTO calls(run,role,profile,instructions,material,tools) VALUES(?,'writer','{}','sys','huge-mat','[]')")
      .run(id)
    return nid
  }

  const gVeryOldResolved = randomUUID()
  insertGraph(
    gVeryOldResolved,
    c1.id,
    'done',
    'draft_generate',
    now - 60000,
    { text: '很早的旧正文', resolution: 'applied', appliedToDraft: true },
    { text: '很早节点正文', writerMaterials: [{ huge: 'z'.repeat(5000) }] },
  )
  const gPending = randomUUID()
  insertGraph(
    gPending,
    c1.id,
    'done',
    'revise_local',
    now - 50000,
    { text: '待确认修订稿正文' },
    { text: '节点正文', writerMaterials: [{ huge: 'x'.repeat(5000) }] },
  )
  const gOldResolved = randomUUID()
  insertGraph(
    gOldResolved,
    c1.id,
    'done',
    'draft_generate',
    now - 40000,
    { text: '已采纳旧正文', resolution: 'applied', appliedToDraft: true },
    { text: '旧节点正文', writerMaterials: [{ huge: 'y'.repeat(5000) }], candidate: '旧候选' },
  )
  const gRecent = randomUUID()
  insertGraph(
    gRecent,
    c1.id,
    'done',
    'draft_generate',
    now - 1000,
    { text: '最新正文', resolution: 'applied', appliedToDraft: true },
    { text: '最新节点正文', writerMaterials: [{ kept: true }] },
  )
  const gOtherCh = randomUUID()
  insertGraph(gOtherCh, c2.id, 'done', 'draft_generate', now - 2000, { text: '第二章正文', appliedToDraft: true }, { text: 'c2' })

  // keepGraphs = 2, keepFullDetails = 1 ->
  // index 0 (gRecent): kept in full; index 1 (gOldResolved): compacted;
  // index 2 (gPending): protected unresolved candidate; index 3 (gVeryOldResolved): deleted with calls.
  book.pruneWorkflows(c1.id, 2, 1)
  const remaining = book.db.prepare('SELECT id, summary_json FROM workflow_graphs WHERE chapter=?').all(c1.id) as any[]
  const ids = remaining.map((r) => r.id)
  assert.ok(ids.includes(gRecent), 'recent graph must stay')
  assert.ok(ids.includes(gOldResolved), 'mid-age graph stays compacted')
  assert.ok(ids.includes(gPending), 'unresolved revision candidate must be protected from pruning')
  assert.ok(!ids.includes(gVeryOldResolved), 'excess old resolved graph should be pruned')
  assert.equal(JSON.parse(remaining.find((r) => r.id === gPending).summary_json).text, '待确认修订稿正文')
  const compactedNode = book.db.prepare('SELECT result_json FROM workflow_nodes WHERE graph_id=?').get(gOldResolved) as any
  assert.equal(JSON.parse(compactedNode.result_json).writerMaterials, undefined, 'mid-age graph heavy payloads should be compacted')
  const gOldCalls = book.db.prepare('SELECT COUNT(*) AS n FROM calls WHERE run=?').get(gVeryOldResolved) as any
  assert.equal(Number(gOldCalls.n), 0, 'pruned graph calls must be deleted')

  // deleteChapter cascades workflow_graphs, workflow_nodes, calls and search_fts
  book.deleteChapter(c2.id)
  const c2Graphs = book.db.prepare('SELECT COUNT(*) AS n FROM workflow_graphs WHERE chapter=?').get(c2.id) as any
  assert.equal(Number(c2Graphs.n), 0)
  assert.equal(book.search('灯笼').length, 0)
})

test('HTTP 响应压缩、静态资源 ETag 缓存、compact 工作流查询与 Myers Diff', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'xuande-http-opt-'))
  const webDir = join(tmp, 'web')
  mkdirSync(join(webDir, 'assets'), { recursive: true })
  const bigHtml = '<!doctype html><html><body>' + '玄德静态资源测试'.repeat(300) + '</body></html>'
  writeFileSync(join(webDir, 'index.html'), bigHtml, 'utf8')
  const service = await buildApp(join(tmp, 'data'), 'opt-password', webDir)
  t.after(async () => {
    await service.app.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  const { app, library } = service
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'opt-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]

  // 1. Static asset pre-compressed brotli + ETag + 304 Not Modified
  const rStatic = await app.inject({
    method: 'GET',
    url: '/',
    headers: { 'accept-encoding': 'br, gzip' },
  })
  assert.equal(rStatic.statusCode, 200)
  assert.equal(rStatic.headers['content-encoding'], 'br')
  assert.ok(rStatic.headers.etag)
  assert.equal(brotliDecompressSync(rStatic.rawPayload).toString('utf8'), bigHtml)

  const r304 = await app.inject({
    method: 'GET',
    url: '/',
    headers: { 'if-none-match': String(rStatic.headers.etag) },
  })
  assert.equal(r304.statusCode, 304)

  // 2. Dynamic /api/ JSON response >= 2048 bytes compressed with br / gzip
  const created = await app.inject({
    method: 'POST',
    url: '/api/books',
    headers: { cookie },
    payload: { title: '压缩测试书' },
  })
  const bid = created.json().id
  const book = library.get(bid)
  const ch = book.add('第一章', '第一卷')
  book.saveDraft(ch.id, '江面雾气很重，渡船靠岸时木桩发出沉闷的撞击声。'.repeat(120), '', '')

  const rBr = await app.inject({
    method: 'GET',
    url: `/api/books/${bid}/chapters/${ch.id}`,
    headers: { cookie, 'accept-encoding': 'br' },
  })
  assert.equal(rBr.statusCode, 200)
  assert.equal(rBr.headers['content-encoding'], 'br')
  const parsedBr = JSON.parse(brotliDecompressSync(rBr.rawPayload).toString('utf8'))
  assert.match(parsedBr.draft.text, /江面雾气很重/)

  const rGz = await app.inject({
    method: 'GET',
    url: `/api/books/${bid}/chapters/${ch.id}`,
    headers: { cookie, 'accept-encoding': 'gzip' },
  })
  assert.equal(rGz.statusCode, 200)
  assert.equal(rGz.headers['content-encoding'], 'gzip')
  const parsedGz = JSON.parse(gunzipSync(rGz.rawPayload).toString('utf8'))
  assert.equal(parsedGz.draft.text, parsedBr.draft.text)

  // 3. compact=1 on /workflows strips heavy writerMaterials while keeping unresolved revision candidate
  const gResolved = randomUUID()
  const gPending = randomUUID()
  const now = Date.now()
  book.db
    .prepare(
      'INSERT INTO workflow_graphs(id,book_id,chapter,kind,status,input_json,summary_json,created,updated) VALUES(?,?,?,?,?,?,?,?,?)',
    )
    .run(gResolved, bid, ch.id, 'draft_generate', 'done', '{}', JSON.stringify({ text: '已采纳全文', resolution: 'applied', appliedToDraft: true }), now - 20, now - 10)
  book.db
    .prepare(
      'INSERT INTO workflow_nodes(id,graph_id,node_key,role,label,depends_on_json,status,input_summary,result_json,error,call_ids_json,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    )
    .run(randomUUID(), gResolved, 'draft_scenes', 'writer', '执笔', '[]', 'done', '', JSON.stringify({ text: '大正文', writerMaterials: [{ a: 1 }] }), '', '[]', now - 20, now - 10)
  book.db
    .prepare(
      'INSERT INTO workflow_graphs(id,book_id,chapter,kind,status,input_json,summary_json,created,updated) VALUES(?,?,?,?,?,?,?,?,?)',
    )
    .run(gPending, bid, ch.id, 'revise_local', 'done', '{}', JSON.stringify({ text: '未决修订正文' }), now - 5, now)
  book.db
    .prepare(
      'INSERT INTO workflow_nodes(id,graph_id,node_key,role,label,depends_on_json,status,input_summary,result_json,error,call_ids_json,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    )
    .run(randomUUID(), gPending, 'revise_apply', 'writer', '改写', '[]', 'done', '', JSON.stringify({ candidate: '大候选', baseText: '原稿' }), '', '[]', now - 5, now)

  const compactList = (
    await app.inject({
      method: 'GET',
      url: `/api/books/${bid}/workflows?chapter=${ch.id}&compact=1`,
      headers: { cookie },
    })
  ).json()
  const resItem = compactList.find((g: any) => g.id === gResolved)
  const penItem = compactList.find((g: any) => g.id === gPending)
  assert.equal(resItem.summary.text, undefined, 'resolved graph summary.text should be omitted in compact mode')
  assert.equal(resItem.nodes[0].result.writerMaterials, undefined)
  assert.equal(resItem.nodes[0].result.text, undefined)
  // Full uncompacted endpoint still returns full writerMaterials
  const fullGraph = (
    await app.inject({
      method: 'GET',
      url: `/api/books/${bid}/workflows/${gResolved}`,
      headers: { cookie },
    })
  ).json()
  assert.equal(fullGraph.nodes[0].result.writerMaterials.length, 1)
  assert.equal(penItem.summary.text, '未决修订正文', 'pending revision candidate summary.text must be kept in compact mode')
  assert.equal(penItem.nodes[0].result.candidate, undefined)

  // 4. Myers diffText exactness on Chinese prose (small + large multi-paragraph)
  const before = '林远推开木门。\n雨下得很大，街上无人。\n他摸出铜钥匙。'
  const after = '林远轻轻推开木门。\n雨下得很大，街上无人。\n他摸出旧铁钥匙，转身关灯。'
  const diff = diffText(before, after)
  assert.equal(
    diff.segments
      .filter((p) => p.type !== 'add')
      .map((p) => p.text)
      .join(''),
    before,
  )
  assert.equal(
    diff.segments
      .filter((p) => p.type !== 'del')
      .map((p) => p.text)
      .join(''),
    after,
  )
  assert.ok(diff.added > 0 && diff.removed > 0)

  const bigA = Array.from({ length: 120 }, (_, i) => `第${i + 1}段：林远沿着黑水渡口缓步前行，听着雨声。`).join('\n')
  const bigB = bigA.replace('第60段：林远沿着黑水渡口缓步前行，听着雨声。', '第60段：苏晴提灯迎面走来，神色凝重。')
  const bigDiff = diffText(bigA, bigB)
  assert.equal(
    bigDiff.segments
      .filter((p) => p.type !== 'add')
      .map((p) => p.text)
      .join(''),
    bigA,
  )
  assert.equal(
    bigDiff.segments
      .filter((p) => p.type !== 'del')
      .map((p) => p.text)
      .join(''),
    bigB,
  )
})

test('主编长篇目录只发送一次列名，可无损还原章节顺序与状态', () => {
  const chapters = Array.from({ length: 500 }, (_, index) => ({
    id: randomUUID(), title: '第' + index + '章', volume: '第一卷', words: index,
    archive: 'ready', hasOutline: false, hasStoryboard: index % 2 === 0,
  }))
  const index = compactChapterIndex(chapters)
  assert.ok(!Array.isArray(index))
  const restored = index.rows.map(row => Object.fromEntries(index.columns.map((key, i) => [key, row[i]])))
  assert.deepEqual(restored, chapters)
  assert.ok(JSON.stringify(index).length < JSON.stringify(chapters).length * 0.7)
})

test('复审分片按别名、承接段、视角和场景线索选取详情，保留离场索引', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-slice-assets-'))
  const library = new Library(dir, 2)
  t.after(() => {
    library.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const book = library.get(library.create('渡口').id)
  for (const name of ['林远', '苏晴', '掌柜']) {
    book.saveCharacter(randomUUID(), {
      name, aliases: name === '苏晴' ? ['阿晴'] : [], role: 'major', faction: '船帮',
      status: 'active', tags: [], identity: '船员', appearance: '', personality: '',
      relationships: '', motivation: '', background: '渡口旧事'.repeat(600),
    }, '')
  }
  book.saveLore(randomUUID(), {
    title: '青铜渡牌', aliases: ['旧牌'], tags: ['渡船凭证'], category: 'item',
    summary: '过河所用', content: '细节'.repeat(800), relatedCharacters: [], visibility: 'public',
  }, '')
  const text = '阿晴出门。' + '街边雨声不断。'.repeat(1600) + '他取出渡船凭证。'
  const chunks = splitReviewChunks(text)
  const select = reviewAssetsForChunks(book, text, [{
    id: randomUUID(), pov: '林远', characters: ['掌柜'], goal: '渡河', time: '当天', topics: [], visible: [],
  }], true)
  const first = select(chunks[0])
  const last = select(chunks.at(-1)!)
  const card = (slice: typeof first, name: string) => slice.characterCards.find(c => c.name === name)!
  assert.ok(card(first, '苏晴').background)
  assert.equal(card(last, '苏晴').background, undefined)
  assert.deepEqual(card(last, '苏晴').aliases, ['阿晴'])
  assert.ok(card(last, '林远').background)
  assert.ok(card(last, '掌柜').background)
  assert.equal(first.lore?.[0].content, undefined)
  assert.ok(last.lore?.[0].content)
  const overlap = select({ ...chunks[1], contextBefore: '阿晴递来旧牌。' })
  assert.ok(card(overlap, '苏晴').background)
  assert.ok(overlap.lore?.[0].content)
  assert.equal(overlap.assetHint, undefined)
  assert.match(last.assetHint!, /get_character/)
})
