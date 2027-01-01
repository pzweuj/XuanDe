import { browserHeaders } from './browserGateway'

export class ApiError extends Error {
  status: number
  constructor(status: number, msg: string) {
    super(msg)
    this.status = status
  }
}
export async function api<T = any>(
  path: string,
  method = 'GET',
  body?: unknown,
  opts?: { keepalive?: boolean; signal?: AbortSignal },
): Promise<T> {
  const useGateway = method === 'POST' && !path.endsWith('/cancel') &&
    (path.startsWith('/books/') || path.endsWith('/test') || path.endsWith('/retry'))
  const r = await fetch('/api' + path, {
    method,
    keepalive: opts?.keepalive,
    signal: opts?.signal,
    headers: {
      ...(useGateway ? await browserHeaders() : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const rawText = await r.text()
  let data: any = {}
  if (rawText) {
    try {
      data = JSON.parse(rawText)
    } catch {
      if (!r.ok) {
        if (r.status === 401 && path !== '/login') window.dispatchEvent(new Event('signed-out'))
        throw new ApiError(r.status, `服务响应异常（HTTP ${r.status}）`)
      }
      throw new ApiError(r.status, '服务端返回了非 JSON 响应')
    }
  }
  if (!r.ok) {
    if (r.status === 401 && path !== '/login') window.dispatchEvent(new Event('signed-out'))
    throw new ApiError(r.status, data?.error || `操作失败（HTTP ${r.status}）`)
  }
  return data
}

const inflightGets = new Map<string, { at: number; promise: Promise<unknown> }>()

/**
 * Deduplicate simultaneous identical GET requests (e.g. App + ChiefChat + AnnotationRail
 * fetching the same chapter's annotations or workflow list on chapter switch).
 */
export function apiGetDedup<T = any>(path: string, windowMs = 200): Promise<T> {
  const now = Date.now()
  const existing = inflightGets.get(path)
  if (existing && now - existing.at <= windowMs) {
    return existing.promise as Promise<T>
  }
  const promise = api<T>(path, 'GET').finally(() => {
    setTimeout(() => {
      if (inflightGets.get(path)?.promise === promise) inflightGets.delete(path)
    }, windowMs)
  })
  inflightGets.set(path, { at: now, promise })
  return promise
}

interface SharedGraphChannel {
  es: EventSource | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  last: WorkflowGraph | null
  listeners: Set<(g: WorkflowGraph) => void>
}
const graphChannels = new Map<string, SharedGraphChannel>()

/**
 * Share a single EventSource per (bookId, graphId) across multiple WorkflowTraceCard instances
 * (e.g. ChiefChat and AnnotationRail viewing the same running workflow simultaneously).
 */
export function subscribeWorkflowGraph(
  bookId: string,
  graphId: string,
  onGraph: (g: WorkflowGraph) => void,
): () => void {
  const key = `${bookId}:${graphId}`
  let ch = graphChannels.get(key)
  if (!ch) {
    ch = { es: null, reconnectTimer: null, last: null, listeners: new Set() }
    graphChannels.set(key, ch)
  }
  ch.listeners.add(onGraph)
  if (ch.last) onGraph(ch.last)

  const clearReconnect = (target: SharedGraphChannel) => {
    if (target.reconnectTimer) {
      clearTimeout(target.reconnectTimer)
      target.reconnectTimer = null
    }
  }

  const dispatch = (data: WorkflowGraph) => {
    const cur = graphChannels.get(key)
    if (!cur) return
    cur.last = data
    for (const fn of [...cur.listeners]) fn(data)
    if (!['queued', 'running'].includes(data.status)) {
      clearReconnect(cur)
      cur.es?.close()
      cur.es = null
      graphChannels.delete(key)
    }
  }

  const openStream = () => {
    const cur = graphChannels.get(key)
    if (!cur || cur.es || cur.listeners.size === 0) return
    clearReconnect(cur)
    const es = new EventSource(`/api/books/${bookId}/workflows/${graphId}/stream`)
    cur.es = es
    es.onmessage = (evt) => {
      try {
        dispatch(JSON.parse(evt.data) as WorkflowGraph)
      } catch {
        // ignore keepalive
      }
    }
    es.onerror = () => {
      es.close()
      if (cur.es === es) cur.es = null
      void api<WorkflowGraph>(`/books/${bookId}/workflows/${graphId}`)
        .then((data) => {
          dispatch(data)
          const stillCur = graphChannels.get(key)
          if (
            stillCur &&
            stillCur.listeners.size > 0 &&
            !stillCur.es &&
            ['queued', 'running'].includes(data.status)
          ) {
            stillCur.reconnectTimer = setTimeout(() => {
              stillCur.reconnectTimer = null
              openStream()
            }, 1500)
          }
        })
        .catch(() => {
          const stillCur = graphChannels.get(key)
          if (stillCur && stillCur.listeners.size > 0 && !stillCur.es) {
            stillCur.reconnectTimer = setTimeout(() => {
              stillCur.reconnectTimer = null
              openStream()
            }, 3000)
          } else {
            graphChannels.delete(key)
          }
        })
    }
  }

  if (!ch.es && !ch.reconnectTimer) openStream()

  return () => {
    const cur = graphChannels.get(key)
    if (!cur) return
    cur.listeners.delete(onGraph)
    if (cur.listeners.size === 0) {
      clearReconnect(cur)
      cur.es?.close()
      cur.es = null
      graphChannels.delete(key)
    }
  }
}
export function countWords(text: string) {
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
export function formatDay(day: number | null | undefined) {
  if (day === null || day === undefined) return '时间未定'
  if (day > 10000) {
    const d = new Date(day * 86400000)
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  }
  return day === 0 ? '开篇日 (第 0 天)' : `第 ${day} 天`
}
export interface Scene {
  id: string
  pov: string
  time: string
  goal: string
  characters: string[]
  topics: string[]
  visible: string[]
  callbacks?: string[]
  targetWords?: number | null
  tone?: string
  beatIds?: string[]
  dependsOn?: string[]
}
export const STYLE_FOCUS_PRESETS = [
  { key: 'prose', label: '文笔语感', desc: '句式长短与行文韵律' },
  { key: 'dialogue', label: '对白拉扯', desc: '潜台词、停顿与交锋感' },
  { key: 'action', label: '动作节奏', desc: '动作调度与短句推进' },
  { key: 'atmosphere', label: '环境氛围', desc: '感官白描与情绪渲染' },
  { key: 'psychology', label: '心理克制', desc: '以动作细节代心理说明' },
  { key: 'pacing', label: '叙事推进', desc: '场景切入与信息释放节奏' },
] as const

export type StyleReferencesMode = 'inherit' | 'custom' | 'none'
export type DraftMode = 'quick' | 'full'

export interface StyleReference {
  bookId: string
  chapterId: string
  bookTitle?: string
  chapterTitle?: string
  focusTags: string[]
  customFocus: string
  excerptStart?: number
  excerptEnd?: number
}

export interface ReferenceChapterItem {
  id: string
  title: string
  volume: string
  wordCount: number
  source: 'revision' | 'draft' | 'empty'
}

export interface ReferenceBookChapters {
  id: string
  title: string
  chapters: ReferenceChapterItem[]
}

export interface ReferenceChapterPreview {
  bookId: string
  bookTitle: string
  chapterId: string
  chapterTitle: string
  volume: string
  source: 'revision' | 'draft' | 'empty'
  wordCount: number
  text: string
}

export interface StoryboardBeat {
  id: string
  title: string
  detail: string
  priority: 'must_hit' | 'optional'
  povHint?: string
  secretNote?: string
}
export interface ChapterStoryboard {
  chapterIntent: string
  storyboards: StoryboardBeat[]
  styleReferencesMode?: StyleReferencesMode
  styleReferences?: StyleReference[]
  updatedAt: number
}
export interface AssetMeta {
  manualFields?: string[]
  autoCreatedChapter?: string
  lastAutoUpdatedChapter?: string
  lastAutoUpdatedAt?: number
}
export interface Chapter {
  id: string
  title: string
  position: number
  volume: string
  revision: string
  archive: string
  endDay?: number | null
  targetWords?: number | null
  wordCount?: number
  hasOutline?: boolean
  hasStoryboard?: boolean
  openAnnotationCount?: number
  sceneCount?: number
  factCount?: number
  pendingFactCount?: number
}
export interface VolumeMeta {
  name: string
  summary: string
  position: number
}
export interface BookMeta {
  synopsis: string
  genre: string
  targetWords: number
  chapterTargetWords?: number
  chapterWordTolerance?: number
  locked?: boolean
  lastChapterId?: string
  lastChapterAt?: number
  styleReferences?: StyleReference[]
}
export interface WordBudget {
  target: number
  tolerancePct: number
  min: number
  max: number
  source: 'chapter' | 'book'
}
export function computeWordBudget(
  meta?: BookMeta | null,
  chapterTarget?: number | null,
): WordBudget | null {
  const target =
    chapterTarget && chapterTarget > 0
      ? Math.round(chapterTarget)
      : meta?.chapterTargetWords && meta.chapterTargetWords > 0
        ? Math.round(meta.chapterTargetWords)
        : 0
  if (!target) return null
  const rawTol = Number(meta?.chapterWordTolerance)
  const tolerancePct =
    Number.isFinite(rawTol) && rawTol >= 5 && rawTol <= 50 ? Math.round(rawTol) : 20
  return {
    target,
    tolerancePct,
    min: Math.max(100, Math.round((target * (100 - tolerancePct)) / 100)),
    max: Math.round((target * (100 + tolerancePct)) / 100),
    source: chapterTarget && chapterTarget > 0 ? 'chapter' : 'book',
  }
}
export interface BookStats {
  totalWords: number
  chapterCount: number
  finalizedCount: number
  readyCount: number
  staleCount: number
  characterCount: number
  loreCount: number
  acceptedFacts: number
  pendingFacts: number
  activeThreads: number
  pendingProposals?: number
}
export interface AssetProposal {
  id: string
  kind: 'character' | 'lore'
  mode: 'create' | 'update'
  targetId: string
  chapter: string
  chapterTitle?: string
  reason: string
  evidence: string
  status: 'pending' | 'accepted' | 'dismissed'
  data: Record<string, any>
  created: number
}
export interface ToolTraceItem {
  toolName: string
  args: any
  summary: string
  isError: boolean
  durationMs?: number
}
export interface BookSummary {
  id: string
  title: string
  synopsis?: string
  genre?: string
  targetWords?: number
  chapterTargetWords?: number
  chapterWordTolerance?: number
  locked?: boolean
  lastChapterId?: string
  lastChapterAt?: number
  chapterCount?: number
  finalizedCount?: number
  totalWords?: number
  characterCount?: number
  loreCount?: number
  pendingFacts?: number
}
export interface Draft {
  base: string
  version: string
  text: string
}
export interface Detail extends Chapter {
  outline: string
  storyboard?: ChapterStoryboard
  scenes: Scene[]
  draft: Draft
  text: string
  history: { id: string; created: number; origin: string }[]
}
export interface Notes {
  world: string
  outline: string
  characters: string
  notes: string
  style: string
}
export type CharacterRole = 'protagonist' | 'major' | 'supporting' | 'antagonist' | 'other'
export type CharacterStatus = 'active' | 'inactive' | 'deceased' | 'unknown'
export interface CharacterCustomField {
  id: string
  label: string
  value: string
  visibility: 'public' | 'secret'
}
export interface CharacterCard {
  id: string
  version: string
  name: string
  aliases: string[]
  role: CharacterRole
  faction: string
  status: CharacterStatus
  tags: string[]
  identity: string
  appearance: string
  personality: string
  motivation: string
  relationships: string
  background: string
  customFields?: CharacterCustomField[]
  _meta?: AssetMeta
}
export type LoreCategory = 'location' | 'faction' | 'item' | 'rule' | 'term' | 'plot' | 'other'
export interface LoreEntry {
  id: string
  version: string
  title: string
  category: LoreCategory
  aliases: string[]
  tags: string[]
  summary: string
  content: string
  relatedCharacters: string[]
  visibility: 'public' | 'secret'
  _meta?: AssetMeta
}
export type FactKind =
  | 'temporary'
  | 'condition'
  | 'possession'
  | 'knowledge'
  | 'disclosure'
  | 'event'
  | 'open_action'
export interface CanonFact {
  id: string
  chapter: string
  chapterTitle?: string
  revision: string
  scene: string
  kind: FactKind
  subject: string
  key: string
  value: string
  evidence: string
  topics: string[]
  certainty: 'explicit' | 'uncertain' | 'inferred'
  audience: 'visible' | 'private'
  action: 'set' | 'end'
  windowDays: number | null
  day: number | null
  status: 'accepted' | 'pending' | 'rejected'
  manual?: boolean
}
export interface TimelineChapter {
  chapterId: string
  title: string
  volume: string
  position: number
  archive: string
  revision: string
  endDay: number | null
  wordCount: number
  spans: { id: string; pov: string; time: string; day: number | null; start: number; end: number }[]
  plannedCount: number
  facts: CanonFact[]
}
export interface SearchHit {
  type: 'chapter' | 'outline' | 'character' | 'lore' | 'fact' | 'note'
  id: string
  title: string
  subtitle: string
  snippet: string
  matchText: string
  chapterId?: string
  section?: string
}
export interface Book {
  id: string
  title: string
  meta: BookMeta
  chapters: Chapter[]
  volumes: VolumeMeta[]
  notes: Notes
  characters: CharacterCard[]
  lore: LoreEntry[]
  stats: BookStats
}
export type GatewayProtocol = 'chat' | 'responses'
export const protocolNames = { chat: 'Chat Completions', responses: 'Responses' }
export type GatewayRequestFrom = 'server' | 'client'
export const requestFromNames: Record<GatewayRequestFrom, string> = {
  server: '服务端',
  client: '客户端（浏览器）',
}
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high'
export const thinkingLevelNames: Record<ThinkingLevel, string> = {
  high: '高（深度推理，默认）',
  medium: '中（均衡思考）',
  low: '低（轻度思考）',
  minimal: '极低（快速响应）',
  off: '关闭（不传推理参数）',
}
export interface GatewayEntry {
  id: string
  name: string
  url: string
  protocol: GatewayProtocol
  requestFrom: GatewayRequestFrom
  maxConcurrency?: number
}
export interface McpKeyItem {
  id: string
  name: string
  prefix: string
  created: number
  lastUsed: number | null
}
export interface McpSessionItem {
  sessionId: string
  keyId: string
  keyName: string
  clientName: string
  clientVersion: string
  connectedAt: number
  lastSeenAt: number
}
export interface ExternalTakeoverConfig {
  mode: 'off' | 'fallback' | 'all'
  roles: Array<keyof typeof roleNames>
}
export interface McpOauthClientItem {
  id: string
  name: string
  redirectUris: string[]
  authMethod: 'client_secret_any' | 'client_secret_post' | 'client_secret_basic' | 'none'
  scope: string
  created: number
  grantCount: number
}
export interface McpOauthGrantItem {
  id: string
  clientId: string
  clientName: string
  scope: string
  created: number
  lastUsed: number | null
}
export interface McpStatusSnapshot {
  keys: McpKeyItem[]
  sessions: McpSessionItem[]
  endpointPath: string
  oauth?: {
    enabled: boolean
    metadataPath: string
    authorizationServerMetadataPath: string
    authorizePath?: string
    tokenPath?: string
    clients?: McpOauthClientItem[]
    grants: McpOauthGrantItem[]
  }
}
export interface ModelEntry {
  id: string
  gateway: string
  name: string
  model: string
  protocol: GatewayProtocol | null
  prompt: string
  timeoutSec?: number
  maxTokens?: number | null
}
export interface PiActivityLogItem {
  at: number
  kind: 'start' | 'thinking' | 'tool' | 'streaming' | 'repair' | 'retry' | 'done' | 'error'
  text: string
}
export interface PiActivityState {
  startedAt: number
  finishedAt?: number
  phase:
    | 'queued'
    | 'connecting'
    | 'thinking'
    | 'tool'
    | 'streaming'
    | 'repairing'
    | 'done'
    | 'failed'
    | 'cancelled'
  role: string
  model: string
  protocol: string
  timeoutSec: number
  thinkingLevel?: ThinkingLevel
  thinkingChars: number
  outputChars: number
  thinkingPreview: string
  events: PiActivityLogItem[]
}
export const roleNames = {
  chief: '主编',
  planner: '策划',
  writer: '执笔',
  continuity: '连续性审稿',
  editor: '文学审稿',
  archivist: '归档',
  organizer: '收件箱整理',
}
export interface RunSummary {
  id: string
  kind: string
  status: string
  stage: string
  error: string
  created: number
  instruction?: string
  issueCount?: number
  delegatedKind?: string
  continuityCount?: number
  editorCount?: number
  lengthMode?: string
  beforeWords?: number
  afterWords?: number
}
export interface ReviewIssue {
  source: 'continuity' | 'editor'
  quote: string
  severity?: 'critical' | 'major' | 'minor'
  type?: string
  issue: string
  evidence?: string
  suggestion: string
  edit?: string
}
export const kindNames: Record<string, string> = {
  coordinate: '主编协作',
  discuss: '策划讨论',
  plan: '分场计划',
  write: '章节候选稿',
  rewrite: '选区改写',
  revise: '整章修订',
  adjust_length: '字数扩精',
  review: '双重审稿',
  archive: '定稿归档',
  curate: '提炼资产草案',
}
export const toolNames: Record<string, string> = {
  search_book: '检索全书',
  get_character: '查阅人物档案',
  get_lore: '查阅词条百科',
  get_chapter_excerpt: '查阅章节原文',
  query_facts: '核查历史正史',
  propose_character: '提交人物提案',
  propose_lore: '提交词条提案',
  read_inbox_file: '读取沙箱文件',
  run_python: '沙箱执行 Python 脚本',
  upsert_decision: '写入编辑部决议',
  get_storyboards: '查阅章节分镜',
  sync_storyboard: '同步章节分镜',
  update_chapter_outline: '更新章节小纲',
  dispatch_review: '派发 AI 复审',
  dispatch_blueprint: '派发批量小纲重排',
  dispatch_draft: '派发初稿生成工作流',
  dispatch_archive_sync: '从归档反推小纲/分镜',
}
export type AnnotationSource = 'author' | 'continuity' | 'editor' | 'storyboard'
export type AnnotationStatus = 'open' | 'accepted' | 'dismissed' | 'resolved'
export interface AnnotationItem {
  id: string
  chapter: string
  draftHash: string
  source: AnnotationSource
  quote: string
  startOffset: number
  endOffset: number
  severity: 'critical' | 'major' | 'minor'
  type: string
  issue: string
  evidence: string
  suggestion: string
  authorNote: string
  status: AnnotationStatus
  runId: string
  created: number
  updated: number
  stale?: boolean
}
export interface EditorialDecision {
  id: string
  scope: 'book' | 'volume' | 'chapter'
  scopeId: string
  category: 'tone' | 'plot_lock' | 'constraint' | 'character_rule'
  content: string
  status: 'active' | 'superseded'
  sourceRun: string
  created: number
  updated: number
}
export interface ChiefMessage {
  id: string
  scope: 'book' | 'chapter'
  scopeId: string
  role: 'author' | 'chief'
  content: string
  workflowId: string
  actions: Record<string, any>[]
  created: number
}
export type WorkflowNodeStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped'
export type WorkflowGraphStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'
export interface WorkflowNodeLiveState {
  phase?:
    | 'queued'
    | 'connecting'
    | 'thinking'
    | 'tool'
    | 'streaming'
    | 'repairing'
    | 'done'
    | 'failed'
    | 'cancelled'
  model?: string
  thinkingLevel?: string
  thinkingChars?: number
  outputChars?: number
  toolDesc?: string
  stepLabel?: string
  updatedAt?: number
}
export interface WorkflowNode {
  id: string
  graphId: string
  nodeKey: string
  role: string
  label: string
  dependsOn: string[]
  status: WorkflowNodeStatus
  inputSummary: string
  result: Record<string, any>
  error: string
  callIds: number[]
  startedAt: number | null
  finishedAt: number | null
  liveActivity?: string
  liveState?: WorkflowNodeLiveState
}
export interface WorkflowGraph {
  id: string
  bookId: string
  chapter: string
  chapterTitle?: string
  kind: string
  status: WorkflowGraphStatus
  input: Record<string, any>
  summary: Record<string, any>
  created: number
  updated: number
  nodes: WorkflowNode[]
}
export interface DebugCallItem {
  id: number
  run: string
  role: string
  chapterId: string
  chapterTitle: string
  profile: Record<string, any>
  instructionsLen: number
  materialLen: number
  tools: ToolTraceItem[]
}
export interface DebugCallDetail {
  id: number
  run: string
  role: string
  profile: Record<string, any>
  instructions: string
  material: string
  tools: ToolTraceItem[]
}
export interface DebugBinding {
  role: string
  bound: boolean
  modelName: string
  modelId: string
  gatewayName: string
  gatewayUrl: string
  protocol: string
  timeoutSec: number | null
  maxTokens: number | null
  thinkingLevel: ThinkingLevel
}
export interface DebugBundle {
  serverTime: number
  workflows: WorkflowGraph[]
  calls: DebugCallItem[]
  runs: Array<{
    id: string
    chapter: string
    chapterTitle: string
    kind: string
    status: string
    stage: string
    error: string
    created: number
  }>
  bindings: DebugBinding[]
}
export interface AssetAuditLog {
  id: string
  chapter: string
  chapterTitle?: string
  revision: string
  assetKind: 'character' | 'lore' | 'fact'
  assetId: string
  action: 'create' | 'update' | 'merge'
  before: Record<string, any> | null
  after: Record<string, any> | null
  reverted: boolean
  revertResult?: { outcome: 'full' | 'partial' | 'preserved'; restored: string[]; preserved: string[] }
  created: number
}
export interface RevisionPlanResult {
  recommendedMode: 'local' | 'chapter'
  reason: string
  totalAnnotations: number
  localBlockCount: number
  unanchoredCount: number
  crossSceneImpact: boolean
  blocks: Array<{
    blockId: string
    startOffset: number
    endOffset: number
    preview: string
    annotationCount: number
    hasAuthorPriority: boolean
    annotationIds: string[]
  }>
}
export const decisionCategoryNames: Record<EditorialDecision['category'], string> = {
  tone: '文风基调',
  plot_lock: '剧情锁定',
  constraint: '创作约束',
  character_rule: '人物规范',
}
export const decisionScopeNames: Record<EditorialDecision['scope'], string> = {
  book: '全书',
  volume: '本卷',
  chapter: '本章',
}
export const workflowKindNames: Record<string, string> = {
  blueprint: '立项蓝图生成',
  blueprint_outlines: '批量小纲生成',
  draft_generate: '章节初稿',
  annotations_review: 'AI 复审挂载批注',
  revise_local: '局部并行修订',
  revise_chapter: '整章统筹修订',
  length_adjust: '定幅扩精',
  complete_archive: '完章静默归档入库',
  archive_outline: '从归档概括小纲',
  archive_storyboard: '从归档拆分分镜',
  archive_reverse_sync: '从归档同步小纲与分镜',
}
export const factKindNames: Record<FactKind, string> = {
  temporary: '短期状态',
  condition: '持续状态',
  possession: '物品归属',
  knowledge: '人物认知',
  disclosure: '读者披露',
  event: '关键事件',
  open_action: '未完动作',
}
export const characterRoleNames: Record<CharacterRole, string> = {
  protagonist: '主角',
  major: '核心配角',
  supporting: '配角',
  antagonist: '对立/反派',
  other: '其他',
}
export const characterStatusNames: Record<CharacterStatus, string> = {
  active: '在场/活跃',
  inactive: '暂离/退场',
  deceased: '已故',
  unknown: '下落不明',
}
export const loreCategoryNames: Record<LoreCategory, string> = {
  location: '地点地理',
  faction: '势力组织',
  item: '重要道具',
  rule: '世界规则',
  term: '专有名词',
  plot: '伏笔与暗线',
  other: '其他词条',
}
export const states: Record<string, string> = {
  empty: '草稿',
  pending: '待归档',
  stale: '待重建',
  ready: '已归档',
  done: '已完成',
  running: '进行中',
  queued: '排队中',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
}

export interface AgentRuntimeToolTrace {
  toolName: string
  args: unknown
  summary: string
  isError: boolean
  durationMs?: number
}
export type AgentSourceKind = 'workflow' | 'chief_chat' | 'organizer' | 'legacy_job'
export type AgentRunStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'
export type AgentRunPhase =
  | 'queued'
  | 'connecting'
  | 'thinking'
  | 'tool'
  | 'streaming'
  | 'repairing'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export interface AgentRuntimeItem {
  id: string
  source: AgentSourceKind
  status: AgentRunStatus
  phase: AgentRunPhase
  bookId: string
  bookTitle: string
  chapterId: string
  chapterTitle: string
  volumeName: string
  role: string
  roleLabel: string
  workflowKind: string
  workflowLabel: string
  taskLabel: string
  graphId?: string
  nodeKey?: string
  jobId?: string
  multiNodeWorkflow?: boolean
  canCancel: boolean
  canRetry: boolean
  gatewayId: string
  gatewayName: string
  modelId?: string
  model: string
  protocol: string
  thinkingLevel?: ThinkingLevel
  timeoutSec?: number
  thinkingChars: number
  outputChars: number
  thinkingPreview: string
  toolDesc: string
  usage?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    totalTokens: number
  }
  error: string
  events: Array<{
    at: number
    kind: 'start' | 'thinking' | 'tool' | 'streaming' | 'repair' | 'retry' | 'done' | 'error'
    text: string
  }>
  toolTrace: AgentRuntimeToolTrace[]
  startedAt: number
  queuedAt?: number
  runningAt?: number
  finishedAt?: number
  updatedAt: number
}

export interface GatewaySlotItem {
  id: string
  name: string
  active: number
  limit: number
  queued: number
}

export interface AgentTaskNotification {
  id: string
  seq: number
  source: AgentSourceKind
  status: 'done' | 'failed'
  bookId: string
  bookTitle: string
  chapterId: string
  chapterTitle: string
  volumeName: string
  role: string
  roleLabel: string
  workflowKind: string
  workflowLabel: string
  taskLabel: string
  agentCount: number
  graphId?: string
  jobId?: string
  model: string
  error: string
  startedAt: number
  finishedAt: number
}

export interface AgentRuntimeSummary {
  runningCount: number
  queuedCount: number
  activeCount: number
  activeBookCount: number
  recentFailedCount: number
  latestFailureAt: number
  completionSeq?: number
  serverTime: number
}

export interface AgentRuntimeSnapshot {
  summary: AgentRuntimeSummary
  gateways: GatewaySlotItem[]
  active: AgentRuntimeItem[]
  recent: AgentRuntimeItem[]
}

type RuntimeSubscriber = {
  mode: 'full' | 'summary'
  onData: (data: any) => void
  onStatus?: (connected: boolean) => void
  onCompletion?: (item: AgentTaskNotification) => void
}

// Singleton shared EventSource for /api/runtime/agents/stream across App + AgentStatus
// Prevents opening redundant SSE connections and avoids exhausting HTTP/1.1's 6-connection pool.
const runtimeHub = {
  es: null as EventSource | null,
  activeMode: null as 'full' | 'summary' | null,
  connected: false,
  retryTimer: null as ReturnType<typeof setTimeout> | null,
  backoffMs: 1000,
  hasConnectedOnce: false,
  lastSeq: -1,
  lastFull: null as AgentRuntimeSnapshot | null,
  lastSummary: null as AgentRuntimeSummary | null,
  subscribers: new Set<RuntimeSubscriber>(),
}

function desiredRuntimeMode(): 'full' | 'summary' | null {
  if (runtimeHub.subscribers.size === 0) return null
  for (const sub of runtimeHub.subscribers) {
    if (sub.mode === 'full') return 'full'
  }
  return 'summary'
}

function disconnectRuntimeHub() {
  if (runtimeHub.retryTimer) {
    clearTimeout(runtimeHub.retryTimer)
    runtimeHub.retryTimer = null
  }
  if (runtimeHub.es) {
    runtimeHub.es.close()
    runtimeHub.es = null
  }
  runtimeHub.activeMode = null
  runtimeHub.connected = false
}

function syncRuntimeHubConnection() {
  const want = desiredRuntimeMode()
  if (!want) {
    disconnectRuntimeHub()
    return
  }
  if (runtimeHub.es && runtimeHub.activeMode === want) return

  disconnectRuntimeHub()
  runtimeHub.activeMode = want

  const qs = new URLSearchParams()
  if (want === 'summary') qs.set('mode', 'summary')
  if (runtimeHub.hasConnectedOnce && runtimeHub.lastSeq >= 0) {
    qs.set('afterSeq', String(runtimeHub.lastSeq))
  }
  const suffix = qs.toString()
  const url = suffix ? `/api/runtime/agents/stream?${suffix}` : '/api/runtime/agents/stream'
  const es = new EventSource(url)
  runtimeHub.es = es

  es.onopen = () => {
    if (runtimeHub.es !== es) return
    runtimeHub.hasConnectedOnce = true
    runtimeHub.backoffMs = 1000
    runtimeHub.connected = true
    for (const sub of runtimeHub.subscribers) sub.onStatus?.(true)
  }

  es.onmessage = (evt) => {
    if (runtimeHub.es !== es) return
    try {
      const parsed = JSON.parse(evt.data)
      if (want === 'full') {
        const snap = parsed as AgentRuntimeSnapshot
        const seq = snap?.summary?.completionSeq
        if (typeof seq === 'number' && Number.isFinite(seq) && seq > runtimeHub.lastSeq) {
          runtimeHub.lastSeq = seq
        }
        runtimeHub.lastFull = snap
        runtimeHub.lastSummary = snap.summary
        for (const sub of runtimeHub.subscribers) {
          sub.onData(sub.mode === 'full' ? snap : snap.summary)
        }
      } else {
        const sum = parsed as AgentRuntimeSummary
        const seq = sum?.completionSeq
        if (typeof seq === 'number' && Number.isFinite(seq) && seq > runtimeHub.lastSeq) {
          runtimeHub.lastSeq = seq
        }
        runtimeHub.lastSummary = sum
        for (const sub of runtimeHub.subscribers) {
          if (sub.mode === 'summary') sub.onData(sum)
        }
      }
    } catch {
      // ignore keepalive comments
    }
  }

  es.addEventListener('completion', (evt) => {
    if (runtimeHub.es !== es) return
    try {
      const notif = JSON.parse((evt as MessageEvent).data) as AgentTaskNotification
      if (typeof notif.seq === 'number' && Number.isFinite(notif.seq) && notif.seq > runtimeHub.lastSeq) {
        runtimeHub.lastSeq = notif.seq
      }
      for (const sub of runtimeHub.subscribers) sub.onCompletion?.(notif)
    } catch {
      // ignore malformed completion payload
    }
  })

  es.onerror = () => {
    if (runtimeHub.es !== es) return
    runtimeHub.connected = false
    for (const sub of runtimeHub.subscribers) sub.onStatus?.(false)
    es.close()
    runtimeHub.es = null
    runtimeHub.activeMode = null
    if (runtimeHub.subscribers.size === 0) return
    runtimeHub.retryTimer = setTimeout(() => {
      runtimeHub.retryTimer = null
      runtimeHub.backoffMs = Math.min(runtimeHub.backoffMs * 2, 10000)
      syncRuntimeHubConnection()
    }, runtimeHub.backoffMs)
  }
}

export function subscribeAgentRuntime(
  mode: 'full',
  onData: (data: AgentRuntimeSnapshot) => void,
  onStatus?: (connected: boolean) => void,
  onCompletion?: (item: AgentTaskNotification) => void,
): () => void
export function subscribeAgentRuntime(
  mode: 'summary',
  onData: (data: AgentRuntimeSummary) => void,
  onStatus?: (connected: boolean) => void,
  onCompletion?: (item: AgentTaskNotification) => void,
): () => void
export function subscribeAgentRuntime(
  mode: 'full' | 'summary',
  onData: (data: any) => void,
  onStatus?: (connected: boolean) => void,
  onCompletion?: (item: AgentTaskNotification) => void,
): () => void {
  const sub: RuntimeSubscriber = { mode, onData, onStatus, onCompletion }
  runtimeHub.subscribers.add(sub)
  if (runtimeHub.connected) onStatus?.(true)
  if (mode === 'full' && runtimeHub.lastFull) onData(runtimeHub.lastFull)
  else if (mode === 'summary' && runtimeHub.lastSummary) onData(runtimeHub.lastSummary)
  syncRuntimeHubConnection()

  return () => {
    runtimeHub.subscribers.delete(sub)
    onStatus?.(false)
    syncRuntimeHubConnection()
  }
}

// getRandomValues also works on an HTTP-only LAN origin.
export function clientId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const s = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return [s.slice(0, 8), s.slice(8, 12), s.slice(12, 16), s.slice(16, 20), s.slice(20)].join('-')
}

export type MigrationConflictMode = 'skip' | 'overwrite' | 'copy'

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

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback
  const star = header.match(/filename\*=UTF-8''([^;]+)/i)
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim())
    } catch {
      // ignore malformed URI sequence
    }
  }
  const plain = header.match(/filename="?([^";]+)"?/i)
  return plain?.[1]?.trim() || fallback
}

export async function exportMigrationZip(options: {
  bookIds?: string[]
  includeAgentSettings?: boolean
  includeGateways?: boolean
  includeSecrets?: boolean
}): Promise<{ filename: string; size: number }> {
  const r = await fetch('/api/migration/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  })
  if (!r.ok) {
    if (r.status === 401) window.dispatchEvent(new Event('signed-out'))
    let msg = '导出迁移包失败'
    try {
      const data = await r.json()
      if (data?.error) msg = data.error
    } catch {}
    throw new ApiError(r.status, msg)
  }
  const blob = await r.blob()
  const filename = filenameFromDisposition(
    r.headers.get('Content-Disposition'),
    `xuande-migration-${new Date().toISOString().slice(0, 10)}.zip`,
  )
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return { filename, size: blob.size }
}

export async function inspectMigrationZip(file: File): Promise<MigrationInspectResult> {
  const r = await fetch('/api/migration/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file,
  })
  const data = await r.json()
  if (!r.ok) {
    if (r.status === 401) window.dispatchEvent(new Event('signed-out'))
    throw new ApiError(r.status, data.error || '解析迁移包失败')
  }
  return data
}

export async function importMigrationZip(
  file: File,
  options: {
    conflict: MigrationConflictMode
    bookIds?: string[]
    importAgentSettings?: boolean
    importGateways?: boolean
  },
): Promise<ImportMigrationResult> {
  const qs = new URLSearchParams({
    conflict: options.conflict,
    importAgentSettings: options.importAgentSettings ? '1' : '0',
    importGateways: options.importGateways ? '1' : '0',
  })
  if (options.bookIds !== undefined) {
    qs.set('bookIds', options.bookIds.join(','))
  }
  const r = await fetch('/api/migration/import?' + qs.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file,
  })
  const data = await r.json()
  if (!r.ok) {
    if (r.status === 401) window.dispatchEvent(new Event('signed-out'))
    throw new ApiError(r.status, data.error || '导入迁移包失败')
  }
  return data
}
