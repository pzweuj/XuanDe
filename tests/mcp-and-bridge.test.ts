import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { buildApp } from '../apps/server/app.js'
import { gateway } from './gateway.js'

async function mcpPost(
  app: Awaited<ReturnType<typeof buildApp>>['app'],
  key: string,
  payload: unknown,
  sessionId?: string,
) {
  const headers: Record<string, string> = {
    authorization: 'Bearer ' + key,
    'content-type': 'application/json',
  }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers,
    payload: JSON.stringify(payload),
  })
  return {
    statusCode: res.statusCode,
    sessionId: String(res.headers['mcp-session-id'] ?? ''),
    body: res.body ? JSON.parse(res.body) : null,
  }
}

async function callTool(
  app: Awaited<ReturnType<typeof buildApp>>['app'],
  key: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const res = await mcpPost(
    app,
    key,
    { jsonrpc: '2.0', id: Math.random().toString(36).slice(2), method: 'tools/call', params: { name, arguments: args } },
    sessionId,
  )
  assert.equal(res.statusCode, 200)
  assert.ok(!res.body.error, JSON.stringify(res.body.error))
  const result = res.body.result
  assert.ok(result, 'missing tool result')
  const text = result.content?.[0]?.text ?? ''
  return {
    isError: Boolean(result.isError),
    text,
    data: result.structuredContent ?? (text.startsWith('{') ? JSON.parse(text) : text),
  }
}

test('MCP Key 生命周期、鉴权与全功能写作闭环', { timeout: 20000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xuande-mcp-'))
  const { app, settings } = await buildApp(root, 'test-password')
  t.after(async () => {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  })

  const cookie = 'xuande=' + settings.login('test-password')

  // Unauthenticated MCP request rejected
  const unauth = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(unauth.statusCode, 401)

  // Create key via author API
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/mcp/keys',
    headers: { cookie },
    payload: { name: 'Claude Code Test' },
  })
  assert.equal(createRes.statusCode, 200)
  const createdKey = createRes.json()
  assert.match(createdKey.key, /^xd_mcp_/)

  // Status list never exposes plaintext key
  const statusRes = await app.inject({ method: 'GET', url: '/api/mcp/status', headers: { cookie } })
  assert.equal(statusRes.statusCode, 200)
  assert.equal(statusRes.json().keys.length, 1)
  assert.equal(statusRes.json().keys[0].key, undefined)

  // Initialize MCP session
  const init = await mcpPost(app, createdKey.key, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'claude-code', version: '1.0.0' },
      capabilities: {},
    },
  })
  assert.equal(init.statusCode, 200)
  assert.ok(init.sessionId)
  assert.equal(init.body.result.serverInfo.name, 'xuande')

  // Tools, resources, prompts discovery
  const listTools = await mcpPost(app, createdKey.key, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, init.sessionId)
  assert.ok(listTools.body.result.tools.length >= 25)
  const listRes = await mcpPost(app, createdKey.key, { jsonrpc: '2.0', id: 3, method: 'resources/list' }, init.sessionId)
  assert.equal(listRes.body.result.resources.length, 2)
  const listPrompts = await mcpPost(app, createdKey.key, { jsonrpc: '2.0', id: 4, method: 'prompts/list' }, init.sessionId)
  assert.equal(listPrompts.body.result.prompts.length, 3)
  assert.ok(listPrompts.body.result.prompts.some((p: any) => p.name === 'xuande-editorial-orchestrator'))
  const assistant = await mcpPost(app, createdKey.key, {
    jsonrpc: '2.0', id: 'assistant', method: 'prompts/get',
    params: { name: 'xuande-writing-assistant', arguments: { bookId: 'selected-book' } },
  }, init.sessionId)
  const guide = assistant.body.result.messages[0].content.text
  assert.match(guide, /selected-book/)
  for (const instructions of [init.body.result.instructions, guide]) {
    for (const tool of ['chat_with_chief', 'start_workflow', 'manage_workflow', 'get_role_brief', 'save_draft', 'manage_annotations']) {
      assert.ok(instructions.includes(tool), `missing guidance for ${tool}`)
      assert.ok(listTools.body.result.tools.some((t: { name: string }) => t.name === tool))
    }
    assert.match(instructions, /子 Agent/)
    assert.doesNotMatch(instructions, /configure_external_takeover|model_task_wait/)
  }

  // Full writing lifecycle over MCP
  const bookRes = await callTool(app, createdKey.key, init.sessionId, 'create_book', { title: '玄德长篇测试' })
  assert.equal(bookRes.isError, false)
  const bookId = bookRes.data.id

  await callTool(app, createdKey.key, init.sessionId, 'update_book_notes', {
    bookId,
    outline: '全书总纲：少年踏入迷雾古镇。',
    style: '克制冷峻，白描见骨。',
  })

  const chRes = await callTool(app, createdKey.key, init.sessionId, 'create_chapter', {
    bookId,
    title: '第一章 雨夜入镇',
    volume: '第一卷',
  })
  const chapterId = chRes.data.id

  await callTool(app, createdKey.key, init.sessionId, 'update_storyboard', {
    bookId,
    chapterId,
    chapterIntent: '建立压抑雨夜氛围，引出古镇异常。',
    storyboards: [
      { title: '城门盘查', detail: '守门人盯着主角的旧铜牌', priority: 'must_hit', secretNote: '铜牌实为前任镇长遗物' },
    ],
  })

  await callTool(app, createdKey.key, init.sessionId, 'save_character', {
    bookId,
    name: '林砚',
    role: 'protagonist',
    identity: '游方书生',
    background: '真实身份是失踪案遗孤',
  })

  await callTool(app, createdKey.key, init.sessionId, 'save_lore', {
    bookId,
    title: '雾镇铜牌',
    category: 'item',
    visibility: 'secret',
    summary: '镇长信物',
  })

  await callTool(app, createdKey.key, init.sessionId, 'manage_decisions', {
    bookId,
    action: 'add',
    scope: 'book',
    category: 'tone',
    content: '禁止使用现代网络用语',
  })

  // Context with includeSecrets=false strips secret background, secret lore, and secretNote
  const writerCtx = await callTool(app, createdKey.key, init.sessionId, 'get_writing_context', {
    bookId,
    chapterId,
    includeSecrets: false,
  })
  assert.equal(writerCtx.isError, false)
  assert.equal(writerCtx.data.characters[0].background, '')
  assert.equal(writerCtx.data.lore.length, 0)
  assert.equal(writerCtx.data.storyboard.storyboards[0].secretNote, undefined)
  assert.equal(writerCtx.data.decisions.length, 1)

  // Save draft + surgical quote replacement
  const draft1 = await callTool(app, createdKey.key, init.sessionId, 'save_draft', {
    bookId,
    chapterId,
    text: '夜雨倾盆，林砚推开沉重的木门，守门人冷冷打量着他腰间的旧铜牌。',
  })
  assert.equal(draft1.isError, false)

  const draft2 = await callTool(app, createdKey.key, init.sessionId, 'save_draft', {
    bookId,
    chapterId,
    replaceQuote: '守门人冷冷打量着他腰间的旧铜牌',
    replacement: '守门人提灯照向他腰间那枚锈迹斑斑的旧铜牌',
  })
  assert.equal(draft2.isError, false)
  assert.match(draft2.data.draft.text, /锈迹斑斑的旧铜牌/)

  // Add annotation & finalize
  const ann = await callTool(app, createdKey.key, init.sessionId, 'manage_annotations', {
    bookId,
    chapterId,
    action: 'add',
    quote: '夜雨倾盆',
    issue: '可增加听觉细节',
    suggestion: '补写雨滴砸在青石板上的声响',
  })
  assert.equal(ann.isError, false)
  assert.equal(ann.data.quote, '夜雨倾盆')

  const fin = await callTool(app, createdKey.key, init.sessionId, 'finalize_chapter', {
    bookId,
    chapterId,
    skipArchive: true,
  })
  assert.equal(fin.isError, false)
  assert.ok(fin.data.revision)

  // Book lock guard blocks writes until unlocked
  await callTool(app, createdKey.key, init.sessionId, 'update_book', { bookId, locked: true })
  const lockedWrite = await callTool(app, createdKey.key, init.sessionId, 'save_draft', {
    bookId,
    chapterId,
    text: '尝试写入锁定作品',
  })
  assert.equal(lockedWrite.isError, true)
  assert.match(lockedWrite.text, /已锁定/)

  // Bridge script download works with MCP key
  const scriptRes = await app.inject({
    method: 'GET',
    url: '/mcp/bridge.mjs',
    headers: { authorization: 'Bearer ' + createdKey.key },
  })
  assert.equal(scriptRes.statusCode, 200)
  assert.match(scriptRes.body, /XuanDe Local Model Bridge/)

  // Revoking key immediately blocks further MCP requests
  const delRes = await app.inject({
    method: 'DELETE',
    url: '/api/mcp/keys/' + createdKey.id,
    headers: { cookie },
  })
  assert.equal(delRes.statusCode, 200)

  const afterRevoke = await mcpPost(app, createdKey.key, { jsonrpc: '2.0', id: 9, method: 'ping' }, init.sessionId)
  assert.equal(afterRevoke.statusCode, 401)
})

test('模式 A：MCP 外部 Agent 通过接单队列与 MCP Sampling 作为 XuanDe 模型运行', { timeout: 20000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xuande-mcp-model-'))
  const { app, settings } = await buildApp(root, 'test-password')
  t.after(async () => {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  })

  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 })
  const cookie = 'xuande=' + settings.login('test-password')
  const key = settings.createMcpKey('Worker Agent').key

  // Quick setup mcp://default model
  const setupRes = await app.inject({
    method: 'POST',
    url: '/api/mcp/quick-setup',
    headers: { cookie },
    payload: { mode: 'mcp', target: 'default', bindAll: true },
  })
  assert.equal(setupRes.statusCode, 200)
  const { modelId } = setupRes.json()

  // 1) Task Queue mode: start model test in parallel with external agent waiting & submitting
  const init = await mcpPost(app, key, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'codex-agent', version: '2.0' }, capabilities: {} },
  })

  const waitPromise = callTool(app, key, init.sessionId, 'model_task_wait', {
    target: 'default',
    waitSec: 10,
  })
  const testPromise = app.inject({
    method: 'POST',
    url: `/api/settings/models/${modelId}/test`,
    headers: { cookie },
  })

  const claimed = await waitPromise
  assert.equal(claimed.isError, false)
  assert.equal(claimed.data.hasTask, true)
  const taskId = claimed.data.task.taskId
  assert.equal(claimed.data.task.prompt, 'OK')

  await callTool(app, key, init.sessionId, 'model_task_progress', {
    taskId,
    delta: 'OK',
  })
  const submit = await callTool(app, key, init.sessionId, 'model_task_submit', {
    taskId,
    text: 'OK (from external MCP agent)',
  })
  assert.equal(submit.isError, false)

  const testResult = await testPromise
  assert.equal(testResult.statusCode, 200, testResult.body)
  assert.match(testResult.json().text, /OK \(from external MCP agent\)/)

  // 2) MCP Sampling mode: client declares capabilities.sampling & opens GET /mcp SSE
  const samplingInit = await mcpPost(app, key, {
    jsonrpc: '2.0',
    id: 10,
    method: 'initialize',
    params: { clientInfo: { name: 'sampling-client', version: '1.0' }, capabilities: { sampling: {} } },
  })
  const sseAc = new AbortController()
  const sseRes = await fetch(baseUrl + '/mcp', {
    headers: {
      authorization: 'Bearer ' + key,
      'mcp-session-id': samplingInit.sessionId,
      accept: 'text/event-stream',
    },
    signal: sseAc.signal,
  })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body!.pipeThrough(new TextDecoderStream()).getReader()

  // Trigger test model -> should push sampling/createMessage over SSE
  const samplingTestPromise = fetch(`${baseUrl}/api/settings/models/${modelId}/test`, {
    method: 'POST',
    headers: { cookie },
  })

  let rpcReq: any = null
  let buf = ''
  while (!rpcReq) {
    const { value, done } = await reader.read()
    if (done) break
    buf += value
    for (const block of buf.split('\n\n')) {
      const dataLine = block.split('\n').find((l) => l.startsWith('data: '))
      if (dataLine) {
        const parsed = JSON.parse(dataLine.slice(6))
        if (parsed.method === 'sampling/createMessage') {
          rpcReq = parsed
          break
        }
      }
    }
  }
  assert.ok(rpcReq?.id)
  assert.equal(rpcReq.method, 'sampling/createMessage')

  // Client posts JSON-RPC sampling result back to /mcp
  const samplingReply = await mcpPost(
    app,
    key,
    {
      jsonrpc: '2.0',
      id: rpcReq.id,
      result: {
        role: 'assistant',
        content: { type: 'text', text: 'OK_VIA_SAMPLING' },
        model: 'external-sampling-model',
      },
    },
    samplingInit.sessionId,
  )
  assert.equal(samplingReply.statusCode, 202)

  const samplingTestRes = await samplingTestPromise
  assert.equal(samplingTestRes.status, 200)
  const samplingJson = (await samplingTestRes.json()) as { text: string }
  assert.equal(samplingJson.text, 'OK_VIA_SAMPLING')
  sseAc.abort()
})

test('模式 B：本地 WebSocket 桥接支持 CLI 模式与 OpenAI 本地透传（无需浏览器）', { timeout: 20000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xuande-bridge-'))
  const { app, settings } = await buildApp(root, 'test-password')
  const mockOpenAi = await gateway(() => 'OK_FROM_LOCAL_OPENAI')
  t.after(async () => {
    await app.close()
    await mockOpenAi.close()
    rmSync(root, { recursive: true, force: true })
  })

  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 })
  const cookie = 'xuande=' + settings.login('test-password')
  const key = settings.createMcpKey('Local Bridge').key

  // 1) CLI Bridge mode (bridge://codex)
  const cliSetup = await app.inject({
    method: 'POST',
    url: '/api/mcp/quick-setup',
    headers: { cookie },
    payload: { mode: 'bridge', target: 'codex', model: 'codex' },
  })
  assert.equal(cliSetup.statusCode, 200)
  const { modelId: cliModelId } = cliSetup.json()

  // Without bridge connected, returns clear 422 error
  const offlineRes = await app.inject({
    method: 'POST',
    url: `/api/settings/models/${cliModelId}/test`,
    headers: { cookie },
  })
  assert.equal(offlineRes.statusCode, 422)
  assert.match(offlineRes.json().error, /未连接/)

  // Connect CLI bridge over WebSocket using MCP Key
  const wsCli = new WebSocket(baseUrl.replace('http:', 'ws:') + '/api/mcp/bridge', {
    headers: { authorization: 'Bearer ' + key },
  })
  await once(wsCli, 'open')
  wsCli.send(JSON.stringify({ type: 'hello', workerId: 'codex', mode: 'codex', label: 'Local Codex' }))
  const [readyRaw] = await once(wsCli, 'message')
  assert.equal(JSON.parse(readyRaw.toString()).type, 'ready')

  wsCli.on('message', (raw) => {
    const frame = JSON.parse(raw.toString())
    if (frame.type === 'agent_task') {
      wsCli.send(JSON.stringify({ type: 'delta', id: frame.id, text: 'OK_FROM_' }))
      wsCli.send(JSON.stringify({ type: 'done', id: frame.id, text: 'OK_FROM_CODEX_CLI' }))
    }
  })

  const cliTestRes = await app.inject({
    method: 'POST',
    url: `/api/settings/models/${cliModelId}/test`,
    headers: { cookie },
  })
  assert.equal(cliTestRes.statusCode, 200, cliTestRes.body)
  assert.equal(cliTestRes.json().text, 'OK_FROM_CODEX_CLI')
  wsCli.close()

  // 2) OpenAI HTTP forwarding mode over local bridge (no browser tab required!)
  const openaiGwId = settings.gateway({
    name: '本机 Ollama 桥接',
    url: mockOpenAi.url,
    protocol: 'chat',
    requestFrom: 'bridge',
  })
  const openaiModelId = settings.model({
    gateway: openaiGwId,
    name: 'Local Llama',
    model: 'llama3',
    prompt: '',
    protocol: null,
  })

  const wsOpenAi = new WebSocket(baseUrl.replace('http:', 'ws:') + '/api/mcp/bridge', {
    headers: { authorization: 'Bearer ' + key },
  })
  await once(wsOpenAi, 'open')
  wsOpenAi.send(JSON.stringify({ type: 'hello', workerId: 'default', mode: 'openai', label: 'Local OpenAI' }))
  await once(wsOpenAi, 'message')

  wsOpenAi.on('message', async (raw) => {
    const frame = JSON.parse(raw.toString())
    if (frame.type === 'http_request') {
      const upstream = await fetch(frame.url + '/chat/completions', { method: 'POST', body: frame.body })
      wsOpenAi.send(JSON.stringify({ type: 'start', id: frame.id, status: upstream.status }))
      wsOpenAi.send(JSON.stringify({ type: 'chunk', id: frame.id, text: await upstream.text() }))
      wsOpenAi.send(JSON.stringify({ type: 'end', id: frame.id }))
    }
  })

  const openaiTestRes = await app.inject({
    method: 'POST',
    url: `/api/settings/models/${openaiModelId}/test`,
    headers: { cookie },
  })
  assert.equal(openaiTestRes.statusCode, 200, openaiTestRes.body)
  assert.equal(openaiTestRes.json().text, 'OK_FROM_LOCAL_OPENAI')
  wsOpenAi.close()
})

test('零模型配置：外部 Agent 原生多子 Agent 编排（get_role_brief 脱敏 + commit_archive 归档闭环）', { timeout: 20000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xuande-mcp-subagent-'))
  const { app, settings } = await buildApp(root, 'test-password')
  t.after(async () => {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  })

  const key = settings.createMcpKey('Orchestrator Agent').key
  const init = await mcpPost(app, key, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'antigravity-agent', version: '1.0' }, capabilities: {} },
  })
  assert.equal(init.statusCode, 200)
  const sid = init.sessionId

  // Verify orchestrator prompt is retrievable
  const promptRes = await mcpPost(
    app,
    key,
    { jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'xuande-editorial-orchestrator', arguments: {} } },
    sid,
  )
  assert.equal(promptRes.statusCode, 200)
  assert.match(promptRes.body.result.messages[0].content.text, /get_role_brief/)
  assert.match(promptRes.body.result.messages[0].content.text, /commit_archive/)

  // Create book + chapter + secret assets with ZERO models configured
  const bookRes = await callTool(app, key, sid, 'create_book', { title: '零配置子Agent测试' })
  const bookId = bookRes.data.id
  await callTool(app, key, sid, 'update_book_notes', {
    bookId,
    outline: '全书主线：追查古镇失踪案。',
    style: '冷峻克制，白描克省。',
  })
  const chRes = await callTool(app, key, sid, 'create_chapter', { bookId, title: '第一章 夜渡青河', volume: '第一卷' })
  const chapterId = chRes.data.id

  await callTool(app, key, sid, 'save_character', {
    bookId,
    name: '沈青',
    role: 'protagonist',
    identity: '刑部录事',
    appearance: '瘦削，左腕有一道旧疤',
    background: '绝密背景：他其实是二十年前灭门案的唯一幸存者',
  })
  await callTool(app, key, sid, 'save_lore', {
    bookId,
    title: '玄铁密令',
    category: 'item',
    visibility: 'secret',
    summary: '幕后黑手调动暗卫的信物',
  })
  await callTool(app, key, sid, 'update_storyboard', {
    bookId,
    chapterId,
    chapterIntent: '夜渡青河，暗流涌动。',
    storyboards: [
      {
        title: '渡口偶遇',
        detail: '沈青在渡口遇见持油纸伞的老船夫',
        priority: 'must_hit',
        secretNote: '老船夫实为暗卫旧部首领',
      },
    ],
  })

  // Save a SceneSpec containing an accidental spoiler leak so sanitizer must strip it
  const sceneId = '11111111-1111-4111-8111-111111111111'
  const updCh = await callTool(app, key, sid, 'update_chapter', {
    bookId,
    chapterId,
    scenes: [
      {
        id: sceneId,
        pov: '沈青',
        time: '第 1 天 夜',
        goal: '沈青在雾夜渡口雇船过河（剧透：老船夫实为暗卫旧部首领）',
        characters: ['沈青'],
        topics: ['雇船', '青河渡口'],
        visible: ['油纸伞边缘滴着黑水', '注意：不要透露他其实是二十年前灭门案的唯一幸存者'],
      },
    ],
  })
  assert.equal(updCh.isError, false, updCh.text)

  // 1) Planner brief sees secrets
  const plannerBrief = await callTool(app, key, sid, 'get_role_brief', {
    role: 'planner',
    bookId,
    chapterId,
  })
  assert.equal(plannerBrief.isError, false)
  assert.ok(plannerBrief.data.systemPrompt.length > 50)
  assert.equal(plannerBrief.data.isolationPolicy, 'full_context_subagent')
  assert.match(JSON.stringify(plannerBrief.data.payload), /暗卫旧部首领/)

  // 2) Writer brief works with ZERO models, includes book style, and strips ALL secrets/spoilers
  const writerBrief = await callTool(app, key, sid, 'get_role_brief', {
    role: 'writer',
    bookId,
    chapterId,
    sceneId,
  })
  assert.equal(writerBrief.isError, false)
  assert.equal(writerBrief.data.isolationPolicy, 'ephemeral_isolated_subagent')
  assert.match(writerBrief.data.systemPrompt, /冷峻克制，白描克省/)
  const serializedWriter = JSON.stringify(writerBrief.data.payload)
  assert.doesNotMatch(serializedWriter, /灭门案的唯一幸存者/)
  assert.doesNotMatch(serializedWriter, /暗卫旧部首领/)
  assert.doesNotMatch(serializedWriter, /玄铁密令/)
  assert.ok((writerBrief.data.sanitizer?.strippedCount ?? 0) >= 1)

  // Also verify get_writing_context(sceneId) now returns writerSystemPrompt even with zero models
  const writingCtx = await callTool(app, key, sid, 'get_writing_context', {
    bookId,
    chapterId,
    sceneId,
    includeSecrets: false,
  })
  assert.equal(writingCtx.isError, false)
  assert.match(writingCtx.data.sceneMaterials.writerSystemPrompt, /冷峻克制/)

  // 3) Parallel review briefs (continuity + editor) work with zero models
  const contBrief = await callTool(app, key, sid, 'get_role_brief', { role: 'continuity', bookId, chapterId })
  const edBrief = await callTool(app, key, sid, 'get_role_brief', { role: 'editor', bookId, chapterId })
  assert.equal(contBrief.isError, false)
  assert.equal(edBrief.isError, false)
  assert.equal(contBrief.data.isolationPolicy, 'parallel_subagent')
  assert.match(edBrief.data.systemPrompt, /冷峻克制/)

  // 4) Subagent writes draft -> finalize -> archivist brief -> commit_archive
  const chapterText =
    '雾色压在青河渡口上，沈青提着旧灯笼走上湿滑的木板。老船夫收起油纸伞，递给他一只沉甸甸的青铜罗盘，低声道：“过了河便是北岸废驿，天亮前别回头。”沈青将青铜罗盘收入怀中，踏上乌篷船。'
  await callTool(app, key, sid, 'save_draft', { bookId, chapterId, text: chapterText })
  const fin = await callTool(app, key, sid, 'finalize_chapter', { bookId, chapterId })
  assert.equal(fin.isError, false)
  assert.equal(fin.data.graphId, null)

  const archBrief = await callTool(app, key, sid, 'get_role_brief', { role: 'archivist', bookId, chapterId })
  assert.equal(archBrief.isError, false)
  assert.equal(archBrief.data.outputContract.writeBackTool, 'commit_archive')
  assert.match(archBrief.data.payload.text, /青铜罗盘/)

  const commit = await callTool(app, key, sid, 'commit_archive', {
    bookId,
    chapterId,
    segments: [{ id: 's1', start: '雾色压在青河渡口上，沈青提着旧灯笼', time: '第 1 天 夜', pov: '沈青' }],
    facts: [
      {
        scene: 's1',
        kind: 'possession',
        subject: '沈青',
        key: '持有物-青铜罗盘',
        value: '从老船夫处得到青铜罗盘并收入怀中',
        evidence: '沈青将青铜罗盘收入怀中，踏上乌篷船。',
        topics: ['青铜罗盘', '雇船'],
        certainty: 'explicit',
        audience: 'visible',
        action: 'set',
      },
    ],
    proposals: [
      { kind: 'character', data: { name: '店小二', role: 'other', identity: '茶馆伙计' } },
      { kind: 'character', data: { name: '老船夫', role: 'major', identity: '青河渡口摆渡人' } },
      { kind: 'lore', data: { title: '北岸废驿', category: 'location', summary: '青河北岸荒废的旧驿站' } },
    ],
  })
  assert.equal(commit.isError, false, commit.text)
  assert.equal(commit.data.archive, 'ready')
  assert.equal(commit.data.sceneCount, 1)
  assert.equal(commit.data.factCount, 1)
  assert.equal(commit.data.mergeReport.charactersSkippedBystander, 1)
  assert.equal(commit.data.mergeReport.charactersCreated, 1)
  assert.equal(commit.data.mergeReport.loreCreated, 1)
  assert.ok(commit.data.mergeReport.auditLogIds.length >= 2)

  // Verify chapter archive status & accepted facts persisted
  const chAfter = await callTool(app, key, sid, 'get_chapter', { bookId, chapterId })
  assert.equal(chAfter.data.archive, 'ready')
  const factsAfter = await callTool(app, key, sid, 'list_facts', { bookId, status: 'accepted' })
  assert.equal(factsAfter.data.total, 1)
  assert.equal(factsAfter.data.facts[0].subject, '沈青')
})

test('隐藏内置外部模型接管：自动路由、按角色绑定与防自调死锁保护', { timeout: 20000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xuande-hidden-model-'))
  const { app, settings } = await buildApp(root, 'test-password')
  t.after(async () => {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  })

  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 })
  const cookie = 'xuande=' + settings.login('test-password')
  const key = settings.createMcpKey('Takeover Agent').key
  const init = await mcpPost(app, key, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'claude-code', version: '2.0' }, capabilities: {} },
  })
  const sid = init.sessionId

  // Initially no models -> modelReady is false
  const beforeSettings = await app.inject({ method: 'GET', url: '/api/settings', headers: { cookie } })
  assert.equal(beforeSettings.statusCode, 200)
  assert.equal(beforeSettings.json().models.length, 0)
  assert.equal(beforeSettings.json().modelReady, false)

  // Enable fallback takeover via REST API without creating any gateway or model
  const enableRes = await app.inject({
    method: 'PUT',
    url: '/api/mcp/takeover',
    headers: { cookie },
    payload: { mode: 'fallback', target: 'default' },
  })
  assert.equal(enableRes.statusCode, 200)
  assert.equal(enableRes.json().modelReady, true)
  assert.equal(enableRes.json().externalTakeover.mode, 'fallback')

  // Hidden model stays hidden from settings.models while modelReady is true
  const afterSettings = await app.inject({ method: 'GET', url: '/api/settings', headers: { cookie } })
  assert.equal(afterSettings.json().models.length, 0)
  assert.equal(afterSettings.json().modelReady, true)

  // settings.profile resolves to hidden external model
  const writerCfg = settings.profile('writer')
  assert.equal(writerCfg.id, '__xuande_external_agent__')
  assert.equal(writerCfg.requestFrom, 'external')
  assert.equal(writerCfg.hiddenExternal, true)

  // Anti-deadlock guard: calling chat_with_chief over MCP with no bridge/other waiter fails fast
  const bookRes = await callTool(app, key, sid, 'create_book', { title: '接管测试书' })
  const bookId = bookRes.data.id
  const deadlockRes = await callTool(app, key, sid, 'chat_with_chief', {
    bookId,
    message: '帮我分析下大纲',
  })
  assert.equal(deadlockRes.isError, true)
  assert.match(deadlockRes.text, /死锁/)
  assert.match(deadlockRes.text, /get_role_brief/)

  // Priority 1 auto-routing: connect local CLI bridge -> hidden model routes to CLI bridge automatically
  const wsCli = new WebSocket(baseUrl.replace('http:', 'ws:') + '/api/mcp/bridge', {
    headers: { authorization: 'Bearer ' + key },
  })
  await once(wsCli, 'open')
  wsCli.send(JSON.stringify({ type: 'hello', workerId: 'default', mode: 'claude', label: 'Hidden Route CLI' }))
  await once(wsCli, 'message')
  wsCli.on('message', (raw) => {
    const frame = JSON.parse(raw.toString())
    if (frame.type === 'agent_task') {
      wsCli.send(JSON.stringify({ type: 'done', id: frame.id, text: 'OK_VIA_HIDDEN_BRIDGE' }))
    }
  })

  const bridgeTest = await app.inject({
    method: 'POST',
    url: '/api/settings/models/__xuande_external_agent__/test',
    headers: { cookie },
  })
  assert.equal(bridgeTest.statusCode, 200, bridgeTest.body)
  assert.equal(bridgeTest.json().text, 'OK_VIA_HIDDEN_BRIDGE')
  wsCli.close()
  await once(wsCli, 'close')

  // Priority 3 auto-routing: without bridge/sampling, hidden model falls back to MCP task queue
  const waitTaskPromise = callTool(app, key, sid, 'model_task_wait', { target: 'default', waitSec: 10 })
  const queueTestPromise = app.inject({
    method: 'POST',
    url: '/api/settings/models/__xuande_external_agent__/test',
    headers: { cookie },
  })
  const claimed = await waitTaskPromise
  assert.equal(claimed.isError, false)
  assert.equal(claimed.data.hasTask, true)
  assert.equal(claimed.data.task.model, 'external-agent')
  await callTool(app, key, sid, 'model_task_submit', {
    taskId: claimed.data.task.taskId,
    text: 'OK_VIA_HIDDEN_MCP_QUEUE',
  })
  const queueTest = await queueTestPromise
  assert.equal(queueTest.statusCode, 200, queueTest.body)
  assert.equal(queueTest.json().text, 'OK_VIA_HIDDEN_MCP_QUEUE')

  // Per-role pinning without FK errors + configure_external_takeover MCP tool
  const turnOff = await callTool(app, key, sid, 'configure_external_takeover', { mode: 'off' })
  assert.equal(turnOff.isError, false)
  assert.equal(turnOff.data.modelReady, false)

  const pinWriter = await app.inject({
    method: 'POST',
    url: '/api/settings/bindings',
    headers: { cookie },
    payload: { role: 'writer', model: '__xuande_external_agent__' },
  })
  assert.equal(pinWriter.statusCode, 200)
  assert.equal(settings.hasRoleModel('writer'), true)
  assert.equal(settings.hasRoleModel('chief'), false)
  assert.equal(settings.list().modelReady, true)

  // Runtime status over MCP reflects hiddenExternal on pinned role
  const runtimeStatus = await callTool(app, key, sid, 'get_runtime_status', {})
  assert.equal(runtimeStatus.isError, false)
  assert.equal(runtimeStatus.data.bindings.writer.hiddenExternal, true)
  assert.equal(runtimeStatus.data.bindings.chief, null)
})

test('本地桥接 WebSocket 安全加固：拒绝跨源 Origin、禁用 URL ?key= 鉴权与 hello 鉴权限流', { timeout: 20000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xuande-bridge-sec-'))
  const { app, settings } = await buildApp(root, 'test-password')
  t.after(async () => {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  })

  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 })
  const wsBase = baseUrl.replace('http:', 'ws:') + '/api/mcp/bridge'
  const key = settings.createMcpKey('Bridge Security Key').key

  // 1) Cross-origin WS upgrade must be rejected
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsBase, {
          headers: { origin: 'https://evil.example', authorization: 'Bearer ' + key },
        })
        ws.once('open', () => {
          ws.close()
          resolve()
        })
        ws.once('error', reject)
      }),
  )

  // 2) Query parameter ?key= authentication must be ignored
  const wsQuery = new WebSocket(`${wsBase}?key=${encodeURIComponent(key)}`)
  await once(wsQuery, 'open')
  wsQuery.send(JSON.stringify({ type: 'hello', workerId: 'qtest', mode: 'claude' }))
  const [queryCloseCode] = await once(wsQuery, 'close')
  assert.equal(queryCloseCode, 4001)

  // 3) Brute-force invalid hello keys trigger rate limiting (HTTP 429 on upgrade after 20 failures total)
  let rateLimited = false
  for (let i = 0; i < 21; i++) {
    const res = await new Promise<'4001' | '429'>((resolve, reject) => {
      const ws = new WebSocket(wsBase)
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'hello', key: 'xd_mcp_invalid_' + i, workerId: 'bf', mode: 'claude' }))
      })
      ws.once('close', (code) => {
        if (code === 4001) resolve('4001')
      })
      ws.once('error', (err) => {
        if (/429/.test(err.message)) resolve('429')
        else reject(err)
      })
    })
    if (res === '429') {
      rateLimited = true
      break
    }
  }
  assert.equal(rateLimited, true, 'expected HTTP 429 rate limit after repeated invalid hello keys')
})

