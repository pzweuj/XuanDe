import type { Book } from './storage.js'
import type { Scene } from './story.js'

const FORBIDDEN_WRITER_KEYS = new Set([
  'secretNote',
  'secret_note',
  'background',
  'motivation',
  'relationships',
  'chiefMemory',
  'rawDecisions',
  'decisions',
  'futureOutline',
  'masterOutline',
  'bookOutline',
  'volumeSummary',
  'secretLore',
  'storyboards',
  'notes',
  'world',
])

const ALLOWED_CHARACTER_KEYS = new Set([
  'name',
  'aliases',
  'identity',
  'appearance',
  'personality',
  'customFields',
])

/**
 * Linear-time spoiler/meta-foreshadowing filters (avoids catastrophic regex backtracking
 * when clauses omit terminators).
 */
const BRACKET_SPOILER_RE =
  /[（(【\[](?:剧透|保密|幕后|秘密|绝密|后续反转|未来反转|隐藏真相|secret|spoiler)[^）)】\]\n]{0,300}[）)】\]]/gi
const NEGATIVE_PREFIX_RE = /(?:不要|切勿|严禁|不可|千万别|暂不|先不要|别)(?:提前)?(?:透露|泄露|揭晓|点破|写出|暴露|明说)/
const NEGATIVE_TARGET_RE = /(?:真实身份|隐秘身份|卧底身份|幕后|卧底|真凶|结局|后续反转|以后|未来|其实|实为|伏笔|反转|读者)/
const ACTUALLY_PREFIX_RE = /(?:其实|实则|实际上)(?:他|她|此人|对方)?(?:是|乃|背后)/
const ACTUALLY_ROLE_RE = /(?:卧底|凶手|幕后|真凶|叛徒|皇子|遗孤)/
const ACTUALLY_BUT_RE = /(?:但|不过|暂时)/
const ACTUALLY_FORBID_RE = /(?:不要|不能|不可|暂不)/
const SURFACE_RE = /表面(?:上)?/
const SURFACE_TURN_RE = /(?:实则|其实是|暗中实为)/
const FORESHADOW_PREFIX_RE = /(?:为|以便)(?:后文|后续|将来|未来|第[一二三四五六七八九十百\d]+[卷章])/
const FORESHADOW_ACTION_RE = /(?:反转|揭晓|背叛|真相|伏笔)/
const FORESHADOW_END_RE = /(?:做铺垫|埋线|埋下伏笔)/

function isSpoilerClause(clause: string): boolean {
  const s = clause.trim()
  if (!s) return false
  if (NEGATIVE_PREFIX_RE.test(s) && NEGATIVE_TARGET_RE.test(s)) return true
  if (
    ACTUALLY_PREFIX_RE.test(s) &&
    ACTUALLY_ROLE_RE.test(s) &&
    ACTUALLY_BUT_RE.test(s) &&
    ACTUALLY_FORBID_RE.test(s)
  ) {
    return true
  }
  const surfIdx = s.search(SURFACE_RE)
  if (surfIdx >= 0 && s.slice(surfIdx + 2).search(SURFACE_TURN_RE) >= 2) return true
  return (
    FORESHADOW_PREFIX_RE.test(s) &&
    FORESHADOW_ACTION_RE.test(s) &&
    FORESHADOW_END_RE.test(s)
  )
}

function stripSpoilerClauses(raw: string): { text: string; count: number } {
  let count = 0
  let text = raw.replace(BRACKET_SPOILER_RE, () => {
    count++
    return ''
  })
  const parts = text.split(/([。！？；\n]+)/)
  const kept: string[] = []
  for (let i = 0; i < parts.length; i += 2) {
    const clause = parts[i] ?? ''
    const sep = parts[i + 1] ?? ''
    if (isSpoilerClause(clause)) {
      count++
      if (sep.includes('\n')) kept.push('\n')
      continue
    }
    kept.push(clause + sep)
  }
  text = kept.join('')
  return { text, count }
}

function addSecretFragments(secrets: Set<string>, raw: string | undefined, minLen = 8) {
  const trimmed = raw?.trim()
  if (!trimmed) return
  if (trimmed.length >= minLen) secrets.add(trimmed)
  // Also split multi-sentence secret notes/backgrounds so partial paraphrased leakage is caught
  const clauses = trimmed
    .split(/[。！？；\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= Math.max(6, minLen))
  for (const clause of clauses) secrets.add(clause)
}

export interface SanitizationResult<T> {
  value: T
  strippedCount: number
  warnings: string[]
}

/**
 * Collect explicit secret fragments from a book + chapter storyboard so the sanitizer
 * can strip accidental verbatim secret leakage before any text reaches the Writer.
 */
export function collectBookSecrets(book: Book, cid?: string): string[] {
  const secrets = new Set<string>()
  if (cid) {
    try {
      const sb = book.storyboard(cid)
      for (const beat of sb.storyboards) {
        addSecretFragments(secrets, beat.secretNote, 6)
      }
    } catch {
      // chapter may not exist in synthetic tests
    }
  }
  for (const c of book.characters()) {
    addSecretFragments(secrets, c.background, 8)
    for (const cf of c.customFields ?? []) {
      if (cf.visibility === 'secret') {
        addSecretFragments(secrets, cf.value, 8)
      }
    }
  }
  for (const l of book.lore()) {
    if (l.visibility === 'secret') {
      if (l.title.trim().length >= 4) secrets.add(l.title.trim())
      for (const alias of l.aliases ?? []) {
        if (alias.trim().length >= 4) secrets.add(alias.trim())
      }
      addSecretFragments(secrets, l.summary, 8)
      addSecretFragments(secrets, l.content, 10)
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length)
}

export function sanitizeTextForWriter(
  raw: string,
  secretSnippets: string[] = [],
): SanitizationResult<string> {
  let text = raw
  let strippedCount = 0
  const warnings: string[] = []

  const clauseResult = stripSpoilerClauses(text)
  if (clauseResult.count > 0) {
    strippedCount += clauseResult.count
    text = clauseResult.text
    warnings.push('已自动剥离包含剧透或否定式保密提醒的语句')
  }

  for (const secret of secretSnippets) {
    if (!secret || secret.length < 4) continue
    if (text.includes(secret)) {
      text = text.split(secret).join('')
      strippedCount++
      warnings.push('已自动剥离命中的隐藏设定/secretNote 原文')
    }
  }

  text = text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^[，。；、\s]+/, '')
    .trim()

  return { value: text, strippedCount, warnings: [...new Set(warnings)] }
}

export function sanitizeSceneForWriter(
  scene: Scene,
  secretSnippets: string[] = [],
): SanitizationResult<Scene> {
  let strippedCount = 0
  const warnings: string[] = []

  const goalRes = sanitizeTextForWriter(scene.goal, secretSnippets)
  strippedCount += goalRes.strippedCount
  warnings.push(...goalRes.warnings)

  const toneRes = scene.tone
    ? sanitizeTextForWriter(scene.tone, secretSnippets)
    : { value: undefined, strippedCount: 0, warnings: [] }
  strippedCount += toneRes.strippedCount
  warnings.push(...toneRes.warnings)

  const visible: string[] = []
  for (const item of scene.visible ?? []) {
    const res = sanitizeTextForWriter(item, secretSnippets)
    strippedCount += res.strippedCount
    warnings.push(...res.warnings)
    if (res.value) visible.push(res.value)
  }

  const topics: string[] = []
  for (const item of scene.topics ?? []) {
    const res = sanitizeTextForWriter(item, secretSnippets)
    strippedCount += res.strippedCount
    warnings.push(...res.warnings)
    if (res.value) topics.push(res.value)
  }

  const sanitized: Scene = {
    ...scene,
    goal: goalRes.value || '按本场人物与可见线索自然推进当前情节',
    topics,
    visible,
    ...(toneRes.value ? { tone: toneRes.value } : {}),
  }
  return { value: sanitized, strippedCount, warnings: [...new Set(warnings)] }
}

function stripForbiddenKeysDeep(
  obj: unknown,
  secretSnippets: string[],
  stats: { strippedCount: number; warnings: string[] },
): unknown {
  if (obj === null || obj === undefined) return obj
  if (typeof obj === 'string') {
    const res = sanitizeTextForWriter(obj, secretSnippets)
    stats.strippedCount += res.strippedCount
    stats.warnings.push(...res.warnings)
    return res.value
  }
  if (Array.isArray(obj)) {
    return obj
      .map((item) => stripForbiddenKeysDeep(item, secretSnippets, stats))
      .filter((item) => item !== undefined && item !== '')
  }
  if (typeof obj === 'object') {
    const record = obj as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(record)) {
      if (FORBIDDEN_WRITER_KEYS.has(k)) {
        stats.strippedCount++
        stats.warnings.push(`已物理隔离写手禁用字段：${k}`)
        continue
      }
      if (k === 'characters' && Array.isArray(v)) {
        out[k] = v.map((item) => {
          if (!item || typeof item !== 'object') return item
          const filtered: Record<string, unknown> = {}
          for (const [ck, cv] of Object.entries(item as Record<string, unknown>)) {
            if (!ALLOWED_CHARACTER_KEYS.has(ck)) {
              stats.strippedCount++
              continue
            }
            if (ck === 'customFields' && Array.isArray(cv)) {
              const publicFields = cv
                .filter((cf) => {
                  if (cf && typeof cf === 'object' && (cf as any).visibility === 'secret') {
                    stats.strippedCount++
                    stats.warnings.push('已过滤人物隐藏自定义条目（visibility=secret）')
                    return false
                  }
                  return true
                })
                .map((cf) => stripForbiddenKeysDeep(cf, secretSnippets, stats))
              if (publicFields.length) filtered[ck] = publicFields
              continue
            }
            filtered[ck] = stripForbiddenKeysDeep(cv, secretSnippets, stats)
          }
          return filtered
        })
        continue
      }
      if (k === 'lore' && Array.isArray(v)) {
        out[k] = v
          .filter((item) => {
            if (item && typeof item === 'object' && (item as any).visibility === 'secret') {
              stats.strippedCount++
              stats.warnings.push('已过滤隐藏词条（visibility=secret）')
              return false
            }
            return true
          })
          .map((item) => stripForbiddenKeysDeep(item, secretSnippets, stats))
        continue
      }
      if (k === 'styleReferences' && Array.isArray(v)) {
        out[k] = v
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((item) => {
            const labelRes =
              typeof item.label === 'string'
                ? sanitizeTextForWriter(item.label, secretSnippets)
                : { value: '', strippedCount: 0, warnings: [] }
            const focusRes =
              typeof item.focus === 'string'
                ? sanitizeTextForWriter(item.focus, secretSnippets)
                : { value: '', strippedCount: 0, warnings: [] }
            stats.strippedCount += labelRes.strippedCount + focusRes.strippedCount
            stats.warnings.push(...labelRes.warnings, ...focusRes.warnings)
            return {
              label: labelRes.value || '外部写作参考范例（仅学写法，非本书剧情）',
              focus: focusRes.value || '综合参照其文笔语感、句式节奏与描写密度',
              // Preserve external reference prose excerpt verbatim so current-book secret snippets never corrupt it
              excerpt: typeof item.excerpt === 'string' ? item.excerpt : '',
            }
          })
          .filter((item) => item.excerpt.trim().length > 0)
        continue
      }
      // Preserve draft / selection / previousExcerpt verbatim (already written prose)
      if (k === 'draft' || k === 'selection' || k === 'previousExcerpt' || k === 'contextBefore' || k === 'contextAfter') {
        out[k] = v
        continue
      }
      out[k] = stripForbiddenKeysDeep(v, secretSnippets, stats)
    }
    return out
  }
  return obj
}

/**
 * Final hard-isolation firewall gate for ANY payload heading to the Writer role.
 * Physically strips forbidden keys (`secretNote`, `background`, `secret` lore, etc.)
 * and removes negative-spoiler / meta-foreshadowing clauses from instructions & goals.
 */
export function sanitizeWriterPayload<T extends Record<string, unknown>>(
  payload: T,
  secretSnippets: string[] = [],
): SanitizationResult<T> {
  const stats = { strippedCount: 0, warnings: [] as string[] }
  const cleaned = stripForbiddenKeysDeep(payload, secretSnippets, stats) as T
  return {
    value: cleaned,
    strippedCount: stats.strippedCount,
    warnings: [...new Set(stats.warnings)],
  }
}

/**
 * Sanitize a revision / repair directive for Writer so it only specifies surface-level
 * observable prose changes without explaining future plot twists or hidden secrets.
 */
export function sanitizeRevisionDirective(
  directive: string,
  secretSnippets: string[] = [],
): SanitizationResult<string> {
  return sanitizeTextForWriter(directive, secretSnippets)
}
