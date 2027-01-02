import { withGlobalPrompt } from './system-prompt.js'
import dns from 'node:dns'
import http from 'node:http'
import { AsyncLocalStorage } from 'node:async_hooks'
import https from 'node:https'
import { Readable } from 'node:stream'
import { Agent, type AgentTool } from '@earendil-works/pi-agent-core'
import type { CacheRetention, Model } from '@earendil-works/pi-ai'
import { streamSimple as chat } from '@earendil-works/pi-ai/api/openai-completions'
import { streamSimple as responses } from '@earendil-works/pi-ai/api/openai-responses'
import {
  DEFAULT_THINKING_LEVEL,
  DEFAULT_TIMEOUT_SEC,
  EXTERNAL_HUB,
  isBlockedServerHost,
  isValidHttpApiUrl,
  type ModelConfig,
  type Role,
  type ThinkingLevel,
} from './settings.js'
import type {
  ExternalMessage,
  ExternalModelHub,
  ExternalToolDef,
} from './external-models.js'
import { instructions } from './role-prompts.js'
import type { WriterStylePreset } from './writer-presets.js'

const sharedHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 32,
})
const sharedHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 32,
})

export function destroyHttpAgents() {
  sharedHttpAgent.destroy()
  sharedHttpsAgent.destroy()
}

function safeDnsLookup(
  hostname: string,
  options: dns.LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) {
      callback(err, address as string, family)
      return
    }
    if (Array.isArray(address)) {
      const blocked = address.find((item) => isBlockedServerHost(item.address))
      if (blocked) {
        callback(new Error(`网关解析到受限地址：${blocked.address}`) as NodeJS.ErrnoException, [])
        return
      }
      callback(null, address)
      return
    }
    if (typeof address === 'string' && isBlockedServerHost(address)) {
      callback(new Error(`网关解析到受限地址：${address}`) as NodeJS.ErrnoException, '')
      return
    }
    callback(null, address, family)
  })
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms))
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function shouldBypassProxy(hostname: string, noProxy: string): boolean {
  if (!noProxy.trim()) return false
  const host = hostname.toLowerCase()
  for (const raw of noProxy.split(',')) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    const clean = entry.replace(/^\./, '').replace(/:\d+$/, '')
    if (host === clean || host.endsWith('.' + clean)) return true
  }
  return false
}

function hasActiveProxyForUrl(target: URL): boolean {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || ''
  if (shouldBypassProxy(target.hostname, noProxy)) return false
  const proxy =
    (target.protocol === 'https:'
      ? process.env.HTTPS_PROXY || process.env.https_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy) ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
  return Boolean(proxy && proxy.trim())
}

function normalizeHeaders(input?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!input) return out
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      out[key] = value
    })
  } else if (Array.isArray(input)) {
    for (const [key, value] of input) out[key] = value
  } else {
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined) out[key] = String(value)
    }
  }
  return out
}

async function bodyToBuffer(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8')
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer())
  if (typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader()
    const chunks: Uint8Array[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) chunks.push(value)
    }
    return Buffer.concat(chunks)
  }
  return Buffer.from(String(body), 'utf8')
}

/**
 * Custom fetch backed by node:http / node:https so long reasoning streams do not hit
 * Node's built-in undici 300s default headersTimeout / bodyTimeout ceiling.
 */
export function createLongTimeoutFetch(timeoutMs: number): typeof fetch {
  const idleTimeoutMs = Math.max(30_000, timeoutMs)

  const doRequest = async (
    url: URL,
    method: string,
    headers: Record<string, string>,
    bodyBuf: Buffer | undefined,
    signal: AbortSignal | null | undefined,
    redirectsLeft: number,
  ): Promise<Response> => {
    if (!isValidHttpApiUrl(url.toString(), true)) {
      throw new Error('网关地址不被允许：' + url.origin)
    }
    if (hasActiveProxyForUrl(url) || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      const proxiedRes = await globalThis.fetch(url, {
        method,
        headers,
        body: bodyBuf ? new Uint8Array(bodyBuf) : undefined,
        redirect: 'manual',
        signal: signal ?? undefined,
      })
      const loc = proxiedRes.headers.get('location')
      if (
        loc &&
        redirectsLeft > 0 &&
        (proxiedRes.status === 301 ||
          proxiedRes.status === 302 ||
          proxiedRes.status === 303 ||
          proxiedRes.status === 307 ||
          proxiedRes.status === 308)
      ) {
        const nextUrl = URL.parse(loc, url)
        if (!nextUrl || !isValidHttpApiUrl(nextUrl.toString(), true)) {
          throw new Error('网关重定向目标不被允许')
        }
        const keepMethod = proxiedRes.status === 307 || proxiedRes.status === 308
        const nextMethod = keepMethod ? method : proxiedRes.status === 303 || method === 'POST' ? 'GET' : method
        const nextBody = nextMethod === 'GET' || nextMethod === 'HEAD' ? undefined : bodyBuf
        const nextHeaders = { ...headers }
        if (nextUrl.origin !== url.origin) {
          for (const k of Object.keys(nextHeaders)) {
            if (k.toLowerCase() === 'authorization') delete nextHeaders[k]
          }
        }
        return doRequest(nextUrl, nextMethod, nextHeaders, nextBody, signal, redirectsLeft - 1)
      }
      return proxiedRes
    }

    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    }

    const reqHeaders = { ...headers }
    const hasContentLength = Object.keys(reqHeaders).some(
      (k) => k.toLowerCase() === 'content-length',
    )
    if (bodyBuf && !hasContentLength) {
      reqHeaders['content-length'] = String(bodyBuf.byteLength)
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false
      let abortedBySignal = false
      let idleTimedOut = false
      let activeRes: http.IncomingMessage | null = null
      const transport = url.protocol === 'https:' ? https : http
      const req = transport.request(
        url,
        {
          method,
          headers: reqHeaders,
          timeout: idleTimeoutMs,
          agent: url.protocol === 'https:' ? sharedHttpsAgent : sharedHttpAgent,
          lookup: safeDnsLookup as any,
        },
        (res) => {
          activeRes = res
          const status = res.statusCode ?? 200
          const location = res.headers.location
          if (
            location &&
            redirectsLeft > 0 &&
            (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)
          ) {
            res.resume()
            cleanup()
            settled = true
            const nextUrl = URL.parse(location, url)
            if (!nextUrl || !isValidHttpApiUrl(nextUrl.toString(), true)) {
              reject(new Error('网关重定向目标不被允许：' + (nextUrl?.origin ?? location)))
              return
            }
            const keepMethod = status === 307 || status === 308
            const nextMethod = keepMethod ? method : status === 303 || method === 'POST' ? 'GET' : method
            const nextBody = nextMethod === 'GET' || nextMethod === 'HEAD' ? undefined : bodyBuf
            const nextHeaders = { ...headers }
            if (nextUrl.origin !== url.origin) {
              for (const k of Object.keys(nextHeaders)) {
                if (k.toLowerCase() === 'authorization') delete nextHeaders[k]
              }
            }
            if (!nextBody) {
              for (const k of Object.keys(nextHeaders)) {
                if (k.toLowerCase() === 'content-length' || k.toLowerCase() === 'content-type')
                  delete nextHeaders[k]
              }
            }
            resolve(doRequest(nextUrl, nextMethod, nextHeaders, nextBody, signal, redirectsLeft - 1))
            return
          }

          const resHeaders = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item)
            } else {
              resHeaders.set(k, v)
            }
          }

          const cleanupOnFinish = () => {
            if (signal) signal.removeEventListener('abort', onAbort)
          }
          res.once('aborted', () => {
            if (!abortedBySignal && !idleTimedOut && !res.destroyed) {
              const streamErr = new Error(
                `Upstream response stream aborted before EOF (stream aborted / Premature close · HTTP ${status})`,
              )
              res.destroy(streamErr)
            }
          })
          res.once('end', cleanupOnFinish)
          res.once('close', cleanupOnFinish)
          res.once('error', cleanupOnFinish)

          const noBodyStatus = status === 101 || status === 204 || status === 205 || status === 304
          const responseBody = noBodyStatus
            ? null
            : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>)

          settled = true
          resolve(
            new Response(responseBody, {
              status,
              statusText: res.statusMessage ?? '',
              headers: resHeaders,
            }),
          )
        },
      )

      const onAbort = () => {
        abortedBySignal = true
        const err = signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
        req.destroy(err instanceof Error ? err : new Error(String(err)))
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy(err instanceof Error ? err : new Error(String(err)))
        }
        if (!settled) {
          settled = true
          reject(err)
        }
      }

      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort)
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      req.on('socket', (sock) => {
        sock.setKeepAlive(true, 30_000)
      })

      req.on('timeout', () => {
        idleTimedOut = true
        const err = new Error(
          `Socket idle timeout after ${Math.round(idleTimeoutMs / 1000)}s (UND_ERR_BODY_TIMEOUT)`,
        )
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy(err)
        }
        req.destroy(err)
      })

      req.on('error', (err) => {
        cleanup()
        if (activeRes && !activeRes.destroyed && !abortedBySignal) {
          activeRes.destroy(err)
        }
        if (!settled) {
          settled = true
          reject(err)
        }
      })

      if (bodyBuf && bodyBuf.byteLength > 0) {
        req.end(bodyBuf)
      } else {
        req.end()
      }
    })
  }

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const isReq = typeof Request !== 'undefined' && input instanceof Request
    const url = new URL(isReq ? input.url : String(input))
    const method = (init?.method ?? (isReq ? input.method : 'GET')).toUpperCase()
    const mergedHeaders = {
      ...(isReq ? normalizeHeaders(input.headers) : {}),
      ...normalizeHeaders(init?.headers),
    }
    const signal = init?.signal ?? (isReq ? input.signal : undefined)
    let bodyBuf: Buffer | undefined
    if (init?.body !== undefined) {
      bodyBuf = await bodyToBuffer(init.body)
    } else if (isReq && method !== 'GET' && method !== 'HEAD') {
      const ab = await input.arrayBuffer()
      if (ab.byteLength > 0) bodyBuf = Buffer.from(ab)
    }
    return doRequest(url, method, mergedHeaders, bodyBuf, signal, 5)
  }) as typeof fetch
}

export type { AgentTool }

export interface TokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
}

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }
}

export function mergeUsage(a: TokenUsage, b?: Partial<TokenUsage> | null): TokenUsage {
  if (!b) return a
  return {
    input: a.input + (b.input ?? 0),
    output: a.output + (b.output ?? 0),
    cacheRead: a.cacheRead + (b.cacheRead ?? 0),
    cacheWrite: a.cacheWrite + (b.cacheWrite ?? 0),
    totalTokens: a.totalTokens + (b.totalTokens ?? 0),
  }
}

export interface ToolTraceItem {
  toolName: string
  args: unknown
  summary: string
  isError: boolean
  durationMs?: number
}

export interface PiActivityLogItem {
  at: number
  kind: 'start' | 'thinking' | 'tool' | 'streaming' | 'repair' | 'retry' | 'done' | 'error'
  text: string
}

export interface PiActivityState {
  startedAt: number
  finishedAt?: number
  phase:
    | 'queued'
    | 'connecting'
    | 'thinking'
    | 'tool'
    | 'streaming'
    | 'repairing'
    | 'done'
    | 'failed'
    | 'cancelled'
  role: string
  model: string
  protocol: string
  timeoutSec: number
  thinkingLevel?: ThinkingLevel
  thinkingChars: number
  outputChars: number
  thinkingPreview: string
  events: PiActivityLogItem[]
}

export interface PiActivityUpdate {
  phase: PiActivityState['phase']
  thinkingLevel?: ThinkingLevel
  thinkingChars?: number
  outputChars?: number
  thinkingPreview?: string
  log?: PiActivityLogItem
}

export class ThinkingOverflowError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ThinkingOverflowError'
  }
}

export interface RunAgentOptions<T = string> {
  fileTask?: boolean
  needsInputRead?: () => boolean
  retryMalformedFileCall?: () => void
  fileReminder?: () => string
  delta?: (s: string) => void
  maxTokens?: number
  timeoutSec?: number
  thinkingLevel?: ThinkingLevel
  maxThinkingChars?: number
  temperature?: number
  cacheRetention?: CacheRetention
  sessionId?: string
  disableContinuation?: boolean
  rejectTruncatedDraft?: boolean
  tools?: AgentTool<any>[]
  maxTurns?: number
  allowEmptyWithTools?: boolean
  allowRetryWithTools?: boolean
  shouldStopAfterTools?: () => boolean
  retryBackoffMs?: number[]
  /** Optional prior conversation turns (user/assistant) for native multi-turn Prefix Caching. */
  historyMessages?: Array<{ role: 'user' | 'assistant'; content: string }>
  role?: Role
  isolatedSubagent?: boolean
  stepLabel?: string
  onToolEvent?: (evt: {
    phase: 'start' | 'end'
    toolName: string
    args?: unknown
    summary?: string
    isError?: boolean
  }) => void
  onActivity?: (evt: PiActivityUpdate) => void
  validate?: (text: string) => T
}

export const roleTemperatures: Record<Role, number> = {
  chief: 0.2,
  planner: 0.6,
  writer: 0.85,
  continuity: 0.2,
  editor: 0.3,
  archivist: 0.15,
  organizer: 0.2,
}

export const roleMaxTokens: Record<Role, number> = {
  chief: 16384,
  planner: 32768,
  writer: 32768,
  continuity: 32768,
  editor: 32768,
  archivist: 12288,
  organizer: 32768,
}

export interface PiPromptLayers {
  appendSystem: string
  agentsMd: string
  writerStyle: string
  writerStyleName: string
  bookStyle: string
}

export function resolvePromptLayers(
  role: Role,
  config: Pick<ModelConfig, 'prompt'>,
  style = '',
  rolePrompt = instructions[role],
  writerStylePreset?: Pick<WriterStylePreset, 'name' | 'prompt'> | null,
): PiPromptLayers {
  const writerStyle = role === 'writer' ? (writerStylePreset?.prompt ?? '').trim() : ''
  const writerStyleName = writerStyle ? (writerStylePreset?.name ?? '').trim() : ''
  return {
    appendSystem: (config.prompt ?? '').trim(),
    agentsMd: (rolePrompt ?? '').trim(),
    writerStyle,
    writerStyleName,
    bookStyle: (style ?? '').trim(),
  }
}

export function systemText(
  role: Role,
  config: Pick<ModelConfig, 'prompt'>,
  style = '',
  rolePrompt = instructions[role],
  globalPrompt?: string,
  writerStylePreset?: Pick<WriterStylePreset, 'name' | 'prompt'> | null,
) {
  const { appendSystem, agentsMd, writerStyle, writerStyleName, bookStyle } = resolvePromptLayers(
    role,
    config,
    style,
    rolePrompt,
    writerStylePreset,
  )
  const sections: string[] = []
  if (appendSystem) {
    sections.push(`# System Instructions (APPEND_SYSTEM.md)\n\n${appendSystem}`)
  }
  const projectParts: string[] = []
  if (agentsMd) {
    projectParts.push(`## AGENTS.md (role: ${role})\n\n${agentsMd}`)
  }
  if (writerStyle) {
    const label = writerStyleName ? `执笔风格预设：${writerStyleName}` : '执笔风格预设'
    projectParts.push(`## writer-style.md (${label})\n\n${writerStyle}`)
  }
  if (bookStyle) {
    projectParts.push(`## style.md (本书文风)\n\n${bookStyle}`)
  }
  if (projectParts.length) {
    sections.push(`# Project Context\n\n${projectParts.join('\n\n')}`)
  }
  return withGlobalPrompt(sections.join('\n\n'), globalPrompt, role)
}

function extractToolResultText(result: any): string {
  const parts = Array.isArray(result?.content)
    ? result.content
        .filter((c: any) => c?.type === 'text' && typeof c.text === 'string' && c.text.trim())
        .map((c: any) => String(c.text).replace(/\s+/g, ' ').trim())
    : []
  return parts.join(' ')
}

// Background workflows inherit only the connection of the initiating tab.
export const browserGateway = new AsyncLocalStorage<
  (config: ModelConfig, onFailure: (error: Error) => void) => typeof fetch
>()

export async function runAgent<T = string>(
  config: ModelConfig,
  system: string,
  input: string,
  signal: AbortSignal,
  options: RunAgentOptions<T> = {},
): Promise<{ text: string; data: T; toolTrace: ToolTraceItem[]; usage: TokenUsage }> {
  signal.throwIfAborted()
  let activeMaxTokens = options.maxTokens ?? config.maxTokens ?? 4096
  const tools = options.tools ?? []
  const maxTurns = options.maxTurns ?? (tools.length ? 6 : 1)
  const cacheRetention: CacheRetention = options.cacheRetention ?? 'short'
  let activeThinking: ThinkingLevel = options.thinkingLevel ?? DEFAULT_THINKING_LEVEL
  const timeoutSec = Math.max(
    30,
    Math.min(3600, Math.round(options.timeoutSec ?? config.timeoutSec ?? DEFAULT_TIMEOUT_SEC)),
  )
  const timeoutMs = timeoutSec * 1000

  const externalHub = config[EXTERNAL_HUB] as ExternalModelHub | undefined
  let browserError: Error | undefined
  let bridgeHttpFetch: typeof fetch | null = null
  if (config.requestFrom === 'bridge') {
    if (!externalHub) {
      throw new Error('外部模型枢纽未初始化，无法使用本地桥接网关')
    }
    bridgeHttpFetch = externalHub.resolveBridgeFetch(config, (error) => {
      browserError = error
    })
  }
  if (
    config.requestFrom === 'mcp' ||
    config.requestFrom === 'external' ||
    (config.requestFrom === 'bridge' && !bridgeHttpFetch)
  ) {
    if (!externalHub) {
      throw new Error('外部模型枢纽未初始化，无法调用外部 Agent / 本地桥接模型')
    }
    return runExternalAgent(
      externalHub,
      config,
      system,
      input,
      signal,
      options,
      activeMaxTokens,
      activeThinking,
      timeoutSec,
      maxTurns,
    )
  }

  const isOpenRouter = config.url.toLowerCase().includes('openrouter.ai')
  const makeModels = (enableReasoning: boolean) => {
    const base = {
      id: config.model,
      name: config.name,
      provider: isOpenRouter ? 'openrouter' : 'xuande',
      baseUrl: config.url,
      reasoning: enableReasoning,
      input: ['text'] as ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: config.maxTokens ? 0 : 128000,
      maxTokens: activeMaxTokens,
    }
    const cm: Model<'openai-completions'> = {
      ...base,
      api: 'openai-completions',
      compat: {
        supportsDeveloperRole: false,
        supportsStore: false,
        ...(isOpenRouter && config.model.startsWith('anthropic/')
          ? { cacheControlFormat: 'anthropic' as const }
          : {}),
      },
    }
    const rm: Model<'openai-responses'> = { ...base, api: 'openai-responses' }
    return { cm, rm }
  }
  let { cm, rm } = makeModels(activeThinking !== 'off')

  let turns = 0
  let turnText = ''
  let lastStopReason = ''
  let hadThinking = false
  let thinkingChars = 0
  let turnThinkingChars = 0
  let outputChars = 0
  let turnOutputChars = 0
  let turnToolCalled = false
  let thinkingOverflowTriggered = false
  let thinkingOverflowCount = 0
  let thinkingBuf = ''
  let lastEmitAt = 0
  let loggedThinking = false
  let loggedStreaming = false
  const toolTrace: ToolTraceItem[] = []
  const toolEvidence: Array<{ toolName: string; args: unknown; text: string; isError: boolean }> = []
  const pendingArgs = new Map<string, unknown>()
  let repairing = false
  let usage = emptyUsage()
  // The SDK wraps rejected fetches as generic, retryable connection errors.
  const gatewayFetch =
    config.requestFrom === 'bridge' && bridgeHttpFetch
      ? bridgeHttpFetch
      : config.requestFrom === 'client'
        ? browserGateway.getStore()?.(config, (error) => {
            browserError = error
          })
        : createLongTimeoutFetch(timeoutMs)
  if (!gatewayFetch) throw new Error('客户端网关未连接，请在当前浏览器保存网关配置并检查 WebSocket 连接')

  const emitProgress = (phase: PiActivityState['phase'], force = false, log?: PiActivityLogItem) => {
    const now = Date.now()
    if (!force && !log && now - lastEmitAt < 350) return
    lastEmitAt = now
    options.onActivity?.({
      phase,
      thinkingLevel: activeThinking,
      thinkingChars,
      outputChars,
      thinkingPreview: thinkingBuf.slice(-260),
      log,
    })
  }

  const initialHistoryMessages = (options.historyMessages ?? []).map((m) =>
    m.role === 'user'
      ? { role: 'user' as const, content: m.content, timestamp: Date.now() }
      : {
          role: 'assistant' as const,
          content: [{ type: 'text' as const, text: m.content }],
          api: config.protocol === 'chat' ? 'openai-completions' : 'openai-responses',
          provider: 'openai',
          model: config.model,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop' as const,
          timestamp: Date.now(),
        },
  )

  const agent = new Agent({
    initialState: {
      systemPrompt: system,
      model: config.protocol === 'chat' ? cm : rm,
      tools,
      messages: initialHistoryMessages as any,
    },
    sessionId: options.sessionId,
    streamFn: (_model, context, reqOptions) => {
      // The first turn can only read input.json. Defer large output/research schemas and disable thinking.
      const onlyInputRead = Boolean(options.needsInputRead?.())
      if (onlyInputRead) {
        context = {
          ...context,
          messages: context.messages.map((message) =>
            message.role === 'system' && message.toolsAdded
              ? {
                  ...message,
                  toolsAdded: message.toolsAdded.filter((tool) => tool.name === 'read_task_file'),
                }
              : message,
          ),
        }
      }
      const request = {
        ...reqOptions,
        apiKey: config.key || 'local',
        cacheRetention,
        sessionId: options.sessionId,
        ...(options.disableContinuation ? { disableContinuation: true } : {}),
        maxRetries: 0,
        maxTokens: onlyInputRead ? Math.min(activeMaxTokens, 256) : activeMaxTokens,
        timeoutMs,
        fetch: gatewayFetch,
        ...(!onlyInputRead && activeThinking !== 'off' ? { reasoning: activeThinking } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      }
      return config.protocol === 'chat'
        ? chat(cm, context, request)
        : responses(rm, context, request)
    },
    finishTurn: (turn) => {
      turns++
      if (options.shouldStopAfterTools?.()) return { action: 'end' }
      if (!repairing && turn.toolResults.length > 0 && turns < maxTurns) return undefined
      return { action: 'end' }
    },
  })

  let inInlineThink = false

  agent.subscribe((event) => {
    if (event.type === 'turn_start') {
      turnText = ''
      lastStopReason = ''
      hadThinking = false
      inInlineThink = false
      turnThinkingChars = 0
      turnOutputChars = 0
      turnToolCalled = false
      loggedThinking = false
      loggedStreaming = false
      emitProgress('connecting', true)
    } else if (
      event.type === 'message_update' &&
      event.assistantMessageEvent.type === 'text_delta'
    ) {
      const delta = event.assistantMessageEvent.delta
      turnText += delta
      if (/<(?:think|thought)>/i.test(delta)) inInlineThink = true
      if (inInlineThink) {
        hadThinking = true
        thinkingChars += delta.length
        turnThinkingChars += delta.length
        thinkingBuf = (thinkingBuf + delta).slice(-400)
        if (/<\/(?:think|thought)>/i.test(delta)) inInlineThink = false
        const thinkingCap = options.maxThinkingChars
          ? Math.round(options.maxThinkingChars * (thinkingOverflowCount > 0 ? 1.5 : 1))
          : 0
        if (
          thinkingCap > 0 &&
          !thinkingOverflowTriggered &&
          turnThinkingChars >= thinkingCap &&
          turnOutputChars === 0 &&
          !turnToolCalled &&
          !repairing
        ) {
          thinkingOverflowTriggered = true
          agent.abort()
        }
        emitProgress('thinking')
        return
      }
      outputChars += delta.length
      if (delta.trim().length > 0) turnOutputChars += delta.length
      if (!repairing) options.delta?.(delta)
      if (!loggedStreaming) {
        loggedStreaming = true
        emitProgress('streaming', true, {
          at: Date.now(),
          kind: 'streaming',
          text: repairing ? '开始输出自修复后的结构化结果' : '开始流式输出内容',
        })
      } else {
        emitProgress('streaming')
      }
    } else if (
      event.type === 'message_update' &&
      event.assistantMessageEvent.type === 'thinking_delta'
    ) {
      hadThinking = true
      const td = event.assistantMessageEvent.delta ?? ''
      thinkingChars += td.length
      turnThinkingChars += td.length
      thinkingBuf = (thinkingBuf + td).slice(-400)
      if (!loggedThinking) {
        loggedThinking = true
        emitProgress('thinking', true, {
          at: Date.now(),
          kind: 'thinking',
          text: '模型进入深度思考推理阶段',
        })
      } else {
        emitProgress('thinking')
      }
      const thinkingCap = options.maxThinkingChars
        ? Math.round(options.maxThinkingChars * (thinkingOverflowCount > 0 ? 1.5 : 1))
        : 0
      if (
        thinkingCap > 0 &&
        !thinkingOverflowTriggered &&
        turnThinkingChars >= thinkingCap &&
        turnOutputChars === 0 &&
        !turnToolCalled &&
        !repairing
      ) {
        thinkingOverflowTriggered = true
        agent.abort()
      }
    } else if (event.type === 'message_end') {
      const msg = event.message as any
      if (msg?.role === 'assistant') {
        if (msg.stopReason) lastStopReason = String(msg.stopReason)
        if (Array.isArray(msg.content)) {
          if (msg.content.some((c: any) => c?.type === 'thinking')) hadThinking = true
          if (!turnText.trim()) {
            const fallbackText = msg.content
              .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
              .map((c: any) => c.text)
              .join('')
            if (fallbackText.trim()) {
              turnText = fallbackText
              outputChars += fallbackText.length
              if (!repairing) options.delta?.(fallbackText)
              emitProgress('streaming', true)
            }
          }
        }
      }
      if (msg?.role === 'assistant' && msg?.usage) {
        usage = mergeUsage(usage, {
          input: Number(msg.usage.input || 0),
          output: Number(msg.usage.output || 0),
          cacheRead: Number(msg.usage.cacheRead || 0),
          cacheWrite: Number(msg.usage.cacheWrite || 0),
          totalTokens:
            Number(msg.usage.totalTokens || 0) ||
            Number(msg.usage.input || 0) +
              Number(msg.usage.output || 0) +
              Number(msg.usage.cacheRead || 0) +
              Number(msg.usage.cacheWrite || 0),
        })
      }
    } else if (event.type === 'tool_execution_start') {
      turnToolCalled = true
      pendingArgs.set(event.toolCallId, event.args)
      options.onToolEvent?.({
        phase: 'start',
        toolName: event.toolName,
        args: event.args,
      })
      emitProgress('tool', true)
    } else if (event.type === 'tool_execution_end') {
      const args = pendingArgs.get(event.toolCallId)
      pendingArgs.delete(event.toolCallId)
      const fullText = extractToolResultText(event.result)
      const summary = fullText.slice(0, 140)
      toolTrace.push({
        toolName: event.toolName,
        args,
        summary,
        isError: event.isError,
        durationMs: event.durationMs,
      })
      if (fullText && !options.fileTask) {
        toolEvidence.push({
          toolName: event.toolName,
          args,
          text: fullText.slice(0, 1500),
          isError: event.isError,
        })
      }
      options.onToolEvent?.({
        phase: 'end',
        toolName: event.toolName,
        args,
        summary,
        isError: event.isError,
      })
      emitProgress('connecting', true)
    }
  })

  const startedAt = Date.now()
  const internalTimeout = AbortSignal.timeout(timeoutSec * 1000)
  const bounded = AbortSignal.any([signal, internalTimeout])
  const stop = () => agent.abort()
  bounded.addEventListener('abort', stop, { once: true })

  const isTransientNetErr = (msg: string) =>
    /UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|Body Timeout Error|Headers Timeout Error|Connect Timeout Error|Socket idle timeout|Premature close|stream ended without a stop reason|stream ended without finish_reason|upstream stream closed|closed before \[DONE\]|stream closed|finish_reason:\s*network_error|unexpected EOF|incomplete chunked|upstream\s+(?:closed|reset|timeout|timed out|disconnected|error|unavailable)|bad gateway|service unavailable|gateway timeout|overloaded_error|(?:HTTP|status|code|error)\s*[:=]?\s*(?:502|503|504|520|522|524)\b|\b(?:502|503|504|520|522|524)\s+(?:bad gateway|service unavailable|gateway timeout|error)|stream aborted|request was aborted|\baborted\b|Connection error|AggregateError|other side closed|terminated|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EPIPE|ERR_STREAM_PREMATURE_CLOSE|fetch failed|socket hang up/i.test(
      msg,
    )
  const isBareAbortErr = (msg: string) =>
    /^(aborted|request was aborted\.?|the operation was aborted\.?|upstream response stream aborted.*|upstream stream closed.*|stream closed before \[DONE\].*|stream ended without finish_reason.*)$/i.test(
      msg.trim(),
    )
  const isUnsupportedReasoningErr = (msg: string) =>
    /reasoning|thinking|unsupported.*param|unknown.*param|invalid.*effort|unsupported.*value.*(minimal|low|medium|high|none)|not supported.*(minimal|low|medium|high)|supported values.*(low|medium|high)/i.test(
      msg,
    )
  const isMaxTokensLimitErr = (msg: string) =>
    /max_tokens|max_output_tokens|max_completion_tokens/i.test(msg) &&
    /exceed|limit|too large|maximum|invalid|must be|range|less than|<=|at most/i.test(msg)
  const isUnsupportedToolsErr = (msg: string) =>
    /(does not support|not supported|unsupported|unknown|invalid).*tools?\b|tools?.*(not supported|unsupported)|function.?call.*(not supported|unsupported)/i.test(
      msg,
    )

  const syncAgentModel = () => {
    ;({ cm, rm } = makeModels(activeThinking !== 'off'))
    agent.state.model = config.protocol === 'chat' ? cm : rm
  }

  const resetAgentSession = () => {
    agent.reset()
    turns = 0
    turnText = ''
    lastStopReason = ''
    hadThinking = false
    turnThinkingChars = 0
    turnOutputChars = 0
    turnToolCalled = false
  }

  const nextLowerThinking = (level: ThinkingLevel): ThinkingLevel => {
    if (level === 'high' || level === 'medium') return 'low'
    return 'off'
  }
  const nextLowerMaxTokens = (cur: number): number => {
    if (cur > 65536) return 65536
    if (cur > 32768) return 32768
    if (cur > 16384) return 16384
    return 8192
  }

  const formatToolEvidenceNote = () => {
    if (!toolEvidence.length) return ''
    const okItems = toolEvidence.filter((t) => !t.isError && t.text)
    const source = okItems.length ? okItems : toolEvidence.filter((t) => t.text)
    if (!source.length) return ''
    const blocks: string[] = []
    let total = 0
    for (const item of source.slice(-16)) {
      let argSnippet = ''
      try {
        const s = JSON.stringify(item.args)
        if (s && s !== '{}') argSnippet = `(${s.slice(0, 120)})`
      } catch {}
      const prefix = item.isError ? '[失败] ' : ''
      const line = `- ${prefix}${item.toolName}${argSnippet}: ${item.text}`
      if (total + line.length > 8000 && blocks.length > 0) break
      blocks.push(line)
      total += line.length
    }
    if (!blocks.length) return ''
    return `\n\n【前序只读查证摘要（已核实，无需重复调用工具）】\n${blocks.join('\n')}`
  }

  const sanitizeKey = (msg: string) => (config.key ? msg.replaceAll(config.key, '***') : msg)

  const formatUnexpectedAbort = (raw: string) => {
    const elapsedSec = Math.max(0, Math.round((Date.now() - startedAt) / 100) / 10)
    return (
      `上游模型连接在响应完成前意外中断（${sanitizeKey(raw)}；模型 ${config.model} · 协议 ${config.protocol} · 耗时 ${elapsedSec}s` +
      ` · 思考 ${thinkingChars} 字 / 输出 ${outputChars} 字）。` +
      '常见原因：网关或反向代理提前断开长连接、或模型服务端过载，可在「设置 → 运行状态 → 诊断与报文」查看明细并重试。'
    )
  }

  const checkError = (fallbackErr = '') => {
    if (signal.aborted) signal.throwIfAborted()
    if (internalTimeout.aborted) {
      throw new Error(
        `模型响应超时（已超过 ${timeoutSec} 秒，timeout），可在「模型设置」中调高该模型的单次超时上限`,
      )
    }
    const rawErr = agent.state.errorMessage || fallbackErr
    if (rawErr) {
      const cleaned = sanitizeKey(rawErr)
      throw new Error(isBareAbortErr(cleaned) ? formatUnexpectedAbort(cleaned) : cleaned)
    }
  }

  const retryBackoff = options.retryBackoffMs ?? [1500, 3000, 5000]

  const runPromptWithRetry = async (
    initialPrompt: string,
    retryOpts: { resetFallbackPrompt?: string; allowRetryWithTools?: boolean } = {},
  ) => {
    let currentPrompt = initialPrompt
    let lastThrownErr = ''
    for (let attempt = 0; attempt < 4; attempt++) {
      let promptErr = ''
      lastThrownErr = ''
      try {
        await agent.prompt(currentPrompt)
        promptErr = agent.state.errorMessage ?? ''
      } catch (err) {
        if (signal.aborted) signal.throwIfAborted()
        if (internalTimeout.aborted) {
          throw new Error(
            `模型响应超时（已超过 ${timeoutSec} 秒，timeout），可在「模型设置」中调高该模型的单次超时上限`,
          )
        }
        promptErr = err instanceof Error ? err.message : String(err)
        lastThrownErr = promptErr
      }
      if (browserError) throw browserError
      if (thinkingOverflowTriggered) {
        thinkingOverflowTriggered = false
        thinkingOverflowCount++
        if (thinkingOverflowCount === 1 && !bounded.aborted) {
          const prevThinking = activeThinking
          activeThinking = 'off'
          syncAgentModel()
          emitProgress('repairing', true, {
            at: Date.now(),
            kind: 'repair',
            text:
              prevThinking === 'off'
                ? `思考字数超过止损上限（${turnThinkingChars.toLocaleString()} 字），已重置并切换极简直出重试`
                : `思考字数超过止损上限（${turnThinkingChars.toLocaleString()} 字），已自动降级思考（${prevThinking} → off）并重试`,
          })
          resetAgentSession()
          const base =
            retryOpts.resetFallbackPrompt ??
            (toolEvidence.length > 0 ? input + formatToolEvidenceNote() : initialPrompt)
          currentPrompt = options.fileTask ? base + '\n请重新读取任务文件，精简思考并调用文件写入工具。' :
            base +
            '\n\n【紧急止损指令】上一轮内部思考过长已被自动中断。严禁长篇推演或逐句复述原文，请直接调用提交工具或立即输出最精炼的合法紧凑 JSON（仅保留最核心的显著变化）。'
          continue
        }
        throw new ThinkingOverflowError(
          `模型思考字数持续超限（已思考 ${thinkingChars.toLocaleString()} 字仍未输出有效内容），已提前止损避免超时`,
        )
      }
      const hasStreamedToCaller = Boolean(options.delta && turnText.trim())
      const canRetry =
        attempt < 3 &&
        !bounded.aborted &&
        Boolean(promptErr) &&
        !hasStreamedToCaller &&
        (retryOpts.allowRetryWithTools || options.allowRetryWithTools || toolTrace.length === 0)
      if (!canRetry) break

      const nextResetPrompt = () =>
        retryOpts.resetFallbackPrompt ??
        (toolEvidence.length > 0 ? input + formatToolEvidenceNote() : initialPrompt)

      const errMsg = promptErr
      if (options.retryMalformedFileCall && /\bMALFORMED_FUNCTION_CALL\b/i.test(errMsg)) {
        if (options.shouldStopAfterTools?.()) return
        options.retryMalformedFileCall()
        emitProgress('repairing', true, {
          at: Date.now(),
          kind: 'retry',
          text: '上游返回无效工具调用，改用 JSON 字符串写入并重试',
        })
        resetAgentSession()
        currentPrompt = input + '\n请重新读取 input.json，再调用 write_task_file。content 必须是完整 JSON 序列化后的字符串。'
        continue
      }
      if (agent.state.tools.length > 0 && isUnsupportedToolsErr(errMsg)) {
        if (options.fileTask) throw new Error('文件任务需要支持工具调用的模型和网关')
        agent.state.tools = []
        emitProgress('repairing', true, {
          at: Date.now(),
          kind: 'retry',
          text: '当前网关或模型不支持工具调用，自动切换为纯文本 JSON 输出重试',
        })
        resetAgentSession()
        currentPrompt = nextResetPrompt()
        continue
      }
      if (activeThinking !== 'off' && isUnsupportedReasoningErr(errMsg)) {
        const prevThinking = activeThinking
        activeThinking = prevThinking === 'minimal' ? 'low' : 'off'
        syncAgentModel()
        emitProgress('repairing', true, {
          at: Date.now(),
          kind: 'retry',
          text:
            activeThinking === 'low'
              ? '当前模型不支持 minimal 思考强度，自动切换为 low 强度重试'
              : `当前网关或模型不支持 ${prevThinking} 思考参数，自动降级为默认模式重试`,
        })
        resetAgentSession()
        currentPrompt = nextResetPrompt()
        continue
      }
      if (activeMaxTokens > 8192 && isMaxTokensLimitErr(errMsg)) {
        activeMaxTokens = nextLowerMaxTokens(activeMaxTokens)
        syncAgentModel()
        emitProgress('repairing', true, {
          at: Date.now(),
          kind: 'retry',
          text: `上游网关限制输出上限，自动将 maxTokens 降至 ${activeMaxTokens} 后重试`,
        })
        resetAgentSession()
        currentPrompt = nextResetPrompt()
        continue
      }
      if (isTransientNetErr(errMsg)) {
        const backoffMs = retryBackoff[attempt] ?? retryBackoff.at(-1) ?? 3000
        emitProgress('repairing', true, {
          at: Date.now(),
          kind: 'retry',
          text: `检测到网络连接异常（${sanitizeKey(errMsg).slice(0, 80)}），${Math.max(1, Math.round(backoffMs / 1000))} 秒后进行第 ${attempt + 1}/3 次自动重试`,
        })
        resetAgentSession()
        currentPrompt = nextResetPrompt()
        await sleepWithSignal(backoffMs, bounded)
        if (bounded.aborted) break
        continue
      }
      break
    }
    checkError(lastThrownErr)
  }

  try {
    emitProgress('connecting', true, {
      at: Date.now(),
      kind: 'start',
      text: `发起 Pi 会话 · ${config.model}（思考强度 ${activeThinking} · 上限 ${activeMaxTokens} tok · 超时 ${timeoutSec}s）`,
    })
    await runPromptWithRetry(input)

    if (options.fileTask) {
      if (options.fileReminder && !options.shouldStopAfterTools?.() && turns < maxTurns && lastStopReason !== 'length') {
        signal.throwIfAborted()
        await runPromptWithRetry(options.fileReminder())
      }
      if (!options.shouldStopAfterTools?.() && lastStopReason === 'length') {
        throw new Error('文件任务达到输出上限，内容被截断，未完成写入（maxTokens=' + activeMaxTokens + '）')
      }
      return { text: '', data: '' as T, toolTrace, usage }
    }

    // Tool-use exhaustion or empty toolUse recovery:
    // 1) Model kept calling tools up to maxTurns so finishTurn stopped right after tool execution
    //    without giving the model a final synthesis turn (stopReason === 'toolUse', turnText === '');
    // 2) Upstream gateway/model emitted finish_reason='tool_calls' with missing/malformed tool_calls
    //    so zero tools ran and no text was emitted;
    // 3) Tools ran, then the final turn ended with empty text (non-length).
    if (
      !options.shouldStopAfterTools?.() &&
      !turnText.trim() &&
      !(options.allowEmptyWithTools && toolTrace.length > 0) &&
      (lastStopReason === 'toolUse' || (toolTrace.length > 0 && lastStopReason !== 'length'))
    ) {
      const prevStop = lastStopReason
      const hadTools = toolTrace.length > 0
      agent.state.tools = []
      resetAgentSession()
      emitProgress('repairing', true, {
        at: Date.now(),
        kind: 'repair',
        text: hadTools
          ? `工具调用已结束但尚未输出正文（已调用 ${toolTrace.length} 次 · stop=${prevStop || 'unknown'}），已汇总查证结果并切换为直出模式`
          : `模型返回空工具调用（${prevStop || 'toolUse'}），已关闭工具并切换为纯文本/JSON 直出重试`,
      })
      const finalizePrompt = hadTools
        ? input +
          formatToolEvidenceNote() +
          '\n\n【重要收敛指令】前序工具查证/调用已全部完成，当前已关闭工具调用，严禁再尝试调用任何工具。请直接综合上述已查证结果，立即输出最终要求的完整正文或严格合法紧凑 JSON。'
        : input +
          '\n\n【重要重试指令】上一轮工具调用未产生有效执行结果（toolUse），当前已关闭工具调用。严禁再尝试调用任何工具，请直接基于已有上下文输出最终要求的完整正文或严格合法紧凑 JSON。'
      await runPromptWithRetry(finalizePrompt, {
        resetFallbackPrompt: finalizePrompt,
        allowRetryWithTools: true,
      })
    }

    // Reasoning consumed the entire output budget before emitting text.
    // Reset the session to discard the truncated huge reasoning block, step down thinking
    // (high/medium -> low -> off), and re-run with full transient-network retry protection.
    for (
      let downgradePass = 0;
      downgradePass < 2 && !turnText.trim() && lastStopReason === 'length' && hadThinking;
      downgradePass++
    ) {
      const prevThinking = activeThinking
      if (prevThinking === 'off' && downgradePass > 0) break
      const nextThinking =
        downgradePass === 0 ? nextLowerThinking(activeThinking) : 'off'
      activeThinking = nextThinking
      syncAgentModel()
      emitProgress('repairing', true, {
        at: Date.now(),
        kind: 'repair',
        text:
          prevThinking === activeThinking
            ? '思考耗尽输出预算，已重置上下文并精简思考指令后重试'
            : `思考耗尽输出预算，已重置上下文并降级思考强度（${prevThinking} → ${activeThinking}）后重试`,
      })
      agent.state.tools = []
      resetAgentSession()
      const retryPrompt =
        input +
        formatToolEvidenceNote() +
        '\n\n【重要重试指令】你上一轮内部思考过程耗尽了输出上限，未能输出正文结果。请大幅精简内部思考（严禁逐段复述原文），直接输出最终要求的正文或合法紧凑 JSON。'
      await runPromptWithRetry(retryPrompt, {
        resetFallbackPrompt: retryPrompt,
        allowRetryWithTools: true,
      })
    }

    if (options.shouldStopAfterTools?.()) {
      const data = options.validate ? options.validate(turnText) : (turnText as unknown as T)
      return { text: turnText, data, toolTrace, usage }
    }

    if (!turnText.trim() && !(options.allowEmptyWithTools && toolTrace.length > 0)) {
      if (lastStopReason === 'length') {
        throw new Error(
          hadThinking
            ? `模型思考消耗完输出上限（maxTokens=${activeMaxTokens}），未能输出有效文本`
            : `模型达到输出上限（maxTokens=${activeMaxTokens}），未返回有效文本`,
        )
      }
      throw new Error(
        '模型未返回有效文本，请检查协议和模型 ID' +
          (lastStopReason && lastStopReason !== 'stop' ? `（${lastStopReason}）` : ''),
      )
    }

    if (options.rejectTruncatedDraft && lastStopReason === 'length') {
      throw new Error('整章初稿达到模型输出上限，正文已截断。请调高最大输出 tokens 或改用分场起草。')
    }
    if (!options.validate) {
      return { text: turnText, data: turnText as unknown as T, toolTrace, usage }
    }

    try {
      const data = options.validate(turnText)
      return { text: turnText, data, toolTrace, usage }
    } catch (firstErr) {
      repairing = true
      agent.state.tools = []
      let lastErr: unknown = firstErr

      for (let repairPass = 1; repairPass <= 2; repairPass++) {
        const reason = lastErr instanceof Error ? lastErr.message : String(lastErr)
        const wasTruncated = lastStopReason === 'length' || /未闭合|截断/.test(reason)
        const prevLen = turnText.length
        const cleanRetryPrompt =
          input +
          formatToolEvidenceNote() +
          `\n\n【重要重试指令】你上一轮输出未通过结构化校验（${reason}）。` +
          (wasTruncated
            ? '上一轮因输出超长被截断而未能闭合，请务必大幅精简冗长复述（若任务支持 noteSources 或 sourceFile 引用原文件名，请仅填写文件名而不要抄录大段原文；每章小纲精炼为 1~3 句）。'
            : '') +
          '请严格仅输出一个完整闭合的合法纯 JSON，禁止使用 ```json 代码块，禁止附带任何解释文字，确保字符串内换行已转义为 \\n 且无尾逗号。'

        if (wasTruncated || repairPass === 2 || prevLen > 4000) {
          const prevStop = lastStopReason
          activeThinking = 'off'
          syncAgentModel()
          resetAgentSession()
          emitProgress('repairing', true, {
            at: Date.now(),
            kind: 'repair',
            text: wasTruncated
              ? `输出已达长度上限被截断（${prevLen} 字 / stop=${prevStop || 'unknown'}），已关闭思考并精简重试（第 ${repairPass}/2 次）`
              : prevLen > 4000 && repairPass === 1
                ? `损坏输出过长（${prevLen} 字），已切换纯净重置模式重新生成合法 JSON（第 ${repairPass}/2 次）`
                : `首次自修复仍未通过，已切换纯净模式重新生成合法 JSON（第 ${repairPass}/2 次）`,
          })
          await runPromptWithRetry(cleanRetryPrompt, {
            resetFallbackPrompt: cleanRetryPrompt,
            allowRetryWithTools: true,
          })
        } else {
          if (activeThinking === 'high' || activeThinking === 'medium') {
            activeThinking = 'low'
            syncAgentModel()
          }
          emitProgress('repairing', true, {
            at: Date.now(),
            kind: 'repair',
            text: `结构化校验未通过（${prevLen} 字 · stop=${lastStopReason || 'stop'}），Pi 正在同会话内自修复（${reason.slice(0, 60)}）`,
          })
          const inSessionPrompt = `你的上一条回复未通过结构化校验（${reason}）。请严格仅输出符合任务要求的完整合法纯 JSON，不要包裹 \`\`\`json 代码块，不要附带任何解释或多余文字，并确保字符串内的换行已转义为 \\n 且无尾逗号。`
          await runPromptWithRetry(inSessionPrompt, {
            resetFallbackPrompt: cleanRetryPrompt,
            allowRetryWithTools: true,
          })
        }
        try {
          const data = options.validate(turnText)
          return { text: turnText, data, toolTrace, usage }
        } catch (nextErr) {
          lastErr = nextErr
        }
      }

      const finalReason = lastErr instanceof Error ? lastErr.message : String(lastErr)
      if (lastStopReason === 'length') {
        throw new Error(
          `模型输出达到单次长度上限（maxTokens=${activeMaxTokens}，已输出 ${turnText.length} 字）被截断导致 JSON 未闭合。建议在「模型设置」中调高最大输出 tokens、在「Agent 设置」中降低思考强度，或将超大文件拆分为多份后提交。`,
        )
      }
      const snippet = turnText.trim().replace(/\s+/g, ' ').slice(0, 120)
      throw new Error(
        `${finalReason}` +
          (lastStopReason && lastStopReason !== 'stop' ? `（stopReason=${lastStopReason}）` : '') +
          (snippet ? `；返回开头片段：「${snippet}…」` : ''),
      )
    }
  } finally {
    bounded.removeEventListener('abort', stop)
  }
}

async function runExternalAgent<T = string>(
  hub: ExternalModelHub,
  config: ModelConfig,
  system: string,
  input: string,
  signal: AbortSignal,
  options: RunAgentOptions<T>,
  maxTokens: number,
  thinkingLevel: ThinkingLevel,
  timeoutSec: number,
  maxTurns: number,
): Promise<{ text: string; data: T; toolTrace: ToolTraceItem[]; usage: TokenUsage }> {
  const internalTimeout = AbortSignal.timeout(timeoutSec * 1000)
  const bounded = AbortSignal.any([signal, internalTimeout])
  const tools = options.tools ?? []
  const toolMap = new Map(tools.map((t) => [t.name, t]))
  const toToolDefs = (list: AgentTool<any>[]): ExternalToolDef[] =>
    list.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      parameters: ((t.parameters ?? { type: 'object', properties: {} }) as unknown) as Record<string, unknown>,
    }))

  const toolTrace: ToolTraceItem[] = []
  let usage = emptyUsage()
  let thinkingChars = 0
  let outputChars = 0
  let thinkingBuf = ''
  let lastEmitAt = 0
  let repairing = false

  const emitProgress = (phase: PiActivityState['phase'], force = false, log?: PiActivityLogItem) => {
    const now = Date.now()
    if (!force && !log && now - lastEmitAt < 350) return
    lastEmitAt = now
    options.onActivity?.({
      phase,
      thinkingLevel,
      thinkingChars,
      outputChars,
      thinkingPreview: thinkingBuf.slice(-260),
      log,
    })
  }

  const modeLabel =
    config.requestFrom === 'external'
      ? '外部 Agent（免配置接管）'
      : config.requestFrom === 'mcp'
        ? 'MCP 外部 Agent'
        : '本地 CLI 桥接'
  emitProgress('connecting', true, {
    at: Date.now(),
    kind: 'start',
    text: `发起${modeLabel}调用 · ${config.model}（上限 ${maxTokens} tok · 超时 ${timeoutSec}s）`,
  })

  const messages: ExternalMessage[] = [
    ...(options.historyMessages ?? []).map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: input },
  ]
  let activeTools = [...tools]
  let turnText = ''

  const executeOnce = async (currentPrompt: string) => {
    let loggedThinking = false
    let loggedStreaming = false
    try {
      const res = await hub.execute({
        config,
        system,
        prompt: currentPrompt,
        messages: [...messages],
        tools: toToolDefs(options.needsInputRead?.()
          ? activeTools.filter(tool => tool.name === 'read_task_file')
          : activeTools),
        maxTokens,
        thinkingLevel,
        temperature: options.temperature,
        timeoutSec,
        role: options.role,
        isolatedSubagent: options.isolatedSubagent,
        stepLabel: options.stepLabel,
        signal: bounded,
        onDelta: (delta) => {
          outputChars += delta.length
          if (!repairing) options.delta?.(delta)
          if (!loggedStreaming) {
            loggedStreaming = true
            emitProgress('streaming', true, {
              at: Date.now(),
              kind: 'streaming',
              text: repairing ? '开始输出自修复后的结构化结果' : `收到${modeLabel}流式输出`,
            })
          } else {
            emitProgress('streaming')
          }
        },
        onThinkingDelta: (td) => {
          thinkingChars += td.length
          thinkingBuf = (thinkingBuf + td).slice(-400)
          if (!loggedThinking) {
            loggedThinking = true
            emitProgress('thinking', true, {
              at: Date.now(),
              kind: 'thinking',
              text: `${modeLabel}进入思考推理阶段`,
            })
          } else {
            emitProgress('thinking')
          }
        },
        onStatus: (text) => {
          emitProgress('connecting', true, { at: Date.now(), kind: 'start', text: options.fileTask ? '外部文件任务执行中' : text })
        },
      })
      if (res.usage) {
        usage = mergeUsage(usage, {
          input: res.usage.input ?? 0,
          output: res.usage.output ?? 0,
          cacheRead: res.usage.cacheRead ?? 0,
          cacheWrite: res.usage.cacheWrite ?? 0,
          totalTokens:
            res.usage.totalTokens ??
            (res.usage.input ?? 0) + (res.usage.output ?? 0),
        })
      }
      return res
    } catch (err) {
      if (signal.aborted) signal.throwIfAborted()
      if (internalTimeout.aborted) {
        throw new Error(
          config.requestFrom === 'mcp' || config.requestFrom === 'external'
            ? `外部 Agent 接管任务超时（已超过 ${timeoutSec} 秒）：尚未收到本机桥接节点或 MCP Agent 的回复。请在本机运行 xuande-bridge，或在 Claude Code / Codex / Antigravity 中调用 model_task_wait 接单。`
            : `本地桥接模型响应超时（已超过 ${timeoutSec} 秒），可在「模型设置」中调高超时上限`,
        )
      }
      throw err
    }
  }

  let reminded = false
  for (let turn = 0; turn < maxTurns; turn++) {
    const res = await executeOnce(
      turn === 0
        ? input
        : messages
            .map((m) =>
              m.role === 'tool'
                ? `[Tool Result: ${m.toolName ?? 'tool'}]\n${m.content}`
                : `[${m.role}]\n${m.content}`,
            )
            .join('\n\n'),
    )
    turnText = res.text ?? ''
    const onlyInputRead = Boolean(options.needsInputRead?.())
    const calls =
      res.toolCalls?.filter((c) =>
        onlyInputRead ? c.name === 'read_task_file' && toolMap.has(c.name) : toolMap.has(c.name),
      ) ?? []
    if (!calls.length || activeTools.length === 0) {
      if (options.fileReminder && !reminded && turn + 1 < maxTurns) {
        bounded.throwIfAborted()
        reminded = true
        messages.push({ role: 'user', content: options.fileReminder() })
        continue
      }
      break
    }

    if (!options.fileTask && turnText.trim()) {
      messages.push({ role: 'assistant', content: turnText })
    }
    for (const call of calls) {
      const tool = toolMap.get(call.name)!
      const callStart = Date.now()
      options.onToolEvent?.({ phase: 'start', toolName: tool.name, args: call.arguments })
      emitProgress('tool', true)
      let isError = false
      let fullText = ''
      try {
        const result = await tool.execute(
          'ext_' + String(Date.now()) + '_' + Math.random().toString(36).slice(2, 6),
          call.arguments,
          bounded,
        )
        fullText = extractToolResultText(result)
      } catch (toolErr) {
        isError = true
        fullText = toolErr instanceof Error ? toolErr.message : String(toolErr)
      }
      const durationMs = Date.now() - callStart
      const summary = fullText.slice(0, 140)
      toolTrace.push({ toolName: tool.name, args: call.arguments, summary, isError, durationMs })
      options.onToolEvent?.({
        phase: 'end',
        toolName: tool.name,
        args: call.arguments,
        summary,
        isError,
      })
      messages.push({
        role: 'tool',
        toolName: tool.name,
        content: options.fileTask ? fullText : fullText.slice(0, 8000),
      })
    }
    if (options.shouldStopAfterTools?.()) break
    emitProgress('connecting', true)
  }

  if (options.fileTask) return { text: '', data: '' as T, toolTrace, usage }
  if (options.shouldStopAfterTools?.()) {
    const data = options.validate ? options.validate(turnText) : (turnText as unknown as T)
    return { text: turnText, data, toolTrace, usage }
  }

  if (!turnText.trim() && !(options.allowEmptyWithTools && toolTrace.length > 0)) {
    throw new Error(`${modeLabel}未返回有效文本，请检查外部 Agent 或本地桥接输出`)
  }

  if (!options.validate) {
    return { text: turnText, data: turnText as unknown as T, toolTrace, usage }
  }

  try {
    const data = options.validate(turnText)
    return { text: turnText, data, toolTrace, usage }
  } catch (firstErr) {
    repairing = true
    activeTools = []
    let lastErr: unknown = firstErr
    for (let repairPass = 1; repairPass <= 2; repairPass++) {
      const reason = lastErr instanceof Error ? lastErr.message : String(lastErr)
      emitProgress('repairing', true, {
        at: Date.now(),
        kind: 'repair',
        text: `结构化校验未通过（${reason.slice(0, 60)}），正在请求${modeLabel}修复（第 ${repairPass}/2 次）`,
      })
      messages.push({ role: 'assistant', content: turnText })
      const repairPrompt = `你的上一条回复未通过结构化校验（${reason}）。请严格仅输出一个完整闭合的合法纯 JSON，不要包裹 \`\`\`json 代码块，不要附带任何解释或多余文字，确保字符串内换行已转义为 \\n 且无尾逗号。`
      messages.push({ role: 'user', content: repairPrompt })
      const res = await executeOnce(
        input + '\n\n' + repairPrompt,
      )
      turnText = res.text ?? ''
      try {
        const data = options.validate(turnText)
        return { text: turnText, data, toolTrace, usage }
      } catch (nextErr) {
        lastErr = nextErr
      }
    }
    const finalReason = lastErr instanceof Error ? lastErr.message : String(lastErr)
    const snippet = turnText.trim().replace(/\s+/g, ' ').slice(0, 120)
    throw new Error(`${finalReason}${snippet ? `；返回开头片段：「${snippet}…」` : ''}`)
  }
}

export async function generate(
  config: ModelConfig,
  system: string,
  input: string,
  signal: AbortSignal,
  delta: (s: string) => void = () => {},
  maxTokens = 8192,
) {
  const { text } = await runAgent(config, system, input, signal, {
    delta,
    maxTokens,
    thinkingLevel: 'off',
  })
  return text
}
