<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { SelectionPosition } from './textarea-caret'
import UiIcon from './UiIcon.vue'

export interface ReviewAnnotationRange {
  id: string
  source: 'continuity' | 'editor' | 'storyboard' | 'author'
  start: number
  end: number
}

const props = defineProps<{
  text: string
  fontSize: number
  annotationRanges: ReviewAnnotationRange[]
  activeAnnotationId: string
  selectionStart: number
  selectionEnd: number
  readonly?: boolean
}>()

const emit = defineEmits<{
  select: [payload: { start: number; end: number; text: string; position: SelectionPosition | null }]
  clearSelection: []
  activateAnnotation: [id: string]
  exit: []
  paneScroll: [payload: { scrollTop: number; scrollHeight: number; clientHeight: number }]
}>()

const paneEl = ref<HTMLDivElement>()
const contentEl = ref<HTMLDivElement>()

interface HandleRect {
  left: number
  top: number
  height: number
  compactPin?: boolean
}

const startHandle = ref<HandleRect | null>(null)
const endHandle = ref<HandleRect | null>(null)
const isDragging = ref(false)
const activeHandleVisual = ref<'start' | 'end' | null>(null)
const dragRange = ref<{ start: number; end: number } | null>(null)

const effectiveSelectionStart = computed(() =>
  dragRange.value ? dragRange.value.start : props.selectionStart,
)
const effectiveSelectionEnd = computed(() =>
  dragRange.value ? dragRange.value.end : props.selectionEnd,
)

const hasSelection = computed(
  () => effectiveSelectionEnd.value > effectiveSelectionStart.value && effectiveSelectionStart.value >= 0,
)

interface BaseSegment {
  start: number
  end: number
  text: string
  annKind: '' | 'continuity' | 'editor' | 'author'
  annId: string
  annActive: boolean
}

interface RenderSegment extends BaseSegment {
  selected: boolean
}

interface BaseParagraph {
  index: number
  start: number
  end: number
  segments: BaseSegment[]
  unselectedSegments: RenderSegment[]
  allSelectedSegments: RenderSegment[]
}

interface RenderParagraph {
  index: number
  start: number
  end: number
  base: BaseParagraph
  selKey: string
  segments: RenderSegment[]
}

function sourcePriority(src: ReviewAnnotationRange['source']): number {
  if (src === 'author') return 3
  if (src === 'continuity') return 2
  return 1
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function clampOffset(offset: number): number {
  return clamp(offset, 0, props.text.length)
}

// Precompute paragraph chunks + annotation highlights only when text or annotations change.
// Never recomputes while dragging selection handles.
const baseParagraphs = computed<BaseParagraph[]>(() => {
  const body = props.text
  if (!body) return []

  type AnnEvent = { pos: number; delta: 1 | -1; range: ReviewAnnotationRange }
  const events: AnnEvent[] = []
  for (const r of props.annotationRanges) {
    const start = clamp(r.start, 0, body.length)
    const end = clamp(r.end, 0, body.length)
    if (end <= start) continue
    events.push({ pos: start, delta: 1, range: r })
    events.push({ pos: end, delta: -1, range: r })
  }
  events.sort((a, b) => a.pos - b.pos)

  const activeId = props.activeAnnotationId
  const covering = new Set<ReviewAnnotationRange>()
  const baseSegs: BaseSegment[] = []

  const pushBaseSlice = (start: number, end: number) => {
    if (end <= start) return
    let top: ReviewAnnotationRange | null = null
    let hasActive = false
    for (const r of covering) {
      if (r.id === activeId) hasActive = true
      if (!top) {
        top = r
      } else {
        const rAct = r.id === activeId
        const tAct = top.id === activeId
        if (rAct && !tAct) top = r
        else if (rAct === tAct && sourcePriority(r.source) > sourcePriority(top.source)) top = r
      }
    }
    const annKind = !top
      ? ''
      : top.source === 'author'
        ? 'author'
        : top.source === 'continuity'
          ? 'continuity'
          : 'editor'
    baseSegs.push({
      start,
      end,
      text: body.slice(start, end),
      annKind,
      annId: top?.id ?? '',
      annActive: hasActive,
    })
  }

  let cursor = 0
  let ei = 0
  while (ei < events.length) {
    const pos = events[ei].pos
    if (pos > cursor) {
      pushBaseSlice(cursor, pos)
      cursor = pos
    }
    while (ei < events.length && events[ei].pos === pos) {
      const ev = events[ei++]
      if (ev.delta === 1) covering.add(ev.range)
      else covering.delete(ev.range)
    }
  }
  if (cursor < body.length) pushBaseSlice(cursor, body.length)

  // Partition into paragraph chunks (split after each '\n', and subdivide very long walls of text)
  const MAX_CHUNK_LEN = 800
  const paragraphs: BaseParagraph[] = []
  let pStart = 0
  let segIdx = 0
  let pIndex = 0

  while (pStart < body.length) {
    const nl = body.indexOf('\n', pStart)
    let pEnd = nl === -1 ? body.length : nl + 1
    if (pEnd - pStart > MAX_CHUNK_LEN) {
      pEnd = pStart + MAX_CHUNK_LEN
    }

    const pSegs: BaseSegment[] = []
    while (segIdx < baseSegs.length && baseSegs[segIdx].end <= pStart) {
      segIdx++
    }
    let scan = segIdx
    while (scan < baseSegs.length && baseSegs[scan].start < pEnd) {
      const seg = baseSegs[scan]
      const s = Math.max(pStart, seg.start)
      const e = Math.min(pEnd, seg.end)
      if (e > s) {
        pSegs.push({
          ...seg,
          start: s,
          end: e,
          text:
            s === seg.start && e === seg.end
              ? seg.text
              : seg.text.slice(s - seg.start, e - seg.start),
        })
      }
      if (seg.end <= pEnd) {
        scan++
        segIdx = scan
      } else {
        break
      }
    }

    const unselectedSegments: RenderSegment[] = pSegs.map((s) => ({ ...s, selected: false }))
    const allSelectedSegments: RenderSegment[] = pSegs.map((s) => ({ ...s, selected: true }))
    paragraphs.push({
      index: pIndex++,
      start: pStart,
      end: pEnd,
      segments: pSegs,
      unselectedSegments,
      allSelectedSegments,
    })
    pStart = pEnd
  }

  return paragraphs
})

// Apply active selection only to paragraphs that overlap [selStart, selEnd).
// Combined with v-memo="[para.base, para.selKey]", dragging touches only 1-2 paragraphs per frame.
const renderedParagraphs = computed<RenderParagraph[]>(() => {
  const paras = baseParagraphs.value
  const selStart = clampOffset(effectiveSelectionStart.value)
  const selEnd = clampOffset(effectiveSelectionEnd.value)
  const hasSel = selEnd > selStart

  return paras.map((p) => {
    if (!hasSel || p.end <= selStart || p.start >= selEnd) {
      return {
        index: p.index,
        start: p.start,
        end: p.end,
        base: p,
        selKey: '',
        segments: p.unselectedSegments,
      }
    }
    const ls = Math.max(p.start, selStart)
    const le = Math.min(p.end, selEnd)
    if (ls === p.start && le === p.end) {
      return {
        index: p.index,
        start: p.start,
        end: p.end,
        base: p,
        selKey: 'all',
        segments: p.allSelectedSegments,
      }
    }
    const out: RenderSegment[] = []
    for (const seg of p.segments) {
      if (seg.end <= ls || seg.start >= le) {
        out.push({ ...seg, selected: false })
        continue
      }
      if (seg.start < ls) {
        out.push({
          ...seg,
          end: ls,
          text: seg.text.slice(0, ls - seg.start),
          selected: false,
        })
      }
      const midStart = Math.max(seg.start, ls)
      const midEnd = Math.min(seg.end, le)
      if (midEnd > midStart) {
        out.push({
          ...seg,
          start: midStart,
          end: midEnd,
          text: seg.text.slice(midStart - seg.start, midEnd - seg.start),
          selected: true,
        })
      }
      if (seg.end > le) {
        out.push({
          ...seg,
          start: le,
          text: seg.text.slice(le - seg.start),
          selected: false,
        })
      }
    }
    return {
      index: p.index,
      start: p.start,
      end: p.end,
      base: p,
      selKey: `${ls}:${le}`,
      segments: out,
    }
  })
})

function getOffsetFromNode(node: Node | null, localOffset: number): number | null {
  const root = contentEl.value
  if (!node || !root || !root.contains(node)) return null
  if (node.nodeType === Node.TEXT_NODE) {
    const span = node.parentElement?.closest<HTMLElement>('[data-seg-start]')
    if (!span || !root.contains(span)) return null
    const segStart = Number(span.dataset.segStart)
    const segEnd = Number(span.dataset.segEnd)
    if (!Number.isFinite(segStart) || !Number.isFinite(segEnd)) return null
    return clamp(segStart + localOffset, segStart, segEnd)
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    const el = node as HTMLElement
    const span = el.closest<HTMLElement>('[data-seg-start]')
    if (span && root.contains(span)) {
      const segStart = Number(span.dataset.segStart)
      const segEnd = Number(span.dataset.segEnd)
      if (!Number.isFinite(segStart) || !Number.isFinite(segEnd)) return null
      return localOffset <= 0 ? segStart : segEnd
    }
  }
  return null
}

function getCaretNativeOffset(clientX: number, clientY: number): number | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(clientX, clientY)
    if (pos) {
      const hit = getOffsetFromNode(pos.offsetNode, pos.offset)
      if (hit !== null) return hit
    }
  }
  if (typeof doc.caretRangeFromPoint === 'function') {
    const r = doc.caretRangeFromPoint(clientX, clientY)
    if (r) {
      const hit = getOffsetFromNode(r.startContainer, r.startOffset)
      if (hit !== null) return hit
    }
  }
  return null
}

// Fast O(log P + log L) rect fallback with visual line snapping for gaps & line margins
function getOffsetByRectFallback(clientX: number, clientY: number): number | null {
  const root = contentEl.value
  if (!root) return null
  const rootRect = root.getBoundingClientRect()
  if (clientY < rootRect.top) return 0
  if (clientY > rootRect.bottom) return props.text.length

  const paraEls = root.children
  const paraCount = paraEls.length
  if (!paraCount) return null

  // Binary search paragraph elements by vertical bounding rect
  let lo = 0
  let hi = paraCount - 1
  let candidateIdx = 0
  let bestParaDist = Number.POSITIVE_INFINITY

  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const el = paraEls[mid] as HTMLElement
    const r = el.getBoundingClientRect()
    if (r.width === 0 && r.height === 0 && r.top === 0 && r.bottom === 0) {
      // Degenerate empty rect, narrow linearly
      lo = mid + 1
      continue
    }
    const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0
    const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0
    const dist = dy * 6 + dx
    if (dist < bestParaDist) {
      bestParaDist = dist
      candidateIdx = mid
    }
    if (clientY < r.top) {
      hi = mid - 1
    } else if (clientY > r.bottom) {
      lo = mid + 1
    } else {
      candidateIdx = mid
      break
    }
  }

  // Inspect candidate paragraph and immediate neighbors to pick the closest span & visual line rect
  const scanStart = Math.max(0, candidateIdx - 1)
  const scanEnd = Math.min(paraCount - 1, candidateIdx + 1)
  let bestSpan: HTMLElement | null = null
  let bestLineRect: DOMRect | null = null
  let bestSpanDist = Number.POSITIVE_INFINITY

  for (let p = scanStart; p <= scanEnd; p++) {
    const paraEl = paraEls[p] as HTMLElement
    const spans = paraEl.children
    for (let i = 0; i < spans.length; i++) {
      const span = spans[i] as HTMLElement
      if (!span.dataset.segStart) continue
      const rects = span.getClientRects()
      for (let j = 0; j < rects.length; j++) {
        const r = rects[j]
        if (r.width === 0 && r.height === 0) continue
        const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0
        const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0
        const dist = dy * 6 + dx
        if (dist < bestSpanDist) {
          bestSpanDist = dist
          bestSpan = span
          bestLineRect = r
          if (dist === 0) break
        }
      }
      if (bestSpanDist === 0) break
    }
    if (bestSpanDist === 0) break
  }

  if (!bestSpan) return null
  const segStart = Number(bestSpan.dataset.segStart)
  const segEnd = Number(bestSpan.dataset.segEnd)
  const textNode = bestSpan.firstChild
  if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return segStart

  const rawText = textNode.textContent ?? ''
  const rawLen = rawText.length
  const effectiveLen = rawLen > 0 && rawText[rawLen - 1] === '\n' ? rawLen - 1 : rawLen
  if (effectiveLen <= 0) return segStart

  // Snap Y strictly inside the matched visual line so half-leading gaps never confuse binary search
  const targetY = bestLineRect
    ? clamp(clientY, bestLineRect.top + 1, Math.max(bestLineRect.top + 1, bestLineRect.bottom - 1))
    : clientY

  if (effectiveLen === 1) {
    const r = document.createRange()
    r.setStart(textNode, 0)
    r.setEnd(textNode, 1)
    const rect = r.getBoundingClientRect()
    const afterHalf = clientX > rect.left + rect.width * 0.5 ? 1 : 0
    return clamp(segStart + afterHalf, segStart, segEnd)
  }

  // 2D monotonic binary search over characters in the segment
  const range = document.createRange()
  let cLo = 0
  let cHi = effectiveLen - 1
  let bestIdx = 0
  let bestCharDist = Number.POSITIVE_INFINITY

  const measureChar = (idx: number): DOMRect => {
    range.setStart(textNode, idx)
    range.setEnd(textNode, idx + 1)
    return range.getBoundingClientRect()
  }

  while (cLo <= cHi) {
    const mid = (cLo + cHi) >> 1
    const r = measureChar(mid)
    if (r.width === 0 && r.height === 0) {
      cLo = mid + 1
      continue
    }
    const dy = targetY < r.top ? r.top - targetY : targetY > r.bottom ? targetY - r.bottom : 0
    const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0
    const dist = dy * 6 + dx
    if (dist < bestCharDist) {
      bestCharDist = dist
      bestIdx = mid
    }
    if (targetY < r.top) {
      cHi = mid - 1
    } else if (targetY > r.bottom) {
      cLo = mid + 1
    } else if (clientX < r.left) {
      cHi = mid - 1
    } else if (clientX > r.right) {
      cLo = mid + 1
    } else {
      bestIdx = mid
      break
    }
  }

  // Check immediate neighbors around convergence point for sub-pixel edge accuracy
  for (let idx = Math.max(0, bestIdx - 1); idx <= Math.min(effectiveLen - 1, bestIdx + 1); idx++) {
    const r = measureChar(idx)
    if (r.width === 0 && r.height === 0) continue
    const dy = targetY < r.top ? r.top - targetY : targetY > r.bottom ? targetY - r.bottom : 0
    const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0
    const dist = dy * 6 + dx
    if (dist < bestCharDist) {
      bestCharDist = dist
      bestIdx = idx
    }
  }

  const finalRect = measureChar(bestIdx)
  const afterHalf = clientX > finalRect.left + finalRect.width * 0.5 ? 1 : 0
  return clamp(segStart + bestIdx + afterHalf, segStart, segEnd)
}

function getOffsetAtPoint(clientX: number, clientY: number): number | null {
  const pane = paneEl.value
  const root = contentEl.value
  if (!pane || !root) return null

  const paneRect = pane.getBoundingClientRect()
  const rootRect = root.getBoundingClientRect()
  if (rootRect.width <= 0 || rootRect.height <= 0) return null

  if (clientY < rootRect.top) return 0
  if (clientY > rootRect.bottom) return props.text.length

  const visTop = Math.max(paneRect.top, rootRect.top) + 2
  const visBottom = Math.min(paneRect.bottom, rootRect.bottom) - 2
  const clampedY = visBottom >= visTop ? clamp(clientY, visTop, visBottom) : clientY
  const clampedX = clamp(clientX, rootRect.left + 2, Math.max(rootRect.left + 2, rootRect.right - 2))

  const nativeHit = getCaretNativeOffset(clampedX, clampedY)
  if (nativeHit !== null) return nativeHit

  return getOffsetByRectFallback(clampedX, clampedY)
}

const SENTENCE_END_RE = /[。！？；!?;\n]/
const TRAILING_CLOSERS_RE = /[”’」』】）》"'\])]/
const CLAUSE_BREAK_RE = /[，,、：:——]/
const WS_RE = /[\s\u3000]/

function findSentenceBounds(body: string, rawOffset: number): { start: number; end: number } | null {
  if (!body.length) return null
  let idx = clamp(rawOffset, 0, body.length - 1)
  if (body[idx] === '\n' && idx > 0 && body[idx - 1] !== '\n') idx--
  if (WS_RE.test(body[idx])) {
    // Check one char either side in case finger tapped on space right next to text
    if (idx > 0 && !WS_RE.test(body[idx - 1])) idx--
    else if (idx + 1 < body.length && !WS_RE.test(body[idx + 1])) idx++
    else return null
  }

  let start = idx
  while (start > 0 && !SENTENCE_END_RE.test(body[start - 1])) {
    start--
  }
  while (start < idx && (WS_RE.test(body[start]) || TRAILING_CLOSERS_RE.test(body[start]))) {
    start++
  }

  let end = idx + 1
  while (end < body.length && !SENTENCE_END_RE.test(body[end - 1])) {
    end++
  }
  if (end < body.length && body[end - 1] === '\n') {
    end--
  }
  while (end < body.length && TRAILING_CLOSERS_RE.test(body[end])) {
    end++
  }

  // If the sentence is overly long without punctuation, trim to nearest clause around tap
  if (end - start > 180) {
    let cStart = idx
    while (cStart > start && idx - cStart < 70 && !CLAUSE_BREAK_RE.test(body[cStart - 1])) cStart--
    let cEnd = idx + 1
    while (cEnd < end && cEnd - idx < 70 && !CLAUSE_BREAK_RE.test(body[cEnd - 1])) cEnd++
    start = cStart
    end = cEnd
  }

  while (start < end && WS_RE.test(body[start])) start++
  while (end > start && WS_RE.test(body[end - 1])) end--
  if (end <= start) return null
  return { start, end }
}

function normalizeSpan(rawStart: number, rawEnd: number): { start: number; end: number } | null {
  const body = props.text
  let start = clampOffset(Math.min(rawStart, rawEnd))
  let end = clampOffset(Math.max(rawStart, rawEnd))
  while (start < end && WS_RE.test(body[start])) start++
  while (end > start && WS_RE.test(body[end - 1])) end--
  if (end <= start) return null
  return { start, end }
}

function findNonEmptyRangeNear(offset: number): { start: number; end: number } | null {
  const body = props.text
  if (!body.length) return null
  const idx = clamp(offset, 0, body.length - 1)
  // Expand up to 2 non-whitespace chars around offset
  let s = idx
  if (WS_RE.test(body[s])) {
    let right = s
    while (right < body.length && WS_RE.test(body[right])) right++
    if (right < body.length) {
      s = right
    } else {
      let left = s
      while (left > 0 && WS_RE.test(body[left])) left--
      if (!WS_RE.test(body[left])) s = left
      else return null
    }
  }
  let e = Math.min(body.length, s + 2)
  if (e > s + 1 && WS_RE.test(body[e - 1])) e = s + 1
  return normalizeSpan(s, e)
}

function getFirstNonEmptyRect(el: HTMLElement): DOMRect | null {
  const list = el.getClientRects()
  for (let i = 0; i < list.length; i++) {
    const r = list[i]
    if (r.width > 0.5 && r.height > 0.5) return r
  }
  return null
}

function getLastNonEmptyRect(el: HTMLElement): DOMRect | null {
  const list = el.getClientRects()
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i]
    if (r.width > 0.5 && r.height > 0.5) return r
  }
  return null
}

function updateHandleGeometryFast(): boolean {
  const pane = paneEl.value
  const root = contentEl.value
  if (!pane || !root || !hasSelection.value) {
    startHandle.value = null
    endHandle.value = null
    return false
  }
  const marks = root.querySelectorAll<HTMLElement>('.review-sel-mark')
  if (!marks.length) {
    startHandle.value = null
    endHandle.value = null
    return false
  }

  let first: DOMRect | null = null
  for (let i = 0; i < marks.length; i++) {
    first = getFirstNonEmptyRect(marks[i])
    if (first) break
  }
  let last: DOMRect | null = null
  for (let i = marks.length - 1; i >= 0; i--) {
    last = getLastNonEmptyRect(marks[i])
    if (last) break
  }
  if (!first || !last) {
    startHandle.value = null
    endHandle.value = null
    return false
  }

  const paneRect = pane.getBoundingClientRect()
  const startTop = first.top - paneRect.top + pane.scrollTop
  startHandle.value = {
    left: first.left - paneRect.left + pane.scrollLeft,
    top: startTop,
    height: first.height,
    compactPin: startTop < 18,
  }
  endHandle.value = {
    left: last.right - paneRect.left + pane.scrollLeft,
    top: last.top - paneRect.top + pane.scrollTop,
    height: last.height,
  }
  return true
}

function computeSelectionGeometry(updateHandles = true): SelectionPosition | null {
  const pane = paneEl.value
  const root = contentEl.value
  if (!pane || !root || !hasSelection.value) {
    if (updateHandles) {
      startHandle.value = null
      endHandle.value = null
    }
    return null
  }
  const marks = root.querySelectorAll<HTMLElement>('.review-sel-mark')
  if (!marks.length) {
    if (updateHandles) {
      startHandle.value = null
      endHandle.value = null
    }
    return null
  }

  // O(1) boundary rect extraction: find first non-empty rect from start and last from end
  // instead of collecting hundreds of DOMRects across 30+ selected paragraphs.
  let first: DOMRect | null = null
  for (let mi = 0; mi < marks.length && !first; mi++) {
    const list = marks[mi].getClientRects()
    for (let i = 0; i < list.length; i++) {
      const r = list[i]
      if (r.width > 0.5 && r.height > 0.5) {
        first = r
        break
      }
    }
  }
  let last: DOMRect | null = null
  for (let mi = marks.length - 1; mi >= 0 && !last; mi--) {
    const list = marks[mi].getClientRects()
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i]
      if (r.width > 0.5 && r.height > 0.5) {
        last = r
        break
      }
    }
  }
  if (!first || !last) {
    if (updateHandles) {
      startHandle.value = null
      endHandle.value = null
    }
    return null
  }

  const paneRect = pane.getBoundingClientRect()

  if (updateHandles) {
    const startTop = first.top - paneRect.top + pane.scrollTop
    startHandle.value = {
      left: first.left - paneRect.left + pane.scrollLeft,
      top: startTop,
      height: first.height,
      compactPin: startTop < 18,
    }
    endHandle.value = {
      left: last.right - paneRect.left + pane.scrollLeft,
      top: last.top - paneRect.top + pane.scrollTop,
      height: last.height,
    }
  }

  // Compute toolbar anchor relative to `.manuscript-stage`
  const stage = pane.closest('.manuscript-stage') as HTMLElement | null
  const anchorRect = (stage ?? pane).getBoundingClientRect()

  const minTop = Math.min(first.top, last.top)
  const maxBottom = Math.max(first.bottom, last.bottom)

  // Hide toolbar if the selection is scrolled completely out of the pane viewport
  if (maxBottom < paneRect.top || minTop > paneRect.bottom) {
    return null
  }

  const paneTopInAnchor = Math.max(0, paneRect.top - anchorRect.top)
  const paneBottomInAnchor = Math.min(anchorRect.height, paneRect.bottom - anchorRect.top)
  const visibleTop = Math.max(paneRect.top, minTop) - anchorRect.top
  const visibleBottom = Math.min(paneRect.bottom, maxBottom) - anchorRect.top
  const sameLine = Math.abs(last.top - first.top) < Math.max(first.height, 20) * 0.6
  const rawCenterX = sameLine
    ? (first.left + last.right) / 2 - anchorRect.left
    : Math.min(anchorRect.width * 0.5, Math.max(first.left - anchorRect.left, 120))

  const spaceAbove = Math.max(0, visibleTop - paneTopInAnchor)
  const spaceBelow = Math.max(0, paneBottomInAnchor - visibleBottom)
  const isCoarse =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    (window.matchMedia('(pointer: coarse)').matches || window.innerWidth <= 850)
  const clearance = isCoarse ? 22 : 14
  const minClearRoom = isCoarse ? 132 : 112

  // If the selection fills almost the entire viewport, dock toolbar near pane bottom
  // so the top review-select banner ("清除选区" / "返回编辑") stays unobstructed.
  if (spaceAbove < minClearRoom && spaceBelow < minClearRoom) {
    return {
      left: anchorRect.width * 0.5,
      top: Math.max(paneTopInAnchor + 4, paneBottomInAnchor - 8),
      placement: 'above',
    }
  }

  const above = spaceAbove > spaceBelow
  return {
    left: rawCenterX,
    top: above
      ? Math.max(paneTopInAnchor + 4, visibleTop - clearance)
      : Math.min(paneBottomInAnchor - 4, visibleBottom + clearance),
    placement: above ? 'above' : 'below',
  }
}

let lastToolbarVisible = false

function emitSelectionToParent(start: number, end: number, position: SelectionPosition | null) {
  const norm = normalizeSpan(start, end)
  if (!norm) {
    lastToolbarVisible = false
    emit('clearSelection')
    return
  }
  lastToolbarVisible = position !== null
  emit('select', {
    start: norm.start,
    end: norm.end,
    text: props.text.slice(norm.start, norm.end),
    position,
  })
}

function hideToolbarOnceForDrag() {
  if (!lastToolbarVisible && !(props.selectionEnd > props.selectionStart)) return
  const s = effectiveSelectionStart.value
  const e = effectiveSelectionEnd.value
  if (e > s) {
    lastToolbarVisible = false
    emit('select', {
      start: s,
      end: e,
      text: props.text.slice(s, e),
      position: null,
    })
  }
}

async function syncGeometry(hideToolbar = false) {
  await nextTick()
  if (!hasSelection.value) {
    startHandle.value = null
    endHandle.value = null
    lastToolbarVisible = false
    return
  }
  const pos = computeSelectionGeometry(true)
  if (!hideToolbar) {
    const s = effectiveSelectionStart.value
    const e = effectiveSelectionEnd.value
    const snippet = props.text.slice(s, e)
    if (snippet.trim()) {
      lastToolbarVisible = pos !== null
      emit('select', {
        start: s,
        end: e,
        text: snippet,
        position: pos,
      })
    }
  }
}

// Synchronous post-flush geometry update (zero extra nextTick lag during drag!)
watch(
  () => [effectiveSelectionStart.value, effectiveSelectionEnd.value, props.text, props.fontSize],
  () => {
    if (!hasSelection.value) {
      startHandle.value = null
      endHandle.value = null
      return
    }
    updateHandleGeometryFast()
  },
  { flush: 'post' },
)

// Cancel any in-flight drag cleanly if chapter text changes externally
watch(
  () => props.text,
  () => {
    if (isDragging.value || dragRange.value) {
      cancelAllInteractions()
    }
  },
)

// Scroll sync (rAF throttled, avoids unnecessary App re-renders when toolbar stays hidden)
let scrollRaf = 0
function onPaneScroll() {
  if (!isDragging.value && paneEl.value) {
    emit('paneScroll', {
      scrollTop: paneEl.value.scrollTop,
      scrollHeight: paneEl.value.scrollHeight,
      clientHeight: paneEl.value.clientHeight,
    })
  }
  if (!hasSelection.value || isDragging.value) return
  if (scrollRaf) return
  scrollRaf = window.requestAnimationFrame(() => {
    scrollRaf = 0
    if (!hasSelection.value || isDragging.value) return
    const pos = computeSelectionGeometry(false)
    if (pos === null && !lastToolbarVisible) return
    const s = effectiveSelectionStart.value
    const e = effectiveSelectionEnd.value
    const snippet = props.text.slice(s, e)
    if (snippet.trim()) {
      lastToolbarVisible = pos !== null
      emit('select', { start: s, end: e, text: snippet, position: pos })
    }
  })
}

// --- Unified Drag Engine (Handle drag / Horizontal swipe / Long-press / Mouse drag) ---
let handleAnchor = 0
let dragOffsetX = 0
let dragOffsetY = 0
let lastRawClientX = 0
let lastRawClientY = 0
let dragUpdateRaf = 0
let autoScrollRaf = 0
let autoScrollLastTs = 0
let autoScrollRemainder = 0

function stopDragUpdateRaf() {
  if (dragUpdateRaf) {
    window.cancelAnimationFrame(dragUpdateRaf)
    dragUpdateRaf = 0
  }
}

function stopAutoScroll() {
  if (autoScrollRaf) {
    window.cancelAnimationFrame(autoScrollRaf)
    autoScrollRaf = 0
  }
  autoScrollLastTs = 0
  autoScrollRemainder = 0
}

function setLocalDragSelection(rawStart: number, rawEnd: number, movingOffset?: number) {
  const norm = normalizeSpan(rawStart, rawEnd)
  if (!norm) {
    // Never clear selection mid-drag if finger passes across whitespace or a newline
    return
  }
  if (
    dragRange.value &&
    dragRange.value.start === norm.start &&
    dragRange.value.end === norm.end
  ) {
    return
  }
  dragRange.value = norm
  if (typeof movingOffset === 'number') {
    activeHandleVisual.value = movingOffset < handleAnchor ? 'start' : 'end'
  }
}

function updateSelectionFromDragPoint(targetX: number, targetY: number) {
  const off = getOffsetAtPoint(targetX, targetY)
  if (off === null) return
  let s = Math.min(handleAnchor, off)
  let e = Math.max(handleAnchor, off)
  if (s === e) {
    if (e < props.text.length) e++
    else if (s > 0) s--
  }
  setLocalDragSelection(s, e, off)
}

function scheduleDragUpdate() {
  if (dragUpdateRaf) return
  dragUpdateRaf = window.requestAnimationFrame(() => {
    dragUpdateRaf = 0
    if (!isDragging.value) return
    updateSelectionFromDragPoint(lastRawClientX + dragOffsetX, lastRawClientY + dragOffsetY)
  })
}

function computeAutoScrollVelocity(clientY: number, rect: DOMRect): number {
  const edge = 56
  if (clientY < rect.top + edge) {
    const ratio = clamp((rect.top + edge - clientY) / edge, 0, 1.5)
    return -(85 + ratio * ratio * 520)
  }
  if (clientY > rect.bottom - edge) {
    const ratio = clamp((clientY - (rect.bottom - edge)) / edge, 0, 1.5)
    return 85 + ratio * ratio * 520
  }
  return 0
}

function tickAutoScroll(now: number) {
  autoScrollRaf = 0
  const pane = paneEl.value
  if (!isDragging.value || !pane) {
    autoScrollLastTs = 0
    autoScrollRemainder = 0
    return
  }
  const rect = pane.getBoundingClientRect()
  const velocity = computeAutoScrollVelocity(lastRawClientY, rect)
  if (velocity === 0) {
    autoScrollLastTs = 0
    autoScrollRemainder = 0
    return
  }

  const dt = autoScrollLastTs ? Math.min(0.048, Math.max(0.004, (now - autoScrollLastTs) / 1000)) : 1 / 60
  autoScrollLastTs = now

  const exactDelta = velocity * dt + autoScrollRemainder
  const step = exactDelta >= 0 ? Math.floor(exactDelta) : Math.ceil(exactDelta)
  autoScrollRemainder = exactDelta - step

  if (step !== 0) {
    const before = pane.scrollTop
    pane.scrollTop += step
    if (pane.scrollTop !== before) {
      touchStartScrollTop = pane.scrollTop
      updateSelectionFromDragPoint(lastRawClientX + dragOffsetX, lastRawClientY + dragOffsetY)
    }
  }
  autoScrollRaf = window.requestAnimationFrame(tickAutoScroll)
}

function ensureAutoScroll() {
  if (autoScrollRaf || !isDragging.value || !paneEl.value) return
  const rect = paneEl.value.getBoundingClientRect()
  if (computeAutoScrollVelocity(lastRawClientY, rect) !== 0) {
    autoScrollLastTs = 0
    autoScrollRaf = window.requestAnimationFrame(tickAutoScroll)
  }
}

function commitAndEndDrag() {
  stopDragUpdateRaf()
  stopAutoScroll()
  const finalRange = dragRange.value
  isDragging.value = false
  activeHandleVisual.value = null

  if (finalRange && finalRange.end > finalRange.start) {
    const pos = computeSelectionGeometry(true)
    emitSelectionToParent(finalRange.start, finalRange.end, pos)
    dragRange.value = null
  } else {
    dragRange.value = null
    if (hasSelection.value) {
      void syncGeometry(false)
    }
  }
}

function hitTestHandle(clientX: number, clientY: number, targetEl?: EventTarget | null): 'start' | 'end' | null {
  const pane = paneEl.value
  if (!pane || !hasSelection.value) return null
  const paneRect = pane.getBoundingClientRect()

  const measureHandle = (h: HandleRect | null, which: 'start' | 'end'): number => {
    if (!h) return Number.POSITIVE_INFINITY
    const hx = paneRect.left + h.left - pane.scrollLeft
    const hTop = paneRect.top + h.top - pane.scrollTop
    const hBottom = hTop + h.height
    if (hBottom < paneRect.top - 36 || hTop > paneRect.bottom + 36) return Number.POSITIVE_INFINITY

    const pinY = which === 'start' ? hTop - (h.compactPin ? 2 : 10) : hBottom + 10
    const dPin = Math.hypot(clientX - hx, clientY - pinY)
    const dxBar = Math.abs(clientX - hx)
    const dyBar = clientY < hTop ? hTop - clientY : clientY > hBottom ? clientY - hBottom : 0
    const dBar = Math.hypot(dxBar, dyBar)
    return Math.min(dPin, dBar)
  }

  const dStart = measureHandle(startHandle.value, 'start')
  const dEnd = measureHandle(endHandle.value, 'end')
  const minDist = Math.min(dStart, dEnd)

  // Direct hit on handle element always qualifies, using nearest handle to resolve tight overlaps
  const el = targetEl instanceof HTMLElement ? targetEl : null
  const directHandle = el?.closest('.review-sel-handle')
  if (directHandle) {
    if (Number.isFinite(dStart) && Number.isFinite(dEnd)) {
      return dStart <= dEnd ? 'start' : 'end'
    }
    return directHandle.classList.contains('review-sel-handle-start') ? 'start' : 'end'
  }

  // Generous proximity radius around pin/bar so thumb grabs never miss and scroll the page
  if (minDist <= 34) {
    return dStart <= dEnd ? 'start' : 'end'
  }
  return null
}

function beginHandleDrag(which: 'start' | 'end', clientX: number, clientY: number) {
  const pane = paneEl.value
  const handle = which === 'start' ? startHandle.value : endHandle.value
  if (!pane || !hasSelection.value) return

  const curStart = effectiveSelectionStart.value
  const curEnd = effectiveSelectionEnd.value
  handleAnchor = which === 'start' ? curEnd : curStart
  dragRange.value = { start: curStart, end: curEnd }

  if (handle) {
    const paneRect = pane.getBoundingClientRect()
    const hx = paneRect.left + handle.left - pane.scrollLeft
    const hCenterY = paneRect.top + handle.top + handle.height / 2 - pane.scrollTop
    dragOffsetX = clamp(hx - clientX, -26, 26)
    dragOffsetY = clamp(hCenterY - clientY, -38, 38)
  } else {
    dragOffsetX = 0
    dragOffsetY = which === 'start' ? 14 : -14
  }

  lastRawClientX = clientX
  lastRawClientY = clientY
  activeHandleVisual.value = which
  isDragging.value = true
  hideToolbarOnceForDrag()
}

// --- Desktop Mouse / Pen Pointer Handling ---
let pointerMode: 'idle' | 'handle' | 'content' = 'idle'
let activePointerId: number | null = null
let mouseMoved = false
let mouseDownX = 0
let mouseDownY = 0
let mouseStartOffset: number | null = null

function onHandlePointerDown(which: 'start' | 'end', e: PointerEvent) {
  // Touch interactions are handled exclusively by the non-passive Touch state machine
  if (e.pointerType === 'touch' || e.button !== 0) return
  e.preventDefault()
  e.stopPropagation()
  const resolved = hitTestHandle(e.clientX, e.clientY, e.target) ?? which
  pointerMode = 'handle'
  activePointerId = e.pointerId
  beginHandleDrag(resolved, e.clientX, e.clientY)
}

function onContentPointerDown(e: PointerEvent) {
  if (e.pointerType === 'touch' || e.button !== 0) return
  if ((e.target as HTMLElement | null)?.closest('.review-sel-handle')) return
  const off = getOffsetAtPoint(e.clientX, e.clientY)
  pointerMode = 'content'
  activePointerId = e.pointerId
  mouseMoved = false
  mouseDownX = e.clientX
  mouseDownY = e.clientY
  mouseStartOffset = off
}

function onWindowPointerMove(e: PointerEvent) {
  if (pointerMode === 'idle' || e.pointerType === 'touch') return
  if (activePointerId !== null && e.pointerId !== activePointerId) return

  if (pointerMode === 'handle') {
    e.preventDefault()
    lastRawClientX = e.clientX
    lastRawClientY = e.clientY
    scheduleDragUpdate()
    ensureAutoScroll()
    return
  }

  if (pointerMode === 'content') {
    const dx = e.clientX - mouseDownX
    const dy = e.clientY - mouseDownY
    if (!mouseMoved && Math.hypot(dx, dy) < 5) return
    if (!mouseMoved) {
      mouseMoved = true
      handleAnchor = mouseStartOffset ?? getOffsetAtPoint(mouseDownX, mouseDownY) ?? 0
      dragOffsetX = 0
      dragOffsetY = 0
      isDragging.value = true
      hideToolbarOnceForDrag()
    }
    e.preventDefault()
    lastRawClientX = e.clientX
    lastRawClientY = e.clientY
    scheduleDragUpdate()
    ensureAutoScroll()
  }
}

function handleTapAt(offset: number | null) {
  if (offset === null) {
    if (hasSelection.value) {
      lastToolbarVisible = false
      emit('clearSelection')
    }
    return
  }
  // Sync annotation focus if tapped inside an annotation highlight
  const hitAnn = props.annotationRanges.find((r) => offset >= r.start && offset <= r.end)
  if (hitAnn) {
    emit('activateAnnotation', hitAnn.id)
  }
  // Tapping inside already-selected range clears selection
  if (hasSelection.value && offset >= effectiveSelectionStart.value && offset <= effectiveSelectionEnd.value) {
    lastToolbarVisible = false
    emit('clearSelection')
    return
  }
  const bounds = findSentenceBounds(props.text, offset)
  if (!bounds) {
    if (hasSelection.value) {
      lastToolbarVisible = false
      emit('clearSelection')
    }
    return
  }
  const snippet = props.text.slice(bounds.start, bounds.end)
  emit('select', { start: bounds.start, end: bounds.end, text: snippet, position: null })
  void syncGeometry(false)
}

function onWindowPointerUp(e: PointerEvent) {
  if (pointerMode === 'idle' || e.pointerType === 'touch') return
  if (activePointerId !== null && e.pointerId !== activePointerId) return

  const mode = pointerMode
  const wasDrag = mouseMoved
  pointerMode = 'idle'
  activePointerId = null
  mouseMoved = false

  if (mode === 'handle') {
    e.preventDefault()
    if (dragUpdateRaf) {
      stopDragUpdateRaf()
      updateSelectionFromDragPoint(lastRawClientX + dragOffsetX, lastRawClientY + dragOffsetY)
    }
    commitAndEndDrag()
  } else if (wasDrag) {
    if (dragUpdateRaf) {
      stopDragUpdateRaf()
      updateSelectionFromDragPoint(lastRawClientX + dragOffsetX, lastRawClientY + dragOffsetY)
    }
    commitAndEndDrag()
  } else {
    handleTapAt(mouseStartOffset)
  }
  mouseStartOffset = null
}

function onWindowBlur() {
  if (pointerMode !== 'idle') {
    pointerMode = 'idle'
    activePointerId = null
    mouseMoved = false
    mouseStartOffset = null
    if (isDragging.value) commitAndEndDrag()
  }
}

// --- Mobile Touch State Machine ---
// Permanently bound non-passive touchstart/touchmove on paneEl (+ active target mirror so detached
// nodes never drop touchmove/touchend). Supports:
//   1. Proximity handle grab (immediate preventDefault -> zero accidental scroll, zero initial jump)
//   2. Direct horizontal swipe-to-select (absX >= 8 && absX >= absY * 1.55)
//   3. Long-press-to-select (240ms hold -> drag in any direction)
//   4. Smooth native vertical scrolling (touch-action: pan-y)
//   5. Tap-to-select-sentence / tap-selected-to-clear
type TouchMode = 'idle' | 'pending' | 'handle' | 'select' | 'scroll'
let touchMode: TouchMode = 'idle'
let activeTouchId: number | null = null
let touchStartX = 0
let touchStartY = 0
let touchStartTime = 0
let touchStartScrollTop = 0
let touchStartOffset: number | null = null
let touchStartNearEdge = false
let touchMoved = false
let longPressTimer: ReturnType<typeof setTimeout> | null = null
let activeTouchTarget: EventTarget | null = null
let lastHandledTouchEvent: TouchEvent | null = null

function clearLongPressTimer() {
  if (longPressTimer) {
    clearTimeout(longPressTimer)
    longPressTimer = null
  }
}

function detachTouchTargetMirror() {
  if (activeTouchTarget && typeof activeTouchTarget.removeEventListener === 'function') {
    activeTouchTarget.removeEventListener('touchmove', onPaneTouchMove as EventListener)
    activeTouchTarget.removeEventListener('touchend', onPaneTouchEnd as EventListener)
    activeTouchTarget.removeEventListener('touchcancel', onPaneTouchCancel as EventListener)
  }
  activeTouchTarget = null
}

function attachTouchTargetMirror(target: EventTarget | null) {
  detachTouchTargetMirror()
  if (!target || target === paneEl.value || typeof target.addEventListener !== 'function') return
  activeTouchTarget = target
  target.addEventListener('touchmove', onPaneTouchMove as EventListener, { passive: false })
  target.addEventListener('touchend', onPaneTouchEnd as EventListener)
  target.addEventListener('touchcancel', onPaneTouchCancel as EventListener)
}

function findTrackedTouch(list: TouchList): Touch | null {
  if (activeTouchId === null) return null
  for (let i = 0; i < list.length; i++) {
    if (list[i].identifier === activeTouchId) return list[i]
  }
  return null
}

function tryVibrate(ms: number) {
  try {
    navigator.vibrate?.(ms)
  } catch {
    // ignore unsupported vibrate
  }
}

function onPaneTouchStart(e: TouchEvent) {
  if (e.touches.length !== 1) {
    clearLongPressTimer()
    if (touchMode === 'pending') {
      touchMode = 'scroll'
    }
    return
  }

  const pane = paneEl.value
  if (!pane) return
  const t = e.touches[0]

  // 1. Check handle hit or generous handle proximity FIRST
  const pickedHandle = hitTestHandle(t.clientX, t.clientY, e.target)
  if (pickedHandle) {
    clearLongPressTimer()
    if (e.cancelable) e.preventDefault()
    touchMode = 'handle'
    activeTouchId = t.identifier
    touchMoved = false
    attachTouchTargetMirror(e.target)
    beginHandleDrag(pickedHandle, t.clientX, t.clientY)
    tryVibrate(6)
    return
  }

  // 2. Plain text touch: start pending state (tap vs horizontal swipe vs long-press vs vertical scroll)
  touchMode = 'pending'
  activeTouchId = t.identifier
  touchMoved = false
  touchStartX = t.clientX
  touchStartY = t.clientY
  touchStartTime = performance.now()
  touchStartScrollTop = pane.scrollTop
  touchStartOffset = getOffsetAtPoint(t.clientX, t.clientY)
  touchStartNearEdge =
    typeof window !== 'undefined' && (t.clientX < 18 || t.clientX > window.innerWidth - 18)
  attachTouchTargetMirror(e.target)

  clearLongPressTimer()
  longPressTimer = setTimeout(() => {
    longPressTimer = null
    const p = paneEl.value
    if (touchMode !== 'pending' || touchMoved || touchStartOffset === null || !p) return
    if (Math.abs(p.scrollTop - touchStartScrollTop) > 2) {
      touchMode = 'scroll'
      return
    }
    const initRange = findNonEmptyRangeNear(touchStartOffset)
    if (!initRange) return
    touchMode = 'select'
    isDragging.value = true
    handleAnchor = initRange.start
    dragOffsetX = 0
    dragOffsetY = -6
    lastRawClientX = touchStartX
    lastRawClientY = touchStartY
    hideToolbarOnceForDrag()
    setLocalDragSelection(initRange.start, initRange.end, initRange.end)
    tryVibrate(10)
  }, 240)
}

function onPaneTouchMove(e: TouchEvent) {
  if (e === lastHandledTouchEvent) return
  lastHandledTouchEvent = e

  if (touchMode === 'idle' || touchMode === 'scroll') return
  const t = findTrackedTouch(e.touches)
  if (!t) return

  if (touchMode === 'handle' || touchMode === 'select') {
    if (e.cancelable) {
      e.preventDefault()
    } else if (
      touchMode === 'select' &&
      paneEl.value &&
      Math.abs(paneEl.value.scrollTop - touchStartScrollTop) > 6
    ) {
      // Browser already committed to native scroll before drag locked — yield cleanly
      clearLongPressTimer()
      stopDragUpdateRaf()
      stopAutoScroll()
      touchMode = 'scroll'
      isDragging.value = false
      activeHandleVisual.value = null
      dragRange.value = null
      return
    }

    touchMoved = true
    lastRawClientX = t.clientX
    lastRawClientY = t.clientY
    scheduleDragUpdate()
    ensureAutoScroll()
    return
  }

  // touchMode === 'pending'
  const pane = paneEl.value
  const dx = t.clientX - touchStartX
  const dy = t.clientY - touchStartY
  const absX = Math.abs(dx)
  const absY = Math.abs(dy)
  const dist = Math.hypot(dx, dy)

  // If native scroll already began, switch cleanly to scroll mode
  if (!e.cancelable || (pane && Math.abs(pane.scrollTop - touchStartScrollTop) > 1.5)) {
    touchMoved = true
    clearLongPressTimer()
    touchMode = 'scroll'
    return
  }

  // Clear horizontal swipe -> direct swipe-to-select ("划词") without waiting for long-press!
  if (
    !touchStartNearEdge &&
    touchStartOffset !== null &&
    absX >= 8 &&
    absX >= absY * 1.55
  ) {
    e.preventDefault()
    clearLongPressTimer()
    touchMode = 'select'
    touchMoved = true
    isDragging.value = true
    handleAnchor = touchStartOffset
    dragOffsetX = 0
    dragOffsetY = 0
    lastRawClientX = t.clientX
    lastRawClientY = t.clientY
    hideToolbarOnceForDrag()
    updateSelectionFromDragPoint(t.clientX, t.clientY)
    ensureAutoScroll()
    return
  }

  // Clear vertical / diagonal-vertical gesture -> native scroll
  if (absY >= 8 || dist >= 12) {
    touchMoved = true
    clearLongPressTimer()
    touchMode = 'scroll'
  }
}

function onPaneTouchEnd(e: TouchEvent) {
  if (e === lastHandledTouchEvent) return
  lastHandledTouchEvent = e

  const ended = findTrackedTouch(e.changedTouches)
  if (!ended && e.touches.length > 0) return

  clearLongPressTimer()
  detachTouchTargetMirror()

  const mode = touchMode
  const wasMoved = touchMoved
  const startOff = touchStartOffset
  const elapsed = performance.now() - touchStartTime

  touchMode = 'idle'
  activeTouchId = null
  touchMoved = false
  touchStartOffset = null

  if (mode === 'handle' || mode === 'select') {
    if (e.cancelable) e.preventDefault()
    if (dragUpdateRaf) {
      stopDragUpdateRaf()
      updateSelectionFromDragPoint(lastRawClientX + dragOffsetX, lastRawClientY + dragOffsetY)
    }
    commitAndEndDrag()
    return
  }

  if (mode === 'pending' && !wasMoved && elapsed < 450) {
    handleTapAt(startOff)
  }
}

function onPaneTouchCancel(e: TouchEvent) {
  if (e === lastHandledTouchEvent) return
  lastHandledTouchEvent = e

  clearLongPressTimer()
  detachTouchTargetMirror()
  const wasDragging = touchMode === 'handle' || touchMode === 'select'
  touchMode = 'idle'
  activeTouchId = null
  touchMoved = false
  touchStartOffset = null

  if (wasDragging) {
    commitAndEndDrag()
  }
}

function cancelAllInteractions() {
  clearLongPressTimer()
  detachTouchTargetMirror()
  stopDragUpdateRaf()
  stopAutoScroll()
  touchMode = 'idle'
  activeTouchId = null
  touchMoved = false
  touchStartOffset = null
  pointerMode = 'idle'
  activePointerId = null
  mouseMoved = false
  mouseStartOffset = null
  isDragging.value = false
  activeHandleVisual.value = null
  dragRange.value = null
}

function scrollToOffset(offset: number, endOffset?: number) {
  const pane = paneEl.value
  const root = contentEl.value
  if (!pane || !root) return
  const clamped = clampOffset(offset)
  const spans = root.querySelectorAll<HTMLElement>('[data-seg-start]')
  let targetSpan: HTMLElement | null = null
  let targetSegStart = 0
  for (let i = 0; i < spans.length; i++) {
    const s = Number(spans[i].dataset.segStart)
    const e = Number(spans[i].dataset.segEnd)
    if (clamped >= s && (clamped < e || (clamped === e && e === props.text.length))) {
      targetSpan = spans[i]
      targetSegStart = s
      break
    }
  }
  if (!targetSpan) return
  let rectTop = targetSpan.getBoundingClientRect().top
  let spanHeight = Math.max(targetSpan.getBoundingClientRect().height, 24)
  const textNode = targetSpan.firstChild
  if (textNode && textNode.nodeType === Node.TEXT_NODE) {
    const len = textNode.textContent?.length ?? 0
    if (len > 0) {
      const localStart = clamp(clamped - targetSegStart, 0, len - 1)
      const localEnd =
        typeof endOffset === 'number' && endOffset > clamped
          ? clamp(endOffset - targetSegStart, localStart + 1, len)
          : Math.min(len, localStart + 1)
      const range = document.createRange()
      range.setStart(textNode, localStart)
      range.setEnd(textNode, localEnd)
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0)
      const fallbackRect = range.getBoundingClientRect()
      const firstRect = rects[0] ?? fallbackRect
      const lastRect = rects[rects.length - 1] ?? fallbackRect
      if (firstRect.height > 0 || firstRect.width > 0) {
        rectTop = firstRect.top
        spanHeight = Math.max(lastRect.bottom - firstRect.top, 24)
      }
    }
  }
  const paneRect = pane.getBoundingClientRect()
  const anchorOffset =
    spanHeight < pane.clientHeight * 0.4
      ? (pane.clientHeight - spanHeight) * 0.35
      : pane.clientHeight * 0.2
  const maxScroll = Math.max(0, pane.scrollHeight - pane.clientHeight)
  const target = clamp(
    Math.round(pane.scrollTop + (rectTop - paneRect.top) - anchorOffset),
    0,
    maxScroll,
  )
  const distance = Math.abs(target - pane.scrollTop)
  pane.scrollTo({
    top: target,
    behavior: distance > pane.clientHeight * 2.5 ? 'auto' : 'smooth',
  })
}

function getScrollTop(): number {
  return paneEl.value?.scrollTop ?? 0
}

function setScrollTop(top: number) {
  const pane = paneEl.value
  if (!pane) return
  const maxScroll = Math.max(0, pane.scrollHeight - pane.clientHeight)
  pane.scrollTop = clamp(top, 0, maxScroll)
}

function onResize() {
  if (hasSelection.value && !isDragging.value) void syncGeometry(false)
}

onMounted(() => {
  const pane = paneEl.value
  if (pane) {
    // Permanent non-passive listeners ensure e.preventDefault() is always honored on iOS & Android
    pane.addEventListener('touchstart', onPaneTouchStart, { passive: false })
    pane.addEventListener('touchmove', onPaneTouchMove, { passive: false })
    pane.addEventListener('touchend', onPaneTouchEnd)
    pane.addEventListener('touchcancel', onPaneTouchCancel)
  }
  window.addEventListener('pointermove', onWindowPointerMove, { passive: false })
  window.addEventListener('pointerup', onWindowPointerUp)
  window.addEventListener('pointercancel', onWindowPointerUp)
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('resize', onResize)
  if (hasSelection.value) updateHandleGeometryFast()
})

onBeforeUnmount(() => {
  cancelAllInteractions()
  if (scrollRaf) window.cancelAnimationFrame(scrollRaf)
  const pane = paneEl.value
  if (pane) {
    pane.removeEventListener('touchstart', onPaneTouchStart)
    pane.removeEventListener('touchmove', onPaneTouchMove)
    pane.removeEventListener('touchend', onPaneTouchEnd)
    pane.removeEventListener('touchcancel', onPaneTouchCancel)
  }
  window.removeEventListener('pointermove', onWindowPointerMove)
  window.removeEventListener('pointerup', onWindowPointerUp)
  window.removeEventListener('pointercancel', onWindowPointerUp)
  window.removeEventListener('blur', onWindowBlur)
  window.removeEventListener('resize', onResize)
})

defineExpose({ paneEl, scrollToOffset, syncGeometry, getScrollTop, setScrollTop })
</script>

<template>
  <div class="review-select-shell" @contextmenu.prevent>
    <div class="review-select-banner">
      <span class="review-select-tip">
        <UiIcon name="eye" />
        <span class="review-tip-desktop">划词审阅模式（已屏蔽系统菜单）· 轻点选句或拖选，拖动手柄可逐字微调</span>
        <span class="review-tip-mobile">划词审阅 · 横划/点选，拖手柄微调</span>
      </span>
      <div class="review-select-banner-ops">
        <button
          v-if="hasSelection"
          type="button"
          class="v2-mini-btn v2-nowrap-btn"
          @click="emit('clearSelection')"
        >
          清除选区
        </button>
        <button
          v-if="!readonly"
          type="button"
          class="v2-mini-btn v2-nowrap-btn"
          @click="emit('exit')"
        >
          <UiIcon name="edit" />返回编辑
        </button>
      </div>
    </div>

    <div
      ref="paneEl"
      class="review-select-pane"
      :class="{ 'is-dragging': isDragging }"
      role="region"
      aria-label="章节正文划词审阅区"
      @scroll.passive="onPaneScroll"
      @contextmenu.prevent
    >
      <div
        ref="contentEl"
        class="review-select-content"
        :style="{ fontSize: fontSize + 'px' }"
        @pointerdown="onContentPointerDown"
      >
        <span
          v-for="para in renderedParagraphs"
          :key="para.index"
          v-memo="[para.base, para.selKey]"
          class="review-para"
          :data-p-start="para.start"
          :data-p-end="para.end"
        ><span
          v-for="(seg, idx) in para.segments"
          :key="idx"
          :data-seg-start="seg.start"
          :data-seg-end="seg.end"
          :data-ann-id="seg.annId || undefined"
          :class="[
            seg.annKind ? `hl-${seg.annKind}` : '',
            { 'is-active': seg.annActive, 'review-sel-mark': seg.selected },
          ]"
        >{{ seg.text }}</span></span>&#8203;
      </div>

      <!-- Draggable start & end handles for effortless mobile/desktop fine adjustment -->
      <div
        v-if="hasSelection && startHandle"
        class="review-sel-handle review-sel-handle-start"
        :class="{
          'is-active-handle': activeHandleVisual === 'start',
          'pin-compact': startHandle.compactPin,
        }"
        :style="{
          transform: `translate3d(${startHandle.left}px, ${startHandle.top}px, 0)`,
          height: startHandle.height + 'px',
        }"
        role="slider"
        tabindex="0"
        :aria-valuemin="0"
        :aria-valuemax="text.length"
        :aria-valuenow="selectionStart"
        aria-label="拖动调整选区起点"
        @pointerdown="onHandlePointerDown('start', $event)"
        @contextmenu.prevent
      >
        <span class="review-handle-pin" />
      </div>
      <div
        v-if="hasSelection && endHandle"
        class="review-sel-handle review-sel-handle-end"
        :class="{ 'is-active-handle': activeHandleVisual === 'end' }"
        :style="{
          transform: `translate3d(${endHandle.left}px, ${endHandle.top}px, 0)`,
          height: endHandle.height + 'px',
        }"
        role="slider"
        tabindex="0"
        :aria-valuemin="0"
        :aria-valuemax="text.length"
        :aria-valuenow="selectionEnd"
        aria-label="拖动调整选区终点"
        @pointerdown="onHandlePointerDown('end', $event)"
        @contextmenu.prevent
      >
        <span class="review-handle-pin" />
      </div>
    </div>
  </div>
</template>

<style>
/* Custom Touch/Mouse Review-Select Mode (Zero Native OS Callout) */
.review-select-shell {
  flex: 1;
  min-height: 0;
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.review-select-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--info-border);
  background: var(--info-soft-bg);
  color: var(--info-ink);
  font-size: 12px;
  flex: none;
}
.review-select-tip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.review-select-tip .ui-icon {
  width: 14px;
  height: 14px;
  flex: none;
}
.review-tip-mobile {
  display: none;
}
.review-select-banner-ops {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.review-select-pane {
  position: relative;
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  touch-action: pan-y;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  cursor: text;
}
.review-select-pane.is-dragging {
  cursor: grabbing;
  touch-action: none;
}
.review-select-pane.is-dragging .review-sel-handle {
  pointer-events: none;
}
.review-select-pane.is-dragging .review-select-content span {
  transition: none;
}
.review-select-content {
  padding: 0 8px 36px 0;
  font-family: 'STIX Two Text', 'Songti SC', 'SimSun', serif;
  line-height: 2;
  letter-spacing: 0.025em;
  color: var(--ink);
  white-space: pre-wrap;
  word-wrap: break-word;
  overflow-wrap: break-word;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}
.review-select-content span[data-seg-start] {
  border-radius: 3px;
  transition: background-color 0.12s ease;
}
.review-select-content .hl-continuity {
  background-color: rgba(245, 158, 11, 0.2);
  box-shadow: inset 0 -2px 0 rgba(217, 119, 6, 0.85);
}
.review-select-content .hl-continuity.is-active {
  background-color: rgba(245, 158, 11, 0.36);
  box-shadow: inset 0 -2.5px 0 rgba(180, 83, 9, 0.95);
}
.review-select-content .hl-editor {
  background-color: rgba(139, 92, 246, 0.18);
  box-shadow: inset 0 -2px 0 rgba(124, 58, 237, 0.82);
}
.review-select-content .hl-editor.is-active {
  background-color: rgba(139, 92, 246, 0.34);
  box-shadow: inset 0 -2.5px 0 rgba(109, 40, 217, 0.95);
}
.review-select-content .hl-author {
  background-color: rgba(14, 165, 233, 0.2);
  box-shadow: inset 0 -2px 0 rgba(2, 132, 199, 0.86);
}
.review-select-content .hl-author.is-active {
  background-color: rgba(14, 165, 233, 0.36);
  box-shadow: inset 0 -2.5px 0 rgba(3, 105, 161, 0.95);
}
.review-select-content .review-sel-mark {
  background-color: rgba(36, 75, 102, 0.24) !important;
  color: inherit;
  border-radius: 2px;
}
.editor[data-paper-theme='sepia'] .review-select-content .review-sel-mark {
  background-color: rgba(138, 90, 20, 0.26) !important;
}
.editor[data-paper-theme='night'] .review-select-banner {
  background: rgba(74, 134, 179, 0.16);
  border-color: rgba(115, 172, 209, 0.38);
  color: #a9d0ea;
}
.editor[data-paper-theme='night'] .review-select-banner button {
  background: #25282d;
  border-color: #363b42;
  color: #dcdad3;
}
.editor[data-paper-theme='night'] .review-select-content {
  color: #e6e3db;
}
.editor[data-paper-theme='night'] .review-select-content .hl-continuity {
  background-color: rgba(245, 158, 11, 0.26);
  box-shadow: inset 0 -2px 0 rgba(251, 191, 36, 0.9);
}
.editor[data-paper-theme='night'] .review-select-content .hl-editor {
  background-color: rgba(167, 139, 250, 0.24);
  box-shadow: inset 0 -2px 0 rgba(196, 181, 253, 0.9);
}
.editor[data-paper-theme='night'] .review-select-content .hl-author {
  background-color: rgba(56, 189, 248, 0.24);
  box-shadow: inset 0 -2px 0 rgba(125, 211, 252, 0.92);
}
.editor[data-paper-theme='night'] .review-select-content .review-sel-mark {
  background-color: rgba(96, 165, 250, 0.48) !important;
  color: #ffffff;
}

/* Draggable Start/End Handles */
.review-sel-handle {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 6;
  width: 32px;
  margin-left: -16px;
  touch-action: none;
  cursor: ew-resize;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  will-change: transform;
}
.review-sel-handle::before {
  content: '';
  position: absolute;
  left: 50%;
  top: 0;
  bottom: 0;
  width: 2.5px;
  margin-left: -1.25px;
  border-radius: 2px;
  background: var(--accent);
}
.review-handle-pin {
  position: absolute;
  left: 50%;
  width: 14px;
  height: 14px;
  margin-left: -7px;
  border-radius: 999px;
  background: var(--accent);
  border: 2px solid var(--sheet);
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.28);
  touch-action: none;
  transition: transform 0.1s ease, box-shadow 0.1s ease;
}
.review-handle-pin::after {
  content: '';
  position: absolute;
  inset: -14px;
  border-radius: 999px;
  touch-action: none;
}
.review-sel-handle-start .review-handle-pin {
  top: -11px;
}
.review-sel-handle-start.pin-compact .review-handle-pin {
  top: -3px;
}
.review-sel-handle-end .review-handle-pin {
  bottom: -11px;
}
.review-sel-handle.is-active-handle .review-handle-pin {
  transform: scale(1.22);
  box-shadow: 0 0 0 6px rgba(36, 75, 102, 0.2), 0 2px 8px rgba(0, 0, 0, 0.3);
}
.editor[data-paper-theme='night'] .review-sel-handle::before,
.editor[data-paper-theme='night'] .review-handle-pin {
  background: #60a5fa;
}
.editor[data-paper-theme='night'] .review-handle-pin {
  border-color: #1b1d20;
}
.editor[data-paper-theme='night'] .review-sel-handle.is-active-handle .review-handle-pin {
  box-shadow: 0 0 0 6px rgba(96, 165, 250, 0.28), 0 2px 8px rgba(0, 0, 0, 0.45);
}
@media (max-width: 850px), (pointer: coarse) {
  .review-sel-handle {
    width: 44px;
    margin-left: -22px;
  }
  .review-handle-pin {
    width: 18px;
    height: 18px;
    margin-left: -9px;
  }
  .review-handle-pin::after {
    inset: -16px;
  }
  .review-sel-handle-start .review-handle-pin {
    top: -14px;
  }
  .review-sel-handle-start.pin-compact .review-handle-pin {
    top: -2px;
  }
  .review-sel-handle-end .review-handle-pin {
    bottom: -14px;
  }
}
</style>
