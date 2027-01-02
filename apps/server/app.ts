import Fastify, { type FastifyRequest } from 'fastify'
import { installBrowserGateway } from './browser-gateway.js'
import { BRIDGE_SCRIPT_SOURCE } from './bridge-script.js'
import { ExternalModelHub } from './external-models.js'
import { installMcpOauth } from './mcp-oauth.js'
import { installMcpServer } from './mcp-server.js'
import { extname, join, resolve } from 'node:path'
import { createReadStream, existsSync, readFileSync, readdirSync } from 'node:fs'
import { promisify } from 'node:util'
import { brotliCompress, brotliCompressSync, constants as zlibConstants, gzip, gzipSync } from 'node:zlib'

const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)
import { z, ZodError } from 'zod'
import { Library, wordCount, type Book } from './storage.js'
import {
  HIDDEN_EXTERNAL_MODEL_ID,
  Settings,
  externalTakeoverModes,
  gatewaySchema,
  modelSchema,
  roles,
  thinkingLevels,
  type Role,
} from './settings.js'
import { Jobs, taskSchema } from './workflows.js'
import { WorkflowScheduler } from './scheduler.js'
import { AgentRegistry, type AgentTaskNotification } from './agent-registry.js'
import { BlueprintService, batchOutlinesSchema, blueprintGenerateSchema } from './blueprint.js'
import { Orchestrator, archiveReverseSyncTargetSchema } from './orchestrator.js'
import { listReconciledAnnotations, locateQuoteOffset } from './annotations.js'
import { revertAuditLog } from './asset-merger.js'
import {
  AssetOrganizer,
  applyOrganizePlan,
  organizeApplySchema,
  organizeInputSchema,
} from './organizer.js'
import {
  cleanupStaleMigrationTmp,
  conflictModes,
  exportMigrationSchema,
  exportMigrationToFile,
  importMigrationZip,
  inspectMigrationZip,
} from './migration.js'
import { destroyHttpAgents, generate, systemText } from './runtime-pi.js'
import { instructions, resolveWriterRolePrompt, storyboardCheckSystemPrompt } from './role-prompts.js'
import { chatPrompt, defaultSystemPrompt, filePrompt, withGlobalPrompt } from './system-prompt.js'
import {
  bookWriterStylePresetSchema,
  writerStyleIdSchema,
  writerStylePresetInputSchema,
} from './writer-presets.js'
import { findPythonBinary } from './organizer-sandbox.js'
import { material, sourceStamp, type ReferenceChapterResolver } from './context.js'
import {
  annotationStatuses,
  chapterStoryboardSchema,
  characterSchema,
  decisionCategories,
  decisionScopes,
  decisionStatuses,
  editorialDecisionInputSchema,
  factUpdateSchema,
  loreSchema,
  manualFactSchema,
  scenesSchema,
  styleReferenceListSchema,
} from './story.js'
import {
  atomic,
  closeDb,
  fail,
  hash,
  id,
  IpRateLimiter,
  label,
  parseTrustProxy,
  prose,
  transaction,
  uid,
} from './util.js'

const SPA_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' http: https: ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"

function isSecureCookie(req: FastifyRequest): boolean {
  if (process.env.COOKIE_SECURE === 'true') return true
  if (req.protocol === 'https') return true
  const pub = (process.env.XUANDE_PUBLIC_URL ?? '').trim().toLowerCase()
  return pub.startsWith('https://')
}

function openSseStream(
  reply: any,
  closers: Set<() => void>,
  onCleanup?: () => void,
) {
  reply.hijack()
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  })
  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    closers.delete(close)
    clearInterval(heartbeat)
    onCleanup?.()
  }
  const close = () => {
    cleanup()
    try {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end()
    } catch {
      // ignore closed socket errors
    }
  }
  const writeRaw = (chunk: string) => {
    if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
      cleanup()
      return false
    }
    try {
      reply.raw.write(chunk)
      return true
    } catch {
      close()
      return false
    }
  }
  const heartbeat = setInterval(() => {
    writeRaw(': ping\n\n')
  }, 15_000)
  heartbeat.unref?.()
  closers.add(close)
  reply.raw.on('close', cleanup)
  reply.raw.on('error', close)
  return {
    isClosed: () => closed || reply.raw.destroyed || reply.raw.writableEnded,
    writeData: (data: unknown) => writeRaw('data: ' + JSON.stringify(data) + '\n\n'),
    writeEvent: (event: string, data: unknown) =>
      writeRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    close,
  }
}

const params = (r: FastifyRequest) => r.params as Record<string, string>
const cookie = (r: Pick<FastifyRequest, 'headers'>) =>
  r.headers.cookie
    ?.split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith('xuande='))
    ?.slice(7) ?? ''
const revision = z.union([uid, z.literal('')])
const modelIdOrHidden = z.union([uid, z.literal(HIDDEN_EXTERNAL_MODEL_ID)])
const retrySchema = z.object({ modelId: modelIdOrHidden.optional() })
type RetryTarget = { role: Role; modelId?: string }

export async function buildApp(root: string, password?: string, web = resolve('dist/web')) {
  const trustProxyHops = parseTrustProxy()
  const trustProxy =
    typeof trustProxyHops === 'number'
      ? (_addr: string, hop: number) => hop < trustProxyHops
      : trustProxyHops
  const app = Fastify({ bodyLimit: 12 * 1024 * 1024, trustProxy })
  const MIGRATION_UPLOAD_LIMIT = 200 * 1024 * 1024
  app.addContentTypeParser(
    ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
    { parseAs: 'buffer', bodyLimit: MIGRATION_UPLOAD_LIMIT },
    (_req, body, done) => done(null, body),
  )
  cleanupStaleMigrationTmp(root)
  const settings = new Settings(root, password),
    externalHub = new ExternalModelHub(),
    library = new Library(join(root, 'books')),
    scheduler = new WorkflowScheduler(),
    agentRegistry = new AgentRegistry(settings, scheduler),
    jobs = new Jobs(settings, scheduler, agentRegistry),
    blueprint = new BlueprintService(settings, scheduler, agentRegistry),
    resolveReferenceChapter: ReferenceChapterResolver = (bid, chId) => {
      try {
        const targetBook = library.get(bid)
        targetBook.sync(chId)
        const ch = targetBook.chapter(chId)
        const text = ch.revision ? targetBook.revision(ch.revision) : targetBook.draft(ch).text
        if (!text.trim()) return null
        return {
          bookId: targetBook.bookId,
          bookTitle: targetBook.title,
          chapterId: ch.id,
          chapterTitle: ch.title,
          volume: ch.volume,
          source: ch.revision ? 'revision' : 'draft',
          text,
        }
      } catch {
        return null
      }
    },
    orchestrator = new Orchestrator(
      settings,
      scheduler,
      blueprint,
      agentRegistry,
      resolveReferenceChapter,
    ),
    organizer = new AssetOrganizer(settings, agentRegistry, { gatewayPool: scheduler.gatewayPool })
  const activeSseClosers = new Set<() => void>()
  settings.attachExternalHub(externalHub)
  agentRegistry.hydrateFromLibrary(library)
  library.isBusy = (bid) =>
    jobs.isBookBusy(bid) || scheduler.isBookBusy(bid) || organizer.isBookBusy(bid)
  const book = (r: FastifyRequest) => library.get(params(r).bid)
  const cid = (r: FastifyRequest) => uid.parse(params(r).cid)
  const bp = '/api/books/:bid',
    cp = bp + '/chapters/:cid'
  function retryOptions(target: RetryTarget) {
    const { gateways, models, bindings, externalTakeover } = settings.list()
    const names = new Map(gateways.map((g) => [g.id, g.name]))
    const usingExternal = settings.isRoleUsingExternalTakeover(target.role)
    const optionModels = models.map(({ id, name, model, gateway }) => ({
      id,
      name,
      model,
      gatewayName: names.get(gateway),
    }))
    if (
      externalTakeover.mode !== 'off' ||
      externalTakeover.roles.length > 0 ||
      target.modelId === HIDDEN_EXTERNAL_MODEL_ID
    ) {
      const hidden = settings.hiddenExternalModelConfig()
      optionModels.unshift({
        id: HIDDEN_EXTERNAL_MODEL_ID,
        name: hidden.name,
        model: hidden.model,
        gatewayName: '隐藏内置外部路由',
      })
    }
    return {
      role: target.role,
      originalModelId: target.modelId,
      boundModelId: usingExternal ? HIDDEN_EXTERNAL_MODEL_ID : bindings[target.role],
      models: optionModels,
    }
  }
  function retry<T>(r: FastifyRequest, target: () => RetryTarget, start: () => T) {
    const { modelId } = retrySchema.parse(r.body ?? {})
    return modelId ? settings.withRetryModel(target().role, modelId, start) : start()
  }
  function callTarget(b: Book, run: string, fallbackRole: string, callId?: number): RetryTarget {
    const row = callId
      ? b.db.prepare('SELECT role,profile FROM calls WHERE run=? AND id=?').get(run, callId)
      : b.db.prepare('SELECT role,profile FROM calls WHERE run=? ORDER BY id DESC LIMIT 1').get(run)
    return {
      role: z.enum(roles).parse(row?.role ?? fallbackRole),
      modelId: row?.profile ? JSON.parse(String(row.profile)).id : undefined,
    }
  }
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const code = err instanceof ZodError ? 400 : (err.statusCode ?? 500)
    if (code >= 500) {
      console.error(`[XuanDe 500] ${req.method} ${req.url}:`, err)
    }
    reply
      .code(code)
      .send({
        error:
          err instanceof ZodError
            ? '参数有误：' + err.issues.map((i) => i.path.join('.') + ' ' + i.message).join('，')
            : code >= 500
              ? '操作失败，请检查数据卷权限或服务配置'
              : err.message,
      })
  })
  app.addHook('onRequest', async (r, p) => {
    const path = r.routeOptions.url ?? ''
    if (!path.startsWith('/api/')) return
    p.header('Cache-Control', 'no-store')
    if (!['GET', 'HEAD', 'OPTIONS'].includes(r.method)) {
      const origin = r.headers.origin
      if (origin) {
        const parsedOrigin = URL.parse(origin)
        const pubOrigin = process.env.XUANDE_PUBLIC_URL?.trim()
          ? URL.parse(process.env.XUANDE_PUBLIC_URL.trim())
          : null
        const hostMatch =
          parsedOrigin &&
          (parsedOrigin.host === r.headers.host || (pubOrigin && parsedOrigin.host === pubOrigin.host))
        const protoOk = parsedOrigin && ['http:', 'https:'].includes(parsedOrigin.protocol)
        if (!parsedOrigin || !protoOk || !hostMatch) {
          fail(403, '请求来源不匹配')
        }
      }
      const sfs = r.headers['sec-fetch-site']
      if (typeof sfs === 'string' && sfs && sfs !== 'same-origin' && sfs !== 'none') {
        fail(403, '请求来源不匹配')
      }
    }
    if (path !== '/api/login' && !settings.authenticated(cookie(r))) fail(401, '请登录')
    if (
      path.startsWith('/api/books/:bid') &&
      !['GET', 'HEAD', 'OPTIONS'].includes(r.method) &&
      path !== '/api/books/:bid/lock' &&
      path !== '/api/books/:bid/active-chapter' &&
      !path.endsWith('/cancel')
    ) {
      if (book(r).bookMeta().locked) {
        fail(423, '该作品已锁定（只读模式），请先在书架或作品总览解锁后再进行调整')
      }
    }
  })
  app.addHook('onSend', async (r, p, payload) => {
    if (!p.getHeader('x-content-type-options')) p.header('X-Content-Type-Options', 'nosniff')
    if (!p.getHeader('x-frame-options')) p.header('X-Frame-Options', 'DENY')
    if (!p.getHeader('referrer-policy')) p.header('Referrer-Policy', 'no-referrer')
    const ct = String(p.getHeader('content-type') ?? '')
    const path = r.routeOptions.url ?? ''
    if (!path.startsWith('/oauth/') && ct.includes('text/html') && !p.getHeader('content-security-policy')) {
      p.header('Content-Security-Policy', SPA_CSP)
    }
    if (!path.startsWith('/api/')) return payload
    if (p.getHeader('content-encoding')) return payload
    if (ct.includes('text/event-stream')) return payload
    if (!ct.includes('json') && !ct.startsWith('text/')) return payload
    const buf =
      typeof payload === 'string'
        ? Buffer.from(payload, 'utf8')
        : Buffer.isBuffer(payload)
          ? payload
          : null
    if (!buf || buf.byteLength < 2048) return payload
    const ae = String(r.headers['accept-encoding'] ?? '')
    if (ae.includes('br')) {
      p.header('Content-Encoding', 'br')
      p.header('Vary', 'Accept-Encoding')
      p.removeHeader('content-length')
      return brotliCompressAsync(buf, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
      })
    }
    if (ae.includes('gzip')) {
      p.header('Content-Encoding', 'gzip')
      p.header('Vary', 'Accept-Encoding')
      p.removeHeader('content-length')
      return gzipAsync(buf, { level: 6 })
    }
    return payload
  })
  const disconnectBrowser = installBrowserGateway(app, settings, cookie)
  externalHub.installBridgeWebSocket(app, settings)
  // Guard against unmatched WebSocket upgrade paths leaking open TCP sockets
  app.server.on('upgrade', (req, socket) => {
    const pathname = URL.parse(req.url || '/', 'http://localhost')?.pathname
    if (pathname !== '/api/browser-gateway' && pathname !== '/api/mcp/bridge') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
    }
  })
  const sharedLoginLimiter = new IpRateLimiter({ windowMs: 600_000, max: 12, maxEntries: 500 })
  const mcpOauth = installMcpOauth(app, settings, externalHub, cookie, sharedLoginLimiter)
  installMcpServer(app, {
    library,
    settings,
    jobs,
    scheduler,
    orchestrator,
    blueprint,
    agentRegistry,
    externalHub,
    oauth: mcpOauth,
  })
  app.get('/health', async () => ({ ok: true }))
  app.post('/api/login', async (r, p) => {
    const limit = sharedLoginLimiter.checkAndRecord(r.ip)
    if (!limit.ok) fail(429, '尝试次数过多，请稍后重试')
    const { password } = z.object({ password: z.string().min(1).max(2048) }).parse(r.body)
    const token = settings.login(password)
    sharedLoginLimiter.reset(r.ip)
    p.header(
      'Set-Cookie',
      'xuande=' +
        token +
        '; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800' +
        (isSecureCookie(r) ? '; Secure' : ''),
    )
    return { ok: true }
  })
  app.post('/api/logout', async (r, p) => {
    settings.logout(cookie(r))
    disconnectBrowser(cookie(r))
    p.header(
      'Set-Cookie',
      'xuande=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' +
        (isSecureCookie(r) ? '; Secure' : ''),
    )
    return { ok: true }
  })
  app.get('/api/settings', async () => ({
    ...settings.list(),
    system: { prompt: settings.systemPrompt(), defaultPrompt: defaultSystemPrompt },
    writerStyles: settings.writerStyleCatalog(),
    agents: Object.fromEntries(
      roles.map((role) => [
        role,
        {
          defaultPrompt: instructions[role],
          prompt: settings.rolePrompt(role) ?? instructions[role],
          thinkingLevel: settings.roleThinking(role),
        },
      ]),
    ),
  }))
  app.get('/api/writer-styles', async () => settings.writerStyleCatalog())
  app.post('/api/settings/writer-styles', async (r) => {
    const preset = settings.saveWriterStylePreset(writerStylePresetInputSchema.parse(r.body))
    return { preset, ...settings.writerStyleCatalog() }
  })
  app.put('/api/settings/writer-styles/default', async (r) => {
    const { presetId } = z
      .object({ presetId: writerStyleIdSchema.or(z.literal('')).nullable() })
      .parse(r.body ?? {})
    settings.setDefaultWriterStylePresetId(presetId)
    return settings.writerStyleCatalog()
  })
  app.delete('/api/settings/writer-styles/:id', async (r) => {
    const presetId = writerStyleIdSchema.parse(params(r).id)
    const res = settings.deleteWriterStylePreset(presetId)
    return { ...res, ...settings.writerStyleCatalog() }
  })
  const systemPromptSchema = z.string().trim().min(1).max(20000)
  app.put('/api/settings/system', async (r) => {
    const { prompt } = z.object({ prompt: systemPromptSchema.nullable() }).parse(r.body)
    settings.setSystemPrompt(prompt)
    return { prompt: settings.systemPrompt() }
  })
  app.post('/api/settings/system/preview', async (r) => {
    const { role, prompt, bookId, mode, writerMode, writerStylePreset } = z.object({
      role: z.enum(roles),
      prompt: systemPromptSchema.optional(),
      bookId: uid.optional(),
      mode: z.enum(['task', 'chat', 'storyboard']).default('task'),
      writerMode: z.enum(['draft', 'scene', 'local', 'chapter', 'length', 'standard']).default('draft'),
      writerStylePreset: bookWriterStylePresetSchema.optional(),
    }).parse(r.body)
    if (mode === 'chat' && role !== 'chief' && role !== 'planner') fail(400, '该角色不支持作者对话')
    if (mode === 'storyboard' && role !== 'chief') fail(400, '分镜核查仅适用于主编')
    const global = prompt ?? settings.systemPrompt()
    const candidates: Role[] = role === 'organizer' ? ['organizer', 'chief', 'archivist', 'planner'] : [role]
    const binding = candidates.find(candidate => settings.hasRoleModel(candidate))
    const cfg = binding ? settings.profile(binding) : undefined
    const targetBook = bookId ? library.get(bookId) : null
    const style = targetBook && (role === 'writer' || role === 'editor') ? targetBook.style() : ''
    const custom = settings.rolePrompt(role)
    const rolePrompt = role === 'writer' && writerMode !== 'standard'
      ? resolveWriterRolePrompt(custom, writerMode) : custom
    const effectivePresetId =
      role === 'writer'
        ? writerStylePreset !== undefined
          ? writerStylePreset
          : targetBook?.bookMeta().writerStylePreset
        : undefined
    const activeWriterStyle =
      role === 'writer' ? settings.resolveWriterStylePreset(effectivePresetId) : null
    const base = mode === 'storyboard'
      ? withGlobalPrompt(storyboardCheckSystemPrompt, global)
      : systemText(role, cfg ?? { prompt: '' }, style, rolePrompt, global, activeWriterStyle)
    return {
      model: cfg?.name ?? null,
      writerStylePreset: activeWriterStyle ? { id: activeWriterStyle.id, name: activeWriterStyle.name } : null,
      systemPrompt: mode === 'chat' ? chatPrompt(base)
        : filePrompt(base, role !== 'writer', role === 'organizer' && !!findPythonBinary()),
    }
  })
  app.post('/api/settings/gateways', async (r) => ({
    id: settings.gateway(gatewaySchema.parse(r.body)),
  }))
  app.delete('/api/settings/gateways/:id', async (r) => {
    settings.deleteGateway(params(r).id)
    return { ok: true }
  })
  app.post('/api/settings/models', async (r) => ({ id: settings.model(modelSchema.parse(r.body)) }))
  app.delete('/api/settings/models/:id', async (r) => {
    settings.deleteModel(params(r).id)
    return { ok: true }
  })
  app.put('/api/settings/agents/:role', async (r) => {
    const role = z.enum(roles).parse(params(r).role)
    const body = z
      .object({
        prompt: z.string().trim().min(1).max(20000).nullable().optional(),
        thinkingLevel: z.enum(thinkingLevels).optional(),
      })
      .parse(r.body)
    if (body.prompt !== undefined) settings.setRolePrompt(role, body.prompt)
    if (body.thinkingLevel !== undefined) settings.setRoleThinking(role, body.thinkingLevel)
    return { ok: true }
  })
  app.post('/api/settings/bindings', async (r) => {
    const v = z.object({ role: z.enum(roles), model: modelIdOrHidden }).parse(r.body)
    settings.bind(v.role, v.model)
    return { ok: true }
  })
  app.post('/api/settings/models/:id/test', async (r) => {
    const cfg = settings.resolve(modelIdOrHidden.parse(params(r).id))
    try {
      const text = await generate(cfg, '仅回复 OK', 'OK', AbortSignal.timeout(30000), undefined, 32)
      return { text: text.slice(0, 200) }
    } catch (error) {
      fail(422, '模型测试失败：' + (error instanceof Error ? error.message : '网关未返回文本'))
    }
  })
  app.get('/api/mcp/status', async () => ({
    keys: settings.listMcpKeys(),
    ...externalHub.getStatusSnapshot(),
    externalTakeover: settings.externalTakeover(),
    hiddenModelId: HIDDEN_EXTERNAL_MODEL_ID,
    endpointPath: '/mcp',
    bridgePath: '/api/mcp/bridge',
    bridgeScriptPath: '/mcp/bridge.mjs',
    oauth: {
      enabled: true,
      metadataPath: '/.well-known/oauth-protected-resource',
      authorizationServerMetadataPath: '/.well-known/oauth-authorization-server',
      authorizePath: '/oauth/authorize',
      tokenPath: '/oauth/token',
      clients: mcpOauth.listClients(),
      grants: mcpOauth.listGrants(),
    },
  }))
  app.put('/api/mcp/takeover', async (r) => {
    const body = z
      .object({
        mode: z.enum(externalTakeoverModes).optional(),
        target: z
          .string()
          .trim()
          .regex(/^[a-zA-Z0-9._-]{0,64}$/, '接管目标标识仅支持字母、数字、点、下划线和短横线')
          .optional(),
        roles: z.array(z.enum(roles)).max(roles.length).optional(),
      })
      .parse(r.body ?? {})
    const externalTakeover = settings.setExternalTakeover(body)
    return {
      externalTakeover,
      modelReady: settings.hasExecutableModel(),
    }
  })
  app.post('/api/mcp/keys', async (r) => {
    const { name } = z.object({ name: label }).parse(r.body)
    return settings.createMcpKey(name)
  })
  app.delete('/api/mcp/keys/:id', async (r) => {
    const kid = uid.parse(params(r).id)
    settings.deleteMcpKey(kid)
    externalHub.disconnectKey(kid)
    return { ok: true }
  })
  app.delete('/api/mcp/oauth/grants/:id', async (r) => {
    const gid = uid.parse(params(r).id)
    mcpOauth.revokeGrant(gid)
    return { ok: true }
  })
  app.post('/api/mcp/oauth/clients', async (r) => {
    const body = z
      .object({
        name: z.string().trim().min(1).max(120),
        redirectUris: z.array(z.string().trim().min(1).max(2048)).min(1).max(10),
        authMethod: z
          .enum(['client_secret_any', 'client_secret_post', 'client_secret_basic', 'none'])
          .optional()
          .default('client_secret_any'),
      })
      .parse(r.body ?? {})
    return mcpOauth.createClient(body)
  })
  app.delete('/api/mcp/oauth/clients/:id', async (r) => {
    const cid = z.string().trim().min(1).max(160).parse(params(r).id)
    mcpOauth.deleteClient(cid)
    return { ok: true }
  })
  app.post('/api/mcp/quick-setup', async (r) => {
    const body = z
      .object({
        mode: z.enum(['mcp', 'bridge']),
        name: label.optional(),
        target: z
          .string()
          .trim()
          .regex(/^[a-zA-Z0-9._-]{1,64}$/, '标识仅支持字母、数字、点、下划线和短横线')
          .optional()
          .default('default'),
        model: label.optional(),
        bindAll: z.boolean().optional().default(false),
      })
      .parse(r.body ?? {})
    const target = body.target.toLowerCase()
    const url = body.mode === 'mcp' ? `mcp://${target}` : `bridge://${target}`
    const gwName =
      body.name ||
      (body.mode === 'mcp'
        ? `MCP 外部 Agent (${target})`
        : `本地 CLI 桥接 (${target})`)
    const modelName =
      body.mode === 'mcp'
        ? `MCP Agent · ${target}`
        : `本地桥接 · ${target}`
    const modelIdStr = body.model || (body.mode === 'mcp' ? 'default' : target === 'default' ? 'default' : target)
    const list = settings.list()
    const existingGw = list.gateways.find(
      (g: any) => g.requestFrom === body.mode && g.url === url,
    )
    const gid = existingGw?.id
      ? String(existingGw.id)
      : settings.gateway({
          name: gwName,
          url,
          protocol: 'chat',
          requestFrom: body.mode,
          maxConcurrency: body.mode === 'mcp' ? 2 : 3,
        })
    const existingModel = list.models.find((m: any) => m.gateway === gid && m.model === modelIdStr)
    const mid = existingModel?.id
      ? String(existingModel.id)
      : settings.model({
          gateway: gid,
          name: modelName,
          model: modelIdStr,
          prompt: '',
          protocol: null,
        })
    if (body.bindAll) {
      for (const role of roles) settings.bind(role, mid)
    }
    return { gatewayId: gid, modelId: mid, url, mode: body.mode }
  })
  app.get('/api/mcp/bridge-script', async (_r, p) => {
    p.header('Content-Disposition', 'attachment; filename="xuande-bridge.mjs"')
    p.type('text/javascript; charset=utf-8')
    return BRIDGE_SCRIPT_SOURCE
  })
  app.post('/api/migration/export', async (r, p) => {
    const input = exportMigrationSchema.parse(r.body ?? {})
    const { zipPath, filename, cleanup } = exportMigrationToFile(root, library, settings, input)
    const safeName = encodeURIComponent(filename)
    p.header('Content-Disposition', `attachment; filename*=UTF-8''${safeName}`)
    p.type('application/zip')
    const stream = createReadStream(zipPath)
    stream.once('close', cleanup)
    stream.once('error', cleanup)
    return stream
  })
  app.post(
    '/api/migration/inspect',
    { bodyLimit: MIGRATION_UPLOAD_LIMIT },
    async (r) => {
      if (!Buffer.isBuffer(r.body) || r.body.byteLength === 0) {
        fail(400, '请上传有效的 .zip 迁移包')
      }
      return inspectMigrationZip(library, r.body)
    },
  )
  app.post(
    '/api/migration/import',
    { bodyLimit: MIGRATION_UPLOAD_LIMIT },
    async (r) => {
      if (!Buffer.isBuffer(r.body) || r.body.byteLength === 0) {
        fail(400, '请上传有效的 .zip 迁移包')
      }
      const q = (r.query as Record<string, string | undefined>) ?? {}
      const conflict = z.enum(conflictModes).default('skip').parse(q.conflict || 'skip')
      const importAgentSettings = q.importAgentSettings === '1' || q.importAgentSettings === 'true'
      const importGateways = q.importGateways === '1' || q.importGateways === 'true'
      let bookIds: string[] | undefined
      if (q.bookIds !== undefined) {
        const rawList = q.bookIds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        bookIds = rawList.map((bid) => uid.parse(bid))
      }
      const result = importMigrationZip(root, library, settings, r.body, {
        conflict,
        bookIds,
        importAgentSettings,
        importGateways,
      })
      agentRegistry.hydrateFromLibrary(library)
      return result
    },
  )
  app.get('/api/books', async () => library.list())
  app.post('/api/books', async (r) =>
    library.create(z.object({ title: label }).parse(r.body).title),
  )
  app.get(bp, async (r) => {
    const b = book(r)
    b.sync()
    const facts = b.facts()
    const chapters = b.chapterSummaries(facts)
    const characters = b.characters()
    const lore = b.lore()
    return {
      id: b.bookId,
      title: b.title,
      meta: b.bookMeta(),
      chapters,
      volumes: b.volumes(),
      notes: b.notes(),
      characters,
      lore,
      stats: b.stats({
        chapters,
        facts,
        characterCount: characters.length,
        loreCount: lore.length,
      }),
    }
  })
  app.put(bp, async (r) => {
    const b = book(r)
    const v = z
      .object({
        title: label.optional(),
        synopsis: z.string().max(4000).optional(),
        genre: z.string().max(120).optional(),
        targetWords: z.number().int().nonnegative().max(20_000_000).optional(),
        chapterTargetWords: z
          .number()
          .int()
          .refine((n) => n === 0 || (n >= 200 && n <= 50000), '单章基准字数需为 0（不限）或 200–50000')
          .optional(),
        chapterWordTolerance: z.number().int().min(5).max(50).optional(),
        styleReferences: styleReferenceListSchema.optional(),
        writerStylePreset: bookWriterStylePresetSchema.optional(),
      })
      .parse(r.body)
    if (
      v.writerStylePreset !== undefined &&
      v.writerStylePreset !== '' &&
      v.writerStylePreset !== 'none' &&
      !settings.listWriterStylePresets().some((p) => p.id === v.writerStylePreset)
    ) {
      fail(400, '指定的执笔风格预设不存在')
    }
    if (v.title !== undefined) b.rename(v.title)
    const meta = b.saveBookMeta({
      synopsis: v.synopsis,
      genre: v.genre,
      targetWords: v.targetWords,
      chapterTargetWords: v.chapterTargetWords,
      chapterWordTolerance: v.chapterWordTolerance,
      styleReferences: v.styleReferences,
      writerStylePreset: v.writerStylePreset,
    })
    return { id: b.bookId, title: b.title, meta }
  })
  app.put(bp + '/writer-style', async (r) => {
    const b = book(r)
    const { writerStylePreset } = z
      .object({ writerStylePreset: bookWriterStylePresetSchema })
      .parse(r.body ?? {})
    if (
      writerStylePreset &&
      writerStylePreset !== 'none' &&
      !settings.listWriterStylePresets().some((p) => p.id === writerStylePreset)
    ) {
      fail(400, '指定的执笔风格预设不存在')
    }
    const meta = b.saveBookMeta({ writerStylePreset })
    return { writerStylePreset: meta.writerStylePreset, meta }
  })
  app.put(bp + '/style-references', async (r) => {
    const b = book(r)
    const { styleReferences } = z
      .object({ styleReferences: styleReferenceListSchema })
      .parse(r.body ?? {})
    const meta = b.saveBookMeta({ styleReferences })
    return { styleReferences: meta.styleReferences, meta }
  })
  app.get(bp + '/reference-chapters', async (r) => {
    const b = book(r)
    b.sync()
    const summaries = b.chapterSummaries()
    return {
      id: b.bookId,
      title: b.title,
      chapters: summaries.map((c) => ({
        id: c.id,
        title: c.title,
        volume: c.volume,
        wordCount: c.wordCount,
        source: c.revision ? 'revision' : c.wordCount > 0 ? 'draft' : 'empty',
      })),
    }
  })
  app.get(cp + '/reference-preview', async (r) => {
    const b = book(r)
    const chId = cid(r)
    b.sync(chId)
    const ch = b.chapter(chId)
    const text = ch.revision ? b.revision(ch.revision) : b.draft(ch).text
    return {
      bookId: b.bookId,
      bookTitle: b.title,
      chapterId: ch.id,
      chapterTitle: ch.title,
      volume: ch.volume,
      source: ch.revision ? 'revision' : text.trim() ? 'draft' : 'empty',
      wordCount: wordCount(text),
      text,
    }
  })
  app.put(bp + '/lock', async (r) => {
    const b = book(r)
    const { locked } = z.object({ locked: z.boolean() }).parse(r.body)
    const meta = b.saveBookMeta({ locked })
    return { id: b.bookId, title: b.title, locked: meta.locked, meta }
  })
  app.put(bp + '/active-chapter', async (r) => {
    const { chapterId } = z.object({ chapterId: uid }).parse(r.body)
    return book(r).touchChapter(chapterId)
  })
  app.delete(bp, async (r) => {
    const bid = params(r).bid
    if (library.isBusy(bid)) {
      fail(409, '该作品有正在进行的后台任务，请先取消或等待完成后再删除')
    }
    library.delete(bid)
    return { ok: true }
  })
  app.put(bp + '/volumes', async (r) => {
    const v = z.object({ name: label, summary: z.string().max(8000).default('') }).parse(r.body)
    return book(r).saveVolume(v.name, v.summary)
  })
  app.put(bp + '/volumes/rename', async (r) => {
    const v = z.object({ oldName: label, newName: label }).parse(r.body)
    return book(r).renameVolume(v.oldName, v.newName)
  })
  app.post(bp + '/volumes/delete', async (r) => {
    const v = z
      .object({
        name: label,
        mode: z.enum(['empty', 'move', 'delete_chapters']).default('empty'),
        targetVolume: label.optional(),
      })
      .parse(r.body)
    return book(r).deleteVolume(v.name, { mode: v.mode, targetVolume: v.targetVolume })
  })
  app.post(bp + '/sort', async (r) => book(r).autoSortVolumesAndChapters())
  app.post(bp + '/chapters/batch-delete', async (r) => {
    const v = z.object({ ids: z.array(uid).min(1).max(2000) }).parse(r.body)
    return book(r).deleteChapters(v.ids)
  })
  app.put(bp + '/notes', async (r) => {
    const b = book(r),
      v = z.object({ world: prose.optional(), outline: prose, characters: prose, notes: prose, style: prose }).parse(r.body)
    for (const [k, value] of Object.entries(v))
      if (value !== undefined) atomic(k === 'style' ? join(b.root, 'style.md') : join(b.root, 'planning', k + '.md'), value)
    return { ok: true }
  })
  app.post(bp + '/chapters', async (r) => {
    const v = z.object({ title: label, volume: label }).parse(r.body)
    const b = book(r)
    const ch = b.add(v.title, v.volume)
    b.touchChapter(ch.id)
    return ch
  })
  app.delete(cp, async (r) => {
    book(r).deleteChapter(cid(r))
    return { ok: true }
  })
  app.put(cp + '/volume', async (r) => {
    const { volume } = z.object({ volume: label }).parse(r.body)
    return book(r).moveChapterVolume(cid(r), volume)
  })
  app.put(bp + '/order', async (r) => {
    book(r).reorder(z.array(uid).parse(r.body))
    return { ok: true }
  })
  app.get(cp, async (r) => book(r).details(cid(r)))
  app.put(bp + '/characters/:characterId', async (r) => {
    const { version, ...fields } = characterSchema.extend({ version: z.string().max(64) }).parse(r.body)
    return book(r).saveCharacter(params(r).characterId, fields, version, { trackManual: true })
  })
  app.delete(bp + '/characters/:characterId', async (r) => {
    book(r).deleteCharacter(params(r).characterId)
    return { ok: true }
  })
  app.put(bp + '/lore/:loreId', async (r) => {
    const { version, ...fields } = loreSchema.extend({ version: z.string().max(64) }).parse(r.body)
    return book(r).saveLore(params(r).loreId, fields, version, { trackManual: true })
  })
  app.delete(bp + '/lore/:loreId', async (r) => {
    book(r).deleteLore(params(r).loreId)
    return { ok: true }
  })
  app.get(bp + '/proposals', async (r) => {
    const b = book(r)
    b.sync()
    const status = (r.query as Record<string, string>)?.status
    return b.proposals(status || undefined)
  })
  app.post(bp + '/proposals/batch', async (r) => {
    const b = book(r)
    b.sync()
    const body = z
      .object({
        action: z.enum(['accept', 'dismiss']),
        ids: z.array(uid).min(1).max(200),
      })
      .parse(r.body)
    const pendingSet = new Set(b.proposals('pending').map((p) => p.id))
    let count = 0
    for (const pid of body.ids) {
      if (!pendingSet.has(pid)) continue
      if (body.action === 'accept') b.acceptProposal(pid)
      else b.dismissProposal(pid)
      count++
    }
    return { ok: true, count }
  })
  app.post(bp + '/proposals/:pid/accept', async (r) => {
    const b = book(r)
    b.sync()
    const override =
      r.body && typeof r.body === 'object'
        ? z.record(z.string(), z.unknown()).optional().parse((r.body as any).data)
        : undefined
    return b.acceptProposal(params(r).pid, override)
  })
  app.post(bp + '/proposals/:pid/dismiss', async (r) => {
    const b = book(r)
    b.sync()
    b.dismissProposal(params(r).pid)
    return { ok: true }
  })
  app.delete(bp + '/proposals/:pid', async (r) => {
    const b = book(r)
    b.sync()
    b.deleteProposal(params(r).pid)
    return { ok: true }
  })
  app.get(bp + '/timeline', async (r) => {
    const b = book(r)
    b.sync()
    return b.timeline()
  })
  app.get(bp + '/search', async (r) => {
    const b = book(r)
    b.sync()
    const q = String((r.query as Record<string, string>)?.q ?? '')
    return b.search(q)
  })
  app.get(bp + '/export', async (r, p) => {
    const b = book(r)
    b.sync()
    const format = (r.query as Record<string, string>)?.format === 'txt' ? 'txt' : 'md'
    const content = b.exportBook(format)
    const safeName = encodeURIComponent(b.title + '.' + format)
    p.header('Content-Disposition', `attachment; filename*=UTF-8''${safeName}`)
    p.type(format === 'md' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8')
    return content
  })
  app.get(cp + '/outline', async r => {
    const b = book(r), c = b.chapter(cid(r))
    const text = b.chapterOutline(c.id)
    return { text, version: hash(text) }
  })
  app.put(cp + '/outline', async r => {
    const {text, version} = z.object({text: prose, version: z.string().length(64)}).parse(r.body)
    const b = book(r), chId = cid(r)
    b.saveOutline(chId, text, version)
    b.touchChapter(chId)
    return { version: hash(text) }
  })
  app.put(cp + '/title', async (r) => {
    const b = book(r),
      c = b.chapter(cid(r)),
      { title } = z.object({ title: label }).parse(r.body)
    b.db.prepare('UPDATE chapters SET title=? WHERE id=?').run(title, c.id)
    b.touchChapter(c.id)
    b.manifest()
    return { ok: true }
  })
  app.put(cp + '/target-words', async (r) => {
    const { targetWords } = z
      .object({ targetWords: z.number().int().min(200).max(50000).nullable() })
      .parse(r.body)
    const b = book(r), chId = cid(r)
    const saved = b.setChapterTargetWords(chId, targetWords)
    b.touchChapter(chId)
    return { targetWords: saved }
  })
  app.put(cp + '/scenes', async (r) => {
    const b = book(r),
      c = b.chapter(cid(r)),
      s = scenesSchema.parse(r.body)
    if (new Set(s.map((x) => x.id)).size !== s.length) fail(400, '场景 ID 重复')
    b.db.prepare('UPDATE chapters SET scenes=? WHERE id=?').run(JSON.stringify(s), c.id)
    b.touchChapter(c.id)
    return s
  })
  app.put(cp + '/draft', async (r) => {
    const v = z.object({ text: prose, base: revision, version: revision }).parse(r.body)
    const b = book(r), chId = cid(r)
    const saved = b.saveDraft(chId, v.text, v.base, v.version)
    b.touchChapter(chId)
    return saved
  })
  app.post(cp + '/finalize', async (r) => {
    const v = z.object({ text: prose, base: revision, version: revision }).parse(r.body),
      b = book(r),
      c = b.chapter(cid(r))
    if (b.draft(c).version !== v.version && !(c.revision && b.revision(c.revision) === v.text))
      fail(409, '工作稿已更新，请先比较')
    const prevRevision = c.revision
    const rev = b.finalize(c.id, v.text, v.base)
    b.touchChapter(c.id)
    const changed = rev !== prevRevision
    const isRevision = Boolean(prevRevision) && changed
    const downstreamStale = isRevision
      ? b.chapters().filter((x) => x.position > c.position && x.revision && x.archive === 'stale').length
      : 0
    const auto =
      settings.hasRoleModel('archivist') &&
      !b.earlier(c.id).some((x) => x.archive !== 'ready') &&
      b.chapter(c.id).archive !== 'ready'
    return {
      revision: rev,
      isRevision,
      changed,
      downstreamStale,
      run: auto ? jobs.start(b, c.id, taskSchema.parse({ kind: 'archive' })) : null,
    }
  })
  app.get(cp + '/history/:rid', async (r) => {
    const b = book(r),
      rid = uid.parse(params(r).rid)
    if (!b.db.prepare('SELECT id FROM revisions WHERE chapter=? AND id=?').get(cid(r), rid))
      fail(404, '版本不存在')
    return { text: b.revision(rid) }
  })
  app.post(bp + '/organize-assets/plan', async (r) => {
    const b = book(r)
    const input = organizeInputSchema.parse(r.body)
    return organizer.start(b, input)
  })
  app.get(bp + '/organize-assets/:oid', async (r) => {
    const b = book(r)
    return organizer.get(b.bookId, uid.parse(params(r).oid))
  })
  app.get(bp + '/organize-assets/:oid/stream', async (r, p) => {
    const b = book(r)
    const oid = uid.parse(params(r).oid)
    organizer.get(b.bookId, oid)
    const sse = openSseStream(p, activeSseClosers, () => organizer.events.off(oid, send))
    const send = () => {
      if (sse.isClosed()) return
      try {
        const state = organizer.get(b.bookId, oid)
        sse.writeData(state)
        if (state.status !== 'running') sse.close()
      } catch {
        sse.close()
      }
    }
    organizer.events.on(oid, send)
    send()
  })
  app.delete(bp + '/organize-assets/:oid', async (r) => {
    const b = book(r)
    const oid = uid.parse(params(r).oid)
    const released = organizer.releaseJob(b.bookId, oid)
    return { ok: true, released }
  })
  app.post(bp + '/organize-assets/apply', async (r) => {
    const b = book(r)
    const { plan, noteMode, files, jobId } = organizeApplySchema.parse(r.body)
    const result = applyOrganizePlan(b, plan, noteMode, files)
    if (jobId) organizer.releaseJob(b.bookId, jobId)
    return result
  })
  app.post(bp + '/import', async (r) => {
    const v = z
        .object({
          volume: label,
          request: uid.default(id),
          items: z
            .array(z.object({ title: label, text: prose.refine((s) => !!s.trim()) }))
            .min(1)
            .max(200),
        })
        .parse(r.body),
      b = book(r)
    const ids = b.import(v.volume, v.items, v.request)
    return { ids }
  })
  app.get(cp + '/context/:scene', async (r) => {
    const b = book(r),
      ch = b.details(cid(r)),
      i = ch.scenes.findIndex((s) => s.id === params(r).scene)
    if (i < 0) fail(404, '场景不存在')
    const cfg = settings.hasRoleModel('writer') ? settings.profile('writer') : { prompt: '' }
    return {
      materials: material(b, ch.id, ch.scenes[i], b.sceneDays(ch.id, ch.scenes)[i], [], '', ch.scenes.length),
      instructions: systemText(
        'writer',
        cfg,
        b.style(),
        settings.rolePrompt('writer'),
        settings.systemPrompt(),
        settings.resolveWriterStylePreset(b.bookMeta().writerStylePreset),
      ),
      dependencies: b
        .earlier(ch.id)
        .filter((c) => c.archive !== 'ready')
        .map((c) => c.title),
    }
  })
  app.get(bp + '/archive-range', async (r) => {
    const b = book(r)
    b.sync()
    return jobs.activeArchiveBatch(b)
  })
  app.post(bp + '/archive-range', async (r) => {
    const { first, last } = z.object({ first: uid, last: uid }).parse(r.body),
      b = book(r)
    b.sync()
    const start = b.chapter(first),
      end = b.chapter(last)
    if (start.position > end.position) fail(400, '起始章须位于结束章之前')
    if (b.earlier(first).some((c) => c.archive !== 'ready')) fail(409, '请从第一处待归档的章节开始')
    const chapters = b
      .chapters()
      .filter(
        (c) =>
          c.position >= start.position &&
          c.position <= end.position &&
          c.revision &&
          c.archive !== 'ready',
      )
    const ids = chapters.map((c) => jobs.start(b, c.id, taskSchema.parse({ kind: 'archive' }), true))
    if (ids.length > 1) {
      agentRegistry.registerJobBatch(id(), ids, b, 'archive')
    }
    if (ids.length) {
      const existing = jobs.activeArchiveBatch(b)
      const existingHasActive = existing.jobs.some((j) => ['queued', 'running'].includes(j.status))
      const chapterPos = new Map(b.chapters().map((c) => [c.id, c.position]))
      const preservedDoneIds = existingHasActive
        ? existing.jobs
            .filter((j) => {
              const pos = chapterPos.get(j.chapter)
              return (
                j.status === 'done' &&
                pos !== undefined &&
                pos >= start.position &&
                pos <= end.position &&
                !ids.includes(j.id)
              )
            })
            .map((j) => j.id)
        : []
      const batchIds = [...preservedDoneIds, ...ids]
      b.saveArchiveBatch({ ids: batchIds, first, last, created: Date.now() })
      return { ids: batchIds }
    }
    return { ids }
  })
  app.get(bp + '/facts', async (r) => {
    const b = book(r)
    b.sync()
    return b.facts()
  })
  app.post(bp + '/facts', async (r) => {
    const b = book(r)
    b.sync()
    return b.addManualFact(manualFactSchema.parse(r.body))
  })
  app.post(bp + '/facts/batch', async (r) => {
    const b = book(r)
    b.sync()
    const body = z
      .object({
        status: z.enum(['accepted', 'rejected']),
        ids: z.array(z.string().trim().min(1).max(128)).min(1).max(500),
      })
      .parse(r.body)
    const count = b.batchUpdateFactsStatus(body.ids, body.status)
    return { ok: true, count }
  })
  app.put(bp + '/facts/:fid', async (r) => {
    const b = book(r)
    b.sync()
    const patch = factUpdateSchema.parse(r.body)
    return b.updateFact(params(r).fid, patch)
  })
  app.delete(bp + '/facts/:fid', async (r) => {
    const b = book(r)
    b.sync()
    b.deleteFact(params(r).fid)
    return { ok: true }
  })
  app.get(cp + '/dependencies', async (r) => {
    const b = book(r),
      c = b.chapter(cid(r))
    return b.db
      .prepare(
        'SELECT d.chapter,d.source,d.excerpt,f.chapter AS factChapter,f.data AS factData FROM dependencies d LEFT JOIN facts f ON f.id=d.source WHERE d.chapter=?',
      )
      .all(c.id)
      .map((row) => ({
        chapter: row.chapter,
        source: row.source,
        excerpt: row.excerpt,
        sourceFact:
          row.factChapter !== null && row.factChapter !== undefined
            ? { chapter: row.factChapter, data: row.factData }
            : undefined,
      }))
  })
  app.get(cp + '/timeline', async (r) => {
    const b = book(r),
      c = b.chapter(cid(r))
    return b.db
      .prepare('SELECT id,pov,time,day,start,end FROM scene_spans WHERE revision=? ORDER BY start')
      .all(c.revision)
  })
  app.put(cp + '/timeline/:scene', async (r) => {
    const b = book(r)
    b.sync()
    const c = b.chapter(cid(r)),
      input = z.object({ revision: uid, time: label }).parse(r.body)
    if (c.archive !== 'ready' || input.revision !== c.revision)
      fail(409, '请先重建当前定稿版本的记录')
    const rows = b.db
      .prepare('SELECT id,time FROM scene_spans WHERE revision=? ORDER BY start')
      .all(c.revision)
    const current = rows.find((s) => s.id === params(r).scene)
    if (!current) fail(404, '场景不存在')
    current.time = input.time
    const days = b.sceneDays(
      c.id,
      rows.map((s) => ({ time: String(s.time) })),
    )
    if (days[rows.indexOf(current)] === null)
      fail(400, '请填写明确日期，或使用当天、次日、一个月后等相对时间')
    transaction(b.db, () => {
      b.db
        .prepare('INSERT OR REPLACE INTO time_overrides VALUES(?,?,?)')
        .run(c.revision, current.id, input.time)
      rows.forEach((s, i) => {
        b.db
          .prepare('UPDATE scene_spans SET time=?,day=? WHERE revision=? AND id=?')
          .run(s.time, days[i], c.revision, s.id)
        b.db
          .prepare("UPDATE facts SET day=? WHERE revision=? AND json_extract(data,'$.scene')=?")
          .run(days[i], c.revision, s.id)
      })
      b.db.prepare('UPDATE chapters SET endDay=? WHERE id=?').run(days.at(-1) ?? null, c.id)
      b.invalidate(c.position + 1)
    })
    return { ok: true }
  })
  app.get(cp + '/jobs', async (r) => jobs.list(book(r), cid(r)))
  app.get(cp + '/discussions', async (r) => jobs.discussions(book(r), cid(r)))
  app.get(cp + '/assistant', async (r) => {
    const b = book(r)
    const id = cid(r)
    const runs = jobs.list(b, id)
    const discussions = jobs.discussions(b, id)
    const latest = runs.length ? jobs.get(b, String(runs[0].id), true) : null
    return { runs, discussions, latest }
  })
  app.post(cp + '/jobs', async (r) => {
    const b = book(r), chId = cid(r)
    const runId = jobs.start(b, chId, taskSchema.parse(r.body))
    b.touchChapter(chId)
    return { id: runId }
  })
  app.get(bp + '/jobs', async (r) => {
    const raw = String((r.query as Record<string, string>)?.ids ?? '')
    const ids = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    return jobs.listByIds(book(r), ids)
  })
  app.get(bp + '/jobs/:rid', async (r) =>
    jobs.get(book(r), params(r).rid, (r.query as Record<string, string>)?.compact === '1'),
  )
  app.post(bp + '/jobs/:rid/cancel', async (r) => {
    jobs.get(book(r), params(r).rid)
    jobs.cancel(params(r).rid)
    return { ok: true }
  })
  function retryJob(b: Book, rid: string) {
    const run = jobs.get(b, rid)
    if (['queued', 'running'].includes(String(run.status))) fail(409, '任务正在运行')
    if (run.kind === 'archive') {
      b.sync(String(run.chapter))
      if (run.input.revision !== b.chapter(String(run.chapter)).revision) fail(409, '已有新版，本次归档已跳过')
    }
    const nextId = jobs.start(b, String(run.chapter), taskSchema.parse(run.input))
    if (run.kind === 'archive') b.replaceArchiveBatchJob(rid, nextId)
    return nextId
  }
  function jobTarget(r: FastifyRequest) {
    const b = book(r)
    const rid = uid.parse(params(r).rid)
    const job = b.db.prepare('SELECT kind FROM runs WHERE id=?').get(rid)
    if (!job) fail(404, '任务不存在')
    return callTarget(b, rid, job.kind === 'archive' ? 'archivist' : 'chief')
  }
  app.get(bp + '/jobs/:rid/retry-options', async (r) => retryOptions(jobTarget(r)))
  app.post(bp + '/jobs/:rid/retry', async (r) => {
    const id = retry(r, () => jobTarget(r), () => retryJob(book(r), params(r).rid))
    return { id }
  })
  app.post(cp + '/accept/:rid', async (r) => {
    const b = book(r),
      c = b.chapter(cid(r)),
      run = jobs.get(b, params(r).rid)
    if (
      run.chapter !== c.id ||
      run.status !== 'done' ||
      !['rewrite', 'write', 'revise', 'adjust_length'].includes(
        String(run.result?.delegatedKind ?? run.kind),
      )
    )
      fail(400, '候选稿无效')
    const v = z
      .object({
        version: revision,
        base: revision,
        start: z.number().int().nonnegative().optional(),
      })
      .parse(r.body)
    const draft = b.draft(c),
      res = run.result
    if (
      draft.text !== res.baseText ||
      run.input.revision !== c.revision ||
      (res.plan && c.scenes !== res.plan) ||
      (res.sourceStamp && sourceStamp(b, c.id) !== res.sourceStamp)
    )
      fail(409, '生成依据或工作稿已变化，请手动合并')
    let text = res.text
    if (run.kind === 'rewrite') {
      const start = res.start ?? v.start ?? draft.text.indexOf(res.selection)
      if (start < 0 || draft.text.slice(start, start + res.selection.length) !== res.selection)
        fail(409, '原选区已变化')
      text = draft.text.slice(0, start) + text + draft.text.slice(start + res.selection.length)
    }
    const saved = b.saveDraft(c.id, text, v.base, v.version)
    b.touchChapter(c.id)
    if(res.generatedScenes) b.db.prepare('UPDATE chapters SET scenes=? WHERE id=?').run(JSON.stringify(res.generatedScenes),c.id)
    for (const d of res.used ?? [])
      b.db
        .prepare('INSERT OR IGNORE INTO dependencies VALUES(?,?,?)')
        .run(c.id, d.source, d.excerpt)
    return saved
  })
  app.get(bp + '/jobs/:rid/events', async (r, p) => {
    const b = book(r),
      bid = b.bookId,
      rid = uid.parse(params(r).rid)
    jobs.get(b, rid)
    const unpin = library.pinBook(bid)
    let offset = 0
    const sse = openSseStream(p, activeSseClosers, () => {
      jobs.events.off(rid, send)
      unpin()
    })
    const send = () => {
      if (sse.isClosed()) return
      try {
        const live = jobs.liveState(rid)
        if (live) {
          const delta = live.output.slice(offset)
          offset = live.output.length
          sse.writeData({
            status: live.status,
            stage: live.stage,
            error: live.error,
            delta,
            length: offset,
            activity: live.activity,
          })
          if (!['queued', 'running'].includes(live.status)) sse.close()
          return
        }
        const row = b.db
          .prepare(
            'SELECT status,stage,error,substr(output,?+1) delta,length(output) length FROM runs WHERE id=?',
          )
          .get(offset, rid) as Record<string, unknown> | undefined
        if (!row) {
          sse.close()
          return
        }
        offset = Number(row.length ?? offset)
        sse.writeData(row)
        if (!['queued', 'running'].includes(String(row.status))) sse.close()
      } catch {
        sse.close()
      }
    }
    jobs.events.on(rid, send)
    send()
  })
  // ==================== XuanDe V2.0 API Routes ====================

  // 1. Blueprint (Stage 1: Master outline -> Volumes/Chapters + Batched Relay Outlines)
  app.post(bp + '/blueprint/generate', async (r) => {
    const b = book(r)
    const input = blueprintGenerateSchema.parse(r.body)
    const { graphId } = blueprint.startBlueprint(b, input)
    return { graphId }
  })
  app.post(bp + '/blueprint/outlines', async (r) => {
    const b = book(r)
    const input = batchOutlinesSchema.parse(r.body)
    const { graphId } = blueprint.startBatchOutlines(b, input)
    return { graphId }
  })

  // 2. Storyboard (Stage 2: Author Director Layer decoupled from machine SceneSpec)
  app.get(cp + '/storyboard', async (r) => book(r).storyboard(cid(r)))
  app.put(cp + '/storyboard', async (r) => {
    const input = chapterStoryboardSchema.partial().parse(r.body)
    const b = book(r), chId = cid(r)
    const saved = b.saveStoryboard(chId, input)
    b.touchChapter(chId)
    return saved
  })
  // 2b. Closed-loop Reverse Feedback: Archived Result -> Re-summarize Outline / Split Storyboards (Planner)
  app.post(cp + '/archive/reverse-sync', async (r) => {
    const body = z
      .object({
        target: archiveReverseSyncTargetSchema.default('outline'),
      })
      .parse(r.body ?? {})
    const b = book(r), chId = cid(r)
    const { graphId } = orchestrator.startArchiveReverseSync(b, chId, body.target)
    b.touchChapter(chId)
    return { graphId, target: body.target }
  })

  // 3. Single-chapter drafting, with optional full review and repair.
  app.post(cp + '/draft/generate', async (r) => {
    const b = book(r), chId = cid(r)
    const body = z
      .object({
        mode: z.enum(['quick', 'full']).optional(),
        instruction: z.string().max(12000).optional(),
        reuseExistingScenes: z.boolean().optional(),
        applyToDraft: z.boolean().optional(),
        styleReferences: styleReferenceListSchema.optional(),
      })
      .parse(r.body ?? {})
    const { graphId } = orchestrator.startDraftPipeline(b, chId, body)
    b.touchChapter(chId)
    return { graphId }
  })

  // 4. Unified Annotations & AI Re-Review (Stage 4)
  app.get(cp + '/annotations', async (r) => {
    const b = book(r)
    const chId = cid(r)
    b.sync(chId)
    return listReconciledAnnotations(b, chId)
  })
  app.post(cp + '/annotations', async (r) => {
    const b = book(r)
    const chId = cid(r)
    b.sync(chId)
    const ch = b.chapter(chId)
    const text = b.draft(ch).text
    const body = z
      .object({
        quote: z.string().max(4000).default(''),
        startOffset: z.number().int().optional(),
        endOffset: z.number().int().optional(),
        issue: z.string().trim().min(1).max(4000),
        suggestion: z.string().max(4000).optional().default(''),
        severity: z.enum(['critical', 'major', 'minor']).optional().default('major'),
        type: z.string().max(120).optional().default('作者批注'),
      })
      .parse(r.body)
    let startOffset = body.startOffset ?? -1
    let endOffset = body.endOffset ?? -1
    let quote = body.quote
    if (quote && (startOffset < 0 || endOffset <= startOffset || text.slice(startOffset, endOffset) !== quote)) {
      const loc = locateQuoteOffset(text, quote, startOffset)
      if (loc) {
        startOffset = loc.startOffset
        endOffset = loc.endOffset
        quote = loc.matchedQuote
      }
    }
    const created = b.addAnnotation({
      chapter: chId,
      draftHash: hash(text),
      source: 'author',
      quote,
      startOffset,
      endOffset,
      severity: body.severity,
      type: body.type,
      issue: body.issue,
      suggestion: body.suggestion,
      status: 'open',
    })
    b.touchChapter(chId)
    return created
  })
  app.patch(cp + '/annotations/:aid', async (r) => {
    const b = book(r)
    const chId = cid(r)
    const existing = b.getAnnotation(params(r).aid)
    if (existing.chapter !== chId) fail(404, '批注不存在')
    const body = z
      .object({
        status: z.enum(annotationStatuses).optional(),
        authorNote: z.string().max(4000).optional(),
        issue: z.string().trim().min(1).max(4000).optional(),
        suggestion: z.string().max(4000).optional(),
        quote: z.string().max(1000).optional(),
      })
      .parse(r.body)
    const patch: Parameters<typeof b.updateAnnotation>[1] = { ...body }
    if (body.quote !== undefined) {
      const ch = b.chapter(chId)
      const text = b.draft(ch).text
      const cleanQuote = body.quote.trim()
      patch.quote = cleanQuote
      patch.draftHash = hash(text)
      if (!cleanQuote) {
        patch.startOffset = -1
        patch.endOffset = -1
      } else {
        const loc = locateQuoteOffset(text, cleanQuote, existing.startOffset)
        if (loc) {
          patch.quote = loc.matchedQuote
          patch.startOffset = loc.startOffset
          patch.endOffset = loc.endOffset
        } else {
          patch.startOffset = -1
          patch.endOffset = -1
        }
      }
    }
    const updated = b.updateAnnotation(params(r).aid, patch)
    // Optional: when dismissing an AI annotation with a reason, record chapter-level editorial decision
    if (body.status === 'dismissed' && body.authorNote?.trim() && updated.source !== 'author') {
      b.upsertDecision({
        scope: 'chapter',
        scopeId: chId,
        category: 'constraint',
        content: `作者驳回审稿批注「${updated.quote.slice(0, 30)}」：${body.authorNote.trim()}`,
      })
    }
    return updated
  })
  app.post(cp + '/annotations/batch', async (r) => {
    const b = book(r)
    const body = z
      .object({
        ids: z.array(uid).min(1).max(200),
        status: z.enum(['open', 'accepted', 'dismissed']),
      })
      .parse(r.body)
    const updated = b.batchUpdateAnnotationsStatus(cid(r), body.ids, body.status)
    return { ok: true, updated }
  })
  app.delete(cp + '/annotations/:aid', async (r) => {
    const b = book(r)
    const chId = cid(r)
    const aid = params(r).aid
    const existing = b.getAnnotation(aid)
    if (existing.chapter !== chId) fail(404, '批注不属于当前章节')
    b.deleteAnnotation(aid)
    return { ok: true }
  })
  app.post(cp + '/annotations/review', async (r) => {
    const b = book(r), chId = cid(r)
    const { graphId } = orchestrator.startReviewAnnotations(b, chId)
    b.touchChapter(chId)
    return { graphId }
  })

  // 5. Confirmed Revision (Stage 4: Plan, Execute Local Parallel / Chapter, Apply Diff)
  app.post(cp + '/revise/plan', async (r) => {
    const body = z
      .object({
        annotationIds: z.array(uid).max(200).optional(),
        instruction: z.string().max(4000).optional(),
      })
      .parse(r.body ?? {})
    return orchestrator.planRevision(book(r), cid(r), body.annotationIds, body.instruction)
  })
  app.post(cp + '/revise/execute', async (r) => {
    const body = z
      .object({
        mode: z.enum(['local', 'chapter', 'auto_plan']).default('auto_plan'),
        annotationIds: z.array(uid).max(200).optional(),
        instruction: z.string().max(12000).optional(),
        styleReferences: styleReferenceListSchema.optional(),
      })
      .parse(r.body ?? {})
    const b = book(r), chId = cid(r)
    const { graphId } = orchestrator.startRevision(b, chId, body)
    b.touchChapter(chId)
    return { graphId }
  })
  app.post(cp + '/length-adjust', async (r) => {
    const body = z
      .object({
        mode: z.enum(['auto', 'expand', 'condense']).default('auto'),
        instruction: z.string().max(4000).optional(),
        styleReferences: styleReferenceListSchema.optional(),
      })
      .parse(r.body ?? {})
    const b = book(r), chId = cid(r)
    const { graphId } = orchestrator.startLengthAdjust(b, chId, body)
    b.touchChapter(chId)
    return { graphId }
  })
  app.post(cp + '/revise/apply', async (r) => {
    const body = z
      .object({
        text: prose,
        base: revision,
        version: revision,
        appliedAnnotationIds: z.array(uid).max(200).optional(),
        graphId: uid.optional(),
        mode: z.enum(['local', 'chapter']).optional(),
      })
      .parse(r.body)
    const b = book(r), chId = cid(r)
    const result = orchestrator.applyRevision(b, chId, body)
    b.touchChapter(chId)
    return result
  })
  app.post(cp + '/revise/discard', async (r) => {
    const body = z
      .object({
        graphId: uid,
      })
      .parse(r.body)
    return orchestrator.discardRevision(book(r), cid(r), body.graphId)
  })

  // 6. Chapter Complete & Approval-Free Silent Asset Archive + Audit Log (Stage 5)
  app.post(cp + '/complete', async (r) => {
    const body = z
      .object({
        text: prose,
        base: revision,
        version: revision,
      })
      .parse(r.body)
    const b = book(r), chId = cid(r)
    const res = orchestrator.completeChapter(b, chId, body)
    b.touchChapter(chId)
    return { revision: res.revision, graphId: res.graphId }
  })
  app.get(bp + '/assets/audit', async (r) => {
    const b = book(r)
    const chapter = (r.query as Record<string, string>)?.chapter
    return b.auditLogs(chapter || undefined)
  })
  app.post(bp + '/assets/audit/:logId/revert', async (r) => {
    return revertAuditLog(book(r), params(r).logId)
  })

  // 7. Chief Multi-Turn Chat & Editorial Decisions Ledger
  app.get(bp + '/chief/messages', async (r) => {
    const q = r.query as Record<string, string>
    const scope = q?.scope === 'chapter' ? 'chapter' : 'book'
    const scopeId = scope === 'chapter' ? (q?.scopeId ?? '') : ''
    return book(r).chiefMessages(scope, scopeId)
  })
  app.post(bp + '/chief/chat', async (r, p) => {
    const b = book(r)
    const body = z
      .object({
        scope: z.enum(['book', 'chapter']).default('book'),
        scopeId: z.string().max(120).optional().default(''),
        message: z.string().trim().min(1).max(12000),
        stream: z.boolean().optional(),
      })
      .parse(r.body)
    if (body.scope === 'chapter' && uid.safeParse(body.scopeId).success) {
      try {
        b.touchChapter(body.scopeId)
      } catch {
        // ignore if chapter id does not exist
      }
    }

    const wantsStream =
      body.stream === true || String(r.headers.accept ?? '').includes('text/event-stream')
    if (!wantsStream) {
      return orchestrator.chatWithChief(b, body, AbortSignal.timeout(180_000))
    }

    const unpin = library.pinBook(b.bookId)
    const controller = new AbortController()
    const sse = openSseStream(p, activeSseClosers, () => {
      controller.abort()
      unpin()
    })
    const writeEvent = (evt: Record<string, unknown>) => sse.writeData(evt)
    try {
      const result = await orchestrator.chatWithChief(b, body, controller.signal, {
        onDelta: (delta) => writeEvent({ type: 'delta', delta }),
        onTool: (tool) => writeEvent({ type: 'tool', tool }),
        onAction: (action) => writeEvent({ type: 'action', action }),
      })
      writeEvent({ type: 'done', ...result })
    } catch (err) {
      writeEvent({ type: 'error', error: err instanceof Error ? err.message : '主编回复失败' })
    } finally {
      sse.close()
    }
  })

  app.get(bp + '/decisions', async (r) => {
    const q = r.query as Record<string, string>
    return book(r).decisions({
      scope: q?.scope as any,
      scopeId: q?.scopeId,
      status: q?.status as any,
    })
  })
  app.post(bp + '/decisions', async (r) => {
    const input = editorialDecisionInputSchema.parse(r.body)
    return book(r).upsertDecision(input)
  })
  app.patch(bp + '/decisions/:did', async (r) => {
    const patch = z
      .object({
        scope: z.enum(decisionScopes).optional(),
        scopeId: z.string().max(120).optional(),
        category: z.enum(decisionCategories).optional(),
        content: z.string().trim().min(1).max(2000).optional(),
        status: z.enum(decisionStatuses).optional(),
      })
      .parse(r.body)
    return book(r).updateDecision(params(r).did, patch)
  })
  app.delete(bp + '/decisions/:did', async (r) => {
    book(r).deleteDecision(params(r).did)
    return { ok: true }
  })

  // 8. DAG Workflow Graphs & Real-time SSE Stream
  app.get(bp + '/workflows', async (r) => {
    const q = r.query as Record<string, string>
    const chapter = q?.chapter
    const compact = q?.compact === '1'
    return scheduler.listGraphs(book(r), chapter || undefined, 30, compact)
  })
  app.get(bp + '/workflows/:graphId', async (r) =>
    scheduler.getGraph(book(r), params(r).graphId, (r.query as Record<string, string>)?.compact === '1'),
  )
  app.post(bp + '/workflows/:graphId/cancel', async (r) => {
    scheduler.getGraph(book(r), params(r).graphId)
    return { ok: true, cancelled: scheduler.cancelGraph(params(r).graphId) }
  })
  function workflowTarget(r: FastifyRequest) {
    const b = book(r)
    const g = scheduler.getGraph(b, params(r).graphId, true)
    const node = g.nodes.find((n) => n.nodeKey === g.summary.failedNodeKey)
      ?? g.nodes.find((n) => n.status === 'failed' && !n.result.abortedBySiblingFailure)
    if (node && !node.callIds.length) return { role: z.enum(roles).parse(node.role) }
    return callTarget(b, g.id, node?.role ?? g.nodes[0]?.role ?? 'chief', node?.callIds.at(-1))
  }
  app.get(bp + '/workflows/:graphId/retry-options', async (r) => retryOptions(workflowTarget(r)))
  app.post(bp + '/workflows/:graphId/retry', async (r) => {
    const { graphId } = retry(r, () => workflowTarget(r), () =>
      orchestrator.retryWorkflow(book(r), params(r).graphId),
    )
    return { graphId }
  })

  // 9. Chief Command Center Debug Diagnostics
  app.get(bp + '/debug', async (r) => {
    const b = book(r)
    const q = r.query as Record<string, string>
    const chapterFilter = q?.chapter ? uid.parse(q.chapter) : undefined
    const limit = Math.max(5, Math.min(80, Number.parseInt(q?.limit || '30', 10) || 30))
    const chapterTitles = new Map(b.chapters().map((c) => [c.id, c.title]))

    const workflows = scheduler.listGraphs(b, chapterFilter, limit, true).map((g) => ({
      ...g,
      chapterTitle: g.chapter ? (chapterTitles.get(g.chapter) ?? '') : '',
    }))

    const rawCalls = b.db
      .prepare(
        `SELECT id, run, role, profile, length(instructions) AS instructionsLen, length(material) AS materialLen, tools
         FROM calls
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(limit * 2)

    const calls = rawCalls
      .map((row) => {
        let profile: Record<string, unknown> = {}
        let tools: unknown[] = []
        try {
          profile = JSON.parse(String(row.profile || '{}'))
        } catch {}
        try {
          tools = JSON.parse(String(row.tools || '[]'))
        } catch {}
        const cid = typeof profile.chapterId === 'string' ? profile.chapterId : ''
        return {
          id: Number(row.id),
          run: String(row.run),
          role: String(row.role),
          chapterId: cid,
          chapterTitle: cid ? (chapterTitles.get(cid) ?? '') : '',
          profile,
          instructionsLen: Number(row.instructionsLen ?? 0),
          materialLen: Number(row.materialLen ?? 0),
          tools,
        }
      })
      .filter((c) => {
        if (!chapterFilter) return true
        if (c.chapterId === chapterFilter) return true
        return workflows.some((w) => w.id === c.run)
      })
      .slice(0, limit)

    const recentRuns = (
      chapterFilter
        ? b.db
            .prepare(
              'SELECT id, chapter, kind, status, stage, error, created FROM runs WHERE chapter=? ORDER BY rowid DESC LIMIT 20',
            )
            .all(chapterFilter)
        : b.db
            .prepare(
              'SELECT id, chapter, kind, status, stage, error, created FROM runs ORDER BY rowid DESC LIMIT 20',
            )
            .all()
    ).map((row) => ({
      id: String(row.id),
      chapter: String(row.chapter),
      chapterTitle: chapterTitles.get(String(row.chapter)) ?? '',
      kind: String(row.kind),
      status: String(row.status),
      stage: String(row.stage),
      error: String(row.error),
      created: Number(row.created),
    }))

    const cfg = settings.list()
    const gatewaysById = new Map(cfg.gateways.map((g) => [g.id, g]))
    const modelsById = new Map(cfg.models.map((m) => [m.id, m]))
    const bindings = roles.map((role) => {
      if (settings.isRoleUsingExternalTakeover(role)) {
        const ext = settings.profile(role)
        return {
          role,
          bound: true,
          modelName: ext.name,
          modelId: ext.model,
          gatewayName: '隐藏内置外部路由',
          gatewayUrl: ext.url,
          protocol: ext.protocol,
          timeoutSec: ext.timeoutSec ?? null,
          maxTokens: ext.maxTokens ?? null,
          thinkingLevel: settings.roleThinking(role),
        }
      }
      const mid = cfg.bindings[role]
      const m = mid ? modelsById.get(mid) : undefined
      const gw = m ? gatewaysById.get(m.gateway) : undefined
      return {
        role,
        bound: Boolean(m && gw),
        modelName: m?.name ?? '',
        modelId: m?.model ?? '',
        gatewayName: gw?.name ?? '',
        gatewayUrl: gw?.url ?? '',
        protocol: m?.protocol ?? gw?.protocol ?? '',
        timeoutSec: m?.timeoutSec ?? null,
        maxTokens: m?.maxTokens ?? null,
        thinkingLevel: settings.roleThinking(role),
      }
    })

    return {
      serverTime: Date.now(),
      workflows,
      calls,
      runs: recentRuns,
      bindings,
    }
  })

  app.get(bp + '/debug/calls/:callId', async (r) => {
    const b = book(r)
    const callId = Number.parseInt(params(r).callId, 10)
    if (!Number.isFinite(callId) || callId <= 0) fail(400, '无效的调用 ID')
    const row = b.db
      .prepare('SELECT id, run, role, profile, instructions, material, tools FROM calls WHERE id=?')
      .get(callId)
    if (!row) fail(404, '调用记录不存在')
    return {
      id: Number(row.id),
      run: String(row.run),
      role: String(row.role),
      profile: JSON.parse(String(row.profile || '{}')),
      instructions: String(row.instructions || ''),
      material: String(row.material || ''),
      tools: JSON.parse(String(row.tools || '[]')),
    }
  })
  app.get(bp + '/workflows/:graphId/stream', async (r, p) => {
    const b = book(r)
    const graphId = uid.parse(params(r).graphId)
    scheduler.getGraph(b, graphId)
    const eventKey = 'graph:' + graphId
    const unpin = library.pinBook(b.bookId)
    const sse = openSseStream(p, activeSseClosers, () => {
      scheduler.events.off(eventKey, send)
      unpin()
    })
    const send = () => {
      if (sse.isClosed()) return
      try {
        const compactGraph = scheduler.getGraph(b, graphId, true)
        const isTerminal = !['queued', 'running'].includes(compactGraph.status)
        const payloadGraph = isTerminal ? scheduler.getGraph(b, graphId, false) : compactGraph
        sse.writeData(payloadGraph)
        if (isTerminal) sse.close()
      } catch {
        sse.close()
      }
    }
    scheduler.events.on(eventKey, send)
    send()
  })

  // 10. Global Agent Runtime Monitor & Control
  app.get('/api/runtime/agents', async (r) => {
    const mode = (r.query as Record<string, string>)?.mode
    if (mode === 'summary') return agentRegistry.getSummary()
    return agentRegistry.getSnapshot()
  })
  app.get('/api/runtime/agents/stream', async (r, p) => {
    const query = (r.query as Record<string, string>) ?? {}
    const summaryOnly = query.mode === 'summary'
    const rawAfterSeq = query.afterSeq
    const afterSeq =
      rawAfterSeq !== undefined && rawAfterSeq !== '' && Number.isFinite(Number(rawAfterSeq))
        ? Number(rawAfterSeq)
        : null
    let throttleTimer: ReturnType<typeof setTimeout> | undefined
    let lastSummaryKey = ''
    const sse = openSseStream(p, activeSseClosers, () => {
      if (throttleTimer) {
        clearTimeout(throttleTimer)
        throttleTimer = undefined
      }
      agentRegistry.events.off('change', onChange)
      agentRegistry.events.off('completion', onCompletion)
    })
    const onCompletion = (notif: AgentTaskNotification) => {
      sse.writeEvent('completion', notif)
    }
    const flush = () => {
      if (sse.isClosed()) return
      if (summaryOnly) {
        const s = agentRegistry.getSummary()
        const key = `${s.runningCount}:${s.queuedCount}:${s.activeBookCount}:${s.recentFailedCount}:${s.latestFailureAt}:${s.completionSeq}`
        if (key === lastSummaryKey) return
        lastSummaryKey = key
        sse.writeData(s)
      } else {
        sse.writeData(agentRegistry.getSnapshot())
      }
    }
    const onChange = (evt?: { urgent?: boolean }) => {
      if (sse.isClosed()) return
      if (evt?.urgent) {
        if (throttleTimer) {
          clearTimeout(throttleTimer)
          throttleTimer = undefined
        }
        flush()
      } else if (!throttleTimer) {
        throttleTimer = setTimeout(() => {
          throttleTimer = undefined
          flush()
        }, 500)
      }
    }
    agentRegistry.events.on('change', onChange)
    agentRegistry.events.on('completion', onCompletion)
    flush()
    if (afterSeq !== null) {
      for (const missed of agentRegistry.getCompletionsSince(afterSeq)) {
        onCompletion(missed)
      }
    }
  })
  app.post('/api/runtime/agents/:id/cancel', async (r) => {
    const entryId = decodeURIComponent(params(r).id ?? '')
    const item = agentRegistry.getItem(entryId)
    if (!item) fail(404, '未找到对应的 Agent 运行记录')
    const cancelled = agentRegistry.cancel(entryId)
    return { ok: true, cancelled }
  })
  function runtimeTarget(r: FastifyRequest) {
    const entryId = decodeURIComponent(params(r).id ?? '')
    const item = agentRegistry.getItem(entryId)
    if (!item) fail(404, '未找到对应的 Agent 运行记录')
    return item
  }
  app.get('/api/runtime/agents/:id/retry-options', async (r) => retryOptions(runtimeTarget(r)))
  app.post('/api/runtime/agents/:id/retry', async (r) => {
    const item = runtimeTarget(r)
    if (item.bookId && library.get(item.bookId).bookMeta().locked) {
      fail(423, '该作品已锁定（只读模式），请先在书架或作品总览解锁后再重试')
    }
    return retry(r, () => item, () => {
      if (item.source === 'workflow' && item.graphId) {
        const { graphId } = orchestrator.retryWorkflow(library.get(item.bookId), item.graphId)
        return { ok: true, graphId }
      }
      if (item.source === 'legacy_job' && item.jobId) {
        return { ok: true, jobId: retryJob(library.get(item.bookId), item.jobId) }
      }
      fail(400, '该任务暂不支持直接重试，请直达对应页面重新发起')
    })
  })

  if (existsSync(join(web, 'index.html'))) {
    const compressibleMime = (mime: string) =>
      mime.startsWith('text/') || mime === 'application/manifest+json' || mime === 'image/svg+xml'
    const makeStaticHandler = (filePath: string, mime: string, cacheControl: string) => {
      const raw = readFileSync(filePath)
      const etag = '"' + hash(raw.toString('latin1')).slice(0, 16) + '"'
      const canCompress = compressibleMime(mime) && raw.byteLength >= 512
      const br = canCompress
        ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } })
        : null
      const gz = canCompress ? gzipSync(raw, { level: 9 }) : null
      return async (r: FastifyRequest, p: any) => {
        p.header('Cache-Control', cacheControl).header('ETag', etag)
        if (r.headers['if-none-match'] === etag) {
          return p.code(304).send()
        }
        if (canCompress) {
          p.header('Vary', 'Accept-Encoding')
          const ae = String(r.headers['accept-encoding'] ?? '')
          if (br && ae.includes('br')) return p.header('Content-Encoding', 'br').type(mime).send(br)
          if (gz && ae.includes('gzip')) return p.header('Content-Encoding', 'gzip').type(mime).send(gz)
        }
        return p.type(mime).send(raw)
      }
    }

    const indexHandler = makeStaticHandler(join(web, 'index.html'), 'text/html; charset=utf-8', 'no-cache')
    for (const path of ['/', '/settings', '/agents']) {
      app.get(path, indexHandler)
    }
    for (const [name, mime] of Object.entries({
      'manifest.webmanifest': 'application/manifest+json',
      'theme-init.js': 'text/javascript; charset=utf-8',
      'favicon.ico': 'image/x-icon',
      'xuande-icon.png': 'image/png',
      'xuande-192.png': 'image/png',
      'xuande-512.png': 'image/png',
    })) {
      const fullPath = join(web, name)
      if (existsSync(fullPath)) {
        app.get('/' + name, makeStaticHandler(fullPath, mime, 'no-cache'))
      }
    }
    const assetTypes: Record<string, string> = {
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.jpg': 'image/jpeg',
      '.webp': 'image/webp',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
    }
    const assetsDir = join(web, 'assets')
    if (existsSync(assetsDir)) {
      for (const asset of readdirSync(assetsDir)) {
        const type = assetTypes[extname(asset)]
        if (type) {
          app.get(
            '/assets/' + asset,
            makeStaticHandler(join(assetsDir, asset), type, 'public, max-age=31536000, immutable'),
          )
        }
      }
    }
  }
  app.addHook('onClose', async () => {
    for (const closeStream of [...activeSseClosers]) closeStream()
    destroyHttpAgents()
    externalHub.close()
    organizer.close()
    for (const controller of jobs.controller.values()) controller.abort()
    await jobs.tail
    await scheduler.close()
    library.close()
    closeDb(settings.db)
  })
  return { app, library, settings, jobs, scheduler, orchestrator, blueprint, agentRegistry, externalHub }
}
