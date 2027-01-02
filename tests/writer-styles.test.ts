import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../apps/server/app.js'
import { instructions, promptVersion, resolveWriterRolePrompt } from '../apps/server/role-prompts.js'
import { systemText } from '../apps/server/runtime-pi.js'
import { roles } from '../apps/server/settings.js'
import { BUILTIN_WRITER_PRESETS } from '../apps/server/writer-presets.js'
import { exportMigrationToFile, importMigrationZip } from '../apps/server/migration.js'
import { gateway } from './gateway.js'

test('基础写手规则强化多轮对白且内置 11 套题材风格预设', () => {
  assert.equal(promptVersion, '7')
  assert.match(instructions.writer, /九、/)
  assert.match(instructions.writer, /十一、严禁高频 AI 腔/)
  assert.match(instructions.writer, /直接对白/)
  assert.match(instructions.writer, /多轮/)
  assert.match(instructions.writer, /严禁用“两人商议了一番”/)
  assert.match(resolveWriterRolePrompt(undefined, 'scene'), /直接对白/)
  assert.match(resolveWriterRolePrompt(undefined, 'draft'), /多轮来回交锋/)

  assert.equal(BUILTIN_WRITER_PRESETS.length, 11)
  const expectedIds = [
    'builtin:xianxia',
    'builtin:western-fantasy',
    'builtin:xuanhuan',
    'builtin:historical',
    'builtin:wuxia',
    'builtin:urban',
    'builtin:scifi',
    'builtin:mystery',
    'builtin:romance',
    'builtin:light-novel',
    'builtin:sensual',
  ]
  assert.deepEqual(
    BUILTIN_WRITER_PRESETS.map((p) => p.id),
    expectedIds,
  )
  for (const preset of BUILTIN_WRITER_PRESETS) {
    assert.ok(preset.name.trim().length > 0)
    assert.ok(preset.prompt.trim().length > 0 && preset.prompt.length <= 400, preset.id)
    assert.match(preset.prompt, /对白|对话/, `${preset.id} 应包含对白强化要求`)
  }
})

test('systemText 严格仅对 writer 注入 writer-style.md，其余角色物理隔离', () => {
  const sample = { name: '修真仙侠', prompt: '半雅半白，真元消耗，多轮机锋对白。' }
  const writerSys = systemText('writer', { prompt: '' }, '冷峻克制', '执笔指令', undefined, sample)
  assert.match(writerSys, /## writer-style\.md \(执笔风格预设：修真仙侠\)/)
  assert.match(writerSys, /半雅半白，真元消耗/)
  assert.ok(writerSys.indexOf('## AGENTS.md (role: writer)') < writerSys.indexOf('## writer-style.md'))
  assert.ok(writerSys.indexOf('## writer-style.md') < writerSys.indexOf('## style.md (本书文风)'))

  // Empty preset produces identical output without writer-style.md
  const plainWriter = systemText('writer', { prompt: '' }, '冷峻克制', '执笔指令', undefined, null)
  assert.doesNotMatch(plainWriter, /writer-style\.md/)

  // Strict writer-only guard for all other 6 roles
  for (const role of roles) {
    if (role === 'writer') continue
    const sys = systemText(role, { prompt: '' }, '冷峻克制', '角色指令', undefined, sample)
    assert.doesNotMatch(sys, /writer-style\.md/, `${role} 不应接收 writer-style.md`)
    assert.doesNotMatch(sys, /半雅半白，真元消耗/, `${role} 不应接收风格预设内容`)
  }
})

test('执笔风格预设库全链路：CRUD、内置改写与恢复、按书切换、锁定拦截、预览、运行注入、MCP 与迁移往返', async (t) => {
  const srcDir = mkdtempSync(join(tmpdir(), 'xuande-ws-src-'))
  const dstDir = mkdtempSync(join(tmpdir(), 'xuande-ws-dst-'))
  const seenCalls: Array<{ role: string; system: string }> = []

  const mock = await gateway(async ({ body, payload }) => {
    const sys = JSON.stringify(body?.messages?.filter((m: any) => m.role === 'system') ?? body?.instructions ?? '')
    let role = 'other'
    if (payload?.task?.includes('beatIds')) role = 'planner'
    else if (payload?.allowedEdits) {
      role = payload?.characterCards !== undefined || payload?.world !== undefined ? 'continuity' : 'editor'
    } else if (payload?.scene || payload?.scenes) role = 'writer'
    seenCalls.push({ role, system: sys })

    if (role === 'planner') {
      return JSON.stringify([
        {
          id: '11111111-1111-4111-8111-111111111111',
          pov: '林默',
          time: '深夜',
          goal: '两人在山门石阶前试探交锋并交换情报',
          characters: ['林默', '顾言'],
          topics: ['密信'],
          visible: ['檐下灯笼被风吹偏'],
          beatIds: [],
        },
      ])
    }
    if (role === 'continuity' || role === 'editor') return '[]'
    if (role === 'writer') {
      return '“你来晚了半刻。”林默抬头。\n“山门封了两道阵。”顾言答道。'
    }
    return 'ok'
  })

  t.after(async () => {
    await mock.close()
  })

  const src = await buildApp(srcDir, 'test-password')
  t.after(async () => {
    await src.app.close()
    rmSync(srcDir, { recursive: true, force: true })
    rmSync(dstDir, { recursive: true, force: true })
  })

  const login = await src.app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'test-password' },
  })
  assert.equal(login.statusCode, 200)
  const cookie = login.headers['set-cookie']!.toString().split(';')[0]
  const req = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, expected = 200) => {
    const res = await src.app.inject({ method, url, payload, headers: { cookie } })
    assert.equal(res.statusCode, expected, `${method} ${url} expected ${expected}, got ${res.statusCode}: ${res.body}`)
    return res
  }

  // Initial settings expose 11 built-ins and empty global default
  const initialSettings = (await req('GET', '/api/settings')).json()
  assert.equal(initialSettings.writerStyles.presets.length, 11)
  assert.equal(initialSettings.writerStyles.defaultId, '')

  // Setup mock gateway & model
  const gw = (await req('POST', '/api/settings/gateways', { name: 'mock', url: mock.url, protocol: 'chat' })).json()
  await req('POST', '/api/settings/models', { name: 'm1', gateway: gw.id, model: 'test-model', prompt: '' })

  // Customize a built-in preset & verify customized flag, then reset back
  const editedBuiltin = (
    await req('POST', '/api/settings/writer-styles', {
      id: 'builtin:xianxia',
      name: '修真仙侠',
      category: '仙侠',
      description: '定制凡人修真',
      prompt: '定制标记XIANXIA_CUSTOM：斗法重损耗，对白多轮试探。',
    })
  ).json()
  assert.equal(editedBuiltin.preset.builtin, true)
  assert.equal(editedBuiltin.preset.customized, true)

  // Create custom preset & set it as global default
  const created = (
    await req('POST', '/api/settings/writer-styles', {
      name: '赛博怪谈',
      category: '科幻悬疑',
      description: '冷峻科技与民俗反差',
      prompt: '自定义标记CYBER_DEFAULT：霓虹与香火并置，大量短促对白交锋。',
    })
  ).json()
  const customId = created.preset.id
  assert.equal(created.preset.builtin, false)

  const setDef = (await req('PUT', '/api/settings/writer-styles/default', { presetId: customId })).json()
  assert.equal(setDef.defaultId, customId)

  // Create 4 books: A=xianxia, B=western-fantasy, C='' (inherits global default), D='none' (suppresses default)
  const bookA = (await req('POST', '/api/books', { title: '仙途录' })).json()
  const bookB = (await req('POST', '/api/books', { title: '霜冕纪' })).json()
  const bookC = (await req('POST', '/api/books', { title: '默认书' })).json()
  const bookD = (await req('POST', '/api/books', { title: '无预设书' })).json()

  await req('PUT', `/api/books/${bookA.id}/writer-style`, { writerStylePreset: 'builtin:xianxia' })
  await req('PUT', `/api/books/${bookB.id}`, { writerStylePreset: 'builtin:western-fantasy' })
  await req('PUT', `/api/books/${bookD.id}/writer-style`, { writerStylePreset: 'none' })

  // Invalid preset rejected with 400
  await req('PUT', `/api/books/${bookA.id}/writer-style`, { writerStylePreset: 'nonexistent-preset-id' }, 400)
  await req('PUT', `/api/books/${bookA.id}`, { writerStylePreset: 'bad/id!' }, 400)

  // Locked book rejected with 423
  await req('PUT', `/api/books/${bookB.id}/lock`, { locked: true })
  await req('PUT', `/api/books/${bookB.id}/writer-style`, { writerStylePreset: 'builtin:wuxia' }, 423)
  await req('PUT', `/api/books/${bookB.id}/lock`, { locked: false })

  // Preview endpoint respects per-book selection, global default, 'none', and writer-only isolation
  const prevA = (await req('POST', '/api/settings/system/preview', { role: 'writer', bookId: bookA.id })).json()
  assert.equal(prevA.writerStylePreset.id, 'builtin:xianxia')
  assert.match(prevA.systemPrompt, /XIANXIA_CUSTOM/)

  const prevC = (await req('POST', '/api/settings/system/preview', { role: 'writer', bookId: bookC.id })).json()
  assert.equal(prevC.writerStylePreset.id, customId)
  assert.match(prevC.systemPrompt, /CYBER_DEFAULT/)

  const prevD = (await req('POST', '/api/settings/system/preview', { role: 'writer', bookId: bookD.id })).json()
  assert.equal(prevD.writerStylePreset, null)
  assert.doesNotMatch(prevD.systemPrompt, /writer-style\.md/)

  const prevEditor = (await req('POST', '/api/settings/system/preview', { role: 'editor', bookId: bookA.id })).json()
  assert.equal(prevEditor.writerStylePreset, null)
  assert.doesNotMatch(prevEditor.systemPrompt, /XIANXIA_CUSTOM|writer-style\.md/)

  const prevOverride = (
    await req('POST', '/api/settings/system/preview', {
      role: 'writer',
      bookId: bookA.id,
      writerStylePreset: 'builtin:mystery',
    })
  ).json()
  assert.equal(prevOverride.writerStylePreset.id, 'builtin:mystery')
  assert.match(prevOverride.systemPrompt, /感官与物证/)

  // Run real workflow on Book A: writer receives XIANXIA_CUSTOM, planner/continuity/editor NEVER do
  const chA = (await req('POST', `/api/books/${bookA.id}/chapters`, { title: '第一章 试探', volume: '卷一' })).json()
  seenCalls.length = 0
  const gen = (
    await req('POST', `/api/books/${bookA.id}/chapters/${chA.id}/draft/generate`, {
      instruction: '写山门夜谈',
      mode: 'full',
    })
  ).json()
  await src.scheduler.waitGraph(gen.graphId)
  const writerCall = seenCalls.find((c) => c.role === 'writer')
  const plannerCall = seenCalls.find((c) => c.role === 'planner')
  assert.ok(writerCall && writerCall.system.includes('XIANXIA_CUSTOM'), 'writer 应注入本书执笔风格预设')
  assert.ok(plannerCall && !plannerCall.system.includes('XIANXIA_CUSTOM'), 'planner 不得收到执笔风格预设')
  for (const c of seenCalls.filter((x) => x.role === 'continuity' || x.role === 'editor')) {
    assert.ok(!c.system.includes('XIANXIA_CUSTOM'), `${c.role} 不得收到执笔风格预设`)
  }

  // Context endpoint includes writer-style.md for Book A
  const dA = (await req('GET', `/api/books/${bookA.id}/chapters/${chA.id}`)).json()
  const ctxRes = (await req('GET', `/api/books/${bookA.id}/chapters/${chA.id}/context/${dA.scenes[0].id}`)).json()
  assert.match(ctxRes.instructions, /XIANXIA_CUSTOM/)

  // MCP get_role_brief & update_book
  const mcpKey = (await req('POST', '/api/mcp/keys', { name: 'ws-test' })).json().key
  const mcpCall = async (toolName: string, args: Record<string, unknown>) => {
    const res = await src.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${mcpKey}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } },
    })
    assert.equal(res.statusCode, 200)
    const parsed = res.json()
    assert.ok(!parsed.result?.isError, `MCP ${toolName} failed: ${res.body}`)
    return JSON.parse(parsed.result.content[0].text)
  }
  const chB = (await req('POST', `/api/books/${bookB.id}/chapters`, { title: '第一章 铁誓', volume: '卷一' })).json()
  const writerBrief = await mcpCall('get_role_brief', { role: 'writer', bookId: bookB.id, chapterId: chB.id })
  assert.equal(writerBrief.writerStylePreset.id, 'builtin:western-fantasy')
  assert.match(writerBrief.systemPrompt, /writer-style\.md \(执笔风格预设：西幻史诗\)/)
  const editorBrief = await mcpCall('get_role_brief', { role: 'editor', bookId: bookB.id, chapterId: chB.id })
  assert.equal(editorBrief.writerStylePreset, undefined)
  assert.doesNotMatch(editorBrief.systemPrompt, /writer-style\.md/)
  const plannerBrief = await mcpCall('get_role_brief', { role: 'planner', bookId: bookB.id })
  assert.equal(plannerBrief.writerStylePreset, undefined)
  assert.doesNotMatch(plannerBrief.systemPrompt, /writer-style\.md/)

  const updBook = await mcpCall('update_book', { bookId: bookB.id, writerStylePreset: 'builtin:wuxia' })
  assert.equal(updBook.meta.writerStylePreset, 'builtin:wuxia')

  // Migration export/import round-trip preserves presets, built-in override, global default, and book selection
  const exported = exportMigrationToFile(srcDir, src.library, src.settings, {
    includeAgentSettings: true,
    includeGateways: false,
    includeSecrets: false,
  })
  const dst = await buildApp(dstDir, 'test-password')
  try {
    const zipBuffer = readFileSync(exported.zipPath)
    const imported = importMigrationZip(dstDir, dst.library, dst.settings, zipBuffer, {
      conflict: 'overwrite',
      importAgentSettings: true,
      importGateways: false,
    })
    assert.equal(imported.agentSettingsImported, true)
    assert.equal(dst.settings.defaultWriterStylePresetId(), customId)
    const dstPresets = dst.settings.listWriterStylePresets()
    const dstXianxia = dstPresets.find((p) => p.id === 'builtin:xianxia')
    assert.equal(dstXianxia?.customized, true)
    assert.match(dstXianxia?.prompt ?? '', /XIANXIA_CUSTOM/)
    const dstBookA = dst.library.get(imported.importedBooks.find((b) => b.title === '仙途录')!.id)
    assert.equal(dstBookA.bookMeta().writerStylePreset, 'builtin:xianxia')
  } finally {
    exported.cleanup()
    await dst.app.close()
  }

  // Reset customized built-in via DELETE -> restored, not removed
  const resetRes = (await req('DELETE', '/api/settings/writer-styles/builtin:xianxia')).json()
  assert.equal(resetRes.resetBuiltin, true)
  assert.equal(resetRes.presets.find((p: any) => p.id === 'builtin:xianxia').customized, false)

  // Delete custom preset that is global default -> clears defaultId cleanly
  const delCustom = (await req('DELETE', `/api/settings/writer-styles/${customId}`)).json()
  assert.equal(delCustom.deleted, true)
  assert.equal(delCustom.defaultId, '')
  assert.equal(delCustom.presets.length, 11)
})
