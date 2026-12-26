import { isDeepStrictEqual as equal } from 'node:util'
import {
  buildAliasMap,
  characterSchema,
  loreSchema,
  mergeCharacterCustomFields,
  normalizeProposalData,
  type AssetAuditLogRecord,
  type CharacterCustomFieldPatch,
  type CharacterProfile,
  type LoreProfile,
  type ProposalItem,
  type RecordFact,
} from './story.js'
import type { Book } from './storage.js'
import { fail, id, transaction, uid } from './util.js'

const BYSTANDER_PATTERN =
  /^(?:路人|甲|乙|丙|丁|某人|无名|匿名|小二|店小二|掌柜|伙计|门房|侍卫|护卫|衙役|兵丁|士兵|车夫|船夫|老汉|妇人|女子|男子|少年|孩童|老者|黑衣人|蒙面人|刺客|来人|众人|旁人|宾客|茶客|食客|侍女|丫鬟|小厮|仆人|下人)(?:[甲乙丙丁戊己\d一二三四五六七八九十]*)$/

export function isLikelyBystander(data: Record<string, unknown>): boolean {
  const name = String(data.name ?? '').trim()
  if (!name || name.length < 2) return true
  if (BYSTANDER_PATTERN.test(name)) return true
  const role = String(data.role ?? 'supporting')
  if (role === 'protagonist' || role === 'major' || role === 'antagonist') return false
  // Filter generic one-word roles or unnamed placeholders
  if (/^(?:某|一位|一名|几个|若干|未知)/.test(name)) return true
  if (role === 'other') {
    const infoLen = [data.identity, data.appearance, data.personality, data.motivation, data.background]
      .map((x) => String(x ?? '').trim().length)
      .reduce((a, b) => a + b, 0)
    if (infoLen < 12) return true
  }
  return false
}

export interface AutoMergeReport {
  charactersCreated: number
  charactersUpdated: number
  charactersSkippedBystander: number
  loreCreated: number
  loreUpdated: number
  factsAccepted: number
  auditLogIds: string[]
}

function mergeArrayUnion(existing: string[], incoming: unknown): string[] {
  const add = Array.isArray(incoming) ? incoming.map((x) => String(x ?? '').trim()).filter(Boolean) : []
  return [...new Set([...existing, ...add])]
}

interface MergeContext {
  chapterTitle?: string
  characters?: ReturnType<Book['characters']>
  lore?: ReturnType<Book['lore']>
  /**
   * When true (default), incoming non-empty fields from actual chapter text overwrite existing
   * values (including previously author-edited fields), while omitted/empty incoming fields are
   * preserved and full before/after snapshots are logged for one-click rollback.
   * When false (e.g. blueprint initialization with overwriteExisting=false), only empty non-locked
   * fields are filled.
   */
  overwriteExisting?: boolean
}

/**
 * Merge a single character proposal automatically into the book's character library,
 * with alias canonicalization and full audit logging for one-click rollback.
 */
export function autoMergeCharacter(
  book: Book,
  cid: string,
  revision: string,
  rawInput: Record<string, unknown>,
  ctx?: MergeContext,
): { action: 'create' | 'update' | 'skipped'; cardId?: string; auditLogId?: string } {
  const cards = ctx?.characters ?? book.characters()
  const aliasMap = buildAliasMap(cards)
  const rawName = String(rawInput.name ?? rawInput.title ?? '').trim()
  if (!rawName) return { action: 'skipped' }

  const canonicalName = aliasMap.get(rawName) ?? rawName
  let existing = cards.find(
    (c) =>
      c.name === canonicalName ||
      c.name === rawName ||
      c.aliases.includes(rawName) ||
      (Array.isArray(rawInput.aliases) &&
        rawInput.aliases.some((a) => {
          const s = String(a ?? '').trim()
          return s && (c.name === s || c.aliases.includes(s))
        })),
  )
  if (!existing) {
    const normRaw = normalizeAssetName(rawName)
    if (normRaw.length >= 2) {
      const normHits = cards.filter(
        (c) =>
          normalizeAssetName(c.name) === normRaw ||
          c.aliases.some((a) => normalizeAssetName(a) === normRaw),
      )
      if (normHits.length === 1) existing = normHits[0]
    }
  }

  const now = Date.now()
  const allowOverwrite = ctx?.overwriteExisting ?? true

  if (existing) {
    const manualLocked = new Set<string>(existing._meta?.manualFields ?? [])
    const patch = normalizeProposalData('character', rawInput, true)
    const { id: existingId, version: existingVersion, ...beforeProfile } = existing
    const next: CharacterProfile = { ...beforeProfile }
    let changed = false

    // Array fields: union deduplication
    if (allowOverwrite || !manualLocked.has('aliases')) {
      const extraAliases = [
        ...(Array.isArray(patch.aliases) ? patch.aliases.map(String) : []),
        ...(rawName !== existing.name ? [rawName] : []),
      ].filter((a) => a && a !== existing.name)
      const mergedAliases = mergeArrayUnion(existing.aliases, extraAliases)
      if (mergedAliases.length !== existing.aliases.length) {
        next.aliases = mergedAliases
        changed = true
      }
    }
    if ((allowOverwrite || !manualLocked.has('tags')) && Array.isArray(patch.tags) && patch.tags.length) {
      const mergedTags = mergeArrayUnion(existing.tags, patch.tags)
      if (mergedTags.length !== existing.tags.length) {
        next.tags = mergedTags
        changed = true
      }
    }

    // Text fields: overwrite with actual incoming updates when allowOverwrite is enabled;
    // empty/omitted incoming values never erase existing content.
    const textFields = [
      'faction',
      'identity',
      'appearance',
      'personality',
      'motivation',
      'relationships',
      'background',
    ] as const
    for (const field of textFields) {
      if (!allowOverwrite && manualLocked.has(field)) continue
      const incoming = typeof patch[field] === 'string' ? (patch[field] as string).trim() : ''
      if (!incoming) continue
      if (allowOverwrite ? incoming !== existing[field].trim() : !existing[field].trim()) {
        next[field] = incoming
        changed = true
      }
    }

    // Role update (only when explicitly supplied in patch, never accidentally demoting protagonist to 'other')
    if (
      allowOverwrite &&
      typeof patch.role === 'string' &&
      patch.role !== existing.role &&
      !(existing.role === 'protagonist' && patch.role === 'other')
    ) {
      next.role = patch.role as CharacterProfile['role']
      changed = true
    }

    // Custom fields: merge/overwrite by label when provided
    if (
      (allowOverwrite || !manualLocked.has('customFields')) &&
      Array.isArray(patch.customFields) &&
      patch.customFields.length
    ) {
      const mergedCustom = mergeCharacterCustomFields(
        existing.customFields,
        patch.customFields as CharacterCustomFieldPatch[],
        allowOverwrite,
      )
      if (!equal(mergedCustom, existing.customFields)) {
        next.customFields = mergedCustom
        changed = true
      }
    }

    // Status update
    if (typeof patch.status === 'string' && patch.status !== existing.status) {
      if (allowOverwrite) {
        next.status = patch.status as CharacterProfile['status']
        changed = true
      } else if (
        !manualLocked.has('status') &&
        existing.status === 'active' &&
        (patch.status === 'deceased' || patch.status === 'inactive')
      ) {
        next.status = patch.status as CharacterProfile['status']
        changed = true
      }
    }

    if (!changed) return { action: 'skipped', cardId: existingId }

    next._meta = {
      ...(existing._meta ?? { manualFields: [] }),
      manualFields: [...manualLocked],
      lastAutoUpdatedChapter: cid,
      lastAutoUpdatedAt: now,
    }
    const validated = characterSchema.parse(next)
    const saved = book.saveCharacter(existingId, validated, existingVersion, { trackManual: false })
    if (ctx?.characters) {
      const idx = ctx.characters.findIndex((c) => c.id === existingId)
      if (idx >= 0) ctx.characters[idx] = saved
    }
    const log = book.addAuditLog({
      chapter: cid,
      revision,
      assetKind: 'character',
      assetId: existingId,
      action: 'update',
      before: beforeProfile as unknown as Record<string, unknown>,
      after: validated as unknown as Record<string, unknown>,
      chapterTitle: ctx?.chapterTitle,
    })
    return { action: 'update', cardId: existingId, auditLogId: log.id }
  }

  // Create new character card — filter out one-off bystanders
  const normalized = normalizeProposalData('character', rawInput, false)
  if (isLikelyBystander(normalized)) {
    return { action: 'skipped' }
  }

  const cardId = id()
  const profile = characterSchema.parse({
    ...normalized,
    _meta: {
      manualFields: [],
      autoCreatedChapter: cid,
      lastAutoUpdatedChapter: cid,
      lastAutoUpdatedAt: now,
    },
  })
  const saved = book.saveCharacter(cardId, profile, '', { trackManual: false })
  if (ctx?.characters) ctx.characters.push(saved)
  const log = book.addAuditLog({
    chapter: cid,
    revision,
    assetKind: 'character',
    assetId: cardId,
    action: 'create',
    before: null,
    after: profile as unknown as Record<string, unknown>,
    chapterTitle: ctx?.chapterTitle,
  })
  return { action: 'create', cardId, auditLogId: log.id }
}

/**
 * Merge a single lore entry (item, location, faction, rule, term, plot) automatically into
 * the book's lore vault, with alias matching and full audit logging for one-click rollback.
 */
export function autoMergeLore(
  book: Book,
  cid: string,
  revision: string,
  rawInput: Record<string, unknown>,
  ctx?: MergeContext,
): { action: 'create' | 'update' | 'skipped'; loreId?: string; auditLogId?: string } {
  const entries = ctx?.lore ?? book.lore()
  const rawTitle = String(rawInput.title ?? rawInput.name ?? '').trim()
  if (!rawTitle) return { action: 'skipped' }

  let existing = entries.find(
    (l) =>
      l.title === rawTitle ||
      l.aliases.includes(rawTitle) ||
      (Array.isArray(rawInput.aliases) &&
        rawInput.aliases.some((a) => {
          const s = String(a ?? '').trim()
          return s && (l.title === s || l.aliases.includes(s))
        })),
  )
  if (!existing) {
    const normRaw = normalizeAssetName(rawTitle)
    if (normRaw.length >= 2) {
      const normHits = entries.filter(
        (l) =>
          normalizeAssetName(l.title) === normRaw ||
          l.aliases.some((a) => normalizeAssetName(a) === normRaw),
      )
      if (normHits.length === 1) existing = normHits[0]
    }
  }

  const now = Date.now()
  const allowOverwrite = ctx?.overwriteExisting ?? true

  if (existing) {
    const manualLocked = new Set<string>(existing._meta?.manualFields ?? [])
    const patch = normalizeProposalData('lore', rawInput, true)
    const { id: existingId, version: existingVersion, ...beforeProfile } = existing
    const next: LoreProfile = { ...beforeProfile }
    let changed = false

    if (allowOverwrite || !manualLocked.has('aliases')) {
      const extraAliases = [
        ...(Array.isArray(patch.aliases) ? patch.aliases.map(String) : []),
        ...(rawTitle !== existing.title ? [rawTitle] : []),
      ].filter((a) => a && a !== existing.title)
      const merged = mergeArrayUnion(existing.aliases, extraAliases)
      if (merged.length !== existing.aliases.length) {
        next.aliases = merged
        changed = true
      }
    }
    if ((allowOverwrite || !manualLocked.has('tags')) && Array.isArray(patch.tags) && patch.tags.length) {
      const merged = mergeArrayUnion(existing.tags, patch.tags)
      if (merged.length !== existing.tags.length) {
        next.tags = merged
        changed = true
      }
    }
    if (
      (allowOverwrite || !manualLocked.has('relatedCharacters')) &&
      Array.isArray(patch.relatedCharacters) &&
      patch.relatedCharacters.length
    ) {
      const merged = mergeArrayUnion(existing.relatedCharacters, patch.relatedCharacters)
      if (merged.length !== existing.relatedCharacters.length) {
        next.relatedCharacters = merged
        changed = true
      }
    }
    for (const field of ['summary', 'content'] as const) {
      if (!allowOverwrite && manualLocked.has(field)) continue
      const incoming = typeof patch[field] === 'string' ? (patch[field] as string).trim() : ''
      if (!incoming) continue
      if (allowOverwrite ? incoming !== existing[field].trim() : !existing[field].trim()) {
        next[field] = incoming
        changed = true
      }
    }
    if (typeof patch.category === 'string' && patch.category !== existing.category && patch.category !== 'other') {
      if (allowOverwrite || (!manualLocked.has('category') && existing.category === 'other')) {
        next.category = patch.category as LoreProfile['category']
        changed = true
      }
    }
    if (allowOverwrite && typeof patch.visibility === 'string' && patch.visibility !== existing.visibility) {
      next.visibility = patch.visibility as LoreProfile['visibility']
      changed = true
    }

    if (!changed) return { action: 'skipped', loreId: existingId }

    next._meta = {
      ...(existing._meta ?? { manualFields: [] }),
      manualFields: [...manualLocked],
      lastAutoUpdatedChapter: cid,
      lastAutoUpdatedAt: now,
    }
    const validated = loreSchema.parse(next)
    const saved = book.saveLore(existingId, validated, existingVersion, { trackManual: false })
    if (ctx?.lore) {
      const idx = ctx.lore.findIndex((l) => l.id === existingId)
      if (idx >= 0) ctx.lore[idx] = saved
    }
    const log = book.addAuditLog({
      chapter: cid,
      revision,
      assetKind: 'lore',
      assetId: existingId,
      action: 'update',
      before: beforeProfile as unknown as Record<string, unknown>,
      after: validated as unknown as Record<string, unknown>,
      chapterTitle: ctx?.chapterTitle,
    })
    return { action: 'update', loreId: existingId, auditLogId: log.id }
  }

  const normalized = normalizeProposalData('lore', rawInput, false)
  const loreId = id()
  const entry = loreSchema.parse({
    ...normalized,
    _meta: {
      manualFields: [],
      autoCreatedChapter: cid,
      lastAutoUpdatedChapter: cid,
      lastAutoUpdatedAt: now,
    },
  })
  const saved = book.saveLore(loreId, entry, '', { trackManual: false })
  if (ctx?.lore) ctx.lore.push(saved)
  const log = book.addAuditLog({
    chapter: cid,
    revision,
    assetKind: 'lore',
    assetId: loreId,
    action: 'create',
    before: null,
    after: entry as unknown as Record<string, unknown>,
    chapterTitle: ctx?.chapterTitle,
  })
  return { action: 'create', loreId, auditLogId: log.id }
}

/**
 * Automatically merge extracted proposals & facts on chapter completion (Stage 5),
 * bypassing manual proposal inbox approval while keeping full auditability & rollback.
 */
export function autoMergeChapterAssets(
  book: Book,
  cid: string,
  revision: string,
  proposals: ProposalItem[],
  facts: RecordFact[] = [],
  opts: { autoAcceptInferredFacts?: boolean; overwriteExisting?: boolean } = {},
): AutoMergeReport {
  const report: AutoMergeReport = {
    charactersCreated: 0,
    charactersUpdated: 0,
    charactersSkippedBystander: 0,
    loreCreated: 0,
    loreUpdated: 0,
    factsAccepted: 0,
    auditLogIds: [],
  }

  const chRow = book.db.prepare('SELECT title FROM chapters WHERE id=?').get(cid) as
    | { title: string }
    | undefined
  const chapterTitle = String(chRow?.title ?? '')
  const mergeCtx: MergeContext = {
    chapterTitle,
    characters: proposals.some((p) => p.kind === 'character') ? book.characters() : undefined,
    lore: proposals.some((p) => p.kind === 'lore') ? book.lore() : undefined,
    overwriteExisting: opts.overwriteExisting ?? true,
  }

  for (const item of proposals) {
    try {
      if (item.kind === 'character') {
        const res = autoMergeCharacter(book, cid, revision, item.data, mergeCtx)
        if (res.action === 'create') report.charactersCreated++
        else if (res.action === 'update') report.charactersUpdated++
        else if (isLikelyBystander(item.data)) report.charactersSkippedBystander++
        if (res.auditLogId) report.auditLogIds.push(res.auditLogId)
      } else {
        const res = autoMergeLore(book, cid, revision, item.data, mergeCtx)
        if (res.action === 'create') report.loreCreated++
        else if (res.action === 'update') report.loreUpdated++
        if (res.auditLogId) report.auditLogIds.push(res.auditLogId)
      }
    } catch {
      // Never fail chapter archive due to one malformed extracted asset item
    }
  }

  const acceptInferred = opts.autoAcceptInferredFacts ?? true
  // Identify conflicting facts (same scene+kind+subject+key with >1 distinct value) so they ALWAYS remain pending for author review.
  const valuesByKey = new Map<string, Set<string>>()
  for (const f of facts) {
    const k = `${f.scene}\0${f.kind}\0${f.subject}\0${f.key}`
    let s = valuesByKey.get(k)
    if (!s) {
      s = new Set<string>()
      valuesByKey.set(k, s)
    }
    s.add(f.value)
  }
  const isConflicting = (f: RecordFact) =>
    (valuesByKey.get(`${f.scene}\0${f.kind}\0${f.subject}\0${f.key}`)?.size ?? 0) > 1
  const eligibleFacts = facts.filter((f) => {
    if (f.status === 'accepted') return true
    if (!acceptInferred || f.status !== 'pending') return false
    // Never auto-accept uncertain facts, ambiguous temporary facts without a story day, or conflicting facts.
    if (f.certainty === 'uncertain') return false
    if (f.kind === 'temporary' && f.day === null) return false
    if (isConflicting(f)) return false
    return true
  })
  if (eligibleFacts.length) {
    const updateFactStmt = book.db.prepare("UPDATE facts SET status='accepted', data=? WHERE id=?")
    transaction(book.db, () => {
      for (const f of eligibleFacts) {
        if (f.status !== 'accepted') {
          f.status = 'accepted'
          updateFactStmt.run(JSON.stringify(f), f.id)
        }
        report.factsAccepted++
        const log = book.addAuditLog({
          chapter: cid,
          revision,
          assetKind: 'fact',
          assetId: f.id,
          action: 'create',
          before: null,
          after: { ...f },
          chapterTitle,
        })
        report.auditLogIds.push(log.id)
      }
    })
  }

  return report
}

/**
 * Normalize an asset name/title for fuzzy duplicate detection (strips whitespace,
 * parenthetical annotations like （少年） / (旧版) / 【隐藏】, and separator punctuation).
 */
export function normalizeAssetName(raw: string): string {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  const withoutParens = s
    .replace(/[（(【\[][^）)\]】]{1,24}[）)\]】]/g, '')
    .trim()
  const base = withoutParens || s
  return base
    .replace(/[\s·•・—–\-_：:、,，.。/\\|'"“”‘’「」『』《》〈〉]+/g, '')
    .toLowerCase()
}

function charBigrams(s: string): Set<string> {
  const out = new Set<string>()
  if (s.length < 2) {
    if (s) out.add(s)
    return out
  }
  for (let i = 0; i < s.length - 1; i++) {
    out.add(s.slice(i, i + 2))
  }
  return out
}

function bigramDice(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return 0
  const sa = charBigrams(a)
  const sb = charBigrams(b)
  let inter = 0
  for (const g of sa) {
    if (sb.has(g)) inter++
  }
  return (2 * inter) / (sa.size + sb.size)
}

export interface SuspectedDuplicateGroup {
  ids: string[]
  names: string[]
  reason: string
}

/**
 * Compute lightweight lexical/alias similarity hints across existing assets so the Chief Agent
 * never overlooks subtle duplicates even in books with 100+ characters or lore entries.
 */
export function findSuspectedDuplicateGroups(
  items: Array<{ id: string; primaryName: string; aliases: string[] }>,
): SuspectedDuplicateGroup[] {
  if (items.length < 2) return []
  const normalizedSets = items.map((item) => {
    const norms = new Set<string>()
    for (const raw of [item.primaryName, ...(item.aliases ?? [])]) {
      const n = normalizeAssetName(raw)
      if (n) norms.add(n)
    }
    return {
      primaryNorm: normalizeAssetName(item.primaryName),
      norms,
    }
  })

  const parent = items.map((_, i) => i)
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]]
      x = parent[x]
    }
    return x
  }
  const union = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }

  const pairReasons = new Map<number, Set<string>>()
  const addReason = (root: number, reason: string) => {
    let set = pairReasons.get(root)
    if (!set) {
      set = new Set()
      pairReasons.set(root, set)
    }
    set.add(reason)
  }

  const exactEdges: Array<[number, number, string]> = []
  const fuzzyPairs: Array<[number, number, string]> = []
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = normalizedSets[i]
      const b = normalizedSets[j]
      let exactMatch = false
      for (const na of a.norms) {
        if (b.norms.has(na)) {
          exactMatch = true
          break
        }
      }
      if (exactMatch) {
        union(i, j)
        exactEdges.push([i, j, '规范化名称或别名重合'])
        continue
      }
      if (a.primaryNorm && b.primaryNorm) {
        const shorter = a.primaryNorm.length <= b.primaryNorm.length ? a.primaryNorm : b.primaryNorm
        const longer = a.primaryNorm.length <= b.primaryNorm.length ? b.primaryNorm : a.primaryNorm
        if (shorter.length >= 2 && longer.includes(shorter) && shorter.length / longer.length >= 0.5) {
          fuzzyPairs.push([i, j, '名称存在包含/微调关系'])
        } else if (shorter.length >= 2 && bigramDice(a.primaryNorm, b.primaryNorm) >= 0.55) {
          fuzzyPairs.push([i, j, '名称高度相似'])
        }
      }
    }
  }

  for (const [i, , reason] of exactEdges) {
    addReason(find(i), reason)
  }

  const clusters = new Map<number, number[]>()
  for (let i = 0; i < items.length; i++) {
    const r = find(i)
    const list = clusters.get(r) ?? []
    list.push(i)
    clusters.set(r, list)
  }

  const groups: SuspectedDuplicateGroup[] = []
  const emittedPairs = new Set<string>()
  for (const [root, idxs] of clusters) {
    if (idxs.length < 2) continue
    groups.push({
      ids: idxs.map((i) => items[i].id),
      names: idxs.map((i) => items[i].primaryName),
      reason: [...(pairReasons.get(root) ?? [])].join(' / ') || '规范化名称或别名重合',
    })
    for (let a = 0; a < idxs.length; a++) {
      for (let b = a + 1; b < idxs.length; b++) {
        emittedPairs.add(`${Math.min(idxs[a], idxs[b])}:${Math.max(idxs[a], idxs[b])}`)
      }
    }
  }
  for (const [i, j, reason] of fuzzyPairs) {
    const pairKey = `${Math.min(i, j)}:${Math.max(i, j)}`
    if (emittedPairs.has(pairKey)) continue
    emittedPairs.add(pairKey)
    groups.push({
      ids: [items[i].id, items[j].id],
      names: [items[i].primaryName, items[j].primaryName],
      reason,
    })
  }
  return groups
}

function mergeDistinctText(parts: string[], maxLen: number): string {
  const unique: string[] = []
  for (const raw of parts) {
    const t = raw.trim()
    if (!t) continue
    if (unique.some((u) => u === t || u.includes(t))) continue
    const replacedIdx = unique.findIndex((u) => t.includes(u))
    if (replacedIdx >= 0) unique[replacedIdx] = t
    else unique.push(t)
  }
  return unique.join('\n').slice(0, maxLen)
}

export interface MergeCharactersInput {
  targetId: string
  sourceIds: string[]
  mergedProfile?: Record<string, unknown>
  syncReferences?: boolean
  reason?: string
}

export interface MergeCharactersResult {
  targetId: string
  finalName: string
  absorbedIds: string[]
  absorbedNames: string[]
  aliases: string[]
  syncedLoreCount: number
  syncedFactCount: number
  auditLogId: string
}

/**
 * Deeply merge one or more duplicate character cards into a primary target character card,
 * preserving aliases, fusing fields without loss, optionally syncing lore/facts references,
 * and recording a full reversible audit log entry.
 */
export function mergeCharacters(book: Book, input: MergeCharactersInput): MergeCharactersResult {
  const allCards = book.characters()
  const findCard = (key: string) => {
    const q = String(key ?? '').trim()
    if (!q) return undefined
    return allCards.find((c) => c.id === q) ?? allCards.find((c) => c.name.trim() === q)
  }

  const target = findCard(input.targetId)
  if (!target) fail(404, `未找到要保留的主人物卡「${input.targetId}」`)

  const sourceMap = new Map<string, (typeof allCards)[number]>()
  for (const rawKey of input.sourceIds ?? []) {
    const hit = findCard(rawKey)
    if (!hit) fail(404, `未找到要合并的重复人物卡「${rawKey}」`)
    if (hit.id === target.id) continue
    sourceMap.set(hit.id, hit)
  }
  const sources = [...sourceMap.values()]
  if (!sources.length) fail(400, '至少需要指定 1 张不同于主卡的重复人物卡进行合并')

  const patch =
    input.mergedProfile && typeof input.mergedProfile === 'object'
      ? normalizeProposalData('character', input.mergedProfile, true)
      : {}

  const finalName =
    typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : target.name.trim()

  const rawAliases = [
    ...target.aliases,
    ...(target.name.trim() !== finalName ? [target.name.trim()] : []),
    ...sources.flatMap((s) => [s.name.trim(), ...s.aliases]),
    ...(Array.isArray(patch.aliases) ? patch.aliases.map(String) : []),
  ]
    .map((a) => a.trim())
    .filter((a) => a && a !== finalName)
  const finalAliases = [...new Set(rawAliases)].slice(0, 20)

  const rawTags = [
    ...target.tags,
    ...sources.flatMap((s) => s.tags),
    ...(Array.isArray(patch.tags) ? patch.tags.map(String) : []),
  ]
    .map((t) => t.trim())
    .filter(Boolean)
  const finalTags = [...new Set(rawTags)].slice(0, 20)

  const rolePriority: Record<CharacterProfile['role'], number> = {
    protagonist: 0,
    antagonist: 1,
    major: 2,
    supporting: 3,
    other: 4,
  }
  const bestRole = [target.role, ...sources.map((s) => s.role)].sort(
    (a, b) => rolePriority[a] - rolePriority[b],
  )[0]
  const finalRole = (typeof patch.role === 'string' ? patch.role : bestRole) as CharacterProfile['role']

  const finalStatus = (
    typeof patch.status === 'string' ? patch.status : target.status
  ) as CharacterProfile['status']

  const finalFaction =
    (typeof patch.faction === 'string' && patch.faction.trim()) ||
    target.faction.trim() ||
    sources.find((s) => s.faction.trim())?.faction.trim() ||
    ''

  const fuseField = (field: 'identity' | 'appearance' | 'personality' | 'motivation' | 'relationships' | 'background', maxLen: number) => {
    const override = typeof patch[field] === 'string' ? (patch[field] as string).trim() : ''
    if (override) return override.slice(0, maxLen)
    return mergeDistinctText([target[field], ...sources.map((s) => s[field])], maxLen)
  }

  let mergedCustom = [...target.customFields]
  for (const src of sources) {
    mergedCustom = mergeCharacterCustomFields(mergedCustom, src.customFields, false)
  }
  if (Array.isArray(patch.customFields) && patch.customFields.length) {
    mergedCustom = mergeCharacterCustomFields(
      mergedCustom,
      patch.customFields as CharacterCustomFieldPatch[],
      true,
    )
  }

  const manualFields = new Set<string>([
    ...(target._meta?.manualFields ?? []),
    ...sources.flatMap((s) => s._meta?.manualFields ?? []),
  ])

  const now = Date.now()
  const { id: targetId, version: targetVersion, ...beforeTarget } = target
  const nextProfile = characterSchema.parse({
    name: finalName,
    aliases: finalAliases,
    role: finalRole,
    faction: finalFaction.slice(0, 240),
    status: finalStatus,
    tags: finalTags,
    identity: fuseField('identity', 1000),
    appearance: fuseField('appearance', 12000),
    personality: fuseField('personality', 12000),
    motivation: fuseField('motivation', 12000),
    relationships: fuseField('relationships', 12000),
    background: fuseField('background', 20000),
    customFields: mergedCustom,
    _meta: {
      ...(target._meta ?? { manualFields: [] }),
      manualFields: [...manualFields].slice(0, 40),
      lastAutoUpdatedAt: now,
    },
  })

  const removedSnapshots = sources.map((src) => {
    const { id: srcId, version: _v, ...profile } = src
    return { id: srcId, profile }
  })

  const syncedLore: Array<{ loreId: string; prevRelated: string[] }> = []
  const syncedFacts: Array<{ factId: string; prevSubject: string }> = []

  // 1. Update SQLite references (proposals, facts, scene_spans.pov) atomically BEFORE deleting source files
  const oldNames = new Set<string>(
    [
      ...(target.name.trim() !== finalName ? [target.name.trim()] : []),
      ...sources.map((s) => s.name.trim()),
    ].filter((n) => n && n !== finalName),
  )

  transaction(book.db, () => {
    const repointStmt = book.db.prepare(
      "UPDATE asset_proposals SET target_id=? WHERE kind='character' AND status='pending' AND target_id=?",
    )
    for (const src of sources) {
      repointStmt.run(targetId, src.id)
    }
    if (input.syncReferences !== false && oldNames.size > 0) {
      const factRows = book.db.prepare('SELECT id, data FROM facts').all() as Array<{
        id: string
        data: string
      }>
      const updateFactStmt = book.db.prepare('UPDATE facts SET data=? WHERE id=?')
      for (const row of factRows) {
        try {
          const parsed = JSON.parse(String(row.data)) as Record<string, unknown>
          const subj = typeof parsed.subject === 'string' ? parsed.subject.trim() : ''
          if (subj && oldNames.has(subj)) {
            syncedFacts.push({ factId: String(row.id), prevSubject: subj })
            parsed.subject = finalName
            updateFactStmt.run(JSON.stringify(parsed), String(row.id))
          }
        } catch {
          // ignore malformed historical row
        }
      }
      const updateSpanPov = book.db.prepare('UPDATE scene_spans SET pov=? WHERE pov=?')
      for (const oldName of oldNames) {
        updateSpanPov.run(finalName, oldName)
      }
    }
  })

  // 2. Update lore.relatedCharacters
  if (input.syncReferences !== false && oldNames.size > 0) {
    for (const entry of book.lore()) {
      if (!entry.relatedCharacters.some((rc) => oldNames.has(rc.trim()))) continue
      const nextRelated = [
        ...new Set(
          entry.relatedCharacters.map((rc) => (oldNames.has(rc.trim()) ? finalName : rc.trim())),
        ),
      ]
        .filter(Boolean)
        .slice(0, 30)
      if (!equal(nextRelated, entry.relatedCharacters)) {
        const { id: loreId, version: loreVer, ...loreFields } = entry
        syncedLore.push({ loreId, prevRelated: [...entry.relatedCharacters] })
        book.saveLore(
          loreId,
          loreSchema.parse({ ...loreFields, relatedCharacters: nextRelated }),
          loreVer,
          { trackManual: false },
        )
      }
    }
  }

  // 3. Save merged target card first, then remove absorbed source cards
  book.saveCharacter(targetId, nextProfile, targetVersion, { trackManual: false })
  for (const src of sources) {
    book.deleteCharacter(src.id)
  }

  const absorbedNames = sources.map((s) => s.name)
  const auditLog = book.addAuditLog({
    chapter: '',
    revision: 'chief_merge',
    assetKind: 'character',
    assetId: targetId,
    action: 'merge',
    before: {
      target: beforeTarget as unknown as Record<string, unknown>,
      removed: removedSnapshots,
      syncedLore,
      syncedFacts,
    },
    after: {
      ...(nextProfile as unknown as Record<string, unknown>),
      mergedFrom: absorbedNames,
      ...(input.reason?.trim() ? { mergeReason: input.reason.trim() } : {}),
    },
    chapterTitle: '主编资产合并',
  })

  return {
    targetId,
    finalName,
    absorbedIds: sources.map((s) => s.id),
    absorbedNames,
    aliases: finalAliases,
    syncedLoreCount: syncedLore.length,
    syncedFactCount: syncedFacts.length,
    auditLogId: auditLog.id,
  }
}

export interface MergeLoreInput {
  targetId: string
  sourceIds: string[]
  mergedEntry?: Record<string, unknown>
  reason?: string
}

export interface MergeLoreResult {
  targetId: string
  finalTitle: string
  absorbedIds: string[]
  absorbedTitles: string[]
  aliases: string[]
  auditLogId: string
}

/**
 * Deeply merge one or more duplicate lore entries into a primary target lore entry,
 * preserving secret visibility boundaries, absorbing old titles as aliases,
 * and recording a full reversible audit log entry.
 */
export function mergeLore(book: Book, input: MergeLoreInput): MergeLoreResult {
  const allEntries = book.lore()
  const findEntry = (key: string) => {
    const q = String(key ?? '').trim()
    if (!q) return undefined
    return allEntries.find((l) => l.id === q) ?? allEntries.find((l) => l.title.trim() === q)
  }

  const target = findEntry(input.targetId)
  if (!target) fail(404, `未找到要保留的主词条「${input.targetId}」`)

  const sourceMap = new Map<string, (typeof allEntries)[number]>()
  for (const rawKey of input.sourceIds ?? []) {
    const hit = findEntry(rawKey)
    if (!hit) fail(404, `未找到要合并的重复词条「${rawKey}」`)
    if (hit.id === target.id) continue
    sourceMap.set(hit.id, hit)
  }
  const sources = [...sourceMap.values()]
  if (!sources.length) fail(400, '至少需要指定 1 条不同于主词条的重复词条进行合并')

  const patch =
    input.mergedEntry && typeof input.mergedEntry === 'object'
      ? normalizeProposalData('lore', input.mergedEntry, true)
      : {}

  const finalTitle =
    typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim() : target.title.trim()

  const rawAliases = [
    ...target.aliases,
    ...(target.title.trim() !== finalTitle ? [target.title.trim()] : []),
    ...sources.flatMap((s) => [s.title.trim(), ...s.aliases]),
    ...(Array.isArray(patch.aliases) ? patch.aliases.map(String) : []),
  ]
    .map((a) => a.trim())
    .filter((a) => a && a !== finalTitle)
  const finalAliases = [...new Set(rawAliases)].slice(0, 20)

  const rawTags = [
    ...target.tags,
    ...sources.flatMap((s) => s.tags),
    ...(Array.isArray(patch.tags) ? patch.tags.map(String) : []),
  ]
    .map((t) => t.trim())
    .filter(Boolean)
  const finalTags = [...new Set(rawTags)].slice(0, 20)

  const rawRelated = [
    ...target.relatedCharacters,
    ...sources.flatMap((s) => s.relatedCharacters),
    ...(Array.isArray(patch.relatedCharacters) ? patch.relatedCharacters.map(String) : []),
  ]
    .map((r) => r.trim())
    .filter(Boolean)
  const finalRelated = [...new Set(rawRelated)].slice(0, 30)

  const defaultCategory =
    target.category !== 'other'
      ? target.category
      : (sources.find((s) => s.category !== 'other')?.category ?? 'other')
  const finalCategory = (
    typeof patch.category === 'string' ? patch.category : defaultCategory
  ) as LoreProfile['category']

  // Security-preserving default: if any merged entry is secret and caller did not explicitly override, keep secret
  const anySecret = target.visibility === 'secret' || sources.some((s) => s.visibility === 'secret')
  const finalVisibility = (
    typeof patch.visibility === 'string'
      ? patch.visibility
      : anySecret
        ? 'secret'
        : target.visibility
  ) as LoreProfile['visibility']

  const finalSummary =
    (typeof patch.summary === 'string' && patch.summary.trim().slice(0, 1000)) ||
    mergeDistinctText([target.summary, ...sources.map((s) => s.summary)], 1000)

  const finalContent =
    (typeof patch.content === 'string' && patch.content.trim().slice(0, 30000)) ||
    mergeDistinctText([target.content, ...sources.map((s) => s.content)], 30000)

  const manualFields = new Set<string>([
    ...(target._meta?.manualFields ?? []),
    ...sources.flatMap((s) => s._meta?.manualFields ?? []),
  ])

  const now = Date.now()
  const { id: targetId, version: targetVersion, ...beforeTarget } = target
  const nextEntry = loreSchema.parse({
    title: finalTitle,
    category: finalCategory,
    aliases: finalAliases,
    tags: finalTags,
    summary: finalSummary,
    content: finalContent,
    relatedCharacters: finalRelated,
    visibility: finalVisibility,
    _meta: {
      ...(target._meta ?? { manualFields: [] }),
      manualFields: [...manualFields].slice(0, 40),
      lastAutoUpdatedAt: now,
    },
  })

  book.saveLore(targetId, nextEntry, targetVersion, { trackManual: false })

  const removedSnapshots = sources.map((src) => {
    const { id: srcId, version: _v, ...profile } = src
    return { id: srcId, profile }
  })
  for (const src of sources) {
    book.deleteLore(src.id)
  }

  const repointStmt = book.db.prepare(
    "UPDATE asset_proposals SET target_id=? WHERE kind='lore' AND status='pending' AND target_id=?",
  )
  for (const src of sources) {
    repointStmt.run(targetId, src.id)
  }

  const absorbedTitles = sources.map((s) => s.title)
  const auditLog = book.addAuditLog({
    chapter: '',
    revision: 'chief_merge',
    assetKind: 'lore',
    assetId: targetId,
    action: 'merge',
    before: {
      target: beforeTarget as unknown as Record<string, unknown>,
      removed: removedSnapshots,
    },
    after: {
      ...(nextEntry as unknown as Record<string, unknown>),
      mergedFrom: absorbedTitles,
      ...(input.reason?.trim() ? { mergeReason: input.reason.trim() } : {}),
    },
    chapterTitle: '主编资产合并',
  })

  return {
    targetId,
    finalTitle,
    absorbedIds: sources.map((s) => s.id),
    absorbedTitles,
    aliases: finalAliases,
    auditLogId: auditLog.id,
  }
}

/**
 * One-click rollback of a single auto-merged or chief-merged asset change recorded in `asset_audit_log`.
 */
export function revertAuditLog(book: Book, logId: string): AssetAuditLogRecord {
  uid.parse(logId)
  const log = book.auditLogs(undefined, 1, logId)[0]
  if (!log) fail(404, '审计日志不存在')
  if (log.reverted) return log

  const restored: string[] = []
  const preserved: string[] = []
  const after = log.after ?? {}
  if (log.assetKind === 'fact') {
    const row = book.db.prepare('SELECT data,status FROM facts WHERE id=? AND chapter=? AND revision=?')
      .get(log.assetId, log.chapter, log.revision)
    const current = row && JSON.parse(String(row.data))
    // Older logs only recorded five descriptive fields and cannot prove the fact is unchanged.
    if (current && after.id === log.assetId && row.status === 'accepted' && equal(current, after)
      && book.facts().some(f => f.id === log.assetId)) {
      book.updateFact(log.assetId, { status: 'rejected' })
      restored.push('status')
    } else preserved.push('正史记录')
  } else if (log.action === 'merge') {
    const character = log.assetKind === 'character'
    const beforeObj = (log.before ?? {}) as {
      target?: Record<string, unknown>
      removed?: Array<{ id: string; profile: Record<string, unknown> }>
      syncedLore?: Array<{ loreId: string; prevRelated: string[] }>
      syncedFacts?: Array<{ factId: string; prevSubject: string }>
    }

    // 1. Restore primary target card
    const current = character
      ? book.characters().find((c) => c.id === log.assetId)
      : book.lore().find((l) => l.id === log.assetId)
    if (current && beforeObj.target) {
      const { id: assetId, version, ...profile } = current
      const fields: Record<string, unknown> = { ...profile }
      let targetChanged = false
      for (const key of Object.keys(beforeObj.target)) {
        if (key === '_meta' || equal(beforeObj.target[key], after[key])) continue
        if (!equal(fields[key], after[key])) {
          preserved.push(key)
          continue
        }
        fields[key] = beforeObj.target[key]
        restored.push(key)
        targetChanged = true
      }
      if (targetChanged) {
        if (character) book.saveCharacter(assetId, characterSchema.parse(fields), version, { trackManual: false })
        else book.saveLore(assetId, loreSchema.parse(fields), version, { trackManual: false })
      }
    } else if (!current) {
      preserved.push('主资产已删除')
    }

    // 2. Recreate removed duplicate cards
    const existingIds = new Set(
      character ? book.characters().map((c) => c.id) : book.lore().map((l) => l.id),
    )
    let recreatedCount = 0
    for (const item of beforeObj.removed ?? []) {
      if (!item?.id || !item?.profile || existingIds.has(item.id)) continue
      try {
        if (character) {
          book.saveCharacter(item.id, characterSchema.parse(item.profile), '', { trackManual: false })
        } else {
          book.saveLore(item.id, loreSchema.parse(item.profile), '', { trackManual: false })
        }
        recreatedCount++
      } catch {
        preserved.push(String(item.profile.name ?? item.profile.title ?? item.id))
      }
    }
    if (recreatedCount > 0) {
      restored.push(`已还原 ${recreatedCount} 张被合并卡片`)
    }

    // 3. Restore synced lore.relatedCharacters
    if (Array.isArray(beforeObj.syncedLore) && beforeObj.syncedLore.length) {
      const loreMap = new Map(book.lore().map((l) => [l.id, l]))
      let restoredLoreRefs = 0
      for (const item of beforeObj.syncedLore) {
        const entry = loreMap.get(item.loreId)
        if (!entry) continue
        const { id: loreId, version: loreVer, ...loreFields } = entry
        book.saveLore(
          loreId,
          loreSchema.parse({ ...loreFields, relatedCharacters: item.prevRelated }),
          loreVer,
          { trackManual: false },
        )
        restoredLoreRefs++
      }
      if (restoredLoreRefs > 0) restored.push('词条关联人物')
    }

    // 4. Restore synced facts.subject
    if (Array.isArray(beforeObj.syncedFacts) && beforeObj.syncedFacts.length) {
      const selStmt = book.db.prepare('SELECT data FROM facts WHERE id=?')
      const updStmt = book.db.prepare('UPDATE facts SET data=? WHERE id=?')
      let restoredFacts = 0
      transaction(book.db, () => {
        for (const item of beforeObj.syncedFacts!) {
          const row = selStmt.get(item.factId) as { data?: string } | undefined
          if (!row?.data) continue
          try {
            const parsed = JSON.parse(String(row.data)) as Record<string, unknown>
            if (parsed.subject === after.name) {
              parsed.subject = item.prevSubject
              updStmt.run(JSON.stringify(parsed), item.factId)
              restoredFacts++
            }
          } catch {
            // ignore
          }
        }
      })
      if (restoredFacts > 0) restored.push('正史人物主体')
    }
  } else {
    const character = log.assetKind === 'character'
    const current = character ? book.characters().find(c => c.id === log.assetId)
      : book.lore().find(l => l.id === log.assetId)
    if (!current) {
      preserved.push('资产已删除')
    } else {
      const { id: assetId, version, ...profile } = current
      const fields: Record<string, unknown> = { ...profile }
      if (log.action === 'create') {
        if (equal(fields, after)) {
          if (character) book.deleteCharacter(assetId)
          else book.deleteLore(assetId)
          restored.push('整张卡片')
        } else preserved.push(...Object.keys(fields).filter(k => !equal(fields[k], after[k])))
      } else if (log.before && log.after) {
        const locks = new Set(profile._meta?.manualFields ?? [])
        const rawBeforeLocks = (log.before as { _meta?: { manualFields?: unknown } })._meta?.manualFields
        const beforeLocks = new Set<string>(
          Array.isArray(rawBeforeLocks) ? rawBeforeLocks.map(String) : [],
        )
        for (const key of Object.keys(after)) {
          if (key === '_meta' || equal(log.before[key], after[key])) continue
          const lockedAfterMerge = locks.has(key) && !beforeLocks.has(key)
          if (lockedAfterMerge || !equal(fields[key], after[key])) {
            preserved.push(key)
            continue
          }
          fields[key] = log.before[key]
          restored.push(key)
        }
        if (restored.length) {
          if (character) book.saveCharacter(assetId, characterSchema.parse(fields), version)
          else book.saveLore(assetId, loreSchema.parse(fields), version)
        }
      } else preserved.push('历史快照不完整')
    }
  }
  const result: NonNullable<AssetAuditLogRecord['revertResult']> = {
    outcome: !restored.length ? 'preserved' : preserved.length ? 'partial' : 'full',
    restored, preserved,
  }
  book.markAuditReverted(log.id, result)
  return { ...log, reverted: true, revertResult: result }
}
