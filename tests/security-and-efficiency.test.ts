import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../apps/server/app.js'
import { material } from '../apps/server/context.js'
import { ExternalModelHub, isValidMcpSessionId } from '../apps/server/external-models.js'
import {
  createOrganizerSandbox,
  findPythonBinary,
  isSandboxPythonEnabled,
} from '../apps/server/organizer-sandbox.js'
import { sanitizeTextForWriter } from '../apps/server/sanitizer.js'
import { isValidHttpApiUrl } from '../apps/server/settings.js'
import { makeSessionId, parseChineseNumber, parseTrustProxy, resolveClientIpFromHeaders } from '../apps/server/util.js'
import { createZip, readZip } from '../apps/server/zip.js'

test('安全：SSRF 检查拦截 IPv4-mapped IPv6、IMDS、尾点域名及 0.0.0.0/8', () => {
  const prev = process.env.XUANDE_ALLOW_PRIVATE_GATEWAYS
  process.env.XUANDE_ALLOW_PRIVATE_GATEWAYS = 'false'
  try {
    for (const url of [
      'http://[::ffff:169.254.169.254]/v1',
      'http://[::ffff:127.0.0.1]/v1',
      'http://[::ffff:10.0.0.1]/v1',
      'http://[fd00:ec2::254]/latest/meta-data',
      'http://100.100.100.200/latest/meta-data',
      'http://metadata.google.internal./v1',
      'http://0.1.2.3/v1',
      'http://localhost./v1',
    ]) {
      assert.equal(isValidHttpApiUrl(url, true), false, `should block ${url}`)
    }
    assert.equal(isValidHttpApiUrl('https://api.openai.com/v1', true), true)
  } finally {
    if (prev === undefined) delete process.env.XUANDE_ALLOW_PRIVATE_GATEWAYS
    else process.env.XUANDE_ALLOW_PRIVATE_GATEWAYS = prev
  }
})

test('安全：sanitizer 消除灾难性回溯 ReDoS', () => {
  const payload = '其实是' + '卧底但'.repeat(1500)
  const start = Date.now()
  sanitizeTextForWriter(payload)
  const elapsed = Date.now() - start
  assert.ok(elapsed < 200, `ReDoS check took ${elapsed}ms (expected < 200ms)`)
  const spoiler = sanitizeTextForWriter('他走上台阶。不要提前透露他其实是幕后真凶。掌柜笑了。')
  assert.doesNotMatch(spoiler.value, /幕后真凶/)
  assert.match(spoiler.value, /他走上台阶/)
})

test('安全：zip 拦截高压缩比炸弹与越权路径', () => {
  const bomb = createZip([
    { name: 'big.txt', data: Buffer.alloc(2 * 1024 * 1024, 0x41) },
  ])
  assert.ok(bomb.byteLength < 10_000, 'test payload should compress tightly')
  assert.throws(() => readZip(bomb), /压缩比异常|压缩炸弹/)
  assert.throws(() => createZip([{ name: '../escape.md', data: Buffer.from('x') }]), /越权路径/)
  assert.equal(parseChineseNumber('壹佰贰拾叁'), 123)
  assert.equal(parseChineseNumber('一万零五十'), 10050)
})

test('安全：Python 沙箱通过 PEP 578 audit hook 拦截越权读文件与联网，且遵守禁用开关', async () => {
  const prev = process.env.XUANDE_SANDBOX_PYTHON
  process.env.XUANDE_SANDBOX_PYTHON = 'false'
  assert.equal(isSandboxPythonEnabled(), false)
  assert.equal(findPythonBinary(), null)
  if (prev === undefined) delete process.env.XUANDE_SANDBOX_PYTHON
  else process.env.XUANDE_SANDBOX_PYTHON = prev

  if (!findPythonBinary()) return
  const outerDir = mkdtempSync(join(tmpdir(), 'xuande-outer-'))
  const secretFile = join(outerDir, 'secret.txt')
  writeFileSync(secretFile, 'TOP_SECRET_VALUE', 'utf8')
  const ac = new AbortController()
  const sb = createOrganizerSandbox(
    [{ name: 'test.md', content: '# 标题\n正文' }],
    {},
    ac.signal,
    () => ({ valid: true }),
  )
  try {
    const runTool = sb.tools.find((t) => t.name === 'run_python')!
    const res = await runTool.execute('t1', {
      code: `
import json, socket
blocked = []
try:
    open(${JSON.stringify(secretFile)}, 'r').read()
except PermissionError:
    blocked.append('read')
try:
    s = socket.socket()
    s.connect(('127.0.0.1', 80))
except PermissionError:
    blocked.append('socket')
print(json.dumps(blocked))
`,
    })
    const out = String((res.details as { stdout?: string }).stdout ?? '').trim()
    assert.deepEqual(JSON.parse(out), ['read', 'socket'])

    // Symlink escape on plan.json must also be rejected.
    try {
      symlinkSync(secretFile, join(sb.workDir, 'plan.json'))
      assert.throws(() => sb.readPlanRaw(), /符号链接/)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e
    }
  } finally {
    sb.cleanup()
    rmSync(outerDir, { recursive: true, force: true })
  }
})

test('安全：TRUST_PROXY=true 默认只信 1 跳最右端 IP，且畸形 WS 升级路径不崩溃', async (t) => {
  const prev = process.env.TRUST_PROXY
  process.env.TRUST_PROXY = 'true'
  assert.equal(parseTrustProxy(), 1)
  assert.equal(resolveClientIpFromHeaders('10.0.0.1', '1.1.1.1, 203.0.113.9'), '203.0.113.9')

  const dir = mkdtempSync(join(tmpdir(), 'xuande-sec-app-'))
  const { app, library } = await buildApp(dir, 'sec-test-pass')
  t.after(async () => {
    if (prev === undefined) delete process.env.TRUST_PROXY
    else process.env.TRUST_PROXY = prev
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Book.path() rejects volume traversal
  const b = library.create('路径测试')
  const book = library.get(b.id)
  assert.throws(
    () => book.path({ id: b.id, title: 'x', volume: '../escape', position: 1, revision: '', archive: 'empty', scenes: '[]', endDay: null, targetWords: null }),
    /卷名/,
  )

  // Rotating leftmost X-Forwarded-For must NOT bypass login rate limiter (12 attempts)
  for (let i = 0; i < 12; i++) {
    const r = await app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.55` },
      payload: { password: 'wrong-password' },
    })
    assert.equal(r.statusCode, 401)
  }
  const blocked = await app.inject({
    method: 'POST',
    url: '/api/login',
    headers: { 'x-forwarded-for': '198.51.100.250, 203.0.113.55' },
    payload: { password: 'wrong-password' },
  })
  assert.equal(blocked.statusCode, 429)

  // Malformed upgrade URL must not crash server
  await app.listen({ host: '127.0.0.1', port: 0 })
  const addr = app.server.address() as { port: number }
  const { createConnection } = await import('node:net')
  await new Promise<void>((resolve) => {
    const sock = createConnection(addr.port, '127.0.0.1', () => {
      sock.write('GET //:: HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    })
    sock.on('close', () => resolve())
    sock.on('error', () => resolve())
    setTimeout(() => { sock.destroy(); resolve() }, 500)
  })
  const health = await fetch(`http://127.0.0.1:${addr.port}/health`)
  assert.equal(health.status, 200)
})

test('安全：ExternalModelHub 吊销 Key 终止 waiter 且严格校验任务归属', async () => {
  assert.equal(isValidMcpSessionId('abc_123-xyz.1'), true)
  assert.equal(isValidMcpSessionId('bad\r\nInject: 1'), false)
  const hub = new ExternalModelHub()
  try {
    const waiter = hub.waitForMcpTask({
      target: 'default',
      claimedBy: 'revoked',
      keyId: 'k1',
      sessionId: 's1',
      waitMs: 5000,
    })
    hub.disconnectKey('k1')
    assert.equal(await waiter, null)
  } finally {
    hub.close()
  }
})

test('安全与 Token 效率：机密 OAuth 客户端撤销需鉴权、makeSessionId <= 64 且 styleReferences 前置', async (t) => {
  const sid = makeSessionId('book-1', 'planner', 'model-long-id', '第一卷-超长标题'.repeat(10))
  assert.ok(sid.length <= 64, `sessionId length ${sid.length} > 64`)

  const dir = mkdtempSync(join(tmpdir(), 'xuande-tok-test-'))
  const { app, library, settings } = await buildApp(dir, 'tok-test-pass')
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Check material() puts styleReferences FIRST
  const created = library.create('缓存顺序测试')
  const book = library.get(created.id)
  const ch = book.add('第一章', '第一卷')
  const pack = material(
    book,
    ch.id,
    { id: 's1', pov: '甲', time: '次日', goal: '试探', characters: [], topics: [], visible: [] },
    1,
    [],
    '',
    2,
    {
      records: [],
      cards: [],
      loreEntries: [],
      canonical: new Map(),
      chapterBudget: null,
      tolerancePct: 15,
      styleReferences: [{ bookTitle: '参考书', chapterTitle: '参考章', focus: '节奏', excerpt: '雨声很轻。' }],
    },
  )
  assert.equal(Object.keys(pack)[0], 'styleReferences')

  // Check confidential OAuth revoke rejects unauthenticated call with 401
  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'tok-test-pass' } })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const reg = await app.inject({
    method: 'POST',
    url: '/api/mcp/oauth/clients',
    headers: { cookie },
    payload: { name: 'ConfClient', redirectUris: ['http://127.0.0.1:9999/cb'] },
  })
  assert.equal(reg.statusCode, 200, reg.body)
  const { id: clientId } = reg.json() as { id: string }
  assert.ok(clientId)
  const { hash } = await import('../apps/server/util.js')
  const now = Date.now()
  const grantId = 'grant-conf-test-1'
  const token = 'xd_ort_confidential_test_tok'
  settings.db
    .prepare('INSERT INTO oauth_grants(id,clientId,clientName,scope,resource,created,lastUsed,revokedAt) VALUES(?,?,?,?,?,?,?,NULL)')
    .run(grantId, clientId, 'ConfClient', 'mcp', null, now, now)
  settings.db
    .prepare('INSERT INTO oauth_tokens(digest,kind,grantId,clientId,expires,created,rotatedAt) VALUES(?,?,?,?,?,?,NULL)')
    .run(hash(token), 'refresh', grantId, clientId, now + 60_000, now)
  const res = await app.inject({
    method: 'POST',
    url: '/oauth/revoke',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: `token=${token}`,
  })
  assert.equal(res.statusCode, 401)
  const stillActive = settings.db
    .prepare('SELECT revokedAt FROM oauth_grants WHERE id=?')
    .get(grantId) as { revokedAt: number | null }
  assert.equal(stillActive.revokedAt, null)
})
