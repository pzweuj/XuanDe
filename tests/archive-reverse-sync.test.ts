import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../apps/server/app.js'
import { gateway } from './gateway.js'

test('归档反推闭环：非归档状态拦截、已归档章节由策划反推小纲与拆分分镜、重试、陈旧保护与锁定拦截', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-reverse-sync-'))
  const plannerOutlinePayloads: any[] = []
  const plannerStoryboardPayloads: any[] = []
  let failNextOutline = false
  let delayOutlineHook: (() => Promise<void>) | null = null

  const proseV1 =
    '雨夜茶馆檐下水声不断，沈砚将刻有暗纹的青玉佩拍在柜台木面上，目光沉静地盯着掌柜左手小指的旧疤。掌柜手腕微顿，只推过一盏凉茶，低声道旧案卷宗早已封存。'

  const mock = await gateway(async ({ payload, body }) => {
    const task = String(payload?.task ?? '')
    const tool = body.tools.find((t: any) => t.function.name === 'write_task_file')
    const schema = tool.function.parameters.properties.content.anyOf[0]
    // 1. Archivist single-pass archive response
    if (task.includes('将完整结果写入 result.json') || task.includes('按实际正文分场')) {
      assert.equal(schema.properties.facts.items.properties.evidence.type, 'string')
      assert.equal(schema.properties.segments.items.properties.start.type, 'string')
      return { fileContent: {
        segments: [
          {
            id: 's1',
            start: '雨夜茶馆檐下水声不断，沈砚将刻有暗纹的青玉佩拍在柜台木面上',
            time: '开篇',
            pov: '沈砚',
          },
        ],
        facts: [
          {
            scene: 's1',
            kind: 'event',
            subject: '沈砚',
            key: '茶馆亮出青玉佩试探掌柜',
            value: '沈砚以青玉佩试探掌柜，注意到掌柜左手小指旧疤',
            evidence: '沈砚将刻有暗纹的青玉佩拍在柜台木面上，目光沉静地盯着掌柜左手小指的旧疤。',
            topics: ['青玉佩', '旧疤', '试探'],
            certainty: 'explicit',
            audience: 'visible',
            action: 'set',
            windowDays: null,
          },
        ],
        uses: [],
        proposals: [],
      } }
    }

    // 2. Planner reverse-outline response
    if (task.includes('重新概括一份准确、凝练')) {
      plannerOutlinePayloads.push(payload)
      if (delayOutlineHook) {
        const hook = delayOutlineHook
        delayOutlineHook = null
        await hook()
      }
      if (failNextOutline) {
        failNextOutline = false
        throw new Error('模拟策划网关超时')
      }
      return { fileContent: {
        outline:
          '【归档反推小纲】雨夜茶馆内，沈砚取出刻有暗纹的青玉佩试探掌柜，锁定对方左手小指旧疤；掌柜以旧案封存推诿，双方暗中交锋，留下追查封存卷宗的悬念。',
      } }
    }

    // 3. Planner reverse-storyboard response
    if (task.includes('反向拆解出结构清晰的「导演分镜」')) {
      assert.ok(schema.properties.storyboards.items.required.includes('title'))
      plannerStoryboardPayloads.push(payload)
      return { fileContent: {
        chapterIntent: '冷雨夜的静谧压迫感，以物件试探与细微停顿制造无声张力，不提前揭穿掌柜真实身份。',
        storyboards: [
          {
            title: '青玉佩拍案试探',
            detail: '雨夜茶馆中，沈砚将刻有暗纹的青玉佩拍上柜台，凝视掌柜左手小指旧疤。',
            priority: 'must_hit',
            povHint: '沈砚',
            secretNote: '掌柜系十年前灭门案幸存证人',
          },
          {
            title: '凉茶推诿封存旧案',
            detail: '掌柜手腕微顿后推过凉茶，以旧案卷宗早已封存回绝追问。',
            priority: 'optional',
            povHint: '沈砚',
            secretNote: '',
          },
        ],
      } }
    }

    return '{}'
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
  const rawReq = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url: '/api' + url, headers: { cookie }, payload })
  const req = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const res = await rawReq(method, url, payload)
    assert.equal(res.statusCode, 200, `${method} ${url} failed: ${res.body}`)
    return res.json()
  }

  const g = await req('POST', '/settings/gateways', { name: 'G', url: mock.url, protocol: 'chat', maxConcurrency: 4 })
  await req('POST', '/settings/models', { name: 'M', gateway: g.id, model: 'test-model', prompt: '' })
  const b = await req('POST', '/books', { title: '玄德闭环录' })
  const bp = `/books/${b.id}`
  const ch = await req('POST', `${bp}/chapters`, { title: '第一章 雨夜茶馆', volume: '卷一' })
  const cp = `${bp}/chapters/${ch.id}`

  const book = library.get(b.id)
  book.saveOutlineUnchecked(ch.id, '旧版初稿小纲：原本准备在码头打斗。')
  book.saveStoryboard(ch.id, {
    chapterIntent: '旧版想法',
    storyboards: [
      {
        id: 'beat_old01',
        title: '旧分镜',
        detail: '码头伏击',
        priority: 'must_hit',
        povHint: '沈砚',
        secretNote: '掌柜系十年前灭门案幸存证人',
      },
    ],
  })

  // 1. Draft (empty) state must reject with 409
  const draftReject = await rawReq('POST', `${cp}/archive/reverse-sync`, { target: 'outline' })
  assert.equal(draftReject.statusCode, 409, '草稿状态应禁止归档反推')

  // 2. Finalized but pending archive state must reject with 409
  const savedDraft = await req('PUT', `${cp}/draft`, { text: proseV1, base: '', version: '' })
  book.finalize(ch.id, proseV1, '')
  assert.equal(book.chapter(ch.id).archive, 'pending')
  const pendingReject = await rawReq('POST', `${cp}/archive/reverse-sync`, { target: 'storyboard' })
  assert.equal(pendingReject.statusCode, 409, '待归档状态应禁止归档反推')

  // 3. Complete & archive chapter -> archive becomes 'ready'
  const completeRes = await req('POST', `${cp}/complete`, {
    text: proseV1,
    base: savedDraft.base,
    version: savedDraft.version,
  })
  assert.ok(completeRes.graphId, '应启动后台静默归档')
  await scheduler.waitGraph(completeRes.graphId)
  assert.equal(book.chapter(ch.id).archive, 'ready', '归档完成后状态应为 ready')

  // 4. Reverse-summarize outline from archived result
  const outlineJob = await req('POST', `${cp}/archive/reverse-sync`, { target: 'outline' })
  await scheduler.waitGraph(outlineJob.graphId)
  const outlineGraph = await req('GET', `${bp}/workflows/${outlineJob.graphId}`)
  assert.equal(outlineGraph.status, 'done')
  assert.equal(outlineGraph.kind, 'archive_outline')
  assert.equal(outlineGraph.nodes[0].role, 'planner')
  assert.equal(plannerOutlinePayloads.length, 1)
  assert.equal(plannerOutlinePayloads[0].archivedText, proseV1)
  assert.equal(plannerOutlinePayloads[0].archivedScenes.length, 1)
  assert.equal(plannerOutlinePayloads[0].archivedScenes[0].pov, '沈砚')
  assert.equal(plannerOutlinePayloads[0].archivedFacts.length, 1)
  assert.equal(plannerOutlinePayloads[0].previousOutline, '旧版初稿小纲：原本准备在码头打斗。')

  const fetchedOutline = await req('GET', `${cp}/outline`)
  assert.match(fetchedOutline.text, /归档反推小纲/)

  // 5. Reverse-split storyboard from archived result
  const sbJob = await req('POST', `${cp}/archive/reverse-sync`, { target: 'storyboard' })
  await scheduler.waitGraph(sbJob.graphId)
  const sbGraph = await req('GET', `${bp}/workflows/${sbJob.graphId}`)
  assert.equal(sbGraph.status, 'done')
  assert.equal(sbGraph.kind, 'archive_storyboard')
  assert.equal(sbGraph.nodes[0].role, 'planner')
  assert.equal(sbGraph.summary.beatCount, 2)
  assert.equal(sbGraph.summary.mustHitCount, 1)
  assert.equal(plannerStoryboardPayloads.length, 1)
  assert.equal(plannerStoryboardPayloads[0].existingStoryboard.storyboards[0].secretNote, '掌柜系十年前灭门案幸存证人')

  const fetchedSb = await req('GET', `${cp}/storyboard`)
  assert.match(fetchedSb.chapterIntent, /冷雨夜/)
  assert.equal(fetchedSb.storyboards.length, 2)
  assert.equal(fetchedSb.storyboards[0].title, '青玉佩拍案试探')
  assert.equal(fetchedSb.storyboards[0].priority, 'must_hit')
  assert.equal(fetchedSb.storyboards[0].secretNote, '掌柜系十年前灭门案幸存证人')
  assert.equal(fetchedSb.storyboards[1].priority, 'optional')

  // 6. Both outline + storyboard in one parallel workflow ('both')
  const bothJob = await req('POST', `${cp}/archive/reverse-sync`, { target: 'both' })
  await scheduler.waitGraph(bothJob.graphId)
  const bothGraph = await req('GET', `${bp}/workflows/${bothJob.graphId}`)
  assert.equal(bothGraph.status, 'done')
  assert.equal(bothGraph.kind, 'archive_reverse_sync')
  assert.equal(bothGraph.nodes.length, 2)
  assert.ok(bothGraph.nodes.every((n: any) => n.role === 'planner' && n.status === 'done'))

  // 7. Retry a failed archive_outline workflow cleanly
  failNextOutline = true
  const failedJob = await req('POST', `${cp}/archive/reverse-sync`, { target: 'outline' })
  await scheduler.waitGraph(failedJob.graphId)
  const failedGraph = await req('GET', `${bp}/workflows/${failedJob.graphId}`)
  assert.equal(failedGraph.status, 'failed')

  const retried = await req('POST', `${bp}/workflows/${failedJob.graphId}/retry`)
  await scheduler.waitGraph(retried.graphId)
  const retriedGraph = await req('GET', `${bp}/workflows/${retried.graphId}`)
  assert.equal(retriedGraph.status, 'done')
  assert.equal(retriedGraph.kind, 'archive_outline')

  // 8. Locked book returns 423
  await req('PUT', `${bp}/lock`, { locked: true })
  const lockedRes = await rawReq('POST', `${cp}/archive/reverse-sync`, { target: 'outline' })
  assert.equal(lockedRes.statusCode, 423, '锁定作品应拦截写操作')
  await req('PUT', `${bp}/lock`, { locked: false })

  // 9. Mid-flight revision change prevents stale overwrite; stale state rejects new trigger
  book.saveOutlineUnchecked(ch.id, '保护中的当前小纲')
  delayOutlineHook = async () => {
    // Re-finalize chapter with new prose while planner is running -> chapter becomes pending
    book.finalize(ch.id, proseV1 + '\n次日清晨，沈砚再访大理寺。', book.chapter(ch.id).revision)
  }
  const staleFlightJob = await req('POST', `${cp}/archive/reverse-sync`, { target: 'outline' })
  await scheduler.waitGraph(staleFlightJob.graphId)
  const staleFlightGraph = await req('GET', `${bp}/workflows/${staleFlightJob.graphId}`)
  assert.equal(staleFlightGraph.status, 'done')
  assert.equal(staleFlightGraph.summary.skipped, true, '运行期间定稿变化应跳过写入')
  assert.equal(book.chapterOutline(ch.id), '保护中的当前小纲', '不应覆写定稿已变章节的小纲')

  // Stale chapter must also reject new reverse-sync triggers
  book.db.prepare("UPDATE chapters SET archive='stale' WHERE id=?").run(ch.id)
  const staleReject = await rawReq('POST', `${cp}/archive/reverse-sync`, { target: 'outline' })
  assert.equal(staleReject.statusCode, 409, '待重建状态应禁止归档反推')
})
