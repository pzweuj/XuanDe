import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { z } from 'zod'
import { Book, type Library } from './storage.js'
import {
  gatewaySchema,
  modelSchema,
  roles,
  thinkingLevels,
  type Role,
  type Settings,
  type ThinkingLevel,
} from './settings.js'
import { writerStyleConfigExportSchema } from './writer-presets.js'
import { APP_VERSION, closeDb, fail, id, openDb, transaction, uid } from './util.js'
import {
  extractZipFileEntries,
  listZipNames,
  readZip,
  writeZipToFile,
  type ZipFileSourceEntry,
} from './zip.js'

export function cleanupStaleMigrationTmp(root: string, maxAgeMs = 3600_000) {
  const dirs = [join(root, '.migration-tmp'), join(root, 'books', '.migration-tmp')]
  const cutoff = Date.now() - maxAgeMs
  for (const base of dirs) {
    if (!existsSync(base)) continue
    try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        const full = join(base, entry.name)
        try {
          if (statSync(full).mtimeMs < cutoff) {
            rmSync(full, { recursive: true, force: true })
          }
        } catch {
          // ignore concurrent cleanup
        }
      }
    } catch {
      // ignore scan errors
    }
  }
}

export const MIGRATION_FORMAT = 'xuande-migration' as const
export const MIGRATION_FORMAT_VERSION = 1
const MANIFEST_FILE = 'migration-manifest.json'

const migrationBookMetaSchema = z.object({
  id: uid,
  title: z.string().min(1).max(240),
  synopsis: z.string().default(''),
  genre: z.string().default(''),
  locked: z.boolean().default(false),
  chapterCount: z.number().int().nonnegative().default(0),
  finalizedCount: z.number().int().nonnegative().default(0),
  readyCount: z.number().int().nonnegative().default(0),
  staleCount: z.number().int().nonnegative().default(0),
  pendingCount: z.number().int().nonnegative().default(0),
  emptyCount: z.number().int().nonnegative().default(0),
  totalWords: z.number().int().nonnegative().default(0),
  characterCount: z.number().int().nonnegative().default(0),
  loreCount: z.number().int().nonnegative().default(0),
})

const migrationAgentSettingsSchema = z.object({
  systemPrompt: z.string().trim().min(1).max(20000).nullable().optional(),
  rolePrompts: z.record(z.string(), z.string().nullable()),
  roleThinking: z.record(z.string(), z.enum(thinkingLevels)),
  writerStylePresets: writerStyleConfigExportSchema.optional(),
})

const migrationGatewayConfigSchema = z.object({
  hasSecrets: z.boolean().default(false),
  gateways: z.array(gatewaySchema.extend({ id: uid })),
  models: z.array(modelSchema.extend({ id: uid })),
  bindings: z.record(z.string(), uid),
})

const migrationManifestSchema = z.object({
  format: z.literal(MIGRATION_FORMAT),
  formatVersion: z.number().int().min(1),
  appVersion: z.string().max(64).default('unknown'),
  exportedAt: z.number().int().positive(),
  books: z.array(migrationBookMetaSchema),
  agentSettings: migrationAgentSettingsSchema.optional(),
  gatewayConfig: migrationGatewayConfigSchema.optional(),
})

export type MigrationManifest = z.infer<typeof migrationManifestSchema>

export const exportMigrationSchema = z.object({
  bookIds: z.array(uid).max(500).optional(),
  includeAgentSettings: z.boolean().optional().default(true),
  includeGateways: z.boolean().optional().default(false),
  includeSecrets: z.boolean().optional().default(false),
})

export type ExportMigrationInput = z.infer<typeof exportMigrationSchema>

export const conflictModes = ['skip', 'overwrite', 'copy'] as const
export type MigrationConflictMode = (typeof conflictModes)[number]

export interface MigrationInspectBook {
  id: string
  title: string
  synopsis: string
  genre: string
  locked: boolean
  chapterCount: number
  finalizedCount: number
  readyCount: number
  staleCount: number
  pendingCount: number
  emptyCount: number
  totalWords: number
  characterCount: number
  loreCount: number
  existsOnTarget: boolean
  existingTitle?: string
}

export interface MigrationInspectResult {
  formatVersion: number
  appVersion: string
  exportedAt: number
  books: MigrationInspectBook[]
  hasAgentSettings: boolean
  agentRoleCount: number
  hasGateways: boolean
  gatewayCount: number
  modelCount: number
  hasSecrets: boolean
}

export interface ImportMigrationOptions {
  conflict: MigrationConflictMode
  bookIds?: string[]
  importAgentSettings?: boolean
  importGateways?: boolean
}

export interface ImportedBookSummary {
  sourceId: string
  id: string
  title: string
  action: 'imported' | 'overwritten' | 'copied'
  chapterCount: number
  finalizedCount: number
  readyCount: number
  staleCount: number
  pendingCount: number
  totalWords: number
  locked: boolean
}

export interface ImportMigrationResult {
  importedBooks: ImportedBookSummary[]
  skippedBooks: Array<{ sourceId: string; title: string; reason: string }>
  agentSettingsImported: boolean
  gatewaysImported: number
  modelsImported: number
  bindingsImported: number
}

function readAppVersion(): string {
  return APP_VERSION
}

function isTransientSqliteSidecar(relPosix: string): boolean {
  return (
    relPosix === '.xuande/story.sqlite' ||
    relPosix === '.xuande/story.sqlite-wal' ||
    relPosix === '.xuande/story.sqlite-shm' ||
    relPosix === '.xuande/story.sqlite-journal' ||
    relPosix.endsWith('.tmp')
  )
}

function collectBookFilePaths(bookDir: string): Array<{ rel: string; fullPath: string; mtime: Date }> {
  const results: Array<{ rel: string; fullPath: string; mtime: Date }> = []
  const walk = (dir: string) => {
    const items = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const item of items) {
      const full = join(dir, item.name)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile()) {
        const rel = relative(bookDir, full).replaceAll('\\', '/')
        if (isTransientSqliteSidecar(rel)) continue
        results.push({ rel, fullPath: full, mtime: st.mtime })
      }
    }
  }
  walk(bookDir)
  return results
}

function archiveCountsFromBook(book: Book) {
  const rows = book.db
    .prepare('SELECT archive, COUNT(*) AS cnt FROM chapters GROUP BY archive')
    .all() as Array<{ archive: string; cnt: number }>
  let readyCount = 0
  let staleCount = 0
  let pendingCount = 0
  let emptyCount = 0
  for (const row of rows) {
    const c = Number(row.cnt || 0)
    if (row.archive === 'ready') readyCount = c
    else if (row.archive === 'stale') staleCount = c
    else if (row.archive === 'pending') pendingCount = c
    else emptyCount += c
  }
  return { readyCount, staleCount, pendingCount, emptyCount }
}

function vacuumSqliteSnapshot(db: Book['db'], outPath: string) {
  mkdirSync(dirname(outPath), { recursive: true })
  if (existsSync(outPath)) rmSync(outPath, { force: true })
  const escaped = outPath.replaceAll('\\', '/').replaceAll("'", "''")
  db.exec(`VACUUM INTO '${escaped}'`)
  if (process.platform !== 'win32') {
    try {
      chmodSync(outPath, 0o600)
    } catch {
      // ignore chmod errors
    }
  }
}

export function exportMigrationToFile(
  root: string,
  library: Library,
  settings: Settings,
  input: ExportMigrationInput,
): { zipPath: string; filename: string; manifest: MigrationManifest; cleanup: () => void } {
  const allBooks = library.list() as Array<{ id: string; title: string }>
  const allById = new Map(allBooks.map((b) => [b.id, b]))

  let targetIds: string[]
  if (input.bookIds !== undefined) {
    const dedup = [...new Set(input.bookIds)]
    for (const bid of dedup) {
      if (!allById.has(bid)) fail(404, '要导出的作品不存在：' + bid)
    }
    targetIds = dedup
  } else {
    targetIds = allBooks.map((b) => b.id)
  }

  if (!targetIds.length && !input.includeAgentSettings && !input.includeGateways) {
    fail(400, '没有可导出的作品或配置')
  }

  for (const bid of targetIds) {
    if (library.isBusy(bid)) {
      const title = allById.get(bid)?.title ?? bid
      fail(409, `作品《${title}》正在执行后台任务，请等待任务结束后再导出迁移包`)
    }
  }

  const tmpDir = join(root, '.migration-tmp', 'export-' + id())
  mkdirSync(tmpDir, { recursive: true })
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    rmSync(tmpDir, { recursive: true, force: true })
  }

  try {
    const zipEntries: ZipFileSourceEntry[] = []
    const bookMetas: MigrationManifest['books'] = []

    for (const bid of targetIds) {
      const bookDir = join(library.path, bid)
      const cached = library.cache.get(bid)
      const book = cached ?? new Book(bookDir, bid, undefined, { lightOpen: true })
      try {
        // Always sync before snapshot so even cold books export consistent DB + manuscript files
        book.sync()
        const meta = book.bookMeta()
        const stats = book.stats()
        const archiveCounts = archiveCountsFromBook(book)
        bookMetas.push({
          id: bid,
          title: book.title,
          synopsis: meta.synopsis,
          genre: meta.genre,
          locked: Boolean(meta.locked),
          chapterCount: stats.chapterCount,
          finalizedCount: stats.finalizedCount,
          readyCount: archiveCounts.readyCount,
          staleCount: archiveCounts.staleCount,
          pendingCount: archiveCounts.pendingCount,
          emptyCount: archiveCounts.emptyCount,
          totalWords: stats.totalWords,
          characterCount: stats.characterCount,
          loreCount: stats.loreCount,
        })

        const snapPath = join(tmpDir, bid, 'story.sqlite')
        vacuumSqliteSnapshot(book.db, snapPath)

        zipEntries.push({
          name: `books/${bid}/.xuande/story.sqlite`,
          filePath: snapPath,
          mtime: new Date(),
        })

        const files = collectBookFilePaths(bookDir)
        for (const f of files) {
          zipEntries.push({
            name: `books/${bid}/${f.rel}`,
            filePath: f.fullPath,
            mtime: f.mtime,
          })
        }
      } finally {
        if (!cached) {
          closeDb(book.db)
        }
      }
    }

    const manifest: MigrationManifest = {
      format: MIGRATION_FORMAT,
      formatVersion: MIGRATION_FORMAT_VERSION,
      appVersion: readAppVersion(),
      exportedAt: Date.now(),
      books: bookMetas,
    }

    if (input.includeAgentSettings) {
      const rolePrompts: Record<string, string | null> = {}
      const roleThinking: Record<string, ThinkingLevel> = {}
      for (const role of roles) {
        rolePrompts[role] = settings.rolePrompt(role) ?? null
        roleThinking[role] = settings.roleThinking(role)
      }
      manifest.agentSettings = {
        rolePrompts,
        roleThinking,
        systemPrompt: settings.systemPromptOverride(),
        writerStylePresets: settings.exportWriterStyleConfig(),
      }
    }

    if (input.includeGateways) {
      const includeSecrets = Boolean(input.includeSecrets)
      const list = settings.list()
      const gateways = settings.exportGateways(includeSecrets)
      const models = (list.models as Array<Record<string, unknown>>).map((m) => ({
        id: String(m.id),
        gateway: String(m.gateway),
        name: String(m.name),
        model: String(m.model),
        prompt: String(m.prompt ?? ''),
        protocol: (m.protocol === 'chat' || m.protocol === 'responses' ? m.protocol : null) as
          | 'chat'
          | 'responses'
          | null,
        timeoutSec: Number(m.timeoutSec ?? 1200),
        maxTokens: m.maxTokens == null ? null : Number(m.maxTokens),
      }))
      const bindings: Record<string, string> = {}
      for (const role of roles) {
        const mid = list.bindings[role]
        if (typeof mid === 'string' && mid) bindings[role] = mid
      }
      manifest.gatewayConfig = {
        hasSecrets: gateways.some((g) => Boolean(g.key)),
        gateways,
        models,
        bindings,
      }
    }

    zipEntries.unshift({
      name: MANIFEST_FILE,
      data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
      mtime: new Date(),
    })

    const zipPath = join(tmpDir, 'archive.zip')
    writeZipToFile(zipPath, zipEntries)

    const stamp = new Date().toISOString().slice(0, 10)
    const safePrefix =
      bookMetas.length === 1 && !input.includeAgentSettings && !input.includeGateways
        ? bookMetas[0].title.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'xuande-book'
        : 'xuande-migration'
    const filename = `${safePrefix}-${stamp}.zip`

    return { zipPath, filename, manifest, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}

const ALLOWED_STORY_TRIGGERS = new Set([
  'trg_search_docs_ai',
  'trg_search_docs_ad',
  'trg_search_docs_au',
])
const ALLOWED_STORY_TABLES_PREFIX = /^(?:search_fts|sqlite_)/
const ALLOWED_STORY_TABLES = new Set([
  'info', 'chapters', 'revisions', 'pending', 'facts', 'runs', 'calls', 'dependencies',
  'scene_spans', 'imports', 'time_overrides', 'volumes', 'book_meta', 'asset_proposals',
  'editorial_decisions', 'annotations', 'chief_messages', 'workflow_graphs',
  'workflow_nodes', 'asset_audit_log', 'search_docs', 'search_fts',
])
const VOLUME_CHECK_RE = /^[\p{L}\p{N}][\p{L}\p{N} -]{0,80}$/u
const RESERVED_VOL_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function verifyStagedStoryDb(dbPath: string, title: string) {
  const db = openDb(dbPath)
  try {
    const check = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined
    const checkVal = check ? String(Object.values(check)[0] ?? '') : ''
    if (checkVal.toLowerCase() !== 'ok') {
      fail(400, `作品《${title}》数据库完整性校验未通过：${checkVal}`)
    }
    const objects = db
      .prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
      .all() as Array<{ type: string; name: string }>
    for (const obj of objects) {
      if (obj.type === 'view') {
        fail(400, `作品《${title}》数据库包含非法视图：${obj.name}`)
      }
      if (obj.type === 'trigger' && !ALLOWED_STORY_TRIGGERS.has(obj.name)) {
        db.exec(`DROP TRIGGER IF EXISTS "${obj.name.replaceAll('"', '""')}"`)
      }
      if (obj.type === 'table' && !ALLOWED_STORY_TABLES.has(obj.name) && !ALLOWED_STORY_TABLES_PREFIX.test(obj.name)) {
        fail(400, `作品《${title}》数据库包含非标准数据表：${obj.name}`)
      }
    }
    const tableNames = new Set(objects.filter((o) => o.type === 'table').map((o) => o.name))
    if (tableNames.has('chapters')) {
      const rows = db.prepare('SELECT id, volume FROM chapters').all() as Array<{ id: string; volume: string }>
      for (const row of rows) {
        if (!uid.safeParse(row.id).success) {
          fail(400, `作品《${title}》包含非法章节 ID`)
        }
        if (!VOLUME_CHECK_RE.test(row.volume) || RESERVED_VOL_RE.test(row.volume)) {
          fail(400, `作品《${title}》包含非法卷名：${row.volume}`)
        }
      }
    }
    if (tableNames.has('revisions')) {
      const rows = db.prepare('SELECT id FROM revisions').all() as Array<{ id: string }>
      for (const row of rows) {
        if (!uid.safeParse(row.id).success) {
          fail(400, `作品《${title}》包含非法修订 ID`)
        }
      }
    }
    if (tableNames.has('pending')) {
      db.exec('DELETE FROM pending')
    }
  } finally {
    closeDb(db)
  }
}

function parseManifestFromZip(zipBuffer: Buffer): {
  manifest: MigrationManifest
  allNames: Set<string>
} {
  const allNames = new Set(listZipNames(zipBuffer))
  if (!allNames.has(MANIFEST_FILE)) {
    fail(400, '迁移包缺少清单文件（migration-manifest.json），请确认上传的是 XuanDe 导出的迁移包')
  }
  const manifestEntries = readZip(zipBuffer, {
    maxEntryBytes: 2 * 1024 * 1024,
    maxTotalBytes: 2 * 1024 * 1024,
    filter: (name) => name === MANIFEST_FILE,
  })
  if (!manifestEntries.length) {
    fail(400, '无法读取迁移包清单文件')
  }
  let rawJson: unknown
  try {
    rawJson = JSON.parse(manifestEntries[0].data.toString('utf8'))
  } catch {
    fail(400, '迁移包清单文件格式损坏（JSON 解析失败）')
  }
  const parsed = migrationManifestSchema.safeParse(rawJson)
  if (!parsed.success) {
    fail(400, '迁移包清单校验失败：' + parsed.error.issues[0]?.message)
  }
  const manifest = parsed.data
  if (manifest.formatVersion > MIGRATION_FORMAT_VERSION) {
    fail(
      400,
      `迁移包版本（v${manifest.formatVersion}）高于当前实例支持的版本（v${MIGRATION_FORMAT_VERSION}），请先升级 XuanDe`,
    )
  }
  for (const b of manifest.books) {
    if (!allNames.has(`books/${b.id}/.xuande/story.sqlite`)) {
      fail(400, `迁移包中作品《${b.title}》缺少核心数据库文件（story.sqlite）`)
    }
  }
  return { manifest, allNames }
}

export function inspectMigrationZip(
  library: Library,
  zipBuffer: Buffer,
): MigrationInspectResult {
  const { manifest } = parseManifestFromZip(zipBuffer)
  const existing = new Map(
    (library.list() as Array<{ id: string; title: string }>).map((b) => [b.id, b.title]),
  )

  return {
    formatVersion: manifest.formatVersion,
    appVersion: manifest.appVersion,
    exportedAt: manifest.exportedAt,
    books: manifest.books.map((b) => ({
      ...b,
      existsOnTarget: existing.has(b.id),
      existingTitle: existing.get(b.id),
    })),
    hasAgentSettings: Boolean(manifest.agentSettings),
    agentRoleCount: manifest.agentSettings
      ? Object.keys(manifest.agentSettings.roleThinking).length
      : 0,
    hasGateways: Boolean(manifest.gatewayConfig && manifest.gatewayConfig.gateways.length > 0),
    gatewayCount: manifest.gatewayConfig?.gateways.length ?? 0,
    modelCount: manifest.gatewayConfig?.models.length ?? 0,
    hasSecrets: Boolean(manifest.gatewayConfig?.hasSecrets),
  }
}

export function importMigrationZip(
  root: string,
  library: Library,
  settings: Settings,
  zipBuffer: Buffer,
  options: ImportMigrationOptions,
): ImportMigrationResult {
  const { manifest } = parseManifestFromZip(zipBuffer)
  const selectedIds =
    options.bookIds !== undefined
      ? new Set(options.bookIds)
      : new Set(manifest.books.map((b) => b.id))

  const selectedBooks = manifest.books.filter((b) => selectedIds.has(b.id))
  const wantsAgentSettings = Boolean(options.importAgentSettings && manifest.agentSettings)
  const wantsGateways = Boolean(options.importGateways && manifest.gatewayConfig)

  if (!selectedBooks.length && !wantsAgentSettings && !wantsGateways) {
    fail(400, '未选择任何需要导入的作品或配置')
  }

  // Validate Phase 3 gateway/model payloads BEFORE committing Phase 2 books to disk.
  if (wantsGateways && manifest.gatewayConfig) {
    const gwIds = new Set(manifest.gatewayConfig.gateways.map((g) => g.id))
    for (const gw of manifest.gatewayConfig.gateways) {
      gatewaySchema.extend({ id: uid }).parse({
        ...gw,
        requestFrom: gw.requestFrom ?? 'server',
      })
    }
    for (const m of manifest.gatewayConfig.models) {
      modelSchema.extend({ id: uid }).parse(m)
      if (!gwIds.has(m.gateway)) {
        const exists = settings.db.prepare('SELECT id FROM gateways WHERE id=?').get(m.gateway)
        if (!exists) fail(400, `迁移包模型《${m.name}》引用了不存在的网关`)
      }
    }
  }

  // Pre-flight check: determine actions and refuse overwriting busy books before touching disk.
  const plan: Array<{
    meta: MigrationManifest['books'][number]
    targetId: string
    action: 'imported' | 'overwritten' | 'copied' | 'skipped'
    skipReason?: string
  }> = []

  for (const meta of selectedBooks) {
    const destDir = join(library.path, meta.id)
    const exists = existsSync(join(destDir, '.xuande', 'story.sqlite')) || existsSync(destDir)
    if (exists) {
      if (options.conflict === 'skip') {
        plan.push({ meta, targetId: meta.id, action: 'skipped', skipReason: '目标实例已存在同 ID 作品' })
        continue
      }
      if (options.conflict === 'overwrite') {
        if (library.isBusy(meta.id)) {
          fail(409, `目标作品《${meta.title}》正在执行后台任务，无法覆盖导入`)
        }
        try {
          if (library.get(meta.id).bookMeta().locked) {
            fail(409, `目标作品《${meta.title}》已锁定，请先解锁后再覆盖导入`)
          }
        } catch (err) {
          if (err && typeof err === 'object' && (err as { statusCode?: number }).statusCode === 409) {
            throw err
          }
        }
        plan.push({ meta, targetId: meta.id, action: 'overwritten' })
        continue
      }
      // conflict === 'copy'
      plan.push({ meta, targetId: id(), action: 'copied' })
    } else {
      plan.push({ meta, targetId: meta.id, action: 'imported' })
    }
  }

  const activeSourceIds = new Set(
    plan.filter((p) => p.action !== 'skipped').map((p) => p.meta.id),
  )

  // Place staging directory under library.path so renameSync never crosses filesystems (avoids EXDEV)
  const batchTmp = join(library.path, '.migration-tmp', 'import-' + id())
  mkdirSync(batchTmp, { recursive: true })

  const importedBooks: ImportedBookSummary[] = []
  const skippedBooks: Array<{ sourceId: string; title: string; reason: string }> = []

  try {
    const targetBySourceId = new Map<string, string>()
    for (const item of plan) {
      if (item.action !== 'skipped') targetBySourceId.set(item.meta.id, item.targetId)
    }

    // Stream-extract directly from disk one entry at a time so 384MB of uncompressed files never sit in heap
    const dbFound = new Set<string>()
    if (activeSourceIds.size > 0) {
      const uploadZipPath = join(batchTmp, 'upload.zip')
      writeFileSync(uploadZipPath, zipBuffer)
      extractZipFileEntries(
        uploadZipPath,
        (entryName, data) => {
          const rest = entryName.slice('books/'.length)
          const slash = rest.indexOf('/')
          if (slash <= 0) return
          const bid = rest.slice(0, slash)
          const rel = rest.slice(slash + 1)
          const targetId = targetBySourceId.get(bid)
          if (!targetId || !rel || rel.endsWith('-wal') || rel.endsWith('-shm') || rel.endsWith('-journal')) {
            return
          }
          if (rel === '.xuande/story.sqlite') dbFound.add(bid)
          const outPath = join(batchTmp, 'stage', targetId, rel)
          mkdirSync(dirname(outPath), { recursive: true })
          writeFileSync(outPath, data)
        },
        {
          filter: (name) => {
            if (!name.startsWith('books/')) return false
            const rest = name.slice('books/'.length)
            const slash = rest.indexOf('/')
            if (slash <= 0) return false
            return activeSourceIds.has(rest.slice(0, slash))
          },
        },
      )
      rmSync(uploadZipPath, { force: true })
    }

    // Phase 1: Integrity-check every staged book before committing any to library.path
    const stagedCommits: Array<{
      meta: MigrationManifest['books'][number]
      targetId: string
      action: 'imported' | 'overwritten' | 'copied'
      stagedDir: string
    }> = []

    for (const item of plan) {
      if (item.action === 'skipped') {
        skippedBooks.push({
          sourceId: item.meta.id,
          title: item.meta.title,
          reason: item.skipReason ?? '已跳过',
        })
        continue
      }
      if (!dbFound.has(item.meta.id)) {
        fail(400, `迁移包中作品《${item.meta.title}》缺少 story.sqlite`)
      }

      const stagedDir = join(batchTmp, 'stage', item.targetId)

      // Validate untrusted SQLite schema/rows BEFORE opening via Book (prevents triggers/path traversal)
      verifyStagedStoryDb(join(stagedDir, '.xuande', 'story.sqlite'), item.meta.title)

      // Verify migration & rewrite book_id when importing as a new copy
      let verifyBook: Book | null = null
      try {
        verifyBook = new Book(stagedDir, item.targetId, undefined, { lightOpen: true })
        if (item.action === 'copied') {
          verifyBook.db
            .prepare('UPDATE workflow_graphs SET book_id=?')
            .run(item.targetId)
        }
      } catch (err) {
        if (verifyBook) {
          try {
            closeDb(verifyBook.db)
          } catch {}
        }
        throw err
      }
      closeDb(verifyBook.db)

      for (const sidecar of ['.xuande/story.sqlite-wal', '.xuande/story.sqlite-shm']) {
        const sp = join(stagedDir, sidecar)
        if (existsSync(sp)) rmSync(sp, { force: true })
      }

      stagedCommits.push({
        meta: item.meta,
        targetId: item.targetId,
        action: item.action,
        stagedDir,
      })
    }

    // Phase 2: Commit all staged books into library.path with full-batch rollback on any failure
    const committedEntries: Array<{ targetId: string; destDir: string; backupDir: string; backedUp: boolean }> = []
    try {
      for (const commit of stagedCommits) {
        const destDir = join(library.path, commit.targetId)
        const backupDir = join(batchTmp, 'backup', commit.targetId)
        let backedUp = false

        if (commit.action === 'overwritten') {
          library.evictBook(commit.targetId)
          if (existsSync(destDir)) {
            mkdirSync(dirname(backupDir), { recursive: true })
            renameSync(destDir, backupDir)
            backedUp = true
          }
        }
        committedEntries.push({ targetId: commit.targetId, destDir, backupDir, backedUp })

        renameSync(commit.stagedDir, destDir)
        const liveBook = library.get(commit.targetId)
        const stats = liveBook.stats()
        const archiveCounts = archiveCountsFromBook(liveBook)
        const meta = liveBook.bookMeta()
        importedBooks.push({
          sourceId: commit.meta.id,
          id: commit.targetId,
          title: liveBook.title,
          action: commit.action,
          chapterCount: stats.chapterCount,
          finalizedCount: stats.finalizedCount,
          readyCount: archiveCounts.readyCount,
          staleCount: archiveCounts.staleCount,
          pendingCount: archiveCounts.pendingCount,
          totalWords: stats.totalWords,
          locked: Boolean(meta.locked),
        })
      }
    } catch (err) {
      for (const entry of committedEntries.reverse()) {
        try {
          library.evictBook(entry.targetId)
          if (existsSync(entry.destDir)) rmSync(entry.destDir, { recursive: true, force: true })
          if (entry.backedUp && existsSync(entry.backupDir)) {
            renameSync(entry.backupDir, entry.destDir)
          }
        } catch {
          // best-effort batch rollback
        }
      }
      throw err
    }

    // Phase 3: Optional settings import inside a single SQLite transaction (all-or-nothing)
    let agentSettingsImported = false
    let gatewaysImported = 0
    let modelsImported = 0
    let bindingsImported = 0
    if ((wantsAgentSettings && manifest.agentSettings) || (wantsGateways && manifest.gatewayConfig)) {
      transaction(settings.db, () => {
        if (wantsAgentSettings && manifest.agentSettings) {
          if (manifest.agentSettings.systemPrompt !== undefined) {
            settings.setSystemPrompt(manifest.agentSettings.systemPrompt)
          }
          for (const role of roles) {
            if (role in manifest.agentSettings.rolePrompts) {
              const prompt = manifest.agentSettings.rolePrompts[role]
              settings.setRolePrompt(role, prompt === null || !prompt.trim() ? null : prompt)
            }
            const level = manifest.agentSettings.roleThinking[role]
            if (level && (thinkingLevels as readonly string[]).includes(level)) {
              settings.setRoleThinking(role, level)
            }
          }
          if (manifest.agentSettings.writerStylePresets) {
            settings.importWriterStyleConfig(manifest.agentSettings.writerStylePresets)
          }
          agentSettingsImported = true
        }

        if (wantsGateways && manifest.gatewayConfig) {
          for (const gw of manifest.gatewayConfig.gateways) {
            settings.gateway({
              id: gw.id,
              name: gw.name,
              url: gw.url,
              protocol: gw.protocol,
              requestFrom: gw.requestFrom ?? 'server',
              key: gw.key,
              maxConcurrency: gw.maxConcurrency,
            })
            gatewaysImported++
          }
          const importedModelIds = new Set<string>()
          for (const m of manifest.gatewayConfig.models) {
            settings.model({
              id: m.id,
              gateway: m.gateway,
              name: m.name,
              model: m.model,
              prompt: m.prompt,
              protocol: m.protocol,
              timeoutSec: m.timeoutSec,
              maxTokens: m.maxTokens,
            })
            importedModelIds.add(m.id)
            modelsImported++
          }
          for (const role of roles) {
            const mid = manifest.gatewayConfig.bindings[role]
            if (mid && importedModelIds.has(mid)) {
              settings.bind(role as Role, mid)
              bindingsImported++
            }
          }
        }
      })
    }

    return {
      importedBooks,
      skippedBooks,
      agentSettingsImported,
      gatewaysImported,
      modelsImported,
      bindingsImported,
    }
  } finally {
    rmSync(batchTmp, { recursive: true, force: true })
  }
}
