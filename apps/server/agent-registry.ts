import { EventEmitter } from 'node:events'
import type {
  PiActivityLogItem,
  PiActivityUpdate,
  TokenUsage,
  ToolTraceItem,
} from './runtime-pi.js'
import type { WorkflowScheduler } from './scheduler.js'
import { DEFAULT_GATEWAY_CONCURRENCY, type Role, type Settings, type ThinkingLevel } from './settings.js'
import type { Book, Library } from './storage.js'
import { id } from './util.js'

export type AgentSourceKind = 'workflow' | 'chief_chat' | 'organizer' | 'legacy_job'
export type AgentRunStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'
export type AgentRunPhase =
  | 'queued'
  | 'connecting'
  | 'thinking'
  | 'tool'
  | 'streaming'
  | 'repairing'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export interface AgentRuntimeItem {
  id: string
  source: AgentSourceKind
  status: AgentRunStatus
  phase: AgentRunPhase
  bookId: string
  bookTitle: string
  chapterId: string
  chapterTitle: string
  volumeName: string
  role: Role
  roleLabel: string
  workflowKind: string
  workflowLabel: string
  taskLabel: string
  graphId?: string
  nodeKey?: string
  jobId?: string
  multiNodeWorkflow?: boolean
  canCancel: boolean
  canRetry: boolean
  gatewayId: string
  gatewayName: string
  model: string
  protocol: string
  thinkingLevel?: ThinkingLevel
  timeoutSec?: number
  thinkingChars: number
  outputChars: number
  thinkingPreview: string
  toolDesc: string
  usage?: TokenUsage
  error: string
  events: PiActivityLogItem[]
  toolTrace: ToolTraceItem[]
  startedAt: number
  queuedAt?: number
  runningAt?: number
  finishedAt?: number
  updatedAt: number
}

export interface GatewaySlotItem {
  id: string
  name: string
  active: number
  limit: number
  queued: number
}

export interface AgentRuntimeSummary {
  runningCount: number
  queuedCount: number
  activeCount: number
  activeBookCount: number
  recentFailedCount: number
  latestFailureAt: number
  serverTime: number
}

export interface AgentRuntimeSnapshot {
  summary: AgentRuntimeSummary
  gateways: GatewaySlotItem[]
  active: AgentRuntimeItem[]
  recent: AgentRuntimeItem[]
}

export interface RegisterAgentInput {
  source: AgentSourceKind
  book: Book
  chapterId?: string
  role: Role
  workflowKind: string
  taskLabel?: string
  graphId?: string
  nodeKey?: string
  jobId?: string
  multiNodeWorkflow?: boolean
  canCancel?: boolean
  gatewayKey: string
  model: string
  protocol: string
  thinkingLevel?: ThinkingLevel
  timeoutSec?: number
  initialPhase?: 'queued' | 'connecting'
  initialEventText?: string
}

export interface AgentHandle {
  readonly id: string
  setPhase: (
    phase: AgentRunPhase,
    patch?: Partial<Pick<AgentRuntimeItem, 'taskLabel' | 'toolDesc' | 'model' | 'thinkingLevel'>>,
  ) => void
  onActivity: (evt: PiActivityUpdate) => void
  onToolStart: (toolName: string, args: unknown, desc: string) => void
  onToolEnd: (toolName: string, args: unknown, summary: string, isError: boolean) => void
  pushEvent: (item: PiActivityLogItem) => void
  finish: (
    status: 'done' | 'failed' | 'cancelled',
    extra?: { error?: string; usage?: TokenUsage; outputChars?: number },
  ) => void
}

export const ROLE_LABELS: Record<Role, string> = {
  chief: '主编',
  planner: '策划',
  writer: '执笔',
  continuity: '连续性审稿',
  editor: '文学审稿',
  archivist: '归档',
  organizer: '收件箱整理',
}

export const WORKFLOW_LABELS: Record<string, string> = {
  draft_generate: '章节起草',
  annotations_review: '章节双审稿',
  revise_local: '局部精修',
  revise_chapter: '整章修订',
  complete_archive: '后台归档入库',
  blueprint: '立项蓝图',
  blueprint_outlines: '批量分章小纲',
  blueprint_generate: '立项蓝图',
  batch_outlines: '批量分章小纲',
  chief_chat: '主编对话',
  organizer: '收件箱整理',
  coordinate: '主编统筹',
  discuss: '主编讨论',
  plan: '分场策划',
  write: '正文起草',
  rewrite: '整章重写',
  revise: '定点修改',
  adjust_length: '篇幅调整',
  review: '双审稿',
  archive: '章节归档',
  curate: '资产入库',
}

export const RETRYABLE_WORKFLOW_KINDS = new Set([
  'complete_archive',
  'annotations_review',
  'draft_generate',
  'revise_local',
  'revise_chapter',
])

const MAX_RECENT_ITEMS = 50
const MAX_EVENTS_PER_ITEM = 40
const MAX_TOOL_TRACE_PER_ITEM = 40

function safeRole(raw: string): Role {
  return raw in ROLE_LABELS ? (raw as Role) : 'chief'
}

export function workflowLabel(kind: string): string {
  return WORKFLOW_LABELS[kind] ?? (kind || '工作流任务')
}

export function canRetryItem(
  source: AgentSourceKind,
  workflowKind: string,
  status: AgentRunStatus,
  chapterId: string,
): boolean {
  if (status !== 'failed' && status !== 'cancelled' && status !== 'interrupted') return false
  if (source === 'workflow') {
    return Boolean(chapterId) && RETRYABLE_WORKFLOW_KINDS.has(workflowKind)
  }
  if (source === 'legacy_job') {
    return Boolean(chapterId)
  }
  return false
}

export class AgentRegistry {
  readonly events = new EventEmitter()
  private active = new Map<string, AgentRuntimeItem>()
  private recent: AgentRuntimeItem[] = []
  private cancelHandlers = new Map<string, () => boolean>()

  constructor(
    private readonly settings: Settings,
    private readonly scheduler: WorkflowScheduler,
  ) {
    this.events.setMaxListeners(100)
    this.scheduler.gatewayPool.events.on('change', () => {
      this.emitChange(true)
    })
  }

  private emitChange(urgent: boolean) {
    this.events.emit('change', { urgent })
  }

  private resolveGatewayName(gatewayKey: string): string {
    if (!gatewayKey) return '默认网关'
    try {
      const gws = this.settings.list().gateways
      const hit = gws.find(
        (g) => String(g.id ?? '') === gatewayKey || String(g.url ?? '') === gatewayKey,
      )
      if (hit) return String(hit.name ?? gatewayKey)
    } catch {
      // ignore if settings db is closed during shutdown
    }
    return gatewayKey.length > 28 ? gatewayKey.slice(0, 28) + '…' : gatewayKey
  }

  private resolveChapterMeta(book: Book, chapterId?: string): {
    chapterId: string
    chapterTitle: string
    volumeName: string
  } {
    if (!chapterId) return { chapterId: '', chapterTitle: '', volumeName: '' }
    try {
      const ch = book.chapter(chapterId)
      return { chapterId: ch.id, chapterTitle: ch.title, volumeName: ch.volume }
    } catch {
      return { chapterId, chapterTitle: '', volumeName: '' }
    }
  }

  register(input: RegisterAgentInput, cancelFn?: () => boolean): AgentHandle {
    const entryId = id()
    const now = Date.now()
    const chMeta = this.resolveChapterMeta(input.book, input.chapterId)
    const initialPhase = input.initialPhase ?? 'queued'
    const roleLabel = ROLE_LABELS[input.role] ?? input.role
    const wfLabel = workflowLabel(input.workflowKind)

    const item: AgentRuntimeItem = {
      id: entryId,
      source: input.source,
      status: initialPhase === 'queued' ? 'queued' : 'running',
      phase: initialPhase,
      bookId: input.book.bookId,
      bookTitle: input.book.title,
      chapterId: chMeta.chapterId,
      chapterTitle: chMeta.chapterTitle,
      volumeName: chMeta.volumeName,
      role: input.role,
      roleLabel,
      workflowKind: input.workflowKind,
      workflowLabel: wfLabel,
      taskLabel: input.taskLabel?.trim() || wfLabel,
      graphId: input.graphId,
      nodeKey: input.nodeKey,
      jobId: input.jobId,
      multiNodeWorkflow: Boolean(input.multiNodeWorkflow),
      canCancel: Boolean(input.canCancel ?? cancelFn),
      canRetry: false,
      gatewayId: input.gatewayKey,
      gatewayName: this.resolveGatewayName(input.gatewayKey),
      model: input.model,
      protocol: input.protocol,
      thinkingLevel: input.thinkingLevel,
      timeoutSec: input.timeoutSec,
      thinkingChars: 0,
      outputChars: 0,
      thinkingPreview: '',
      toolDesc: '',
      error: '',
      events: [
        {
          at: now,
          kind: 'start',
          text:
            input.initialEventText ??
            (initialPhase === 'queued'
              ? `已进入队列，等待网关槽位（${roleLabel} · ${input.model}）`
              : `开始执行（${roleLabel} · ${input.model}）`),
        },
      ],
      toolTrace: [],
      startedAt: now,
      ...(initialPhase === 'queued' ? { queuedAt: now } : { runningAt: now }),
      updatedAt: now,
    }

    this.active.set(entryId, item)
    if (cancelFn) {
      this.cancelHandlers.set(entryId, cancelFn)
    }
    this.emitChange(true)

    let settled = false

    const pushLog = (ev: PiActivityLogItem) => {
      item.events.push(ev)
      if (item.events.length > MAX_EVENTS_PER_ITEM) {
        item.events.splice(0, item.events.length - MAX_EVENTS_PER_ITEM)
      }
    }

    return {
      id: entryId,
      setPhase: (phase, patch) => {
        if (settled) return
        const prevPhase = item.phase
        const nowTs = Date.now()
        item.phase = phase
        if (phase !== 'queued') {
          item.status = 'running'
          if (!item.runningAt) item.runningAt = nowTs
        }
        if (patch?.taskLabel !== undefined) item.taskLabel = patch.taskLabel
        if (patch?.toolDesc !== undefined) item.toolDesc = patch.toolDesc
        if (patch?.model !== undefined) item.model = patch.model
        if (patch?.thinkingLevel !== undefined) item.thinkingLevel = patch.thinkingLevel
        item.updatedAt = nowTs
        if (prevPhase === 'queued' && phase === 'connecting') {
          pushLog({
            at: item.updatedAt,
            kind: 'start',
            text: `已获取网关槽位，连接模型 ${item.model}…`,
          })
        }
        this.emitChange(prevPhase !== phase || patch?.toolDesc !== undefined)
      },
      onActivity: (evt) => {
        if (settled) return
        const prevPhase = item.phase
        const nowTs = Date.now()
        item.phase = evt.phase
        if (evt.phase !== 'queued' && item.status === 'queued') {
          item.status = 'running'
        }
        if (evt.phase !== 'queued' && !item.runningAt) {
          item.runningAt = nowTs
        }
        if (evt.thinkingLevel !== undefined) item.thinkingLevel = evt.thinkingLevel
        if (evt.thinkingChars !== undefined) item.thinkingChars = evt.thinkingChars
        if (evt.outputChars !== undefined) item.outputChars = evt.outputChars
        if (evt.thinkingPreview !== undefined) item.thinkingPreview = evt.thinkingPreview
        if (evt.log) pushLog(evt.log)
        item.updatedAt = nowTs
        const urgent = prevPhase !== evt.phase || Boolean(evt.log && evt.log.kind !== 'thinking')
        this.emitChange(urgent)
      },
      onToolStart: (toolName, _args, desc) => {
        if (settled) return
        const nowTs = Date.now()
        item.status = 'running'
        if (!item.runningAt) item.runningAt = nowTs
        item.phase = 'tool'
        item.toolDesc = desc || toolName
        item.updatedAt = nowTs
        pushLog({
          at: item.updatedAt,
          kind: 'tool',
          text: desc || `调用工具：${toolName}`,
        })
        this.emitChange(true)
      },
      onToolEnd: (toolName, args, summary, isError) => {
        if (settled) return
        item.toolDesc = ''
        item.toolTrace.push({
          toolName,
          args,
          summary,
          isError,
        })
        if (item.toolTrace.length > MAX_TOOL_TRACE_PER_ITEM) {
          item.toolTrace.splice(0, item.toolTrace.length - MAX_TOOL_TRACE_PER_ITEM)
        }
        item.updatedAt = Date.now()
        this.emitChange(true)
      },
      pushEvent: (ev) => {
        if (settled) return
        pushLog(ev)
        item.updatedAt = Date.now()
        this.emitChange(true)
      },
      finish: (status, extra) => {
        if (settled) return
        settled = true
        const finishedAt = Date.now()
        item.status = status
        item.phase = status
        item.toolDesc = ''
        item.canCancel = false
        item.canRetry = canRetryItem(item.source, item.workflowKind, status, item.chapterId)
        item.finishedAt = finishedAt
        item.updatedAt = finishedAt
        if (extra?.usage) item.usage = extra.usage
        if (extra?.outputChars !== undefined) item.outputChars = extra.outputChars
        if (extra?.error) item.error = extra.error
        if (status === 'done') {
          pushLog({ at: finishedAt, kind: 'done', text: '执行完成' })
        } else if (status === 'cancelled') {
          pushLog({ at: finishedAt, kind: 'error', text: extra?.error || '已中止执行' })
        } else {
          pushLog({
            at: finishedAt,
            kind: 'error',
            text: extra?.error ? `执行异常：${extra.error.slice(0, 160)}` : '执行异常',
          })
        }
        this.active.delete(entryId)
        this.cancelHandlers.delete(entryId)
        this.pushRecent(item)
        this.emitChange(true)
      },
    }
  }

  private pushRecent(item: AgentRuntimeItem) {
    this.recent.unshift(item)
    if (this.recent.length > MAX_RECENT_ITEMS) {
      this.recent.length = MAX_RECENT_ITEMS
    }
  }

  cancel(entryId: string): boolean {
    const fn = this.cancelHandlers.get(entryId)
    if (!fn) return false
    try {
      return Boolean(fn())
    } catch {
      return false
    }
  }

  getItem(entryId: string): AgentRuntimeItem | undefined {
    return this.active.get(entryId) ?? this.recent.find((r) => r.id === entryId)
  }

  /**
   * Hydrate recent terminal workflow runs across books from SQLite at startup
   * so users can still inspect recent completions/failures/interruptions after a restart.
   */
  hydrateFromLibrary(library: Library) {
    const books = library.list().slice(0, 30)
    const collected: AgentRuntimeItem[] = []
    for (const summary of books) {
      try {
        const b = library.get(String(summary.id))
        const chapterMap = new Map(b.chapters().map((c) => [c.id, c]))
        const graphRows = b.db
          .prepare(
            `SELECT id, book_id, chapter, kind, status, summary_json, created, updated
             FROM workflow_graphs
             WHERE status IN ('done','failed','cancelled','interrupted')
             ORDER BY updated DESC
             LIMIT 10`,
          )
          .all()
        if (!graphRows.length) continue
        const nodeStmt = b.db.prepare(
          `SELECT id, node_key, role, label, status, error, call_ids_json, started_at, finished_at
           FROM workflow_nodes
           WHERE graph_id=?
           ORDER BY rowid ASC`,
        )
        const callStmt = b.db.prepare('SELECT profile FROM calls WHERE id=?')
        for (const gr of graphRows) {
          const graphId = String(gr.id)
          const graphStatusRaw = String(gr.status)
          const graphStatus: 'done' | 'failed' | 'cancelled' | 'interrupted' =
            graphStatusRaw === 'done' ||
            graphStatusRaw === 'failed' ||
            graphStatusRaw === 'cancelled' ||
            graphStatusRaw === 'interrupted'
              ? graphStatusRaw
              : 'done'
          const kind = String(gr.kind)
          const cid = String(gr.chapter ?? '')
          const ch = cid ? chapterMap.get(cid) : undefined
          let graphSummary: Record<string, unknown> = {}
          try {
            graphSummary = JSON.parse(String(gr.summary_json || '{}'))
          } catch {}
          const nodeRows = nodeStmt.all(graphId)
          const executedNodes = nodeRows.filter(
            (n) => n.started_at !== null || String(n.status) === 'failed' || String(n.status) === 'done',
          )
          const picked = executedNodes.length ? executedNodes : nodeRows.slice(0, 1)
          for (const nr of picked) {
            const nodeStatusRaw = String(nr.status)
            const status: 'done' | 'failed' | 'cancelled' | 'interrupted' =
              nodeStatusRaw === 'done'
                ? 'done'
                : nodeStatusRaw === 'failed'
                  ? 'failed'
                  : graphStatus
            const role = safeRole(String(nr.role ?? 'chief'))
            let model = ''
            let protocol = ''
            let gatewayId = ''
            let usage: TokenUsage | undefined
            let thinkingChars = 0
            let outputChars = 0
            let events: PiActivityLogItem[] = []
            try {
              const callIds = JSON.parse(String(nr.call_ids_json || '[]')) as number[]
              const lastCallId = callIds[callIds.length - 1]
              if (typeof lastCallId === 'number') {
                const callRow = callStmt.get(lastCallId)
                if (callRow) {
                  const prof = JSON.parse(String(callRow.profile || '{}')) as Record<string, unknown>
                  model = String(prof.model ?? '')
                  protocol = String(prof.protocol ?? '')
                  gatewayId = String(prof.gatewayUrl ?? '')
                  if (prof.usage && typeof prof.usage === 'object') {
                    usage = prof.usage as TokenUsage
                  }
                  thinkingChars = Number(prof.thinkingChars ?? 0) || 0
                  outputChars = Number(prof.outputChars ?? 0) || 0
                  if (Array.isArray(prof.activityEvents)) {
                    events = (prof.activityEvents as PiActivityLogItem[]).slice(-MAX_EVENTS_PER_ITEM)
                  }
                }
              }
            } catch {}

            const startedAt = Number(nr.started_at ?? gr.created ?? Date.now())
            const finishedAt = Number(nr.finished_at ?? gr.updated ?? startedAt)
            const errorText = String(nr.error || (status !== 'done' ? (graphSummary.error ?? '') : ''))
            collected.push({
              id: `hist:${graphId}:${String(nr.node_key)}`,
              source: 'workflow',
              status,
              phase: status,
              bookId: b.bookId,
              bookTitle: b.title,
              chapterId: ch?.id ?? cid,
              chapterTitle: ch?.title ?? '',
              volumeName: ch?.volume ?? '',
              role,
              roleLabel: ROLE_LABELS[role],
              workflowKind: kind,
              workflowLabel: workflowLabel(kind),
              taskLabel: String(nr.label || workflowLabel(kind)),
              graphId,
              nodeKey: String(nr.node_key),
              multiNodeWorkflow: nodeRows.length > 1,
              canCancel: false,
              canRetry: canRetryItem('workflow', kind, status, ch?.id ?? cid),
              gatewayId,
              gatewayName: gatewayId ? this.resolveGatewayName(gatewayId) : '',
              model,
              protocol,
              thinkingChars,
              outputChars,
              thinkingPreview: '',
              toolDesc: '',
              usage,
              error: errorText,
              events,
              toolTrace: [],
              startedAt,
              finishedAt,
              updatedAt: finishedAt,
            })
          }
        }
      } catch {
        // skip unreadable book during startup hydration
      }
    }
    collected.sort((a, b) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt))
    this.recent = collected.slice(0, MAX_RECENT_ITEMS)
  }

  getGateways(): GatewaySlotItem[] {
    const poolSnapshots = this.scheduler.gatewayPool.snapshot()
    const poolByKey = new Map(poolSnapshots.map((s) => [s.gatewayKey, s]))
    const matchedKeys = new Set<string>()
    const result: GatewaySlotItem[] = []

    try {
      const configured = this.settings.list().gateways
      for (const gw of configured) {
        const gwId = String(gw.id ?? '')
        const gwUrl = String(gw.url ?? '')
        const gwName = String(gw.name ?? gwId)
        const gwLimit = Number(gw.maxConcurrency ?? DEFAULT_GATEWAY_CONCURRENCY) || DEFAULT_GATEWAY_CONCURRENCY
        const byId = poolByKey.get(gwId)
        const byUrl = !byId ? poolByKey.get(gwUrl) : undefined
        const hit = byId ?? byUrl
        if (byId) matchedKeys.add(gwId)
        if (byUrl) matchedKeys.add(gwUrl)
        result.push({
          id: gwId,
          name: gwName,
          active: hit?.active ?? 0,
          limit: hit?.limit ?? gwLimit,
          queued: hit?.queued ?? 0,
        })
      }
    } catch {
      // ignore if settings unavailable
    }

    for (const s of poolSnapshots) {
      if (matchedKeys.has(s.gatewayKey)) continue
      result.push({
        id: s.gatewayKey,
        name: this.resolveGatewayName(s.gatewayKey),
        active: s.active,
        limit: s.limit,
        queued: s.queued,
      })
    }

    return result
  }

  getSummary(): AgentRuntimeSummary {
    let runningCount = 0
    let queuedCount = 0
    const books = new Set<string>()
    for (const item of this.active.values()) {
      books.add(item.bookId)
      if (item.status === 'queued' || item.phase === 'queued') queuedCount++
      else runningCount++
    }
    let recentFailedCount = 0
    let latestFailureAt = 0
    for (const item of this.recent) {
      if (item.status === 'failed' || item.status === 'interrupted') {
        recentFailedCount++
        const ts = item.finishedAt ?? item.updatedAt
        if (ts > latestFailureAt) latestFailureAt = ts
      }
    }
    return {
      runningCount,
      queuedCount,
      activeCount: runningCount + queuedCount,
      activeBookCount: books.size,
      recentFailedCount,
      latestFailureAt,
      serverTime: Date.now(),
    }
  }

  getSnapshot(): AgentRuntimeSnapshot {
    const active = [...this.active.values()].sort((a, b) => b.startedAt - a.startedAt)
    return {
      summary: this.getSummary(),
      gateways: this.getGateways(),
      active,
      recent: this.recent.slice(),
    }
  }
}
