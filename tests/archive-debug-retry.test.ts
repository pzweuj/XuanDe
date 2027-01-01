import { sendFileTool } from './gateway.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../apps/server/app.js'
import { parseArchiveAnswer, parseCombinedArchiveAnswer } from '../apps/server/story.js'
import { splitArchiveUnitInHalf, verifyFacts } from '../apps/server/context.js'
import { runAgent } from '../apps/server/runtime-pi.js'

function startFlakyGateway(handler: (body: any, attempt: number, req: http.IncomingMessage, res: http.ServerResponse) => void) {
  let count = 0
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      count++
      let parsed: any = {}
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {}
      handler(parsed, count, req, res)
    })
  })
  return new Promise<{ url: string; close: () => Promise<void>; resetCount: () => void; getCount: () => number }>(
    (resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number }
        resolve({
          url: `http://127.0.0.1:${addr.port}/v1`,
          close: () =>
            new Promise((r) => {
              server.close(() => r())
              server.closeAllConnections?.()
            }),
          resetCount: () => {
            count = 0
          },
          getCount: () => count,
        })
      })
    },
  )
}

function sendChatSse(res: http.ServerResponse, content: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      }) +
      '\n\n',
  )
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      }) +
      '\n\n',
  )
  res.write('data: [DONE]\n\n')
  res.end()
}

test('完章归档：上游流提前断连(aborted)自动重试恢复 + 持久失败写入 Debug 诊断 + 一键重试成功', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-archive-debug-'))
  let mode: 'drop_once_then_ok' | 'always_fail' | 'always_ok' = 'drop_once_then_ok'
  let segAttempts = 0

  let pauseExtraction: (() => Promise<void>) | undefined
  const gw = await startFlakyGateway(async (body, _attempt, _req, res) => {
    const rawUserContent = body.messages.find((m: any) => m.role === 'tool')?.content
    if (!rawUserContent) return sendFileTool(res, 'read_task_file', {})
    const writeResult = (res: http.ServerResponse, content: string) => sendFileTool(res, 'write_task_file', { content })
    const userMsg = Array.isArray(rawUserContent)
      ? rawUserContent.map((c: any) => (typeof c === 'string' ? c : c?.text ?? '')).join('')
      : String(rawUserContent ?? '')
    let payload: any = {}
    try {
      payload = JSON.parse(userMsg)
    } catch {}

    if (mode === 'always_fail') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      // Write partial chunk then abruptly destroy socket to simulate upstream proxy drop -> stream aborted
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'chatcmpl-drop',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: '[{"start":"雨夜' }, finish_reason: null }],
          }) +
          '\n\n',
      )
      setTimeout(() => res.socket?.destroy(), 20)
      return
    }

    if (payload?.task?.includes('按实际正文分场')) {
      segAttempts++
      if (mode === 'drop_once_then_ok' && segAttempts === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'chatcmpl-drop1',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { role: 'assistant', content: '[{"start":' }, finish_reason: null }],
            }) +
            '\n\n',
        )
        setTimeout(() => res.socket?.destroy(), 20)
        return
      }
      writeResult(res, JSON.stringify([{ start: String(payload.text).slice(0, 10), time: '当晚', pov: '沈砚' }]))
      return
    }

    if (payload?.parts) {
      if (pauseExtraction) await pauseExtraction()
      const s = payload.parts[0].scene
      writeResult(
        res,
        JSON.stringify({
          facts: [
            {
              scene: s,
              kind: 'event',
              subject: '沈砚',
              key: '雨夜查案',
              value: '沈砚在茶馆查明旧疤线索',
              evidence: '茶馆寂静',
              topics: ['茶馆'],
              certainty: 'explicit',
              audience: 'visible',
              action: 'set',
              windowDays: null,
            },
          ],
          uses: [],
          proposals: [],
        }),
      )
      return
    }

    sendChatSse(res, 'OK')
  })

  const { app, scheduler, library } = await buildApp(dir, 'debug-pw')
  t.after(async () => {
    await app.close()
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'debug-pw' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url: '/api' + url, headers: { cookie }, payload })
    assert.equal(res.statusCode, 200, `${method} ${url} failed: ${res.body}`)
    return res.json()
  }

  const g = await req('POST', '/settings/gateways', { name: 'FlakyGW', url: gw.url, protocol: 'chat', maxConcurrency: 2 })
  await req('POST', '/settings/models', { name: 'ArchModel', gateway: g.id, model: 'arch-test', prompt: '' })

  const b = await req('POST', '/books', { title: '归档诊断测试' })
  const bp = `/books/${b.id}`
  const ch1 = await req('POST', `${bp}/chapters`, { title: '第一章 自动恢复', volume: '第一卷' })
  const ch2 = await req('POST', `${bp}/chapters`, { title: '第二章 失败与重试', volume: '第一卷' })

  // 1. Chapter 1: mid-stream drop on first attempt automatically retries and succeeds!
  mode = 'drop_once_then_ok'
  const d1 = await req('PUT', `${bp}/chapters/${ch1.id}/draft`, {
    text: '雨夜茶馆寂静，沈砚端起凉茶望向柜台后的掌柜。',
    base: '',
    version: '',
  })
  const c1 = await req('POST', `${bp}/chapters/${ch1.id}/complete`, {
    text: d1.text,
    base: d1.base,
    version: d1.version,
  })
  assert.ok(c1.graphId)
  await scheduler.waitGraph(c1.graphId)
  const g1 = await req('GET', `${bp}/workflows/${c1.graphId}`)
  assert.equal(g1.status, 'done', `首次断连应自动重试恢复，实际状态: ${JSON.stringify(g1.summary)}`)
  assert.ok(segAttempts >= 2, '应触发至少一次重试')

  // 2. Chapter 2: persistent stream abort -> fails cleanly & records full Debug diagnostics!
  mode = 'always_fail'
  const d2 = await req('PUT', `${bp}/chapters/${ch2.id}/draft`, {
    text: '雨夜茶馆寂静，灯花爆裂了一声，沈砚起身离开。',
    base: '',
    version: '',
  })
  const c2 = await req('POST', `${bp}/chapters/${ch2.id}/complete`, {
    text: d2.text,
    base: d2.base,
    version: d2.version,
  })
  assert.ok(c2.graphId)
  await scheduler.waitGraph(c2.graphId)
  const g2 = await req('GET', `${bp}/workflows/${c2.graphId}`)
  assert.equal(g2.status, 'failed')
  assert.equal(g2.summary.failedNodeKey, 'archivist_extract')
  assert.ok(String(g2.summary.error).length > 10, '应记录清晰诊断错误信息而非裸 aborted')

  const debug = await req('GET', `${bp}/debug?chapter=${ch2.id}`)
  const dbgGraph = debug.workflows.find((w: any) => w.id === c2.graphId)
  assert.ok(dbgGraph, 'Debug 接口应返回失败的工作流')
  const failedNode = dbgGraph.nodes.find((n: any) => n.nodeKey === 'archivist_extract')
  assert.equal(failedNode.status, 'failed')
  assert.ok(failedNode.callIds.length >= 1, '失败节点也必须关联到 calls 记录')
  assert.ok(failedNode.result?._error?.message, '失败节点应保存结构化 _error 诊断')

  const failedCall = debug.calls.find((c: any) => c.id === failedNode.callIds[0])
  assert.ok(failedCall, 'Debug 接口应返回失败的 LLM 调用记录')
  assert.equal(failedCall.profile.status, 'failed')
  assert.equal(failedCall.profile.stepLabel, '归档第1步：场景切片识别')
  assert.equal(failedCall.profile.model, 'arch-test')
  assert.ok(failedCall.profile.error, 'calls 记录中应包含具体失败原因')
  assert.ok(Array.isArray(failedCall.profile.activityEvents) && failedCall.profile.activityEvents.length > 0)

  const callDetail = await req('GET', `${bp}/debug/calls/${failedCall.id}`)
  assert.ok(callDetail.instructions.length > 0)
  assert.equal(callDetail.material, 'input.json')

  // 3. Retry the failed archive via POST /workflows/:graphId/retry -> succeeds!
  mode = 'always_ok'
  const options = await req('GET', `${bp}/workflows/${c2.graphId}/retry-options`)
  assert.equal(options.originalModelId, failedCall.profile.id)
  assert.equal(options.role, 'archivist')
  const alternate = await req('POST', '/settings/models', {
    name: '备用归档', gateway: g.id, model: 'arch-alternate', prompt: '',
  })
  const retried = await req('POST', `${bp}/workflows/${c2.graphId}/retry`, { modelId: alternate.id })
  assert.ok(retried.graphId && retried.graphId !== c2.graphId)
  await scheduler.waitGraph(retried.graphId)
  const g2Retry = await req('GET', `${bp}/workflows/${retried.graphId}`)
  const retriedOptions = await req('GET', `${bp}/workflows/${retried.graphId}/retry-options`)
  assert.equal(retriedOptions.originalModelId, alternate.id)
  assert.equal(retriedOptions.boundModelId, options.originalModelId)
  assert.equal(g2Retry.status, 'done', `重试后归档应成功，实际: ${JSON.stringify(g2Retry.summary)}`)

  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  pauseExtraction = () => { pauseExtraction = undefined; started.resolve(); return resume.promise }
  const cp = `${bp}/chapters/${ch2.id}`
  const chapter = await req('GET', cp)
  const older = await req('POST', cp + '/complete', { ...chapter.draft, text: chapter.text + '旧稿。' })
  await started.promise
  try {
    // Re-submitting the exact same revision while archiving must be rejected with 409
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api' + cp + '/complete',
      headers: { cookie },
      payload: { ...(await req('GET', cp)).draft, text: chapter.text + '旧稿。' },
    })
    assert.equal(dupRes.statusCode, 409, '同章同版本归档进行中再次提交应返回 409 阻断')
    assert.match(dupRes.body, /正在后台归档中/)

    const newer = await req('POST', cp + '/complete', { ...(await req('GET', cp)).draft, text: chapter.text + '新版。' })
    await scheduler.waitGraph(newer.graphId)
    const book = library.get(b.id)
    assert.equal(book.chapter(ch2.id).archive, 'ready')
    const facts = book.facts()
    const logs = book.auditLogs(ch2.id)
    resume.resolve()
    await scheduler.waitGraph(older.graphId)
    assert.equal(scheduler.getGraph(book, older.graphId).summary.skipped, true)
    const retry = await app.inject({ method: 'POST', url: '/api' + bp + '/workflows/' + older.graphId + '/retry',
      headers: { cookie }, payload: {} })
    assert.equal(retry.statusCode, 409)
    assert.equal(book.chapter(ch2.id).revision, newer.revision)
    assert.deepEqual(book.facts(), facts)
    assert.deepEqual(book.auditLogs(ch2.id), logs)
    assert.equal(book.db.prepare('SELECT COUNT(*) n FROM scene_spans WHERE revision=?').get(older.revision)?.n, 0)
  } finally { resume.resolve() }
})

test('归档防超长报错、结构化工具单轮直出与思考字数止损自动降级', async (t) => {
  // 1. Over-240-char evidence / key / value / uses quote must normalize cleanly without Zod too_big error
  const longEvidence =
    '阿苏蹲在河滩边，用一块沉重的黑卵石反复斜向敲击手中的燧石结核，第一下只崩出细碎石粉，第二下终于沿着自然节理剥离出一片边缘锋利如刀的薄石片，他小心地用指腹试了试刃口，随即把石片压在干草上划开一道利落的口子。' +
    '周围几个族人围拢过来，盯着那片泛着青灰光泽的石刃发出低呼，阿苏抬起头说以后打猎剥皮就靠这种剥片法了。' +
    '老石匠走上前来反复端详那块带台面的石核，又摸了摸断裂处平滑的贝壳状断口，沉默片刻后把自己的鹿角锤递到阿苏手里，示意他再演示一遍压制修缘的手法，让年轻猎手们都记下发力的角度与落点。'
  assert.ok(longEvidence.length > 240)
  const sceneId = '8ae1fce7-6d38-4037-93b3-98037cc79fac'
  const parsed = parseArchiveAnswer({
    facts: [
      {
        scene: sceneId,
        kind: 'event',
        subject: '阿苏',
        key: '技术范式萌发_'.repeat(25),
        value: '通过敲击燧石剥离出锋利石片并向族人演示用途。'.repeat(15),
        evidence: longEvidence,
        topics: ['燧石', '打制石器'],
        certainty: 'explicit',
        audience: 'visible',
      },
    ],
    uses: [{ source: 'src-1', quote: longEvidence }],
    proposals: [],
  })
  assert.equal(parsed.facts.length, 1)
  assert.ok(parsed.facts[0].key.length <= 120)
  assert.ok(parsed.facts[0].evidence.length <= 600)
  const verified = verifyFacts(parsed.facts, [{ scene: sceneId, day: 1, text: longEvidence }], 'c1', 'r1')
  assert.equal(verified.length, 1, '超长 evidence 归一化后仍应能逐字对齐原文')

  const combined = parseCombinedArchiveAnswer({
    segments: [{ id: 's1', start: longEvidence, time: '开篇', pov: '阿苏' }],
    facts: [{ scene: 's1', kind: 'event', subject: '阿苏', key: '剥片成功', value: '制出石片', evidence: longEvidence }],
  })
  assert.equal(combined.segments[0].start.length, 240)
  assert.equal(combined.facts.length, 1)

  // 2. splitArchiveUnitInHalf splits oversized single-scene unit into 2 halves for self-healing
  const bigText = Array.from({ length: 24 }, (_, i) => `第${i + 1}段：阿苏沿着河岸寻找合适的燧石砾石，并将选好的石料装进兽皮袋。`).join('\n\n')
  const halves = splitArchiveUnitInHalf([{ scene: sceneId, day: 1, text: bigText }])
  assert.ok(halves && halves.length === 2, '大段应拆分为两半')
  assert.equal(halves[0][0].text.length + halves[1][0].text.length, bigText.length)

  // 3. Thinking-budget circuit breaker aborts runaway thinking early and retries with thinking=off
  const seenReasonings: unknown[] = []
  let reqNum = 0
  const gw = await startFlakyGateway((body, _attempt, _req, res) => {
    reqNum++
    seenReasonings.push(body.reasoning_effort ?? body.reasoning ?? null)
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    if (reqNum === 1) {
      // Simulate DeepSeek runaway reasoning (>600 chars) without outputting content
      for (let i = 0; i < 8; i++) {
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'chatcmpl-think',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '无止境重复推演原文段落细节。'.repeat(10) }, finish_reason: null }],
            }) +
            '\n\n',
        )
      }
      setTimeout(() => {
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n')
          res.end()
        }
      }, 200)
      return
    }
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'chatcmpl-ok',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: '{"facts":[],"uses":[],"proposals":[]}' }, finish_reason: null }],
        }) +
        '\n\n',
    )
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'chatcmpl-ok',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        }) +
        '\n\n',
    )
    res.write('data: [DONE]\n\n')
    res.end()
  })
  t.after(() => gw.close())

  const res = await runAgent(
    { id: 'm1', name: 'ds', model: 'deepseek-reasoner', prompt: '', protocol: 'chat', url: gw.url, key: 'k' },
    '系统指令',
    '提取正史',
    AbortSignal.timeout(10000),
    {
      thinkingLevel: 'low',
      maxThinkingChars: 300,
      validate: (txt) => parseArchiveAnswer(JSON.parse(txt)),
    },
  )
  assert.equal(reqNum, 2, '思考超限应自动中断并触发第2次直出重试')
  assert.equal(seenReasonings[0], 'low')
  assert.equal(seenReasonings[1], null, '止损重试应自动降级关闭思考参数')
  assert.deepEqual(res.data.facts, [])

  // 4. Archive completes after one read and one write
  const dir = mkdtempSync(join(tmpdir(), 'xuande-arch-tool-'))
  let toolReqCount = 0
  const toolGw = await startFlakyGateway((body, _attempt, _req, res) => {
    toolReqCount++
    const toolNames = Array.isArray(body.tools) ? body.tools.map((x: any) => x.function?.name) : []
    if (toolReqCount === 1) {
      assert.deepEqual(toolNames, ['read_task_file'])
      return sendFileTool(res, 'read_task_file', {})
    }
    assert.deepEqual(toolNames, ['read_task_file', 'write_task_file'])
    sendFileTool(res, 'write_task_file', { content: JSON.stringify({
      segments: [{ id: 's1', start: '阿苏蹲在河滩边，用一块沉重的黑卵石', time: '开篇', pov: '阿苏' }],
      facts: [
        {
          scene: 's1',
          kind: 'event',
          subject: '阿苏',
          key: '打制出燧石薄片',
          value: '阿苏敲击燧石剥离出锋利石片',
          evidence: '沿着自然节理剥离出一片边缘锋利如刀的薄石片',
        },
      ],
      uses: [],
      proposals: [],
    }) })
  })
  t.after(() => toolGw.close())
  const { app, scheduler, library } = await buildApp(dir, 'tool-password-123')
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'tool-password-123' } })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
    const r = await app.inject({ method, url: '/api' + url, headers: { cookie }, payload })
    assert.equal(r.statusCode, 200, `${method} ${url} failed: ${r.body}`)
    return r.json()
  }
  const g = await req('POST', '/settings/gateways', { name: 'ToolGW', url: toolGw.url, protocol: 'chat' })
  await req('POST', '/settings/models', { name: 'ToolModel', gateway: g.id, model: 'tool-test', prompt: '' })
  const b = await req('POST', '/books', { title: '工具归档测试' })
  const ch = await req('POST', `/books/${b.id}/chapters`, { title: '第一章 燧石', volume: '第一卷' })
  const d = await req('PUT', `/books/${b.id}/chapters/${ch.id}/draft`, { text: longEvidence, base: '', version: '' })
  const comp = await req('POST', `/books/${b.id}/chapters/${ch.id}/complete`, { text: d.text, base: d.base, version: d.version })
  await scheduler.waitGraph(comp.graphId)
  const doneGraph = await req('GET', `/books/${b.id}/workflows/${comp.graphId}`)
  assert.equal(doneGraph.status, 'done')
  assert.equal(toolReqCount, 2, '读写文件后应立即结束')
  const facts = library.get(b.id).facts()
  assert.equal(facts.length, 1)
  assert.equal(facts[0].key, '打制出燧石薄片')
})

test('runAgent 工具轮次耗尽(toolUse)、空 toolUse 与 upstream stream closed before [DONE] 自动恢复', async (t) => {
  const sendToolCallSse = (res: http.ServerResponse, id: string, name: string, args: Record<string, unknown>) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'chatcmpl-tc',
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id,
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
          id: 'chatcmpl-tc',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        }) +
        '\n\n',
    )
    res.write('data: [DONE]\n\n')
    res.end()
  }

  const researchTool = {
    name: 'lookup_note',
    label: '查询设定',
    description: '查询设定笔记',
    parameters: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q'],
    } as any,
    execute: async (_id: string, params: { q: string }) => ({
      content: [{ type: 'text' as const, text: `查证结果(${params.q})：沈砚左手虎口有旧箭伤，三年前在北境留存。` }],
      details: {},
    }),
  }

  // Case 1: Model keeps calling tools until maxTurns is reached -> automatic tool-less synthesis pass
  let c1Calls = 0
  let c1FinalBody: any = null
  const gw1 = await startFlakyGateway((body, _attempt, _req, res) => {
    c1Calls++
    if (c1Calls <= 2) {
      sendToolCallSse(res, `call_${c1Calls}`, 'lookup_note', { q: `条目${c1Calls}` })
      return
    }
    c1FinalBody = body
    sendChatSse(res, JSON.stringify([{ pov: '沈砚', goal: '核实北境旧箭伤线索' }]))
  })
  t.after(() => gw1.close())

  const r1 = await runAgent(
    { id: 'm1', name: 'planner', model: 'test-model', prompt: '', protocol: 'chat', url: gw1.url, key: 'k' },
    '策划系统提示',
    '请根据小纲编译分场单',
    AbortSignal.timeout(10000),
    {
      tools: [researchTool],
      maxTurns: 2,
      allowRetryWithTools: true,
      retryBackoffMs: [10, 10, 10],
      validate: (txt) => JSON.parse(txt),
    },
  )
  assert.equal(c1Calls, 3, '达到 maxTurns 后应自动触发第 3 轮无工具收敛直出')
  assert.equal(c1FinalBody.tools, undefined, '收敛直出轮次不应再携带 tools')
  const finalUserMsg = JSON.stringify(c1FinalBody.messages)
  assert.ok(finalUserMsg.includes('沈砚左手虎口有旧箭伤'), '收敛直出应保留前序工具查证的完整证据')
  assert.equal(r1.toolTrace.length, 2)
  assert.equal(r1.data[0].pov, '沈砚')

  // Case 2: Gateway returns finish_reason="tool_calls" with empty tool_calls -> automatic tool-less retry
  let c2Calls = 0
  let c2SecondBody: any = null
  const gw2 = await startFlakyGateway((body, _attempt, _req, res) => {
    c2Calls++
    if (c2Calls === 1) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'chatcmpl-empty-tc',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: 'tool_calls' }],
          }) +
          '\n\n',
      )
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    c2SecondBody = body
    sendChatSse(res, JSON.stringify([{ pov: '林舟', goal: '推进主线' }]))
  })
  t.after(() => gw2.close())

  const r2 = await runAgent(
    { id: 'm2', name: 'planner', model: 'test-model', prompt: '', protocol: 'chat', url: gw2.url, key: 'k' },
    '策划系统提示',
    '请根据小纲编译分场单',
    AbortSignal.timeout(10000),
    {
      tools: [researchTool],
      maxTurns: 4,
      allowRetryWithTools: true,
      retryBackoffMs: [10, 10, 10],
      validate: (txt) => JSON.parse(txt),
    },
  )
  assert.equal(c2Calls, 2, '空 toolUse 应自动关闭工具并直出重试')
  assert.equal(c2SecondBody.tools, undefined)
  assert.equal(r2.data[0].pov, '林舟')

  // Case 3: upstream stream closed before [DONE] after a read-only tool already executed -> retries with evidence & succeeds
  let c3Calls = 0
  let c3RetryBody: any = null
  const gw3 = await startFlakyGateway((body, _attempt, _req, res) => {
    c3Calls++
    if (c3Calls === 1) {
      sendToolCallSse(res, 'call_pre_drop', 'lookup_note', { q: '北境' })
      return
    }
    if (c3Calls === 2) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.write('data: ' + JSON.stringify({ error: { message: 'upstream stream closed before [DONE]' } }) + '\n\n')
      res.end()
      return
    }
    c3RetryBody = body
    sendChatSse(res, JSON.stringify([{ pov: '沈砚', goal: '从断流重试中恢复分场' }]))
  })
  t.after(() => gw3.close())

  const r3 = await runAgent(
    { id: 'm3', name: 'planner', model: 'test-model', prompt: '', protocol: 'chat', url: gw3.url, key: 'k' },
    '策划系统提示',
    '请根据小纲编译分场单',
    AbortSignal.timeout(10000),
    {
      tools: [researchTool],
      maxTurns: 4,
      allowRetryWithTools: true,
      retryBackoffMs: [10, 10, 10],
      validate: (txt) => JSON.parse(txt),
    },
  )
  assert.equal(c3Calls, 3, '工具调用后遇 upstream stream closed before [DONE] 应自动重试恢复')
  assert.ok(
    JSON.stringify(c3RetryBody.messages).includes('沈砚左手虎口有旧箭伤'),
    '断流重试应携带前序只读查证摘要',
  )
  assert.equal(r3.data[0].goal, '从断流重试中恢复分场')
})

test('归档遇 502 MALFORMED_FUNCTION_CALL 后重新读取并用字符串写入', async t => {
  const { runFileTask } = await import('../apps/server/pi-file-task.js')
  const { z } = await import('zod')
  const calls: any[] = []
  const gw = await startFlakyGateway((body, _attempt, _req, res) => {
    const writer = body.tools.find((tool: any) => tool.function.name === 'write_task_file')
    const content = writer?.function.parameters.properties.content
    calls.push(content)
    if (!writer) return sendFileTool(res, 'read_task_file', {})
    if (content.anyOf) {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: 'upstream returned zero output with finishReason MALFORMED_FUNCTION_CALL', type: 'server_error', code: 'internal_server_error' }))
      return
    }
    sendFileTool(res, 'write_task_file', { content: '{"facts":["归档成功"]}' })
  })
  t.after(() => gw.close())
  const schema = z.object({ facts: z.array(z.string()) })
  const result = await runFileTask(
    { id: 'm', name: 'archive', model: 'test-model', prompt: '', protocol: 'chat', url: gw.url, key: 'k' },
    '归档', '{}', AbortSignal.timeout(15000),
    { resultSchema: schema, validate: text => schema.parse(JSON.parse(text)) },
  )
  assert.deepEqual(result.data, { facts: ['归档成功'] })
  assert.ok(calls[1].anyOf)
  assert.equal(calls.at(-2), undefined)
  assert.equal(calls.at(-1).type, 'string')
})
