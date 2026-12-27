import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { z } from 'zod'
import type { AgentRegistry } from './agent-registry.js'
import type { GatewaySemaphorePool } from './scheduler.js'
import {
  emptyUsage,
  roleMaxTokens,
  roleTemperatures,
  runAgent,
  systemText,
  type PiActivityLogItem,
  type PiActivityState,
  type TokenUsage,
} from './runtime-pi.js'
import { instructions } from './role-prompts.js'
import {
  cleanupStaleOrganizerSandboxes,
  createOrganizerSandbox,
  findPythonBinary,
  type OrganizerSandbox,
  type PlanValidationSummary,
} from './organizer-sandbox.js'
import { DEFAULT_TIMEOUT_SEC, type Role, type Settings } from './settings.js'
import { wordCount, type Book } from './storage.js'
import { characterSchema, loreSchema, mergeCharacterCustomFields, normalizeProposalData } from './story.js'
import { normalizeAssetName } from './asset-merger.js'
import { atomic, fail, hash, id, jsonResult, label, uid } from './util.js'

const reservedVolume = /^(con|aux|nul|prn|com[1-9]|lpt[1-9])$/i

export function sanitizeVolumeName(raw: string): string {
  const cleaned = raw
    .replace(/[^\p{L}\p{N} _-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
  if (!cleaned || reservedVolume.test(cleaned)) return '第一卷'
  return cleaned
}

export const organizeInputSchema = z.object({
  files: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(240),
        content: z.string().max(2_000_000),
      }),
    )
    .min(1)
    .max(200),
  instruction: z.string().max(4000).default(''),
})

const safeCharacters = z
  .array(z.unknown())
  .max(500)
  .transform((items) =>
    items.flatMap((raw) => {
      if (!raw || typeof raw !== 'object') return []
      const parsed = characterSchema.safeParse(
        normalizeProposalData('character', raw as Record<string, unknown>),
      )
      return parsed.success ? [parsed.data] : []
    }),
  )

const safeLore = z
  .array(z.unknown())
  .max(500)
  .transform((items) =>
    items.flatMap((raw) => {
      if (!raw || typeof raw !== 'object') return []
      const parsed = loreSchema.safeParse(
        normalizeProposalData('lore', raw as Record<string, unknown>),
      )
      return parsed.success ? [parsed.data] : []
    }),
  )

const safeVolumes = z
  .array(z.unknown())
  .max(200)
  .transform((items) =>
    items.flatMap((raw) => {
      const parsed = z
        .object({
          name: label,
          summary: z.string().max(20_000).default(''),
        })
        .safeParse(raw)
      return parsed.success
        ? [{ name: sanitizeVolumeName(parsed.data.name), summary: parsed.data.summary.trim() }]
        : []
    }),
  )

const safeChapters = z
  .array(z.unknown())
  .max(2000)
  .transform((items) =>
    items.flatMap((raw) => {
      const parsed = z
        .object({
          volume: label.default('第一卷'),
          title: label,
          outline: z.string().max(50_000).default(''),
        })
        .safeParse(raw)
      return parsed.success
        ? [
            {
              volume: sanitizeVolumeName(parsed.data.volume),
              title: parsed.data.title.trim(),
              outline: parsed.data.outline.trim(),
            },
          ]
        : []
    }),
  )

const safeManuscripts = z
  .array(z.unknown())
  .max(2000)
  .transform((items) =>
    items.flatMap((raw) => {
      const parsed = z
        .object({
          sourceFile: z.string().trim().max(240).default(''),
          volume: label.default('第一卷'),
          title: label,
          mode: z.enum(['draft', 'formal']).default('draft'),
          reason: z.string().trim().max(400).default(''),
          startMarker: z.string().max(200).optional(),
          endMarker: z.string().max(200).optional(),
          text: z.string().max(2_000_000).optional(),
        })
        .safeParse(raw)
      return parsed.success
        ? [
            {
              sourceFile: parsed.data.sourceFile,
              volume: sanitizeVolumeName(parsed.data.volume),
              title: parsed.data.title.trim(),
              mode: parsed.data.mode,
              reason: parsed.data.reason,
              ...(parsed.data.startMarker ? { startMarker: parsed.data.startMarker } : {}),
              ...(parsed.data.endMarker ? { endMarker: parsed.data.endMarker } : {}),
              ...(parsed.data.text ? { text: parsed.data.text } : {}),
            },
          ]
        : []
    }),
  )

const safeIgnored = z
  .array(z.unknown())
  .max(200)
  .transform((items) =>
    items.flatMap((raw) => {
      const parsed = z
        .object({
          name: z.string().trim().min(1).max(240),
          reason: z.string().trim().max(400).default(''),
        })
        .safeParse(raw)
      return parsed.success ? [parsed.data] : []
    }),
  )

const safeStringList = z
  .unknown()
  .transform((v) =>
    Array.isArray(v)
      ? v
          .map((x) => (typeof x === 'string' ? x.trim() : ''))
          .filter((x) => x.length > 0 && x.length <= 240)
          .slice(0, 40)
      : [],
  )

const safeOptionalNumber = (max: number) =>
  z
    .unknown()
    .transform((v) => {
      if (v === null || v === undefined || v === '') return undefined
      const n = Number(v)
      if (!Number.isFinite(n) || n < 0 || n > max) return undefined
      return Math.round(n)
    })

const safeOptionalString = (max: number) =>
  z
    .unknown()
    .transform((v) => (typeof v === 'string' && v.trim() ? v.slice(0, max) : undefined))

export const organizePlanSchema = z.object({
  summary: z
    .unknown()
    .optional()
    .transform((v) =>
      typeof v === 'string' && v.trim() ? v.slice(0, 4000) : '主编已完成零碎材料归类梳理。',
    ),
  ignoredFiles: z
    .unknown()
    .optional()
    .transform((v) => (Array.isArray(v) ? safeIgnored.parse(v) : [])),
  bookMeta: z
    .object({
      genre: safeOptionalString(120).optional(),
      synopsis: safeOptionalString(4000).optional(),
      targetWords: safeOptionalNumber(20_000_000).optional(),
      chapterTargetWords: safeOptionalNumber(50_000).optional(),
    })
    .nullish()
    .transform((v) => v ?? undefined),
  notes: z
    .object({
      world: safeOptionalString(2_000_000).optional(),
      outline: safeOptionalString(2_000_000).optional(),
      notes: safeOptionalString(2_000_000).optional(),
      style: safeOptionalString(2_000_000).optional(),
    })
    .nullish()
    .transform((v) => v ?? undefined),
  noteSources: z
    .object({
      world: safeStringList.optional(),
      outline: safeStringList.optional(),
      notes: safeStringList.optional(),
      style: safeStringList.optional(),
    })
    .nullish()
    .transform((v) => v ?? undefined),
  volumes: z
    .unknown()
    .optional()
    .transform((v) => (Array.isArray(v) ? safeVolumes.parse(v) : [])),
  chapters: z
    .unknown()
    .optional()
    .transform((v) => (Array.isArray(v) ? safeChapters.parse(v) : [])),
  manuscripts: z
    .unknown()
    .optional()
    .transform((v) => (Array.isArray(v) ? safeManuscripts.parse(v) : [])),
  characters: z
    .unknown()
    .optional()
    .transform((v) => (Array.isArray(v) ? safeCharacters.parse(v) : [])),
  lore: z
    .unknown()
    .optional()
    .transform((v) => (Array.isArray(v) ? safeLore.parse(v) : [])),
})

export type OrganizePlan = z.infer<typeof organizePlanSchema>

export const organizeApplySchema = z.object({
  jobId: uid.optional(),
  noteMode: z.enum(['merge', 'replace']).default('merge'),
  plan: organizePlanSchema,
  files: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(240),
        content: z.string().max(2_000_000),
      }),
    )
    .max(200)
    .optional()
    .default([]),
})

export interface OrganizeApplyResult {
  metaUpdated: boolean
  notesUpdated: string[]
  volumesSaved: number
  chaptersCreated: number
  outlinesSaved: number
  manuscriptsSaved: number
  charactersSaved: number
  loreSaved: number
}

function normalizeChapterTitle(s: string): string {
  return s
    .replace(/^#+\s*/, '')
    .replace(/\.(md|txt)$/i, '')
    .replace(/[\s·：:_\-—]+/g, '')
    .trim()
}

function stripChapterPrefix(s: string): string {
  return normalizeChapterTitle(s).replace(/^(?:第[零一二三四五六七八九十百千万两\d]+章|\d+\.?)/, '')
}

function parseChineseNum(raw: string): number | null {
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10)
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
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }
  let total = 0
  let cur = 0
  let seen = false
  for (const ch of raw) {
    if (ch in digits) {
      cur = digits[ch]
      seen = true
    } else if (ch in units) {
      total += (cur || 1) * units[ch]
      cur = 0
      seen = true
    } else {
      return null
    }
  }
  return seen ? total + cur : null
}

function extractChapterNumber(s: string): number | null {
  const norm = normalizeChapterTitle(s)
  const m = norm.match(/^(?:第([零〇一二两三四五六七八九十百千\d]+)章|(\d+))/)
  if (!m) return null
  return parseChineseNum(m[1] || m[2] || '')
}

function findMatchingChapter<T extends { title: string }>(list: T[], title: string): T | undefined {
  const exact = list.find((c) => c.title.trim() === title.trim())
  if (exact) return exact
  const norm = normalizeChapterTitle(title)
  if (!norm) return undefined
  const byNorm = list.find((c) => normalizeChapterTitle(c.title) === norm)
  if (byNorm) return byNorm
  const numA = extractChapterNumber(title)
  const sub = stripChapterPrefix(title)
  if (sub.length >= 3) {
    return list.find((c) => {
      const numB = extractChapterNumber(c.title)
      if (numA !== null && numB !== null && numA !== numB) return false
      const cs = stripChapterPrefix(c.title)
      if (!cs) return false
      if (cs === sub) return true
      return (
        (numA === null || numB === null || numA === numB) &&
        cs.length >= 4 &&
        sub.length >= 4 &&
        (cs.includes(sub) || sub.includes(cs))
      )
    })
  }
  return undefined
}

function resolveManuscriptText(
  item: OrganizePlan['manuscripts'][number],
  fileMap: Map<string, string>,
): string {
  if (item.text?.trim()) return item.text
  const raw = item.sourceFile ? fileMap.get(item.sourceFile) : undefined
  if (!raw) return ''
  if (!item.startMarker && !item.endMarker) return raw
  const startIdx = item.startMarker ? raw.indexOf(item.startMarker) : 0
  const from = startIdx >= 0 ? startIdx : 0
  let to = raw.length
  if (item.endMarker) {
    const endIdx = raw.indexOf(item.endMarker, from + (item.startMarker?.length ?? 0))
    if (endIdx > from) to = endIdx
  }
  return raw.slice(from, to).trim()
}

export function applyOrganizePlan(
  book: Book,
  plan: OrganizePlan,
  noteMode: 'merge' | 'replace' = 'merge',
  uploadedFiles: { name: string; content: string }[] = [],
): OrganizeApplyResult {
  book.sync()
  const fileMap = new Map(uploadedFiles.map((f) => [f.name, f.content]))

  let metaUpdated = false
  if (plan.bookMeta) {
    const patch: {
      genre?: string
      synopsis?: string
      targetWords?: number
      chapterTargetWords?: number
    } = {}
    if (plan.bookMeta.genre?.trim()) patch.genre = plan.bookMeta.genre.trim()
    if (plan.bookMeta.synopsis?.trim()) patch.synopsis = plan.bookMeta.synopsis.trim()
    if (plan.bookMeta.targetWords && plan.bookMeta.targetWords > 0)
      patch.targetWords = plan.bookMeta.targetWords
    if (plan.bookMeta.chapterTargetWords && plan.bookMeta.chapterTargetWords >= 200)
      patch.chapterTargetWords = plan.bookMeta.chapterTargetWords
    if (Object.keys(patch).length) {
      book.saveBookMeta(patch)
      metaUpdated = true
    }
  }

  const notesUpdated: string[] = []
  if (plan.notes) {
    const existingNotes = book.notes()
    for (const key of ['world', 'outline', 'notes', 'style'] as const) {
      const incoming = plan.notes[key]?.trim()
      if (!incoming) continue
      const current = existingNotes[key]?.trim() ?? ''
      const next =
        noteMode === 'merge' && current && !current.includes(incoming)
          ? `${current}\n\n---\n\n${incoming}`
          : incoming
      const targetPath =
        key === 'style' ? join(book.root, 'style.md') : join(book.root, 'planning', key + '.md')
      atomic(targetPath, next)
      notesUpdated.push(key)
    }
  }

  let volumesSaved = 0
  for (const v of plan.volumes ?? []) {
    const clean = sanitizeVolumeName(v.name)
    book.saveVolume(clean, v.summary)
    volumesSaved++
  }

  let chaptersCreated = 0
  let outlinesSaved = 0
  const allChapters = book.chapters()
  for (const ch of plan.chapters ?? []) {
    const vol = sanitizeVolumeName(ch.volume)
    const title = ch.title.trim()
    if (!title) continue
    let target = findMatchingChapter(allChapters, title)
    if (!target) {
      target = book.add(title, vol)
      allChapters.push(target)
      chaptersCreated++
    }
    if (ch.outline.trim()) {
      const curOutline = book.chapterOutline(target.id)
      const nextOutline =
        noteMode === 'merge' && curOutline.trim() && !curOutline.includes(ch.outline.trim())
          ? `${curOutline.trim()}\n\n${ch.outline.trim()}`
          : ch.outline.trim()
      book.saveOutline(target.id, nextOutline, hash(curOutline))
      outlinesSaved++
    }
  }

  let manuscriptsSaved = 0
  const batchWritten = new Map<string, string>()
  for (const ms of plan.manuscripts ?? []) {
    const proseText = resolveManuscriptText(ms, fileMap)
    if (!proseText.trim()) continue
    const vol = sanitizeVolumeName(ms.volume)
    const title = ms.title.trim()
    if (!title) continue
    let target = findMatchingChapter(allChapters, title)
    if (!target) {
      target = book.add(title, vol)
      allChapters.push(target)
      chaptersCreated++
    } else {
      target = book.chapter(target.id)
    }
    const prevBatch = batchWritten.get(target.id)
    const finalProse = prevBatch ? `${prevBatch}\n\n${proseText}` : proseText
    batchWritten.set(target.id, finalProse)
    if (ms.mode === 'formal') {
      book.finalize(target.id, finalProse, target.revision)
    } else {
      const curDraft = book.draft(target)
      book.saveDraft(target.id, finalProse, target.revision, curDraft.version)
    }
    manuscriptsSaved++
  }

  let charactersSaved = 0
  const existingCharList = book.characters()
  const findExistingChar = (incomingName: string, incomingAliases: string[]) => {
    const clean = incomingName.trim()
    const exact = existingCharList.find(
      (x) =>
        x.name.trim() === clean ||
        x.aliases.some((a) => a.trim() === clean) ||
        incomingAliases.some((a) => {
          const s = a.trim()
          return s && (x.name.trim() === s || x.aliases.some((xa) => xa.trim() === s))
        }),
    )
    if (exact) return exact
    const norm = normalizeAssetName(clean)
    if (norm.length >= 2) {
      const hits = existingCharList.filter(
        (x) =>
          normalizeAssetName(x.name) === norm ||
          x.aliases.some((a) => normalizeAssetName(a) === norm),
      )
      if (hits.length === 1) return hits[0]
    }
    return undefined
  }
  for (const c of plan.characters ?? []) {
    const incomingName = c.name.trim()
    const prev = findExistingChar(incomingName, c.aliases)
    const canonicalName = prev ? prev.name.trim() : incomingName
    const extraAlias = prev && incomingName && incomingName !== canonicalName ? [incomingName] : []
    const merged = prev
      ? {
          name: canonicalName,
          aliases: [...new Set([...prev.aliases, ...c.aliases, ...extraAlias])]
            .filter((a) => a && a !== canonicalName)
            .slice(0, 20),
          role: c.role || prev.role,
          faction: c.faction.trim() || prev.faction,
          status: c.status || prev.status,
          tags: [...new Set([...prev.tags, ...c.tags])].slice(0, 20),
          identity: c.identity.trim() || prev.identity,
          appearance: c.appearance.trim() || prev.appearance,
          personality: c.personality.trim() || prev.personality,
          motivation: c.motivation.trim() || prev.motivation,
          relationships: c.relationships.trim() || prev.relationships,
          background: c.background.trim() || prev.background,
          customFields: mergeCharacterCustomFields(prev.customFields, c.customFields, true),
        }
      : c
    const saved = book.saveCharacter(prev?.id ?? id(), merged, prev?.version ?? '')
    const prevIdx = prev ? existingCharList.findIndex((x) => x.id === prev.id) : -1
    if (prevIdx >= 0) existingCharList[prevIdx] = saved
    else existingCharList.push(saved)
    charactersSaved++
  }

  let loreSaved = 0
  const existingLoreList = book.lore()
  const findExistingLore = (incomingTitle: string, incomingAliases: string[]) => {
    const clean = incomingTitle.trim()
    const exact = existingLoreList.find(
      (x) =>
        x.title.trim() === clean ||
        x.aliases.some((a) => a.trim() === clean) ||
        incomingAliases.some((a) => {
          const s = a.trim()
          return s && (x.title.trim() === s || x.aliases.some((xa) => xa.trim() === s))
        }),
    )
    if (exact) return exact
    const norm = normalizeAssetName(clean)
    if (norm.length >= 2) {
      const hits = existingLoreList.filter(
        (x) =>
          normalizeAssetName(x.title) === norm ||
          x.aliases.some((a) => normalizeAssetName(a) === norm),
      )
      if (hits.length === 1) return hits[0]
    }
    return undefined
  }
  for (const l of plan.lore ?? []) {
    const incomingTitle = l.title.trim()
    const prev = findExistingLore(incomingTitle, l.aliases)
    const canonicalTitle = prev ? prev.title.trim() : incomingTitle
    const extraAlias = prev && incomingTitle && incomingTitle !== canonicalTitle ? [incomingTitle] : []
    const merged = prev
      ? {
          title: canonicalTitle,
          category: l.category || prev.category,
          aliases: [...new Set([...prev.aliases, ...l.aliases, ...extraAlias])]
            .filter((a) => a && a !== canonicalTitle)
            .slice(0, 20),
          tags: [...new Set([...prev.tags, ...l.tags])].slice(0, 20),
          summary: l.summary.trim() || prev.summary,
          content: l.content.trim() || prev.content,
          relatedCharacters: [...new Set([...prev.relatedCharacters, ...l.relatedCharacters])].slice(0, 30),
          visibility: prev.visibility === 'secret' ? 'secret' : l.visibility || prev.visibility,
        }
      : l
    const saved = book.saveLore(prev?.id ?? id(), merged, prev?.version ?? '')
    const prevIdx = prev ? existingLoreList.findIndex((x) => x.id === prev.id) : -1
    if (prevIdx >= 0) existingLoreList[prevIdx] = saved
    else existingLoreList.push(saved)
    loreSaved++
  }

  if (volumesSaved || chaptersCreated || manuscriptsSaved) {
    book.autoSortVolumesAndChapters()
  }

  return {
    metaUpdated,
    notesUpdated,
    volumesSaved,
    chaptersCreated,
    outlinesSaved,
    manuscriptsSaved,
    charactersSaved,
    loreSaved,
  }
}

export interface OrganizeJobState {
  id: string
  bookId: string
  status: 'running' | 'done' | 'failed'
  stage: string
  error: string
  plan?: OrganizePlan
  usage: TokenUsage
  activity: PiActivityState
  created: number
  finishedAt?: number
}

interface FileDigest {
  name: string
  wordCount: number
  kindHint: 'likely_manuscript' | 'setting_or_note'
  truncated: boolean
  content: string
}

const settingNameRe =
  /大纲|设定|世界观|人物|角色|词条|笔记|审读|文风|规划|方案|助手|模板|outline|world|lore|char|note|style|prompt/i

function buildFileDigest(f: { name: string; content: string }): FileDigest {
  const wc = wordCount(f.content)
  const headSample = f.content.slice(0, 2200)
  const structuralLines = (headSample.match(/^(?:#{1,4}\s|[-*]\s|\|\s|\*\*\s*第.+?章)/gm) ?? []).length
  const likelyDraft =
    wc >= 1500 && !settingNameRe.test(f.name) && structuralLines < 8

  const cap = likelyDraft ? 1050 : 18_000
  let excerpt = f.content
  let truncated = false
  if (f.content.length > cap) {
    truncated = true
    const head = likelyDraft ? 800 : Math.floor(cap * 0.78)
    const tail = Math.max(200, cap - head)
    excerpt =
      f.content.slice(0, head) +
      `\n\n...（中间省略 ${f.content.length - head - tail} 字；若是章节正文草稿，只需用 sourceFile="${f.name}" 引用，服务端会原样无损导入全文）...\n\n` +
      f.content.slice(-tail)
  }
  return {
    name: f.name,
    wordCount: wc,
    kindHint: likelyDraft ? 'likely_manuscript' : 'setting_or_note',
    truncated,
    content: excerpt,
  }
}

function chunkBatches(digests: FileDigest[], maxFiles = 10, maxChars = 20_000): FileDigest[][] {
  const batches: FileDigest[][] = []
  let cur: FileDigest[] = []
  let curChars = 0
  for (const d of digests) {
    const len = d.content.length + d.name.length + 120
    if (cur.length > 0 && (cur.length >= maxFiles || curChars + len > maxChars)) {
      batches.push(cur)
      cur = []
      curChars = 0
    }
    cur.push(d)
    curChars += len
  }
  if (cur.length) batches.push(cur)
  return batches
}

function resolveNoteSources(
  plan: OrganizePlan,
  uploadedFiles: { name: string; content: string }[],
): OrganizePlan {
  if (!plan.noteSources) return plan
  const fileMap = new Map(uploadedFiles.map((f) => [f.name, f.content]))
  const notes: NonNullable<OrganizePlan['notes']> = { ...(plan.notes ?? {}) }
  for (const k of ['world', 'outline', 'notes', 'style'] as const) {
    const names = plan.noteSources[k] ?? []
    for (const name of names) {
      const raw = fileMap.get(name)?.trim()
      if (!raw) continue
      const cur = notes[k]?.trim() ?? ''
      if (!cur) notes[k] = raw
      else if (!cur.includes(raw.slice(0, Math.min(200, raw.length)))) {
        notes[k] = `${cur}\n\n---\n\n${raw}`
      }
    }
  }
  return {
    ...plan,
    notes: Object.keys(notes).length ? notes : undefined,
    noteSources: undefined,
  }
}

function mergeOrganizePlans(plans: OrganizePlan[]): OrganizePlan {
  if (plans.length === 1) return plans[0]
  const summaries: string[] = []
  const ignoredMap = new Map<string, { name: string; reason: string }>()
  const meta: NonNullable<OrganizePlan['bookMeta']> = {}
  const notes: NonNullable<OrganizePlan['notes']> = {}
  const noteSources: Record<'world' | 'outline' | 'notes' | 'style', Set<string>> = {
    world: new Set(),
    outline: new Set(),
    notes: new Set(),
    style: new Set(),
  }
  const volMap = new Map<string, { name: string; summary: string }>()
  const chapMap = new Map<string, { volume: string; title: string; outline: string }>()
  const msMap = new Map<string, OrganizePlan['manuscripts'][number]>()
  const charMap = new Map<string, OrganizePlan['characters'][number]>()
  const loreMap = new Map<string, OrganizePlan['lore'][number]>()

  for (const p of plans) {
    if (p.summary?.trim()) summaries.push(p.summary.trim())
    for (const ig of p.ignoredFiles ?? []) ignoredMap.set(ig.name, ig)
    if (p.bookMeta) {
      if (p.bookMeta.genre?.trim() && !meta.genre) meta.genre = p.bookMeta.genre.trim()
      if (p.bookMeta.synopsis?.trim() && !meta.synopsis) meta.synopsis = p.bookMeta.synopsis.trim()
      if (p.bookMeta.targetWords && !meta.targetWords) meta.targetWords = p.bookMeta.targetWords
      if (p.bookMeta.chapterTargetWords && !meta.chapterTargetWords)
        meta.chapterTargetWords = p.bookMeta.chapterTargetWords
    }
    if (p.notes) {
      for (const k of ['world', 'outline', 'notes', 'style'] as const) {
        const v = p.notes[k]?.trim()
        if (!v) continue
        notes[k] = notes[k] ? `${notes[k]}\n\n---\n\n${v}` : v
      }
    }
    if (p.noteSources) {
      for (const k of ['world', 'outline', 'notes', 'style'] as const) {
        for (const fn of p.noteSources[k] ?? []) noteSources[k].add(fn)
      }
    }
    for (const v of p.volumes ?? []) {
      const prev = volMap.get(v.name)
      volMap.set(v.name, { name: v.name, summary: v.summary || prev?.summary || '' })
    }
    for (const ch of p.chapters ?? []) {
      const prev = chapMap.get(ch.title)
      chapMap.set(ch.title, {
        volume: ch.volume || prev?.volume || '第一卷',
        title: ch.title,
        outline: ch.outline || prev?.outline || '',
      })
    }
    for (const ms of p.manuscripts ?? []) {
      const key = `${ms.sourceFile}::${ms.title}`
      msMap.set(key, ms)
    }
    for (const c of p.characters ?? []) {
      const prev = charMap.get(c.name)
      charMap.set(
        c.name,
        prev
          ? {
              ...prev,
              ...c,
              aliases: [...new Set([...prev.aliases, ...c.aliases])],
              tags: [...new Set([...prev.tags, ...c.tags])],
              identity: c.identity || prev.identity,
              appearance: c.appearance || prev.appearance,
              personality: c.personality || prev.personality,
              motivation: c.motivation || prev.motivation,
              relationships: c.relationships || prev.relationships,
              background: c.background || prev.background,
              customFields: mergeCharacterCustomFields(prev.customFields, c.customFields, true),
            }
          : c,
      )
    }
    for (const l of p.lore ?? []) {
      const prev = loreMap.get(l.title)
      loreMap.set(
        l.title,
        prev
          ? {
              ...prev,
              ...l,
              aliases: [...new Set([...prev.aliases, ...l.aliases])],
              tags: [...new Set([...prev.tags, ...l.tags])],
              relatedCharacters: [...new Set([...prev.relatedCharacters, ...l.relatedCharacters])],
              summary: l.summary || prev.summary,
              content: l.content || prev.content,
            }
          : l,
      )
    }
  }

  const mergedSources = {
    ...(noteSources.world.size ? { world: [...noteSources.world] } : {}),
    ...(noteSources.outline.size ? { outline: [...noteSources.outline] } : {}),
    ...(noteSources.notes.size ? { notes: [...noteSources.notes] } : {}),
    ...(noteSources.style.size ? { style: [...noteSources.style] } : {}),
  }

  return {
    summary: summaries.join('；') || '主编已完成全部批次归类梳理。',
    ignoredFiles: [...ignoredMap.values()],
    bookMeta: Object.keys(meta).length ? meta : undefined,
    notes: Object.keys(notes).length ? notes : undefined,
    noteSources: Object.keys(mergedSources).length ? mergedSources : undefined,
    volumes: [...volMap.values()],
    chapters: [...chapMap.values()],
    manuscripts: [...msMap.values()],
    characters: [...charMap.values()],
    lore: [...loreMap.values()],
  }
}

function summarizeValidatedPlan(raw: string): PlanValidationSummary {
  try {
    const plan = organizePlanSchema.parse(jsonResult(raw))
    const withOutline = plan.chapters.filter((c) => c.outline.trim().length > 0)
    const totalOutlineChars = withOutline.reduce((acc, c) => acc + c.outline.length, 0)
    const notesKeys = [
      ...Object.entries(plan.notes ?? {})
        .filter(([, v]) => Boolean(v?.trim()))
        .map(([k]) => k),
      ...Object.entries(plan.noteSources ?? {})
        .filter(([, v]) => Boolean(v?.length))
        .map(([k]) => `${k}(source)`),
    ]
    return {
      valid: true,
      volumes: plan.volumes.length,
      chapters: plan.chapters.length,
      chaptersWithOutline: withOutline.length,
      avgOutlineChars: withOutline.length ? Math.round(totalOutlineChars / withOutline.length) : 0,
      manuscripts: plan.manuscripts.length,
      characters: plan.characters.length,
      lore: plan.lore.length,
      notesKeys: [...new Set(notesKeys)],
    }
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function buildSandboxPreview(
  f: { name: string; content: string },
  sandboxPath: string,
  totalFiles: number,
) {
  const wc = wordCount(f.content)
  const lines = f.content ? f.content.split(/\r?\n/).length : 0
  const headSample = f.content.slice(0, 2200)
  const structuralLines = (headSample.match(/^(?:#{1,4}\s|[-*]\s|\|\s|\*\*\s*第.+?章)/gm) ?? []).length
  const likelyDraft = wc >= 1500 && !settingNameRe.test(f.name) && structuralLines < 8

  const cap = totalFiles > 15 ? 600 : likelyDraft ? 1050 : 6000
  let excerpt = f.content
  let truncated = false
  if (f.content.length > cap) {
    truncated = true
    const head = Math.floor(cap * 0.72)
    const tail = Math.max(150, cap - head)
    excerpt =
      f.content.slice(0, head) +
      `\n\n...（预览省略中间 ${f.content.length - head - tail} 字；完整原文共 ${f.content.length} 字 / ${lines} 行已无损存放在沙箱 ${sandboxPath}。严禁截断或改写概括大纲/小纲！请使用 read_inbox_file + run_python 编写 Python 脚本逐字无损解析完整原文并写入 plan.json）...\n\n` +
      f.content.slice(-tail)
  }
  return {
    name: f.name,
    sandboxPath,
    chars: f.content.length,
    lines,
    wordCount: wc,
    kindHint: likelyDraft ? ('likely_manuscript' as const) : ('setting_or_note' as const),
    truncated,
    content: excerpt,
  }
}

const DEFAULT_MAX_ORGANIZE_JOBS = 12
const DEFAULT_ORGANIZE_JOB_TTL_MS = 30 * 60 * 1000
const DEFAULT_ORGANIZE_SWEEP_MS = 5 * 60 * 1000

export class AssetOrganizer {
  readonly events = new EventEmitter()
  private jobs = new Map<string, OrganizeJobState>()
  private controllers = new Map<string, AbortController>()
  private activeSandboxes = new Set<OrganizerSandbox>()
  private readonly maxJobs: number
  private readonly ttlMs: number
  private readonly gatewayPool?: GatewaySemaphorePool
  private sweepTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    private settings: Settings,
    private registry?: AgentRegistry,
    opts?: { maxJobs?: number; ttlMs?: number; sweepIntervalMs?: number; gatewayPool?: GatewaySemaphorePool },
  ) {
    this.gatewayPool = opts?.gatewayPool
    this.maxJobs = Math.max(1, opts?.maxJobs ?? DEFAULT_MAX_ORGANIZE_JOBS)
    this.ttlMs = Math.max(1000, opts?.ttlMs ?? DEFAULT_ORGANIZE_JOB_TTL_MS)
    this.events.setMaxListeners(50)
    cleanupStaleOrganizerSandboxes()
    const sweepMs = opts?.sweepIntervalMs ?? DEFAULT_ORGANIZE_SWEEP_MS
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => {
        this.pruneJobs()
      }, sweepMs)
      this.sweepTimer.unref?.()
    }
  }

  pruneJobs(now = Date.now(), reserveSlot = false): number {
    let removed = 0
    for (const [oid, job] of this.jobs) {
      if (job.status === 'running' || this.controllers.has(oid)) continue
      const refTime = job.finishedAt ?? job.created
      if (now - refTime >= this.ttlMs) {
        this.jobs.delete(oid)
        removed++
      }
    }
    const targetMax = reserveSlot ? Math.max(0, this.maxJobs - 1) : this.maxJobs
    if (this.jobs.size > targetMax) {
      for (const [oid, job] of this.jobs) {
        if (this.jobs.size <= targetMax) break
        if (job.status === 'running' || this.controllers.has(oid)) continue
        this.jobs.delete(oid)
        removed++
      }
    }
    return removed
  }

  releaseJob(bookId: string, oid: string): boolean {
    const job = this.jobs.get(oid)
    if (!job || job.bookId !== bookId) return false
    if (job.status === 'running' || this.controllers.has(oid)) return false
    delete job.plan
    return this.jobs.delete(oid)
  }

  jobCount(): number {
    return this.jobs.size
  }

  cancel(oid: string): boolean {
    const ac = this.controllers.get(oid)
    if (!ac) return false
    ac.abort(new DOMException('作者已中止收件箱整理', 'AbortError'))
    return true
  }

  isBookBusy(bookId: string): boolean {
    for (const [oid] of this.controllers) {
      const job = this.jobs.get(oid)
      if (job && job.bookId === bookId) return true
    }
    return false
  }

  start(book: Book, input: z.infer<typeof organizeInputSchema>): OrganizeJobState {
    const role: Role | null = this.settings.hasRoleModel('organizer')
      ? 'organizer'
      : this.settings.hasRoleModel('chief')
        ? 'chief'
        : this.settings.hasRoleModel('archivist')
          ? 'archivist'
          : this.settings.hasRoleModel('planner')
            ? 'planner'
            : null
    if (!role) fail(400, '请先在模型设置里配置网关和模型，或在「MCP 接入」开启外部 Agent 接管')
    const cfg = this.settings.profile(role)
    const timeoutSec = cfg.timeoutSec ?? DEFAULT_TIMEOUT_SEC
    const thinkingLevel = this.settings.roleThinking('organizer')

    this.pruneJobs(Date.now(), true)

    const oid = id()
    const now = Date.now()
    const pythonAvailable = Boolean(findPythonBinary())
    const digests = pythonAvailable ? [] : input.files.map(buildFileDigest)
    const batches = pythonAvailable ? [[]] : chunkBatches(digests)
    const state: OrganizeJobState = {
      id: oid,
      bookId: book.bookId,
      status: 'running',
      stage: pythonAvailable
        ? `收件箱整理正在临时 Python 沙箱中分析 ${input.files.length} 份完整材料…`
        : batches.length > 1
          ? `收件箱整理正在分批处理（第 1 / ${batches.length} 批 · 共 ${input.files.length} 份材料）…`
          : `收件箱整理正在阅读 ${input.files.length} 份材料并分门别类归档…`,
      error: '',
      usage: emptyUsage(),
      activity: {
        startedAt: now,
        phase: 'connecting',
        role: '收件箱整理',
        model: cfg.model,
        protocol: cfg.protocol,
        timeoutSec,
        thinkingLevel,
        thinkingChars: 0,
        outputChars: 0,
        thinkingPreview: '',
        events: [
          {
            at: now,
            kind: 'start',
            text: pythonAvailable
              ? `开始整理 ${input.files.length} 份文件（已启用临时 Python 沙箱 · 模型 ${cfg.model} · 超时 ${timeoutSec}s）`
              : `开始整理 ${input.files.length} 份文件（共 ${batches.length} 批 · 模型 ${cfg.model} · 超时 ${timeoutSec}s）`,
          },
        ],
      },
      created: now,
    }
    const emitUpdate = () => this.events.emit(oid)
    const pushEvent = (item: PiActivityLogItem) => {
      state.activity.events.push(item)
      if (state.activity.events.length > 40) {
        state.activity.events.splice(0, state.activity.events.length - 40)
      }
      emitUpdate()
    }
    this.jobs.set(oid, state)
    const ac = new AbortController()
    this.controllers.set(oid, ac)

    const agentHandle = this.registry?.register(
      {
        source: 'organizer',
        book,
        role: 'organizer',
        workflowKind: 'organizer',
        taskLabel: `整理 ${input.files.length} 份材料`,
        jobId: oid,
        canCancel: true,
        gatewayKey: cfg.gatewayId ?? cfg.url,
        model: cfg.model,
        protocol: cfg.protocol,
        thinkingLevel,
        timeoutSec,
        initialPhase: 'connecting',
        initialEventText: state.activity.events[0]?.text,
      },
      () => this.cancel(oid),
    )

    const existing = {
      title: book.title,
      meta: book.bookMeta(),
      existingVolumes: book.volumes().map((v) => v.name),
      existingChapters: book.chapters().map((c) => `${c.volume} / ${c.title}`),
      existingCharacters: book.characters().map((c) => c.name),
      existingLore: book.lore().map((l) => l.title),
    }

    const rolePrompt = this.settings.rolePrompt('organizer') ?? instructions.organizer
    const sys = systemText('organizer', cfg, '', rolePrompt)

    void (async () => {
      let sandbox: OrganizerSandbox | undefined
      try {
        if (pythonAvailable) {
          sandbox = createOrganizerSandbox(input.files, existing, ac.signal, summarizeValidatedPlan)
          this.activeSandboxes.add(sandbox)
          pushEvent({
            at: Date.now(),
            kind: 'start',
            text: `已创建临时沙箱并无损写入 ${input.files.length} 份原始文件（任务结束立即销毁）`,
          })

          const pathByName = new Map(sandbox.manifest.map((m) => [m.name, m.path]))
          const previews = input.files.map((f, idx) =>
            buildSandboxPreview(
              f,
              pathByName.get(f.name) ?? sandbox!.manifest[idx]?.path ?? `inbox/${f.name}`,
              input.files.length,
            ),
          )
          const hasTruncated = previews.some((p) => p.truncated)
          const userInput = JSON.stringify({
            existingBook: existing,
            sandbox: {
              pythonAvailable: true,
              filesInInbox: sandbox.manifest.length,
              manifestFile: 'manifest.json',
              existingBookFile: 'existing_book.json',
              outputPlanFile: 'plan.json',
              note: hasTruncated
                ? '存在大文件预览截断！严禁靠猜测或节选/改写来输出大纲与分章小纲。请调用 read_inbox_file 查看排版格式，并用 run_python 编写 Python 脚本从 inbox/ 逐字无损解析完整内容直接写入 plan.json。'
                : '所有完整文件均已放入 inbox/ 目录；若结构复杂或章节较多，可调用 run_python 编写脚本写入 plan.json，也可直接输出纯 JSON。',
            },
            authorInstruction:
              input.instruction ||
              '请识别每份上传文件的性质（大纲、世界观、文风、笔记、人物、词条或已写好的章节草稿），完整无损地分门别类放进当前作品。严禁节选、删减或改写概括原有章节小纲。',
            uploadedFiles: previews,
          })

          const validateSandboxOrText = (text: string): OrganizePlan => {
            const fromFile = sandbox!.readPlanRaw()
            if (fromFile !== null) {
              try {
                return organizePlanSchema.parse(jsonResult(fromFile))
              } catch (fileErr) {
                if (text.trim()) {
                  try {
                    return organizePlanSchema.parse(jsonResult(text))
                  } catch {
                    // prefer reporting plan.json error below
                  }
                }
                const detail = fileErr instanceof Error ? fileErr.message : String(fileErr)
                throw new Error(`沙箱 plan.json 校验失败：${detail}`)
              }
            }
            return organizePlanSchema.parse(jsonResult(text))
          }

          // Route through gatewayPool when available so organizer tasks respect gateway concurrency limits.
          const execSandboxAgent = () =>
            runAgent(cfg, sys, userInput, ac.signal, {
              maxTokens: cfg.maxTokens ?? roleMaxTokens.organizer,
              temperature: roleTemperatures.organizer,
              timeoutSec,
              thinkingLevel,
              tools: sandbox!.tools,
              maxTurns: 12,
              allowEmptyWithTools: true,
              validate: validateSandboxOrText,
              onToolEvent: (evt) => {
                const a = (evt.args && typeof evt.args === 'object' ? evt.args : {}) as Record<
                  string,
                  unknown
                >
                if (evt.phase === 'start') {
                  if (evt.toolName === 'run_python') {
                    state.stage = '收件箱整理正在临时 Python 沙箱中执行无损解析脚本…'
                    agentHandle?.onToolStart(evt.toolName, evt.args, '在临时沙箱执行 Python 3 解析脚本')
                    pushEvent({
                      at: Date.now(),
                      kind: 'tool',
                      text: '调用工具：在临时沙箱执行 Python 3 解析脚本',
                    })
                  } else if (evt.toolName === 'read_inbox_file') {
                    const p = String(a.path ?? '')
                    const sl = a.startLine ? `（第 ${a.startLine} 行起）` : ''
                    state.stage = `收件箱整理正在查阅沙箱文件 ${p}…`
                    agentHandle?.onToolStart(evt.toolName, evt.args, `读取沙箱文件 ${p}${sl}`)
                    pushEvent({
                      at: Date.now(),
                      kind: 'tool',
                      text: `调用工具：读取沙箱文件 ${p}${sl}`,
                    })
                  }
                } else if (evt.phase === 'end') {
                  const label = evt.toolName === 'run_python' ? 'Python 脚本完成' : '文件读取完成'
                  const brief = evt.summary ? `：${evt.summary.slice(0, 120)}` : ''
                  agentHandle?.onToolEnd(evt.toolName, evt.args, evt.summary ?? '', Boolean(evt.isError))
                  pushEvent({
                    at: Date.now(),
                    kind: evt.isError ? 'error' : 'tool',
                    text: `${label}${brief}`,
                  })
                }
              },
              onActivity: (evt) => {
                agentHandle?.onActivity(evt)
                state.activity.phase = evt.phase
                if (evt.thinkingChars !== undefined)
                  state.activity.thinkingChars = evt.thinkingChars
                if (evt.outputChars !== undefined) state.activity.outputChars = evt.outputChars
                if (evt.thinkingPreview !== undefined)
                  state.activity.thinkingPreview = evt.thinkingPreview
                if (evt.log) pushEvent(evt.log)
                else emitUpdate()
              },
            })
          const runResult = this.gatewayPool
            ? await this.gatewayPool.run(cfg.gatewayId ?? cfg.url, cfg.maxConcurrency, execSandboxAgent, ac.signal)
            : await execSandboxAgent()

          state.plan = resolveNoteSources(runResult.data, input.files)
          state.usage = runResult.usage
        } else {
          const batchPlans: OrganizePlan[] = []
          let totalUsage = emptyUsage()
          for (let bIdx = 0; bIdx < batches.length; bIdx++) {
            ac.signal.throwIfAborted()
            if (batches.length > 1) {
              state.stage = `收件箱整理正在分批处理（第 ${bIdx + 1} / ${batches.length} 批 · 共 ${input.files.length} 份材料）…`
              pushEvent({
                at: Date.now(),
                kind: 'start',
                text: `开始第 ${bIdx + 1}/${batches.length} 批（${batches[bIdx].length} 份文件）`,
              })
            }
            state.activity.phase = 'connecting'
            state.activity.thinkingChars = 0
            state.activity.outputChars = 0
            state.activity.thinkingPreview = ''

            const userInput = JSON.stringify({
              existingBook: existing,
              batchInfo:
                batches.length > 1
                  ? `第 ${bIdx + 1}/${batches.length} 批，请仅处理本批 uploadedFiles 中的文件。`
                  : undefined,
              authorInstruction:
                input.instruction ||
                '请识别每份上传文件的性质（大纲、世界观、文风、笔记、人物、词条或已写好的章节草稿），分门别类放进当前作品。',
              uploadedFiles: batches[bIdx],
            })

            const execBatchAgent = () =>
              runAgent(cfg, sys, userInput, ac.signal, {
                maxTokens: cfg.maxTokens ?? roleMaxTokens.organizer,
                temperature: roleTemperatures.organizer,
                timeoutSec,
                thinkingLevel,
                validate: (text) => organizePlanSchema.parse(jsonResult(text)),
                onActivity: (evt) => {
                  agentHandle?.onActivity(evt)
                  state.activity.phase = evt.phase
                  if (evt.thinkingChars !== undefined)
                    state.activity.thinkingChars = evt.thinkingChars
                  if (evt.outputChars !== undefined) state.activity.outputChars = evt.outputChars
                  if (evt.thinkingPreview !== undefined)
                    state.activity.thinkingPreview = evt.thinkingPreview
                  if (evt.log) pushEvent(evt.log)
                  else emitUpdate()
                },
              })
            const batchResult = this.gatewayPool
              ? await this.gatewayPool.run(cfg.gatewayId ?? cfg.url, cfg.maxConcurrency, execBatchAgent, ac.signal)
              : await execBatchAgent()
            batchPlans.push(batchResult.data)
            totalUsage = {
              input: totalUsage.input + batchResult.usage.input,
              output: totalUsage.output + batchResult.usage.output,
              cacheRead: totalUsage.cacheRead + batchResult.usage.cacheRead,
              cacheWrite: totalUsage.cacheWrite + batchResult.usage.cacheWrite,
              totalTokens: totalUsage.totalTokens + batchResult.usage.totalTokens,
            }
          }
          state.plan = resolveNoteSources(mergeOrganizePlans(batchPlans), input.files)
          state.usage = totalUsage
        }

        const finishedAt = Date.now()
        state.status = 'done'
        state.finishedAt = finishedAt
        state.activity.phase = 'done'
        state.activity.finishedAt = finishedAt
        state.stage = '归类完成，请核对后一键入库'
        pushEvent({ at: finishedAt, kind: 'done', text: '全部材料归类完成，等待作者核对入库' })
        agentHandle?.finish('done', {
          usage: state.usage,
          outputChars: state.activity.outputChars,
        })
      } catch (err) {
        const aborted = ac.signal.aborted
        const finishedAt = Date.now()
        state.status = 'failed'
        state.finishedAt = finishedAt
        state.error = aborted ? '作者已中止收件箱整理' : err instanceof Error ? err.message : String(err)
        state.activity.phase = aborted ? 'cancelled' : 'failed'
        state.activity.finishedAt = finishedAt
        state.stage = aborted ? '已中止整理' : '归类失败'
        pushEvent({ at: finishedAt, kind: 'error', text: state.error.slice(0, 120) })
        agentHandle?.finish(aborted ? 'cancelled' : 'failed', { error: state.error })
      } finally {
        if (sandbox) {
          sandbox.cleanup()
          this.activeSandboxes.delete(sandbox)
          pushEvent({ at: Date.now(), kind: 'done', text: '临时 Python 沙箱已销毁，无残留文件' })
        }
        this.controllers.delete(oid)
        emitUpdate()
      }
    })()

    return state
  }

  get(bookId: string, oid: string): OrganizeJobState {
    this.pruneJobs()
    const job = this.jobs.get(oid)
    if (!job || job.bookId !== bookId) fail(404, '整理任务不存在')
    return job
  }

  close() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    for (const ac of this.controllers.values()) ac.abort()
    this.controllers.clear()
    for (const sb of this.activeSandboxes) sb.cleanup()
    this.activeSandboxes.clear()
    this.jobs.clear()
  }
}
