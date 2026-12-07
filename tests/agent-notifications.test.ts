import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../apps/server/app.js'
import type { AgentTaskNotification } from '../apps/server/agent-registry.js'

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
        close: () =>
          new Promise((r) => {
            server.closeAllConnections()
            server.close(() => r())
          }),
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
        id: 'chatcmpl-notify-test',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      }) +
      '\n\n',
  )
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'chatcmpl-notify-test',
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
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

function openSseClient(baseUrl: string, path: string, cookie: string) {
  const completions: AgentTaskNotification[] = []
  const summaries: any[] = []
  const ac = new AbortController()
  let readyResolve!: () => void
  const ready = new Promise<void>((r) => {
    readyResolve = r
  })

  const pump = (async () => {
    try {
      const resp = await fetch(baseUrl + path, {
        headers: { cookie },
        signal: ac.signal,
      })
      const reader = resp.body!.getReader()
      const dec = new TextDecoder()
      let buf = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let idx = buf.indexOf('\n\n')
        while (idx >= 0) {
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          let eventName = 'message'
          let dataLine = ''
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim()
            else if (line.startsWith('data:')) dataLine += line.slice(5).trim()
          }
          if (dataLine) {
            const parsed = JSON.parse(dataLine)
            if (eventName === 'completion') {
              completions.push(parsed)
            } else {
              summaries.push(parsed)
              readyResolve()
            }
          }
          idx = buf.indexOf('\n\n')
        }
      }
    } catch {
      // closed by abort
    }
  })()

  return {
    completions,
    summaries,
    ready,
    close: async () => {
      ac.abort()
      await pump.catch(() => undefined)
    },
  }
}

test('Agent 任务完成通知：多 Agent 拆分任务仅以最后完成的 Agent 单次触发、取消不触发且不重放历史', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-agent-notify-'))
  const pending: Array<{
    sysPrompt: string
    res: http.ServerResponse
    finish: (content?: string) => void
  }> = []

  const gw = await startControlledGateway((_req, res, body) => {
    const sysPrompt = String(body?.messages?.[0]?.content ?? '')
    pending.push({
      sysPrompt,
      res,
      finish: (content = '[]') => writeChatSseDone(res, content),
    })
  })

  const built = await buildApp(dir, 'secret-pass')
  const { app, agentRegistry } = built
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 })

  const liveCompletions: AgentTaskNotification[] = []
  agentRegistry.events.on('completion', (n: AgentTaskNotification) => liveCompletions.push(n))

  t.after(async () => {
    for (const p of pending) {
      if (!p.res.destroyed && !p.res.writableEnded) p.res.destroy()
    }
    await app.close()
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // 1. Login & configure gateway + model (concurrency 4 so continuity & editor run truly in parallel)
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'secret-pass' },
  })
  assert.equal(loginRes.statusCode, 200)
  const cookieHeader = String(loginRes.headers['set-cookie'] ?? '').split(';')[0]
  const headers = { cookie: cookieHeader }

  const gwId = (
    await app.inject({
      method: 'POST',
      url: '/api/settings/gateways',
      headers,
      payload: {
        name: '通知测试网关',
        url: gw.url,
        protocol: 'chat',
        key: 'test-key',
        maxConcurrency: 4,
      },
    })
  ).json().id

  const modelId = (
    await app.inject({
      method: 'POST',
      url: '/api/settings/models',
      headers,
      payload: {
        gateway: gwId,
        name: '测试模型',
        model: 'gpt-notify-test',
        prompt: '',
        protocol: 'chat',
        timeoutSec: 60,
      },
    })
  ).json().id

  for (const role of ['chief', 'planner', 'writer', 'continuity', 'editor', 'archivist', 'organizer']) {
    await app.inject({
      method: 'POST',
      url: '/api/settings/bindings',
      headers,
      payload: { role, model: modelId },
    })
  }

  // 2. Create book & chapter
  const book = (
    await app.inject({ method: 'POST', url: '/api/books', headers, payload: { title: '山河纪' } })
  ).json()
  const ch = (
    await app.inject({
      method: 'POST',
      url: `/api/books/${book.id}/chapters`,
      headers,
      payload: { title: '夜雨长亭', volume: '第一卷' },
    })
  ).json()
  const saveRes = await app.inject({
    method: 'PUT',
    url: `/api/books/${book.id}/chapters/${ch.id}/draft`,
    headers,
    payload: { text: '暮色沉沉，林青站在长亭檐下，听雨点打在青石板上。', base: '', version: '' },
  })
  assert.equal(saveRes.statusCode, 200)

  // 3. Connect live SSE stream before starting multi-agent workflow
  const sseLive = openSseClient(baseUrl, '/api/runtime/agents/stream?mode=summary', cookieHeader)
  t.after(() => sseLive.close())
  await sseLive.ready
  assert.equal(sseLive.completions.length, 0)

  // 4. Start multi-agent review workflow (spawns continuity + editor in parallel)
  const reviewRes = await app.inject({
    method: 'POST',
    url: `/api/books/${book.id}/chapters/${ch.id}/annotations/review`,
    headers,
    payload: {},
  })
  assert.equal(reviewRes.statusCode, 200)

  await waitFor(() => pending.length === 2)

  // Identify continuity vs editor request cleanly via active snapshot
  const activeSnap = agentRegistry.getSnapshot().active
  assert.equal(activeSnap.length, 2)

  // Finish continuity FIRST -> must NOT trigger task completion notification yet!
  const continuityReqIdx = pending.findIndex((p) => p.sysPrompt.includes('连续性'))
  const editorReqIdx = continuityReqIdx === 0 ? 1 : 0
  assert.ok(continuityReqIdx >= 0, 'Should locate continuity review request')

  pending[continuityReqIdx].finish('[]')
  await waitFor(() => agentRegistry.getSnapshot().active.length === 1)
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(
    liveCompletions.length,
    0,
    'Intermediate agent finishing in a multi-agent workflow must NOT fire a completion notification',
  )
  assert.equal(sseLive.completions.length, 0)

  // Finish editor SECOND (last completed Agent) -> MUST trigger exactly ONE notification anchored on editor!
  pending[editorReqIdx].finish('[]')
  await waitFor(() => sseLive.completions.length === 1)
  await new Promise((r) => setTimeout(r, 80))

  assert.equal(liveCompletions.length, 1, 'Multi-agent workflow must emit exactly ONE completion')
  assert.equal(sseLive.completions.length, 1, 'Live SSE must receive exactly ONE completion')

  const notif = sseLive.completions[0]
  assert.equal(notif.status, 'done')
  assert.equal(notif.workflowKind, 'annotations_review')
  assert.equal(notif.role, 'editor', 'Must anchor on the LAST completed Agent (editor)')
  assert.equal(notif.roleLabel, '文学审稿')
  assert.equal(notif.agentCount, 2)
  assert.equal(notif.bookId, book.id)
  assert.equal(notif.bookTitle, '山河纪')
  assert.equal(notif.chapterId, ch.id)
  assert.equal(notif.chapterTitle, '夜雨长亭')
  assert.equal(notif.seq, 1)

  // 5. Verify fresh SSE connection WITHOUT afterSeq does NOT replay past completions (single-shot)
  const sseFresh = openSseClient(baseUrl, '/api/runtime/agents/stream?mode=summary', cookieHeader)
  t.after(() => sseFresh.close())
  await sseFresh.ready
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(
    sseFresh.completions.length,
    0,
    'Fresh SSE connection without afterSeq must NOT replay historical completions',
  )
  assert.equal(sseFresh.summaries[0].completionSeq, 1)

  // 6. Verify reconnect SSE WITH afterSeq=0 DOES catch up missed live completions once
  const sseReconnect = openSseClient(
    baseUrl,
    '/api/runtime/agents/stream?mode=summary&afterSeq=0',
    cookieHeader,
  )
  t.after(() => sseReconnect.close())
  await waitFor(() => sseReconnect.completions.length === 1)
  assert.equal(sseReconnect.completions[0].id, notif.id)

  // 7. Cancelled workflow must emit ZERO notifications
  pending.length = 0
  await app.inject({
    method: 'POST',
    url: `/api/books/${book.id}/chapters/${ch.id}/annotations/review`,
    headers,
    payload: {},
  })
  await waitFor(() => pending.length === 2)
  const cancelTarget = agentRegistry.getSnapshot().active[0]
  await app.inject({
    method: 'POST',
    url: `/api/runtime/agents/${encodeURIComponent(cancelTarget.id)}/cancel`,
    headers,
  })
  await waitFor(() => agentRegistry.getSnapshot().summary.activeCount === 0)
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(liveCompletions.length, 1, 'Cancelled workflow must NOT emit a completion notification')

  // 8. Verify fresh server instance hydrating from SQLite starts with completionSeq === 0
  await sseLive.close()
  await sseFresh.close()
  await sseReconnect.close()
  await app.close()
  const built2 = await buildApp(dir, 'secret-pass')
  try {
    assert.equal(built2.agentRegistry.getSummary().completionSeq, 0)
    assert.equal(built2.agentRegistry.getCompletionsSince(0).length, 0)
  } finally {
    await built2.app.close()
  }
})
