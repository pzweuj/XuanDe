import { EventEmitter } from 'node:events'
import type { FastifyInstance } from 'fastify'
import type { IncomingMessage } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import type { ModelConfig, Settings, ThinkingLevel } from './settings.js'
import { id, IpRateLimiter, resolveClientIpFromHeaders, uid } from './util.js'

export interface ExternalToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ExternalToolCall {
  name: string
  arguments: Record<string, unknown>
}

export interface ExternalMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  toolName?: string
}

export interface ExternalModelRequest {
  config: ModelConfig
  system: string
  prompt: string
  messages: ExternalMessage[]
  tools: ExternalToolDef[]
  maxTokens: number
  thinkingLevel: ThinkingLevel
  temperature?: number
  timeoutSec: number
  role?: string
  isolatedSubagent?: boolean
  stepLabel?: string
  signal: AbortSignal
  onDelta?: (delta: string) => void
  onThinkingDelta?: (delta: string) => void
  onStatus?: (text: string) => void
}

export interface ExternalModelResult {
  text: string
  toolCalls?: ExternalToolCall[]
  usage?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    totalTokens?: number
  }
}

export interface ExternalTaskPublicView {
  taskId: string
  target: string
  model: string
  modelName: string
  role?: string
  isolatedSubagent?: boolean
  stepLabel?: string
  status: 'pending' | 'claimed'
  createdAt: number
  claimedAt: number | null
  claimedBy: string | null
  timeoutSec: number
  promptPreview: string
  toolCount: number
}

export interface ExternalTaskClaimPayload {
  taskId: string
  target: string
  model: string
  modelName: string
  role?: string
  isolatedSubagent?: boolean
  stepLabel?: string
  subagentHint?: string
  systemPrompt: string
  prompt: string
  messages: ExternalMessage[]
  tools: ExternalToolDef[]
  maxTokens: number
  thinkingLevel: ThinkingLevel
  temperature?: number
  timeoutSec: number
}

export interface McpSessionView {
  sessionId: string
  keyId: string
  keyName: string
  clientName: string
  clientVersion: string
  supportsSampling: boolean
  hasSseStream: boolean
  connectedAt: number
  lastSeenAt: number
}

export interface BridgeWorkerView {
  id: string
  workerId: string
  keyId: string
  keyName: string
  mode: 'claude' | 'codex' | 'openai' | 'custom'
  label: string
  models: string[]
  connectedAt: number
  lastSeenAt: number
  activeTasks: number
}

interface InternalMcpSession {
  sessionId: string
  keyId: string
  oauthClientId?: string
  keyName: string
  clientName: string
  clientVersion: string
  supportsSampling: boolean
  connectedAt: number
  lastSeenAt: number
  sendSse?: (payload: unknown) => boolean
  closeSse?: () => void
  pendingRequests: Map<
    string,
    {
      resolve: (result: unknown) => void
      reject: (err: Error) => void
    }
  >
}

interface InternalMcpTask {
  taskId: string
  target: string
  request: ExternalModelRequest
  status: 'pending' | 'claimed'
  createdAt: number
  claimedAt: number | null
  claimedBy: string | null
  claimedKeyId: string | null
  claimedSessionId: string | null
  accumulatedText: string
  resolve: (res: ExternalModelResult) => void
  reject: (err: Error) => void
  cleanup: () => void
}

interface BridgePendingHttp {
  kind: 'http'
  onFailure: (err: Error) => void
  resolve: (res: Response) => void
  reject: (err: Error) => void
  stream?: ReadableStreamDefaultController<Uint8Array>
  cleanup: () => void
}

interface BridgePendingAgent {
  kind: 'agent'
  request: ExternalModelRequest
  accumulatedText: string
  resolve: (res: ExternalModelResult) => void
  reject: (err: Error) => void
  cleanup: () => void
}

interface InternalBridgeWorker {
  id: string
  workerId: string
  keyId: string
  keyName: string
  mode: 'claude' | 'codex' | 'openai' | 'custom'
  label: string
  models: string[]
  connectedAt: number
  lastSeenAt: number
  socket: WebSocket
  pending: Map<string, BridgePendingHttp | BridgePendingAgent>
}

const bridgeHelloSchema = z.object({
  type: z.literal('hello'),
  key: z.string().trim().min(1).max(256).optional(),
  workerId: z.string().trim().min(1).max(120).default('default'),
  mode: z.enum(['claude', 'codex', 'openai', 'custom']).default('claude'),
  label: z.string().trim().max(240).optional(),
  models: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
})

const bridgeFrameSchema = z.discriminatedUnion('type', [
  bridgeHelloSchema,
  z.object({ id: uid, type: z.literal('start'), status: z.number().int().min(200).max(599) }),
  z.object({ id: uid, type: z.literal('chunk'), text: z.string() }),
  z.object({ id: uid, type: z.literal('end') }),
  z.object({ id: uid, type: z.literal('delta'), text: z.string() }),
  z.object({ id: uid, type: z.literal('thinking'), text: z.string() }),
  z.object({ id: uid, type: z.literal('status'), text: z.string().max(500) }),
  z.object({
    id: uid,
    type: z.literal('done'),
    text: z.string().optional(),
    toolCalls: z
      .array(
        z.object({
          name: z.string().min(1).max(120),
          arguments: z.record(z.string(), z.unknown()).default({}),
        }),
      )
      .optional(),
    usage: z
      .object({
        input: z.number().nonnegative().optional(),
        output: z.number().nonnegative().optional(),
        totalTokens: z.number().nonnegative().optional(),
      })
      .optional(),
  }),
  z.object({ id: uid, type: z.literal('error'), message: z.string().max(2000) }),
])

export function parseExternalTarget(url: string, fallback = 'default'): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'mcp:' || parsed.protocol === 'bridge:' || parsed.protocol === 'external:') {
      return (parsed.hostname || fallback).toLowerCase()
    }
  } catch {
    // ignore
  }
  return fallback
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim())
}

function extractBearer(headers: IncomingMessage['headers']): string {
  const auth = headers.authorization
  if (typeof auth === 'string') {
    const m = auth.match(/^Bearer\s+(.+)$/i)
    if (m) return m[1].trim()
  }
  const alt = headers['x-xuande-key']
  if (typeof alt === 'string' && alt.trim()) return alt.trim()
  return ''
}

const MAX_PENDING_BRIDGE_SOCKETS = 20
const MAX_PENDING_BRIDGE_PER_IP = 4
const MAX_BRIDGE_WORKERS = 32
const MAX_MCP_SESSIONS = 200
const MAX_STREAM_BUFFER_BYTES = 8 * 1024 * 1024
const MAX_ACCUMULATED_TEXT_CHARS = 4 * 1024 * 1024
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

export function isValidMcpSessionId(sessionId: string): boolean {
  return SAFE_SESSION_ID_RE.test(sessionId)
}

export class ExternalModelHub {
  readonly events = new EventEmitter()
  private sessions = new Map<string, InternalMcpSession>()
  private mcpTasks = new Map<string, InternalMcpTask>()
  private waiters: Array<{
    target: string
    keyId: string | null
    sessionId: string | null
    wake: (task: InternalMcpTask) => void
    abort: () => void
  }> = []
  private workers = new Map<string, InternalBridgeWorker>()
  private pendingBridgeSockets = 0
  private pendingBridgeByIp = new Map<string, number>()
  private bridgeAuthLimiter = new IpRateLimiter({
    windowMs: 60_000,
    max: 20,
    banMs: 60_000,
    maxEntries: 500,
  })
  private wss: WebSocketServer | null = null
  private sweepTimer: ReturnType<typeof setInterval> | null = null

  constructor() {
    this.events.setMaxListeners(100)
    this.sweepTimer = setInterval(() => this.sweepIdleSessions(), 5 * 60_000)
    this.sweepTimer.unref?.()
  }

  private sweepIdleSessions(maxIdleMs = 4 * 60 * 60_000) {
    const cutoff = Date.now() - maxIdleMs
    for (const [sid, s] of this.sessions) {
      if (!s.sendSse && s.pendingRequests.size === 0 && s.lastSeenAt < cutoff) {
        this.removeMcpSession(sid)
      }
    }
  }

  private requeueTasksFor(predicate: (t: InternalMcpTask) => boolean) {
    let changed = false
    for (const task of this.mcpTasks.values()) {
      if (task.status !== 'claimed' || !predicate(task)) continue
      task.status = 'pending'
      task.claimedAt = null
      task.claimedBy = null
      task.claimedKeyId = null
      task.claimedSessionId = null
      task.accumulatedText = ''
      task.request.onStatus?.('原认领的外部 MCP 会话已离线，任务已重新入队等待接单…')
      const waiterIdx = this.waiters.findIndex((w) => this.targetMatches(task.target, w.target))
      if (waiterIdx >= 0) {
        const [waiter] = this.waiters.splice(waiterIdx, 1)
        waiter.wake(task)
      }
      changed = true
    }
    if (changed) this.events.emit('change')
  }

  // ==================== MCP Session Management ====================

  registerMcpSession(opts: {
    sessionId: string
    keyId: string
    oauthClientId?: string
    keyName: string
    clientName?: string
    clientVersion?: string
    supportsSampling?: boolean
  }): boolean {
    const now = Date.now()
    const existing = this.sessions.get(opts.sessionId)
    if (existing) {
      if (existing.keyId !== opts.keyId) return false
      existing.lastSeenAt = now
      if (!existing.oauthClientId && opts.oauthClientId) existing.oauthClientId = opts.oauthClientId
      if (opts.clientName) existing.clientName = opts.clientName
      if (opts.clientVersion) existing.clientVersion = opts.clientVersion
      if (opts.supportsSampling !== undefined) existing.supportsSampling = opts.supportsSampling
      return true
    }
      this.sessions.set(opts.sessionId, {
      sessionId: opts.sessionId,
      keyId: opts.keyId,
      ...(opts.oauthClientId ? { oauthClientId: opts.oauthClientId } : {}),
      keyName: opts.keyName,
      clientName: opts.clientName || 'MCP Client',
      clientVersion: opts.clientVersion || '',
      supportsSampling: Boolean(opts.supportsSampling),
      connectedAt: now,
      lastSeenAt: now,
      pendingRequests: new Map(),
    })
    if (this.sessions.size > MAX_MCP_SESSIONS) {
      const idleOldest = [...this.sessions.values()]
        .filter((s) => s.sessionId !== opts.sessionId && !s.sendSse && s.pendingRequests.size === 0)
        .sort((a, b) => a.lastSeenAt - b.lastSeenAt)
      for (const old of idleOldest) {
        if (this.sessions.size <= MAX_MCP_SESSIONS) break
        this.removeMcpSession(old.sessionId)
      }
    }
    this.events.emit('change')
    return true
  }

  checkMcpSessionOwnership(
    sessionId: string,
    keyId: string,
    oauthClientId?: string,
  ): 'ok' | 'stale_same_client' | 'forbidden' {
    const s = this.sessions.get(sessionId)
    if (!s || s.keyId === keyId) return 'ok'
    if (s.oauthClientId && oauthClientId && s.oauthClientId === oauthClientId) {
      return 'stale_same_client'
    }
    return 'forbidden'
  }

  isMcpSessionOwnedBy(sessionId: string, keyId: string): boolean {
    const s = this.sessions.get(sessionId)
    return !s || s.keyId === keyId
  }

  touchMcpSession(sessionId: string) {
    const s = this.sessions.get(sessionId)
    if (s) s.lastSeenAt = Date.now()
  }

  attachMcpSse(sessionId: string, sendSse: (payload: unknown) => boolean, closeSse: () => void, keyId?: string) {
    const s = this.sessions.get(sessionId)
    if (!s) return false
    if (keyId && s.keyId !== keyId) return false
    s.closeSse?.()
    s.sendSse = sendSse
    s.closeSse = closeSse
    s.lastSeenAt = Date.now()
    this.events.emit('change')
    return true
  }

  detachMcpSse(sessionId: string) {
    const s = this.sessions.get(sessionId)
    if (!s) return
    s.sendSse = undefined
    s.closeSse = undefined
    for (const [reqId, pending] of s.pendingRequests) {
      pending.reject(new Error('MCP 客户端 SSE 通道已断开'))
      s.pendingRequests.delete(reqId)
    }
    this.events.emit('change')
  }

  private abortWaiters(predicate: (w: (typeof this.waiters)[number]) => boolean) {
    const keep: typeof this.waiters = []
    const drop: typeof this.waiters = []
    for (const w of this.waiters) {
      if (predicate(w)) drop.push(w)
      else keep.push(w)
    }
    this.waiters = keep
    for (const w of drop) w.abort()
  }

  removeMcpSession(sessionId: string, keyId?: string): boolean {
    const s = this.sessions.get(sessionId)
    if (!s) return false
    if (keyId && s.keyId !== keyId) return false
    s.closeSse?.()
    for (const [, pending] of s.pendingRequests) {
      pending.reject(new Error('MCP 会话已关闭'))
    }
    s.pendingRequests.clear()
    this.sessions.delete(sessionId)
    this.abortWaiters((w) => w.sessionId === sessionId)
    this.requeueTasksFor((t) => t.claimedSessionId === sessionId)
    this.events.emit('change')
    return true
  }

  handleMcpClientResponse(
    sessionId: string,
    msg: { id?: string | number; result?: unknown; error?: { code?: number; message?: string } },
  ): boolean {
    const s = this.sessions.get(sessionId)
    if (!s || msg.id === undefined || msg.id === null) return false
    const key = String(msg.id)
    const pending = s.pendingRequests.get(key)
    if (!pending) return false
    s.pendingRequests.delete(key)
    s.lastSeenAt = Date.now()
    if (msg.error) {
      pending.reject(new Error(msg.error.message || `MCP Sampling 错误 (${msg.error.code ?? -1})`))
    } else {
      pending.resolve(msg.result)
    }
    return true
  }

  disconnectKey(keyId: string) {
    // Abort waiters for the revoked key BEFORE requeuing tasks so revoked clients never receive tasks.
    this.abortWaiters((w) => w.keyId === keyId)
    for (const s of [...this.sessions.values()]) {
      if (s.keyId === keyId) this.removeMcpSession(s.sessionId)
    }
    this.requeueTasksFor((t) => t.claimedKeyId === keyId)
    for (const w of [...this.workers.values()]) {
      if (w.keyId === keyId) {
        try {
          w.socket.close(4001, 'MCP Key revoked')
        } catch {
          w.socket.terminate()
        }
      }
    }
    this.events.emit('change')
  }

  private notifySseSessions(notification: Record<string, unknown>) {
    for (const s of this.sessions.values()) {
      if (s.sendSse) {
        try {
          s.sendSse(notification)
        } catch {
          // ignore broken pipe
        }
      }
    }
  }

  private findSamplingSession(target: string): InternalMcpSession | undefined {
    const candidates = [...this.sessions.values()].filter((s) => s.supportsSampling && s.sendSse)
    if (!candidates.length) return undefined
    if (target !== 'default') {
      const exact = candidates.find(
        (s) =>
          s.clientName.toLowerCase().includes(target) || s.keyName.toLowerCase().includes(target),
      )
      if (exact) return exact
    }
    return candidates.sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0]
  }

  private async tryMcpSampling(
    session: InternalMcpSession,
    req: ExternalModelRequest,
  ): Promise<ExternalModelResult> {
    if (!session.sendSse) throw new Error('MCP SSE 通道未连接')
    const rpcId = 'sampling_' + id()
    const messages = req.messages.length
      ? req.messages.map((m) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: {
            type: 'text',
            text:
              m.role === 'tool'
                ? `[Tool Result: ${m.toolName ?? 'tool'}]\n${m.content}`
                : m.content,
          },
        }))
      : [{ role: 'user', content: { type: 'text', text: req.prompt } }]

    const payload = {
      jsonrpc: '2.0',
      id: rpcId,
      method: 'sampling/createMessage',
      params: {
        messages,
        ...(req.tools.some(t => t.name === 'read_task_file') ? {
          tools: req.tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters })),
          toolChoice: { mode: 'required' },
        } : {}),
        systemPrompt: req.system,
        maxTokens: req.maxTokens,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        modelPreferences:
          req.config.model && req.config.model !== 'default' && req.config.model !== 'auto'
            ? { hints: [{ name: req.config.model }] }
            : undefined,
      },
    }

    req.onStatus?.(`通过 MCP Sampling 向 ${session.clientName} 发起采样请求`)

    return new Promise<ExternalModelResult>((resolve, reject) => {
      const onAbort = () => {
        session.pendingRequests.delete(rpcId)
        reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      if (req.signal.aborted) return onAbort()
      req.signal.addEventListener('abort', onAbort, { once: true })
      session.pendingRequests.set(rpcId, {
        resolve: (result: unknown) => {
          req.signal.removeEventListener('abort', onAbort)
          const r = result as {
            content?: { type?: string; text?: string } | Array<{ type?: string; text?: string }>
          }
          if (req.tools.some(t => t.name === 'read_task_file')) {
            const blocks = Array.isArray(r?.content) ? r.content : [r?.content]
            const toolCalls: ExternalToolCall[] = []
            for (const block of blocks) {
              const call = block as { type?: string, name?: string, input?: Record<string, unknown> }
              if (call?.type === 'tool_use' && call.name && call.input) {
                toolCalls.push({ name: call.name, arguments: call.input })
              }
            }
            resolve({ text: '', toolCalls })
            return
          }
          let text = ''
          if (Array.isArray(r?.content)) {
            text = r.content
              .filter((c) => c?.type === 'text' && typeof c.text === 'string')
              .map((c) => c.text)
              .join('')
          } else if (r?.content && typeof r.content.text === 'string') {
            text = r.content.text
          }
          if (text) req.onDelta?.(text)
          resolve({ text })
        },
        reject: (err) => {
          req.signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      })
      const ok = session.sendSse?.(payload)
      if (!ok) {
        req.signal.removeEventListener('abort', onAbort)
        session.pendingRequests.delete(rpcId)
        reject(new Error('向 MCP 客户端发送 Sampling 请求失败'))
      }
    })
  }

  // ==================== MCP External Agent Task Queue ====================

  private targetMatches(taskTarget: string, workerTarget: string): boolean {
    const t = (taskTarget || 'default').toLowerCase()
    const w = (workerTarget || 'default').toLowerCase()
    if (w === '*' || w === 'all') return true
    if (t === 'default') return true
    return t === w
  }

  private toClaimPayload(task: InternalMcpTask): ExternalTaskClaimPayload {
    const isolated = Boolean(task.request.isolatedSubagent)
    const msgs = task.request.messages
    const dupSingleMessage =
      Array.isArray(msgs) && msgs.length === 1 && msgs[0].content === task.request.prompt
    return {
      taskId: task.taskId,
      target: task.target,
      model: task.request.config.model,
      modelName: task.request.config.name,
      ...(task.request.role ? { role: task.request.role } : {}),
      ...(task.request.isolatedSubagent !== undefined ? { isolatedSubagent: isolated } : {}),
      ...(task.request.stepLabel ? { stepLabel: task.request.stepLabel } : {}),
      ...(isolated
        ? {
            subagentHint:
              '防剧透隔离子任务：请用干净无历史子 Agent，仅传本任务 systemPrompt 与 prompt。',
          }
        : {}),
      systemPrompt: task.request.system,
      prompt: task.request.prompt,
      messages: dupSingleMessage ? [] : msgs,
      tools: task.request.tools,
      maxTokens: task.request.maxTokens,
      thinkingLevel: task.request.thinkingLevel,
      temperature: task.request.temperature,
      timeoutSec: task.request.timeoutSec,
    }
  }

  listPendingMcpTasks(target?: string): ExternalTaskPublicView[] {
    const cleanTarget = target?.trim().toLowerCase()
    return [...this.mcpTasks.values()]
      .filter((t) => (!cleanTarget ? true : this.targetMatches(t.target, cleanTarget)))
      .map((t) => ({
        taskId: t.taskId,
        target: t.target,
        model: t.request.config.model,
        modelName: t.request.config.name,
        ...(t.request.role ? { role: t.request.role } : {}),
        ...(t.request.isolatedSubagent !== undefined ? { isolatedSubagent: t.request.isolatedSubagent } : {}),
        ...(t.request.stepLabel ? { stepLabel: t.request.stepLabel } : {}),
        status: t.status,
        createdAt: t.createdAt,
        claimedAt: t.claimedAt,
        claimedBy: t.claimedBy,
        timeoutSec: t.request.timeoutSec,
        promptPreview: t.request.prompt.slice(0, 220),
        toolCount: t.request.tools.length,
      }))
  }

  claimMcpTask(
    taskId: string,
    claimedBy: string,
    owner?: { keyId?: string; sessionId?: string },
  ): ExternalTaskClaimPayload | null {
    const task = this.mcpTasks.get(taskId)
    if (!task) return null
    const sameOwner =
      task.claimedKeyId === (owner?.keyId ?? null) &&
      task.claimedSessionId === (owner?.sessionId ?? '')
    if (task.status === 'claimed' && !sameOwner) return null
    task.status = 'claimed'
    task.claimedAt = Date.now()
    task.claimedBy = claimedBy
    task.claimedKeyId = owner?.keyId ?? null
    task.claimedSessionId = owner?.sessionId ?? ''
    task.request.onStatus?.(`外部 MCP Agent（${claimedBy}）已认领推理任务`)
    this.events.emit('change')
    return this.toClaimPayload(task)
  }

  async waitForMcpTask(opts: {
    target?: string
    claimedBy: string
    keyId?: string
    sessionId?: string
    waitMs?: number
    signal?: AbortSignal
  }): Promise<ExternalTaskClaimPayload | null> {
    const target = (opts.target || 'default').trim().toLowerCase()
    const waitMs = Math.max(0, Math.min(55_000, Math.round(opts.waitMs ?? 20_000)))
    const normSessionId = opts.sessionId ?? ''

    // Immediately claim an already-queued matching task if available.
    for (const task of this.mcpTasks.values()) {
      if (task.status === 'pending' && this.targetMatches(task.target, target)) {
        task.status = 'claimed'
        task.claimedAt = Date.now()
        task.claimedBy = opts.claimedBy
        task.claimedKeyId = opts.keyId ?? null
        task.claimedSessionId = normSessionId
        task.request.onStatus?.(`外部 MCP Agent（${opts.claimedBy}）已认领推理任务`)
        this.events.emit('change')
        return this.toClaimPayload(task)
      }
    }

    if (waitMs === 0) return null

    return new Promise<ExternalTaskClaimPayload | null>((resolve) => {
      let settled = false
      const cleanup = () => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
      }
      const abortWaiter = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
        cleanup()
        resolve(null)
      }
      const waiter = {
        target,
        keyId: opts.keyId ?? null,
        sessionId: normSessionId || null,
        abort: abortWaiter,
        wake: (task: InternalMcpTask) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          opts.signal?.removeEventListener('abort', onAbort)
          task.status = 'claimed'
          task.claimedAt = Date.now()
          task.claimedBy = opts.claimedBy
          task.claimedKeyId = opts.keyId ?? null
          task.claimedSessionId = normSessionId
          task.request.onStatus?.(`外部 MCP Agent（${opts.claimedBy}）已认领推理任务`)
          this.events.emit('change')
          resolve(this.toClaimPayload(task))
        },
      }
      const onAbort = abortWaiter
      const timer = setTimeout(abortWaiter, waitMs)
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }

  private isTaskOwner(task: InternalMcpTask, owner?: { keyId?: string; sessionId?: string }): boolean {
    if (task.status !== 'claimed') return false
    if (!owner) return true
    if (!task.claimedKeyId || !owner.keyId || task.claimedKeyId !== owner.keyId) return false
    return (task.claimedSessionId ?? '') === (owner.sessionId ?? '')
  }

  reportMcpTaskProgress(
    taskId: string,
    opts: { delta?: string; thinkingDelta?: string; status?: string },
    owner?: { keyId?: string; sessionId?: string },
  ): boolean {
    const task = this.mcpTasks.get(taskId)
    if (!task) return false
    if (!this.isTaskOwner(task, owner)) return false
    if (opts.delta) {
      if (task.accumulatedText.length + opts.delta.length > MAX_ACCUMULATED_TEXT_CHARS) {
        return false
      }
      task.accumulatedText += opts.delta
      task.request.onDelta?.(opts.delta)
    }
    if (opts.thinkingDelta) {
      task.request.onThinkingDelta?.(opts.thinkingDelta)
    }
    if (opts.status) {
      task.request.onStatus?.(opts.status)
    }
    return true
  }

  submitMcpTaskResult(
    taskId: string,
    opts: {
      text?: string
      toolCalls?: ExternalToolCall[]
      error?: string
      usage?: ExternalModelResult['usage']
    },
    owner?: { keyId?: string; sessionId?: string },
  ): { ok: boolean; message: string } {
    const task = this.mcpTasks.get(taskId)
    if (!task) {
      return { ok: false, message: '未找到待处理的推理任务（可能已超时、已取消或已提交）' }
    }
    if (!this.isTaskOwner(task, owner)) {
      return { ok: false, message: '无权提交由其他会话或 MCP Key 认领的推理任务' }
    }
    this.mcpTasks.delete(taskId)
    task.cleanup()
    this.events.emit('change')

    if (opts.error && opts.error.trim()) {
      task.reject(new Error(`外部 MCP Agent 返回错误：${opts.error.trim()}`))
      return { ok: true, message: '已提交错误状态并通知 XuanDe' }
    }

    let finalText = typeof opts.text === 'string' ? opts.text : ''
    if (!finalText && task.accumulatedText) {
      finalText = task.accumulatedText
    } else if (finalText && !task.accumulatedText) {
      task.request.onDelta?.(finalText)
    } else if (finalText && task.accumulatedText && finalText.startsWith(task.accumulatedText)) {
      const rem = finalText.slice(task.accumulatedText.length)
      if (rem) task.request.onDelta?.(rem)
    }

    task.resolve({
      text: finalText,
      toolCalls: opts.toolCalls?.length ? opts.toolCalls : undefined,
      usage: opts.usage,
    })
    return { ok: true, message: '结果已提交给 XuanDe，工作流将继续推进' }
  }

  private enqueueMcpTask(req: ExternalModelRequest): Promise<ExternalModelResult> {
    const target = parseExternalTarget(req.config.url, 'default')
    const taskId = id()
    return new Promise<ExternalModelResult>((resolve, reject) => {
      const onAbort = () => {
        if (!this.mcpTasks.has(taskId)) return
        this.mcpTasks.delete(taskId)
        this.events.emit('change')
        reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      if (req.signal.aborted) return onAbort()
      req.signal.addEventListener('abort', onAbort, { once: true })

      const task: InternalMcpTask = {
        taskId,
        target,
        request: req,
        status: 'pending',
        createdAt: Date.now(),
        claimedAt: null,
        claimedBy: null,
        claimedKeyId: null,
        claimedSessionId: null,
        accumulatedText: '',
        resolve,
        reject,
        cleanup: () => {
          req.signal.removeEventListener('abort', onAbort)
        },
      }
      this.mcpTasks.set(taskId, task)

      // Wake an already waiting MCP agent immediately if one matches.
      const waiterIdx = this.waiters.findIndex((w) => this.targetMatches(target, w.target))
      if (waiterIdx >= 0) {
        const [waiter] = this.waiters.splice(waiterIdx, 1)
        waiter.wake(task)
      } else {
        req.onStatus?.(`等待外部 MCP Agent（目标 ${target}）调用 model_task_wait 接单…`)
        this.notifySseSessions({
          jsonrpc: '2.0',
          method: 'notifications/message',
          params: {
            level: 'info',
            logger: 'xuande.model_tasks',
            data: {
              event: 'model_task_queued',
              taskId,
              target,
              model: req.config.model,
              modelName: req.config.name,
            },
          },
        })
      }
      this.events.emit('change')
    })
  }

  // ==================== Local CLI / OpenAI Bridge WebSocket ====================

  private resolveBridgeClientIp(req: IncomingMessage): string {
    return resolveClientIpFromHeaders(
      req.socket?.remoteAddress || 'unknown',
      req.headers['x-forwarded-for'],
    )
  }

  installBridgeWebSocket(app: FastifyInstance, settings: Settings) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 })
    this.wss = wss

    app.server.on('upgrade', (req, socket, head) => {
      const parsed = URL.parse(req.url || '/', 'http://localhost')
      if (!parsed || parsed.pathname !== '/api/mcp/bridge') return
      if (typeof req.headers.origin === 'string' && req.headers.origin.trim()) {
        const origin = URL.parse(req.headers.origin.trim())
        if (
          !origin ||
          !['http:', 'https:'].includes(origin.protocol) ||
          origin.host !== req.headers.host
        ) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
      }
      const clientIp = this.resolveBridgeClientIp(req)
      if (this.bridgeAuthLimiter.isBlocked(clientIp)) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const token = extractBearer(req.headers)
      if (token) {
        const keyInfo = settings.authenticateMcpKey(token)
        if (!keyInfo) {
          this.bridgeAuthLimiter.record(clientIp)
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        this.bridgeAuthLimiter.reset(clientIp)
        if (this.workers.size >= MAX_BRIDGE_WORKERS) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          this.attachBridgeSocket(ws, keyInfo, settings, clientIp)
        })
        return
      }
      const ipPending = this.pendingBridgeByIp.get(clientIp) ?? 0
      if (this.pendingBridgeSockets >= MAX_PENDING_BRIDGE_SOCKETS || ipPending >= MAX_PENDING_BRIDGE_PER_IP) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      // Allow deferred authentication in the first `hello` frame so keys do not leak into URL query logs.
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachBridgeSocket(ws, null, settings, clientIp)
      })
    })

    app.addHook('preClose', async () => {
      for (const ws of wss.clients) ws.terminate()
      wss.close()
    })
  }

  private attachBridgeSocket(
    socket: WebSocket,
    initialKeyInfo: { id: string; name: string; prefix: string } | null,
    settings: Settings,
    clientIp = 'unknown',
  ) {
    const connId = id()
    let authenticatedKey = initialKeyInfo
    let worker: InternalBridgeWorker | null = null
    let isPendingAuth = !initialKeyInfo
    if (isPendingAuth) {
      this.pendingBridgeSockets++
      this.pendingBridgeByIp.set(clientIp, (this.pendingBridgeByIp.get(clientIp) ?? 0) + 1)
    }

    const releasePendingAuth = () => {
      if (!isPendingAuth) return
      isPendingAuth = false
      this.pendingBridgeSockets = Math.max(0, this.pendingBridgeSockets - 1)
      const cur = (this.pendingBridgeByIp.get(clientIp) ?? 1) - 1
      if (cur <= 0) this.pendingBridgeByIp.delete(clientIp)
      else this.pendingBridgeByIp.set(clientIp, cur)
    }

    const registerWorker = (keyInfo: { id: string; name: string; prefix: string }) => {
      if (worker) return worker
      if (this.workers.size >= MAX_BRIDGE_WORKERS) {
        try {
          socket.close(1013, 'Too many bridge workers')
        } catch {
          socket.terminate()
        }
        return null
      }
      const now = Date.now()
      worker = {
        id: connId,
        workerId: 'default',
        keyId: keyInfo.id,
        keyName: keyInfo.name,
        mode: 'claude',
        label: keyInfo.name,
        models: [],
        connectedAt: now,
        lastSeenAt: now,
        socket,
        pending: new Map(),
      }
      this.workers.set(connId, worker)
      this.events.emit('change')
      return worker
    }

    if (authenticatedKey) {
      if (!registerWorker(authenticatedKey)) return
    }

    // Require hello-frame authentication within 5s when no header key was supplied.
    const authTimer = authenticatedKey
      ? null
      : setTimeout(() => {
          if (!authenticatedKey) {
            try {
              socket.close(4001, 'Authentication timeout')
            } catch {
              socket.terminate()
            }
          }
        }, 5_000)

    let alive = true
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate()
      alive = false
      socket.ping()
    }, 20_000)
    socket.on('pong', () => {
      alive = true
      if (worker) worker.lastSeenAt = Date.now()
    })
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      clearInterval(heartbeat)
      if (authTimer) clearTimeout(authTimer)
      releasePendingAuth()
      if (!worker) return
      this.workers.delete(connId)
      const err = new Error('本地桥接连接已断开，请确认本机 xuande-bridge 正在运行后重试')
      for (const [, p] of worker.pending) {
        p.cleanup()
        if (p.kind === 'http') {
          p.onFailure(err)
          if (p.stream) p.stream.error(err)
          else p.reject(err)
        } else {
          p.reject(err)
        }
      }
      worker.pending.clear()
      this.events.emit('change')
    })

    socket.on('message', (raw) => {
      let frame: z.infer<typeof bridgeFrameSchema>
      try {
        frame = bridgeFrameSchema.parse(JSON.parse(raw.toString()))
      } catch {
        socket.close(1008, 'Invalid bridge frame')
        return
      }
      if (frame.type === 'hello') {
        if (!authenticatedKey) {
          if (this.bridgeAuthLimiter.isBlocked(clientIp)) {
            socket.close(4001, 'Too many failed authentication attempts')
            return
          }
          const verified = frame.key ? settings.authenticateMcpKey(frame.key) : null
          if (!verified) {
            this.bridgeAuthLimiter.record(clientIp)
            socket.close(4001, 'Unauthorized')
            return
          }
          this.bridgeAuthLimiter.reset(clientIp)
          authenticatedKey = verified
          releasePendingAuth()
          if (authTimer) clearTimeout(authTimer)
        }
        const activeWorker = registerWorker(authenticatedKey)
        if (!activeWorker) return
        activeWorker.lastSeenAt = Date.now()
        activeWorker.workerId = frame.workerId.toLowerCase()
        activeWorker.mode = frame.mode
        activeWorker.label = frame.label || `${frame.mode} (${frame.workerId})`
        activeWorker.models = frame.models ?? []
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              type: 'ready',
              id: connId,
              workerId: activeWorker.workerId,
              mode: activeWorker.mode,
            }),
          )
        }
        this.events.emit('change')
        return
      }

      if (!worker) {
        socket.close(4001, 'Unauthorized')
        return
      }
      const activeWorker = worker
      activeWorker.lastSeenAt = Date.now()

      const pending = activeWorker.pending.get(frame.id)
      if (!pending) return

      if (pending.kind === 'http') {
        if (frame.type === 'error') {
          activeWorker.pending.delete(frame.id)
          pending.cleanup()
          const err = new Error(frame.message)
          pending.onFailure(err)
          if (pending.stream) pending.stream.error(err)
          else pending.reject(err)
        } else if (frame.type === 'start' && !pending.stream) {
          if ([204, 205, 304].includes(frame.status)) {
            activeWorker.pending.delete(frame.id)
            pending.cleanup()
            const err = new Error('本地桥接网关未返回内容')
            pending.onFailure(err)
            pending.reject(err)
            return
          }
          const data = new ReadableStream<Uint8Array>(
            {
              start(controller) {
                pending.stream = controller
              },
              cancel() {
                activeWorker.pending.delete(frame.id)
                pending.cleanup()
                if (socket.readyState === WebSocket.OPEN) {
                  socket.send(JSON.stringify({ type: 'cancel', id: frame.id }))
                }
              },
            },
            new ByteLengthQueuingStrategy({ highWaterMark: MAX_STREAM_BUFFER_BYTES }),
          )
          pending.resolve(
            new Response(data, {
              status: frame.status,
              headers: {
                'Content-Type': frame.status < 300 ? 'text/event-stream' : 'application/json',
              },
            }),
          )
        } else if (frame.type === 'chunk' && pending.stream) {
          const chunkBuf = Buffer.from(frame.text)
          if (pending.stream.desiredSize !== null && pending.stream.desiredSize - chunkBuf.byteLength < -MAX_STREAM_BUFFER_BYTES) {
            activeWorker.pending.delete(frame.id)
            pending.cleanup()
            const err = new Error('本地桥接响应流积压超限，已中止')
            pending.onFailure(err)
            try { pending.stream.error(err) } catch {}
            return
          }
          try { pending.stream.enqueue(chunkBuf) } catch {
            activeWorker.pending.delete(frame.id)
            pending.cleanup()
          }
        } else if (frame.type === 'end' && pending.stream) {
          worker.pending.delete(frame.id)
          pending.cleanup()
          try { pending.stream.close() } catch {}
        }
        return
      }

      // Agent CLI task frames
      if (frame.type === 'delta') {
        if (pending.accumulatedText.length + frame.text.length > MAX_ACCUMULATED_TEXT_CHARS) {
          worker.pending.delete(frame.id)
          pending.cleanup()
          pending.reject(new Error('本地桥接输出超出大小上限'))
          this.events.emit('change')
          return
        }
        pending.accumulatedText += frame.text
        pending.request.onDelta?.(frame.text)
      } else if (frame.type === 'thinking') {
        pending.request.onThinkingDelta?.(frame.text)
      } else if (frame.type === 'status') {
        pending.request.onStatus?.(frame.text)
      } else if (frame.type === 'done') {
        worker.pending.delete(frame.id)
        pending.cleanup()
        let finalText = typeof frame.text === 'string' ? frame.text : ''
        if (!finalText && pending.accumulatedText) {
          finalText = pending.accumulatedText
        } else if (finalText && !pending.accumulatedText) {
          pending.request.onDelta?.(finalText)
        } else if (
          finalText &&
          pending.accumulatedText &&
          finalText.startsWith(pending.accumulatedText)
        ) {
          const rem = finalText.slice(pending.accumulatedText.length)
          if (rem) pending.request.onDelta?.(rem)
        }
        pending.resolve({
          text: finalText,
          toolCalls: frame.toolCalls?.length ? frame.toolCalls : undefined,
          usage: frame.usage,
        })
        this.events.emit('change')
      } else if (frame.type === 'error') {
        worker.pending.delete(frame.id)
        pending.cleanup()
        pending.reject(new Error(frame.message))
        this.events.emit('change')
      }
    })
  }

  private findBridgeWorker(config: ModelConfig, wantOpenAi: boolean): InternalBridgeWorker | undefined {
    const live = [...this.workers.values()].filter((w) => w.socket.readyState === WebSocket.OPEN)
    if (!live.length) return undefined
    const target = parseExternalTarget(config.url, 'default')
    // Never dispatch http_request frames to CLI workers.
    const candidates = wantOpenAi ? live.filter((w) => w.mode === 'openai') : live
    if (!candidates.length) return undefined
    const matched =
      target === 'default'
        ? candidates
        : candidates.filter((w) => w.workerId === target || w.mode === target)
    const list = matched.length ? matched : target === 'default' ? candidates : []
    if (!list.length) return undefined
    // Pick least loaded worker
    return list.sort((a, b) => a.pending.size - b.pending.size || b.lastSeenAt - a.lastSeenAt)[0]
  }

  resolveBridgeFetch(
    config: ModelConfig,
    onFailure: (err: Error) => void,
  ): typeof fetch | null {
    if (config.requestFrom !== 'bridge') return null
    const httpTarget = isHttpUrl(config.url)
    const worker = this.findBridgeWorker(config, httpTarget)
    if (!httpTarget && worker?.mode !== 'openai') return null
    if (!worker) {
      throw new Error(
        `本地桥接未连接（目标 ${config.url}）。请在本机启动 xuande-bridge（--mode openai）并保持在线`,
      )
    }
    return async (input, init) => {
      const request = new Request(input, init)
      const body = await request.text()
      const signal = request.signal
      signal.throwIfAborted()
      const rid = id()
      return new Promise<Response>((resolve, reject) => {
        const cleanup = () => {
          signal.removeEventListener('abort', cancel)
        }
        const cancel = () => {
          const entry = worker.pending.get(rid)
          worker.pending.delete(rid)
          cleanup()
          if (worker.socket.readyState === WebSocket.OPEN) {
            worker.socket.send(JSON.stringify({ type: 'cancel', id: rid }))
          }
          if (signal.aborted) {
            if (entry?.kind === 'http' && entry.stream) entry.stream.error(signal.reason)
            reject(signal.reason)
          }
        }
        if (worker.socket.readyState !== WebSocket.OPEN) {
          const err = new Error('本地桥接连接已断开，请重新启动 xuande-bridge')
          onFailure(err)
          reject(err)
          return
        }
        signal.addEventListener('abort', cancel, { once: true })
        worker.pending.set(rid, {
          kind: 'http',
          onFailure,
          resolve,
          reject,
          cleanup,
        })
        worker.socket.send(
          JSON.stringify({
            type: 'http_request',
            id: rid,
            gatewayId: config.gatewayId,
            url: config.url,
            protocol: config.protocol,
            body,
          }),
        )
      })
    }
  }

  private executeOnBridgeWorker(
    worker: InternalBridgeWorker,
    req: ExternalModelRequest,
  ): Promise<ExternalModelResult> {
    const rid = id()
    return new Promise<ExternalModelResult>((resolve, reject) => {
      const cleanup = () => {
        req.signal.removeEventListener('abort', cancel)
      }
      const cancel = () => {
        if (!worker.pending.has(rid)) return
        worker.pending.delete(rid)
        cleanup()
        if (worker.socket.readyState === WebSocket.OPEN) {
          worker.socket.send(JSON.stringify({ type: 'cancel', id: rid }))
        }
        this.events.emit('change')
        reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      if (req.signal.aborted) return cancel()
      if (worker.socket.readyState !== WebSocket.OPEN) {
        reject(new Error('本地桥接连接已断开，请确认 xuande-bridge 在线后重试'))
        return
      }
      req.signal.addEventListener('abort', cancel, { once: true })
      worker.pending.set(rid, {
        kind: 'agent',
        request: req,
        accumulatedText: '',
        resolve,
        reject,
        cleanup,
      })
      req.onStatus?.(`已派发至本地桥接节点 ${worker.label}（${worker.mode}）`)
      worker.socket.send(
        JSON.stringify({
          type: 'agent_task',
          id: rid,
          model: req.config.model === 'external-agent' ? 'default' : req.config.model,
          role: req.role,
          isolatedSubagent: req.isolatedSubagent,
          stepLabel: req.stepLabel,
          system: req.system,
          prompt: req.prompt,
          messages: req.messages,
          tools: req.tools,
          maxTokens: req.maxTokens,
          thinkingLevel: req.thinkingLevel,
          temperature: req.temperature,
          timeoutSec: req.timeoutSec,
        }),
      )
      this.events.emit('change')
    })
  }

  private findCliBridgeWorker(target: string): InternalBridgeWorker | undefined {
    const live = [...this.workers.values()].filter(
      (w) => w.socket.readyState === WebSocket.OPEN && w.mode !== 'openai',
    )
    if (!live.length) return undefined
    const matched =
      target === 'default'
        ? live
        : live.filter((w) => w.workerId === target || w.mode === target)
    const list = matched.length ? matched : target === 'default' ? live : []
    if (!list.length) return undefined
    return list.sort((a, b) => a.pending.size - b.pending.size || b.lastSeenAt - a.lastSeenAt)[0]
  }

  /**
   * Checks whether an external model target has a live executor that can fulfill a task
   * without deadlocking on the caller's own MCP session (used by MCP workflow tools).
   */
  hasImmediateExecutor(config: ModelConfig, excludeSessionId?: string): boolean {
    const mode = config.requestFrom
    if (mode !== 'mcp' && mode !== 'bridge' && mode !== 'external') return true
    const target = parseExternalTarget(config.url, 'default')
    if (mode === 'bridge') {
      return Boolean(this.findBridgeWorker(config, isHttpUrl(config.url)))
    }
    if (mode === 'external' && this.findCliBridgeWorker(target)) {
      return true
    }
    const sampling = this.findSamplingSession(target)
    if (sampling && sampling.sessionId !== excludeSessionId) {
      return true
    }
    return this.waiters.some(
      (w) =>
        this.targetMatches(target, w.target) &&
        (!excludeSessionId || !w.sessionId || w.sessionId !== excludeSessionId),
    )
  }

  // ==================== Unified External Execution Entry ====================

  async execute(req: ExternalModelRequest): Promise<ExternalModelResult> {
    if (req.config.requestFrom === 'bridge') {
      const worker = this.findBridgeWorker(req.config, false)
      if (!worker) {
        const target = parseExternalTarget(req.config.url, 'default')
        throw new Error(
          `本地 CLI 桥接节点「${target}」未连接。请在本机运行 xuande-bridge（--worker ${target}）后再试`,
        )
      }
      return this.executeOnBridgeWorker(worker, req)
    }

    if (req.config.requestFrom === 'external') {
      const target = parseExternalTarget(req.config.url, 'default')
      const cliWorker = this.findCliBridgeWorker(target)
      if (cliWorker) {
        return this.executeOnBridgeWorker(cliWorker, req)
      }
      const samplingSession = this.findSamplingSession(target)
      if (samplingSession) {
        try {
          return await this.tryMcpSampling(samplingSession, req)
        } catch (err) {
          if (req.signal.aborted) throw err
          req.onStatus?.('MCP Sampling 未完成，已自动转入外部 Agent 接单队列…')
        }
      }
      return this.enqueueMcpTask(req)
    }

    if (req.config.requestFrom === 'mcp') {
      const target = parseExternalTarget(req.config.url, 'default')
      const samplingSession = this.findSamplingSession(target)
      if (samplingSession) {
        try {
          return await this.tryMcpSampling(samplingSession, req)
        } catch (err) {
          if (req.signal.aborted) throw err
          // Fall through to universal MCP task queue if client declined/failed sampling
          req.onStatus?.('MCP Sampling 未完成，已转入外部 Agent 接单队列…')
        }
      }
      return this.enqueueMcpTask(req)
    }

    throw new Error(`不支持的外部模型模式：${String(req.config.requestFrom)}`)
  }

  // ==================== Live Diagnostics Snapshot ====================

  getStatusSnapshot() {
    const sessions: McpSessionView[] = [...this.sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      keyId: s.keyId,
      keyName: s.keyName,
      clientName: s.clientName,
      clientVersion: s.clientVersion,
      supportsSampling: s.supportsSampling,
      hasSseStream: Boolean(s.sendSse),
      connectedAt: s.connectedAt,
      lastSeenAt: s.lastSeenAt,
    }))
    const workers: BridgeWorkerView[] = [...this.workers.values()].map((w) => ({
      id: w.id,
      workerId: w.workerId,
      keyId: w.keyId,
      keyName: w.keyName,
      mode: w.mode,
      label: w.label,
      models: w.models,
      connectedAt: w.connectedAt,
      lastSeenAt: w.lastSeenAt,
      activeTasks: w.pending.size,
    }))
    return {
      sessions,
      workers,
      pendingTasks: this.listPendingMcpTasks(),
    }
  }

  close() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    for (const [, task] of this.mcpTasks) {
      task.cleanup()
      task.reject(new Error('服务已关闭'))
    }
    this.mcpTasks.clear()
    for (const s of [...this.sessions.values()]) {
      this.removeMcpSession(s.sessionId)
    }
    for (const w of [...this.workers.values()]) {
      w.socket.terminate()
    }
    this.workers.clear()
    this.wss?.close()
    this.wss = null
  }
}
