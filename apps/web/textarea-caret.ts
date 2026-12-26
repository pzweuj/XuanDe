const MIRROR_PROPS = [
  'direction',
  'boxSizing',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'borderStyle',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'fontStretch',
  'fontSize',
  'fontSizeAdjust',
  'fontKerning',
  'fontFeatureSettings',
  'lineHeight',
  'fontFamily',
  'textAlign',
  'textTransform',
  'textIndent',
  'textDecoration',
  'letterSpacing',
  'wordSpacing',
  'wordBreak',
  'lineBreak',
  'hyphens',
  'tabSize',
] as const

export interface SelectionPosition {
  left: number
  top: number
  placement: 'above' | 'below'
}

export interface TextareaRangeMetrics {
  startTop: number
  endTop: number
  bottom: number
  lineHeight: number
}

let cachedMirror: HTMLDivElement | null = null
let cachedStyleKey = ''
let cachedLineHeight = 32
let cachedBorderTop = 0

function getMirror(): HTMLDivElement {
  if (!cachedMirror) {
    const div = document.createElement('div')
    div.setAttribute('aria-hidden', 'true')
    div.style.position = 'fixed'
    div.style.top = '-9999px'
    div.style.left = '-9999px'
    div.style.visibility = 'hidden'
    div.style.pointerEvents = 'none'
    div.style.whiteSpace = 'pre-wrap'
    div.style.wordWrap = 'break-word'
    div.style.overflowWrap = 'break-word'
    document.body.appendChild(div)
    cachedMirror = div
  }
  return cachedMirror
}

function prepareMirror(el: HTMLTextAreaElement): {
  mirror: HTMLDivElement
  lineHeight: number
  borderTop: number
} {
  const mirror = getMirror()
  const key = `${el.clientWidth}:${el.style.fontSize}:${el.className}:${document.documentElement.dataset.theme ?? ''}`
  if (key !== cachedStyleKey) {
    const style = window.getComputedStyle(el)
    for (const prop of MIRROR_PROPS) {
      mirror.style[prop] = style[prop]
    }
    const borderX =
      (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0)
    cachedBorderTop = parseFloat(style.borderTopWidth) || 0
    mirror.style.width = `${el.clientWidth + borderX}px`
    mirror.style.height = 'auto'
    mirror.style.overflowX = 'hidden'
    mirror.style.overflowY = 'hidden'
    mirror.style.scrollbarGutter = 'auto'
    cachedLineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.8 || 32
    cachedStyleKey = key
  }
  mirror.textContent = ''
  return { mirror, lineHeight: cachedLineHeight, borderTop: cachedBorderTop }
}

/**
 * Measure exact vertical pixel offsets (in the textarea's content scroll coordinate space)
 * for a `[start, end)` range inside a `<textarea>`.
 */
export function getTextareaRangeMetrics(
  el: HTMLTextAreaElement,
  start: number,
  end: number,
): TextareaRangeMetrics | null {
  if (typeof window === 'undefined') return null
  const value = el.value
  const clampedStart = Math.max(0, Math.min(value.length, start))
  const clampedEnd = Math.max(clampedStart, Math.min(value.length, end))
  const { mirror, lineHeight, borderTop } = prepareMirror(el)

  const before = document.createTextNode(value.slice(0, clampedStart))
  const rangeSpan = document.createElement('span')
  rangeSpan.textContent = clampedEnd > clampedStart ? value.slice(clampedStart, clampedEnd) : '\u200b'
  // Trailing text after clampedEnd never affects [start, end) layout metrics; omitting it avoids reflowing the rest of long chapters.
  mirror.append(before, rangeSpan)

  const mirrorRect = mirror.getBoundingClientRect()
  const contentOriginTop = mirrorRect.top + borderTop
  const rectList = Array.from(rangeSpan.getClientRects()).filter((r) => r.width > 0 || r.height > 0)
  const fallbackRect = rangeSpan.getBoundingClientRect()
  const firstRect = rectList[0] ?? fallbackRect
  const lastRect = rectList[rectList.length - 1] ?? fallbackRect

  const startTop = firstRect.top - contentOriginTop
  const endTop = lastRect.top - contentOriginTop
  const bottom = lastRect.bottom - contentOriginTop
  mirror.textContent = ''

  if (!Number.isFinite(startTop) || !Number.isFinite(bottom)) return null
  return { startTop, endTop, bottom, lineHeight }
}

/**
 * Measure the anchor position (relative to the textarea's top-left box)
 * of the selected range inside a `<textarea>` using a styled mirror element.
 */
export function getTextareaSelectionPosition(
  el: HTMLTextAreaElement,
  start: number,
  end: number,
): SelectionPosition | null {
  if (typeof window === 'undefined' || end <= start) return null
  const { mirror, lineHeight } = prepareMirror(el)

  const value = el.value
  const before = document.createTextNode(value.slice(0, start))
  const startMark = document.createElement('span')
  startMark.textContent = '\u200b'
  const selected = document.createTextNode(value.slice(start, end))
  const endMark = document.createElement('span')
  endMark.textContent = '\u200b'

  mirror.append(before, startMark, selected, endMark)

  const startTop = startMark.offsetTop - el.scrollTop
  const endTop = endMark.offsetTop - el.scrollTop
  const startLeft = startMark.offsetLeft - el.scrollLeft
  const endLeft = endMark.offsetLeft - el.scrollLeft
  mirror.textContent = ''

  // If the entire selection is scrolled completely out of view, hide toolbar
  if (endTop + lineHeight < 0 || startTop > el.clientHeight) {
    return null
  }

  const sameLine = Math.abs(endTop - startTop) < lineHeight * 0.6
  const rawCenterX = sameLine
    ? (startLeft + endLeft) / 2
    : Math.min(el.clientWidth * 0.5, Math.max(startLeft, 120))

  const visibleTop = Math.max(0, startTop)
  const visibleBottom = Math.min(el.clientHeight, endTop + lineHeight)

  const above = visibleTop > el.clientHeight - visibleBottom
  return { left: rawCenterX, top: above ? visibleTop : visibleBottom, placement: above ? 'above' : 'below' }
}
