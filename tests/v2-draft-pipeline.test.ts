import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../apps/server/app.js'
import { gateway } from './gateway.js'

test('单章初稿：快速整章起草、分场审稿与自修、并发编辑保护和重试', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-v2-draft-'))
  let mode: 'defect_then_clean' | 'clean_first_try' = 'defect_then_clean'
  let reviewContinuityCalls = 0
  let reviewEditorCalls = 0
  let writerRepairCalls = 0

  let pauseWriter: (() => Promise<void>) | undefined
  let truncateDraft = false
  const mock = await gateway(async ({ payload }) => {
    // 1. Planner compiles SceneSpec[] (with parallel tracks: dependsOn: [])
    if (payload?.task?.includes('beatIds')) {
      return JSON.stringify([
        {
          id: '11111111-1111-4111-8111-111111111111',
          pov: '沈砚',
          time: '当晚',
          goal: '在茶馆出示青玉佩试探掌柜',
          characters: ['沈砚', '掌柜'],
          topics: ['青玉佩'],
          visible: ['柜台桌面潮湿，掌柜左手小指有旧疤'],
          beatIds: ['beat_1'],
          dependsOn: [],
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          pov: '陆青',
          time: '当晚',
          goal: '在后巷截停报信车夫',
          characters: ['陆青'],
          topics: ['密信'],
          visible: ['巷口灯笼晃动'],
          beatIds: ['beat_2'],
          dependsOn: [],
        },
      ])
    }

    // 2. StoryboardCheck
    if (payload?.storyboards && payload?.draft) {
      const hasScar = String(payload.draft).includes('旧疤')
      return JSON.stringify([
        {
          beatId: 'beat_1',
          title: '茶馆试探',
          priority: 'must_hit',
          status: hasScar ? 'hit' : 'missed',
          quote: hasScar ? '掌柜左手小指的旧疤微微一颤。' : '',
          issue: hasScar ? '已落地' : '遗漏掌柜左手小指旧疤细节',
          suggestion: hasScar ? '' : '补写掌柜左手小指旧疤的细节动作',
        },
        {
          beatId: 'beat_2',
          title: '后巷截停',
          priority: 'optional',
          status: 'hit',
          quote: '陆青横刀拦住了马车。',
          issue: '',
          suggestion: '',
        },
      ])
    }

    // 3. Continuity & Editor reviews
    if (payload?.allowedEdits) {
      const isContinuity = payload?.characterCards !== undefined || payload?.world !== undefined
      if (isContinuity) {
        reviewContinuityCalls++
        if (mode === 'defect_then_clean' && String(payload.text).includes('左手拿刀')) {
          return JSON.stringify([
            {
              quote: '沈砚左手拿刀拍在桌上。',
              severity: 'critical',
              type: '身体状态冲突',
              issue: '沈砚左手骨折未愈，不可能用力拿刀拍桌',
              evidence: '前章正史记录左手骨折',
              suggestion: '改为右手放下青玉佩',
              edit: '修正与本场状态矛盾的动作',
            },
          ])
        }
        return JSON.stringify([
          {
            quote: '沈砚用右手将青玉佩压在案上',
            severity: 'minor',
            type: '细节提示',
            issue: '可顺带交代桌上的茶水已凉',
            evidence: '夜晚茶馆氛围',
            suggestion: '补一笔凉茶细节',
            edit: '调整句式与叙事节奏',
          },
        ])
      } else {
        reviewEditorCalls++
        if (String(payload.text).includes('左手拿刀')) {
          return JSON.stringify([
            {
              quote: '沈砚左手拿刀拍在桌上。',
              severity: 'minor',
              type: '节奏',
              issue: '动作略显急促',
              suggestion: '放缓落手动作',
              edit: '调整句式与叙事节奏',
            },
          ])
        }
        return JSON.stringify([
          {
            quote: '陆青横刀拦住了马车。',
            severity: 'minor',
            type: '画面感',
            issue: '可增加雨夜声响衬托',
            suggestion: '补写马蹄溅水声',
            edit: '调整句式与叙事节奏',
          },
        ])
      }
    }

    // 4. Writer auto-repair
    if (payload?.reviewIssues || payload?.draft) {
      writerRepairCalls++
      return '雨夜茶馆寂静。沈砚用右手将青玉佩压在案上，掌柜左手小指的旧疤微微一颤。\n\n后巷灯影晃动，陆青横刀拦住了马车。'
    }

    // 5. Writer scene drafting
    if (payload?.scene) {
      if (pauseWriter) await pauseWriter()
      if (payload.scene.pov === '沈砚') {
        if (mode === 'defect_then_clean') {
          return '雨夜茶馆寂静。沈砚左手拿刀拍在桌上。'
        }
        return '雨夜茶馆寂静。沈砚用右手将青玉佩压在案上，掌柜左手小指的旧疤微微一颤。'
      }
      return '后巷灯影晃动，陆青横刀拦住了马车。'
    }
    if (payload?.scenes) {
      if (pauseWriter) await pauseWriter()
      if (truncateDraft) return { text: '沈砚刚要开口，', finishReason: 'length' as const }
      return '沈砚把青玉佩压在案上。\n\n后巷灯影晃动，陆青横刀拦住了马车。'
    }
    return '[]'
  })

  const { app, library, scheduler } = await buildApp(dir, 'test-password')
  t.after(async () => {
    await app.close()
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'test-password' },
  })
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url: '/api' + url, headers: { cookie }, payload })
    assert.equal(res.statusCode, 200, `${method} ${url} failed: ${res.body}`)
    return res.json()
  }

  const g = await req('POST', '/settings/gateways', { name: 'G', url: mock.url, protocol: 'chat', maxConcurrency: 4 })
  await req('POST', '/settings/models', { name: 'M', gateway: g.id, model: 'test-model', prompt: '' })
  const b = await req('POST', '/books', { title: '玄案录' })
  const bp = `/books/${b.id}`
  const ch1 = await req('POST', `${bp}/chapters`, { title: '第一章 雨夜茶馆', volume: '第一卷' })
  const ch2 = await req('POST', `${bp}/chapters`, { title: '第二章 顺风直通', volume: '第一卷' })

  await req('PUT', `${bp}/chapters/${ch1.id}/storyboard`, {
    chapterIntent: '双线并进，茶馆试探与后巷截停同时发生',
    storyboards: [
      { id: 'beat_1', title: '茶馆试探', detail: '沈砚出示青玉佩，观察掌柜左手小指旧疤', priority: 'must_hit', secretNote: '掌柜真实身份是前朝死士' },
      { id: 'beat_2', title: '后巷截停', detail: '陆青横刀拦停马车', priority: 'optional' },
    ],
  })

  // === Path A: Hard defects trigger 1 round auto-repair + Mode B parallel final review ===
  mode = 'defect_then_clean'
  const rA = await req('POST', `${bp}/chapters/${ch1.id}/draft/generate`, { mode: 'full' })
  await scheduler.waitGraph(rA.graphId)
  const gA = await req('GET', `${bp}/workflows/${rA.graphId}`)
  assert.equal(gA.status, 'done')
  assert.equal(gA.summary.repairTriggered, true, '硬伤应触发自修')
  assert.equal(gA.summary.repairRounds, 1, '自修轮数必须严格为 1')
  assert.equal(gA.summary.finalReviewRan, true, '方式 B 自修后必须执行并行终审')
  assert.equal(writerRepairCalls, 1)
  assert.equal(reviewContinuityCalls, 2, '初审+终审共调用 2 次连续性审稿')
  assert.equal(reviewEditorCalls, 2, '初审+终审共调用 2 次文学审稿')

  const autoRepairNode = gA.nodes.find((n: any) => n.nodeKey === 'auto_repair')
  const finalContNode = gA.nodes.find((n: any) => n.nodeKey === 'review_final_continuity')
  const finalEditNode = gA.nodes.find((n: any) => n.nodeKey === 'review_final_editor')
  assert.equal(autoRepairNode.status, 'done')
  assert.equal(finalContNode.status, 'done')
  assert.equal(finalEditNode.status, 'done')

  // Verify delivered draft fixed the defects and annotations are 100% anchored on the FINAL draft!
  const book = library.get(b.id)
  const draft1 = book.draft(book.chapter(ch1.id)).text
  assert.match(draft1, /沈砚用右手将青玉佩压在案上/)
  assert.match(draft1, /旧疤/)
  const anns1 = await req('GET', `${bp}/chapters/${ch1.id}/annotations`)
  assert.ok(anns1.length >= 2, '终审结果应已挂载为正文批注')
  for (const a of anns1) {
    assert.equal(a.stale, false)
    assert.equal(draft1.slice(a.startOffset, a.endOffset), a.quote, '终审批注必须精准锚定最终初稿原文')
  }

  // === Path B: Clean initial review skips auto-repair AND skips final review ===
  reviewContinuityCalls = 0
  reviewEditorCalls = 0
  writerRepairCalls = 0
  mode = 'clean_first_try'

  await req('PUT', `${bp}/chapters/${ch2.id}/storyboard`, {
    chapterIntent: '一次性写好，无硬伤',
    storyboards: [
      { id: 'beat_1', title: '茶馆试探', detail: '沈砚出示青玉佩，观察掌柜左手小指旧疤', priority: 'must_hit' },
    ],
  })

  const rB = await req('POST', `${bp}/chapters/${ch2.id}/draft/generate`, { mode: 'full' })
  await scheduler.waitGraph(rB.graphId)
  const gB = await req('GET', `${bp}/workflows/${rB.graphId}`)
  assert.equal(gB.status, 'done')
  assert.equal(gB.summary.repairTriggered, false)
  assert.equal(gB.summary.repairRounds, 0)
  assert.equal(gB.summary.finalReviewRan, false)
  assert.equal(writerRepairCalls, 0, '无硬伤不应触发自修')
  assert.equal(reviewContinuityCalls, 1, '无硬伤不应重复终审，直接复用初审')
  assert.equal(reviewEditorCalls, 1)
  assert.equal(gB.nodes.find((n: any) => n.nodeKey === 'auto_repair').status, 'skipped')
  assert.equal(gB.nodes.find((n: any) => n.nodeKey === 'review_final_continuity').status, 'skipped')
  const anns2 = await req('GET', `${bp}/chapters/${ch2.id}/annotations`)
  assert.ok(anns2.length >= 2, '无硬伤直通时初审建议应直接挂载为正文批注')

  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  pauseWriter = () => { started.resolve(); return resume.promise }
  const cp = `${bp}/chapters/${ch2.id}`
  const graph = await req('POST', cp + '/draft/generate', { mode: 'full' })
  await started.promise
  const old = book.draft(book.chapter(ch2.id))
  const edited = await req('PUT', cp + '/draft', { ...old, text: '作者在生成期间的手改。' })
  const annotations = book.annotations(ch2.id).map(a => a.id)
  resume.resolve()
  await scheduler.waitGraph(graph.graphId)
  const candidate = await req('GET', bp + '/workflows/' + graph.graphId)
  assert.equal(candidate.summary.appliedToDraft, false)
  assert.equal(book.draft(book.chapter(ch2.id)).text, edited.text)
  assert.deepEqual(book.annotations(ch2.id).map(a => a.id), annotations)
  const current = await req('PUT', cp + '/draft', { ...edited, text: '对照期间再次修改。' })
  const apply = { text: candidate.summary.text, graphId: graph.graphId, base: edited.base, version: edited.version }
  const conflict = await app.inject({ method: 'POST', url: '/api' + cp + '/revise/apply', headers: {cookie}, payload: apply })
  assert.equal(conflict.statusCode, 409)
  assert.equal(book.draft(book.chapter(ch2.id)).text, current.text)
  await req('POST', cp + '/revise/apply', { ...apply, version: current.version })
  assert.equal(book.draft(book.chapter(ch2.id)).text, candidate.summary.text)
  assert.equal(book.annotations(ch2.id).some(a => a.runId === graph.graphId), true)
  const applied = await req('GET', bp + '/workflows/' + graph.graphId)
  assert.equal(applied.summary.resolution, 'applied')
  assert.equal(applied.summary.text, candidate.summary.text)

  // Default drafting must stay at one planner request and one writer request even with multiple scenes.
  pauseWriter = undefined
  const ch3 = await req('POST', `${bp}/chapters`, { title: '第三章 茶馆再会', volume: '第一卷' })
  const quickPath = `${bp}/chapters/${ch3.id}`
  book.saveOutlineUnchecked(ch3.id, '沈砚试探掌柜，陆青在后巷截车。')
  await req('PUT', quickPath + '/target-words', { targetWords: 3000 })
  mock.calls.length = 0
  const quick = await req('POST', quickPath + '/draft/generate', {})
  await scheduler.waitGraph(quick.graphId)
  const result = await req('GET', bp + '/workflows/' + quick.graphId)
  assert.equal(result.status, 'done')
  assert.deepEqual(result.nodes.map((n: any) => n.nodeKey), ['plan_scenes', 'draft_scenes', 'deliver_draft'])
  assert.equal(result.summary.mode, 'quick')
  assert.equal(result.summary.mountedAnnotationCount, 0)
  assert.equal(result.summary.repairTriggered, false)
  assert.equal(result.summary.appliedToDraft, true)
  assert.equal(mock.calls.length, 2)
  const [plan, draft] = mock.calls
  assert.equal(plan.payload.chapterOutline, '沈砚试探掌柜，陆青在后巷截车。')
  assert.ok(mock.calls.every((c) => c.body.tools?.every((t: any) => ['read_task_file', 'write_task_file'].includes(t.function.name))))
  assert.deepEqual(draft.payload.scenes.map((s: any) => s.pov), ['沈砚', '陆青'])
  assert.deepEqual(result.nodes[1].result.writerMaterials, [draft.payload])
  assert.equal(draft.payload.chapterWordBudget.target, 3000)
  assert.equal(JSON.parse(book.chapter(ch3.id).scenes).length, 2)
  const prose = book.draft(book.chapter(ch3.id)).text
  assert.equal(prose, '沈砚把青玉佩压在案上。\n\n后巷灯影晃动，陆青横刀拦住了马车。')

  // A reused scene plan needs no model work before the writer. Concurrent edits still win.
  mock.calls.length = 0
  const writing = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  pauseWriter = () => { writing.resolve(); return finish.promise }
  const reused = await req('POST', quickPath + '/draft/generate', { reuseExistingScenes: true })
  await writing.promise
  await req('PUT', quickPath + '/draft', { ...book.draft(book.chapter(ch3.id)), text: '作者改稿。' })
  finish.resolve()
  await scheduler.waitGraph(reused.graphId)
  assert.equal(mock.calls.length, 1)
  const pending = await req('GET', bp + '/workflows/' + reused.graphId)
  assert.equal(pending.summary.appliedToDraft, false)
  assert.equal(pending.summary.text, prose)
  assert.equal(book.draft(book.chapter(ch3.id)).text, '作者改稿。')

  // Never install a chapter that hit the model's token limit. Retry only the failed writer.
  truncateDraft = true
  pauseWriter = undefined
  const truncated = await req('POST', quickPath + '/draft/generate', {})
  await scheduler.waitGraph(truncated.graphId)
  const failed = await req('GET', bp + '/workflows/' + truncated.graphId)
  assert.equal(failed.status, 'failed')
  assert.match(failed.summary.error, /截断/)
  assert.equal(book.draft(book.chapter(ch3.id)).text, '作者改稿。')
  truncateDraft = false
  mock.calls.length = 0
  const retry = await req('POST', bp + '/workflows/' + truncated.graphId + '/retry', {})
  await scheduler.waitGraph(retry.graphId)
  const retried = await req('GET', bp + '/workflows/' + retry.graphId)
  assert.equal(retried.status, 'done')
  assert.equal(retried.summary.mode, 'quick')
  assert.equal(mock.calls.length, 1)
  assert.equal(book.draft(book.chapter(ch3.id)).text, prose)

  const review = await req('POST', quickPath + '/annotations/review', {})
  await scheduler.waitGraph(review.graphId)
  const reviewed = await req('GET', bp + '/workflows/' + review.graphId)
  assert.equal(reviewed.status, 'done')
  assert.ok(reviewed.summary.mountedCount > 0)
})
