import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../apps/server/app.js'
import { gateway } from './gateway.js'

test('SYSTEM.md 草稿预览、实际文件任务与作者对话一致，重置保留模型和角色设置', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-system-'))
  const mock = await gateway(({ payload }) => payload?.task === '讨论作者的问题' ? '讨论回复' : '[]')
  const { app, library, jobs, settings } = await buildApp(dir, 'test-password')
  t.after(async () => {
    await app.close()
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'test-password' } })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  async function request(path: string, payload?: object, method: 'GET' | 'POST' | 'PUT' = payload ? 'POST' : 'GET') {
    const res = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(res.statusCode, 200, res.body)
    return res.json()
  }
  const initial = (await request('/settings')).system
  assert.match(initial.prompt, /read_task_file/)
  assert.match(initial.prompt, /write_task_file/)
  assert.match(initial.prompt, /年龄.*不重复报岁数/)
  assert.match(initial.prompt, /撕裂.*破衣/)
  assert.match(initial.prompt, /对照范文/)
  assert.match(initial.prompt, /动作.*神情.*内心独白/)
  const preview = (body: object) => request('/settings/system/preview', body)
  assert.equal((await preview({ role: 'writer' })).model, null)
  const gw = await request('/settings/gateways', { name: '测试', url: mock.url, protocol: 'chat' })
  await request('/settings/models', { name: '绑定模型', gateway: gw.id, model: 'test', prompt: 'MODEL_ONLY' })
  await request('/settings/agents/planner', { prompt: 'ROLE_ONLY' }, 'PUT')
  const book = await request('/books', { title: '预览测试' })
  writeFileSync(join(library.get(book.id).root, 'style.md'), 'BOOK_STYLE')
  const writer = await preview({ role: 'writer', bookId: book.id, prompt: 'GLOBAL_ONLY' })
  assert.match(writer.systemPrompt, /^# SYSTEM\.md.*GLOBAL_ONLY.*MODEL_ONLY.*AGENTS\.md.*BOOK_STYLE.*result\.md/s)
  assert.equal(settings.systemPrompt(), initial.prompt)
  assert.equal(mock.calls.length, 0)
  await request('/settings/system', { prompt: 'GLOBAL_ONLY' }, 'PUT')
  const cp = '/books/' + book.id + '/chapters'
  const chapter = await request(cp, { title: '开篇', volume: '第一卷' })
  for (const [mode, kind] of [['chat', 'discuss'], ['task', 'plan']]) {
    const expected = await preview({ role: 'planner', mode })
    assert.match(expected.systemPrompt, /GLOBAL_ONLY.*MODEL_ONLY.*ROLE_ONLY/s)
    assert.match(expected.systemPrompt, mode === 'chat' ? /作者主动对话/ : /write_task_file/)
    const start = mock.calls.length
    await request(cp + '/' + chapter.id + '/jobs', { kind, instruction: '确定开场' })
    await jobs.tail
    assert.equal(mock.calls[start]?.body.messages[0].content, expected.systemPrompt)
  }
  const bad = await app.inject({ method: 'PUT', url: '/api/settings/system', headers: { cookie }, payload: { prompt: ' ' } })
  assert.equal(bad.statusCode, 400)
  assert.equal(settings.systemPrompt(), 'GLOBAL_ONLY')
  await request('/settings/system', { prompt: null }, 'PUT')
  assert.equal(settings.systemPrompt(), initial.defaultPrompt)
  assert.equal(settings.systemPromptOverride(), null)
  assert.equal(settings.rolePrompt('planner'), 'ROLE_ONLY')
  assert.equal(settings.profile('planner').prompt, 'MODEL_ONLY')
})
