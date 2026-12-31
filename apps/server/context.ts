import { wordCount, type Book } from './storage.js'
import {
  buildAliasMap,
  filterFacts,
  STYLE_FOCUS_PRESETS,
  type CharacterProfile,
  type Fact,
  type LoreProfile,
  type RecordFact,
  type Scene,
  type StyleReference,
} from './story.js'
import { fail, hash } from './util.js'

export function stripEmpty<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && !v.trim()) continue
    if (Array.isArray(v) && v.length === 0) continue
    out[k] = v
  }
  return out
}

export function compactFacts(
  records: (RecordFact & { chapterTitle?: string })[],
  maxCount = 80,
  focusText = '',
) {
  const latest = new Map<string, RecordFact & { chapterTitle?: string }>()
  const events: (RecordFact & { chapterTitle?: string })[] = []
  for (const f of records) {
    if (f.status === 'rejected') continue
    if (f.kind === 'event' || f.kind === 'disclosure') {
      events.push(f)
      continue
    }
    const owner = f.kind === 'possession' ? '' : f.subject
    latest.set(JSON.stringify([f.kind, owner, f.key]), f)
  }
  const active = [...latest.values()].filter((f) => f.action !== 'end')

  // Bucketed quota: never let accumulated historical events/disclosures push active character states,
  // possessions, or open_actions out of the context window in long novels (50+ chapters).
  let merged: (RecordFact & { chapterTitle?: string })[]
  if (active.length + events.length <= maxCount) {
    merged = [...active, ...events]
  } else {
    const activeBudget = Math.min(active.length, Math.max(1, Math.ceil(maxCount * 0.65)))
    const eventBudget = Math.max(0, maxCount - activeBudget)
    let pickedActive: (RecordFact & { chapterTitle?: string })[]
    if (active.length <= activeBudget) {
      pickedActive = active
    } else {
      const scored = active.map((f, idx) => {
        let score = 0
        if (f.kind === 'open_action') score += 100
        if (f.kind === 'possession' || f.kind === 'condition') score += 20
        if (focusText) {
          if (f.subject && focusText.includes(f.subject)) score += 40
          if (f.key && focusText.includes(f.key)) score += 30
        }
        return { f, idx, score }
      })
      const top = scored
        .sort((a, b) => b.score - a.score || b.idx - a.idx)
        .slice(0, activeBudget)
        .sort((a, b) => a.idx - b.idx)
        .map((x) => x.f)
      pickedActive = top
    }
    const pickedEvents = eventBudget > 0 ? events.slice(-eventBudget) : []
    merged = [...pickedActive, ...pickedEvents]
  }

  return merged.map((f) =>
    stripEmpty({
      id: f.id,
      chapter: f.chapterTitle ?? f.chapter,
      kind: f.kind,
      subject: f.subject,
      key: f.key,
      value: f.value,
      audience: f.audience === 'private' ? 'private' : undefined,
      day: f.day,
      status: f.status !== 'accepted' ? f.status : undefined,
      evidence: f.evidence.length > 100 ? f.evidence.slice(0, 100) + '…' : f.evidence,
    }),
  )
}

function excerptOutlineForVolume(outline: string, volumeName: string, maxChars: number): string {
  const text = outline.trim()
  if (!text || text.length <= maxChars) return text
  if (volumeName) {
    const idx = text.indexOf(volumeName)
    if (idx >= 0) {
      const headBudget = Math.min(1200, Math.floor(maxChars * 0.28))
      const windowBudget = maxChars - headBudget - 40
      const head = text.slice(0, headBudget)
      const start = Math.max(headBudget, idx - Math.floor(windowBudget * 0.25))
      const slice = text.slice(start, start + windowBudget)
      if (start <= headBudget) return text.slice(0, maxChars) + '…'
      return `${head}\n…（前文略，可用 search_book 检索完整总纲）…\n${slice}${start + windowBudget < text.length ? '…' : ''}`
    }
  }
  return text.slice(0, maxChars) + '…（总纲较长已截断，可用 search_book 按需检索）'
}

function buildRecentChapterDigests(book: Book, cid: string, limit = 5) {
  const earlier = book.earlier(cid)
  if (!earlier.length) return []
  const recent = earlier.slice(-limit)
  return recent
    .map((c) => {
      const outline = book.chapterOutline(c.id).trim()
      const summary = outline
        ? outline.slice(0, 180) + (outline.length > 180 ? '…' : '')
        : ''
      return stripEmpty({
        volume: c.volume,
        title: c.title,
        summary: summary || undefined,
      })
    })
    .filter((x) => Object.keys(x).length > 1)
}

export function buildPlannerPayload(
  book: Book,
  cid: string,
  params: {
    task: string
    intent: string
    scenes: Scene[]
    history: { author: string; reply: string }[]
    previous: string
    compactBudget?: number
  },
) {
  const ch = book.chapter(cid)
  const rawNotes = book.notes()
  // Omit writer-only style and empty notes fields; apply sane per-slot budgets for long novels
  // so 50k+ char master outlines never blow up prompt token limits.
  const notes = stripEmpty({
    world: rawNotes.world ? rawNotes.world.slice(0, 4000) : '',
    outline: rawNotes.outline ? excerptOutlineForVolume(rawNotes.outline, ch.volume, 5000) : '',
    characters: rawNotes.characters ? rawNotes.characters.slice(0, 3000) : '',
    notes: rawNotes.notes ? rawNotes.notes.slice(0, 2500) : '',
  })
  const volumeSummary = book.volumes().find((v) => v.name === ch.volume)?.summary ?? ''
  const chapterOutline = book.chapterOutline(cid)
  const allCharacters = book.characters().map(({ id: _id, version: _v, ...profile }) => profile)
  const allLore = book.lore().map(({ id: _id, version: _v, ...entry }) => entry)

  const focusText = [
    volumeSummary,
    chapterOutline,
    params.intent,
    params.previous.slice(-1200),
    ...params.scenes.flatMap((s) => [s.pov, s.goal, ...s.characters, ...s.topics, ...s.visible]),
  ].join(' ')
  const priorFacts = compactFacts(book.facts(cid), 80, focusText)
  const recentChapters = buildRecentChapterDigests(book, cid, 5)

  const budget = params.compactBudget ?? 14_000
  const rawSize =
    JSON.stringify(allCharacters).length +
    JSON.stringify(allLore).length +
    JSON.stringify(priorFacts).length

  const compactChar = (c: CharacterProfile) =>
    stripEmpty({
      name: c.name,
      aliases: c.aliases,
      role: c.role,
      faction: c.faction,
      status: c.status !== 'active' ? c.status : undefined,
      identity: c.identity,
    })
  const compactLore = (l: LoreProfile) =>
    stripEmpty({
      title: l.title,
      category: l.category,
      aliases: l.aliases,
      visibility: l.visibility,
      summary: l.summary || l.content.slice(0, 180),
    })

  const shouldCompact = rawSize > budget
  const characterCards = allCharacters.map((c) => {
    const mentioned =
      !shouldCompact || [c.name, ...c.aliases].some((n) => n && focusText.includes(n))
    return mentioned ? stripEmpty(c as unknown as Record<string, unknown>) : compactChar(c)
  })
  const lore = allLore.map((l) => {
    const mentioned =
      !shouldCompact || [l.title, ...l.aliases, ...l.tags].some((t) => t && focusText.includes(t))
    return mentioned ? stripEmpty(l as unknown as Record<string, unknown>) : compactLore(l)
  })

  // Trim discussion history smoothly (keep latest 8 turns, cap older replies).
  const trimmedHistory = params.history.slice(-8).map((h, i, arr) => ({
    author: h.author,
    reply: i < arr.length - 3 && h.reply.length > 600 ? h.reply.slice(0, 600) + '…' : h.reply,
  }))

  // Static book-level fields come FIRST to maximize LLM prompt-prefix cache hit rate;
  // volatile per-request fields (history, intent, task) come LAST.
  const payload: Record<string, unknown> = {
    notes,
  }
  if (volumeSummary) payload.volumeSummary = volumeSummary
  if (characterCards.length) payload.characterCards = characterCards
  if (lore.length) payload.lore = lore
  if (shouldCompact) {
    payload.assetHint =
      '未在当前章直接提及的人物与词条已自动压缩为索引，需要完整设定时请调用 get_character 或 get_lore。'
  }
  payload.chapterOutline = chapterOutline
  const chapterWordBudget = resolveChapterWordBudget(book, cid)
  if (chapterWordBudget) {
    payload.chapterWordBudget = {
      ...chapterWordBudget,
      guide: `本章基准 ${chapterWordBudget.target} 字，允许上下浮动 ${chapterWordBudget.tolerancePct}%（${chapterWordBudget.min}–${chapterWordBudget.max} 字）。请合理控制分场数量，并为每场填写 targetWords，使各场 targetWords 之和落在允许区间内。`,
    }
  }
  payload.priorFacts = priorFacts
  if (recentChapters.length) payload.recentChapters = recentChapters
  if (params.scenes.length) payload.scenes = params.scenes
  if (params.previous) payload.previous = params.previous.slice(-1800)
  if (trimmedHistory.length) payload.history = trimmedHistory
  payload.intent = params.intent
  payload.task = params.task
  return payload
}

export interface WordBudget {
  target: number
  tolerancePct: number
  min: number
  max: number
  source: 'chapter' | 'book'
}

export function resolveChapterWordBudget(book: Book, cid: string): WordBudget | null {
  const ch = book.chapter(cid)
  const meta = book.bookMeta()
  const target =
    ch.targetWords && ch.targetWords > 0
      ? ch.targetWords
      : meta.chapterTargetWords > 0
        ? meta.chapterTargetWords
        : 0
  if (!target) return null
  const tolerancePct = meta.chapterWordTolerance
  return {
    target,
    tolerancePct,
    min: Math.max(100, Math.round((target * (100 - tolerancePct)) / 100)),
    max: Math.round((target * (100 + tolerancePct)) / 100),
    source: ch.targetWords && ch.targetWords > 0 ? 'chapter' : 'book',
  }
}

export function resolveSceneWordBudget(
  book: Book,
  cid: string,
  scene: Scene,
  sceneCount = 1,
) {
  const chapterBudget = resolveChapterWordBudget(book, cid)
  const tolerancePct = chapterBudget?.tolerancePct ?? book.bookMeta().chapterWordTolerance
  const target =
    scene.targetWords && scene.targetWords > 0
      ? scene.targetWords
      : chapterBudget
        ? Math.max(150, Math.round(chapterBudget.target / Math.max(1, sceneCount)))
        : 0
  if (!target) return null
  return {
    target,
    tolerancePct,
    min: Math.max(100, Math.round((target * (100 - tolerancePct)) / 100)),
    max: Math.round((target * (100 + tolerancePct)) / 100),
    ...(chapterBudget
      ? {
          chapterTarget: chapterBudget.target,
          chapterMin: chapterBudget.min,
          chapterMax: chapterBudget.max,
        }
      : {}),
  }
}

export function buildContinuityAssets(
  book: Book,
  cid: string,
  text: string,
  scenes: Scene[],
  compactBudget = 12_000,
) {
  return prepareContinuityAssets(book, text, scenes, compactBudget)(text)
}

// Prepare one immutable snapshot for all parallel slices. Keep scene-only references
// (e.g. a narrator referred to as “我”) even when no slice names them explicitly.
function prepareContinuityAssets(book: Book, text: string, scenes: Scene[], budget: number) {
  const characters = book.characters()
  const lore = book.lore()
  const compact = JSON.stringify(characters).length + JSON.stringify(lore).length > budget
  const sceneFocus = scenes.flatMap(s => [s.pov, s.goal, ...s.characters, ...s.topics]).join(' ')
  const viewpoints = scenes.map(s => s.pov).join(' ')
  function prepareEntry(names: string[], full: Record<string, unknown>, brief: Record<string, unknown>) {
    const matches = (scope: string) => names.some(name => name && scope.includes(name))
    const detail = stripEmpty(full)
    const index = stripEmpty(brief)
    const always = !compact || matches(viewpoints) || (matches(sceneFocus) && !matches(text))
    return { matches, detail, index, always }
  }
  const cards = characters.map(({ id, version, _meta, ...c }) =>
    prepareEntry([c.name, ...c.aliases], c, {
      name: c.name, aliases: c.aliases, role: c.role, status: c.status,
      faction: c.faction, identity: c.identity,
    }),
  )
  const entries = lore.map(({ id, version, _meta, ...l }) =>
    prepareEntry([l.title, ...l.aliases, ...l.tags], l, {
      title: l.title, aliases: l.aliases, category: l.category, visibility: l.visibility,
      summary: l.summary || l.content.slice(0, 160),
    }),
  )
  return (focus: string) => {
    let compacted = false
    function select(entry: ReturnType<typeof prepareEntry>) {
      if (entry.always || entry.matches(focus)) return entry.detail
      compacted = true
      return entry.index
    }
    const characterCards = cards.map(select)
    const selectedLore = entries.map(select)
    return { characterCards, lore: selectedLore, compacted }
  }
}

export function reviewAssetsForChunks(book: Book, text: string, scenes: Scene[], chunked: boolean) {
  const select = prepareContinuityAssets(book, text, scenes, chunked ? 4000 : 12000)
  return (chunk: ReviewChunk) => {
    const { characterCards, lore, compacted } = select(chunk.contextBefore + chunk.text)
    return {
      characterCards,
      ...(lore.length ? { lore } : {}),
      ...(compacted ? {
        assetHint: '部分人物与词条仅提供索引，需要细节请调用 get_character、get_lore 或 get_chapter_excerpt 核实。',
      } : {}),
    }
  }
}

// Send column names once for long books. Short indexes stay self-describing.
export function compactChapterIndex<T extends Record<string, unknown>>(chapters: T[]) {
  if (chapters.length < 8) return chapters
  const columns = Object.keys(chapters[0])
  return { columns, rows: chapters.map(chapter => columns.map(key => chapter[key])) }
}

export function buildChiefPayload(
  book: Book,
  cid: string,
  params: {
    author: string
    scenes: Scene[]
    hasDraft: boolean
    task: string
  },
) {
  const ch = book.chapter(cid)
  const meta = book.bookMeta()
  const rawNotes = book.notes()
  const volumeSummary = book.volumes().find((v) => v.name === ch.volume)?.summary ?? ''
  const chapterIndex = book.chapterSummaries().map((c) => ({
    title: c.title,
    volume: c.volume,
    archive: c.archive,
    words: c.wordCount,
    scenes: c.sceneCount,
    hasOutline: c.hasOutline,
  }))
  const characterIndex = book.characters().map((c) =>
    stripEmpty({
      name: c.name,
      role: c.role,
      faction: c.faction,
      status: c.status !== 'active' ? c.status : undefined,
    }),
  )
  const loreIndex = book.lore().map((l) =>
    stripEmpty({
      title: l.title,
      category: l.category,
      visibility: l.visibility,
    }),
  )
  const chaptersById = new Map(book.chapters().map((c) => [c.id, c.title]))
  const chiefMemory = book.db
    .prepare(
      "SELECT chapter,input,result FROM runs WHERE kind='coordinate' AND status='done' ORDER BY rowid DESC LIMIT 8",
    )
    .all()
    .reverse()
    .map((r) => {
      const inp = JSON.parse(String(r.input))
      const res = r.result ? JSON.parse(String(r.result)) : {}
      return stripEmpty({
        chapter: chaptersById.get(String(r.chapter)) ?? '',
        author: String(inp.instruction ?? '').slice(0, 160),
        action: res.delegatedKind,
        brief: res.brief,
        reason: res.reason,
      })
    })

  // Static book-level overview FIRST (prefix-cache friendly across turns),
  // editorial memory & current request LAST.
  const payload: Record<string, unknown> = {
    book: stripEmpty({
      title: book.title,
      genre: meta.genre,
      synopsis: meta.synopsis,
      outline: rawNotes.outline ? excerptOutlineForVolume(rawNotes.outline, ch.volume, 4000) : undefined,
      worldSummary: rawNotes.world ? rawNotes.world.slice(0, 1500) : undefined,
    }),
    chapterIndex: compactChapterIndex(chapterIndex),
  }
  if (volumeSummary) payload.volumeSummary = volumeSummary
  if (characterIndex.length) payload.characterIndex = characterIndex
  if (loreIndex.length) payload.loreIndex = loreIndex
  if (chiefMemory.length) payload.chiefMemory = chiefMemory
  payload.chapter = ch.title
  payload.chapterOutline = book.chapterOutline(cid)
  const chapterWordBudget = resolveChapterWordBudget(book, cid)
  if (chapterWordBudget) payload.chapterWordBudget = chapterWordBudget
  payload.scenes = params.scenes
  payload.hasDraft = params.hasDraft
  payload.author = params.author
  payload.task = params.task
  return payload
}

export interface ResolvedReferenceChapter {
  bookId: string
  bookTitle: string
  chapterId: string
  chapterTitle: string
  volume: string
  source: 'revision' | 'draft'
  text: string
}

export type ReferenceChapterResolver = (
  bookId: string,
  chapterId: string,
) => ResolvedReferenceChapter | null

export interface WriterStyleReferenceItem {
  label: string
  focus: string
  excerpt: string
}

export interface StyleReferenceSummaryItem {
  bookId: string
  bookTitle: string
  chapterId: string
  chapterTitle: string
  source: 'revision' | 'draft'
  chars: number
  truncated: boolean
  focusTags: string[]
  customFocus: string
  excerptStart?: number
  excerptEnd?: number
}

export interface ResolvedStyleReferences {
  writerItems: WriterStyleReferenceItem[]
  focusHints: string[]
  summary: StyleReferenceSummaryItem[]
  missing: Array<{ bookId: string; chapterId: string; bookTitle: string; chapterTitle: string }>
}

const STYLE_FOCUS_MAP = new Map<string, { label: string; prompt: string }>(
  STYLE_FOCUS_PRESETS.flatMap((p) => [
    [p.key, { label: p.label, prompt: p.prompt }],
    [p.label, { label: p.label, prompt: p.prompt }],
  ]),
)

function trimExcerptOnBoundary(text: string, maxChars: number): { text: string; truncated: boolean } {
  const clean = text.trim()
  if (clean.length <= maxChars) return { text: clean, truncated: false }
  const slice = clean.slice(0, maxChars)
  const minKeep = Math.floor(maxChars * 0.6)
  const lastBreak = Math.max(
    slice.lastIndexOf('\n\n'),
    slice.lastIndexOf('\n'),
    slice.lastIndexOf('。'),
    slice.lastIndexOf('！'),
    slice.lastIndexOf('？'),
  )
  const cut = lastBreak >= minKeep ? slice.slice(0, lastBreak + 1).trimEnd() : slice.trimEnd()
  return { text: cut + '\n……（节选止）', truncated: true }
}

export function formatStyleReferenceFocus(focusTags: string[], customFocus: string): {
  focus: string
  shortLabel: string
} {
  const prompts: string[] = []
  const labels: string[] = []
  for (const rawTag of focusTags ?? []) {
    const tag = rawTag.trim()
    if (!tag) continue
    const preset = STYLE_FOCUS_MAP.get(tag)
    if (preset) {
      if (!prompts.includes(preset.prompt)) prompts.push(preset.prompt)
      if (!labels.includes(preset.label)) labels.push(preset.label)
    } else {
      if (!prompts.includes(tag)) prompts.push(tag)
      if (!labels.includes(tag)) labels.push(tag)
    }
  }
  const custom = (customFocus ?? '').trim()
  if (custom) {
    prompts.push(custom)
    labels.push(custom.slice(0, 24))
  }
  if (!prompts.length) {
    return {
      focus: '综合参照其文笔语感、句式节奏、描写密度与对白质感',
      shortLabel: '综合文风',
    }
  }
  return {
    focus: prompts.join('；'),
    shortLabel: labels.join(' · '),
  }
}

export function resolveEffectiveStyleRefConfigs(
  book: Book,
  cid?: string,
  overrideRefs?: StyleReference[],
): StyleReference[] {
  if (overrideRefs !== undefined) return overrideRefs
  if (cid) {
    try {
      const sb = book.storyboard(cid)
      if (sb.styleReferencesMode === 'none') return []
      if (sb.styleReferencesMode === 'custom') return sb.styleReferences ?? []
    } catch {
      // fall through to book defaults
    }
  }
  return book.bookMeta().styleReferences ?? []
}

export function resolveStyleReferences(
  book: Book,
  cid: string | undefined,
  overrideRefs: StyleReference[] | undefined,
  resolver?: ReferenceChapterResolver,
  opts: { maxTotalChars?: number; maxPerItemChars?: number } = {},
): ResolvedStyleReferences {
  const configs = resolveEffectiveStyleRefConfigs(book, cid, overrideRefs)
  if (!configs.length) {
    return { writerItems: [], focusHints: [], summary: [], missing: [] }
  }

  const maxTotalChars = opts.maxTotalChars ?? 9000
  const maxPerItemChars = opts.maxPerItemChars ?? 4000
  const fallbackResolver: ReferenceChapterResolver = (bid, chId) => {
    if (bid !== book.bookId) return null
    try {
      book.sync(chId)
      const ch = book.chapter(chId)
      const text = ch.revision ? book.revision(ch.revision) : book.draft(ch).text
      if (!text.trim()) return null
      return {
        bookId: book.bookId,
        bookTitle: book.title,
        chapterId: ch.id,
        chapterTitle: ch.title,
        volume: ch.volume,
        source: ch.revision ? 'revision' : 'draft',
        text,
      }
    } catch {
      return null
    }
  }
  const readRef = resolver ?? fallbackResolver

  const seen = new Set<string>()
  const writerItems: WriterStyleReferenceItem[] = []
  const focusHints: string[] = []
  const summary: StyleReferenceSummaryItem[] = []
  const missing: ResolvedStyleReferences['missing'] = []

  let remainingBudget = maxTotalChars
  for (const cfg of configs.slice(0, 5)) {
    const dedupeKey = `${cfg.bookId}:${cfg.chapterId}:${cfg.excerptStart ?? ''}:${cfg.excerptEnd ?? ''}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    if (remainingBudget < 200) break

    const loaded = readRef(cfg.bookId, cfg.chapterId)
    if (!loaded || !loaded.text.trim()) {
      missing.push({
        bookId: cfg.bookId,
        chapterId: cfg.chapterId,
        bookTitle: cfg.bookTitle || '',
        chapterTitle: cfg.chapterTitle || '',
      })
      continue
    }

    let rawExcerpt = loaded.text
    if (
      typeof cfg.excerptStart === 'number' &&
      typeof cfg.excerptEnd === 'number' &&
      cfg.excerptEnd > cfg.excerptStart &&
      cfg.excerptStart < loaded.text.length
    ) {
      const sliced = loaded.text.slice(cfg.excerptStart, Math.min(loaded.text.length, cfg.excerptEnd)).trim()
      if (sliced) rawExcerpt = sliced
    }

    const itemBudget = Math.min(maxPerItemChars, remainingBudget)
    const trimmed = trimExcerptOnBoundary(rawExcerpt, itemBudget)
    remainingBudget -= trimmed.text.length

    const { focus, shortLabel } = formatStyleReferenceFocus(cfg.focusTags, cfg.customFocus)
    const idx = writerItems.length + 1
    writerItems.push({
      label: `外部写作参考范例 #${idx}（仅学写法，非本书剧情）`,
      focus,
      excerpt: trimmed.text,
    })
    focusHints.push(`参考范例 #${idx}（${shortLabel}）：${focus}`)
    summary.push({
      bookId: loaded.bookId,
      bookTitle: loaded.bookTitle,
      chapterId: loaded.chapterId,
      chapterTitle: loaded.chapterTitle,
      source: loaded.source,
      chars: trimmed.text.length,
      truncated: trimmed.truncated,
      focusTags: cfg.focusTags ?? [],
      customFocus: cfg.customFocus ?? '',
      ...(cfg.excerptStart !== undefined ? { excerptStart: cfg.excerptStart } : {}),
      ...(cfg.excerptEnd !== undefined ? { excerptEnd: cfg.excerptEnd } : {}),
    })
  }

  return { writerItems, focusHints, summary, missing }
}

export interface PreloadedMaterialContext {
  records?: ReturnType<Book['facts']>
  cards?: ReturnType<Book['characters']>
  loreEntries?: ReturnType<Book['lore']>
  canonical?: Map<string, string>
  chapterBudget?: WordBudget | null
  tolerancePct?: number
  styleReferences?: WriterStyleReferenceItem[]
}

export function material(
  book: Book,
  cid: string,
  scene: Scene,
  day: number | null,
  extra: RecordFact[] = [],
  previousExcerpt = '',
  sceneCount?: number,
  preloaded?: PreloadedMaterialContext,
) {
  const records = preloaded?.records ?? book.facts(cid)
  const cards = preloaded?.cards ?? book.characters()
  const canonical = preloaded?.canonical ?? buildAliasMap(cards)
  const norm = (name: string) => canonical.get(name.trim()) ?? name.trim()
  const present = new Set([norm(scene.pov), ...scene.characters.map(norm)])

  // Strictly expose ONLY observable public traits to the writer. Never expose background/secrets/motivation/relationships.
  const characters = cards
    .filter((c) => present.has(c.name))
    .map((c) => {
      const entry: Record<string, unknown> = { name: c.name }
      if (c.aliases.length) entry.aliases = c.aliases
      if (c.identity.trim()) entry.identity = c.identity.trim()
      if (c.appearance.trim()) entry.appearance = c.appearance.trim()
      if (c.personality.trim()) entry.personality = c.personality.trim()
      const publicCustom = (c.customFields ?? [])
        .filter((f) => f.visibility !== 'secret' && f.label.trim() && f.value.trim())
        .map((f) => ({ label: f.label.trim(), value: f.value.trim() }))
      if (publicCustom.length) entry.customFields = publicCustom
      return entry
    })
    .filter((entry) => Object.keys(entry).length > 1)

  // Strictly expose ONLY public lore entries explicitly relevant to the scene's goal, topics, visible clues, or present characters.
  const terms = [scene.goal, ...scene.topics, ...scene.visible].join(' ')
  const allLore = preloaded?.loreEntries ?? book.lore()
  const lore = allLore
    .filter(
      (l) =>
        l.visibility === 'public' &&
        ([l.title, ...l.aliases, ...l.tags].some((k) => k.trim() && terms.includes(k.trim())) ||
          (l.relatedCharacters ?? []).some((rc) => rc.trim() && present.has(norm(rc)))),
    )
    .map((l) => ({
      title: l.title,
      category: l.category,
      summary: l.summary || l.content.slice(0, 300),
    }))

  const scenePack: Record<string, unknown> = {
    pov: scene.pov,
    time: scene.time,
    goal: scene.goal,
    characters: scene.characters,
    visible: scene.visible,
  }
  const count = sceneCount ?? Math.max(1, (JSON.parse(book.chapter(cid).scenes) as Scene[]).length)
  let wordBudget: ReturnType<typeof resolveSceneWordBudget>
  if (preloaded && 'chapterBudget' in preloaded) {
    const cb = preloaded.chapterBudget ?? null
    const tolerancePct = cb?.tolerancePct ?? preloaded.tolerancePct ?? 20
    const target =
      scene.targetWords && scene.targetWords > 0
        ? scene.targetWords
        : cb
          ? Math.max(150, Math.round(cb.target / Math.max(1, count)))
          : 0
    wordBudget = target
      ? {
          target,
          tolerancePct,
          min: Math.max(100, Math.round((target * (100 - tolerancePct)) / 100)),
          max: Math.round((target * (100 + tolerancePct)) / 100),
          ...(cb ? { chapterTarget: cb.target, chapterMin: cb.min, chapterMax: cb.max } : {}),
        }
      : null
  } else {
    wordBudget = resolveSceneWordBudget(book, cid, scene, count)
  }
  if (wordBudget) {
    scenePack.targetWords = wordBudget.target
    scenePack.wordBudget = {
      target: wordBudget.target,
      min: wordBudget.min,
      max: wordBudget.max,
      tolerancePct: wordBudget.tolerancePct,
      guide: `本场基准约 ${wordBudget.target} 字，允许范围 ${wordBudget.min}–${wordBudget.max} 字（±${wordBudget.tolerancePct}%），请紧扣该篇幅控制节奏。`,
    }
  }
  if (scene.tone?.trim()) scenePack.tone = scene.tone.trim()

  const pack: Record<string, unknown> = {
    scene: scenePack,
    facts: filterFacts([...records, ...extra], scene, day, canonical),
  }
  if (characters.length) pack.characters = characters
  if (lore.length) pack.lore = lore
  if (preloaded?.styleReferences?.length) pack.styleReferences = preloaded.styleReferences
  if (previousExcerpt.trim()) pack.previousExcerpt = previousExcerpt.trim()
  return pack as {
    scene: { pov: string; time: string; goal: string; characters: string[]; visible: string[] }
    facts: ReturnType<typeof filterFacts>
    characters?: Record<string, unknown>[]
    lore?: { title: string; category: string; summary: string }[]
    styleReferences?: WriterStyleReferenceItem[]
    previousExcerpt?: string
  }
}

export interface ReviseIssueInput {
  source: 'continuity' | 'editor'
  quote: string
  severity?: 'critical' | 'major' | 'minor'
  type?: string
  issue: string
  evidence?: string
  suggestion: string
  edit?: string
}

function collectIsolatedChapterContext(
  book: Book,
  cid: string,
  scenes: Scene[],
  days: (number | null)[],
  sourceText: string,
) {
  const sceneMaterials: Record<string, unknown>[] = []
  const charMap = new Map<string, Record<string, unknown>>()
  const loreMap = new Map<string, { title: string; category: string; summary: string }>()
  const usedSources = new Set<string>()

  const cards = book.characters()
  const loreEntries = book.lore()
  if (scenes.length) {
    const records = book.facts(cid)
    const canonical = buildAliasMap(cards)
    const chapterBudget = resolveChapterWordBudget(book, cid)
    const tolerancePct = chapterBudget?.tolerancePct ?? book.bookMeta().chapterWordTolerance
    const preloaded: PreloadedMaterialContext = {
      records,
      cards,
      loreEntries,
      canonical,
      chapterBudget,
      tolerancePct,
    }
    for (let i = 0; i < scenes.length; i++) {
      const pack = material(book, cid, scenes[i], days[i] ?? null, [], '', scenes.length, preloaded)
      sceneMaterials.push({
        index: i + 1,
        ...pack.scene,
        ...(pack.facts.length ? { facts: pack.facts } : {}),
      })
      for (const fact of pack.facts) usedSources.add(fact.source)
      for (const c of pack.characters ?? []) {
        const name = String(c.name ?? '')
        if (name && !charMap.has(name)) charMap.set(name, c)
      }
      for (const l of pack.lore ?? []) {
        if (l.title && !loreMap.has(l.title)) loreMap.set(l.title, l)
      }
    }
  }
  // Always supplement with public observable character traits and public lore mentioned in sourceText
  // (covers imported/auto-archived chapters whose scene markers lack detailed characters/topics),
  // while strictly keeping secrets/backgrounds isolated.
  for (const c of cards) {
    if (charMap.has(c.name)) continue
    const mentioned = [c.name, ...c.aliases].some((n) => n.trim() && sourceText.includes(n.trim()))
    if (!mentioned) continue
    const entry: Record<string, unknown> = { name: c.name }
    if (c.aliases.length) entry.aliases = c.aliases
    if (c.identity.trim()) entry.identity = c.identity.trim()
    if (c.appearance.trim()) entry.appearance = c.appearance.trim()
    if (c.personality.trim()) entry.personality = c.personality.trim()
    const publicCustom = (c.customFields ?? [])
      .filter((f) => f.visibility !== 'secret' && f.label.trim() && f.value.trim())
      .map((f) => ({ label: f.label.trim(), value: f.value.trim() }))
    if (publicCustom.length) entry.customFields = publicCustom
    if (Object.keys(entry).length > 1) charMap.set(c.name, entry)
  }
  for (const l of loreEntries) {
    if (l.visibility !== 'public' || loreMap.has(l.title)) continue
    const mentioned = [l.title, ...l.aliases, ...l.tags].some(
      (k) => k.trim() && sourceText.includes(k.trim()),
    )
    if (!mentioned) continue
    loreMap.set(l.title, {
      title: l.title,
      category: l.category,
      summary: l.summary || l.content.slice(0, 300),
    })
  }

  return { sceneMaterials, charMap, loreMap, usedSources }
}

export function buildChapterDraftPayload(
  book: Book,
  cid: string,
  scenes: Scene[],
  styleReferences: WriterStyleReferenceItem[],
) {
  const { sceneMaterials, charMap, loreMap, usedSources } = collectIsolatedChapterContext(
    book, cid, scenes, book.sceneDays(cid, scenes), '',
  )
  const payload = stripEmpty({
    scenes: sceneMaterials,
    characters: [...charMap.values()],
    lore: [...loreMap.values()],
    styleReferences,
    chapterWordBudget: resolveChapterWordBudget(book, cid),
    task: '按 scenes 顺序一次写完本章全部场景。每场只使用该场视角可知的信息，承接前场动作与状态，自然过渡。以 chapterWordBudget 为全章篇幅目标，分场字数仅供分配节奏。只输出完整章节正文，不附标题、场次编号、提纲或说明。',
  })
  return { payload, usedSources: [...usedSources] }
}

export function buildRevisionPayload(
  book: Book,
  cid: string,
  scenes: Scene[],
  days: (number | null)[],
  sourceText: string,
  issues: ReviseIssueInput[],
  instruction = '',
  styleReferences: WriterStyleReferenceItem[] = [],
) {
  const ch = book.chapter(cid)
  const chapterWordBudget = resolveChapterWordBudget(book, cid)
  const { sceneMaterials, charMap, loreMap, usedSources } = collectIsolatedChapterContext(
    book,
    cid,
    scenes,
    days,
    sourceText,
  )

  const reviewIssues = issues.map((item, idx) =>
    stripEmpty({
      index: idx + 1,
      source: item.source === 'continuity' ? '连续性审稿' : '文学审稿',
      severity: item.severity,
      type: item.type,
      quote: item.quote,
      issue: item.issue,
      evidence: item.evidence,
      suggestion: item.suggestion,
      edit: item.edit,
    }),
  )

  const actualWords = wordCount(sourceText)
  let wordDirective = ''
  if (chapterWordBudget) {
    if (actualWords < chapterWordBudget.min) {
      const gap = Math.max(100, chapterWordBudget.target - actualWords)
      wordDirective = `【篇幅硬约束】当前原稿约 ${actualWords} 字，低于设定字数区间（${chapterWordBudget.min}–${chapterWordBudget.max} 字，基准约 ${chapterWordBudget.target} 字，约差 ${gap} 字）。请在落实修订的同时，顺带通过充实具体动作细节、环境感官质感、人物对白交锋与场景张力自然扩足篇幅，使最终成品字数一次性落入 ${chapterWordBudget.min}–${chapterWordBudget.max} 字区间（贴近 ${chapterWordBudget.target} 字），严禁空洞比喻、同义反复或注水凑字。`
    } else if (actualWords > chapterWordBudget.max) {
      const excess = Math.max(100, actualWords - chapterWordBudget.target)
      wordDirective = `【篇幅硬约束】当前原稿约 ${actualWords} 字，超出设定字数区间（${chapterWordBudget.min}–${chapterWordBudget.max} 字，基准约 ${chapterWordBudget.target} 字，约超出 ${excess} 字）。请在落实修订的同时，删减重复解释、冗长心理铺垫与拖沓过渡来收紧节奏，使最终成品字数一次性落回 ${chapterWordBudget.min}–${chapterWordBudget.max} 字区间（贴近 ${chapterWordBudget.target} 字），完整保留核心事件与人物神韵。`
    } else {
      wordDirective = `【篇幅约束】当前原稿约 ${actualWords} 字，已位于设定区间（${chapterWordBudget.min}–${chapterWordBudget.max} 字，基准约 ${chapterWordBudget.target} 字）。重写后请保持成品字数稳定落在该区间内并贴近 ${chapterWordBudget.target} 字，切勿因修改导致字数大幅缩水或过度膨胀。`
    }
  }

  const isDirectRevision = reviewIssues.length === 0
  const baseTask = isDirectRevision
    ? `请以本章现有${ch.revision ? '定稿' : '工作稿'}正文为底本，严格落实作者的修订要求（authorInstruction），输出修订后的完整章节正文。保留未被要求改动的情节顺序、人物状态、事实依据与视角边界；不要只输出局部修改片段，也不要附带任何说明或回复，直接输出可直接替换正文的完整章节文本。`
    : '根据审稿确认的问题清单，对本章全文进行一次性完整重写。逐条落实所有已勾选的修订问题，通盘理顺段落顺序、场景衔接、视角边界与叙事节奏；保留原稿未被质疑的有效情节，不要只输出局部片段，也不要附带说明或审稿回复，只输出可直接替换工作稿的完整章节正文。'

  // Static chapter/world context FIRST for prefix-cache friendliness; dynamic task & review issues LAST.
  const payload: Record<string, unknown> = {
    chapter: ch.title,
  }
  if (sceneMaterials.length) payload.scenes = sceneMaterials
  if (charMap.size) payload.characters = [...charMap.values()]
  if (loreMap.size) payload.lore = [...loreMap.values()]
  if (styleReferences.length) payload.styleReferences = styleReferences
  payload.draft = sourceText
  if (chapterWordBudget) {
    payload.chapterWordBudget = {
      ...chapterWordBudget,
      actualWords,
      status:
        actualWords < chapterWordBudget.min
          ? 'under'
          : actualWords > chapterWordBudget.max
            ? 'over'
            : 'ok',
      guide: wordDirective,
    }
  }
  if (reviewIssues.length) payload.reviewIssues = reviewIssues
  if (instruction.trim()) payload.authorInstruction = instruction.trim()
  payload.task = wordDirective ? `${baseTask}\n\n${wordDirective}` : baseTask

  return { payload, usedSources: [...usedSources] }
}

export function buildLengthAdjustPayload(
  book: Book,
  cid: string,
  scenes: Scene[],
  days: (number | null)[],
  sourceText: string,
  budget: WordBudget,
  actualWords: number,
  mode: 'expand' | 'condense',
  instruction = '',
  styleReferences: WriterStyleReferenceItem[] = [],
) {
  const ch = book.chapter(cid)
  const { sceneMaterials, charMap, loreMap, usedSources } = collectIsolatedChapterContext(
    book,
    cid,
    scenes,
    days,
    sourceText,
  )
  const deltaWords =
    mode === 'expand'
      ? Math.max(100, budget.target - actualWords)
      : Math.max(100, actualWords - budget.target)

  const task =
    mode === 'expand'
      ? `请将本章现有正文（当前约 ${actualWords} 字）自然扩写至目标字数区间 ${budget.min}–${budget.max} 字（基准目标约 ${budget.target} 字，约需净增 ${deltaWords} 字）。通过充实动作细节、环境感官、人物对白交锋、停顿留白与场景张力来丰满篇幅，严禁空洞比喻、同义反复或 AI 腔注水，也不得违背原有情节脉络、人物设定与视角边界。直接输出完整章节正文，不附任何解释、标题或字数说明。`
      : `请将本章现有正文（当前约 ${actualWords} 字）精准精简至目标字数区间 ${budget.min}–${budget.max} 字（基准目标约 ${budget.target} 字，约需净减 ${deltaWords} 字）。通过删减重复解释、冗长心理铺垫、无效修饰与拖沓过渡来收紧节奏、提高叙事密度，完整保留所有核心事件、伏笔线索、物品交接、视角信息差与人物神韵，切忌写成大纲提要。直接输出完整章节正文，不附任何解释、标题或字数说明。`

  // Static chapter/world context FIRST for prefix-cache friendliness; volatile adjustment directive LAST.
  const payload: Record<string, unknown> = {
    chapter: ch.title,
  }
  if (sceneMaterials.length) payload.scenes = sceneMaterials
  if (charMap.size) payload.characters = [...charMap.values()]
  if (loreMap.size) payload.lore = [...loreMap.values()]
  if (styleReferences.length) payload.styleReferences = styleReferences
  payload.draft = sourceText
  payload.lengthAdjust = {
    mode,
    actualWords,
    target: budget.target,
    min: budget.min,
    max: budget.max,
    tolerancePct: budget.tolerancePct,
    suggestedDelta: mode === 'expand' ? deltaWords : -deltaWords,
  }
  payload.chapterWordBudget = {
    ...budget,
    guide: `最终成品字数请务必落在 ${budget.min}–${budget.max} 字之间，并尽量贴近基准 ${budget.target} 字。`,
  }
  if (instruction.trim()) payload.authorInstruction = instruction.trim()
  payload.task = task

  return { payload, usedSources: [...usedSources] }
}
export function available(book: Book, cid: string) {
  book.syncUpTo(cid)
  const missing = book.earlier(cid).filter((c) => c.archive !== 'ready')
  if (missing.length) fail(409, '请先归档或重建：' + missing.map((c) => c.title).join('、'))
}
export function sourceStamp(book: Book, cid: string) {
  book.syncUpTo(cid)
  return hash(
    JSON.stringify(book.earlier(cid).map((c) => [c.id, c.revision, c.archive, c.endDay])) +
      JSON.stringify(book.facts(cid)),
  )
}
export function buildArchiveSources(
  records: RecordFact[],
  text: string,
  characters: Pick<CharacterProfile, 'name' | 'aliases'>[] = [],
  maxCount = 48,
) {
  const canonical = buildAliasMap(characters)
  const aliasesByCanonical = new Map<string, string[]>()
  for (const c of characters) {
    aliasesByCanonical.set(c.name, [c.name, ...(c.aliases ?? []).filter((a) => a.trim())])
  }
  const norm = (name: string) => canonical.get(name.trim()) ?? name.trim()

  const latest = new Map<string, RecordFact>()
  const events: RecordFact[] = []
  for (const f of records) {
    if (f.status !== 'accepted') continue
    if (f.kind === 'event' || f.kind === 'disclosure') {
      events.push(f)
      continue
    }
    const subj = norm(f.subject)
    const owner = f.kind === 'possession' ? '' : subj
    latest.set(JSON.stringify([f.kind, owner, f.key]), f)
  }

  const matchesText = (f: RecordFact) => {
    if (f.subject && text.includes(f.subject)) return true
    const canon = norm(f.subject)
    if (canon && text.includes(canon)) return true
    const aliases = aliasesByCanonical.get(canon)
    if (aliases?.some((a) => a && text.includes(a))) return true
    return f.topics.some((t) => t.trim() && text.includes(t.trim()))
  }

  const activeStates = [...latest.values()].filter((f) => f.action !== 'end' && matchesText(f))
  const matchedEvents = events.filter(matchesText)

  const stateBudget = Math.min(
    activeStates.length,
    Math.max(Math.floor(maxCount * 0.7), maxCount - matchedEvents.length),
  )
  const selectedStates = activeStates.slice(-stateBudget)
  const eventBudget = Math.max(0, maxCount - selectedStates.length)
  const selectedEvents = matchedEvents.slice(-eventBudget)

  return [...selectedStates, ...selectedEvents].map((f) => ({
    id: f.id,
    state: f.value,
    subject: f.subject,
  }))
}

const PUNCT_MAP: Record<string, string> = {
  '“': '"',
  '”': '"',
  '「': '"',
  '」': '"',
  '『': '"',
  '』': '"',
  '‘': "'",
  '’': "'",
  '，': ',',
  '。': '.',
  '！': '!',
  '？': '?',
  '：': ':',
  '；': ';',
  '（': '(',
  '）': ')',
  '—': '-',
  '–': '-',
  '－': '-',
  '、': ',',
}

export interface NormalizedTextIndex {
  norm: string
  map: number[]
}

function buildNormalizedTextIndex(text: string, normalizePunct: boolean): NormalizedTextIndex {
  let norm = ''
  const map: number[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (/\s/.test(ch)) continue
    norm += normalizePunct ? (PUNCT_MAP[ch] ?? ch) : ch
    map.push(i)
  }
  return { norm, map }
}

function findNormalizedSpan(
  text: string,
  target: string,
  normalizePunct: boolean,
  indexCache?: { raw?: NormalizedTextIndex; punct?: NormalizedTextIndex },
): string | null {
  let needle = ''
  for (let i = 0; i < target.length; i++) {
    const ch = target[i]
    if (/\s/.test(ch)) continue
    needle += normalizePunct ? (PUNCT_MAP[ch] ?? ch) : ch
  }
  if (needle.length < 4) return null
  let indexed: NormalizedTextIndex
  if (indexCache) {
    if (normalizePunct) {
      indexed = indexCache.punct ??= buildNormalizedTextIndex(text, true)
    } else {
      indexed = indexCache.raw ??= buildNormalizedTextIndex(text, false)
    }
  } else {
    indexed = buildNormalizedTextIndex(text, normalizePunct)
  }
  const idx = indexed.norm.indexOf(needle)
  if (idx < 0) return null
  return text.slice(indexed.map[idx], indexed.map[idx + needle.length - 1] + 1)
}

export interface ArchiveSegment {
  id?: string
  start: string
  time: string
  pov: string
}

function findSegmentStartInText(
  text: string,
  rawStart: string,
  fromIndex: number,
): { pos: number; len: number } | null {
  const slice = text.slice(fromIndex)
  if (!rawStart || !slice) return null

  const exact = slice.indexOf(rawStart)
  if (exact >= 0) return { pos: fromIndex + exact, len: rawStart.length }

  const cleaned = rawStart
    .trim()
    .replace(/^[「『“"'《]+|[」』”"'》]+$/g, '')
    .replace(/(?:……|\.{3,}|…)+$/g, '')
    .trim()
  if (!cleaned) return null

  if (cleaned.length >= 2) {
    const cleanIdx = slice.indexOf(cleaned)
    if (cleanIdx >= 0) return { pos: fromIndex + cleanIdx, len: cleaned.length }
  }

  for (const normalizePunct of [false, true]) {
    const span = findNormalizedSpan(slice, cleaned, normalizePunct)
    if (span) {
      const idx = slice.indexOf(span)
      if (idx >= 0) return { pos: fromIndex + idx, len: span.length }
    }
  }

  const noSpace = cleaned.replace(/\s+/g, '')
  for (const prefixLen of [16, 10, 6]) {
    if (noSpace.length <= prefixLen) continue
    const prefix = noSpace.slice(0, prefixLen)
    const span = findNormalizedSpan(slice, prefix, true)
    if (span) {
      const idx = slice.indexOf(span)
      if (idx >= 0) return { pos: fromIndex + idx, len: span.length }
    }
  }

  return null
}

export function resolveArchiveSegments(
  text: string,
  segments: ArchiveSegment[],
): { segments: ArchiveSegment[]; starts: number[] } {
  const resolvedSegments: ArchiveSegment[] = []
  const starts: number[] = []
  let cursor = 0
  let missedCount = 0

  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]
    const hit = findSegmentStartInText(text, s.start, cursor)
    if (i === 0) {
      if (!hit) {
        fail(422, `场景开头与定稿不匹配，未在正文找到首场开头：「${s.start.slice(0, 40)}」`)
      }
      const leading = text.slice(0, hit.pos).trim()
      if (leading.length > 160) {
        fail(
          422,
          `第一场开头偏离正文起始位置过多（前文漏掉 ${leading.length} 字），请从正文首句开始`,
        )
      }
      resolvedSegments.push(s)
      starts.push(leading ? 0 : hit.pos)
      cursor = hit.pos + Math.max(1, hit.len)
      continue
    }

    if (hit && hit.pos > (starts.at(-1) ?? -1)) {
      resolvedSegments.push(s)
      starts.push(hit.pos)
      cursor = hit.pos + Math.max(1, hit.len)
    } else {
      missedCount++
    }
  }

  if (
    segments.length >= 2 &&
    missedCount > 0 &&
    resolvedSegments.length < Math.ceil(segments.length / 2)
  ) {
    fail(
      422,
      `场景开头与定稿不匹配（${segments.length} 个分场中有 ${missedCount} 处开头无法在正文定位）`,
    )
  }

  return { segments: resolvedSegments, starts }
}

export function findVerbatimEvidence(
  text: string,
  evidence: string,
  indexCache?: { raw?: NormalizedTextIndex; punct?: NormalizedTextIndex },
): string | null {
  if (!evidence) return null
  if (text.includes(evidence)) return evidence
  const trimmed = evidence.trim()
  if (!trimmed) return null
  if (text.includes(trimmed)) return trimmed
  const trimmedCompact = findNormalizedSpan(text, trimmed, false, indexCache)
  if (trimmedCompact) return trimmedCompact
  const trimmedPunct = findNormalizedSpan(text, trimmed, true, indexCache)
  if (trimmedPunct) return trimmedPunct
  const stripped = trimmed.replace(/^[「『“"'《]+|[」』”"'》]+$/g, '').trim()
  if (stripped.length >= 2 && text.includes(stripped)) return stripped
  const compactMatch = findNormalizedSpan(text, stripped, false, indexCache)
  if (compactMatch) return compactMatch
  const punctMatch = findNormalizedSpan(text, stripped, true, indexCache)
  if (punctMatch) return punctMatch
  const ellipsisParts = stripped
    .split(/(?:……|\.{3,}|…)/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4)
  if (ellipsisParts.length >= 2) {
    const head = findVerbatimEvidence(text, ellipsisParts[0], indexCache)
    if (head) {
      const headPos = text.indexOf(head)
      const tailZone = text.slice(headPos + head.length, headPos + 400)
      const tail = findVerbatimEvidence(tailZone, ellipsisParts[ellipsisParts.length - 1])
      if (tail) {
        const tailEnd = headPos + head.length + tailZone.indexOf(tail) + tail.length
        const span = text.slice(headPos, tailEnd)
        if (span.length <= 400) return span
      }
    }
  }
  return null
}
export interface ReviewChunk {
  index: number
  total: number
  start: number
  end: number
  text: string
  contextBefore: string
}

export function splitReviewChunks(
  text: string,
  options: {
    thresholdChars?: number
    targetChunkChars?: number
    maxChunkChars?: number
    contextChars?: number
  } = {},
): ReviewChunk[] {
  const threshold = options.thresholdChars ?? 5000
  const target = options.targetChunkChars ?? 3800
  const maxChars = options.maxChunkChars ?? 4600
  const contextChars = options.contextChars ?? 260

  if (text.length <= threshold) {
    return [{ index: 0, total: 1, start: 0, end: text.length, text, contextBefore: '' }]
  }

  const spans: { start: number; end: number }[] = []
  let cursor = 0
  const minStep = Math.max(800, Math.floor(target * 0.6))

  const pickSplitPos = (from: number, ideal: number, limit: number): number => {
    const windowStart = Math.min(from + minStep, limit)
    const slice = text.slice(windowStart, limit)

    const bestMatch = (re: RegExp): number => {
      let best = -1
      let bestDist = Infinity
      for (const m of slice.matchAll(re)) {
        const pos = windowStart + (m.index ?? 0) + m[0].length
        if (pos <= from || pos > limit) continue
        const dist = Math.abs(pos - ideal)
        if (dist < bestDist) {
          bestDist = dist
          best = pos
        }
      }
      return best
    }

    const paraBreak = bestMatch(/\n\s*\n/g)
    if (paraBreak > from) return paraBreak

    const lineBreak = bestMatch(/\n/g)
    if (lineBreak > from) return lineBreak

    const sentenceBreak = bestMatch(/[。！？!?…]+[”’」』）】》"']*/g)
    if (sentenceBreak > from) return sentenceBreak

    return Math.min(limit, Math.max(from + 1, ideal))
  }

  while (cursor < text.length) {
    if (text.length - cursor <= maxChars) {
      spans.push({ start: cursor, end: text.length })
      break
    }
    const end = pickSplitPos(cursor, cursor + target, Math.min(text.length, cursor + maxChars))
    spans.push({ start: cursor, end })
    cursor = end
  }

  if (spans.length >= 2) {
    const last = spans[spans.length - 1]
    const prev = spans[spans.length - 2]
    if (last.end - last.start < 1000 && last.end - prev.start <= maxChars + 1000) {
      prev.end = last.end
      spans.pop()
    }
  }

  const total = spans.length
  return spans.map((sp, index) => ({
    index,
    total,
    start: sp.start,
    end: sp.end,
    text: text.slice(sp.start, sp.end),
    contextBefore:
      index === 0 ? '' : text.slice(Math.max(0, sp.start - contextChars), sp.start).trim(),
  }))
}

export interface ArchivePart {
  scene: string
  text: string
  day: number | null
}

/**
 * Partition chapter scene parts into bounded extraction units for archivist calls.
 * - Short chapters stay in a single call to minimize overhead.
 * - Long chapters (>= thresholdChars) or single oversized scenes (> maxChunkChars) are
 *   packed / sub-chunked on paragraph boundaries so each archivist call stays compact and
 *   can run concurrently without hitting maxTokens truncation or repair loops.
 */
export function buildArchiveExtractionUnits(
  parts: ArchivePart[],
  options: {
    thresholdChars?: number
    targetChunkChars?: number
    maxChunkChars?: number
  } = {},
): ArchivePart[][] {
  if (!parts.length) return []
  const threshold = options.thresholdChars ?? 3500
  const target = options.targetChunkChars ?? 3200
  const maxChars = options.maxChunkChars ?? 4000
  const totalChars = parts.reduce((sum, p) => sum + p.text.length, 0)

  if (totalChars < threshold && parts.every((p) => p.text.length <= maxChars)) {
    return [parts]
  }

  const units: ArchivePart[][] = []
  let bucket: ArchivePart[] = []
  let bucketChars = 0

  const flushBucket = () => {
    if (bucket.length) {
      units.push(bucket)
      bucket = []
      bucketChars = 0
    }
  }

  for (const part of parts) {
    if (part.text.length > maxChars) {
      flushBucket()
      const subChunks = splitReviewChunks(part.text, {
        thresholdChars: maxChars,
        targetChunkChars: target,
        maxChunkChars: maxChars,
        contextChars: 0,
      })
      for (const chunk of subChunks) {
        units.push([{ scene: part.scene, text: chunk.text, day: part.day }])
      }
      continue
    }
    if (bucket.length > 0 && bucketChars + part.text.length > target) {
      flushBucket()
    }
    bucket.push(part)
    bucketChars += part.text.length
  }
  flushBucket()

  return units.length ? units : [parts]
}

/**
 * Split an archive extraction unit into two smaller halves on scene or paragraph boundaries.
 * Used as automatic self-healing fallback when a chunk triggers runaway thinking or timeout.
 */
export function splitArchiveUnitInHalf(unit: ArchivePart[]): ArchivePart[][] | null {
  if (!unit.length) return null
  if (unit.length >= 2) {
    const mid = Math.ceil(unit.length / 2)
    return [unit.slice(0, mid), unit.slice(mid)]
  }
  const only = unit[0]
  const text = only.text
  if (text.length < 800) return null
  const ideal = Math.floor(text.length / 2)
  const minPos = Math.floor(text.length * 0.3)
  const maxPos = Math.ceil(text.length * 0.7)
  const slice = text.slice(minPos, maxPos)

  const pickNearest = (re: RegExp): number => {
    let best = -1
    let bestDist = Infinity
    for (const m of slice.matchAll(re)) {
      const pos = minPos + (m.index ?? 0) + m[0].length
      if (pos <= minPos || pos >= maxPos) continue
      const dist = Math.abs(pos - ideal)
      if (dist < bestDist) {
        bestDist = dist
        best = pos
      }
    }
    return best
  }

  let splitAt = pickNearest(/\n\s*\n/g)
  if (splitAt < 0) splitAt = pickNearest(/\n/g)
  if (splitAt < 0) splitAt = pickNearest(/[。！？!?…]+[”’」』）】》"']*/g)
  if (splitAt < 0) splitAt = ideal

  const left = text.slice(0, splitAt)
  const right = text.slice(splitAt)
  if (!left.trim() || !right.trim()) return null
  return [
    [{ scene: only.scene, text: left, day: only.day }],
    [{ scene: only.scene, text: right, day: only.day }],
  ]
}

export const SINGLE_PASS_ARCHIVE_MAX_CHARS = 4500

export function buildArchiveExistingAssets(
  characters: ReturnType<Book['characters']>,
  lore: ReturnType<Book['lore']>,
  scopeText: string,
) {
  const clip = (s: string, max: number) => {
    const trimmed = s.trim()
    return trimmed.length > max ? trimmed.slice(0, max) + '…' : trimmed
  }
  const matchedCharacters = characters
    .filter((c) => [c.name, ...c.aliases].some((n) => n.trim() && scopeText.includes(n.trim())))
    .slice(0, 24)
    .map((c) =>
      stripEmpty({
        name: c.name,
        aliases: c.aliases,
        role: c.role,
        faction: clip(c.faction, 120),
        status: c.status,
        identity: clip(c.identity, 180),
        appearance: clip(c.appearance, 180),
        personality: clip(c.personality, 180),
        motivation: clip(c.motivation, 180),
        relationships: clip(c.relationships, 180),
        background: clip(c.background, 180),
        customFields: (c.customFields ?? [])
          .filter((f) => f.label.trim())
          .map((f) => ({ label: f.label.trim(), value: clip(f.value, 160), visibility: f.visibility })),
      }),
    )
  const matchedLore = lore
    .filter((l) => [l.title, ...l.aliases].some((n) => n.trim() && scopeText.includes(n.trim())))
    .slice(0, 24)
    .map((l) =>
      stripEmpty({
        title: l.title,
        category: l.category,
        aliases: l.aliases,
        visibility: l.visibility,
        summary: clip(l.summary, 200),
        content: clip(l.content, 260),
      }),
    )
  return { characters: matchedCharacters, lore: matchedLore }
}

export function buildSinglePassArchivePrompt(factFormatText: string): string {
  return (
    '一次性完成按实际正文分场与正史/资产抽取，快速扫读并直接输出紧凑 JSON 对象（无需冗长推演）：' +
    '{"segments":[{"id":"s1","start":"该场开头逐字引文（直接复制该场前10~25字，不加省略号）","time":"正文支持的日期或相对时间，不明填未知","pov":"视角人物"}],' +
    '"facts":[...],"uses":[{"source":"前文状态ID","quote":"本章实际依赖该状态的逐字原句"}],' +
    '"proposals":[可选，用于新建重要人物/关键设定，或根据本章实际剧情覆盖更新 existingAssets 中已有的人物/物品/地点/势力/规则设定；每章最多6条，无变化则省略或[]]}。' +
    'segments 第一项从正文首句开始，仅在明确时间跳转、地点切换或视角切换处分场，每项 id 依次为 s1、s2…。' +
    'facts 中每项的 scene 填写对应的 segment id（如 "s1"），字段规则：' +
    factFormatText +
    ' proposals 每项 {kind:"character"|"lore",mode:"create"|"update",reason:理由,evidence:正文逐字依据,data:{人物含name及变更字段如identity/faction/status/appearance/personality/motivation/relationships/background/customFields等，其中customFields为[{label:"已有或新增自定义条目名",value:"最新内容",visibility:"public"|"secret"}]；词条含title及变更字段如category/summary/content/visibility等}}。更新已有设定时 data 只填确实发生变化的最新字段值（可直接覆盖过时旧值，含 existingAssets 中人物已建的空或已有 customFields；更新已有 customFields 时保持原 label 且勿将 secret 误改为 public），未变化字段省略。前文索引仅用于关联，不充当新事实的证据。'
  )
}

export function markConflictingFactsPending(records: RecordFact[]): void {
  if (records.length < 2) return
  const valuesByKey = new Map<string, Set<string>>()
  for (const f of records) {
    const key = `${f.scene}\0${f.kind}\0${f.subject}\0${f.key}`
    let set = valuesByKey.get(key)
    if (!set) {
      set = new Set<string>()
      valuesByKey.set(key, set)
    }
    set.add(f.value)
  }
  for (const f of records) {
    const key = `${f.scene}\0${f.kind}\0${f.subject}\0${f.key}`
    if ((valuesByKey.get(key)?.size ?? 0) > 1) {
      f.status = 'pending'
    }
  }
}

export function verifyFacts(
  facts: Fact[],
  parts: { scene: string; text: string; day: number | null }[],
  chapter: string,
  revision: string,
): RecordFact[] {
  const verified: RecordFact[] = []
  const unmatched: Fact[] = []
  const partByScene = new Map(parts.map((p) => [p.scene, p]))
  const partOrder = new Map(parts.map((p, i) => [p.scene, i]))
  const normCaches = new Map<string, { raw?: NormalizedTextIndex; punct?: NormalizedTextIndex }>()
  const getCache = (partText: string) => {
    let c = normCaches.get(partText)
    if (!c) {
      c = {}
      normCaches.set(partText, c)
    }
    return c
  }
  for (const f of facts) {
    let part = partByScene.get(f.scene)
    let matched = part ? findVerbatimEvidence(part.text, f.evidence, getCache(part.text)) : null
    if (!matched) {
      for (const candidate of parts) {
        if (candidate === part) continue
        const hit = findVerbatimEvidence(candidate.text, f.evidence, getCache(candidate.text))
        if (hit) {
          part = candidate
          matched = hit
          break
        }
      }
    }
    if (!part || !matched) {
      unmatched.push(f)
      continue
    }
    const ambiguous = f.kind === 'temporary' && part.day === null
    verified.push({
      ...f,
      scene: part.scene,
      evidence: matched,
      id: hash(
        JSON.stringify([
          chapter,
          revision,
          part.scene,
          f.kind,
          f.subject,
          f.key,
          f.value,
          matched,
        ]),
      ),
      chapter,
      revision,
      day: part.day,
      status: f.certainty === 'explicit' && !ambiguous ? 'accepted' : 'pending',
    })
  }
  if (unmatched.length > 0) {
    const tolerable =
      verified.length >= 3 && unmatched.length <= 2 && unmatched.length / facts.length <= 0.25
    if (!tolerable) {
      fail(
        422,
        '归档证据与场景原文不符，未在原文中找到逐字依据：「' +
          unmatched[0].evidence.slice(0, 60) +
          '」',
      )
    }
  }
  return verified.sort(
    (a, b) => (partOrder.get(a.scene) ?? 0) - (partOrder.get(b.scene) ?? 0),
  )
}
