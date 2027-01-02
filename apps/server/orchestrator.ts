import { chatPrompt, withGlobalPrompt } from './system-prompt.js'
import { deliverReview, runFileTask } from './pi-file-task.js'
import { z } from 'zod'
import {
  applyLocalReplacements,
  listReconciledAnnotations,
  mergeAnnotationSpans,
  mountReviewAnnotations,
  sanitizeLocalReplacement,
  type ReviewReportLike,
} from './annotations.js'
import { autoMergeChapterAssets, type AutoMergeReport } from './asset-merger.js'
import type { AgentRegistry } from './agent-registry.js'
import type { BlueprintService } from './blueprint.js'
import {
  buildArchiveExistingAssets,
  buildArchiveExtractionUnits,
  buildArchiveSources,
  buildChapterDraftPayload,
  buildContinuityAssets,
  reviewAssetsForChunks,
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
  resolveStyleReferences,
  SINGLE_PASS_ARCHIVE_MAX_CHARS,
  splitArchiveUnitInHalf,
  splitReviewChunks,
  compactChapterIndex,
  stripEmpty,
  verifyFacts,
  type ArchivePart,
  type PreloadedMaterialContext,
  type ReferenceChapterResolver,
} from './context.js'
import {
  buildChiefTools,
  buildResearchTools,
  describeToolCall,
} from './pi-tools.js'
import {
  promptVersion,
  resolveWriterRolePrompt,
  storyboardCheckSystemPrompt,
  type WriterMode,
} from './role-prompts.js'
import {
  roleMaxTokens,
  roleTemperatures,
  runAgent,
  systemText,
  ThinkingOverflowError,
  type AgentTool,
  type PiActivityLogItem,
  type TokenUsage,
  type ToolTraceItem,
} from './runtime-pi.js'
import {
  collectBookSecrets,
  sanitizeRevisionDirective,
  sanitizeSceneForWriter,
  sanitizeWriterPayload,
} from './sanitizer.js'
import type { NodeContext, WorkflowGraphSpec, WorkflowNodeSpec, WorkflowScheduler } from './scheduler.js'
import { capThinkingLevel, DEFAULT_TIMEOUT_SEC, type Role, type Settings, type ThinkingLevel } from './settings.js'
import { wordCount, type Book } from './storage.js'
import {
  buildAliasMap,
  factFormat,
  archiveAnswerSchema,
  archiveFactsSchema,
  archiveSegmentsSchema,
  combinedArchiveSchema,
  parseArchiveAnswer,
  parseArchiveFacts,
  parseArchiveSegments,
  parseCombinedArchiveAnswer,
  proposalItemSchema,
  scenesSchema,
  storyboardBeatSchema,
  styleReferenceListSchema,
  type AnnotationRecord,
  type ChapterStoryboard,
  type ChiefMessageRecord,
  type ProposalItem,
  type RecordFact,
  type Scene,
  type StyleReference,
} from './story.js'
import { fail, hash, id, label, makeSessionId, runParallelFailFast, transaction, uid } from './util.js'

export const MAX_AUTO_REPAIR_ROUNDS = 1

interface DraftOptions {
  mode?: 'quick' | 'full'
  instruction?: string
  reuseExistingScenes?: boolean
  applyToDraft?: boolean
  styleReferences?: StyleReference[]
}

const editActions = [
  '压缩已经交代的内容',
  '修正与本场状态矛盾的动作',
  '限制到本场人物视角',
  '去掉预告或多余解释',
  '调整句式与叙事节奏',
] as const

const reviewReportSchema = z
  .array(
    z.object({
      quote: label,
      issue: label,
      severity: z.enum(['critical', 'major', 'minor']).optional().default('minor'),
      type: label.optional().default(''),
      evidence: z.string().trim().max(1000).optional().default(''),
      suggestion: label,
      edit: z.enum(editActions).optional().default('调整句式与叙事节奏'),
    }),
  )
  .max(80)

export interface StoryboardCheckItem {
  beatId: string
  title: string
  priority: 'must_hit' | 'optional'
  status: 'hit' | 'partial' | 'missed'
  quote: string
  issue: string
  suggestion: string
}

const storyboardCheckSchema = z
  .array(
    z.object({
      beatId: z.string().max(64),
      title: z.string().max(240).optional().default(''),
      priority: z.enum(['must_hit', 'optional']).optional().default('must_hit'),
      status: z.enum(['hit', 'partial', 'missed']).default('hit'),
      quote: z.string().max(400).optional().default(''),
      issue: z.string().max(600).optional().default(''),
      suggestion: z.string().max(600).optional().default(''),
    }),
  )
  .max(60)

const ARCHIVIST_MAX_THINKING_CHARS = 5500
const REVIEW_MAX_THINKING_CHARS = 6000
const PLANNER_MAX_THINKING_CHARS = 8000

function isArchiveOverloadErr(err: unknown): boolean {
  if (err instanceof ThinkingOverflowError) return true
  const msg = err instanceof Error ? err.message : String(err)
  return /timeout|超时|思考字数|耗尽输出上限|length/i.test(msg)
}

export const archiveReverseSyncTargetSchema = z.enum(['outline', 'storyboard', 'both'])
export type ArchiveReverseSyncTarget = z.infer<typeof archiveReverseSyncTargetSchema>

const archiveOutlineSchema = z.preprocess((raw) => {
  if (typeof raw === 'string') return { outline: raw.trim() }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    const text = obj.outline ?? obj.chapterOutline ?? obj.summary ?? ''
    return { outline: typeof text === 'string' ? text.trim() : String(text ?? '').trim() }
  }
  return raw
}, z.object({
  outline: z.string().trim().min(10, '概括后的章节小纲内容过短').max(16000),
}))

const archiveStoryboardSchema = z.preprocess((raw) => {
  if (Array.isArray(raw)) {
    return { chapterIntent: '', storyboards: raw }
  }
  if (!raw || typeof raw !== 'object') return raw
  const obj = raw as Record<string, unknown>
  const rawBeats = Array.isArray(obj.storyboards)
    ? obj.storyboards
    : Array.isArray(obj.beats)
      ? obj.beats
      : []
  const normalizedBeats = rawBeats
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .slice(0, 60)
    .map((b, idx) => {
      const rawPri = String(b.priority ?? 'must_hit').trim().toLowerCase()
      const priority =
        rawPri === 'optional' || /可选|润色|次要/.test(rawPri) ? 'optional' : 'must_hit'
      const title = String(b.title ?? b.name ?? '').trim().slice(0, 240) || `分镜 ${idx + 1}`
      const detail = String(b.detail ?? b.description ?? b.content ?? '').trim().slice(0, 8000)
      const povHint = String(b.povHint ?? b.pov ?? '').trim().slice(0, 120)
      const secretNote = String(b.secretNote ?? b.secret ?? '').trim().slice(0, 4000)
      return {
        id: 'beat_' + id().slice(0, 8),
        title,
        detail,
        priority,
        povHint,
        secretNote,
      }
    })
  return {
    chapterIntent: String(obj.chapterIntent ?? obj.intent ?? '').trim().slice(0, 12000),
    storyboards: normalizedBeats,
  }
}, z.object({
  chapterIntent: z.string().max(12000).default(''),
  storyboards: z.array(storyboardBeatSchema).min(1, '至少需拆分出 1 条分镜卡片').max(60),
}))

export interface RevisionPlanResult {
  recommendedMode: 'local' | 'chapter'
  reason: string
  totalAnnotations: number
  localBlockCount: number
  unanchoredCount: number
  blocks: Array<{
    blockId: string
    startOffset: number
    endOffset: number
    preview: string
    annotationCount: number
    hasAuthorPriority: boolean
    annotationIds: string[]
  }>
  crossSceneImpact: boolean
}

export class Orchestrator {
  constructor(
    readonly settings: Settings,
    readonly scheduler: WorkflowScheduler,
    readonly blueprint: BlueprintService,
    readonly registry?: AgentRegistry,
    readonly resolveReferenceChapter?: ReferenceChapterResolver,
  ) {}

  private async invokeRole<T = string>(
    book: Book,
    cid: string | undefined,
    role: Role,
    payload: unknown,
    signal: AbortSignal,
    opts: {
      ctx?: NodeContext
      callRunId?: string
      stepLabel?: string
      authorChat?: boolean
      systemOverride?: string
      tools?: AgentTool<any>[]
      resultSchema?: z.ZodType
      review?: boolean
      validate?: (text: string) => T
      maxTurns?: number
      maxTokens?: number
      maxThinkingLevel?: ThinkingLevel
      maxThinkingChars?: number
      allowEmptyWithTools?: boolean
      allowRetryWithTools?: boolean
      alreadySanitized?: boolean
      delta?: (chunk: string) => void
      onToolDesc?: (desc: string) => void
      onRegistered?: (entryId: string) => void
      writerMode?: WriterMode
      historyMessages?: Array<{ role: 'user' | 'assistant'; content: string }>
    } = {},
  ): Promise<{ text: string; data: T; usage: TokenUsage }> {
    signal.throwIfAborted()
    const cfg = this.settings.profile(role)
    const isEphemeralWriter = role === 'writer'
    const style = role === 'writer' || role === 'editor' ? book.style() : ''
    const hasStyleRefs = Boolean(
      payload &&
        typeof payload === 'object' &&
        Array.isArray((payload as Record<string, unknown>).styleReferences) &&
        ((payload as Record<string, unknown>).styleReferences as unknown[]).length > 0,
    )
    const baseRolePrompt =
      isEphemeralWriter && opts.writerMode
        ? resolveWriterRolePrompt(this.settings.rolePrompt(role), opts.writerMode, { hasStyleRefs })
        : this.settings.rolePrompt(role)
    const writerStylePreset = isEphemeralWriter
      ? this.settings.resolveWriterStylePreset(book.bookMeta().writerStylePreset)
      : null
    const global = this.settings.systemPrompt()
    const base = opts.systemOverride
      ? withGlobalPrompt(opts.systemOverride, global, role)
      : systemText(role, cfg, style, baseRolePrompt, global, writerStylePreset)
    const sys = opts.authorChat ? chatPrompt(base) : base

    // Hard-isolation sanitizer firewall on EVERY writer invocation
    let sanitizeMeta: { strippedCount: number; warnings: string[] } | undefined
    let effectivePayload: unknown = payload
    if (isEphemeralWriter && !opts.alreadySanitized && payload && typeof payload === 'object') {
      const san = sanitizeWriterPayload(
        payload as Record<string, unknown>,
        collectBookSecrets(book, cid),
      )
      effectivePayload = san.value
      if (san.strippedCount > 0) {
        sanitizeMeta = { strippedCount: san.strippedCount, warnings: san.warnings }
      }
    }
    // Strip opaque server-side fact tracking hashes (source/chapter/revision) before sending to writer.
    if (isEphemeralWriter && effectivePayload && typeof effectivePayload === 'object') {
      const p = { ...(effectivePayload as Record<string, unknown>) }
      const stripFactIds = (arr: unknown) =>
        Array.isArray(arr)
          ? arr.map((f) => {
              if (!f || typeof f !== 'object') return f
              const { source: _s, chapter: _c, revision: _r, ...rest } = f as Record<string, unknown>
              return rest
            })
          : arr
      if (Array.isArray(p.facts)) p.facts = stripFactIds(p.facts)
      if (Array.isArray(p.scenes)) {
        p.scenes = p.scenes.map((sc) =>
          sc && typeof sc === 'object' && Array.isArray((sc as Record<string, unknown>).facts)
            ? { ...(sc as Record<string, unknown>), facts: stripFactIds((sc as Record<string, unknown>).facts) }
            : sc,
        )
      }
      effectivePayload = p
    }
    const msg = JSON.stringify(effectivePayload)

    const rawThinking = this.settings.roleThinking(role)
    const thinkingLevel = opts.maxThinkingLevel
      ? capThinkingLevel(rawThinking, opts.maxThinkingLevel)
      : rawThinking
    const sessionId = isEphemeralWriter ? undefined : makeSessionId(book.bookId, role, cfg.id)
    const maxTokens = cfg.maxTokens ?? opts.maxTokens ?? roleMaxTokens[role]
    const timeoutSec = cfg.timeoutSec ?? DEFAULT_TIMEOUT_SEC

    const startedAt = Date.now()
    const callRunKey = opts.ctx?.graphId ?? opts.callRunId ?? ''
    const baseMeta: Record<string, unknown> = {
      id: cfg.id,
      model: cfg.model,
      name: cfg.name,
      gatewayUrl: cfg.url,
      protocol: cfg.protocol,
      version: promptVersion,
      thinkingLevel,
      maxTokens,
      timeoutSec,
      inputChars: msg.length,
      systemChars: sys.length,
      ...(sanitizeMeta ? { sanitizer: sanitizeMeta } : {}),
      ...(opts.ctx ? { nodeKey: opts.ctx.nodeKey } : {}),
      ...(opts.stepLabel ? { stepLabel: opts.stepLabel } : {}),
      ...(cid ? { chapterId: cid } : {}),
      startedAt,
      status: 'running',
    }

    let callId: number | null = null
    if (callRunKey) {
      try {
        const inserted = book.db
          .prepare('INSERT INTO calls(run,role,profile,instructions,material,tools) VALUES(?,?,?,?,?,?)')
          .run(callRunKey, role, JSON.stringify(baseMeta), sys, opts.authorChat ? msg : 'input.json', '[]')
        callId = Number(inserted.lastInsertRowid)
        opts.ctx?.recordCallId(callId)
      } catch {
        // best-effort call logging
      }
    }

    const activityEvents: PiActivityLogItem[] = []
    const toolTraceSnapshot: ToolTraceItem[] = []
    let lastPhase = 'connecting'
    let thinkingChars = 0
    let outputChars = 0
    let thinkingPreview = ''

    const gatewayKey = cfg.gatewayId ?? cfg.url
    const localController = opts.ctx ? null : new AbortController()
    const onParentAbort = () => {
      localController?.abort(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    if (localController) {
      if (signal.aborted) onParentAbort()
      else signal.addEventListener('abort', onParentAbort, { once: true })
    }
    const effectiveSignal = localController ? localController.signal : signal
    const isChiefChat = !opts.ctx && callRunKey.startsWith('chief_chat:')
    const agentHandle = this.registry?.register(
      {
        source: isChiefChat ? 'chief_chat' : 'workflow',
        book,
        chapterId: cid,
        role,
        workflowKind: opts.ctx?.graphKind ?? (isChiefChat ? 'chief_chat' : 'workflow'),
        taskLabel: opts.stepLabel || opts.ctx?.nodeLabel || undefined,
        graphId: opts.ctx?.graphId,
        nodeKey: opts.ctx?.nodeKey,
        multiNodeWorkflow: Boolean(opts.ctx && opts.ctx.nodeCount > 1),
        suppressAutoNotify: isChiefChat,
        canCancel: true,
        gatewayKey,
        modelId: cfg.id,
        model: cfg.model,
        protocol: cfg.protocol,
        thinkingLevel,
        timeoutSec,
        initialPhase: 'queued',
      },
      opts.ctx
        ? () => this.scheduler.cancelGraph(opts.ctx!.graphId)
        : () => {
            localController!.abort(new DOMException('用户已中止', 'AbortError'))
            return true
          },
    )
    if (agentHandle?.id) opts.onRegistered?.(agentHandle.id)

    const run = () => {
      agentHandle?.setPhase('connecting')
      opts.ctx?.setLiveState({
        phase: 'connecting',
        model: cfg.model,
        thinkingLevel,
        stepLabel: opts.stepLabel ?? '',
        thinkingChars: 0,
        outputChars: 0,
        toolDesc: '',
      })
      return (opts.authorChat ? runAgent : runFileTask)<T>(cfg, sys, msg, effectiveSignal, {
        delta: opts.delta,
        temperature: roleTemperatures[role],
        maxTokens,
        timeoutSec,
        thinkingLevel,
        maxThinkingChars:
          opts.maxThinkingChars ??
          (role === 'continuity' || role === 'editor'
            ? REVIEW_MAX_THINKING_CHARS
            : role === 'planner'
              ? PLANNER_MAX_THINKING_CHARS
              : undefined),
        cacheRetention: 'short',
        sessionId,
        disableContinuation: isEphemeralWriter,
        rejectTruncatedDraft: opts.writerMode === 'draft',
        tools: isEphemeralWriter ? [] : opts.tools,
        maxTurns: isEphemeralWriter ? 1 : opts.maxTurns,
        allowEmptyWithTools: opts.allowEmptyWithTools,
        allowRetryWithTools: opts.allowRetryWithTools,
        historyMessages: isEphemeralWriter ? undefined : opts.historyMessages,
        role,
        isolatedSubagent: isEphemeralWriter,
        stepLabel: opts.stepLabel,
        resultSchema: opts.resultSchema,
        review: opts.review,
        validate: opts.validate,
        onActivity: (evt) => {
          lastPhase = evt.phase
          if (evt.thinkingChars !== undefined) thinkingChars = evt.thinkingChars
          if (evt.outputChars !== undefined) outputChars = evt.outputChars
          if (evt.thinkingPreview !== undefined) thinkingPreview = evt.thinkingPreview
          agentHandle?.onActivity(evt)
          opts.ctx?.setLiveState({
            phase: evt.phase,
            ...(evt.thinkingChars !== undefined ? { thinkingChars: evt.thinkingChars } : {}),
            ...(evt.outputChars !== undefined ? { outputChars: evt.outputChars } : {}),
            ...(evt.thinkingLevel !== undefined ? { thinkingLevel: evt.thinkingLevel } : {}),
          })
          if (evt.log) {
            activityEvents.push(evt.log)
            if (activityEvents.length > 40) {
              activityEvents.splice(0, activityEvents.length - 40)
            }
            if (evt.log.kind === 'retry' || evt.log.kind === 'repair') {
              opts.ctx?.setActivity(evt.log.text)
            }
          }
        },
        onToolEvent: (evt) => {
          if (evt.phase === 'start') {
            const desc = describeToolCall(evt.toolName, evt.args)
            agentHandle?.onToolStart(evt.toolName, evt.args, desc)
            opts.ctx?.setActivity(desc)
            opts.ctx?.setLiveState({ phase: 'tool', toolDesc: desc })
            opts.onToolDesc?.(desc)
          } else {
            agentHandle?.onToolEnd(evt.toolName, evt.args, evt.summary ?? '', Boolean(evt.isError))
            opts.ctx?.setLiveState({ toolDesc: '' })
            toolTraceSnapshot.push({
              toolName: evt.toolName,
              args: evt.args,
              summary: evt.summary ?? '',
              isError: Boolean(evt.isError),
            })
          }
        },
      })
    }

    try {
      const res = opts.ctx
        ? await opts.ctx.withGatewaySlot(gatewayKey, cfg.maxConcurrency, run, effectiveSignal)
        : await this.scheduler.gatewayPool.run(gatewayKey, cfg.maxConcurrency, run, effectiveSignal)

      agentHandle?.finish('done', {
        usage: res.usage,
        outputChars: outputChars || res.text.length,
      })

      if (callId !== null) {
        try {
          const finishedAt = Date.now()
          const doneMeta = {
            ...baseMeta,
            status: 'done',
            phase: 'done',
            finishedAt,
            durationMs: Math.max(0, finishedAt - startedAt),
            thinkingChars,
            outputChars: outputChars || res.text.length,
            usage: res.usage,
            activityEvents,
          }
          book.db
            .prepare('UPDATE calls SET profile=?,tools=? WHERE id=?')
            .run(JSON.stringify(doneMeta), JSON.stringify(res.toolTrace), callId)
        } catch {
          // best-effort call logging
        }
      }

      return { text: res.text, data: res.data, usage: res.usage }
    } catch (err) {
      const errObj = err instanceof Error ? err : new Error(String(err))
      const abortMsg =
        effectiveSignal.aborted &&
        effectiveSignal.reason instanceof Error &&
        effectiveSignal.reason.message
          ? effectiveSignal.reason.message
          : '已中止执行'
      agentHandle?.finish(effectiveSignal.aborted ? 'cancelled' : 'failed', {
        error: effectiveSignal.aborted ? abortMsg : errObj.message,
      })
      if (callId !== null) {
        try {
          const finishedAt = Date.now()
          const anyErr = errObj as Error & { code?: unknown; cause?: unknown }
          const failedMeta = {
            ...baseMeta,
            status: effectiveSignal.aborted ? 'cancelled' : 'failed',
            phase: lastPhase,
            finishedAt,
            durationMs: Math.max(0, finishedAt - startedAt),
            thinkingChars,
            outputChars,
            ...(thinkingPreview ? { thinkingPreview } : {}),
            error: errObj.message,
            errorName: errObj.name,
            ...(anyErr.code !== undefined ? { errorCode: String(anyErr.code) } : {}),
            ...(anyErr.cause !== undefined
              ? {
                  errorCause:
                    anyErr.cause instanceof Error
                      ? anyErr.cause.message
                      : String(anyErr.cause).slice(0, 400),
                }
              : {}),
            ...(errObj.stack ? { errorStack: errObj.stack.split('\n').slice(0, 10).join('\n') } : {}),
            activityEvents,
          }
          book.db
            .prepare('UPDATE calls SET profile=?,tools=? WHERE id=?')
            .run(JSON.stringify(failedMeta), JSON.stringify(toolTraceSnapshot), callId)
        } catch {
          // best-effort call logging
        }
      }
      throw err
    } finally {
      if (localController) {
        signal.removeEventListener('abort', onParentAbort)
      }
    }
  }

  private async runReviewPass(
    book: Book,
    cid: string,
    role: 'continuity' | 'editor',
    text: string,
    scenes: Scene[],
    signal: AbortSignal,
    ctx?: NodeContext,
    styleReferenceHints?: string[],
  ): Promise<z.infer<typeof reviewReportSchema>> {
    const chunks = splitReviewChunks(text)
    const isChunked = chunks.length > 1
    const facts = compactFacts(
      book.facts(cid).filter(f => f.status === 'accepted' && (role === 'continuity' || f.kind === 'disclosure')),
      60,
    )
    const activeDecisions = book.activeDecisionsForChapter(cid).map((d) => ({
      scope: d.scope,
      category: d.category,
      content: d.content,
    }))
    const seenDep = new Set<string>()
    const priorDependencies: Array<{ source: string; excerpt?: string }> = []
    if (role !== 'editor') {
      const seenExcerpts = new Set<string>()
      for (const d of book.deps(cid)) {
        const src = String(d.source ?? '')
        const ex = d.excerpt ? String(d.excerpt) : ''
        const key = `${src}\0${ex}`
        if (seenDep.has(key)) continue
        seenDep.add(key)
        if (ex && seenExcerpts.has(ex)) {
          priorDependencies.push({ source: src })
        } else {
          if (ex) seenExcerpts.add(ex)
          priorDependencies.push({ source: src, ...(ex ? { excerpt: ex } : {}) })
        }
      }
    }
    const reviewFacts =
      role === 'editor'
        ? facts.map(({ id: _id, evidence: _ev, ...rest }) => rest)
        : facts
    const chapterWordBudget = resolveChapterWordBudget(book, cid)
    const actualWords = wordCount(text)
    const notes = book.notes()
    const assetsForChunk =
      role === 'continuity' ? reviewAssetsForChunks(book, text, scenes, isChunked) : null

    const runChunk = async (chunk: (typeof chunks)[number], chunkSignal: AbortSignal) => {
      // Static chapter-level fields come FIRST to maximize LLM prompt-prefix cache hit rate across chunks;
      // volatile per-chunk text and task instructions come LAST.
      const payload: Record<string, unknown> = {
        reviewRole: role,
        allowedEdits: editActions,
        ...(role === 'continuity' && notes.world.trim() ? { world: notes.world.slice(0, 6000) } : {}),
        scenes,
        facts: reviewFacts,
        ...(priorDependencies.length ? { priorDependencies } : {}),
        ...(activeDecisions.length ? { decisions: activeDecisions } : {}),
      }
      if (assetsForChunk) Object.assign(payload, assetsForChunk(chunk))
      if (role === 'editor' && chapterWordBudget) {
        payload.chapterWordBudget = chapterWordBudget
        payload.actualWords = actualWords
      }
      if (role === 'editor' && styleReferenceHints?.length) {
        payload.styleReferenceHints = styleReferenceHints
      }
      if (isChunked) {
        payload.chunk = { index: chunk.index + 1, total: chunk.total }
        if (chunk.contextBefore) payload.contextBefore = chunk.contextBefore
      }
      payload.text = chunk.text
      const taskInstruction = isChunked
        ? `当前为长章分段审稿（第 ${chunk.index + 1}/${chunk.total} 段）。请仅针对本段 text 输出 JSON 数组，每项含 quote、severity(critical|major|minor)、type、issue、evidence、suggestion、edit(allowedEdits)。没有问题输出 []。`
        : '按影响从重到轻输出 JSON 数组，每项含 quote（草稿逐字原句）、severity（critical、major 或 minor）、type、issue、evidence、suggestion、edit（allowedEdits 中的一项）。聚焦真正影响逻辑成立或阅读体验的明确问题，没有问题输出 []。'
      const { data } = await deliverReview(chunkSignal, taskInstruction, (task) =>
        this.invokeRole(book, cid, role, { ...payload, task }, chunkSignal, {
          ctx,
          tools: role === 'continuity' ? buildResearchTools(book, cid, 'earlier') : [],
          allowRetryWithTools: role === 'continuity',
          maxTokens: isChunked ? 16384 : undefined,
          review: true,
          resultSchema: reviewReportSchema,
          validate: (t) => reviewReportSchema.parse(JSON.parse(t)),
        }),
      )
      const aligned: z.infer<typeof reviewReportSchema> = []
      for (const item of data) {
        const hit =
          findVerbatimEvidence(chunk.text, item.quote) ?? findVerbatimEvidence(text, item.quote)
        if (!hit) continue
        aligned.push(hit === item.quote ? item : { ...item, quote: hit })
      }
      return aligned
    }

    const slices = await runParallelFailFast(
      signal,
      chunks.map((c) => (chunkSignal) => runChunk(c, chunkSignal)),
      '同任务审稿分片失败，已中止其余分片',
    )
    const seen = new Set<string>()
    const merged: z.infer<typeof reviewReportSchema> = []
    for (const list of slices) {
      for (const item of list) {
        const key = `${item.quote}\0${item.issue.trim()}`
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(item)
      }
    }
    const rank: Record<string, number> = { critical: 0, major: 1, minor: 2 }
    merged.sort((a, b) => (rank[a.severity] ?? 2) - (rank[b.severity] ?? 2))
    return merged.slice(0, 80)
  }

  private async runStoryboardCheck(
    book: Book,
    cid: string,
    text: string,
    storyboard: ChapterStoryboard,
    signal: AbortSignal,
    ctx?: NodeContext,
  ): Promise<StoryboardCheckItem[]> {
    if (!storyboard.storyboards.length) return []
    const { data } = await this.invokeRole(
      book,
      cid,
      'chief',
      {
        task: '逐条核对作者的细节分镜是否已真实落入本章初稿正文中，输出严格 JSON 数组。',
        chapterIntent: storyboard.chapterIntent,
        storyboards: storyboard.storyboards.map((b) => ({
          beatId: b.id,
          title: b.title,
          detail: b.detail,
          priority: b.priority,
          povHint: b.povHint || undefined,
        })),
        draft: text,
      },
      signal,
      {
        ctx,
        systemOverride: storyboardCheckSystemPrompt,
        maxThinkingLevel: 'low',
        maxTokens: 4096,
        resultSchema: storyboardCheckSchema,
        validate: (t) => storyboardCheckSchema.parse(JSON.parse(t)),
      },
    )
    const byId = new Map(storyboard.storyboards.map((b) => [b.id, b]))
    return data.map((item) => {
      const orig = byId.get(item.beatId)
      const matchedQuote = item.quote ? (findVerbatimEvidence(text, item.quote) ?? '') : ''
      return {
        beatId: item.beatId,
        title: item.title || orig?.title || item.beatId,
        priority: orig?.priority ?? item.priority,
        status: item.status,
        quote: matchedQuote,
        issue: item.issue,
        suggestion: item.suggestion,
      }
    })
  }

  private assertNoRunningChapterGraph(book: Book, cid: string, kinds: string[]) {
    const running = this.scheduler
      .listGraphs(book, cid, 20, true)
      .find((g) => ['queued', 'running'].includes(g.status) && kinds.includes(g.kind))
    if (running) {
      fail(409, '本章已有同类型工作流正在运行中，请等待其完成或取消后再试')
    }
  }

  private buildDraftPipelineSpec(
    book: Book,
    cid: string,
    opts: DraftOptions = {},
  ): WorkflowGraphSpec {
    book.sync()
    const mode = opts.mode ?? 'quick'
    const full = mode === 'full'
    const ch = book.chapter(cid)
    const storyboard = book.storyboard(cid)
    const outline = book.chapterOutline(cid)
    const existingScenes: Scene[] = JSON.parse(ch.scenes)
    const secrets = collectBookSecrets(book, cid)
    const applyToDraft = opts.applyToDraft ?? true
    const initialDraft = book.draft(ch)
    const resolvedRefs = resolveStyleReferences(
      book,
      cid,
      opts.styleReferences,
      this.resolveReferenceChapter,
    )

    const resolveScenesFromCtx = (results: ReadonlyMap<string, Record<string, unknown>>): Scene[] => {
      const planned = results.get('plan_scenes')?.scenes
      return Array.isArray(planned) && planned.length ? (planned as Scene[]) : existingScenes
    }
    const resolveDraftFromCtx = (results: ReadonlyMap<string, Record<string, unknown>>): string => {
      const repaired = results.get('auto_repair')?.draftText
      if (typeof repaired === 'string' && repaired) return repaired
      const drafted = results.get('draft_scenes')?.draftText
      return typeof drafted === 'string' ? drafted : ''
    }

    const waitForArchives = (ctx: NodeContext) =>
      this.scheduler.waitForEarlierArchives(book, cid, ctx.signal, (titles) => {
        ctx.setActivity(`等待前章正史归档完成（${titles.join('、')}）…`)
      })
    const readDecisions = () =>
      book.activeDecisionsForChapter(cid).map(({ id, scope, category, content }) => ({
        id, scope, category, content,
      }))
    const readPrevious = () => {
      const prev = book.earlier(cid).at(-1)
      return prev ? book.revision(prev.revision).slice(-1200) : ''
    }

    // Keep the original full graph's node keys and dependencies for resumable workflows.
    const preparation: WorkflowNodeSpec[] = [
      {
        nodeKey: 'wait_archive',
        role: 'chief',
        label: '检查并等待前章正史归档',
        run: async (ctx) => ({ waited: await waitForArchives(ctx) }),
      },
      {
        nodeKey: 'intel_canon',
        role: 'chief',
        label: '考据 · 查证前文正史、未回收伏笔与生效决议',
        dependsOn: ['wait_archive'],
        run: async () => {
          const allFacts = book.facts(cid)
          const accepted = allFacts.filter((f) => f.status === 'accepted')
          const openThreads = accepted.filter(
            (f) => f.action !== 'end' && (f.kind === 'disclosure' || f.kind === 'open_action'),
          )
          const decisions = readDecisions()
          return {
            factCount: accepted.length,
            openThreadCount: openThreads.length,
            decisionCount: decisions.length,
            decisions,
          }
        },
      },
      {
        nodeKey: 'intel_assets',
        role: 'chief',
        label: '状态 · 盘点出场人物动态与关联词条',
        dependsOn: ['wait_archive'],
        run: async () => {
          const focus = [
            outline,
            storyboard.chapterIntent,
            ...storyboard.storyboards.map((b) => `${b.title} ${b.detail} ${b.povHint ?? ''}`),
          ].join(' ')
          const matchedChars = book
            .characters()
            .filter((c) => [c.name, ...c.aliases].some((n) => n.trim() && focus.includes(n.trim())))
          const matchedLore = book
            .lore()
            .filter((l) => [l.title, ...l.aliases, ...l.tags].some((k) => k.trim() && focus.includes(k.trim())))
          const prevExcerpt = readPrevious()
          return {
            matchedCharacters: matchedChars.map((c) => c.name),
            matchedLore: matchedLore.map((l) => l.title),
            hasPrevExcerpt: Boolean(prevExcerpt),
            prevExcerpt,
          }
        },
      },
    ]
    const drafting: WorkflowNodeSpec[] = [
      {
        nodeKey: 'plan_scenes',
        role: 'planner',
        label: '策划 · 整理脱敏分场',
        dependsOn: full ? ['intel_canon', 'intel_assets'] : [],
        run: async (ctx) => {
          if (!full) await waitForArchives(ctx)
          if (opts.reuseExistingScenes && existingScenes.length > 0) {
            const compiled = existingScenes.map((s) => sanitizeSceneForWriter(s, secrets).value)
            return { reused: true, sceneCount: compiled.length, scenes: compiled }
          }
          ctx.setActivity('策划正在结合本章小纲、分镜卡片与生效决议编译脱敏分场单…')
          const decisions = ctx.results.get('intel_canon')?.decisions ?? readDecisions()
          const intentParts = [
            opts.instruction?.trim() ? `作者补充指示：${opts.instruction.trim()}` : '',
            storyboard.chapterIntent.trim() ? `本章核心想法与禁区：${storyboard.chapterIntent.trim()}` : '',
            storyboard.storyboards.length
              ? '作者细节分镜卡片：\n' +
                storyboard.storyboards
                  .map(
                    (b, idx) =>
                      `${idx + 1}. [id=${b.id}][${b.priority === 'must_hit' ? '必达' : '可选'}] ${b.title}：${b.detail}${b.povHint ? `（视角提示：${b.povHint}）` : ''}${b.secretNote ? `（仅策划可见幕后说明，严禁写入分场字段：${b.secretNote}）` : ''}`,
                  )
                  .join('\n')
              : '',
          ].filter(Boolean)

          const payload: Record<string, unknown> = buildPlannerPayload(book, cid, {
            task:
              '按顺序返回 JSON 数组，每场 {id:可选UUID,pov:人物名,time:故事时间,goal:本场目标,characters:[人物],topics:[动作关键词或公开词条名],visible:[当场可见线索],callbacks:[可选前文事实ID],targetWords:可选目标字数,tone:可选氛围节奏,beatIds:[本场覆盖的作者分镜ID数组],dependsOn:[可选：依赖的前场id数组；平行双线无先后因果时填[]]}。严禁将 secretNote、私密背景或剧透原因写入任何字段。',
            intent: intentParts.join('\n\n') || outline || `撰写章节「${ch.title}」`,
            scenes: existingScenes,
            history: [],
            previous: String(ctx.results.get('intel_assets')?.prevExcerpt ?? readPrevious()),
          })
          if (!full) delete payload.assetHint
          if (Array.isArray(decisions) && decisions.length) payload.decisions = decisions
          if (resolvedRefs.focusHints.length) {
            payload.styleReferenceHints = resolvedRefs.focusHints
          }

          const { data: rawPlan } = await this.invokeRole(book, cid, 'planner', payload, ctx.signal, {
            ctx,
            ...(full
              ? { tools: buildResearchTools(book, cid, 'all'), allowRetryWithTools: true }
              : { maxThinkingLevel: 'low' as const }),
            resultSchema: scenesSchema.min(1),
            validate: (t) => scenesSchema.min(1).parse(JSON.parse(t)),
          })

          let strippedTotal = 0
          const compiled = rawPlan.map((s) => {
            const res = sanitizeSceneForWriter(s, secrets)
            strippedTotal += res.strippedCount
            return res.value
          })

          return {
            sceneCount: compiled.length,
            sanitizedStripped: strippedTotal,
            scenes: compiled,
          }
        },
      },
      {
        nodeKey: 'draft_scenes',
        role: 'writer',
        label: full ? '执笔群 · 分场起草' : '执笔 · 整章起草',
        dependsOn: ['plan_scenes'],
        run: async (ctx) => {
          const compiledScenes = resolveScenesFromCtx(ctx.results)
          if (!full) {
            ctx.setActivity('执笔正在撰写本章正文…')
            const { payload, usedSources } = buildChapterDraftPayload(
              book, cid, compiledScenes, resolvedRefs.writerItems,
            )
            const sanitized = sanitizeWriterPayload(payload, collectBookSecrets(book, cid)).value
            const { text } = await this.invokeRole(book, cid, 'writer', sanitized, ctx.signal, {
              ctx,
              alreadySanitized: true,
              writerMode: 'draft',
            })
            return {
              sceneCount: compiledScenes.length,
              wordCount: wordCount(text),
              writerMaterials: [sanitized],
              draftText: text,
              usedSources: usedSources.map((source) => ({ source, excerpt: text.slice(0, 120) })),
            }
          }
          const days = book.sceneDays(cid, compiledScenes)
          const tempFacts: RecordFact[] = []
          const outputs: string[] = new Array(compiledScenes.length).fill('')
          const localUsed: { source: string; excerpt: string }[] = []
          const materialsLog: Record<string, unknown>[] = []

          const cards = book.characters()
          const preloaded: PreloadedMaterialContext = {
            records: book.facts(cid),
            cards,
            loreEntries: book.lore(),
            canonical: buildAliasMap(cards),
            chapterBudget: resolveChapterWordBudget(book, cid),
            tolerancePct: book.bookMeta().chapterWordTolerance ?? 20,
            ...(resolvedRefs.writerItems.length ? { styleReferences: resolvedRefs.writerItems } : {}),
          }

          const sceneIds = new Set(compiledScenes.map((s) => s.id))
          const hasExplicitParallel = compiledScenes.some(
            (s, idx) => idx > 0 && Array.isArray(s.dependsOn) && s.dependsOn.length === 0,
          )

          if (hasExplicitParallel && compiledScenes.length > 1) {
            const completed = new Set<string>()
            const pendingIndices = new Set(compiledScenes.map((_, i) => i))
            let waveNum = 0
            while (pendingIndices.size > 0) {
              ctx.signal.throwIfAborted()
              const ready: number[] = []
              for (const idx of pendingIndices) {
                const sc = compiledScenes[idx]
                const deps =
                  sc.dependsOn !== undefined
                    ? sc.dependsOn.filter((d) => sceneIds.has(d))
                    : idx > 0
                      ? [compiledScenes[idx - 1].id]
                      : []
                if (deps.every((d) => completed.has(d))) ready.push(idx)
              }
              if (!ready.length) ready.push(Math.min(...pendingIndices))
              waveNum++
              ctx.setActivity(
                `执笔群第 ${waveNum} 批${ready.length > 1 ? `并行起草 ${ready.length} 场` : `起草第 ${ready[0] + 1}/${compiledScenes.length} 场`}…`,
              )

              await runParallelFailFast(
                ctx.signal,
                ready.map((idx) => async (sceneSignal) => {
                  const sc = compiledScenes[idx]
                  const prevIdx = idx - 1
                  const sameDayPrev =
                    prevIdx >= 0 &&
                    completed.has(compiledScenes[prevIdx].id) &&
                    days[idx] !== null &&
                    days[prevIdx] !== null &&
                    days[idx] === days[prevIdx]
                      ? outputs[prevIdx].slice(-360)
                      : ''
                  const pack = material(
                    book,
                    cid,
                    sc,
                    days[idx],
                    [...tempFacts],
                    sameDayPrev,
                    compiledScenes.length,
                    preloaded,
                  )
                  const sanitizedPack = sanitizeWriterPayload(pack as unknown as Record<string, unknown>, secrets).value
                  materialsLog[idx] = sanitizedPack
                  const { text } = await this.invokeRole(book, cid, 'writer', sanitizedPack, sceneSignal, {
                    ctx,
                    maxTokens: roleMaxTokens.writer,
                    alreadySanitized: true,
                    writerMode: 'scene',
                  })
                  outputs[idx] = text
                  for (const f of pack.facts) {
                    localUsed.push({ source: f.source, excerpt: text.slice(0, 120) })
                  }
                }),
                '同任务分场起草失败，已中止其余分场',
              )

              for (const idx of ready) {
                pendingIndices.delete(idx)
                completed.add(compiledScenes[idx].id)
              }

              // Batch-extract inter-scene temp state for the whole wave in ONE archivist call instead of N calls.
              if (pendingIndices.size > 0) {
                const waveParts = ready.map((idx) => ({
                  scene: compiledScenes[idx].id,
                  day: days[idx],
                  text: outputs[idx],
                }))
                try {
                  const { data: proposed } = await this.invokeRole(
                    book,
                    cid,
                    'archivist',
                    { task: '以下是候选稿，仅提取临时状态。' + factFormat, parts: waveParts },
                    ctx.signal,
                    {
                      ctx,
                      maxThinkingLevel: 'low',
                      maxThinkingChars: 3500,
                      maxTokens: 4096,
                      resultSchema: archiveFactsSchema,
                      validate: (t) =>
                        verifyFacts(parseArchiveFacts(JSON.parse(t)), waveParts, cid, 'draft:' + ctx.graphId),
                    },
                  )
                  tempFacts.push(...proposed)
                } catch {
                  // Best-effort temporary state extraction
                }
              }
            }
          } else {
            for (let i = 0; i < compiledScenes.length; i++) {
              ctx.signal.throwIfAborted()
              ctx.setActivity(`执笔起草第 ${i + 1} / ${compiledScenes.length} 场…`)
              const sc = compiledScenes[i]
              const sameDayPrev =
                i > 0 && days[i] !== null && days[i - 1] !== null && days[i] === days[i - 1]
                  ? outputs[i - 1].slice(-360)
                  : ''
              const pack = material(
                book,
                cid,
                sc,
                days[i],
                tempFacts,
                sameDayPrev,
                compiledScenes.length,
                preloaded,
              )
              const sanitizedPack = sanitizeWriterPayload(pack as unknown as Record<string, unknown>, secrets).value
              materialsLog.push(sanitizedPack)
              const { text } = await this.invokeRole(book, cid, 'writer', sanitizedPack, ctx.signal, {
                ctx,
                maxTokens: roleMaxTokens.writer,
                alreadySanitized: true,
                writerMode: 'scene',
              })
              outputs[i] = text
              for (const f of pack.facts) {
                localUsed.push({ source: f.source, excerpt: text.slice(0, 120) })
              }
              if (i < compiledScenes.length - 1) {
                const nextSc = compiledScenes[i + 1]
                const sameDayNext = days[i] !== null && days[i + 1] !== null && days[i] === days[i + 1]
                const curChars = new Set([sc.pov, ...sc.characters].map((n) => preloaded.canonical?.get(n) ?? n))
                const nextChars = [nextSc.pov, ...nextSc.characters].map((n) => preloaded.canonical?.get(n) ?? n)
                const sharesChar = nextChars.some((n) => curChars.has(n))
                if (sameDayNext || sharesChar) {
                  ctx.setActivity(`提取第 ${i + 1} 场临时状态衔接…`)
                  const part = { scene: sc.id, day: days[i], text }
                  try {
                    const { data: proposed } = await this.invokeRole(
                      book,
                      cid,
                      'archivist',
                      { task: '以下是候选稿，仅提取临时状态。' + factFormat, parts: [part] },
                      ctx.signal,
                      {
                        ctx,
                        maxThinkingLevel: 'low',
                        maxThinkingChars: 3500,
                        maxTokens: 4096,
                        resultSchema: archiveFactsSchema,
                        validate: (t) =>
                          verifyFacts(parseArchiveFacts(JSON.parse(t)), [part], cid, 'draft:' + ctx.graphId),
                      },
                    )
                    tempFacts.push(...proposed)
                  } catch {
                    // Best-effort temporary state extraction
                  }
                }
              }
            }
          }

          const draftText = outputs.filter(Boolean).join('\n\n')
          return {
            sceneCount: compiledScenes.length,
            wordCount: wordCount(draftText),
            parallelTracksUsed: hasExplicitParallel,
            writerMaterials: materialsLog,
            draftText,
            usedSources: localUsed,
          }
        },
      },
    ]
    const reviews: WorkflowNodeSpec[] = [
      {
        nodeKey: 'review_continuity',
        role: 'continuity',
        label: '初审 · 连续性审稿（并行）',
        dependsOn: ['draft_scenes'],
        run: async (ctx) => {
          ctx.setActivity('连续性审稿正在核查前文正史与设定…')
          const compiledScenes = resolveScenesFromCtx(ctx.results)
          const draftText = resolveDraftFromCtx(ctx.results)
          const issues = await this.runReviewPass(
            book,
            cid,
            'continuity',
            draftText,
            compiledScenes,
            ctx.signal,
            ctx,
          )
          return {
            count: issues.length,
            criticalCount: issues.filter((i) => i.severity === 'critical').length,
            issues,
          }
        },
      },
      {
        nodeKey: 'review_editor',
        role: 'editor',
        label: '初审 · 文学与去 AI 腔审稿（并行）',
        dependsOn: ['draft_scenes'],
        run: async (ctx) => {
          ctx.setActivity('文学审稿正在核查视角、重复与 AI 腔…')
          const compiledScenes = resolveScenesFromCtx(ctx.results)
          const draftText = resolveDraftFromCtx(ctx.results)
          const issues = await this.runReviewPass(
            book,
            cid,
            'editor',
            draftText,
            compiledScenes,
            ctx.signal,
            ctx,
            resolvedRefs.focusHints,
          )
          return {
            count: issues.length,
            criticalCount: issues.filter((i) => i.severity === 'critical').length,
            issues,
          }
        },
      },
      {
        nodeKey: 'review_storyboard',
        role: 'chief',
        label: '初审 · 分镜落地核对（并行）',
        dependsOn: ['draft_scenes'],
        run: async (ctx) => {
          if (!storyboard.storyboards.length) {
            return { count: 0, missedMustHit: 0, checks: [] }
          }
          ctx.setActivity('正在逐条核对作者细节分镜落地情况…')
          const draftText = resolveDraftFromCtx(ctx.results)
          const checks = await this.runStoryboardCheck(
            book,
            cid,
            draftText,
            storyboard,
            ctx.signal,
            ctx,
          )
          const missedMustHit = checks.filter(
            (b) => b.priority === 'must_hit' && b.status === 'missed',
          )
          return {
            count: checks.length,
            missedMustHit: missedMustHit.length,
            checks,
          }
        },
      },
      {
        nodeKey: 'adjudicate_repair',
        role: 'chief',
        label: '主编裁决门 · 硬伤判定与脱敏修订单（最多自修 1 轮）',
        dependsOn: ['review_continuity', 'review_editor', 'review_storyboard'],
        run: async (ctx) => {
          const initialContinuity = (ctx.results.get('review_continuity')?.issues ?? []) as z.infer<
            typeof reviewReportSchema
          >
          const initialEditor = (ctx.results.get('review_editor')?.issues ?? []) as z.infer<
            typeof reviewReportSchema
          >
          const initialStoryboard = (ctx.results.get('review_storyboard')?.checks ?? []) as StoryboardCheckItem[]
          const draftText = resolveDraftFromCtx(ctx.results)

          const criticalContinuity = initialContinuity.filter((i) => i.severity === 'critical')
          const criticalEditor = initialEditor.filter((i) => i.severity === 'critical')
          const missedMustHit = initialStoryboard.filter(
            (b) => b.priority === 'must_hit' && b.status === 'missed',
          )
          const budget = resolveChapterWordBudget(book, cid)
          const actual = wordCount(draftText)
          const severeWordMismatch =
            budget !== null &&
            (actual < Math.round(budget.min * 0.7) || actual > Math.round(budget.max * 1.35))

          const reasons: string[] = []
          if (criticalContinuity.length) reasons.push(`${criticalContinuity.length} 处连续性严重硬伤`)
          if (missedMustHit.length) reasons.push(`遗漏 ${missedMustHit.length} 条必达分镜`)
          if (criticalEditor.length) reasons.push(`${criticalEditor.length} 处严重文学/AI腔问题`)
          if (severeWordMismatch && budget)
            reasons.push(`字数（${actual}）严重偏离目标区间（${budget.min}–${budget.max}）`)

          if (!reasons.length) {
            const summary = '第一轮内审未发现硬伤，直接跳过自修与终审进入交付'
            ctx.skipNode('auto_repair', '初审无硬伤，跳过自动自修')
            ctx.skipNode('review_final_continuity', '未触发自修，直接复用初审连续性批注')
            ctx.skipNode('review_final_editor', '未触发自修，直接复用初审文学批注')
            ctx.skipNode('review_final_storyboard', '未触发自修，直接复用初审分镜核对')
            return {
              needsRepair: false,
              reason: summary,
              directives: [],
              preserveBeats: [],
            }
          }

          const repairSummary = `触发第 1 轮（上限 ${MAX_AUTO_REPAIR_ROUNDS} 轮）脱敏自修：${reasons.join('、')}`
          const passedMustHit = initialStoryboard
            .filter((b) => b.priority === 'must_hit' && b.status === 'hit')
            .map((b) => b.title)

          const rawDirectives: string[] = [
            ...criticalContinuity.map((c) => `针对「${c.quote}」：${c.issue} → ${c.suggestion}`),
            ...criticalEditor.map((e) => `针对「${e.quote}」：${e.issue} → ${e.suggestion}`),
            ...missedMustHit.map(
              (m) => `补落必达细节「${m.title}」：${m.suggestion || m.issue || '请在合适场景自然写出该细节动作'}`,
            ),
          ]
          if (severeWordMismatch && budget) {
            rawDirectives.push(
              actual < budget.min
                ? `当前约 ${actual} 字偏短，请通过具体动作、环境感官与对白交锋自然充实至 ${budget.min}–${budget.max} 字区间。`
                : `当前约 ${actual} 字偏长，请删减重复解释与拖沓过渡收紧至 ${budget.min}–${budget.max} 字区间。`,
            )
          }

          const sanitizedDirectives = rawDirectives
            .map((d) => sanitizeRevisionDirective(d, secrets).value)
            .filter(Boolean)

          const taggedCritical = [
            ...criticalContinuity.map((i) => ({ ...i, _source: 'continuity' as const })),
            ...criticalEditor.map((i) => ({ ...i, _source: 'editor' as const })),
          ]
          const canUseLocalRepair =
            draftText.length >= 1200 &&
            !severeWordMismatch &&
            missedMustHit.length === 0 &&
            taggedCritical.length > 0 &&
            taggedCritical.length <= 3 &&
            taggedCritical.every((i) => Boolean(i.quote && draftText.includes(i.quote)))

          return {
            needsRepair: true,
            repairMode: canUseLocalRepair ? 'local' : 'chapter',
            reason: repairSummary,
            directives: sanitizedDirectives,
            preserveBeats: passedMustHit,
            criticalIssues: taggedCritical,
          }
        },
      },
      {
        nodeKey: 'auto_repair',
        role: 'writer',
        label: '执笔 · 脱敏自修（第 1/1 轮）',
        dependsOn: ['adjudicate_repair'],
        shouldRun: ({ results }) =>
          results.get('adjudicate_repair')?.needsRepair === true ? true : '无需自修',
        run: async (ctx) => {
          const compiledScenes = resolveScenesFromCtx(ctx.results)
          const draftText = String(ctx.results.get('draft_scenes')?.draftText ?? '')
          const adj = ctx.results.get('adjudicate_repair') ?? {}
          const directives = (adj.directives as string[]) ?? []
          const preserveBeats = (adj.preserveBeats as string[]) ?? []
          const criticalIssues = (adj.criticalIssues ?? []) as Array<
            z.infer<typeof reviewReportSchema>[number] & { _source?: 'continuity' | 'editor' }
          >

          if (adj.repairMode === 'local') {
            ctx.setActivity(`执笔正在对 ${criticalIssues.length} 处局部硬伤执行外科自修…`)
            const syntheticAnns = criticalIssues.map((item, idx) => ({
              id: `auto_${idx}`,
              chapter: cid,
              draftHash: '',
              source: (item._source ?? 'continuity') as 'continuity' | 'editor',
              quote: item.quote,
              startOffset: draftText.indexOf(item.quote),
              endOffset: draftText.indexOf(item.quote) + item.quote.length,
              severity: item.severity,
              type: item.type,
              issue: item.issue,
              evidence: item.evidence,
              suggestion: item.suggestion,
              authorNote: '',
              status: 'accepted' as const,
              runId: ctx.graphId,
              created: Date.now(),
              updated: Date.now(),
            }))
            const { blocks } = mergeAnnotationSpans(draftText, syntheticAnns)
            if (blocks.length > 0) {
              const localResolvedRefs = resolveStyleReferences(
                book, cid, opts.styleReferences, this.resolveReferenceChapter,
                { maxTotalChars: 3600, maxPerItemChars: 1800 },
              )
              const reps = await runParallelFailFast(
                ctx.signal,
                blocks.map((blk) => async (blkSignal) => {
                  const cleanDirective = sanitizeRevisionDirective(blk.consolidatedDirective, secrets).value
                  const { text } = await this.invokeRole(
                    book,
                    cid,
                    'writer',
                    {
                      ...(localResolvedRefs.writerItems.length
                        ? { styleReferences: localResolvedRefs.writerItems }
                        : {}),
                      selection: blk.originalText,
                      contextBefore: blk.contextBefore,
                      contextAfter: blk.contextAfter,
                      revisionDirective: cleanDirective,
                      task: '仅改写 selection 中的文字以修复硬伤，严禁复述 contextBefore/contextAfter，只输出替换 selection 的正文片段。',
                    },
                    blkSignal,
                    {
                      ctx,
                      maxTokens: Math.min(roleMaxTokens.writer, Math.max(1024, blk.originalText.length * 4)),
                      writerMode: 'local',
                    },
                  )
                  return {
                    startOffset: blk.startOffset,
                    endOffset: blk.endOffset,
                    expectedOriginal: blk.originalText,
                    replacementText: sanitizeLocalReplacement(
                      text,
                      blk.originalText,
                      blk.contextBefore,
                      blk.contextAfter,
                    ),
                  }
                }),
                '局部硬伤自修失败',
              )
              const repairedDraft = applyLocalReplacements(draftText, reps)
              return {
                round: 1,
                repairMode: 'local',
                wordCount: wordCount(repairedDraft),
                draftText: repairedDraft,
              }
            }
          }

          ctx.setActivity('执笔正在按脱敏修订单执行唯一一轮自修…')
          const days = book.sceneDays(cid, compiledScenes)
          const instructionLines = [
            ...directives.map((d, i) => `${i + 1}. ${d}`),
            ...(preserveBeats.length
              ? [`【严禁删丢的已通过关键细节】${preserveBeats.join('、')}`]
              : []),
          ]
          const cleanInstruction = sanitizeRevisionDirective(instructionLines.join('\n'), secrets).value

          const { payload } = buildRevisionPayload(
            book,
            cid,
            compiledScenes,
            days,
            draftText,
            criticalIssues.map((i) => ({
              source: i._source ?? 'continuity',
              quote: i.quote,
              severity: i.severity,
              type: i.type,
              issue: i.issue,
              evidence: i.evidence,
              suggestion: i.suggestion,
              edit: i.edit,
            })),
            cleanInstruction,
            resolvedRefs.writerItems,
          )
          const { text } = await this.invokeRole(book, cid, 'writer', payload, ctx.signal, {
            ctx,
            maxTokens: roleMaxTokens.writer,
            writerMode: 'chapter',
          })
          return {
            round: 1,
            repairMode: 'chapter',
            wordCount: wordCount(text),
            draftText: text,
          }
        },
      },
      {
        nodeKey: 'review_final_continuity',
        role: 'continuity',
        label: '方式 B 终审 · 连续性审稿（并行）',
        dependsOn: ['auto_repair'],
        shouldRun: ({ results }) =>
          results.get('adjudicate_repair')?.needsRepair === true ? true : '未触发自修，复用初审结果',
        run: async (ctx) => {
          ctx.setActivity('方式 B 终审：连续性审稿正在复核自修后初稿…')
          const compiledScenes = resolveScenesFromCtx(ctx.results)
          const draftText = resolveDraftFromCtx(ctx.results)
          const issues = await this.runReviewPass(
            book,
            cid,
            'continuity',
            draftText,
            compiledScenes,
            ctx.signal,
            ctx,
          )
          return { count: issues.length, issues }
        },
      },
      {
        nodeKey: 'review_final_editor',
        role: 'editor',
        label: '方式 B 终审 · 文学审稿（并行）',
        dependsOn: ['auto_repair'],
        shouldRun: ({ results }) =>
          results.get('adjudicate_repair')?.needsRepair === true ? true : '未触发自修，复用初审结果',
        run: async (ctx) => {
          ctx.setActivity('方式 B 终审：文学审稿正在复核自修后初稿…')
          const compiledScenes = resolveScenesFromCtx(ctx.results)
          const draftText = resolveDraftFromCtx(ctx.results)
          const issues = await this.runReviewPass(
            book,
            cid,
            'editor',
            draftText,
            compiledScenes,
            ctx.signal,
            ctx,
            resolvedRefs.focusHints,
          )
          return { count: issues.length, issues }
        },
      },
      {
        nodeKey: 'review_final_storyboard',
        role: 'chief',
        label: '方式 B 终审 · 分镜落地复核（并行）',
        dependsOn: ['auto_repair'],
        shouldRun: ({ results }) =>
          results.get('adjudicate_repair')?.needsRepair === true && storyboard.storyboards.length > 0
            ? true
            : '无需复核分镜',
        run: async (ctx) => {
          ctx.setActivity('方式 B 终审：复核分镜落地状态…')
          const draftText = resolveDraftFromCtx(ctx.results)
          const checks = await this.runStoryboardCheck(
            book,
            cid,
            draftText,
            storyboard,
            ctx.signal,
            ctx,
          )
          return { count: checks.length, checks }
        },
      },
    ]
    const deliveryNodes: WorkflowNodeSpec[] = [
      {
        nodeKey: 'deliver_draft',
        role: 'chief',
        label: full ? '交付初稿并挂载正文批注' : '交付初稿',
        dependsOn: full
          ? ['review_final_continuity', 'review_final_editor', 'review_final_storyboard']
          : ['draft_scenes'],
        run: async (ctx) => {
          const compiledScenes = resolveScenesFromCtx(ctx.results)
          const currentDraft = resolveDraftFromCtx(ctx.results)
          const usedSources = (ctx.results.get('draft_scenes')?.usedSources ?? []) as Array<{
            source: string
            excerpt: string
          }>
          const adj = ctx.results.get('adjudicate_repair') ?? {}
          const repairTriggered = adj.needsRepair === true
          const repairRounds = repairTriggered ? Number(ctx.results.get('auto_repair')?.round ?? 1) : 0
          const repairSummary = String(adj.reason ?? '')

          book.sync(cid)
          const latestCh = book.chapter(cid)
          const existingDraft = book.draft(latestCh)
          const baseText = existingDraft.text

          let savedDraftVersion = existingDraft.version
          const applied = applyToDraft && latestCh.revision === ch.revision
            && existingDraft.version === initialDraft.version && latestCh.scenes === ch.scenes
          if (applied) {
            const saved = book.saveDraft(cid, currentDraft, ch.revision, initialDraft.version)
            book.db.prepare('UPDATE chapters SET scenes=? WHERE id=?').run(JSON.stringify(compiledScenes), cid)
            savedDraftVersion = saved.version
            for (const d of usedSources) {
              book.db
                .prepare('INSERT OR IGNORE INTO dependencies VALUES(?,?,?)')
                .run(cid, d.source, d.excerpt)
            }
          }

          const initialContinuity = (ctx.results.get('review_continuity')?.issues ?? []) as z.infer<
            typeof reviewReportSchema
          >
          const initialEditor = (ctx.results.get('review_editor')?.issues ?? []) as z.infer<
            typeof reviewReportSchema
          >
          const initialStoryboard = (ctx.results.get('review_storyboard')?.checks ?? []) as StoryboardCheckItem[]
          const finalContinuity = (ctx.results.get('review_final_continuity')?.issues ?? []) as z.infer<
            typeof reviewReportSchema
          >
          const finalEditor = (ctx.results.get('review_final_editor')?.issues ?? []) as z.infer<
            typeof reviewReportSchema
          >
          const finalStoryboard = (ctx.results.get('review_final_storyboard')?.checks ?? []) as StoryboardCheckItem[]

          const activeContinuity = repairTriggered ? finalContinuity : initialContinuity
          const activeEditor = repairTriggered ? finalEditor : initialEditor
          const activeStoryboard =
            repairTriggered && finalStoryboard.length ? finalStoryboard : initialStoryboard

          const reportsToMount: ReviewReportLike[] = [
            ...activeContinuity.map((c) => ({
              source: 'continuity' as const,
              quote: c.quote,
              severity: c.severity,
              type: c.type || '连续性',
              issue: c.issue,
              evidence: c.evidence,
              suggestion: c.suggestion,
            })),
            ...activeEditor.map((e) => ({
              source: 'editor' as const,
              quote: e.quote,
              severity: e.severity,
              type: e.type || '文学审稿',
              issue: e.issue,
              evidence: e.evidence,
              suggestion: e.suggestion,
            })),
            ...activeStoryboard
              .filter((b) => b.status !== 'hit')
              .map((b) => ({
                source: 'storyboard' as const,
                quote: b.quote,
                severity: (b.priority === 'must_hit' ? 'major' : 'minor') as 'major' | 'minor',
                type: b.status === 'missed' ? '分镜遗漏' : '分镜未充分展开',
                issue: `分镜「${b.title}」${b.status === 'missed' ? '尚未落入正文' : '展开不足'}${b.issue ? `：${b.issue}` : ''}`,
                evidence: '',
                suggestion: b.suggestion,
              })),
          ]

          const mounted = applied && full ? mountReviewAnnotations(book, cid, ctx.graphId, reportsToMount) : []

          return {
            appliedToDraft: applied,
            candidate: applied ? undefined : { reports: reportsToMount, sources: usedSources, scenes: compiledScenes, originalScenes: ch.scenes },
            draftVersion: savedDraftVersion,
            wordCount: wordCount(currentDraft),
            repairTriggered,
            repairRounds,
            repairSummary,
            finalReviewRan: repairTriggered,
            storyboardChecks: activeStoryboard,
            mountedAnnotationCount: mounted.length,
            baseText,
            text: currentDraft,
          }
        },
      },
    ]

    return {
      kind: 'draft_generate',
      chapter: cid,
      chapterWriteLock: cid,
      input: {
        mode,
        instruction: opts.instruction ?? '',
        reuseExistingScenes: Boolean(opts.reuseExistingScenes),
        applyToDraft,
        ...(opts.styleReferences !== undefined ? { styleReferences: opts.styleReferences } : {}),
      },
      nodes: full ? [...preparation, ...drafting, ...reviews, ...deliveryNodes] : [...drafting, ...deliveryNodes],
      onComplete: (results) => {
        const delivery = results.get('deliver_draft') ?? {}
        const scenesRes = resolveScenesFromCtx(results)
        const finalDraft = resolveDraftFromCtx(results)
        const adj = results.get('adjudicate_repair') ?? {}
        const repaired = adj.needsRepair === true
        return {
          mode,
          wordCount: delivery.wordCount ?? wordCount(finalDraft),
          repairTriggered: repaired,
          repairRounds: repaired ? Number(results.get('auto_repair')?.round ?? 1) : 0,
          repairSummary: String(adj.reason ?? ''),
          finalReviewRan: repaired,
          mountedAnnotationCount: delivery.mountedAnnotationCount ?? 0,
          storyboardChecks: delivery.storyboardChecks ?? [],
          appliedToDraft: delivery.appliedToDraft ?? false,
          beforeWords: wordCount(String(delivery.baseText ?? '')),
          afterWords: delivery.wordCount,
          sceneCount: scenesRes.length,
          ...(resolvedRefs.summary.length ? { styleReferences: resolvedRefs.summary } : {}),
          text: finalDraft,
          baseText: delivery.baseText ?? '',
        }
      },
    }
  }

  startDraftPipeline(
    book: Book,
    cid: string,
    opts: DraftOptions = {},
  ): { graphId: string; done: Promise<void> } {
    this.assertNoRunningChapterGraph(book, cid, ['draft_generate'])
    const spec = this.buildDraftPipelineSpec(book, cid, opts)
    return this.scheduler.startGraph(book, spec)
  }

  /**
   * Stage 4: Manual AI Re-Review (Continuity || Editor || StoryboardCheck)
   * Refreshes AI annotations anchored on the latest working draft.
   */
  startReviewAnnotations(book: Book, cid: string): { graphId: string; done: Promise<void> } {
    book.sync(cid)
    const ch = book.chapter(cid)
    const text = book.draft(ch).text
    if (!text.trim()) fail(400, '本章正文为空，无法执行 AI 复审')
    const scenes: Scene[] = JSON.parse(ch.scenes)
    const storyboard = book.storyboard(cid)

    let continuityRes: z.infer<typeof reviewReportSchema> = []
    let editorRes: z.infer<typeof reviewReportSchema> = []
    let sbRes: StoryboardCheckItem[] = []

    const nodes: WorkflowNodeSpec[] = [
      {
        nodeKey: 'review_continuity',
        role: 'continuity',
        label: '连续性复审（并行）',
        run: async (ctx) => {
          continuityRes = await this.runReviewPass(book, cid, 'continuity', text, scenes, ctx.signal, ctx)
          return { count: continuityRes.length }
        },
      },
      {
        nodeKey: 'review_editor',
        role: 'editor',
        label: '文学复审（并行）',
        run: async (ctx) => {
          editorRes = await this.runReviewPass(book, cid, 'editor', text, scenes, ctx.signal, ctx)
          return { count: editorRes.length }
        },
      },
      {
        nodeKey: 'review_storyboard',
        role: 'chief',
        label: '分镜核对（并行）',
        shouldRun: () => (storyboard.storyboards.length > 0 ? true : '无分镜卡片'),
        run: async (ctx) => {
          sbRes = await this.runStoryboardCheck(book, cid, text, storyboard, ctx.signal, ctx)
          return { count: sbRes.length }
        },
      },
      {
        nodeKey: 'mount_annotations',
        role: 'chief',
        label: '挂载最新正文批注',
        dependsOn: ['review_continuity', 'review_editor', 'review_storyboard'],
        run: async (ctx) => {
          const items: ReviewReportLike[] = [
            ...continuityRes.map((c) => ({
              source: 'continuity' as const,
              quote: c.quote,
              severity: c.severity,
              type: c.type || '连续性',
              issue: c.issue,
              evidence: c.evidence,
              suggestion: c.suggestion,
            })),
            ...editorRes.map((e) => ({
              source: 'editor' as const,
              quote: e.quote,
              severity: e.severity,
              type: e.type || '文学审稿',
              issue: e.issue,
              evidence: e.evidence,
              suggestion: e.suggestion,
            })),
            ...sbRes
              .filter((b) => b.status !== 'hit')
              .map((b) => ({
                source: 'storyboard' as const,
                quote: b.quote,
                severity: (b.priority === 'must_hit' ? 'major' : 'minor') as 'major' | 'minor',
                type: b.status === 'missed' ? '分镜遗漏' : '分镜未充分展开',
                issue: `分镜「${b.title}」${b.status === 'missed' ? '尚未落入正文' : '展开不足'}${b.issue ? `：${b.issue}` : ''}`,
                evidence: '',
                suggestion: b.suggestion,
              })),
          ]
          const mounted = mountReviewAnnotations(book, cid, ctx.graphId, items)
          return { mountedCount: mounted.length, continuityCount: continuityRes.length, editorCount: editorRes.length }
        },
      },
    ]

    return this.scheduler.startGraph(book, {
      kind: 'annotations_review',
      chapter: cid,
      nodes,
      onComplete: (results) => results.get('mount_annotations') ?? {},
    })
  }

  /**
   * Stage 4 Optional Pre-flight Plan: Chief quickly scans active/selected annotations
   * and returns a structured local-vs-chapter recommendation for author confirmation.
   */
  planRevision(
    book: Book,
    cid: string,
    annotationIds?: string[],
    instruction = '',
  ): RevisionPlanResult {
    const ch = book.chapter(cid)
    const text = book.draft(ch).text
    if (!text.trim()) fail(400, '本章正文为空')
    const all = listReconciledAnnotations(book, cid)
    const selected = this.selectAnnotationsForRevision(all, annotationIds)
    const { blocks, unanchored } = mergeAnnotationSpans(text, selected)

    const structuralKeywords = /重构|重排|整章|重写|调整结构|换视角|大幅|整体节奏|扩写全章|精简全章/
    const hasStructuralDirective =
      structuralKeywords.test(instruction) ||
      selected.some((a) => structuralKeywords.test(a.issue + ' ' + a.authorNote))
    const coverageRatio =
      text.length > 0
        ? blocks.reduce((acc, b) => acc + (b.endOffset - b.startOffset), 0) / text.length
        : 0
    const crossSceneImpact =
      hasStructuralDirective || unanchored.length > 0 || coverageRatio > 0.55 || selected.length >= 12

    const recommendedMode: 'local' | 'chapter' = crossSceneImpact ? 'chapter' : 'local'
    const reason = crossSceneImpact
      ? hasStructuralDirective
        ? '包含结构重排或整章级修改要求，建议整章统筹调整。'
        : unanchored.length > 0
          ? `存在 ${unanchored.length} 条整章/未锚定批注，建议整章统筹调整。`
          : '批注覆盖范围较大，建议整章调整以保持段落衔接。'
      : blocks.length > 1
        ? `共归并为 ${blocks.length} 处互不重叠的局部选区，适合并行外科手术式局部调整，未批注段落一字不动。`
        : '批注集中于单处局部片段，适合局部精准调整，未批注段落一字不动。'

    return {
      recommendedMode,
      reason,
      totalAnnotations: selected.length,
      localBlockCount: blocks.length,
      unanchoredCount: unanchored.length,
      crossSceneImpact,
      blocks: blocks.map((b) => ({
        blockId: b.blockId,
        startOffset: b.startOffset,
        endOffset: b.endOffset,
        preview: b.originalText.slice(0, 60) + (b.originalText.length > 60 ? '…' : ''),
        annotationCount: b.annotations.length,
        hasAuthorPriority: b.hasAuthorPriority,
        annotationIds: b.annotations.map((a) => a.id),
      })),
    }
  }

  private selectAnnotationsForRevision(
    all: AnnotationRecord[],
    annotationIds?: string[],
  ): AnnotationRecord[] {
    if (annotationIds && annotationIds.length > 0) {
      const idSet = new Set(annotationIds)
      return all.filter((a) => idSet.has(a.id))
    }
    return all.filter(
      (a) =>
        (a.source === 'author' && (a.status === 'open' || a.status === 'accepted')) ||
        (a.source !== 'author' && a.status === 'accepted'),
    )
  }

  /**
   * Stage 4 Confirmed Revision Execution:
   * Strictly author-confirmed. Supports:
   * - `local`: merges overlapping spans, dispatches non-overlapping blocks to PARALLEL ephemeral Writers,
   *   splices in reverse offset order leaving unannotated paragraphs byte-for-byte untouched!
   * - `chapter`: full-chapter rewrite with sanitized consolidated annotations + storyboard beats.
   * - `auto_plan`: picks local or chapter based on `planRevision`.
   * Returns candidate text in graph summary for DiffView acceptance (never silently overwrites draft).
   */
  private buildRevisionSpec(
    book: Book,
    cid: string,
    opts: {
      mode: 'local' | 'chapter' | 'auto_plan'
      annotationIds?: string[]
      instruction?: string
      styleReferences?: StyleReference[]
    },
  ): WorkflowGraphSpec {
    book.sync(cid)
    const ch = book.chapter(cid)
    const baseText = book.draft(ch).text
    if (!baseText.trim()) fail(400, '本章正文为空，无法执行修订')

    const all = listReconciledAnnotations(book, cid)
    const selected = this.selectAnnotationsForRevision(all, opts.annotationIds)
    const instruction = (opts.instruction ?? '').trim()
    if (!selected.length && !instruction) {
      fail(400, '请先勾选批注或填写修订要求后再确认执行')
    }

    const plan = this.planRevision(book, cid, selected.map((s) => s.id), instruction)
    const effectiveMode: 'local' | 'chapter' =
      opts.mode === 'auto_plan' ? plan.recommendedMode : opts.mode
    const secrets = collectBookSecrets(book, cid)
    const scenes: Scene[] = JSON.parse(ch.scenes)
    const days = book.sceneDays(cid, scenes)
    const appliedIds = selected.map((a) => a.id)
    const resolvedRefs = resolveStyleReferences(
      book,
      cid,
      opts.styleReferences,
      this.resolveReferenceChapter,
      effectiveMode === 'local'
        ? { maxTotalChars: 3600, maxPerItemChars: 1800 }
        : { maxTotalChars: 9000, maxPerItemChars: 4000 },
    )

    if (effectiveMode === 'local') {
      const { blocks, unanchored } = mergeAnnotationSpans(baseText, selected)
      if (!blocks.length) {
        fail(400, '所选批注均无有效正文选区锚点，请改用「整章调整」模式')
      }

      const publicChars = book.characters().map((c) => ({
        name: c.name,
        aliases: c.aliases,
        personality: c.personality.trim(),
        identity: c.identity.trim(),
      }))

      const blockNodes: WorkflowNodeSpec[] = blocks.map((blk, idx) => ({
        nodeKey: `local_rewrite_${idx + 1}`,
        role: 'writer',
        label: `执笔 · 局部改写块 #${idx + 1}（${blk.annotations.length} 条批注）`,
        inputSummary: blk.originalText.slice(0, 40),
        run: async (ctx) => {
          ctx.setActivity(`正在并行改写局部块 #${idx + 1}…`)
          const cleanDirective = sanitizeRevisionDirective(
            [blk.consolidatedDirective, instruction ? `【补充说明】${instruction}` : '']
              .filter(Boolean)
              .join('\n'),
            secrets,
          ).value

          const scopeWindow = `${blk.contextBefore} ${blk.originalText} ${blk.contextAfter}`
          const localChars = publicChars
            .filter((c) => [c.name, ...c.aliases].some((n) => n && scopeWindow.includes(n)))
            .map((c) =>
              stripEmpty({
                name: c.name,
                identity: c.identity || undefined,
                personality: c.personality || undefined,
              }),
            )
            .filter((c) => Object.keys(c).length > 1)

          const payload: Record<string, unknown> = {
            ...(resolvedRefs.writerItems.length ? { styleReferences: resolvedRefs.writerItems } : {}),
            ...(localChars.length ? { characters: localChars } : {}),
            ...(scenes.length ? { povHint: scenes[0].pov } : {}),
            selection: blk.originalText,
            contextBefore: blk.contextBefore,
            contextAfter: blk.contextAfter,
            revisionDirective: cleanDirective,
            task:
              '仅改写 selection 中的文字，严格落实 revisionDirective 中的所有修改要求（若多条意见冲突，无条件以作者批注与作者追注为准）。' +
              '保持与 contextBefore 和 contextAfter 的自然衔接，严禁改写或重复 contextBefore/contextAfter，只输出替换 selection 的纯正文文本，不附任何解释。',
          }
          const { text } = await this.invokeRole(book, cid, 'writer', payload, ctx.signal, {
            ctx,
            maxTokens: Math.min(roleMaxTokens.writer, Math.max(1024, blk.originalText.length * 4)),
            writerMode: 'local',
          })
          const cleaned = sanitizeLocalReplacement(
            text,
            blk.originalText,
            blk.contextBefore,
            blk.contextAfter,
          )
          return {
            blockId: blk.blockId,
            replacementText: cleaned,
            beforeLen: blk.originalText.length,
            afterLen: cleaned.length,
          }
        },
      }))

      const stitchNode: WorkflowNodeSpec = {
        nodeKey: 'stitch_local',
        role: 'chief',
        label: '精准缝合局部修改（未批注段落零改动）',
        dependsOn: blockNodes.map((n) => n.nodeKey),
        run: async (ctx) => {
          const reps = blocks.map((b, idx) => {
            const nodeRes = ctx.results.get(`local_rewrite_${idx + 1}`)
            const replacementText = typeof nodeRes?.replacementText === 'string' ? nodeRes.replacementText : ''
            if (!replacementText) fail(500, `局部块 ${b.blockId} 改写结果缺失`)
            return {
              startOffset: b.startOffset,
              endOffset: b.endOffset,
              expectedOriginal: b.originalText,
              replacementText,
            }
          })
          const finalText = applyLocalReplacements(baseText, reps)
          return {
            mode: 'local',
            text: finalText,
            baseText,
            blockCount: blocks.length,
            unanchoredSkipped: unanchored.length,
            appliedAnnotationIds: appliedIds,
            beforeWords: wordCount(baseText),
            afterWords: wordCount(finalText),
            ...(resolvedRefs.summary.length ? { styleReferences: resolvedRefs.summary } : {}),
          }
        },
      }

      return {
        kind: 'revise_local',
        chapter: cid,
        chapterWriteLock: cid,
        input: {
          mode: 'local',
          annotationIds: appliedIds,
          instruction,
          ...(opts.styleReferences !== undefined ? { styleReferences: opts.styleReferences } : {}),
        },
        nodes: [...blockNodes, stitchNode],
        onComplete: (results) => results.get('stitch_local') ?? {},
      }
    }

    const storyboard = book.storyboard(cid)
    const nodes: WorkflowNodeSpec[] = [
      {
        nodeKey: 'chapter_rewrite',
        role: 'writer',
        label: `执笔 · 整章统筹调整（${selected.length} 条批注）`,
        run: async (ctx) => {
          ctx.setActivity('执笔正在统筹落实全部有效批注并保持未质疑情节完整…')
          const sorted = [...selected].sort((a, b) => {
            const aAuth = a.source === 'author' ? 0 : 1
            const bAuth = b.source === 'author' ? 0 : 1
            if (aAuth !== bAuth) return aAuth - bAuth
            return a.startOffset - b.startOffset
          })
          const issues = sorted.map((a) => ({
            source: (a.source === 'continuity' ? 'continuity' : 'editor') as 'continuity' | 'editor',
            quote: a.quote || baseText.slice(0, 40),
            severity: a.severity,
            type: a.source === 'author' ? '作者批注（最高优先）' : a.type || a.source,
            issue: a.issue,
            evidence: a.evidence || undefined,
            suggestion: a.authorNote.trim()
              ? `【作者追注优先】${a.authorNote.trim()}${a.suggestion ? `（参考：${a.suggestion}）` : ''}`
              : a.suggestion || a.issue,
          }))
          const mustHitLines = storyboard.storyboards
            .filter((b) => b.priority === 'must_hit')
            .map((b) => `- ${b.title}：${b.detail}`)
          const combinedInstruction = sanitizeRevisionDirective(
            [
              instruction,
              sorted.some((a) => a.source === 'author')
                ? '重要：多条批注方向冲突时，无条件以「作者批注（最高优先）」及「作者追注优先」为准。'
                : '',
              mustHitLines.length ? '【须完整保留的本章必达分镜】\n' + mustHitLines.join('\n') : '',
            ]
              .filter(Boolean)
              .join('\n\n'),
            secrets,
          ).value

          const { payload } = buildRevisionPayload(
            book,
            cid,
            scenes,
            days,
            baseText,
            issues,
            combinedInstruction,
            resolvedRefs.writerItems,
          )
          const { text } = await this.invokeRole(book, cid, 'writer', payload, ctx.signal, {
            ctx,
            maxTokens: roleMaxTokens.writer,
            writerMode: 'chapter',
          })
          return {
            mode: 'chapter',
            text,
            baseText,
            appliedAnnotationIds: appliedIds,
            beforeWords: wordCount(baseText),
            afterWords: wordCount(text),
            ...(resolvedRefs.summary.length ? { styleReferences: resolvedRefs.summary } : {}),
          }
        },
      },
    ]

    return {
      kind: 'revise_chapter',
      chapter: cid,
      chapterWriteLock: cid,
      input: {
        mode: 'chapter',
        annotationIds: appliedIds,
        instruction,
        ...(opts.styleReferences !== undefined ? { styleReferences: opts.styleReferences } : {}),
      },
      nodes,
      onComplete: (results) => results.get('chapter_rewrite') ?? {},
    }
  }

  startRevision(
    book: Book,
    cid: string,
    opts: {
      mode: 'local' | 'chapter' | 'auto_plan'
      annotationIds?: string[]
      instruction?: string
      styleReferences?: StyleReference[]
    },
  ): { graphId: string; done: Promise<void> } {
    this.assertNoRunningChapterGraph(book, cid, ['revise_local', 'revise_chapter', 'length_adjust'])
    const spec = this.buildRevisionSpec(book, cid, opts)
    return this.scheduler.startGraph(book, spec)
  }

  private buildLengthAdjustSpec(
    book: Book,
    cid: string,
    opts: {
      mode?: 'auto' | 'expand' | 'condense'
      instruction?: string
      styleReferences?: StyleReference[]
    } = {},
  ): WorkflowGraphSpec {
    book.sync(cid)
    const ch = book.chapter(cid)
    const baseText = book.draft(ch).text
    if (!baseText.trim()) fail(400, '本章正文为空，无法调整篇幅')
    const budget = resolveChapterWordBudget(book, cid)
    if (!budget) fail(400, '请先设置全书或本章的基准字数，再执行一键扩写/精简')

    const beforeWords = wordCount(baseText)
    const reqMode = opts.mode ?? 'auto'
    const effectiveMode: 'expand' | 'condense' =
      reqMode === 'expand' || reqMode === 'condense'
        ? reqMode
        : beforeWords < budget.min
          ? 'expand'
          : beforeWords > budget.max
            ? 'condense'
            : beforeWords <= budget.target
              ? 'expand'
              : 'condense'

    const secrets = collectBookSecrets(book, cid)
    const scenes: Scene[] = JSON.parse(ch.scenes)
    const days = book.sceneDays(cid, scenes)
    const storyboard = book.storyboard(cid)
    const instruction = (opts.instruction ?? '').trim()
    const modeLabel = effectiveMode === 'expand' ? '一键扩写' : '一键精简'
    const resolvedRefs = resolveStyleReferences(
      book,
      cid,
      opts.styleReferences,
      this.resolveReferenceChapter,
    )

    const nodes: WorkflowNodeSpec[] = [
      {
        nodeKey: 'length_adjust',
        role: 'writer',
        label: `执笔 · ${modeLabel}（目标 ${budget.min}–${budget.max} 字）`,
        run: async (ctx) => {
          ctx.setActivity(
            effectiveMode === 'expand'
              ? `执笔正在充实细节与动作描写，将本章从 ${beforeWords} 字扩写至 ${budget.min}–${budget.max} 字…`
              : `执笔正在提纯叙事节奏与删减赘笔，将本章从 ${beforeWords} 字精简至 ${budget.min}–${budget.max} 字…`,
          )
          const mustHitLines = storyboard.storyboards
            .filter((b) => b.priority === 'must_hit')
            .map((b) => `- ${b.title}：${b.detail}`)
          const combinedInstruction = sanitizeRevisionDirective(
            [
              instruction,
              mustHitLines.length ? '【须完整保留的本章必达分镜】\n' + mustHitLines.join('\n') : '',
            ]
              .filter(Boolean)
              .join('\n\n'),
            secrets,
          ).value

          const { payload } = buildLengthAdjustPayload(
            book,
            cid,
            scenes,
            days,
            baseText,
            budget,
            beforeWords,
            effectiveMode,
            combinedInstruction,
            resolvedRefs.writerItems,
          )
          const { text } = await this.invokeRole(book, cid, 'writer', payload, ctx.signal, {
            ctx,
            maxTokens: roleMaxTokens.writer,
            writerMode: 'length',
          })
          const afterWords = wordCount(text)
          return {
            mode: effectiveMode,
            text,
            baseText,
            appliedAnnotationIds: [],
            beforeWords,
            afterWords,
            target: budget.target,
            min: budget.min,
            max: budget.max,
            inRange: afterWords >= budget.min && afterWords <= budget.max,
            ...(resolvedRefs.summary.length ? { styleReferences: resolvedRefs.summary } : {}),
          }
        },
      },
    ]

    return {
      kind: 'length_adjust',
      chapter: cid,
      chapterWriteLock: cid,
      input: {
        mode: effectiveMode,
        instruction,
        ...(opts.styleReferences !== undefined ? { styleReferences: opts.styleReferences } : {}),
      },
      nodes,
      onComplete: (results) => results.get('length_adjust') ?? {},
    }
  }

  startLengthAdjust(
    book: Book,
    cid: string,
    opts: {
      mode?: 'auto' | 'expand' | 'condense'
      instruction?: string
      styleReferences?: StyleReference[]
    } = {},
  ): { graphId: string; done: Promise<void> } {
    this.assertNoRunningChapterGraph(book, cid, ['revise_local', 'revise_chapter', 'length_adjust'])
    const spec = this.buildLengthAdjustSpec(book, cid, opts)
    return this.scheduler.startGraph(book, spec)
  }

  /**
   * Apply a confirmed revision candidate (after author DiffView acceptance) and resolve annotations.
   */
  applyRevision(
    book: Book,
    cid: string,
    input: {
      text: string
      base: string
      version: string
      appliedAnnotationIds?: string[]
      graphId?: string
      mode?: 'local' | 'chapter'
    },
  ) {
    const graph = input.graphId ? this.scheduler.getGraph(book, input.graphId) : undefined
    if (graph && (graph.chapter !== cid || graph.status !== 'done' || graph.summary.resolution ||
        !['draft_generate', 'revise_local', 'revise_chapter', 'length_adjust'].includes(graph.kind)))
      fail(409, '候选稿状态已变化，请重新比较')
    if (graph?.kind === 'draft_generate') {
      if (graph.summary.appliedToDraft || graph.summary.text !== input.text) fail(409, '初稿已更新，请重新比较')
      const candidate = graph.nodes.find(n => n.nodeKey === 'deliver_draft')?.result.candidate as
        { reports: ReviewReportLike[]; sources: { source: string; excerpt: string }[]; scenes: Scene[]; originalScenes: string } | undefined
      const draft = book.saveDraft(cid, input.text, input.base, input.version)
      transaction(book.db, () => {
        if (candidate) {
          book.db.prepare('UPDATE chapters SET scenes=? WHERE id=? AND scenes=?')
            .run(JSON.stringify(candidate.scenes), cid, candidate.originalScenes)
          for (const d of candidate.sources)
            book.db.prepare('INSERT OR IGNORE INTO dependencies VALUES(?,?,?)').run(cid, d.source, d.excerpt)
          if (graph.summary.mode !== 'quick') mountReviewAnnotations(book, cid, graph.id, candidate.reports)
        }
        this.scheduler.updateGraphSummary(book, graph.id, { ...graph.summary, resolution: 'applied', appliedAt: Date.now() })
      })
      return { draft, resolvedCount: 0, clearedCount: 0 }
    }
    const saved = book.saveDraft(cid, input.text, input.base, input.version)
    const nextHash = hash(input.text)
    const resolvedIds: string[] = []
    for (const aid of input.appliedAnnotationIds ?? []) {
      try {
        book.updateAnnotation(aid, { status: 'resolved', draftHash: nextHash })
        resolvedIds.push(aid)
      } catch {
        // ignore if already deleted
      }
    }
    let effectiveMode = input.mode
    if (graph) {
      effectiveMode ??=
        graph.kind === 'revise_chapter' || graph.kind === 'length_adjust' ? 'chapter' : 'local'
      this.scheduler.updateGraphSummary(book, graph.id, {
        ...graph.summary, resolution: 'applied', appliedAt: Date.now(),
      })
    }
    // For full-chapter revisions, also clear leftover unaccepted open AI annotations from the pre-rewrite draft
    // so stale AI highlights do not linger over the newly rewritten prose.
    const clearedCount = effectiveMode === 'chapter' ? book.clearOpenAiAnnotations(cid) : 0
    return { draft: saved, resolvedCount: resolvedIds.length, clearedCount }
  }

  /**
   * Explicitly discard a pending revision candidate so it will not resurface on reload.
   */
  discardRevision(book: Book, cid: string, graphId: string) {
    const g = this.scheduler.getGraph(book, graphId)
    if (g.chapter !== cid || g.status !== 'done' || g.summary.resolution ||
        !(g.kind === 'revise_local' || g.kind === 'revise_chapter' || g.kind === 'length_adjust' || (g.kind === 'draft_generate' && g.summary.appliedToDraft === false))) {
      fail(400, '无效的修订任务')
    }
    this.scheduler.updateGraphSummary(book, graphId, {
      ...(g.summary ?? {}),
      resolution: 'discarded',
      discardedAt: Date.now(),
    })
    return { ok: true, graphId }
  }

  /**
   * Stage 5: Author confirms chapter complete → immediate finalize + zero-wait background archive
   * + approval-free automatic asset merge with manual-field lock & audit log!
   */
  completeChapter(
    book: Book,
    cid: string,
    input: { text: string; base: string; version: string },
  ): { revision: string; graphId: string | null; done: Promise<void> | null } {
    book.sync(cid)
    const ch = book.chapter(cid)
    if (book.draft(ch).version !== input.version && !(ch.revision && book.revision(ch.revision) === input.text)) {
      fail(409, '工作稿已更新，请先比较')
    }
    const sameRevisionAlreadyFinalized = Boolean(
      ch.revision && book.revHash(ch.revision) === hash(input.text),
    )
    if (sameRevisionAlreadyFinalized && this.scheduler.isArchiveRunning(book.bookId, cid)) {
      fail(409, '本章当前版本正在后台归档中，请等待当前归档完成')
    }
    const revision = book.finalize(cid, input.text, input.base)

    // If archivist model isn't bound (and external takeover isn't active), return cleanly after finalizing
    if (!this.settings.hasRoleModel('archivist')) {
      return { revision, graphId: null, done: null }
    }

    const { graphId, done } = this.startSilentArchive(book, cid, revision)
    return { revision, graphId, done }
  }

  startSilentArchive(
    book: Book,
    cid: string,
    revision: string,
  ): { graphId: string; done: Promise<void> } {
    let extractedFacts: RecordFact[] = []
    let extractedProposals: z.infer<typeof proposalItemSchema>[] = []
    let mergeReport: AutoMergeReport | null = null
    let superseded = false
    const obsolete = () => {
      book.sync(cid)
      superseded = book.chapter(cid).revision !== revision
      return superseded
    }
    const skipped = { skipped: true, reason: '已有新版，本次归档已跳过' }

    const initialText = book.revision(revision)
    const initialCachedSpans = book.reusableSceneSpans(cid, revision, initialText.length)
    const canPipelineLongSeg =
      !initialCachedSpans && initialText.length > SINGLE_PASS_ARCHIVE_MAX_CHARS
    let prevArchiveResolve!: () => void
    const prevArchiveDone = new Promise<void>((resolve) => {
      prevArchiveResolve = resolve
    })

    const nodes: WorkflowNodeSpec[] = [
      {
        nodeKey: 'wait_prev_archive',
        role: 'chief',
        label: '检查前章归档顺序依赖',
        run: async (ctx) => {
          try {
            const waited = await this.scheduler.waitForEarlierArchives(book, cid, ctx.signal, (titles) => {
              ctx.setActivity(`等待前章归档完成（${titles.join('、')}）…`)
            })
            return { waited }
          } finally {
            prevArchiveResolve()
          }
        },
      },
      {
        nodeKey: 'archivist_extract',
        role: 'archivist',
        label: '归档专员 · 提取正史变化、场景切片与人物/词条资产',
        dependsOn: canPipelineLongSeg ? [] : ['wait_prev_archive'],
        run: async (ctx) => {
          if (obsolete()) return skipped
          const ch = book.chapter(cid)
          const text = book.revision(revision)
          const scenes: Scene[] = JSON.parse(ch.scenes)
          const allCharacters = book.characters()
          const allLore = book.lore()
          const filterDirectory = (scopeText: string) =>
            allCharacters
              .filter((c) => [c.name, ...c.aliases].some((n) => n.trim() && scopeText.includes(n.trim())))
              .map((c) => ({ name: c.name, aliases: c.aliases }))
          const characterDirectory = filterDirectory(text)
          const existingAssets = buildArchiveExistingAssets(allCharacters, allLore, text)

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
          let extractedUses: { source: string; quote: string }[] = []
          const validSourceIds = new Set<string>()
          let combinedDone = false
          let reusedSceneSpans = false

          const cachedSpans = book.reusableSceneSpans(cid, revision, text.length)
          if (cachedSpans) {
            reusedSceneSpans = true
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
            ctx.setActivity('归档专员正在一次扫描分场并提取正史与资产…')
            const predecessors = book.facts(cid).filter((f) => f.status === 'accepted')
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
              const records = verifyFacts(remappedFacts, built.parts, cid, revision)
              return {
                mode: 'combined' as const,
                starts: resolved.starts,
                markers: built.markers,
                times: built.times,
                parts: built.parts,
                records,
                uses: parsed.uses,
                proposals: parsed.proposals,
              }
            }

            const { data } = await this.invokeRole<SinglePassOutcome>(
              book,
              cid,
              'archivist',
              {
                task:
                  buildSinglePassArchivePrompt(factFormat) +
                  ' 将完整结果写入 result.json。',
                characterDirectory,
                existingAssets,
                text,
                sources,
              },
              ctx.signal,
              {
                ctx,
                stepLabel: '归档第1步：场景切片识别',
                maxThinkingLevel: 'low',
                maxThinkingChars: ARCHIVIST_MAX_THINKING_CHARS,
                maxTokens: 8192,
                maxTurns: 2,
                allowRetryWithTools: true,
                resultSchema: combinedArchiveSchema,
                validate: (t) => parseSinglePassRaw(JSON.parse(t)),
              },
            )

            if (obsolete()) return skipped
            if (data.mode === 'combined') {
              starts = data.starts
              markers = data.markers
              times = data.times
              parts = data.parts
              extractedFacts = data.records
              extractedUses = data.uses
              extractedProposals = data.proposals
              combinedDone = true
            } else {
              starts = data.starts
              const built = buildMarkers(data.segments, starts)
              markers = built.markers
              times = built.times
              parts = built.parts
            }
          } else {
            ctx.setActivity('归档专员正在识别章节场景切片…')
            const {
              data: { segments, starts: resolvedStarts },
            } = await this.invokeRole(
              book,
              cid,
              'archivist',
              {
                task: '按实际正文分场，写入 JSON 数组，每项 {start:该场开头逐字引文（直接复制该场前10~25字，不加省略号）,time:正文支持的日期或相对时间，不明填未知,pov:视角人物}。第一项从正文首句开始。仅在明确时间跳转、地点切换或视角切换处分场，快速定位后直接提交，无需冗长推演。',
                characterDirectory,
                text,
              },
              ctx.signal,
              {
                ctx,
                stepLabel: '归档第1步：场景切片识别',
                maxThinkingLevel: 'low',
                maxThinkingChars: 4500,
                maxTokens: 4096,
                maxTurns: 2,
                allowRetryWithTools: true,
                resultSchema: archiveSegmentsSchema,
                validate: (t) => resolveArchiveSegments(text, parseArchiveSegments(JSON.parse(t))),
              },
            )
            if (obsolete()) return skipped
            if (canPipelineLongSeg) {
              await prevArchiveDone
              ctx.signal.throwIfAborted()
              if (obsolete()) return skipped
            }
            starts = resolvedStarts
            const built = buildMarkers(segments, starts)
            markers = built.markers
            times = built.times
            parts = built.parts
          }

          if (!combinedDone) {
            const predecessors = book.facts(cid).filter((f) => f.status === 'accepted')
            const archiveTaskPrompt =
              factFormat +
              ' 写入纯 JSON 对象 {facts:上述数组,uses:[{source:前文状态ID,quote:本章实际依赖该状态的逐字原句}],proposals:[可选，用于新建重要人物/关键设定，或根据本章实际剧情覆盖更新 existingAssets 中已有的人物/物品/地点/势力/规则设定；每章最多6条，无变化则省略或[]，每项 {kind:"character"|"lore",mode:"create"|"update",reason:理由,evidence:正文逐字依据,data:{人物含name及变更字段，支持 customFields:[{label:"条目名",value:"最新内容",visibility:"public"|"secret"}] 更新作者自定义条目；词条含title及变更字段；更新时只填发生变化的最新字段值，未变化字段省略}}]}。前文索引仅用于关联，不充当新事实的证据。请快速扫读并直接提交，严禁逐句复述或冗长推演。'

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
              stepLabel: string,
              sourceLimit: number,
              depth = 0,
              unitSignal: AbortSignal = ctx.signal,
            ): Promise<UnitExtractOutcome> => {
              unitSignal.throwIfAborted()
              const unitText = unit.map((p) => p.text).join('\n')
              const unitSources = buildArchiveSources(predecessors, unitText, allCharacters, sourceLimit)
              for (const s of unitSources) validSourceIds.add(s.id)

              try {
                const { data } = await this.invokeRole<UnitExtractOutcome>(
                  book,
                  cid,
                  'archivist',
                  {
                    task: archiveTaskPrompt,
                    characterDirectory: filterDirectory(unitText),
                    existingAssets: buildArchiveExistingAssets(allCharacters, allLore, unitText),
                    parts: unit,
                    sources: unitSources,
                  },
                  unitSignal,
                  {
                    ctx,
                    stepLabel,
                    maxThinkingLevel: depth > 0 ? 'off' : 'low',
                    maxThinkingChars: depth > 0 ? 3500 : ARCHIVIST_MAX_THINKING_CHARS,
                    maxTokens: 6144,
                    maxTurns: 2,
                    allowRetryWithTools: true,
                    resultSchema: archiveAnswerSchema,
                    validate: (t) => {
                      const parsed = parseArchiveAnswer(JSON.parse(t))
                      return {
                        extracted: parsed,
                        records: verifyFacts(parsed.facts, unit, cid, revision),
                      }
                    },
                  },
                )
                return data
              } catch (err) {
                if (unitSignal.aborted || obsolete() || depth >= 2 || !isArchiveOverloadErr(err)) {
                  throw err
                }
                const halves = splitArchiveUnitInHalf(unit)
                if (!halves) throw err
                ctx.setActivity(`${stepLabel} 思考过长/超时，自动拆分为 2 个小段重试…`)
                const subResults = await runParallelFailFast(
                  unitSignal,
                  halves.map(
                    (sub, subIdx) => (subSignal) =>
                      extractUnit(
                        sub,
                        `${stepLabel}·细分${subIdx + 1}/2`,
                        Math.min(24, sourceLimit),
                        depth + 1,
                        subSignal,
                      ),
                  ),
                  '同任务归档细分段失败，已中止其余分段',
                )
                return mergeUnitOutcomes(subResults)
              }
            }

            const units = buildArchiveExtractionUnits(parts)

            if (units.length > 1) {
              const concurrency = Math.min(4, units.length)
              let completed = 0
              ctx.setActivity(`归档专员正在并发提取正史与资产（0/${units.length} 段）…`)
              const unitResults: Array<UnitExtractOutcome | null> = new Array(units.length).fill(null)
              let nextIdx = 0

              const worker = async (workerSignal: AbortSignal) => {
                while (true) {
                  if (workerSignal.aborted || obsolete()) break
                  const idx = nextIdx++
                  if (idx >= units.length) break
                  unitResults[idx] = await extractUnit(
                    units[idx],
                    `归档第2步：分段提取（${idx + 1}/${units.length}）`,
                    32,
                    0,
                    workerSignal,
                  )
                  completed++
                  ctx.setActivity(`归档专员正在并发提取正史与资产（${completed}/${units.length} 段）…`)
                }
              }

              await runParallelFailFast(
                ctx.signal,
                Array.from({ length: concurrency }, () => (workerSignal) => worker(workerSignal)),
                '同任务归档分段失败，已中止其余分段',
              )
              if (obsolete()) return skipped

              const merged = mergeUnitOutcomes(unitResults)
              extractedFacts = merged.records
              extractedUses = merged.extracted.uses
              extractedProposals = merged.extracted.proposals
            } else {
              ctx.setActivity('归档专员正在提取正史变化与资产增量…')
              const data = await extractUnit(parts, '归档第2步：正史与资产增量提取', 48)
              extractedFacts = data.records
              extractedUses = data.extracted.uses
              extractedProposals = data.extracted.proposals ?? []
            }
          }

          markConflictingFactsPending(extractedFacts)

          if (obsolete()) return skipped
          const delDepStmt = book.db.prepare(
            'DELETE FROM dependencies WHERE chapter=? AND source=? AND excerpt=?',
          )
          const insDepStmt = book.db.prepare('INSERT OR IGNORE INTO dependencies VALUES(?,?,?)')
          const insSpanStmt = book.db.prepare('INSERT INTO scene_spans VALUES(?,?,?,?,?,?,?,?)')
          const insFactStmt = book.db.prepare('INSERT OR IGNORE INTO facts VALUES(?,?,?,?,?,?)')
          transaction(book.db, () => {
            if (book.chapter(cid).revision !== revision) { superseded = true; return }
            for (const dep of book.deps(cid)) {
              if (!text.includes(String(dep.excerpt))) {
                delDepStmt.run(cid, dep.source, dep.excerpt)
              }
            }
            for (const dep of extractedUses) {
              if (text.includes(dep.quote) && validSourceIds.has(dep.source)) {
                insDepStmt.run(cid, dep.source, dep.quote)
              }
            }
            book.db.prepare('DELETE FROM scene_spans WHERE revision=?').run(revision)
            markers.forEach((s, i) =>
              insSpanStmt.run(cid, revision, s.id, starts[i], starts[i + 1] ?? text.length, s.pov, s.time, times[i]),
            )
            book.db.prepare('DELETE FROM facts WHERE chapter=? AND revision=?').run(cid, revision)
            for (const f of extractedFacts) {
              insFactStmt.run(f.id, cid, revision, f.day, f.status, JSON.stringify(f))
            }
            book.db
              .prepare(
                "UPDATE chapters SET archive='ready',endDay=?,scenes=CASE WHEN scenes='[]' THEN ? ELSE scenes END WHERE id=? AND revision=?",
              )
              .run(times.at(-1) ?? null, JSON.stringify(markers), cid, revision)
          })

          return {
            factCount: extractedFacts.length,
            proposalCount: extractedProposals.length,
            sceneCount: markers.length,
            singlePass: combinedDone,
            reusedSceneSpans,
          }
        },
      },
      {
        nodeKey: 'asset_auto_merge',
        role: 'chief',
        label: '自动资产合并入库（按剧情实况更新 + 审计留痕）',
        dependsOn: ['archivist_extract', 'wait_prev_archive'],
        run: async () => {
          if (superseded || obsolete()) return skipped
          mergeReport = autoMergeChapterAssets(book, cid, revision, extractedProposals, extractedFacts, {
            autoAcceptInferredFacts: true,
            overwriteExisting: true,
          })
          return mergeReport as unknown as Record<string, unknown>
        },
      },
    ]

    const { graphId, done } = this.scheduler.startGraph(book, {
      kind: 'complete_archive',
      chapter: cid,
      input: { revision },
      nodes,
      onComplete: () => ({
        revision,
        ...(superseded ? skipped : mergeReport ?? {}),
      }),
    })

    // Register archive promise so Chapter N+1 waits smoothly when entering draft/archive
    this.scheduler.registerArchive(book.bookId, cid, done)
    return { graphId, done }
  }

  /**
   * Closed-loop reverse feedback:
   * Given an already-archived chapter (archive === 'ready'), dispatch Planner to
   * re-summarize the chapter outline and/or reverse-split director storyboards
   * strictly grounded in the archived prose, scene spans, and canon facts.
   */
  startArchiveReverseSync(
    book: Book,
    cid: string,
    target: ArchiveReverseSyncTarget = 'outline',
  ): { graphId: string; done: Promise<void> } {
    book.sync(cid)
    const ch = book.chapter(cid)
    if (!ch.revision || ch.archive !== 'ready') {
      fail(409, '仅已归档章节支持从归档结果概括小纲或拆分分镜，请先完成定稿并等待归档就绪')
    }
    if (this.scheduler.isArchiveRunning(book.bookId, cid)) {
      fail(409, '本章正在后台归档中，请等待归档完成后再执行')
    }
    const revision = ch.revision
    const archivedText = book.revision(revision)
    if (!archivedText.trim()) {
      fail(409, '本章已归档正文为空，无法概括小纲或拆分分镜')
    }
    if (!this.settings.hasRoleModel('planner')) {
      fail(400, '请先在「Agent 设置」中为「策划」绑定模型')
    }

    const activeGraphs = this.scheduler
      .listGraphs(book, cid, 20, true)
      .filter((g) => g.status === 'queued' || g.status === 'running')
    const overlaps = activeGraphs.some((g) => {
      if (g.kind === 'archive_reverse_sync') return true
      if (target === 'both') return g.kind === 'archive_outline' || g.kind === 'archive_storyboard'
      if (target === 'outline') return g.kind === 'archive_outline'
      return g.kind === 'archive_storyboard'
    })
    if (overlaps) {
      fail(409, '本章正在从归档结果同步小纲或分镜，请等待当前任务完成')
    }

    const isObsolete = () => {
      book.sync(cid)
      const cur = book.chapter(cid)
      return cur.revision !== revision || cur.archive !== 'ready'
    }

    const spans = book.chapterArchivedSpans(cid, revision)
    const archivedScenes = spans.map((s, i) => ({
      index: i + 1,
      id: s.id,
      pov: s.pov,
      time: s.time,
      day: s.day,
      chars: Math.max(0, s.end - s.start),
      opening: archivedText
        .slice(s.start, Math.min(s.end, s.start + 60))
        .replace(/\s+/g, ' ')
        .trim(),
    }))
    const archivedFacts = book
      .chapterArchivedFacts(cid, revision)
      .slice(0, 80)
      .map((f) =>
        stripEmpty({
          scene: f.scene,
          kind: f.kind,
          subject: f.subject,
          key: f.key,
          value: f.value,
          action: f.action,
          audience: f.audience === 'private' ? 'private' : undefined,
          day: f.day,
          evidence: f.evidence.length > 100 ? f.evidence.slice(0, 100) + '…' : f.evidence,
        }),
      )
    const archivedDependencies = book.deps(cid).slice(0, 30)
    const volumeSummary = book.volumes().find((v) => v.name === ch.volume)?.summary ?? ''
    const bookOutline = book.notes().outline.slice(0, 3000)
    const activeDecisions = book.activeDecisionsForChapter(cid).map((d) => ({
      scope: d.scope,
      category: d.category,
      content: d.content,
    }))
    const { characterCards, lore } = buildContinuityAssets(book, cid, archivedText, [], 10_000)
    const previousOutline = book.chapterOutline(cid)
    const existingStoryboard = book.storyboard(cid)

    // Static book & archived-chapter fields come FIRST to maximize prompt-prefix cache hit rate
    // when outline & storyboard reverse-sync nodes run in parallel or back-to-back.
    const sharedPayloadBase: Record<string, unknown> = stripEmpty({
      bookTitle: book.title,
      volume: ch.volume,
      volumeSummary,
      bookOutline,
      chapterTitle: ch.title,
      chapterWords: wordCount(archivedText),
      activeDecisions,
      characterCards,
      lore,
      archivedScenes,
      archivedFacts,
      archivedDependencies,
      archivedText: archivedText.slice(0, 40_000),
    })

    const nodes: WorkflowNodeSpec[] = []

    if (target === 'outline' || target === 'both') {
      nodes.push({
        nodeKey: 'planner_reverse_outline',
        role: 'planner',
        label: '策划 · 根据归档结果重新概括本章小纲',
        inputSummary: `${ch.title} · ${wordCount(archivedText)} 字 · ${archivedScenes.length} 场 · ${archivedFacts.length} 条正史`,
        run: async (ctx) => {
          if (isObsolete()) {
            return { skipped: true, reason: '章节定稿或归档状态已变化，已跳过写入小纲' }
          }
          ctx.setActivity('策划正在通读已归档定稿与正史变化，重新概括本章小纲…')
          const payload: Record<string, unknown> = {
            ...sharedPayloadBase,
            ...(previousOutline.trim() ? { previousOutline } : {}),
            task:
              '请严格依据本章已归档定稿正文（archivedText）、归档场景切片（archivedScenes）与本章归档正史变化（archivedFacts），重新概括一份准确、凝练、可供后续章节接力与全书对照的本章小纲。' +
              '若 previousOutline 中存在正文未写或已改道的情节，必须以已归档定稿实况为准，严禁捏造未发生情节。' +
              '请涵盖：开篇承接、核心事件与冲突推进、关键人物决策与状态/物品/关系变化、以及章末落点或悬念（约 200~500 字，分段清晰自然）。' +
              '严格只返回 JSON 对象：{"outline":"概括后的完整章节小纲"}。',
          }
          const { data } = await this.invokeRole(book, cid, 'planner', payload, ctx.signal, {
            ctx,
            stepLabel: '策划：从归档结果概括小纲',
            tools: buildResearchTools(book, cid, 'earlier'),
            allowRetryWithTools: true,
            maxTokens: 4096,
            resultSchema: archiveOutlineSchema.out,
            validate: (t) => archiveOutlineSchema.parse(JSON.parse(t)),
          })
          if (isObsolete()) {
            return { skipped: true, reason: '章节定稿或归档状态已变化，已跳过写入小纲' }
          }
          book.saveOutlineUnchecked(cid, data.outline)
          return {
            revision,
            outline: data.outline,
            charCount: data.outline.length,
          }
        },
      })
    }

    if (target === 'storyboard' || target === 'both') {
      nodes.push({
        nodeKey: 'planner_reverse_storyboard',
        role: 'planner',
        label: '策划 · 根据归档结果自动拆分导演分镜',
        ...(target === 'both' ? { dependsOn: ['planner_reverse_outline'] } : {}),
        inputSummary: `${ch.title} · ${wordCount(archivedText)} 字 · ${archivedScenes.length} 场 · ${archivedFacts.length} 条正史`,
        run: async (ctx) => {
          if (isObsolete()) {
            return { skipped: true, reason: '章节定稿或归档状态已变化，已跳过写入分镜' }
          }
          ctx.setActivity('策划正在依据已归档定稿与场景切片，自动拆分导演分镜卡片…')
          const hasExistingSb =
            Boolean(existingStoryboard.chapterIntent.trim()) ||
            existingStoryboard.storyboards.length > 0
          const payload: Record<string, unknown> = {
            ...sharedPayloadBase,
            ...(previousOutline.trim() ? { previousOutline } : {}),
            ...(hasExistingSb
              ? {
                  existingStoryboard: {
                    chapterIntent: existingStoryboard.chapterIntent,
                    storyboards: existingStoryboard.storyboards.map((b) =>
                      stripEmpty({
                        title: b.title,
                        detail: b.detail,
                        priority: b.priority,
                        povHint: b.povHint,
                        secretNote: b.secretNote,
                      }),
                    ),
                  },
                }
              : {}),
            task:
              '请严格依据本章已归档定稿正文（archivedText）、归档场景切片（archivedScenes）与本章归档正史变化（archivedFacts），反向拆解出结构清晰的「导演分镜」方案，覆盖定稿中实际落地的核心节拍。' +
              '1. chapterIntent：概括定稿实际呈现的核心创作意图、整体氛围、节奏特征与本章信息披露边界（约 80~260 字）。' +
              '2. storyboards：按定稿叙事顺序拆分为 3~12 条细节分镜卡片（每条对应一个清晰的剧情节拍或场景转折；须覆盖全部归档场次与关键正史变化，严禁编造正文未写的内容）。' +
              '   - title：简明节拍标题（6~20 字）；' +
              '   - detail：具体可观察动作、关键台词要点、物件流转、情绪转折或信息披露点（50~220 字）；' +
              '   - priority："must_hit"（主线推进、关键决策、正史状态变化、核心伏笔或反转）或 "optional"（氛围铺垫、细节呼应、过渡润色）；' +
              '   - povHint：该节拍对应视角人物主名；' +
              '   - secretNote：仅当该节拍确有受人物私密背景/隐藏词条/原有分镜 secretNote 支撑的幕后伏笔含义时填写，否则填 ""。' +
              '严格只返回 JSON 对象：{"chapterIntent":"...","storyboards":[{"title":"...","detail":"...","priority":"must_hit|optional","povHint":"...","secretNote":""}]}。',
          }
          const { data } = await this.invokeRole(book, cid, 'planner', payload, ctx.signal, {
            ctx,
            stepLabel: '策划：从归档结果拆分分镜',
            tools: buildResearchTools(book, cid, 'earlier'),
            allowRetryWithTools: true,
            maxTokens: 6144,
            resultSchema: archiveStoryboardSchema.out,
            validate: (t) => archiveStoryboardSchema.parse(JSON.parse(t)),
          })
          if (isObsolete()) {
            return { skipped: true, reason: '章节定稿或归档状态已变化，已跳过写入分镜' }
          }
          const saved = book.saveStoryboard(cid, {
            chapterIntent: data.chapterIntent,
            storyboards: data.storyboards,
          })
          const mustHitCount = saved.storyboards.filter((b) => b.priority === 'must_hit').length
          return {
            revision,
            chapterIntent: saved.chapterIntent,
            beatCount: saved.storyboards.length,
            mustHitCount,
            storyboard: saved,
          }
        },
      })
    }

    const graphKind =
      target === 'outline'
        ? 'archive_outline'
        : target === 'storyboard'
          ? 'archive_storyboard'
          : 'archive_reverse_sync'

    return this.scheduler.startGraph(book, {
      kind: graphKind,
      chapter: cid,
      input: { target, revision },
      nodes,
      onComplete: (results) => {
        const outlineRes = results.get('planner_reverse_outline')
        const sbRes = results.get('planner_reverse_storyboard')
        const skipped = Boolean(
          (outlineRes?.skipped && (!sbRes || sbRes.skipped)) ||
            (sbRes?.skipped && !outlineRes),
        )
        return stripEmpty({
          target,
          revision,
          skipped: skipped ? true : undefined,
          reason: skipped ? String(outlineRes?.reason ?? sbRes?.reason ?? '') : undefined,
          outlineCharCount:
            typeof outlineRes?.charCount === 'number' ? outlineRes.charCount : undefined,
          beatCount: typeof sbRes?.beatCount === 'number' ? sbRes.beatCount : undefined,
          mustHitCount: typeof sbRes?.mustHitCount === 'number' ? sbRes.mustHitCount : undefined,
        })
      },
    })
  }

  /**
   * Full-book / chapter-level Chief Multi-Turn Copilot Chat.
   * Persists conversation history in `chief_messages`, reads `editorial_decisions`,
   * and gives Chief full research + editorial dispatch tools.
   */
  async chatWithChief(
    book: Book,
    input: {
      scope: 'book' | 'chapter'
      scopeId?: string
      message: string
    },
    signal: AbortSignal,
    callbacks: {
      onDelta?: (chunk: string) => void
      onTool?: (desc: string) => void
      onAction?: (action: Record<string, unknown>) => void
    } = {},
  ): Promise<{
    authorMessage: ChiefMessageRecord
    chiefMessage: ChiefMessageRecord
    actions: Record<string, unknown>[]
    workflowId: string
  }> {
    const scope = input.scope
    const cid = scope === 'chapter' && input.scopeId ? uid.parse(input.scopeId) : undefined
    const scopeId = cid ?? ''

    const authorMessage = book.addChiefMessage({
      scope,
      scopeId,
      role: 'author',
      content: input.message.trim(),
    })

    const recentMessages = book.chiefMessages(scope, scopeId, 24).slice(0, -1)
    const activeDecisions = cid
      ? book.activeDecisionsForChapter(cid)
      : book.decisions({ status: 'active' })
    const meta = book.bookMeta()
    const rawNotes = book.notes()
    const chapterIndex = book.chapterSummaries().map((c) => ({
      id: c.id,
      title: c.title,
      volume: c.volume,
      archive: c.archive,
      words: c.wordCount,
      hasOutline: c.hasOutline,
      hasStoryboard: c.hasStoryboard,
    }))

    const bookOverviewBlock = {
      book: stripEmpty({
        title: book.title,
        genre: meta.genre,
        synopsis: meta.synopsis,
        outline: rawNotes.outline.slice(0, 4000),
        world: rawNotes.world.slice(0, 2000),
      }),
      chapterIndex: compactChapterIndex(chapterIndex),
    }
    // Always keep bookOverviewBlock in historyMessages[0] for identical Turn 1 -> Turn 2+ prefix caching,
    // and truncate history in batches (epoch style) rather than shifting message[0] every single turn.
    const epochHistory =
      recentMessages.length > 32
        ? recentMessages.slice(-(recentMessages.length - Math.ceil((recentMessages.length - 24) / 8) * 8))
        : recentMessages
    const historyMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [
      {
        role: 'user',
        content: JSON.stringify({
          ...bookOverviewBlock,
          note: '以上为全书静态档案与目录索引，以下为对话。',
        }),
      },
      { role: 'assistant', content: '已载入全书档案，请继续。' },
      ...epochHistory.map((m) => ({
        role: (m.role === 'author' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: m.content.slice(0, 1800),
      })),
    ]

    const payload: Record<string, unknown> = {
      activeDecisions: activeDecisions.map((d) => ({
        id: d.id,
        scope: d.scope,
        scopeId: d.scopeId,
        category: d.category,
        content: d.content,
      })),
      authorMessage: input.message.trim(),
      task: '作为本书全书级主编，请自然、准确地回应作者需求；如需查证前文、盘点并评估/合并重复人物或词条资产、写入长期决议、调整小纲或分镜、或按作者明确指示派发复审/重排/起草工作流，请直接调用对应工具，并用简洁清晰的中文向作者汇报结果。',
    }
    if (cid) {
      const ch = book.chapter(cid)
      payload.currentChapter = {
        id: ch.id,
        title: ch.title,
        volume: ch.volume,
        outline: book.chapterOutline(cid),
        storyboard: book.storyboard(cid),
        draftWords: wordCount(book.draft(ch).text),
      }
    }

    const actions: Record<string, unknown>[] = []
    let linkedWorkflowId = ''

    const chiefTools = [
      ...buildResearchTools(book, cid, 'all'),
      ...buildChiefTools(book, cid, {
        onAction: (act) => {
          actions.push(act)
          if (typeof act.graphId === 'string' && act.graphId) {
            linkedWorkflowId = act.graphId
          }
          callbacks.onAction?.(act)
        },
        dispatchReview: async (targetCid) => {
          const { graphId } = this.startReviewAnnotations(book, targetCid)
          return { graphId }
        },
        dispatchBlueprintOutlines: async (opts) => {
          const { graphId } = this.blueprint.startBatchOutlines(book, {
            volumeName: opts.volumeName,
            chapterIds: opts.chapterIds,
            instruction: opts.instruction ?? '',
            batchSize: 12,
            overwriteExisting: Boolean(opts.overwriteExisting),
          })
          return { graphId }
        },
        dispatchDraft: async (targetCid) => {
          const { graphId } = this.startDraftPipeline(book, targetCid)
          return { graphId }
        },
        dispatchArchiveSync: async (targetCid, syncTarget) => {
          const { graphId } = this.startArchiveReverseSync(book, targetCid, syncTarget)
          return { graphId }
        },
      }),
    ]

    let chiefAgentEntryId: string | undefined
    let text = ''
    try {
      const res = await this.invokeRole(book, cid, 'chief', payload, signal, {
        authorChat: true,
        callRunId: 'chief_chat:' + authorMessage.id,
        stepLabel: scope === 'chapter' ? '主编本章对话' : '主编全书对话',
        tools: chiefTools,
        maxTurns: 16,
        allowEmptyWithTools: true,
        historyMessages: historyMessages.length ? historyMessages : undefined,
        delta: callbacks.onDelta,
        onToolDesc: callbacks.onTool,
        onRegistered: (entryId) => {
          chiefAgentEntryId = entryId
        },
      })
      text = res.text
    } finally {
      this.registry?.completeDeferred(chiefAgentEntryId, {
        suppress: Boolean(linkedWorkflowId),
      })
    }

    const replyText =
      text.trim() ||
      (actions.length ? `已完成 ${actions.length} 项编辑部调度操作。` : '已收到，请告知下一步安排。')

    const chiefMessage = book.addChiefMessage({
      scope,
      scopeId,
      role: 'chief',
      content: replyText,
      workflowId: linkedWorkflowId,
      actions,
    })

    return {
      authorMessage,
      chiefMessage,
      actions,
      workflowId: linkedWorkflowId,
    }
  }

  /**
   * Re-launch a failed/cancelled/interrupted workflow cleanly from the Debug console or trace card.
   */
  retryWorkflow(book: Book, graphId: string): { graphId: string; done: Promise<void> } {
    const g = this.scheduler.getGraph(book, graphId)
    if (['queued', 'running'].includes(g.status)) {
      fail(409, '该工作流仍在执行中，无需重试')
    }
    if (!g.chapter) {
      fail(400, '该工作流未关联具体章节，请在对应页面重新发起')
    }
    book.sync(g.chapter)
    const ch = book.chapter(g.chapter)
    if (g.kind === 'complete_archive') {
      if (g.input.revision !== ch.revision) fail(409, '已有新版，本次归档已跳过')
      if (!ch.revision) fail(409, '本章尚未定稿，请先点击「确认本章完成」')
      if (!this.settings.hasRoleModel('archivist')) {
        fail(400, '请先在「Agent 设置」中为「归档」绑定模型')
      }
      return this.startSilentArchive(book, ch.id, ch.revision)
    }
    if (g.kind === 'annotations_review') {
      return this.startReviewAnnotations(book, ch.id)
    }
    const savedStyleRefs = Array.isArray(g.input?.styleReferences)
      ? (() => {
          const parsed = styleReferenceListSchema.safeParse(g.input.styleReferences)
          return parsed.success ? parsed.data : undefined
        })()
      : undefined
    if (g.kind === 'draft_generate') {
      const spec = this.buildDraftPipelineSpec(book, ch.id, {
        // Graphs created before quick drafting always used the full pipeline.
        mode: g.input?.mode === 'quick' ? 'quick' : 'full',
        instruction: String(g.input?.instruction ?? ''),
        reuseExistingScenes: Boolean(g.input?.reuseExistingScenes),
        applyToDraft: g.input?.applyToDraft !== false,
        styleReferences: savedStyleRefs,
      })
      const hasDoneNodes = g.nodes.some((n) => n.status === 'done')
      return hasDoneNodes
        ? this.scheduler.retryGraph(book, g.id, spec)
        : this.scheduler.startGraph(book, spec)
    }
    if (g.kind === 'revise_local' || g.kind === 'revise_chapter') {
      const mode = g.kind === 'revise_local' ? 'local' : 'chapter'
      const annotationIds = Array.isArray(g.input?.annotationIds)
        ? (g.input.annotationIds as string[])
        : undefined
      const spec = this.buildRevisionSpec(book, ch.id, {
        mode,
        annotationIds,
        instruction: String(g.input?.instruction ?? ''),
        styleReferences: savedStyleRefs,
      })
      const sameNodeKeys =
        g.kind === 'revise_local' &&
        g.nodes.some((n) => n.status === 'done') &&
        g.nodes.length === spec.nodes.length &&
        g.nodes.every((n, idx) => n.nodeKey === spec.nodes[idx]?.nodeKey)
      return sameNodeKeys
        ? this.scheduler.retryGraph(book, g.id, spec)
        : this.scheduler.startGraph(book, spec)
    }
    if (g.kind === 'length_adjust') {
      const mode =
        g.input?.mode === 'expand' || g.input?.mode === 'condense' ? g.input.mode : 'auto'
      return this.startLengthAdjust(book, ch.id, {
        mode,
        instruction: String(g.input?.instruction ?? ''),
        styleReferences: savedStyleRefs,
      })
    }
    if (
      g.kind === 'archive_outline' ||
      g.kind === 'archive_storyboard' ||
      g.kind === 'archive_reverse_sync'
    ) {
      const target: ArchiveReverseSyncTarget =
        g.kind === 'archive_outline'
          ? 'outline'
          : g.kind === 'archive_storyboard'
            ? 'storyboard'
            : 'both'
      return this.startArchiveReverseSync(book, ch.id, target)
    }
    fail(400, `暂不支持直接重试 ${g.kind} 类型工作流，请重新发起`)
  }
}
