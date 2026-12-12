import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { buildApp } from '../apps/server/app.js'
import { gateway } from './gateway.js'

test('客户端网关按浏览器会话转发后台任务，断开后禁止回退到服务端', { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'xuande-client-'))
  const { app, settings, jobs } = await buildApp(root, 'test-password')
  const mock = await gateway(() => '完成')
  t.after(async () => {
    await app.close()
    await mock.close()
    rmSync(root, { recursive: true, force: true })
  })
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const cookie = 'xuande=' + settings.login('test-password')
  const gw = { name: '测试', url: mock.url, protocol: 'chat' as const }
  const gid = settings.gateway({ ...gw, key: 'server-only-key' })
  const mid = settings.model({ name: '模型', model: 'mock', gateway: gid, prompt: '', protocol: null })
  assert.equal(settings.resolve(mid).requestFrom, 'server')
  settings.gateway({ ...gw, id: gid, requestFrom: 'client' })
  assert.equal(settings.resolve(mid).key, '')
  assert.equal(settings.exportGateways(true)[0].key, undefined)
  assert.throws(() => settings.gateway({ ...gw, id: gid, requestFrom: 'client', key: 'bad' }))
  const testUrl = '/api/settings/models/' + mid + '/test'
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/api/browser-gateway', {
    origin: url, headers: { cookie },
  })
  const [hello] = await once(ws, 'message')
  const headers = { cookie, 'x-xuande-tab': JSON.parse(hello.toString()).tab }
  for (const h of [{ cookie }, { ...headers, cookie: 'xuande=' + settings.login('test-password') }]) {
    const result = await app.inject({ url: testUrl, method: 'POST', headers: h })
    assert.equal(result.statusCode, 422)
    assert.match(result.json().error, /客户端网关未连接/)
  }
  const post = async (url: string, payload: object) => {
    const result = await app.inject({ url, method: 'POST', headers, payload })
    assert.equal(result.statusCode, 200, result.body)
    return result.json()
  }
  const book = await post('/api/books', { title: '测试' })
  const bp = '/api/books/' + book.id
  const { ids } = await post(bp + '/import', { volume: '上卷', items: [{ title: '一', text: '开头' }] })
  const next = once(ws, 'message')
  const job = await post(bp + '/chapters/' + ids[0] + '/jobs', { kind: 'discuss', instruction: '建议' })
  const [raw] = await next
  assert.doesNotMatch(raw.toString(), /server-only-key/)
  const task = JSON.parse(raw.toString())
  assert.equal(task.gatewayId, gid)
  const upstream = await fetch(mock.url + '/chat/completions', { method: 'POST', body: task.body })
  ws.send(JSON.stringify({ type: 'start', status: 200, id: task.id }))
  ws.send(JSON.stringify({ type: 'chunk', text: await upstream.text(), id: task.id }))
  ws.send(JSON.stringify({ type: 'end', id: task.id }))
  await jobs.tail
  const status = (await app.inject({ url: bp + '/jobs/' + job.id, headers })).json()
  assert.equal(status.status, 'done', status.error)
  const started = once(ws, 'message')
  const running = await post(bp + '/chapters/' + ids[0] + '/jobs', { kind: 'discuss', instruction: '取消' })
  const frame = JSON.parse((await started)[0].toString())
  ws.send(JSON.stringify({ type: 'start', status: 200, id: frame.id }))
  const cancelled = once(ws, 'message')
  await post(bp + '/jobs/' + running.id + '/cancel', {})
  assert.deepEqual(JSON.parse((await cancelled)[0].toString()), { type: 'cancel', id: frame.id })
  await jobs.tail
  const pending = once(ws, 'message')
  const request = app.inject({ url: testUrl, method: 'POST', headers }).then(r => r)
  await pending
  ws.close()
  const failed = await request
  assert.equal(failed.statusCode, 422)
  assert.match(failed.json().error, /连接已断开/)
  assert.equal(mock.calls.length, 1)
  settings.gateway({ ...gw, id: gid, requestFrom: 'server' })
  assert.equal(settings.resolve(mid).key, 'server-only-key')
})
