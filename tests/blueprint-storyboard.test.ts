import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../apps/server/app.js'
import { gateway } from './gateway.js'

test('V2 立项蓝图与导演分镜：3卷30章生成、分批接力小纲、局部重排保护已有小纲、分镜与分场双层解耦', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xuande-blueprint-'))
  const batchRelayInputs: any[] = []
  const mock = await gateway(({ payload, body }) => {
    if (payload?.masterOutline && payload?.volumeCount) {
      const tool = body.tools.find((t: any) => t.function.name === 'write_task_file')
      const schema = tool.function.parameters.properties.content.anyOf[0]
      assert.ok(schema.properties.characters.items.required.includes('name'))
      // Chief blueprint breakdown: 3 volumes x 10 chapters = 30 chapters
      const volumes = [1, 2, 3].map((v) => ({
        name: `第${v}卷 卷名${v}`,
        summary: `第${v}卷核心卷纲`,
        startAnchor: `第${v}卷起始锚点`,
        endAnchor: `第${v}卷收束锚点`,
        chapters: Array.from({ length: 10 }, (_, idx) => {
          const num = (v - 1) * 10 + idx + 1
          return { title: `第${num}章 章节${num}`, brief: `第${num}章核心事件` }
        }),
      }))
      return { fileContent: {
        volumes,
        characters: [
          { name: '沈砚', role: 'protagonist', identity: '大理寺少卿', appearance: '眉目清冷' },
        ],
        lore: [
          { title: '青玉佩', category: 'item', summary: '刻有前朝暗纹的信物', visibility: 'public' },
        ],
      } }
    }
    if (Array.isArray(payload?.targetChapters)) {
      batchRelayInputs.push(payload)
      return { fileContent: {
        chapters: payload.targetChapters.map((c: any) => ({
          chapterId: c.chapterId,
          title: c.title,
          outline: `【AI生成小纲】${c.title}：承接前文，推进核心冲突并留下章末悬念。`,
        })),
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
  const req = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url: '/api' + url, headers: { cookie }, payload })
    assert.equal(res.statusCode, 200, `${method} ${url} failed: ${res.body}`)
    return res.json()
  }

  const g = await req('POST', '/settings/gateways', { name: 'G', url: mock.url, protocol: 'chat', maxConcurrency: 3 })
  await req('POST', '/settings/models', { name: 'M', gateway: g.id, model: 'test-model', prompt: '' })
  const b = await req('POST', '/books', { title: '长夜录' })
  const bp = `/books/${b.id}`

  // 1. Generate 3-volume 30-chapter blueprint with batchSize=5 (so each 10-chapter volume relays in 2 batches!)
  const { graphId } = await req('POST', `${bp}/blueprint/generate`, {
    masterOutline: '大理寺少卿沈砚凭借青玉佩追查三卷连环旧案，揭开朝堂惊天秘辛。',
    volumeCount: 3,
    chapterCount: 30,
    genre: '古风悬疑',
    chapterTargetWords: 3200,
    batchSize: 5,
    generateOutlines: true,
  })
  await scheduler.waitGraph(graphId)
  const graph = await req('GET', `${bp}/workflows/${graphId}`)
  assert.equal(graph.status, 'done')

  const book = library.get(b.id)
  assert.equal(book.volumes().length, 3, '应生成 3 卷')
  assert.equal(book.chapters().length, 30, '应生成 30 章')
  // Verify initial character & lore extracted from masterOutline
  assert.ok(book.characters().some((c) => c.name === '沈砚'))
  assert.ok(book.lore().some((l) => l.title === '青玉佩'))

  // Verify every chapter has a generated outline and intra-volume batch relay passed previousBatchEnding!
  for (const ch of book.chapters()) {
    assert.match(book.chapterOutline(ch.id), /AI生成小纲/)
  }
  const secondBatches = batchRelayInputs.filter((p) => p.batchRange?.from === 6)
  assert.equal(secondBatches.length, 3, '3卷每卷第2批(6-10章)应接力执行')
  for (const sb of secondBatches) {
    assert.ok(Array.isArray(sb.previousBatchEnding) && sb.previousBatchEnding.length > 0, '第二批必须承接第一批结尾小纲')
  }

  // 2. Local reflow protects already-drafted chapters and existing author-edited outlines!
  const chapters = book.chapters()
  const ch1 = chapters[0]
  const ch2 = chapters[1]
  const ch3 = chapters[2]
  book.saveOutlineUnchecked(ch1.id, '作者亲手写的第1章小纲，绝不可覆盖。')
  book.saveDraft(ch2.id, '第2章已经开始起草的正文内容。', '', '')
  book.saveOutlineUnchecked(ch3.id, '') // Empty outline -> should be filled!

  const reflow = await req('POST', `${bp}/blueprint/outlines`, {
    chapterIds: [ch1.id, ch2.id, ch3.id],
    instruction: '把第3章节奏拉紧',
    overwriteExisting: false,
  })
  await scheduler.waitGraph(reflow.graphId)
  assert.equal(book.chapterOutline(ch1.id), '作者亲手写的第1章小纲，绝不可覆盖。', '不应覆盖作者已有小纲')
  assert.match(book.chapterOutline(ch2.id), /AI生成小纲/, '已起草章节小纲不应被覆写')
  assert.match(book.chapterOutline(ch3.id), /AI生成小纲/, '空白章节小纲应被补齐')

  // 3. Storyboard (author director layer) decoupled from machine SceneSpec
  const savedSb = await req('PUT', `${bp}/chapters/${ch1.id}/storyboard`, {
    chapterIntent: '压抑的雨夜氛围，突出沈砚试探掌柜的张力，严禁提前点破真相。',
    storyboards: [
      {
        title: '茶馆试探',
        detail: '沈砚把青玉佩拍在柜台，盯着掌柜左手小指的旧疤。',
        priority: 'must_hit',
        povHint: '沈砚',
        secretNote: '掌柜其实是十年前灭门案的唯一幸存证人',
      },
      {
        title: '雨声停顿',
        detail: '檐下雨滴落在青石板上，短暂安静。',
        priority: 'optional',
      },
    ],
  })
  assert.equal(savedSb.storyboards.length, 2)
  assert.equal(savedSb.storyboards[0].priority, 'must_hit')
  assert.equal(book.chapter(ch1.id).scenes, '[]', '保存导演分镜不应污染底层机器分场字段')

  const fetchedSb = await req('GET', `${bp}/chapters/${ch1.id}/storyboard`)
  assert.equal(fetchedSb.chapterIntent, savedSb.chapterIntent)
  assert.equal(fetchedSb.storyboards[0].secretNote, '掌柜其实是十年前灭门案的唯一幸存证人')
})
