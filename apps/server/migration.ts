import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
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
import { closeDb, fail, id, uid } from './util.js'
import { createZip, listZipNames, readZip, type ZipInputEntry } from './zip.js'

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
  rolePrompts: z.record(z.string(), z.string().nullable()),
  roleThinking: z.record(z.string(), z.enum(thinkingLevels)),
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
  try {
    const pkgPath = join(process.cwd(), 'package.json')
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'))
      if (typeof parsed?.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim()
      }
    }
  } catch {
    // fallback below
  }
  return '2.5.0'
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

function collectBookFiles(bookDir: string): Array<{ rel: string; data: Buffer; mtime: Date }> {
  const results: Array<{ rel: string; data: Buffer; mtime: Date }> = []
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
        results.push({ rel, data: readFileSync(full), mtime: st.mtime })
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
}

export function exportMigrationZip(
  root: string,
  library: Library,
  settings: Settings,
  input: ExportMigrationInput,
): { buffer: Buffer; filename: string; manifest: MigrationManifest } {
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

  try {
    const zipEntries: ZipInputEntry[] = []
    const bookMetas: MigrationManifest['books'] = []

    for (const bid of targetIds) {
      const bookDir = join(library.path, bid)
      const cached = library.cache.get(bid)
      const book = cached ?? new Book(bookDir, bid, undefined, { lightOpen: true })
      try {
        if (cached) {
          cached.sync()
        }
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
        const snapBuf = readFileSync(snapPath)

        zipEntries.push({
          name: `books/${bid}/.xuande/story.sqlite`,
          data: snapBuf,
          mtime: new Date(),
        })

        const files = collectBookFiles(bookDir)
        for (const f of files) {
          zipEntries.push({
            name: `books/${bid}/${f.rel}`,
            data: f.data,
            mtime: f.mtime,
          })
        }
      } finally {
        if (!cached) {
          book.db.close()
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
      manifest.agentSettings = { rolePrompts, roleThinking }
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
        hasSecrets: gateways.some(g => Boolean(g.key)),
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

    const buffer = createZip(zipEntries)
    const stamp = new Date().toISOString().slice(0, 10)
    const safePrefix =
      bookMetas.length === 1 && !input.includeAgentSettings && !input.includeGateways
        ? bookMetas[0].title.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'xuande-book'
        : 'xuande-migration'
    const filename = `${safePrefix}-${stamp}.zip`

    return { buffer, filename, manifest }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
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
  const manifestEntries = readZip(zipBuffer, { filter: (name) => name === MANIFEST_FILE })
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

  const entriesBySourceId = new Map<string, Array<{ rel: string; data: Buffer }>>()
  if (activeSourceIds.size > 0) {
    const entries = readZip(zipBuffer, {
      filter: (name) => {
        if (!name.startsWith('books/')) return false
        const rest = name.slice('books/'.length)
        const slash = rest.indexOf('/')
        if (slash <= 0) return false
        const bid = rest.slice(0, slash)
        return activeSourceIds.has(bid)
      },
    })
    for (const entry of entries) {
      const rest = entry.name.slice('books/'.length)
      const slash = rest.indexOf('/')
      const bid = rest.slice(0, slash)
      const rel = rest.slice(slash + 1)
      if (!rel || rel.endsWith('-wal') || rel.endsWith('-shm') || rel.endsWith('-journal')) continue
      let list = entriesBySourceId.get(bid)
      if (!list) {
        list = []
        entriesBySourceId.set(bid, list)
      }
      list.push({ rel, data: entry.data })
    }
  }

  const batchTmp = join(root, '.migration-tmp', 'import-' + id())
  mkdirSync(batchTmp, { recursive: true })

  const importedBooks: ImportedBookSummary[] = []
  const skippedBooks: Array<{ sourceId: string; title: string; reason: string }> = []

  try {
    // Phase 1: Stage and integrity-check every book before committing any to library.path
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
      const files = entriesBySourceId.get(item.meta.id) ?? []
      const hasDb = files.some((f) => f.rel === '.xuande/story.sqlite')
      if (!hasDb) {
        fail(400, `迁移包中作品《${item.meta.title}》缺少 story.sqlite`)
      }

      const stagedDir = join(batchTmp, 'stage', item.targetId)
      mkdirSync(stagedDir, { recursive: true })
      for (const f of files) {
        const outPath = join(stagedDir, f.rel)
        mkdirSync(dirname(outPath), { recursive: true })
        writeFileSync(outPath, f.data)
      }

      // Verify SQLite integrity & rewrite book_id when importing as a new copy
      let verifyBook: Book | null = null
      try {
        verifyBook = new Book(stagedDir, item.targetId, undefined, { lightOpen: true })
        const check = verifyBook.db.prepare('PRAGMA quick_check').get() as
          | Record<string, unknown>
          | undefined
        const checkVal = check ? String(Object.values(check)[0] ?? '') : ''
        if (checkVal.toLowerCase() !== 'ok') {
          fail(400, `作品《${item.meta.title}》数据库完整性校验未通过：${checkVal}`)
        }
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

      // Clean any WAL/SHM generated during quick_check/update so committed dir is spotless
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

    // Phase 2: Commit staged books into library.path with safe backup-and-swap on overwrite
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

      try {
        renameSync(commit.stagedDir, destDir)
        // Open through Library so sync(), manifest(), and schema migrations run cleanly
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
      } catch (err) {
        library.evictBook(commit.targetId)
        if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true })
        if (backedUp && existsSync(backupDir)) {
          renameSync(backupDir, destDir)
        }
        throw err
      }
    }

    // Phase 3: Optional settings import (never touches author password or sessions)
    let agentSettingsImported = false
    if (wantsAgentSettings && manifest.agentSettings) {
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
      agentSettingsImported = true
    }

    let gatewaysImported = 0
    let modelsImported = 0
    let bindingsImported = 0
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
