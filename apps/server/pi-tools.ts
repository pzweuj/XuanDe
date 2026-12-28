import type { AgentTool } from './runtime-pi.js'
import type { Book } from './storage.js'
import { stripEmpty } from './context.js'
import {
  findSuspectedDuplicateGroups,
  mergeCharacters,
  mergeLore,
} from './asset-merger.js'
import {
  buildAliasMap,
  characterRoles,
  characterStatuses,
  decisionCategories,
  decisionScopes,
  kinds,
  loreCategories,
  storyboardBeatSchema,
} from './story.js'

function textResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data) }],
    details: data,
  }
}

export function describeToolCall(toolName: string, args: unknown): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  switch (toolName) {
    case 'search_book':
      return `检索全书：${String(a.query ?? '')}`
    case 'get_character':
      return `查阅人物档案：${String(a.name ?? '')}`
    case 'get_lore':
      return `查阅词条百科：${String(a.title ?? '')}`
    case 'get_chapter_excerpt':
      return `查阅章节原文：${String(a.chapterTitle ?? a.chapter ?? '')}`
    case 'query_facts':
      return `核查历史正史：${[a.subject, a.kind].filter(Boolean).join(' · ') || '全部'}`
    case 'propose_character':
      return `提交人物提案：${String(a.name ?? '')}`
    case 'propose_lore':
      return `提交词条提案：${String(a.title ?? '')}`
    case 'read_inbox_file':
      return `读取沙箱文件：${String(a.path ?? '')}`
    case 'run_python':
      return '沙箱执行 Python 解析脚本'
    case 'upsert_decision':
      return `记录编辑部决议（${String(a.scope ?? 'book')}）：${String(a.content ?? '').slice(0, 30)}`
    case 'get_storyboards':
      return `查阅章节分镜：${String(a.chapterTitle ?? a.chapterId ?? '当前章')}`
    case 'sync_storyboard':
      return `同步章节分镜：${String(a.chapterTitle ?? a.chapterId ?? '当前章')}`
    case 'update_chapter_outline':
      return `更新章节小纲：${String(a.chapterTitle ?? a.chapterId ?? '当前章')}`
    case 'list_assets':
      return `盘点全书资产（${a.kind === 'character' ? '人物卡' : a.kind === 'lore' ? '词条百科' : '人物与词条'}）`
    case 'merge_characters':
      return `合并人物卡：保留 ${String(a.targetId ?? '')}`
    case 'merge_lore':
      return `合并词条百科：保留 ${String(a.targetId ?? '')}`
    case 'dispatch_planner':
      return '派发策划编译分场'
    case 'dispatch_review':
      return '派发连续性与文学复审'
    case 'dispatch_blueprint':
      return '派发策划批量生成/重排小纲'
    case 'dispatch_draft':
      return '派发单章初稿全闭环工作流'
    case 'dispatch_archive_sync':
      return `派发策划从归档结果反推${a.target === 'outline' ? '小纲' : a.target === 'storyboard' ? '分镜' : '小纲与分镜'}`
    case 'submit_scene_segments':
      return '提交章节场景切片'
    case 'submit_archive_bundle':
      return '提交单轮分场与正史归档结果'
    case 'submit_archive_extraction':
      return '提交分段正史与资产归档结果'
    default:
      return toolName
  }
}

export function buildResearchTools(
  book: Book,
  cid?: string,
  scope: 'all' | 'earlier' = 'all',
): AgentTool<any>[] {
  const currentPos = cid ? book.chapter(cid).position : 2147483647
  const earlierIds = new Set(book.chapters().filter((c) => c.position < currentPos).map((c) => c.id))

  const searchBookTool: AgentTool<any> = {
    name: 'search_book',
    label: '全书检索',
    description: '按关键词检索本书的正文、小纲、人物档案、词条百科与已确认正史，返回匹配摘要。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要检索的关键词（人名、地名、道具、关键语句等）' },
        limit: { type: 'number', description: '最多返回条数，默认 12，上限 25' },
      },
      required: ['query'],
    },
    execute: async (_id, params: { query: string; limit?: number }) => {
      const limit = Math.min(25, Math.max(1, Number(params.limit || 12)))
      const q = String(params.query ?? '').trim()
      const queries = new Set<string>([q])
      const cards = book.characters()
      const matchedCard = cards.find((c) => c.name === q || c.aliases.includes(q))
      if (matchedCard) {
        queries.add(matchedCard.name)
        for (const a of matchedCard.aliases.slice(0, 4)) queries.add(a)
      }
      const seen = new Set<string>()
      let hits = [] as ReturnType<typeof book.search>
      for (const term of queries) {
        if (!term) continue
        for (const h of book.search(term)) {
          const key = `${h.type}\0${h.id}\0${h.snippet}`
          if (seen.has(key)) continue
          seen.add(key)
          hits.push(h)
        }
      }
      if (scope === 'earlier') {
        hits = hits.filter(
          (h) =>
            h.type === 'character' ||
            h.type === 'lore' ||
            h.type === 'note' ||
            (h.chapterId ? earlierIds.has(h.chapterId) : false),
        )
      }
      return textResult({ total: hits.length, hits: hits.slice(0, limit) })
    },
  }

  const getCharacterTool: AgentTool<any> = {
    name: 'get_character',
    label: '查阅人物档案',
    description: '按人物姓名或别名获取完整人物卡设定以及该人物在前文中的全部已确认正史记录。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '人物姓名或别名' },
      },
      required: ['name'],
    },
    execute: async (_callId, params: { name: string }) => {
      const target = String(params.name ?? '').trim()
      const cards = book.characters()
      const card = cards.find((c) => c.name === target || c.aliases.includes(target))
      const canonical = buildAliasMap(cards)
      const norm = canonical.get(target) ?? target
      const facts = book
        .facts(cid)
        .filter((f) => f.status === 'accepted' && (canonical.get(f.subject) ?? f.subject) === norm)
        .map((f) => ({
          id: f.id,
          chapter: f.chapterTitle,
          kind: f.kind,
          key: f.key,
          value: f.value,
          action: f.action,
          day: f.day,
          evidence: f.evidence,
        }))
      if (!card && !facts.length) return textResult({ found: false, message: `未找到人物「${target}」` })
      return textResult({
        found: true,
        profile: card ? stripEmpty((({ id: _cid, version: _v, ...rest }) => rest)(card) as any) : null,
        canonHistory: facts.slice(-25),
      })
    },
  }

  const getLoreTool: AgentTool<any> = {
    name: 'get_lore',
    label: '查阅词条百科',
    description: '按词条名称或别名读取完整的世界观/地点/势力/道具/规则/伏笔词条内容。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '词条名称或别名' },
      },
      required: ['title'],
    },
    execute: async (_callId, params: { title: string }) => {
      const target = String(params.title ?? '').trim()
      const entry = book
        .lore()
        .find((l) => l.title === target || l.aliases.includes(target) || l.title.includes(target))
      if (!entry) return textResult({ found: false, message: `未找到词条「${target}」` })
      const { id: _lid, version: _v, ...rest } = entry
      return textResult({ found: true, entry: stripEmpty(rest as any) })
    },
  }

  const getChapterExcerptTool: AgentTool<any> = {
    name: 'get_chapter_excerpt',
    label: '查阅章节原文',
    description: '读取指定前章的定稿正文片段（每次最多 3000 字），用于核对原文细节或接续前文。',
    parameters: {
      type: 'object',
      properties: {
        chapterTitle: { type: 'string', description: '章节标题（支持模糊匹配）' },
        offset: { type: 'number', description: '起始字符偏移，默认 0；传负数表示从章末倒数截取' },
        length: { type: 'number', description: '读取字数，默认 2000，上限 3000' },
      },
      required: ['chapterTitle'],
    },
    execute: async (_id, params: { chapterTitle: string; offset?: number; length?: number }) => {
      const q = String(params.chapterTitle ?? '').trim()
      const chapters = book
        .chapters()
        .filter((c) => (scope === 'earlier' ? c.position < currentPos : true))
      const ch = chapters.find((c) => c.title === q) ?? chapters.find((c) => c.title.includes(q))
      if (!ch) return textResult({ found: false, message: `未找到章节「${q}」` })
      const full = ch.revision ? book.revision(ch.revision) : book.draft(ch).text
      const len = Math.min(3000, Math.max(100, Number(params.length || 2000)))
      const rawOffset = Number(params.offset ?? 0)
      const start = rawOffset < 0 ? Math.max(0, full.length + rawOffset) : Math.min(full.length, rawOffset)
      return textResult({
        found: true,
        chapter: ch.title,
        volume: ch.volume,
        totalLength: full.length,
        start,
        excerpt: full.slice(start, start + len),
      })
    },
  }

  const queryFactsTool: AgentTool<any> = {
    name: 'query_facts',
    label: '查询历史正史',
    description: '按主体（人物名或“读者”）与状态类型筛选前文已确认正史，可用于查证物品归属、伤病、秘密或伏笔。',
    parameters: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: '可选：人物姓名、别名或“读者”' },
        kind: { type: 'string', enum: [...kinds], description: '可选：正史状态类型' },
      },
    },
    execute: async (_id, params: { subject?: string; kind?: string }) => {
      const canonical = buildAliasMap(book.characters())
      const wantSubject = params.subject?.trim()
        ? (canonical.get(params.subject.trim()) ?? params.subject.trim())
        : ''
      const rows = book
        .facts(cid)
        .filter((f) => {
          if (f.status !== 'accepted') return false
          if (wantSubject && (canonical.get(f.subject) ?? f.subject) !== wantSubject) return false
          if (params.kind && f.kind !== params.kind) return false
          return true
        })
        .slice(-25)
        .map((f) => ({
          id: f.id,
          chapter: f.chapterTitle,
          kind: f.kind,
          subject: f.subject,
          key: f.key,
          value: f.value,
          action: f.action,
          audience: f.audience,
          day: f.day,
          evidence: f.evidence,
        }))
      return textResult({ count: rows.length, facts: rows })
    },
  }

  return [searchBookTool, getCharacterTool, getLoreTool, getChapterExcerptTool, queryFactsTool]
}

export function buildProposalTools(
  book: Book,
  cid: string,
  createdIds: string[],
): AgentTool<any>[] {
  const proposeCharacterTool: AgentTool<any> = {
    name: 'propose_character',
    label: '提交人物提案',
    description:
      '向作者的「资产提案箱」提交一条新建或补充更新人物卡的草案（不会直接修改正式人物库，须作者点击采纳）。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '人物主名' },
        aliases: { type: 'array', items: { type: 'string' }, description: '别名或称谓列表' },
        role: { type: 'string', enum: [...characterRoles], description: '角色定位' },
        faction: { type: 'string', description: '所属阵营或势力' },
        status: { type: 'string', enum: [...characterStatuses], description: '当前状态' },
        identity: { type: 'string', description: '身份职业' },
        appearance: { type: 'string', description: '外貌特征' },
        personality: { type: 'string', description: '性格与说话方式' },
        motivation: { type: 'string', description: '目标与动机' },
        relationships: { type: 'string', description: '人物关系' },
        background: { type: 'string', description: '背景与秘密' },
        customFields: {
          type: 'array',
          description: '可选：新增或更新人物卡自定义条目（按 label 匹配覆盖）',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: '自定义条目名称（更新已有条目时精确沿用原名）' },
              value: { type: 'string', description: '条目最新内容' },
              visibility: { type: 'string', enum: ['public', 'secret'], description: '公开或仅幕后（更新已有条目时省略则保持原可见性）' },
            },
            required: ['label', 'value'],
          },
        },
        reason: { type: 'string', description: '提议建档或更新的简短理由' },
        evidence: { type: 'string', description: '正文依据或讨论出处' },
      },
      required: ['name', 'reason'],
    },
    execute: async (_id, params: Record<string, unknown>) => {
      const { reason, evidence, ...data } = params
      const saved = book.addProposal({
        kind: 'character',
        chapter: cid,
        reason: String(reason ?? 'AI 提议建档'),
        evidence: String(evidence ?? ''),
        data,
      })
      if (!createdIds.includes(saved.id)) createdIds.push(saved.id)
      return textResult({
        ok: true,
        proposalId: saved.id,
        mode: saved.mode,
        message: `已提交人物提案「${String(data.name)}」（${saved.mode === 'update' ? '补充更新' : '新建'}）至提案箱`,
      })
    },
  }

  const proposeLoreTool: AgentTool<any> = {
    name: 'propose_lore',
    label: '提交词条提案',
    description:
      '向作者的「资产提案箱」提交一条新建或补充更新词条百科的草案（地点、势力、道具、规则、术语或伏笔）。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '词条名称' },
        category: { type: 'string', enum: [...loreCategories], description: '词条分类' },
        aliases: { type: 'array', items: { type: 'string' }, description: '别名或检索触发词' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签' },
        summary: { type: 'string', description: '一句话摘要' },
        content: { type: 'string', description: '详细设定内容' },
        relatedCharacters: { type: 'array', items: { type: 'string' }, description: '关联人物主名' },
        visibility: { type: 'string', enum: ['public', 'secret'], description: '公开常识或隐藏真相' },
        reason: { type: 'string', description: '提议建档或更新的简短理由' },
        evidence: { type: 'string', description: '正文依据或讨论出处' },
      },
      required: ['title', 'category', 'reason'],
    },
    execute: async (_id, params: Record<string, unknown>) => {
      const { reason, evidence, ...data } = params
      const saved = book.addProposal({
        kind: 'lore',
        chapter: cid,
        reason: String(reason ?? 'AI 提议建档'),
        evidence: String(evidence ?? ''),
        data,
      })
      if (!createdIds.includes(saved.id)) createdIds.push(saved.id)
      return textResult({
        ok: true,
        proposalId: saved.id,
        mode: saved.mode,
        message: `已提交词条提案「${String(data.title)}」（${saved.mode === 'update' ? '补充更新' : '新建'}）至提案箱`,
      })
    },
  }

  return [proposeCharacterTool, proposeLoreTool]
}

export interface ChiefDispatchCallbacks {
  onAction: (action: Record<string, unknown>) => void
  dispatchDraft?: (cid: string) => Promise<{ graphId: string }>
  dispatchArchiveSync?: (
    cid: string,
    target: 'outline' | 'storyboard' | 'both',
  ) => Promise<{ graphId: string }>
  dispatchReview?: (cid: string) => Promise<{ graphId: string; annotationCount?: number }>
  dispatchBlueprintOutlines?: (opts: {
    volumeName?: string
    chapterIds?: string[]
    instruction?: string
    overwriteExisting?: boolean
  }) => Promise<{ graphId: string }>
}

export function buildChiefTools(
  book: Book,
  currentCid: string | undefined,
  callbacks: ChiefDispatchCallbacks,
): AgentTool<any>[] {
  const resolveChapter = (chapterId?: string, chapterTitle?: string) => {
    if (chapterId) {
      const hit = book.chapters().find((c) => c.id === chapterId)
      if (hit) return hit
    }
    if (chapterTitle) {
      const q = chapterTitle.trim()
      const hit =
        book.chapters().find((c) => c.title === q) ??
        book.chapters().find((c) => c.title.includes(q))
      if (hit) return hit
    }
    if (currentCid) return book.chapter(currentCid)
    return book.chapters()[0]
  }

  const upsertDecisionTool: AgentTool<any> = {
    name: 'upsert_decision',
    label: '写入编辑部决议',
    description:
      '将作者拍板的长期文风、剧情锁定、人物规则或创作约束沉淀到「编辑部决议账本」，后续相关章节自动生效。',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: [...decisionScopes], description: '作用域：book / volume / chapter' },
        scopeId: {
          type: 'string',
          description: 'book 留空；volume 填卷名；chapter 填章节 ID（留空默认当前章）',
        },
        category: {
          type: 'string',
          enum: [...decisionCategories],
          description: '类型：tone | plot_lock | constraint | character_rule',
        },
        content: { type: 'string', description: '清晰具体的决议内容' },
        supersedeId: { type: 'string', description: '可选：被本条替代的旧决议 ID' },
      },
      required: ['scope', 'category', 'content'],
    },
    execute: async (_id, params: Record<string, unknown>) => {
      const scope = (params.scope as 'book' | 'volume' | 'chapter') || 'book'
      let scopeId = String(params.scopeId ?? '').trim()
      if (scope === 'chapter' && !scopeId && currentCid) scopeId = currentCid
      if (scope === 'volume' && !scopeId && currentCid) scopeId = book.chapter(currentCid).volume
      if (params.supersedeId && typeof params.supersedeId === 'string') {
        try {
          book.updateDecision(params.supersedeId, { status: 'superseded' })
        } catch {
          // ignore if old id does not exist
        }
      }
      const saved = book.upsertDecision({
        scope,
        scopeId,
        category: (params.category as any) || 'constraint',
        content: String(params.content ?? '').trim(),
      })
      callbacks.onAction({
        type: 'decision',
        decisionId: saved.id,
        scope: saved.scope,
        category: saved.category,
        content: saved.content,
      })
      return textResult({ ok: true, decision: saved })
    },
  }

  const getStoryboardsTool: AgentTool<any> = {
    name: 'get_storyboards',
    label: '查阅章节分镜',
    description: '读取指定章节的小纲、作者核心想法（chapterIntent）与细节分镜卡片列表。',
    parameters: {
      type: 'object',
      properties: {
        chapterId: { type: 'string', description: '可选：章节 UUID' },
        chapterTitle: { type: 'string', description: '可选：章节标题（支持模糊匹配）' },
      },
    },
    execute: async (_id, params: { chapterId?: string; chapterTitle?: string }) => {
      const ch = resolveChapter(params.chapterId, params.chapterTitle)
      if (!ch) return textResult({ found: false, message: '未找到指定章节' })
      return textResult({
        found: true,
        chapterId: ch.id,
        title: ch.title,
        volume: ch.volume,
        outline: book.chapterOutline(ch.id),
        storyboard: book.storyboard(ch.id),
      })
    },
  }

  const syncStoryboardTool: AgentTool<any> = {
    name: 'sync_storyboard',
    label: '更新章节分镜',
    description:
      '根据作者指示新增或更新指定章节的「本章核心想法」与「细节分镜卡片」。可选择追加（append=true）或完整替换。',
    parameters: {
      type: 'object',
      properties: {
        chapterId: { type: 'string', description: '可选：章节 UUID' },
        chapterTitle: { type: 'string', description: '可选：章节标题' },
        chapterIntent: { type: 'string', description: '可选：更新后的本章核心想法' },
        append: { type: 'boolean', description: 'true 表示追加分镜卡片到现有列表末尾；false 表示替换列表' },
        storyboards: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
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
    },
    execute: async (_id, params: Record<string, unknown>) => {
      const ch = resolveChapter(
        params.chapterId as string | undefined,
        params.chapterTitle as string | undefined,
      )
      if (!ch) return textResult({ ok: false, message: '未找到目标章节' })
      const current = book.storyboard(ch.id)
      const incoming = Array.isArray(params.storyboards)
        ? params.storyboards.map((item) => storyboardBeatSchema.parse(item))
        : []
      const nextBeats = params.append
        ? [...current.storyboards, ...incoming]
        : incoming.length
          ? incoming
          : current.storyboards
      const saved = book.saveStoryboard(ch.id, {
        chapterIntent:
          typeof params.chapterIntent === 'string' && params.chapterIntent.trim()
            ? params.chapterIntent.trim()
            : current.chapterIntent,
        storyboards: nextBeats,
      })
      callbacks.onAction({
        type: 'storyboard_updated',
        chapterId: ch.id,
        chapterTitle: ch.title,
        beatCount: saved.storyboards.length,
      })
      return textResult({ ok: true, chapter: ch.title, storyboard: saved })
    },
  }

  const updateOutlineTool: AgentTool<any> = {
    name: 'update_chapter_outline',
    label: '更新章节小纲',
    description: '按作者明确要求修改指定章节的小纲文本。',
    parameters: {
      type: 'object',
      properties: {
        chapterId: { type: 'string', description: '可选：章节 UUID' },
        chapterTitle: { type: 'string', description: '可选：章节标题' },
        outline: { type: 'string', description: '更新后的完整章节小纲' },
      },
      required: ['outline'],
    },
    execute: async (_id, params: { chapterId?: string; chapterTitle?: string; outline: string }) => {
      const ch = resolveChapter(params.chapterId, params.chapterTitle)
      if (!ch) return textResult({ ok: false, message: '未找到目标章节' })
      book.saveOutlineUnchecked(ch.id, String(params.outline ?? '').trim())
      callbacks.onAction({
        type: 'outline_updated',
        chapterId: ch.id,
        chapterTitle: ch.title,
      })
      return textResult({ ok: true, chapterId: ch.id, title: ch.title })
    },
  }

  const listAssetsTool: AgentTool<any> = {
    name: 'list_assets',
    label: '盘点全书资产',
    description:
      '批量列出全书人物卡和/或词条百科（含 ID、主名、别名、标签、摘要、正史引用数及初步疑似重复分组提示）。如需深度比对某几张疑似重复卡片的全部字段，可传入 ids 与 includeDetails=true 一次拉取详情。',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['all', 'character', 'lore'],
          description: '筛选资产类型：all（默认）| character | lore',
        },
        includeDetails: {
          type: 'boolean',
          description: '是否返回全部正文设定字段（如外貌、性格、背景、词条详情）。默认 false 返回紧凑总览；配合 ids 使用可一次深度查看若干卡片。',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：只返回指定 ID（或主名/词条名）的资产，适合深度比对疑似重复项',
        },
      },
    },
    execute: async (
      _id,
      params: { kind?: 'all' | 'character' | 'lore'; includeDetails?: boolean; ids?: string[] },
    ) => {
      const kind = params?.kind ?? 'all'
      const includeDetails = Boolean(params?.includeDetails)
      const idFilter = Array.isArray(params?.ids)
        ? new Set(params.ids.map((x) => String(x ?? '').trim()).filter(Boolean))
        : null

      const out: Record<string, unknown> = {}

      if (kind === 'all' || kind === 'character') {
        const allChars = book.characters()
        const allFacts = book.facts().filter((f) => f.status !== 'rejected')
        const factCountByName = new Map<string, number>()
        for (const f of allFacts) {
          const s = f.subject.trim()
          if (s) factCountByName.set(s, (factCountByName.get(s) ?? 0) + 1)
        }
        const filtered = idFilter
          ? allChars.filter((c) => idFilter.has(c.id) || idFilter.has(c.name.trim()))
          : allChars
        out.characterTotal = allChars.length
        out.characters = filtered.map((c) => {
          const names = new Set([c.name.trim(), ...c.aliases.map((a) => a.trim())])
          let factCount = 0
          for (const n of names) factCount += factCountByName.get(n) ?? 0
          if (includeDetails) {
            const { version: _v, _meta: _m, ...rest } = c
            return { ...stripEmpty(rest as any), id: c.id, factCount }
          }
          const detailChars =
            c.identity.length +
            c.appearance.length +
            c.personality.length +
            c.motivation.length +
            c.relationships.length +
            c.background.length +
            c.customFields.reduce((acc, f) => acc + f.label.length + f.value.length, 0)
          return stripEmpty({
            id: c.id,
            name: c.name,
            aliases: c.aliases,
            role: c.role,
            status: c.status,
            faction: c.faction,
            tags: c.tags,
            identity: c.identity.slice(0, 120),
            detailChars,
            customFieldCount: c.customFields.length,
            factCount,
          })
        })
        if (!idFilter) {
          out.suspectedDuplicateCharacters = findSuspectedDuplicateGroups(
            allChars.map((c) => ({ id: c.id, primaryName: c.name, aliases: c.aliases })),
          )
        }
      }

      if (kind === 'all' || kind === 'lore') {
        const allLore = book.lore()
        const filtered = idFilter
          ? allLore.filter((l) => idFilter.has(l.id) || idFilter.has(l.title.trim()))
          : allLore
        out.loreTotal = allLore.length
        out.lore = filtered.map((l) => {
          if (includeDetails) {
            const { version: _v, _meta: _m, ...rest } = l
            return { ...stripEmpty(rest as any), id: l.id }
          }
          return stripEmpty({
            id: l.id,
            title: l.title,
            category: l.category,
            visibility: l.visibility,
            aliases: l.aliases,
            tags: l.tags,
            relatedCharacters: l.relatedCharacters,
            summary: l.summary.slice(0, 140),
            contentChars: l.content.length,
          })
        })
        if (!idFilter) {
          out.suspectedDuplicateLore = findSuspectedDuplicateGroups(
            allLore.map((l) => ({ id: l.id, primaryName: l.title, aliases: l.aliases })),
          )
        }
      }

      return textResult(out)
    },
  }

  const mergeCharactersTool: AgentTool<any> = {
    name: 'merge_characters',
    label: '合并重复人物卡',
    description:
      '将一张或多张重复的人物卡深度合并到指定主卡，并删除被合并的冗余卡片。旧名称会自动收编到主卡别名列表，默认同步规范正史（facts）主体与其他词条的关联人物名，且写入可一键撤销的审计日志。须在深度评估并获得作者同意后调用。',
    parameters: {
      type: 'object',
      properties: {
        targetId: { type: 'string', description: '要保留的主人物卡 ID（或精确主名）' },
        sourceIds: {
          type: 'array',
          items: { type: 'string' },
          description: '要合并进主卡并删除的重复人物卡 ID（或精确主名）列表，至少 1 项',
        },
        mergedProfile: {
          type: 'object',
          description: '可选：主编深度融合后的完整字段（仅填写需要更新/融合的字段；未填字段会自动无损合并）',
          properties: {
            name: { type: 'string', description: '最终保留的主名' },
            aliases: { type: 'array', items: { type: 'string' }, description: '额外补充的别名' },
            role: { type: 'string', enum: [...characterRoles] },
            faction: { type: 'string' },
            status: { type: 'string', enum: [...characterStatuses] },
            tags: { type: 'array', items: { type: 'string' } },
            identity: { type: 'string' },
            appearance: { type: 'string' },
            personality: { type: 'string' },
            motivation: { type: 'string' },
            relationships: { type: 'string' },
            background: { type: 'string', description: '私密背景与幕后秘密（严守隔离）' },
            customFields: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  value: { type: 'string' },
                  visibility: { type: 'string', enum: ['public', 'secret'] },
                },
                required: ['label'],
              },
            },
          },
        },
        syncReferences: {
          type: 'boolean',
          description: '是否同步把历史正史（facts）中的旧 subject 与词条中的 relatedCharacters 统一改成主名，默认 true',
        },
        reason: { type: 'string', description: '合并理由与融合摘要' },
      },
      required: ['targetId', 'sourceIds'],
    },
    execute: async (_id, params: Record<string, unknown>) => {
      try {
        const res = mergeCharacters(book, {
          targetId: String(params.targetId ?? ''),
          sourceIds: Array.isArray(params.sourceIds) ? params.sourceIds.map(String) : [],
          mergedProfile:
            params.mergedProfile && typeof params.mergedProfile === 'object'
              ? (params.mergedProfile as Record<string, unknown>)
              : undefined,
          syncReferences: params.syncReferences !== false,
          reason: typeof params.reason === 'string' ? params.reason : undefined,
        })
        callbacks.onAction({
          type: 'characters_merged',
          targetId: res.targetId,
          finalName: res.finalName,
          absorbedNames: res.absorbedNames,
          syncedFactCount: res.syncedFactCount,
          syncedLoreCount: res.syncedLoreCount,
          auditLogId: res.auditLogId,
        })
        return textResult({ ok: true, ...res })
      } catch (err) {
        return textResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },
  }

  const mergeLoreTool: AgentTool<any> = {
    name: 'merge_lore',
    label: '合并重复词条',
    description:
      '将一条或多条重复的词条百科深度合并到指定主词条，并删除被合并的冗余词条。旧词条名会自动收编为别名/触发词，默认保留最高信息保护级别（secret），并写入可一键撤销的审计日志。须在深度评估并获得作者同意后调用。',
    parameters: {
      type: 'object',
      properties: {
        targetId: { type: 'string', description: '要保留的主词条 ID（或精确词条名）' },
        sourceIds: {
          type: 'array',
          items: { type: 'string' },
          description: '要合并进主词条并删除的重复词条 ID（或精确词条名）列表，至少 1 项',
        },
        mergedEntry: {
          type: 'object',
          description: '可选：主编深度融合后的完整词条字段（未填字段会自动无损合并）',
          properties: {
            title: { type: 'string', description: '最终保留的主词条名' },
            category: { type: 'string', enum: [...loreCategories] },
            aliases: { type: 'array', items: { type: 'string' } },
            tags: { type: 'array', items: { type: 'string' } },
            summary: { type: 'string' },
            content: { type: 'string' },
            relatedCharacters: { type: 'array', items: { type: 'string' } },
            visibility: { type: 'string', enum: ['public', 'secret'] },
          },
        },
        reason: { type: 'string', description: '合并理由与融合摘要' },
      },
      required: ['targetId', 'sourceIds'],
    },
    execute: async (_id, params: Record<string, unknown>) => {
      try {
        const res = mergeLore(book, {
          targetId: String(params.targetId ?? ''),
          sourceIds: Array.isArray(params.sourceIds) ? params.sourceIds.map(String) : [],
          mergedEntry:
            params.mergedEntry && typeof params.mergedEntry === 'object'
              ? (params.mergedEntry as Record<string, unknown>)
              : undefined,
          reason: typeof params.reason === 'string' ? params.reason : undefined,
        })
        callbacks.onAction({
          type: 'lore_merged',
          targetId: res.targetId,
          finalTitle: res.finalTitle,
          absorbedTitles: res.absorbedTitles,
          auditLogId: res.auditLogId,
        })
        return textResult({ ok: true, ...res })
      } catch (err) {
        return textResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },
  }

  const tools: AgentTool<any>[] = [
    upsertDecisionTool,
    getStoryboardsTool,
    syncStoryboardTool,
    updateOutlineTool,
    listAssetsTool,
    mergeCharactersTool,
    mergeLoreTool,
  ]

  if (callbacks.dispatchReview) {
    tools.push({
      name: 'dispatch_review',
      label: '派发 AI 复审',
      description: '对指定章节正文派发连续性审稿与文学审稿，并将结果挂载为正文批注。',
      parameters: {
        type: 'object',
        properties: {
          chapterId: { type: 'string' },
          chapterTitle: { type: 'string' },
        },
      },
      execute: async (_id, params: { chapterId?: string; chapterTitle?: string }) => {
        try {
          const ch = resolveChapter(params.chapterId, params.chapterTitle)
          if (!ch) return textResult({ ok: false, message: '未找到目标章节' })
          const res = await callbacks.dispatchReview!(ch.id)
          callbacks.onAction({
            type: 'dispatch_review',
            chapterId: ch.id,
            chapterTitle: ch.title,
            graphId: res.graphId,
          })
          return textResult({ ok: true, chapter: ch.title, ...res })
        } catch (err) {
          return textResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      },
    })
  }

  if (callbacks.dispatchBlueprintOutlines) {
    tools.push({
      name: 'dispatch_blueprint',
      label: '派发批量小纲重排',
      description: '派发策划按卷或指定章节批量生成/重排小纲（不覆盖已有正文的章节）。',
      parameters: {
        type: 'object',
        properties: {
          volumeName: { type: 'string', description: '可选：指定卷名' },
          instruction: { type: 'string', description: '调整说明' },
          overwriteExisting: { type: 'boolean', description: '是否允许覆写尚未动笔的旧小纲' },
        },
      },
      execute: async (_id, params: Record<string, unknown>) => {
        try {
          const res = await callbacks.dispatchBlueprintOutlines!({
            volumeName: params.volumeName as string | undefined,
            instruction: params.instruction as string | undefined,
            overwriteExisting: Boolean(params.overwriteExisting),
          })
          callbacks.onAction({
            type: 'dispatch_blueprint',
            graphId: res.graphId,
          })
          return textResult({ ok: true, ...res })
        } catch (err) {
          return textResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      },
    })
  }

  if (callbacks.dispatchDraft) {
    tools.push({
      name: 'dispatch_draft',
      label: '派发初稿生成工作流',
      description:
        '仅在作者明确要求开始起草或生成初稿时调用。策划脱敏分场后由执笔一次写完整章，不自动审稿或自修。绝不可擅自起草。',
      parameters: {
        type: 'object',
        properties: {
          chapterId: { type: 'string' },
          chapterTitle: { type: 'string' },
        },
      },
      execute: async (_id, params: { chapterId?: string; chapterTitle?: string }) => {
        try {
          const ch = resolveChapter(params.chapterId, params.chapterTitle)
          if (!ch) return textResult({ ok: false, message: '未找到目标章节' })
          const res = await callbacks.dispatchDraft!(ch.id)
          callbacks.onAction({
            type: 'dispatch_draft',
            chapterId: ch.id,
            chapterTitle: ch.title,
            graphId: res.graphId,
          })
          return textResult({ ok: true, chapter: ch.title, ...res })
        } catch (err) {
          return textResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      },
    })
  }

  if (callbacks.dispatchArchiveSync) {
    tools.push({
      name: 'dispatch_archive_sync',
      label: '从归档反推小纲/分镜',
      description:
        '仅对已归档章节（archive="ready"）有效：派发策划（planner）依据该章已归档定稿正文、场景切片与正史变化，重新概括章节小纲和/或自动拆分导演分镜。',
      parameters: {
        type: 'object',
        properties: {
          chapterId: { type: 'string', description: '可选：章节 UUID' },
          chapterTitle: { type: 'string', description: '可选：章节标题' },
          target: {
            type: 'string',
            enum: ['outline', 'storyboard', 'both'],
            description: '同步范围：outline（仅重括小纲）| storyboard（仅拆分分镜）| both（同时更新小纲与分镜）',
          },
        },
        required: ['target'],
      },
      execute: async (
        _id,
        params: { chapterId?: string; chapterTitle?: string; target?: 'outline' | 'storyboard' | 'both' },
      ) => {
        const ch = resolveChapter(params.chapterId, params.chapterTitle)
        if (!ch) return textResult({ ok: false, message: '未找到目标章节' })
        const target =
          params.target === 'outline' || params.target === 'storyboard' || params.target === 'both'
            ? params.target
            : 'both'
        try {
          const res = await callbacks.dispatchArchiveSync!(ch.id, target)
          callbacks.onAction({
            type: 'dispatch_archive_sync',
            chapterId: ch.id,
            chapterTitle: ch.title,
            target,
            graphId: res.graphId,
          })
          return textResult({ ok: true, chapter: ch.title, target, ...res })
        } catch (err) {
          return textResult({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      },
    })
  }

  return tools
}

const archiveFactToolSchema = {
  type: 'object',
  properties: {
    scene: { type: 'string', description: '场景 UUID（单轮归档填 s1/s2…）' },
    kind: { type: 'string', enum: [...kinds], description: '状态或事件类型' },
    subject: { type: 'string', description: '人物主名或“读者”' },
    key: { type: 'string', description: '简短稳定的状态键名（不超过20字）' },
    value: { type: 'string', description: '简洁概括的当前状态或事件结果' },
    evidence: { type: 'string', description: '正文中的简短逐字引文（10~80字）' },
    topics: { type: 'array', items: { type: 'string' }, description: '相关动作/目标关键词' },
    certainty: { type: 'string', enum: ['explicit', 'inferred', 'uncertain'] },
    audience: { type: 'string', enum: ['visible', 'private'] },
    action: { type: 'string', enum: ['set', 'end'] },
    windowDays: { type: ['number', 'null'] },
  },
  required: ['scene', 'kind', 'subject', 'key', 'value', 'evidence'],
}

const archiveUseToolSchema = {
  type: 'object',
  properties: {
    source: { type: 'string', description: '前文状态 ID' },
    quote: { type: 'string', description: '本章依赖该状态的逐字原句' },
  },
  required: ['source', 'quote'],
}

const archiveProposalToolSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['character', 'lore'] },
    mode: { type: 'string', enum: ['create', 'update'] },
    reason: { type: 'string' },
    evidence: { type: 'string' },
    data: {
      type: 'object',
      description:
        '人物含 name 及变更字段（如 identity/faction/status/appearance/personality/motivation/relationships/background，以及 customFields:[{label,value,visibility?}] 用于更新作者自定义条目）；词条含 title 及变更字段',
    },
  },
  required: ['kind', 'reason', 'data'],
}

const archiveSegmentToolSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '可选：单轮归档场景 ID（s1, s2…）' },
    start: { type: 'string', description: '该场开头逐字引文（直接复制前 10~25 字）' },
    time: { type: 'string', description: '故事时间（日期、相对时间或“未知”）' },
    pov: { type: 'string', description: '视角人物主名' },
  },
  required: ['start', 'time', 'pov'],
}

export function buildArchiveSegmentTool(
  onSubmit: (raw: unknown) => { count: number },
): AgentTool<any> {
  return {
    name: 'submit_scene_segments',
    label: '提交场景切片',
    description:
      '直接提交本章的场景切分结果。仅在明确时间跳转、地点切换或视角切换处切分，提交成功后任务立即结束，无需再输出文本。',
    parameters: {
      type: 'object',
      properties: {
        segments: {
          type: 'array',
          items: archiveSegmentToolSchema,
          description: '按正文顺序排列的场景列表，第一项从正文首句开始',
        },
      },
      required: ['segments'],
    },
    execute: async (_id, params: Record<string, unknown>) => {
      try {
        const res = onSubmit(params?.segments ?? params)
        return textResult({ ok: true, segments: res.count })
      } catch (err) {
        return textResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },
  }
}

export function buildArchiveBundleTool(
  onSubmit: (raw: unknown) => { segments: number; facts: number },
): AgentTool<any> {
  return {
    name: 'submit_archive_bundle',
    label: '提交单轮归档结果',
    description:
      '一次性提交本章的场景切片（segments）、显著正史变化（facts）、前文引用（uses）与可选资产新建/覆盖更新（proposals）。提交成功后任务立即结束，无需再输出文本。',
    parameters: {
      type: 'object',
      properties: {
        segments: { type: 'array', items: archiveSegmentToolSchema },
        facts: { type: 'array', items: archiveFactToolSchema },
        uses: { type: 'array', items: archiveUseToolSchema },
        proposals: { type: 'array', items: archiveProposalToolSchema },
      },
      required: ['segments', 'facts'],
    },
    execute: async (_id, params: Record<string, unknown>) => {
      try {
        const res = onSubmit(params)
        return textResult({ ok: true, segments: res.segments, facts: res.facts })
      } catch (err) {
        return textResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },
  }
}

export function buildArchiveExtractionTool(
  onSubmit: (raw: unknown) => { facts: number; proposals: number },
): AgentTool<any> {
  return {
    name: 'submit_archive_extraction',
    label: '提交分段归档结果',
    description:
      '直接提交当前片段提取的显著正史变化（facts）、前文依赖（uses）与可选资产新建/覆盖更新（proposals）。提交成功后任务立即结束，无需再输出文本。',
    parameters: {
      type: 'object',
      properties: {
        facts: { type: 'array', items: archiveFactToolSchema },
        uses: { type: 'array', items: archiveUseToolSchema },
        proposals: { type: 'array', items: archiveProposalToolSchema },
      },
      required: ['facts'],
    },
    execute: async (_id, params: Record<string, unknown>) => {
      try {
        const res = onSubmit(params)
        return textResult({ ok: true, facts: res.facts, proposals: res.proposals })
      } catch (err) {
        return textResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },
  }
}
