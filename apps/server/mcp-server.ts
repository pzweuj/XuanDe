import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { join } from 'node:path'
import { z } from 'zod'
import { listReconciledAnnotations, locateQuoteOffset } from './annotations.js'
import { autoMergeChapterAssets, revertAuditLog } from './asset-merger.js'
import type { AgentRegistry } from './agent-registry.js'
import { batchOutlinesSchema, blueprintGenerateSchema, type BlueprintService } from './blueprint.js'
import { BRIDGE_SCRIPT_SOURCE } from './bridge-script.js'
import {
  buildArchiveExistingAssets,
  buildArchiveSources,
  markConflictingFactsPending,
  material,
  resolveArchiveSegments,
  resolveStyleReferences,
  verifyFacts,
  type ReferenceChapterResolver,
} from './context.js'
import { isValidMcpSessionId, type ExternalModelHub } from './external-models.js'
import { isAllowedMcpOrigin, type McpOauthService } from './mcp-oauth.js'
import { archiveReverseSyncTargetSchema, type Orchestrator } from './orchestrator.js'
import { resolveWriterRolePrompt, type WriterMode } from './role-prompts.js'
import { systemText } from './runtime-pi.js'
import { collectBookSecrets, sanitizeWriterPayload } from './sanitizer.js'
import type { WorkflowScheduler } from './scheduler.js'
import { externalTakeoverModes, roles, type Role, type Settings } from './settings.js'
import { bookWriterStylePresetSchema } from './writer-presets.js'
import type { Book, Library } from './storage.js'
import {
  annotationStatuses,
  characterRoles,
  characterSchema,
  characterStatuses,
  decisionCategories,
  decisionScopes,
  decisionStatuses,
  factFormat,
  factUpdateSchema,
  kinds as factKinds,
  loreCategories,
  loreSchema,
  manualFactSchema,
  parseCombinedArchiveAnswer,
  scenesSchema,
  storyboardBeatSchema,
  styleReferenceListSchema,
  type Scene,
} from './story.js'
import { APP_VERSION, atomic, fail, hash, id, IpRateLimiter, label, prose, stripEmpty, transaction, uid } from './util.js'
import { taskSchema, type Jobs } from './workflows.js'

const MCP_PROTOCOL_VERSION = '2025-03-26'
const mcpDecisionContent = z.string().trim().min(1).max(2000)
const mcpAnnotationIssue = z.string().trim().min(1).max(4000)
const mcpChiefMessage = z.string().trim().min(1).max(12000)
const MAX_JSONRPC_BATCH = 20
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])

export interface McpAppServices {
  library: Library
  settings: Settings
  jobs: Jobs
  scheduler: WorkflowScheduler
  orchestrator: Orchestrator
  blueprint: BlueprintService
  agentRegistry: AgentRegistry
  externalHub: ExternalModelHub
  oauth?: McpOauthService
}

interface McpToolContext {
  keyInfo: { id: string; name: string; prefix: string; oauthClientId?: string }
  sessionId: string
  signal: AbortSignal
}

interface McpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  handler: (args: Record<string, unknown>, ctx: McpToolContext) => Promise<unknown>
}

function extractMcpKey(req: FastifyRequest): string {
  const auth = req.headers.authorization
  if (typeof auth === 'string') {
    const m = auth.match(/^Bearer\s+(.+)$/i)
    if (m) return m[1].trim()
  }
  const alt = req.headers['x-xuande-key']
  if (typeof alt === 'string' && alt.trim()) return alt.trim()
  return ''
}

function assertUnlocked(book: Book) {
  if (book.bookMeta().locked) {
    fail(423, '该作品已锁定（只读模式），请先解锁（update_book locked=false）后再进行修改')
  }
}

function resolveChapter(book: Book, chapterId?: string, chapterTitle?: string) {
  if (chapterId && chapterId.trim()) {
    const clean = chapterId.trim()
    const hit = book.chapters().find((c) => c.id === clean)
    if (hit) return hit
  }
  if (chapterTitle && chapterTitle.trim()) {
    const q = chapterTitle.trim()
    const chapters = book.chapters()
    const hit = chapters.find((c) => c.title === q) ?? chapters.find((c) => c.title.includes(q))
    if (hit) return hit
  }
  fail(404, `未找到目标章节（chapterId=${chapterId ?? ''}, chapterTitle=${chapterTitle ?? ''}）`)
}

function buildTools(svc: McpAppServices): McpToolDef[] {
  const { library, settings, jobs, scheduler, orchestrator, blueprint, agentRegistry, externalHub } = svc

  const getBook = (args: Record<string, unknown>) => {
    const bid = uid.parse(args.bookId)
    return library.get(bid)
  }

  const assertNoExternalDeadlock = (neededRoles: Role[], ctx: McpToolContext) => {
    for (const role of neededRoles) {
      if (!settings.hasRoleModel(role)) continue
      const cfg = settings.profile(role)
      if (
        (cfg.requestFrom === 'mcp' || cfg.requestFrom === 'external' || cfg.requestFrom === 'bridge') &&
        !externalHub.hasImmediateExecutor(cfg, ctx.sessionId)
      ) {
        fail(
          409,
          `角色「${role}」当前由外部 Agent 通道（${cfg.url}）接管，但尚无其他在线的本地 CLI 桥接或外部接单节点。为避免当前 MCP 会话等待自己造成死锁，请直接使用 get_role_brief(role="${role}") 获取角色规范与脱敏材料包，由你自行拉起子 Agent 完成并用 save_draft / manage_annotations / commit_archive 写回；或先在本机启动 xuande-bridge / 另一个接单会话。`,
        )
      }
    }
  }

  return [
    // ==================== 1. Books & Planning ====================
    {
      name: 'list_books',
      description: '列出 XuanDe 书架上的所有作品及其字数、章节数、锁定状态等统计概览。',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ books: library.list() }),
    },
    {
      name: 'create_book',
      description: '在 XuanDe 中创建一本新作品。',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '作品标题' },
        },
        required: ['title'],
      },
      handler: async (args) => library.create(label.parse(args.title)),
    },
    {
      name: 'get_book',
      description: '获取指定作品的完整总览（元信息、卷列表、章节摘要列表、规划笔记、人物与词条数量及统计）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          includeNotes: { type: 'boolean', description: '是否包含规划笔记与文风全文（默认 true）' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        b.sync()
        const facts = b.facts()
        const rawChapters = b.chapterSummaries(facts)
        const chapters = rawChapters.map((ch) => {
          const { scenes: _scenes, ...rest } = ch as Record<string, unknown>
          return stripEmpty(rest)
        })
        const characters = b.characters()
        const lore = b.lore()
        return {
          id: b.bookId,
          title: b.title,
          meta: b.bookMeta(),
          volumes: b.volumes(),
          chapters,
          notes: args.includeNotes === false ? undefined : b.notes(),
          characterCount: characters.length,
          loreCount: lore.length,
          stats: b.stats({
            chapters: rawChapters,
            facts,
            characterCount: characters.length,
            loreCount: lore.length,
          }),
        }
      },
    },
    {
      name: 'update_book',
      description: '更新作品标题、简介、题材、字数目标、单章基准字数、字数容差或只读锁定状态。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          title: { type: 'string', description: '新书名' },
          synopsis: { type: 'string', description: '作品简介' },
          genre: { type: 'string', description: '题材分类' },
          targetWords: { type: 'number', description: '全书目标字数' },
          chapterTargetWords: { type: 'number', description: '单章基准字数（0 表示不限，或 200-50000）' },
          chapterWordTolerance: { type: 'number', description: '单章字数容差百分比（5-50）' },
          writerStylePreset: { type: 'string', description: '可选：本书执笔风格预设 ID（传空串跟随全局默认，传 none 显式关闭，传预设 ID 如 builtin:xianxia）' },
          locked: { type: 'boolean', description: '设置或解除作品只读锁定' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        const hasOtherField =
          args.title !== undefined ||
          args.synopsis !== undefined ||
          args.genre !== undefined ||
          args.targetWords !== undefined ||
          args.chapterTargetWords !== undefined ||
          args.chapterWordTolerance !== undefined ||
          args.writerStylePreset !== undefined
        const onlyUnlock = args.locked === false && !hasOtherField
        if (!onlyUnlock && (hasOtherField || args.locked !== true)) assertUnlocked(b)
        const writerStylePreset =
          args.writerStylePreset !== undefined
            ? bookWriterStylePresetSchema.parse(args.writerStylePreset)
            : undefined
        if (
          writerStylePreset &&
          writerStylePreset !== 'none' &&
          !settings.listWriterStylePresets().some((p) => p.id === writerStylePreset)
        ) {
          fail(400, '指定的执笔风格预设不存在')
        }
        if (args.title !== undefined) b.rename(label.parse(args.title))
        const meta = b.saveBookMeta({
          synopsis: typeof args.synopsis === 'string' ? args.synopsis : undefined,
          genre: typeof args.genre === 'string' ? args.genre : undefined,
          targetWords: typeof args.targetWords === 'number' ? Math.round(args.targetWords) : undefined,
          chapterTargetWords:
            typeof args.chapterTargetWords === 'number' ? Math.round(args.chapterTargetWords) : undefined,
          chapterWordTolerance:
            typeof args.chapterWordTolerance === 'number'
              ? Math.round(args.chapterWordTolerance)
              : undefined,
          writerStylePreset,
          locked: typeof args.locked === 'boolean' ? args.locked : undefined,
        })
        return { id: b.bookId, title: b.title, meta }
      },
    },
    {
      name: 'delete_book',
      description: '永久删除指定作品及其全部数据（危险操作，必须传 confirm=true）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          confirm: { type: 'boolean', description: '确认删除，必须为 true' },
        },
        required: ['bookId', 'confirm'],
      },
      handler: async (args) => {
        if (args.confirm !== true) fail(400, '删除作品必须传入 confirm=true')
        const b = getBook(args)
        assertUnlocked(b)
        library.delete(b.bookId)
        return { ok: true, deletedBookId: b.bookId }
      },
    },
    {
      name: 'update_book_notes',
      description: '更新作品规划文档（全书大纲 outline、世界观 world、人物总表 characters、创作笔记 notes、本书文风 style）。仅更新传入的字段。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          outline: { type: 'string', description: '全书大纲 Markdown' },
          world: { type: 'string', description: '世界观设定 Markdown' },
          characters: { type: 'string', description: '人物总表笔记 Markdown' },
          notes: { type: 'string', description: '创作杂记 Markdown' },
          style: { type: 'string', description: '本书文风规范 style.md' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        const updated: string[] = []
        for (const key of ['world', 'outline', 'characters', 'notes', 'style'] as const) {
          if (typeof args[key] === 'string') {
            const val = prose.parse(args[key])
            atomic(
              key === 'style' ? join(b.root, 'style.md') : join(b.root, 'planning', key + '.md'),
              val,
            )
            updated.push(key)
          }
        }
        return { ok: true, updated }
      },
    },
    {
      name: 'search_book',
      description: '按关键词检索全书正文、章节小纲、人物卡、词条百科、规划笔记和正史。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          query: { type: 'string', description: '检索关键词' },
          limit: { type: 'number', description: '返回上限，默认 20，最大 100' },
        },
        required: ['bookId', 'query'],
      },
      handler: async (args) => {
        const b = getBook(args)
        b.sync()
        const limit = Math.min(100, Math.max(1, Number(args.limit ?? 20)))
        const hits = b.search(String(args.query ?? ''))
        return { total: hits.length, hits: hits.slice(0, limit) }
      },
    },
    {
      name: 'export_book',
      description: '导出全书文本（Markdown 或纯文本格式）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          format: { type: 'string', enum: ['md', 'txt'], description: '导出格式，默认 md' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        b.sync()
        const fmt = args.format === 'txt' ? 'txt' : 'md'
        const content = b.exportBook(fmt)
        return { title: b.title, format: fmt, length: content.length, content }
      },
    },

    // ==================== 2. Volumes & Chapters ====================
    {
      name: 'manage_volume',
      description: '管理卷目：保存/新建卷（action=save）、重命名卷（action=rename）或删除卷（action=delete）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          action: { type: 'string', enum: ['save', 'rename', 'delete'], description: '操作类型' },
          name: { type: 'string', description: '卷名（save/delete）' },
          summary: { type: 'string', description: '卷简介（save）' },
          oldName: { type: 'string', description: '原卷名（rename）' },
          newName: { type: 'string', description: '新卷名（rename）' },
          mode: {
            type: 'string',
            enum: ['empty', 'move', 'delete_chapters'],
            description: '删除卷模式（delete，默认 empty）',
          },
          targetVolume: { type: 'string', description: 'mode=move 时的目标卷名' },
        },
        required: ['bookId', 'action'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        if (args.action === 'save') {
          return b.saveVolume(label.parse(args.name), String(args.summary ?? ''))
        }
        if (args.action === 'rename') {
          return b.renameVolume(label.parse(args.oldName), label.parse(args.newName))
        }
        if (args.action === 'delete') {
          return b.deleteVolume(label.parse(args.name), {
            mode: (args.mode as 'empty' | 'move' | 'delete_chapters') ?? 'empty',
            targetVolume: args.targetVolume ? label.parse(args.targetVolume) : undefined,
          })
        }
        fail(400, '不支持的 action')
      },
    },
    {
      name: 'create_chapter',
      description: '在指定卷中创建新章节。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          title: { type: 'string', description: '章节标题' },
          volume: { type: 'string', description: '所属卷名（默认“第一卷”）' },
        },
        required: ['bookId', 'title'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        const ch = b.add(label.parse(args.title), label.parse(args.volume || '第一卷'))
        b.touchChapter(ch.id)
        return ch
      },
    },
    {
      name: 'get_chapter',
      description: '读取章节完整内容：元信息、小纲、分镜、场景单、工作稿、最新定稿正文、版本历史与批注列表。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          chapterId: { type: 'string', description: '章节 UUID（与 chapterTitle 二选一）' },
          chapterTitle: { type: 'string', description: '章节标题（支持模糊匹配）' },
          includeAnnotations: { type: 'boolean', description: '是否附带批注轨道（默认 true）' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        b.sync()
        const ch = resolveChapter(
          b,
          typeof args.chapterId === 'string' ? args.chapterId : undefined,
          typeof args.chapterTitle === 'string' ? args.chapterTitle : undefined,
        )
        const details = b.details(ch.id)
        const annotations =
          args.includeAnnotations === false
            ? undefined
            : listReconciledAnnotations(b, ch.id).map((a) => stripEmpty(a))
        const compactDraft =
          details.text && details.draft && details.draft.text === details.text
            ? { base: details.draft.base, version: details.draft.version, sameAsText: true }
            : details.draft
        return stripEmpty({ ...details, draft: compactDraft, annotations })
      },
    },
    {
      name: 'update_chapter',
      description: '更新章节标题、所属卷、目标字数、章节小纲（outline）或机器分场单（scenes）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          chapterId: { type: 'string', description: '章节 UUID（与 chapterTitle 二选一）' },
          chapterTitle: { type: 'string', description: '章节标题' },
          title: { type: 'string', description: '新章节标题' },
          volume: { type: 'string', description: '移动到目标卷' },
          targetWords: { type: ['number', 'null'], description: '单章目标字数（200-50000 或 null 跟随全书）' },
          outline: { type: 'string', description: '更新后的章节小纲' },
          scenes: { type: 'array', description: '更新后的 SceneSpec 数组' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        const ch = resolveChapter(
          b,
          typeof args.chapterId === 'string' ? args.chapterId : undefined,
          typeof args.chapterTitle === 'string' ? args.chapterTitle : undefined,
        )
        const updated: string[] = []
        if (typeof args.title === 'string') {
          b.db.prepare('UPDATE chapters SET title=? WHERE id=?').run(label.parse(args.title), ch.id)
          b.manifest()
          updated.push('title')
        }
        if (typeof args.volume === 'string') {
          b.moveChapterVolume(ch.id, label.parse(args.volume))
          updated.push('volume')
        }
        if (args.targetWords !== undefined) {
          const tw =
            args.targetWords === null
              ? null
              : z.number().int().min(200).max(50000).parse(args.targetWords)
          b.setChapterTargetWords(ch.id, tw)
          updated.push('targetWords')
        }
        if (typeof args.outline === 'string') {
          b.saveOutlineUnchecked(ch.id, prose.parse(args.outline))
          updated.push('outline')
        }
        let savedScenes: Scene[] | undefined
        if (args.scenes !== undefined) {
          const rawList = Array.isArray(args.scenes) ? args.scenes : []
          const idRemap = new Map<string, string>()
          const normalized = rawList.map((item) => {
            if (!item || typeof item !== 'object') return item
            const obj = { ...(item as Record<string, unknown>) }
            const rawId = typeof obj.id === 'string' ? obj.id.trim() : ''
            if (rawId && !uid.safeParse(rawId).success) {
              const mapped = idRemap.get(rawId) ?? id()
              idRemap.set(rawId, mapped)
              obj.id = mapped
            } else if (!rawId) {
              delete obj.id
            }
            return obj
          })
          if (idRemap.size > 0) {
            for (const item of normalized) {
              if (item && typeof item === 'object' && Array.isArray((item as Record<string, unknown>).dependsOn)) {
                ;(item as Record<string, unknown>).dependsOn = ((item as Record<string, unknown>).dependsOn as unknown[]).map(
                  (dep) => (typeof dep === 'string' && idRemap.has(dep.trim()) ? idRemap.get(dep.trim())! : dep),
                )
              }
            }
          }
          const parsed = scenesSchema.parse(normalized)
          if (new Set(parsed.map((x) => x.id)).size !== parsed.length) fail(400, '场景 ID 重复')
          b.db.prepare('UPDATE chapters SET scenes=? WHERE id=?').run(JSON.stringify(parsed), ch.id)
          savedScenes = parsed
          updated.push('scenes')
        }
        b.touchChapter(ch.id)
        return { ok: true, chapterId: ch.id, updated, ...(savedScenes ? { scenes: savedScenes } : {}) }
      },
    },
    {
      name: 'delete_chapter',
      description: '删除指定章节（或多个章节）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          chapterId: { type: 'string', description: '单个章节 UUID' },
          chapterIds: { type: 'array', items: { type: 'string' }, description: '批量删除的章节 UUID 列表' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        if (Array.isArray(args.chapterIds) && args.chapterIds.length) {
          const ids = z.array(uid).min(1).max(2000).parse(args.chapterIds)
          return b.deleteChapters(ids)
        }
        const chId = uid.parse(args.chapterId)
        b.deleteChapter(chId)
        return { ok: true, deletedChapterId: chId }
      },
    },
    {
      name: 'reorder_chapters',
      description: '按章节 ID 顺序重排全书章节，或传入 autoSort=true 自动按卷章编号排序。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          chapterIds: { type: 'array', items: { type: 'string' }, description: '完整章节 UUID 顺序列表' },
          autoSort: { type: 'boolean', description: '是否执行自动卷章排序' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        if (args.autoSort === true) return b.autoSortVolumesAndChapters()
        b.reorder(z.array(uid).parse(args.chapterIds))
        return { ok: true }
      },
    },
    {
      name: 'import_chapters',
      description: '向指定卷批量导入章节手稿（Markdown / 纯文本）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          volume: { type: 'string', description: '目标卷名' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                text: { type: 'string' },
              },
              required: ['title', 'text'],
            },
            description: '待导入的章节列表（1-200 章）',
          },
        },
        required: ['bookId', 'volume', 'items'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        const v = z
          .object({
            volume: label,
            items: z
              .array(z.object({ title: label, text: prose.refine((s) => !!s.trim()) }))
              .min(1)
              .max(200),
          })
          .parse({ volume: args.volume, items: args.items })
        const ids = b.import(v.volume, v.items, id())
        return { ids }
      },
    },

    // ==================== 3. Storyboard & Writing Context ====================
    {
      name: 'update_storyboard',
      description: '更新章节的导演分镜层（chapterIntent 核心想法 + storyboards 细节分镜卡片，支持 append 追加或完整替换）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          chapterId: { type: 'string', description: '章节 UUID（与 chapterTitle 二选一）' },
          chapterTitle: { type: 'string', description: '章节标题' },
          chapterIntent: { type: 'string', description: '本章核心想法、氛围与禁区' },
          append: { type: 'boolean', description: 'true=追加到现有分镜卡片后；false=替换全部卡片' },
          storyboards: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                detail: { type: 'string' },
                priority: { type: 'string', enum: ['must_hit', 'optional'] },
                povHint: { type: 'string' },
                secretNote: { type: 'string' },
              },
              required: ['title'],
            },
          },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        const ch = resolveChapter(
          b,
          typeof args.chapterId === 'string' ? args.chapterId : undefined,
          typeof args.chapterTitle === 'string' ? args.chapterTitle : undefined,
        )
        const current = b.storyboard(ch.id)
        const incoming = Array.isArray(args.storyboards)
          ? args.storyboards.map((item) => storyboardBeatSchema.parse(item))
          : undefined
        const nextBeats = incoming
          ? args.append
            ? [...current.storyboards, ...incoming]
            : incoming
          : current.storyboards
        const saved = b.saveStoryboard(ch.id, {
          chapterIntent:
            typeof args.chapterIntent === 'string' ? args.chapterIntent : current.chapterIntent,
          storyboards: nextBeats,
        })
        b.touchChapter(ch.id)
        return { chapterId: ch.id, title: ch.title, storyboard: saved }
      },
    },
    {
      name: 'get_writing_context',
      description:
        '获取章节完整写作上下文材料：本书文风、生效编辑部决议、前章衔接片段、小纲与分镜、前文正史摘要、未回收伏笔；若传 sceneId，还返回 XuanDe 执笔专用的场景脱敏材料包。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          chapterId: { type: 'string', description: '章节 UUID（与 chapterTitle 二选一）' },
          chapterTitle: { type: 'string', description: '章节标题' },
          sceneId: { type: 'string', description: '可选：指定 SceneSpec ID 以构建单场脱敏材料包' },
          includeSecrets: {
            type: 'boolean',
            description: '是否包含隐藏设定与 secretNote（总导演/主编视角默认 true；纯执笔防剧透可设为 false）',
          },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        b.sync()
        const ch = resolveChapter(
          b,
          typeof args.chapterId === 'string' ? args.chapterId : undefined,
          typeof args.chapterTitle === 'string' ? args.chapterTitle : undefined,
        )
        const details = b.details(ch.id)
        const includeSecrets = args.includeSecrets !== false
        const earlier = b.earlier(ch.id)
        const prevCh = earlier.at(-1)
        const prevText = prevCh
          ? (prevCh.revision ? b.revision(prevCh.revision) : b.draft(prevCh).text).slice(-1800)
          : ''
        const decisions = b.activeDecisionsForChapter(ch.id)
        const acceptedFacts = b
          .facts(ch.id)
          .filter((f) => f.status === 'accepted')
          .slice(-60)
          .map((f) => ({
            chapter: f.chapterTitle,
            kind: f.kind,
            subject: f.subject,
            key: f.key,
            value: f.value,
            action: f.action,
            day: f.day,
          }))

        let sceneMaterials: unknown = undefined
        if (typeof args.sceneId === 'string' && args.sceneId.trim()) {
          const i = details.scenes.findIndex((s) => s.id === args.sceneId)
          if (i < 0) fail(404, '指定场景不存在')
          const cfg = settings.hasRoleModel('writer') ? settings.profile('writer') : { prompt: '' }
          const rawMaterials = material(
            b,
            ch.id,
            details.scenes[i],
            b.sceneDays(ch.id, details.scenes)[i],
            [],
            '',
            details.scenes.length,
          )
          const sanitized = sanitizeWriterPayload(
            rawMaterials as Record<string, unknown>,
            collectBookSecrets(b, ch.id),
          )
          sceneMaterials = {
            materials: sanitized.value,
            sanitizer: {
              strippedCount: sanitized.strippedCount,
              warnings: sanitized.warnings,
            },
            writerSystemPrompt: systemText(
              'writer',
              cfg,
              b.style(),
              resolveWriterRolePrompt(settings.rolePrompt('writer'), 'scene'),
              settings.systemPrompt(),
              settings.resolveWriterStylePreset(b.bookMeta().writerStylePreset),
            ),
          }
        }

        const storyboard = includeSecrets
          ? details.storyboard
          : {
              ...details.storyboard,
              storyboards: (details.storyboard?.storyboards ?? []).map(({ secretNote: _s, ...rest }) => rest),
            }

        const characters = b.characters().map((c) => {
          if (includeSecrets) return c
          return {
            ...c,
            background: '',
            customFields: (c.customFields ?? []).filter((f) => f.visibility !== 'secret'),
          }
        })
        const lore = b.lore().filter((l) => includeSecrets || l.visibility !== 'secret')

        return {
          bookTitle: b.title,
          bookMeta: b.bookMeta(),
          chapter: {
            id: ch.id,
            title: ch.title,
            volume: ch.volume,
            position: ch.position,
            targetWords: ch.targetWords,
            archive: ch.archive,
          },
          style: b.style(),
          outline: details.outline,
          storyboard,
          scenes: details.scenes,
          decisions,
          previousChapterTail: prevCh ? { title: prevCh.title, tail: prevText } : null,
          unarchivedEarlierChapters: earlier.filter((c) => c.archive !== 'ready').map((c) => c.title),
          recentFacts: acceptedFacts,
          characters,
          lore,
          sceneMaterials,
        }
      },
    },
    {
      name: 'get_role_brief',
      description:
        '免配置模型获取 XuanDe 7 个专职角色（chief/planner/writer/continuity/editor/archivist/organizer）的完整系统提示词、隔离规范与专属上下文材料包，供外部 Agent 自行创建子 Agent 执行对应角色任务。当 role=writer 时，材料包会经过 XuanDe 防剧透 sanitizer 物理脱敏，请务必交给干净无历史的子 Agent 执行。',
      inputSchema: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            enum: [...roles],
            description: '目标编辑部角色',
          },
          bookId: { type: 'string', description: '可选：作品 UUID（提供时附带本书文风与上下文材料）' },
          chapterId: { type: 'string', description: '可选：章节 UUID（与 chapterTitle 二选一）' },
          chapterTitle: { type: 'string', description: '可选：章节标题' },
          sceneId: { type: 'string', description: '可选（role=writer）：指定 SceneSpec ID 构建单场防剧透脱敏材料包' },
          writerMode: {
            type: 'string',
            enum: ['scene', 'local', 'chapter', 'length'],
            default: 'scene',
            description: '可选（role=writer）：执笔模式（scene 分场起草 / local 局部改写 / chapter 整章重写 / length 定幅扩精）',
          },
          styleReferences: {
            type: 'array',
            description:
              '可选（role=writer）：临时覆盖跨书写作参考章节列表 [{bookId, chapterId, focusTags?, customFocus?, excerptStart?, excerptEnd?}]；省略则自动沿用本章或全书默认参考。',
          },
        },
        required: ['role'],
      },
      handler: async (args) => {
        const role = z.enum(roles).parse(args.role)
        const writerMode = z.enum(['scene', 'local', 'chapter', 'length']).default('scene').parse(args.writerMode) as WriterMode
        const cfg = settings.hasRoleModel(role) ? settings.profile(role) : { prompt: '' }
        const b = typeof args.bookId === 'string' && args.bookId.trim() ? getBook(args) : null
        if (b) b.sync()
        const style = b && (role === 'writer' || role === 'editor') ? b.style() : ''
        const baseRolePrompt =
          role === 'writer'
            ? resolveWriterRolePrompt(settings.rolePrompt('writer'), writerMode)
            : settings.rolePrompt(role)
        const activeWriterStyle =
          role === 'writer'
            ? settings.resolveWriterStylePreset(b?.bookMeta().writerStylePreset)
            : null
        const systemPrompt = systemText(
          role,
          cfg,
          style,
          baseRolePrompt,
          settings.systemPrompt(),
          activeWriterStyle,
        )
        const thinkingLevel = settings.roleThinking(role)

        const isolationPolicy =
          role === 'writer'
            ? 'ephemeral_isolated_subagent'
            : role === 'continuity' || role === 'editor'
              ? 'parallel_subagent'
              : role === 'archivist' || role === 'organizer'
                ? 'isolated_subagent'
                : role === 'planner'
                  ? 'full_context_subagent'
                  : 'host_or_lead_agent'

        const subagentGuidanceByRole: Record<Role, string> = {
          chief:
            '可由宿主主 Agent 直接扮演，或作为总控协调者。拥有全书视野与隐藏设定权限，负责拆解意图、维护决议（manage_decisions）、并在需要写稿/审稿/归档时派发隔离的子 Agent。',
          planner:
            '可由主 Agent 或带全书上下文的策划子 Agent 执行。可读隐藏设定与 secretNote，但产出的分场单 SceneSpec（写回 update_chapter.scenes）必须彻底脱敏，不得泄漏幕后真相。',
          writer:
            '【强隔离要求】请拉起一个全新的、无历史对话、零全局设定访问权限的独立子 Agent；仅传入本工具返回的 systemPrompt 与 payload，严禁把主会话历史、全书大纲、人物 background、隐藏词条或 secretNote 带入子 Agent。写完后由主 Agent 调 save_draft 写入。',
          continuity:
            '建议与文学审稿（editor）并行起独立子 Agent 执行。核查时间线、人物状态、物品持有与世界规则矛盾，结果由主 Agent 通过 manage_annotations(action="add") 写入批注轨道。',
          editor:
            '建议与连续性审稿（continuity）并行起独立子 Agent 执行。审读节奏、AI 腔、视角越界与信息重复，结果由主 Agent 通过 manage_annotations(action="add") 写入批注轨道。',
          archivist:
            '定稿后建议起独立归档子 Agent 执行。严格依据 finalizedText 切分场景、提取有原文引文证据的正史变化与资产增量，完成后由主 Agent 调用 commit_archive 一次性落盘并自动合并资产、将章节标为 archive=ready。',
          organizer:
            '建议起独立整理子 Agent 对散落设定、大纲与旧稿分类，再通过 update_book_notes / save_character / save_lore / import_chapters 落库。',
        }

        let payload: unknown = null
        let sanitizer: { strippedCount: number; warnings: string[] } | undefined
        let outputContract: Record<string, unknown> | undefined

        if (b) {
          const hasChapterRef =
            (typeof args.chapterId === 'string' && args.chapterId.trim()) ||
            (typeof args.chapterTitle === 'string' && args.chapterTitle.trim())
          const ch = hasChapterRef
            ? resolveChapter(
                b,
                typeof args.chapterId === 'string' ? args.chapterId : undefined,
                typeof args.chapterTitle === 'string' ? args.chapterTitle : undefined,
              )
            : null

          if (role === 'writer') {
            if (!ch) fail(400, '获取执笔（writer）材料包时请提供 chapterId 或 chapterTitle')
            const details = b.details(ch.id)
            const secrets = collectBookSecrets(b, ch.id)
            const overrideRefs =
              args.styleReferences !== undefined
                ? styleReferenceListSchema.parse(args.styleReferences)
                : undefined
            const refResolver: ReferenceChapterResolver = (bid, chId) => {
              try {
                const tb = library.get(bid)
                tb.sync(chId)
                const tc = tb.chapter(chId)
                const txt = tc.revision ? tb.revision(tc.revision) : tb.draft(tc).text
                if (!txt.trim()) return null
                return {
                  bookId: tb.bookId,
                  bookTitle: tb.title,
                  chapterId: tc.id,
                  chapterTitle: tc.title,
                  volume: tc.volume,
                  source: tc.revision ? 'revision' : 'draft',
                  text: txt,
                }
              } catch {
                return null
              }
            }
            const resolvedRefs = resolveStyleReferences(
              b,
              ch.id,
              overrideRefs,
              refResolver,
              writerMode === 'local'
                ? { maxTotalChars: 3600, maxPerItemChars: 1800 }
                : { maxTotalChars: 9000, maxPerItemChars: 4000 },
            )
            if (typeof args.sceneId === 'string' && args.sceneId.trim()) {
              const idx = details.scenes.findIndex((s) => s.id === args.sceneId)
              if (idx < 0) fail(404, '指定场景不存在')
              const rawMat = material(
                b,
                ch.id,
                details.scenes[idx],
                b.sceneDays(ch.id, details.scenes)[idx],
                [],
                '',
                details.scenes.length,
                resolvedRefs.writerItems.length
                  ? { styleReferences: resolvedRefs.writerItems }
                  : undefined,
              )
              const san = sanitizeWriterPayload(rawMat as Record<string, unknown>, secrets)
              payload = san.value
              sanitizer = { strippedCount: san.strippedCount, warnings: san.warnings }
            } else {
              const rawPayload = {
                chapter: {
                  id: ch.id,
                  title: ch.title,
                  volume: ch.volume,
                  targetWords: ch.targetWords ?? b.bookMeta().chapterTargetWords ?? null,
                },
                writerMode,
                ...(resolvedRefs.writerItems.length
                  ? { styleReferences: resolvedRefs.writerItems }
                  : {}),
                scenes: details.scenes,
                draft: details.draft.text,
                openAnnotations: listReconciledAnnotations(b, ch.id)
                  .filter((a) => a.status === 'accepted' || a.status === 'open')
                  .map((a) => ({
                    id: a.id,
                    status: a.status,
                    severity: a.severity,
                    quote: a.quote,
                    issue: a.issue,
                    suggestion: a.suggestion,
                    authorNote: a.authorNote,
                  })),
              }
              const san = sanitizeWriterPayload(rawPayload, secrets)
              payload = san.value
              sanitizer = { strippedCount: san.strippedCount, warnings: san.warnings }
            }
            outputContract = {
              writeBackTool: 'save_draft',
              note: '执笔子 Agent 仅输出纯正文；由主 Agent 拼合场景或替换选区后调用 save_draft 写入工作稿。',
            }
          } else if (role === 'archivist') {
            if (!ch) fail(400, '获取归档（archivist）材料包时请提供 chapterId 或 chapterTitle')
            const details = b.details(ch.id)
            const finalizedText = ch.revision ? b.revision(ch.revision) : ''
            const text = finalizedText || details.draft.text
            const allCharacters = b.characters()
            const allLore = b.lore()
            const characterDirectory = allCharacters
              .filter((c) => [c.name, ...c.aliases].some((n) => n.trim() && text.includes(n.trim())))
              .map((c) => ({ name: c.name, aliases: c.aliases }))
            const predecessors = b.facts(ch.id).filter((f) => f.status === 'accepted')
            payload = {
              chapter: {
                id: ch.id,
                title: ch.title,
                volume: ch.volume,
                revision: ch.revision || null,
                archive: ch.archive,
                usingDraftFallback: !finalizedText,
              },
              factFormat,
              characterDirectory,
              existingAssets: buildArchiveExistingAssets(allCharacters, allLore, text),
              sources: buildArchiveSources(predecessors, text, allCharacters, 48),
              text,
            }
            outputContract = {
              writeBackTool: 'commit_archive',
              schema: {
                segments: [{ id: 's1', start: '该场正文开头10~25字逐字引文', time: '日期或相对时间/未知', pov: '视角人物' }],
                facts: '数组，字段见 payload.factFormat（scene 填对应 segment 的 id 如 s1）',
                uses: [{ source: '前文来源 fact ID', quote: '本章呼应原文逐字引文' }],
                proposals: [{ kind: 'character | lore', data: '人物卡或词条增量字段对象' }],
              },
            }
          } else if (role === 'continuity' || role === 'editor') {
            if (!ch) fail(400, `获取审稿（${role}）材料包时请提供 chapterId 或 chapterTitle`)
            const details = b.details(ch.id)
            const text = details.draft.text || (ch.revision ? b.revision(ch.revision) : '')
            const rawChars = b.characters()
            const rawLore = b.lore()
            payload = {
              chapter: { id: ch.id, title: ch.title, volume: ch.volume, targetWords: ch.targetWords },
              ...(role === 'editor' ? { style: b.style() } : {}),
              outline: details.outline,
              storyboard: details.storyboard,
              scenes: details.scenes,
              decisions: b.activeDecisionsForChapter(ch.id).map((d) => stripEmpty(d)),
              recentFacts: b.facts(ch.id).filter((f) => f.status === 'accepted').slice(-80).map((f) =>
                role === 'editor'
                  ? stripEmpty({ kind: f.kind, subject: f.subject, key: f.key, value: f.value, audience: f.audience, action: f.action, day: f.day })
                  : stripEmpty({ scene: f.scene, kind: f.kind, subject: f.subject, key: f.key, value: f.value, action: f.action, day: f.day }),
              ),
              ...(role === 'continuity'
                ? {
                    characters: rawChars.map((c) => stripEmpty(c)),
                    lore: rawLore.map((l) => stripEmpty(l)),
                  }
                : {}),
              draft: text,
            }
            outputContract = {
              writeBackTool: 'manage_annotations',
              action: 'add',
              itemFields: ['quote', 'severity (critical|major|minor)', 'type', 'issue', 'suggestion'],
            }
          } else if (role === 'planner') {
            if (ch) {
              const details = b.details(ch.id)
              const earlier = b.earlier(ch.id)
              const prevCh = earlier.at(-1)
              const prevTail = prevCh
                ? (prevCh.revision ? b.revision(prevCh.revision) : b.draft(prevCh).text).slice(-1800)
                : ''
              payload = {
                bookMeta: b.bookMeta(),
                chapter: { id: ch.id, title: ch.title, volume: ch.volume, targetWords: ch.targetWords },
                notes: b.notes(),
                outline: details.outline,
                storyboard: details.storyboard,
                existingScenes: details.scenes,
                decisions: b.activeDecisionsForChapter(ch.id),
                previousChapterTail: prevCh ? { title: prevCh.title, tail: prevTail } : null,
                recentFacts: b.facts(ch.id).filter((f) => f.status === 'accepted').slice(-60),
                characters: b.characters(),
                lore: b.lore(),
              }
            } else {
              payload = {
                bookMeta: b.bookMeta(),
                volumes: b.volumes(),
                chapters: b.chapterSummaries(b.facts()),
                notes: b.notes(),
                decisions: b.decisions({ status: 'active' }),
              }
            }
            outputContract = {
              writeBackTools: ['update_chapter (outline / scenes)', 'update_storyboard'],
              note: '编译出的 SceneSpec 必须彻底脱敏，严禁出现 secretNote、background 或隐藏词条内容。',
            }
          } else {
            const facts = b.facts()
            const chapters = b.chapterSummaries(facts)
            payload = {
              bookId: b.bookId,
              title: b.title,
              meta: b.bookMeta(),
              volumes: b.volumes(),
              chapters,
              decisions: b.decisions({ status: 'active' }),
              notes: b.notes(),
            }
          }
        }

        return {
          role,
          thinkingLevel,
          isolationPolicy,
          subagentGuidance: subagentGuidanceByRole[role],
          ...(activeWriterStyle
            ? { writerStylePreset: { id: activeWriterStyle.id, name: activeWriterStyle.name } }
            : {}),
          systemPrompt,
          payload,
          ...(sanitizer ? { sanitizer } : {}),
          ...(outputContract ? { outputContract } : {}),
        }
      },
    },

    // ==================== 4. Characters, Lore, Facts, Timeline, Decisions, Proposals ====================
    {
      name: 'list_characters',
      description: '列出作品中的全部人物卡（可按姓名/别名筛选）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          query: { type: 'string', description: '可选：按姓名/别名/阵营筛选' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
        const items = b.characters().filter((c) => {
          if (!q) return true
          return (
            c.name.toLowerCase().includes(q) ||
            c.aliases.some((a) => a.toLowerCase().includes(q)) ||
            c.faction.toLowerCase().includes(q)
          )
        })
        return { total: items.length, characters: items }
      },
    },
    {
      name: 'save_character',
      description: '新建或更新人物卡（若提供 characterId 则更新，否则按姓名匹配已有卡或新建；自动处理版本号）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          characterId: { type: 'string', description: '可选：人物卡 ID（留空则按 name 匹配或新建）' },
          name: { type: 'string', description: '人物主名' },
          aliases: { type: 'array', items: { type: 'string' } },
          role: { type: 'string', enum: [...characterRoles] },
          faction: { type: 'string' },
          status: { type: 'string', enum: [...characterStatuses] },
          tags: { type: 'array', items: { type: 'string' } },
          identity: { type: 'string' },
          appearance: { type: 'string' },
          personality: { type: 'string' },
          motivation: { type: 'string' },
          relationships: { type: 'string' },
          background: { type: 'string', description: '私密背景与秘密' },
          customFields: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                value: { type: 'string' },
                visibility: { type: 'string', enum: ['public', 'secret'] },
              },
              required: ['label'],
            },
          },
        },
        required: ['bookId', 'name'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        const existingList = b.characters()
        const existing =
          (typeof args.characterId === 'string' && existingList.find((c) => c.id === args.characterId)) ||
          existingList.find((c) => c.name === String(args.name).trim())
        const targetId = existing?.id ?? (typeof args.characterId === 'string' && args.characterId ? args.characterId : id())
        const merged = {
          name: String(args.name).trim(),
          aliases: args.aliases ?? existing?.aliases ?? [],
          role: args.role ?? existing?.role ?? 'supporting',
          faction: args.faction ?? existing?.faction ?? '',
          status: args.status ?? existing?.status ?? 'active',
          tags: args.tags ?? existing?.tags ?? [],
          identity: args.identity ?? existing?.identity ?? '',
          appearance: args.appearance ?? existing?.appearance ?? '',
          personality: args.personality ?? existing?.personality ?? '',
          motivation: args.motivation ?? existing?.motivation ?? '',
          relationships: args.relationships ?? existing?.relationships ?? '',
          background: args.background ?? existing?.background ?? '',
          customFields: args.customFields ?? existing?.customFields ?? [],
        }
        const parsed = characterSchema.parse(merged)
        return b.saveCharacter(targetId, parsed, existing?.version ?? '', { trackManual: true })
      },
    },
    {
      name: 'delete_character',
      description: '删除指定人物卡。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          characterId: { type: 'string', description: '人物卡 ID' },
        },
        required: ['bookId', 'characterId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        b.deleteCharacter(String(args.characterId))
        return { ok: true }
      },
    },
    {
      name: 'list_lore',
      description: '列出作品中的全部词条百科（地点、势力、道具、规则、术语、伏笔等）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          category: { type: 'string', enum: [...loreCategories], description: '可选：按分类筛选' },
          query: { type: 'string', description: '可选：按名称/别名/标签筛选' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
        const items = b.lore().filter((l) => {
          if (args.category && l.category !== args.category) return false
          if (!q) return true
          return (
            l.title.toLowerCase().includes(q) ||
            l.aliases.some((a) => a.toLowerCase().includes(q)) ||
            l.tags.some((t) => t.toLowerCase().includes(q)) ||
            l.summary.toLowerCase().includes(q)
          )
        })
        return { total: items.length, lore: items }
      },
    },
    {
      name: 'save_lore',
      description: '新建或更新词条百科（若提供 loreId 则更新，否则按 title 匹配已有词条或新建）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          loreId: { type: 'string', description: '可选：词条 ID' },
          title: { type: 'string', description: '词条名称' },
          category: { type: 'string', enum: [...loreCategories] },
          aliases: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } },
          summary: { type: 'string' },
          content: { type: 'string' },
          relatedCharacters: { type: 'array', items: { type: 'string' } },
          visibility: { type: 'string', enum: ['public', 'secret'] },
        },
        required: ['bookId', 'title'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        const existingList = b.lore()
        const existing =
          (typeof args.loreId === 'string' && existingList.find((l) => l.id === args.loreId)) ||
          existingList.find((l) => l.title === String(args.title).trim())
        const targetId = existing?.id ?? (typeof args.loreId === 'string' && args.loreId ? args.loreId : id())
        const merged = {
          title: String(args.title).trim(),
          category: args.category ?? existing?.category ?? 'other',
          aliases: args.aliases ?? existing?.aliases ?? [],
          tags: args.tags ?? existing?.tags ?? [],
          summary: args.summary ?? existing?.summary ?? '',
          content: args.content ?? existing?.content ?? '',
          relatedCharacters: args.relatedCharacters ?? existing?.relatedCharacters ?? [],
          visibility: args.visibility ?? existing?.visibility ?? 'public',
        }
        const parsed = loreSchema.parse(merged)
        return b.saveLore(targetId, parsed, existing?.version ?? '', { trackManual: true })
      },
    },
    {
      name: 'delete_lore',
      description: '删除指定词条百科。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          loreId: { type: 'string', description: '词条 ID' },
        },
        required: ['bookId', 'loreId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        b.deleteLore(String(args.loreId))
        return { ok: true }
      },
    },
    {
      name: 'list_facts',
      description: '查询作品正史台账（可按主体、类型、状态或截止章节筛选）及全书时间线。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          beforeChapterId: { type: 'string', description: '可选：仅查该章之前的正史' },
          subject: { type: 'string', description: '可选：人物或主体名' },
          kind: { type: 'string', enum: [...factKinds], description: '可选：状态类型' },
          status: { type: 'string', enum: ['accepted', 'pending', 'rejected'] },
          includeTimeline: { type: 'boolean', description: '是否同时返回全书时间线' },
          limit: { type: 'number', description: '最多返回条数，默认 100' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        b.sync()
        const limit = Math.min(500, Math.max(1, Number(args.limit ?? 100)))
        const rows = b
          .facts(typeof args.beforeChapterId === 'string' ? args.beforeChapterId : undefined)
          .filter((f) => {
            if (args.subject && f.subject !== String(args.subject).trim()) return false
            if (args.kind && f.kind !== args.kind) return false
            if (args.status && f.status !== args.status) return false
            return true
          })
        return {
          total: rows.length,
          facts: rows.slice(0, limit),
          timeline: args.includeTimeline ? b.timeline() : undefined,
        }
      },
    },
    {
      name: 'manage_fact',
      description: '新增手工正史（action=add）、更新正史（action=update）、批量审批（action=batch_status）或删除正史（action=delete）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          action: { type: 'string', enum: ['add', 'update', 'batch_status', 'delete'] },
          factId: { type: 'string', description: '正史 ID（update/delete）' },
          ids: { type: 'array', items: { type: 'string' }, description: '批量审批的正史 ID 列表' },
          status: { type: 'string', enum: ['accepted', 'rejected', 'pending'] },
          data: { type: 'object', description: 'add/update 的正史字段（chapter/kind/subject/key/value/action/day/evidence 等）' },
        },
        required: ['bookId', 'action'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        b.sync()
        if (args.action === 'add') {
          return b.addManualFact(manualFactSchema.parse(args.data ?? args))
        }
        if (args.action === 'update') {
          return b.updateFact(String(args.factId), factUpdateSchema.parse(args.data ?? {}))
        }
        if (args.action === 'batch_status') {
          const ids = z.array(z.string().min(1)).min(1).max(500).parse(args.ids)
          const st = z.enum(['accepted', 'rejected']).parse(args.status)
          return { ok: true, count: b.batchUpdateFactsStatus(ids, st) }
        }
        if (args.action === 'delete') {
          b.deleteFact(String(args.factId))
          return { ok: true }
        }
        fail(400, '不支持的 action')
      },
    },
    {
      name: 'manage_decisions',
      description: '管理「编辑部决议账本」：列出（list）、新增（add）、更新（update）或删除（delete）跨章文风/剧情锁定/人物规则/禁区决议。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          action: { type: 'string', enum: ['list', 'add', 'update', 'delete'], default: 'list' },
          decisionId: { type: 'string', description: '决议 ID（update/delete）' },
          scope: { type: 'string', enum: [...decisionScopes] },
          scopeId: { type: 'string', description: 'book 留空；volume 填卷名；chapter 填章节 UUID' },
          category: { type: 'string', enum: [...decisionCategories] },
          content: { type: 'string', description: '决议内容' },
          status: { type: 'string', enum: [...decisionStatuses] },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        const action = String(args.action || 'list')
        if (action === 'list') {
          return {
            decisions: b.decisions({
              scope: args.scope as any,
              scopeId: typeof args.scopeId === 'string' ? args.scopeId : undefined,
              status: args.status as any,
            }),
          }
        }
        assertUnlocked(b)
        if (action === 'add') {
          return b.upsertDecision({
            scope: z.enum(decisionScopes).parse(args.scope ?? 'book'),
            scopeId: typeof args.scopeId === 'string' ? args.scopeId : '',
            category: z.enum(decisionCategories).parse(args.category ?? 'constraint'),
            content: mcpDecisionContent.parse(args.content),
          })
        }
        if (action === 'update') {
          return b.updateDecision(uid.parse(args.decisionId), {
            scope: args.scope ? z.enum(decisionScopes).parse(args.scope) : undefined,
            scopeId: typeof args.scopeId === 'string' ? args.scopeId : undefined,
            category: args.category ? z.enum(decisionCategories).parse(args.category) : undefined,
            content: typeof args.content === 'string' ? args.content : undefined,
            status: args.status ? z.enum(decisionStatuses).parse(args.status) : undefined,
          })
        }
        if (action === 'delete') {
          b.deleteDecision(uid.parse(args.decisionId))
          return { ok: true }
        }
        fail(400, '不支持的 action')
      },
    },
    {
      name: 'manage_proposals',
      description: '管理「资产提案箱」：列出提案（list）、采纳（accept）、驳回（dismiss）或删除（delete），也支持查看/撤销自动入库审计日志（audit_list / audit_revert）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          action: {
            type: 'string',
            enum: ['list', 'accept', 'dismiss', 'delete', 'audit_list', 'audit_revert'],
            default: 'list',
          },
          status: { type: 'string', enum: ['pending', 'accepted', 'dismissed'] },
          proposalId: { type: 'string' },
          overrideData: { type: 'object', description: 'accept 时可选的覆盖字段' },
          chapterId: { type: 'string', description: 'audit_list 可选章节筛选' },
          logId: { type: 'string', description: 'audit_revert 的审计日志 ID' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        b.sync()
        const action = String(args.action || 'list')
        if (action === 'list') {
          return { proposals: b.proposals(typeof args.status === 'string' ? args.status : undefined) }
        }
        if (action === 'audit_list') {
          return { auditLogs: b.auditLogs(typeof args.chapterId === 'string' ? args.chapterId : undefined) }
        }
        assertUnlocked(b)
        if (action === 'accept') {
          return b.acceptProposal(
            uid.parse(args.proposalId),
            args.overrideData && typeof args.overrideData === 'object'
              ? (args.overrideData as Record<string, unknown>)
              : undefined,
          )
        }
        if (action === 'dismiss') {
          b.dismissProposal(uid.parse(args.proposalId))
          return { ok: true }
        }
        if (action === 'delete') {
          b.deleteProposal(uid.parse(args.proposalId))
          return { ok: true }
        }
        if (action === 'audit_revert') {
          return revertAuditLog(b, String(args.logId))
        }
        fail(400, '不支持的 action')
      },
    },

    // ==================== 5. Drafting, Annotations & Finalize ====================
    {
      name: 'save_draft',
      description:
        '保存章节工作稿正文。支持全量写入（传 text），或局部精确替换（传 replaceQuote + replacement，未改动段落一字不动）。自动处理工作稿版本锁，也支持传 expectedVersion 做防冲突校验。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          chapterId: { type: 'string', description: '章节 UUID（与 chapterTitle 二选一）' },
          chapterTitle: { type: 'string', description: '章节标题' },
          text: { type: 'string', description: '完整工作稿正文（与 replaceQuote 二选一）' },
          replaceQuote: { type: 'string', description: '局部替换时要定位的原句/原段（须唯一命中）' },
          replacement: { type: 'string', description: '局部替换后的新内容' },
          expectedVersion: { type: 'string', description: '可选：乐观锁校验当前工作稿 version' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        const ch = resolveChapter(
          b,
          typeof args.chapterId === 'string' ? args.chapterId : undefined,
          typeof args.chapterTitle === 'string' ? args.chapterTitle : undefined,
        )
        const current = b.draft(ch)
        if (typeof args.expectedVersion === 'string' && args.expectedVersion && current.version !== args.expectedVersion) {
          fail(409, '工作稿已被其他端修改，请先重新读取最新章节内容')
        }
        let nextText: string
        if (typeof args.replaceQuote === 'string' && args.replaceQuote.length > 0) {
          const quote = args.replaceQuote
          const idx = current.text.indexOf(quote)
          if (idx < 0) fail(404, '未在当前工作稿中找到 replaceQuote 指定的原文')
          if (current.text.indexOf(quote, idx + 1) >= 0) {
            fail(409, 'replaceQuote 在工作稿中出现多次，请提供更长上下文以唯一定位')
          }
          nextText = prose.parse(
            current.text.slice(0, idx) +
              String(args.replacement ?? '') +
              current.text.slice(idx + quote.length),
          )
        } else if (typeof args.text === 'string') {
          nextText = prose.parse(args.text)
        } else {
          fail(400, '请提供 text 或 replaceQuote + replacement')
        }
        const saved = b.saveDraft(ch.id, nextText, current.base, current.version)
        b.touchChapter(ch.id)
        return { chapterId: ch.id, title: ch.title, length: nextText.length, draft: saved }
      },
    },
    {
      name: 'manage_annotations',
      description: '管理章节「批注轨道」：列出（list）、新增批注（add）、更新状态或追注（update）、批量更新状态（batch_status）或删除（delete）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          chapterId: { type: 'string', description: '章节 UUID（与 chapterTitle 二选一）' },
          chapterTitle: { type: 'string', description: '章节标题' },
          action: {
            type: 'string',
            enum: ['list', 'add', 'update', 'batch_status', 'delete'],
            default: 'list',
          },
          annotationId: { type: 'string' },
          ids: { type: 'array', items: { type: 'string' } },
          quote: { type: 'string', description: '批注锚定的原文片段' },
          issue: { type: 'string', description: '问题描述' },
          suggestion: { type: 'string', description: '修改建议' },
          authorNote: { type: 'string', description: '作者追注或驳回理由' },
          severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
          type: { type: 'string', description: '批注分类标签' },
          status: { type: 'string', enum: [...annotationStatuses] },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        b.sync()
        const ch = resolveChapter(
          b,
          typeof args.chapterId === 'string' ? args.chapterId : undefined,
          typeof args.chapterTitle === 'string' ? args.chapterTitle : undefined,
        )
        const action = String(args.action || 'list')
        if (action === 'list') {
          return { chapterId: ch.id, annotations: listReconciledAnnotations(b, ch.id) }
        }
        assertUnlocked(b)
        const text = b.draft(ch).text
        if (action === 'add') {
          let quote = String(args.quote ?? '')
          let startOffset = -1
          let endOffset = -1
          if (quote) {
            const loc = locateQuoteOffset(text, quote, -1)
            if (loc) {
              quote = loc.matchedQuote
              startOffset = loc.startOffset
              endOffset = loc.endOffset
            }
          }
          const created = b.addAnnotation({
            chapter: ch.id,
            draftHash: hash(text),
            source: 'author',
            quote,
            startOffset,
            endOffset,
            severity: (args.severity as 'critical' | 'major' | 'minor') ?? 'major',
            type: String(args.type ?? '作者批注'),
            issue: mcpAnnotationIssue.parse(args.issue),
            suggestion: String(args.suggestion ?? ''),
            status: 'open',
          })
          b.touchChapter(ch.id)
          return created
        }
        if (action === 'update') {
          const aid = uid.parse(args.annotationId)
          const existing = b.getAnnotation(aid)
          if (existing.chapter !== ch.id) fail(404, '批注不存在')
          const patch: Parameters<typeof b.updateAnnotation>[1] = {}
          if (args.status) patch.status = z.enum(annotationStatuses).parse(args.status)
          if (typeof args.authorNote === 'string') patch.authorNote = args.authorNote
          if (typeof args.issue === 'string') patch.issue = args.issue
          if (typeof args.suggestion === 'string') patch.suggestion = args.suggestion
          return b.updateAnnotation(aid, patch)
        }
        if (action === 'batch_status') {
          const ids = z.array(uid).min(1).max(200).parse(args.ids)
          const st = z.enum(['open', 'accepted', 'dismissed']).parse(args.status)
          return { ok: true, updated: b.batchUpdateAnnotationsStatus(ch.id, ids, st) }
        }
        if (action === 'delete') {
          const aid = uid.parse(args.annotationId)
          const existing = b.getAnnotation(aid)
          if (existing.chapter !== ch.id) fail(404, '批注不属于当前章节')
          b.deleteAnnotation(aid)
          return { ok: true }
        }
        fail(400, '不支持的 action')
      },
    },
    {
      name: 'finalize_chapter',
      description: '确认章节定稿落盘，并按 XuanDe 规则自动触发后台静默归档（也可传 text 直接定稿指定正文，不传则定稿当前工作稿）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          chapterId: { type: 'string', description: '章节 UUID（与 chapterTitle 二选一）' },
          chapterTitle: { type: 'string', description: '章节标题' },
          text: { type: 'string', description: '可选：待定稿正文（留空则定稿当前工作稿）' },
          skipArchive: { type: 'boolean', description: '是否仅定稿而不触发后台自动归档（默认 false）' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        const ch = resolveChapter(
          b,
          typeof args.chapterId === 'string' ? args.chapterId : undefined,
          typeof args.chapterTitle === 'string' ? args.chapterTitle : undefined,
        )
        const draft = b.draft(ch)
        const text = typeof args.text === 'string' ? prose.parse(args.text) : draft.text
        if (!text.trim()) fail(400, '正文为空，无法定稿')
        if (args.skipArchive === true) {
          const rev = b.finalize(ch.id, text, draft.base)
          b.touchChapter(ch.id)
          return { chapterId: ch.id, revision: rev, graphId: null }
        }
        const res = orchestrator.completeChapter(b, ch.id, {
          text,
          base: draft.base,
          version: draft.version,
        })
        b.touchChapter(ch.id)
        return { chapterId: ch.id, revision: res.revision, graphId: res.graphId }
      },
    },
    {
      name: 'commit_archive',
      description:
        '由外部 Agent（或其归档子 Agent）直接提交本章归档结果：校验场景切片与正史原文引文、写入 scene_spans / facts / dependencies、复用 XuanDe 自动资产合并（过滤路人、别名归一、写入可撤销审计日志），并将章节标记为 archive=ready。无需配置内置归档模型即可完成完整归档闭环。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          chapterId: { type: 'string', description: '章节 UUID（与 chapterTitle 二选一）' },
          chapterTitle: { type: 'string', description: '章节标题' },
          finalizeIfNeeded: {
            type: 'boolean',
            description: '若本章尚未定稿，是否自动先将当前工作稿定稿后再归档（默认 false）',
          },
          segments: {
            type: 'array',
            description:
              '场景切片数组（留空则自动以整章单场归档），每项 {id?, start:该场正文开头10~25字逐字引文, time, pov}',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                start: { type: 'string' },
                time: { type: 'string' },
                pov: { type: 'string' },
              },
            },
          },
          facts: {
            type: 'array',
            description: '正史变化数组（字段同 get_role_brief(role="archivist").payload.factFormat）',
            items: { type: 'object' },
          },
          uses: {
            type: 'array',
            description: '本章呼应的前文事实依赖 [{source: factId, quote: 本章原文引文}]',
            items: {
              type: 'object',
              properties: {
                source: { type: 'string' },
                quote: { type: 'string' },
              },
              required: ['source', 'quote'],
            },
          },
          proposals: {
            type: 'array',
            description: '人物卡或词条百科增量 [{kind: "character" | "lore", data: {...}}]',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['character', 'lore'] },
                data: { type: 'object' },
              },
              required: ['kind', 'data'],
            },
          },
          autoMerge: {
            type: 'boolean',
            description: '是否自动合并 proposals 到人物卡/词条库并自动采纳高置信度正史（默认 true）',
          },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        assertUnlocked(b)
        b.sync()
        let ch = resolveChapter(
          b,
          typeof args.chapterId === 'string' ? args.chapterId : undefined,
          typeof args.chapterTitle === 'string' ? args.chapterTitle : undefined,
        )
        let revision = ch.revision
        if (!revision) {
          if (args.finalizeIfNeeded === true) {
            const draft = b.draft(ch)
            if (!draft.text.trim()) fail(400, '工作稿为空，无法定稿并归档')
            revision = b.finalize(ch.id, draft.text, draft.base)
            ch = b.chapter(ch.id)
          } else {
            fail(409, '本章尚未定稿，请先调用 finalize_chapter 或传入 finalizeIfNeeded=true')
          }
        }
        const text = b.revision(revision)
        if (!text.trim()) fail(400, '已定稿正文为空，无法归档')

        const existingScenes: Scene[] = JSON.parse(ch.scenes || '[]')
        const rawSegmentsInput =
          Array.isArray(args.segments) && args.segments.length > 0
            ? args.segments
            : [
                {
                  id: existingScenes[0]?.id ?? 's1',
                  start: text.trim().slice(0, 24),
                  time: existingScenes[0]?.time || '未知',
                  pov: existingScenes[0]?.pov || '未知',
                },
              ]

        const parsed = parseCombinedArchiveAnswer({
          segments: rawSegmentsInput,
          facts: Array.isArray(args.facts) ? args.facts : [],
          uses: Array.isArray(args.uses) ? args.uses : [],
          proposals: Array.isArray(args.proposals) ? args.proposals : [],
        })
        const resolved = resolveArchiveSegments(text, parsed.segments)

        const prevSpanStmt = b.db.prepare('SELECT id FROM scene_spans WHERE revision=? AND start=?')
        const overrideStmt = b.db.prepare('SELECT time FROM time_overrides WHERE revision=? AND scene=?')
        const idMap = new Map<string, string>()
        const markers = resolved.segments.map((s, i) => ({
          start: s.start ?? '',
          time: s.time,
          pov: s.pov,
          id: existingScenes[i]?.id ?? id(),
          goal: existingScenes[i]?.goal || '归档',
          characters: existingScenes[i]?.characters ?? ([] as string[]),
          topics: existingScenes[i]?.topics ?? ([] as string[]),
          visible: existingScenes[i]?.visible ?? ([] as string[]),
        }))
        for (let i = 0; i < markers.length; i++) {
          const marker = markers[i]
          const previous = prevSpanStmt.get(revision, resolved.starts[i])
          if (previous) marker.id = String(previous.id)
          const override = overrideStmt.get(revision, marker.id)
          if (override) marker.time = String(override.time)
          if (resolved.segments[i].id) idMap.set(resolved.segments[i].id!, marker.id)
          idMap.set(`s${i + 1}`, marker.id)
          idMap.set(String(i + 1), marker.id)
          idMap.set(marker.id, marker.id)
        }
        const times = b.sceneDays(ch.id, markers)
        const parts = markers.map((s, i) => ({
          scene: s.id,
          text: text.slice(resolved.starts[i], resolved.starts[i + 1]),
          day: times[i],
        }))

        const remappedFacts = parsed.facts.map((f) => ({
          ...f,
          scene: idMap.get(f.scene) ?? markers[0].id,
        }))
        const verifiedFacts = verifyFacts(remappedFacts, parts, ch.id, revision)
        markConflictingFactsPending(verifiedFacts)

        const validSourceIds = new Set(
          b
            .facts(ch.id)
            .filter((f) => f.status === 'accepted')
            .map((f) => f.id),
        )
        const delDepStmt = b.db.prepare('DELETE FROM dependencies WHERE chapter=? AND source=? AND excerpt=?')
        const insDepStmt = b.db.prepare('INSERT OR IGNORE INTO dependencies VALUES(?,?,?)')
        const insSpanStmt = b.db.prepare('INSERT INTO scene_spans VALUES(?,?,?,?,?,?,?,?)')
        const insFactStmt = b.db.prepare('INSERT OR IGNORE INTO facts VALUES(?,?,?,?,?,?)')

        transaction(b.db, () => {
          for (const dep of b.deps(ch.id)) {
            if (!text.includes(String(dep.excerpt))) {
              delDepStmt.run(ch.id, dep.source, dep.excerpt)
            }
          }
          for (const dep of parsed.uses) {
            if (text.includes(dep.quote) && validSourceIds.has(dep.source)) {
              insDepStmt.run(ch.id, dep.source, dep.quote)
            }
          }
          b.db.prepare('DELETE FROM scene_spans WHERE revision=?').run(revision)
          markers.forEach((s, i) =>
            insSpanStmt.run(
              ch.id,
              revision,
              s.id,
              resolved.starts[i],
              resolved.starts[i + 1] ?? text.length,
              s.pov,
              s.time,
              times[i],
            ),
          )
          b.db.prepare('DELETE FROM facts WHERE chapter=? AND revision=?').run(ch.id, revision)
          for (const f of verifiedFacts) {
            insFactStmt.run(f.id, ch.id, revision, f.day, f.status, JSON.stringify(f))
          }
          b.db
            .prepare(
              "UPDATE chapters SET archive='ready',endDay=?,scenes=CASE WHEN scenes='[]' THEN ? ELSE scenes END WHERE id=? AND revision=?",
            )
            .run(times.at(-1) ?? null, JSON.stringify(markers), ch.id, revision)
        })

        const mergeReport =
          args.autoMerge === false
            ? null
            : autoMergeChapterAssets(b, ch.id, revision, parsed.proposals, verifiedFacts, {
                autoAcceptInferredFacts: true,
                overwriteExisting: true,
              })
        b.touchChapter(ch.id)
        return {
          ok: true,
          chapterId: ch.id,
          revision,
          archive: 'ready',
          sceneCount: markers.length,
          factCount: verifiedFacts.length,
          proposalCount: parsed.proposals.length,
          mergeReport,
        }
      },
    },

    // ==================== 6. XuanDe Editorial Workflows & Chief Chat ====================
    {
      name: 'start_workflow',
      description:
        '触发 XuanDe 内置 AI 编辑部 DAG 工作流：立项蓝图（blueprint_generate）、批量章纲（blueprint_outlines）、单章初稿（draft_generate）、三路 AI 复审（review_annotations）、确认式改稿（revise_execute）、章节归档（archive_chapter）或归档反推小纲/分镜（archive_reverse_sync）。使用 manage_workflow(action="get", bookId, graphId) 追踪工作流。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          kind: {
            type: 'string',
            enum: [
              'blueprint_generate',
              'blueprint_outlines',
              'draft_generate',
              'review_annotations',
              'revise_execute',
              'archive_chapter',
              'archive_reverse_sync',
            ],
            description: '要启动的编辑部工作流类型',
          },
          chapterId: { type: 'string', description: '章节 UUID（单章类工作流必填或提供 chapterTitle）' },
          chapterTitle: { type: 'string', description: '章节标题' },
          params: {
            type: 'object',
            description:
              '工作流参数：draft_generate({mode,instruction,reuseExistingScenes,applyToDraft,styleReferences})，mode 默认 quick 整章起草，full 分场起草并审稿自修；revise_execute({mode,annotationIds,instruction,styleReferences})；blueprint_generate({masterOutline,targetVolumes,targetChapters,chapterTargetWords})；blueprint_outlines({volumeName,chapterIds,instruction,overwriteExisting})；archive_reverse_sync({target})。',
          },
        },
        required: ['bookId', 'kind'],
      },
      handler: async (args, ctx) => {
        const b = getBook(args)
        assertUnlocked(b)
        const p = (args.params && typeof args.params === 'object' ? args.params : {}) as Record<
          string,
          unknown
        >
        const kind = String(args.kind)
        if (kind === 'blueprint_generate') {
          assertNoExternalDeadlock(['chief'], ctx)
          const input = blueprintGenerateSchema.parse(p)
          return blueprint.startBlueprint(b, input)
        }
        if (kind === 'blueprint_outlines') {
          assertNoExternalDeadlock(['planner'], ctx)
          const input = batchOutlinesSchema.parse(p)
          return blueprint.startBatchOutlines(b, input)
        }
        const ch = resolveChapter(
          b,
          typeof args.chapterId === 'string' ? args.chapterId : undefined,
          typeof args.chapterTitle === 'string' ? args.chapterTitle : undefined,
        )
        b.touchChapter(ch.id)
        const parsedStyleRefs =
          p.styleReferences !== undefined
            ? styleReferenceListSchema.parse(p.styleReferences)
            : undefined
        if (kind === 'draft_generate') {
          assertNoExternalDeadlock(['planner', 'writer'], ctx)
          return orchestrator.startDraftPipeline(b, ch.id, {
            mode: z.enum(['quick', 'full']).optional().parse(p.mode),
            instruction: typeof p.instruction === 'string' ? p.instruction : undefined,
            reuseExistingScenes: typeof p.reuseExistingScenes === 'boolean' ? p.reuseExistingScenes : undefined,
            applyToDraft: typeof p.applyToDraft === 'boolean' ? p.applyToDraft : undefined,
            styleReferences: parsedStyleRefs,
          })
        }
        if (kind === 'review_annotations') {
          assertNoExternalDeadlock(['continuity', 'editor'], ctx)
          return orchestrator.startReviewAnnotations(b, ch.id)
        }
        if (kind === 'revise_execute') {
          assertNoExternalDeadlock(['writer'], ctx)
          return orchestrator.startRevision(b, ch.id, {
            mode: (p.mode as 'local' | 'chapter' | 'auto_plan') ?? 'auto_plan',
            annotationIds: Array.isArray(p.annotationIds) ? p.annotationIds.map(String) : undefined,
            instruction: typeof p.instruction === 'string' ? p.instruction : undefined,
            styleReferences: parsedStyleRefs,
          })
        }
        if (kind === 'archive_chapter') {
          assertNoExternalDeadlock(['archivist'], ctx)
          const jobId = jobs.start(b, ch.id, taskSchema.parse({ kind: 'archive' }))
          return { jobId, chapterId: ch.id }
        }
        if (kind === 'archive_reverse_sync') {
          assertNoExternalDeadlock(['planner'], ctx)
          const target = archiveReverseSyncTargetSchema.default('outline').parse(p.target)
          return orchestrator.startArchiveReverseSync(b, ch.id, target)
        }
        fail(400, '不支持的工作流类型：' + kind)
      },
    },
    {
      name: 'manage_workflow',
      description:
        '查询或控制工作流：列出最近工作流（list）、获取详情与节点输出（get）、取消（cancel）、重试（retry）、应用修订结果到工作稿（apply_revision）或放弃修订（discard_revision）。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          action: {
            type: 'string',
            enum: ['list', 'get', 'cancel', 'retry', 'apply_revision', 'discard_revision'],
            default: 'get',
          },
          graphId: { type: 'string', description: '工作流图 ID' },
          chapterId: { type: 'string', description: '可选章节筛选或修订目标章' },
          compact: { type: 'boolean', description: '是否返回紧凑摘要（默认 false）' },
        },
        required: ['bookId'],
      },
      handler: async (args) => {
        const b = getBook(args)
        const action = String(args.action || (args.graphId ? 'get' : 'list'))
        if (action === 'list') {
          return {
            workflows: scheduler.listGraphs(
              b,
              typeof args.chapterId === 'string' ? args.chapterId : undefined,
              30,
              args.compact !== false,
            ),
          }
        }
        const gid = uid.parse(args.graphId)
        if (action === 'get') {
          return scheduler.getGraph(b, gid, args.compact !== false)
        }
        if (action === 'cancel') {
          scheduler.getGraph(b, gid)
          return { ok: true, cancelled: scheduler.cancelGraph(gid) }
        }
        assertUnlocked(b)
        if (action === 'retry') {
          return orchestrator.retryWorkflow(b, gid)
        }
        if (action === 'apply_revision') {
          const g = scheduler.getGraph(b, gid, false)
          const chId = g.chapter || uid.parse(args.chapterId)
          const ch = b.chapter(chId)
          const draft = b.draft(ch)
          const revisedText = String(g.summary?.text ?? g.summary?.revisedText ?? '')
          if (!revisedText) fail(400, '该工作流没有可应用的修订正文')
          const appliedIds = Array.isArray(g.summary?.appliedAnnotationIds)
            ? g.summary.appliedAnnotationIds.map(String)
            : undefined
          return orchestrator.applyRevision(b, chId, {
            text: revisedText,
            base: draft.base,
            version: draft.version,
            appliedAnnotationIds: appliedIds,
            graphId: gid,
            mode: g.summary?.mode === 'local' ? 'local' : 'chapter',
          })
        }
        if (action === 'discard_revision') {
          const g = scheduler.getGraph(b, gid, true)
          const chId = g.chapter || uid.parse(args.chapterId)
          return orchestrator.discardRevision(b, chId, gid)
        }
        fail(400, '不支持的 action')
      },
    },
    {
      name: 'chat_with_chief',
      description: '与 XuanDe 内置「主编」进行对话（支持全书 book 或单章 chapter 作用域），主编可查书、改分镜、记决议或派发编辑部任务。',
      inputSchema: {
        type: 'object',
        properties: {
          bookId: { type: 'string', description: '作品 UUID' },
          message: { type: 'string', description: '发送给主编的指令或讨论内容' },
          scope: { type: 'string', enum: ['book', 'chapter'], default: 'book' },
          chapterId: { type: 'string', description: 'scope=chapter 时的章节 UUID' },
        },
        required: ['bookId', 'message'],
      },
      handler: async (args, ctx) => {
        const b = getBook(args)
        assertUnlocked(b)
        assertNoExternalDeadlock(['chief'], ctx)
        const scope = args.scope === 'chapter' ? 'chapter' : 'book'
        const scopeId = scope === 'chapter' ? uid.parse(args.chapterId) : ''
        return orchestrator.chatWithChief(
          b,
          { scope, scopeId, message: mcpChiefMessage.parse(args.message) },
          AbortSignal.any([ctx.signal, AbortSignal.timeout(180_000)]),
        )
      },
    },
    {
      name: 'get_runtime_status',
      description: '查看 XuanDe 当前模型绑定、外部 Agent 免配置接管模式、运行中的 Agent 任务监控、已连接的 MCP 会话、在线本地桥接节点与待接单外部模型任务。',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const cfg = settings.list()
        const gwById = new Map(cfg.gateways.map((g) => [g.id, g]))
        const modelById = new Map(cfg.models.map((m) => [m.id, m]))
        return {
          modelReady: cfg.modelReady,
          externalTakeover: cfg.externalTakeover,
          bindings: Object.fromEntries(
            roles.map((r) => {
              if (settings.isRoleUsingExternalTakeover(r)) {
                const ext = settings.profile(r)
                return [
                  r,
                  {
                    modelId: ext.id,
                    name: ext.name,
                    model: ext.model,
                    gateway: '隐藏内置外部路由',
                    requestFrom: ext.requestFrom ?? 'external',
                    url: ext.url,
                    hiddenExternal: true,
                  },
                ]
              }
              const mid = cfg.bindings[r]
              const m = mid ? modelById.get(mid) : undefined
              const g = m ? gwById.get(m.gateway) : undefined
              return [
                r,
                m
                  ? {
                      modelId: m.id,
                      name: m.name,
                      model: m.model,
                      gateway: g?.name ?? '',
                      requestFrom: g?.requestFrom ?? 'server',
                      url: g?.url ?? '',
                      hiddenExternal: false,
                    }
                  : null,
              ]
            }),
          ),
          agentSummary: agentRegistry.getSummary(),
          external: externalHub.getStatusSnapshot(),
        }
      },
    },
    {
      name: 'configure_external_takeover',
      description:
        '查看或切换 XuanDe 的「外部 Agent 免配置接管（隐藏内置模型）」策略。开启 fallback（兜底未配置角色）或 all（接管全部角色）后，无需在 XuanDe 中配置任何网关或模型，网页端触发的工作流会自动通过隐藏模型路由至本地 CLI 桥接 / MCP Sampling / MCP 接单队列。',
      inputSchema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: [...externalTakeoverModes],
            description: '接管模式：off 关闭 / fallback 兜底未配置角色 / all 接管全部角色（不传则仅查询当前配置）',
          },
          target: {
            type: 'string',
            description: '可选：路由目标标识（默认 default，匹配 bridge://<target> 或 model_task_wait(target)）',
          },
          roles: {
            type: 'array',
            items: { type: 'string', enum: [...roles] },
            description: '可选：按角色指定由隐藏外部模型接管的角色列表',
          },
        },
      },
      handler: async (args) => {
        const hasPatch = args.mode !== undefined || args.target !== undefined || args.roles !== undefined
        const externalTakeover = hasPatch
          ? settings.setExternalTakeover({
              mode: args.mode !== undefined ? z.enum(externalTakeoverModes).parse(args.mode) : undefined,
              target: typeof args.target === 'string' ? args.target : undefined,
              roles: Array.isArray(args.roles) ? z.array(z.enum(roles)).parse(args.roles) : undefined,
            })
          : settings.externalTakeover()
        return {
          externalTakeover,
          modelReady: settings.hasExecutableModel(),
        }
      },
    },

    // ==================== 7. Agent-as-a-Model Worker Tools ====================
    {
      name: 'model_tasks_list',
      description:
        '查看当前 XuanDe 派发给「MCP 外部 Agent 模型」且等待认领的推理任务列表。当你作为 XuanDe 的模型提供方接单时使用。',
      inputSchema: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: '可选：按网关目标标识筛选（如 default 或 claude-code，不传返回全部）',
          },
        },
      },
      handler: async (args) => ({
        tasks: externalHub.listPendingMcpTasks(
          typeof args.target === 'string' ? args.target : undefined,
        ),
      }),
    },
    {
      name: 'model_task_wait',
      description:
        '等待并认领下一条来自 XuanDe 的模型推理任务（支持长轮询，默认最长等待 20 秒，有任务立即返回）。返回完整 systemPrompt、prompt、messages、tools 等信息；生成完成后请调用 model_task_submit 提交结果。',
      inputSchema: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: '网关目标标识，匹配 mcp://<target>（默认 default；传 * 接收全部目标任务）',
          },
          taskId: { type: 'string', description: '可选：直接认领指定 taskId' },
          waitSec: { type: 'number', description: '无任务时最长阻塞等待秒数（0-50，默认 20）' },
        },
      },
      handler: async (args, ctx) => {
        const claimedBy = `${ctx.keyInfo.name} (${ctx.sessionId.slice(0, 8)})`
        if (typeof args.taskId === 'string' && args.taskId.trim()) {
          const claimed = externalHub.claimMcpTask(args.taskId.trim(), claimedBy, {
            keyId: ctx.keyInfo.id,
            sessionId: ctx.sessionId,
          })
          if (!claimed) return { hasTask: false, message: '未找到或无法认领该任务' }
          return { hasTask: true, task: claimed }
        }
        const waitMs = Math.max(0, Math.min(50, Number(args.waitSec ?? 20))) * 1000
        const task = await externalHub.waitForMcpTask({
          target: typeof args.target === 'string' ? args.target : 'default',
          claimedBy,
          keyId: ctx.keyInfo.id,
          sessionId: ctx.sessionId,
          waitMs,
          signal: ctx.signal,
        })
        if (!task) {
          return { hasTask: false, message: '暂无待处理的模型推理任务，可继续调用 model_task_wait 等待' }
        }
        return { hasTask: true, task }
      },
    },
    {
      name: 'model_task_progress',
      description: '在生成长文本期间，向 XuanDe 实时推送流式增量文本（delta）或进度状态，让网页端实时看到输出。',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '推理任务 ID' },
          delta: { type: 'string', description: '新增输出文本片段' },
          thinkingDelta: { type: 'string', description: '可选：思考过程增量文本' },
          status: { type: 'string', description: '可选：状态提示文本' },
        },
        required: ['taskId'],
      },
      handler: async (args, ctx) => {
        const ok = externalHub.reportMcpTaskProgress(
          String(args.taskId),
          {
            delta: typeof args.delta === 'string' ? args.delta : undefined,
            thinkingDelta: typeof args.thinkingDelta === 'string' ? args.thinkingDelta : undefined,
            status: typeof args.status === 'string' ? args.status : undefined,
          },
          { keyId: ctx.keyInfo.id, sessionId: ctx.sessionId },
        )
        return { ok }
      },
    },
    {
      name: 'model_task_submit',
      description:
        '提交外部 Agent 针对 model_task_wait 认领任务的最终结果给 XuanDe。可直接提交 text，或提交 toolCalls 驱动 XuanDe 执行内部角色工具后再进入下一轮，也可提交 error 报告失败。',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '推理任务 ID' },
          text: { type: 'string', description: '作者对话或连通性测试的回复。文件任务只能用 toolCalls 提交。' },
          toolCalls: {
            type: 'array',
            description: '可选：需要 XuanDe 执行的内部工具调用列表',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                arguments: { type: 'object' },
              },
              required: ['name'],
            },
          },
          error: { type: 'string', description: '可选：任务失败原因' },
        },
        required: ['taskId'],
      },
      handler: async (args, ctx) => {
        const toolCalls = Array.isArray(args.toolCalls)
          ? args.toolCalls.map((c: any) => ({
              name: String(c?.name ?? ''),
              arguments: (c?.arguments && typeof c.arguments === 'object' ? c.arguments : {}) as Record<
                string,
                unknown
              >,
            }))
          : undefined
        return externalHub.submitMcpTaskResult(
          String(args.taskId),
          {
            text: typeof args.text === 'string' ? args.text : undefined,
            toolCalls,
            error: typeof args.error === 'string' ? args.error : undefined,
          },
          { keyId: ctx.keyInfo.id, sessionId: ctx.sessionId },
        )
      },
    },
  ]
}

const MCP_INSTRUCTIONS = [
  'XuanDe 长篇小说创作工作台。用 list_books、get_book 定位作品与章节，按作者意图选择执行方式。',
  '调用内置 Agent 时，用 get_runtime_status 检查相关角色的模型绑定。用 chat_with_chief 与主编对话，或用 start_workflow 发起任务（如 review_annotations 复审），用 manage_workflow 跟踪进度。',
  '使用你自己的模型时，调用 get_role_brief 获取各角色材料并自行创建独立子 Agent，无需在 XuanDe 配置模型。执笔子 Agent 必须无历史，仅传入 writer 返回的 systemPrompt 和 payload。用 save_draft 写回工作稿，用 manage_annotations 写回审稿批注。作者确认定稿后用 finalize_chapter(skipArchive=true)，再由 archivist 子 Agent 提取归档内容，用 commit_archive 提交。',
  '以上两种方式都由你发起任务，无需更改 XuanDe 的执行设置。',
].join('\n')

const MCP_PROMPTS = [
  {
    name: 'xuande-editorial-orchestrator',
    description:
      '使用本地 Agent 自身的模型创建独立子 Agent，分工完成执笔、审稿与归档，无需在 XuanDe 中配置模型。',
    arguments: [
      { name: 'bookId', description: '可选：当前目标作品 ID', required: false },
      { name: 'chapterId', description: '可选：当前目标章节 ID', required: false },
    ],
  },
  {
    name: 'xuande-writing-assistant',
    description: '通过本地 Agent 调用 XuanDe 内置主编与编辑部，或使用自身模型创建子 Agent 完成写作任务。',
    arguments: [
      { name: 'bookId', description: '可选：当前目标作品 ID', required: false },
      { name: 'chapterId', description: '可选：当前目标章节 ID', required: false },
    ],
  },
  {
    name: 'xuande-model-worker',
    description: '将当前 Agent 切换为 XuanDe 的「外部模型接单节点」，持续接取并完成 XuanDe 网页端派发的写作、分镜、审稿或归档推理任务。',
    arguments: [
      { name: 'target', description: '匹配路由目标标识（默认 default）', required: false },
    ],
  },
] as const

export function installMcpServer(app: FastifyInstance, svc: McpAppServices, appVersion = APP_VERSION) {
  const tools = buildTools(svc)
  const toolMap = new Map(tools.map((t) => [t.name, t]))
  const authLimiter = new IpRateLimiter({
    windowMs: 60_000,
    max: 20,
    banMs: 60_000,
    maxEntries: 500,
  })

  const validateOrigin = (
    req: FastifyRequest,
    reply: FastifyReply,
  ): { ok: true; origin: string | null } | { ok: false } => {
    const rawOrigin = req.headers.origin
    if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) return { ok: true, origin: null }
    const clean = rawOrigin.trim()
    if (!isAllowedMcpOrigin(req, clean)) {
      reply.header('Cache-Control', 'no-store')
      reply.code(403).send({
        jsonrpc: '2.0',
        error: { code: -32003, message: 'Forbidden: origin not allowed' },
        id: null,
      })
      return { ok: false }
    }
    return { ok: true, origin: clean }
  }

  const setCorsHeaders = (reply: FastifyReply, allowedOrigin: string | null) => {
    reply.header('Cache-Control', 'no-store')
    if (allowedOrigin) {
      reply.header('Access-Control-Allow-Origin', allowedOrigin)
      reply.header('Vary', 'Origin')
    }
    reply.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    reply.header(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, X-XuanDe-Key',
    )
    reply.header('Access-Control-Expose-Headers', 'Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate')
  }

  const authenticate = (
    req: FastifyRequest,
    reply: FastifyReply,
  ): { id: string; name: string; prefix: string; oauthClientId?: string } | null => {
    const ip = req.ip || 'unknown'
    if (authLimiter.isBlocked(ip)) {
      reply.header('Retry-After', String(authLimiter.retryAfterSec(ip)))
      reply.code(429).send({
        jsonrpc: '2.0',
        error: { code: -32002, message: 'Too many failed authentication attempts, try again later' },
        id: null,
      })
      return null
    }
    const rawKey = extractMcpKey(req)
    const staticInfo = svc.settings.authenticateMcpKey(rawKey)
    const oauthInfo = staticInfo ? null : (svc.oauth?.authenticateToken(rawKey) ?? null)
    const keyInfo = staticInfo
      ? staticInfo
      : oauthInfo
        ? {
            id: oauthInfo.id,
            name: oauthInfo.name,
            prefix: oauthInfo.prefix,
            oauthClientId: oauthInfo.clientId,
          }
        : null
    if (!keyInfo) {
      if (rawKey !== '') authLimiter.record(ip)
      if (svc.oauth) {
        reply.header('WWW-Authenticate', svc.oauth.wwwAuthenticateHeader(req, { invalidToken: Boolean(rawKey) }))
      }
      reply.code(401).send({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: invalid or missing XuanDe MCP Key or OAuth token' },
        id: null,
      })
      return null
    }
    authLimiter.reset(ip)
    return keyInfo
  }

  const handleJsonRpcMessage = async (
    msg: Record<string, unknown>,
    keyInfo: { id: string; name: string; prefix: string; oauthClientId?: string },
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ response: Record<string, unknown> | null; newSessionId?: string }> => {
    const rpcId = msg.id
    const method = typeof msg.method === 'string' ? msg.method : ''

    // Client JSON-RPC response to a server-initiated request (e.g. sampling/createMessage)
    if (!method && rpcId !== undefined && ('result' in msg || 'error' in msg)) {
      svc.externalHub.handleMcpClientResponse(sessionId, msg as any)
      return { response: null }
    }

    const ok = (result: unknown) => ({
      response: rpcId === undefined ? null : { jsonrpc: '2.0', id: rpcId, result },
    })
    const err = (code: number, message: string, data?: unknown) => ({
      response:
        rpcId === undefined
          ? null
          : { jsonrpc: '2.0', id: rpcId, error: { code, message, ...(data !== undefined ? { data } : {}) } },
    })

    if (method === 'initialize') {
      const p = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, any>
      const requestedVersion = typeof p.protocolVersion === 'string' ? p.protocolVersion : MCP_PROTOCOL_VERSION
      const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : MCP_PROTOCOL_VERSION
      const nextSessionId = sessionId || id()
      svc.externalHub.registerMcpSession({
        sessionId: nextSessionId,
        keyId: keyInfo.id,
        oauthClientId: keyInfo.oauthClientId,
        keyName: keyInfo.name,
        clientName: typeof p.clientInfo?.name === 'string' ? p.clientInfo.name : 'MCP Client',
        clientVersion: typeof p.clientInfo?.version === 'string' ? p.clientInfo.version : '',
        supportsSampling: Boolean(p.capabilities?.sampling),
      })
      return {
        newSessionId: nextSessionId,
        response: {
          jsonrpc: '2.0',
          id: rpcId ?? null,
          result: {
            protocolVersion: negotiatedVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
              prompts: { listChanged: false },
              logging: {},
            },
            serverInfo: {
              name: 'xuande',
              version: appVersion,
            },
            instructions: MCP_INSTRUCTIONS,
          },
        },
      }
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method === 'notifications/roots/list_changed') {
      return { response: null }
    }

    if (method === 'ping') {
      return ok({})
    }

    if (method === 'logging/setLevel') {
      return ok({})
    }

    if (method === 'tools/list') {
      return ok({
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      })
    }

    if (method === 'tools/call') {
      const p = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, any>
      const toolName = String(p.name ?? '')
      const tool = toolMap.get(toolName)
      if (!tool) {
        return err(-32602, `未知工具：${toolName}`)
      }
      const toolArgs = (p.arguments && typeof p.arguments === 'object' ? p.arguments : {}) as Record<
        string,
        unknown
      >
      try {
        const result = await tool.handler(toolArgs, { keyInfo, sessionId, signal })
        return ok({
          content: [
            {
              type: 'text',
              text: typeof result === 'string' ? result : JSON.stringify(result),
            },
          ],
          structuredContent:
            result && typeof result === 'object' && !Array.isArray(result) ? result : undefined,
        })
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        return ok({
          isError: true,
          content: [{ type: 'text', text: message }],
        })
      }
    }

    if (method === 'resources/list') {
      return ok({
        resources: [
          {
            uri: 'xuande://books',
            name: 'XuanDe 书架作品列表',
            description: '当前书架所有作品及统计概览 JSON',
            mimeType: 'application/json',
          },
          {
            uri: 'xuande://status',
            name: 'XuanDe 运行与外部接入状态',
            description: '在线 MCP 会话、本地桥接节点、待处理外部模型任务与编辑部运行状态',
            mimeType: 'application/json',
          },
        ],
      })
    }

    if (method === 'resources/read') {
      const p = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, any>
      const uri = String(p.uri ?? '')
      if (uri === 'xuande://books') {
        return ok({
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify({ books: svc.library.list() }),
            },
          ],
        })
      }
      if (uri === 'xuande://status') {
        return ok({
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify({
                agentSummary: svc.agentRegistry.getSummary(),
                external: svc.externalHub.getStatusSnapshot(),
              }),
            },
          ],
        })
      }
      return err(-32002, `未找到资源：${uri}`)
    }

    if (method === 'prompts/list') {
      return ok({ prompts: MCP_PROMPTS })
    }

    if (method === 'prompts/get') {
      const p = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, any>
      const name = String(p.name ?? '')
      const promptArgs = (p.arguments && typeof p.arguments === 'object' ? p.arguments : {}) as Record<
        string,
        string
      >
      if (name === 'xuande-editorial-orchestrator') {
        const hint = [
          promptArgs.bookId ? `目标作品 ID：${promptArgs.bookId}` : '先调用 list_books 选择作品。',
          promptArgs.chapterId ? `目标章节 ID：${promptArgs.chapterId}` : '',
        ]
          .filter(Boolean)
          .join(' ')
        return ok({
          description: 'XuanDe 免配置多子 Agent 编辑部编排指南',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `你正在以「总控主编」身份直接接管 XuanDe 长篇小说创作工作台（无需在 XuanDe 中配置任何内置模型）。${hint}\n\n请严格遵循「主编总控 + 隔离子 Agent 分工」SOP：\n1. **主编与策划（你本人）**：调用 get_role_brief(role="planner", bookId, chapterId) 读取全书设定、隐藏词条、人物私密背景、导演分镜（含 secretNote）与生效决议；把作者意图编译为彻底脱敏的分场单 SceneSpec，并用 update_chapter(scenes=...) 保存；跨章约束用 manage_decisions 落账。\n2. **防剧透隔离执笔（独立子 Agent）**：逐场（或对无依赖平行场次并发）调用 get_role_brief(role="writer", bookId, chapterId, sceneId=...)，拿到经 XuanDe sanitizer 脱敏后的 systemPrompt 与 payload，**拉起全新的无历史子 Agent**，只把这两项交给子 Agent 写正文，严禁透传主会话历史或任何秘密；汇总各场正文后调用 save_draft 写入工作稿。\n3. **并行双路审稿（并行子 Agent）**：分别调用 get_role_brief(role="continuity") 与 get_role_brief(role="editor")，并行拉起两个子 Agent 审查连续性、AI 腔与视角越界，再由你用 manage_annotations(action="add") 写入批注轨道供作者审阅；作者拍板后用局部替换 save_draft(replaceQuote, replacement) 或整章重写子 Agent 落实修改。\n4. **定稿与归档（独立归档子 Agent）**：作者确认定稿后，调用 finalize_chapter(skipArchive=true) 落盘定稿，再调用 get_role_brief(role="archivist") 拉起归档子 Agent 抽取场景切片、原文引文正史与人物/词条增量，最后调用 commit_archive 一次性校验落库、自动合并资产并标记 archive=ready。`,
              },
            },
          ],
        })
      }
      if (name === 'xuande-writing-assistant') {
        const hint = [
          promptArgs.bookId ? `目标作品 ID：${promptArgs.bookId}` : '先调用 list_books 选择作品。',
          promptArgs.chapterId ? `目标章节 ID：${promptArgs.chapterId}` : '',
        ]
          .filter(Boolean)
          .join(' ')
        return ok({
          description: 'XuanDe 写作协作助手提示词',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `${MCP_INSTRUCTIONS}\n${hint}`,
              },
            },
          ],
        })
      }
      if (name === 'xuande-model-worker') {
        const target = promptArgs.target || 'default'
        return ok({
          description: 'XuanDe 外部模型接单节点引导',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `请作为 XuanDe 的外部模型提供方持续接单（target="${target}"）：\n1. 循环调用 model_task_wait(target="${target}", waitSec=25)；\n2. 领到任务后，若任务标记 isolatedSubagent=true（如 writer 执笔），请优先拉起全新无历史子 Agent 并仅传入 task.systemPrompt 与 task.prompt 执行，以严守防剧透隔离；否则直接按 systemPrompt 与 prompt 完成推理；\n3. 如果 tools 包含 read_task_file，通过 model_task_submit 的 toolCalls 先读任务文件，继续接单后用 write_task_file 写入结果；作者对话可用 text 提交，然后继续等待下一条任务，直到用户要求停止。`,
              },
            },
          ],
        })
      }
      return err(-32602, `未知 prompt：${name}`)
    }

    return err(-32601, `不支持的 MCP 方法：${method}`)
  }

  const checkSession = (
    sid: string,
    keyInfo: { id: string; oauthClientId?: string },
    reply: FastifyReply,
    allowResetOnInit = false,
  ): { ok: true; sessionId: string } | { ok: false } => {
    if (!isValidMcpSessionId(sid)) {
      reply.code(400).send({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Invalid Mcp-Session-Id format' },
        id: null,
      })
      return { ok: false }
    }
    const ownership = svc.externalHub.checkMcpSessionOwnership(
      sid,
      keyInfo.id,
      keyInfo.oauthClientId,
    )
    if (allowResetOnInit && ownership !== 'ok') return { ok: true, sessionId: '' }
    if (ownership === 'stale_same_client') {
      reply.code(404).send({
        jsonrpc: '2.0',
        error: { code: -32004, message: 'Session expired for this OAuth client; please re-initialize' },
        id: null,
      })
      return { ok: false }
    }
    if (ownership === 'forbidden') {
      reply.code(403).send({
        jsonrpc: '2.0',
        error: { code: -32003, message: 'Forbidden: session does not belong to this MCP Key' },
        id: null,
      })
      return { ok: false }
    }
    return { ok: true, sessionId: sid }
  }

  app.options('/mcp', async (req, reply) => {
    const originCheck = validateOrigin(req, reply)
    if (!originCheck.ok) return
    setCorsHeaders(reply, originCheck.origin)
    return reply.code(204).send()
  })

  app.post('/mcp', async (req, reply) => {
    const originCheck = validateOrigin(req, reply)
    if (!originCheck.ok) return
    setCorsHeaders(reply, originCheck.origin)
    const keyInfo = authenticate(req, reply)
    if (!keyInfo) return

    const body = req.body
    if (!body || typeof body !== 'object') {
      return reply.code(400).send({
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Invalid JSON-RPC payload' },
        id: null,
      })
    }

    const messages = Array.isArray(body) ? body : [body]
    if (messages.length > MAX_JSONRPC_BATCH) {
      return reply.code(400).send({
        jsonrpc: '2.0',
        error: { code: -32600, message: `JSON-RPC batch size exceeds limit (${MAX_JSONRPC_BATCH})` },
        id: null,
      })
    }

    const isSingleInit =
      !Array.isArray(body) &&
      Boolean(
        messages[0] &&
          typeof messages[0] === 'object' &&
          (messages[0] as Record<string, unknown>).method === 'initialize',
      )

    const rawSession = req.headers['mcp-session-id']
    let sessionId = typeof rawSession === 'string' && rawSession.trim() ? rawSession.trim() : ''
    if (sessionId) {
      const checked = checkSession(sessionId, keyInfo, reply, isSingleInit)
      if (!checked.ok) return
      sessionId = checked.sessionId
      if (sessionId) {
        svc.externalHub.registerMcpSession({
          sessionId,
          keyId: keyInfo.id,
          oauthClientId: keyInfo.oauthClientId,
          keyName: keyInfo.name,
        })
        svc.externalHub.touchMcpSession(sessionId)
      }
    }

    const ac = new AbortController()
    reply.raw.on('close', () => {
      if (!reply.raw.writableEnded) ac.abort()
    })

    const reqProtocolHeader = req.headers['mcp-protocol-version']
    let negotiatedProtocol =
      typeof reqProtocolHeader === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(reqProtocolHeader.trim())
        ? reqProtocolHeader.trim()
        : MCP_PROTOCOL_VERSION
    const responses: Record<string, unknown>[] = []
    for (const item of messages) {
      if (!item || typeof item !== 'object') continue
      const { response, newSessionId } = await handleJsonRpcMessage(
        item as Record<string, unknown>,
        keyInfo,
        sessionId,
        ac.signal,
      )
      if (newSessionId) sessionId = newSessionId
      const resultVersion = (response?.result as Record<string, unknown> | undefined)?.protocolVersion
      if (typeof resultVersion === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(resultVersion)) {
        negotiatedProtocol = resultVersion
      }
      if (response) responses.push(response)
    }

    if (sessionId) reply.header('Mcp-Session-Id', sessionId)
    reply.header('Mcp-Protocol-Version', negotiatedProtocol)

    if (responses.length === 0) {
      return reply.code(202).send()
    }
    return reply.type('application/json; charset=utf-8').send(Array.isArray(body) ? responses : responses[0])
  })

  app.get('/mcp', async (req, reply) => {
    const originCheck = validateOrigin(req, reply)
    if (!originCheck.ok) return
    setCorsHeaders(reply, originCheck.origin)
    const keyInfo = authenticate(req, reply)
    if (!keyInfo) return

    const q = (req.query as Record<string, string>) ?? {}
    const rawSession = req.headers['mcp-session-id']
    const sessionId =
      (typeof rawSession === 'string' && rawSession.trim()) || q.sessionId?.trim() || id()
    const checked = checkSession(sessionId, keyInfo, reply)
    if (!checked.ok) return

    svc.externalHub.registerMcpSession({
      sessionId,
      keyId: keyInfo.id,
      oauthClientId: keyInfo.oauthClientId,
      keyName: keyInfo.name,
    })

    const reqProtocolHeader = req.headers['mcp-protocol-version']
    const negotiatedProtocol =
      typeof reqProtocolHeader === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(reqProtocolHeader.trim())
        ? reqProtocolHeader.trim()
        : MCP_PROTOCOL_VERSION

    req.socket?.setTimeout?.(0)
    reply.hijack()
    const sseHeaders: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Mcp-Session-Id': sessionId,
      'Mcp-Protocol-Version': negotiatedProtocol,
      'Access-Control-Expose-Headers': 'Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate',
    }
    if (originCheck.origin) {
      sseHeaders['Access-Control-Allow-Origin'] = originCheck.origin
      sseHeaders['Vary'] = 'Origin'
    }
    reply.raw.writeHead(200, sseHeaders)
    try {
      reply.raw.write(': connected\n\n')
    } catch {
      svc.externalHub.detachMcpSse(sessionId)
      return
    }

    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      svc.externalHub.detachMcpSse(sessionId)
    }
    const sendSse = (payload: unknown) => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup()
        return false
      }
      try {
        reply.raw.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
        return true
      } catch {
        cleanup()
        return false
      }
    }
    const closeSse = () => {
      cleanup()
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end()
    }
    const heartbeat = setInterval(() => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup()
        return
      }
      try {
        reply.raw.write(': ping\n\n')
      } catch {
        cleanup()
      }
    }, 15_000)
    heartbeat.unref?.()

    svc.externalHub.attachMcpSse(sessionId, sendSse, closeSse, keyInfo.id)
    reply.raw.on('close', cleanup)
    reply.raw.on('error', cleanup)
    req.raw.on('aborted', cleanup)
  })

  app.delete('/mcp', async (req, reply) => {
    const originCheck = validateOrigin(req, reply)
    if (!originCheck.ok) return
    setCorsHeaders(reply, originCheck.origin)
    const keyInfo = authenticate(req, reply)
    if (!keyInfo) return
    const rawSession = req.headers['mcp-session-id']
    if (typeof rawSession === 'string' && rawSession.trim()) {
      const checked = checkSession(rawSession.trim(), keyInfo, reply)
      if (!checked.ok) return
      svc.externalHub.removeMcpSession(checked.sessionId, keyInfo.id)
    }
    return reply.code(204).send()
  })

  // Public (MCP Key authenticated) bridge script download so Docker users can fetch via curl
  app.get('/mcp/bridge.mjs', async (req, reply) => {
    const keyInfo = authenticate(req, reply)
    if (!keyInfo) return
    reply
      .header('Cache-Control', 'no-store')
      .header('Content-Disposition', 'attachment; filename="xuande-bridge.mjs"')
      .type('text/javascript; charset=utf-8')
      .send(BRIDGE_SCRIPT_SOURCE)
  })
}
