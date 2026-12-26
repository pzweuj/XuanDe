import { z } from 'zod'
import { EventEmitter } from 'node:events'
import { wordCount, type Book } from './storage.js'
import {
  emptyUsage,
  mergeUsage,
  roleMaxTokens,
  roleTemperatures,
  runAgent,
  systemText,
  ThinkingOverflowError,
  type AgentTool,
  type PiActivityLogItem,
  type PiActivityState,
  type TokenUsage,
  type ToolTraceItem,
} from './runtime-pi.js'
import { promptVersion } from './role-prompts.js'
import {
  capThinkingLevel,
  DEFAULT_TIMEOUT_SEC,
  type Role,
  type Settings,
  type ThinkingLevel,
} from './settings.js'
import {
  available,
  buildArchiveExistingAssets,
  buildArchiveExtractionUnits,
  buildArchiveSources,
  buildChiefPayload,
  buildContinuityAssets,
  buildLengthAdjustPayload,
  buildPlannerPayload,
  buildRevisionPayload,
  buildSinglePassArchivePrompt,
  compactFacts,
  findVerbatimEvidence,
  markConflictingFactsPending,
  material,
  resolveArchiveSegments,
  resolveChapterWordBudget,
  SINGLE_PASS_ARCHIVE_MAX_CHARS,
  sourceStamp,
  splitArchiveUnitInHalf,
  splitReviewChunks,
  verifyFacts,
  type ArchivePart,
} from './context.js'
import {
  buildArchiveBundleTool,
  buildArchiveExtractionTool,
  buildArchiveSegmentTool,
  buildProposalTools,
  buildResearchTools,
  describeToolCall,
} from './pi-tools.js'
import {
  buildAliasMap,
  factFormat,
  parseArchiveAnswer,
  parseArchiveFacts,
  parseArchiveSegments,
  parseCombinedArchiveAnswer,
  proposalItemSchema,
  scenesSchema,
  type ProposalItem,
  type RecordFact,
  type Scene,
} from './story.js'
import { fail, id, jsonResult, label, prose, runParallelFailFast, transaction, uid } from './util.js'
import { WorkflowScheduler } from './scheduler.js'
import type { AgentRegistry } from './agent-registry.js'
import { collectBookSecrets, sanitizeWriterPayload } from './sanitizer.js'

const reviseIssueSchema = z.object({
  source: z.enum(['continuity', 'editor']).default('editor'),
  quote: label,
  severity: z.enum(['critical', 'major', 'minor']).optional(),
  type: label.optional(),
  issue: label,
  evidence: z.string().trim().max(1000).optional(),
  suggestion: label,
  edit: z.string().trim().max(200).optional(),
})

export const taskSchema = z.object({
  kind: z.enum([
    'coordinate',
    'discuss',
    'plan',
    'write',
    'rewrite',
    'revise',
    'adjust_length',
    'review',
    'archive',
    'curate',
  ]),
  instruction: z.string().max(12000).default(''),
  scene: uid.optional(),
  selection: prose.optional(),
  start: z.number().int().nonnegative().optional(),
  baseText: prose.optional(),
  issues: z.array(reviseIssueSchema).min(1).max(120).optional(),
  lengthMode: z.enum(['auto', 'expand', 'condense']).optional(),
})
type Input = z.infer<typeof taskSchema>

const roleTitles: Record<Role, string> = {
  chief: '主编',
  planner: '策划',
  writer: '执笔',
  continuity: '连续性审稿',
  editor: '文学审稿',
  archivist: '归档',
  organizer: '收件箱整理',
}

const planFormat =
  '按顺序返回 JSON 数组，每场 {pov:人物名,time:故事时间（开篇、当天、次日、一个月后或日期）,goal:本场目标,characters:[人物],topics:[动作关键词或公开词条名],visible:[当场可见线索],callbacks:[可选：允许呼应的前文事实ID],targetWords:可选目标字数,tone:可选本场氛围节奏}。不要在字段中说明未来含义。'

const editActions = [
  '压缩已经交代的内容',
  '修正与本场状态矛盾的动作',
  '限制到本场人物视角',
  '去掉预告或多余解释',
  '调整句式与叙事节奏',
] as const

const reports = z
  .array(
    z.object({
      quote: label,
      issue: label,
      severity: z.enum(['critical', 'major', 'minor']).optional(),
      type: label.optional(),
      evidence: z.string().trim().max(1000).default(''),
      suggestion: label,
      edit: z.enum(editActions).default('调整句式与叙事节奏'),
    }),
  )
  .max(80)

const ARCHIVIST_MAX_THINKING_CHARS = 5500
const proposalList = z.array(proposalItemSchema).max(40)

function isArchiveOverloadErr(err: unknown): boolean {
  if (err instanceof ThinkingOverflowError) return true
  const msg = err instanceof Error ? err.message : String(err)
  return /timeout|超时|思考字数|耗尽输出上限|length/i.test(msg)
}

export interface LiveStreamState {
  bookId: string
  status: string
  stage: string
  error: string
  output: string
  flushedLen: number
  lastFlushAt: number
  activity: PiActivityState
}

export class Jobs {
  controller = new Map<string, AbortController>()
  liveStreams = new Map<string, LiveStreamState>()
  private activeBooks = new Map<string, number>()
  private runUsage = new Map<string, TokenUsage>()
  private activePromises = new Set<Promise<void>>()
  events = new EventEmitter()
  readonly scheduler: WorkflowScheduler
  constructor(
    readonly settings: Settings,
    scheduler?: WorkflowScheduler,
    readonly registry?: AgentRegistry,
  ) {
    this.scheduler = scheduler ?? new WorkflowScheduler()
    this.events.setMaxListeners(50)
  }
  get tail(): Promise<void> {
    return Promise.allSettled([...this.activePromises]).then(() => undefined)
  }
  isBookBusy(bid: string) {
    return (this.activeBooks.get(bid) ?? 0) > 0 || this.scheduler.isBookBusy(bid)
  }
  liveState(rid: string) {
    return this.liveStreams.get(rid)
  }
  list(book: Book, cid: string) {
    return book.db
      .prepare(
        `SELECT
           id,
           kind,
           status,
           stage,
           error,
           created,
           CASE WHEN json_valid(input) THEN json_extract(input, '$.instruction') END AS instruction,
           CASE WHEN json_valid(input) AND json_type(input, '$.issues') = 'array' THEN json_array_length(input, '$.issues') END AS issueCount,
           CASE WHEN json_valid(result) THEN json_extract(result, '$.delegatedKind') END AS delegatedKind,
           CASE WHEN json_valid(result) AND json_type(result, '$.continuity') = 'array' THEN json_array_length(result, '$.continuity') END AS continuityCount,
           CASE WHEN json_valid(result) AND json_type(result, '$.editor') = 'array' THEN json_array_length(result, '$.editor') END AS editorCount,
           CASE WHEN json_valid(result) THEN json_extract(result, '$.lengthAdjust.mode') END AS lengthMode,
           CASE WHEN json_valid(result) THEN json_extract(result, '$.lengthAdjust.beforeWords') END AS beforeWords,
           CASE WHEN json_valid(result) THEN json_extract(result, '$.lengthAdjust.afterWords') END AS afterWords
         FROM runs
         WHERE chapter=?
         ORDER BY rowid DESC
         LIMIT 100`,
      )
      .all(cid)
      .map((r) => {
        const live = this.liveStreams.get(String(r.id))
        const instruction = typeof r.instruction === 'string' ? r.instruction.trim() : ''
        return {
          id: String(r.id),
          kind: String(r.kind),
          status: live ? live.status : String(r.status),
          stage: live ? live.stage : String(r.stage),
          error: live ? live.error : String(r.error),
          created: Number(r.created),
          ...(instruction ? { instruction: instruction.slice(0, 100) } : {}),
          ...(typeof r.issueCount === 'number' ? { issueCount: r.issueCount } : {}),
          ...(typeof r.delegatedKind === 'string' ? { delegatedKind: r.delegatedKind } : {}),
          ...(typeof r.continuityCount === 'number' ? { continuityCount: r.continuityCount } : {}),
          ...(typeof r.editorCount === 'number' ? { editorCount: r.editorCount } : {}),
          ...(typeof r.lengthMode === 'string' ? { lengthMode: r.lengthMode } : {}),
          ...(typeof r.beforeWords === 'number' ? { beforeWords: r.beforeWords } : {}),
          ...(typeof r.afterWords === 'number' ? { afterWords: r.afterWords } : {}),
        }
      })
  }
  discussions(book: Book, cid: string) {
    return book.db
      .prepare(
        "SELECT id,status,input,output,error,created FROM runs WHERE chapter=? AND kind='discuss' ORDER BY rowid ASC LIMIT 40",
      )
      .all(cid)
      .map((r) => ({
        id: String(r.id),
        status: String(r.status),
        instruction: String(JSON.parse(String(r.input)).instruction ?? ''),
        reply: String(r.output ?? ''),
        error: String(r.error ?? ''),
        created: Number(r.created),
      }))
  }
  listByIds(book: Book, ids: string[]) {
    if (!ids.length) return []
    const valid = ids.map((x) => uid.parse(x))
    const chapters = new Map(book.chapters().map((c) => [c.id, c.title]))
    const placeholders = valid.map(() => '?').join(',')
    const rows = book.db
      .prepare(
        `SELECT id,chapter,kind,status,stage,error,result,created FROM runs WHERE id IN (${placeholders})`,
      )
      .all(...valid)
    const byId = new Map(rows.map((r) => [String(r.id), r]))
    return valid
      .map((rid) => byId.get(rid))
      .filter((r): r is NonNullable<typeof r> => Boolean(r))
      .map((r) => {
        const live = this.liveStreams.get(String(r.id))
        return {
          id: String(r.id),
          chapter: String(r.chapter),
          chapterTitle: chapters.get(String(r.chapter)) ?? '',
          kind: String(r.kind),
          status: live ? live.status : String(r.status),
          stage: live ? live.stage : String(r.stage),
          error: live ? live.error : String(r.error),
          result: r.result ? JSON.parse(String(r.result)) : null,
          created: Number(r.created),
        }
      })
  }
  activeArchiveBatch(book: Book) {
    const activeRows = book.db
      .prepare(
        `SELECT r.id
         FROM runs r
         LEFT JOIN chapters c ON c.id = r.chapter
         WHERE r.kind = 'archive' AND r.status IN ('queued', 'running')
         ORDER BY COALESCE(c.position, 999999) ASC, r.rowid ASC`,
      )
      .all() as { id: string }[]
    const activeIds = activeRows.map((r) => String(r.id))
    const stored = book.archiveBatch()
    const storedJobs = stored?.ids.length ? this.listByIds(book, stored.ids) : []
    const storedHasActive = storedJobs.some((j) => ['queued', 'running'].includes(j.status))

    if (stored && storedHasActive) {
      const mergedIds = [...new Set([...storedJobs.map((j) => j.id), ...activeIds])]
      const jobs = this.listByIds(book, mergedIds)
      return {
        first: stored.first,
        last: stored.last,
        ids: jobs.map((j) => j.id),
        jobs,
      }
    }

    if (activeIds.length) {
      const jobs = this.listByIds(book, activeIds)
      return {
        first: jobs[0]?.chapter ?? '',
        last: jobs.at(-1)?.chapter ?? '',
        ids: jobs.map((j) => j.id),
        jobs,
      }
    }

    if (stored && storedJobs.length) {
      const chapterById = new Map(book.chapters().map((c) => [c.id, c]))
      const hasActionableFailure = storedJobs.some((j) => {
        if (!['failed', 'cancelled', 'interrupted'].includes(j.status)) return false
        const ch = chapterById.get(j.chapter)
        return Boolean(ch && ch.revision && ch.archive !== 'ready')
      })
      const allDoneAndStillReady =
        storedJobs.every((j) => j.status === 'done') &&
        storedJobs.every((j) => {
          const ch = chapterById.get(j.chapter)
          return Boolean(ch && ch.archive === 'ready')
        })
      if (hasActionableFailure || allDoneAndStillReady) {
        return {
          first: stored.first,
          last: stored.last,
          ids: storedJobs.map((j) => j.id),
          jobs: storedJobs,
        }
      }
    }

    return {
      first: '',
      last: '',
      ids: [] as string[],
      jobs: [] as ReturnType<Jobs['listByIds']>,
    }
  }
  get(book: Book, rid: string, compact = false) {
    const row =
      book.db.prepare('SELECT * FROM runs WHERE id=?').get(uid.parse(rid)) ||
      fail(404, '任务不存在')
    const live = this.liveStreams.get(rid)
    const parsedResult = row.result ? JSON.parse(String(row.result)) : null
    const callRows = compact
      ? book.db.prepare('SELECT role,tools FROM calls WHERE run=? ORDER BY id').all(rid)
      : book.db
          .prepare('SELECT role,profile,instructions,material,tools FROM calls WHERE run=? ORDER BY id')
          .all(rid)
    return {
      ...row,
      chapter: String(row.chapter),
      status: live ? live.status : String(row.status),
      stage: live ? live.stage : String(row.stage),
      output: live ? live.output : String(row.output),
      error: live ? live.error : String(row.error),
      kind: String(row.kind),
      input: JSON.parse(String(row.input)),
      result: parsedResult,
      activity: live ? live.activity : (parsedResult?.activity ?? null),
      calls: callRows.map((c) => ({
        ...c,
        tools: c.tools ? (JSON.parse(String(c.tools)) as ToolTraceItem[]) : [],
      })),
    }
  }
  start(book: Book, cid: string, input: Input, orderedArchive = false) {
    if (input.kind === 'archive') book.syncUpTo(cid)
    else book.sync()
    const chapter = book.chapter(cid)
    if (input.kind === 'archive') {
      if (!chapter.revision) fail(409, '请先定稿')
      const pending = book.db
        .prepare(
          "SELECT id FROM runs WHERE chapter=? AND kind='archive' AND status IN ('queued','running') AND json_extract(input,'$.revision')=?",
        )
        .get(cid, chapter.revision)
      if (pending) return String(pending.id)
    }
    if (['write', 'rewrite', 'archive'].includes(input.kind) && !orderedArchive)
      available(book, cid)
    const rid = id()
    const controller = new AbortController()
    this.controller.set(rid, controller)
    this.activeBooks.set(book.bookId, (this.activeBooks.get(book.bookId) ?? 0) + 1)
    const now = Date.now()
    const streamState: LiveStreamState = {
      bookId: book.bookId,
      status: 'queued',
      stage: '排队等待执行',
      error: '',
      output: '',
      flushedLen: 0,
      lastFlushAt: now,
      activity: {
        startedAt: now,
        phase: 'queued',
        role: '',
        model: '',
        protocol: '',
        timeoutSec: DEFAULT_TIMEOUT_SEC,
        thinkingChars: 0,
        outputChars: 0,
        thinkingPreview: '',
        events: [{ at: now, kind: 'start', text: '任务已入队，等待 Pi 执行' }],
      },
    }
    const pushEvent = (item: PiActivityLogItem) => {
      streamState.activity.events.push(item)
      if (streamState.activity.events.length > 40) {
        streamState.activity.events.splice(0, streamState.activity.events.length - 40)
      }
    }
    this.liveStreams.set(rid, streamState)
    this.runUsage.set(rid, emptyUsage())
    book.db
      .prepare("INSERT INTO runs(id,chapter,kind,status,input,created) VALUES(?,?,?,'queued',?,?)")
      .run(
        rid,
        cid,
        input.kind,
        JSON.stringify({ ...input, revision: chapter.revision }),
        now,
      )
    const flushStreamToDb = () => {
      if (streamState.output.length > streamState.flushedLen) {
        const delta = streamState.output.slice(streamState.flushedLen)
        book.db.prepare('UPDATE runs SET output=output || ? WHERE id=?').run(delta, rid)
        streamState.flushedLen = streamState.output.length
        streamState.lastFlushAt = Date.now()
      }
    }
    // Fine-grained lock replaces global `this.tail`:
    // - orderedArchive chains book-level archive sequence
    // - chapter write/plan/coordinate locks only that chapter, allowing cross-chapter concurrency
    // - review/curate/discuss can run concurrently with other chapters
    const lockKey =
      input.kind === 'archive'
        ? `book:archive:${book.bookId}`
        : `chapter:write:${book.bookId}:${cid}`

    const notify = () => this.events.emit(rid)
    const cleanupJob = () => {
      this.controller.delete(rid)
      this.runUsage.delete(rid)
      notify()
      this.liveStreams.delete(rid)
      const count = (this.activeBooks.get(book.bookId) ?? 1) - 1
      if (count <= 0) this.activeBooks.delete(book.bookId)
      else this.activeBooks.set(book.bookId, count)
      try {
        book.pruneRuns(cid)
      } catch {
        // best-effort retention cleanup
      }
    }
    const failJob = (e: unknown) => {
      flushStreamToDb()
      const status = controller.signal.aborted ? 'cancelled' : 'failed'
      const errMsg = e instanceof Error ? e.message : '任务失败'
      streamState.status = status
      streamState.error = errMsg
      streamState.activity.phase = status
      streamState.activity.finishedAt = Date.now()
      pushEvent({ at: Date.now(), kind: 'error', text: errMsg.slice(0, 120) })
      try {
        book.db
          .prepare('UPDATE runs SET status=?,error=?,result=? WHERE id=?')
          .run(status, errMsg, JSON.stringify({ activity: streamState.activity }), rid)
      } catch {
        // ignore if book db already closed
      }
      this.registry?.completeLegacyJob(book, cid, rid, input.kind, status, errMsg)
    }

    const jobPromise = this.scheduler.locks
      .withLock(
        lockKey,
        async () => {
          controller.signal.throwIfAborted()
          streamState.status = 'running'
          streamState.activity.startedAt = Date.now()
          streamState.activity.phase = 'connecting'
          pushEvent({ at: Date.now(), kind: 'start', text: '开始执行工作流' })
          book.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(rid)
          notify()
          if (['write', 'rewrite', 'archive'].includes(input.kind)) {
            await this.scheduler.waitForEarlierArchives(
              book,
              cid,
              controller.signal,
              (titles) => {
                streamState.stage = `等待前章正史归档完成（${titles.join('、')}）…`
                notify()
              },
              { throwOnFailedEarlier: input.kind === 'archive' },
            )
          }
          const result = await this.execute(
            book,
            cid,
            rid,
            input,
            chapter.revision,
            controller.signal,
          )
          controller.signal.throwIfAborted()
          flushStreamToDb()
          const totalUsage = this.runUsage.get(rid)
          streamState.activity.phase = 'done'
          streamState.activity.finishedAt = Date.now()
          pushEvent({ at: Date.now(), kind: 'done', text: '工作流执行完成' })
          const finalResult = {
            ...(result ?? {}),
            ...(totalUsage && (totalUsage.totalTokens > 0 || totalUsage.input > 0)
              ? { usage: totalUsage }
              : {}),
            activity: streamState.activity,
          }
          streamState.status = 'done'
          book.db
            .prepare("UPDATE runs SET status='done',result=? WHERE id=?")
            .run(JSON.stringify(finalResult), rid)
          this.registry?.completeLegacyJob(book, cid, rid, input.kind, 'done')
        },
        controller.signal,
      )
      .catch((e) => {
        failJob(e)
      })
      .finally(() => {
        cleanupJob()
        this.activePromises.delete(jobPromise)
      })
    this.activePromises.add(jobPromise)
    if (input.kind === 'archive') {
      this.scheduler.registerArchive(book.bookId, cid, jobPromise)
    }
    return rid
  }
  cancel(rid: string) {
    this.controller.get(rid)?.abort(new Error('作者已取消任务'))
  }
  async execute(
    book: Book,
    cid: string,
    rid: string,
    input: Input,
    revision: string,
    signal: AbortSignal,
    delegatedScenes?: Scene[],
  ): Promise<any> {
    if (input.kind === 'archive') book.syncUpTo(cid)
    else book.sync()
    const ch = book.chapter(cid)
    const skippedArchive = { revision, skipped: true, reason: '已有新版，本次归档已跳过' }
    if (input.kind === 'archive' && ch.revision !== revision) return skippedArchive
    if (ch.revision !== revision) fail(409, '任务对应的正文已变化')
    const stamp = sourceStamp(book, cid)
    const check = () => {
      signal.throwIfAborted()
      if (
        sourceStamp(book, cid) !== stamp ||
        book.chapter(cid).revision !== revision ||
        book.chapter(cid).scenes !== ch.scenes
      )
        fail(409, '依据的正文、分场或状态已变化，请重新运行')
    }
    const scenes: Scene[] = delegatedScenes ?? JSON.parse(ch.scenes)
    let cachedNotes: ReturnType<Book['notes']> | null = null
    const getNotes = () => (cachedNotes ??= book.notes())
    const notify = () => this.events.emit(rid)
    const streamState = this.liveStreams.get(rid)
    const flushBuffered = () => {
      if (!streamState || streamState.output.length <= streamState.flushedLen) return
      const delta = streamState.output.slice(streamState.flushedLen)
      book.db.prepare('UPDATE runs SET output=output || ? WHERE id=?').run(delta, rid)
      streamState.flushedLen = streamState.output.length
      streamState.lastFlushAt = Date.now()
    }
    const stage = (s: string) => {
      flushBuffered()
      if (streamState) streamState.stage = s
      book.db.prepare('UPDATE runs SET stage=? WHERE id=?').run(s, rid)
      notify()
    }
    const append = (s: string) => {
      if (streamState) {
        streamState.output += s
        notify()
        const buffered = streamState.output.length - streamState.flushedLen
        if (buffered >= 256 || Date.now() - streamState.lastFlushAt >= 150) flushBuffered()
      } else {
        book.db.prepare('UPDATE runs SET output=output || ? WHERE id=?').run(s, rid)
        notify()
      }
    }
    const call = async <T = string>(
      role: Role,
      payload: unknown,
      opts: {
        stream?: boolean
        tools?: AgentTool<any>[]
        validate?: (text: string) => T
        allowEmptyWithTools?: boolean
        allowRetryWithTools?: boolean
        shouldStopAfterTools?: () => boolean
        maxTurns?: number
        maxTokens?: number
        maxThinkingLevel?: ThinkingLevel
        maxThinkingChars?: number
        signal?: AbortSignal
      } = {},
    ): Promise<{ text: string; data: T; toolTrace: ToolTraceItem[]; usage: TokenUsage }> => {
      const callSignal = opts.signal ?? signal
      callSignal.throwIfAborted()
      const cfg = this.settings.profile(role)
      const sys = systemText(
        role,
        cfg,
        role === 'writer' || role === 'editor' ? book.style() : '',
        this.settings.rolePrompt(role),
      )
      // Enforce hard-isolation anti-spoiler sanitization on every Writer payload
      const effectivePayload =
        role === 'writer' && payload && typeof payload === 'object'
          ? sanitizeWriterPayload(
              payload as Record<string, unknown>,
              collectBookSecrets(book, cid),
            ).value
          : payload
      const msg = JSON.stringify(effectivePayload)
      const profileMeta = {
        id: cfg.id,
        model: cfg.model,
        name: cfg.name,
        protocol: cfg.protocol,
        version: promptVersion,
      }
      const inserted = book.db
        .prepare(
          'INSERT INTO calls(run,role,profile,instructions,material,tools) VALUES(?,?,?,?,?,?)',
        )
        .run(rid, role, JSON.stringify(profileMeta), sys, msg, '[]')
      const callId = Number(inserted.lastInsertRowid)
      const traceSnapshot: ToolTraceItem[] = []
      // Every writer invocation is strictly a fresh, stateless, ephemeral Agent with zero
      // shared session affinity and zero server-side continuation state.
      // Chief / planner / reviewers keep stable book-level sessionIds for prompt-cache affinity.
      const isEphemeralWriter = role === 'writer'
      const sessionId = isEphemeralWriter ? undefined : `xuande:${book.bookId}:${role}:${cfg.id}`
      const recordActivity = (item: PiActivityLogItem) => {
        if (!streamState) return
        streamState.activity.events.push(item)
        if (streamState.activity.events.length > 40) {
          streamState.activity.events.splice(0, streamState.activity.events.length - 40)
        }
      }
      const rawThinking = this.settings.roleThinking(role)
      const thinkingLevel = opts.maxThinkingLevel
        ? capThinkingLevel(rawThinking, opts.maxThinkingLevel)
        : rawThinking
      const timeoutSec = cfg.timeoutSec ?? DEFAULT_TIMEOUT_SEC
      if (streamState) {
        streamState.activity.role = roleTitles[role]
        streamState.activity.model = cfg.model
        streamState.activity.protocol = cfg.protocol
        streamState.activity.timeoutSec = timeoutSec
        streamState.activity.thinkingLevel = thinkingLevel
        streamState.activity.phase = 'connecting'
        streamState.activity.thinkingChars = 0
        streamState.activity.outputChars = 0
        streamState.activity.thinkingPreview = ''
        notify()
      }
      const gatewayKey = cfg.gatewayId ?? cfg.url
      const agentHandle = this.registry?.register(
        {
          source: 'legacy_job',
          book,
          chapterId: cid,
          role,
          workflowKind: input.kind,
          taskLabel: streamState?.stage || undefined,
          jobId: rid,
          canCancel: true,
          gatewayKey,
          modelId: cfg.id,
          model: cfg.model,
          protocol: cfg.protocol,
          thinkingLevel,
          timeoutSec,
          initialPhase: 'queued',
        },
        () => {
          this.cancel(rid)
          return true
        },
      )
      let legacyOutputChars = 0
      try {
        const res = await this.scheduler.gatewayPool.run(
          gatewayKey,
          cfg.maxConcurrency,
          () => {
            agentHandle?.setPhase('connecting')
            return runAgent<T>(cfg, sys, msg, callSignal, {
              delta: opts.stream ? append : undefined,
              temperature: roleTemperatures[role],
              maxTokens: cfg.maxTokens ?? opts.maxTokens ?? roleMaxTokens[role],
              timeoutSec,
              thinkingLevel,
              maxThinkingChars: opts.maxThinkingChars,
              cacheRetention: isEphemeralWriter ? 'none' : 'short',
              sessionId,
              disableContinuation: isEphemeralWriter,
              tools: isEphemeralWriter ? [] : opts.tools,
              maxTurns: isEphemeralWriter ? 1 : opts.maxTurns,
              allowEmptyWithTools: opts.allowEmptyWithTools,
              allowRetryWithTools: opts.allowRetryWithTools,
              shouldStopAfterTools: opts.shouldStopAfterTools,
              validate: opts.validate,
              onActivity: (evt) => {
                if (evt.outputChars !== undefined) legacyOutputChars = evt.outputChars
                agentHandle?.onActivity(evt)
                if (!streamState) return
                streamState.activity.phase = evt.phase
                if (evt.thinkingLevel !== undefined)
                  streamState.activity.thinkingLevel = evt.thinkingLevel
                if (evt.thinkingChars !== undefined)
                  streamState.activity.thinkingChars = evt.thinkingChars
                if (evt.outputChars !== undefined) streamState.activity.outputChars = evt.outputChars
                if (evt.thinkingPreview !== undefined)
                  streamState.activity.thinkingPreview = evt.thinkingPreview
                if (evt.log) recordActivity({ ...evt.log, text: `[${roleTitles[role]}] ${evt.log.text}` })
                notify()
              },
              onToolEvent: (evt) => {
                if (evt.phase === 'start') {
                  const desc = describeToolCall(evt.toolName, evt.args)
                  agentHandle?.onToolStart(evt.toolName, evt.args, desc)
                  stage(`${roleTitles[role]} · ${desc}`)
                  recordActivity({ at: Date.now(), kind: 'tool', text: `[${roleTitles[role]}] ${desc}` })
                  notify()
                } else {
                  agentHandle?.onToolEnd(evt.toolName, evt.args, evt.summary ?? '', Boolean(evt.isError))
                  traceSnapshot.push({
                    toolName: evt.toolName,
                    args: evt.args,
                    summary: evt.summary ?? '',
                    isError: Boolean(evt.isError),
                  })
                  book.db
                    .prepare('UPDATE calls SET tools=? WHERE id=?')
                    .run(JSON.stringify(traceSnapshot), callId)
                }
              },
            })
          },
          callSignal,
        )
        agentHandle?.finish('done', {
          usage: res.usage,
          outputChars: legacyOutputChars || res.text.length,
        })
        if (res.toolTrace.length) {
          book.db
            .prepare('UPDATE calls SET tools=? WHERE id=?')
            .run(JSON.stringify(res.toolTrace), callId)
        }
        if (res.usage.totalTokens > 0 || res.usage.input > 0) {
          this.runUsage.set(rid, mergeUsage(this.runUsage.get(rid) ?? emptyUsage(), res.usage))
          book.db
            .prepare('UPDATE calls SET profile=? WHERE id=?')
            .run(JSON.stringify({ ...profileMeta, usage: res.usage }), callId)
        }
        return res
      } catch (err) {
        const errObj = err instanceof Error ? err : new Error(String(err))
        const abortMsg =
          callSignal.aborted && callSignal.reason instanceof Error && callSignal.reason.message
            ? callSignal.reason.message
            : '已中止执行'
        agentHandle?.finish(callSignal.aborted ? 'cancelled' : 'failed', {
          error: callSignal.aborted ? abortMsg : errObj.message,
        })
        if (traceSnapshot.length) {
          book.db
            .prepare('UPDATE calls SET tools=? WHERE id=?')
            .run(JSON.stringify(traceSnapshot), callId)
        }
        throw err
      }
    }

    if (input.kind === 'coordinate') {
      stage('主编 · 分派任务')
      const decisionSchema = z.object({
        action: z.enum(['discuss', 'plan', 'write', 'review']),
        planFirst: z.boolean(),
        reviewAfter: z.boolean(),
        brief: z.string().max(1000).optional(),
        reason: z.string().max(600).optional(),
      })
      const { data: decision } = await call(
        'chief',
        buildChiefPayload(book, cid, {
          task: '选择委派步骤，返回 JSON 对象 {action:"discuss"|"plan"|"write"|"review", planFirst:boolean, reviewAfter:boolean, brief:可选执行要点, reason:可选简短调度说明}。按作者要求选择讨论、分场、创作或审稿。',
          author: input.instruction,
          scenes,
          hasDraft: !!book.draft(ch).text.trim(),
        }),
        {
          tools: buildResearchTools(book, cid, 'all'),
          allowRetryWithTools: true,
          validate: (t) => decisionSchema.parse(jsonResult(t)),
        },
      )
      const effectiveInstruction = decision.brief?.trim()
        ? input.instruction.trim()
          ? `${input.instruction.trim()}\n（主编简报：${decision.brief.trim()}）`
          : decision.brief.trim()
        : input.instruction
      const delegate = (kind: Input['kind'], plan?: Scene[], baseText?: string) =>
        this.execute(
          book,
          cid,
          rid,
          { ...input, kind, instruction: effectiveInstruction, baseText },
          revision,
          signal,
          plan,
        )
      check()
      if (decision.action !== 'write')
        return {
          ...(await delegate(decision.action)),
          delegatedKind: decision.action,
          brief: decision.brief,
          reason: decision.reason,
        }
      available(book, cid)
      const generatedScenes: Scene[] | undefined =
        decision.planFirst || !scenes.length ? (await delegate('plan')).scenes : undefined
      check()
      const result = await delegate('write', generatedScenes)
      check()
      let review: Record<string, unknown> | undefined
      let reviewError: string | undefined
      if (decision.reviewAfter) {
        try {
          review = await delegate('review', generatedScenes, result.text)
        } catch (err) {
          if (signal.aborted) throw err
          reviewError = err instanceof Error ? err.message : String(err)
        }
      }
      check()
      return {
        ...result,
        ...review,
        ...(reviewError ? { reviewError } : {}),
        generatedScenes,
        delegatedKind: 'write',
        brief: decision.brief,
        reason: decision.reason,
      }
    }

    const earlier = book.earlier(cid)
    if (input.kind === 'plan' || input.kind === 'discuss') {
      stage('策划')
      const history = book.db
        .prepare(
          "SELECT input,output FROM runs WHERE chapter=? AND kind='discuss' AND status='done' ORDER BY rowid DESC LIMIT 12",
        )
        .all(cid)
        .reverse()
        .map((r) => ({
          author: String(JSON.parse(String(r.input)).instruction ?? ''),
          reply: String(r.output ?? ''),
        }))
      const createdProposals: string[] = []
      const plannerTools = [
        ...buildResearchTools(book, cid, 'all'),
        ...buildProposalTools(book, cid, createdProposals),
      ]
      const payload = buildPlannerPayload(book, cid, {
        task: input.kind === 'plan' ? planFormat : '讨论作者的问题',
        intent: input.instruction,
        scenes,
        history,
        previous: earlier.at(-1) ? book.revision(earlier.at(-1)!.revision).slice(-1800) : '',
      })
      if (input.kind === 'discuss') {
        const { text: reply } = await call('planner', payload, {
          stream: true,
          tools: plannerTools,
        })
        return { text: reply, createdProposals: createdProposals.length }
      }
      const { data: plan } = await call('planner', payload, {
        tools: plannerTools,
        validate: (t) => scenesSchema.min(1).parse(jsonResult(t)),
      })
      return { scenes: plan, createdProposals: createdProposals.length }
    }

    const days = book.sceneDays(cid, scenes)
    const draft = book.draft(ch)

    if (input.kind === 'curate') {
      const proseText = input.baseText?.trim() || draft.text.trim()
      if (!proseText) fail(400, '本章正文为空，无法提炼资产草案')
      stage('提炼人物与词条草案')
      const createdProposals: string[] = []
      const proposalTools = buildProposalTools(book, cid, createdProposals)
      const { text: raw } = await call(
        'archivist',
        {
          task: '仔细阅读本章正文，仅基于正文明确写到的内容，提炼需要新建或补充更新的重要人物卡与词条百科（地点/势力/道具/规则/术语/伏笔）。优先调用 propose_character 与 propose_lore 工具提交提案；若无法调用工具，请返回 JSON 对象 {proposals:[{kind:"character"|"lore",mode:"create"|"update",reason:理由,evidence:正文逐字依据,data:{...}}]}。没有值得建档的新内容返回 {"proposals":[]}。',
          chapter: ch.title,
          text: proseText,
          existingCharacters: book.characters().map((c) => ({
            name: c.name,
            aliases: c.aliases,
            identity: c.identity,
            faction: c.faction,
          })),
          existingLore: book.lore().map((l) => ({
            title: l.title,
            category: l.category,
            aliases: l.aliases,
            summary: l.summary,
          })),
        },
        {
          tools: proposalTools,
          allowEmptyWithTools: true,
        },
      )
      // Fallback: if model returned JSON proposals instead of calling tools, ingest them too!
      if (raw.trim()) {
        try {
          const parsed = jsonResult(raw)
          const list = Array.isArray(parsed)
            ? proposalList.parse(parsed)
            : proposalList.parse((parsed as any)?.proposals ?? [])
          for (const item of list) {
            const saved = book.addProposal({
              kind: item.kind,
              mode: item.mode,
              chapter: cid,
              reason: item.reason,
              evidence: item.evidence,
              data: item.data,
            })
            if (!createdProposals.includes(saved.id)) createdProposals.push(saved.id)
          }
        } catch {
          // If tools already created proposals and final text is just a human summary, that's expected.
          if (!createdProposals.length) {
            const parsed = jsonResult(raw)
            const list = Array.isArray(parsed)
              ? proposalList.parse(parsed)
              : proposalList.parse((parsed as any)?.proposals ?? [])
            for (const item of list) {
              const saved = book.addProposal({
                kind: item.kind,
                mode: item.mode,
                chapter: cid,
                reason: item.reason,
                evidence: item.evidence,
                data: item.data,
              })
              if (!createdProposals.includes(saved.id)) createdProposals.push(saved.id)
            }
          }
        }
      }
      return { createdProposals: createdProposals.length, proposalIds: createdProposals }
    }

    if (input.kind === 'archive') {
      available(book, cid)
      if (ch.archive === 'ready') return { revision, unchanged: true }
      const text = book.revision(revision)
      const allCharacters = book.characters()
      const allLore = book.lore()
      const filterDirectory = (scopeText: string) =>
        allCharacters
          .filter((c) => [c.name, ...c.aliases].some((n) => n.trim() && scopeText.includes(n.trim())))
          .map((c) => ({
            name: c.name,
            aliases: c.aliases,
          }))
      const characterDirectory = filterDirectory(text)
      const existingAssets = buildArchiveExistingAssets(allCharacters, allLore, text)
      const predecessors = book.facts(cid).filter((f) => f.status === 'accepted')
      const validSourceIds = new Set<string>()

      const prevSpanStmt = book.db.prepare('SELECT id FROM scene_spans WHERE revision=? AND start=?')
      const overrideStmt = book.db.prepare('SELECT time FROM time_overrides WHERE revision=? AND scene=?')

      const buildMarkers = (
        rawSegments: Array<{ id?: string; start?: string; time: string; pov: string }>,
        rawStarts: number[],
        presetIds?: string[],
      ) => {
        const idMap = new Map<string, string>()
        const markers = rawSegments.map((s, i) => ({
          start: s.start ?? '',
          time: s.time,
          pov: s.pov,
          id: presetIds?.[i] ?? scenes[i]?.id ?? id(),
          goal: '归档',
          characters: [] as string[],
          topics: [] as string[],
          visible: [] as string[],
        }))
        for (let i = 0; i < markers.length; i++) {
          const marker = markers[i]
          if (!presetIds?.[i]) {
            const previous = prevSpanStmt.get(revision, rawStarts[i])
            if (previous) marker.id = String(previous.id)
          }
          const override = overrideStmt.get(revision, marker.id)
          if (override) marker.time = String(override.time)
          if (rawSegments[i].id) idMap.set(rawSegments[i].id!, marker.id)
          idMap.set(`s${i + 1}`, marker.id)
          idMap.set(String(i + 1), marker.id)
          idMap.set(marker.id, marker.id)
        }
        const times = book.sceneDays(cid, markers)
        const parts = markers.map((s, i) => ({
          scene: s.id,
          text: text.slice(rawStarts[i], rawStarts[i + 1]),
          day: times[i],
        }))
        return { markers, times, parts, idMap }
      }

      let starts: number[] = []
      let markers: ReturnType<typeof buildMarkers>['markers'] = []
      let times: (number | null)[] = []
      let parts: Array<{ scene: string; text: string; day: number | null }> = []
      let extracted: {
        facts: ReturnType<typeof parseArchiveAnswer>['facts']
        uses: { source: string; quote: string }[]
        proposals: ProposalItem[]
      } = { facts: [], uses: [], proposals: [] }
      let records: RecordFact[] = []
      let combinedDone = false

      const cachedSpans = book.reusableSceneSpans(cid, revision, text.length)
      if (cachedSpans) {
        starts = cachedSpans.map((s) => s.start)
        const built = buildMarkers(
          cachedSpans.map((s) => ({ time: s.time, pov: s.pov })),
          starts,
          cachedSpans.map((s) => s.id),
        )
        markers = built.markers
        times = built.times
        parts = built.parts
      } else if (text.length <= SINGLE_PASS_ARCHIVE_MAX_CHARS) {
        stage('单轮分场与提取正史')
        const sources = buildArchiveSources(predecessors, text, allCharacters, 48)
        for (const s of sources) validSourceIds.add(s.id)

        type SinglePassOutcome =
          | { mode: 'segments_only'; segments: ReturnType<typeof resolveArchiveSegments>['segments']; starts: number[] }
          | {
              mode: 'combined'
              starts: number[]
              markers: ReturnType<typeof buildMarkers>['markers']
              times: (number | null)[]
              parts: Array<{ scene: string; text: string; day: number | null }>
              records: RecordFact[]
              uses: { source: string; quote: string }[]
              proposals: ProposalItem[]
            }

        const parseSinglePassRaw = (raw: unknown): SinglePassOutcome => {
          if (Array.isArray(raw)) {
            const segs = parseArchiveSegments(raw)
            return { mode: 'segments_only' as const, ...resolveArchiveSegments(text, segs) }
          }
          const parsed = parseCombinedArchiveAnswer(raw)
          const resolved = resolveArchiveSegments(text, parsed.segments)
          const built = buildMarkers(resolved.segments, resolved.starts)
          const remappedFacts = parsed.facts.map((f) => ({
            ...f,
            scene: built.idMap.get(f.scene) ?? built.markers[0].id,
          }))
          const verified = verifyFacts(remappedFacts, built.parts, cid, revision)
          return {
            mode: 'combined' as const,
            starts: resolved.starts,
            markers: built.markers,
            times: built.times,
            parts: built.parts,
            records: verified,
            uses: parsed.uses,
            proposals: parsed.proposals,
          }
        }

        let toolOutcome: SinglePassOutcome | null = null
        const bundleTool = buildArchiveBundleTool((raw) => {
          const out = parseSinglePassRaw(raw)
          toolOutcome = out
          return {
            segments: out.mode === 'combined' ? out.markers.length : out.segments.length,
            facts: out.mode === 'combined' ? out.records.length : 0,
          }
        })
        const segOnlyTool = buildArchiveSegmentTool((raw) => {
          const resolved = resolveArchiveSegments(text, parseArchiveSegments(raw))
          toolOutcome = { mode: 'segments_only', ...resolved }
          return { count: resolved.segments.length }
        })

        const { data } = await call<SinglePassOutcome>(
          'archivist',
          {
            task:
              buildSinglePassArchivePrompt(factFormat) +
              ' 优先直接调用 submit_archive_bundle 工具一次性提交结果（调用后即结束，无需再输出正文）；若不支持工具再输出纯 JSON。',
            characterDirectory,
            existingAssets,
            text,
            sources,
          },
          {
            maxThinkingLevel: 'low',
            maxThinkingChars: ARCHIVIST_MAX_THINKING_CHARS,
            maxTokens: 8192,
            tools: [bundleTool, segOnlyTool],
            maxTurns: 2,
            allowEmptyWithTools: true,
            allowRetryWithTools: true,
            shouldStopAfterTools: () => toolOutcome !== null,
            validate: (t) => toolOutcome ?? parseSinglePassRaw(jsonResult(t)),
          },
        )
        if (data.mode === 'combined') {
          starts = data.starts
          markers = data.markers
          times = data.times
          parts = data.parts
          records = data.records
          extracted = { facts: data.records, uses: data.uses, proposals: data.proposals }
          combinedDone = true
        } else {
          starts = data.starts
          const built = buildMarkers(data.segments, starts)
          markers = built.markers
          times = built.times
          parts = built.parts
        }
      } else {
        stage('从定稿识别场景')
        let toolSegs: ReturnType<typeof resolveArchiveSegments> | null = null
        const segTool = buildArchiveSegmentTool((raw) => {
          const resolved = resolveArchiveSegments(text, parseArchiveSegments(raw))
          toolSegs = resolved
          return { count: resolved.segments.length }
        })
        const {
          data: { segments, starts: resolvedStarts },
        } = await call(
          'archivist',
          {
            task: '按实际正文分场，优先直接调用 submit_scene_segments 工具提交，或返回 JSON 数组，每项 {start:该场开头逐字引文（直接复制该场前10~25字，不加省略号）,time:正文支持的日期或相对时间，不明填未知,pov:视角人物}。第一项从正文首句开始。仅在明确时间跳转、地点切换或视角切换处分场，快速定位后直接提交，无需冗长推演。',
            characterDirectory,
            text,
          },
          {
            maxThinkingLevel: 'low',
            maxThinkingChars: 4500,
            maxTokens: 4096,
            tools: [segTool],
            maxTurns: 2,
            allowEmptyWithTools: true,
            allowRetryWithTools: true,
            shouldStopAfterTools: () => toolSegs !== null,
            validate: (t) => toolSegs ?? resolveArchiveSegments(text, parseArchiveSegments(jsonResult(t))),
          },
        )
        starts = resolvedStarts
        const built = buildMarkers(segments, starts)
        markers = built.markers
        times = built.times
        parts = built.parts
      }

      if (!combinedDone) {
        stage('核对原文证据')
        const archiveTaskPrompt =
          factFormat +
          ' 优先直接调用 submit_archive_extraction 工具提交 {facts,uses,proposals}（提交成功后任务立即结束）；若无法调用工具，则返回纯 JSON 对象 {facts:上述数组,uses:[{source:前文状态ID,quote:本章实际依赖该状态的逐字原句}],proposals:[可选，用于新建重要人物/关键设定，或根据本章实际剧情覆盖更新 existingAssets 中已有的人物/物品/地点/势力/规则设定；每章最多6条，无变化则省略或[]，每项 {kind:"character"|"lore",mode:"create"|"update",reason:理由,evidence:正文逐字依据,data:{人物含name及变更字段，支持 customFields:[{label:"条目名",value:"最新内容",visibility:"public"|"secret"}] 更新作者自定义条目；词条含title及变更字段；更新时只填发生变化的最新字段值，未变化字段省略}}]}。前文索引仅用于关联，不充当新事实的证据。请快速扫读并直接提交，严禁逐句复述或冗长推演。'

        type UnitExtractOutcome = {
          extracted: ReturnType<typeof parseArchiveAnswer>
          records: RecordFact[]
        }

        const mergeUnitOutcomes = (items: Array<UnitExtractOutcome | null>): UnitExtractOutcome => {
          const mergedFacts: ReturnType<typeof parseArchiveAnswer>['facts'] = []
          const mergedUses: { source: string; quote: string }[] = []
          const seenUses = new Set<string>()
          const mergedProposals: ProposalItem[] = []
          const seenProposals = new Set<string>()
          const mergedRecords: RecordFact[] = []
          const seenRecords = new Set<string>()
          for (const item of items) {
            if (!item) continue
            mergedFacts.push(...item.extracted.facts)
            for (const u of item.extracted.uses) {
              const key = `${u.source}\0${u.quote}`
              if (!seenUses.has(key)) {
                seenUses.add(key)
                mergedUses.push(u)
              }
            }
            for (const p of item.extracted.proposals ?? []) {
              const nameKey = String(p.data?.name ?? p.data?.title ?? '').trim()
              const key = `${p.kind}\0${nameKey}`
              if (mergedProposals.length < 8 && (!nameKey || !seenProposals.has(key))) {
                if (nameKey) seenProposals.add(key)
                mergedProposals.push(p)
              }
            }
            for (const rec of item.records) {
              if (!seenRecords.has(rec.id)) {
                seenRecords.add(rec.id)
                mergedRecords.push(rec)
              }
            }
          }
          return {
            extracted: { facts: mergedFacts, uses: mergedUses, proposals: mergedProposals },
            records: mergedRecords,
          }
        }

        const extractUnit = async (
          unit: ArchivePart[],
          sourceLimit: number,
          depth = 0,
          unitSignal: AbortSignal = signal,
        ): Promise<UnitExtractOutcome> => {
          unitSignal.throwIfAborted()
          const unitText = unit.map((p) => p.text).join('\n')
          const unitSources = buildArchiveSources(predecessors, unitText, allCharacters, sourceLimit)
          for (const s of unitSources) validSourceIds.add(s.id)

          let toolResult: UnitExtractOutcome | null = null
          const extractTool = buildArchiveExtractionTool((raw) => {
            const parsed = parseArchiveAnswer(raw)
            const verified = verifyFacts(parsed.facts, unit, cid, revision)
            toolResult = { extracted: parsed, records: verified }
            return { facts: verified.length, proposals: parsed.proposals.length }
          })

          try {
            const { data } = await call<UnitExtractOutcome>(
              'archivist',
              {
                task: archiveTaskPrompt,
                characterDirectory: filterDirectory(unitText),
                existingAssets: buildArchiveExistingAssets(allCharacters, allLore, unitText),
                parts: unit,
                sources: unitSources,
              },
              {
                signal: unitSignal,
                maxThinkingLevel: depth > 0 ? 'off' : 'low',
                maxThinkingChars: depth > 0 ? 3500 : ARCHIVIST_MAX_THINKING_CHARS,
                maxTokens: 6144,
                tools: [extractTool],
                maxTurns: 2,
                allowEmptyWithTools: true,
                allowRetryWithTools: true,
                shouldStopAfterTools: () => toolResult !== null,
                validate: (t) => {
                  if (toolResult) return toolResult
                  const parsed = parseArchiveAnswer(jsonResult(t))
                  return {
                    extracted: parsed,
                    records: verifyFacts(parsed.facts, unit, cid, revision),
                  }
                },
              },
            )
            return data
          } catch (err) {
            if (unitSignal.aborted || depth >= 2 || !isArchiveOverloadErr(err)) throw err
            const halves = splitArchiveUnitInHalf(unit)
            if (!halves) throw err
            stage('单段思考过长，自动拆分为更小分片重试…')
            const subResults = await runParallelFailFast(
              unitSignal,
              halves.map(
                (sub) => (subSignal) => extractUnit(sub, Math.min(24, sourceLimit), depth + 1, subSignal),
              ),
              '同任务归档细分段失败，已中止其余分段',
            )
            return mergeUnitOutcomes(subResults)
          }
        }

        const units = buildArchiveExtractionUnits(parts)

        if (units.length > 1) {
          const concurrency = Math.min(4, units.length)
          const sceneResults: Array<UnitExtractOutcome | null> = new Array(units.length).fill(null)
          let nextIdx = 0
          const worker = async (workerSignal: AbortSignal) => {
            while (true) {
              if (workerSignal.aborted) break
              const idx = nextIdx++
              if (idx >= units.length) break
              sceneResults[idx] = await extractUnit(units[idx], 32, 0, workerSignal)
            }
          }
          await runParallelFailFast(
            signal,
            Array.from({ length: concurrency }, () => (workerSignal) => worker(workerSignal)),
            '同任务归档分段失败，已中止其余分段',
          )
          const merged = mergeUnitOutcomes(sceneResults)
          extracted = merged.extracted
          records = merged.records
        } else {
          const res = await extractUnit(parts, 48)
          extracted = res.extracted
          records = res.records
        }
      }
      markConflictingFactsPending(records)
      book.sync(cid)
      if (book.chapter(cid).revision !== revision) return skippedArchive
      check()
      let proposalsCreated = 0
      const delDepStmt = book.db.prepare(
        'DELETE FROM dependencies WHERE chapter=? AND source=? AND excerpt=?',
      )
      const insDepStmt = book.db.prepare('INSERT OR IGNORE INTO dependencies VALUES(?,?,?)')
      const insSpanStmt = book.db.prepare('INSERT INTO scene_spans VALUES(?,?,?,?,?,?,?,?)')
      const insFactStmt = book.db.prepare('INSERT OR IGNORE INTO facts VALUES(?,?,?,?,?,?)')
      const committed = transaction(book.db, () => {
        if (book.chapter(cid).revision !== revision) return false
        for (const dep of book.deps(cid))
          if (!text.includes(String(dep.excerpt)))
            delDepStmt.run(cid, dep.source, dep.excerpt)
        for (const dep of extracted.uses)
          if (text.includes(dep.quote) && validSourceIds.has(dep.source))
            insDepStmt.run(cid, dep.source, dep.quote)
        book.db.prepare('DELETE FROM scene_spans WHERE revision=?').run(revision)
        markers.forEach((s, i) =>
          insSpanStmt.run(
            cid,
            revision,
            s.id,
            starts[i],
            starts[i + 1] ?? text.length,
            s.pov,
            s.time,
            times[i],
          ),
        )
        book.db.prepare('DELETE FROM facts WHERE chapter=? AND revision=?').run(cid, revision)
        for (const f of records)
          insFactStmt.run(f.id, cid, revision, f.day, f.status, JSON.stringify(f))
        book.db
          .prepare(
            "UPDATE chapters SET archive='ready',endDay=?,scenes=CASE WHEN scenes='[]' THEN ? ELSE scenes END WHERE id=? AND revision=?",
          )
          .run(times.at(-1) ?? null, JSON.stringify(markers), cid, revision)
        return true
      })
      if (!committed) return skippedArchive
      for (const prop of extracted.proposals ?? []) {
        try {
          book.addProposal({
            kind: prop.kind,
            mode: prop.mode,
            chapter: cid,
            reason: prop.reason,
            evidence: prop.evidence,
            data: prop.data,
          })
          proposalsCreated++
        } catch {
          // Ignore malformed optional proposals so core archive never fails.
        }
      }
      return {
        revision,
        accepted: records.filter((f) => f.status === 'accepted').length,
        pending: records.filter((f) => f.status === 'pending').length,
        proposals: proposalsCreated,
        parts: markers,
      }
    }

    if (input.kind === 'review') {
      const text = input.baseText ?? draft.text
      const chunks = splitReviewChunks(text)
      const isChunked = chunks.length > 1
      stage(
        isChunked ? `连续性与文学审稿（长章分段 · 共 ${chunks.length} 段）` : '连续性与文学审稿',
      )
      const chapterWordBudget = resolveChapterWordBudget(book, cid)
      const allFacts = book.facts(cid)
      const continuityFacts = compactFacts(
        allFacts.filter((f) => f.status === 'accepted'),
        60,
      )
      const editorFacts = compactFacts(
        allFacts.filter((f) => f.status === 'accepted' && f.kind === 'disclosure'),
        60,
      )
      const priorDependencies = book.deps(cid)
      const activeDecisions = book.activeDecisionsForChapter(cid).map((d) => ({
        scope: d.scope,
        category: d.category,
        content: d.content,
      }))
      const actualWords = wordCount(text)
      const sharedContinuityAssets = buildContinuityAssets(book, cid, text, scenes)

      type ReportItem = z.infer<typeof reports>[number]
      const alignReportQuotes = (items: ReportItem[], scopeText: string): ReportItem[] => {
        const aligned: ReportItem[] = []
        for (const r of items) {
          const hit =
            findVerbatimEvidence(scopeText, r.quote) ?? findVerbatimEvidence(text, r.quote)
          if (!hit) continue
          aligned.push(hit === r.quote ? r : { ...r, quote: hit })
        }
        return aligned
      }

      const runReviewSlice = async (
        role: 'editor' | 'continuity',
        chunk: (typeof chunks)[number],
        sliceSignal: AbortSignal = signal,
      ): Promise<ReportItem[]> => {
        const taskInstruction = isChunked
          ? `当前为长章分段审稿（第 ${chunk.index + 1}/${chunk.total} 段）。请仅针对本段 text 中真正影响故事成立或阅读体验的明确问题，按影响从重到轻输出 JSON 数组（本段聚焦最关键问题，严禁在思考中逐段复述原文或凑条数），每项含 quote（本段 text 中的逐字原句）、severity（critical、major 或 minor）、type（类别）、issue（问题）、evidence（依据及可用来源）、suggestion（最小修改建议）、edit（allowedEdits 中的一项）。没有问题输出 []。`
          : '按影响从重到轻输出 JSON 数组，每项含 quote（草稿逐字原句）、severity（critical、major 或 minor）、type（类别）、issue（问题）、evidence（依据及可用来源）、suggestion（最小修改建议）、edit（allowedEdits 中的一项）。请聚焦真正影响逻辑成立或阅读体验的明确问题，快速定位后直接输出紧凑 JSON，无需在内部思考中逐段复述原文。没有问题输出 []。'

        // Static chapter-level fields come FIRST for LLM prompt-prefix cache hit rate across chunks;
        // per-chunk volatile fields come LAST.
        const payload: Record<string, unknown> = {
          allowedEdits: editActions,
          scenes,
          facts: role === 'continuity' ? continuityFacts : editorFacts,
          priorDependencies,
          ...(activeDecisions.length ? { decisions: activeDecisions } : {}),
        }
        if (role === 'continuity') {
          const worldNote = getNotes().world
          if (worldNote.trim()) payload.world = worldNote.slice(0, 6000)
          const { characterCards: cards, lore: loreEntries, compacted } = sharedContinuityAssets
          if (cards.length) payload.characterCards = cards
          if (loreEntries.length) payload.lore = loreEntries
          if (compacted)
            payload.assetHint =
              '未直接提及的人物与词条已压缩为索引，核查细节请调用 get_character / get_lore / get_chapter_excerpt。'
        }
        if (role === 'editor' && chapterWordBudget) {
          payload.chapterWordBudget = chapterWordBudget
          payload.actualWords = actualWords
        }
        if (isChunked) {
          payload.chunk = {
            index: chunk.index + 1,
            total: chunk.total,
            note: '仅审读本段 text 并引用本段逐字原句；若提供 contextBefore 仅用于理解承接，不要对 contextBefore 报错。',
          }
          if (chunk.contextBefore) payload.contextBefore = chunk.contextBefore
        }
        payload.text = chunk.text
        payload.task = taskInstruction
        const { data: result } = await call(role, payload, {
          signal: sliceSignal,
          tools: role === 'continuity' ? buildResearchTools(book, cid, 'earlier') : [],
          allowRetryWithTools: role === 'continuity',
          maxTokens: isChunked ? 16384 : undefined,
          validate: (t) => reports.parse(jsonResult(t)),
        })
        return alignReportQuotes(result, chunk.text)
      }

      const mergeRoleReports = (lists: ReportItem[][]): ReportItem[] => {
        const seen = new Set<string>()
        const merged: ReportItem[] = []
        for (const list of lists) {
          for (const item of list) {
            const key = `${item.quote}\0${item.issue.trim()}`
            if (seen.has(key)) continue
            seen.add(key)
            merged.push(item)
          }
        }
        const rank: Record<string, number> = { critical: 0, major: 1, minor: 2 }
        merged.sort((a, b) => {
          const ra = rank[a.severity ?? 'minor'] ?? 2
          const rb = rank[b.severity ?? 'minor'] ?? 2
          if (ra !== rb) return ra - rb
          return text.indexOf(a.quote) - text.indexOf(b.quote)
        })
        return merged.slice(0, 80)
      }

      if (!isChunked) {
        const [continuity, editor] = await runParallelFailFast(
          signal,
          [
            (sliceSignal) => runReviewSlice('continuity', chunks[0], sliceSignal),
            (sliceSignal) => runReviewSlice('editor', chunks[0], sliceSignal),
          ],
          '同任务审稿失败，已中止其余审稿',
        )
        return { continuity, editor }
      }

      // Long chapters (>5000 chars): run chunked continuity & editor passes with bounded
      // concurrency to keep reasoning chains short and prevent upstream gateway timeouts.
      const continuitySlices: ReportItem[][] = Array.from({ length: chunks.length }, () => [])
      const editorSlices: ReportItem[][] = Array.from({ length: chunks.length }, () => [])
      const tasks: { role: 'continuity' | 'editor'; chunkIdx: number }[] = []
      for (let i = 0; i < chunks.length; i++) {
        tasks.push({ role: 'continuity', chunkIdx: i })
        tasks.push({ role: 'editor', chunkIdx: i })
      }
      const concurrency = 2
      let nextTask = 0
      let completedTasks = 0
      const worker = async (workerSignal: AbortSignal) => {
        while (true) {
          if (workerSignal.aborted) break
          const idx = nextTask++
          if (idx >= tasks.length) break
          const t = tasks[idx]
          const items = await runReviewSlice(t.role, chunks[t.chunkIdx], workerSignal)
          if (t.role === 'continuity') continuitySlices[t.chunkIdx] = items
          else editorSlices[t.chunkIdx] = items
          completedTasks++
          stage(`连续性与文学审稿（分段审读 ${completedTasks}/${tasks.length}）`)
        }
      }
      await runParallelFailFast(
        signal,
        Array.from({ length: Math.min(concurrency, tasks.length) }, () => (workerSignal) =>
          worker(workerSignal),
        ),
        '同任务审稿分片失败，已中止其余分片',
      )
      return {
        continuity: mergeRoleReports(continuitySlices),
        editor: mergeRoleReports(editorSlices),
      }
    }

    if (input.kind === 'revise') {
      const sourceText = input.baseText?.trim() ? input.baseText : draft.text
      if (!sourceText.trim()) fail(400, '本章正文为空，无法整章修订')
      const issues = input.issues ?? []
      if (!issues.length && !input.instruction.trim())
        fail(400, '请先勾选审稿问题，或在创作意图中填写修订要求')
      stage(
        issues.length
          ? `执笔 · 整章重写（${issues.length} 条问题）`
          : ch.revision
            ? '执笔 · 再次修订定稿'
            : '执笔 · 定向修订整章',
      )
      const { payload, usedSources } = buildRevisionPayload(
        book,
        cid,
        scenes,
        days,
        sourceText,
        issues,
        input.instruction,
      )
      const { text } = await call('writer', payload, {
        stream: true,
        maxTokens: roleMaxTokens.writer,
      })
      check()
      const excerpt = text.slice(0, 120)
      const used = excerpt ? usedSources.map((source) => ({ source, excerpt })) : []
      return {
        text,
        used,
        baseText: draft.text,
        ...(sourceText !== draft.text ? { sourceText } : {}),
        issueCount: issues.length,
        sourceStamp: stamp,
        plan: ch.scenes,
      }
    }

    if (input.kind === 'adjust_length') {
      const sourceText = input.baseText?.trim() ? input.baseText : draft.text
      if (!sourceText.trim()) fail(400, '本章正文为空，无法扩写或精简')
      const budget = resolveChapterWordBudget(book, cid)
      if (!budget) fail(400, '请先设定全书单章基准字数或本章基准字数')
      const beforeWords = wordCount(sourceText)
      const mode: 'expand' | 'condense' =
        input.lengthMode === 'expand' || input.lengthMode === 'condense'
          ? input.lengthMode
          : beforeWords < budget.min
            ? 'expand'
            : beforeWords > budget.max
              ? 'condense'
              : beforeWords <= budget.target
                ? 'expand'
                : 'condense'
      stage(
        `执笔 · 一键${mode === 'expand' ? '扩写' : '精简'}（${beforeWords.toLocaleString()} → ${budget.min.toLocaleString()}–${budget.max.toLocaleString()} 字）`,
      )
      const { payload, usedSources } = buildLengthAdjustPayload(
        book,
        cid,
        scenes,
        days,
        sourceText,
        budget,
        beforeWords,
        mode,
        input.instruction,
      )
      const { text } = await call('writer', payload, {
        stream: true,
        maxTokens: roleMaxTokens.writer,
      })
      check()
      const afterWords = wordCount(text)
      const excerpt = text.slice(0, 120)
      const used = excerpt ? usedSources.map((source) => ({ source, excerpt })) : []
      return {
        text,
        used,
        baseText: draft.text,
        ...(sourceText !== draft.text ? { sourceText } : {}),
        lengthAdjust: {
          mode,
          beforeWords,
          afterWords,
          target: budget.target,
          min: budget.min,
          max: budget.max,
          inRange: afterWords >= budget.min && afterWords <= budget.max,
        },
        sourceStamp: stamp,
        plan: ch.scenes,
      }
    }

    available(book, cid)
    if (!scenes.length) fail(400, '请先采用或填写分场计划')
    if (input.kind === 'rewrite') {
      const base = input.baseText ?? draft.text
      if (!input.selection?.trim()) fail(400, '请先选择要修改的段落')
      const start = input.start ?? base.indexOf(input.selection)
      if (start < 0 || base.slice(start, start + input.selection.length) !== input.selection)
        fail(409, '选区已变化')
      if (input.start === undefined && base.lastIndexOf(input.selection) !== start)
        fail(409, '原句出现多次，请选中具体段落进行改写')
      let sceneId = input.scene
      if (revision) {
        const segment = book.db
          .prepare('SELECT id,end FROM scene_spans WHERE revision=? AND start<=? AND end>?')
          .get(revision, start, start)
        if (
          base === book.revision(revision) &&
          segment &&
          start + input.selection.length > Number(segment.end)
        )
          fail(400, '请在同一场景内选取一段正文')
        if (segment && scenes.some((s) => s.id === segment.id)) sceneId = String(segment.id)
      }
      if (!sceneId && scenes.length === 1) sceneId = scenes[0].id
      const i = scenes.findIndex((s) => s.id === sceneId)
      if (i < 0) fail(400, '请指定选区所在场景')
      stage('选区改写')
      const { text } = await call(
        'writer',
        {
          material: material(book, cid, scenes[i], days[i]),
          selection: input.selection,
          authorInstruction: input.instruction,
        },
        { stream: true },
      )
      check()
      return {
        text,
        selection: input.selection,
        start,
        baseText: base,
        sourceStamp: stamp,
        plan: ch.scenes,
      }
    }

    const temp: RecordFact[] = []
    const used: { source: string; excerpt: string }[] = []
    const outputs: string[] = []
    const preloadedCards = book.characters()
    const preloadedMaterial = {
      records: book.facts(cid),
      cards: preloadedCards,
      loreEntries: book.lore(),
      canonical: buildAliasMap(preloadedCards),
      chapterBudget: resolveChapterWordBudget(book, cid),
      tolerancePct: book.bookMeta().chapterWordTolerance ?? 20,
    }
    for (const [i, scene] of scenes.entries()) {
      check()
      stage('执笔 · ' + (i + 1) + ' / ' + scenes.length)
      if (i) append('\n\n')
      const sameDayPrev =
        i > 0 && days[i] !== null && days[i - 1] !== null && days[i] === days[i - 1]
          ? outputs[i - 1].slice(-360)
          : ''
      const pack = material(book, cid, scene, days[i], temp, sameDayPrev, scenes.length, preloadedMaterial)
      const { text } = await call('writer', pack, { stream: true, maxTokens: roleMaxTokens.writer })
      outputs.push(text)
      for (const fact of pack.facts) used.push({ source: fact.source, excerpt: text.slice(0, 120) })
      if (i < scenes.length - 1) {
        stage('提取场间衔接')
        const part = { scene: scene.id, day: days[i], text }
        const { data: proposed } = await call(
          'archivist',
          {
            task: '以下是候选稿，仅提取临时状态。' + factFormat,
            parts: [part],
          },
          {
            maxThinkingLevel: 'low',
            maxThinkingChars: 3500,
            maxTokens: 4096,
            validate: (t) =>
              verifyFacts(parseArchiveFacts(jsonResult(t)), [part], cid, 'draft:' + rid),
          },
        )
        temp.push(...proposed)
      }
    }
    check()
    return {
      text: outputs.join('\n\n'),
      used,
      baseText: draft.text,
      sourceStamp: stamp,
      plan: ch.scenes,
    }
  }
}
