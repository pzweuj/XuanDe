import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../apps/server/app.js'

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
          close: () => new Promise((r) => server.close(() => r())),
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
    const rawUserContent = body?.messages?.find((m: any) => m.role === 'user')?.content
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
      sendChatSse(res, JSON.stringify([{ start: String(payload.text).slice(0, 10), time: '当晚', pov: '沈砚' }]))
      return
    }

    if (payload?.parts) {
      if (pauseExtraction) await pauseExtraction()
      const s = payload.parts[0].scene
      sendChatSse(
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
  assert.ok(callDetail.material.includes('雨夜茶馆寂静'))

  // 3. Retry the failed archive via POST /workflows/:graphId/retry -> succeeds!
  mode = 'always_ok'
  const retried = await req('POST', `${bp}/workflows/${c2.graphId}/retry`, {})
  assert.ok(retried.graphId && retried.graphId !== c2.graphId)
  await scheduler.waitGraph(retried.graphId)
  const g2Retry = await req('GET', `${bp}/workflows/${retried.graphId}`)
  assert.equal(g2Retry.status, 'done', `重试后归档应成功，实际: ${JSON.stringify(g2Retry.summary)}`)

  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  pauseExtraction = () => { pauseExtraction = undefined; started.resolve(); return resume.promise }
  const cp = `${bp}/chapters/${ch2.id}`
  const chapter = await req('GET', cp)
  const older = await req('POST', cp + '/complete', { ...chapter.draft, text: chapter.text + '旧稿。' })
  await started.promise
  try {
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
