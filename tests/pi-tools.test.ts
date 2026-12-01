import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildApp } from '../apps/server/app.js'

function sseChunk(delta: Record<string, unknown>, finish_reason: string | null = null) {
  return (
    'data: ' +
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      model: 'pi-tool-model',
      choices: [{ index: 0, delta, finish_reason }],
    }) +
    '\n\n'
  )
}

test('Pi Agent 多轮工具调用、JSON 失败自修复、资产提案闭环与执笔零工具隔离', async (t) => {
  const requests: { body: any; headers: Record<string, unknown> }[] = []
  let badPlanAttempted = false

  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    requests.push({ body, headers: req.headers })

    const textOf = (c: any) => (Array.isArray(c) ? c.map((x: any) => x.text ?? '').join('') : String(c ?? ''))
    const messages = body.messages ?? []
    const last = messages.at(-1)
    const userFirst = textOf(messages.find((m: any) => m.role === 'user')?.content)

    res.writeHead(200, { 'Content-Type': 'text/event-stream' })

    // 1. Planner discuss: turn 1 calls get_chapter_excerpt + propose_lore; turn 2 answers with tool findings!
    if (String(userFirst).includes('讨论作者的问题')) {
      if (last.role !== 'tool') {
        res.write(
          sseChunk({
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_read_1',
                type: 'function',
                function: {
                  name: 'get_chapter_excerpt',
                  arguments: JSON.stringify({ chapterTitle: '雨夜初见' }),
                },
              },
              {
                index: 1,
                id: 'call_prop_1',
                type: 'function',
                function: {
                  name: 'propose_lore',
                  arguments: JSON.stringify({
                    title: '青铜渡牌',
                    category: 'item',
                    summary: '夜渡黑水渡的信物，背面刻着船帮暗记。',
                    visibility: 'public',
                    reason: '讨论中新确立的关键道具',
                    evidence: '第一章提过夜渡凭证',
                  }),
                },
              },
            ],
          }),
        )
        res.write(sseChunk({}, 'tool_calls'))
        res.end('data: [DONE]\n\n')
        return
      }
      const toolTexts = messages
        .filter((m: any) => m.role === 'tool')
        .map((m: any) => textOf(m.content))
        .join('\n')
      assert.match(toolTexts, /青铜渡牌/)
      assert.match(toolTexts, /沉船木牌/)
      res.write(sseChunk({ role: 'assistant', content: '已核对第一章原文里的沉船木牌，并提交青铜渡牌词条提案。' }))
      res.write(sseChunk({}, 'stop'))
      res.end('data: [DONE]\n\n')
      return
    }

    // 2. Plan with intentional invalid JSON on turn 1 -> verify Pi self-repair turn succeeds!
    if (String(userFirst).includes('按顺序返回 JSON 数组')) {
      if (!badPlanAttempted) {
        badPlanAttempted = true
        res.write(sseChunk({ role: 'assistant', content: '好的，我先想想怎么分场，等会给你格式。' }))
        res.write(sseChunk({}, 'stop'))
        res.end('data: [DONE]\n\n')
        return
      }
      assert.match(textOf(last.content), /未通过结构化校验/)
      res.write(
        sseChunk({
          role: 'assistant',
          content: JSON.stringify([
            {
              pov: '林远',
              time: '当晚',
              goal: '验看青铜渡牌',
              characters: ['沈青'],
              topics: ['青铜渡牌'],
              visible: ['渡牌背面的刻痕'],
              targetWords: 1200,
              tone: '低沉紧绷',
            },
          ]),
        }),
      )
      res.write(sseChunk({}, 'stop'))
      res.end('data: [DONE]\n\n')
      return
    }

    // 3. Curate task via Pi propose_character tool!
    if (String(userFirst).includes('提炼需要新建或补充更新的重要人物卡与词条百科')) {
      if (last.role !== 'tool') {
        res.write(
          sseChunk({
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_char_1',
                type: 'function',
                function: {
                  name: 'propose_character',
                  arguments: JSON.stringify({
                    name: '沈青',
                    role: 'major',
                    faction: '渡口船帮',
                    identity: '掌管渡牌的账房先生',
                    appearance: '右眉有一道浅疤',
                    personality: '精于算计，言语带笑',
                    reason: '第一章新出场的核心人物',
                    evidence: '沈青右眉带疤，笑着收起沉船木牌',
                  }),
                },
              },
            ],
          }),
        )
        res.write(sseChunk({}, 'tool_calls'))
        res.end('data: [DONE]\n\n')
        return
      }
      res.write(sseChunk({ role: 'assistant', content: '已完成本章人物提案提炼。' }))
      res.write(sseChunk({}, 'stop'))
      res.end('data: [DONE]\n\n')
      return
    }

    // 4. Chief coordinate with brief & reason
    if (String(userFirst).includes('选择委派步骤')) {
      res.write(
        sseChunk({
          role: 'assistant',
          content: JSON.stringify({
            action: 'write',
            planFirst: false,
            reviewAfter: true,
            brief: '紧扣渡牌刻痕推进试探',
            reason: '分场已完备，直接进入执笔并安排双重审稿',
          }),
        }),
      )
      res.write(sseChunk({}, 'stop'))
      res.end('data: [DONE]\n\n')
      return
    }

    // 5. Archive segmentation & fact extraction (with optional proposals!)
    if (String(userFirst).includes('按实际正文分场')) {
      res.write(
        sseChunk({
          role: 'assistant',
          content: JSON.stringify([{ start: '沈青右眉带疤', time: '开篇', pov: '林远' }]),
        }),
      )
      res.write(sseChunk({}, 'stop'))
      res.end('data: [DONE]\n\n')
      return
    }
    if (String(userFirst).includes('前文索引仅用于关联')) {
      res.write(sseChunk({ role: 'assistant', content: JSON.stringify({ facts: [], uses: [] }) }))
      res.write(sseChunk({}, 'stop'))
      res.end('data: [DONE]\n\n')
      return
    }

    // 6. Continuity / Editor review
    if (String(userFirst).includes('allowedEdits')) {
      res.write(sseChunk({ role: 'assistant', content: '[]' }))
      res.write(sseChunk({}, 'stop'))
      res.end('data: [DONE]\n\n')
      return
    }

    // 7. Writer (must be a completely fresh ephemeral Agent: ZERO tools, ZERO shared session headers/keys!)
    assert.equal(body.tools, undefined, 'writer MUST NOT receive any Pi tools')
    assert.equal(body.prompt_cache_key, undefined, 'writer MUST NOT share prompt_cache_key')
    assert.equal(req.headers['session-id'], undefined, 'writer MUST NOT send session-id')
    assert.equal(req.headers['x-session-id'], undefined, 'writer MUST NOT send x-session-id')
    assert.equal(req.headers['x-client-request-id'], undefined, 'writer MUST NOT send x-client-request-id')
    assert.equal(messages.length, 2, 'writer MUST start with fresh [system, user] messages only')
    res.write(sseChunk({ role: 'assistant', content: '林远接过青铜渡牌，指腹摩挲过背面那道细微刻痕。' }))
    res.write(sseChunk({}, 'stop'))
    res.end('data: [DONE]\n\n')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const mockUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'

  const tmp = mkdtempSync(join(tmpdir(), 'xuande-pitools-'))
  const service = await buildApp(join(tmp, 'data'), 'pitools-password')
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
    payload: { password: 'pitools-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  async function req(path: string, method: any = 'GET', payload?: any, expected = 200) {
    const r = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(r.statusCode, expected, path + ' ' + r.body)
    return r.json()
  }

  const { id: gid } = await req('/settings/gateways', 'POST', {
    name: 'PiTool网关',
    url: mockUrl,
    protocol: 'chat',
  })
  await req('/settings/models', 'POST', {
    gateway: gid,
    name: '主力模型',
    model: 'pi-tool-model',
    prompt: '',
  })

  const { id: bid } = await req('/books', 'POST', { title: '渡牌记' })
  const bp = '/books/' + bid
  const c1 = await req(bp + '/chapters', 'POST', { title: '雨夜初见', volume: '第一卷' })
  const c2 = await req(bp + '/chapters', 'POST', { title: '验牌试探', volume: '第一卷' })

  await req(bp + '/chapters/' + c1.id + '/draft', 'PUT', {
    text: '沈青右眉带疤，笑着收起沉船木牌。',
    base: '',
    version: '',
  })
  const d1 = await req(bp + '/chapters/' + c1.id)
  const fin = await req(bp + '/chapters/' + c1.id + '/finalize', 'POST', d1.draft)
  await jobs.tail
  assert.equal((await req(bp + '/jobs/' + fin.run)).status, 'done')

  // A. Test Pi multi-turn tools in planner discuss (reads ch1 excerpt + creates lore proposal!)
  const discussRun = await req(bp + '/chapters/' + c2.id + '/jobs', 'POST', {
    kind: 'discuss',
    instruction: '查一下第一章木牌描写，顺便把青铜渡牌记进词条',
  })
  await jobs.tail
  const discussDetail = await req(bp + '/jobs/' + discussRun.id)
  assert.equal(discussDetail.status, 'done', discussDetail.error)
  assert.match(discussDetail.result.text, /沉船木牌/)
  assert.equal(discussDetail.result.createdProposals, 1)
  assert.equal(discussDetail.calls[0].tools.length, 2)
  assert.equal(discussDetail.calls[0].tools[0].toolName, 'get_chapter_excerpt')
  assert.equal(discussDetail.calls[0].tools[1].toolName, 'propose_lore')

  // B. Test Pi curate task creating character proposal via tool
  const curateRun = await req(bp + '/chapters/' + c1.id + '/jobs', 'POST', { kind: 'curate' })
  await jobs.tail
  const curateDetail = await req(bp + '/jobs/' + curateRun.id)
  assert.equal(curateDetail.status, 'done', curateDetail.error)
  assert.equal(curateDetail.result.createdProposals, 1)

  // Verify proposals in inbox and accept both!
  const proposals = await req(bp + '/proposals?status=pending')
  assert.equal(proposals.length, 2)
  const loreProp = proposals.find((p: any) => p.kind === 'lore')
  const charProp = proposals.find((p: any) => p.kind === 'character')
  await req(bp + '/proposals/' + loreProp.id + '/accept', 'POST', {})
  await req(bp + '/proposals/' + charProp.id + '/accept', 'POST', {
    data: { faction: '黑水船帮' },
  })
  const bookAfter = await req(bp)
  assert.equal(bookAfter.lore.length, 1)
  assert.equal(bookAfter.lore[0].title, '青铜渡牌')
  assert.equal(bookAfter.characters.length, 1)
  assert.equal(bookAfter.characters[0].name, '沈青')
  assert.equal(bookAfter.characters[0].faction, '黑水船帮')
  assert.equal(bookAfter.stats.pendingProposals, 0)

  // C. Test JSON self-repair inside same Pi session on plan!
  const planRun = await req(bp + '/chapters/' + c2.id + '/jobs', 'POST', {
    kind: 'plan',
    instruction: '安排验牌一场',
  })
  await jobs.tail
  const planDetail = await req(bp + '/jobs/' + planRun.id)
  assert.equal(planDetail.status, 'done', planDetail.error)
  assert.equal(planDetail.result.scenes.length, 1)
  assert.equal(planDetail.result.scenes[0].targetWords, 1200)
  assert.equal(planDetail.result.scenes[0].tone, '低沉紧绷')

  // D. Save scene & run Chief coordinate -> writer gets targetWords/tone/lore/character & ZERO tools; continuity gets read-only tools!
  await req(bp + '/chapters/' + c2.id + '/scenes', 'PUT', planDetail.result.scenes)
  const coordRun = await req(bp + '/chapters/' + c2.id + '/jobs', 'POST', {
    kind: 'coordinate',
    instruction: '直接起草并审稿',
  })
  await jobs.tail
  const coordDetail = await req(bp + '/jobs/' + coordRun.id)
  assert.equal(coordDetail.status, 'done', coordDetail.error)
  assert.equal(coordDetail.result.brief, '紧扣渡牌刻痕推进试探')
  assert.equal(coordDetail.result.reason, '分场已完备，直接进入执笔并安排双重审稿')
  assert.match(coordDetail.result.text, /青铜渡牌/)

  // Verify chief received global book context + read-only Pi tools, and keeps chiefMemory on next call!
  const firstChiefReq = requests.find((r) => JSON.stringify(r.body.messages).includes('选择委派步骤'))
  assert.ok(firstChiefReq, 'chief should be called')
  assert.ok(
    Array.isArray(firstChiefReq.body.tools) &&
      firstChiefReq.body.tools.some((t: any) => t.function?.name === 'search_book'),
    'chief should receive read-only Pi research tools',
  )
  assert.match(JSON.stringify(firstChiefReq.body.messages), /chapterIndex/)

  const coordRun2 = await req(bp + '/chapters/' + c2.id + '/jobs', 'POST', {
    kind: 'coordinate',
    instruction: '再按刚才的基调写一版',
  })
  await jobs.tail
  assert.equal((await req(bp + '/jobs/' + coordRun2.id)).status, 'done')
  const secondChiefReq = requests
    .filter((r) => JSON.stringify(r.body.messages).includes('选择委派步骤'))
    .at(-1)
  assert.match(
    JSON.stringify(secondChiefReq?.body.messages),
    /紧扣渡牌刻痕推进试探/,
    'chief should retain cross-turn editorial memory (chiefMemory)',
  )

  // Verify continuity request included research tools while writer had none
  const continuityReq = requests.find(
    (r) =>
      JSON.stringify(r.body.messages).includes('allowedEdits') &&
      Array.isArray(r.body.tools) &&
      r.body.tools.some((t: any) => t.function?.name === 'get_chapter_excerpt'),
  )
  assert.ok(continuityReq, 'continuity reviewer should receive Pi research tools')
})
