import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../apps/server/app.js'
import { gateway } from './gateway.js'
import { mergeAnnotationSpans } from '../apps/server/annotations.js'

test('V2 统一批注与确认式修订：AI批注挂载、作者划词、采纳追注、冲突作者优先、重叠合并与多处局部并行精准改写', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-annot-revise-'))
  const writerLocalPayloads: any[] = []
  let writerChapterPayload: any = null

  const mock = await gateway(({ payload }) => {
    // AI Re-Review
    if (payload?.allowedEdits) {
      const isContinuity = payload?.characterCards !== undefined || payload?.world !== undefined
      if (isContinuity) {
        return JSON.stringify([
          {
            quote: '第一段：林远把铁剑扔在地上。',
            severity: 'major',
            type: '道具连贯',
            issue: '铁剑应为青钢短刀',
            evidence: '前章正史',
            suggestion: '改为把青钢短刀搁在案上',
            edit: '修正与本场状态矛盾的动作',
          },
        ])
      }
      return JSON.stringify([
        {
          quote: '第三段：他瞳孔微缩，心中掀起惊涛骇浪。',
          severity: 'major',
          type: 'AI腔套话',
          issue: '使用高频AI套词',
          suggestion: '改写为具体动作细节',
          edit: '调整句式与叙事节奏',
        },
      ])
    }

    // Local block parallel rewrite
    if (payload?.selection && payload?.revisionDirective) {
      writerLocalPayloads.push(payload)
      if (String(payload.selection).includes('第一段')) {
        return '第一段：林远握紧青钢短刀，指节按在刀柄上。'
      }
      if (String(payload.selection).includes('第三段')) {
        return '第三段：他停住脚步，茶杯在指腹间转了半圈。'
      }
      return String(payload.selection)
    }

    // Full-chapter revision
    if (payload?.draft && payload?.reviewIssues) {
      writerChapterPayload = payload
      return '整章修订后的第一段。\n\n保留的第二段原样情节。\n\n整章修订后的第三段。'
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
  const b = await req('POST', '/books', { title: '批注测试书' })
  const bp = `/books/${b.id}`
  const ch = await req('POST', `${bp}/chapters`, { title: '第一章 批注闭环', volume: '第一卷' })

  const untouchedMiddle = '第二段：窗外雨势渐密，檐下水帘连成一线，无人打扰这段安静。'
  const initialDraft = [
    '第一段：林远把铁剑扔在地上。',
    untouchedMiddle,
    '第三段：他瞳孔微缩，心中掀起惊涛骇浪。',
  ].join('\n\n')
  const savedDraft = await req('PUT', `${bp}/chapters/${ch.id}/draft`, {
    text: initialDraft,
    base: '',
    version: '',
  })

  // 1. Trigger AI Re-Review -> mounts continuity + editor annotations
  const rev = await req('POST', `${bp}/chapters/${ch.id}/annotations/review`, {})
  await scheduler.waitGraph(rev.graphId)
  const anns = await req('GET', `${bp}/chapters/${ch.id}/annotations`)
  assert.equal(anns.length, 2)
  const contAnn = anns.find((a: any) => a.source === 'continuity')
  const editAnn = anns.find((a: any) => a.source === 'editor')
  assert.ok(contAnn && editAnn)

  // 2. Author adds overlapping annotation on paragraph 1 (conflicting direction: keep knife in hand, don't put on table!)
  const authorAnn = await req('POST', `${bp}/chapters/${ch.id}/annotations`, {
    quote: '林远把铁剑扔在地上。',
    issue: '改成青钢短刀，但不要搁在案上，要一直握在手里按住刀柄',
  })
  assert.equal(authorAnn.source, 'author')

  // Author accepts both AI annotations, appending authorNote to editor annotation
  await req('PATCH', `${bp}/chapters/${ch.id}/annotations/${contAnn.id}`, { status: 'accepted' })
  await req('PATCH', `${bp}/chapters/${ch.id}/annotations/${editAnn.id}`, {
    status: 'accepted',
    authorNote: '改成低头转茶杯的冷静克制动作',
  })

  // Verify zero auto-rewrite happened before explicit confirm!
  assert.equal(writerLocalPayloads.length, 0, '未点确认前绝不擅自触发改稿')

  // 3. Test span merging & author priority directly + via /revise/plan
  const allNow = await req('GET', `${bp}/chapters/${ch.id}/annotations`)
  const merged = mergeAnnotationSpans(initialDraft, allNow)
  assert.equal(merged.blocks.length, 2, '第1段重叠的两条批注应自动归并为1个局部块，第3段独立成第2块')
  assert.equal(merged.blocks[0].hasAuthorPriority, true)
  assert.match(merged.blocks[0].consolidatedDirective, /作者最高优先指示/)
  assert.match(merged.blocks[1].consolidatedDirective, /作者追注（优先遵循）：改成低头转茶杯/)

  const plan = await req('POST', `${bp}/chapters/${ch.id}/revise/plan`, {})
  assert.equal(plan.recommendedMode, 'local')
  assert.equal(plan.localBlockCount, 2)

  // 4. Author explicitly confirms LOCAL parallel revision
  const execLocal = await req('POST', `${bp}/chapters/${ch.id}/revise/execute`, {
    mode: 'local',
  })
  await scheduler.waitGraph(execLocal.graphId)
  const gLocal = await req('GET', `${bp}/workflows/${execLocal.graphId}`)
  assert.equal(gLocal.status, 'done')
  assert.equal(gLocal.summary.mode, 'local')
  assert.equal(gLocal.summary.blockCount, 2)
  assert.equal(writerLocalPayloads.length, 2, '两处互不重叠块应分别派执笔改写')

  const revisedText = String(gLocal.summary.text)
  assert.ok(revisedText.includes(untouchedMiddle), '未批注的第二段必须一字不动')
  assert.match(revisedText, /握紧青钢短刀/)
  assert.match(revisedText, /茶杯在指腹间转了半圈/)

  // 5. Apply candidate after Diff confirmation -> marks annotations as resolved
  const applied = await req('POST', `${bp}/chapters/${ch.id}/revise/apply`, {
    text: revisedText,
    base: '',
    version: savedDraft.version,
    appliedAnnotationIds: gLocal.summary.appliedAnnotationIds,
  })
  assert.equal(applied.resolvedCount, 3)
  const afterAnns = await req('GET', `${bp}/chapters/${ch.id}/annotations`)
  assert.ok(afterAnns.every((a: any) => a.status === 'resolved'))

  // 6. Test anchor drift reconciliation when author manually edits prose
  const driftAnn = await req('POST', `${bp}/chapters/${ch.id}/annotations`, {
    quote: untouchedMiddle,
    issue: '这里加一点风声',
  })
  const prependedText = '新增开头段落。\n\n' + revisedText
  await req('PUT', `${bp}/chapters/${ch.id}/draft`, {
    text: prependedText,
    base: '',
    version: applied.draft.version,
  })
  const reconciled = await req('GET', `${bp}/chapters/${ch.id}/annotations`)
  const drifted = reconciled.find((a: any) => a.id === driftAnn.id)
  assert.equal(drifted.stale, false)
  assert.equal(prependedText.slice(drifted.startOffset, drifted.endOffset), untouchedMiddle, '正文前插文字后批注偏移应自动漂移对齐')

  // 7. Full-chapter revision mode with mixed accepted + unaccepted open AI annotations
  const rev2 = await req('POST', `${bp}/chapters/${ch.id}/annotations/review`, {})
  await scheduler.waitGraph(rev2.graphId)
  const beforeChapterAnns = await req('GET', `${bp}/chapters/${ch.id}/annotations`)
  const openAiBefore = beforeChapterAnns.filter((a: any) => a.source !== 'author' && a.status === 'open')

  const execChapter = await req('POST', `${bp}/chapters/${ch.id}/revise/execute`, {
    mode: 'chapter',
    annotationIds: [driftAnn.id],
    instruction: '整体拉紧节奏',
  })
  await scheduler.waitGraph(execChapter.graphId)
  const gChapter = await req('GET', `${bp}/workflows/${execChapter.graphId}`)
  assert.equal(gChapter.status, 'done')
  assert.equal(gChapter.summary.mode, 'chapter')
  assert.equal(gChapter.summary.resolution, undefined)
  assert.ok(writerChapterPayload, '整章调整应调用执笔整章重写')
  assert.match(gChapter.summary.text, /整章修订后的第一段/)

  // 8. Apply full-chapter revision with graphId -> updates draft, marks graph applied, resolves applied & clears leftover open AI annotations
  const latestCh = await req('GET', `${bp}/chapters/${ch.id}`)
  const appliedChapter = await req('POST', `${bp}/chapters/${ch.id}/revise/apply`, {
    text: String(gChapter.summary.text),
    base: latestCh.draft.base,
    version: latestCh.draft.version,
    appliedAnnotationIds: gChapter.summary.appliedAnnotationIds,
    graphId: execChapter.graphId,
    mode: 'chapter',
  })
  assert.equal(appliedChapter.resolvedCount, 1)
  assert.equal(appliedChapter.clearedCount, openAiBefore.length)

  const gChapterAfter = await req('GET', `${bp}/workflows/${execChapter.graphId}`)
  assert.equal(gChapterAfter.summary.resolution, 'applied')
  const finalAnns = await req('GET', `${bp}/chapters/${ch.id}/annotations`)
  const activeRemaining = finalAnns.filter((a: any) => a.status === 'open' || a.status === 'accepted')
  assert.equal(activeRemaining.length, 0, '整章调整落盘后不应残留旧的未采纳 AI 批注高亮')

  // 9. Discard endpoint marks a revision graph as discarded
  const execDiscard = await req('POST', `${bp}/chapters/${ch.id}/revise/execute`, {
    mode: 'chapter',
    instruction: '再试一版节奏',
  })
  await scheduler.waitGraph(execDiscard.graphId)
  await req('POST', `${bp}/chapters/${ch.id}/revise/discard`, { graphId: execDiscard.graphId })
  const gDiscarded = await req('GET', `${bp}/workflows/${execDiscard.graphId}`)
  assert.equal(gDiscarded.summary.resolution, 'discarded')

  // 10. Batch accept & unaccept annotations endpoint (one-click accept all)
  const batchCh = await req('POST', `${bp}/chapters`, { title: '第二章 批量采纳', volume: '第一卷' })
  await req('PUT', `${bp}/chapters/${batchCh.id}/draft`, {
    text: initialDraft,
    base: '',
    version: '',
  })
  const revBatch = await req('POST', `${bp}/chapters/${batchCh.id}/annotations/review`, {})
  await scheduler.waitGraph(revBatch.graphId)
  const batchAnns = await req('GET', `${bp}/chapters/${batchCh.id}/annotations`)
  assert.equal(batchAnns.length, 2)
  assert.ok(batchAnns.every((a: any) => a.status === 'open'))

  const acceptedBatch = await req('POST', `${bp}/chapters/${batchCh.id}/annotations/batch`, {
    ids: batchAnns.map((a: any) => a.id),
    status: 'accepted',
  })
  assert.equal(acceptedBatch.ok, true)
  assert.equal(acceptedBatch.updated.length, 2)
  assert.ok(acceptedBatch.updated.every((a: any) => a.status === 'accepted'))

  const reloadedAccepted = await req('GET', `${bp}/chapters/${batchCh.id}/annotations`)
  assert.ok(reloadedAccepted.every((a: any) => a.status === 'accepted'))

  const revertedBatch = await req('POST', `${bp}/chapters/${batchCh.id}/annotations/batch`, {
    ids: batchAnns.map((a: any) => a.id),
    status: 'open',
  })
  assert.equal(revertedBatch.ok, true)
  assert.ok(revertedBatch.updated.every((a: any) => a.status === 'open'))
})
