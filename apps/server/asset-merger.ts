import { isDeepStrictEqual as equal } from 'node:util'
import {
  buildAliasMap,
  characterSchema,
  loreSchema,
  mergeCharacterCustomFields,
  normalizeProposalData,
  type AssetAuditLogRecord,
  type CharacterCustomField,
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
  const existing = cards.find(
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
        patch.customFields as CharacterCustomField[],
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

  const existing = entries.find(
    (l) =>
      l.title === rawTitle ||
      l.aliases.includes(rawTitle) ||
      (Array.isArray(rawInput.aliases) &&
        rawInput.aliases.some((a) => {
          const s = String(a ?? '').trim()
          return s && (l.title === s || l.aliases.includes(s))
        })),
  )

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
  const eligibleFacts = facts.filter((f) => f.status === 'accepted' || (acceptInferred && f.status === 'pending'))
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
 * One-click rollback of a single auto-merged asset change recorded in `asset_audit_log`.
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
