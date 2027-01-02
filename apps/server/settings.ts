import { defaultSystemPrompt } from './system-prompt.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createCipheriv,
  createDecipheriv,
} from 'node:crypto'
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { atomic, fail, hash, id, label, migrate, openDb, transaction, uid } from './util.js'
import {
  BUILTIN_WRITER_PRESETS,
  MAX_CUSTOM_WRITER_PRESETS,
  getBuiltinWriterStyle,
  isBuiltinWriterStyleId,
  writerStyleConfigExportSchema,
  writerStyleFieldsSchema,
  writerStylePresetInputSchema,
  type WriterStyleCatalog,
  type WriterStyleConfigExport,
  type WriterStyleFields,
  type WriterStylePreset,
  type WriterStylePresetInput,
} from './writer-presets.js'

export const roles = [
  'chief',
  'planner',
  'writer',
  'continuity',
  'editor',
  'archivist',
  'organizer',
] as const
export type Role = (typeof roles)[number]
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high'] as const
export type ThinkingLevel = (typeof thinkingLevels)[number]
export const DEFAULT_TIMEOUT_SEC = 1200
export const MIN_MAX_TOKENS = 256
export const MAX_MAX_TOKENS = 1_048_576
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'high'
export const defaultRoleThinking: Record<Role, ThinkingLevel> = {
  chief: 'high',
  planner: 'high',
  writer: 'high',
  continuity: 'low',
  editor: 'medium',
  archivist: 'low',
  organizer: 'high',
}
export function capThinkingLevel(level: ThinkingLevel, maxLevel: ThinkingLevel): ThinkingLevel {
  const curIdx = thinkingLevels.indexOf(level)
  const maxIdx = thinkingLevels.indexOf(maxLevel)
  if (curIdx < 0 || maxIdx < 0) return level
  return curIdx <= maxIdx ? level : maxLevel
}
const protocol = z.enum(['responses', 'chat'])
export const requestFromModes = ['server', 'client', 'mcp', 'bridge', 'external'] as const
export type RequestFrom = (typeof requestFromModes)[number]
export const HIDDEN_EXTERNAL_MODEL_ID = '__xuande_external_agent__'
export const HIDDEN_EXTERNAL_GATEWAY_ID = '__xuande_external_gateway__'
export const externalTakeoverModes = ['off', 'fallback', 'all'] as const
export type ExternalTakeoverMode = (typeof externalTakeoverModes)[number]
export type ExternalTakeoverConfig = {
  mode: ExternalTakeoverMode
  target: string
  roles: Role[]
}
export const EXTERNAL_HUB = Symbol('xuande.externalHub')
export const DEFAULT_GATEWAY_CONCURRENCY = 3

function expandIpv4Mapped(host: string): string | null {
  const dotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
  if (dotted) return dotted[1]
  const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
  if (!hex) return null
  const hi = Number.parseInt(hex[1], 16)
  const lo = Number.parseInt(hex[2], 16)
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
}

function isBlockedIpv4(ip: string, blockPrivate: boolean): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return false
  const [a, b] = parts
  // Always block unspecified, link-local IMDS, and Alibaba Cloud IMDS (100.100.100.200)
  if (a === 0 || (a === 169 && b === 254) || ip === '100.100.100.200') return true
  if (blockPrivate) {
    if (a === 127 || a === 10 || (a === 192 && b === 168)) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }
  return false
}

export function isBlockedServerHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) return true
  const blockPrivate = process.env.XUANDE_ALLOW_PRIVATE_GATEWAYS === 'false'
  const mapped = expandIpv4Mapped(host)
  if (mapped) return isBlockedIpv4(mapped, blockPrivate)
  const ipVer = isIP(host)
  if (ipVer === 4) return isBlockedIpv4(host, blockPrivate)
  // Always block cloud instance metadata & link-local / unspecified addresses (SSRF defense)
  if (
    host === '::' ||
    host === 'fd00:ec2::254' ||
    /^fe[89ab][0-9a-f]:/.test(host) ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  ) {
    return true
  }
  if (blockPrivate) {
    if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
  }
  return false
}

export function isValidHttpApiUrl(v: string, forServer = false) {
  try {
    const parsed = new URL(v)
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    ) {
      return false
    }
    if (forServer && isBlockedServerHost(parsed.hostname)) return false
    return true
  } catch {
    return false
  }
}

function isValidVirtualTargetUrl(v: string, scheme: 'mcp:' | 'bridge:') {
  try {
    const parsed = new URL(v)
    return (
      parsed.protocol === scheme &&
      Boolean(parsed.hostname) &&
      !parsed.search &&
      !parsed.hash &&
      !parsed.username &&
      !parsed.password
    )
  } catch {
    return false
  }
}

export const gatewaySchema = z.object({
  id: uid.optional(),
  name: label,
  url: z
    .string()
    .trim()
    .max(2048)
    .refine(
      (v) =>
        v === '' ||
        isValidHttpApiUrl(v) ||
        isValidVirtualTargetUrl(v, 'mcp:') ||
        isValidVirtualTargetUrl(v, 'bridge:'),
      '请填写有效的 HTTP(S) API 前缀、mcp://<标识> 或 bridge://<标识>',
    ),
  protocol,
  requestFrom: z.enum(['server', 'client', 'mcp', 'bridge']).optional(),
  key: z.string().max(8192).optional(),
  maxConcurrency: z.number().int().min(1).max(16).optional().default(DEFAULT_GATEWAY_CONCURRENCY),
})
export const modelSchema = z.object({
  id: uid.optional(),
  gateway: uid,
  name: label,
  model: label,
  prompt: z.string().max(20000).default(''),
  protocol: protocol.nullable().default(null),
  timeoutSec: z.number().int().min(30).max(3600).default(DEFAULT_TIMEOUT_SEC),
  maxTokens: z
    .preprocess(
      (v) => (v === '' || v === undefined ? null : v),
      z.number().int().min(MIN_MAX_TOKENS).max(MAX_MAX_TOKENS).nullable(),
    )
    .default(null),
})
export type ModelConfig = {
  id: string
  gatewayId?: string
  requestFrom?: RequestFrom
  maxConcurrency?: number
  name: string
  model: string
  prompt: string
  protocol: 'chat' | 'responses'
  url: string
  key: string
  timeoutSec?: number
  maxTokens?: number | null
  hiddenExternal?: boolean
  [EXTERNAL_HUB]?: unknown
}
export type McpKeyRecord = {
  id: string
  name: string
  prefix: string
  created: number
  lastUsed: number | null
}
export class Settings {
  db
  private retryModel = new AsyncLocalStorage<{ role: Role; modelId: string }>()
  private secret: Buffer
  private externalHub?: unknown
  private sessionCache = new Map<string, number>()
  private mcpKeyLastUsedWrite = new Map<string, number>()
  private stmtAuth: ReturnType<Settings['db']['prepare']>
  private stmtMcpKeyAuth: ReturnType<Settings['db']['prepare']>
  private stmtRolePrompt: ReturnType<Settings['db']['prepare']>
  private stmtRoleThinking: ReturnType<Settings['db']['prepare']>
  private stmtBinding: ReturnType<Settings['db']['prepare']>
  private stmtResolve: ReturnType<Settings['db']['prepare']>
  private stmtPrefGet: ReturnType<Settings['db']['prepare']>
  private stmtPrefSet: ReturnType<Settings['db']['prepare']>
  constructor(root: string, password?: string) {
    this.db = openDb(join(root, 'app.sqlite'))
    migrate(this.db, [
      `
      CREATE TABLE author(salt TEXT NOT NULL,digest TEXT NOT NULL);
      CREATE TABLE sessions(token TEXT PRIMARY KEY,expires INTEGER NOT NULL);
      CREATE TABLE gateways(id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL,protocol TEXT NOT NULL,secret TEXT NOT NULL);
      CREATE TABLE profiles(id TEXT PRIMARY KEY,gateway TEXT NOT NULL REFERENCES gateways(id),name TEXT NOT NULL,model TEXT NOT NULL,prompt TEXT NOT NULL,protocol TEXT);
      CREATE TABLE bindings(role TEXT PRIMARY KEY,profile TEXT NOT NULL REFERENCES profiles(id));
    `,
      `CREATE TABLE role_prompts(role TEXT PRIMARY KEY, prompt TEXT NOT NULL);
       INSERT OR IGNORE INTO bindings SELECT 'chief',profile FROM bindings WHERE role='planner';`,
      `ALTER TABLE profiles ADD COLUMN timeoutSec INTEGER NOT NULL DEFAULT 600;
       INSERT OR IGNORE INTO bindings SELECT 'organizer',profile FROM bindings WHERE role='chief';
       INSERT OR IGNORE INTO bindings SELECT 'organizer',profile FROM bindings WHERE role='archivist';
       INSERT OR IGNORE INTO bindings SELECT 'organizer',id FROM profiles LIMIT 1;`,
      `CREATE TABLE role_thinking(role TEXT PRIMARY KEY, level TEXT NOT NULL);
       UPDATE profiles SET timeoutSec=1200 WHERE timeoutSec=600;`,
      `ALTER TABLE profiles ADD COLUMN maxTokens INTEGER;`,
      `ALTER TABLE gateways ADD COLUMN maxConcurrency INTEGER NOT NULL DEFAULT 3;`,
      `ALTER TABLE gateways ADD COLUMN requestFrom TEXT NOT NULL DEFAULT 'server';`,
      `CREATE TABLE mcp_keys(id TEXT PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, lastUsed INTEGER);`,
      `CREATE TABLE app_prefs(key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
      `CREATE TABLE oauth_clients(id TEXT PRIMARY KEY, name TEXT NOT NULL, secretDigest TEXT, authMethod TEXT NOT NULL, redirectUris TEXT NOT NULL, grantTypes TEXT NOT NULL, responseTypes TEXT NOT NULL, scope TEXT NOT NULL, created INTEGER NOT NULL);
       CREATE TABLE oauth_codes(digest TEXT PRIMARY KEY, clientId TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE, redirectUri TEXT NOT NULL, codeChallenge TEXT NOT NULL, codeChallengeMethod TEXT NOT NULL, scope TEXT NOT NULL, resource TEXT, expires INTEGER NOT NULL);
       CREATE TABLE oauth_grants(id TEXT PRIMARY KEY, clientId TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE, clientName TEXT NOT NULL, scope TEXT NOT NULL, resource TEXT, created INTEGER NOT NULL, lastUsed INTEGER, revokedAt INTEGER);
       CREATE TABLE oauth_tokens(digest TEXT PRIMARY KEY, kind TEXT NOT NULL, grantId TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE, clientId TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE, expires INTEGER NOT NULL, created INTEGER NOT NULL);
       CREATE INDEX idx_oauth_tokens_grant ON oauth_tokens(grantId);
       CREATE INDEX idx_oauth_tokens_expires ON oauth_tokens(expires);
       CREATE INDEX idx_oauth_codes_expires ON oauth_codes(expires);`,
      `ALTER TABLE oauth_clients ADD COLUMN source TEXT NOT NULL DEFAULT 'dcr';
       UPDATE oauth_clients SET source='manual' WHERE authMethod='client_secret_any';
       ALTER TABLE oauth_tokens ADD COLUMN rotatedAt INTEGER;`,
    ])
    const secretsDir = join(root, 'secrets')
    const file = join(secretsDir, 'gateway.key')
    if (!existsSync(file)) {
      if (this.db.prepare('SELECT id FROM gateways LIMIT 1').get())
        fail(500, '请从备份恢复网关加密密钥')
      atomic(file, randomBytes(32))
    }
    if (process.platform !== 'win32') {
      try {
        chmodSync(secretsDir, 0o700)
        chmodSync(file, 0o600)
      } catch {
        // ignore chmod errors on special filesystems
      }
    }
    this.secret = readFileSync(file)
    if (!this.db.prepare('SELECT salt FROM author').get()) {
      if (!password || password.length < 8)
        fail(400, '首次启动请设置至少八位的 XUANDE_PASSWORD 或 XUANDE_PASSWORD_FILE')
      const salt = randomBytes(16).toString('hex')
      this.db
        .prepare('INSERT INTO author VALUES(?,?)')
        .run(salt, scryptSync(password, salt, 64).toString('hex'))
    }
    this.db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now())
    this.stmtAuth = this.db.prepare('SELECT expires FROM sessions WHERE token=? AND expires>?')
    this.stmtMcpKeyAuth = this.db.prepare('SELECT id,name,prefix FROM mcp_keys WHERE digest=?')
    this.stmtRolePrompt = this.db.prepare('SELECT prompt FROM role_prompts WHERE role=?')
    this.stmtRoleThinking = this.db.prepare('SELECT level FROM role_thinking WHERE role=?')
    this.stmtBinding = this.db.prepare('SELECT profile FROM bindings WHERE role=?')
    this.stmtResolve = this.db.prepare(
      'SELECT p.id,p.gateway AS gatewayId,g.requestFrom,g.maxConcurrency,p.name,p.model,p.prompt,p.timeoutSec,p.maxTokens,COALESCE(p.protocol,g.protocol) protocol,g.url,g.secret FROM profiles p JOIN gateways g ON g.id=p.gateway WHERE p.id=?',
    )
    this.stmtPrefGet = this.db.prepare('SELECT value FROM app_prefs WHERE key=?')
    this.stmtPrefSet = this.db.prepare('INSERT OR REPLACE INTO app_prefs(key,value) VALUES(?,?)')
  }
  verifyPassword(password: string): boolean {
    if (!password) return false
    const user = this.db.prepare('SELECT * FROM author').get()!
    return timingSafeEqual(
      scryptSync(password, String(user.salt), 64),
      Buffer.from(String(user.digest), 'hex'),
    )
  }
  login(password: string) {
    if (!this.verifyPassword(password)) fail(401, '密码不正确')
    const now = Date.now()
    this.db.prepare('DELETE FROM sessions WHERE expires<=?').run(now)
    const token = randomBytes(32).toString('base64url')
    const digest = hash(token)
    const expires = now + 7 * 86400000
    this.db.prepare('INSERT INTO sessions VALUES(?,?)').run(digest, expires)
    this.cacheSession(digest, Math.min(expires, now + 30_000))
    return token
  }
  private cacheSession(digest: string, validUntil: number) {
    if (this.sessionCache.size >= 200 && !this.sessionCache.has(digest)) {
      const oldest = this.sessionCache.keys().next().value
      if (oldest) this.sessionCache.delete(oldest)
    }
    this.sessionCache.set(digest, validUntil)
  }
  authenticated(token: string) {
    if (!token) return false
    const now = Date.now()
    const digest = hash(token)
    const cachedUntil = this.sessionCache.get(digest)
    if (cachedUntil !== undefined) {
      if (cachedUntil > now) return true
      this.sessionCache.delete(digest)
    }
    const row = this.stmtAuth.get(digest, now) as { expires: number } | undefined
    if (!row) return false
    this.cacheSession(digest, Math.min(Number(row.expires), now + 30_000))
    return true
  }
  logout(token: string) {
    const digest = hash(token)
    this.sessionCache.delete(digest)
    this.db.prepare('DELETE FROM sessions WHERE token=?').run(digest)
  }
  attachExternalHub(hub: unknown) {
    this.externalHub = hub
  }
  createMcpKey(name: string): McpKeyRecord & { key: string } {
    const cleanName = label.parse(name)
    const kid = id()
    const rawKey = 'xd_mcp_' + randomBytes(28).toString('base64url')
    const prefix = rawKey.slice(0, 15) + '…'
    const digest = hash(rawKey)
    const created = Date.now()
    this.db
      .prepare('INSERT INTO mcp_keys(id,name,prefix,digest,created,lastUsed) VALUES(?,?,?,?,?,NULL)')
      .run(kid, cleanName, prefix, digest, created)
    return { id: kid, name: cleanName, prefix, key: rawKey, created, lastUsed: null }
  }
  listMcpKeys(): McpKeyRecord[] {
    return this.db
      .prepare('SELECT id,name,prefix,created,lastUsed FROM mcp_keys ORDER BY created DESC')
      .all()
      .map((r) => ({
        id: String(r.id),
        name: String(r.name),
        prefix: String(r.prefix),
        created: Number(r.created),
        lastUsed: r.lastUsed === null || r.lastUsed === undefined ? null : Number(r.lastUsed),
      }))
  }
  authenticateMcpKey(rawKey: string): { id: string; name: string; prefix: string } | null {
    const token = rawKey.trim()
    if (!token || token.length < 16 || token.length > 512) return null
    const digest = hash(token)
    const row = this.stmtMcpKeyAuth.get(digest) as
      | { id: string; name: string; prefix: string }
      | undefined
    if (!row) return null
    const now = Date.now()
    const lastWrite = this.mcpKeyLastUsedWrite.get(row.id) ?? 0
    if (now - lastWrite >= 30_000) {
      this.mcpKeyLastUsedWrite.set(row.id, now)
      try {
        this.db.prepare('UPDATE mcp_keys SET lastUsed=? WHERE id=?').run(now, row.id)
      } catch {
        // ignore transient busy error on usage timestamp update
      }
    }
    return { id: String(row.id), name: String(row.name), prefix: String(row.prefix) }
  }
  deleteMcpKey(kid: string) {
    uid.parse(kid)
    const exists = this.db.prepare('SELECT id FROM mcp_keys WHERE id=?').get(kid)
    if (!exists) fail(404, 'MCP Key 不存在')
    this.db.prepare('DELETE FROM mcp_keys WHERE id=?').run(kid)
    this.mcpKeyLastUsedWrite.delete(kid)
  }
  private encrypt(key: string) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.secret, iv)
    const value = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()])
    return [iv, cipher.getAuthTag(), value].map((b) => b.toString('base64')).join('.')
  }
  private decrypt(value: string) {
    const parts = value.split('.')
    if (parts.length !== 3) fail(500, '网关密钥密文格式已损坏，请重新保存 API Key')
    const [iv, tag, data] = parts.map((s) => Buffer.from(s, 'base64'))
    if (iv.byteLength !== 12 || tag.byteLength !== 16) {
      fail(500, '网关密钥密文校验失败，请重新保存 API Key')
    }
    try {
      const cipher = createDecipheriv('aes-256-gcm', this.secret, iv)
      cipher.setAuthTag(tag)
      return Buffer.concat([cipher.update(data), cipher.final()]).toString()
    } catch {
      fail(500, '无法解密已保存的网关 API Key，请检查 secrets/gateway.key 或重新填写')
    }
  }
  gateway(input: Omit<z.infer<typeof gatewaySchema>, 'maxConcurrency'> & { maxConcurrency?: number }) {
    const gid = input.id ?? id()
    const old = this.db.prepare('SELECT url,secret,maxConcurrency,requestFrom FROM gateways WHERE id=?').get(gid)
    const requestFrom = (input.requestFrom ?? old?.requestFrom ?? 'server') as RequestFrom
    const rawUrl =
      input.url?.trim() ||
      (requestFrom === 'mcp' ? 'mcp://default' : requestFrom === 'bridge' ? 'bridge://default' : '')
    const url = rawUrl.replace(/\/+$/, '')
    if (requestFrom === 'mcp' && !isValidVirtualTargetUrl(url, 'mcp:')) {
      fail(400, 'MCP 模式地址请使用 mcp://<标识>（如 mcp://default）')
    }
    if (requestFrom === 'bridge' && !isValidVirtualTargetUrl(url, 'bridge:') && !isValidHttpApiUrl(url)) {
      fail(400, '本地桥接地址请使用 bridge://<worker标识> 或本机 HTTP(S) API 前缀')
    }
    if (requestFrom === 'server' && !isValidHttpApiUrl(url, true)) {
      fail(400, '请填写合法且允许访问的 HTTP(S) API 前缀（禁止云元数据或受限内网地址）')
    }
    if (requestFrom === 'client' && !isValidHttpApiUrl(url, false)) {
      fail(400, '请填写 HTTP(S) API 前缀')
    }
    if (requestFrom === 'client' && input.key) fail(400, '客户端密钥请仅保存在浏览器中')
    if ((requestFrom === 'mcp' || requestFrom === 'bridge') && input.key)
      fail(400, 'MCP / 本地桥接模式通过 MCP Key 鉴权，无需填写服务端 API Key')
    // Keep an inactive server key for switching back, but never carry it to a new URL.
    const secret =
      input.key && requestFrom === 'server'
        ? this.encrypt(input.key)
        : old?.url === url
          ? old.secret
          : this.encrypt('')
    const maxConcurrency =
      input.maxConcurrency !== undefined && Number.isFinite(input.maxConcurrency)
        ? Math.max(1, Math.min(16, Math.round(input.maxConcurrency)))
        : Number(old?.maxConcurrency ?? DEFAULT_GATEWAY_CONCURRENCY)
    this.db
      .prepare(
        'INSERT INTO gateways(id,name,url,protocol,secret,maxConcurrency,requestFrom) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,url=excluded.url,protocol=excluded.protocol,secret=excluded.secret,maxConcurrency=excluded.maxConcurrency,requestFrom=excluded.requestFrom',
      )
      .run(gid, input.name, url, input.protocol, secret, maxConcurrency, requestFrom)
    return gid
  }
  deleteGateway(gid: string) {
    uid.parse(gid)
    const exists = this.db.prepare('SELECT id FROM gateways WHERE id=?').get(gid)
    if (!exists) fail(404, '网关不存在')
    const inUse = this.db.prepare('SELECT name FROM profiles WHERE gateway=? LIMIT 1').get(gid)
    if (inUse) fail(409, '该网关仍被模型“' + String(inUse.name) + '”使用，请先移除或切换关联模型')
    this.db.prepare('DELETE FROM gateways WHERE id=?').run(gid)
  }
  model(
    input: Omit<z.infer<typeof modelSchema>, 'timeoutSec' | 'maxTokens'> & {
      timeoutSec?: number
      maxTokens?: number | null
    },
  ) {
    if (!this.db.prepare('SELECT id FROM gateways WHERE id=?').get(input.gateway))
      fail(400, '网关不存在')
    const mid = input.id ?? id()
    const timeoutSec =
      input.timeoutSec && Number.isFinite(input.timeoutSec)
        ? Math.max(30, Math.min(3600, Math.round(input.timeoutSec)))
        : DEFAULT_TIMEOUT_SEC
    const maxTokens =
      input.maxTokens !== undefined && input.maxTokens !== null && Number.isFinite(input.maxTokens)
        ? Math.max(MIN_MAX_TOKENS, Math.min(MAX_MAX_TOKENS, Math.round(input.maxTokens)))
        : null
    transaction(this.db, () => {
      this.db
        .prepare(
          'INSERT INTO profiles(id,gateway,name,model,prompt,protocol,timeoutSec,maxTokens) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET gateway=excluded.gateway,name=excluded.name,model=excluded.model,prompt=excluded.prompt,protocol=excluded.protocol,timeoutSec=excluded.timeoutSec,maxTokens=excluded.maxTokens',
        )
        .run(
          mid,
          input.gateway,
          input.name,
          input.model,
          input.prompt,
          input.protocol,
          timeoutSec,
          maxTokens,
        )
      for (const role of roles)
        this.db.prepare('INSERT OR IGNORE INTO bindings VALUES(?,?)').run(role, mid)
    })
    return mid
  }
  deleteModel(mid: string) {
    uid.parse(mid)
    const exists = this.db.prepare('SELECT id FROM profiles WHERE id=?').get(mid)
    if (!exists) fail(404, '模型配置不存在')
    transaction(this.db, () => {
      const fallback = this.db
        .prepare('SELECT id FROM profiles WHERE id<>? LIMIT 1')
        .get(mid) as { id: string } | undefined
      if (fallback) {
        this.db.prepare('UPDATE bindings SET profile=? WHERE profile=?').run(fallback.id, mid)
      } else {
        this.db.prepare('DELETE FROM bindings WHERE profile=?').run(mid)
      }
      this.db.prepare('DELETE FROM profiles WHERE id=?').run(mid)
    })
  }
  private getPref(key: string): string | null {
    const row = this.stmtPrefGet.get(key) as { value?: string } | undefined
    return row && typeof row.value === 'string' ? row.value : null
  }
  private setPref(key: string, value: string) {
    this.stmtPrefSet.run(key, value)
  }
  externalTakeover(): ExternalTakeoverConfig {
    const rawMode = this.getPref('external_takeover_mode') ?? 'off'
    const mode: ExternalTakeoverMode = (externalTakeoverModes as readonly string[]).includes(rawMode)
      ? (rawMode as ExternalTakeoverMode)
      : 'off'
    const rawTarget = (this.getPref('external_takeover_target') ?? 'default').trim().toLowerCase()
    const target = /^[a-zA-Z0-9._-]{1,64}$/.test(rawTarget) ? rawTarget : 'default'
    let pinnedRoles: Role[] = []
    const rawRoles = this.getPref('external_takeover_roles')
    if (rawRoles) {
      try {
        const parsed = JSON.parse(rawRoles)
        if (Array.isArray(parsed)) {
          pinnedRoles = [...new Set(parsed.filter((r): r is Role => (roles as readonly string[]).includes(String(r))))]
        }
      } catch {
        pinnedRoles = []
      }
    }
    return { mode, target, roles: pinnedRoles }
  }
  setExternalTakeover(patch: {
    mode?: ExternalTakeoverMode
    target?: string
    roles?: Role[]
  }): ExternalTakeoverConfig {
    const cur = this.externalTakeover()
    const nextMode = patch.mode ?? cur.mode
    if (!(externalTakeoverModes as readonly string[]).includes(nextMode)) {
      fail(400, '不支持的外部 Agent 接管模式')
    }
    let nextTarget = cur.target
    if (patch.target !== undefined) {
      const clean = patch.target.trim().toLowerCase() || 'default'
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(clean)) {
        fail(400, '接管目标标识仅支持字母、数字、点、下划线和短横线')
      }
      nextTarget = clean
    }
    const nextRoles =
      patch.roles !== undefined
        ? [...new Set(patch.roles.filter((r): r is Role => (roles as readonly string[]).includes(r)))]
        : cur.roles
    transaction(this.db, () => {
      this.setPref('external_takeover_mode', nextMode)
      this.setPref('external_takeover_target', nextTarget)
      this.setPref('external_takeover_roles', JSON.stringify(nextRoles))
    })
    return { mode: nextMode, target: nextTarget, roles: nextRoles }
  }
  isHiddenExternalModel(mid: string | null | undefined): boolean {
    return mid === HIDDEN_EXTERNAL_MODEL_ID
  }
  hiddenExternalModelConfig(targetOverride?: string): ModelConfig {
    const target = (targetOverride ?? this.externalTakeover().target ?? 'default').trim().toLowerCase() || 'default'
    const cfg: ModelConfig = {
      id: HIDDEN_EXTERNAL_MODEL_ID,
      gatewayId: HIDDEN_EXTERNAL_GATEWAY_ID,
      requestFrom: 'external',
      maxConcurrency: 4,
      name: target === 'default' ? '外部 Agent（免配置自动接管）' : `外部 Agent · ${target}`,
      model: 'external-agent',
      prompt: '',
      protocol: 'chat',
      url: `external://${target}`,
      key: '',
      timeoutSec: DEFAULT_TIMEOUT_SEC,
      maxTokens: null,
      hiddenExternal: true,
    }
    if (this.externalHub) {
      Object.defineProperty(cfg, EXTERNAL_HUB, {
        value: this.externalHub,
        enumerable: false,
        configurable: true,
      })
    }
    return cfg
  }
  isRoleUsingExternalTakeover(role: Role): boolean {
    const takeover = this.externalTakeover()
    if (takeover.mode === 'all') return true
    if (takeover.roles.includes(role)) return true
    if (takeover.mode === 'fallback' && !this.stmtBinding.get(role)) return true
    return false
  }
  hasRoleModel(role: Role): boolean {
    const retry = this.retryModel.getStore()
    if (retry?.role === role) return true
    if (this.stmtBinding.get(role)) return true
    return this.isRoleUsingExternalTakeover(role)
  }
  hasExecutableModel(): boolean {
    const takeover = this.externalTakeover()
    if (takeover.mode !== 'off' || takeover.roles.length > 0) return true
    return Boolean(this.db.prepare('SELECT id FROM profiles LIMIT 1').get())
  }
  bind(role: Role, mid: string) {
    if (mid === HIDDEN_EXTERNAL_MODEL_ID) {
      const cur = this.externalTakeover()
      if (!cur.roles.includes(role)) {
        this.setExternalTakeover({ roles: [...cur.roles, role] })
      }
      return
    }
    this.resolve(mid)
    const cur = this.externalTakeover()
    if (cur.roles.includes(role)) {
      this.setExternalTakeover({ roles: cur.roles.filter((r) => r !== role) })
    }
    this.db.prepare('INSERT OR REPLACE INTO bindings VALUES(?,?)').run(role, mid)
  }
  withRetryModel<T>(role: Role, modelId: string, start: () => T): T {
    // Validate before enqueueing. Only this retry's async tasks inherit the selection.
    this.resolve(modelId)
    return this.retryModel.run({ role, modelId }, start)
  }
  profile(role: Role) {
    const retry = this.retryModel.getStore()
    if (retry?.role === role) return this.resolve(retry.modelId)
    const takeover = this.externalTakeover()
    if (takeover.mode === 'all' || takeover.roles.includes(role)) {
      return this.hiddenExternalModelConfig(takeover.target)
    }
    const row = this.stmtBinding.get(role)
    if (row) return this.resolve(String(row.profile))
    if (takeover.mode === 'fallback') {
      return this.hiddenExternalModelConfig(takeover.target)
    }
    fail(400, '请先在「模型设置」中配置网关和模型')
  }
  resolve(mid: string): ModelConfig {
    if (mid === HIDDEN_EXTERNAL_MODEL_ID) {
      return this.hiddenExternalModelConfig()
    }
    const row = this.stmtResolve.get(mid)
    if (!row) fail(404, '模型配置不存在')
    const { secret, maxTokens, maxConcurrency, ...rest } = row
    const cfg = {
      ...rest,
      maxTokens: maxTokens == null ? null : Number(maxTokens),
      maxConcurrency: maxConcurrency == null ? DEFAULT_GATEWAY_CONCURRENCY : Number(maxConcurrency),
      key: row.requestFrom === 'server' ? this.decrypt(String(secret)) : '',
    } as ModelConfig
    if (this.externalHub) {
      Object.defineProperty(cfg, EXTERNAL_HUB, {
        value: this.externalHub,
        enumerable: false,
        configurable: true,
      })
    }
    return cfg
  }
  systemPromptOverride() {
    return this.getPref('system_prompt')
  }
  systemPrompt() {
    return this.systemPromptOverride() ?? defaultSystemPrompt
  }
  setSystemPrompt(prompt: string | null) {
    if (prompt === null) this.db.prepare('DELETE FROM app_prefs WHERE key=?').run('system_prompt')
    else this.setPref('system_prompt', prompt)
  }
  rolePrompt(role: Role) {
    const row = this.stmtRolePrompt.get(role)
    return row ? String(row.prompt) : undefined
  }
  setRolePrompt(role: Role, prompt: string | null) {
    if (prompt === null) this.db.prepare('DELETE FROM role_prompts WHERE role=?').run(role)
    else this.db.prepare('INSERT OR REPLACE INTO role_prompts VALUES(?,?)').run(role,prompt)
  }
  roleThinking(role: Role): ThinkingLevel {
    const row = this.stmtRoleThinking.get(role)
    const val = row ? String(row.level) : ''
    return (thinkingLevels as readonly string[]).includes(val)
      ? (val as ThinkingLevel)
      : (defaultRoleThinking[role] ?? DEFAULT_THINKING_LEVEL)
  }
  setRoleThinking(role: Role, level: ThinkingLevel) {
    this.db.prepare('INSERT OR REPLACE INTO role_thinking VALUES(?,?)').run(role, level)
  }
  private writerStyleOverrides(): Record<string, WriterStyleFields> {
    const raw = this.getPref('writer_style_overrides')
    if (!raw) return {}
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const out: Record<string, WriterStyleFields> = {}
      for (const [k, v] of Object.entries(parsed)) {
        if (!getBuiltinWriterStyle(k)) continue
        const res = writerStyleFieldsSchema.safeParse(v)
        if (res.success) out[k] = res.data
      }
      return out
    } catch {
      return {}
    }
  }
  private writerStyleCustom(): Array<WriterStyleFields & { id: string }> {
    const raw = this.getPref('writer_style_custom')
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      const res = writerStyleConfigExportSchema.shape.custom.safeParse(parsed)
      return res.success ? res.data : []
    } catch {
      return []
    }
  }
  listWriterStylePresets(): WriterStylePreset[] {
    const overrides = this.writerStyleOverrides()
    const builtins: WriterStylePreset[] = BUILTIN_WRITER_PRESETS.map((base) => {
      const ov = overrides[base.id]
      if (!ov) return { ...base, customized: false }
      const changed =
        ov.name !== base.name ||
        ov.category !== base.category ||
        ov.description !== base.description ||
        ov.prompt !== base.prompt
      return {
        id: base.id,
        name: ov.name,
        category: ov.category,
        description: ov.description,
        prompt: ov.prompt,
        builtin: true,
        customized: changed,
      }
    })
    const custom: WriterStylePreset[] = this.writerStyleCustom().map((c) => ({
      id: c.id,
      name: c.name,
      category: c.category,
      description: c.description,
      prompt: c.prompt,
      builtin: false,
    }))
    return [...builtins, ...custom]
  }
  defaultWriterStylePresetId(): string {
    const raw = (this.getPref('writer_style_default') ?? '').trim()
    if (!raw) return ''
    return this.listWriterStylePresets().some((p) => p.id === raw) ? raw : ''
  }
  setDefaultWriterStylePresetId(presetId: string | null): string {
    const clean = (presetId ?? '').trim()
    if (!clean) {
      this.setPref('writer_style_default', '')
      return ''
    }
    if (!this.listWriterStylePresets().some((p) => p.id === clean)) {
      fail(400, '指定的执笔风格预设不存在')
    }
    this.setPref('writer_style_default', clean)
    return clean
  }
  saveWriterStylePreset(rawInput: WriterStylePresetInput): WriterStylePreset {
    const input = writerStylePresetInputSchema.parse(rawInput)
    if (input.id && isBuiltinWriterStyleId(input.id)) {
      const base = getBuiltinWriterStyle(input.id)
      if (!base) fail(404, '内置执笔风格预设不存在')
      const overrides = this.writerStyleOverrides()
      const sameAsDefault =
        input.name === base.name &&
        input.category === base.category &&
        input.description === base.description &&
        input.prompt === base.prompt
      if (sameAsDefault) {
        delete overrides[base.id]
      } else {
        overrides[base.id] = {
          name: input.name,
          category: input.category,
          description: input.description,
          prompt: input.prompt,
        }
      }
      this.setPref('writer_style_overrides', JSON.stringify(overrides))
      return {
        id: base.id,
        name: input.name,
        category: input.category,
        description: input.description,
        prompt: input.prompt,
        builtin: true,
        customized: !sameAsDefault,
      }
    }
    const custom = this.writerStyleCustom()
    if (input.id) {
      const idx = custom.findIndex((c) => c.id === input.id)
      if (idx < 0) fail(404, '自定义执笔风格预设不存在')
      const updated = {
        id: input.id,
        name: input.name,
        category: input.category,
        description: input.description,
        prompt: input.prompt,
      }
      custom[idx] = updated
      this.setPref('writer_style_custom', JSON.stringify(custom))
      return { ...updated, builtin: false }
    }
    if (custom.length >= MAX_CUSTOM_WRITER_PRESETS) {
      fail(400, `最多支持创建 ${MAX_CUSTOM_WRITER_PRESETS} 套自定义执笔风格`)
    }
    const created = {
      id: id(),
      name: input.name,
      category: input.category,
      description: input.description,
      prompt: input.prompt,
    }
    custom.push(created)
    this.setPref('writer_style_custom', JSON.stringify(custom))
    return { ...created, builtin: false }
  }
  deleteWriterStylePreset(presetId: string): {
    deleted: boolean
    resetBuiltin?: boolean
    preset?: WriterStylePreset
  } {
    const clean = presetId.trim()
    if (isBuiltinWriterStyleId(clean)) {
      const base = getBuiltinWriterStyle(clean)
      if (!base) fail(404, '内置执笔风格预设不存在')
      const overrides = this.writerStyleOverrides()
      delete overrides[base.id]
      this.setPref('writer_style_overrides', JSON.stringify(overrides))
      return { deleted: false, resetBuiltin: true, preset: { ...base, customized: false } }
    }
    const custom = this.writerStyleCustom()
    const next = custom.filter((c) => c.id !== clean)
    if (next.length === custom.length) fail(404, '自定义执笔风格预设不存在')
    transaction(this.db, () => {
      this.setPref('writer_style_custom', JSON.stringify(next))
      if ((this.getPref('writer_style_default') ?? '').trim() === clean) {
        this.setPref('writer_style_default', '')
      }
    })
    return { deleted: true }
  }
  writerStyleCatalog(): WriterStyleCatalog {
    return {
      presets: this.listWriterStylePresets(),
      defaultId: this.defaultWriterStylePresetId(),
    }
  }
  resolveWriterStylePreset(bookPresetId?: string | null): WriterStylePreset | null {
    const clean = (bookPresetId ?? '').trim()
    if (clean === 'none') return null
    const all = this.listWriterStylePresets()
    if (clean) {
      const direct = all.find((p) => p.id === clean)
      if (direct) return direct
    }
    const defId = this.defaultWriterStylePresetId()
    if (!defId) return null
    return all.find((p) => p.id === defId) ?? null
  }
  exportWriterStyleConfig(): WriterStyleConfigExport {
    return {
      defaultId: this.defaultWriterStylePresetId(),
      overrides: this.writerStyleOverrides(),
      custom: this.writerStyleCustom(),
    }
  }
  importWriterStyleConfig(raw: WriterStyleConfigExport) {
    const parsed = writerStyleConfigExportSchema.parse(raw)
    const overrides: Record<string, WriterStyleFields> = {}
    for (const [k, v] of Object.entries(parsed.overrides)) {
      if (getBuiltinWriterStyle(k)) overrides[k] = v
    }
    const custom = parsed.custom
      .filter((c) => !isBuiltinWriterStyleId(c.id))
      .slice(0, MAX_CUSTOM_WRITER_PRESETS)
    const validIds = new Set([
      ...BUILTIN_WRITER_PRESETS.map((p) => p.id),
      ...custom.map((c) => c.id),
    ])
    const defaultId = parsed.defaultId && validIds.has(parsed.defaultId) ? parsed.defaultId : ''
    transaction(this.db, () => {
      this.setPref('writer_style_overrides', JSON.stringify(overrides))
      this.setPref('writer_style_custom', JSON.stringify(custom))
      this.setPref('writer_style_default', defaultId)
    })
  }
  list() {
    const externalTakeover = this.externalTakeover()
    const models = this.db.prepare('SELECT * FROM profiles').all()
    return {
      gateways: this.db.prepare('SELECT id,name,url,protocol,maxConcurrency,requestFrom FROM gateways').all(),
      models,
      bindings: Object.fromEntries(
        this.db
          .prepare('SELECT * FROM bindings')
          .all()
          .map((r) => [r.role, r.profile]),
      ),
      externalTakeover,
      modelReady: models.length > 0 || externalTakeover.mode !== 'off' || externalTakeover.roles.length > 0,
    }
  }
  exportGateways(includeSecrets = false) {
    const rows = this.db
      .prepare('SELECT id,name,url,protocol,secret,maxConcurrency,requestFrom FROM gateways')
      .all() as Array<{
      id: string
      name: string
      url: string
      protocol: 'chat' | 'responses'
      requestFrom: 'server' | 'client' | 'mcp' | 'bridge'
      secret: string
      maxConcurrency: number
    }>
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      url: String(row.url),
      protocol: row.protocol,
      requestFrom: row.requestFrom,
      maxConcurrency: Number(row.maxConcurrency ?? DEFAULT_GATEWAY_CONCURRENCY),
      ...(includeSecrets && row.requestFrom === 'server' ? { key: this.decrypt(String(row.secret)) } : {}),
    }))
  }
}
