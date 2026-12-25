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
  assert.equal(listPrompts.body.result.prompts.length, 2)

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
