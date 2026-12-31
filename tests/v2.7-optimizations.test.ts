import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { APP_VERSION, id, jsonResult, transaction } from '../apps/server/util.js'
import { numberOf, storyDay, type RecordFact, type Scene } from '../apps/server/story.js'
import { compactFacts } from '../apps/server/context.js'
import { collectBookSecrets, sanitizeSceneForWriter } from '../apps/server/sanitizer.js'
import { locateQuoteOffset, sanitizeLocalReplacement } from '../apps/server/annotations.js'
import { autoMergeChapterAssets } from '../apps/server/asset-merger.js'
import { extractZipFileEntries, normalizeZipPath, writeZipToFile } from '../apps/server/zip.js'
import { isValidHttpApiUrl } from '../apps/server/settings.js'
import { Library } from '../apps/server/storage.js'
import { buildApp } from '../apps/server/app.js'

test('v2.7.0 version & util.ts: APP_VERSION、jsonResult 容错与防截断误提取', () => {
  assert.equal(APP_VERSION, '3.3.1')

  // Unclosed <think> followed by JSON should still parse cleanly
  assert.deepEqual(
    jsonResult('<think>正在思考中...\n{"ok":true,"count":3}'),
    { ok: true, count: 3 },
  )

  // JSON comments should be stripped safely without mangling URLs
  assert.deepEqual(
    jsonResult('{\n  // comment\n  "url": "https://example.com/a//b",\n  /* block */\n  "v": 1\n}'),
    { url: 'https://example.com/a//b', v: 1 },
  )

  // Truncated outermost array must NOT falsely return an inner object
  assert.throws(() => {
    jsonResult('[{"a": 1}, {"b": 2')
  })
})

test('v2.7.0 story.ts: numberOf 与 storyDay 支持零/百/千中文数字', () => {
  assert.equal(numberOf('一百零五'), 105)
  assert.equal(numberOf('两百三十'), 230)
  assert.equal(numberOf('一千零八'), 1008)
  assert.equal(numberOf('十五'), 15)
  assert.equal(storyDay('一百零五天后', 0), 105)
})

test('v2.7.0 context.ts: compactFacts 分桶配额避免长篇历史事件挤掉活跃状态与 open_action', () => {
  const mkFact = (idx: number, kind: RecordFact['kind'], subject: string, key: string): RecordFact => ({
    id: `f_${idx}`,
    chapter: 'ch1',
    rev: 1,
    kind,
    subject,
    key,
    value: `val_${idx}`,
    action: 'set',
    audience: 'public',
    status: 'accepted',
    evidence: '原文证据',
  })

  const records: RecordFact[] = [
    mkFact(1, 'condition', '沈砚', '左手骨折'),
    mkFact(2, 'open_action', '沈砚', '赴京查案'),
    mkFact(3, 'possession', '陆青', '青玉佩'),
  ]
  for (let i = 0; i < 120; i++) {
    records.push(mkFact(10 + i, 'event', '路人', `事件_${i}`))
  }

  const compacted = compactFacts(records, 40, '沈砚 赴京查案')
  assert.equal(compacted.length, 40)
  const keys = new Set(compacted.map((x) => x.key))
  assert.ok(keys.has('左手骨折'), '活跃身体状态不应被大量历史事件挤掉')
  assert.ok(keys.has('赴京查案'), 'open_action 不应被大量历史事件挤掉')
  assert.ok(keys.has('青玉佩'), '持有物状态不应被大量历史事件挤掉')
})

test('v2.7.0 sanitizer.ts: scene.goal 清洗为空时不回退泄露原剧透，且剥离保密词条别名与分句', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-san-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lib = new Library(dir)
  const book = lib.get(lib.create('测试书').id)
  book.saveLore(
    id(),
    {
      title: '暗鸦组织',
      aliases: ['黑羽密探'],
      category: 'faction',
      visibility: 'secret',
      summary: '皇帝直属的地下暗探机构。专门负责清洗异己势力。',
      content: '绝密内容',
      tags: [],
      relatedCharacters: [],
    },
    '',
  )

  const secrets = collectBookSecrets(book)
  assert.ok(secrets.includes('黑羽密探'), '保密词条别名应纳入脱敏集合')
  assert.ok(secrets.includes('专门负责清洗异己势力'), '多句保密摘要应按分句拆入脱敏集合')

  const leakedScene: Scene = {
    id: '11111111-1111-4111-8111-111111111111',
    pov: '沈砚',
    time: '当晚',
    goal: '注意：不要提前透露他真实身份是卧底。',
    characters: ['沈砚'],
    topics: ['黑羽密探', '茶馆'],
    visible: ['茶馆里雨声淅沥，暗中专门负责清洗异己势力。'],
  }

  const res = sanitizeSceneForWriter(leakedScene, secrets)
  assert.ok(!res.value.goal.includes('卧底'), 'scene.goal 清洗后绝不能回退到原始含剧透的 goal')
  assert.ok(res.value.goal.length > 0, 'scene.goal 清洗为空后应使用中性安全占位文案')
  assert.ok(!res.value.topics.includes('黑羽密探'), '保密词条别名应从 topics 剥离')
  assert.ok(!res.value.visible.join('').includes('专门负责清洗异己势力'), '保密分句应从 visible 剥离')
  lib.close()
})

test('v2.7.0 annotations.ts: locateQuoteOffset 模糊匹配尊重 hintOffset，sanitizeLocalReplacement 去重并保换行', () => {
  const text = '第一段：他推开门，风雪扑面而来。\n第二段：过了许久，他推开门，风雪扑面而来！\n第三段结束。'
  const secondIdx = text.indexOf('第二段')
  // Quote uses ASCII comma so it falls back to punctuation-tolerant verbatim matching
  const located = locateQuoteOffset(text, '他推开门,风雪扑面而来', secondIdx + 6)
  assert.ok(located)
  assert.ok(located.startOffset >= secondIdx, '模糊回退也应选择最靠近 hintOffset 的出现位置')

  const cleaned = sanitizeLocalReplacement(
    '上一句结尾。新写的核心句子。下一句开头。',
    '\n旧句子。\n',
    '前缀铺垫，上一句结尾。',
    '下一句开头。后续发展。',
  )
  assert.equal(cleaned, '\n新写的核心句子。\n')
})

test('v2.7.0 asset-merger.ts: autoAcceptInferredFacts 不自动放行 uncertain、无日期 temporary 或冲突事实', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-merge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lib = new Library(dir)
  const book = lib.get(lib.create('测试书').id)
  const ch = book.add('第一章', '第一卷')
  book.saveDraft(ch.id, '沈砚受伤了，手里拿着铁剑。', '', '')

  const mkPending = (overrides: Partial<RecordFact> & Pick<RecordFact, 'id' | 'kind' | 'subject' | 'key' | 'value'>): RecordFact => ({
    chapter: ch.id,
    scene: 's1',
    day: null,
    action: 'set',
    audience: 'public',
    certainty: 'explicit',
    status: 'pending',
    evidence: '原文证据',
    topics: [],
    windowDays: null,
    ...overrides,
  })

  const facts: RecordFact[] = [
    mkPending({ id: 'f_uncertain', kind: 'condition', subject: '沈砚', key: '隐疾', value: '疑似中毒', certainty: 'uncertain' }),
    mkPending({ id: 'f_temp_nodate', kind: 'temporary', subject: '沈砚', key: '短暂晕眩', value: '站立不稳', day: null }),
    mkPending({ id: 'f_conflict_1', kind: 'possession', subject: '沈砚', key: '武器', value: '木剑' }),
    mkPending({ id: 'f_conflict_2', kind: 'possession', subject: '沈砚', key: '武器', value: '铁剑' }),
    mkPending({ id: 'f_clean', kind: 'location', subject: '沈砚', key: '当前位置', value: '青石镇', day: 1 }),
  ]

  const insertStmt = book.db.prepare(
    'INSERT INTO facts(id,chapter,revision,day,status,data) VALUES(?,?,?,?,?,?)',
  )
  for (const f of facts) {
    insertStmt.run(f.id, ch.id, 'rev1', f.day, f.status, JSON.stringify(f))
  }

  const report = autoMergeChapterAssets(book, ch.id, 'rev1', [], facts, {
    autoAcceptInferredFacts: true,
  })

  assert.equal(report.factsAccepted, 1)
  const byId = new Map(facts.map((f) => [f.id, f]))
  assert.equal(byId.get('f_uncertain')?.status, 'pending', 'uncertain 事实不得自动 accept')
  assert.equal(byId.get('f_temp_nodate')?.status, 'pending', '无日期 temporary 事实不得自动 accept')
  assert.equal(byId.get('f_conflict_1')?.status, 'pending', '冲突事实不得自动 accept')
  assert.equal(byId.get('f_conflict_2')?.status, 'pending', '冲突事实不得自动 accept')
  assert.equal(byId.get('f_clean')?.status, 'accepted', '明确且无冲突的事实应自动 accept')
  lib.close()
})

test('v2.7.0 storage.ts: External Content FTS5 多词检索、嵌套 SAVEPOINT 与删章级联清理/运行中工作流拦截', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lib = new Library(dir)
  const book = lib.get(lib.create('检索测试').id)
  const ch = book.add('风雪夜归', '第一卷')
  book.saveDraft(ch.id, '沈砚提着青灯穿过长街，石板路上积满霜雪。', '', '')

  // Multi-term AND search (trigram FTS5 + volume/title index)
  const hits = book.search('沈砚提着 青灯穿过')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].chapterId, ch.id)

  // Active workflow_graph blocks chapter deletion
  const now = Date.now()
  book.db
    .prepare(
      'INSERT INTO workflow_graphs(id,book_id,chapter,kind,status,input_json,summary_json,created,updated) VALUES(?,?,?,?,?,?,?,?,?)',
    )
    .run('wf_running_test', book.bookId, ch.id, 'draft_generate', 'running', '{}', '{}', now, now)
  assert.throws(() => book.deleteChapter(ch.id), /正在执行的工作流/)

  // Once finished, deletion succeeds and cascades search_docs/FTS
  book.db.prepare("UPDATE workflow_graphs SET status='done' WHERE id=?").run('wf_running_test')
  book.deleteChapter(ch.id)
  assert.equal(book.search('沈砚提着 青灯穿过').length, 0, '删章后 FTS 索引应同步清空')

  // Nested SAVEPOINT transaction rollback should only roll back inner work
  const outerId = id()
  const innerId = id()
  transaction(book.db, () => {
    book.db
      .prepare(
        'INSERT INTO editorial_decisions(id,scope,scope_id,category,content,status,source_run,created,updated) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(outerId, 'book', '', 'plot', '外层保留', 'active', '', Date.now(), Date.now())
    try {
      transaction(book.db, () => {
        book.db
          .prepare(
            'INSERT INTO editorial_decisions(id,scope,scope_id,category,content,status,source_run,created,updated) VALUES(?,?,?,?,?,?,?,?,?)',
          )
          .run(innerId, 'book', '', 'plot', '内层回滚', 'active', '', Date.now(), Date.now())
        throw new Error('rollback inner')
      })
    } catch {
      // expected
    }
  })
  assert.ok(book.getDecision(outerId))
  assert.equal(book.getDecision(innerId), null)
  lib.close()
})

test('v2.7.0 zip.ts & settings.ts: 流式 ZIP 读写、Windows 保留名拦截与云元数据 SSRF 拦截', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-zip-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const zipPath = join(dir, 'stream.zip')
  const payload = Buffer.from('玄德迁移流式压缩测试数据'.repeat(80), 'utf8')
  writeZipToFile(zipPath, [
    { name: 'meta.json', data: Buffer.from('{"ok":true}', 'utf8') },
    { name: 'books/a/chapter.txt', data: payload },
  ])

  const extracted = new Map<string, Buffer>()
  extractZipFileEntries(zipPath, (name, data) => {
    extracted.set(name, data)
  })
  assert.equal(extracted.size, 2)
  assert.deepEqual(extracted.get('books/a/chapter.txt'), payload)

  assert.throws(() => normalizeZipPath('books/CON.txt'), /跨平台文件名/)
  assert.throws(() => normalizeZipPath('books/a:b.txt'), /跨平台文件名/)

  // SSRF cloud metadata / link-local guard
  assert.equal(isValidHttpApiUrl('http://169.254.169.254/latest/meta-data', true), false)
  assert.equal(isValidHttpApiUrl('http://metadata.google.internal/computeMetadata/v1/', true), false)
  assert.equal(isValidHttpApiUrl('https://api.openai.com/v1', true), true)
})

test('v2.7.0 mcp-server: update_book 无法绕过锁且 MCP session 按 API Key 严格隔离', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-mcp-sec-'))
  const { app } = await buildApp(dir, 'test-password')
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'test-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]

  // Create book and lock it via REST
  const bookRes = await app.inject({
    method: 'POST',
    url: '/api/books',
    headers: { cookie },
    payload: { title: '原始书名' },
  })
  assert.equal(bookRes.statusCode, 200)
  const bookId = bookRes.json().id

  const lockRes = await app.inject({
    method: 'PUT',
    url: `/api/books/${bookId}/lock`,
    headers: { cookie },
    payload: { locked: true },
  })
  assert.equal(lockRes.statusCode, 200)

  // Create two distinct MCP API keys
  const keyARes = await app.inject({
    method: 'POST',
    url: '/api/mcp/keys',
    headers: { cookie },
    payload: { name: 'Key A' },
  })
  const keyBRes = await app.inject({
    method: 'POST',
    url: '/api/mcp/keys',
    headers: { cookie },
    payload: { name: 'Key B' },
  })
  const keyA = keyARes.json().key as string
  const keyB = keyBRes.json().key as string

  // Initialize session under Key A
  const initRes = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${keyA}` },
    payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
  })
  assert.equal(initRes.statusCode, 200)
  const sessionId = initRes.headers['mcp-session-id'] as string
  assert.ok(sessionId)

  // Key B trying to hijack Key A's session must fail with 403
  const hijackRes = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${keyB}`, 'mcp-session-id': sessionId },
    payload: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  })
  assert.equal(hijackRes.statusCode, 403)

  // Key A trying to bypass book lock by passing { locked: true, title: '被篡改的书名' } must fail
  const bypassRes = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${keyA}`, 'mcp-session-id': sessionId },
    payload: {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'update_book',
        arguments: { bookId, locked: true, title: '被篡改的书名' },
      },
    },
  })
  assert.equal(bypassRes.statusCode, 200)
  const rpcBody = bypassRes.json()
  assert.ok(rpcBody.result?.isError || rpcBody.error, '已锁定书籍不可通过传 locked:true 顺带改写标题')

  const checkBook = await app.inject({ method: 'GET', url: `/api/books/${bookId}`, headers: { cookie } })
  assert.equal(checkBook.json().title, '原始书名')
})
