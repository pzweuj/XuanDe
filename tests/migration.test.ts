import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../apps/server/app.js'
import { createZip, readZip } from '../apps/server/zip.js'

async function loginCookie(app: Awaited<ReturnType<typeof buildApp>>['app'], password: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password },
  })
  assert.equal(res.statusCode, 200)
  const setCookie = String(res.headers['set-cookie'] ?? '')
  const cookie = setCookie.split(';')[0]
  assert.ok(cookie.startsWith('xuande='))
  return cookie
}

test('ZIP 工具：支持中文 UTF-8 路径、DEFLATE/STORE 往返、CRC 校验与防路径穿越', () => {
  const entries = [
    { name: 'migration-manifest.json', data: Buffer.from('{"ok":true}', 'utf8') },
    { name: 'books/test/manuscript/第一卷/第一章 霜降.md', data: Buffer.from('大雪封山。'.repeat(200), 'utf8') },
    { name: 'books/test/style.md', data: Buffer.from('冷峻克制', 'utf8') },
  ]
  const zip = createZip(entries)
  const parsed = readZip(zip)
  assert.equal(parsed.length, 3)
  assert.equal(parsed[1].name, 'books/test/manuscript/第一卷/第一章 霜降.md')
  assert.equal(parsed[1].data.toString('utf8'), '大雪封山。'.repeat(200))

  // Corrupt one byte inside actual payload of entry 0 -> CRC mismatch
  const corrupted = Buffer.from(zip)
  corrupted[30 + Buffer.byteLength('migration-manifest.json', 'utf8') + 2] ^= 0xff
  assert.throws(() => readZip(corrupted), /校验和|解压失败|损坏|签名/)

  // Reject path traversal
  assert.throws(
    () => createZip([{ name: '../escape.txt', data: Buffer.from('x') }]),
    /越权路径/,
  )
})

test('跨实例完整迁移：导出 ZIP 并导入全新实例，章节归档状态、资产、锁定态与设置完全一致', async (t) => {
  const srcRoot = mkdtempSync(join(tmpdir(), 'xuande-mig-src-'))
  const dstRoot = mkdtempSync(join(tmpdir(), 'xuande-mig-dst-'))
  const closers: Array<() => Promise<unknown>> = []
  t.after(async () => {
    for (const close of closers) await close()
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  })

  const src = await buildApp(srcRoot, 'source-pass-1234', join(srcRoot, 'no-web'))
  const srcCookie = await loginCookie(src.app, 'source-pass-1234')

  // 1. Configure settings (gateway with secret, model, binding, custom role prompt & thinking)
  const gwRes = await src.app.inject({
    method: 'POST',
    url: '/api/settings/gateways',
    headers: { cookie: srcCookie },
    payload: {
      name: 'VPS-CPA',
      url: 'http://127.0.0.1:8317/v1',
      protocol: 'chat',
      key: 'sk-secret-migration-token-999',
      maxConcurrency: 4,
    },
  })
  assert.equal(gwRes.statusCode, 200)
  const gatewayId = gwRes.json().id as string
  const clientId = src.settings.gateway({
    name: '浏览器网关', url: 'http://localhost:8123/v1', protocol: 'responses', requestFrom: 'client',
  })

  const modelRes = await src.app.inject({
    method: 'POST',
    url: '/api/settings/models',
    headers: { cookie: srcCookie },
    payload: {
      gateway: gatewayId,
      name: 'DeepSeek 主力',
      model: 'deepseek-chat',
      protocol: 'chat',
      prompt: '保持古风克制',
      timeoutSec: 1800,
      maxTokens: 16384,
    },
  })
  assert.equal(modelRes.statusCode, 200)
  const modelId = modelRes.json().id as string

  src.settings.setSystemPrompt('全局文件交接规范')
  const roleRes = await src.app.inject({
    method: 'PUT',
    url: '/api/settings/agents/editor',
    headers: { cookie: srcCookie },
    payload: {
      prompt: '自定义文学审稿提示词：严查冗余复述。',
      thinkingLevel: 'low',
    },
  })
  assert.equal(roleRes.statusCode, 200)

  // 2. Create a rich book with 4 chapters covering ALL 4 archive states: ready / stale / pending / empty
  const bookCreated = src.library.create('霜天记')
  const bid = bookCreated.id
  const book = src.library.get(bid)
  book.saveBookMeta({
    synopsis: '边城风雪中的悬疑长篇',
    genre: '古风悬疑',
    targetWords: 300000,
    chapterTargetWords: 3000,
    chapterWordTolerance: 15,
  })
  book.saveVolume('第一卷', '风起北关')

  const ch1 = book.add('第一章 寒夜来客', '第一卷')
  const ch2 = book.add('第二章 密信失踪', '第一卷')
  const ch3 = book.add('第三章 铁闸封门', '第一卷')
  const ch4 = book.add('第四章 未完草稿', '第一卷')

  const rev1 = book.finalize(ch1.id, '寒夜风急，陈砚独坐灯前，手中紧握一枚青铜虎符。', '')
  book.db
    .prepare('INSERT INTO scene_spans VALUES(?,?,?,?,?,?,?,?)')
    .run(ch1.id, rev1, 's1', 0, 23, '陈砚', '开篇日', 0)
  book.db
    .prepare('INSERT INTO facts VALUES(?,?,?,?,?,?)')
    .run(
      'fact-1',
      ch1.id,
      rev1,
      0,
      'accepted',
      JSON.stringify({
        scene: 's1',
        kind: 'possession',
        subject: '陈砚',
        key: '青铜虎符',
        value: '随身携带',
        evidence: '手中紧握一枚青铜虎符',
        topics: ['虎符'],
        certainty: 'explicit',
        audience: 'visible',
        action: 'set',
        windowDays: null,
      }),
    )
  book.db.prepare("UPDATE chapters SET archive='ready',endDay=? WHERE id=?").run(0, ch1.id)

  const rev2 = book.finalize(ch2.id, '次日清晨，密信不翼而飞，城门戒严。', '')
  book.db
    .prepare('INSERT INTO scene_spans VALUES(?,?,?,?,?,?,?,?)')
    .run(ch2.id, rev2, 's2', 0, 17, '陈砚', '次日', 1)
  book.db
    .prepare('INSERT INTO facts VALUES(?,?,?,?,?,?)')
    .run(
      'fact-2',
      ch2.id,
      rev2,
      1,
      'accepted',
      JSON.stringify({
        scene: 's2',
        kind: 'event',
        subject: '密信',
        key: '失踪',
        value: '次日清晨密信失踪',
        evidence: '密信不翼而飞',
        topics: ['密信'],
        certainty: 'explicit',
        audience: 'visible',
        action: 'set',
        windowDays: null,
      }),
    )
  // Mark ch2 as stale explicitly (simulating upstream edit invalidation)
  book.db.prepare("UPDATE chapters SET archive='stale',endDay=? WHERE id=?").run(1, ch2.id)

  // ch3 finalized but pending archive
  const rev3 = book.finalize(ch3.id, '三日后铁闸落下，无人得以出城。', '')

  // ch4 working draft only (empty archive)
  book.saveDraft(ch4.id, '这是第四章尚未定稿的工作稿内容……', '', '')

  // Add character, lore, annotation, decision, storyboard, outline, and lock the book
  book.saveCharacter(
    randomUUID(),
    {
      name: '陈砚',
      aliases: ['陈大人'],
      role: 'protagonist',
      faction: '北关卫',
      status: 'active',
      tags: ['冷静'],
      identity: '北关巡检',
      appearance: '青衫配刀',
      personality: '寡言笃定',
      motivation: '查清失踪密信',
      relationships: '与苏晴互为暗线',
      background: '隐藏身份：皇城密探',
      customFields: [],
    },
    '',
  )
  book.saveLore(
    randomUUID(),
    {
      title: '青铜虎符',
      category: 'item',
      aliases: ['北关符'],
      tags: ['信物'],
      summary: '调动北关守军的凭证',
      content: '分左右两半，合符方可开关。',
      relatedCharacters: ['陈砚'],
      visibility: 'secret',
    },
    '',
  )
  book.saveOutline(ch1.id, '本章交代风雪夜来客与青铜虎符登场。', book.details(ch1.id).outline ? '' : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  book.addAnnotation({
    chapter: ch3.id,
    draftHash: 'abc',
    source: 'author',
    quote: '铁闸落下',
    startOffset: 3,
    endOffset: 7,
    severity: 'major',
    type: '作者批注',
    issue: '补充铁闸落下的声音描写',
    suggestion: '加入铁链摩擦声',
    status: 'open',
  })
  book.upsertDecision({
    scope: 'book',
    scopeId: '',
    category: 'tone',
    content: '全书保持冷峻克制，不写现代口语',
  })
  book.saveBookMeta({ locked: true })

  // 3. Export migration ZIP via API
  const exportRes = await src.app.inject({
    method: 'POST',
    url: '/api/migration/export',
    headers: { cookie: srcCookie },
    payload: {
      includeAgentSettings: true,
      includeGateways: true,
      includeSecrets: true,
    },
  })
  assert.equal(exportRes.statusCode, 200)
  assert.match(String(exportRes.headers['content-type']), /application\/zip/)
  assert.match(String(exportRes.headers['content-disposition']), /attachment;/)
  const zipBuffer = exportRes.rawPayload
  assert.ok(zipBuffer.byteLength > 200)

  await src.app.close()

  // 4. Boot a brand-new target XuanDe instance with a DIFFERENT password
  const dst = await buildApp(dstRoot, 'target-pass-5678', join(dstRoot, 'no-web'))
  const dstCookie = await loginCookie(dst.app, 'target-pass-5678')

  // 5. Inspect migration ZIP on target instance
  const inspectRes = await dst.app.inject({
    method: 'POST',
    url: '/api/migration/inspect',
    headers: {
      cookie: dstCookie,
      'content-type': 'application/zip',
    },
    payload: zipBuffer,
  })
  assert.equal(inspectRes.statusCode, 200)
  const preview = inspectRes.json()
  assert.equal(preview.books.length, 1)
  assert.equal(preview.books[0].id, bid)
  assert.equal(preview.books[0].title, '霜天记')
  assert.equal(preview.books[0].chapterCount, 4)
  assert.equal(preview.books[0].finalizedCount, 3)
  assert.equal(preview.books[0].readyCount, 1)
  assert.equal(preview.books[0].staleCount, 1)
  assert.equal(preview.books[0].pendingCount, 1)
  assert.equal(preview.books[0].emptyCount, 1)
  assert.equal(preview.books[0].locked, true)
  assert.equal(preview.books[0].existsOnTarget, false)
  assert.equal(preview.hasAgentSettings, true)
  assert.equal(preview.hasGateways, true)
  assert.equal(preview.hasSecrets, true)

  // 6. Import migration ZIP into target instance
  const importRes = await dst.app.inject({
    method: 'POST',
    url: '/api/migration/import?conflict=skip&importAgentSettings=1&importGateways=1',
    headers: {
      cookie: dstCookie,
      'content-type': 'application/zip',
    },
    payload: zipBuffer,
  })
  assert.equal(importRes.statusCode, 200)
  const imported = importRes.json()
  assert.equal(imported.importedBooks.length, 1)
  assert.equal(imported.importedBooks[0].action, 'imported')
  assert.equal(imported.importedBooks[0].readyCount, 1)
  assert.equal(imported.importedBooks[0].staleCount, 1)
  assert.equal(imported.importedBooks[0].pendingCount, 1)
  assert.equal(imported.agentSettingsImported, true)
  assert.equal(imported.gatewaysImported, 2)
  assert.equal(dst.settings.list().gateways.find(g => g.id === clientId)?.requestFrom, 'client')
  assert.equal(imported.modelsImported, 1)

  // Verify settings re-encrypted with target's own key & target login password untouched
  assert.equal(dst.settings.resolve(modelId).key, 'sk-secret-migration-token-999')
  assert.equal(dst.settings.systemPrompt(), '全局文件交接规范')
  assert.equal(dst.settings.rolePrompt('editor'), '自定义文学审稿提示词：严查冗余复述。')
  assert.equal(dst.settings.roleThinking('editor'), 'low')
  const wrongLogin = await dst.app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'source-pass-1234' },
  })
  assert.equal(wrongLogin.statusCode, 401)

  // Close and reopen target instance to simulate full container restart!
  await dst.app.close()

  const dstRestarted = await buildApp(dstRoot, 'target-pass-5678', join(dstRoot, 'no-web'))
  closers.push(() => dstRestarted.app.close())
  const dstCookie2 = await loginCookie(dstRestarted.app, 'target-pass-5678')

  const bookRes = await dstRestarted.app.inject({
    method: 'GET',
    url: `/api/books/${bid}`,
    headers: { cookie: dstCookie2 },
  })
  assert.equal(bookRes.statusCode, 200)
  const migratedBook = bookRes.json()
  assert.equal(migratedBook.title, '霜天记')
  assert.equal(migratedBook.meta.locked, true)
  assert.equal(migratedBook.meta.genre, '古风悬疑')
  assert.equal(migratedBook.characters.length, 1)
  assert.equal(migratedBook.characters[0].name, '陈砚')
  assert.equal(migratedBook.lore.length, 1)
  assert.equal(migratedBook.lore[0].title, '青铜虎符')

  const chaptersById = new Map<string, any>(migratedBook.chapters.map((c: any) => [c.id, c]))
  assert.equal(chaptersById.get(ch1.id).archive, 'ready')
  assert.equal(chaptersById.get(ch1.id).revision, rev1)
  assert.equal(chaptersById.get(ch1.id).endDay, 0)
  assert.equal(chaptersById.get(ch2.id).archive, 'stale')
  assert.equal(chaptersById.get(ch2.id).revision, rev2)
  assert.equal(chaptersById.get(ch3.id).archive, 'pending')
  assert.equal(chaptersById.get(ch3.id).revision, rev3)
  assert.equal(chaptersById.get(ch4.id).archive, 'empty')
  assert.equal(chaptersById.get(ch4.id).revision, '')

  // Verify working draft of ch4 and finalized text of ch1
  const ch4Detail = (
    await dstRestarted.app.inject({
      method: 'GET',
      url: `/api/books/${bid}/chapters/${ch4.id}`,
      headers: { cookie: dstCookie2 },
    })
  ).json()
  assert.equal(ch4Detail.draft.text, '这是第四章尚未定稿的工作稿内容……')

  const factsRes = (
    await dstRestarted.app.inject({
      method: 'GET',
      url: `/api/books/${bid}/facts`,
      headers: { cookie: dstCookie2 },
    })
  ).json()
  // Only ch1 (archive='ready') appears in active canon facts; ch2 (archive='stale') stays hidden until re-archived
  assert.equal(factsRes.length, 1)
  assert.equal(factsRes[0].subject, '陈砚')
  const rawFactCount = dstRestarted.library.get(bid).db.prepare('SELECT COUNT(*) c FROM facts').get() as { c: number }
  assert.equal(Number(rawFactCount.c), 2)

  const decisionsRes = (
    await dstRestarted.app.inject({
      method: 'GET',
      url: `/api/books/${bid}/decisions`,
      headers: { cookie: dstCookie2 },
    })
  ).json()
  assert.equal(decisionsRes.length, 1)
  assert.match(decisionsRes[0].content, /冷峻克制/)

  // 7. Test conflict policies: skip / copy / overwrite
  const skipRes = await dstRestarted.app.inject({
    method: 'POST',
    url: '/api/migration/import?conflict=skip',
    headers: { cookie: dstCookie2, 'content-type': 'application/zip' },
    payload: zipBuffer,
  })
  assert.equal(skipRes.statusCode, 200)
  assert.equal(skipRes.json().importedBooks.length, 0)
  assert.equal(skipRes.json().skippedBooks.length, 1)

  const copyRes = await dstRestarted.app.inject({
    method: 'POST',
    url: '/api/migration/import?conflict=copy',
    headers: { cookie: dstCookie2, 'content-type': 'application/zip' },
    payload: zipBuffer,
  })
  assert.equal(copyRes.statusCode, 200)
  const copiedBook = copyRes.json().importedBooks[0]
  assert.equal(copiedBook.action, 'copied')
  assert.notEqual(copiedBook.id, bid)
  assert.equal(copiedBook.readyCount, 1)
  assert.equal(copiedBook.staleCount, 1)
  assert.equal(copiedBook.pendingCount, 1)

  // Unlock and mutate original book locally, then overwrite back from ZIP
  const liveOrig = dstRestarted.library.get(bid)
  liveOrig.saveBookMeta({ locked: false })
  liveOrig.rename('被改过的临时标题')

  const overwriteRes = await dstRestarted.app.inject({
    method: 'POST',
    url: '/api/migration/import?conflict=overwrite',
    headers: { cookie: dstCookie2, 'content-type': 'application/zip' },
    payload: zipBuffer,
  })
  assert.equal(overwriteRes.statusCode, 200)
  assert.equal(overwriteRes.json().importedBooks[0].action, 'overwritten')

  const restored = (
    await dstRestarted.app.inject({
      method: 'GET',
      url: `/api/books/${bid}`,
      headers: { cookie: dstCookie2 },
    })
  ).json()
  assert.equal(restored.title, '霜天记')
  assert.equal(restored.meta.locked, true)
})
