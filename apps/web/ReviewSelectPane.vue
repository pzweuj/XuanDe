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
}>()

const paneEl = ref<HTMLDivElement>()
const contentEl = ref<HTMLDivElement>()

interface HandleRect {
  left: number
  top: number
  height: number
}

const startHandle = ref<HandleRect | null>(null)
const endHandle = ref<HandleRect | null>(null)
const isDragging = ref(false)

type ReviewSegment = {
  key: string
  start: number
  end: number
  text: string
  annKind: '' | 'continuity' | 'editor' | 'author'
  annId: string
  annActive: boolean
  selected: boolean
}

function sourcePriority(src: ReviewAnnotationRange['source']): number {
  if (src === 'author') return 3
  if (src === 'continuity') return 2
  return 1
}

const hasSelection = computed(
  () => props.selectionEnd > props.selectionStart && props.selectionStart >= 0,
)

const segments = computed<ReviewSegment[]>(() => {
  const body = props.text
  if (!body) return []

  type EventItem =
    | { pos: number; kind: 'ann'; delta: 1 | -1; range: ReviewAnnotationRange }
    | { pos: number; kind: 'sel'; delta: 1 | -1 }

  const events: EventItem[] = []
  for (const r of props.annotationRanges) {
    const start = Math.max(0, Math.min(body.length, r.start))
    const end = Math.max(0, Math.min(body.length, r.end))
    if (end <= start) continue
    events.push({ pos: start, kind: 'ann', delta: 1, range: r })
    events.push({ pos: end, kind: 'ann', delta: -1, range: r })
  }

  const selStart = Math.max(0, Math.min(body.length, props.selectionStart))
  const selEnd = Math.max(0, Math.min(body.length, props.selectionEnd))
  if (selEnd > selStart) {
    events.push({ pos: selStart, kind: 'sel', delta: 1 })
    events.push({ pos: selEnd, kind: 'sel', delta: -1 })
  }

  if (!events.length) {
    return [
      {
        key: `0-${body.length}`,
        start: 0,
        end: body.length,
        text: body,
        annKind: '',
        annId: '',
        annActive: false,
        selected: false,
      },
    ]
  }

  events.sort((a, b) => a.pos - b.pos)

  const activeId = props.activeAnnotationId
  const covering = new Set<ReviewAnnotationRange>()
  let selDepth = 0
  const out: ReviewSegment[] = []
  let cursor = 0
  let ei = 0

  const emitSlice = (start: number, end: number) => {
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
    out.push({
      key: `${start}-${end}-${top?.id ?? ''}-${selDepth > 0 ? 1 : 0}`,
      start,
      end,
      text: body.slice(start, end),
      annKind,
      annId: top?.id ?? '',
      annActive: hasActive,
      selected: selDepth > 0,
    })
  }

  while (ei < events.length) {
    const pos = events[ei].pos
    if (pos > cursor) {
      emitSlice(cursor, pos)
      cursor = pos
    }
    while (ei < events.length && events[ei].pos === pos) {
      const ev = events[ei++]
      if (ev.kind === 'ann') {
        if (ev.delta === 1) covering.add(ev.range)
        else covering.delete(ev.range)
      } else {
        selDepth += ev.delta
      }
    }
  }
  if (cursor < body.length) emitSlice(cursor, body.length)
  return out
})

function clampOffset(offset: number): number {
  return Math.max(0, Math.min(props.text.length, offset))
}

function getOffsetFromNode(node: Node | null, localOffset: number): number | null {
  const root = contentEl.value
  if (!node || !root || !root.contains(node)) return null
  if (node.nodeType === Node.TEXT_NODE) {
    const span = node.parentElement?.closest<HTMLElement>('[data-seg-start]')
    if (!span || !root.contains(span)) return null
    const segStart = Number(span.dataset.segStart)
    const segEnd = Number(span.dataset.segEnd)
    if (!Number.isFinite(segStart) || !Number.isFinite(segEnd)) return null
    return Math.max(segStart, Math.min(segEnd, segStart + localOffset))
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    const el = node as HTMLElement
    const span = el.closest<HTMLElement>('[data-seg-start]')
    if (span && root.contains(span)) {
      const segStart = Number(span.dataset.segStart)
      const segEnd = Number(span.dataset.segEnd)
      return localOffset <= 0 ? segStart : segEnd
    }
  }
  return null
}

function getOffsetByRectFallback(clientX: number, clientY: number): number | null {
  const root = contentEl.value
  if (!root) return null
  const rootRect = root.getBoundingClientRect()
  if (clientY < rootRect.top) return 0
  if (clientY > rootRect.bottom) return props.text.length

  const spans = root.querySelectorAll<HTMLElement>('[data-seg-start]')
  let bestSpan: HTMLElement | null = null
  let bestDist = Number.POSITIVE_INFINITY

  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]
    const rects = span.getClientRects()
    for (let j = 0; j < rects.length; j++) {
      const r = rects[j]
      if (r.width === 0 && r.height === 0) continue
      const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0
      const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0
      const dist = dy * 4 + dx
      if (dist < bestDist) {
        bestDist = dist
        bestSpan = span
        if (dist === 0) break
      }
    }
    if (bestDist === 0) break
  }

  if (!bestSpan) return null
  const segStart = Number(bestSpan.dataset.segStart)
  const segEnd = Number(bestSpan.dataset.segEnd)
  const textNode = bestSpan.firstChild
  if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return segStart

  const len = textNode.textContent?.length ?? 0
  if (len <= 1) return segStart

  const range = document.createRange()
  let bestIdx = 0
  let bestCharDist = Number.POSITIVE_INFINITY
  // Coarse step then fine search for long spans
  const step = len > 120 ? Math.max(1, Math.floor(len / 40)) : 1
  let coarseIdx = 0
  for (let idx = 0; idx < len; idx += step) {
    range.setStart(textNode, idx)
    range.setEnd(textNode, Math.min(len, idx + 1))
    const r = range.getBoundingClientRect()
    if (r.width === 0 && r.height === 0) continue
    const cy = r.top + r.height / 2
    const cx = r.left + r.width / 2
    const dist = Math.abs(clientY - cy) * 5 + Math.abs(clientX - cx)
    if (dist < bestCharDist) {
      bestCharDist = dist
      coarseIdx = idx
      bestIdx = idx
    }
  }
  if (step > 1) {
    const lo = Math.max(0, coarseIdx - step)
    const hi = Math.min(len - 1, coarseIdx + step)
    for (let idx = lo; idx <= hi; idx++) {
      range.setStart(textNode, idx)
      range.setEnd(textNode, Math.min(len, idx + 1))
      const r = range.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) continue
      const cy = r.top + r.height / 2
      const cx = r.left + r.width / 2
      const dist = Math.abs(clientY - cy) * 5 + Math.abs(clientX - cx)
      if (dist < bestCharDist) {
        bestCharDist = dist
        bestIdx = idx
      }
    }
  }
  range.setStart(textNode, bestIdx)
  range.setEnd(textNode, Math.min(len, bestIdx + 1))
  const finalRect = range.getBoundingClientRect()
  const afterHalf = clientX > finalRect.left + finalRect.width * 0.65 ? 1 : 0
  return Math.max(segStart, Math.min(segEnd, segStart + bestIdx + afterHalf))
}

function getOffsetAtPoint(clientX: number, clientY: number): number | null {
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
  return getOffsetByRectFallback(clientX, clientY)
}

const SENTENCE_END_RE = /[。！？；!?;\n]/
const TRAILING_CLOSERS_RE = /[”’」』】）》"'\])]/
const CLAUSE_BREAK_RE = /[，,、：:——]/
const WS_RE = /[\s\u3000]/

function findSentenceBounds(body: string, rawOffset: number): { start: number; end: number } | null {
  if (!body.length) return null
  let idx = Math.max(0, Math.min(body.length - 1, rawOffset))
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

function computeSelectionGeometry(): SelectionPosition | null {
  const pane = paneEl.value
  const root = contentEl.value
  if (!pane || !root || !hasSelection.value) {
    startHandle.value = null
    endHandle.value = null
    return null
  }
  const marks = root.querySelectorAll<HTMLElement>('.review-sel-mark')
  if (!marks.length) {
    startHandle.value = null
    endHandle.value = null
    return null
  }

  const rects: DOMRect[] = []
  marks.forEach((m) => {
    const list = m.getClientRects()
    for (let i = 0; i < list.length; i++) {
      const r = list[i]
      if (r.width > 0.5 && r.height > 0.5) rects.push(r)
    }
  })
  if (!rects.length) {
    startHandle.value = null
    endHandle.value = null
    return null
  }

  const paneRect = pane.getBoundingClientRect()
  const first = rects[0]
  const last = rects[rects.length - 1]

  startHandle.value = {
    left: first.left - paneRect.left + pane.scrollLeft,
    top: first.top - paneRect.top + pane.scrollTop,
    height: first.height,
  }
  endHandle.value = {
    left: last.right - paneRect.left + pane.scrollLeft,
    top: last.top - paneRect.top + pane.scrollTop,
    height: last.height,
  }

  // Compute toolbar anchor relative to `.manuscript-stage`
  const stage = pane.closest('.manuscript-stage') as HTMLElement | null
  const anchorRect = (stage ?? pane).getBoundingClientRect()

  let minTop = Number.POSITIVE_INFINITY
  let maxBottom = Number.NEGATIVE_INFINITY
  for (const r of rects) {
    if (r.top < minTop) minTop = r.top
    if (r.bottom > maxBottom) maxBottom = r.bottom
  }

  // Hide toolbar if the selection is scrolled completely out of the pane viewport
  if (maxBottom < paneRect.top || minTop > paneRect.bottom) {
    return null
  }

  const visibleTop = Math.max(paneRect.top, minTop) - anchorRect.top
  const visibleBottom = Math.min(paneRect.bottom, maxBottom) - anchorRect.top
  const sameLine = Math.abs(last.top - first.top) < Math.max(first.height, 20) * 0.6
  const rawCenterX = sameLine
    ? (first.left + last.right) / 2 - anchorRect.left
    : Math.min(anchorRect.width * 0.5, Math.max(first.left - anchorRect.left, 120))

  const spaceAbove = visibleTop
  const spaceBelow = anchorRect.height - visibleBottom
  const above = spaceAbove > spaceBelow
  const clearance = 14
  return {
    left: rawCenterX,
    top: above ? Math.max(4, visibleTop - clearance) : Math.min(anchorRect.height - 4, visibleBottom + clearance),
    placement: above ? 'above' : 'below',
  }
}

function emitSelection(start: number, end: number, hideToolbar = false) {
  const norm = normalizeSpan(start, end)
  if (!norm) {
    emit('clearSelection')
    return
  }
  const snippet = props.text.slice(norm.start, norm.end)
  emit('select', {
    start: norm.start,
    end: norm.end,
    text: snippet,
    position: hideToolbar ? null : computeSelectionGeometry(),
  })
}

async function syncGeometry(hideToolbar = false) {
  await nextTick()
  if (!hasSelection.value) {
    startHandle.value = null
    endHandle.value = null
    return
  }
  const pos = computeSelectionGeometry()
  if (!hideToolbar) {
    const snippet = props.text.slice(props.selectionStart, props.selectionEnd)
    if (snippet.trim()) {
      emit('select', {
        start: props.selectionStart,
        end: props.selectionEnd,
        text: snippet,
        position: pos,
      })
    }
  }
}

watch(
  () => [props.selectionStart, props.selectionEnd, props.text, props.fontSize],
  () => {
    void nextTick(() => {
      if (!hasSelection.value) {
        startHandle.value = null
        endHandle.value = null
        return
      }
      computeSelectionGeometry()
    })
  },
  { flush: 'post' },
)

// Scroll sync (rAF throttled)
let scrollRaf = 0
function onPaneScroll() {
  if (!hasSelection.value || isDragging.value) return
  if (scrollRaf) return
  scrollRaf = window.requestAnimationFrame(() => {
    scrollRaf = 0
    void syncGeometry(false)
  })
}

// --- Handle dragging (Start / End) ---
let activeHandle: 'start' | 'end' | null = null
let handleAnchor = 0
let autoScrollRaf = 0
let lastDragClientY = 0
let lastDragClientX = 0

function stopAutoScroll() {
  if (autoScrollRaf) {
    window.cancelAnimationFrame(autoScrollRaf)
    autoScrollRaf = 0
  }
}

function updateSelectionFromDragPoint(clientX: number, clientY: number) {
  const off = getOffsetAtPoint(clientX, clientY)
  if (off === null) return
  let s = Math.min(handleAnchor, off)
  let e = Math.max(handleAnchor, off)
  if (s === e) {
    if (e < props.text.length) e++
    else if (s > 0) s--
  }
  emitSelection(s, e, true)
}

function tickAutoScroll() {
  autoScrollRaf = 0
  if (!isDragging.value || !paneEl.value) return
  const rect = paneEl.value.getBoundingClientRect()
  const edge = 44
  let delta = 0
  if (lastDragClientY < rect.top + edge) {
    delta = -Math.max(4, Math.round((rect.top + edge - lastDragClientY) * 0.3))
  } else if (lastDragClientY > rect.bottom - edge) {
    delta = Math.max(4, Math.round((lastDragClientY - (rect.bottom - edge)) * 0.3))
  }
  if (delta !== 0) {
    const before = paneEl.value.scrollTop
    paneEl.value.scrollTop += delta
    if (paneEl.value.scrollTop !== before) {
      updateSelectionFromDragPoint(lastDragClientX, lastDragClientY)
    }
    autoScrollRaf = window.requestAnimationFrame(tickAutoScroll)
  }
}

function onHandlePointerDown(which: 'start' | 'end', e: PointerEvent) {
  e.preventDefault()
  e.stopPropagation()
  activeHandle = which
  handleAnchor = which === 'start' ? props.selectionEnd : props.selectionStart
  isDragging.value = true
  lastDragClientX = e.clientX
  lastDragClientY = e.clientY
  ;(e.currentTarget as HTMLElement | null)?.setPointerCapture?.(e.pointerId)
}

function onHandlePointerMove(e: PointerEvent) {
  if (!activeHandle) return
  e.preventDefault()
  e.stopPropagation()
  lastDragClientX = e.clientX
  // Slight vertical bias toward text line center so finger doesn't hide target char
  const yBias = activeHandle === 'start' ? 12 : -12
  lastDragClientY = e.clientY + yBias
  updateSelectionFromDragPoint(lastDragClientX, lastDragClientY)
  if (!autoScrollRaf) autoScrollRaf = window.requestAnimationFrame(tickAutoScroll)
}

function onHandlePointerUp(e: PointerEvent) {
  if (!activeHandle) return
  e.preventDefault()
  e.stopPropagation()
  activeHandle = null
  isDragging.value = false
  stopAutoScroll()
  ;(e.currentTarget as HTMLElement | null)?.releasePointerCapture?.(e.pointerId)
  void syncGeometry(false)
}

// --- Mouse drag & click selection ---
let mouseDown = false
let mouseMoved = false
let mouseDownX = 0
let mouseDownY = 0
let mouseStartOffset: number | null = null

function onContentPointerDown(e: PointerEvent) {
  if (e.pointerType !== 'mouse' || e.button !== 0) return
  if ((e.target as HTMLElement | null)?.closest('.review-sel-handle')) return
  const off = getOffsetAtPoint(e.clientX, e.clientY)
  mouseDown = true
  mouseMoved = false
  mouseDownX = e.clientX
  mouseDownY = e.clientY
  mouseStartOffset = off
}

function onWindowPointerMove(e: PointerEvent) {
  if (!mouseDown || e.pointerType !== 'mouse') return
  const dx = e.clientX - mouseDownX
  const dy = e.clientY - mouseDownY
  if (!mouseMoved && Math.hypot(dx, dy) < 6) return
  if (!mouseMoved) {
    mouseMoved = true
    isDragging.value = true
    handleAnchor = mouseStartOffset ?? getOffsetAtPoint(mouseDownX, mouseDownY) ?? 0
  }
  const cur = getOffsetAtPoint(e.clientX, e.clientY)
  if (cur !== null && cur !== handleAnchor) {
    emitSelection(handleAnchor, cur, true)
  }
}

function handleTapAt(offset: number | null) {
  if (offset === null) {
    if (hasSelection.value) emit('clearSelection')
    return
  }
  // Sync annotation focus if tapped inside an annotation highlight
  const hitAnn = props.annotationRanges.find((r) => offset >= r.start && offset <= r.end)
  if (hitAnn) {
    emit('activateAnnotation', hitAnn.id)
  }
  // Tapping inside already-selected range clears selection
  if (hasSelection.value && offset >= props.selectionStart && offset <= props.selectionEnd) {
    emit('clearSelection')
    return
  }
  const bounds = findSentenceBounds(props.text, offset)
  if (!bounds) {
    if (hasSelection.value) emit('clearSelection')
    return
  }
  const snippet = props.text.slice(bounds.start, bounds.end)
  emit('select', { start: bounds.start, end: bounds.end, text: snippet, position: null })
  void syncGeometry(false)
}

function onWindowPointerUp(e: PointerEvent) {
  if (!mouseDown || e.pointerType !== 'mouse') return
  mouseDown = false
  const wasDrag = mouseMoved
  mouseMoved = false
  isDragging.value = false
  if (wasDrag) {
    void syncGeometry(false)
  } else {
    handleTapAt(mouseStartOffset)
  }
  mouseStartOffset = null
}

// --- Touch: passive scroll + tap-to-select-sentence + long-press-drag ---
let touchActive = false
let touchMoved = false
let touchLongPressActive = false
let touchStartX = 0
let touchStartY = 0
let touchStartTime = 0
let touchStartOffset: number | null = null
let longPressTimer: ReturnType<typeof setTimeout> | null = null

function clearLongPressTimer() {
  if (longPressTimer) {
    clearTimeout(longPressTimer)
    longPressTimer = null
  }
}

function onActiveTouchMove(e: TouchEvent) {
  if (!touchLongPressActive || e.touches.length !== 1) return
  e.preventDefault()
  const t = e.touches[0]
  lastDragClientX = t.clientX
  lastDragClientY = t.clientY - 18
  updateSelectionFromDragPoint(lastDragClientX, lastDragClientY)
  if (!autoScrollRaf) autoScrollRaf = window.requestAnimationFrame(tickAutoScroll)
}

function detachActiveTouchMove() {
  window.removeEventListener('touchmove', onActiveTouchMove)
}

function onContentTouchStart(e: TouchEvent) {
  if (e.touches.length !== 1) {
    clearLongPressTimer()
    touchActive = false
    return
  }
  if ((e.target as HTMLElement | null)?.closest('.review-sel-handle')) return
  const t = e.touches[0]
  touchActive = true
  touchMoved = false
  touchLongPressActive = false
  touchStartX = t.clientX
  touchStartY = t.clientY
  touchStartTime = Date.now()
  touchStartOffset = getOffsetAtPoint(t.clientX, t.clientY)

  clearLongPressTimer()
  longPressTimer = setTimeout(() => {
    longPressTimer = null
    if (!touchActive || touchMoved || touchStartOffset === null) return
    touchLongPressActive = true
    isDragging.value = true
    handleAnchor = touchStartOffset
    const initEnd = Math.min(props.text.length, touchStartOffset + 2)
    emitSelection(touchStartOffset, initEnd > touchStartOffset ? initEnd : Math.max(0, touchStartOffset - 1), true)
    try {
      navigator.vibrate?.(12)
    } catch {
      // ignore unsupported vibrate
    }
    window.addEventListener('touchmove', onActiveTouchMove, { passive: false })
  }, 280)
}

function onContentTouchMove(e: TouchEvent) {
  if (!touchActive || touchLongPressActive || e.touches.length !== 1) return
  const t = e.touches[0]
  if (Math.hypot(t.clientX - touchStartX, t.clientY - touchStartY) >= 8) {
    touchMoved = true
    clearLongPressTimer()
  }
}

function onContentTouchEnd() {
  clearLongPressTimer()
  if (!touchActive) return
  touchActive = false
  const wasLongPress = touchLongPressActive
  touchLongPressActive = false
  detachActiveTouchMove()
  stopAutoScroll()
  isDragging.value = false

  if (wasLongPress) {
    void syncGeometry(false)
  } else if (!touchMoved && Date.now() - touchStartTime < 450) {
    handleTapAt(touchStartOffset)
  }
  touchStartOffset = null
}

function onContentTouchCancel() {
  clearLongPressTimer()
  touchActive = false
  touchLongPressActive = false
  isDragging.value = false
  detachActiveTouchMove()
  stopAutoScroll()
  touchStartOffset = null
}

function scrollToOffset(offset: number, endOffset?: number) {
  const pane = paneEl.value
  const root = contentEl.value
  if (!pane || !root) return
  const clamped = Math.max(0, Math.min(props.text.length, offset))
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
      const localStart = Math.max(0, Math.min(len - 1, clamped - targetSegStart))
      const localEnd =
        typeof endOffset === 'number' && endOffset > clamped
          ? Math.max(localStart + 1, Math.min(len, endOffset - targetSegStart))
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
  const target = Math.max(
    0,
    Math.min(maxScroll, Math.round(pane.scrollTop + (rectTop - paneRect.top) - anchorOffset)),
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
  pane.scrollTop = Math.max(0, Math.min(maxScroll, top))
}

function onResize() {
  if (hasSelection.value) void syncGeometry(false)
}

onMounted(() => {
  window.addEventListener('pointermove', onWindowPointerMove)
  window.addEventListener('pointerup', onWindowPointerUp)
  window.addEventListener('resize', onResize)
})

onBeforeUnmount(() => {
  clearLongPressTimer()
  detachActiveTouchMove()
  stopAutoScroll()
  if (scrollRaf) window.cancelAnimationFrame(scrollRaf)
  window.removeEventListener('pointermove', onWindowPointerMove)
  window.removeEventListener('pointerup', onWindowPointerUp)
  window.removeEventListener('resize', onResize)
})

defineExpose({ scrollToOffset, syncGeometry, getScrollTop, setScrollTop })
</script>

<template>
  <div class="review-select-shell" @contextmenu.prevent>
    <div class="review-select-banner">
      <span class="review-select-tip">
        <UiIcon name="eye" />
        <span class="review-tip-desktop">划词审阅模式（已屏蔽系统菜单）· 轻点选句或拖选，拖动手柄可逐字微调</span>
        <span class="review-tip-mobile">划词审阅 · 轻点选句，拖手柄微调</span>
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
        @touchstart.passive="onContentTouchStart"
        @touchmove.passive="onContentTouchMove"
        @touchend="onContentTouchEnd"
        @touchcancel="onContentTouchCancel"
      >
        <span
          v-for="seg in segments"
          :key="seg.key"
          :data-seg-start="seg.start"
          :data-seg-end="seg.end"
          :data-ann-id="seg.annId || undefined"
          :class="[
            seg.annKind ? `hl-${seg.annKind}` : '',
            { 'is-active': seg.annActive, 'review-sel-mark': seg.selected },
          ]"
        >{{ seg.text }}</span>&#8203;
      </div>

      <!-- Draggable start & end handles for effortless mobile/desktop fine adjustment -->
      <div
        v-if="hasSelection && startHandle"
        class="review-sel-handle review-sel-handle-start"
        :style="{
          left: startHandle.left + 'px',
          top: startHandle.top + 'px',
          height: startHandle.height + 'px',
        }"
        role="slider"
        aria-label="拖动调整选区起点"
        @pointerdown="onHandlePointerDown('start', $event)"
        @pointermove="onHandlePointerMove"
        @pointerup="onHandlePointerUp"
        @pointercancel="onHandlePointerUp"
        @contextmenu.prevent
      >
        <span class="review-handle-pin" />
      </div>
      <div
        v-if="hasSelection && endHandle"
        class="review-sel-handle review-sel-handle-end"
        :style="{
          left: endHandle.left + 'px',
          top: endHandle.top + 'px',
          height: endHandle.height + 'px',
        }"
        role="slider"
        aria-label="拖动调整选区终点"
        @pointerdown="onHandlePointerDown('end', $event)"
        @pointermove="onHandlePointerMove"
        @pointerup="onHandlePointerUp"
        @pointercancel="onHandlePointerUp"
        @contextmenu.prevent
      >
        <span class="review-handle-pin" />
      </div>
    </div>
  </div>
</template>
