import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ExternalModelHub } from './external-models.js'
import type { Settings } from './settings.js'
import { fail, hash, id, transaction, uid } from './util.js'

const DEFAULT_SCOPE = 'mcp'
const SUPPORTED_SCOPES = new Set(['mcp', 'offline_access'])
const AUTH_CODE_TTL_MS = 120_000
const DEFAULT_ACCESS_TOKEN_TTL_SEC = 3600
const DEFAULT_REFRESH_GRACE_SEC = 60
const REFRESH_TOKEN_TTL_MS = 30 * 86_400_000
const PENDING_AUTH_TTL_MS = 15 * 60_000
const OAUTH_CSRF_COOKIE = 'xuande_oauth_csrf'
const MAX_OAUTH_CLIENTS = 500
const MAX_PENDING_AUTH = 500
const MAX_ACCESS_TOKENS_PER_GRANT = 10
const MAX_ROTATED_REFRESH_TOKENS_PER_GRANT = 50
const BLOCKED_REDIRECT_SCHEMES = new Set([
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'blob:',
  'about:',
  'ms-msdt:',
  'search-ms:',
  'shell:',
])
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/
const CUSTOM_SCHEME_RE = /^[a-z][a-z0-9+.-]*:$/
const TOKEN_AUTH_METHODS = new Set(['none', 'client_secret_post', 'client_secret_basic'])

function resolveAccessTokenTtlSec(): number {
  const raw = process.env.XUANDE_OAUTH_ACCESS_TOKEN_TTL_SEC?.trim()
  if (!raw) return DEFAULT_ACCESS_TOKEN_TTL_SEC
  const num = Number(raw)
  if (!Number.isFinite(num)) return DEFAULT_ACCESS_TOKEN_TTL_SEC
  return Math.max(300, Math.min(86400, Math.round(num)))
}

function resolveRefreshGraceMs(): number {
  const raw = process.env.XUANDE_OAUTH_REFRESH_GRACE_SEC?.trim()
  if (!raw) return DEFAULT_REFRESH_GRACE_SEC * 1000
  const num = Number(raw)
  if (!Number.isFinite(num)) return DEFAULT_REFRESH_GRACE_SEC * 1000
  return Math.max(0, Math.min(600, Math.round(num))) * 1000
}

function isDcrEnabled(): boolean {
  const raw = process.env.XUANDE_OAUTH_DCR?.trim().toLowerCase()
  return raw !== 'false' && raw !== '0'
}

export type OauthClientAuthMethod =
  | 'client_secret_any'
  | 'client_secret_post'
  | 'client_secret_basic'
  | 'none'

export type OauthClientRecord = {
  id: string
  name: string
  redirectUris: string[]
  authMethod: OauthClientAuthMethod
  scope: string
  created: number
  grantCount: number
}

export type OauthGrantRecord = {
  id: string
  clientId: string
  clientName: string
  scope: string
  created: number
  lastUsed: number | null
}

export type OauthTokenIdentity = {
  id: string
  clientId: string
  name: string
  prefix: string
}

export interface McpOauthService {
  wwwAuthenticateHeader: (req: FastifyRequest, opts?: { invalidToken?: boolean }) => string
  authenticateToken: (rawToken: string) => OauthTokenIdentity | null
  listClients: () => OauthClientRecord[]
  createClient: (input: {
    name: string
    redirectUris: string[]
    authMethod?: OauthClientAuthMethod
  }) => OauthClientRecord & { clientSecret?: string }
  deleteClient: (clientId: string) => void
  listGrants: () => OauthGrantRecord[]
  revokeGrant: (grantId: string) => void
}

type PendingAuth = {
  clientId: string
  clientName: string
  redirectUri: string
  codeChallenge: string
  codeChallengeMethod: 'S256'
  scope: string
  state: string
  resource: string | null
  csrfCookieHash: string
  expires: number
}

type ClientRow = {
  id: string
  name: string
  secretDigest: string | null
  authMethod: string
  redirectUris: string
  grantTypes: string
  responseTypes: string
  scope: string
  created: number
}

function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.byteLength !== bufB.byteLength) return false
  return timingSafeEqual(bufA, bufB)
}

function sha256Base64Url(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('base64url')
}

function formDecode(value: string): string {
  try {
    return decodeURIComponent(value.replaceAll('+', '%20'))
  } catch {
    return value
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

function extractNamedCookie(req: Pick<FastifyRequest, 'headers'>, name: string): string {
  const prefix = `${name}=`
  const header = req.headers.cookie
  if (typeof header !== 'string' || !header) return ''
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length)
  }
  return ''
}

function formatOauthCsrfCookie(value: string, maxAgeSec: number, origin: string): string {
  const secure = process.env.COOKIE_SECURE === 'true' || origin.startsWith('https://')
  return `${OAUTH_CSRF_COOKIE}=${value}; Path=/oauth/authorize; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`
}

export function resolvePublicOrigin(req: FastifyRequest): string {
  const configured = process.env.XUANDE_PUBLIC_URL?.trim()
  if (configured) {
    const parsed = URL.parse(configured)
    if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return parsed.origin
    }
  }
  const trustProxy = process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY === '1'
  const forwardedProto = trustProxy
    ? String(req.headers['x-forwarded-proto'] ?? '')
        .split(',')[0]
        .trim()
        .toLowerCase()
    : ''
  const proto =
    forwardedProto === 'https' || forwardedProto === 'http'
      ? forwardedProto
      : req.protocol === 'https'
        ? 'https'
        : 'http'
  const forwardedHost = trustProxy
    ? String(req.headers['x-forwarded-host'] ?? '')
        .split(',')[0]
        .trim()
    : ''
  const rawHost = forwardedHost || String(req.headers.host ?? '').trim() || '127.0.0.1:3000'
  const parsed = URL.parse(`${proto}://${rawHost}`)
  if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return parsed.origin
  }
  return `${proto}://127.0.0.1:3000`
}

export function isAllowedMcpOrigin(req: FastifyRequest, rawOrigin: string): boolean {
  const parsed = URL.parse(rawOrigin)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return false
  }
  const allowedEnv = process.env.XUANDE_MCP_ALLOWED_ORIGINS?.trim()
  if (allowedEnv) {
    if (allowedEnv === '*') return true
    const allowedList = allowedEnv
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => URL.parse(s)?.origin ?? s.replace(/\/+$/, ''))
    if (allowedList.includes(parsed.origin)) return true
  }
  const publicOrigin = resolvePublicOrigin(req)
  if (parsed.origin === publicOrigin) return true
  const reqHost = String(req.headers.host ?? '').trim().toLowerCase()
  if (reqHost && parsed.host.toLowerCase() === reqHost) return true
  if (isLoopbackHost(parsed.hostname)) {
    const reqUrl = URL.parse(`http://${reqHost || '127.0.0.1:3000'}`)
    if (reqUrl && isLoopbackHost(reqUrl.hostname)) return true
  }
  return false
}

function isAllowedRedirectUri(raw: string): boolean {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) return false
  if (/[\s\x00-\x1f\x7f]/.test(raw)) return false
  const parsed = URL.parse(raw)
  if (!parsed) return false
  if (parsed.hash) return false
  const scheme = parsed.protocol.toLowerCase()
  if (BLOCKED_REDIRECT_SCHEMES.has(scheme)) return false
  if (scheme === 'https:') {
    return Boolean(parsed.hostname)
  }
  if (scheme === 'http:') {
    return Boolean(parsed.hostname) && isLoopbackHost(parsed.hostname)
  }
  return CUSTOM_SCHEME_RE.test(scheme)
}

function normalizeScope(raw: string | undefined | null): string | null {
  if (raw === undefined || raw === null || raw.trim() === '') return DEFAULT_SCOPE
  const parts = raw
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (parts.length === 0) return DEFAULT_SCOPE
  const unique: string[] = []
  for (const part of parts) {
    if (!SUPPORTED_SCOPES.has(part)) return null
    if (!unique.includes(part)) unique.push(part)
  }
  return unique.join(' ')
}

function isValidResource(resource: string | null | undefined, origin: string): boolean {
  if (!resource) return true
  const parsed = URL.parse(resource)
  if (!parsed) return false
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.origin !== origin) return false
  return (
    parsed.pathname === '/mcp' ||
    parsed.pathname === '/mcp/' ||
    parsed.pathname === '/' ||
    parsed.pathname === ''
  )
}

function buildRedirectUrl(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') url.searchParams.set(k, v)
  }
  return url.toString()
}

function parseFormBody(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v)
  }
  return out
}

function setOauthCorsHeaders(reply: FastifyReply, methods: string, allowHeaders = 'Content-Type, Authorization') {
  reply.header('Cache-Control', 'no-store')
  reply.header('Pragma', 'no-cache')
  reply.header('Access-Control-Allow-Origin', '*')
  reply.header('Access-Control-Allow-Methods', methods)
  reply.header('Access-Control-Allow-Headers', allowHeaders)
}

function setDcrCorsHeaders(req: FastifyRequest, reply: FastifyReply, allowedOrigin: string | null) {
  reply.header('Cache-Control', 'no-store')
  reply.header('Pragma', 'no-cache')
  reply.header('Access-Control-Allow-Methods', 'POST, OPTIONS')
  reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  if (allowedOrigin) {
    reply.header('Access-Control-Allow-Origin', allowedOrigin)
    reply.header('Vary', 'Origin')
  }
  void req
}

function setHtmlSecurityHeaders(reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store')
  reply.header('Pragma', 'no-cache')
  reply.header('X-Frame-Options', 'DENY')
  reply.header('X-Content-Type-Options', 'nosniff')
  reply.header('Referrer-Policy', 'no-referrer')
  // Omit form-action so Chromium/Edge/Safari allow 302 redirects back to localhost or custom app schemes after POST.
  reply.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  )
}

function renderPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} · XuanDe</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f4f1ea;
      --card: #fdfcf9;
      --line: #ddd6c9;
      --ink: #1f1d1a;
      --muted: #6c655a;
      --accent: #2c4a3e;
      --accent-hover: #223a30;
      --danger: #9f2d24;
      --danger-bg: #fbeceb;
      --ok: #255a41;
      --ok-bg: #e7f3ec;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 20px;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      line-height: 1.55;
    }
    main {
      width: min(100%, 440px);
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 14px;
      padding: 28px 26px;
      box-shadow: 0 12px 30px rgba(31, 29, 26, 0.06);
    }
    .brand {
      display: inline-block;
      font-size: 12px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
      margin-bottom: 8px;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 20px;
      line-height: 1.3;
    }
    p {
      margin: 0 0 14px;
      font-size: 14px;
      color: var(--muted);
    }
    .meta {
      border: 1px solid var(--line);
      border-radius: 10px;
      background: #f8f5ef;
      padding: 12px 14px;
      margin: 14px 0 18px;
      display: grid;
      gap: 6px;
      font-size: 13px;
    }
    .meta div { display: flex; justify-content: space-between; gap: 12px; }
    .meta span { color: var(--muted); flex-shrink: 0; }
    .meta strong, .meta code {
      color: var(--ink);
      text-align: right;
      word-break: break-all;
      font-weight: 600;
    }
    .meta code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; font-weight: 500; }
    .badge {
      display: inline-block;
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--ok-bg);
      color: var(--ok);
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 14px;
    }
    .alert {
      border: 1px solid #ecc6c2;
      background: var(--danger-bg);
      color: var(--danger);
      border-radius: 8px;
      padding: 9px 12px;
      font-size: 13px;
      margin-bottom: 14px;
    }
    label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
    }
    input[type="password"] {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid var(--line);
      border-radius: 8px;
      font-size: 14px;
      background: #fff;
      color: var(--ink);
      margin-bottom: 16px;
    }
    input[type="password"]:focus {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
      border-color: var(--accent);
    }
    .actions {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
    }
    button {
      flex: 1 1 120px;
      padding: 10px 14px;
      border-radius: 8px;
      border: 1px solid var(--line);
      background: #fff;
      color: var(--ink);
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { background: #f3efe7; }
    button.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    button.primary:hover { background: var(--accent-hover); }
    .note {
      margin-top: 14px;
      margin-bottom: 0;
      font-size: 12px;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <main>${body}</main>
</body>
</html>`
}

function renderConsentPage(opts: {
  csrf: string
  clientName: string
  redirectUri: string
  scope: string
  authenticated: boolean
  error?: string
}): string {
  let redirectHost = opts.redirectUri
  const parsed = URL.parse(opts.redirectUri)
  if (parsed) {
    redirectHost =
      parsed.protocol === 'http:' || parsed.protocol === 'https:'
        ? `${parsed.origin}${parsed.pathname}`
        : opts.redirectUri
  }
  const errorHtml = opts.error ? `<div class="alert" role="alert">${escapeHtml(opts.error)}</div>` : ''
  const authHtml = opts.authenticated
    ? `<div class="badge">已验证当前作者登录会话</div>`
    : `<label for="xuande-password">作者密码</label>
       <input id="xuande-password" name="password" type="password" autocomplete="current-password" placeholder="请输入 XuanDe 作者密码以批准授权" required />`
  const approveLabel = opts.authenticated ? '批准授权' : '验证并批准'
  return renderPage(
    '授权 MCP 客户端',
    `<span class="brand">XuanDe · OAuth 2.0</span>
     <h1>授权外部客户端接入 MCP</h1>
     <p>以下应用请求访问你的 XuanDe MCP 工作台（读写作品、章节与工作流）。</p>
     <div class="meta">
       <div><span>客户端</span><strong>${escapeHtml(opts.clientName)}</strong></div>
       <div><span>权限范围</span><code>${escapeHtml(opts.scope)}</code></div>
       <div><span>回调地址</span><code>${escapeHtml(redirectHost)}</code></div>
     </div>
     ${errorHtml}
     <form method="post" action="/oauth/authorize">
       <input type="hidden" name="csrf" value="${escapeHtml(opts.csrf)}" />
       ${authHtml}
       <div class="actions">
         <button type="submit" name="action" value="deny"${opts.authenticated ? '' : ' formnovalidate'}>拒绝</button>
         <button type="submit" name="action" value="approve" class="primary">${approveLabel}</button>
       </div>
     </form>
     <p class="note">授权后可随时在 XuanDe「设置 → MCP 接入 → 密钥与连接」中吊销。</p>`,
  )
}

function renderErrorPage(title: string, message: string): string {
  return renderPage(
    title,
    `<span class="brand">XuanDe · OAuth 2.0</span>
     <h1>${escapeHtml(title)}</h1>
     <div class="alert" role="alert">${escapeHtml(message)}</div>
     <p class="note">请返回原客户端重新发起授权请求。</p>`,
  )
}

export function installMcpOauth(
  app: FastifyInstance,
  settings: Settings,
  externalHub: ExternalModelHub,
  getSessionCookie: (req: Pick<FastifyRequest, 'headers'>) => string,
): McpOauthService {
  const pendingAuth = new Map<string, PendingAuth>()
  const grantLastUsedWrite = new Map<string, number>()
  const loginAttempts = new Map<string, { since: number; count: number }>()
  const registerAttempts = new Map<string, { since: number; count: number }>()
  const tokenAttempts = new Map<string, { since: number; count: number }>()
  const revokeAttempts = new Map<string, { since: number; count: number }>()

  const cleanupExpired = () => {
    const now = Date.now()
    for (const [k, v] of pendingAuth) {
      if (v.expires <= now) pendingAuth.delete(k)
    }
    try {
      settings.db.prepare('DELETE FROM oauth_codes WHERE expires<=?').run(now)
      settings.db.prepare('DELETE FROM oauth_tokens WHERE expires<=?').run(now)
    } catch {
      // ignore transient sqlite busy errors during lazy cleanup
    }
  }

  cleanupExpired()

  const pruneRateMap = (map: Map<string, { since: number; count: number }>, windowMs: number) => {
    const now = Date.now()
    for (const [ip, value] of map) {
      if (now - value.since > windowMs) map.delete(ip)
    }
    while (map.size >= 500) {
      const oldest = map.keys().next().value
      if (!oldest) break
      map.delete(oldest)
    }
  }

  const getClient = (clientId: string): ClientRow | undefined =>
    settings.db
      .prepare(
        'SELECT id,name,secretDigest,authMethod,redirectUris,grantTypes,responseTypes,scope,created FROM oauth_clients WHERE id=?',
      )
      .get(clientId) as ClientRow | undefined

  const extractClientCredentials = (
    req: FastifyRequest,
    body: Record<string, string>,
  ): { clientId: string; clientSecret: string; usedBasic: boolean; conflict: boolean } => {
    let basicId = ''
    let basicSecret = ''
    let usedBasic = false
    const auth = req.headers.authorization
    if (typeof auth === 'string' && /^Basic\s+/i.test(auth)) {
      usedBasic = true
      const raw = auth.replace(/^Basic\s+/i, '').trim()
      const decoded = Buffer.from(raw, 'base64').toString('utf8')
      const idx = decoded.indexOf(':')
      if (idx !== -1) {
        basicId = formDecode(decoded.slice(0, idx))
        basicSecret = formDecode(decoded.slice(idx + 1))
      }
    }
    const bodyId = body.client_id?.trim() ?? ''
    const bodySecret = body.client_secret ?? ''
    const conflict = usedBasic && Boolean(bodySecret)
    return {
      clientId: usedBasic ? basicId : bodyId,
      clientSecret: usedBasic ? basicSecret : bodySecret,
      usedBasic,
      conflict,
    }
  }

  const authenticateClient = (
    req: FastifyRequest,
    body: Record<string, string>,
    requireKnown = true,
  ): { client: ClientRow | null; error?: string; status?: number } => {
    const creds = extractClientCredentials(req, body)
    if (creds.conflict) {
      return {
        client: null,
        error: 'Client must not use multiple authentication methods in a single request',
        status: 400,
      }
    }
    if (!creds.clientId) {
      if (!requireKnown) return { client: null }
      return { client: null, error: 'Missing client_id', status: 401 }
    }
    const client = getClient(creds.clientId)
    if (!client) {
      return { client: null, error: 'Invalid client credentials', status: 401 }
    }
    if (client.authMethod === 'none') {
      if (creds.usedBasic || creds.clientSecret) {
        return { client: null, error: 'Public client must not supply a client_secret', status: 401 }
      }
      return { client }
    }
    if (client.authMethod === 'client_secret_basic' && !creds.usedBasic) {
      return { client: null, error: 'Client must authenticate using HTTP Basic', status: 401 }
    }
    if (client.authMethod === 'client_secret_post' && creds.usedBasic) {
      return { client: null, error: 'Client must authenticate using client_secret_post', status: 401 }
    }
    if (!client.secretDigest || !creds.clientSecret) {
      return { client: null, error: 'Missing client_secret', status: 401 }
    }
    if (!safeEqualText(hash(creds.clientSecret), client.secretDigest)) {
      return { client: null, error: 'Invalid client credentials', status: 401 }
    }
    return { client }
  }

  const pruneExcessGrantTokens = (grantId: string) => {
    settings.db
      .prepare(
        `DELETE FROM oauth_tokens
         WHERE grantId=? AND kind='access'
           AND digest NOT IN (
             SELECT digest FROM oauth_tokens
             WHERE grantId=? AND kind='access'
             ORDER BY created DESC LIMIT ?
           )`,
      )
      .run(grantId, grantId, MAX_ACCESS_TOKENS_PER_GRANT)
    settings.db
      .prepare(
        `DELETE FROM oauth_tokens
         WHERE grantId=? AND kind='refresh' AND rotatedAt IS NOT NULL
           AND digest NOT IN (
             SELECT digest FROM oauth_tokens
             WHERE grantId=? AND kind='refresh' AND rotatedAt IS NOT NULL
             ORDER BY rotatedAt DESC, created DESC LIMIT ?
           )`,
      )
      .run(grantId, grantId, MAX_ROTATED_REFRESH_TOKENS_PER_GRANT)
  }

  const issueAccessToken = (grantId: string, clientId: string, now = Date.now()) => {
    const accessTtlSec = resolveAccessTokenTtlSec()
    const accessToken = 'xd_oat_' + randomBytes(32).toString('base64url')
    const accessExpires = now + accessTtlSec * 1000
    settings.db
      .prepare(
        'INSERT INTO oauth_tokens(digest,kind,grantId,clientId,expires,created,rotatedAt) VALUES(?,?,?,?,?,?,NULL)',
      )
      .run(hash(accessToken), 'access', grantId, clientId, accessExpires, now)
    return { accessToken, accessTtlSec }
  }

  const issueTokenPair = (grantId: string, clientId: string, scope: string) => {
    const now = Date.now()
    const { accessToken, accessTtlSec } = issueAccessToken(grantId, clientId, now)
    const refreshToken = 'xd_ort_' + randomBytes(32).toString('base64url')
    const refreshExpires = now + REFRESH_TOKEN_TTL_MS
    settings.db
      .prepare(
        'INSERT INTO oauth_tokens(digest,kind,grantId,clientId,expires,created,rotatedAt) VALUES(?,?,?,?,?,?,NULL)',
      )
      .run(hash(refreshToken), 'refresh', grantId, clientId, refreshExpires, now)
    pruneExcessGrantTokens(grantId)
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: accessTtlSec,
      refresh_token: refreshToken,
      scope,
    }
  }

  const protectedResourceMetadata = (req: FastifyRequest) => {
    const origin = resolvePublicOrigin(req)
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: [...SUPPORTED_SCOPES],
    }
  }

  const authorizationServerMetadata = (req: FastifyRequest) => {
    const origin = resolvePublicOrigin(req)
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      ...(isDcrEnabled() ? { registration_endpoint: `${origin}/oauth/register` } : {}),
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: [...TOKEN_AUTH_METHODS],
      scopes_supported: [...SUPPORTED_SCOPES],
      authorization_response_iss_parameter_supported: true,
    }
  }

  // ==================== Discovery Metadata (RFC 9728, RFC 8414 & OIDC Discovery) ====================
  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
  ]) {
    app.options(path, async (_req, reply) => {
      setOauthCorsHeaders(reply, 'GET, OPTIONS')
      return reply.code(204).send()
    })
    app.get(path, async (req, reply) => {
      setOauthCorsHeaders(reply, 'GET, OPTIONS')
      return reply.type('application/json; charset=utf-8').send(protectedResourceMetadata(req))
    })
  }

  for (const path of [
    '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration',
  ]) {
    app.options(path, async (_req, reply) => {
      setOauthCorsHeaders(reply, 'GET, OPTIONS')
      return reply.code(204).send()
    })
    app.get(path, async (req, reply) => {
      setOauthCorsHeaders(reply, 'GET, OPTIONS')
      return reply.type('application/json; charset=utf-8').send(authorizationServerMetadata(req))
    })
  }

  // ==================== Dynamic Client Registration (RFC 7591) ====================
  const validateDcrOrigin = (req: FastifyRequest, reply: FastifyReply): { ok: true; origin: string | null } | { ok: false } => {
    const rawOrigin = req.headers.origin
    if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) return { ok: true, origin: null }
    const clean = rawOrigin.trim()
    if (!isAllowedMcpOrigin(req, clean)) {
      reply.header('Cache-Control', 'no-store')
      reply.header('Pragma', 'no-cache')
      reply.code(403).send({
        error: 'access_denied',
        error_description: 'Origin not allowed',
      })
      return { ok: false }
    }
    return { ok: true, origin: clean }
  }

  app.options('/oauth/register', async (req, reply) => {
    const originCheck = validateDcrOrigin(req, reply)
    if (!originCheck.ok) return
    setDcrCorsHeaders(req, reply, originCheck.origin)
    return reply.code(204).send()
  })

  app.post('/oauth/register', async (req, reply) => {
    const originCheck = validateDcrOrigin(req, reply)
    if (!originCheck.ok) return
    setDcrCorsHeaders(req, reply, originCheck.origin)
    if (!isDcrEnabled()) {
      return reply.code(403).send({
        error: 'access_denied',
        error_description: 'Dynamic client registration is disabled',
      })
    }
    cleanupExpired()
    pruneRateMap(registerAttempts, 10 * 60_000)
    const now = Date.now()
    const attempt = registerAttempts.get(req.ip) ?? { since: now, count: 0 }
    if (attempt.count >= 30) {
      return reply.code(429).send({
        error: 'too_many_requests',
        error_description: 'Too many client registration requests, try again later',
      })
    }
    attempt.count++
    registerAttempts.set(req.ip, attempt)

    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body
      : null) as Record<string, unknown> | null
    if (!body) {
      return reply.code(400).send({
        error: 'invalid_client_metadata',
        error_description: 'Request body must be a JSON object',
      })
    }

    const rawUris = body.redirect_uris
    if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 10) {
      return reply.code(400).send({
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris must be a non-empty array with at most 10 entries',
      })
    }
    const redirectUris: string[] = []
    for (const item of rawUris) {
      if (typeof item !== 'string' || !isAllowedRedirectUri(item.trim())) {
        return reply.code(400).send({
          error: 'invalid_redirect_uri',
          error_description: 'One or more redirect_uris are invalid or use a disallowed scheme',
        })
      }
      const clean = item.trim()
      if (!redirectUris.includes(clean)) redirectUris.push(clean)
    }

    const rawAuthMethod =
      typeof body.token_endpoint_auth_method === 'string' ? body.token_endpoint_auth_method.trim() : 'none'
    if (!TOKEN_AUTH_METHODS.has(rawAuthMethod)) {
      return reply.code(400).send({
        error: 'invalid_client_metadata',
        error_description: `Unsupported token_endpoint_auth_method: ${rawAuthMethod}`,
      })
    }

    const allowedGrants = new Set(['authorization_code', 'refresh_token'])
    const grantTypes = Array.isArray(body.grant_types)
      ? [...new Set(body.grant_types.map(String).filter((g) => allowedGrants.has(g)))]
      : ['authorization_code', 'refresh_token']
    if (!grantTypes.includes('authorization_code')) {
      return reply.code(400).send({
        error: 'invalid_client_metadata',
        error_description: 'grant_types must include authorization_code',
      })
    }

    const responseTypes = Array.isArray(body.response_types)
      ? [...new Set(body.response_types.map(String).filter((r) => r === 'code'))]
      : ['code']
    if (!responseTypes.includes('code')) {
      return reply.code(400).send({
        error: 'invalid_client_metadata',
        error_description: 'response_types must include code',
      })
    }

    const scope = normalizeScope(typeof body.scope === 'string' ? body.scope : undefined)
    if (!scope) {
      return reply.code(400).send({
        error: 'invalid_client_metadata',
        error_description: 'Unsupported scope requested',
      })
    }

    const clientName =
      typeof body.client_name === 'string' && body.client_name.trim()
        ? body.client_name.trim().slice(0, 120)
        : 'MCP Client'

    const countRow = settings.db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get() as { n: number }
    if (Number(countRow.n) >= MAX_OAUTH_CLIENTS) {
      // Prune oldest DCR clients with no active grants; never evict admin-created clients.
      settings.db
        .prepare(
          `DELETE FROM oauth_clients WHERE id IN (
             SELECT c.id FROM oauth_clients c
             LEFT JOIN oauth_grants g ON g.clientId = c.id AND g.revokedAt IS NULL
             WHERE c.source = 'dcr' AND g.id IS NULL
             ORDER BY c.created ASC LIMIT 50
           )`,
        )
        .run()
      const recheck = settings.db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get() as { n: number }
      if (Number(recheck.n) >= MAX_OAUTH_CLIENTS) {
        return reply.code(429).send({
          error: 'too_many_requests',
          error_description: 'Maximum number of registered OAuth clients reached',
        })
      }
    }

    const clientId = 'xd_client_' + randomBytes(16).toString('base64url')
    const plainSecret =
      rawAuthMethod === 'none' ? undefined : 'xd_csec_' + randomBytes(32).toString('base64url')
    const secretDigest = plainSecret ? hash(plainSecret) : null

    settings.db
      .prepare(
        "INSERT INTO oauth_clients(id,name,secretDigest,authMethod,redirectUris,grantTypes,responseTypes,scope,created,source) VALUES(?,?,?,?,?,?,?,?,?,'dcr')",
      )
      .run(
        clientId,
        clientName,
        secretDigest,
        rawAuthMethod,
        JSON.stringify(redirectUris),
        JSON.stringify(grantTypes),
        JSON.stringify(responseTypes),
        scope,
        now,
      )

    const response: Record<string, unknown> = {
      client_id: clientId,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: rawAuthMethod,
      scope,
    }
    if (plainSecret) {
      response.client_secret = plainSecret
      response.client_secret_expires_at = 0
    }
    return reply.code(201).type('application/json; charset=utf-8').send(response)
  })

  // ==================== Scoped form-urlencoded plugin for /oauth/authorize, /token, /revoke ====================
  app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 64 * 1024 },
      (_req, body, done) => {
        const params = new URLSearchParams(body as string)
        const parsed: Record<string, string> = {}
        for (const [k, v] of params.entries()) parsed[k] = v
        done(null, parsed)
      },
    )

    // ---------- Authorization Endpoint (GET & POST) ----------
    scope.get('/oauth/authorize', async (req, reply) => {
      setHtmlSecurityHeaders(reply)
      cleanupExpired()
      const q = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<string, unknown>
      const clientId = typeof q.client_id === 'string' ? q.client_id.trim() : ''
      const redirectUri = typeof q.redirect_uri === 'string' ? q.redirect_uri.trim() : ''
      const responseType = typeof q.response_type === 'string' ? q.response_type.trim() : ''
      const state = typeof q.state === 'string' ? q.state : ''
      const codeChallenge = typeof q.code_challenge === 'string' ? q.code_challenge.trim() : ''
      const codeChallengeMethod =
        typeof q.code_challenge_method === 'string' ? q.code_challenge_method.trim() : ''
      const requestedScope = typeof q.scope === 'string' ? q.scope : undefined
      const resource = typeof q.resource === 'string' && q.resource.trim() ? q.resource.trim() : null

      const client = clientId ? getClient(clientId) : undefined
      if (!client) {
        return reply
          .code(400)
          .type('text/html; charset=utf-8')
          .send(renderErrorPage('无效的客户端', '未找到对应的 OAuth client_id，请重新注册或连接。'))
      }

      const registeredUris = JSON.parse(client.redirectUris) as string[]
      if (!redirectUri || !registeredUris.includes(redirectUri)) {
        return reply
          .code(400)
          .type('text/html; charset=utf-8')
          .send(renderErrorPage('回调地址不匹配', 'redirect_uri 未在该客户端的注册列表中，已拒绝授权。'))
      }

      const origin = resolvePublicOrigin(req)
      if (responseType !== 'code') {
        return reply.redirect(
          buildRedirectUrl(redirectUri, {
            error: 'unsupported_response_type',
            error_description: 'Only response_type=code is supported',
            state,
            iss: origin,
          }),
        )
      }

      if (!PKCE_CHALLENGE_RE.test(codeChallenge) || codeChallengeMethod !== 'S256') {
        return reply.redirect(
          buildRedirectUrl(redirectUri, {
            error: 'invalid_request',
            error_description: 'PKCE with code_challenge_method=S256 is required',
            state,
            iss: origin,
          }),
        )
      }

      const normalizedScope = normalizeScope(requestedScope)
      if (!normalizedScope) {
        return reply.redirect(
          buildRedirectUrl(redirectUri, {
            error: 'invalid_scope',
            error_description: 'Requested scope is not supported',
            state,
            iss: origin,
          }),
        )
      }

      if (!isValidResource(resource, origin)) {
        return reply.redirect(
          buildRedirectUrl(redirectUri, {
            error: 'invalid_target',
            error_description: `Resource must match ${origin}/mcp`,
            state,
            iss: origin,
          }),
        )
      }

      if (pendingAuth.size >= MAX_PENDING_AUTH) {
        const oldest = pendingAuth.keys().next().value
        if (oldest) pendingAuth.delete(oldest)
      }
      const csrf = randomBytes(24).toString('base64url')
      const csrfCookie = randomBytes(24).toString('base64url')
      pendingAuth.set(csrf, {
        clientId: client.id,
        clientName: client.name,
        redirectUri,
        codeChallenge,
        codeChallengeMethod: 'S256',
        scope: normalizedScope,
        state,
        resource,
        csrfCookieHash: hash(csrfCookie),
        expires: Date.now() + PENDING_AUTH_TTL_MS,
      })

      reply.header(
        'Set-Cookie',
        formatOauthCsrfCookie(csrfCookie, Math.floor(PENDING_AUTH_TTL_MS / 1000), origin),
      )
      const authenticated = settings.authenticated(getSessionCookie(req))
      return reply
        .code(200)
        .type('text/html; charset=utf-8')
        .send(
          renderConsentPage({
            csrf,
            clientName: client.name,
            redirectUri,
            scope: normalizedScope,
            authenticated,
          }),
        )
    })

    scope.post('/oauth/authorize', async (req, reply) => {
      setHtmlSecurityHeaders(reply)
      cleanupExpired()
      const origin = resolvePublicOrigin(req)
      const clearCsrfCookie = () => {
        reply.header('Set-Cookie', formatOauthCsrfCookie('', 0, origin))
      }
      const reqOrigin = req.headers.origin
      if (typeof reqOrigin === 'string' && reqOrigin.trim()) {
        const parsedOrigin = URL.parse(reqOrigin.trim())
        const expectedHost = URL.parse(origin)?.host
        if (
          !parsedOrigin ||
          (parsedOrigin.host !== req.headers.host && parsedOrigin.host !== expectedHost)
        ) {
          return reply
            .code(403)
            .type('text/html; charset=utf-8')
            .send(renderErrorPage('请求来源不匹配', '检测到异常的请求来源，已拒绝提交授权表单。'))
        }
      }
      const secFetchSite = req.headers['sec-fetch-site']
      if (typeof secFetchSite === 'string' && secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return reply
          .code(403)
          .type('text/html; charset=utf-8')
          .send(renderErrorPage('请求来源不匹配', '检测到跨站或同站异源表单提交，已拒绝授权。'))
      }

      const body = parseFormBody(req.body)
      const csrf = body.csrf ?? ''
      const action = body.action ?? ''
      const pending = csrf ? pendingAuth.get(csrf) : undefined
      if (!pending || pending.expires <= Date.now()) {
        if (csrf) pendingAuth.delete(csrf)
        clearCsrfCookie()
        return reply
          .code(403)
          .type('text/html; charset=utf-8')
          .send(renderErrorPage('授权请求已过期', '表单令牌无效或已过期，请从客户端重新发起授权。'))
      }

      const csrfCookieVal = extractNamedCookie(req, OAUTH_CSRF_COOKIE)
      if (!csrfCookieVal || !safeEqualText(hash(csrfCookieVal), pending.csrfCookieHash)) {
        return reply
          .code(403)
          .type('text/html; charset=utf-8')
          .send(renderErrorPage('授权会话不匹配', '浏览器校验 Cookie 缺失或不匹配，请重新发起授权。'))
      }

      if (action === 'deny') {
        pendingAuth.delete(csrf)
        clearCsrfCookie()
        return reply.redirect(
          buildRedirectUrl(pending.redirectUri, {
            error: 'access_denied',
            error_description: 'The author denied the authorization request',
            state: pending.state,
            iss: origin,
          }),
        )
      }

      if (action !== 'approve') {
        return reply
          .code(400)
          .type('text/html; charset=utf-8')
          .send(renderErrorPage('无效操作', '不支持的授权操作。'))
      }

      const authenticated = settings.authenticated(getSessionCookie(req))
      if (!authenticated) {
        pruneRateMap(loginAttempts, 600_000)
        const now = Date.now()
        const attempt = loginAttempts.get(req.ip) ?? { since: now, count: 0 }
        if (attempt.count >= 12) {
          return reply
            .code(429)
            .type('text/html; charset=utf-8')
            .send(
              renderConsentPage({
                csrf,
                clientName: pending.clientName,
                redirectUri: pending.redirectUri,
                scope: pending.scope,
                authenticated: false,
                error: '尝试次数过多，请稍后重试。',
              }),
            )
        }
        attempt.count++
        loginAttempts.set(req.ip, attempt)
        const password = body.password ?? ''
        if (!settings.verifyPassword(password)) {
          return reply
            .code(401)
            .type('text/html; charset=utf-8')
            .send(
              renderConsentPage({
                csrf,
                clientName: pending.clientName,
                redirectUri: pending.redirectUri,
                scope: pending.scope,
                authenticated: false,
                error: '作者密码不正确，请重试。',
              }),
            )
        }
        loginAttempts.delete(req.ip)
      }

      pendingAuth.delete(csrf)
      clearCsrfCookie()
      const code = 'xd_code_' + randomBytes(32).toString('base64url')
      settings.db
        .prepare(
          'INSERT INTO oauth_codes(digest,clientId,redirectUri,codeChallenge,codeChallengeMethod,scope,resource,expires) VALUES(?,?,?,?,?,?,?,?)',
        )
        .run(
          hash(code),
          pending.clientId,
          pending.redirectUri,
          pending.codeChallenge,
          pending.codeChallengeMethod,
          pending.scope,
          pending.resource,
          Date.now() + AUTH_CODE_TTL_MS,
        )

      return reply.redirect(
        buildRedirectUrl(pending.redirectUri, {
          code,
          state: pending.state,
          iss: origin,
        }),
      )
    })

    // ---------- Token Endpoint (RFC 6749 + PKCE S256) ----------
    scope.options('/oauth/token', async (_req, reply) => {
      setOauthCorsHeaders(reply, 'POST, OPTIONS')
      return reply.code(204).send()
    })

    scope.post('/oauth/token', async (req, reply) => {
      setOauthCorsHeaders(reply, 'POST, OPTIONS')
      cleanupExpired()
      pruneRateMap(tokenAttempts, 10 * 60_000)
      const now = Date.now()
      const tokAttempt = tokenAttempts.get(req.ip)
      if (tokAttempt && tokAttempt.count >= 30) {
        reply.header(
          'Retry-After',
          String(Math.max(1, Math.ceil((tokAttempt.since + 10 * 60_000 - now) / 1000))),
        )
        return reply.code(429).send({
          error: 'too_many_requests',
          error_description: 'Too many failed token requests, try again later',
        })
      }
      const recordTokenFailure = () => {
        const cur = tokenAttempts.get(req.ip) ?? { since: now, count: 0 }
        cur.count++
        tokenAttempts.set(req.ip, cur)
      }

      const body = parseFormBody(req.body)
      const grantType = body.grant_type?.trim() ?? ''

      let client: ClientRow | null = null
      if (grantType === 'refresh_token') {
        const creds = extractClientCredentials(req, body)
        if (!creds.conflict && !creds.clientId && !creds.usedBasic && !creds.clientSecret) {
          const rt = body.refresh_token?.trim() ?? ''
          if (!rt) {
            recordTokenFailure()
            return reply.code(400).send({
              error: 'invalid_request',
              error_description: 'Missing refresh_token',
            })
          }
          const rtRow = settings.db
            .prepare("SELECT clientId FROM oauth_tokens WHERE digest=? AND kind='refresh'")
            .get(hash(rt)) as { clientId: string } | undefined
          if (!rtRow) {
            recordTokenFailure()
            return reply.code(400).send({
              error: 'invalid_grant',
              error_description: 'Invalid refresh_token',
            })
          }
          const lookedUp = getClient(String(rtRow.clientId))
          if (!lookedUp || lookedUp.authMethod !== 'none') {
            recordTokenFailure()
            reply.header('WWW-Authenticate', 'Basic realm="XuanDe OAuth"')
            return reply.code(401).send({
              error: 'invalid_client',
              error_description: 'Client authentication required',
            })
          }
          client = lookedUp
        }
      }

      if (!client) {
        const authResult = authenticateClient(req, body, true)
        if (!authResult.client) {
          recordTokenFailure()
          if (authResult.status === 401) {
            reply.header('WWW-Authenticate', 'Basic realm="XuanDe OAuth"')
          }
          return reply.code(authResult.status ?? 401).send({
            error: authResult.status === 400 ? 'invalid_request' : 'invalid_client',
            error_description: authResult.error ?? 'Client authentication failed',
          })
        }
        client = authResult.client
      }

      const origin = resolvePublicOrigin(req)

      if (grantType === 'authorization_code') {
        const code = body.code?.trim() ?? ''
        const redirectUri = body.redirect_uri?.trim() ?? ''
        const codeVerifier = body.code_verifier?.trim() ?? ''
        const resource = body.resource?.trim() || null
        if (!code || !redirectUri || !codeVerifier) {
          recordTokenFailure()
          return reply.code(400).send({
            error: 'invalid_request',
            error_description: 'Missing code, redirect_uri, or code_verifier',
          })
        }
        if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
          recordTokenFailure()
          return reply.code(400).send({
            error: 'invalid_grant',
            error_description: 'Invalid code_verifier format',
          })
        }

        if (!isValidResource(resource, origin)) {
          recordTokenFailure()
          return reply.code(400).send({
            error: 'invalid_target',
            error_description: `Resource must match ${origin}/mcp`,
          })
        }

        const codeDigest = hash(code)
        const result = transaction(settings.db, () => {
          const row = settings.db
            .prepare(
              'SELECT digest,clientId,redirectUri,codeChallenge,codeChallengeMethod,scope,resource,expires FROM oauth_codes WHERE digest=?',
            )
            .get(codeDigest) as
            | {
                digest: string
                clientId: string
                redirectUri: string
                codeChallenge: string
                codeChallengeMethod: string
                scope: string
                resource: string | null
                expires: number
              }
            | undefined
          if (!row) return { error: 'Authorization code is invalid or already used' }
          // Consume single-use code atomically even if subsequent validation fails.
          const del = settings.db.prepare('DELETE FROM oauth_codes WHERE digest=?').run(codeDigest)
          if (Number(del.changes) !== 1) return { error: 'Authorization code already consumed' }
          if (Number(row.expires) <= Date.now()) return { error: 'Authorization code has expired' }
          if (row.clientId !== client.id) return { error: 'Authorization code does not belong to client' }
          if (row.redirectUri !== redirectUri) return { error: 'redirect_uri mismatch' }
          if (row.codeChallengeMethod !== 'S256') return { error: 'Unsupported code_challenge_method' }
          if (!safeEqualText(sha256Base64Url(codeVerifier), row.codeChallenge)) {
            return { error: 'PKCE code_verifier verification failed' }
          }
          if (resource && row.resource && resource !== row.resource) {
            return { error: 'resource mismatch' }
          }
          const grantId = id()
          const txNow = Date.now()
          settings.db
            .prepare(
              'INSERT INTO oauth_grants(id,clientId,clientName,scope,resource,created,lastUsed,revokedAt) VALUES(?,?,?,?,?,?,NULL,NULL)',
            )
            .run(grantId, client.id, client.name, row.scope, row.resource ?? resource, txNow)
          return { tokens: issueTokenPair(grantId, client.id, row.scope) }
        })

        if ('error' in result) {
          recordTokenFailure()
          return reply.code(400).send({
            error: 'invalid_grant',
            error_description: result.error,
          })
        }
        tokenAttempts.delete(req.ip)
        return reply.code(200).type('application/json; charset=utf-8').send(result.tokens)
      }

      if (grantType === 'refresh_token') {
        const refreshToken = body.refresh_token?.trim() ?? ''
        const resource = body.resource?.trim() || null
        if (!refreshToken) {
          recordTokenFailure()
          return reply.code(400).send({
            error: 'invalid_request',
            error_description: 'Missing refresh_token',
          })
        }
        if (!isValidResource(resource, origin)) {
          recordTokenFailure()
          return reply.code(400).send({
            error: 'invalid_target',
            error_description: `Resource must match ${origin}/mcp`,
          })
        }
        const tokenDigest = hash(refreshToken)
        const result = transaction(settings.db, () => {
          const txNow = Date.now()
          const row = settings.db
            .prepare(
              `SELECT t.digest,t.grantId,t.clientId,t.expires,t.rotatedAt,g.scope,g.resource,g.revokedAt
               FROM oauth_tokens t
               JOIN oauth_grants g ON g.id = t.grantId
               WHERE t.digest=? AND t.kind='refresh'`,
            )
            .get(tokenDigest) as
            | {
                digest: string
                grantId: string
                clientId: string
                expires: number
                rotatedAt: number | null
                scope: string
                resource: string | null
                revokedAt: number | null
              }
            | undefined
          if (!row) return { error: 'invalid_grant' as const, description: 'Invalid refresh_token' }
          if (row.revokedAt !== null) {
            return { error: 'invalid_grant' as const, description: 'Authorization grant was revoked' }
          }
          if (Number(row.expires) <= txNow) {
            settings.db.prepare('DELETE FROM oauth_tokens WHERE digest=?').run(tokenDigest)
            return { error: 'invalid_grant' as const, description: 'Refresh token has expired' }
          }
          if (row.clientId !== client.id) {
            return {
              error: 'invalid_grant' as const,
              description: 'Refresh token does not belong to client',
            }
          }
          if (resource && row.resource && resource !== row.resource) {
            return { error: 'invalid_grant' as const, description: 'resource mismatch' }
          }
          const requestedScope = body.scope ? normalizeScope(body.scope) : row.scope
          if (!requestedScope) {
            return { error: 'invalid_scope' as const, description: 'Requested scope is not supported' }
          }
          const granted = new Set(row.scope.split(' '))
          if (requestedScope.split(' ').some((s) => !granted.has(s))) {
            return {
              error: 'invalid_scope' as const,
              description: 'Requested scope exceeds original grant',
            }
          }

          if (client.authMethod !== 'none') {
            // Confidential clients keep their refresh token (sliding expiry) to tolerate cloud retries/concurrency.
            settings.db
              .prepare('UPDATE oauth_tokens SET expires=? WHERE digest=?')
              .run(txNow + REFRESH_TOKEN_TTL_MS, tokenDigest)
            const { accessToken, accessTtlSec } = issueAccessToken(row.grantId, client.id, txNow)
            pruneExcessGrantTokens(row.grantId)
            return {
              tokens: {
                access_token: accessToken,
                token_type: 'Bearer',
                expires_in: accessTtlSec,
                refresh_token: refreshToken,
                scope: requestedScope,
              },
            }
          }

          if (row.rotatedAt === null) {
            settings.db
              .prepare('UPDATE oauth_tokens SET rotatedAt=? WHERE digest=? AND rotatedAt IS NULL')
              .run(txNow, tokenDigest)
            return { tokens: issueTokenPair(row.grantId, client.id, requestedScope) }
          }

          const graceMs = resolveRefreshGraceMs()
          if (txNow - Number(row.rotatedAt) <= graceMs) {
            return { tokens: issueTokenPair(row.grantId, client.id, requestedScope) }
          }

          // RFC 9700 refresh token replay detection: revoke the entire grant family.
          settings.db.prepare('UPDATE oauth_grants SET revokedAt=? WHERE id=?').run(txNow, row.grantId)
          settings.db.prepare('DELETE FROM oauth_tokens WHERE grantId=?').run(row.grantId)
          return {
            error: 'invalid_grant' as const,
            description: 'Refresh token reuse detected; authorization grant revoked',
            revokedGrantId: row.grantId,
          }
        })

        if ('revokedGrantId' in result && result.revokedGrantId) {
          grantLastUsedWrite.delete(result.revokedGrantId)
          externalHub.disconnectKey(`oauth:${result.revokedGrantId}`)
        }
        if ('error' in result) {
          recordTokenFailure()
          return reply.code(400).send({
            error: result.error,
            error_description: result.description,
          })
        }
        tokenAttempts.delete(req.ip)
        return reply.code(200).type('application/json; charset=utf-8').send(result.tokens)
      }

      recordTokenFailure()
      return reply.code(400).send({
        error: 'unsupported_grant_type',
        error_description: `Unsupported grant_type: ${grantType}`,
      })
    })

    // ---------- Token Revocation Endpoint (RFC 7009) ----------
    scope.options('/oauth/revoke', async (_req, reply) => {
      setOauthCorsHeaders(reply, 'POST, OPTIONS')
      return reply.code(204).send()
    })

    scope.post('/oauth/revoke', async (req, reply) => {
      setOauthCorsHeaders(reply, 'POST, OPTIONS')
      pruneRateMap(revokeAttempts, 10 * 60_000)
      const now = Date.now()
      const revAttempt = revokeAttempts.get(req.ip) ?? { since: now, count: 0 }
      if (revAttempt.count >= 60) {
        reply.header(
          'Retry-After',
          String(Math.max(1, Math.ceil((revAttempt.since + 10 * 60_000 - now) / 1000))),
        )
        return reply.code(429).send({
          error: 'too_many_requests',
          error_description: 'Too many revocation requests, try again later',
        })
      }
      revAttempt.count++
      revokeAttempts.set(req.ip, revAttempt)

      const body = parseFormBody(req.body)
      const token = body.token?.trim() ?? ''
      if (!token) {
        return reply.code(400).send({
          error: 'invalid_request',
          error_description: 'Missing token parameter',
        })
      }

      const authResult = authenticateClient(req, body, false)
      if (authResult.error) {
        return reply.code(authResult.status ?? 401).send({
          error: authResult.status === 400 ? 'invalid_request' : 'invalid_client',
          error_description: authResult.error,
        })
      }

      const tokenDigest = hash(token)
      const row = settings.db
        .prepare('SELECT grantId,clientId FROM oauth_tokens WHERE digest=?')
        .get(tokenDigest) as { grantId: string; clientId: string } | undefined
      if (row) {
        if (authResult.client && authResult.client.id !== row.clientId) {
          return reply.code(200).send({})
        }
        const revokeNow = Date.now()
        transaction(settings.db, () => {
          settings.db.prepare('UPDATE oauth_grants SET revokedAt=? WHERE id=?').run(revokeNow, row.grantId)
          settings.db.prepare('DELETE FROM oauth_tokens WHERE grantId=?').run(row.grantId)
        })
        grantLastUsedWrite.delete(row.grantId)
        externalHub.disconnectKey(`oauth:${row.grantId}`)
      }
      return reply.code(200).send({})
    })
  })

  const stmtAuthAccess = settings.db.prepare(
    `SELECT t.grantId,t.clientId,t.expires,g.clientName
     FROM oauth_tokens t
     JOIN oauth_grants g ON g.id = t.grantId
     WHERE t.digest=? AND t.kind='access' AND t.expires>? AND g.revokedAt IS NULL`,
  )

  return {
    wwwAuthenticateHeader(req: FastifyRequest, opts?: { invalidToken?: boolean }): string {
      const origin = resolvePublicOrigin(req)
      if (opts?.invalidToken) {
        return `Bearer error="invalid_token", error_description="The access token is invalid or expired", resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="${DEFAULT_SCOPE}"`
      }
      return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="${DEFAULT_SCOPE}"`
    },

    authenticateToken(rawToken: string): OauthTokenIdentity | null {
      const token = rawToken.trim()
      if (!token.startsWith('xd_oat_') || token.length < 24 || token.length > 512) return null
      const now = Date.now()
      const row = stmtAuthAccess.get(hash(token), now) as
        | { grantId: string; clientId: string; expires: number; clientName: string }
        | undefined
      if (!row) return null
      const lastWrite = grantLastUsedWrite.get(row.grantId) ?? 0
      if (now - lastWrite >= 30_000) {
        grantLastUsedWrite.set(row.grantId, now)
        try {
          settings.db.prepare('UPDATE oauth_grants SET lastUsed=? WHERE id=?').run(now, row.grantId)
        } catch {
          // ignore transient busy error on usage timestamp update
        }
      }
      return {
        id: `oauth:${row.grantId}`,
        clientId: String(row.clientId),
        name: `${row.clientName} (OAuth)`,
        prefix: 'xd_oat_…',
      }
    },

    listClients(): OauthClientRecord[] {
      return settings.db
        .prepare(
          `SELECT c.id,c.name,c.redirectUris,c.authMethod,c.scope,c.created,
             COUNT(g.id) AS grantCount
           FROM oauth_clients c
           LEFT JOIN oauth_grants g ON g.clientId = c.id AND g.revokedAt IS NULL
           GROUP BY c.id
           ORDER BY c.created DESC`,
        )
        .all()
        .map((r) => ({
          id: String(r.id),
          name: String(r.name),
          redirectUris: JSON.parse(String(r.redirectUris)) as string[],
          authMethod: (String(r.authMethod) || 'none') as OauthClientAuthMethod,
          scope: String(r.scope),
          created: Number(r.created),
          grantCount: Number(r.grantCount ?? 0),
        }))
    },

    createClient(input) {
      const name = input.name.trim().slice(0, 120)
      if (!name) fail(400, '请输入客户端名称')
      const redirectUris: string[] = []
      for (const raw of input.redirectUris) {
        const clean = raw.trim()
        if (!clean) continue
        if (!isAllowedRedirectUri(clean)) {
          fail(400, `回调地址无效或协议不受支持：${clean}`)
        }
        if (!redirectUris.includes(clean)) redirectUris.push(clean)
      }
      if (redirectUris.length === 0 || redirectUris.length > 10) {
        fail(400, '请提供 1 到 10 个有效的回调地址（Redirect URI）')
      }
      const authMethod: OauthClientAuthMethod = input.authMethod ?? 'client_secret_any'
      const allowedMethods: ReadonlySet<string> = new Set([
        'client_secret_any',
        'client_secret_post',
        'client_secret_basic',
        'none',
      ])
      if (!allowedMethods.has(authMethod)) {
        fail(400, `不支持的鉴权方式：${authMethod}`)
      }
      const countRow = settings.db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get() as { n: number }
      if (Number(countRow.n) >= MAX_OAUTH_CLIENTS) {
        fail(429, '已达到 OAuth 客户端数量上限，请先删除不再使用的客户端')
      }
      const clientId = 'xd_client_' + randomBytes(16).toString('base64url')
      const clientSecret =
        authMethod === 'none' ? undefined : 'xd_csec_' + randomBytes(32).toString('base64url')
      const secretDigest = clientSecret ? hash(clientSecret) : null
      const now = Date.now()
      const grantTypes = ['authorization_code', 'refresh_token']
      const responseTypes = ['code']
      settings.db
        .prepare(
          "INSERT INTO oauth_clients(id,name,secretDigest,authMethod,redirectUris,grantTypes,responseTypes,scope,created,source) VALUES(?,?,?,?,?,?,?,?,?,'manual')",
        )
        .run(
          clientId,
          name,
          secretDigest,
          authMethod,
          JSON.stringify(redirectUris),
          JSON.stringify(grantTypes),
          JSON.stringify(responseTypes),
          DEFAULT_SCOPE,
          now,
        )
      return {
        id: clientId,
        name,
        redirectUris,
        authMethod,
        scope: DEFAULT_SCOPE,
        created: now,
        grantCount: 0,
        ...(clientSecret ? { clientSecret } : {}),
      }
    },

    deleteClient(clientId: string) {
      const cleanId = clientId.trim()
      if (!cleanId) fail(400, '无效的 OAuth 客户端 ID')
      const exists = settings.db.prepare('SELECT id FROM oauth_clients WHERE id=?').get(cleanId)
      if (!exists) fail(404, 'OAuth 客户端不存在')
      const grants = settings.db
        .prepare('SELECT id FROM oauth_grants WHERE clientId=?')
        .all(cleanId) as Array<{ id: string }>
      transaction(settings.db, () => {
        settings.db.prepare('DELETE FROM oauth_clients WHERE id=?').run(cleanId)
      })
      for (const [k, v] of pendingAuth) {
        if (v.clientId === cleanId) pendingAuth.delete(k)
      }
      for (const g of grants) {
        const gid = String(g.id)
        grantLastUsedWrite.delete(gid)
        externalHub.disconnectKey(`oauth:${gid}`)
      }
    },

    listGrants(): OauthGrantRecord[] {
      return settings.db
        .prepare(
          'SELECT id,clientId,clientName,scope,created,lastUsed FROM oauth_grants WHERE revokedAt IS NULL ORDER BY created DESC',
        )
        .all()
        .map((r) => ({
          id: String(r.id),
          clientId: String(r.clientId),
          clientName: String(r.clientName),
          scope: String(r.scope),
          created: Number(r.created),
          lastUsed: r.lastUsed === null || r.lastUsed === undefined ? null : Number(r.lastUsed),
        }))
    },

    revokeGrant(grantId: string) {
      uid.parse(grantId)
      const exists = settings.db
        .prepare('SELECT id FROM oauth_grants WHERE id=? AND revokedAt IS NULL')
        .get(grantId)
      if (!exists) fail(404, 'OAuth 授权不存在或已吊销')
      const now = Date.now()
      transaction(settings.db, () => {
        settings.db.prepare('UPDATE oauth_grants SET revokedAt=? WHERE id=?').run(now, grantId)
        settings.db.prepare('DELETE FROM oauth_tokens WHERE grantId=?').run(grantId)
      })
      grantLastUsedWrite.delete(grantId)
      externalHub.disconnectKey(`oauth:${grantId}`)
    },
  }
}
