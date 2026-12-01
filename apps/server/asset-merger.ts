import {
  buildAliasMap,
  characterSchema,
  loreSchema,
  normalizeProposalData,
  type AssetAuditLogRecord,
  type CharacterProfile,
  type LoreProfile,
  type ProposalItem,
  type RecordFact,
} from './story.js'
import type { Book } from './storage.js'
import { fail, id, uid } from './util.js'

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

/**
 * Merge a single character proposal automatically into the book's character library,
 * honoring `_meta.manualFields` (author field lock) and alias canonicalization.
 */
export function autoMergeCharacter(
  book: Book,
  cid: string,
  revision: string,
  rawInput: Record<string, unknown>,
): { action: 'create' | 'update' | 'skipped'; cardId?: string; auditLogId?: string } {
  const cards = book.characters()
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

  if (existing) {
    const manualLocked = new Set<string>(existing._meta?.manualFields ?? [])
    const patch = normalizeProposalData('character', rawInput, true)
    const { id: existingId, version: existingVersion, ...beforeProfile } = existing
    const next: CharacterProfile = { ...beforeProfile }
    let changed = false

    // Array fields: union deduplication unless explicitly locked by author
    if (!manualLocked.has('aliases')) {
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
    if (!manualLocked.has('tags') && Array.isArray(patch.tags) && patch.tags.length) {
      const mergedTags = mergeArrayUnion(existing.tags, patch.tags)
      if (mergedTags.length !== existing.tags.length) {
        next.tags = mergedTags
        changed = true
      }
    }

    // Text fields: strictly fill ONLY empty fields, never overwrite existing non-empty or author-locked fields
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
      if (manualLocked.has(field)) continue
      const incoming = typeof patch[field] === 'string' ? (patch[field] as string).trim() : ''
      if (!incoming) continue
      if (!existing[field].trim()) {
        next[field] = incoming
        changed = true
      }
    }

    // Status update: only if not author-locked and status actually changed to a specific new state
    if (
      !manualLocked.has('status') &&
      typeof patch.status === 'string' &&
      patch.status !== existing.status &&
      existing.status === 'active' &&
      (patch.status === 'deceased' || patch.status === 'inactive')
    ) {
      next.status = patch.status as CharacterProfile['status']
      changed = true
    }

    if (!changed) return { action: 'skipped', cardId: existingId }

    next._meta = {
      ...(existing._meta ?? { manualFields: [] }),
      manualFields: [...manualLocked],
      lastAutoUpdatedChapter: cid,
      lastAutoUpdatedAt: now,
    }
    const validated = characterSchema.parse(next)
    book.saveCharacter(existingId, validated, existingVersion, { trackManual: false })
    const log = book.addAuditLog({
      chapter: cid,
      revision,
      assetKind: 'character',
      assetId: existingId,
      action: 'update',
      before: beforeProfile as unknown as Record<string, unknown>,
      after: validated as unknown as Record<string, unknown>,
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
  book.saveCharacter(cardId, profile, '', { trackManual: false })
  const log = book.addAuditLog({
    chapter: cid,
    revision,
    assetKind: 'character',
    assetId: cardId,
    action: 'create',
    before: null,
    after: profile as unknown as Record<string, unknown>,
  })
  return { action: 'create', cardId, auditLogId: log.id }
}

/**
 * Merge a single lore entry automatically into the book's lore vault,
 * honoring `_meta.manualFields` (author field lock) and alias matching.
 */
export function autoMergeLore(
  book: Book,
  cid: string,
  revision: string,
  rawInput: Record<string, unknown>,
): { action: 'create' | 'update' | 'skipped'; loreId?: string; auditLogId?: string } {
  const entries = book.lore()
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

  if (existing) {
    const manualLocked = new Set<string>(existing._meta?.manualFields ?? [])
    const patch = normalizeProposalData('lore', rawInput, true)
    const { id: existingId, version: existingVersion, ...beforeProfile } = existing
    const next: LoreProfile = { ...beforeProfile }
    let changed = false

    if (!manualLocked.has('aliases')) {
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
    if (!manualLocked.has('tags') && Array.isArray(patch.tags) && patch.tags.length) {
      const merged = mergeArrayUnion(existing.tags, patch.tags)
      if (merged.length !== existing.tags.length) {
        next.tags = merged
        changed = true
      }
    }
    if (
      !manualLocked.has('relatedCharacters') &&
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
      if (manualLocked.has(field)) continue
      const incoming = typeof patch[field] === 'string' ? (patch[field] as string).trim() : ''
      if (!incoming) continue
      if (!existing[field].trim()) {
        next[field] = incoming
        changed = true
      }
    }
    if (
      !manualLocked.has('category') &&
      existing.category === 'other' &&
      typeof patch.category === 'string' &&
      patch.category !== 'other'
    ) {
      next.category = patch.category as LoreProfile['category']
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
    book.saveLore(existingId, validated, existingVersion, { trackManual: false })
    const log = book.addAuditLog({
      chapter: cid,
      revision,
      assetKind: 'lore',
      assetId: existingId,
      action: 'update',
      before: beforeProfile as unknown as Record<string, unknown>,
      after: validated as unknown as Record<string, unknown>,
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
  book.saveLore(loreId, entry, '', { trackManual: false })
  const log = book.addAuditLog({
    chapter: cid,
    revision,
    assetKind: 'lore',
    assetId: loreId,
    action: 'create',
    before: null,
    after: entry as unknown as Record<string, unknown>,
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
  opts: { autoAcceptInferredFacts?: boolean } = {},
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

  for (const item of proposals) {
    try {
      if (item.kind === 'character') {
        const res = autoMergeCharacter(book, cid, revision, item.data)
        if (res.action === 'create') report.charactersCreated++
        else if (res.action === 'update') report.charactersUpdated++
        else if (isLikelyBystander(item.data)) report.charactersSkippedBystander++
        if (res.auditLogId) report.auditLogIds.push(res.auditLogId)
      } else {
        const res = autoMergeLore(book, cid, revision, item.data)
        if (res.action === 'create') report.loreCreated++
        else if (res.action === 'update') report.loreUpdated++
        if (res.auditLogId) report.auditLogIds.push(res.auditLogId)
      }
    } catch {
      // Never fail chapter archive due to one malformed extracted asset item
    }
  }

  const acceptInferred = opts.autoAcceptInferredFacts ?? true
  for (const f of facts) {
    if (f.status === 'accepted' || (acceptInferred && f.status === 'pending')) {
      if (f.status !== 'accepted') {
        f.status = 'accepted'
        book.db
          .prepare("UPDATE facts SET status='accepted', data=? WHERE id=?")
          .run(JSON.stringify(f), f.id)
      }
      report.factsAccepted++
      const log = book.addAuditLog({
        chapter: cid,
        revision,
        assetKind: 'fact',
        assetId: f.id,
        action: 'create',
        before: null,
        after: {
          subject: f.subject,
          kind: f.kind,
          key: f.key,
          value: f.value,
          certainty: f.certainty,
        },
      })
      report.auditLogIds.push(log.id)
    }
  }

  return report
}

/**
 * One-click rollback of a single auto-merged asset change recorded in `asset_audit_log`.
 */
export function revertAuditLog(book: Book, logId: string): AssetAuditLogRecord {
  uid.parse(logId)
  const log = book.auditLogs(undefined, 500).find((x) => x.id === logId)
  if (!log) fail(404, '审计日志不存在')
  if (log.reverted) fail(409, '该自动变更已撤销')

  if (log.assetKind === 'character') {
    if (log.action === 'create') {
      const existing = book.characters().find((c) => c.id === log.assetId)
      if (existing) book.deleteCharacter(log.assetId)
    } else if (log.before) {
      const existing = book.characters().find((c) => c.id === log.assetId)
      const prev = characterSchema.parse(log.before)
      book.saveCharacter(log.assetId, prev, existing?.version ?? '', { trackManual: false })
    }
  } else if (log.assetKind === 'lore') {
    if (log.action === 'create') {
      const existing = book.lore().find((l) => l.id === log.assetId)
      if (existing) book.deleteLore(log.assetId)
    } else if (log.before) {
      const existing = book.lore().find((l) => l.id === log.assetId)
      const prev = loreSchema.parse(log.before)
      book.saveLore(log.assetId, prev, existing?.version ?? '', { trackManual: false })
    }
  } else if (log.assetKind === 'fact') {
    try {
      book.updateFact(log.assetId, { status: 'rejected' })
    } catch {
      // Fact may already be superseded by newer revision
    }
  }

  book.markAuditReverted(log.id)
  return { ...log, reverted: true }
}
