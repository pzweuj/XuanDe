import { z } from 'zod'
import { id, label, uid } from './util.js'

export const characterRoles = ['protagonist', 'major', 'supporting', 'antagonist', 'other'] as const
export const characterStatuses = ['active', 'inactive', 'deceased', 'unknown'] as const

export const assetMetaSchema = z
  .object({
    manualFields: z.array(z.string().max(64)).max(40).default([]),
    autoCreatedChapter: z.string().max(64).optional(),
    lastAutoUpdatedChapter: z.string().max(64).optional(),
    lastAutoUpdatedAt: z.number().int().optional(),
  })
  .optional()
export type AssetMeta = NonNullable<z.infer<typeof assetMetaSchema>>

export const characterCustomFieldSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .default(() => 'cf_' + id().slice(0, 8)),
  label: z.string().trim().min(1).max(80),
  value: z.string().max(12000).default(''),
  visibility: z.enum(['public', 'secret']).default('public'),
})
export type CharacterCustomField = z.infer<typeof characterCustomFieldSchema>
export type CharacterCustomFieldPatch = Omit<CharacterCustomField, 'visibility'> & {
  visibility?: 'public' | 'secret'
}

export const characterSchema = z.object({
  name: label,
  aliases: z.array(label).max(20).default([]),
  role: z.enum(characterRoles).default('supporting'),
  faction: z.string().max(240).default(''),
  status: z.enum(characterStatuses).default('active'),
  tags: z.array(label).max(20).default([]),
  identity: z.string().max(1000).default(''),
  appearance: z.string().max(12000).default(''),
  personality: z.string().max(12000).default(''),
  motivation: z.string().max(12000).default(''),
  relationships: z.string().max(12000).default(''),
  background: z.string().max(20000).default(''),
  customFields: z.array(characterCustomFieldSchema).max(40).default([]),
  _meta: assetMetaSchema,
})
export type CharacterProfile = z.infer<typeof characterSchema>

export const loreCategories = [
  'location',
  'faction',
  'item',
  'rule',
  'term',
  'plot',
  'other',
] as const
export const loreSchema = z.object({
  title: label,
  category: z.enum(loreCategories).default('other'),
  aliases: z.array(label).max(20).default([]),
  tags: z.array(label).max(20).default([]),
  summary: z.string().max(1000).default(''),
  content: z.string().max(30000).default(''),
  relatedCharacters: z.array(label).max(30).default([]),
  visibility: z.enum(['public', 'secret']).default('public'),
  _meta: assetMetaSchema,
})
export type LoreProfile = z.infer<typeof loreSchema>

export const STYLE_FOCUS_PRESETS = [
  { key: 'prose', label: '文笔语感', prompt: '参照其行文语感、句式长短与节奏韵律' },
  { key: 'dialogue', label: '对白拉扯', prompt: '参照其对白交锋、潜台词、停顿与留白' },
  { key: 'action', label: '动作节奏', prompt: '参照其动作调度、短句推进与紧张感控制' },
  { key: 'atmosphere', label: '环境氛围', prompt: '参照其感官白描、环境渲染与情绪渗透' },
  { key: 'psychology', label: '心理克制', prompt: '参照其克制的心理表达，以动作细节代替直白心理说明' },
  { key: 'pacing', label: '叙事推进', prompt: '参照其场景切入、信息释放节奏与收束力度' },
] as const

export type StyleFocusPresetKey = (typeof STYLE_FOCUS_PRESETS)[number]['key']

export const styleReferencesModeSchema = z.enum(['inherit', 'custom', 'none'])
export type StyleReferencesMode = z.infer<typeof styleReferencesModeSchema>

export const styleReferenceSchema = z.object({
  bookId: uid,
  chapterId: uid,
  bookTitle: z.string().max(240).optional().default(''),
  chapterTitle: z.string().max(240).optional().default(''),
  focusTags: z.array(z.string().trim().min(1).max(40)).max(6).default([]),
  customFocus: z.string().trim().max(300).default(''),
  excerptStart: z.number().int().nonnegative().optional(),
  excerptEnd: z.number().int().positive().optional(),
})
export type StyleReference = z.infer<typeof styleReferenceSchema>

export const styleReferenceListSchema = z.array(styleReferenceSchema).max(5)

export const storyboardBeatSchema = z.object({
  id: z.string().trim().min(1).max(64).default(() => 'beat_' + id().slice(0, 8)),
  title: z.string().trim().min(1).max(240),
  detail: z.string().max(8000).default(''),
  priority: z.enum(['must_hit', 'optional']).default('must_hit'),
  povHint: z.string().max(120).optional().default(''),
  secretNote: z.string().max(4000).optional().default(''),
})
export type StoryboardBeat = z.infer<typeof storyboardBeatSchema>

export const chapterStoryboardSchema = z.object({
  chapterIntent: z.string().max(12000).default(''),
  storyboards: z.array(storyboardBeatSchema).max(60).default([]),
  styleReferencesMode: styleReferencesModeSchema.default('inherit'),
  styleReferences: styleReferenceListSchema.default([]),
  updatedAt: z.number().int().default(() => Date.now()),
})
export type ChapterStoryboard = z.infer<typeof chapterStoryboardSchema>

export const decisionScopes = ['book', 'volume', 'chapter'] as const
export const decisionCategories = ['tone', 'plot_lock', 'constraint', 'character_rule'] as const
export const decisionStatuses = ['active', 'superseded'] as const

export const editorialDecisionInputSchema = z.object({
  id: uid.optional(),
  scope: z.enum(decisionScopes).default('book'),
  scopeId: z.string().max(120).default(''),
  category: z.enum(decisionCategories).default('constraint'),
  content: z.string().trim().min(1).max(2000),
  status: z.enum(decisionStatuses).default('active'),
  sourceRun: z.string().max(120).optional().default(''),
})
export interface EditorialDecision {
  id: string
  scope: (typeof decisionScopes)[number]
  scopeId: string
  category: (typeof decisionCategories)[number]
  content: string
  status: (typeof decisionStatuses)[number]
  sourceRun: string
  created: number
  updated: number
}

export const annotationSources = ['author', 'continuity', 'editor', 'storyboard'] as const
export const annotationStatuses = ['open', 'accepted', 'dismissed', 'resolved'] as const
export type AnnotationSource = (typeof annotationSources)[number]
export type AnnotationStatus = (typeof annotationStatuses)[number]

export interface AnnotationRecord {
  id: string
  chapter: string
  draftHash: string
  source: AnnotationSource
  quote: string
  startOffset: number
  endOffset: number
  severity: 'critical' | 'major' | 'minor'
  type: string
  issue: string
  evidence: string
  suggestion: string
  authorNote: string
  status: AnnotationStatus
  runId: string
  created: number
  updated: number
  stale?: boolean
}

export interface ChiefMessageRecord {
  id: string
  scope: 'book' | 'chapter'
  scopeId: string
  role: 'author' | 'chief'
  content: string
  workflowId: string
  actions: Record<string, unknown>[]
  created: number
}

export interface AssetAuditLogRecord {
  id: string
  chapter: string
  chapterTitle?: string
  revision: string
  assetKind: 'character' | 'lore' | 'fact'
  assetId: string
  action: 'create' | 'update' | 'merge'
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  reverted: boolean
  revertResult?: { outcome: 'full' | 'partial' | 'preserved'; restored: string[]; preserved: string[] }
  created: number
}

function normalizeStringList(val: unknown, maxItems: number): string[] {
  const rawList = Array.isArray(val)
    ? val.map((x) => String(x ?? '').trim())
    : typeof val === 'string'
      ? val.split(/[,，、;/；\n]+/).map((s) => s.trim())
      : []
  return [...new Set(rawList.map((s) => s.slice(0, 240)).filter(Boolean))].slice(0, maxItems)
}

function normalizeText(val: unknown, maxLen: number): string {
  if (val === null || val === undefined) return ''
  return String(val).trim().slice(0, maxLen)
}

export function normalizeLoreCategory(val: unknown): (typeof loreCategories)[number] {
  const s = String(val ?? '')
    .trim()
    .toLowerCase()
  if (!s) return 'other'
  if ((loreCategories as readonly string[]).includes(s)) return s as (typeof loreCategories)[number]
  if (
    /^(place|area|region|city|world|geography|scene|setting|venue|building|site|realm|map)$/.test(s) ||
    /地点|地理|场景|区域|城池|建筑|场所|地名|地域|世界/.test(s)
  )
    return 'location'
  if (
    /^(org|organization|group|clan|sect|guild|family|house|force|empire|kingdom|gang|agency|department|office|team|guild)$/.test(
      s,
    ) ||
    /势力|组织|门派|阵营|家族|帮派|机构|朝廷|部门|官署|团体|派系/.test(s)
  )
    return 'faction'
  if (
    /^(object|artifact|weapon|tool|relic|prop|equipment|treasure|document|letter|token|key|medicine|drug|gear)$/.test(
      s,
    ) ||
    /道具|物品|器物|法宝|武器|兵器|信物|物件|证物|文书|宝物|装备/.test(s)
  )
    return 'item'
  if (
    /^(law|system|magic|power|ability|technique|skill|ritual|custom|policy|protocol|mechanism|worldrule)$/.test(
      s,
    ) ||
    /规则|法则|制度|体系|功法|招式|能力|律法|习俗|规矩|机制|禁制|术法/.test(s)
  )
    return 'rule'
  if (
    /^(concept|terminology|title|rank|jargon|lore|history|culture|name|glossary|definition)$/.test(s) ||
    /术语|概念|称谓|官职|名词|典故|背景|常识|历史|设定|词条/.test(s)
  )
    return 'term'
  if (
    /^(event|foreshadowing|clue|secret|mystery|arc|timeline|incident|conspiracy|mission|quest|story)$/.test(
      s,
    ) ||
    /伏笔|事件|线索|剧情|阴谋|秘密|悬念|案件|往事|谜团/.test(s)
  )
    return 'plot'
  return 'other'
}

export function normalizeLoreVisibility(val: unknown): 'public' | 'secret' {
  const s = String(val ?? '')
    .trim()
    .toLowerCase()
  if (s === 'secret' || s === 'private' || s === 'hidden' || /隐藏|私密|机密|绝密|秘密/.test(s))
    return 'secret'
  return 'public'
}

export function normalizeCharacterRole(val: unknown): (typeof characterRoles)[number] {
  const s = String(val ?? '')
    .trim()
    .toLowerCase()
  if (!s) return 'supporting'
  if ((characterRoles as readonly string[]).includes(s)) return s as (typeof characterRoles)[number]
  if (/^(main|lead|hero|heroine)$/.test(s) || /主角|主人公|男主|女主/.test(s)) return 'protagonist'
  if (/^(key|important|core)$/.test(s) || /重要|核心|主要/.test(s)) return 'major'
  if (/^(villain|enemy|boss|rival)$/.test(s) || /反派|敌对|对手/.test(s)) return 'antagonist'
  if (/^(other|misc)$/.test(s) || /其他|其它/.test(s)) return 'other'
  return 'supporting'
}

export function normalizeCharacterStatus(val: unknown): (typeof characterStatuses)[number] {
  const s = String(val ?? '')
    .trim()
    .toLowerCase()
  if (!s) return 'active'
  if ((characterStatuses as readonly string[]).includes(s))
    return s as (typeof characterStatuses)[number]
  if (/^(dead|killed|died)$/.test(s) || /已故|死亡|去世|阵亡/.test(s)) return 'deceased'
  if (/^(missing|away|retired|offline|absent)$/.test(s) || /暂离|失踪|退场|隐退|离队/.test(s))
    return 'inactive'
  if (/^(unknown|unclear)$/.test(s) || /不明|未知/.test(s)) return 'unknown'
  return 'active'
}

export function normalizeCharacterCustomFieldPatches(
  val: unknown,
  requireValue = false,
): CharacterCustomFieldPatch[] {
  const out: CharacterCustomFieldPatch[] = []
  const seen = new Map<string, number>()
  const pushItem = (rawLabel: unknown, rawValue: unknown, rawVisibility?: unknown, rawId?: unknown) => {
    const lbl = normalizeText(rawLabel, 80)
    if (!lbl) return
    const valStr = normalizeText(rawValue, 12000)
    if (requireValue && !valStr) return
    const hasExplicitVis =
      rawVisibility !== undefined && rawVisibility !== null && String(rawVisibility).trim() !== ''
    const vis = hasExplicitVis ? normalizeLoreVisibility(rawVisibility) : undefined
    const itemId = normalizeText(rawId, 64) || 'cf_' + id().slice(0, 8)
    const key = lbl.toLowerCase()
    const existingIdx = seen.get(key)
    if (existingIdx !== undefined) {
      out[existingIdx] = {
        ...out[existingIdx],
        label: lbl,
        value: valStr,
        ...(vis !== undefined ? { visibility: vis } : {}),
      }
    } else if (out.length < 40) {
      seen.set(key, out.length)
      out.push({
        id: itemId,
        label: lbl,
        value: valStr,
        ...(vis !== undefined ? { visibility: vis } : {}),
      })
    }
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      pushItem(obj.label ?? obj.name ?? obj.key ?? obj.title, obj.value ?? obj.content ?? obj.text, obj.visibility, obj.id)
    }
  } else if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const obj = v as Record<string, unknown>
        pushItem(obj.label ?? k, obj.value ?? obj.content ?? '', obj.visibility, obj.id)
      } else {
        pushItem(k, v)
      }
    }
  }
  return out
}

export function normalizeCharacterCustomFields(val: unknown): CharacterCustomField[] {
  return normalizeCharacterCustomFieldPatches(val, false).map((item) => ({
    ...item,
    visibility: item.visibility ?? 'public',
  }))
}

export function mergeCharacterCustomFields(
  existing: CharacterCustomField[] = [],
  incoming: CharacterCustomFieldPatch[] = [],
  overwriteExisting = true,
): CharacterCustomField[] {
  const result = existing.map((f) => ({ ...f }))
  const indexByLabel = new Map<string, number>()
  result.forEach((f, idx) => indexByLabel.set(f.label.trim().toLowerCase(), idx))
  for (const item of incoming) {
    const lbl = item.label.trim()
    const val = item.value.trim()
    if (!lbl) continue
    const key = lbl.toLowerCase()
    const idx = indexByLabel.get(key)
    if (idx !== undefined) {
      const cur = result[idx]
      if (!val) continue
      if (overwriteExisting || !cur.value.trim()) {
        result[idx] = {
          ...cur,
          label: lbl,
          value: val,
          // Only overwrite visibility when explicitly provided; never silently downgrade secret -> public
          visibility: overwriteExisting && item.visibility !== undefined ? item.visibility : cur.visibility,
        }
      }
    } else if (result.length < 40) {
      indexByLabel.set(key, result.length)
      result.push({
        id: item.id || 'cf_' + id().slice(0, 8),
        label: lbl,
        value: val,
        visibility: item.visibility ?? 'public',
      })
    }
  }
  return result
}

export function normalizeProposalData(
  kind: 'character' | 'lore',
  raw: Record<string, unknown>,
  isPartialUpdate = false,
): Record<string, unknown> {
  if (kind === 'character') {
    const out: Record<string, unknown> = {}
    const name = normalizeText(raw.name ?? raw.title, 240)
    if (name) out.name = name
    if (raw.aliases !== undefined) out.aliases = normalizeStringList(raw.aliases, 20)
    if (raw.role !== undefined || !isPartialUpdate) {
      if (raw.role !== undefined && String(raw.role ?? '').trim()) {
        out.role = normalizeCharacterRole(raw.role)
      } else if (!isPartialUpdate) {
        out.role = 'supporting'
      }
    }
    if (raw.status !== undefined || !isPartialUpdate) {
      if (raw.status !== undefined && String(raw.status ?? '').trim()) {
        out.status = normalizeCharacterStatus(raw.status)
      } else if (!isPartialUpdate) {
        out.status = 'active'
      }
    }
    if (raw.faction !== undefined) out.faction = normalizeText(raw.faction, 240)
    if (raw.tags !== undefined) out.tags = normalizeStringList(raw.tags, 20)
    if (raw.identity !== undefined) out.identity = normalizeText(raw.identity, 1000)
    if (raw.appearance !== undefined) out.appearance = normalizeText(raw.appearance, 12000)
    if (raw.personality !== undefined) out.personality = normalizeText(raw.personality, 12000)
    if (raw.motivation !== undefined) out.motivation = normalizeText(raw.motivation, 12000)
    if (raw.relationships !== undefined) out.relationships = normalizeText(raw.relationships, 12000)
    if (raw.background !== undefined) out.background = normalizeText(raw.background, 20000)
    if (raw.customFields !== undefined) {
      out.customFields = isPartialUpdate
        ? normalizeCharacterCustomFieldPatches(raw.customFields, true)
        : normalizeCharacterCustomFields(raw.customFields)
    }
    return out
  }

  const out: Record<string, unknown> = {}
  const title = normalizeText(raw.title ?? raw.name, 240)
  if (title) out.title = title
  if (raw.category !== undefined || !isPartialUpdate) {
    if (raw.category !== undefined && String(raw.category ?? '').trim()) {
      out.category = normalizeLoreCategory(raw.category)
    } else if (!isPartialUpdate) {
      out.category = 'other'
    }
  }
  if (raw.aliases !== undefined) out.aliases = normalizeStringList(raw.aliases, 20)
  if (raw.tags !== undefined) out.tags = normalizeStringList(raw.tags, 20)
  if (raw.summary !== undefined) out.summary = normalizeText(raw.summary, 1000)
  if (raw.content !== undefined) out.content = normalizeText(raw.content, 30000)
  if (raw.relatedCharacters !== undefined)
    out.relatedCharacters = normalizeStringList(raw.relatedCharacters, 30)
  if (raw.visibility !== undefined || !isPartialUpdate) {
    if (raw.visibility !== undefined && String(raw.visibility ?? '').trim()) {
      out.visibility = normalizeLoreVisibility(raw.visibility)
    } else if (!isPartialUpdate) {
      out.visibility = 'public'
    }
  }
  return out
}

export const proposalItemSchema = z.object({
  kind: z.enum(['character', 'lore']),
  mode: z.enum(['create', 'update']).default('create'),
  reason: z.string().trim().min(1).max(600),
  evidence: z.string().trim().max(400).default(''),
  data: z.record(z.string(), z.unknown()),
})
export type ProposalItem = z.infer<typeof proposalItemSchema>
export interface AssetProposal {
  id: string
  kind: 'character' | 'lore'
  mode: 'create' | 'update'
  targetId: string
  chapter: string
  chapterTitle?: string
  reason: string
  evidence: string
  status: 'pending' | 'accepted' | 'dismissed'
  data: Record<string, unknown>
  created: number
}

export const sceneSchema = z.object({
  id: uid.default(id),
  pov: label,
  time: z.string().max(120),
  goal: label,
  characters: z.array(label).max(30).default([]),
  topics: z.array(label).max(30).default([]),
  visible: z.array(z.string().max(800)).max(30).default([]),
  callbacks: z.array(z.string().max(128)).max(20).optional(),
  targetWords: z.number().int().min(100).max(20000).nullable().optional(),
  tone: z.string().max(240).optional(),
  beatIds: z.array(z.string().max(64)).max(30).optional(),
  dependsOn: z.array(z.string().max(64)).max(20).optional(),
})
export type Scene = z.infer<typeof sceneSchema>
export const scenesSchema = z.array(sceneSchema).max(40)
export const kinds = [
  'temporary',
  'condition',
  'possession',
  'knowledge',
  'disclosure',
  'event',
  'open_action',
] as const
export const factSchema = z.object({
  scene: uid,
  kind: z.enum(kinds),
  subject: label,
  key: label,
  value: z.string().trim().min(1).max(600),
  evidence: z.string().trim().min(1).max(600),
  topics: z.array(label).max(20).default([]),
  certainty: z.enum(['explicit', 'uncertain', 'inferred']).default('explicit'),
  audience: z.enum(['visible', 'private']).default('visible'),
  action: z.enum(['set', 'end']).default('set'),
  windowDays: z.number().int().positive().max(365).nullable().default(null),
})
export const manualFactSchema = z.object({
  chapter: uid,
  kind: z.enum(kinds),
  subject: label,
  key: label,
  value: z.string().trim().min(1).max(600),
  evidence: z.string().trim().max(600).default('作者手动登记'),
  topics: z.array(label).max(20).default([]),
  certainty: z.enum(['explicit', 'uncertain', 'inferred']).default('explicit'),
  audience: z.enum(['visible', 'private']).default('visible'),
  action: z.enum(['set', 'end']).default('set'),
  windowDays: z.number().int().positive().max(365).nullable().default(null),
  day: z.number().nullable().optional(),
})
export const factUpdateSchema = z.object({
  status: z.enum(['accepted', 'rejected', 'pending']).optional(),
  kind: z.enum(kinds).optional(),
  subject: label.optional(),
  key: label.optional(),
  value: z.string().trim().min(1).max(600).optional(),
  evidence: z.string().trim().min(1).max(600).optional(),
  topics: z.array(label).max(20).optional(),
  audience: z.enum(['visible', 'private']).optional(),
  action: z.enum(['set', 'end']).optional(),
  windowDays: z.number().int().positive().max(365).nullable().optional(),
})
export type Fact = z.infer<typeof factSchema>

function clampText(val: unknown, maxLen: number): string {
  if (val === null || val === undefined) return ''
  const s = String(val).trim()
  if (s.length <= maxLen) return s
  return s.slice(0, maxLen).trim()
}

function clampEvidence(val: unknown, maxLen = 400): string {
  if (val === null || val === undefined) return ''
  const s = String(val).trim()
  if (s.length <= maxLen) return s
  // Cut at a natural sentence/clause boundary inside maxLen so the prefix remains verbatim in source text.
  const head = s.slice(0, maxLen)
  const lastPunct = Math.max(
    head.lastIndexOf('。'),
    head.lastIndexOf('！'),
    head.lastIndexOf('？'),
    head.lastIndexOf('；'),
    head.lastIndexOf('\n'),
  )
  if (lastPunct >= 24) return head.slice(0, lastPunct + 1).trim()
  return head.trim()
}

function normalizeFactKind(val: unknown): (typeof kinds)[number] | null {
  const s = String(val ?? '').trim().toLowerCase()
  if ((kinds as readonly string[]).includes(s)) return s as (typeof kinds)[number]
  if (s === 'temp' || s === 'short_term' || /短期/.test(s)) return 'temporary'
  if (s === 'state' || s === 'status' || /状态|伤病/.test(s)) return 'condition'
  if (s === 'item' || s === 'prop' || /物品|道具|持有/.test(s)) return 'possession'
  if (s === 'secret' || s === 'info' || /认知|情报|知晓/.test(s)) return 'knowledge'
  if (s === 'reveal' || /披露|揭晓/.test(s)) return 'disclosure'
  if (s === 'action' || s === 'pending_action' || /未完|悬念/.test(s)) return 'open_action'
  if (/事件/.test(s)) return 'event'
  return null
}

function normalizeArchiveFactObject(raw: unknown, allowSceneAlias: boolean): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const kind = normalizeFactKind(r.kind)
  if (!kind) return null
  const subject = clampText(r.subject, 120)
  const key = clampText(r.key, 120)
  const value = clampText(r.value, 600)
  const evidence = clampEvidence(r.evidence, 600)
  if (!subject || !key || !value || !evidence) return null
  const sceneRaw = clampText(r.scene, 64)
  const scene = allowSceneAlias ? sceneRaw || 's1' : sceneRaw
  if (!scene) return null
  const topics = normalizeStringList(r.topics, 20).map((t) => t.slice(0, 80))
  const certRaw = String(r.certainty ?? 'explicit').trim().toLowerCase()
  const certainty =
    certRaw === 'uncertain' || certRaw === 'inferred' || certRaw === 'explicit'
      ? certRaw
      : 'explicit'
  const audRaw = String(r.audience ?? 'visible').trim().toLowerCase()
  const audience = audRaw === 'private' ? 'private' : 'visible'
  const actRaw = String(r.action ?? 'set').trim().toLowerCase()
  const action = actRaw === 'end' ? 'end' : 'set'
  let windowDays: number | null = null
  if (r.windowDays !== null && r.windowDays !== undefined && r.windowDays !== '') {
    const n = Math.round(Number(r.windowDays))
    if (Number.isFinite(n) && n >= 1) windowDays = Math.min(365, n)
  }
  return {
    scene,
    kind,
    subject,
    key,
    value,
    evidence,
    topics,
    certainty,
    audience,
    action,
    windowDays,
  }
}

const tolerantSegmentItemSchema = z.preprocess((raw) => {
  if (!raw || typeof raw !== 'object') return raw
  const r = raw as Record<string, unknown>
  const idVal = clampText(r.id, 64)
  return {
    ...(idVal ? { id: idVal } : {}),
    start: clampText(r.start, 240),
    time: clampText(r.time ?? '未知', 120) || '未知',
    pov: clampText(r.pov ?? '未知', 120) || '未知',
  }
}, z.object({
  id: z.string().trim().min(1).max(64).optional(),
  start: label,
  time: z.string().max(120),
  pov: label,
}))

const safeUsesSchema = z
  .array(z.unknown())
  .max(500)
  .transform((items) =>
    items.flatMap((item) => {
      if (!item || typeof item !== 'object') return []
      const r = item as Record<string, unknown>
      const source = clampText(r.source, 240)
      const quote = clampEvidence(r.quote, 400)
      return source && quote ? [{ source, quote }] : []
    }),
  )

const safeProposalsSchema = z
  .array(z.unknown())
  .max(40)
  .transform((items) =>
    items.flatMap((item) => {
      if (!item || typeof item !== 'object') return []
      const r = item as Record<string, unknown>
      const normalized = {
        ...r,
        reason: clampText(r.reason ?? '正文出现新设定', 600) || '正文出现新设定',
        evidence: clampEvidence(r.evidence ?? '', 400),
      }
      const parsed = proposalItemSchema.safeParse(normalized)
      return parsed.success ? [parsed.data] : []
    }),
  )

const singlePassFactSchema = factSchema.extend({
  scene: z.string().trim().min(1).max(64).default('s1'),
})

// Canonical tool inputs. The parsers below also support legacy file formats.
export const characterInputSchema = characterSchema.omit({ _meta: true })
export const loreInputSchema = loreSchema.omit({ _meta: true })
export const proposalInputSchema = z.union([
  proposalItemSchema.extend({ kind: z.literal('character'), data: characterInputSchema }),
  proposalItemSchema.extend({ kind: z.literal('lore'), data: loreInputSchema }),
])
export const archiveSegmentsSchema = z.array(tolerantSegmentItemSchema.out).min(1).max(100)
export const archiveFactsSchema = z.array(factSchema).max(500)
export const archiveAnswerSchema = z.object({
  facts: archiveFactsSchema,
  uses: z.array(z.object({ source: label, quote: z.string().min(1).max(400) })).max(500).optional(),
  proposals: z.array(proposalInputSchema).max(40).optional(),
})
export const combinedArchiveSchema = archiveAnswerSchema.extend({
  segments: archiveSegmentsSchema,
  facts: z.array(singlePassFactSchema).max(500),
})

function parseNormalizedFactsArray(rawList: unknown, allowSceneAlias: boolean): Fact[] {
  if (!Array.isArray(rawList)) {
    throw new Error('facts 必须是 JSON 数组')
  }
  const schema = allowSceneAlias ? singlePassFactSchema : factSchema
  const out: Fact[] = []
  let firstErr: unknown = null
  for (const item of rawList.slice(0, 500)) {
    const norm = normalizeArchiveFactObject(item, allowSceneAlias)
    const parsed = schema.safeParse(norm ?? item)
    if (parsed.success) {
      out.push(parsed.data as Fact)
    } else if (!firstErr) {
      firstErr = parsed.error
    }
  }
  if (rawList.length > 0 && out.length === 0 && firstErr) {
    throw firstErr
  }
  return out
}

export function parseArchiveSegments(raw: unknown) {
  const arr =
    Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).segments)
        ? (raw as Record<string, unknown>).segments
        : raw
  return z.array(tolerantSegmentItemSchema).min(1).max(100).parse(arr)
}

export function parseArchiveFacts(raw: unknown): Fact[] {
  const list =
    Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).facts)
        ? (raw as Record<string, unknown>).facts
        : raw
  return parseNormalizedFactsArray(list, false)
}

export function parseArchiveAnswer(raw: unknown): {
  facts: Fact[]
  uses: { source: string; quote: string }[]
  proposals: ProposalItem[]
} {
  if (Array.isArray(raw)) {
    return { facts: parseNormalizedFactsArray(raw, false), uses: [], proposals: [] }
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error('归档结果必须是包含 facts 的 JSON 对象')
  }
  const obj = raw as Record<string, unknown>
  const facts = Array.isArray(obj.facts) ? parseNormalizedFactsArray(obj.facts, false) : []
  const uses = Array.isArray(obj.uses) ? safeUsesSchema.parse(obj.uses) : []
  const proposals = Array.isArray(obj.proposals) ? safeProposalsSchema.parse(obj.proposals) : []
  return { facts, uses, proposals }
}

export function parseCombinedArchiveAnswer(raw: unknown): {
  segments: z.infer<typeof tolerantSegmentItemSchema>[]
  facts: Fact[]
  uses: { source: string; quote: string }[]
  proposals: ProposalItem[]
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('单轮归档结果必须是包含 segments 与 facts 的 JSON 对象')
  }
  const obj = raw as Record<string, unknown>
  const segments = z.array(tolerantSegmentItemSchema).min(1).max(100).parse(obj.segments)
  const facts = Array.isArray(obj.facts) ? parseNormalizedFactsArray(obj.facts, true) : []
  const uses = Array.isArray(obj.uses) ? safeUsesSchema.parse(obj.uses) : []
  const proposals = Array.isArray(obj.proposals) ? safeProposalsSchema.parse(obj.proposals) : []
  return { segments, facts, uses, proposals }
}
export type RecordFact = Fact & {
  id: string
  chapter: string
  revision: string
  day: number | null
  status: string
  manual?: boolean
}
export function buildAliasMap(characters: Pick<CharacterProfile, 'name' | 'aliases'>[]) {
  const canonical = new Map<string, string>()
  for (const c of characters) {
    canonical.set(c.name, c.name)
    for (const a of c.aliases ?? []) {
      if (a.trim()) canonical.set(a.trim(), c.name)
    }
  }
  return canonical
}
export const factFormat =
  'JSON 数组，每项 {scene:场景UUID,kind:temporary|condition|possession|knowledge|disclosure|event|open_action,subject:人物或读者,key:同一状态稳定的简短名称(不超过20字),value:当前状态(简洁概括),evidence:本次所给场景中的简短逐字引文(10~80字，不超过200字),topics:[相关动作、目标关键词],certainty:explicit|inferred|uncertain,audience:visible|private,action:set|end,windowDays:天数或null}。仅提炼影响后续连续性的显著变化，忽略纯氛围描写与琐碎日常动作。普通小伤标 temporary 并给出短期叙事相关窗口，例如 3 天；窗口仅用于选择材料。人物认知标 private，读者已知标 disclosure。只有正文明确支持的事实用 explicit。不要从计划提取事实。'
const digits: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}
export function numberOf(s: string): number {
  if (/^\d+$/.test(s)) return Number(s)
  let total = 0
  let cur = 0
  for (const ch of s) {
    if (ch in digits) {
      cur = digits[ch]
    } else if (ch === '千') {
      total += (cur || 1) * 1000
      cur = 0
    } else if (ch === '百') {
      total += (cur || 1) * 100
      cur = 0
    } else if (ch === '十') {
      total += (cur || 1) * 10
      cur = 0
    } else {
      return NaN
    }
  }
  return total + cur
}
// Dates use UTC day ordinals. An unanchored book starts on relative day zero.
export function storyDay(time: string, base: number | null): number | null {
  const value = time.trim()
  const date = /^(\d{4})[-年](\d{1,2})[-月](\d{1,2})/.exec(value)
  if (date) return Math.floor(Date.UTC(+date[1], +date[2] - 1, +date[3]) / 86400000)
  if (base === null) return null
  if (/次日|翌日|第二天/.test(value)) return base + 1
  const offset = /([\d零〇一二两三四五六七八九十百千]+)\s*(?:个)?(天|日|周|星期|月|年)(后|前)/.exec(value)
  if (offset) {
    const num = numberOf(offset[1])
    if (!Number.isFinite(num)) return null
    return (
      base +
      num *
        ({ 天: 1, 日: 1, 周: 7, 星期: 7, 月: 30, 年: 365 }[offset[2]] ?? 1) *
        (offset[3] === '后' ? 1 : -1)
    )
  }
  if (/当天|当日|当晚|同日|同夜|接续|同时|片刻|开篇|当夜|清晨|上午|下午|傍晚|深夜|当晨/.test(value))
    return base
  return null
}
export function dates(scenes: Pick<Scene, 'time'>[], base: number | null) {
  return scenes.map((scene) => (base = storyDay(scene.time, base)))
}
export function filterFacts(
  records: RecordFact[],
  scene: Scene,
  day: number | null,
  canonical = new Map<string, string>(),
) {
  const norm = (name: string) => canonical.get(name.trim()) ?? name.trim()
  const pov = norm(scene.pov)
  const people = new Set([pov, ...scene.characters.map(norm)])
  const terms = [scene.goal, ...scene.topics, ...scene.visible].join(' ')
  const latest = new Map<string, RecordFact>()
  for (const f of records) {
    if (f.status !== 'accepted' || (day !== null && f.day !== null && f.day > day)) continue
    const subj = norm(f.subject)
    const owner = f.kind === 'possession' ? '' : subj
    const key = `${f.kind}\0${owner}\0${f.key}`
    if (f.kind === 'possession' && f.action === 'end' && norm(latest.get(key)?.subject ?? '') !== subj)
      continue
    latest.set(key, f)
  }
  const current = [...latest.values()]
  const disclosed = new Set(
    current
      .filter((f) => f.kind === 'disclosure' && f.action !== 'end' && f.audience === 'visible')
      .map((f) => JSON.stringify([f.key, f.value])),
  )
  return current
    .filter((f) => {
      if (f.action === 'end') return false
      const subj = norm(f.subject)
      if (f.audience === 'private' && subj !== pov) return false
      if (f.kind === 'knowledge' && subj !== pov) return false
      if (f.kind === 'knowledge' && f.audience === 'private') {
        if (scene.callbacks?.includes(f.id)) return true
        if (!disclosed.has(JSON.stringify([f.key, f.value]))) return false
      }
      if (f.kind === 'disclosure' || f.kind === 'event')
        return scene.callbacks?.includes(f.id) === true
      if (!people.has(subj)) return false
      if (f.kind === 'open_action') return day !== null && f.day === day
      if (f.kind === 'temporary') {
        if (day === null || f.day === null || day - f.day > (f.windowDays ?? 3)) return false
        return f.topics.some((t) => terms.includes(t))
      }
      return f.topics.length === 0 || f.topics.some((t) => terms.includes(t))
    })
    .map((f) => ({
      source: f.id,
      chapter: f.chapter,
      revision: f.revision,
      subject: f.subject,
      kind: f.kind,
      state: f.value,
    }))
}
