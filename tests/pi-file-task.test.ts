import { z } from 'zod'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runFileTask } from '../apps/server/pi-file-task.js'
import { EXTERNAL_HUB, type ModelConfig } from '../apps/server/settings.js'
import type { ExternalModelRequest, ExternalModelResult } from '../apps/server/external-models.js'

function model(execute: (request: ExternalModelRequest) => ExternalModelResult) {
  return {
    requestFrom: 'mcp', model: 'mock', [EXTERNAL_HUB]: { execute },
  } as unknown as ModelConfig
}
const read = (file = 'input.json') => ({ name: 'read_task_file', arguments: { file } })
const write = (content: unknown) => ({ name: 'write_task_file', arguments: { content } })
const signal = () => AbortSignal.timeout(5000)

test('文件任务拒绝纯文本、未读先写和无效文件，即使对话中有合法 JSON', async () => {
  for (const steps of [[], [write('[]')], [read()], [read(), write('说明：[]')], [read(), write('{}')]]) {
    const config = model(() => ({ text: '[]', toolCalls: steps.splice(0, 1) }))
    await assert.rejects(runFileTask(config, 'role', '{}', signal(), {
      validate: text => {
        if (!Array.isArray(JSON.parse(text))) throw new Error('invalid')
        return true
      },
    }), /文件任务失败/)
  }
})

test('文件任务只消费工具写入的结果，材料、查书证据、思考和结果均不进入监控', async () => {
  const input = JSON.stringify({ text: '输入标记'.repeat(3000) })
  const events: unknown[] = []
  let step = 0
  const config = model(req => {
    req.onDelta?.('对话标记')
    req.onThinkingDelta?.('推理标记')
    const last = req.messages.at(-1)!.content
    assert.doesNotMatch(req.prompt, /对话标记/)
    switch (step++) {
      case 0:
        assert.doesNotMatch(req.system + req.prompt, /输入标记/)
        return { text: '', toolCalls: [read('../input.json')] }
      case 1:
        assert.match(last, /未找到/)
        return { text: '', toolCalls: [read()] }
      case 2:
        assert.equal(last, input)
        return { text: '对话标记', toolCalls: [{ name: 'search_book', arguments: {} }] }
      case 3:
        assert.doesNotMatch(last, /证据标记/)
        assert.match(last, /evidence-1.json/)
        return { text: '', toolCalls: [read('evidence-1.json')] }
      case 4:
        assert.match(last, /证据标记/)
        return { text: '', toolCalls: [write('oops')] }
      default:
        assert.match(last, /语法错误/)
        return { text: '[]', toolCalls: [write('["结果标记"]')] }
    }
  })
  const result = await runFileTask(config, 'role', input, signal(), {
    delta: d => events.push(d), onActivity: e => events.push(e), onToolEvent: e => events.push(e),
    tools: [{
      name: 'search_book', label: '查书', description: '', parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [], details: { text: '证据标记' } }),
    }],
    validate: JSON.parse,
  })
  assert.deepEqual(result.data, ['结果标记'])
  assert.equal(result.text, '["结果标记"]')
  assert.equal(result.toolTrace.at(-2)?.isError, true)
  assert.doesNotMatch(JSON.stringify([events, result.toolTrace]), /标记/)
})

test('复审补写仅提醒一次，拒绝纯文本、歧义包装和缺少字段的批注', async () => {
  for (const content of [undefined, '{"issues":[],"error":"failed"}', '{"items":[{}]}']) {
    let calls = 0
    const config = model(() => {
      calls++
      if (calls === 1) return { text: '', toolCalls: [read()] }
      if (calls === 2 && content) return { text: '', toolCalls: [write(content)] }
      return { text: '[]', toolCalls: [] }
    })
    await assert.rejects(runFileTask(config, 'review', '{}', signal(), {
      review: true,
      resultSchema: z.array(z.object({ quote: z.string() })),
      validate: text => {
        const items = JSON.parse(text)
        if (!Array.isArray(items) || items.some(item => !item.quote)) throw new Error('invalid')
        return items
      },
    }), content ? /业务校验/ : /未写入结果文件/)
    assert.equal(calls, content ? 4 : 3)
  }
})

test('结构化文件校验外部工具参数，允许修正后交付并兼容旧 JSON 字符串', async () => {
  const resultSchema = z.object({ chapters: z.array(z.object({ outline: z.string() })) })
  const plan = { chapters: [{ outline: '雨夜查案' }] }
  for (const content of [plan, JSON.stringify(plan)]) {
    const steps = [read(), write({ chapters: [{}] }), write(content)]
    const config = model(req => {
      if (steps.length === 1) assert.match(req.messages.at(-1)!.content, /chapters.0.outline/)
      return { text: '', toolCalls: steps.splice(0, 1) }
    })
    const result = await runFileTask(config, 'planner', '{}', signal(), {
      resultSchema,
      validate: JSON.parse,
    })
    assert.deepEqual(result.data, plan)
    assert.equal(result.toolTrace[1].isError, true)
  }
})
