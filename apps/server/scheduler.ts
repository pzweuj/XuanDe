import { EventEmitter } from 'node:events'
import { DEFAULT_GATEWAY_CONCURRENCY } from './settings.js'
import type { Book } from './storage.js'
import { fail, id, transaction, uid } from './util.js'

export type WorkflowNodeStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped'
export type WorkflowGraphStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'

export interface WorkflowNodeLiveState {
  phase?:
    | 'queued'
    | 'connecting'
    | 'thinking'
    | 'tool'
    | 'streaming'
    | 'repairing'
    | 'done'
    | 'failed'
    | 'cancelled'
  model?: string
  thinkingLevel?: string
  thinkingChars?: number
  outputChars?: number
  toolDesc?: string
  stepLabel?: string
  updatedAt?: number
}

export interface WorkflowNodeRecord {
  id: string
  graphId: string
  nodeKey: string
  role: string
  label: string
  dependsOn: string[]
  status: WorkflowNodeStatus
  inputSummary: string
  result: Record<string, unknown>
  error: string
  callIds: number[]
  startedAt: number | null
  finishedAt: number | null
  liveActivity?: string
  liveState?: WorkflowNodeLiveState
}

export interface WorkflowGraphRecord {
  id: string
  bookId: string
  chapter: string
  kind: string
  status: WorkflowGraphStatus
  input: Record<string, unknown>
  summary: Record<string, unknown>
  created: number
  updated: number
  nodes: WorkflowNodeRecord[]
}

export interface NodeContext {
  graphId: string
  graphKind: string
  nodeKey: string
  nodeLabel: string
  nodeCount: number
  signal: AbortSignal
  results: ReadonlyMap<string, Record<string, unknown>>
  setInputSummary: (text: string) => void
  setActivity: (text: string) => void
  setLiveState: (patch: Partial<WorkflowNodeLiveState>) => void
  recordCallId: (callId: number) => void
  skipNode: (nodeKey: string, reason?: string) => void
  withGatewaySlot: <T>(
    gatewayId: string,
    maxConcurrency: number | undefined,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>
}

export interface WorkflowNodeSpec {
  nodeKey: string
  role: string
  label: string
  dependsOn?: string[]
  inputSummary?: string
  /** Optional condition evaluated right before execution; return false to skip node cleanly. */
  shouldRun?: (ctx: { results: ReadonlyMap<string, Record<string, unknown>> }) => boolean | string
  run: (ctx: NodeContext) => Promise<Record<string, unknown> | void>
}

export interface WorkflowGraphSpec {
  kind: string
  chapter?: string
  input?: Record<string, unknown>
  /** Acquire exclusive chapter write lock during graph execution (chapter:write:<bookId>:<cid>). */
  chapterWriteLock?: string
  nodes: WorkflowNodeSpec[]
  onComplete?: (
    results: ReadonlyMap<string, Record<string, unknown>>,
    nodes: WorkflowNodeRecord[],
  ) => Record<string, unknown> | void
}

interface SemaphoreBucket {
  active: number
  limit: number
  pumpScheduled?: boolean
  waiters: Array<{
    resolve: (release: (deferPump?: boolean) => void) => void
    reject: (err: unknown) => void
    signal?: AbortSignal
    onAbort?: () => void
  }>
}

export interface GatewaySlotSnapshot {
  gatewayKey: string
  active: number
  limit: number
  queued: number
}

/**
 * Per-gateway concurrency semaphore so parallel review/draft/rewrite nodes
 * never trigger upstream API rate limits (429).
 */
export class GatewaySemaphorePool {
  readonly events = new EventEmitter()
  private buckets = new Map<string, SemaphoreBucket>()

  constructor() {
    this.events.setMaxListeners(50)
  }

  private notify() {
    this.events.emit('change')
  }

  async acquire(
    gatewayKey: string,
    maxConcurrency = DEFAULT_GATEWAY_CONCURRENCY,
    signal?: AbortSignal,
  ): Promise<(deferPump?: boolean) => void> {
    signal?.throwIfAborted()
    const key = gatewayKey || 'default'
    const limit = Math.max(1, Math.min(32, Math.round(maxConcurrency || DEFAULT_GATEWAY_CONCURRENCY)))
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { active: 0, limit, waiters: [] }
      this.buckets.set(key, bucket)
    } else {
      const raised = limit > bucket.limit
      bucket.limit = limit
      if (raised && bucket.active < bucket.limit && bucket.waiters.length > 0) {
        this.pump(key, bucket)
      }
    }

    const makeRelease = (b: SemaphoreBucket) => {
      let released = false
      return (deferPump = false) => {
        if (released) return
        released = true
        b.active = Math.max(0, b.active - 1)
        if (deferPump && b.waiters.length > 0) {
          this.schedulePump(key, b)
        } else {
          this.pump(key, b)
        }
        this.notify()
      }
    }

    if (bucket.active < bucket.limit && bucket.waiters.length === 0) {
      bucket.active++
      this.notify()
      return makeRelease(bucket)
    }

    return new Promise<(deferPump?: boolean) => void>((resolve, reject) => {
      const waiter: SemaphoreBucket['waiters'][number] = {
        resolve,
        reject,
        signal,
      }
      if (signal) {
        const onAbort = () => {
          const idx = bucket!.waiters.indexOf(waiter)
          if (idx >= 0) bucket!.waiters.splice(idx, 1)
          if (bucket!.active === 0 && bucket!.waiters.length === 0) {
            this.buckets.delete(key)
          } else if (bucket!.active < bucket!.limit && bucket!.waiters.length > 0) {
            this.schedulePump(key, bucket!)
          }
          this.notify()
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      bucket!.waiters.push(waiter)
      this.notify()
    })
  }

  private schedulePump(key: string, bucket: SemaphoreBucket) {
    if (bucket.pumpScheduled) return
    bucket.pumpScheduled = true
    setImmediate(() => {
      bucket.pumpScheduled = false
      if (this.buckets.get(key) !== bucket) return
      this.pump(key, bucket)
      this.notify()
    })
  }

  private pump(key: string, bucket: SemaphoreBucket) {
    while (bucket.active < bucket.limit && bucket.waiters.length > 0) {
      const next = bucket.waiters.shift()!
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort)
      }
      if (next.signal?.aborted) continue
      bucket.active++
      let released = false
      const release = (deferPump = false) => {
        if (released) return
        released = true
        bucket.active = Math.max(0, bucket.active - 1)
        if (deferPump && bucket.waiters.length > 0) {
          this.schedulePump(key, bucket)
        } else {
          this.pump(key, bucket)
        }
        this.notify()
      }
      next.resolve(release)
    }
    if (bucket.active === 0 && bucket.waiters.length === 0) {
      this.buckets.delete(key)
    }
  }

  async run<T>(
    gatewayKey: string,
    maxConcurrency: number | undefined,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const release = await this.acquire(gatewayKey, maxConcurrency, signal)
    let errored = false
    try {
      signal?.throwIfAborted()
      return await fn()
    } catch (err) {
      errored = true
      throw err
    } finally {
      release(errored)
    }
  }

  activeCount(gatewayKey: string) {
    return this.buckets.get(gatewayKey || 'default')?.active ?? 0
  }

  snapshot(): GatewaySlotSnapshot[] {
    const out: GatewaySlotSnapshot[] = []
    for (const [gatewayKey, bucket] of this.buckets.entries()) {
      if (bucket.active > 0 || bucket.waiters.length > 0) {
        out.push({
          gatewayKey,
          active: bucket.active,
          limit: bucket.limit,
          queued: bucket.waiters.length,
        })
      }
    }
    return out
  }
}

/**
 * Fine-grained resource lock (replaces global `this.tail` lock).
 * Allows different chapters and independent operations to execute concurrently,
 * while ensuring exclusive write access per resource key (e.g. `chapter:write:<bookId>:<cid>`).
 */
export class ResourceLockManager {
  private queues = new Map<string, Promise<void>>()

  async acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted()
    const prev = this.queues.get(key) ?? Promise.resolve()
    let releaseFn!: () => void
    const current = new Promise<void>((resolve) => {
      releaseFn = resolve
    })
    const chained = prev.then(() => current)
    this.queues.set(key, chained)

    const cleanup = () => {
      releaseFn()
      if (this.queues.get(key) === chained) {
        this.queues.delete(key)
      }
    }

    if (signal) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          cleanup()
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          return
        }
        const onAbort = () => {
          cleanup()
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        prev.then(() => {
          signal.removeEventListener('abort', onAbort)
          if (signal.aborted) {
            cleanup()
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          } else {
            resolve()
          }
        })
      })
    } else {
      await prev
    }

    let released = false
    return () => {
      if (released) return
      released = true
      cleanup()
    }
  }

  async withLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(key, signal)
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

interface ActiveGraphHandle {
  bookId: string
  controller: AbortController
  cancelledExternally: boolean
  promise: Promise<void>
  liveActivities: Map<string, string>
  liveStates: Map<string, WorkflowNodeLiveState>
  snapshot?: WorkflowGraphRecord
}

export class WorkflowScheduler {
  readonly events = new EventEmitter()
  readonly gatewayPool = new GatewaySemaphorePool()
  readonly locks = new ResourceLockManager()
  private activeGraphs = new Map<string, ActiveGraphHandle>()
  private activeBooks = new Map<string, number>()
  private archivePromises = new Map<string, Promise<void>>()

  constructor() {
    this.events.setMaxListeners(100)
  }

  isBookBusy(bookId: string): boolean {
    return (this.activeBooks.get(bookId) ?? 0) > 0
  }

  private archiveKey(bookId: string, cid: string) {
    return `${bookId}:${cid}`
  }

  /** Register an in-flight background archive promise for a chapter. */
  registerArchive(bookId: string, cid: string, promise: Promise<void>) {
    const key = this.archiveKey(bookId, cid)
    const wrapped = promise.catch(() => undefined).finally(() => {
      if (this.archivePromises.get(key) === wrapped) {
        this.archivePromises.delete(key)
      }
    })
    this.archivePromises.set(key, wrapped)
    return wrapped
  }

  /** Check whether a chapter currently has an in-flight background archive. */
  isArchiveRunning(bookId: string, cid: string): boolean {
    return this.archivePromises.has(this.archiveKey(bookId, cid))
  }

  /**
   * Wait smoothly for any in-flight archives of earlier chapters (< target position) to finish.
   * Does not block editing storyboards or unrelated chapters; only awaited by draft generation or formal archive.
   */
  async waitForEarlierArchives(
    book: Book,
    cid: string,
    signal?: AbortSignal,
    onWait?: (waitingChapters: string[]) => void,
    options?: { throwOnFailedEarlier?: boolean },
  ): Promise<string[]> {
    signal?.throwIfAborted()
    const earlier = book.earlier(cid)
    const waiting: Array<{ id: string; title: string; promise: Promise<void> }> = []
    for (const ch of earlier) {
      const p = this.archivePromises.get(this.archiveKey(book.bookId, ch.id))
      if (p) waiting.push({ id: ch.id, title: ch.title, promise: p })
    }
    if (!waiting.length) return []
    const titles = waiting.map((w) => w.title)
    onWait?.(titles)
    if (signal) {
      let onAbort: (() => void) | null = null
      try {
        await Promise.race([
          Promise.all(waiting.map((w) => w.promise)),
          new Promise<never>((_, reject) => {
            if (signal.aborted) {
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
              return
            }
            onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
            signal.addEventListener('abort', onAbort, { once: true })
          }),
        ])
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort)
      }
    } else {
      await Promise.all(waiting.map((w) => w.promise))
    }
    if (options?.throwOnFailedEarlier) {
      const notReady = waiting.filter((w) => {
        try {
          const ch = book.chapter(w.id)
          return Boolean(ch.revision) && ch.archive !== 'ready'
        } catch {
          return false
        }
      })
      if (notReady.length) {
        throw new Error(`前章归档未完成或失败（${notReady.map((x) => x.title).join('、')}），已中止当前操作以防止正史断链`)
      }
    }
    return titles
  }

  /** Validate acyclic DAG dependencies before scheduling. */
  private validateDag(nodes: WorkflowNodeSpec[]) {
    const keys = new Set<string>()
    for (const n of nodes) {
      if (keys.has(n.nodeKey)) fail(400, `DAG 节点标识重复：${n.nodeKey}`)
      keys.add(n.nodeKey)
    }
    for (const n of nodes) {
      for (const dep of n.dependsOn ?? []) {
        if (!keys.has(dep)) fail(400, `DAG 节点 ${n.nodeKey} 依赖不存在的前置节点 ${dep}`)
      }
    }
    // Kahn's cycle check
    const inDegree = new Map<string, number>()
    const adj = new Map<string, string[]>()
    for (const n of nodes) {
      inDegree.set(n.nodeKey, (n.dependsOn ?? []).length)
      for (const dep of n.dependsOn ?? []) {
        const list = adj.get(dep) ?? []
        list.push(n.nodeKey)
        adj.set(dep, list)
      }
    }
    const queue = [...inDegree.entries()].filter(([, d]) => d === 0).map(([k]) => k)
    let visited = 0
    while (queue.length) {
      const cur = queue.shift()!
      visited++
      for (const nxt of adj.get(cur) ?? []) {
        const nextDeg = (inDegree.get(nxt) ?? 1) - 1
        inDegree.set(nxt, nextDeg)
        if (nextDeg === 0) queue.push(nxt)
      }
    }
    if (visited !== nodes.length) fail(400, 'DAG 存在循环依赖')
  }

  startGraph(book: Book, spec: WorkflowGraphSpec): { graphId: string; done: Promise<void> } {
    this.validateDag(spec.nodes)
    const graphId = id()
    const now = Date.now()
    const insGraph = book.db.prepare(
      `INSERT INTO workflow_graphs(id,book_id,chapter,kind,status,input_json,summary_json,created,updated)
       VALUES(?,?,?,?,?,?,?,?,?)`,
    )
    const insNode = book.db.prepare(
      `INSERT INTO workflow_nodes(id,graph_id,node_key,role,label,depends_on_json,status,input_summary,result_json,error,call_ids_json)
       VALUES(?,?,?,?,?,?,'pending',?,'{}','','[]')`,
    )
    transaction(book.db, () => {
      insGraph.run(
        graphId,
        book.bookId,
        spec.chapter ?? '',
        spec.kind,
        'queued',
        JSON.stringify(spec.input ?? {}),
        '{}',
        now,
        now,
      )
      for (const node of spec.nodes) {
        insNode.run(
          id(),
          graphId,
          node.nodeKey,
          node.role,
          node.label,
          JSON.stringify(node.dependsOn ?? []),
          node.inputSummary ?? '',
        )
      }
    })

    const done = this.executeGraph(book, graphId, spec, new Map())
    return { graphId, done }
  }

  /**
   * Retry a failed or cancelled graph, preserving already-'done' node results
   * and re-running failed/pending/downstream nodes.
   */
  retryGraph(
    book: Book,
    graphId: string,
    spec: WorkflowGraphSpec,
    fromNodeKey?: string,
  ): { graphId: string; done: Promise<void> } {
    uid.parse(graphId)
    if (this.activeGraphs.has(graphId)) fail(409, '工作流仍在运行中')
    const existing = this.getGraph(book, graphId)
    this.validateDag(spec.nodes)

    // Determine which nodes need to re-run
    const resetSet = new Set<string>()
    for (const n of existing.nodes) {
      if (
        n.status === 'failed' ||
        n.status === 'pending' ||
        n.status === 'running' ||
        (fromNodeKey && n.nodeKey === fromNodeKey)
      ) {
        resetSet.add(n.nodeKey)
      }
    }
    // Propagate reset to downstream dependents
    let changed = true
    while (changed) {
      changed = false
      for (const n of spec.nodes) {
        if (resetSet.has(n.nodeKey)) continue
        if ((n.dependsOn ?? []).some((d) => resetSet.has(d))) {
          resetSet.add(n.nodeKey)
          changed = true
        }
      }
    }

    const preservedResults = new Map<string, Record<string, unknown>>()
    for (const n of existing.nodes) {
      if (!resetSet.has(n.nodeKey) && n.status === 'done') {
        preservedResults.set(n.nodeKey, n.result)
      } else if (resetSet.has(n.nodeKey)) {
        book.db
          .prepare(
            "UPDATE workflow_nodes SET status='pending',result_json='{}',error='',started_at=NULL,finished_at=NULL WHERE graph_id=? AND node_key=?",
          )
          .run(graphId, n.nodeKey)
      }
    }
    book.db
      .prepare("UPDATE workflow_graphs SET status='queued',updated=? WHERE id=?")
      .run(Date.now(), graphId)

    const done = this.executeGraph(book, graphId, spec, preservedResults)
    return { graphId, done }
  }

  private executeGraph(
    book: Book,
    graphId: string,
    spec: WorkflowGraphSpec,
    preservedResults: Map<string, Record<string, unknown>>,
  ): Promise<void> {
    const controller = new AbortController()
    const liveActivities = new Map<string, string>()
    const liveStates = new Map<string, WorkflowNodeLiveState>()
    const lastLiveEmitAt = new Map<string, number>()
    this.activeBooks.set(book.bookId, (this.activeBooks.get(book.bookId) ?? 0) + 1)

    const emitUpdate = () => {
      this.events.emit('graph:' + graphId, graphId)
    }

    const syncSnapshotFromDb = () => {
      handle.snapshot = this.readGraphFromDb(book, graphId, handle)
    }
    const patchSnapshotNode = (nodeKey: string, patch: Partial<WorkflowNodeRecord>) => {
      const node = handle.snapshot?.nodes.find((n) => n.nodeKey === nodeKey)
      if (node) Object.assign(node, patch)
    }
    const patchSnapshotGraph = (patch: Partial<WorkflowGraphRecord>) => {
      if (handle.snapshot) Object.assign(handle.snapshot, patch)
    }

    const runBody = async () => {
      const executeInner = async () => {
        controller.signal.throwIfAborted()
        const runStartedAt = Date.now()
        book.db
          .prepare("UPDATE workflow_graphs SET status='running',updated=? WHERE id=?")
          .run(runStartedAt, graphId)
        patchSnapshotGraph({ status: 'running', updated: runStartedAt })
        emitUpdate()

        const results = new Map<string, Record<string, unknown>>(preservedResults)
        const statuses = new Map<string, WorkflowNodeStatus>()
        const existingNodes = (handle.snapshot ?? this.readGraphFromDb(book, graphId, handle)).nodes
        for (const n of existingNodes) {
          statuses.set(n.nodeKey, n.status)
        }
        const specByKey = new Map(spec.nodes.map((n) => [n.nodeKey, n]))

        const markSkipped = (key: string, reason = '已跳过') => {
          const cur = statuses.get(key)
          if (cur === 'done' || cur === 'running' || cur === 'failed') return
          statuses.set(key, 'skipped')
          const now = Date.now()
          const skipRes = { skipped: true, reason }
          book.db
            .prepare(
              "UPDATE workflow_nodes SET status='skipped',result_json=?,started_at=COALESCE(started_at,?),finished_at=? WHERE graph_id=? AND node_key=?",
            )
            .run(JSON.stringify(skipRes), now, now, graphId, key)
          const existingNode = handle.snapshot?.nodes.find((n) => n.nodeKey === key)
          patchSnapshotNode(key, {
            status: 'skipped',
            result: skipRes,
            startedAt: existingNode?.startedAt ?? now,
            finishedAt: now,
          })
          emitUpdate()
        }

        const inFlight = new Map<string, Promise<void>>()
        let firstError: Error | null = null
        let firstFailedMeta: { nodeKey: string; label: string; role: string } | null = null
        let failAbortReason: Error | null = null

        const serializeErr = (errObj: Error) => {
          const anyErr = errObj as Error & { code?: unknown; cause?: unknown; status?: unknown }
          const causeMsg =
            anyErr.cause instanceof Error
              ? anyErr.cause.message
              : anyErr.cause !== undefined
                ? String(anyErr.cause)
                : undefined
          return {
            name: errObj.name || 'Error',
            message: errObj.message || String(errObj),
            ...(anyErr.code !== undefined ? { code: String(anyErr.code) } : {}),
            ...(anyErr.status !== undefined ? { status: Number(anyErr.status) } : {}),
            ...(causeMsg ? { cause: causeMsg.slice(0, 600) } : {}),
            ...(errObj.stack ? { stack: errObj.stack.split('\n').slice(0, 10).join('\n') } : {}),
          }
        }

        const scheduleReady = (): boolean => {
          if (firstError || controller.signal.aborted) return false
          let startedAny = false
          for (const nodeSpec of spec.nodes) {
            const st = statuses.get(nodeSpec.nodeKey)
            if (st !== 'pending') continue
            const deps = nodeSpec.dependsOn ?? []
            const allDepsSettled = deps.every((d) => {
              const ds = statuses.get(d)
              return ds === 'done' || ds === 'skipped'
            })
            if (!allDepsSettled) continue

            if (nodeSpec.shouldRun) {
              const check = nodeSpec.shouldRun({ results })
              if (check === false || typeof check === 'string') {
                markSkipped(nodeSpec.nodeKey, typeof check === 'string' ? check : '无需执行')
                startedAny = true
                continue
              }
            }

            if (firstError || controller.signal.aborted) break

            statuses.set(nodeSpec.nodeKey, 'running')
            const startedAt = Date.now()
            book.db
              .prepare(
                "UPDATE workflow_nodes SET status='running',started_at=?,error='' WHERE graph_id=? AND node_key=?",
              )
              .run(startedAt, graphId, nodeSpec.nodeKey)
            patchSnapshotNode(nodeSpec.nodeKey, { status: 'running', startedAt, error: '' })
            emitUpdate()

            const callIds: number[] = []
            const ctx: NodeContext = {
              graphId,
              graphKind: spec.kind,
              nodeKey: nodeSpec.nodeKey,
              nodeLabel: nodeSpec.label,
              nodeCount: spec.nodes.length,
              signal: controller.signal,
              results,
              setInputSummary: (text: string) => {
                book.db
                  .prepare('UPDATE workflow_nodes SET input_summary=? WHERE graph_id=? AND node_key=?')
                  .run(text, graphId, nodeSpec.nodeKey)
                patchSnapshotNode(nodeSpec.nodeKey, { inputSummary: text })
                emitUpdate()
              },
              setActivity: (text: string) => {
                liveActivities.set(nodeSpec.nodeKey, text)
                emitUpdate()
              },
              setLiveState: (patch: Partial<WorkflowNodeLiveState>) => {
                const prev = liveStates.get(nodeSpec.nodeKey) ?? {}
                const now = Date.now()
                const next: WorkflowNodeLiveState = { ...prev, ...patch, updatedAt: now }
                liveStates.set(nodeSpec.nodeKey, next)
                const phaseChanged = patch.phase !== undefined && patch.phase !== prev.phase
                const toolChanged = patch.toolDesc !== undefined && patch.toolDesc !== prev.toolDesc
                const modelChanged = patch.model !== undefined && patch.model !== prev.model
                const stepChanged = patch.stepLabel !== undefined && patch.stepLabel !== prev.stepLabel
                const lastAt = lastLiveEmitAt.get(nodeSpec.nodeKey) ?? 0
                if (phaseChanged || toolChanged || modelChanged || stepChanged || now - lastAt >= 400) {
                  lastLiveEmitAt.set(nodeSpec.nodeKey, now)
                  emitUpdate()
                }
              },
              recordCallId: (callId: number) => {
                callIds.push(callId)
                book.db
                  .prepare('UPDATE workflow_nodes SET call_ids_json=? WHERE graph_id=? AND node_key=?')
                  .run(JSON.stringify(callIds), graphId, nodeSpec.nodeKey)
                patchSnapshotNode(nodeSpec.nodeKey, { callIds: [...callIds] })
              },
              skipNode: (targetKey: string, reason?: string) => {
                if (specByKey.has(targetKey)) markSkipped(targetKey, reason)
              },
              withGatewaySlot: (gatewayId, maxConcurrency, fn, signal) => {
                const effective =
                  signal && signal !== controller.signal
                    ? AbortSignal.any([controller.signal, signal])
                    : controller.signal
                return this.gatewayPool.run(gatewayId, maxConcurrency, fn, effective)
              },
            }

            const p = (async () => {
              try {
                const res = (await nodeSpec.run(ctx)) ?? {}
                controller.signal.throwIfAborted()
                const finishedAt = Date.now()
                results.set(nodeSpec.nodeKey, res)
                statuses.set(nodeSpec.nodeKey, 'done')
                liveActivities.delete(nodeSpec.nodeKey)
                liveStates.delete(nodeSpec.nodeKey)
                lastLiveEmitAt.delete(nodeSpec.nodeKey)
                book.db
                  .prepare(
                    "UPDATE workflow_nodes SET status='done',result_json=?,finished_at=? WHERE graph_id=? AND node_key=?",
                  )
                  .run(JSON.stringify(res), finishedAt, graphId, nodeSpec.nodeKey)
                patchSnapshotNode(nodeSpec.nodeKey, {
                  status: 'done',
                  result: res,
                  finishedAt,
                  liveActivity: undefined,
                  liveState: undefined,
                })
                emitUpdate()
              } catch (err) {
                const errObj = err instanceof Error ? err : new Error(String(err))
                const abortedBySiblingFailure = Boolean(
                  firstError && failAbortReason && !handle.cancelledExternally,
                )
                if (!firstError && !handle.cancelledExternally) {
                  firstError = errObj
                  firstFailedMeta = {
                    nodeKey: nodeSpec.nodeKey,
                    label: nodeSpec.label,
                    role: nodeSpec.role,
                  }
                  failAbortReason = new Error(`同任务节点「${nodeSpec.label}」失败，已中止其余节点`)
                  if (!controller.signal.aborted) {
                    controller.abort(failAbortReason)
                  }
                }
                const finishedAt = Date.now()
                const displayErr = abortedBySiblingFailure ? failAbortReason! : errObj
                const errResult = {
                  _error: serializeErr(displayErr),
                  ...(abortedBySiblingFailure
                    ? { abortedBySiblingFailure: true, failedNodeKey: firstFailedMeta?.nodeKey }
                    : {}),
                }
                statuses.set(nodeSpec.nodeKey, 'failed')
                liveActivities.delete(nodeSpec.nodeKey)
                liveStates.delete(nodeSpec.nodeKey)
                lastLiveEmitAt.delete(nodeSpec.nodeKey)
                book.db
                  .prepare(
                    "UPDATE workflow_nodes SET status='failed',error=?,result_json=?,finished_at=? WHERE graph_id=? AND node_key=?",
                  )
                  .run(
                    displayErr.message,
                    JSON.stringify(errResult),
                    finishedAt,
                    graphId,
                    nodeSpec.nodeKey,
                  )
                patchSnapshotNode(nodeSpec.nodeKey, {
                  status: 'failed',
                  error: displayErr.message,
                  result: errResult,
                  finishedAt,
                  liveActivity: undefined,
                  liveState: undefined,
                })
                emitUpdate()
              } finally {
                inFlight.delete(nodeSpec.nodeKey)
              }
            })()

            inFlight.set(nodeSpec.nodeKey, p)
            startedAny = true
          }
          return startedAny
        }

        while (true) {
          scheduleReady()
          if (inFlight.size === 0) {
            // Re-check in case a synchronous skip unlocked more skips/nodes
            if (!scheduleReady() && inFlight.size === 0) break
          }
          if (inFlight.size > 0) {
            await Promise.race(inFlight.values())
          }
        }

        if (handle.cancelledExternally) {
          const now = Date.now()
          book.db
            .prepare("UPDATE workflow_graphs SET status='cancelled',updated=? WHERE id=?")
            .run(now, graphId)
          patchSnapshotGraph({ status: 'cancelled', updated: now })
          emitUpdate()
          return
        }

        if (firstError) {
          const failedInfo = firstFailedMeta as { nodeKey: string; label: string; role: string } | null
          const failedSummary: Record<string, unknown> = {
            error: (firstError as Error).message,
            ...(failedInfo
              ? {
                  failedNodeKey: failedInfo.nodeKey,
                  failedNodeLabel: failedInfo.label,
                  failedRole: failedInfo.role,
                }
              : {}),
          }
          const now = Date.now()
          book.db
            .prepare("UPDATE workflow_graphs SET status='failed',summary_json=?,updated=? WHERE id=?")
            .run(JSON.stringify(failedSummary), now, graphId)
          patchSnapshotGraph({ status: 'failed', summary: failedSummary, updated: now })
          emitUpdate()
          return
        }

        const finalNodes = (handle.snapshot ?? this.readGraphFromDb(book, graphId, handle)).nodes
        const summary = spec.onComplete?.(results, finalNodes) ?? {}
        const doneAt = Date.now()
        book.db
          .prepare("UPDATE workflow_graphs SET status='done',summary_json=?,updated=? WHERE id=?")
          .run(JSON.stringify(summary), doneAt, graphId)
        patchSnapshotGraph({ status: 'done', summary, updated: doneAt })
        emitUpdate()
      }

      try {
        if (spec.chapterWriteLock) {
          const lockKey = `chapter:write:${book.bookId}:${spec.chapterWriteLock}`
          await this.locks.withLock(lockKey, executeInner, controller.signal)
        } else {
          await executeInner()
        }
      } catch (err) {
        const status: WorkflowGraphStatus = handle.cancelledExternally ? 'cancelled' : 'failed'
        const msg = err instanceof Error ? err.message : String(err)
        const errSummary = { error: msg }
        const now = Date.now()
        book.db
          .prepare('UPDATE workflow_graphs SET status=?,summary_json=?,updated=? WHERE id=?')
          .run(status, JSON.stringify(errSummary), now, graphId)
        patchSnapshotGraph({ status, summary: errSummary, updated: now })
        emitUpdate()
      } finally {
        this.activeGraphs.delete(graphId)
        const count = (this.activeBooks.get(book.bookId) ?? 1) - 1
        if (count <= 0) this.activeBooks.delete(book.bookId)
        else this.activeBooks.set(book.bookId, count)
        emitUpdate()
        if (handle.snapshot) {
          this.events.emit('graph-settled', { book, graph: handle.snapshot })
        }
        try {
          book.pruneWorkflows(spec.chapter || undefined)
        } catch {
          // best-effort retention cleanup
        }
      }
    }

    const handle: ActiveGraphHandle = {
      bookId: book.bookId,
      controller,
      cancelledExternally: false,
      promise: Promise.resolve(),
      liveActivities,
      liveStates,
    }
    syncSnapshotFromDb()
    this.activeGraphs.set(graphId, handle)
    handle.promise = runBody()
    return handle.promise
  }

  cancelGraph(graphId: string): boolean {
    const handle = this.activeGraphs.get(graphId)
    if (!handle || handle.controller.signal.aborted) return false
    handle.cancelledExternally = true
    handle.controller.abort(new Error('作者已取消工作流'))
    return true
  }

  private mapNodeRow(
    r: Record<string, unknown>,
    handle?: ActiveGraphHandle,
    compact = false,
  ): WorkflowNodeRecord {
    const rawResult = JSON.parse(String(r.result_json || '{}')) as Record<string, unknown>
    let result = rawResult
    if (compact && rawResult && typeof rawResult === 'object') {
      if ('writerMaterials' in rawResult || 'candidate' in rawResult || 'text' in rawResult || 'baseText' in rawResult) {
        const { writerMaterials: _w, candidate: _c, text: _t, baseText: _b, ...slim } = rawResult
        result = slim
      }
    }
    return {
      id: String(r.id),
      graphId: String(r.graph_id),
      nodeKey: String(r.node_key),
      role: String(r.role),
      label: String(r.label),
      dependsOn: JSON.parse(String(r.depends_on_json || '[]')) as string[],
      status: String(r.status) as WorkflowNodeStatus,
      inputSummary: String(r.input_summary || ''),
      result,
      error: String(r.error || ''),
      callIds: JSON.parse(String(r.call_ids_json || '[]')) as number[],
      startedAt: r.started_at === null ? null : Number(r.started_at),
      finishedAt: r.finished_at === null ? null : Number(r.finished_at),
      liveActivity: handle?.liveActivities.get(String(r.node_key)),
      liveState: handle?.liveStates.get(String(r.node_key)),
    }
  }

  private compactSummaryIfResolved(
    kind: string,
    status: string,
    summary: Record<string, unknown>,
  ): Record<string, unknown> {
    if (!summary || typeof summary !== 'object') return summary
    const isRevisionKind =
      kind === 'revise_local' ||
      kind === 'revise_chapter' ||
      kind === 'length_adjust' ||
      (kind === 'draft_generate' && summary.appliedToDraft === false)
    const keepCandidateText =
      status === 'done' &&
      isRevisionKind &&
      summary.resolution !== 'applied' &&
      summary.resolution !== 'discarded'
    if (keepCandidateText) return summary
    if ('text' in summary || 'baseText' in summary) {
      const { text: _t, baseText: _b, ...slim } = summary
      return slim
    }
    return summary
  }

  private readGraphFromDb(
    book: Book,
    graphId: string,
    handle?: ActiveGraphHandle,
    compact = false,
  ): WorkflowGraphRecord {
    const g = book.db.prepare('SELECT * FROM workflow_graphs WHERE id=?').get(graphId) as
      | Record<string, unknown>
      | undefined
    if (!g) fail(404, '工作流不存在')
    const nodes = book.db
      .prepare('SELECT * FROM workflow_nodes WHERE graph_id=? ORDER BY rowid ASC')
      .all(graphId)
      .map((r) => this.mapNodeRow(r as Record<string, unknown>, handle, compact))
    const kind = String(g.kind)
    const status = String(g.status) as WorkflowGraphStatus
    const parsedSummary = JSON.parse(String(g.summary_json || '{}')) as Record<string, unknown>
    return {
      id: String(g.id),
      bookId: String(g.book_id),
      chapter: String(g.chapter),
      kind,
      status,
      input: JSON.parse(String(g.input_json || '{}')),
      summary: compact ? this.compactSummaryIfResolved(kind, status, parsedSummary) : parsedSummary,
      created: Number(g.created),
      updated: Number(g.updated),
      nodes,
    }
  }

  getGraph(book: Book, graphId: string, compact = false): WorkflowGraphRecord {
    const idClean = uid.parse(graphId)
    const handle = this.activeGraphs.get(idClean)
    if (handle?.snapshot) {
      const snap = handle.snapshot
      return {
        ...snap,
        summary: compact ? this.compactSummaryIfResolved(snap.kind, snap.status, snap.summary) : snap.summary,
        nodes: snap.nodes.map((n) => ({
          ...n,
          result:
            compact && ('writerMaterials' in n.result || 'candidate' in n.result || 'text' in n.result || 'baseText' in n.result)
              ? (({ writerMaterials: _w, candidate: _c, text: _t, baseText: _b, ...slim }) => slim)(n.result)
              : n.result,
          liveActivity: handle.liveActivities.get(n.nodeKey),
          liveState: handle.liveStates.get(n.nodeKey),
        })),
      }
    }
    return this.readGraphFromDb(book, idClean, handle, compact)
  }

  listGraphs(book: Book, chapter?: string, limit = 30, compact = false): WorkflowGraphRecord[] {
    const graphRows = (
      chapter
        ? book.db
            .prepare('SELECT * FROM workflow_graphs WHERE chapter=? ORDER BY created DESC, rowid DESC LIMIT ?')
            .all(uid.parse(chapter), limit)
        : book.db
            .prepare('SELECT * FROM workflow_graphs ORDER BY created DESC, rowid DESC LIMIT ?')
            .all(limit)
    ) as Record<string, unknown>[]
    if (!graphRows.length) return []

    const ids = graphRows.map((g) => String(g.id))
    const placeholders = ids.map(() => '?').join(',')
    const nodeRows = book.db
      .prepare(`SELECT * FROM workflow_nodes WHERE graph_id IN (${placeholders}) ORDER BY rowid ASC`)
      .all(...ids) as Record<string, unknown>[]
    const nodesByGraph = new Map<string, WorkflowNodeRecord[]>()
    for (const r of nodeRows) {
      const gid = String(r.graph_id)
      const handle = this.activeGraphs.get(gid)
      const mapped = this.mapNodeRow(r, handle, compact)
      const list = nodesByGraph.get(gid)
      if (list) list.push(mapped)
      else nodesByGraph.set(gid, [mapped])
    }

    return graphRows.map((g) => {
      const gid = String(g.id)
      const handle = this.activeGraphs.get(gid)
      if (handle?.snapshot) return this.getGraph(book, gid, compact)
      const kind = String(g.kind)
      const status = String(g.status) as WorkflowGraphStatus
      const parsedSummary = JSON.parse(String(g.summary_json || '{}')) as Record<string, unknown>
      return {
        id: gid,
        bookId: String(g.book_id),
        chapter: String(g.chapter),
        kind,
        status,
        input: JSON.parse(String(g.input_json || '{}')),
        summary: compact ? this.compactSummaryIfResolved(kind, status, parsedSummary) : parsedSummary,
        created: Number(g.created),
        updated: Number(g.updated),
        nodes: nodesByGraph.get(gid) ?? [],
      }
    })
  }

  updateGraphSummary(book: Book, graphId: string, summary: Record<string, unknown>): WorkflowGraphRecord {
    const existing = this.getGraph(book, graphId)
    const now = Date.now()
    book.db
      .prepare('UPDATE workflow_graphs SET summary_json=?,updated=? WHERE id=?')
      .run(JSON.stringify(summary), now, existing.id)
    const handle = this.activeGraphs.get(existing.id)
    if (handle?.snapshot) {
      handle.snapshot.summary = summary
      handle.snapshot.updated = now
    }
    this.events.emit('graph:' + existing.id)
    return this.getGraph(book, existing.id)
  }

  async waitGraph(graphId: string): Promise<void> {
    const h = this.activeGraphs.get(graphId)
    if (h) await h.promise
  }

  async close() {
    for (const handle of this.activeGraphs.values()) {
      if (!handle.controller.signal.aborted) {
        handle.cancelledExternally = true
        handle.controller.abort(new Error('服务关闭'))
      }
    }
    await Promise.allSettled([...this.activeGraphs.values()].map((h) => h.promise))
    await Promise.allSettled([...this.archivePromises.values()])
  }
}
