const MIRROR_PROPS = [
  'direction',
  'boxSizing',
  'width',
  'overflowX',
  'overflowY',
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
  'lineHeight',
  'fontFamily',
  'textAlign',
  'textTransform',
  'textIndent',
  'textDecoration',
  'letterSpacing',
  'wordSpacing',
  'tabSize',
] as const

export interface SelectionPosition {
  left: number
  top: number
  placement: 'above' | 'below'
}

let cachedMirror: HTMLDivElement | null = null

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
  const style = window.getComputedStyle(el)
  const mirror = getMirror()

  for (const prop of MIRROR_PROPS) {
    mirror.style[prop] = style[prop]
  }
  // Match exact clientWidth so wrapping accounts for scrollbar width
  const borderX =
    (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0)
  mirror.style.width = `${el.clientWidth + borderX}px`
  mirror.style.height = 'auto'
  mirror.textContent = ''

  const value = el.value
  const before = document.createTextNode(value.slice(0, start))
  const startMark = document.createElement('span')
  startMark.textContent = '\u200b'
  const selected = document.createTextNode(value.slice(start, end))
  const endMark = document.createElement('span')
  endMark.textContent = '\u200b'

  mirror.append(before, startMark, selected, endMark)

  const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.8 || 32
  const startTop = startMark.offsetTop - el.scrollTop
  const endTop = endMark.offsetTop - el.scrollTop
  const startLeft = startMark.offsetLeft - el.scrollLeft
  const endLeft = endMark.offsetLeft - el.scrollLeft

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

  const minClearanceTop = 52
  const placement: 'above' | 'below' = visibleTop >= minClearanceTop ? 'above' : 'below'
  const top = placement === 'above' ? visibleTop - 8 : Math.min(el.clientHeight - 44, visibleBottom + 8)

  const padX = Math.min(150, el.clientWidth / 2)
  const left = Math.max(padX, Math.min(el.clientWidth - padX, rawCenterX))

  return { left, top, placement }
}
