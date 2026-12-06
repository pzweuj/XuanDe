import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { buildApp } from '../apps/server/app.js'
import { generate } from '../apps/server/runtime-pi.js'
import { gateway } from './gateway.js'
import { filterFacts, storyDay, type Scene } from '../apps/server/story.js'

const scene = (goal: string, time: string, topics: string[]): Scene => ({
  id: randomUUID(),
  pov: '林远',
  characters: ['苏晴'],
  time,
  goal,
  visible: [],
  topics,
})
test('故事时间、短期相关性与人物知情边界', () => {
  assert.equal(storyDay('翌日', 0), 1)
  assert.equal(storyDay('一个月后', 2), 32)
  assert.equal(storyDay('不详', 4), null)
  assert.equal(storyDay('2026-12-01', null)! - storyDay('2026年11月30日', null)!, 1)
  const f: any = {
    kind: 'temporary',
    id: 'a',
    subject: '林远',
    status: 'accepted',
    key: '手背',
    value: '擦伤',
    day: 0,
    topics: ['洗手'],
    windowDays: 3,
  }
  assert.equal(filterFacts([f], scene('洗手', '当晚', []), 0).length, 1)
  assert.equal(filterFacts([f], scene('谈生意', '当晚', []), 0).length, 0)
  assert.equal(filterFacts([f], scene('洗手', '一个月后', []), 30).length, 0)
  assert.equal(
    filterFacts(
      [{ ...f, subject: '苏晴', kind: 'knowledge', audience: 'private' }],
      scene('洗手', '当晚', []),
      0,
    ).length,
    0,
  )
  assert.equal(filterFacts([f, { ...f, action: 'end' }], scene('洗手', '当晚', []), 0).length, 0)
})

test('模拟网关的双协议、分场写作、定稿修订与恢复', async (t) => {
  let badEvidence = false
  const secret = '青鸟组织的最终背叛'
  const mock = await gateway(({ payload: p }) => {
    if (p === 'OK') return 'OK'
    if (p.parts) {
      if (!p.parts[0].text.includes('手背擦伤')) return '[]'
      return JSON.stringify([
        {
          scene: p.parts[0].scene,
          kind: 'temporary',
          subject: '林远',
          key: '手背',
          value: '手背擦伤',
          evidence: badEvidence ? '正文中并不存在的句子' : '手背擦伤',
          topics: ['洗手'],
          certainty: 'explicit',
          audience: 'visible',
          windowDays: 3,
        },
      ])
    }
    if (p.task?.includes('按实际正文分场'))
      return JSON.stringify([{ start: p.text.slice(0, 8), time: '当天', pov: '林远' }])
    if (p.task?.includes('每场'))
      return JSON.stringify([
        scene('洗手', '当晚', ['洗手']),
        scene('谈生意', '一个月后', ['谈判']),
      ])
    if (p.task?.includes('issue')) return '[]'
    if (p.reviewIssues) return '林远稳住手背上的轻伤，拧紧水龙头。随后他合上账本，静听苏晴开口。'
    if (p.selection) return '他关上了水龙头。'
    if (p.scene?.goal === '洗手') return '林远用指尖试了试水。'
    if (p.scene) return '林远翻开了账本。苏晴说：“信是我寄的。”'
    return '可以先写他们见面的动作。'
  })
  const tmp = mkdtempSync(join(tmpdir(), 'xuande-test-'))
  const root = join(tmp, 'data')
  const service = await buildApp(root, 'test-password')
  let closed = false
  t.after(async () => {
    if (!closed) await service.app.close()
    await mock.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  const { app, jobs, library } = service
  assert.equal((await app.inject('/api/books')).statusCode, 401)
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'test-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  assert.match(String(login.headers['set-cookie']), /HttpOnly/)
  async function req(path: string, method: any = 'GET', payload?: any, expected = 200) {
    const r = await app.inject({ method, url: '/api' + path, headers: { cookie }, payload })
    assert.equal(r.statusCode, expected, path + ' ' + r.body)
    return r.json()
  }
  const { id: gid } = await req('/settings/gateways', 'POST', {
    name: '模拟',
    url: mock.url,
    protocol: 'chat',
    key: 'test-key',
  })
  const profile = { gateway: gid, name: '常规', model: 'same-model', prompt: '普通任务风格' }
  const { id: mid } = await req('/settings/models', 'POST', profile)
  const { id: writer } = await req('/settings/models', 'POST', {
    ...profile,
    name: '执笔',
    prompt: '紧凑对白',
    protocol: 'responses',
  })
  await req('/settings/bindings', 'POST', { role: 'writer', model: writer })
  for (const id of [mid, writer])
    assert.equal((await req('/settings/models/' + id + '/test', 'POST')).text, 'OK')
  assert.deepEqual(
    mock.calls.slice(0, 2).map((c) => c.url),
    ['/custom/v1/chat/completions', '/custom/v1/responses'],
  )
  assert.ok(!JSON.stringify(await req('/settings')).includes('test-key'))
  const { id: bid } = await req('/books', 'POST', { title: '雨夜' }),
    bp = '/books/' + bid
  await req(bp + '/notes', 'PUT', {
    outline: secret,
    characters: '',
    notes: '',
    style: '语言克制。',
  })
  const { ids } = await req(bp + '/import', 'POST', {
    volume: '上卷',
    items: [
      { title: '伤', text: '林远的手背擦伤了。' },
      { title: '会面', text: '他到了。' },
      { title: '次日', text: '次日天晴。' },
    ],
  })
  const b = library.get(bid),
    [first, second, third] = ids
  const cpath = (cid: string) => bp + '/chapters/' + cid
  async function done(id: string) {
    await jobs.tail
    const r = await req(bp + '/jobs/' + id)
    assert.equal(r.status, 'done', r.error)
    return r
  }
  async function run(cid: string, input: any) {
    return done((await req(cpath(cid) + '/jobs', 'POST', input)).id)
  }
  const range = await req(bp + '/archive-range', 'POST', { first, last: third })
  const activeBatch = await req(bp + '/archive-range')
  assert.deepEqual(activeBatch.ids, range.ids)
  assert.equal(activeBatch.jobs.length, range.ids.length)
  assert.equal(activeBatch.first, first)
  assert.equal(activeBatch.last, third)
  for (const run of range.ids) await done(run)
  const completedBatch = await req(bp + '/archive-range')
  assert.deepEqual(completedBatch.ids, range.ids)
  assert.ok(completedBatch.jobs.every((j: any) => j.status === 'done'))
  const factsAfterArchive = await req(bp + '/facts')
  assert.equal(factsAfterArchive.length, 1)
  // Excluding a canon fact marks downstream chapters stale and clears outdated completed batch banner
  await req(bp + '/facts/batch', 'POST', { status: 'rejected', ids: [factsAfterArchive[0].id] })
  const afterExclude = await req(bp + '/archive-range')
  assert.deepEqual(afterExclude.jobs, [])
  // Rebuilding stale chapters persists the new batch for recovery across page leaves
  const rebuild = await req(bp + '/archive-range', 'POST', { first: second, last: third })
  assert.equal(rebuild.ids.length, 2)
  const activeRebuild = await req(bp + '/archive-range')
  assert.deepEqual(activeRebuild.ids, rebuild.ids)
  assert.equal(activeRebuild.jobs.length, 2)
  for (const run of rebuild.ids) await done(run)
  // Restore fact status to accepted so subsequent workbench assertions remain identical
  await req(bp + '/facts/batch', 'POST', { status: 'accepted', ids: [factsAfterArchive[0].id] })
  const restoreRebuild = await req(bp + '/archive-range', 'POST', { first: second, last: third })
  for (const run of restoreRebuild.ids) await done(run)
  assert.equal((await req(bp + '/facts')).length, 1)
  const notes = (await req(bp)).notes
  await req(bp + '/notes', 'PUT', {...notes, world:'潮历世界设定'})
  await req(bp + '/notes', 'PUT', {outline:notes.outline, characters:'旧版人物资料', notes:notes.notes, style:notes.style})
  assert.equal((await req(bp)).notes.world, '潮历世界设定')
  const card = {name:'苏晴', identity:'商人', appearance:'', personality:'', motivation:'', relationships:'', background:'私密人物设定'}
  const cardPath = bp + '/characters/' + randomUUID()
  await req(cardPath, 'PUT', {...card, version:''})
  await req(cardPath, 'PUT', {...card, name:'旧标签页', version:''}, 409)
  assert.equal((await req(bp)).notes.characters, '旧版人物资料')
  const outlinePath = cpath(second) + '/outline'
  const initial = await req(outlinePath)
  await req(outlinePath, 'PUT', {text:'本章未来转折', version:initial.version})
  await req(outlinePath, 'PUT', {text:'陈旧修改', version:initial.version}, 409)
  assert.equal((await req(cpath(third) + '/outline')).text, '')
  const planned = await run(second, { kind: 'plan', instruction: '两场' })
  const plannerCall = mock.calls.find(c => c.payload?.chapterOutline === '本章未来转折')
  assert.equal(plannerCall?.payload.notes.world, '潮历世界设定')
  assert.equal(plannerCall?.payload.characterCards[0].background, '私密人物设定')
  await req(cpath(second) + '/scenes', 'PUT', planned.result.scenes)
  const generated = await run(second, { kind: 'write' })
  assert.equal(
    generated.result.text,
    '林远用指尖试了试水。\n\n林远翻开了账本。苏晴说：“信是我寄的。”',
  )
  const calls = mock.calls.filter((r) => r.payload?.scene?.goal)
  const agentSettings = (await req('/settings')).agents
  assert.equal(agentSettings.writer.prompt, agentSettings.writer.defaultPrompt)
  assert.match(agentSettings.writer.prompt, /九、/)
  assert.match(agentSettings.writer.prompt, /十一、严禁高频 AI 腔/)
  assert.match(agentSettings.editor.prompt, /五、叙事效率/)
  assert.equal(JSON.parse(generated.calls[0].profile).version, '7')
  assert.equal(calls.length, 2)
  assert.match(calls[0].raw, /手背擦伤/)
  assert.doesNotMatch(calls[1].raw, /擦伤|伤口|青鸟/)
  for (const call of calls) {
    assert.ok(JSON.stringify(call.body).includes(JSON.stringify(agentSettings.writer.defaultPrompt).slice(1, -1)))
    assert.match(call.raw, /紧凑对白/)
    assert.doesNotMatch(call.raw, /青鸟组织|普通任务风格|潮历世界设定|私密人物设定|本章未来转折/)
    assert.equal(call.body.model, 'same-model')
  }
  let d = await req(cpath(second))
  await req(cpath(second) + '/accept/' + generated.id, 'POST', {
    base: d.revision,
    version: d.draft.version,
  })
  const review = await run(second, { kind: 'review' })
  assert.deepEqual(review.result.editor, [])
  d = await req(cpath(second))
  const rewritten = await run(second, {
    kind: 'rewrite',
    selection: '林远用指尖试了试水。',
    scene: d.scenes[0].id,
    baseText: d.draft.text,
  })
  await req(cpath(second) + '/accept/' + rewritten.id, 'POST', {
    base: d.revision,
    version: d.draft.version,
    start: 0,
  })
  d = await req(cpath(second))
  const revised = await run(second, {
    kind: 'revise',
    baseText: d.draft.text,
    instruction: '保持结尾克制',
    issues: [
      {
        source: 'continuity',
        quote: '他关上了水龙头。',
        severity: 'major',
        type: '状态衔接',
        issue: '手背擦伤未在动作中体现',
        evidence: '前章手背擦伤',
        suggestion: '自然带出手背轻伤的影响',
        edit: '修正与本场状态矛盾的动作',
      },
      {
        source: 'editor',
        quote: '苏晴说：“信是我寄的。”',
        severity: 'minor',
        type: '节奏衔接',
        issue: '转场略显突兀',
        suggestion: '理顺两段衔接与节奏',
        edit: '调整句式与叙事节奏',
      },
    ],
  })
  const reviseCall = mock.calls.find((c) => Array.isArray(c.payload?.reviewIssues))
  assert.ok(reviseCall, 'revise should invoke writer with reviewIssues')
  assert.equal(reviseCall!.payload.reviewIssues.length, 2)
  assert.equal(reviseCall!.payload.authorInstruction, '保持结尾克制')
  assert.equal(reviseCall!.payload.scenes.length, 2)
  assert.doesNotMatch(reviseCall!.raw, /青鸟组织|普通任务风格|潮历世界设定|私密人物设定|本章未来转折/)
  await req(cpath(second) + '/accept/' + revised.id, 'POST', {
    base: d.revision,
    version: d.draft.version,
  })
  d = await req(cpath(second))
  assert.equal(d.draft.text, '林远稳住手背上的轻伤，拧紧水龙头。随后他合上账本，静听苏晴开口。')
  const jobList = await req(cpath(second) + '/jobs')
  const reviseEntry = jobList.find((item: any) => item.id === revised.id)
  assert.equal(reviseEntry?.issueCount, 2)
  assert.equal(reviseEntry?.instruction, '保持结尾克制')
  const reviewEntry = jobList.find((item: any) => item.id === review.id)
  assert.equal(reviewEntry?.continuityCount, 0)
  assert.equal(reviewEntry?.editorCount, 0)
  const saved = await req(cpath(second) + '/draft', 'PUT', {
    ...d.draft,
    text: '林远用指尖试了试水。林远点了点头。',
  })
  const finalized = await req(cpath(second) + '/finalize', 'POST', saved)
  await done(finalized.run)
  assert.equal((await req(cpath(second))).text, '林远用指尖试了试水。林远点了点头。')
  assert.equal((await req(cpath(second) + '/finalize', 'POST', saved)).revision, finalized.revision)
  assert.ok(
    mock.calls
      .filter((c) => c.payload?.parts)
      .at(-1)
      ?.raw.includes('林远点了点头'),
  )
  assert.ok(
    !mock.calls
      .filter((c) => c.payload?.parts)
      .at(-1)
      ?.raw.includes('信是我寄的'),
  )
  const old = await req(cpath(first))
  badEvidence = true
  const pending = await req(cpath(first) + '/finalize', 'POST', {
    ...old.draft,
    text: '林远的手背擦伤了，雨还在下。',
  })
  await jobs.tail
  assert.equal((await req(bp + '/jobs/' + pending.run)).status, 'failed')
  assert.equal((await req(cpath(first))).archive, 'pending')
  badEvidence = false
  await done((await req(bp + '/jobs/' + pending.run + '/retry', 'POST')).id)
  writeFileSync(b.path(b.chapter(first)), '袖口破了，手没事。', 'utf8')
  assert.equal((await req(cpath(second))).archive, 'stale')
  await req(cpath(first) + '/draft', 'PUT', { ...old.draft, text: '旧标签页未保存的内容' }, 409)
  assert.equal((await req(cpath(first) + '/history/' + old.revision)).text, old.text)
  assert.ok(
    (await req(cpath(second) + '/dependencies')).some((dep: any) =>
      dep.excerpt.includes('试了试水'),
    ),
  )
  await run(first, { kind: 'archive' })
  assert.equal((await req(bp + '/facts')).length, 0)
  await run(second, { kind: 'archive' })
  await run(third, { kind: 'archive' })
  const rev = b.chapter(third).revision
  b.snapshot(b.chapter(third), '更新后重启。', 'author', true)
  b.db
    .prepare(
      "INSERT INTO runs(id,chapter,kind,status,input,created) VALUES(?,?,'write','running','{}',0)",
    )
    .run(randomUUID(), third)
  await app.close()
  closed = true
  const restored = join(tmp, 'restored')
  cpSync(root, restored, { recursive: true })
  const recovered = await buildApp(restored)
  try {
    const book = recovered.library.get(bid)
    assert.equal(readFileSync(book.path(book.chapter(third)), 'utf8'), '更新后重启。')
    assert.equal(book.revision(rev), '次日天晴。')
    assert.ok(book.db.prepare("SELECT id FROM runs WHERE status='interrupted'").get())
    assert.equal(recovered.settings.profile('writer').key, 'test-key')
    assert.equal(
      (await recovered.app.inject({ url: '/api/books', headers: { cookie } })).statusCode,
      200,
    )
  } finally {
    await recovered.app.close()
  }
})

test('慢速网关的超时与取消结束独立 Pi 会话', async (t) => {
  const mock = await gateway(
    () => new Promise((resolve) => setTimeout(() => resolve('过期回复'), 400)),
  )
  t.after(() => mock.close())
  const cfg = {
    id: 'test',
    model: 'slow',
    name: 'slow',
    key: '',
    url: mock.url,
    prompt: '',
    protocol: 'chat' as const,
  }
  await assert.rejects(generate(cfg, '测试', 'OK', AbortSignal.timeout(60)), /timeout/i)
  const controller = new AbortController()
  const task = generate(cfg, '测试', 'OK', controller.signal)
  setTimeout(() => controller.abort(new Error('取消验证')), 60)
  await assert.rejects(task, /取消验证/)
})
