import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../apps/server/app.js'
import { taskSchema } from '../apps/server/workflows.js'

test('SSE 断开可重连，取消保留已输出正文，重试另建任务', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-stream-')),
    s = await buildApp(dir, 'test-password')
  let finish = false
  const mock = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'test',
          choices: [
            { index: 0, delta: { role: 'assistant', content: '窗外有雨。' }, finish_reason: null },
          ],
        }) +
        '\n\n',
    )
    if (finish)
      res.end(
        'data: ' +
          JSON.stringify({
            id: 'test',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          }) +
          '\n\ndata: [DONE]\n\n',
      )
  })
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    mock.closeAllConnections()
    mock.close()
    await s.app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const url = await s.app.listen({ host: '127.0.0.1', port: 0 })
  const gid = s.settings.gateway({
    name: 'mock',
    url: 'http://127.0.0.1:' + (mock.address() as AddressInfo).port + '/v1',
    protocol: 'chat',
  })
  s.settings.model({ name: 'writer', model: 'mock', prompt: '', protocol: null, gateway: gid })
  const token = s.settings.login('test-password'),
    headers = { cookie: 'xuande=' + token }
  const b = s.library.get(s.library.create('窗').id),
    c = b.add('雨', '第一卷')
  const rid = s.jobs.start(
    b,
    c.id,
    taskSchema.parse({ kind: 'discuss', instruction: '想一个开场' }),
  )
  const runUrl = url + '/api/books/' + b.bookId + '/jobs/' + rid
  async function partial() {
    const request = new AbortController()
    const r = await fetch(runUrl + '/events', {
      headers,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
    })
    assert.equal(r.status, 200)
    const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader()
    let text = ''
    try {
      while (!text.includes('窗外有雨。')) {
        const next = await reader.read()
        if (next.done) break
        text += next.value
      }
      assert.match(text, /窗外有雨。/)
    } finally {
      request.abort()
      reader.releaseLock()
    }
  }
  await partial()
  await partial()
  assert.equal((await fetch(runUrl + '/cancel', { method: 'POST', headers })).status, 200)
  await s.jobs.tail
  const cancelled = s.jobs.get(b, rid)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.output, '窗外有雨。')
  finish = true
  const retry = await (await fetch(runUrl + '/retry', { method: 'POST', headers })).json()
  await s.jobs.tail
  assert.notEqual(retry.id, rid)
  assert.equal(s.jobs.get(b, retry.id).status, 'done')
  const options = await (await fetch(runUrl + '/retry-options', { headers })).json()
  assert.equal(options.role, 'planner')
  assert.equal(options.originalModelId, s.settings.profile('planner').id)
  const alternate = s.settings.model({
    name: '备用策划', model: 'alternate', prompt: '', protocol: null, gateway: gid,
  })
  const switched = await (await fetch(runUrl + '/retry', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelId: alternate }),
  })).json()
  await s.jobs.tail
  const rerun = s.jobs.get(b, switched.id)
  assert.equal(rerun.status, 'done')
  assert.equal(rerun.activity.model, 'alternate')
  assert.equal(s.settings.profile('planner').id, options.originalModelId)
  assert.equal(b.chapter(c.id).revision, '')
})
