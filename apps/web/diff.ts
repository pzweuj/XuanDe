import { countWords } from './client'

export interface DiffSegment {
  type: 'same' | 'add' | 'del'
  text: string
}

function tokenize(text: string): string[] {
  if (!text) return []
  // Split into CJK characters, words, whitespace runs, or punctuation for clean Chinese diffs.
  return text.match(/\r?\n|[ \t]+|[A-Za-z0-9_]+|[\u4e00-\u9fff]|[^\sA-Za-z0-9_\u4e00-\u9fff]/g) ?? []
}

function merge(parts: DiffSegment[]): DiffSegment[] {
  const out: DiffSegment[] = []
  for (const p of parts) {
    if (!p.text) continue
    const last = out.at(-1)
    if (last && last.type === p.type) last.text += p.text
    else out.push({ ...p })
  }
  return out
}

/**
 * Myers O(ND) shortest-edit-script diff. Returns null if edit distance exceeds `maxD`
 * so huge completely-rewritten chapters fall back gracefully without excessive memory.
 */
function myersDiff(a: string[], b: string[], maxD: number): DiffSegment[] | null {
  const n = a.length
  const m = b.length
  if (n === 0) return m ? [{ type: 'add', text: b.join('') }] : []
  if (m === 0) return [{ type: 'del', text: a.join('') }]

  const limit = Math.min(maxD, n + m)
  const offset = limit
  const v = new Int32Array(2 * limit + 1)
  const trace: Int32Array[] = []
  let foundD = -1

  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(offset - d, offset + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1]
      } else {
        x = v[offset + k - 1] + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        foundD = d
        break
      }
    }
    if (foundD >= 0) break
  }

  if (foundD < 0) return null

  const rev: DiffSegment[] = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d]
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && prev[d + k - 1] < prev[d + k + 1])) {
      prevK = k + 1
    } else {
      prevK = k - 1
    }
    const prevX = prev[d + prevK]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      rev.push({ type: 'same', text: a[x - 1] })
      x--
      y--
    }
    if (x === prevX) {
      rev.push({ type: 'add', text: b[y - 1] })
      y--
    } else {
      rev.push({ type: 'del', text: a[x - 1] })
      x--
    }
  }
  while (x > 0 && y > 0) {
    rev.push({ type: 'same', text: a[x - 1] })
    x--
    y--
  }
  rev.reverse()
  return rev
}

function diffTokensBounded(oldText: string, newText: string, maxD = 1800): DiffSegment[] {
  const a = tokenize(oldText)
  const b = tokenize(newText)
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const parts: DiffSegment[] = []
  if (prefix) parts.push({ type: 'same', text: a.slice(0, prefix).join('') })

  const tokenResult = myersDiff(midA, midB, maxD)
  if (tokenResult) {
    parts.push(...tokenResult)
  } else {
    const la = midA.join('').split('\n').map((line, i, arr) => (i < arr.length - 1 ? line + '\n' : line))
    const lb = midB.join('').split('\n').map((line, i, arr) => (i < arr.length - 1 ? line + '\n' : line))
    const lineResult = myersDiff(la, lb, 1000)
    if (lineResult) {
      parts.push(...lineResult)
    } else {
      if (midA.length) parts.push({ type: 'del', text: midA.join('') })
      if (midB.length) parts.push({ type: 'add', text: midB.join('') })
    }
  }

  if (suffix) parts.push({ type: 'same', text: a.slice(a.length - suffix).join('') })
  return parts
}

function splitParagraphChunks(text: string): string[] {
  if (!text) return []
  const lines = text.split('\n')
  return lines.map((line, i) => (i < lines.length - 1 ? line + '\n' : line))
}

export function diffText(oldText: string, newText: string): {
  segments: DiffSegment[]
  added: number
  removed: number
} {
  if (oldText === newText) {
    return {
      segments: oldText ? [{ type: 'same', text: oldText }] : [],
      added: 0,
      removed: 0,
    }
  }

  let parts: DiffSegment[]
  // Two-stage paragraph -> token diff for long chapters (> 5000 chars) to avoid O(ND) memory spikes on main thread
  if (oldText.length + newText.length > 5000) {
    const pa = splitParagraphChunks(oldText)
    const pb = splitParagraphChunks(newText)
    const paraDiff = myersDiff(pa, pb, 1200)
    if (paraDiff) {
      const mergedParas = merge(paraDiff)
      parts = []
      for (let i = 0; i < mergedParas.length; i++) {
        const cur = mergedParas[i]
        const next = mergedParas[i + 1]
        if (cur.type === 'del' && next?.type === 'add') {
          parts.push(...diffTokensBounded(cur.text, next.text, 900))
          i++
        } else if (cur.type === 'add' && next?.type === 'del') {
          parts.push(...diffTokensBounded(next.text, cur.text, 900))
          i++
        } else {
          parts.push(cur)
        }
      }
    } else {
      parts = diffTokensBounded(oldText, newText, 1200)
    }
  } else {
    parts = diffTokensBounded(oldText, newText, 1800)
  }

  const segments = merge(parts)
  let added = 0
  let removed = 0
  for (const s of segments) {
    if (s.type === 'add') added += countWords(s.text)
    else if (s.type === 'del') removed += countWords(s.text)
  }
  return { segments, added, removed }
}
