import { existsSync, lstatSync, mkdirSync, realpathSync, rmdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { atomic, closeDb, fail, hash, id, migrate, openDb, read, transaction, uid } from './util.js'
import {
  chapterStoryboardSchema,
  characterSchema,
  dates,
  loreSchema,
  mergeCharacterCustomFields,
  normalizeProposalData,
  styleReferenceListSchema,
  type AnnotationRecord,
  type AnnotationSource,
  type AnnotationStatus,
  type AssetAuditLogRecord,
  type AssetProposal,
  type ChapterStoryboard,
  type CharacterCustomField,
  type CharacterProfile,
  type ChiefMessageRecord,
  type EditorialDecision,
  type LoreProfile,
  type RecordFact,
  type Scene,
  type StyleReference,
} from './story.js'

export function wordCount(text: string) {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 32) {
      if (code === 32 || (code >= 9 && code <= 13)) continue
      count++
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) i++
      }
      count++
      continue
    }
    if (
      code === 0xa0 ||
      code === 0x1680 ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000 ||
      code === 0xfeff
    ) {
      continue
    }
    count++
  }
  return count
}

const volumePattern = /^[\p{L}\p{N} _-]{1,64}$/u
const reservedVolume = /^(con|aux|nul|prn|com[1-9]|lpt[1-9])$/i
function validateVolume(volume: string) {
  if (!volumePattern.test(volume) || reservedVolume.test(volume))
    fail(400, '卷名请用文字、数字、空格或短横线')
}

interface Chapter {
  id: string
  title: string
  volume: string
  position: number
  revision: string
  archive: string
  scenes: string
  endDay: number | null
  targetWords: number | null
}
function parseOrderNum(raw: string): number | null {
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10)
  const digits: Record<string, number> = {
    零: 0,
    〇: 0,
    一: 1,
    壹: 1,
    二: 2,
    两: 2,
    贰: 2,
    三: 3,
    叁: 3,
    四: 4,
    肆: 4,
    五: 5,
    伍: 5,
    六: 6,
    陆: 6,
    七: 7,
    柒: 7,
    八: 8,
    捌: 8,
    九: 9,
    玖: 9,
  }
  const units: Record<string, number> = { 十: 10, 拾: 10, 百: 100, 佰: 100, 千: 1000, 仟: 1000 }
  let total = 0
  let cur = 0
  let seen = false
  for (const ch of raw) {
    if (ch in digits) {
      cur = digits[ch]
      seen = true
    } else if (ch in units) {
      total += (cur || 1) * units[ch]
      cur = 0
      seen = true
    } else {
      return null
    }
  }
  return seen ? total + cur : null
}

function volumeSortKey(name: string, fallback: number): [number, number, number] {
  const s = name.trim()
  if (/^(?:序卷|楔子|前传|引子)/.test(s)) return [0, 0, fallback]
  if (/^(?:终章|尾声|后记|番外|附录)/.test(s)) return [3, 0, fallback]
  const m = s.match(
    /(?:^|[\s\-_·：:])(?:第\s*([零〇一壹二两贰三叁四肆五伍六陆七柒八捌九玖十拾百佰千仟\d]+)\s*[卷部篇辑集]|(?:卷|部|篇|Vol\.?|Volume|Part)\s*([零〇一壹二两贰三叁四肆五伍六陆七柒八捌九玖十拾百佰千仟\d]+))/i,
  )
  if (m) {
    const n = parseOrderNum(m[1] || m[2] || '')
    if (n !== null) return [1, n, fallback]
  }
  const ud = s.match(/^([上中下])[卷部篇]/)
  if (ud) {
    return [1, ud[1] === '上' ? 1 : ud[1] === '中' ? 2 : 3, fallback]
  }
  return [2, 0, fallback]
}

function chapterSortKey(title: string, fallback: number): [number, number, number] {
  const s = title.trim()
  if (/^(?:序章|序幕|楔子|引子|前言)/.test(s)) return [0, 0, fallback]
  if (/^(?:尾声|后记|番外|终章|完本感言)/.test(s)) return [3, 0, fallback]
  const m = s.match(
    /(?:第\s*([零〇一壹二两贰三叁四肆五伍六陆七柒八捌九玖十拾百佰千仟\d]+)\s*[章节回话集幕]|(?:Chapter|Ch\.?)\s*(\d+)|^(\d+)(?:[\s._\-—:：、]|$))/i,
  )
  if (m) {
    const n = parseOrderNum(m[1] || m[2] || m[3] || '')
    if (n !== null) return [1, n, fallback]
  }
  return [2, 0, fallback]
}

function compareSortKey(a: [number, number, number], b: [number, number, number]) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

const yamlPlainSafe = /^[A-Za-z0-9_\u4e00-\u9fff./-]+$/
const yamlReservedWords = /^(?:true|false|null|yes|no|on|off|~)$/i
function yamlScalar(value: string): string {
  if (
    value.length > 0 &&
    yamlPlainSafe.test(value) &&
    !yamlReservedWords.test(value) &&
    !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value)
  ) {
    return value
  }
  return JSON.stringify(value)
}

function stringifyBookManifest(data: {
  id: string
  title: string
  chapters: Array<{ id: string; title: string; volume: string; file: string }>
}): string {
  const lines = [`id: ${yamlScalar(data.id)}`, `title: ${yamlScalar(data.title)}`]
  if (!data.chapters.length) {
    lines.push('chapters: []')
  } else {
    lines.push('chapters:')
    for (const c of data.chapters) {
      lines.push(
        `  - id: ${yamlScalar(c.id)}`,
        `    title: ${yamlScalar(c.title)}`,
        `    volume: ${yamlScalar(c.volume)}`,
        `    file: ${yamlScalar(c.file)}`,
      )
    }
  }
  return lines.join('\n') + '\n'
}

export class Book {
  db
  meta: string
  private checked = new Map<string, string>()
  private draftWordCountCache = new Map<string, { sig: string; count: number }>()
  private outlinePresenceCache = new Map<string, { sig: string; hasOutline: boolean }>()
  private characterCache = new Map<
    string,
    { sig: string; card: CharacterProfile & { id: string; version: string } }
  >()
  private loreCache = new Map<
    string,
    { sig: string; entry: LoreProfile & { id: string; version: string } }
  >()
  constructor(
    readonly root: string,
    readonly bookId: string,
    title?: string,
    opts?: { lightOpen?: boolean },
  ) {
    uid.parse(bookId)
    this.meta = join(root, '.xuande')
    if (!title && !existsSync(join(this.meta, 'story.sqlite'))) fail(404, '作品不存在')
    this.db = openDb(join(this.meta, 'story.sqlite'))
    migrate(this.db, [
      `
      CREATE TABLE info(title TEXT NOT NULL);
      CREATE TABLE chapters(id TEXT PRIMARY KEY,title TEXT NOT NULL,volume TEXT NOT NULL,position INTEGER NOT NULL,revision TEXT NOT NULL DEFAULT '',archive TEXT NOT NULL DEFAULT 'empty',scenes TEXT NOT NULL DEFAULT '[]',endDay REAL);
      CREATE TABLE revisions(id TEXT PRIMARY KEY,chapter TEXT NOT NULL,hash TEXT NOT NULL,created INTEGER NOT NULL,origin TEXT NOT NULL);
      CREATE TABLE pending(chapter TEXT PRIMARY KEY,previous TEXT NOT NULL,revision TEXT NOT NULL);
      CREATE TABLE facts(id TEXT PRIMARY KEY,chapter TEXT NOT NULL,revision TEXT NOT NULL,day REAL,status TEXT NOT NULL,data TEXT NOT NULL);
      CREATE INDEX fact_chapter ON facts(chapter);
      CREATE TABLE runs(id TEXT PRIMARY KEY,chapter TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,input TEXT NOT NULL,output TEXT NOT NULL DEFAULT '',result TEXT NOT NULL DEFAULT '',error TEXT NOT NULL DEFAULT '',stage TEXT NOT NULL DEFAULT '',created INTEGER NOT NULL);
      CREATE TABLE calls(id INTEGER PRIMARY KEY,run TEXT NOT NULL,role TEXT NOT NULL,profile TEXT NOT NULL,instructions TEXT NOT NULL,material TEXT NOT NULL);
      CREATE TABLE dependencies(chapter TEXT NOT NULL,source TEXT NOT NULL,excerpt TEXT NOT NULL,PRIMARY KEY(chapter,source,excerpt));
    `,
      `CREATE TABLE scene_spans(chapter TEXT NOT NULL,revision TEXT NOT NULL,id TEXT NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,pov TEXT NOT NULL,time TEXT NOT NULL,day REAL,PRIMARY KEY(revision,id));`,
      'CREATE TABLE imports(id TEXT PRIMARY KEY,digest TEXT NOT NULL,chapters TEXT NOT NULL)',
      'CREATE TABLE time_overrides(revision TEXT NOT NULL,scene TEXT NOT NULL,time TEXT NOT NULL,PRIMARY KEY(revision,scene))',
      `CREATE TABLE volumes(name TEXT PRIMARY KEY,summary TEXT NOT NULL DEFAULT '',position INTEGER NOT NULL DEFAULT 0);
       CREATE TABLE book_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);`,
      `CREATE TABLE asset_proposals(id TEXT PRIMARY KEY,kind TEXT NOT NULL,mode TEXT NOT NULL,target_id TEXT NOT NULL DEFAULT '',chapter TEXT NOT NULL,reason TEXT NOT NULL DEFAULT '',evidence TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'pending',data TEXT NOT NULL,created INTEGER NOT NULL);
       ALTER TABLE calls ADD COLUMN tools TEXT NOT NULL DEFAULT '[]';`,
      `ALTER TABLE chapters ADD COLUMN targetWords INTEGER`,
      `CREATE INDEX IF NOT EXISTS idx_runs_chapter ON runs(chapter);
       CREATE INDEX IF NOT EXISTS idx_calls_run ON calls(run);
       CREATE INDEX IF NOT EXISTS idx_revisions_chapter ON revisions(chapter);
       CREATE INDEX IF NOT EXISTS idx_proposals_status ON asset_proposals(status);`,
      `CREATE TABLE editorial_decisions(
         id TEXT PRIMARY KEY,
         scope TEXT NOT NULL,
         scope_id TEXT NOT NULL DEFAULT '',
         category TEXT NOT NULL,
         content TEXT NOT NULL,
         status TEXT NOT NULL DEFAULT 'active',
         source_run TEXT NOT NULL DEFAULT '',
         created INTEGER NOT NULL,
         updated INTEGER NOT NULL
       );
       CREATE TABLE annotations(
         id TEXT PRIMARY KEY,
         chapter TEXT NOT NULL,
         draft_hash TEXT NOT NULL DEFAULT '',
         source TEXT NOT NULL,
         quote TEXT NOT NULL DEFAULT '',
         start_offset INTEGER NOT NULL DEFAULT -1,
         end_offset INTEGER NOT NULL DEFAULT -1,
         severity TEXT NOT NULL DEFAULT 'minor',
         type TEXT NOT NULL DEFAULT '',
         issue TEXT NOT NULL DEFAULT '',
         evidence TEXT NOT NULL DEFAULT '',
         suggestion TEXT NOT NULL DEFAULT '',
         author_note TEXT NOT NULL DEFAULT '',
         status TEXT NOT NULL DEFAULT 'open',
         run_id TEXT NOT NULL DEFAULT '',
         created INTEGER NOT NULL,
         updated INTEGER NOT NULL
       );
       CREATE TABLE chief_messages(
         id TEXT PRIMARY KEY,
         scope TEXT NOT NULL,
         scope_id TEXT NOT NULL DEFAULT '',
         role TEXT NOT NULL,
         content TEXT NOT NULL,
         workflow_id TEXT NOT NULL DEFAULT '',
         actions_json TEXT NOT NULL DEFAULT '[]',
         created INTEGER NOT NULL
       );
       CREATE TABLE workflow_graphs(
         id TEXT PRIMARY KEY,
         book_id TEXT NOT NULL,
         chapter TEXT NOT NULL DEFAULT '',
         kind TEXT NOT NULL,
         status TEXT NOT NULL,
         input_json TEXT NOT NULL DEFAULT '{}',
         summary_json TEXT NOT NULL DEFAULT '{}',
         created INTEGER NOT NULL,
         updated INTEGER NOT NULL
       );
       CREATE TABLE workflow_nodes(
         id TEXT PRIMARY KEY,
         graph_id TEXT NOT NULL,
         node_key TEXT NOT NULL,
         role TEXT NOT NULL,
         label TEXT NOT NULL,
         depends_on_json TEXT NOT NULL DEFAULT '[]',
         status TEXT NOT NULL DEFAULT 'pending',
         input_summary TEXT NOT NULL DEFAULT '',
         result_json TEXT NOT NULL DEFAULT '{}',
         error TEXT NOT NULL DEFAULT '',
         call_ids_json TEXT NOT NULL DEFAULT '[]',
         started_at INTEGER,
         finished_at INTEGER
       );
       CREATE TABLE asset_audit_log(
         id TEXT PRIMARY KEY,
         chapter TEXT NOT NULL,
         revision TEXT NOT NULL DEFAULT '',
         asset_kind TEXT NOT NULL,
         asset_id TEXT NOT NULL,
         action TEXT NOT NULL,
         before_json TEXT NOT NULL DEFAULT 'null',
         after_json TEXT NOT NULL DEFAULT 'null',
         reverted INTEGER NOT NULL DEFAULT 0,
         created INTEGER NOT NULL
       );
       CREATE INDEX IF NOT EXISTS idx_decisions_scope ON editorial_decisions(scope, scope_id, status);
       CREATE INDEX IF NOT EXISTS idx_annotations_chapter ON annotations(chapter, status);
       CREATE INDEX IF NOT EXISTS idx_chief_messages_scope ON chief_messages(scope, scope_id, created);
       CREATE INDEX IF NOT EXISTS idx_wf_graphs_chapter ON workflow_graphs(chapter, created);
       CREATE INDEX IF NOT EXISTS idx_wf_nodes_graph ON workflow_nodes(graph_id);
       CREATE INDEX IF NOT EXISTS idx_audit_chapter ON asset_audit_log(chapter, created);`,
      `ALTER TABLE asset_audit_log ADD COLUMN revert_result TEXT;
       CREATE TABLE search_docs(kind TEXT, id TEXT, signature TEXT NOT NULL, seq INTEGER NOT NULL,
         title TEXT NOT NULL, subtitle TEXT NOT NULL, chapter TEXT, section TEXT,
         body TEXT NOT NULL, folded TEXT NOT NULL, PRIMARY KEY(kind,id));
       CREATE INDEX search_order ON search_docs(seq);`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(kind UNINDEXED, id UNINDEXED, folded, tokenize='trigram');
       INSERT INTO search_fts(kind, id, folded) SELECT kind, id, folded FROM search_docs;`,
      `CREATE INDEX IF NOT EXISTS idx_facts_chapter_rev_status ON facts(chapter, revision, status);
       CREATE INDEX IF NOT EXISTS idx_facts_rev ON facts(revision);
       CREATE INDEX IF NOT EXISTS idx_scene_spans_chapter_rev ON scene_spans(chapter, revision, start);
       CREATE INDEX IF NOT EXISTS idx_runs_chapter_status ON runs(chapter, status);
       CREATE INDEX IF NOT EXISTS idx_wf_graphs_status_created ON workflow_graphs(status, created);
       DROP TABLE IF EXISTS search_fts;
       CREATE VIRTUAL TABLE search_fts USING fts5(folded, content='search_docs', content_rowid='rowid', tokenize='trigram');
       INSERT INTO search_fts(search_fts) VALUES('rebuild');
       CREATE TRIGGER IF NOT EXISTS trg_search_docs_ai AFTER INSERT ON search_docs BEGIN
         INSERT INTO search_fts(rowid, folded) VALUES (new.rowid, new.folded);
       END;
       CREATE TRIGGER IF NOT EXISTS trg_search_docs_ad AFTER DELETE ON search_docs BEGIN
         INSERT INTO search_fts(search_fts, rowid, folded) VALUES ('delete', old.rowid, old.folded);
       END;
       CREATE TRIGGER IF NOT EXISTS trg_search_docs_au AFTER UPDATE OF folded ON search_docs BEGIN
         INSERT INTO search_fts(search_fts, rowid, folded) VALUES ('delete', old.rowid, old.folded);
         INSERT INTO search_fts(rowid, folded) VALUES (new.rowid, new.folded);
       END;`,
    ])
    if (title && !this.db.prepare('SELECT title FROM info').get()) {
      this.db.prepare('INSERT INTO info VALUES(?)').run(title)
      for (const dir of ['planning', 'manuscript', '.xuande/drafts', '.xuande/revisions'])
        mkdirSync(join(root, dir), { recursive: true })
      atomic(join(root, 'style.md'), '')
    }
    if (!opts?.lightOpen) {
      this.db.exec(
        "UPDATE runs SET status='interrupted',error='进程重启，可查看已有输出并重试' WHERE status IN ('queued','running');" +
          "UPDATE workflow_graphs SET status='interrupted',updated=" +
          String(Date.now()) +
          " WHERE status IN ('queued','running');" +
          "UPDATE workflow_nodes SET status='failed',error='进程重启' WHERE status='running';",
      )
      this.sync()
      this.manifest()
    }
  }
  get title() {
    return String(this.db.prepare('SELECT title FROM info').get()?.title)
  }
  rename(title: string) {
    this.db.prepare('UPDATE info SET title=?').run(title)
    this.manifest()
  }
  bookMeta(): {
    synopsis: string
    genre: string
    targetWords: number
    chapterTargetWords: number
    chapterWordTolerance: number
    locked: boolean
    lastChapterId: string
    lastChapterAt: number
    styleReferences: StyleReference[]
  } {
    const rows = this.db.prepare('SELECT key,value FROM book_meta').all() as {
      key: string
      value: string
    }[]
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]))
    const rawTol = Number(map.chapterWordTolerance)
    const chapterWordTolerance =
      Number.isFinite(rawTol) && rawTol >= 5 && rawTol <= 50 ? Math.round(rawTol) : 20
    let styleReferences: StyleReference[] = []
    if (map.styleReferences) {
      try {
        styleReferences = styleReferenceListSchema.parse(JSON.parse(map.styleReferences))
      } catch {
        styleReferences = []
      }
    }
    return {
      synopsis: map.synopsis ?? '',
      genre: map.genre ?? '',
      targetWords: Number(map.targetWords || 0) || 0,
      chapterTargetWords: Number(map.chapterTargetWords || 0) || 0,
      chapterWordTolerance,
      locked: map.locked === '1',
      lastChapterId: map.lastChapterId ?? '',
      lastChapterAt: Number(map.lastChapterAt || 0) || 0,
      styleReferences,
    }
  }
  touchChapter(cid: string, at = Date.now()) {
    const ch = this.chapter(cid)
    const ts = Math.max(0, Math.round(at))
    transaction(this.db, () => {
      this.db.prepare('INSERT OR REPLACE INTO book_meta VALUES(?,?)').run('lastChapterId', ch.id)
      this.db.prepare('INSERT OR REPLACE INTO book_meta VALUES(?,?)').run('lastChapterAt', String(ts))
    })
    return { lastChapterId: ch.id, lastChapterAt: ts }
  }
  saveBookMeta(input: {
    synopsis?: string
    genre?: string
    targetWords?: number
    chapterTargetWords?: number
    chapterWordTolerance?: number
    locked?: boolean
    styleReferences?: StyleReference[]
  }) {
    transaction(this.db, () => {
      if (input.synopsis !== undefined)
        this.db.prepare('INSERT OR REPLACE INTO book_meta VALUES(?,?)').run('synopsis', input.synopsis)
      if (input.genre !== undefined)
        this.db.prepare('INSERT OR REPLACE INTO book_meta VALUES(?,?)').run('genre', input.genre)
      if (input.targetWords !== undefined)
        this.db
          .prepare('INSERT OR REPLACE INTO book_meta VALUES(?,?)')
          .run('targetWords', String(Math.max(0, Math.round(input.targetWords))))
      if (input.chapterTargetWords !== undefined)
        this.db
          .prepare('INSERT OR REPLACE INTO book_meta VALUES(?,?)')
          .run('chapterTargetWords', String(Math.max(0, Math.round(input.chapterTargetWords))))
      if (input.chapterWordTolerance !== undefined)
        this.db
          .prepare('INSERT OR REPLACE INTO book_meta VALUES(?,?)')
          .run(
            'chapterWordTolerance',
            String(Math.min(50, Math.max(5, Math.round(input.chapterWordTolerance)))),
          )
      if (input.locked !== undefined)
        this.db
          .prepare('INSERT OR REPLACE INTO book_meta VALUES(?,?)')
          .run('locked', input.locked ? '1' : '0')
      if (input.styleReferences !== undefined) {
        const clean = styleReferenceListSchema.parse(input.styleReferences)
        this.db
          .prepare('INSERT OR REPLACE INTO book_meta VALUES(?,?)')
          .run('styleReferences', JSON.stringify(clean))
      }
    })
    return this.bookMeta()
  }
  setChapterTargetWords(cid: string, targetWords: number | null) {
    const ch = this.chapter(cid)
    const value = targetWords && targetWords > 0 ? Math.round(targetWords) : null
    this.db.prepare('UPDATE chapters SET targetWords=? WHERE id=?').run(value, ch.id)
    return value
  }
  archiveBatch(): { ids: string[]; first: string; last: string; created: number } | null {
    const row = this.db.prepare("SELECT value FROM book_meta WHERE key='lastArchiveBatch'").get() as
      | { value?: string }
      | undefined
    if (!row?.value) return null
    try {
      const parsed = JSON.parse(String(row.value)) as {
        ids?: unknown
        first?: unknown
        last?: unknown
        created?: unknown
      }
      const ids = Array.isArray(parsed.ids)
        ? parsed.ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : []
      if (!ids.length) return null
      return {
        ids,
        first: typeof parsed.first === 'string' ? parsed.first : '',
        last: typeof parsed.last === 'string' ? parsed.last : '',
        created: Number(parsed.created) || 0,
      }
    } catch {
      return null
    }
  }
  saveArchiveBatch(record: { ids: string[]; first: string; last: string; created: number }) {
    this.db
      .prepare('INSERT OR REPLACE INTO book_meta VALUES(?,?)')
      .run('lastArchiveBatch', JSON.stringify(record))
  }
  replaceArchiveBatchJob(oldId: string, nextId: string) {
    const current = this.archiveBatch()
    if (!current || !current.ids.includes(oldId)) return
    const nextIds = current.ids.map((x) => (x === oldId ? nextId : x))
    this.saveArchiveBatch({ ...current, ids: nextIds })
  }
  private fileSig(path: string): string | null {
    try {
      const st = statSync(path, { bigint: true })
      return `${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`
    } catch (err: any) {
      if (err?.code === 'ENOENT') return null
      throw err
    }
  }
  private chapterWordCount(ch: Chapter): number {
    const dp = this.draftPath(ch.id)
    const dSig = this.fileSig(dp)
    if (dSig !== null) {
      const key = 'd:' + dSig
      const cached = this.draftWordCountCache.get(ch.id)
      if (cached && cached.sig === key) return cached.count
      const saved = read(dp)
      const count = saved ? wordCount(String(JSON.parse(saved).text ?? '')) : 0
      this.draftWordCountCache.set(ch.id, { sig: key, count })
      return count
    }
    if (!ch.revision) {
      this.draftWordCountCache.delete(ch.id)
      return 0
    }
    const rp = join(this.meta, 'revisions', uid.parse(ch.revision) + '.md')
    const rSig = this.fileSig(rp)
    if (rSig === null) fail(409, '历史正文缺失，请从备份恢复对应版本')
    const key = 'r:' + ch.revision + ':' + rSig
    const cached = this.draftWordCountCache.get(ch.id)
    if (cached && cached.sig === key) return cached.count
    const count = wordCount(read(rp))
    this.draftWordCountCache.set(ch.id, { sig: key, count })
    return count
  }
  private chapterHasOutline(cid: string): boolean {
    const path = join(this.root, 'planning', 'chapter-outlines', uid.parse(cid) + '.md')
    const sig = this.fileSig(path)
    if (sig === null) {
      this.outlinePresenceCache.delete(cid)
      return false
    }
    const cached = this.outlinePresenceCache.get(cid)
    if (cached && cached.sig === sig) return cached.hasOutline
    const hasOutline = Boolean(read(path).trim())
    this.outlinePresenceCache.set(cid, { sig, hasOutline })
    return hasOutline
  }
  private countAssetFiles(dir: string): number {
    if (!existsSync(dir)) return 0
    let n = 0
    for (const file of readdirSync(dir)) {
      if (file.endsWith('.json') && uid.safeParse(file.slice(0, -5)).success) n++
    }
    return n
  }
  chapters() {
    return this.db.prepare('SELECT * FROM chapters ORDER BY position').all() as unknown as Chapter[]
  }
  chapterSummaries(precomputedFacts?: (RecordFact & { chapterTitle?: string })[]) {
    const list = this.chapters()
    const factsByCh = new Map<string, { total: number; pending: number }>()
    if (precomputedFacts) {
      for (const f of precomputedFacts) {
        const cur = factsByCh.get(f.chapter) ?? { total: 0, pending: 0 }
        cur.total++
        if (f.status === 'pending') cur.pending++
        factsByCh.set(f.chapter, cur)
      }
    } else {
      const factRows = this.db
        .prepare(
          `SELECT f.chapter AS chapter, COUNT(*) AS total,
                  SUM(CASE WHEN f.status='pending' THEN 1 ELSE 0 END) AS pending
           FROM facts f JOIN chapters c ON c.id=f.chapter
           WHERE f.revision='manual' OR (c.revision=f.revision AND c.archive='ready')
           GROUP BY f.chapter`,
        )
        .all() as { chapter: string; total: number; pending: number }[]
      for (const r of factRows) {
        factsByCh.set(String(r.chapter), { total: Number(r.total), pending: Number(r.pending ?? 0) })
      }
    }
    const openAnnRows = this.db
      .prepare("SELECT chapter, COUNT(*) AS n FROM annotations WHERE status IN ('open','accepted') GROUP BY chapter")
      .all() as { chapter: string; n: number }[]
    const openAnnByCh = new Map(openAnnRows.map((r) => [String(r.chapter), Number(r.n)]))
    return list.map((ch) => {
      const scenes = JSON.parse(ch.scenes) as Scene[]
      const counts = factsByCh.get(ch.id) ?? { total: 0, pending: 0 }
      const openAnnotationCount = openAnnByCh.get(ch.id) ?? 0
      return {
        ...ch,
        wordCount: this.chapterWordCount(ch),
        hasOutline: this.chapterHasOutline(ch.id),
        hasStoryboard: existsSync(this.storyboardPath(ch.id)),
        openAnnotationCount,
        sceneCount: scenes.length,
        factCount: counts.total,
        pendingFactCount: counts.pending,
      }
    })
  }
  volumes() {
    const stored = this.db
      .prepare('SELECT name,summary,position FROM volumes ORDER BY position,rowid')
      .all() as { name: string; summary: string; position: number }[]
    const map = new Map<string, { name: string; summary: string; position: number }>()
    for (const v of stored) map.set(v.name, v)
    let nextPos = stored.length
    for (const ch of this.chapters()) {
      if (!map.has(ch.volume)) map.set(ch.volume, { name: ch.volume, summary: '', position: nextPos++ })
    }
    return [...map.values()]
  }
  saveVolume(name: string, summary: string) {
    validateVolume(name)
    this.db
      .prepare(
        'INSERT INTO volumes(name,summary,position) VALUES(?,?,(SELECT COALESCE(MAX(position),0)+1 FROM volumes)) ON CONFLICT(name) DO UPDATE SET summary=excluded.summary',
      )
      .run(name, summary)
    return this.volumes()
  }
  renameVolume(oldName: string, newName: string) {
    validateVolume(newName)
    if (oldName === newName) return this.volumes()
    const affected = this.chapters().filter((c) => c.volume === oldName)
    for (const ch of affected) {
      const src = this.path(ch)
      const dst = join(this.root, 'manuscript', newName, ch.id + '.md')
      if (existsSync(src)) {
        mkdirSync(dirname(dst), { recursive: true })
        renameSync(src, dst)
      }
    }
    transaction(this.db, () => {
      const oldMeta = this.db
        .prepare('SELECT summary,position FROM volumes WHERE name=?')
        .get(oldName) as { summary: string; position: number } | undefined
      this.db.prepare('UPDATE chapters SET volume=? WHERE volume=?').run(newName, oldName)
      if (oldMeta) {
        this.db
          .prepare(
            "INSERT INTO volumes(name,summary,position) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET summary=CASE WHEN volumes.summary='' THEN excluded.summary ELSE volumes.summary END",
          )
          .run(newName, oldMeta.summary, oldMeta.position)
        this.db.prepare('DELETE FROM volumes WHERE name=?').run(oldName)
      }
    })
    this.checked.clear()
    this.manifest()
    return this.volumes()
  }
  moveChapterVolume(cid: string, newVolume: string) {
    validateVolume(newVolume)
    const ch = this.chapter(cid)
    if (ch.volume === newVolume) return ch
    const src = this.path(ch)
    const dst = join(this.root, 'manuscript', newVolume, ch.id + '.md')
    if (existsSync(src)) {
      mkdirSync(dirname(dst), { recursive: true })
      renameSync(src, dst)
    }
    transaction(this.db, () => {
      this.db.prepare('UPDATE chapters SET volume=? WHERE id=?').run(newVolume, ch.id)
      this.db
        .prepare(
          "INSERT OR IGNORE INTO volumes(name,summary,position) VALUES(?,'',(SELECT COALESCE(MAX(position),0)+1 FROM volumes))",
        )
        .run(newVolume)
    })
    this.checked.delete(ch.id)
    this.manifest()
    return this.chapter(cid)
  }
  private assertChapterIdle(ch: Chapter, prefix = '该章节') {
    const activeRun = this.db
      .prepare("SELECT id FROM runs WHERE chapter=? AND status IN ('queued','running') LIMIT 1")
      .get(ch.id)
    if (activeRun) fail(409, `${prefix}有正在进行的任务，请先取消后再删除`)
    const activeGraph = this.db
      .prepare("SELECT id FROM workflow_graphs WHERE chapter=? AND status IN ('queued','running') LIMIT 1")
      .get(ch.id)
    if (activeGraph) fail(409, `${prefix}有正在执行的工作流，请先取消后再删除`)
  }
  private deleteChapterCore(ch: Chapter): string[] {
    const manuscriptPath = this.path(ch)
    const draftPath = this.draftPath(ch.id)
    const outlinePath = join(this.root, 'planning', 'chapter-outlines', ch.id + '.md')
    const storyboardPath = this.storyboardPath(ch.id)
    const revs = this.db
      .prepare('SELECT id FROM revisions WHERE chapter=?')
      .all(ch.id) as { id: string }[]
    this.db.prepare('DELETE FROM calls WHERE run IN (SELECT id FROM runs WHERE chapter=?)').run(ch.id)
    this.db.prepare('DELETE FROM calls WHERE run IN (SELECT id FROM workflow_graphs WHERE chapter=?)').run(ch.id)
    this.db.prepare('DELETE FROM workflow_nodes WHERE graph_id IN (SELECT id FROM workflow_graphs WHERE chapter=?)').run(ch.id)
    this.db.prepare('DELETE FROM workflow_graphs WHERE chapter=?').run(ch.id)
    this.db.prepare('DELETE FROM runs WHERE chapter=?').run(ch.id)
    this.db.prepare('DELETE FROM dependencies WHERE chapter=?').run(ch.id)
    this.db.prepare('DELETE FROM asset_proposals WHERE chapter=?').run(ch.id)
    this.db.prepare('DELETE FROM asset_audit_log WHERE chapter=?').run(ch.id)
    this.db.prepare('DELETE FROM search_docs WHERE chapter=?').run(ch.id)
    this.db.prepare('DELETE FROM annotations WHERE chapter=?').run(ch.id)
    this.db.prepare("DELETE FROM editorial_decisions WHERE scope='chapter' AND scope_id=?").run(ch.id)
    this.db.prepare("DELETE FROM chief_messages WHERE scope='chapter' AND scope_id=?").run(ch.id)
    this.db.prepare('DELETE FROM facts WHERE chapter=?').run(ch.id)
    this.db.prepare('DELETE FROM scene_spans WHERE chapter=?').run(ch.id)
    this.db
      .prepare('DELETE FROM time_overrides WHERE revision IN (SELECT id FROM revisions WHERE chapter=?)')
      .run(ch.id)
    this.db.prepare('DELETE FROM pending WHERE chapter=?').run(ch.id)
    this.db.prepare('DELETE FROM revisions WHERE chapter=?').run(ch.id)
    this.db.prepare('DELETE FROM chapters WHERE id=?').run(ch.id)
    this.db.prepare("DELETE FROM book_meta WHERE key='lastChapterId' AND value=?").run(ch.id)
    return [
      manuscriptPath,
      draftPath,
      outlinePath,
      storyboardPath,
      ...revs.map((r) => join(this.meta, 'revisions', r.id + '.md')),
    ]
  }
  deleteChapter(cid: string) {
    const ch = this.chapter(cid)
    this.assertChapterIdle(ch)
    let filesToRemove: string[] = []
    transaction(this.db, () => {
      filesToRemove = this.deleteChapterCore(ch)
      const rest = this.chapters()
      rest.forEach((c, i) => this.db.prepare('UPDATE chapters SET position=? WHERE id=?').run(i + 1, c.id))
      if (ch.revision) this.invalidate(ch.position)
    })
    for (const p of filesToRemove) {
      if (existsSync(p)) unlinkSync(p)
    }
    this.checked.delete(ch.id)
    this.draftWordCountCache.delete(ch.id)
    this.outlinePresenceCache.delete(ch.id)
    this.manifest()
  }
  deleteChapters(cids: string[]) {
    const unique = [...new Set(cids.map((c) => uid.parse(c)))]
    if (!unique.length) return { deleted: 0 }
    const targets = unique.map((cid) => this.chapter(cid))
    for (const ch of targets) {
      this.assertChapterIdle(ch, `章节「${ch.title}」`)
    }
    let earliestFinalized = Infinity
    const filesToRemove: string[] = []
    transaction(this.db, () => {
      for (const ch of targets) {
        if (ch.revision) earliestFinalized = Math.min(earliestFinalized, ch.position)
        filesToRemove.push(...this.deleteChapterCore(ch))
      }
      const rest = this.chapters()
      const updPos = this.db.prepare('UPDATE chapters SET position=? WHERE id=?')
      rest.forEach((c, i) => updPos.run(i + 1, c.id))
      if (Number.isFinite(earliestFinalized)) this.invalidate(earliestFinalized)
    })
    for (const p of filesToRemove) {
      if (existsSync(p)) unlinkSync(p)
    }
    for (const ch of targets) {
      this.checked.delete(ch.id)
      this.draftWordCountCache.delete(ch.id)
      this.outlinePresenceCache.delete(ch.id)
    }
    this.manifest()
    return { deleted: targets.length }
  }
  deleteVolume(
    name: string,
    options: { mode?: 'empty' | 'move' | 'delete_chapters'; targetVolume?: string } = {},
  ) {
    const clean = name.trim()
    validateVolume(clean)
    if (!this.volumes().some((volume) => volume.name === clean)) fail(404, '分卷不存在')
    const verifyDirectory = (path: string) => {
      const entry = lstatSync(path, { throwIfNoEntry: false })
      if (entry && (!entry.isDirectory() || realpathSync(path) !== resolve(path)))
        fail(409, '分卷目录不是作品内的普通目录')
    }
    // Resolve the book root once so an intentionally linked data mount still works.
    const root = realpathSync(this.root)
    const manuscriptRoot = join(root, 'manuscript')
    verifyDirectory(manuscriptRoot)
    verifyDirectory(join(manuscriptRoot, clean))
    if (options.mode === 'move' && options.targetVolume) {
      const target = options.targetVolume.trim()
      validateVolume(target)
      verifyDirectory(join(manuscriptRoot, target))
    }
    const affected = this.chapters().filter((c) => c.volume === clean)
    for (const ch of affected) {
      this.assertChapterIdle(ch, `该分卷下章节「${ch.title}」`)
    }
    let movedChapters = 0
    let deletedChapters = 0
    if (affected.length > 0) {
      if (options.mode === 'move') {
        const target = (options.targetVolume ?? '').trim()
        if (!target || target === clean) fail(400, '请选择一个不同的目标分卷')
        validateVolume(target)
        for (const ch of affected) {
          this.moveChapterVolume(ch.id, target)
          movedChapters++
        }
        this.db
          .prepare(
            'INSERT INTO volumes(name,summary,position) VALUES(?,?,(SELECT COALESCE(MAX(position),0)+1 FROM volumes)) ON CONFLICT(name) DO NOTHING',
          )
          .run(target, '')
      } else if (options.mode === 'delete_chapters') {
        const res = this.deleteChapters(affected.map((c) => c.id))
        deletedChapters = res.deleted
      } else {
        fail(409, `分卷「${clean}」下仍有 ${affected.length} 章，请选择转移章节或连带删除`)
      }
    }
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM volumes WHERE name=?').run(clean)
      const rest = this.db
        .prepare('SELECT name FROM volumes ORDER BY position,rowid')
        .all() as { name: string }[]
      rest.forEach((v, i) => this.db.prepare('UPDATE volumes SET position=? WHERE name=?').run(i + 1, v.name))
    })
    const volDir = join(this.root, 'manuscript', clean)
    try {
      rmdirSync(volDir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error
    }
    this.checked.clear()
    this.manifest()
    return { deletedVolume: clean, movedChapters, deletedChapters }
  }
  autoSortVolumesAndChapters() {
    const vols = this.volumes()
    const sortedVols = vols
      .map((v, idx) => ({ v, key: volumeSortKey(v.name, idx) }))
      .sort((a, b) => compareSortKey(a.key, b.key))
      .map((x) => x.v)
    const volRank = new Map(sortedVols.map((v, idx) => [v.name, idx]))

    const chs = this.chapters()
    const sortedChs = chs
      .map((c, idx) => ({
        c,
        volIdx: volRank.get(c.volume) ?? sortedVols.length,
        key: chapterSortKey(c.title, idx),
      }))
      .sort((a, b) => a.volIdx - b.volIdx || compareSortKey(a.key, b.key))
      .map((x) => x.c)

    let movedChapters = 0
    let earliestFinalizedMove = Infinity
    sortedChs.forEach((c, idx) => {
      const nextPos = idx + 1
      if (c.position !== nextPos) {
        movedChapters++
        if (c.revision) earliestFinalizedMove = Math.min(earliestFinalizedMove, c.position, nextPos)
      }
    })

    transaction(this.db, () => {
      sortedVols.forEach((v, idx) => {
        this.db
          .prepare(
            'INSERT INTO volumes(name,summary,position) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET position=excluded.position',
          )
          .run(v.name, v.summary ?? '', idx + 1)
      })
      sortedChs.forEach((c, idx) => {
        this.db.prepare('UPDATE chapters SET position=? WHERE id=?').run(idx + 1, c.id)
      })
      if (earliestFinalizedMove < Infinity) this.invalidate(earliestFinalizedMove)
    })
    this.manifest()
    return {
      volumeCount: sortedVols.length,
      chapterCount: sortedChs.length,
      movedChapters,
    }
  }
  chapter(cid: string) {
    return (
      (this.db
        .prepare('SELECT * FROM chapters WHERE id=?')
        .get(uid.parse(cid)) as unknown as Chapter) || fail(404, '章节不存在')
    )
  }
  path(ch: Chapter) {
    return join(this.root, 'manuscript', ch.volume, ch.id + '.md')
  }
  revision(rid: string) {
    const path = join(this.meta, 'revisions', uid.parse(rid) + '.md')
    if (!existsSync(path)) fail(409, '历史正文缺失，请从备份恢复对应版本')
    return read(path)
  }
  draftPath(cid: string) {
    return join(this.meta, 'drafts', uid.parse(cid) + '.json')
  }
  draft(ch: Chapter): { text: string; base: string; version: string } {
    const saved = read(this.draftPath(ch.id))
    return saved
      ? JSON.parse(saved)
      : { text: ch.revision ? this.revision(ch.revision) : '', base: ch.revision, version: '' }
  }
  saveDraft(cid: string, text: string, base: string, expected: string) {
    this.sync(cid)
    const ch = this.chapter(cid)
    if (this.draft(ch).version !== expected || ch.revision !== base)
      fail(409, '正文或工作稿已更改，请比较后选择版本')
    const version = id()
    atomic(this.draftPath(cid), JSON.stringify({ text, base, version }))
    this.draftWordCountCache.delete(cid)
    return { text, base, version }
  }
  manifest() {
    atomic(
      join(this.root, 'book.yaml'),
      stringifyBookManifest({
        id: this.bookId,
        title: this.title,
        chapters: this.chapters().map((c) => ({
          id: c.id,
          title: c.title,
          volume: c.volume,
          file: 'manuscript/' + c.volume + '/' + c.id + '.md',
        })),
      }),
    )
  }
  private insertChapter(title: string, volume: string) {
    validateVolume(volume)
    const cid = id()
    this.db
      .prepare(
        'INSERT INTO chapters(id,title,volume,position) VALUES(?,?,?,(SELECT COALESCE(MAX(position),0)+1 FROM chapters))',
      )
      .run(cid, title, volume)
    this.db
      .prepare(
        "INSERT OR IGNORE INTO volumes(name,summary,position) VALUES(?,'',(SELECT COALESCE(MAX(position),0)+1 FROM volumes))",
      )
      .run(volume)
    return this.chapter(cid)
  }
  add(title: string, volume: string) {
    const chapter = this.insertChapter(title, volume)
    this.manifest()
    return chapter
  }
  import(volume: string, items: { title: string; text: string }[], request: string) {
    const digest = hash(JSON.stringify([volume, items]))
    const previous = this.db.prepare('SELECT digest,chapters FROM imports WHERE id=?').get(request)
    if (previous) {
      if (previous.digest !== digest) fail(409, '导入请求已处理，内容已变化')
      this.sync()
      this.manifest()
      return JSON.parse(String(previous.chapters)) as string[]
    }
    const ids = transaction(this.db, () => {
      const ids = items.map((item) => {
        const ch = this.insertChapter(item.title, volume)
        this.recordRevision(ch, item.text, 'import', true)
        return ch.id
      })
      this.db.prepare('INSERT INTO imports VALUES(?,?,?)').run(request, digest, JSON.stringify(ids))
      return ids
    })
    this.sync()
    this.manifest()
    return ids
  }
  reorder(ids: string[]) {
    const chapters = this.chapters()
    if (
      ids.length !== chapters.length ||
      new Set(ids).size !== ids.length ||
      chapters.some((c) => !ids.includes(c.id))
    )
      fail(409, '章序已变化，请刷新')
    const first = ids.findIndex((v, i) => v !== chapters[i].id)
    if (first < 0) return
    transaction(this.db, () => {
      ids.forEach((v, i) =>
        this.db.prepare('UPDATE chapters SET position=? WHERE id=?').run(i + 1, v),
      )
      this.invalidate(first + 1)
    })
    this.manifest()
  }
  invalidate(position: number) {
    this.db
      .prepare("UPDATE chapters SET archive='stale' WHERE position>=? AND revision<>''")
      .run(position)
  }
  snapshot(ch: Chapter, text: string, origin: string, write: boolean) {
    return transaction(this.db, () => this.recordRevision(ch, text, origin, write))
  }
  private recordRevision(ch: Chapter, text: string, origin: string, write: boolean) {
    const rid = id()
    atomic(join(this.meta, 'revisions', rid + '.md'), text)
    this.db
      .prepare('INSERT INTO revisions VALUES(?,?,?,?,?)')
      .run(rid, ch.id, hash(text), Date.now(), origin)
    this.invalidate(ch.position)
    this.db.prepare("UPDATE chapters SET revision=?,archive='pending' WHERE id=?").run(rid, ch.id)
    if (write)
      this.db.prepare('INSERT OR REPLACE INTO pending VALUES(?,?,?)').run(ch.id, ch.revision, rid)
    return rid
  }
  sync(cid?: string, opts?: { upToPosition?: number }) {
    const query = 'SELECT chapter,previous,revision FROM pending'
    const pendingRows = (cid
      ? this.db.prepare(query + ' WHERE chapter=?').all(cid)
      : this.db.prepare(query).all()) as {
      chapter: string
      previous: string
      revision: string
    }[]
    const pendingByCh = pendingRows.length
      ? new Map(pendingRows.map((p) => [p.chapter, p]))
      : null
    const targets = cid
      ? [this.chapter(cid)]
      : opts?.upToPosition !== undefined
        ? this.chapters().filter((c) => c.position <= opts.upToPosition!)
        : this.chapters()
    for (const ch of targets) {
      const path = this.path(ch)
      const stage = pendingByCh?.get(ch.id)
      // Finish a committed write after restart, preserving a competing external edit.
      if (stage) {
        const next = this.revision(String(stage.revision))
        const old = stage.previous ? this.revision(String(stage.previous)) : ''
        const external = read(path)
        if (external === old || external === next || !existsSync(path)) atomic(path, next)
        this.db.prepare('DELETE FROM pending WHERE chapter=?').run(ch.id)
      }
      let stat
      try {
        stat = statSync(path, { bigint: true })
      } catch (err: any) {
        if (err?.code === 'ENOENT') {
          if (ch.revision) fail(409, '手稿文件缺失，请从版本目录恢复：' + ch.title)
          continue
        }
        throw err
      }
      const signature = [stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size, ch.revision].join(':')
      if (this.checked.get(ch.id) === signature) continue
      const external = read(path)
      if (!ch.revision || hash(external) !== this.revHash(ch.revision)) {
        this.snapshot(ch, external, 'external', false)
        this.draftWordCountCache.delete(ch.id)
      }
      this.checked.set(ch.id, signature)
    }
  }
  syncUpTo(cid: string) {
    const ch = this.chapter(cid)
    this.sync(undefined, { upToPosition: ch.position })
  }
  reusableSceneSpans(
    cid: string,
    revision: string,
    textLength: number,
  ): Array<{ id: string; start: number; end: number; pov: string; time: string }> | null {
    if (!revision || textLength <= 0) return null
    const rows = this.db
      .prepare('SELECT id,start,end,pov,time FROM scene_spans WHERE chapter=? AND revision=? ORDER BY start ASC')
      .all(cid, revision) as Array<{
      id: string
      start: number
      end: number
      pov: string
      time: string
    }>
    if (!rows.length) return null
    const spans = rows.map((r) => ({
      id: String(r.id),
      start: Number(r.start),
      end: Number(r.end),
      pov: String(r.pov),
      time: String(r.time),
    }))
    if (spans[0].start < 0 || spans[0].start > 160) return null
    if (spans[spans.length - 1].end !== textLength) return null
    for (let i = 0; i < spans.length; i++) {
      if (spans[i].end <= spans[i].start) return null
      if (i > 0 && spans[i].start !== spans[i - 1].end) return null
    }
    return spans
  }
  revHash(rid: string) {
    return this.db.prepare('SELECT hash FROM revisions WHERE id=?').get(rid)?.hash
  }
  finalize(cid: string, text: string, base: string) {
    this.sync(cid)
    const ch = this.chapter(cid)
    if (ch.revision && this.revHash(ch.revision) === hash(text)) return ch.revision
    if (base !== ch.revision) fail(409, '定稿前正文已变化，请先比较版本')
    if (!text.trim()) fail(400, '正文为空')
    const rid = this.snapshot(ch, text, 'author', true)
    this.sync(cid)
    atomic(this.draftPath(cid), JSON.stringify({ text, base: rid, version: id() }))
    this.draftWordCountCache.delete(cid)
    return rid
  }
  details(cid: string) {
    this.sync(cid)
    const ch = this.chapter(cid)
    return {
      ...ch,
      outline: this.chapterOutline(cid),
      storyboard: this.storyboard(cid),
      scenes: JSON.parse(ch.scenes) as Scene[],
      text: ch.revision ? this.revision(ch.revision) : '',
      draft: this.draft(ch),
      history: this.db
        .prepare('SELECT id,created,origin FROM revisions WHERE chapter=? ORDER BY rowid DESC')
        .all(cid),
    }
  }
  earlier(cid: string) {
    const pos = this.chapter(cid).position
    return this.chapters().filter((c) => c.position < pos && c.revision)
  }
  sceneDays(cid: string, scenes: Pick<Scene, 'time'>[]) {
    const prev = this.earlier(cid).at(-1)
    // An undated opening still defines the origin of a relative chronology.
    const timeline = scenes.map((s, i) =>
      !prev && i === 0 && (!s.time.trim() || /未知|不详|不明/.test(s.time))
        ? { ...s, time: '开篇' }
        : s,
    )
    return dates(timeline, prev ? prev.endDay : 0)
  }
  facts(cid?: string): (RecordFact & { chapterTitle?: string })[] {
    const rows = this.db
      .prepare(
        `SELECT f.*, c.title AS chapterTitle FROM facts f JOIN chapters c ON c.id=f.chapter WHERE (f.revision='manual' OR (c.revision=f.revision AND c.archive='ready')) AND c.position<? ORDER BY c.position,f.rowid`,
      )
      .all(cid ? this.chapter(cid).position : 2147483647)
    return rows.map((r) => ({
      ...JSON.parse(String(r.data)),
      id: String(r.id),
      chapter: String(r.chapter),
      chapterTitle: String(r.chapterTitle),
      revision: String(r.revision),
      day: r.day === null ? null : Number(r.day),
      status: String(r.status),
      manual: String(r.revision) === 'manual',
    }))
  }
  chapterArchivedSpans(
    cid: string,
    revision: string,
  ): Array<{ id: string; start: number; end: number; pov: string; time: string; day: number | null }> {
    const rows = this.db
      .prepare(
        'SELECT id,start,end,pov,time,day FROM scene_spans WHERE chapter=? AND revision=? ORDER BY start ASC',
      )
      .all(uid.parse(cid), revision)
    return rows.map((r) => ({
      id: String(r.id),
      start: Number(r.start),
      end: Number(r.end),
      pov: String(r.pov),
      time: String(r.time),
      day: r.day === null ? null : Number(r.day),
    }))
  }
  chapterArchivedFacts(cid: string, revision: string): RecordFact[] {
    const rows = this.db
      .prepare(
        `SELECT id,chapter,revision,day,status,data
         FROM facts
         WHERE chapter=? AND (revision=? OR revision='manual') AND status!='rejected'
         ORDER BY rowid ASC`,
      )
      .all(uid.parse(cid), revision)
    return rows.map((r) => ({
      ...JSON.parse(String(r.data)),
      id: String(r.id),
      chapter: String(r.chapter),
      revision: String(r.revision),
      day: r.day === null ? null : Number(r.day),
      status: String(r.status),
      manual: String(r.revision) === 'manual',
    }))
  }
  addManualFact(input: {
    chapter: string
    kind: RecordFact['kind']
    subject: string
    key: string
    value: string
    evidence: string
    topics: string[]
    certainty: RecordFact['certainty']
    audience: RecordFact['audience']
    action: RecordFact['action']
    windowDays: number | null
    day?: number | null
  }) {
    const ch = this.chapter(input.chapter)
    const fid = id()
    const day = input.day !== undefined ? input.day : ch.endDay
    const record: RecordFact = {
      id: fid,
      chapter: ch.id,
      revision: 'manual',
      scene: id(),
      kind: input.kind,
      subject: input.subject,
      key: input.key,
      value: input.value,
      evidence: input.evidence || '作者手动登记',
      topics: input.topics,
      certainty: input.certainty,
      audience: input.audience,
      action: input.action,
      windowDays: input.windowDays,
      day,
      status: 'accepted',
      manual: true,
    }
    this.db
      .prepare('INSERT INTO facts VALUES(?,?,?,?,?,?)')
      .run(fid, ch.id, 'manual', day, 'accepted', JSON.stringify(record))
    return { ...record, chapterTitle: ch.title }
  }
  private getActiveFactRow(fid: string) {
    const r = this.db
      .prepare(
        `SELECT f.*, c.title AS chapterTitle, c.position AS chapterPos
         FROM facts f JOIN chapters c ON c.id=f.chapter
         WHERE f.id=? AND (f.revision='manual' OR (c.revision=f.revision AND c.archive='ready'))`,
      )
      .get(fid)
    if (!r) return null
    return {
      chapterPos: Number(r.chapterPos),
      fact: {
        ...JSON.parse(String(r.data)),
        id: String(r.id),
        chapter: String(r.chapter),
        chapterTitle: String(r.chapterTitle),
        revision: String(r.revision),
        day: r.day === null ? null : Number(r.day),
        status: String(r.status),
        manual: String(r.revision) === 'manual',
      } as RecordFact & { chapterTitle?: string },
    }
  }
  updateFact(
    fid: string,
    patch: Partial<{
      status: string
      kind: RecordFact['kind']
      subject: string
      key: string
      value: string
      evidence: string
      topics: string[]
      audience: RecordFact['audience']
      action: RecordFact['action']
      windowDays: number | null
    }>,
  ) {
    const found = this.getActiveFactRow(fid)
    if (!found) fail(404, '记录已失效')
    const f = found.fact
    const nextStatus = patch.status ?? f.status
    const nextData = {
      ...f,
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      ...(patch.subject !== undefined ? { subject: patch.subject } : {}),
      ...(patch.key !== undefined ? { key: patch.key } : {}),
      ...(patch.value !== undefined ? { value: patch.value } : {}),
      ...(patch.evidence !== undefined ? { evidence: patch.evidence } : {}),
      ...(patch.topics !== undefined ? { topics: patch.topics } : {}),
      ...(patch.audience !== undefined ? { audience: patch.audience } : {}),
      ...(patch.action !== undefined ? { action: patch.action } : {}),
      ...(patch.windowDays !== undefined ? { windowDays: patch.windowDays } : {}),
      status: nextStatus,
    }
    transaction(this.db, () => {
      this.db
        .prepare('UPDATE facts SET status=?,data=? WHERE id=?')
        .run(nextStatus, JSON.stringify(nextData), f.id)
      if (!f.manual) this.invalidate(found.chapterPos + 1)
    })
    return nextData
  }
  batchUpdateFactsStatus(ids: string[], status: 'accepted' | 'rejected'): number {
    const unique = [...new Set(ids)]
    if (!unique.length) return 0
    const placeholders = unique.map(() => '?').join(',')
    const rows = this.db
      .prepare(
        `SELECT f.*, c.title AS chapterTitle, c.position AS chapterPos
         FROM facts f JOIN chapters c ON c.id=f.chapter
         WHERE f.id IN (${placeholders}) AND (f.revision='manual' OR (c.revision=f.revision AND c.archive='ready'))`,
      )
      .all(...unique)
    if (!rows.length) return 0
    const stmt = this.db.prepare('UPDATE facts SET status=?,data=? WHERE id=?')
    let minInvalidPos = Infinity
    transaction(this.db, () => {
      for (const r of rows) {
        const manual = String(r.revision) === 'manual'
        const nextData = {
          ...JSON.parse(String(r.data)),
          id: String(r.id),
          chapter: String(r.chapter),
          chapterTitle: String(r.chapterTitle),
          revision: String(r.revision),
          day: r.day === null ? null : Number(r.day),
          status,
          manual,
        }
        stmt.run(status, JSON.stringify(nextData), String(r.id))
        if (!manual) minInvalidPos = Math.min(minInvalidPos, Number(r.chapterPos) + 1)
      }
      if (minInvalidPos < Infinity) this.invalidate(minInvalidPos)
    })
    return rows.length
  }
  deleteFact(fid: string) {
    const row = this.db.prepare('SELECT id,chapter,revision FROM facts WHERE id=?').get(fid) as
      | { id: string; chapter: string; revision: string }
      | undefined
    if (!row) fail(404, '记录不存在')
    if (row.revision !== 'manual') fail(400, '归档提取的记录请使用“排除”，仅手动登记的记录支持删除')
    this.db.prepare('DELETE FROM facts WHERE id=?').run(fid)
  }
  deps(cid: string) {
    return this.db.prepare('SELECT * FROM dependencies WHERE chapter=?').all(cid)
  }
  chapterOutline(cid: string) {
    return read(join(this.root, 'planning', 'chapter-outlines', uid.parse(cid) + '.md'))
  }
  saveOutline(cid: string, text: string, base: string) {
    this.chapter(cid)
    const current = this.chapterOutline(cid)
    if (current === text) return
    if (hash(current) !== base) fail(409, '小纲已被修改，请重新打开核对')
    atomic(join(this.root, 'planning', 'chapter-outlines', cid + '.md'), text)
    this.outlinePresenceCache.delete(cid)
  }
  characters() {
    const dir = join(this.root, 'planning', 'characters')
    if (!existsSync(dir)) {
      this.characterCache.clear()
      return []
    }
    const seen = new Set<string>()
    const list: (CharacterProfile & { id: string; version: string })[] = []
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue
      const cardId = file.slice(0, -5)
      if (!uid.safeParse(cardId).success) continue
      const full = join(dir, file)
      const sig = this.fileSig(full)
      if (sig === null) continue
      seen.add(cardId)
      const cached = this.characterCache.get(cardId)
      if (cached && cached.sig === sig) {
        list.push(cached.card)
        continue
      }
      const raw = read(full)
      const card = {
        ...characterSchema.parse(JSON.parse(raw)),
        id: cardId,
        version: hash(raw),
      }
      this.characterCache.set(cardId, { sig, card })
      list.push(card)
    }
    for (const key of this.characterCache.keys()) {
      if (!seen.has(key)) this.characterCache.delete(key)
    }
    return list.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }
  saveCharacter(
    cardId: string,
    fields: CharacterProfile,
    expected: string,
    opts?: { trackManual?: boolean },
  ) {
    const path = join(this.root, 'planning', 'characters', uid.parse(cardId) + '.json')
    const current = read(path)
    let toSave: CharacterProfile = fields
    if (opts?.trackManual) {
      const prev: CharacterProfile | null = current ? characterSchema.parse(JSON.parse(current)) : null
      const manual = new Set<string>(prev?._meta?.manualFields ?? fields._meta?.manualFields ?? [])
      const trackable = [
        'name',
        'aliases',
        'role',
        'faction',
        'status',
        'tags',
        'identity',
        'appearance',
        'personality',
        'motivation',
        'relationships',
        'background',
        'customFields',
      ] as const
      for (const k of trackable) {
        const nextVal = fields[k]
        const prevVal = prev ? prev[k] : undefined
        const changed = prev
          ? JSON.stringify(nextVal) !== JSON.stringify(prevVal)
          : Array.isArray(nextVal)
            ? nextVal.length > 0
            : typeof nextVal === 'string'
              ? nextVal.trim().length > 0
              : false
        if (changed) manual.add(k)
      }
      toSave = {
        ...fields,
        _meta: {
          ...(prev?._meta ?? {}),
          ...(fields._meta ?? {}),
          manualFields: [...manual],
        },
      }
    }
    const raw = JSON.stringify(toSave, null, 2)
    if (raw !== current) {
      if ((current ? hash(current) : '') !== expected) fail(409, '人物卡已被修改，请重新打开核对')
      atomic(path, raw)
      this.characterCache.delete(cardId)
    }
    return { ...toSave, id: cardId, version: hash(raw) }
  }
  deleteCharacter(cardId: string) {
    const path = join(this.root, 'planning', 'characters', uid.parse(cardId) + '.json')
    if (!existsSync(path)) fail(404, '人物卡不存在')
    unlinkSync(path)
    this.characterCache.delete(cardId)
  }
  lore() {
    const dir = join(this.root, 'planning', 'lore')
    if (!existsSync(dir)) {
      this.loreCache.clear()
      return []
    }
    const seen = new Set<string>()
    const list: (LoreProfile & { id: string; version: string })[] = []
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue
      const entryId = file.slice(0, -5)
      if (!uid.safeParse(entryId).success) continue
      const full = join(dir, file)
      const sig = this.fileSig(full)
      if (sig === null) continue
      seen.add(entryId)
      const cached = this.loreCache.get(entryId)
      if (cached && cached.sig === sig) {
        list.push(cached.entry)
        continue
      }
      const raw = read(full)
      const entry = {
        ...loreSchema.parse(JSON.parse(raw)),
        id: entryId,
        version: hash(raw),
      }
      this.loreCache.set(entryId, { sig, entry })
      list.push(entry)
    }
    for (const key of this.loreCache.keys()) {
      if (!seen.has(key)) this.loreCache.delete(key)
    }
    return list.sort(
      (a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title, 'zh-CN'),
    )
  }
  saveLore(
    entryId: string,
    fields: LoreProfile,
    expected: string,
    opts?: { trackManual?: boolean },
  ) {
    const path = join(this.root, 'planning', 'lore', uid.parse(entryId) + '.json')
    const current = read(path)
    let toSave: LoreProfile = fields
    if (opts?.trackManual) {
      const prev: LoreProfile | null = current ? loreSchema.parse(JSON.parse(current)) : null
      const manual = new Set<string>(prev?._meta?.manualFields ?? fields._meta?.manualFields ?? [])
      const trackable = [
        'title',
        'category',
        'aliases',
        'tags',
        'summary',
        'content',
        'relatedCharacters',
        'visibility',
      ] as const
      for (const k of trackable) {
        const nextVal = fields[k]
        const prevVal = prev ? prev[k] : undefined
        const changed = prev
          ? JSON.stringify(nextVal) !== JSON.stringify(prevVal)
          : Array.isArray(nextVal)
            ? nextVal.length > 0
            : typeof nextVal === 'string'
              ? nextVal.trim().length > 0
              : false
        if (changed) manual.add(k)
      }
      toSave = {
        ...fields,
        _meta: {
          ...(prev?._meta ?? {}),
          ...(fields._meta ?? {}),
          manualFields: [...manual],
        },
      }
    }
    const raw = JSON.stringify(toSave, null, 2)
    if (raw !== current) {
      if ((current ? hash(current) : '') !== expected) fail(409, '词条已被修改，请重新打开核对')
      atomic(path, raw)
      this.loreCache.delete(entryId)
    }
    return { ...toSave, id: entryId, version: hash(raw) }
  }
  deleteLore(entryId: string) {
    const path = join(this.root, 'planning', 'lore', uid.parse(entryId) + '.json')
    if (!existsSync(path)) fail(404, '词条不存在')
    unlinkSync(path)
    this.loreCache.delete(entryId)
  }
  timeline() {
    const chapters = this.chapters()
    const allFacts = this.facts()
    const factsByChapter = new Map<string, (RecordFact & { chapterTitle?: string })[]>()
    for (const f of allFacts) {
      if (f.status === 'rejected') continue
      const list = factsByChapter.get(f.chapter)
      if (list) list.push(f)
      else factsByChapter.set(f.chapter, [f])
    }
    const revs = chapters.map((c) => c.revision).filter(Boolean)
    const spansByRev = new Map<
      string,
      { id: string; pov: string; time: string; day: number | null; start: number; end: number }[]
    >()
    if (revs.length) {
      const placeholders = revs.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          `SELECT revision,id,pov,time,day,start,end FROM scene_spans WHERE revision IN (${placeholders}) ORDER BY start`,
        )
        .all(...revs) as {
        revision: string
        id: string
        pov: string
        time: string
        day: number | null
        start: number
        end: number
      }[]
      for (const r of rows) {
        const rev = String(r.revision)
        const item = {
          id: String(r.id),
          pov: String(r.pov),
          time: String(r.time),
          day: r.day === null ? null : Number(r.day),
          start: Number(r.start),
          end: Number(r.end),
        }
        const list = spansByRev.get(rev)
        if (list) list.push(item)
        else spansByRev.set(rev, [item])
      }
    }
    return chapters.map((ch) => {
      const spans = ch.revision ? (spansByRev.get(ch.revision) ?? []) : []
      const chFacts = factsByChapter.get(ch.id) ?? []
      const planned = JSON.parse(ch.scenes) as Scene[]
      return {
        chapterId: ch.id,
        title: ch.title,
        volume: ch.volume,
        position: ch.position,
        archive: ch.archive,
        revision: ch.revision,
        endDay: ch.endDay,
        wordCount: this.chapterWordCount(ch),
        spans,
        plannedCount: planned.length,
        facts: chFacts,
      }
    })
  }
  search(rawQuery: string) {
    const q = rawQuery.trim()
    if (!q) return []
    const needle = q.toLowerCase()
    type Kind = 'chapter' | 'outline' | 'character' | 'lore' | 'fact' | 'note'
    type Entry = { kind: Kind; id: string; title: string; subtitle: string; chapter?: string; section?: string }
    const previous = new Map(
      this.db
        .prepare('SELECT kind,id,signature,seq,title,subtitle FROM search_docs')
        .all()
        .map((row) => [row.kind + '/' + row.id, row]),
    )
    const toUpsert: Array<{ entry: Entry; signature: string; seq: number; body: string; folded: string }> = []
    const toMove: Array<{ seq: number; title: string; subtitle: string; kind: Kind; id: string }> = []
    let seq = 0
    const index = (entry: Entry, signature: string, content: () => string) => {
      const key = entry.kind + '/' + entry.id
      const old = previous.get(key)
      previous.delete(key)
      seq++
      if (old?.signature === signature) {
        if (old.seq !== seq || old.title !== entry.title || old.subtitle !== entry.subtitle) {
          toMove.push({ seq, title: entry.title, subtitle: entry.subtitle, kind: entry.kind, id: entry.id })
        }
        return
      }
      const body = content()
      toUpsert.push({ entry, signature, seq, body, folded: body.toLowerCase() })
    }
    const signature = (path: string) => {
      const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
      return stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : ''
    }
    for (const ch of this.chapters()) {
      const entry = { id: ch.id, chapter: ch.id, title: ch.title }
      index(
        { ...entry, kind: 'chapter', subtitle: ch.volume + ' · 正文' },
        signature(this.draftPath(ch.id)) + '/' + ch.revision + '/' + ch.volume + '/' + ch.title,
        () => `${ch.volume} ${ch.title}\n${this.draft(ch).text}`,
      )
      const outline = join(this.root, 'planning', 'chapter-outlines', ch.id + '.md')
      index({ ...entry, kind: 'outline', subtitle: ch.volume + ' · 章节小纲' }, signature(outline), () => read(outline))
    }
    for (const c of this.characters()) {
      index(
        { kind: 'character', id: c.id, title: c.name, subtitle: c.identity || '人物档案' },
        c.version,
        () =>
          [
            c.name,
            ...c.aliases,
            c.faction,
            c.identity,
            c.appearance,
            c.personality,
            c.motivation,
            c.relationships,
            c.background,
            ...(c.customFields ?? []).flatMap((f) => [f.label, f.value]),
          ]
            .filter(Boolean)
            .join(' · '),
      )
    }
    const categories: Record<string, string> = {
      location: '地点地理',
      faction: '势力组织',
      item: '重要道具',
      rule: '世界规则',
      term: '专有名词',
      plot: '伏笔与暗线',
      other: '其他词条',
    }
    for (const l of this.lore()) {
      index(
        { kind: 'lore', id: l.id, title: l.title, subtitle: '词条百科 · ' + (categories[l.category] ?? l.category) },
        l.version,
        () => [l.title, ...l.aliases, ...l.tags, l.summary, l.content].filter(Boolean).join(' · '),
      )
    }
    for (const f of this.facts()) {
      const body = [f.subject, f.key, f.value, f.evidence].filter(Boolean).join(' · ')
      index(
        {
          kind: 'fact',
          id: f.id,
          chapter: f.chapter,
          title: f.subject + ' · ' + f.key,
          subtitle: (f.chapterTitle ?? '正史') + ' · ' + f.value,
        },
        hash(body),
        () => body,
      )
    }
    const notes = { world: '世界观', outline: '全书大纲', characters: '原有人物设定', notes: '作者笔记', style: '作品文风' }
    for (const [key, title] of Object.entries(notes)) {
      const path = key === 'style' ? join(this.root, 'style.md') : join(this.root, 'planning', key + '.md')
      index({ kind: 'note', id: key, section: key, title, subtitle: '作品设定' }, signature(path), () => read(path))
    }

    if (toUpsert.length || toMove.length || previous.size) {
      const upsert = this.db.prepare(`INSERT INTO search_docs(kind,id,signature,seq,title,subtitle,chapter,section,body,folded)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET signature=excluded.signature,
        seq=excluded.seq,title=excluded.title,subtitle=excluded.subtitle,chapter=excluded.chapter,
        section=excluded.section,body=excluded.body,folded=excluded.folded`)
      const move = this.db.prepare('UPDATE search_docs SET seq=?,title=?,subtitle=? WHERE kind=? AND id=?')
      const remove = this.db.prepare('DELETE FROM search_docs WHERE kind=? AND id=?')
      transaction(this.db, () => {
        for (const item of toUpsert) {
          const { entry, signature: sig, seq: itemSeq, body, folded } = item
          upsert.run(
            entry.kind,
            entry.id,
            sig,
            itemSeq,
            entry.title,
            entry.subtitle,
            entry.chapter ?? null,
            entry.section ?? null,
            body,
            folded,
          )
        }
        for (const m of toMove) {
          move.run(m.seq, m.title, m.subtitle, m.kind, m.id)
        }
        for (const row of previous.values()) {
          remove.run(row.kind, row.id)
        }
      })
    }

    // Support multi-term queries (space-separated AND) with FTS5 external-content BM25 ranking
    const terms = needle.split(/\s+/).filter(Boolean)
    const allFtsReady = terms.length > 0 && terms.every((t) => Array.from(t).length >= 3)
    let matchedRows: Record<string, unknown>[]
    if (allFtsReady) {
      try {
        const ftsExpr = terms.map((t) => '"' + t.replaceAll('"', '""') + '"').join(' AND ')
        matchedRows = this.db
          .prepare(
            `SELECT d.* FROM search_fts f
             JOIN search_docs d ON d.rowid=f.rowid
             WHERE f.folded MATCH ?
             ORDER BY bm25(search_fts), d.seq LIMIT 80`,
          )
          .all(ftsExpr) as Record<string, unknown>[]
      } catch {
        const where = terms.map(() => 'instr(folded,?)>0').join(' AND ')
        matchedRows = this.db
          .prepare(`SELECT * FROM search_docs WHERE ${where} ORDER BY seq LIMIT 80`)
          .all(...terms) as Record<string, unknown>[]
      }
    } else {
      const where = terms.map(() => 'instr(folded,?)>0').join(' AND ')
      matchedRows = this.db
        .prepare(`SELECT * FROM search_docs WHERE ${where} ORDER BY seq LIMIT 80`)
        .all(...terms) as Record<string, unknown>[]
    }

    const firstTerm = terms[0] ?? needle
    return matchedRows.map((row) => {
      const body = String(row.body)
      const folded = String(row.folded)
      let idx = folded.indexOf(needle)
      let matchLen = q.length
      if (idx < 0) {
        idx = folded.indexOf(firstTerm)
        matchLen = firstTerm.length
      }
      const safeIdx = idx >= 0 ? idx : 0
      const start = Math.max(0, safeIdx - 36)
      const end = Math.min(body.length, safeIdx + matchLen + 54)
      return {
        type: row.kind as Kind,
        id: String(row.id),
        title: String(row.title),
        subtitle: String(row.subtitle),
        chapterId: row.chapter === null ? undefined : String(row.chapter),
        section: row.section === null ? undefined : String(row.section),
        snippet: (start ? '…' : '') + body.slice(start, end).replace(/\s+/g, ' ') + (end < body.length ? '…' : ''),
        matchText: idx >= 0 ? body.slice(idx, idx + matchLen) : q,
      }
    })
  }
  exportBook(format: 'md' | 'txt') {
    const meta = this.bookMeta()
    const chapters = this.chapters()
    const volumes = new Map<string, Chapter[]>()
    for (const ch of chapters) {
      if (!volumes.has(ch.volume)) volumes.set(ch.volume, [])
      volumes.get(ch.volume)!.push(ch)
    }
    const out: string[] = []
    if (format === 'md') {
      out.push('# ' + this.title)
      if (meta.genre) out.push('\n> 题材：' + meta.genre)
      if (meta.synopsis) out.push('\n' + meta.synopsis)
      for (const [vol, list] of volumes) {
        out.push('\n\n## ' + vol)
        for (const ch of list) {
          out.push('\n### ' + ch.title + '\n\n' + this.draft(ch).text.trim())
        }
      }
    } else {
      out.push(this.title)
      if (meta.synopsis) out.push('\n' + meta.synopsis)
      for (const [vol, list] of volumes) {
        out.push('\n\n====================\n' + vol + '\n====================')
        for (const ch of list) {
          out.push('\n\n' + ch.title + '\n\n' + this.draft(ch).text.trim())
        }
      }
    }
    return out.join('\n').trim() + '\n'
  }
  private mapProposalRow(r: Record<string, unknown>, chapterTitle: string): AssetProposal {
    return {
      id: String(r.id),
      kind: String(r.kind) as AssetProposal['kind'],
      mode: String(r.mode) as AssetProposal['mode'],
      targetId: String(r.target_id),
      chapter: String(r.chapter),
      chapterTitle,
      reason: String(r.reason),
      evidence: String(r.evidence),
      status: String(r.status) as AssetProposal['status'],
      data: normalizeProposalData(
        String(r.kind) as AssetProposal['kind'],
        JSON.parse(String(r.data)) as Record<string, unknown>,
        String(r.mode) === 'update',
      ),
      created: Number(r.created),
    }
  }
  getProposal(pid: string): AssetProposal | null {
    const r = this.db
      .prepare(
        'SELECT p.*, c.title AS chapterTitle FROM asset_proposals p LEFT JOIN chapters c ON c.id=p.chapter WHERE p.id=?',
      )
      .get(uid.parse(pid)) as Record<string, unknown> | undefined
    return r ? this.mapProposalRow(r, String(r.chapterTitle ?? '')) : null
  }
  proposals(status?: string): AssetProposal[] {
    const chapters = new Map(this.chapters().map((c) => [c.id, c.title]))
    const rows = status
      ? this.db
          .prepare('SELECT * FROM asset_proposals WHERE status=? ORDER BY created DESC,rowid DESC')
          .all(status)
      : this.db
          .prepare(
            "SELECT * FROM asset_proposals ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'accepted' THEN 1 ELSE 2 END, created DESC, rowid DESC",
          )
          .all()
    return rows.map((r) => this.mapProposalRow(r as Record<string, unknown>, chapters.get(String(r.chapter)) ?? ''))
  }
  addProposal(input: {
    kind: 'character' | 'lore'
    mode?: 'create' | 'update'
    chapter: string
    reason: string
    evidence?: string
    data: Record<string, unknown>
  }): AssetProposal {
    const ch = this.chapter(input.chapter)
    const rawLabel =
      input.kind === 'character'
        ? String(input.data.name ?? input.data.title ?? '').trim()
        : String(input.data.title ?? input.data.name ?? '').trim()
    if (!rawLabel) fail(400, input.kind === 'character' ? '人物提案缺少姓名' : '词条提案缺少名称')

    // Match existing asset automatically to determine create vs update & targetId.
    let targetId = ''
    let mode: 'create' | 'update' = input.mode ?? 'create'
    if (input.kind === 'character') {
      const existing = this.characters().find(
        (c) => c.name === rawLabel || c.aliases.includes(rawLabel),
      )
      if (existing) {
        targetId = existing.id
        mode = 'update'
      } else {
        mode = 'create'
      }
    } else {
      const existing = this.lore().find(
        (l) => l.title === rawLabel || l.aliases.includes(rawLabel),
      )
      if (existing) {
        targetId = existing.id
        mode = 'update'
      } else {
        mode = 'create'
      }
    }
    const normalizedData = normalizeProposalData(input.kind, input.data, mode === 'update')
    const labelName = rawLabel

    // Deduplicate pending proposals with the same kind & name/title.
    const pendingSameKind = this.db
      .prepare("SELECT * FROM asset_proposals WHERE status='pending' AND kind=? ORDER BY created DESC,rowid DESC")
      .all(input.kind) as Record<string, unknown>[]
    let dup: AssetProposal | undefined
    for (const row of pendingSameKind) {
      const mapped = this.mapProposalRow(row, ch.title)
      const existingLabel =
        mapped.kind === 'character' ? String(mapped.data.name ?? '').trim() : String(mapped.data.title ?? '').trim()
      if (existingLabel === labelName) {
        dup = mapped
        break
      }
    }
    if (dup) {
      const merged = normalizeProposalData(input.kind, { ...dup.data, ...normalizedData }, mode === 'update')
      const now = Date.now()
      this.db
        .prepare('UPDATE asset_proposals SET mode=?,target_id=?,reason=?,evidence=?,data=?,created=? WHERE id=?')
        .run(
          mode,
          targetId,
          input.reason,
          input.evidence ?? dup.evidence,
          JSON.stringify(merged),
          now,
          dup.id,
        )
      return this.getProposal(dup.id)!
    }

    const pid = id()
    const now = Date.now()
    this.db
      .prepare('INSERT INTO asset_proposals VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(
        pid,
        input.kind,
        mode,
        targetId,
        ch.id,
        input.reason,
        input.evidence ?? '',
        'pending',
        JSON.stringify(normalizedData),
        now,
      )
    return {
      id: pid,
      kind: input.kind,
      mode,
      targetId,
      chapter: ch.id,
      chapterTitle: ch.title,
      reason: input.reason,
      evidence: input.evidence ?? '',
      status: 'pending',
      data: normalizedData,
      created: now,
    }
  }
  acceptProposal(pid: string, overrideData?: Record<string, unknown>) {
    const prop = this.getProposal(pid)
    if (!prop) fail(404, '资产提案不存在')
    const raw = normalizeProposalData(prop.kind, { ...prop.data, ...(overrideData ?? {}) })
    let saved: unknown
    if (prop.kind === 'character') {
      const chars = this.characters()
      const existing =
        (prop.targetId && chars.find((c) => c.id === prop.targetId)) ||
        chars.find(
          (c) =>
            c.name === String(raw.name ?? '').trim() ||
            c.aliases.includes(String(raw.name ?? '').trim()),
        )
      if (existing) {
        const patch = normalizeProposalData(prop.kind, { ...prop.data, ...(overrideData ?? {}) }, true)
        const merged = characterSchema.parse({
          ...existing,
          ...Object.fromEntries(
            Object.entries(patch).filter(([, v]) =>
              Array.isArray(v) ? v.length > 0 : typeof v === 'string' ? v.trim().length > 0 : v !== undefined,
            ),
          ),
          aliases: [...new Set([...existing.aliases, ...(Array.isArray(raw.aliases) ? raw.aliases.map(String) : [])])],
          tags: [...new Set([...existing.tags, ...(Array.isArray(raw.tags) ? raw.tags.map(String) : [])])],
          customFields: mergeCharacterCustomFields(
            existing.customFields,
            Array.isArray(patch.customFields) ? (patch.customFields as CharacterCustomField[]) : [],
            true,
          ),
        })
        saved = this.saveCharacter(existing.id, merged, existing.version)
      } else {
        const fields = characterSchema.parse(raw)
        saved = this.saveCharacter(id(), fields, '')
      }
    } else {
      const entries = this.lore()
      const existing =
        (prop.targetId && entries.find((l) => l.id === prop.targetId)) ||
        entries.find(
          (l) =>
            l.title === String(raw.title ?? '').trim() ||
            l.aliases.includes(String(raw.title ?? '').trim()),
        )
      if (existing) {
        const patch = normalizeProposalData(prop.kind, { ...prop.data, ...(overrideData ?? {}) }, true)
        const merged = loreSchema.parse({
          ...existing,
          ...Object.fromEntries(
            Object.entries(patch).filter(([, v]) =>
              Array.isArray(v) ? v.length > 0 : typeof v === 'string' ? v.trim().length > 0 : v !== undefined,
            ),
          ),
          aliases: [...new Set([...existing.aliases, ...(Array.isArray(raw.aliases) ? raw.aliases.map(String) : [])])],
          tags: [...new Set([...existing.tags, ...(Array.isArray(raw.tags) ? raw.tags.map(String) : [])])],
          relatedCharacters: [
            ...new Set([
              ...existing.relatedCharacters,
              ...(Array.isArray(raw.relatedCharacters) ? raw.relatedCharacters.map(String) : []),
            ]),
          ],
        })
        saved = this.saveLore(existing.id, merged, existing.version)
      } else {
        const fields = loreSchema.parse(raw)
        saved = this.saveLore(id(), fields, '')
      }
    }
    this.db.prepare("UPDATE asset_proposals SET status='accepted',data=? WHERE id=?").run(JSON.stringify(raw), prop.id)
    return { proposal: { ...prop, status: 'accepted' as const, data: raw }, saved }
  }
  dismissProposal(pid: string) {
    const res = this.db.prepare("UPDATE asset_proposals SET status='dismissed' WHERE id=?").run(uid.parse(pid))
    if (!res.changes) fail(404, '资产提案不存在')
  }
  deleteProposal(pid: string) {
    const res = this.db.prepare('DELETE FROM asset_proposals WHERE id=?').run(uid.parse(pid))
    if (!res.changes) fail(404, '资产提案不存在')
  }
  stats(precomputed?: {
    chapters?: ReturnType<Book['chapterSummaries']>
    facts?: (RecordFact & { chapterTitle?: string })[]
    characterCount?: number
    loreCount?: number
  }) {
    let acceptedCount = 0
    let pendingCount = 0
    let activeThreads = 0
    if (precomputed?.facts) {
      for (const f of precomputed.facts) {
        if (f.status === 'accepted') {
          acceptedCount++
          if (f.action !== 'end' && (f.kind === 'disclosure' || f.kind === 'open_action'))
            activeThreads++
        } else if (f.status === 'pending') {
          pendingCount++
        }
      }
    } else {
      const agg = this.db
        .prepare(
          `SELECT
             SUM(CASE WHEN f.status='accepted' THEN 1 ELSE 0 END) AS accepted,
             SUM(CASE WHEN f.status='pending' THEN 1 ELSE 0 END) AS pending,
             SUM(CASE WHEN f.status='accepted'
                       AND COALESCE(json_extract(f.data,'$.action'),'set') <> 'end'
                       AND json_extract(f.data,'$.kind') IN ('disclosure','open_action')
                      THEN 1 ELSE 0 END) AS activeThreads
           FROM facts f JOIN chapters c ON c.id=f.chapter
           WHERE f.revision='manual' OR (c.revision=f.revision AND c.archive='ready')`,
        )
        .get() as { accepted?: number | null; pending?: number | null; activeThreads?: number | null } | undefined
      acceptedCount = Number(agg?.accepted ?? 0)
      pendingCount = Number(agg?.pending ?? 0)
      activeThreads = Number(agg?.activeThreads ?? 0)
    }
    const pendingProposals = Number(
      this.db.prepare("SELECT COUNT(*) AS n FROM asset_proposals WHERE status='pending'").get()?.n ?? 0,
    )
    const chapters = precomputed?.chapters ?? this.chapters().map((ch) => ({
      ...ch,
      wordCount: this.chapterWordCount(ch),
    }))
    let totalWords = 0
    let finalizedCount = 0
    let readyCount = 0
    let staleCount = 0
    for (const c of chapters) {
      totalWords += c.wordCount
      if (c.revision) finalizedCount++
      if (c.archive === 'ready') readyCount++
      else if (c.archive === 'stale') staleCount++
    }
    return {
      totalWords,
      chapterCount: chapters.length,
      finalizedCount,
      readyCount,
      staleCount,
      characterCount:
        precomputed?.characterCount ??
        this.countAssetFiles(join(this.root, 'planning', 'characters')),
      loreCount:
        precomputed?.loreCount ?? this.countAssetFiles(join(this.root, 'planning', 'lore')),
      acceptedFacts: acceptedCount,
      pendingFacts: pendingCount,
      activeThreads,
      pendingProposals,
    }
  }
  pruneRuns(cid: string, keepRuns = 100, keepCallDetails = 30) {
    // Drop bulky prompt/material logs for older runs while retaining recent inspection history.
    this.db
      .prepare(
        `DELETE FROM calls WHERE run IN (
           SELECT id FROM runs WHERE chapter=? AND status NOT IN ('queued','running')
           ORDER BY rowid DESC LIMIT -1 OFFSET ?
         )`,
      )
      .run(cid, keepCallDetails)
    this.db
      .prepare(
        `DELETE FROM runs WHERE chapter=? AND status NOT IN ('queued','running') AND id NOT IN (
           SELECT id FROM runs WHERE chapter=? ORDER BY rowid DESC LIMIT ?
         )`,
      )
      .run(cid, cid, keepRuns)
  }
  pruneWorkflows(cid?: string, keepGraphs = 60, keepFullDetails = 15) {
    const scopeClause = cid ? 'chapter=? AND ' : ''
    const scopeArgs = cid ? [cid] : []
    const rows = this.db
      .prepare(
        `SELECT id, kind, status, summary_json
         FROM workflow_graphs
         WHERE ${scopeClause}status NOT IN ('queued','running')
         ORDER BY created DESC, rowid DESC`,
      )
      .all(...scopeArgs) as Array<{ id: string; kind: string; status: string; summary_json: string }>

    const isUnresolvedCandidate = (r: { kind: string; status: string; summary_json: string }) => {
      if (r.status !== 'done') return false
      if (r.kind !== 'revise_local' && r.kind !== 'revise_chapter' && r.kind !== 'length_adjust' && r.kind !== 'draft_generate') return false
      try {
        const s = JSON.parse(r.summary_json || '{}')
        if (s.resolution === 'applied' || s.resolution === 'discarded') return false
        if (r.kind === 'draft_generate' && s.appliedToDraft !== false) return false
        return typeof s.text === 'string' && s.text.trim().length > 0
      } catch {
        return false
      }
    }

    const toCompact: string[] = []
    const toDelete: string[] = []
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      if (isUnresolvedCandidate(r)) continue
      if (i >= keepGraphs) toDelete.push(r.id)
      else if (i >= keepFullDetails) toCompact.push(r.id)
    }

    transaction(this.db, () => {
      if (toCompact.length) {
        const placeholders = toCompact.map(() => '?').join(',')
        this.db.prepare(`DELETE FROM calls WHERE run IN (${placeholders})`).run(...toCompact)
        const heavyNodes = this.db
          .prepare(
            `SELECT id, result_json FROM workflow_nodes
             WHERE graph_id IN (${placeholders}) AND length(result_json) > 4096`,
          )
          .all(...toCompact) as Array<{ id: string; result_json: string }>
        const updNode = this.db.prepare('UPDATE workflow_nodes SET result_json=? WHERE id=?')
        for (const n of heavyNodes) {
          try {
            const parsed = JSON.parse(n.result_json) as Record<string, unknown>
            let changed = false
            for (const key of ['writerMaterials', 'candidate', 'text', 'baseText']) {
              if (key in parsed) {
                delete parsed[key]
                changed = true
              }
            }
            if (changed) updNode.run(JSON.stringify(parsed), n.id)
          } catch {
            // ignore non-JSON
          }
        }
        const heavyGraphs = this.db
          .prepare(
            `SELECT id, summary_json FROM workflow_graphs
             WHERE id IN (${placeholders}) AND length(summary_json) > 4096`,
          )
          .all(...toCompact) as Array<{ id: string; summary_json: string }>
        const updGraph = this.db.prepare('UPDATE workflow_graphs SET summary_json=? WHERE id=?')
        for (const g of heavyGraphs) {
          try {
            const parsed = JSON.parse(g.summary_json) as Record<string, unknown>
            let changed = false
            for (const key of ['text', 'baseText']) {
              if (key in parsed) {
                delete parsed[key]
                changed = true
              }
            }
            if (changed) updGraph.run(JSON.stringify(parsed), g.id)
          } catch {
            // ignore
          }
        }
      }
      if (toDelete.length) {
        const placeholders = toDelete.map(() => '?').join(',')
        this.db.prepare(`DELETE FROM calls WHERE run IN (${placeholders})`).run(...toDelete)
        this.db.prepare(`DELETE FROM workflow_nodes WHERE graph_id IN (${placeholders})`).run(...toDelete)
        this.db.prepare(`DELETE FROM workflow_graphs WHERE id IN (${placeholders})`).run(...toDelete)
      }
      // Keep only the latest 40 chief_chat call payloads per book.
      this.db
        .prepare(
          `DELETE FROM calls WHERE run LIKE 'chief_chat:%' AND id NOT IN (
             SELECT id FROM calls WHERE run LIKE 'chief_chat:%' ORDER BY id DESC LIMIT 40
           )`,
        )
        .run()
    })
  }
  style() {
    return read(join(this.root, 'style.md'))
  }
  notes() {
    return {
      world: read(join(this.root, 'planning', 'world.md')),
      outline: read(join(this.root, 'planning', 'outline.md')),
      characters: read(join(this.root, 'planning', 'characters.md')),
      notes: read(join(this.root, 'planning', 'notes.md')),
      style: this.style(),
    }
  }
  storyboardPath(cid: string) {
    return join(this.root, 'planning', 'storyboards', uid.parse(cid) + '.json')
  }
  storyboard(cid: string): ChapterStoryboard {
    this.chapter(cid)
    const raw = read(this.storyboardPath(cid))
    if (!raw)
      return {
        chapterIntent: '',
        storyboards: [],
        styleReferencesMode: 'inherit',
        styleReferences: [],
        updatedAt: 0,
      }
    try {
      return chapterStoryboardSchema.parse(JSON.parse(raw))
    } catch {
      return {
        chapterIntent: '',
        storyboards: [],
        styleReferencesMode: 'inherit',
        styleReferences: [],
        updatedAt: 0,
      }
    }
  }
  saveStoryboard(cid: string, input: Partial<ChapterStoryboard>): ChapterStoryboard {
    this.chapter(cid)
    const existing = this.storyboard(cid)
    const parsed = chapterStoryboardSchema.parse({
      chapterIntent: input.chapterIntent ?? existing.chapterIntent,
      storyboards: input.storyboards ?? existing.storyboards,
      styleReferencesMode: input.styleReferencesMode ?? existing.styleReferencesMode,
      styleReferences: input.styleReferences ?? existing.styleReferences,
      updatedAt: Date.now(),
    })
    atomic(this.storyboardPath(cid), JSON.stringify(parsed, null, 2))
    return parsed
  }
  saveOutlineUnchecked(cid: string, text: string) {
    this.chapter(cid)
    atomic(join(this.root, 'planning', 'chapter-outlines', cid + '.md'), text)
    this.outlinePresenceCache.delete(cid)
  }
  decisions(filter?: {
    scope?: 'book' | 'volume' | 'chapter'
    scopeId?: string
    status?: 'active' | 'superseded'
  }): EditorialDecision[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.scope) {
      clauses.push('scope=?')
      params.push(filter.scope)
    }
    if (filter?.scopeId !== undefined) {
      clauses.push('scope_id=?')
      params.push(filter.scopeId)
    }
    if (filter?.status) {
      clauses.push('status=?')
      params.push(filter.status)
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''
    const rows = this.db
      .prepare(`SELECT * FROM editorial_decisions ${where} ORDER BY created DESC, rowid DESC`)
      .all(...params)
    return rows.map((r) => ({
      id: String(r.id),
      scope: String(r.scope) as EditorialDecision['scope'],
      scopeId: String(r.scope_id),
      category: String(r.category) as EditorialDecision['category'],
      content: String(r.content),
      status: String(r.status) as EditorialDecision['status'],
      sourceRun: String(r.source_run),
      created: Number(r.created),
      updated: Number(r.updated),
    }))
  }
  activeDecisionsForChapter(cid: string): EditorialDecision[] {
    const ch = this.chapter(cid)
    return this.decisions({ status: 'active' }).filter(
      (d) =>
        d.scope === 'book' ||
        (d.scope === 'volume' && d.scopeId === ch.volume) ||
        (d.scope === 'chapter' && d.scopeId === ch.id),
    )
  }
  getDecision(did: string): EditorialDecision | null {
    const r = this.db
      .prepare('SELECT * FROM editorial_decisions WHERE id=?')
      .get(uid.parse(did)) as Record<string, unknown> | undefined
    if (!r) return null
    return {
      id: String(r.id),
      scope: String(r.scope) as EditorialDecision['scope'],
      scopeId: String(r.scope_id),
      category: String(r.category) as EditorialDecision['category'],
      content: String(r.content),
      status: String(r.status) as EditorialDecision['status'],
      sourceRun: String(r.source_run),
      created: Number(r.created),
      updated: Number(r.updated),
    }
  }
  upsertDecision(input: {
    id?: string
    scope: 'book' | 'volume' | 'chapter'
    scopeId?: string
    category: 'tone' | 'plot_lock' | 'constraint' | 'character_rule'
    content: string
    status?: 'active' | 'superseded'
    sourceRun?: string
  }): EditorialDecision {
    const now = Date.now()
    const did = input.id ? uid.parse(input.id) : id()
    const scopeId = input.scope === 'book' ? '' : (input.scopeId ?? '')
    const status = input.status ?? 'active'
    const existing = this.db.prepare('SELECT created FROM editorial_decisions WHERE id=?').get(did)
    if (existing) {
      this.db
        .prepare(
          'UPDATE editorial_decisions SET scope=?,scope_id=?,category=?,content=?,status=?,source_run=?,updated=? WHERE id=?',
        )
        .run(input.scope, scopeId, input.category, input.content, status, input.sourceRun ?? '', now, did)
    } else {
      this.db
        .prepare(
          'INSERT INTO editorial_decisions(id,scope,scope_id,category,content,status,source_run,created,updated) VALUES(?,?,?,?,?,?,?,?,?)',
        )
        .run(did, input.scope, scopeId, input.category, input.content, status, input.sourceRun ?? '', now, now)
    }
    return this.getDecision(did)!
  }
  updateDecision(
    did: string,
    patch: Partial<{
      scope: 'book' | 'volume' | 'chapter'
      scopeId: string
      category: 'tone' | 'plot_lock' | 'constraint' | 'character_rule'
      content: string
      status: 'active' | 'superseded'
    }>,
  ): EditorialDecision {
    const cur = this.getDecision(did)
    if (!cur) fail(404, '决议条目不存在')
    return this.upsertDecision({
      id: cur.id,
      scope: patch.scope ?? cur.scope,
      scopeId: patch.scopeId ?? cur.scopeId,
      category: patch.category ?? cur.category,
      content: patch.content ?? cur.content,
      status: patch.status ?? cur.status,
      sourceRun: cur.sourceRun,
    })
  }
  deleteDecision(did: string) {
    const res = this.db.prepare('DELETE FROM editorial_decisions WHERE id=?').run(uid.parse(did))
    if (!res.changes) fail(404, '决议条目不存在')
  }
  annotations(cid: string): AnnotationRecord[] {
    this.chapter(cid)
    const rows = this.db
      .prepare('SELECT * FROM annotations WHERE chapter=? ORDER BY start_offset ASC, created ASC')
      .all(cid)
    return rows.map((r) => ({
      id: String(r.id),
      chapter: String(r.chapter),
      draftHash: String(r.draft_hash),
      source: String(r.source) as AnnotationSource,
      quote: String(r.quote),
      startOffset: Number(r.start_offset),
      endOffset: Number(r.end_offset),
      severity: (String(r.severity) || 'minor') as AnnotationRecord['severity'],
      type: String(r.type),
      issue: String(r.issue),
      evidence: String(r.evidence),
      suggestion: String(r.suggestion),
      authorNote: String(r.author_note),
      status: String(r.status) as AnnotationStatus,
      runId: String(r.run_id),
      created: Number(r.created),
      updated: Number(r.updated),
    }))
  }
  getAnnotation(aid: string): AnnotationRecord {
    const r = this.db.prepare('SELECT * FROM annotations WHERE id=?').get(uid.parse(aid))
    if (!r) fail(404, '批注不存在')
    return {
      id: String(r.id),
      chapter: String(r.chapter),
      draftHash: String(r.draft_hash),
      source: String(r.source) as AnnotationSource,
      quote: String(r.quote),
      startOffset: Number(r.start_offset),
      endOffset: Number(r.end_offset),
      severity: (String(r.severity) || 'minor') as AnnotationRecord['severity'],
      type: String(r.type),
      issue: String(r.issue),
      evidence: String(r.evidence),
      suggestion: String(r.suggestion),
      authorNote: String(r.author_note),
      status: String(r.status) as AnnotationStatus,
      runId: String(r.run_id),
      created: Number(r.created),
      updated: Number(r.updated),
    }
  }
  addAnnotation(input: {
    chapter: string
    draftHash: string
    source: AnnotationSource
    quote: string
    startOffset: number
    endOffset: number
    severity?: 'critical' | 'major' | 'minor'
    type?: string
    issue: string
    evidence?: string
    suggestion?: string
    authorNote?: string
    status?: AnnotationStatus
    runId?: string
  }): AnnotationRecord {
    this.chapter(input.chapter)
    const aid = id()
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO annotations(
          id,chapter,draft_hash,source,quote,start_offset,end_offset,
          severity,type,issue,evidence,suggestion,author_note,status,run_id,created,updated
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        aid,
        input.chapter,
        input.draftHash,
        input.source,
        input.quote,
        input.startOffset,
        input.endOffset,
        input.severity ?? (input.source === 'author' ? 'major' : 'minor'),
        input.type ?? '',
        input.issue,
        input.evidence ?? '',
        input.suggestion ?? '',
        input.authorNote ?? '',
        input.status ?? 'open',
        input.runId ?? '',
        now,
        now,
      )
    return this.getAnnotation(aid)
  }
  updateAnnotation(
    aid: string,
    patch: Partial<{
      quote: string
      draftHash: string
      startOffset: number
      endOffset: number
      issue: string
      suggestion: string
      authorNote: string
      status: AnnotationStatus
    }>,
  ): AnnotationRecord {
    const cur = this.getAnnotation(aid)
    const now = Date.now()
    this.db
      .prepare(
        `UPDATE annotations SET
          quote=?,draft_hash=?,start_offset=?,end_offset=?,
          issue=?,suggestion=?,author_note=?,status=?,updated=?
         WHERE id=?`,
      )
      .run(
        patch.quote ?? cur.quote,
        patch.draftHash ?? cur.draftHash,
        patch.startOffset ?? cur.startOffset,
        patch.endOffset ?? cur.endOffset,
        patch.issue ?? cur.issue,
        patch.suggestion ?? cur.suggestion,
        patch.authorNote ?? cur.authorNote,
        patch.status ?? cur.status,
        now,
        cur.id,
      )
    return this.getAnnotation(cur.id)
  }
  deleteAnnotation(aid: string) {
    const res = this.db.prepare('DELETE FROM annotations WHERE id=?').run(uid.parse(aid))
    if (!res.changes) fail(404, '批注不存在')
  }
  batchUpdateAnnotationsStatus(
    cid: string,
    ids: string[],
    status: AnnotationStatus,
  ): AnnotationRecord[] {
    this.chapter(cid)
    const uniqueIds = [...new Set(ids.map((x) => uid.parse(x)))]
    if (!uniqueIds.length) return []
    const now = Date.now()
    const updateStmt = this.db.prepare(
      'UPDATE annotations SET status=?, updated=? WHERE chapter=? AND id=?',
    )
    transaction(this.db, () => {
      for (const aid of uniqueIds) {
        updateStmt.run(status, now, cid, aid)
      }
    })
    const placeholders = uniqueIds.map(() => '?').join(',')
    const rows = this.db
      .prepare(
        `SELECT * FROM annotations WHERE chapter=? AND id IN (${placeholders}) ORDER BY start_offset ASC, created ASC`,
      )
      .all(cid, ...uniqueIds)
    return rows.map((r) => ({
      id: String(r.id),
      chapter: String(r.chapter),
      draftHash: String(r.draft_hash),
      source: String(r.source) as AnnotationSource,
      quote: String(r.quote),
      startOffset: Number(r.start_offset),
      endOffset: Number(r.end_offset),
      severity: (String(r.severity) || 'minor') as AnnotationRecord['severity'],
      type: String(r.type),
      issue: String(r.issue),
      evidence: String(r.evidence),
      suggestion: String(r.suggestion),
      authorNote: String(r.author_note),
      status: String(r.status) as AnnotationStatus,
      runId: String(r.run_id),
      created: Number(r.created),
      updated: Number(r.updated),
    }))
  }
  clearAiAnnotations(cid: string, sources: AnnotationSource[] = ['continuity', 'editor', 'storyboard']) {
    if (!sources.length) return
    const placeholders = sources.map(() => '?').join(',')
    this.db
      .prepare(`DELETE FROM annotations WHERE chapter=? AND source IN (${placeholders}) AND status IN ('open','accepted')`)
      .run(cid, ...sources)
  }
  clearOpenAiAnnotations(cid: string, sources: AnnotationSource[] = ['continuity', 'editor', 'storyboard']): number {
    if (!sources.length) return 0
    const placeholders = sources.map(() => '?').join(',')
    const res = this.db
      .prepare(`DELETE FROM annotations WHERE chapter=? AND source IN (${placeholders}) AND status='open'`)
      .run(cid, ...sources)
    return Number(res.changes ?? 0)
  }
  chiefMessages(scope: 'book' | 'chapter', scopeId = '', limit = 60): ChiefMessageRecord[] {
    const sid = scope === 'book' ? '' : scopeId
    const rows = this.db
      .prepare(
        'SELECT * FROM chief_messages WHERE scope=? AND scope_id=? ORDER BY created DESC, rowid DESC LIMIT ?',
      )
      .all(scope, sid, limit)
      .reverse()
    return rows.map((r) => ({
      id: String(r.id),
      scope: String(r.scope) as 'book' | 'chapter',
      scopeId: String(r.scope_id),
      role: String(r.role) as 'author' | 'chief',
      content: String(r.content),
      workflowId: String(r.workflow_id),
      actions: JSON.parse(String(r.actions_json || '[]')),
      created: Number(r.created),
    }))
  }
  addChiefMessage(input: {
    scope: 'book' | 'chapter'
    scopeId?: string
    role: 'author' | 'chief'
    content: string
    workflowId?: string
    actions?: Record<string, unknown>[]
  }): ChiefMessageRecord {
    const mid = id()
    const now = Date.now()
    const sid = input.scope === 'book' ? '' : (input.scopeId ?? '')
    this.db
      .prepare(
        'INSERT INTO chief_messages(id,scope,scope_id,role,content,workflow_id,actions_json,created) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(
        mid,
        input.scope,
        sid,
        input.role,
        input.content,
        input.workflowId ?? '',
        JSON.stringify(input.actions ?? []),
        now,
      )
    return {
      id: mid,
      scope: input.scope,
      scopeId: sid,
      role: input.role,
      content: input.content,
      workflowId: input.workflowId ?? '',
      actions: input.actions ?? [],
      created: now,
    }
  }
  auditLogs(chapter?: string, limit = 120, logId?: string): AssetAuditLogRecord[] {
    const query = 'SELECT a.*, c.title AS chapterTitle FROM asset_audit_log a LEFT JOIN chapters c ON c.id=a.chapter'
    const rows = logId ? this.db.prepare(query + ' WHERE a.id=?').all(uid.parse(logId)) : chapter
      ? this.db
          .prepare(query + ' WHERE a.chapter=? ORDER BY a.created DESC, a.rowid DESC LIMIT ?')
          .all(uid.parse(chapter), limit)
      : this.db
          .prepare(query + ' ORDER BY a.created DESC, a.rowid DESC LIMIT ?')
          .all(limit)
    return rows.map((r) => ({
      id: String(r.id),
      chapter: String(r.chapter),
      chapterTitle: String(r.chapterTitle ?? ''),
      revision: String(r.revision),
      assetKind: String(r.asset_kind) as AssetAuditLogRecord['assetKind'],
      assetId: String(r.asset_id),
      action: String(r.action) as AssetAuditLogRecord['action'],
      before: r.before_json ? JSON.parse(String(r.before_json)) : null,
      after: r.after_json ? JSON.parse(String(r.after_json)) : null,
      reverted: Boolean(r.reverted),
      revertResult: r.revert_result ? JSON.parse(String(r.revert_result)) : undefined,
      created: Number(r.created),
    }))
  }
  addAuditLog(input: {
    chapter: string
    revision?: string
    assetKind: 'character' | 'lore' | 'fact'
    assetId: string
    action: 'create' | 'update' | 'merge'
    before: Record<string, unknown> | null
    after: Record<string, unknown> | null
    chapterTitle?: string
  }): AssetAuditLogRecord {
    const lid = id()
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO asset_audit_log(
          id,chapter,revision,asset_kind,asset_id,action,before_json,after_json,reverted,created
        ) VALUES(?,?,?,?,?,?,?,?,0,?)`,
      )
      .run(
        lid,
        input.chapter,
        input.revision ?? '',
        input.assetKind,
        input.assetId,
        input.action,
        JSON.stringify(input.before ?? null),
        JSON.stringify(input.after ?? null),
        now,
      )
    const chapterTitle =
      input.chapterTitle ??
      String(
        (this.db.prepare('SELECT title FROM chapters WHERE id=?').get(input.chapter) as
          | { title: string }
          | undefined)?.title ?? '',
      )
    return {
      id: lid,
      chapter: input.chapter,
      chapterTitle,
      revision: input.revision ?? '',
      assetKind: input.assetKind,
      assetId: input.assetId,
      action: input.action,
      before: input.before ?? null,
      after: input.after ?? null,
      reverted: false,
      created: now,
    }
  }
  markAuditReverted(logId: string, result: NonNullable<AssetAuditLogRecord['revertResult']>) {
    this.db.prepare('UPDATE asset_audit_log SET reverted=1,revert_result=? WHERE id=?').run(JSON.stringify(result), uid.parse(logId))
  }
}
export class Library {
  cache = new Map<string, Book>()
  private shelfCache = new Map<string, { sig: string; summary: Record<string, unknown> }>()
  private pinned = new Map<string, number>()
  isBusy: (bid: string) => boolean = () => false
  constructor(
    readonly path: string,
    readonly maxOpen = 8,
  ) {
    mkdirSync(path, { recursive: true })
  }
  pinBook(bid: string): () => void {
    this.pinned.set(bid, (this.pinned.get(bid) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.pinned.get(bid) ?? 1) - 1
      if (next <= 0) this.pinned.delete(bid)
      else this.pinned.set(bid, next)
    }
  }
  isPinned(bid: string): boolean {
    return (this.pinned.get(bid) ?? 0) > 0
  }
  private dirSig(p: string): string {
    const st = statSync(p, { bigint: true, throwIfNoEntry: false })
    return st ? `${st.mtimeNs}:${st.size}` : ''
  }
  private filesSig(dir: string): string {
    if (!existsSync(dir)) return ''
    try {
      let maxMtime = 0n
      let totalSize = 0n
      let count = 0
      for (const f of readdirSync(dir)) {
        const st = statSync(join(dir, f), { bigint: true, throwIfNoEntry: false })
        if (!st || !st.isFile()) continue
        count++
        totalSize += st.size
        if (st.mtimeNs > maxMtime) maxMtime = st.mtimeNs
      }
      return `${count}:${totalSize}:${maxMtime}`
    } catch {
      return ''
    }
  }
  private bookShelfSig(bookDir: string): string {
    return [
      this.dirSig(join(bookDir, '.xuande', 'story.sqlite')),
      this.dirSig(join(bookDir, '.xuande', 'story.sqlite-wal')),
      this.filesSig(join(bookDir, '.xuande', 'drafts')),
      this.filesSig(join(bookDir, 'planning', 'characters')),
      this.filesSig(join(bookDir, 'planning', 'lore')),
    ].join('|')
  }
  private evictIfNeeded(protect?: string) {
    if (this.cache.size <= this.maxOpen) return
    for (const [bid, book] of this.cache) {
      if (this.cache.size <= this.maxOpen) break
      if (bid === protect || this.isBusy(bid) || this.isPinned(bid)) continue
      closeDb(book.db)
      this.cache.delete(bid)
    }
  }
  list() {
    const dirs = readdirSync(this.path, { withFileTypes: true }).filter(
      (f) =>
        f.isDirectory() &&
        uid.safeParse(f.name).success &&
        existsSync(join(this.path, f.name, '.xuande', 'story.sqlite')),
    )
    const activeIds = new Set(dirs.map((d) => d.name))
    for (const k of this.shelfCache.keys()) {
      if (!activeIds.has(k)) this.shelfCache.delete(k)
    }
    return dirs.map((f) => {
      const bookDir = join(this.path, f.name)
      const cached = this.cache.get(f.name)
      if (!cached) {
        const sig = this.bookShelfSig(bookDir)
        const hit = this.shelfCache.get(f.name)
        if (hit && hit.sig === sig) return hit.summary
        const b = new Book(bookDir, f.name, undefined, { lightOpen: true })
        try {
          const s = b.stats()
          const m = b.bookMeta()
          const summary = {
            id: f.name,
            title: b.title,
            synopsis: m.synopsis,
            genre: m.genre,
            targetWords: m.targetWords,
            chapterTargetWords: m.chapterTargetWords,
            chapterWordTolerance: m.chapterWordTolerance,
            locked: m.locked,
            lastChapterId: m.lastChapterId,
            lastChapterAt: m.lastChapterAt,
            chapterCount: s.chapterCount,
            finalizedCount: s.finalizedCount,
            totalWords: s.totalWords,
            characterCount: s.characterCount,
            loreCount: s.loreCount,
            pendingFacts: s.pendingFacts,
            pendingProposals: s.pendingProposals,
          }
          this.shelfCache.set(f.name, { sig, summary })
          return summary
        } finally {
          b.db.close()
        }
      }
      const s = cached.stats()
      const m = cached.bookMeta()
      return {
        id: f.name,
        title: cached.title,
        synopsis: m.synopsis,
        genre: m.genre,
        targetWords: m.targetWords,
        chapterTargetWords: m.chapterTargetWords,
        chapterWordTolerance: m.chapterWordTolerance,
        locked: m.locked,
        lastChapterId: m.lastChapterId,
        lastChapterAt: m.lastChapterAt,
        chapterCount: s.chapterCount,
        finalizedCount: s.finalizedCount,
        totalWords: s.totalWords,
        characterCount: s.characterCount,
        loreCount: s.loreCount,
        pendingFacts: s.pendingFacts,
        pendingProposals: s.pendingProposals,
      }
    })
  }
  get(bid: string) {
    uid.parse(bid)
    let b = this.cache.get(bid)
    if (b) {
      // Refresh LRU order.
      this.cache.delete(bid)
      this.cache.set(bid, b)
      return b
    }
    b = new Book(join(this.path, bid), bid)
    this.cache.set(bid, b)
    this.evictIfNeeded(bid)
    return b
  }
  create(title: string) {
    const bid = id()
    const b = new Book(join(this.path, bid), bid, title)
    this.cache.set(bid, b)
    this.evictIfNeeded(bid)
    return { id: bid, title }
  }
  delete(bid: string) {
    uid.parse(bid)
    const dir = join(this.path, bid)
    if (!existsSync(dir)) fail(404, '作品不存在')
    this.evictBook(bid)
    rmSync(dir, { recursive: true, force: true })
  }
  evictBook(bid: string) {
    uid.parse(bid)
    const cached = this.cache.get(bid)
    if (cached) {
      closeDb(cached.db)
      this.cache.delete(bid)
    }
    this.shelfCache.delete(bid)
  }
  close() {
    for (const b of this.cache.values()) closeDb(b.db)
    this.cache.clear()
    this.shelfCache.clear()
  }
}
