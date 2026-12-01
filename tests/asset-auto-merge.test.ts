import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../apps/server/app.js'
import { gateway } from './gateway.js'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

test('V2 完章静默资产入库：别名合并、路人过滤、手工字段锁防覆盖、一键审计回滚与主编多轮对话决议', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-automerge-'))

  // Custom mock gateway that also supports OpenAI Chat Completions tool calls for Chief chat!
  let chiefTurn = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const messages = body.messages ?? []
    const lastMsg = messages.at(-1)
    const rawContent = Array.isArray(lastMsg?.content)
      ? lastMsg.content.map((i: any) => i.text ?? '').join('')
      : lastMsg?.content
    let payload: any = rawContent
    try {
      payload = JSON.parse(String(rawContent))
    } catch {
      // plain text or tool message
    }

    const sendText = (text: string) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const [delta, finish_reason] of [
        [{ role: 'assistant', content: text }, null],
        [{}, 'stop'],
      ]) {
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'mock',
              object: 'chat.completion.chunk',
              model: body.model,
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            '\n\n',
        )
      }
      res.write('data: [DONE]\n\n')
      res.end()
    }

    const sendToolCall = (name: string, args: Record<string, unknown>) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'mock',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_' + (++chiefTurn),
                      type: 'function',
                      function: { name, arguments: JSON.stringify(args) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }) +
          '\n\n',
      )
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'mock',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          }) +
          '\n\n',
      )
      res.write('data: [DONE]\n\n')
      res.end()
    }

    // Tool result continuation for Chief chat
    if (lastMsg?.role === 'tool') {
      return sendText('已将这条风格规则记入全书决议账本，后续所有章节自动生效。')
    }

    // Chief free chat request -> call upsert_decision tool
    if (payload?.authorMessage && String(payload.authorMessage).includes('冷硬')) {
      return sendToolCall('upsert_decision', {
        scope: 'book',
        category: 'tone',
        content: '从第三卷开始主角说话更冷硬，少用反问句。',
      })
    }

    // Archivist segmentation
    if (payload?.task?.includes('按实际正文分场')) {
      return sendText(JSON.stringify([{ start: String(payload.text).slice(0, 10), time: '开篇', pov: '林远' }]))
    }

    // Archivist extraction with alias update, author-locked overwrite attempt, bystander, and new lore
    if (payload?.parts) {
      const s = payload.parts[0].scene
      return sendText(
        JSON.stringify({
          facts: [
            {
              scene: s,
              kind: 'possession',
              subject: '林远',
              key: '玄铁令牌',
              value: '林远在渡口拾得一块玄铁令牌',
              evidence: '林远拾起玄铁令牌收入袖中',
              topics: ['令牌'],
              certainty: 'explicit',
              audience: 'visible',
              action: 'set',
              windowDays: null,
            },
          ],
          uses: [],
          proposals: [
            {
              // Uses alias "远哥" -> MUST merge into existing "林远", fill empty `appearance`, NEVER overwrite locked `personality`!
              kind: 'character',
              mode: 'update',
              reason: '正文写出了林远外貌并试图覆盖性格',
              evidence: '远哥左眉有一道旧疤',
              data: {
                name: '远哥',
                appearance: '左眉有一道细长旧疤',
                personality: 'AI试图覆盖的性格（应被手工锁拦住）',
                background: 'AI试图覆盖的背景（应被手工锁拦住）',
              },
            },
            {
              // One-off bystander -> MUST be filtered out!
              kind: 'character',
              mode: 'create',
              reason: '客栈端茶的小二',
              evidence: '店小二端上两碗热茶',
              data: { name: '店小二', role: 'other', identity: '端茶' },
            },
            {
              // Important new named character -> MUST be auto-created!
              kind: 'character',
              mode: 'create',
              reason: '重要新角色登场',
              evidence: '顾长风抱刀立在渡口石碑旁',
              data: { name: '顾长风', role: 'major', identity: '镇抚司百户', appearance: '玄衣佩刀' },
            },
            {
              // New lore item -> MUST be auto-created!
              kind: 'lore',
              mode: 'create',
              reason: '核心道具出现',
              evidence: '林远拾起玄铁令牌收入袖中',
              data: {
                title: '玄铁令牌',
                category: 'item',
                summary: '镇抚司秘制通行铁令',
                visibility: 'public',
              },
            },
          ],
        }),
      )
    }

    sendText('已收到。')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const mockUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/custom/v1'

  const { app, library, scheduler } = await buildApp(dir, 'test-password')
  t.after(async () => {
    await app.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  })

  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'test-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url: '/api' + url, headers: { cookie }, payload })
    assert.equal(res.statusCode, 200, `${method} ${url} failed: ${res.body}`)
    return res.json()
  }

  const g = await req('POST', '/settings/gateways', { name: 'G', url: mockUrl, protocol: 'chat' })
  await req('POST', '/settings/models', { name: 'M', gateway: g.id, model: 'test-model', prompt: '' })
  const b = await req('POST', '/books', { title: '归档测试录' })
  const bp = `/books/${b.id}`
  const ch1 = await req('POST', `${bp}/chapters`, { title: '第一章 渡口拾令', volume: '第一卷' })

  // 1. Author manually creates character 林远 with alias 远哥 and edits personality & background (locks those fields!)
  const linId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const createdLin = await req('PUT', `${bp}/characters/${linId}`, {
    version: '',
    name: '林远',
    aliases: ['远哥'],
    role: 'protagonist',
    personality: '作者亲手写的性格：沉稳寡言',
    background: '作者亲手写的秘密背景：前朝遗孤',
    appearance: '',
  })
  assert.ok(createdLin._meta.manualFields.includes('personality'))
  assert.ok(createdLin._meta.manualFields.includes('background'))
  assert.ok(!createdLin._meta.manualFields.includes('appearance'), '空字段不应被手工锁住')

  // 2. Author completes chapter 1 -> immediate non-blocking return + silent background auto-merge
  const text1 =
    '雨雾压低渡口。远哥左眉有一道旧疤，店小二端上两碗热茶。顾长风抱刀立在渡口石碑旁，林远拾起玄铁令牌收入袖中。'
  const draft1 = await req('PUT', `${bp}/chapters/${ch1.id}/draft`, { text: text1, base: '', version: '' })
  const completed = await req('POST', `${bp}/chapters/${ch1.id}/complete`, {
    text: text1,
    base: '',
    version: draft1.version,
  })
  assert.ok(completed.revision)
  assert.ok(completed.graphId)
  await scheduler.waitGraph(completed.graphId)
  const completedGraph = await req('GET', `${bp}/workflows/${completed.graphId}`)
  assert.equal(completedGraph.status, 'done', `后台归档图应成功完成：${JSON.stringify(completedGraph)}`)

  const book = library.get(b.id)
  const chars = book.characters()
  // Alias merged into 林远, no duplicate 远哥, bystander 店小二 filtered, 顾长风 created!
  assert.equal(chars.filter((c) => c.name === '远哥').length, 0, '别名远哥不得分裂新建人物卡')
  assert.equal(chars.filter((c) => c.name === '店小二').length, 0, '路人店小二应被过滤不建卡')
  const linAfter = chars.find((c) => c.name === '林远')!
  assert.equal(linAfter.personality, '作者亲手写的性格：沉稳寡言', '手工锁定字段绝不可被自动入库覆盖')
  assert.equal(linAfter.background, '作者亲手写的秘密背景：前朝遗孤', '手工锁定字段绝不可被自动入库覆盖')
  assert.equal(linAfter.appearance, '左眉有一道细长旧疤', '空白非锁字段应自动增量补全')
  assert.equal(linAfter._meta?.lastAutoUpdatedChapter, ch1.id)

  const gu = chars.find((c) => c.name === '顾长风')
  assert.ok(gu, '具名重要新角色顾长风应自动建卡')
  assert.equal(gu._meta?.autoCreatedChapter, ch1.id)

  const lore = book.lore()
  assert.ok(lore.some((l) => l.title === '玄铁令牌'), '关键词条玄铁令牌应免审批自动入库')

  // 3. Audit log & one-click revert!
  const logs = await req('GET', `${bp}/assets/audit`)
  assert.ok(logs.length >= 3)
  const guCreateLog = logs.find((l: any) => l.assetKind === 'character' && l.action === 'create' && l.assetId === gu.id)
  const linUpdateLog = logs.find((l: any) => l.assetKind === 'character' && l.action === 'update' && l.assetId === linId)
  assert.ok(guCreateLog && linUpdateLog)

  // Revert auto-created 顾长风 -> card deleted cleanly
  await req('POST', `${bp}/assets/audit/${guCreateLog.id}/revert`, {})
  assert.equal(book.characters().some((c) => c.name === '顾长风'), false, '回滚 create 审计应移除自动新建卡片')

  // Revert auto-updated 林远 -> appearance restored to empty while preserving author fields
  await req('POST', `${bp}/assets/audit/${linUpdateLog.id}/revert`, {})
  const linReverted = book.characters().find((c) => c.id === linId)!
  assert.equal(linReverted.appearance, '', '回滚 update 审计应还原之前的外貌字段')
  assert.equal(linReverted.personality, '作者亲手写的性格：沉稳寡言')

  const loreLog = logs.find((l: any) => l.assetKind === 'lore' && l.action === 'create')
  const entry = book.lore().find(l => l.id === loreLog.assetId)!
  book.saveLore(entry.id, { ...entry, summary: '作者补记' }, entry.version, { trackManual: true })
  const keep = await req('POST', `${bp}/assets/audit/${loreLog.id}/revert`, {})
  assert.equal(keep.revertResult.outcome, 'preserved')
  assert.equal(book.lore().find(l => l.id === entry.id)?.summary, '作者补记')
  assert.deepEqual(await req('POST', `${bp}/assets/audit/${loreLog.id}/revert`, {}), keep)

  const { id: cardId, version, ...before } = linReverted
  const after = { ...before, appearance: '新外貌', motivation: '新动机' }
  const updated = book.saveCharacter(cardId, after, version)
  const log = book.addAuditLog({ chapter: ch1.id, assetKind: 'character', assetId: cardId, action: 'update', before, after })
  book.saveCharacter(cardId, { ...after, motivation: '作者自己的动机' }, updated.version, { trackManual: true })
  const partial = await req('POST', `${bp}/assets/audit/${log.id}/revert`, {})
  assert.deepEqual(partial.revertResult, { outcome: 'partial', restored: ['appearance'], preserved: ['motivation'] })
  const finalCard = book.characters().find(c => c.id === cardId)!
  assert.equal(finalCard.motivation, '作者自己的动机')
  assert.equal(finalCard.appearance, before.appearance)
  assert.ok(finalCard._meta?.manualFields.includes('motivation'))

  const factLog = logs.find((l: any) => l.assetKind === 'fact')
  assert.ok(factLog)
  const oldLog = book.addAuditLog({ chapter: ch1.id, revision: factLog.revision, assetKind: 'fact',
    assetId: factLog.assetId, action: 'create', before: null, after: { value: factLog.after.value } })
  const oldResult = await req('POST', `${bp}/assets/audit/${oldLog.id}/revert`, {})
  assert.equal(oldResult.revertResult.outcome, 'preserved')
  assert.equal(book.facts().find(f => f.id === factLog.assetId)?.status, 'accepted')
  book.updateFact(factLog.assetId, { evidence: '作者重新核对的证据' })
  const factResult = await req('POST', `${bp}/assets/audit/${factLog.id}/revert`, {})
  assert.equal(factResult.revertResult.outcome, 'preserved')
  assert.equal(book.facts().find(f => f.id === factLog.assetId)?.evidence, '作者重新核对的证据')

  // 4. Chief multi-turn chat calls upsert_decision and persists messages & decisions
  const chatRes = await req('POST', `${bp}/chief/chat`, {
    scope: 'book',
    message: '记住，从第三卷开始主角说话要更冷硬，少用反问句。',
  })
  assert.match(chatRes.chiefMessage.content, /决议账本/)
  assert.ok(chatRes.actions.some((a: any) => a.type === 'decision'))

  const decisions = await req('GET', `${bp}/decisions`)
  assert.equal(decisions.length, 1)
  assert.match(decisions[0].content, /冷硬/)

  const messages = await req('GET', `${bp}/chief/messages?scope=book`)
  assert.equal(messages.length, 2)
  assert.equal(messages[0].role, 'author')
  assert.equal(messages[1].role, 'chief')
})
