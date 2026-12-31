import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'

declare const __XUANDE_APP_VERSION__: string | undefined

function resolveAppVersion(): string {
  if (typeof __XUANDE_APP_VERSION__ === 'string' && __XUANDE_APP_VERSION__) {
    return __XUANDE_APP_VERSION__
  }
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version?: string
    }
    if (pkg.version) return pkg.version
  } catch {
    // ignore
  }
  return '3.3.3'
}

export const APP_VERSION = resolveAppVersion()

export const id = randomUUID
export const uid = z.string().uuid()
export const label = z.string().trim().min(1).max(240)
export const prose = z.string().max(2_000_000)
export const hash = (s: string) => createHash('sha256').update(s).digest('hex')
export class Problem extends Error {
  statusCode: number
  constructor(code: number, message: string) {
    super(message)
    this.statusCode = code
  }
}
export function fail(code: number, message: string): never {
  throw new Problem(code, message)
}
export function atomic(path: string, content: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = path + '.' + id() + '.tmp'
  try {
    writeFileSync(temp, content, { mode: 0o600, flush: true })
    renameSync(temp, path)
  } catch (err) {
    try {
      unlinkSync(temp)
    } catch {
      // ignore cleanup errors
    }
    throw err
  }
}
export const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '')
export function openDb(path: string) {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-4000; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=0; PRAGMA journal_size_limit=8388608;',
  )
  return db
}
export function closeDb(db: DatabaseSync) {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  } catch {
    // ignore checkpoint errors during shutdown
  }
  db.close()
}
const txDepth = new WeakMap<DatabaseSync, number>()

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  const depth = txDepth.get(db) ?? 0
  if (depth > 0) {
    const sp = `sp_${depth}_${Math.random().toString(36).slice(2, 8)}`
    db.exec(`SAVEPOINT ${sp}`)
    txDepth.set(db, depth + 1)
    try {
      const value = action()
      db.exec(`RELEASE SAVEPOINT ${sp}`)
      return value
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`)
      } catch {
        // ignore rollback cleanup errors
      }
      throw error
    } finally {
      txDepth.set(db, depth)
    }
  }
  db.exec('BEGIN IMMEDIATE')
  txDepth.set(db, 1)
  try {
    const value = action()
    db.exec('COMMIT')
    return value
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ignore rollback errors
    }
    throw error
  } finally {
    txDepth.set(db, 0)
  }
}
export function migrate(db: DatabaseSync, migrations: string[]) {
  const current = Number(db.prepare('PRAGMA user_version').get()?.user_version)
  if (current > migrations.length) fail(500, '数据版本高于程序版本')
  migrations
    .slice(current)
    .forEach((sql, i) =>
      transaction(db, () => db.exec(sql + '; PRAGMA user_version=' + String(current + i + 1))),
    )
}
function sanitizeLlmJson(raw: string): string {
  let escaped = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    const code = raw.charCodeAt(i)
    if (inStr) {
      if (esc) {
        escaped += ch
        esc = false
      } else if (ch === '\\') {
        escaped += ch
        esc = true
      } else if (ch === '"') {
        escaped += ch
        inStr = false
      } else if (ch === '\n') {
        escaped += '\\n'
      } else if (ch === '\r') {
        escaped += '\\r'
      } else if (ch === '\t') {
        escaped += '\\t'
      } else if (code < 0x20) {
        escaped += ' '
      } else {
        escaped += ch
      }
    } else {
      if (ch === '/' && raw[i + 1] === '/') {
        i += 2
        while (i < raw.length && raw[i] !== '\n') i++
        if (i < raw.length) escaped += '\n'
        continue
      }
      if (ch === '/' && raw[i + 1] === '*') {
        i += 2
        while (i + 1 < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++
        i++
        continue
      }
      if (ch === '"') inStr = true
      escaped += ch
    }
  }
  let cleaned = ''
  inStr = false
  esc = false
  for (let i = 0; i < escaped.length; i++) {
    const ch = escaped[i]
    if (inStr) {
      cleaned += ch
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < escaped.length && /\s/.test(escaped[j])) j++
      if (escaped[j] === '}' || escaped[j] === ']') continue
    }
    cleaned += ch
  }
  return cleaned
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false; err: string } {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (e1) {
    try {
      return { ok: true, value: JSON.parse(sanitizeLlmJson(raw)) }
    } catch {
      return { ok: false, err: e1 instanceof Error ? e1.message : String(e1) }
    }
  }
}

function stripOuterFence(s: string): string {
  const m = s.match(/^```(?:json|jsonc)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i)
  return m ? m[1].trim() : s
}

export function jsonResult(text: string): unknown {
  const withoutClosedThink = text
    .replace(/^\uFEFF/, '')
    .replace(/<(?:think|thought)>[\s\S]*?<\/(?:think|thought)>/gi, '')
    .trim()
  let cleaned = withoutClosedThink
  if (/<(?:think|thought)>/i.test(cleaned)) {
    const truncated = cleaned.replace(/<(?:think|thought)>[\s\S]*$/gi, '').trim()
    cleaned = /[{\[]/.test(truncated)
      ? truncated
      : cleaned.replace(/<\/?(?:think|thought)>/gi, '').trim()
  }

  const directCandidates = new Set<string>([stripOuterFence(cleaned), cleaned])
  // Also handle prose followed by a single ```json ... ``` block (greedy to last closing fence)
  const fenceStart = cleaned.search(/```(?:json|jsonc)?\s*(?:\r?\n|$)/i)
  if (fenceStart >= 0) {
    const afterOpen = cleaned.slice(fenceStart).replace(/^```(?:json|jsonc)?\s*\r?\n?/i, '')
    const lastClose = afterOpen.lastIndexOf('```')
    if (lastClose > 0) directCandidates.add(afterOpen.slice(0, lastClose).trim())
    else directCandidates.add(afterOpen.trim())
  }

  let lastErr = ''
  for (const cand of directCandidates) {
    if (!cand) continue
    const res = tryParseJson(cand)
    if (res.ok) return res.value
    lastErr = res.err
  }

  // Scan all balanced top-level {...} or [...] blocks and return the largest valid JSON structure.
  let best: { value: unknown; length: number } | null = null
  let hasUnclosed = false
  const firstOpenIdx = cleaned.search(/[{\[]/)
  const firstOpenChar = firstOpenIdx >= 0 ? cleaned[firstOpenIdx] : ''
  let firstOpenUnclosed = false
  for (let start = 0; start < cleaned.length; start++) {
    const open = cleaned[start]
    if (open !== '{' && open !== '[') continue
    const close = open === '{' ? '}' : ']'
    let depth = 0
    let inStr = false
    let esc = false
    let matchedEnd = -1
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === open) depth++
      else if (ch === close) {
        depth--
        if (depth === 0) {
          matchedEnd = i
          break
        }
      }
    }
    if (matchedEnd < 0) {
      hasUnclosed = true
      if (start === firstOpenIdx) firstOpenUnclosed = true
      continue
    }
    const len = matchedEnd - start + 1
    if (best && len <= best.length) continue
    const res = tryParseJson(cleaned.slice(start, matchedEnd + 1))
    if (res.ok) {
      best = { value: res.value, length: len }
      start = matchedEnd
    } else {
      lastErr = res.err
    }
  }

  // If the outermost array `[...` was truncated mid-stream, do NOT silently return a single inner `{...}` item;
  // signal truncation so callers can trigger truncation recovery instead of failing schema validation.
  if (firstOpenUnclosed && firstOpenChar === '[' && best && !Array.isArray(best.value)) {
    throw new SyntaxError('模型返回内容不是有效的 JSON 结构（JSON 数组未闭合，疑似输出被截断）')
  }
  if (best) return best.value
  if (hasUnclosed) {
    throw new SyntaxError('模型返回内容不是有效的 JSON 结构（JSON 未闭合，疑似输出被截断）')
  }
  throw new SyntaxError(
    '模型返回内容不是有效的 JSON 结构' + (lastErr ? `（${lastErr.slice(0, 100)}）` : ''),
  )
}

/**
 * Execute multiple concurrent sub-tasks with fail-fast abort semantics:
 * as soon as any sub-task fails, immediately abort sibling sub-tasks via a linked child AbortController
 * so they release gateway slots and cancel in-flight LLM requests, wait for all siblings to settle cleanly,
 * then rethrow the first failure.
 */
export async function runParallelFailFast<T>(
  parentSignal: AbortSignal | undefined,
  tasks: Array<(signal: AbortSignal) => Promise<T>>,
  abortReason = '同任务其他子 Agent 失败，已中止其余执行',
): Promise<T[]> {
  if (!tasks.length) return []
  parentSignal?.throwIfAborted()
  if (tasks.length === 1) {
    return [await tasks[0](parentSignal ?? new AbortController().signal)]
  }

  const child = new AbortController()
  const onParentAbort = () => {
    child.abort(parentSignal?.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }

  let firstErr: unknown = null
  let hasErr = false

  try {
    const wrapped = tasks.map(async (task) => {
      try {
        return await task(child.signal)
      } catch (err) {
        if (!hasErr) {
          hasErr = true
          firstErr = err
          if (!child.signal.aborted) {
            child.abort(new Error(abortReason))
          }
        }
        throw err
      }
    })
    const settled = await Promise.allSettled(wrapped)
    if (hasErr) throw firstErr
    return settled.map((r) => (r as PromiseFulfilledResult<T>).value)
  } finally {
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort)
    }
  }
}
