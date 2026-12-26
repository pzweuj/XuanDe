import { findVerbatimEvidence, type NormalizedTextIndex } from './context.js'
import type { Book } from './storage.js'
import type { AnnotationRecord, AnnotationSource } from './story.js'
import { hash, transaction } from './util.js'

export interface VerbatimIndexCache {
  raw?: NormalizedTextIndex
  punct?: NormalizedTextIndex
}

export interface ReviewReportLike {
  source: Exclude<AnnotationSource, 'author'>
  quote: string
  severity?: 'critical' | 'major' | 'minor'
  type?: string
  issue: string
  evidence?: string
  suggestion?: string
}

export interface LocalRewriteBlock {
  blockId: string
  startOffset: number
  endOffset: number
  originalText: string
  contextBefore: string
  contextAfter: string
  annotations: AnnotationRecord[]
  hasAuthorPriority: boolean
  consolidatedDirective: string
}

export interface TextReplacement {
  startOffset: number
  endOffset: number
  expectedOriginal: string
  replacementText: string
}

/**
 * Locate exact or fuzzy quote offsets in current text, preferring proximity to hintOffset.
 */
export function locateQuoteOffset(
  text: string,
  quote: string,
  hintOffset = -1,
  indexCache?: VerbatimIndexCache,
): { startOffset: number; endOffset: number; matchedQuote: string } | null {
  if (!quote || !text) return null

  // 1. Check exact match right at hintOffset first
  if (
    hintOffset >= 0 &&
    hintOffset + quote.length <= text.length &&
    text.slice(hintOffset, hintOffset + quote.length) === quote
  ) {
    return { startOffset: hintOffset, endOffset: hintOffset + quote.length, matchedQuote: quote }
  }

  const pickClosest = (needle: string): number => {
    const positions: number[] = []
    let idx = text.indexOf(needle)
    while (idx >= 0) {
      positions.push(idx)
      idx = text.indexOf(needle, idx + Math.max(1, needle.length))
    }
    if (!positions.length) return -1
    if (hintOffset < 0 || positions.length === 1) return positions[0]
    return positions.reduce((a, b) =>
      Math.abs(a - hintOffset) <= Math.abs(b - hintOffset) ? a : b,
    )
  }

  // 2. Find all exact occurrences and pick the closest to hintOffset
  const exactPos = pickClosest(quote)
  if (exactPos >= 0) {
    return { startOffset: exactPos, endOffset: exactPos + quote.length, matchedQuote: quote }
  }

  // 3. Fallback to punctuation/whitespace-tolerant verbatim alignment, still preferring hintOffset proximity
  const fuzzy = findVerbatimEvidence(text, quote, indexCache)
  if (fuzzy) {
    const pos = pickClosest(fuzzy)
    if (pos >= 0) {
      return { startOffset: pos, endOffset: pos + fuzzy.length, matchedQuote: fuzzy }
    }
  }
  return null
}

/**
 * Return all annotations for a chapter with offsets reconciled against current draft text.
 * If the draft changed since an annotation was created, automatically recalculates offsets
 * or marks the annotation `stale: true` ("原文已改") without losing the note.
 */
export function listReconciledAnnotations(book: Book, cid: string): AnnotationRecord[] {
  const ch = book.chapter(cid)
  const text = book.draft(ch).text
  const currentHash = hash(text)
  const list = book.annotations(cid)
  const pendingUpdates: Array<{
    id: string
    quote: string
    draftHash: string
    startOffset: number
    endOffset: number
    updated: number
  }> = []
  const now = Date.now()
  const indexCache: VerbatimIndexCache = {}

  const reconciled = list.map((ann) => {
    if (!ann.quote) {
      return { ...ann, stale: false }
    }
    if (
      ann.draftHash === currentHash &&
      ann.startOffset >= 0 &&
      ann.endOffset > ann.startOffset &&
      text.slice(ann.startOffset, ann.endOffset) === ann.quote
    ) {
      return { ...ann, stale: false }
    }
    const located = locateQuoteOffset(text, ann.quote, ann.startOffset, indexCache)
    if (located) {
      if (
        located.startOffset !== ann.startOffset ||
        located.endOffset !== ann.endOffset ||
        ann.draftHash !== currentHash
      ) {
        pendingUpdates.push({
          id: ann.id,
          quote: located.matchedQuote,
          draftHash: currentHash,
          startOffset: located.startOffset,
          endOffset: located.endOffset,
          updated: now,
        })
        return {
          ...ann,
          quote: located.matchedQuote,
          draftHash: currentHash,
          startOffset: located.startOffset,
          endOffset: located.endOffset,
          updated: now,
          stale: false,
        }
      }
      return { ...ann, stale: false }
    }
    return { ...ann, stale: true }
  })

  if (pendingUpdates.length > 0) {
    const stmt = book.db.prepare(
      'UPDATE annotations SET quote=?,draft_hash=?,start_offset=?,end_offset=?,updated=? WHERE id=?',
    )
    transaction(book.db, () => {
      for (const u of pendingUpdates) {
        stmt.run(u.quote, u.draftHash, u.startOffset, u.endOffset, u.updated, u.id)
      }
    })
  }

  return reconciled
}

/**
 * Mount AI review reports (continuity / editor / storyboard) as chapter annotations,
 * clearing previous unaccepted open AI annotations for those sources while preserving
 * author annotations and dismissed/resolved records.
 */
export function mountReviewAnnotations(
  book: Book,
  cid: string,
  runId: string,
  items: ReviewReportLike[],
  sourcesToReplace: Exclude<AnnotationSource, 'author'>[] = ['continuity', 'editor', 'storyboard'],
): AnnotationRecord[] {
  const ch = book.chapter(cid)
  const text = book.draft(ch).text
  const currentHash = hash(text)

  // Check dismissed annotations to avoid re-flagging identical or semantically equivalent dismissed issues
  const normKey = (s: string) => s.replace(/[\s，。！？；：、“”‘’"'（）()《》【】\[\]…—\-]+/g, '')
  const dismissedList = book.annotations(cid).filter((a) => a.status === 'dismissed')
  const dismissedKeys = new Set(dismissedList.map((a) => `${a.source}\0${a.quote}\0${a.issue}`))
  const dismissedSoftKeys = new Set(
    dismissedList
      .filter((a) => a.quote && a.type)
      .map((a) => `${a.source}\0${normKey(a.quote)}\0${a.type}`),
  )

  const indexCache: VerbatimIndexCache = {}
  const created: AnnotationRecord[] = []
  const seen = new Set<string>()
  transaction(book.db, () => {
    book.clearAiAnnotations(cid, sourcesToReplace)

    for (const item of items) {
      const dedupKey = `${item.source}\0${item.quote}\0${item.issue}`
      const softKey = item.quote && item.type ? `${item.source}\0${normKey(item.quote)}\0${item.type}` : ''
      if (seen.has(dedupKey) || dismissedKeys.has(dedupKey) || (softKey && dismissedSoftKeys.has(softKey))) {
        continue
      }
      seen.add(dedupKey)

      const located = item.quote ? locateQuoteOffset(text, item.quote, -1, indexCache) : null
      // Skip unanchored continuity/editor issues that don't exist in text; allow chapter-level storyboard notes
      if (!located && item.source !== 'storyboard') continue

      const record = book.addAnnotation({
        chapter: cid,
        draftHash: currentHash,
        source: item.source,
        quote: located?.matchedQuote ?? item.quote ?? '',
        startOffset: located?.startOffset ?? -1,
        endOffset: located?.endOffset ?? -1,
        severity: item.severity ?? 'minor',
        type: item.type ?? '',
        issue: item.issue,
        evidence: item.evidence ?? '',
        suggestion: item.suggestion ?? '',
        status: 'open',
        runId,
      })
      created.push(record)
    }
  })
  return created
}

/**
 * Expand a character span to clean paragraph boundaries when helpful, or keep tight span
 * while merging overlapping / adjacent spans into non-overlapping local rewrite blocks.
 */
export function mergeAnnotationSpans(
  text: string,
  annotations: AnnotationRecord[],
  options: { mergeGapChars?: number; contextChars?: number } = {},
): {
  blocks: LocalRewriteBlock[]
  unanchored: AnnotationRecord[]
} {
  const mergeGap = options.mergeGapChars ?? 40
  const contextChars = options.contextChars ?? 220

  const anchored: Array<{
    ann: AnnotationRecord
    start: number
    end: number
  }> = []
  const unanchored: AnnotationRecord[] = []

  const indexCache: VerbatimIndexCache = {}
  for (const ann of annotations) {
    if (!ann.quote) {
      unanchored.push(ann)
      continue
    }
    const located = locateQuoteOffset(text, ann.quote, ann.startOffset, indexCache)
    if (!located) {
      unanchored.push(ann)
      continue
    }
    anchored.push({
      ann: {
        ...ann,
        quote: located.matchedQuote,
        startOffset: located.startOffset,
        endOffset: located.endOffset,
      },
      start: located.startOffset,
      end: located.endOffset,
    })
  }

  anchored.sort((a, b) => a.start - b.start || a.end - b.end)

  // Merge overlapping or nearby spans (or spans inside the same paragraph within mergeGap)
  const groups: Array<{ start: number; end: number; items: AnnotationRecord[] }> = []
  for (const item of anchored) {
    const last = groups.at(-1)
    if (last) {
      const gap = item.start - last.end
      const between = gap > 0 ? text.slice(last.end, item.start) : ''
      const sameParagraph = !between.includes('\n\n')
      if (gap <= 0 || (gap <= mergeGap && sameParagraph)) {
        last.end = Math.max(last.end, item.end)
        last.items.push(item.ann)
        continue
      }
    }
    groups.push({ start: item.start, end: item.end, items: [item.ann] })
  }

  const blocks: LocalRewriteBlock[] = groups.map((g, idx) => {
    // Author annotations always come first and override conflicting AI instructions
    const sortedItems = [...g.items].sort((a, b) => {
      const aAuth = a.source === 'author' ? 0 : 1
      const bAuth = b.source === 'author' ? 0 : 1
      if (aAuth !== bAuth) return aAuth - bAuth
      return a.created - b.created
    })
    const hasAuthorPriority = sortedItems.some((a) => a.source === 'author' || Boolean(a.authorNote.trim()))

    const directives: string[] = []
    for (const a of sortedItems) {
      if (a.source === 'author') {
        directives.push(`【作者最高优先指示】针对「${a.quote}」：${a.issue}${a.suggestion ? `（改法：${a.suggestion}）` : ''}`)
      } else if (a.authorNote.trim()) {
        directives.push(
          `【采纳 AI 意见并按作者追注执行】针对「${a.quote}」：原意见「${a.issue}${a.suggestion ? ` / ${a.suggestion}` : ''}」，作者追注（优先遵循）：${a.authorNote.trim()}`,
        )
      } else {
        directives.push(
          `【${a.source === 'continuity' ? '连续性修复' : a.source === 'storyboard' ? '分镜补落' : '文学润色'}】针对「${a.quote}」：${a.issue}${a.suggestion ? ` → 建议：${a.suggestion}` : ''}`,
        )
      }
    }
    if (hasAuthorPriority && sortedItems.length > 1) {
      directives.unshift('注意：若以下多条修改意见存在方向冲突，无条件以【作者最高优先指示】及作者追注为准。')
    }

    return {
      blockId: `blk_${idx + 1}`,
      startOffset: g.start,
      endOffset: g.end,
      originalText: text.slice(g.start, g.end),
      contextBefore: text.slice(Math.max(0, g.start - contextChars), g.start),
      contextAfter: text.slice(g.end, Math.min(text.length, g.end + contextChars)),
      annotations: sortedItems,
      hasAuthorPriority,
      consolidatedDirective: directives.join('\n'),
    }
  })

  return { blocks, unanchored }
}

/**
 * Trim accidental leading/trailing context echo produced by an LLM during local rewrite
 * and preserve original leading/trailing newlines so paragraph boundaries stay intact.
 */
export function sanitizeLocalReplacement(
  rawReplacement: string,
  originalText: string,
  contextBefore: string,
  contextAfter: string,
): string {
  let out = rawReplacement.trim()
  if (!out) return originalText

  // Strip prefix overlap with contextBefore tail (>= 6 chars)
  const maxBefore = Math.min(out.length, contextBefore.length, 120)
  for (let len = maxBefore; len >= 6; len--) {
    if (out.startsWith(contextBefore.slice(-len))) {
      out = out.slice(len).trimStart()
      break
    }
  }
  // Strip suffix overlap with contextAfter head (>= 6 chars)
  const maxAfter = Math.min(out.length, contextAfter.length, 120)
  for (let len = maxAfter; len >= 6; len--) {
    if (out.endsWith(contextAfter.slice(0, len))) {
      out = out.slice(0, -len).trimEnd()
      break
    }
  }
  if (!out) return originalText

  const leadingNl = originalText.match(/^\n+/)?.[0] ?? ''
  const trailingNl = originalText.match(/\n+$/)?.[0] ?? ''
  return leadingNl + out.replace(/^\n+|\n+$/g, '') + trailingNl
}

/**
 * Splice non-overlapping replacements into `text` in descending offset order
 * so untouched paragraphs remain byte-for-byte identical.
 */
export function applyLocalReplacements(text: string, replacements: TextReplacement[]): string {
  const sorted = [...replacements].sort((a, b) => b.startOffset - a.startOffset)
  // Guard against accidental overlaps
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].endOffset > sorted[i - 1].startOffset) {
      throw new Error('局部改写选区存在重叠，无法安全缝合')
    }
  }
  let out = text
  for (const r of sorted) {
    const actual = out.slice(r.startOffset, r.endOffset)
    if (actual !== r.expectedOriginal) {
      throw new Error('局部改写锚点与原稿不匹配')
    }
    out = out.slice(0, r.startOffset) + r.replacementText + out.slice(r.endOffset)
  }
  return out
}
