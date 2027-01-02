import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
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
  return '3.3.4'
}

export const APP_VERSION = resolveAppVersion()

export const id = randomUUID
export const uid = z.string().uuid()
export const label = z.string().trim().min(1).max(240)
export const prose = z.string().max(2_000_000)
export const hash = (s: string) => createHash('sha256').update(s).digest('hex')
export const makeSessionId = (bookId: string, role: string, cfgId: string, suffix = '') =>
  `xd:${hash(`${bookId}:${role}:${cfgId}:${suffix}`).slice(0, 32)}`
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
  if (process.platform !== 'win32') {
    try {
      chmodSync(path, 0o600)
    } catch {
      // ignore chmod errors on special filesystems
    }
  }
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

  // Scan balanced top-level {...} or [...] blocks and return the largest valid JSON structure.
  let best: { value: unknown; length: number } | null = null
  let hasUnclosed = false
  const firstOpenIdx = cleaned.search(/[{\[]/)
  const firstOpenChar = firstOpenIdx >= 0 ? cleaned[firstOpenIdx] : ''
  let firstOpenUnclosed = false
  let unclosedScans = 0
  for (let start = 0; start < cleaned.length; start++) {
    const open = cleaned[start]
    if (open !== '{' && open !== '[') continue
    if (unclosedScans >= 8) break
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
      unclosedScans++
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

export function parseTrustProxy(): boolean | number {
  const raw = (process.env.TRUST_PROXY ?? '').trim().toLowerCase()
  if (!raw || raw === 'false' || raw === '0') return false
  if (raw === 'true') return 1
  const hops = Number.parseInt(raw, 10)
  return Number.isFinite(hops) && hops > 0 && /^\d+$/.test(raw) ? hops : false
}

export function resolveClientIpFromHeaders(
  socketIp: string,
  xffHeader: string | string[] | undefined,
): string {
  const hops = parseTrustProxy()
  if (!hops || typeof hops !== 'number') return socketIp || 'unknown'
  const raw = Array.isArray(xffHeader) ? xffHeader.join(',') : (xffHeader ?? '')
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!parts.length) return socketIp || 'unknown'
  return parts[Math.max(0, parts.length - hops)] || socketIp || 'unknown'
}

export class IpRateLimiter {
  private readonly map = new Map<string, { since: number; count: number; until?: number }>()
  constructor(
    private readonly opts: {
      windowMs: number
      max: number
      banMs?: number
      maxEntries?: number
    },
  ) {}

  prune(now = Date.now()) {
    const { windowMs, banMs = 0 } = this.opts
    for (const [k, v] of this.map) {
      const expired = v.until ? now >= v.until : now - v.since > windowMs
      if (expired && now - v.since > Math.max(windowMs, banMs)) {
        this.map.delete(k)
      }
    }
  }

  private ensureRoom(key: string, now: number) {
    const maxEntries = this.opts.maxEntries ?? 500
    if (this.map.has(key) || this.map.size < maxEntries) return
    this.prune(now)
    if (this.map.size < maxEntries) return
    const oldest = this.map.keys().next().value
    if (oldest !== undefined) this.map.delete(oldest)
  }

  isBlocked(key: string, now = Date.now()): boolean {
    const entry = this.map.get(key)
    if (!entry) return false
    if (entry.until && now < entry.until) return true
    if (entry.until && now >= entry.until) {
      this.map.delete(key)
      return false
    }
    if (now - entry.since > this.opts.windowMs) {
      this.map.delete(key)
      return false
    }
    return entry.count >= this.opts.max
  }

  retryAfterSec(key: string, now = Date.now()): number {
    const entry = this.map.get(key)
    if (!entry) return 1
    const target = entry.until ?? entry.since + this.opts.windowMs
    return Math.max(1, Math.ceil((target - now) / 1000))
  }

  record(key: string, now = Date.now()): boolean {
    this.ensureRoom(key, now)
    let entry = this.map.get(key)
    if (!entry || (entry.until ? now >= entry.until : now - entry.since > this.opts.windowMs)) {
      entry = { since: now, count: 0 }
    }
    entry.count++
    if (this.opts.banMs && entry.count >= this.opts.max) {
      entry.until = now + this.opts.banMs
    }
    this.map.set(key, entry)
    return entry.until ? now < entry.until : entry.count > this.opts.max
  }

  checkAndRecord(key: string, now = Date.now()): { ok: true } | { ok: false; retryAfterSec: number } {
    if (this.isBlocked(key, now)) {
      return { ok: false, retryAfterSec: this.retryAfterSec(key, now) }
    }
    this.record(key, now)
    return { ok: true }
  }

  reset(key: string) {
    this.map.delete(key)
  }
}

const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 壹: 1, 二: 2, 两: 2, 贰: 2, 三: 3, 叁: 3, 四: 4, 肆: 4,
  五: 5, 伍: 5, 六: 6, 陆: 6, 七: 7, 柒: 7, 八: 8, 捌: 8, 九: 9, 玖: 9,
}
const CN_UNITS: Record<string, number> = {
  十: 10, 拾: 10, 百: 100, 佰: 100, 千: 1000, 仟: 1000, 万: 10000,
}

export function parseChineseNumber(raw: string): number | null {
  const s = raw.trim()
  if (!s) return null
  if (/^\d+$/.test(s)) return Number.parseInt(s, 10)
  let total = 0
  let section = 0
  let cur = 0
  let seen = false
  for (const ch of s) {
    if (ch in CN_DIGITS) {
      cur = CN_DIGITS[ch]
      seen = true
    } else if (ch in CN_UNITS) {
      const unit = CN_UNITS[ch]
      if (unit === 10000) {
        total += (section + cur || 1) * unit
        section = 0
      } else {
        section += (cur || 1) * unit
      }
      cur = 0
      seen = true
    } else {
      return null
    }
  }
  return seen ? total + section + cur : null
}

export function stripEmpty<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripEmpty(item)) as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || v === null || v === '') continue
      if (Array.isArray(v) && v.length === 0) continue
      out[k] = stripEmpty(v)
    }
    return out as T
  }
  return value
}
