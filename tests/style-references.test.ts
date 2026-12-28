import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../apps/server/app.js'
import { sanitizeWriterPayload } from '../apps/server/sanitizer.js'
import { gateway } from './gateway.js'

test('跨书写作参考全链路：书级默认继承、章级/单次覆盖、选片段、防串戏脱敏、小纲起草与批注重写', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-style-refs-'))
  const capturedCalls: Array<{
    roleGuess: string
    payload: any
  }> = []

  const mock = await gateway(async ({ payload }) => {
    // 1. Planner compiles SceneSpec[]
    if (payload?.task?.includes('beatIds')) {
      capturedCalls.push({ roleGuess: 'planner', payload })
      return JSON.stringify([
        {
          id: '11111111-1111-4111-8111-111111111111',
          pov: '沈砚',
          time: '当晚',
          goal: '在长街口与接头人擦肩交换纸条',
          characters: ['沈砚'],
          topics: ['纸条'],
          visible: ['雨滴顺着屋檐落下'],
          beatIds: [],
        },
      ])
    }

    // 2. Continuity & Editor reviews
    if (payload?.allowedEdits) {
      const isContinuity = payload?.characterCards !== undefined || payload?.world !== undefined
      capturedCalls.push({ roleGuess: isContinuity ? 'continuity' : 'editor', payload })
      return '[]'
    }

    // 3. Local rewrite writer
    if (payload?.selection) {
      capturedCalls.push({ roleGuess: 'writer_local', payload })
      return '雨丝斜掠过青石板，沈砚袖口轻擦，纸条已落入掌心。'
    }

    // 4. Chapter revision writer
    if (payload?.draft && payload?.reviewIssues) {
      capturedCalls.push({ roleGuess: 'writer_chapter', payload })
      return '雨夜的长街空寂无声。沈砚没有停步，指节在擦肩的刹那顺势合拢，纸条已紧贴掌心。'
    }

    // 5. Scene draft writer
    if (payload?.scene || payload?.scenes) {
      capturedCalls.push({ roleGuess: 'writer_scene', payload })
      return '雨幕低垂，沈砚穿过青石长街，在拐角与灰衣人错身而过，掌心多了一张微潮的纸条。'
    }

    return 'ok'
  })

  t.after(async () => {
    await mock.close()
  })

  const { app, scheduler } = await buildApp(dir, 'test-password')
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'test-password' },
  })
  assert.equal(login.statusCode, 200)
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
  ) => {
    const res = await app.inject({ method, url, payload, headers: { cookie } })
    assert.equal(res.statusCode, 200, `${method} ${url} failed: ${res.body}`)
    return res
  }

  // Setup mock gateway & model (first model auto-binds all roles)
  const gw = (
    await req('POST', '/api/settings/gateways', {
      name: 'mock',
      url: mock.url,
      protocol: 'chat',
      maxConcurrency: 4,
    })
  ).json()
  await req('POST', '/api/settings/models', {
    name: 'm1',
    gateway: gw.id,
    model: 'test-model',
    prompt: '',
  })

  // Create Reference Book A with two chapters (one finalized, one draft-only)
  const refBook = (await req('POST', '/api/books', { title: '参考书·霜刃行' })).json()
  const refCh1 = (
    await req('POST', `/api/books/${refBook.id}/chapters`, { title: '第一章 听雪', volume: '卷一' })
  ).json()
  const refCh1Text =
    '第一段：冷风卷着细雪扑上檐角，刀鞘轻叩青砖，发出短促而干脆的脆响。\n\n' +
    '第二段：对方没有抬头，只把茶盏往前推了半寸，水面微晃却未溢出一滴。\n\n' +
    '第三段：两人谁都没有先开口，街巷尽头传来更鼓，三声过后，他才慢条斯理抽出一张旧笺。'
  const refCh1Detail = (await req('GET', `/api/books/${refBook.id}/chapters/${refCh1.id}`)).json()
  await req('POST', `/api/books/${refBook.id}/chapters/${refCh1.id}/finalize`, {
    text: refCh1Text,
    base: refCh1Detail.draft.base,
    version: refCh1Detail.draft.version,
  })

  const refCh2 = (
    await req('POST', `/api/books/${refBook.id}/chapters`, { title: '第二章 暗潮', volume: '卷一' })
  ).json()
  const refCh2Text = '草稿参考正文：夜色如铁，脚步声贴着墙根一寸寸逼近。'
  const refCh2Detail = (await req('GET', `/api/books/${refBook.id}/chapters/${refCh2.id}`)).json()
  await req('PUT', `/api/books/${refBook.id}/chapters/${refCh2.id}/draft`, {
    text: refCh2Text,
    base: refCh2Detail.draft.base,
    version: refCh2Detail.draft.version,
  })

  // Test lightweight reference-chapters & reference-preview endpoints
  const refCatalog = (await req('GET', `/api/books/${refBook.id}/reference-chapters`)).json()
  assert.equal(refCatalog.chapters.length, 2)
  assert.equal(refCatalog.chapters[0].source, 'revision')
  assert.equal(refCatalog.chapters[1].source, 'draft')

  const refPreview = (
    await req('GET', `/api/books/${refBook.id}/chapters/${refCh1.id}/reference-preview`)
  ).json()
  assert.equal(refPreview.source, 'revision')
  assert.equal(refPreview.text, refCh1Text)

  // Create Target Book B with a secret lore entry and a chapter
  const targetBook = (await req('POST', '/api/books', { title: '当前创作书·青灯录' })).json()
  const targetCh = (
    await req('POST', `/api/books/${targetBook.id}/chapters`, { title: '第一章 雨巷', volume: '卷一' })
  ).json()

  // Save book-level default style reference pointing to Book A Ch1 (with preset focus tag + paragraph excerpt)
  const para2Start = refCh1Text.indexOf('第二段')
  const para2End = para2Start + '第二段：对方没有抬头，只把茶盏往前推了半寸，水面微晃却未溢出一滴。'.length
  const saveDefaultRes = await req('PUT', `/api/books/${targetBook.id}/style-references`, {
    styleReferences: [
      {
        bookId: refBook.id,
        chapterId: refCh1.id,
        bookTitle: '参考书·霜刃行',
        chapterTitle: '第一章 听雪',
        focusTags: ['对白拉扯', '动作节奏'],
        customFocus: '学习短句停顿',
        excerptStart: para2Start,
        excerptEnd: para2End,
      },
    ],
  })
  assert.equal(saveDefaultRes.statusCode, 200)
  assert.equal(saveDefaultRes.json().styleReferences.length, 1)

  // Helper to wait for a workflow graph to finish
  const waitGraph = async (bid: string, gid: string) => {
    await scheduler.waitGraph(gid)
    return (await req('GET', `/api/books/${bid}/workflows/${gid}`)).json()
  }

  // Case 1: Draft generation inherits book-level default style reference automatically (zero per-run config!)
  const gen1 = (
    await req('POST', `/api/books/${targetBook.id}/chapters/${targetCh.id}/draft/generate`, {
      instruction: '写一场雨夜街头接头',
      mode: 'full',
    })
  ).json()
  const g1 = await waitGraph(targetBook.id, gen1.graphId)
  assert.equal(g1.status, 'done')
  assert.equal(g1.summary.styleReferences.length, 1)
  assert.equal(g1.summary.styleReferences[0].bookId, refBook.id)

  const plannerCall = capturedCalls.find((c) => c.roleGuess === 'planner')
  assert.ok(plannerCall?.payload?.styleReferenceHints?.length === 1)
  // Planner should NOT receive full excerpt text, only hints
  assert.equal(plannerCall?.payload?.styleReferences, undefined)

  const writerSceneCall = capturedCalls.find((c) => c.roleGuess === 'writer_scene')
  assert.ok(Array.isArray(writerSceneCall?.payload?.styleReferences))
  assert.equal(writerSceneCall.payload.styleReferences.length, 1)
  assert.match(writerSceneCall.payload.styleReferences[0].excerpt, /^第二段：对方没有抬头/)
  assert.ok(!writerSceneCall.payload.styleReferences[0].excerpt.includes('第一段'))
  assert.match(writerSceneCall.payload.styleReferences[0].focus, /对白交锋/)
  assert.match(writerSceneCall.payload.styleReferences[0].focus, /学习短句停顿/)

  // Continuity reviewer must NEVER receive styleReferences or styleReferenceHints
  const continuityCall = capturedCalls.find((c) => c.roleGuess === 'continuity')
  assert.equal(continuityCall?.payload?.styleReferences, undefined)
  assert.equal(continuityCall?.payload?.styleReferenceHints, undefined)

  // Editor reviewer gets styleReferenceHints (not raw excerpts)
  const editorCall = capturedCalls.find((c) => c.roleGuess === 'editor')
  assert.ok(editorCall?.payload?.styleReferenceHints?.length === 1)
  assert.equal(editorCall?.payload?.styleReferences, undefined)

  // Case 2: Annotation local revision with per-run override pointing to Book A Ch2 (draft fallback)
  const ann = (
    await req('POST', `/api/books/${targetBook.id}/chapters/${targetCh.id}/annotations`, {
      quote: '掌心多了一张微潮的纸条',
      issue: '动作再干脆一点',
    })
  ).json()
  capturedCalls.length = 0
  const revLocal = (
    await req('POST', `/api/books/${targetBook.id}/chapters/${targetCh.id}/revise/execute`, {
      mode: 'local',
      annotationIds: [ann.id],
      styleReferences: [
        {
          bookId: refBook.id,
          chapterId: refCh2.id,
          focusTags: ['环境氛围'],
          customFocus: '',
        },
      ],
    })
  ).json()
  const g2 = await waitGraph(targetBook.id, revLocal.graphId)
  assert.equal(g2.status, 'done')
  const localCall = capturedCalls.find((c) => c.roleGuess === 'writer_local')
  assert.equal(localCall?.payload?.styleReferences?.length, 1)
  assert.equal(localCall.payload.styleReferences[0].excerpt, refCh2Text)
  assert.match(localCall.payload.styleReferences[0].focus, /感官白描/)

  // Case 3: Per-run explicit disable (`styleReferences: []`) suppresses book defaults
  capturedCalls.length = 0
  const revChapter = (
    await req('POST', `/api/books/${targetBook.id}/chapters/${targetCh.id}/revise/execute`, {
      mode: 'chapter',
      annotationIds: [ann.id],
      styleReferences: [],
    })
  ).json()
  const g3 = await waitGraph(targetBook.id, revChapter.graphId)
  assert.equal(g3.status, 'done')
  const chapterCall = capturedCalls.find((c) => c.roleGuess === 'writer_chapter')
  assert.equal(chapterCall?.payload?.styleReferences, undefined)

  // Case 4: Chapter storyboard mode='none' persists and disables inherited book defaults
  const savedSb = (
    await req('PUT', `/api/books/${targetBook.id}/chapters/${targetCh.id}/storyboard`, {
      chapterIntent: '测试关闭参考',
      storyboards: [],
      styleReferencesMode: 'none',
      styleReferences: [],
    })
  ).json()
  assert.equal(savedSb.styleReferencesMode, 'none')
  capturedCalls.length = 0
  const genDisabled = (
    await req('POST', `/api/books/${targetBook.id}/chapters/${targetCh.id}/draft/generate`, {
      instruction: '不带参考再生成一次',
    })
  ).json()
  const g4 = await waitGraph(targetBook.id, genDisabled.graphId)
  assert.equal(g4.status, 'done')
  const sceneNoRef = capturedCalls.find((c) => c.roleGuess === 'writer_scene')
  assert.ok(sceneNoRef?.payload.scenes.length)
  assert.equal(sceneNoRef?.payload?.styleReferences, undefined)
})

test('sanitizeWriterPayload 保留外部参考正文原样，同时仍脱敏 focus 中的剧透语句', () => {
  const res = sanitizeWriterPayload(
    {
      styleReferences: [
        {
          label: '外部写作参考范例 #1',
          focus: '学短句节奏。不要透露他其实是敌国皇子的真实身份。',
          excerpt: '他其实是敌国皇子，但这句话来自另一本书的文风样例，不应被误删。',
        },
      ],
    },
    ['他其实是敌国皇子'],
  )
  const items = res.value.styleReferences as Array<{ label: string; focus: string; excerpt: string }>
  assert.equal(items.length, 1)
  assert.ok(!items[0].focus.includes('敌国皇子'))
  assert.ok(items[0].focus.includes('学短句节奏'))
  assert.equal(items[0].excerpt, '他其实是敌国皇子，但这句话来自另一本书的文风样例，不应被误删。')
})
