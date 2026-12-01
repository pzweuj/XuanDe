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
  const a = tokenize(oldText)
  const b = tokenize(newText)

  // Trim shared prefix and suffix to keep DP small even on long chapters.
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  )
    suffix++

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const parts: DiffSegment[] = []
  if (prefix) parts.push({ type: 'same', text: a.slice(0, prefix).join('') })

  // Fall back to line-level diff if the changed middle section is huge.
  if (midA.length * midB.length > 600_000) {
    const la = midA.join('').split('\n')
    const lb = midB.join('').split('\n')
    const m = la.length
    const n = lb.length
    if (m * n <= 200_000) {
      const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
      for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
          dp[i][j] = la[i] === lb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
        }
      }
      let i = 0
      let j = 0
      while (i < m && j < n) {
        if (la[i] === lb[j]) {
          parts.push({ type: 'same', text: la[i] + (i < m - 1 ? '\n' : '') })
          i++
          j++
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          parts.push({ type: 'del', text: la[i] + (i < m - 1 ? '\n' : '') })
          i++
        } else {
          parts.push({ type: 'add', text: lb[j] + (j < n - 1 ? '\n' : '') })
          j++
        }
      }
      while (i < m) parts.push({ type: 'del', text: la[i++] + (i < m ? '\n' : '') })
      while (j < n) parts.push({ type: 'add', text: lb[j++] + (j < n ? '\n' : '') })
    } else {
      if (midA.length) parts.push({ type: 'del', text: midA.join('') })
      if (midB.length) parts.push({ type: 'add', text: midB.join('') })
    }
  } else {
    const m = midA.length
    const n = midB.length
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] =
          midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        parts.push({ type: 'same', text: midA[i] })
        i++
        j++
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        parts.push({ type: 'del', text: midA[i++] })
      } else {
        parts.push({ type: 'add', text: midB[j++] })
      }
    }
    while (i < m) parts.push({ type: 'del', text: midA[i++] })
    while (j < n) parts.push({ type: 'add', text: midB[j++] })
  }

  if (suffix) parts.push({ type: 'same', text: a.slice(a.length - suffix).join('') })
  const segments = merge(parts)
  let added = 0
  let removed = 0
  for (const s of segments) {
    const count = Array.from(s.text.replace(/\s/g, '')).length
    if (s.type === 'add') added += count
    if (s.type === 'del') removed += count
  }
  return { segments, added, removed }
}
