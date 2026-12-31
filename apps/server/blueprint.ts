import { runFileTask } from './pi-file-task.js'
import { join } from 'node:path'
import { z } from 'zod'
import type { AgentRegistry } from './agent-registry.js'
import { autoMergeCharacter, autoMergeLore } from './asset-merger.js'
import { roleMaxTokens, roleTemperatures, systemText } from './runtime-pi.js'
import type { WorkflowScheduler } from './scheduler.js'
import { DEFAULT_TIMEOUT_SEC, type Role, type Settings } from './settings.js'
import { characterInputSchema, loreInputSchema } from './story.js'
import type { Book } from './storage.js'
import { atomic, fail, id, label, prose, runParallelFailFast, uid } from './util.js'

export const blueprintGenerateSchema = z.object({
  masterOutline: prose.refine((s) => s.trim().length > 0, '请提供故事总大纲'),
  volumeCount: z.number().int().min(1).max(30).default(3),
  chapterCount: z.number().int().min(1).max(500).default(30),
  chaptersPerVolume: z.array(z.number().int().min(1).max(200)).max(30).optional(),
  genre: z.string().max(120).optional(),
  style: prose.optional(),
  chapterTargetWords: z.number().int().min(0).max(50000).optional(),
  scope: z.enum(['book', 'volume']).default('book'),
  targetVolume: z.string().max(64).optional(),
  batchSize: z.number().int().min(5).max(15).default(12),
  generateOutlines: z.boolean().default(true),
  overwriteExisting: z.boolean().default(false),
})
export type BlueprintGenerateInput = z.infer<typeof blueprintGenerateSchema>

export const batchOutlinesSchema = z.object({
  volumeName: z.string().max(64).optional(),
  chapterIds: z.array(uid).max(200).optional(),
  instruction: z.string().max(4000).optional().default(''),
  batchSize: z.number().int().min(5).max(15).default(12),
  overwriteExisting: z.boolean().default(false),
})
export type BatchOutlinesInput = z.infer<typeof batchOutlinesSchema>

const blueprintVolumeSchema = z.object({
  name: label,
  summary: z.string().max(8000).default(''),
  startAnchor: z.string().max(1000).optional().default(''),
  endAnchor: z.string().max(1000).optional().default(''),
  chapters: z
    .array(
      z.object({
        title: label,
        brief: z.string().max(1000).optional().default(''),
      }),
    )
    .min(1)
    .max(300),
})

const blueprintPlanSchema = z.object({
  volumes: z.array(blueprintVolumeSchema).min(1).max(40),
  characters: z.array(z.record(z.string(), z.unknown())).max(40).optional().default([]),
  lore: z.array(z.record(z.string(), z.unknown())).max(40).optional().default([]),
})

const blueprintInputSchema = blueprintPlanSchema.extend({
  characters: z.array(characterInputSchema).max(40).optional(),
  lore: z.array(loreInputSchema).max(40).optional(),
})

const chapterOutlines = z.array(z.object({
  chapterId: z.string().optional(),
  title: z.string().optional(),
  outline: z.string().min(1).max(16000),
}))
const batchOutlineInputSchema = z.object({ chapters: chapterOutlines })
const batchOutlineAnswerSchema = z.union([chapterOutlines, batchOutlineInputSchema])

export function sanitizeVolumeName(raw: string, fallbackIndex: number): string {
  const cleaned = raw
    .trim()
    .replace(/[·•:：/\\|?*<>"]/g, ' ')
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
  if (!cleaned || /^(con|aux|nul|prn|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    return `第${fallbackIndex + 1}卷`
  }
  return cleaned
}

export class BlueprintService {
  constructor(
    readonly settings: Settings,
    readonly scheduler: WorkflowScheduler,
    readonly registry?: AgentRegistry,
  ) {}

  private async callRole<T>(
    book: Book,
    role: Role,
    payload: unknown,
    signal: AbortSignal,
    resultSchema: z.ZodType,
    validate: (text: string) => T,
    withSlot: <R>(
      gw: string,
      maxConc: number | undefined,
      fn: () => Promise<R>,
      slotSignal?: AbortSignal,
    ) => Promise<R>,
    ctx?: import('./scheduler.js').NodeContext,
    sessionSuffix?: string,
  ): Promise<T> {
    const cfg = this.settings.profile(role)
    const sys = systemText(role, cfg, '', this.settings.rolePrompt(role), this.settings.systemPrompt())
    const msg = JSON.stringify(payload)
    const thinkingLevel = this.settings.roleThinking(role)
    const timeoutSec = cfg.timeoutSec ?? DEFAULT_TIMEOUT_SEC
    const gatewayKey = cfg.gatewayId ?? cfg.url
    const sessionId = sessionSuffix
      ? `xuande:${book.bookId}:${role}:${cfg.id}:${sessionSuffix}`
      : `xuande:${book.bookId}:${role}:${cfg.id}`
    const agentHandle = this.registry?.register(
      {
        source: 'workflow',
        book,
        role,
        workflowKind: ctx?.graphKind ?? 'blueprint',
        taskLabel: ctx?.nodeLabel || undefined,
        graphId: ctx?.graphId,
        nodeKey: ctx?.nodeKey,
        multiNodeWorkflow: Boolean(ctx && ctx.nodeCount > 1),
        canCancel: Boolean(ctx?.graphId),
        gatewayKey,
        model: cfg.model,
        protocol: cfg.protocol,
        thinkingLevel,
        timeoutSec,
        initialPhase: 'queued',
      },
      ctx?.graphId ? () => this.scheduler.cancelGraph(ctx.graphId) : undefined,
    )
    let outputChars = 0
    try {
      const res = await withSlot(
        gatewayKey,
        cfg.maxConcurrency,
        () => {
          agentHandle?.setPhase('connecting')
          ctx?.setLiveState({
            phase: 'connecting',
            model: cfg.model,
            thinkingLevel,
            thinkingChars: 0,
            outputChars: 0,
          })
          return runFileTask<T>(cfg, sys, msg, signal, {
            temperature: roleTemperatures[role],
            maxTokens: cfg.maxTokens ?? roleMaxTokens[role],
            timeoutSec,
            thinkingLevel,
            cacheRetention: 'short',
            sessionId,
            tools: [],
            maxTurns: 2,
            resultSchema,
            validate,
            onActivity: (evt) => {
              if (evt.outputChars !== undefined) outputChars = evt.outputChars
              agentHandle?.onActivity(evt)
              ctx?.setLiveState({
                phase: evt.phase,
                ...(evt.thinkingChars !== undefined ? { thinkingChars: evt.thinkingChars } : {}),
                ...(evt.outputChars !== undefined ? { outputChars: evt.outputChars } : {}),
                ...(evt.thinkingLevel !== undefined ? { thinkingLevel: evt.thinkingLevel } : {}),
              })
            },
          })
        },
        signal,
      )
      agentHandle?.finish('done', {
        usage: res.usage,
        outputChars: outputChars || res.text.length,
      })
      try {
        book.db
          .prepare('INSERT INTO calls(run,role,profile,instructions,material,tools) VALUES(?,?,?,?,?,?)')
          .run(
            ctx?.graphId ?? id(),
            role,
            JSON.stringify({
              model: cfg.model,
              protocol: cfg.protocol,
              thinkingLevel,
              nodeKey: ctx?.nodeKey ?? role,
              status: 'done',
              usage: res.usage ?? null,
            }),
            sys.slice(0, 4000),
            'input.json',
            JSON.stringify(res.toolTrace),
          )
      } catch {
        // non-fatal audit logging failure
      }
      return res.data
    } catch (err) {
      const errObj = err instanceof Error ? err : new Error(String(err))
      try {
        book.db
          .prepare('INSERT INTO calls(run,role,profile,instructions,material,tools) VALUES(?,?,?,?,?,?)')
          .run(
            ctx?.graphId ?? id(),
            role,
            JSON.stringify({
              model: cfg.model,
              protocol: cfg.protocol,
              thinkingLevel,
              nodeKey: ctx?.nodeKey ?? role,
              status: 'failed',
              error: errObj.message.slice(0, 2000),
            }),
            sys.slice(0, 4000),
            'input.json',
            '[]',
          )
      } catch {
        // ignore
      }
      const abortMsg =
        signal.aborted && signal.reason instanceof Error && signal.reason.message
          ? signal.reason.message
          : '已中止执行'
      agentHandle?.finish(signal.aborted ? 'cancelled' : 'failed', {
        error: signal.aborted ? abortMsg : errObj.message,
      })
      throw err
    }
  }

  startBlueprint(book: Book, input: BlueprintGenerateInput): { graphId: string; done: Promise<void> } {
    // Validate required role bindings before mutating outline.md / style.md
    this.settings.profile('chief')
    if (input.generateOutlines) this.settings.profile('planner')

    // Persist master outline & optional metadata immediately
    atomic(join(book.root, 'planning', 'outline.md'), input.masterOutline)
    if (input.style !== undefined && input.style.trim()) {
      atomic(join(book.root, 'style.md'), input.style)
    }
    book.saveBookMeta({
      ...(input.genre !== undefined ? { genre: input.genre } : {}),
      ...(input.chapterTargetWords !== undefined ? { chapterTargetWords: input.chapterTargetWords } : {}),
    })

    const createdVolumeChapters = new Map<
      string,
      {
        summary: string
        startAnchor: string
        endAnchor: string
        chapters: Array<{ id: string; title: string; brief: string }>
      }
    >()

    const nodes = [
      {
        nodeKey: 'chief_blueprint',
        role: 'chief',
        label: '主编 · 拆解全书卷目与章目结构',
        inputSummary: `${input.volumeCount} 卷 · ${input.chapterCount} 章`,
        run: async (ctx: import('./scheduler.js').NodeContext) => {
          ctx.setActivity('主编正在拆解总大纲为分卷锚点与章目…')
          const plan = await this.callRole(
            book,
            'chief',
            {
              task:
                '根据故事总大纲、期望卷数与总章目数，拆解出结构化的全书分卷与章目蓝图。返回严格 JSON 对象：' +
                '{volumes:[{name:"第一卷 卷名（只用中文、数字、字母、空格或短横线）",summary:"本卷卷纲",startAnchor:"起始锚点",endAnchor:"收束锚点",chapters:[{title:"第X章 标题",brief:"一句话核心事件"}]}],characters:[可选：总大纲中明确提到的核心人物卡],lore:[可选：总大纲中明确提到的关键世界观词条]}。' +
                '请严格满足期望卷数与总章数分配，每卷卷纲与首尾锚点清晰连贯。',
              bookTitle: book.title,
              genre: input.genre ?? book.bookMeta().genre,
              volumeCount: input.volumeCount,
              chapterCount: input.chapterCount,
              ...(input.chaptersPerVolume?.length ? { chaptersPerVolume: input.chaptersPerVolume } : {}),
              ...(input.scope === 'volume' && input.targetVolume ? { targetVolume: input.targetVolume } : {}),
              masterOutline: input.masterOutline,
              existingVolumes: book.volumes(),
            },
            ctx.signal,
            blueprintInputSchema,
            (t) => blueprintPlanSchema.parse(JSON.parse(t)),
            ctx.withGatewaySlot,
            ctx,
          )

          let volumesCreated = 0
          let chaptersCreated = 0
          let initialAssetsMerged = 0
          const existingChapters = book.chapters()

          for (let vIdx = 0; vIdx < plan.volumes.length; vIdx++) {
            const vol = plan.volumes[vIdx]
            const safeVolName = sanitizeVolumeName(vol.name, vIdx)
            const fullSummary = [
              vol.summary.trim(),
              vol.startAnchor?.trim() ? `【起始锚点】${vol.startAnchor.trim()}` : '',
              vol.endAnchor?.trim() ? `【收束锚点】${vol.endAnchor.trim()}` : '',
            ]
              .filter(Boolean)
              .join('\n')
            book.saveVolume(safeVolName, fullSummary)
            volumesCreated++

            const volChapterList: Array<{ id: string; title: string; brief: string }> = []
            for (const chItem of vol.chapters) {
              const dup = existingChapters.find(
                (c) => c.volume === safeVolName && c.title === chItem.title.trim(),
              )
              if (dup) {
                volChapterList.push({ id: dup.id, title: dup.title, brief: chItem.brief ?? '' })
              } else {
                const created = book.add(chItem.title.trim(), safeVolName)
                existingChapters.push(created)
                volChapterList.push({ id: created.id, title: created.title, brief: chItem.brief ?? '' })
                chaptersCreated++
              }
            }
            createdVolumeChapters.set(safeVolName, {
              summary: fullSummary,
              startAnchor: vol.startAnchor ?? '',
              endAnchor: vol.endAnchor ?? '',
              chapters: volChapterList,
            })
          }

          // Merge initial characters & lore extracted from master outline (if any)
          const firstCid = book.chapters()[0]?.id
          if (firstCid) {
            const mergeOpts = { overwriteExisting: input.overwriteExisting }
            for (const chData of plan.characters ?? []) {
              const res = autoMergeCharacter(book, firstCid, 'blueprint', chData, mergeOpts)
              if (res.action !== 'skipped') initialAssetsMerged++
            }
            for (const lData of plan.lore ?? []) {
              const res = autoMergeLore(book, firstCid, 'blueprint', lData, mergeOpts)
              if (res.action !== 'skipped') initialAssetsMerged++
            }
          }

          return {
            volumesCreated,
            chaptersCreated,
            initialAssetsMerged,
            volumes: [...createdVolumeChapters.keys()],
          }
        },
      },
      {
        nodeKey: 'planner_batch_outlines',
        role: 'planner',
        label: '策划 · 卷内分批接力 + 跨卷并行撰写每章小纲',
        dependsOn: ['chief_blueprint'],
        shouldRun: () => (input.generateOutlines ? true : '已选择仅生成卷章结构，跳过批量小纲'),
        run: async (ctx: import('./scheduler.js').NodeContext) => {
          const volumeEntries = [...createdVolumeChapters.entries()]
          let generatedCount = 0
          let skippedCount = 0
          let batchCount = 0

          // Cross-volume controlled parallel execution; within each volume, sequential batch relay!
          await runParallelFailFast(
            ctx.signal,
            volumeEntries.map(([volName, volData]) => async (volSignal) => {
              const batchSize = Math.max(5, Math.min(15, input.batchSize))
              let priorBatchTail: Array<{ title: string; outline: string }> = []

              for (let start = 0; start < volData.chapters.length; start += batchSize) {
                volSignal.throwIfAborted()
                const slice = volData.chapters.slice(start, start + batchSize)
                const targets = slice.filter((item) => {
                  const ch = book.chapter(item.id)
                  const hasDraftOrRev = Boolean(ch.revision || book.draft(ch).text.trim())
                  const hasExistingOutline = Boolean(book.chapterOutline(item.id).trim())
                  if (hasDraftOrRev) {
                    skippedCount++
                    return false
                  }
                  if (hasExistingOutline && !input.overwriteExisting) {
                    skippedCount++
                    return false
                  }
                  return true
                })

                if (!targets.length) {
                  priorBatchTail = slice.slice(-3).map((item) => ({
                    title: item.title,
                    outline: book.chapterOutline(item.id).slice(0, 400),
                  }))
                  continue
                }

                batchCount++
                ctx.setActivity(
                  `策划正在接力撰写「${volName}」第 ${start + 1}–${Math.min(volData.chapters.length, start + batchSize)} 章小纲…`,
                )
                const parsed = await this.callRole(
                  book,
                  'planner',
                  {
                    bookTitle: book.title,
                    masterOutline: input.masterOutline.slice(0, 6000),
                    volume: {
                      name: volName,
                      summary: volData.summary,
                      startAnchor: volData.startAnchor,
                      endAnchor: volData.endAnchor,
                      totalChapters: volData.chapters.length,
                    },
                    batchRange: {
                      from: start + 1,
                      to: Math.min(volData.chapters.length, start + batchSize),
                    },
                    previousBatchEnding: priorBatchTail,
                    nextVolumeHint:
                      start + batchSize < volData.chapters.length
                        ? volData.chapters.slice(start + batchSize, start + batchSize + 3).map((c) => c.title)
                        : [],
                    targetChapters: targets.map((t) => ({
                      chapterId: t.id,
                      title: t.title,
                      brief: t.brief,
                    })),
                    task:
                      '请为本批次指定章节逐章撰写详实、可直接指导创作的章节小纲。' +
                      '紧扣本卷卷纲与首尾锚点，顺畅承接上一批末尾章节的剧情落点，避免后半段敷衍缩水。' +
                      '返回严格 JSON 对象：{chapters:[{chapterId:"传入的chapterId",title:"章标题",outline:"该章详细小纲（200~500字，含核心冲突、关键推进与章末悬念/落点）"}]}。',
                  },
                  volSignal,
                  batchOutlineInputSchema,
                  (t) => {
                    const data = batchOutlineAnswerSchema.parse(JSON.parse(t))
                    return Array.isArray(data) ? data : data.chapters
                  },
                  ctx.withGatewaySlot,
                  ctx,
                  volName,
                )

                const writtenInBatch: Array<{ title: string; outline: string }> = []
                const allowPositionalFallback = parsed.length === targets.length
                const normTitle = (s: string) => s.replace(/\s+/g, '').trim()
                for (let idx = 0; idx < targets.length; idx++) {
                  const target = targets[idx]
                  const matched =
                    parsed.find((p) => p.chapterId === target.id) ??
                    parsed.find((p) => p.title && normTitle(p.title) === normTitle(target.title)) ??
                    (allowPositionalFallback ? parsed[idx] : undefined)
                  if (matched?.outline?.trim()) {
                    book.saveOutlineUnchecked(target.id, matched.outline.trim())
                    generatedCount++
                    writtenInBatch.push({ title: target.title, outline: matched.outline.trim() })
                  }
                }
                priorBatchTail = writtenInBatch.slice(-3).map((x) => ({
                  title: x.title,
                  outline: x.outline.slice(0, 400),
                }))
              }
            }),
            '同任务其他卷小纲生成失败，已中止其余卷',
          )

          return {
            generatedCount,
            skippedCount,
            batchCount,
          }
        },
      },
    ]

    return this.scheduler.startGraph(book, {
      kind: 'blueprint',
      input: {
        volumeCount: input.volumeCount,
        chapterCount: input.chapterCount,
        scope: input.scope,
      },
      nodes,
      onComplete: (results) => ({
        blueprint: results.get('chief_blueprint') ?? {},
        outlines: results.get('planner_batch_outlines') ?? {},
      }),
    })
  }

  /**
   * Batch generate or locally reflow chapter outlines for a specific volume or selected chapters.
   * Strictly protects already-drafted/finalized chapters and (unless overwriteExisting=true)
   * chapters that already have author-edited outlines.
   */
  startBatchOutlines(
    book: Book,
    input: BatchOutlinesInput,
  ): { graphId: string; done: Promise<void> } {
    const allChapters = book.chapters()
    const selected = input.chapterIds?.length
      ? allChapters.filter((c) => input.chapterIds!.includes(c.id))
      : input.volumeName
        ? allChapters.filter((c) => c.volume === input.volumeName)
        : allChapters
    if (!selected.length) fail(400, '未找到可生成小纲的目标章节')

    // Group selected chapters by volume so cross-volume runs in parallel and intra-volume relays sequentially
    const byVolume = new Map<string, typeof selected>()
    for (const ch of selected) {
      const list = byVolume.get(ch.volume) ?? []
      list.push(ch)
      byVolume.set(ch.volume, list)
    }

    const masterOutline = book.notes().outline
    const volumesByName = new Map(book.volumes().map((v) => [v.name, v.summary]))

    const nodes = [...byVolume.entries()].map(([volName, volChapters], idx) => ({
      nodeKey: `outlines_vol_${idx + 1}`,
      role: 'planner',
      label: `策划 · 生成「${volName}」章节小纲（${volChapters.length} 章）`,
      inputSummary: `${volChapters.length} 章 · 每批 ${input.batchSize} 章接力`,
      run: async (ctx: import('./scheduler.js').NodeContext) => {
        const batchSize = Math.max(5, Math.min(15, input.batchSize))
        let generated = 0
        let skippedLocked = 0
        const updatedChapterIds: string[] = []
        let priorTail: Array<{ title: string; outline: string }> = []

        // Seed context from the chapter immediately preceding the first selected chapter in this volume
        const firstPos = volChapters[0].position
        const prevCh = allChapters.filter((c) => c.position < firstPos).at(-1)
        if (prevCh) {
          const prevOutline = book.chapterOutline(prevCh.id)
          if (prevOutline.trim()) {
            priorTail = [{ title: prevCh.title, outline: prevOutline.slice(0, 400) }]
          }
        }

        for (let start = 0; start < volChapters.length; start += batchSize) {
          ctx.signal.throwIfAborted()
          const slice = volChapters.slice(start, start + batchSize)
          const targets = slice.filter((ch) => {
            const hasDraftOrRev = Boolean(ch.revision || book.draft(ch).text.trim())
            const hasOutline = Boolean(book.chapterOutline(ch.id).trim())
            if (hasDraftOrRev) {
              skippedLocked++
              return false
            }
            if (hasOutline && !input.overwriteExisting) {
              skippedLocked++
              return false
            }
            return true
          })

          if (!targets.length) {
            priorTail = slice.slice(-3).map((c) => ({
              title: c.title,
              outline: book.chapterOutline(c.id).slice(0, 400),
            }))
            continue
          }

          ctx.setActivity(
            `策划正在接力补齐「${volName}」第 ${start + 1}–${Math.min(volChapters.length, start + batchSize)} 章…`,
          )

          const parsed = await this.callRole(
            book,
            'planner',
            {
              bookTitle: book.title,
              masterOutline: masterOutline.slice(0, 5000),
              volume: {
                name: volName,
                summary: volumesByName.get(volName) ?? '',
              },
              authorInstruction: input.instruction || '',
              previousChapters: priorTail,
              targetChapters: targets.map((c) => ({
                chapterId: c.id,
                title: c.title,
                existingOutline: book.chapterOutline(c.id).slice(0, 400),
              })),
              task:
                '请为目标章节批量撰写或局部重排章节小纲，严格承接前文落点并贴合卷纲与作者要求。' +
                '返回严格 JSON 对象：{chapters:[{chapterId:"传入的chapterId",title:"章标题",outline:"该章详细小纲"}]}。',
            },
            ctx.signal,
            batchOutlineInputSchema,
            (t) => {
              const data = batchOutlineAnswerSchema.parse(JSON.parse(t))
              return Array.isArray(data) ? data : data.chapters
            },
            ctx.withGatewaySlot,
            ctx,
            volName,
          )

          const written: Array<{ title: string; outline: string }> = []
          const allowPositionalFallback = parsed.length === targets.length
          const normTitle = (s: string) => s.replace(/\s+/g, '').trim()
          for (let i = 0; i < targets.length; i++) {
            const ch = targets[i]
            const matched =
              parsed.find((p) => p.chapterId === ch.id) ??
              parsed.find((p) => p.title && normTitle(p.title) === normTitle(ch.title)) ??
              (allowPositionalFallback ? parsed[i] : undefined)
            if (matched?.outline?.trim()) {
              book.saveOutlineUnchecked(ch.id, matched.outline.trim())
              generated++
              updatedChapterIds.push(ch.id)
              written.push({ title: ch.title, outline: matched.outline.trim() })
            }
          }
          priorTail = written.slice(-3).map((x) => ({
            title: x.title,
            outline: x.outline.slice(0, 400),
          }))
        }

        return { volume: volName, generated, skippedLocked, updatedChapterIds }
      },
    }))

    return this.scheduler.startGraph(book, {
      kind: 'blueprint_outlines',
      input: {
        volumeName: input.volumeName ?? '',
        chapterCount: selected.length,
        overwriteExisting: input.overwriteExisting,
      },
      nodes,
      onComplete: (results) => {
        let generated = 0
        let skippedLocked = 0
        for (const r of results.values()) {
          generated += Number(r.generated ?? 0)
          skippedLocked += Number(r.skippedLocked ?? 0)
        }
        return { generated, skippedLocked }
      },
    })
  }
}
