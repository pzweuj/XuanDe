import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { gateway } from './gateway.js'
import { buildApp } from '../apps/server/app.js'
import { sanitizeRevisionDirective, sanitizeWriterPayload } from '../apps/server/sanitizer.js'

test('开发服务独立于 PATH 上的 Pi、个人配置及模型环境变量', { timeout: 30000 }, async t => {
  const fixture = mkdtempSync(join(tmpdir(), 'xuande-isolation-'))
  const agentDir = join(fixture, 'host-pi')
  const marker = 'HOST_PI_FIXTURE_ONLY'
  mkdirSync(agentDir)
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultModel: marker }))
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: marker } }))
  writeFileSync(join(agentDir, 'SYSTEM.md'), marker)
  writeFileSync(join(fixture, 'AGENTS.md'), marker)
  writeFileSync(join(fixture, 'pi.cmd'), '@echo invoked>pi-invoked\r\n@exit /b 1\r\n')
  writeFileSync(join(fixture, 'pi'), '#!/bin/sh\necho invoked > pi-invoked\nexit 1\n', { mode: 0o755 })

  const mock = await gateway(() => '作者的回答')
  const env = { ...process.env }
  // On Windows Path and PATH refer to the same variable. Populate it once.
  for (const key of Object.keys(env)) if (/^(path|node_options|node_path)$/i.test(key)) delete env[key]
  const child = spawn(process.execPath, [
    '--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../apps/server/main.ts', import.meta.url)),
  ], {
    cwd: fixture, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, PATH: fixture, HOST: '127.0.0.1', PORT: '0', DATA_DIR: join(fixture, 'book-data'),
      XUANDE_PASSWORD: 'fixture-password', PI_CODING_AGENT_DIR: agentDir, PI_CACHE_RETENTION: 'long',
      OPENAI_BASE_URL: 'http://127.0.0.1:1', OPENAI_API_KEY: marker, OPENAI_ORG_ID: marker,
      OPENAI_CUSTOM_HEADERS: 'X-Pi-Fixture: ' + marker },
  })
  const stopped = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await stopped
    await mock.close()
    rmSync(fixture, { recursive: true, force: true })
  })
  let diagnostic = ''
  child.stderr.on('data', chunk => { diagnostic += chunk })
  const lines = createInterface({ input: child.stdout })
  const url = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(15000) }).then(([line]) => String(line).replace('XuanDe listening at ', '')),
    stopped.then(() => { throw new Error('隔离服务启动失败：' + diagnostic) }),
  ])
  const login = await fetch(url+'/api/login', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'fixture-password'})})
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]
  async function post(path: string, body: unknown) {
    const response = await fetch(url+'/api'+path, {method:'POST',headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(body)})
    assert.equal(response.status,200,await response.clone().text())
    return response.json()
  }
  const g = await post('/settings/gateways',{name:'项目网关',url:mock.url,key:'project-only-key',protocol:'chat'})
  const m = await post('/settings/models',{name:'项目配置',gateway:g.id,model:'project-model',prompt:'PROJECT_STYLE'})
  const b = await post('/books',{title:'隔离测试'})
  const prefix = '/books/'+b.id
  const c = await post(prefix+'/chapters',{title:'开篇',volume:'第一卷'})
  const run = await post(prefix+'/chapters/'+c.id+'/jobs',{kind:'discuss',instruction:'写一个开场'})
  const events = await fetch(url+'/api'+prefix+'/jobs/'+run.id+'/events',{headers:{cookie},signal:AbortSignal.timeout(8000)})
  assert.match(await events.text(),/"status":"done"/)
  await post('/settings/models',{id:m.id,name:'项目配置',gateway:g.id,model:'project-model',prompt:'PROJECT_STYLE',protocol:'responses'})
  await post('/settings/models/'+m.id+'/test',{})
  assert.deepEqual(mock.calls.map(c=>c.url),['/custom/v1/chat/completions','/custom/v1/responses'])
  assert.match(mock.calls[0].raw,/PROJECT_STYLE/)
  for(const call of mock.calls){
    assert.equal(call.body.model,'project-model')
    assert.equal(call.headers.authorization,'Bearer project-only-key')
    assert.doesNotMatch(JSON.stringify(call),new RegExp(marker))
  }
  assert.equal(existsSync(join(fixture,'pi-invoked')),false)
})

test('V2 写手物理防火墙：分镜 secretNote、隐藏词条、人物私密背景与批注剧透理由在任意路径下零泄漏给 writer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-v2-isolation-'))
  const SECRET_NOTE = '绝密幕后：掌柜其实是十年前灭门案的幕后主使'
  const SECRET_BG = '绝密身世：沈砚是前朝失散皇子'
  const SECRET_LORE = '暗阁密约：三年后刺杀皇帝的终局计划'
  const SPOILER_PHRASE = '不要提前透露掌柜其实是幕后真凶的真实身份。'

  const writerRawCalls: string[] = []
  const mock = await gateway(({ payload, raw }) => {
    // Planner intentionally tries to leak secretNote and negative spoiler phrasing into SceneSpec
    if (payload?.task?.includes('beatIds')) {
      return JSON.stringify([
        {
          pov: '沈砚',
          time: '当晚',
          goal: `在茶馆试探掌柜（幕后：${SECRET_NOTE}）。${SPOILER_PHRASE}`,
          characters: ['沈砚'],
          topics: ['茶馆', '暗阁密约'],
          visible: ['柜台茶杯微微晃动', `（剧透：${SECRET_LORE}）`],
          beatIds: ['beat_secret'],
        },
      ])
    }
    if (payload?.storyboards && payload?.draft) {
      return JSON.stringify([
        { beatId: 'beat_secret', title: '茶馆试探', priority: 'must_hit', status: 'hit', quote: '茶杯微微晃动。', issue: '', suggestion: '' },
      ])
    }
    if (payload?.allowedEdits) return '[]'
    if (payload?.scene || payload?.scenes || payload?.selection || payload?.draft) {
      writerRawCalls.push(raw)
      return '夜雨敲窗，茶杯微微晃动。沈砚收回视线。'
    }
    return '{}'
  })

  const { app, scheduler } = await buildApp(dir, 'iso-pass')
  t.after(async () => {
    await app.close()
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'iso-pass' } })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url: '/api' + url, headers: { cookie }, payload })
    assert.equal(res.statusCode, 200, `${method} ${url} failed: ${res.body}`)
    return res.json()
  }

  const g = await req('POST', '/settings/gateways', { name: 'G', url: mock.url, protocol: 'chat' })
  await req('POST', '/settings/models', { name: 'M', gateway: g.id, model: 'test-model', prompt: '' })
  const b = await req('POST', '/books', { title: '隔离验证' })
  const bp = `/books/${b.id}`
  const ch = await req('POST', `${bp}/chapters`, { title: '第一章', volume: '第一卷' })

  await req('PUT', `${bp}/characters/11111111-1111-4111-8111-111111111111`, {
    version: '',
    name: '沈砚',
    identity: '少卿',
    background: SECRET_BG,
  })
  await req('PUT', `${bp}/lore/22222222-2222-4222-8222-222222222222`, {
    version: '',
    title: '暗阁密约',
    category: 'plot',
    summary: SECRET_LORE,
    visibility: 'secret',
  })
  await req('PUT', `${bp}/chapters/${ch.id}/storyboard`, {
    chapterIntent: '茶馆对峙',
    storyboards: [
      { id: 'beat_secret', title: '茶馆试探', detail: '观察掌柜神情', priority: 'must_hit', secretNote: SECRET_NOTE },
    ],
  })

  // 1. Draft generation path
  const d = await req('POST', `${bp}/chapters/${ch.id}/draft/generate`, {})
  await scheduler.waitGraph(d.graphId)

  // 2. Author annotation containing spoiler reason + local revision path
  const ann = await req('POST', `${bp}/chapters/${ch.id}/annotations`, {
    quote: '茶杯微微晃动。',
    issue: `改写茶杯动作（剧透：${SECRET_NOTE}）。${SPOILER_PHRASE}`,
  })
  const r = await req('POST', `${bp}/chapters/${ch.id}/revise/execute`, {
    mode: 'local',
    annotationIds: [ann.id],
  })
  await scheduler.waitGraph(r.graphId)

  assert.ok(writerRawCalls.length >= 2, '应记录到初稿与局部改写的 writer 调用')
  for (const rawCall of writerRawCalls) {
    assert.doesNotMatch(rawCall, /十年前灭门案的幕后主使/, '分镜 secretNote 严禁泄露给 writer')
    assert.doesNotMatch(rawCall, /前朝失散皇子/, '人物私密背景严禁泄露给 writer')
    assert.doesNotMatch(rawCall, /刺杀皇帝的终局计划/, '隐藏词条严禁泄露给 writer')
    assert.doesNotMatch(rawCall, /不要提前透露掌柜其实是幕后真凶/, '否定式剧透提醒严禁泄露给 writer')
  }

  // 3. Unit verification of sanitizer helpers
  const sanDir = sanitizeRevisionDirective(`把动作写慢一点。${SPOILER_PHRASE}【保密：终局反转】`, [SECRET_NOTE])
  assert.doesNotMatch(sanDir.value, /幕后真凶|终局反转/)
  assert.match(sanDir.value, /把动作写慢一点/)

  const sanPayload = sanitizeWriterPayload(
    {
      scene: { goal: '推进对话' },
      secretNote: SECRET_NOTE,
      characters: [{ name: '沈砚', identity: '少卿', background: SECRET_BG }],
      lore: [{ title: '暗阁密约', visibility: 'secret', summary: SECRET_LORE }],
    },
    [SECRET_NOTE, SECRET_BG, SECRET_LORE],
  )
  assert.equal('secretNote' in sanPayload.value, false)
  assert.equal('background' in (sanPayload.value.characters as any[])[0], false)
  assert.equal((sanPayload.value.lore as any[]).length, 0)
})


