import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildApp } from '../apps/server/app.js'
import { applyOrganizePlan, organizePlanSchema } from '../apps/server/organizer.js'

function sseChunk(delta: Record<string, unknown>, finish_reason: string | null = null) {
  return (
    'data: ' +
    JSON.stringify({
      id: 'chatcmpl-chief-merge',
      object: 'chat.completion.chunk',
      model: 'mock-chief',
      choices: [{ index: 0, delta, finish_reason }],
    }) +
    '\n\n'
  )
}

test('主编资产深度盘点、去重合并、引用联动与一键回滚，以及收件箱防重和作者批注编辑重锚定', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'xuande-chief-merge-'))
  let callSeq = 0
  let listAssetsResult: any = null

  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const messages = body.messages ?? []
    const last = messages.at(-1)
    const textOf = (c: any) =>
      Array.isArray(c) ? c.map((x: any) => x.text ?? '').join('') : String(c ?? '')
    const userLatest = textOf(messages.filter((m: any) => m.role === 'user').at(-1)?.content)
    let authorMsg = ''
    try {
      authorMsg = String(JSON.parse(userLatest)?.authorMessage ?? '')
    } catch {
      authorMsg = userLatest
    }

    const sendToolCalls = (calls: Array<{ name: string; args: Record<string, unknown> }>) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        sseChunk({
          role: 'assistant',
          tool_calls: calls.map((c, idx) => ({
            index: idx,
            id: `call_${++callSeq}`,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        }),
      )
      res.write(sseChunk({}, 'tool_calls'))
      res.end('data: [DONE]\n\n')
    }

    const sendText = (content: string) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(sseChunk({ role: 'assistant', content }))
      res.write(sseChunk({}, 'stop'))
      res.end('data: [DONE]\n\n')
    }

    // Turn 1 of Chief evaluation: call list_assets
    if (authorMsg.includes('评估重复资产')) {
      if (last.role !== 'tool') {
        return sendToolCalls([{ name: 'list_assets', args: { kind: 'all' } }])
      }
      listAssetsResult = JSON.parse(textOf(last.content))
      return sendText(
        `已完成全库评估：发现人物疑似重复 ${listAssetsResult.suspectedDuplicateCharacters.length} 组，词条疑似重复 ${listAssetsResult.suspectedDuplicateLore.length} 组。请确认是否合并。`,
      )
    }

    // Turn 2 of Chief confirmation: execute merge_characters & merge_lore
    if (authorMsg.includes('确认全部合并')) {
      if (last.role !== 'tool') {
        const charGroup = listAssetsResult.suspectedDuplicateCharacters[0]
        const loreGroup = listAssetsResult.suspectedDuplicateLore[0]
        return sendToolCalls([
          {
            name: 'merge_characters',
            args: {
              targetId: '林远',
              sourceIds: ['林远（少年）'],
              mergedProfile: {
                identity: '渡口掌灯人，少年时曾是船帮学徒',
                background: '真实身世与十年前沉船案有关（机密）',
              },
              syncReferences: true,
              reason: '名称带阶段括号后缀的同一人物',
            },
          },
          {
            name: 'merge_lore',
            args: {
              targetId: loreGroup.ids[0],
              sourceIds: [loreGroup.ids[1]],
              mergedEntry: {
                title: '黑水渡',
                summary: '城北暗河渡口，也是走私账册藏匿处',
              },
              reason: '“黑水渡”与“黑水渡口”指代同一地点',
            },
          },
        ])
      }
      return sendText('已完成全部重复资产深度合并，旧名称已收编为别名并同步修复正史引用。')
    }

    return sendText('ok')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const mockUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'

  const service = await buildApp(join(tmp, 'data'), 'merge-pass')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await service.app.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  const { app, library } = service
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'merge-pass' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  async function req(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    payload?: unknown,
    expected = 200,
  ) {
    const r = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(r.statusCode, expected, `${method} ${path}: ${r.body}`)
    return r.json()
  }

  const gw = await req('POST', '/settings/gateways', {
    name: 'ChiefMock',
    url: mockUrl,
    protocol: 'chat',
  })
  await req('POST', '/settings/models', {
    name: 'ChiefModel',
    gateway: gw.id,
    model: 'mock-chief',
    prompt: '',
  })

  const createdBook = await req('POST', '/books', { title: '去重测试集' })
  const bp = `/books/${createdBook.id}`
  const ch = await req('POST', `${bp}/chapters`, { title: '第一章 雨夜渡口', volume: '第一卷' })

  // Seed duplicate characters: "林远" and "林远（少年）"
  const charAId = randomUUID()
  const charBId = randomUUID()
  await req('PUT', `${bp}/characters/${charAId}`, {
    version: '',
    name: '林远',
    aliases: ['远哥'],
    role: 'protagonist',
    faction: '渡口船帮',
    status: 'active',
    tags: ['视角人物'],
    identity: '渡口掌灯人',
    appearance: '眉骨有旧疤',
    personality: '寡言克制',
    motivation: '查清沉船真相',
    relationships: '与沈青互为忌惮',
    background: '',
    customFields: [{ label: '兵器', value: '青钢短刀', visibility: 'public' }],
  })
  await req('PUT', `${bp}/characters/${charBId}`, {
    version: '',
    name: '林远（少年）',
    aliases: ['小远'],
    role: 'supporting',
    faction: '',
    status: 'active',
    tags: ['少年篇'],
    identity: '船帮学徒',
    appearance: '瘦削敏捷',
    personality: '',
    motivation: '',
    relationships: '',
    background: '十年前沉船唯一幸存者',
    customFields: [{ label: '底牌', value: '熟水性', visibility: 'secret' }],
  })

  // Seed duplicate lore: "黑水渡" (public) and "黑水渡口" (secret, referencing "林远（少年）")
  const loreAId = randomUUID()
  const loreBId = randomUUID()
  await req('PUT', `${bp}/lore/${loreAId}`, {
    version: '',
    title: '黑水渡',
    category: 'location',
    aliases: [],
    tags: ['地点'],
    summary: '城北暗河渡口',
    content: '每逢朔夜雾浓。',
    relatedCharacters: ['林远'],
    visibility: 'public',
  })
  await req('PUT', `${bp}/lore/${loreBId}`, {
    version: '',
    title: '黑水渡口',
    category: 'location',
    aliases: ['北渡'],
    tags: ['暗线'],
    summary: '船帮暗中藏匿账册之地',
    content: '暗桩下埋着旧账册。',
    relatedCharacters: ['林远（少年）'],
    visibility: 'secret',
  })

  // Seed another lore referencing "林远（少年）" to verify reference sync
  const loreRefId = randomUUID()
  await req('PUT', `${bp}/lore/${loreRefId}`, {
    version: '',
    title: '旧渡牌',
    category: 'item',
    aliases: [],
    tags: [],
    summary: '少年林远捡到的木牌',
    content: '',
    relatedCharacters: ['林远（少年）'],
    visibility: 'public',
  })

  // Seed a manual canon fact referencing "林远（少年）"
  const fact = await req('POST', `${bp}/facts`, {
    chapter: ch.id,
    kind: 'possession',
    subject: '林远（少年）',
    key: '旧渡牌',
    value: '收起一块沉船木牌',
    evidence: '手动补录',
    action: 'set',
    audience: 'visible',
    certainty: 'explicit',
  })

  // 1. Chief evaluates duplicates via list_assets
  const evalResp = await req('POST', `${bp}/chief/chat`, {
    scope: 'book',
    scopeId: '',
    message: '请评估重复资产并给出建议',
    stream: false,
  })
  assert.match(evalResp.chiefMessage.content, /发现人物疑似重复 1 组/)
  assert.match(evalResp.chiefMessage.content, /词条疑似重复 1 组/)
  assert.equal(listAssetsResult.suspectedDuplicateCharacters.length, 1)
  assert.equal(listAssetsResult.suspectedDuplicateLore.length, 1)

  // 2. Author confirms -> Chief executes merge_characters & merge_lore
  const mergeResp = await req('POST', `${bp}/chief/chat`, {
    scope: 'book',
    scopeId: '',
    message: '确认全部合并',
    stream: false,
  })
  assert.equal(mergeResp.actions.length, 2)
  assert.equal(mergeResp.actions[0].type, 'characters_merged')
  assert.equal(mergeResp.actions[1].type, 'lore_merged')

  // Verify characters merged cleanly
  const bookAfter = await req('GET', bp)
  assert.equal(bookAfter.characters.length, 1)
  const mergedChar = bookAfter.characters[0]
  assert.equal(mergedChar.name, '林远')
  assert.ok(mergedChar.aliases.includes('林远（少年）'))
  assert.ok(mergedChar.aliases.includes('小远'))
  assert.ok(mergedChar.aliases.includes('远哥'))
  assert.equal(mergedChar.customFields.length, 2)
  assert.match(mergedChar.identity, /渡口掌灯人/)

  // Verify lore merged & secret visibility preserved!
  assert.equal(bookAfter.lore.length, 2)
  const mergedLore = bookAfter.lore.find((l: any) => l.title === '黑水渡')
  assert.ok(mergedLore)
  assert.equal(mergedLore.visibility, 'secret', '合并包含 secret 词条时默认保留 secret 边界')
  assert.ok(mergedLore.aliases.includes('黑水渡口'))
  assert.ok(mergedLore.aliases.includes('北渡'))

  // Verify references synced (lore.relatedCharacters + facts.subject)
  const refLore = bookAfter.lore.find((l: any) => l.id === loreRefId)
  assert.deepEqual(refLore.relatedCharacters, ['林远'])
  const factsAfter = await req('GET', `${bp}/facts`)
  const syncedFact = factsAfter.find((f: any) => f.id === fact.id)
  assert.equal(syncedFact.subject, '林远')

  // 3. Verify merge audit logs exist and one-click rollback restores everything!
  const audits = await req('GET', `${bp}/assets/audit`)
  const charMergeAudit = audits.find((a: any) => a.action === 'merge' && a.assetKind === 'character')
  const loreMergeAudit = audits.find((a: any) => a.action === 'merge' && a.assetKind === 'lore')
  assert.ok(charMergeAudit && loreMergeAudit)

  const revertedCharLog = await req('POST', `${bp}/assets/audit/${charMergeAudit.id}/revert`, {})
  assert.equal(revertedCharLog.reverted, true)
  const revertedLoreLog = await req('POST', `${bp}/assets/audit/${loreMergeAudit.id}/revert`, {})
  assert.equal(revertedLoreLog.reverted, true)

  const bookRolledBack = await req('GET', bp)
  assert.equal(bookRolledBack.characters.length, 2, '一键回滚应还原被合并的人物卡')
  assert.equal(bookRolledBack.lore.length, 3, '一键回滚应还原被合并的词条')
  const refLoreRolledBack = bookRolledBack.lore.find((l: any) => l.id === loreRefId)
  assert.deepEqual(refLoreRolledBack.relatedCharacters, ['林远（少年）'])
  const factsRolledBack = await req('GET', `${bp}/facts`)
  assert.equal(factsRolledBack.find((f: any) => f.id === fact.id).subject, '林远（少年）')

  // 4. Verify applyOrganizePlan matches via alias / normalized name without creating new duplicate
  const bookInst = library.get(createdBook.id)
  // First remove charB so only "林远" exists, then import "林远（成年）" via organizer
  bookInst.deleteCharacter(charBId)
  const orgPlan = organizePlanSchema.parse({
    summary: '导入测试',
    characters: [
      {
        name: '林远（成年）',
        aliases: ['陈渡头'],
        motivation: '追查到底',
      },
    ],
  })
  applyOrganizePlan(bookInst, orgPlan)
  assert.equal(bookInst.characters().length, 1, '收件箱整理规范化同名应复用已有卡片而非分裂')
  assert.ok(bookInst.characters()[0].aliases.includes('林远（成年）'))

  // 5. Verify manual author annotation editing + quote re-anchoring
  const draftText = '第一句：风雪拍打窗棂。\n\n第二句：林远吹熄了油灯。'
  await req('PUT', `${bp}/chapters/${ch.id}/draft`, {
    text: draftText,
    base: '',
    version: '',
  })
  const createdAnn = await req('POST', `${bp}/chapters/${ch.id}/annotations`, {
    quote: '风雪拍打窗棂。',
    issue: '这里环境描写再冷一点',
  })
  assert.equal(createdAnn.source, 'author')
  assert.equal(createdAnn.startOffset, draftText.indexOf('风雪拍打窗棂。'))

  // Edit both issue and quote -> re-anchors to second sentence
  const editedAnn = await req('PATCH', `${bp}/chapters/${ch.id}/annotations/${createdAnn.id}`, {
    quote: '林远吹熄了油灯。',
    issue: '改成他先停顿半息再吹灯',
  })
  assert.equal(editedAnn.issue, '改成他先停顿半息再吹灯')
  assert.equal(editedAnn.quote, '林远吹熄了油灯。')
  assert.equal(editedAnn.startOffset, draftText.indexOf('林远吹熄了油灯。'))
  assert.equal(editedAnn.endOffset, draftText.indexOf('林远吹熄了油灯。') + '林远吹熄了油灯。'.length)

  // Clear quote -> becomes chapter-level annotation with -1 offsets
  const clearedQuoteAnn = await req('PATCH', `${bp}/chapters/${ch.id}/annotations/${createdAnn.id}`, {
    quote: '',
    issue: '整章节奏再收紧一点',
  })
  assert.equal(clearedQuoteAnn.quote, '')
  assert.equal(clearedQuoteAnn.startOffset, -1)
  assert.equal(clearedQuoteAnn.endOffset, -1)
})
