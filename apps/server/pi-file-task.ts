import { z } from 'zod'
import { filePrompt } from './system-prompt.js'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelConfig } from './settings.js'
import { runAgent, type AgentTool, type RunAgentOptions } from './runtime-pi.js'

const reply = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} })

class FileDeliveryError extends Error {}

// Only read-only review calls are safe to replay. Keep both attempts in the gateway pool.
export async function deliverReview<T>(
  signal: AbortSignal,
  task: string,
  invoke: (instruction: string) => Promise<T>,
): Promise<T> {
  const instruction = task + '\n必须调用 write_task_file，直接将批注数组传给 content，禁止包在对象中。无问题也必须调用，参数为 {"content":[]}。'
  try {
    return await invoke(instruction)
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof FileDeliveryError)) throw error
    return invoke(instruction + '\n上次交付失败：' + error.message + ' 请重新审读并用工具写入完整文件。')
  }
}

// Each invocation owns a private directory. No model-supplied path reaches the filesystem.
export async function runFileTask<T = string>(
  config: ModelConfig, system: string, input: string, signal: AbortSignal,
  options: RunAgentOptions<T> & { readPlan?: () => string | null; resultSchema?: z.ZodType; review?: boolean } = {},
) {
  signal.throwIfAborted()
  const root = mkdtempSync(join(tmpdir(), 'xuande-pi-'))
  try {
    const source = join(root, 'input.json')
    const target = options.validate ? 'result.json' : 'result.md'
    const output = join(root, target)
    writeFileSync(source, input, 'utf8')
    const inputs = new Map([['input.json', source]])
    let read = false
    let accepted: { data: T } | undefined
    const { review, resultSchema } = options
    const stringSchema = { type: 'string' }
    let contentSchema: Record<string, unknown> = stringSchema
    if (resultSchema) {
      const schema = z.toJSONSchema(resultSchema, {
        io: 'input',
        // Server-generated IDs, defaults, and verbose length facets bloat tool schemas without helping output quality.
        override: ({ jsonSchema }) => {
          delete jsonSchema.default
          delete jsonSchema.maxLength
          delete jsonSchema.maxItems
        },
      })
      delete schema.$schema
      contentSchema = { anyOf: [schema, stringSchema] }
    }
    let failure = '未写入结果文件'
    const reminder = () => (read ? failure : '请先调用 read_task_file 读取 input.json') +
      (review ? '。请调用 write_task_file，content 直接传批注数组，无问题也须提交空数组 []。'
        : '。请调用 write_task_file，按工具定义将完整 JSON 结果传给 content。')
    function commit(content: string, structured = false) {
      if (accepted) return reply('已完成')
      if (!read) return reply('请先读取 input.json')
      if (typeof content !== 'string' || !content.trim()) {
        failure = '写入参数 content 为空或类型错误'
        return reply(failure)
      }
      writeFileSync(output, content, 'utf8')
      const file = readFileSync(output, 'utf8')
      try {
        if (options.validate) {
          const parsed = JSON.parse(file)
          // External agents can invoke tools without client-side argument validation.
          if (structured) resultSchema?.parse(parsed)
        }
        accepted = { data: options.validate ? options.validate(file) : file as T }
        return reply('文件校验成功')
      } catch (err) {
        const issues = (err as { issues?: { path: (string | number)[], code: string }[] })?.issues
        const fields = issues?.slice(0, 5).map(i => i.path.join('.') + ' ' + i.code).join(', ')
        failure = target + (err instanceof SyntaxError ? ' JSON 语法错误' : ' 未通过业务校验') + (fields ? ' ' + fields : '')
        if (review && issues?.some(i => !i.path.length && i.code === 'invalid_type')) {
          failure = 'result.json 根节点应为批注数组，每项需有 quote、issue、suggestion 字符串'
        }
        return reply(failure + '，请修复并重新写入完整文件。')
      }
    }
    const tools: AgentTool<any>[] = [{
      name: 'read_task_file', label: '读取任务文件',
      description: '读取 input.json 或查书工具返回的证据文件。默认全文，长文件可按字符 offset 和 limit 分段读取。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '默认为 input.json' },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      },
      execute: async (_, { file = 'input.json', offset = 0, limit }) => {
        const path = inputs.get(file)
        if (!path) return reply('未找到任务文件')
        const content = readFileSync(path, 'utf8').slice(offset, limit == null ? undefined : offset + limit)
        if (content && path === source) read = true
        return reply(content)
      },
    }, {
      name: 'write_task_file', label: '写入结果文件',
      description: review ? '将批注数组写入 result.json，无问题也必须写入 []。' :
        resultSchema ? '按工具定义将完整 JSON 对象或数组直接传给 content，写入 result.json。' :
        '将完整文件内容作为字符串写入 ' + target + '，成功即结束任务。',
      parameters: { type: 'object', properties: { content: contentSchema }, required: ['content'], additionalProperties: false },
      execute: async (_, { content }) => {
        if (!review) {
          if (resultSchema && content && typeof content === 'object') {
            return commit(JSON.stringify(content), true)
          }
          return commit(content)
        }
        let value = content
        if (typeof value === 'string') {
          try {
            value = JSON.parse(value)
          } catch {
            return commit(content)
          }
        }
        // Accept only unambiguous legacy envelopes. Validate every item as usual.
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const keys = Object.keys(value)
          if (keys.length === 1 && ['issues', 'items', 'annotations', 'reports'].includes(keys[0])) {
            value = value[keys[0]]
          } else if ('quote' in value && 'issue' in value && 'suggestion' in value) {
            value = [value]
          }
        }
        return commit(Array.isArray(value) ? JSON.stringify(value) : content)
      },
    }]
    for (const tool of options.tools ?? []) {
      tools.push({
        ...tool,
        execute: async (...args) => {
          const result = await tool.execute(...args)
          if (tool.name === 'read_inbox_file') return result
          if (tool.name === 'run_python') {
            const status = result.details as { exitCode?: number, timedOut?: boolean }
            const plan = status.exitCode === 0 && !status.timedOut ? options.readPlan?.() : null
            return plan == null ? result : commit(plan)
          }
          const file = 'evidence-' + inputs.size + '.json'
          const path = join(root, file)
          const evidence = JSON.stringify(result.details ?? result.content)
          writeFileSync(path, evidence, 'utf8')
          inputs.set(file, path)
          return reply(file + '（' + evidence.length + ' 字符），请调用 read_task_file 读取。')
        },
      })
    }
    const prompt = filePrompt(system, !!options.validate, !!options.readPlan)
    const res = await runAgent(config, prompt, '请读取 input.json 并完成文件任务。', signal, {
      ...options, fileTask: true, tools, historyMessages: undefined, delta: undefined,
      validate: undefined, maxTurns: (options.maxTurns ?? 6) + 4,
      needsInputRead: () => !read,
      // Replay only self-contained tasks. Extra tools may have side effects.
      retryMalformedFileCall: resultSchema && !review && !options.tools?.length ? () => {
        read = false
        const writer = tools.find(tool => tool.name === 'write_task_file')!
        writer.description = '将完整 JSON 结果序列化为字符串传给 content，写入 result.json。'
        writer.parameters = { ...writer.parameters, properties: { content: stringSchema } }
      } : undefined,
      fileReminder: resultSchema ? reminder : undefined,
      shouldStopAfterTools: () => !!accepted,
      allowEmptyWithTools: true, allowRetryWithTools: true,
      onActivity: e => options.onActivity?.({
        ...e, thinkingPreview: undefined,
        log: e.log?.kind === 'streaming' ? undefined : e.log,
      }),
      onToolEvent: e => {
        const rejected = e.phase === 'end' && e.toolName === 'write_task_file' && !accepted
        const isError = e.isError || rejected
        options.onToolEvent?.({ ...e, args: {}, isError, summary: isError ? '失败' : '完成' })
      },
    })
    signal.throwIfAborted()
    if (!accepted) throw new FileDeliveryError('Pi 文件任务失败，' + (read ? failure : '未读取 input.json，请检查模型和网关的工具调用支持') + '。')
    return {
      data: accepted.data, text: readFileSync(output, 'utf8'), usage: res.usage,
      toolTrace: res.toolTrace.map(t => {
        const isError = t.isError || (t.toolName === 'write_task_file' && t.summary !== '文件校验成功')
        return { ...t, args: {}, isError, summary: isError ? '失败' : '完成' }
      }),
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
