import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../apps/server/app.js'

function startControlledGateway(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: any) => void,
) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let parsed: any = {}
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {}
      handler(req, res, parsed)
    })
  })
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

function writeChatSseDone(res: http.ServerResponse, content: string) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'chatcmpl-runtime-test',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      }) +
      '\n\n',
  )
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'chatcmpl-runtime-test',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      }) +
      '\n\n',
  )
  res.write('data: [DONE]\n\n')
  res.end()
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error('Timed out waiting for condition')
}

test('全局 Agent 运行状态：跨书并发与网关排队可见、统一中止、失败重试与重启补载', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-agent-runtime-'))
  const pendingResponses: Array<{
    req: http.IncomingMessage
    res: http.ServerResponse
    finish: (content?: string) => void
  }> = []
  let autoRespond = false

  const receivedModels: string[] = []
  const gw = await startControlledGateway((req, res, body) => {
    receivedModels.push(body.model)
    if (autoRespond) {
      writeChatSseDone(res, '[]')
      return
    }
    const entry = {
      req,
      res,
      finish: (content = '[]') => writeChatSseDone(res, content),
    }
    pendingResponses.push(entry)
    req.on('close', () => {
      if (!res.writableEnded) {
        res.destroy()
      }
    })
  })

  const built = await buildApp(dir, 'secret-pass')
  const { app } = built
  t.after(async () => {
    for (const p of pendingResponses) {
      if (!p.res.destroyed && !p.res.writableEnded) p.res.destroy()
    }
    await app.close()
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // 1. Login
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'secret-pass' },
  })
  assert.equal(loginRes.statusCode, 200)
  const cookieHeader = String(loginRes.headers['set-cookie'] ?? '').split(';')[0]
  const headers = { cookie: cookieHeader }

  // 2. Configure gateway with maxConcurrency: 1 so concurrent agents visibly queue
  const gwRes = await app.inject({
    method: 'POST',
    url: '/api/settings/gateways',
    headers,
    payload: {
      name: '测试主网关',
      url: gw.url,
      protocol: 'chat',
      key: 'test-key',
      maxConcurrency: 1,
    },
  })
  assert.equal(gwRes.statusCode, 200)
  const gwId = gwRes.json().id

  const modelRes = await app.inject({
    method: 'POST',
    url: '/api/settings/models',
    headers,
    payload: {
      gateway: gwId,
      name: '测试模型',
      model: 'gpt-test-runtime',
      prompt: '',
      protocol: 'chat',
      timeoutSec: 60,
    },
  })
  assert.equal(modelRes.statusCode, 200)
  const modelId = modelRes.json().id

  for (const role of ['chief', 'planner', 'writer', 'continuity', 'editor', 'archivist', 'organizer']) {
    const bindRes = await app.inject({
      method: 'POST',
      url: '/api/settings/bindings',
      headers,
      payload: { role, model: modelId },
    })
    assert.equal(bindRes.statusCode, 200)
  }

  // 3. Create two books & chapters with text
  const bookA = (
    await app.inject({ method: 'POST', url: '/api/books', headers, payload: { title: '山河纪' } })
  ).json()
  const bookB = (
    await app.inject({ method: 'POST', url: '/api/books', headers, payload: { title: '星海录' } })
  ).json()

  const chA = (
    await app.inject({
      method: 'POST',
      url: `/api/books/${bookA.id}/chapters`,
      headers,
      payload: { title: '初入长安', volume: '第一卷' },
    })
  ).json()
  const chB = (
    await app.inject({
      method: 'POST',
      url: `/api/books/${bookB.id}/chapters`,
      headers,
      payload: { title: '跃迁之前', volume: '序卷' },
    })
  ).json()

  const saveA = await app.inject({
    method: 'PUT',
    url: `/api/books/${bookA.id}/chapters/${chA.id}/draft`,
    headers,
    payload: { text: '暮色压低了长安城头的旗帜，李明远策马入城。', base: '', version: '' },
  })
  assert.equal(saveA.statusCode, 200)
  const saveB = await app.inject({
    method: 'PUT',
    url: `/api/books/${bookB.id}/chapters/${chB.id}/draft`,
    headers,
    payload: { text: '舰桥主屏幕闪烁着曲率倒计时，林舟紧握控制台。', base: '', version: '' },
  })
  assert.equal(saveB.statusCode, 200)

  // 4. Launch AI review workflows on BOTH books concurrently (each spawns 2 parallel nodes: continuity + editor)
  const revA = await app.inject({
    method: 'POST',
    url: `/api/books/${bookA.id}/chapters/${chA.id}/annotations/review`,
    headers,
    payload: {},
  })
  assert.equal(revA.statusCode, 200)

  const revB = await app.inject({
    method: 'POST',
    url: `/api/books/${bookB.id}/chapters/${chB.id}/annotations/review`,
    headers,
    payload: {},
  })
  assert.equal(revB.statusCode, 200)

  // Wait until all 4 parallel review agents are registered (1 running, 3 queued due to maxConcurrency=1)
  await waitFor(async () => {
    const snap = (
      await app.inject({ method: 'GET', url: '/api/runtime/agents', headers })
    ).json()
    return snap.summary.activeCount === 4 && snap.summary.runningCount === 1 && snap.summary.queuedCount === 3
  })

  const snap = (
    await app.inject({ method: 'GET', url: '/api/runtime/agents', headers })
  ).json()

  assert.equal(snap.summary.activeCount, 4)
  assert.equal(snap.summary.runningCount, 1)
  assert.equal(snap.summary.queuedCount, 3)
  assert.equal(snap.summary.activeBookCount, 2)

  // Queued agents must record queuedAt without runningAt; running agent must record runningAt
  const runningItem = snap.active.find((a: any) => a.status === 'running')
  const queuedItem = snap.active.find((a: any) => a.status === 'queued')
  assert.ok(runningItem?.runningAt, '运行中的 Agent 应记录 runningAt')
  assert.ok(queuedItem?.queuedAt && !queuedItem?.runningAt, '排队中的 Agent 应仅记录 queuedAt 而不提前开始执行计时')

  // Gateway concurrency slot must report 测试主网关 1/1 with 3 queued
  const testGwSlot = snap.gateways.find((g: any) => g.id === gwId)
  assert.ok(testGwSlot)
  assert.equal(testGwSlot.name, '测试主网关')
  assert.equal(testGwSlot.active, 1)
  assert.equal(testGwSlot.limit, 1)
  assert.equal(testGwSlot.queued, 3)

  // Verify book & chapter localization metadata on active items
  const bookAAgent = snap.active.find((a: any) => a.bookId === bookA.id)
  const bookBAgent = snap.active.find((a: any) => a.bookId === bookB.id)
  assert.ok(bookAAgent)
  assert.equal(bookAAgent.bookTitle, '山河纪')
  assert.equal(bookAAgent.chapterTitle, '初入长安')
  assert.equal(bookAAgent.volumeName, '第一卷')
  assert.equal(bookAAgent.workflowKind, 'annotations_review')
  assert.equal(bookAAgent.multiNodeWorkflow, true)
  assert.ok(bookBAgent)
  assert.equal(bookBAgent.bookTitle, '星海录')
  assert.equal(bookBAgent.chapterTitle, '跃迁之前')

  // 5. Cancel Book B's workflow through the unified /api/runtime/agents/:id/cancel endpoint
  const cancelRes = await app.inject({
    method: 'POST',
    url: `/api/runtime/agents/${encodeURIComponent(bookBAgent.id)}/cancel`,
    headers,
  })
  assert.equal(cancelRes.statusCode, 200)
  assert.equal(cancelRes.json().cancelled, true)

  // Finish remaining Book A agents cleanly
  autoRespond = true
  for (const p of pendingResponses) p.finish('[]')

  await waitFor(async () => {
    const s = (
      await app.inject({ method: 'GET', url: '/api/runtime/agents?mode=summary', headers })
    ).json()
    return s.activeCount === 0
  })

  const afterSnap = (
    await app.inject({ method: 'GET', url: '/api/runtime/agents', headers })
  ).json()
  assert.equal(afterSnap.summary.activeCount, 0)

  const cancelledB = afterSnap.recent.find(
    (r: any) => r.bookId === bookB.id && r.status === 'cancelled',
  )
  assert.ok(cancelledB, 'Cancelled Book B agent should be in recent history')
  assert.equal(cancelledB.canRetry, true, 'Cancelled review workflow should support one-click retry')
  assert.equal(cancelledB.modelId, modelId)

  // 6. Retry cancelled Book B workflow via /api/runtime/agents/:id/retry
  const retryRes = await app.inject({
    method: 'POST',
    url: `/api/runtime/agents/${encodeURIComponent(cancelledB.id)}/retry`,
    headers,
  })
  assert.equal(retryRes.statusCode, 200)
  assert.ok(retryRes.json().graphId)

  await waitFor(async () => {
    const s = (
      await app.inject({ method: 'GET', url: '/api/runtime/agents', headers })
    ).json()
    return (
      s.summary.activeCount === 0 &&
      s.recent.some((r: any) => r.bookId === bookB.id && r.status === 'done')
    )
  })

  // A retry overrides just the selected agent, including when a sibling shares its default model.
  await built.scheduler.waitGraph(retryRes.json().graphId)
  const alternate = built.settings.model({
    gateway: gwId, name: '备用模型', model: 'gpt-alternate', prompt: '', protocol: null,
  })
  const path = `/api/runtime/agents/${encodeURIComponent(cancelledB.id)}`
  const options = (await app.inject({ method: 'GET', url: path + '/retry-options', headers })).json()
  assert.equal(options.originalModelId, modelId)
  assert.equal(options.role, cancelledB.role)
  assert.deepEqual(options.models.map((m: any) => m.id).sort(), [modelId, alternate].sort())
  assert.equal(options.models[0].gatewayName, '测试主网关')
  const invalid = await app.inject({
    method: 'POST', url: path + '/retry', headers, payload: { modelId: gwId },
  })
  assert.equal(invalid.statusCode, 404)
  receivedModels.length = 0
  const switched = await app.inject({
    method: 'POST', url: path + '/retry', headers, payload: { modelId: alternate },
  })
  assert.equal(switched.statusCode, 200)
  const switchedId = switched.json().graphId
  await built.scheduler.waitGraph(switchedId)
  const agents = built.agentRegistry.getSnapshot().recent.filter((a) => a.graphId === switchedId)
  assert.equal(agents.find((a) => a.role === cancelledB.role)?.modelId, alternate)
  assert.ok(agents.some((a) => a.role !== cancelledB.role && a.modelId === modelId))
  assert.equal(receivedModels.filter((m) => m === 'gpt-alternate').length, 1)
  assert.equal(built.settings.profile(cancelledB.role).id, modelId)

  // 7. Verify SPA /agents route when dist/web exists
  const spaRes = await app.inject({ method: 'GET', url: '/agents' })
  assert.equal(spaRes.statusCode, 200)
  assert.match(String(spaRes.headers['content-type'] ?? ''), /text\/html/)

  // 8. Verify startup hydration from SQLite across books in a fresh app instance
  await app.close()
  const built2 = await buildApp(dir, 'secret-pass')
  try {
    const hydrated = built2.agentRegistry.getSnapshot()
    assert.ok(hydrated.recent.some((r) => r.graphId === switchedId && r.modelId === alternate))
    assert.ok(hydrated.recent.length >= 2, 'Fresh server should hydrate recent cross-book workflows')
    assert.ok(
      hydrated.recent.some((r) => r.bookTitle === '山河纪' && r.chapterTitle === '初入长安'),
      'Hydrated history should include Book A',
    )
    assert.ok(
      hydrated.recent.some((r) => r.bookTitle === '星海录' && r.chapterTitle === '跃迁之前'),
      'Hydrated history should include Book B',
    )
  } finally {
    await built2.app.close()
  }
})
