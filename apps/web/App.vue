<script setup lang="ts">
import {
  ref,
  computed,
  defineAsyncComponent,
  onMounted,
  watch,
  onErrorCaptured,
  onBeforeUnmount,
  nextTick,
} from 'vue'
import {
  api,
  apiGetDedup,
  ApiError,
  computeWordBudget,
  countWords,
  roleNames,
  states,
  subscribeAgentRuntime,
  subscribeWorkflowGraph,
  type AgentRuntimeItem,
  type AgentRuntimeSummary,
  type AgentTaskNotification,
  type AnnotationItem,
  type Book,
  type BookSummary,
  type Chapter,
  type CharacterCard,
  type Detail,
  type Draft,
  type LoreEntry,
  type Notes,
  type StyleReference,
  type StyleReferencesMode,
  type DraftMode,
  type WorkflowGraph,
  type WriterStyleCatalog,
} from './client'
import UiIcon from './UiIcon.vue'
import ActionDialog from './ActionDialog.vue'
import ConfirmDialogHost from './ConfirmDialogHost.vue'
import { closeBrowserGateway } from './browserGateway'
import { clearConfirmDialogs } from './confirmDialog'

const StyleRefBar = defineAsyncComponent(() => import('./StyleRefBar.vue'))
const BookWriterStyleCard = defineAsyncComponent(() => import('./BookWriterStyleCard.vue'))
const Assistant = defineAsyncComponent(() => import('./Assistant.vue'))
const ChiefChat = defineAsyncComponent(() => import('./ChiefChat.vue'))
const SelectionToolbar = defineAsyncComponent(() => import('./SelectionToolbar.vue'))
const AgentNotificationToast = defineAsyncComponent(() => import('./AgentNotificationToast.vue'))
const WorkflowTraceCard = defineAsyncComponent(() => import('./WorkflowTraceCard.vue'))
import {
  clearAllNotifications,
  dispatchTaskNotification,
  initNotificationListeners,
} from './notifications'
import {
  prosePosition,
  type ProsePosition,
  getTextareaRangeMetrics,
  getTextareaSelectionPosition,
  type SelectionPosition,
} from './textarea-caret'

const ReviewSelectPane = defineAsyncComponent(() => import('./ReviewSelectPane.vue'))
const ReadingView = defineAsyncComponent(() => import('./ReadingView.vue'))
const CodeOverlay = defineAsyncComponent(() => import('./CodeOverlay.vue'))

const Settings = defineAsyncComponent(() => import('./Settings.vue'))
const Import = defineAsyncComponent(() => import('./Import.vue'))
const BookOverview = defineAsyncComponent(() => import('./BookOverview.vue'))
const Bookshelf = defineAsyncComponent(() => import('./Bookshelf.vue'))
const AssetOrganizer = defineAsyncComponent(() => import('./AssetOrganizer.vue'))
const CharacterCards = defineAsyncComponent(() => import('./CharacterCards.vue'))
const LoreVault = defineAsyncComponent(() => import('./LoreVault.vue'))
const CanonLedger = defineAsyncComponent(() => import('./CanonLedger.vue'))
const TimelineView = defineAsyncComponent(() => import('./TimelineView.vue'))
const OutlineBoard = defineAsyncComponent(() => import('./OutlineBoard.vue'))
const GlobalSearch = defineAsyncComponent(() => import('./GlobalSearch.vue'))
const BatchArchive = defineAsyncComponent(() => import('./BatchArchive.vue'))
const DiffView = defineAsyncComponent(() => import('./DiffView.vue'))
const ProposalInbox = defineAsyncComponent(() => import('./ProposalInbox.vue'))
const BlueprintWizard = defineAsyncComponent(() => import('./BlueprintWizard.vue'))
const StoryboardEditor = defineAsyncComponent(() => import('./StoryboardEditor.vue'))
const DecisionsLedger = defineAsyncComponent(() => import('./DecisionsLedger.vue'))
const loadAnnotationRail = () => import('./AnnotationRail.vue')
const AnnotationRail = defineAsyncComponent(loadAnnotationRail)

type AnnotationRailHandle = {
  refresh: (dedup?: boolean) => Promise<void>
  triggerAiReview: () => Promise<void>
  setFilter: (next: AnnotationFilterMode) => void
}

type AssetTab = keyof Notes | 'lore' | 'proposals' | 'canon' | 'timeline' | 'structure' | 'decisions'
type AnnotationFilterMode = 'all' | 'continuity' | 'editor' | 'author'

const authed = ref(false)
const loading = ref(true)
const chapterLoading = ref(false)
const password = ref('')
const message = ref('')
const books = ref<BookSummary[]>([])
const book = ref<Book>()
const bookLocked = computed(() => Boolean(book.value?.meta?.locked))
const lockingBookId = ref('')
const detail = ref<Detail>()
const text = ref('')
const editor = ref<HTMLTextAreaElement>()
const backdrop = ref<HTMLDivElement>()
const reviewPaneRef = ref<any>(null)
const panel = ref<InstanceType<typeof Assistant>>()
const assetChiefOpen = ref(false)
const assetChiefRef = ref<InstanceType<typeof ChiefChat>>()
const annotationRailRef = ref<AnnotationRailHandle | null>(null)
const storyboardEditorRef = ref<{
  reload: () => Promise<void>
  flush?: () => Promise<void> | void
  flushKeepalive?: () => Promise<void> | void
  hasUnsaved?: () => boolean
} | null>(null)
const chapterMode = ref<'prose' | 'storyboard'>('prose')
const reviewSelectMode = ref(false)
const reviewSelectionRange = ref<{ start: number; end: number }>({ start: 0, end: 0 })
const showAnnotationRail = ref(false)
const openAnnotationCount = ref(0)
const chapterAnnotations = ref<AnnotationItem[]>([])
const annotationFilter = ref<AnnotationFilterMode>('all')
const activeAnnotationId = ref('')
const showStoryboardDrawer = ref(false)
const confirmLogoutOpen = ref(false)
const loggingOut = ref(false)
const confirmAiReviewOpen = ref(false)
const aiReviewSubmitting = ref(false)
const showMoreMenu = ref(false)
const showTocMenu = ref(false)
const mobileAssetsOpen = ref(false)
function safeGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function safeSetItem(key: string, val: string) {
  try {
    localStorage.setItem(key, val)
  } catch {
    // ignore storage quota or private-mode restriction
  }
}
function safeRemoveItem(key: string) {
  try {
    localStorage.removeItem(key)
  } catch {
    // ignore
  }
}

const desktopAssetsOpen = ref(safeGetItem('xuande.desktopAssetsOpen') !== '0')
watch(desktopAssetsOpen, (v) => safeSetItem('xuande.desktopAssetsOpen', v ? '1' : '0'))
const activeV2GraphByChapter = ref<Record<string, string>>({})
const activeV2GraphId = computed(() =>
  detail.value ? (activeV2GraphByChapter.value[detail.value.id] ?? '') : '',
)
function setActiveChapterGraph(chapterId: string | undefined, graphId: string) {
  if (!chapterId) return
  if (graphId) {
    activeV2GraphByChapter.value = { ...activeV2GraphByChapter.value, [chapterId]: graphId }
  } else if (chapterId in activeV2GraphByChapter.value) {
    const next = { ...activeV2GraphByChapter.value }
    delete next[chapterId]
    activeV2GraphByChapter.value = next
  }
}
const pendingRevisionGraph = ref<WorkflowGraph | null>(null)
const comparedDraft = ref<Draft | null>(null)
const revisionModalGraph = ref<WorkflowGraph | null>(null)
const applyingRevision = ref(false)
const discardingRevision = ref(false)
const seenAutoOpenRevisionIds = new Set<string>()
const handledReverseSyncGraphIds = new Set<string>()
const draftGenerating = ref(false)
const lengthAdjusting = ref(false)
const chapterGraphSnapshots = ref<Record<string, WorkflowGraph>>({})
const dismissedInlineGraphIds = ref<Record<string, boolean>>({})
const debugTarget = ref<{ bookId?: string; chapterId?: string; graphId?: string; seq: number } | null>(null)
const bgArchivingChapters = ref<string[]>([])
const completingChapter = ref(false)
const confirmReArchiveOpen = ref(false)
const currentChapterArchiving = computed(() =>
  Boolean(detail.value && bgArchivingChapters.value.includes(detail.value.id)),
)
const workPage = ref('')
const title = ref('')
const volume = ref('第一卷')
const selectedBook = ref('')
const saveState = ref('')
const error = ref('')
const mobilePane = ref('正文')
const historyText = ref('')
const historyId = ref('')
const remote = ref<Detail>()
const formNotes = ref<Notes>({ world: '', outline: '', characters: '', notes: '', style: '' })
const noteTab = ref<AssetTab>('characters')
const canonInitialStatus = ref<'all' | 'pending'>('all')

// Global light / dark theme & editorial writing appearance preferences
const storedColorTheme = safeGetItem('xuande.colorTheme')
const colorTheme = ref<'light' | 'dark'>(
  storedColorTheme === 'dark' ||
    (!storedColorTheme &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches)
    ? 'dark'
    : 'light',
)
const storedLightPaper = safeGetItem('xuande.lastLightPaperTheme')
const lastLightPaperTheme = ref<'paper' | 'sepia'>(
  storedLightPaper === 'sepia' ? 'sepia' : 'paper',
)
const storedPaperTheme = safeGetItem('xuande.theme')
const paperTheme = ref<'paper' | 'sepia' | 'night'>(
  storedPaperTheme === 'paper' || storedPaperTheme === 'sepia' || storedPaperTheme === 'night'
    ? storedPaperTheme
    : colorTheme.value === 'dark'
      ? 'night'
      : 'paper',
)
const fontSize = ref<number>(Number(safeGetItem('xuande.fontSize') || 18))
const showAppearance = ref(false)
const showWordTarget = ref(false)
const chapterTargetInput = ref('')
const chapterTargetSaving = ref(false)

function applyColorTheme(theme: 'light' | 'dark') {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.theme = theme
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#14161a' : '#ede9e0')
}

function toggleColorTheme() {
  if (colorTheme.value === 'dark') {
    colorTheme.value = 'light'
    if (paperTheme.value === 'night') {
      paperTheme.value = lastLightPaperTheme.value
    }
  } else {
    if (paperTheme.value === 'paper' || paperTheme.value === 'sepia') {
      lastLightPaperTheme.value = paperTheme.value
      safeSetItem('xuande.lastLightPaperTheme', paperTheme.value)
    }
    colorTheme.value = 'dark'
    paperTheme.value = 'night'
  }
}

watch(
  colorTheme,
  (v) => {
    safeSetItem('xuande.colorTheme', v)
    applyColorTheme(v)
  },
  { immediate: true },
)
watch(paperTheme, (v) => {
  safeSetItem('xuande.theme', v)
  if (v === 'paper' || v === 'sepia') {
    lastLightPaperTheme.value = v
    safeSetItem('xuande.lastLightPaperTheme', v)
  }
})
watch(fontSize, (v) => safeSetItem('xuande.fontSize', String(v)))

const currentWordCount = computed(() => countWords(text.value))
const currentWordBudget = computed(() =>
  computeWordBudget(book.value?.meta, detail.value?.targetWords),
)
const wordBudgetState = computed<'ok' | 'under' | 'over' | ''>(() => {
  const b = currentWordBudget.value
  if (!b) return ''
  const n = currentWordCount.value
  if (n > b.max) return 'over'
  if (n >= b.min) return 'ok'
  return 'under'
})
const viewFinalizedDiff = ref(false)
const isFinalized = computed(() => Boolean(detail.value?.revision))
const hasFinalizedEdits = computed(() =>
  Boolean(detail.value?.revision && text.value !== detail.value.text),
)
const finalizedWordCount = computed(() => countWords(detail.value?.text ?? ''))
const finalizedWordDelta = computed(() => currentWordCount.value - finalizedWordCount.value)
watch(hasFinalizedEdits, (edited) => {
  if (!edited) viewFinalizedDiff.value = false
})

const noteLabels: Record<keyof Notes, string> = {
  world: '世界观',
  outline: '全书大纲',
  characters: '人物设定',
  notes: '作者笔记',
  style: '作品文风',
}
const assetSections: { key: AssetTab; label: string; group: 'asset' | 'note' }[] = [
  { key: 'characters', label: '人物设定', group: 'asset' },
  { key: 'lore', label: '词条百科', group: 'asset' },
  { key: 'canon', label: '正史台账', group: 'asset' },
  { key: 'proposals', label: '自动入库审计', group: 'asset' },
  { key: 'timeline', label: '故事时间轴', group: 'asset' },
  { key: 'structure', label: '卷章结构', group: 'asset' },
  { key: 'world', label: '世界观', group: 'note' },
  { key: 'outline', label: '全书大纲', group: 'note' },
  { key: 'notes', label: '作者笔记', group: 'note' },
  { key: 'style', label: '作品文风', group: 'note' },
  { key: 'decisions', label: '编辑部决议', group: 'note' },
]
const validAssetKeys = new Set<string>(assetSections.map((s) => s.key))
const isTextNoteTab = computed(
  () => noteTab.value === 'world' || noteTab.value === 'outline' || noteTab.value === 'notes' || noteTab.value === 'style',
)
const isAssetHubTab = computed(() =>
  ['characters', 'lore', 'proposals', 'canon', 'timeline', 'structure', 'decisions'].includes(noteTab.value),
)

const appVersion = __XUANDE_VERSION__
const settingsPage = ref(location.pathname === '/settings' || location.pathname === '/agents')
type SettingsTab = 'agents' | 'system' | 'models' | 'mcp' | 'migration' | 'status'
const settingsLinks = [
  { id: 'agents', label: 'Agent 设置', shortLabel: 'Agent', icon: 'agents' },
  { id: 'system', label: '全局提示词', shortLabel: '全局', icon: 'text' },
  { id: 'models', label: '模型设置', shortLabel: '模型', icon: 'layers' },
  { id: 'mcp', label: 'MCP 接入', shortLabel: 'MCP', icon: 'compass' },
  { id: 'migration', label: '数据迁移', shortLabel: '迁移', icon: 'archive' },
  { id: 'status', label: '运行状态', shortLabel: '状态', icon: 'activity' },
] as const

const agentSummary = ref<AgentRuntimeSummary | null>(null)
const seenFailureAt = ref<number>(Number(safeGetItem('xuande.agentsSeenFailureAt') || 0))
let stopAgentSummaryStream: (() => void) | null = null

const agentActiveCount = computed(() => agentSummary.value?.activeCount ?? 0)
const agentRunningCount = computed(() => agentSummary.value?.runningCount ?? 0)
const agentQueuedCount = computed(() => agentSummary.value?.queuedCount ?? 0)
const agentRecentFailedCount = computed(() => agentSummary.value?.recentFailedCount ?? 0)
const hasUnreadFailures = computed(
  () =>
    agentRecentFailedCount.value > 0 &&
    (agentSummary.value?.latestFailureAt ?? 0) > seenFailureAt.value,
)
const showTopbarAgentCapsule = computed(
  () => agentActiveCount.value > 0 || hasUnreadFailures.value,
)
const topbarAgentCapsuleText = computed(() => {
  const parts: string[] = []
  if (agentRunningCount.value > 0) parts.push(`${agentRunningCount.value} 运行中`)
  if (agentQueuedCount.value > 0) parts.push(`${agentQueuedCount.value} 排队`)
  if (!parts.length && hasUnreadFailures.value) {
    return `${agentRecentFailedCount.value} 异常`
  }
  return parts.join(' · ')
})

function markAgentFailuresSeen(at = Date.now()) {
  const target = Math.max(at, agentSummary.value?.latestFailureAt ?? 0)
  if (target > seenFailureAt.value) {
    seenFailureAt.value = target
    safeSetItem('xuande.agentsSeenFailureAt', String(target))
  }
}

watch(
  authed,
  (isAuthed) => {
    stopAgentSummaryStream?.()
    stopAgentSummaryStream = null
    if (!isAuthed) {
      agentSummary.value = null
      clearAllNotifications()
      stopAllBgArchiveWatchers()
      stopAllChapterGraphWatchers()
      return
    }
    initNotificationListeners()
    stopAgentSummaryStream = subscribeAgentRuntime(
      'summary',
      (s) => {
        const prevActive = agentSummary.value?.activeCount ?? 0
        agentSummary.value = s
        if (agentsPage.value && s.latestFailureAt > 0) {
          markAgentFailuresSeen(s.latestFailureAt)
        }
        if (
          book.value &&
          (s.activeCount !== prevActive ||
            (s.activeCount === 0 && bgArchivingChapters.value.length > 0))
        ) {
          void syncBookRunningArchives(book.value.id, true)
        }
      },
      undefined,
      (notif: AgentTaskNotification) => {
        dispatchTaskNotification(
          notif,
          (target) => {
            void jumpFromAgent(target)
          },
          { suppressed: codeViewActive.value },
        )
      },
    )
  },
  { immediate: true },
)
onBeforeUnmount(() => {
  stopAgentSummaryStream?.()
  stopAgentSummaryStream = null
  stopAllBgArchiveWatchers()
  stopAllChapterGraphWatchers()
})

function currentTab(): SettingsTab {
  if (location.pathname === '/agents') return 'status'
  const id = new URLSearchParams(location.search).get('section')
  if (id === 'gateways') return 'models'
  return settingsLinks.find((link) => link.id === id)?.id ?? 'agents'
}
const settingsTab = ref<SettingsTab>(currentTab())
const lastSettingsTab = ref<SettingsTab>(settingsTab.value)
const agentsPage = computed(() => settingsPage.value && settingsTab.value === 'status')
const settingsEntryTitle = computed(() => {
  if (settingsPage.value) return '返回工作台'
  if (!modelReady.value) return '设置（尚未配置模型）'
  return '设置（Agent、模型、MCP、迁移、运行状态）'
})
const settingsRole = ref<keyof typeof roleNames | undefined>(currentSettingsRole())
const settingsFocus = ref<string | undefined>(undefined)
const writerStyles = ref<WriterStyleCatalog>({ presets: [], defaultId: '' })
const savingWriterStyle = ref(false)
function currentSettingsRole(): keyof typeof roleNames | undefined {
  const role = new URLSearchParams(location.search).get('role')
  return role && role in roleNames ? (role as keyof typeof roleNames) : undefined
}
const sidebarOpen = ref(false)
const desktopNavCollapsed = ref(safeGetItem('xuande.desktopNavCollapsed') === '1')
function toggleDesktopNav() {
  desktopNavCollapsed.value = !desktopNavCollapsed.value
  safeSetItem('xuande.desktopNavCollapsed', desktopNavCollapsed.value ? '1' : '0')
}
const bookContentsRef = ref<HTMLElement | null>(null)
const assistantVisible = ref(safeGetItem('xuande.assistantVisible') === '1')
watch(assistantVisible, (v) => safeSetItem('xuande.assistantVisible', v ? '1' : '0'))
const assistantWidth = ref<number>(Number(safeGetItem('xuande.assistantWidth') || 0))
const editorSelection = ref<{ start: number; text: string }>({ start: 0, text: '' })
const selectionPos = ref<SelectionPosition | null>(null)
const modelReady = ref(true)
const mobileFocus = ref(false)
const readingMode = ref(false)
const returnToOverview = ref(false)

const isReadingView = computed(
  () =>
    readingMode.value &&
    !settingsPage.value &&
    !agentsPage.value &&
    !workPage.value &&
    Boolean(book.value && detail.value),
)
const canEnterReadingMode = computed(
  () =>
    !settingsPage.value &&
    !agentsPage.value &&
    Boolean(book.value && book.value.chapters.length > 0) &&
    (!workPage.value || workPage.value === '作品总览'),
)

let readingEntry: { chapterId: string; position: ProsePosition } | undefined

function prosePane(): HTMLElement | undefined {
  return reviewSelectMode.value ? reviewPaneRef.value?.paneEl : editor.value
}

async function enterReadingMode() {
  if (!book.value || !book.value.chapters.length) return
  await flushIfNeeded()
  const pane = prosePane()
  readingEntry = pane?.clientHeight && detail.value
    ? { chapterId: detail.value.id, position: prosePosition(pane) }
    : undefined
  if (workPage.value) {
    showPage('', false)
  }
  if (!detail.value && activeChapterSummary.value) {
    await openChapter(activeChapterSummary.value.id, { syncActive: false })
  }
  if (!detail.value) return
  sidebarOpen.value = false
  mobilePane.value = '正文'
  mobileFocus.value = false
  showMoreMenu.value = false
  showTocMenu.value = false
  showAppearance.value = false
  showWordTarget.value = false
  viewFinalizedDiff.value = false
  clearEditorSelection()
  readingMode.value = true
}

async function exitReadingMode(position?: ProsePosition, goToProse = false) {
  const chapterId = detail.value?.id
  readingMode.value = false
  if (goToProse) chapterMode.value = 'prose'
  if (!position) return
  await nextTick()
  const pane = prosePane()
  if (!pane || detail.value?.id !== chapterId || readingMode.value) return
  prosePosition(pane, position)
  syncBackdropScroll()
}

const layoutStyle = computed(() =>
  assistantVisible.value && assistantWidth.value >= 290
    ? { '--assistant-width': `${assistantWidth.value}px` }
    : undefined,
)

function setAssistantWidth(width: number) {
  const clamped = Math.max(290, Math.min(580, Math.round(width)))
  assistantWidth.value = clamped
  safeSetItem('xuande.assistantWidth', String(clamped))
}

function resetAssistantWidth() {
  assistantWidth.value = 0
  safeRemoveItem('xuande.assistantWidth')
}

function closeMobileDrawer() {
  sidebarOpen.value = false
  if (mobilePane.value === '目录') mobilePane.value = '正文'
}

function toggleMobileFocus() {
  mobileFocus.value = !mobileFocus.value
  if (mobileFocus.value) {
    sidebarOpen.value = false
    showWordTarget.value = false
  }
}

function toggleChiefDrawer() {
  if (isMobileViewport()) {
    const opening = mobilePane.value !== '主编'
    mobilePane.value = opening ? '主编' : '正文'
    assistantVisible.value = opening
    sidebarOpen.value = false
  } else {
    assistantVisible.value = !assistantVisible.value
  }
}

watch([workPage, settingsPage, agentsPage, mobilePane, detail], () => {
  if (
    workPage.value ||
    settingsPage.value ||
    agentsPage.value ||
    mobilePane.value !== '正文' ||
    !detail.value
  ) {
    mobileFocus.value = false
  }
})

watch([workPage, settingsPage, agentsPage, detail], () => {
  if (workPage.value || settingsPage.value || agentsPage.value || !detail.value) {
    readingMode.value = false
  }
})

function bookPath(view: 'book' | 'manuscript', id = book.value?.id) {
  return id ? '/?' + new URLSearchParams({ book: id, view }) : '/'
}
async function goHome() {
  await flushIfNeeded()
  changeUrl('/')
  await syncPage()
}
async function overview() {
  if (!book.value) return
  await flushIfNeeded()
  changeUrl(bookPath('book'))
  await syncPage()
  if (Date.now() - lastBookFetchAt > 1000) {
    void refreshBookOnly().catch(() => {})
  }
}
const breadcrumb = computed(() =>
  agentsPage.value
    ? 'Agent 运行状态'
    : settingsPage.value
      ? settingsLinks.find((link) => link.id === settingsTab.value)?.label
      : (book.value?.title ?? '手稿编辑'),
)
const noteDrafts = new Map<string, Notes>()
const notesSaving = ref(false)
function normalizeNotes(src?: Partial<Notes>): Notes {
  return {
    world: src?.world ?? '',
    outline: src?.outline ?? '',
    characters: src?.characters ?? '',
    notes: src?.notes ?? '',
    style: src?.style ?? '',
  }
}
watch(
  () => book.value,
  (b) => {
    if (!b) {
      formNotes.value = normalizeNotes()
      return
    }
    const cached = noteDrafts.get(b.id)
    formNotes.value = cached ? normalizeNotes(cached) : normalizeNotes(b.notes)
  },
  { immediate: true, flush: 'sync' },
)
const notesChanged = computed(() => {
  if (!book.value) return false
  const baseline = normalizeNotes(book.value.notes)
  return Object.keys(noteLabels).some(
    (key) => (formNotes.value[key as keyof Notes] ?? '') !== baseline[key as keyof Notes],
  )
})
const pageHeading = ref<HTMLHeadingElement>()
watch(workPage, async (page) => {
  sidebarOpen.value = false
  showAppearance.value = false
  showWordTarget.value = false
  if (page) {
    await nextTick()
    pageHeading.value?.focus()
  } else if (!settingsPage.value && !agentsPage.value && book.value && detail.value) {
    void loadChapterAnnotations(book.value.id, detail.value.id)
    void loadChapterPendingRevision(book.value.id, detail.value.id)
  }
})
function changeUrl(path: string, replace = false) {
  if (location.pathname + location.search === path) return
  if (replace) window.history.replaceState({}, '', path)
  else window.history.pushState({}, '', path)
}
const lockedBlockedPages = new Set([
  '新建章节',
  '重命名章节',
  '立项蓝图',
  '导入手稿',
  '调整章序',
  '按章归档',
  '主编收件箱',
])
function showPage(page: string, autoLoadChapter = true) {
  if (bookLocked.value && lockedBlockedPages.has(page)) {
    notice('当前作品已锁定（只读模式），请先在书架或作品总览解锁后再进行调整')
    return
  }
  if (workPage.value !== page) returnToOverview.value = workPage.value === '作品总览' && !!page
  if (settingsPage.value) {
    settingsPage.value = false
    if (page) changeUrl('/')
  }
  if (!page || (new URLSearchParams(location.search).get('view') === 'notes' && page !== '作品设定'))
    changeUrl(bookPath('manuscript'))
  workPage.value = page
  sidebarOpen.value = false
  if (
    autoLoadChapter &&
    !page &&
    !settingsPage.value &&
    !agentsPage.value &&
    book.value &&
    !detail.value &&
    activeChapterSummary.value
  ) {
    openChapter(activeChapterSummary.value.id, { syncActive: false }).catch(caught)
  }
}
function displayNotes(tab: AssetTab) {
  if (!book.value) return
  const cached = noteDrafts.get(book.value.id)
  formNotes.value = cached ? normalizeNotes(cached) : normalizeNotes(book.value.notes)
  noteTab.value = tab
  showPage('作品设定')
}
async function syncPage() {
  settingsPage.value = location.pathname === '/settings' || location.pathname === '/agents'
  settingsTab.value = currentTab()
  if (settingsPage.value) lastSettingsTab.value = settingsTab.value
  settingsRole.value = currentSettingsRole()
  sidebarOpen.value = false
  workPage.value = ''
  if (agentsPage.value) {
    markAgentFailuresSeen()
    return
  }
  const query = new URLSearchParams(location.search)
  if (!settingsPage.value && authed.value) {
    if (query.get('view') === 'bookshelf') {
      books.value = await api('/books')
      workPage.value = '我的书架'
      return
    }
    const id = query.get('book') ?? book.value?.id
    if (!id || !books.value.some((b) => b.id === id)) return
    const wantsManuscript = query.get('view') === 'manuscript'
    if (book.value?.id !== id) await openBook(id, undefined, wantsManuscript)
    if (workPage.value === '稿件变更') return
    if (query.get('view') === 'notes') {
      const section = query.get('section') ?? 'world'
      displayNotes((validAssetKeys.has(section) ? section : 'world') as AssetTab)
    } else if (
      query.get('view') === 'outline' &&
      book.value?.chapters.some((ch) => ch.id === query.get('chapter'))
    ) {
      workPage.value = ''
      await openChapter(query.get('chapter')!)
      chapterMode.value = 'storyboard'
    } else if (query.get('view') === 'search') {
      workPage.value = '全书检索'
    } else if (query.get('view') === 'organize') {
      workPage.value = '主编收件箱'
    } else if (wantsManuscript) {
      if (!detail.value && activeChapterSummary.value) {
        await openChapter(activeChapterSummary.value.id, { syncActive: false })
      }
    } else {
      workPage.value = '作品总览'
    }
  }
}
function restorePage() {
  syncPage().catch(caught)
}
async function navigateSettings(
  open: boolean,
  tab: SettingsTab = 'agents',
  role?: keyof typeof roleNames,
  focus?: string,
) {
  if (open) {
    await flushIfNeeded()
    lastSettingsTab.value = tab
    settingsFocus.value = focus
    if (tab === 'status') markAgentFailuresSeen()
  } else {
    settingsFocus.value = undefined
  }
  const qs = new URLSearchParams()
  if (tab !== 'agents') qs.set('section', tab)
  if (role) qs.set('role', role)
  const suffix = qs.toString() ? '?' + qs.toString() : ''
  changeUrl(open ? '/settings' + suffix : bookPath('manuscript'))
  await syncPage()
  mobilePane.value = '正文'
}
function openWriterStyleLibrary() {
  void navigateSettings(true, 'agents', 'writer', 'writer-styles')
}
async function toggleSettingsHub() {
  if (settingsPage.value) {
    await navigateSettings(false)
  } else {
    await navigateSettings(true, lastSettingsTab.value)
  }
}
async function navigateAgents(open: boolean) {
  await navigateSettings(open, 'status')
}
async function openDebugDiagnostics(graphId = '') {
  debugTarget.value = {
    bookId: book.value?.id,
    chapterId: detail.value?.id,
    graphId,
    seq: Date.now(),
  }
  await navigateSettings(true, 'status')
}
async function jumpFromAgent(
  item: Pick<AgentRuntimeItem, 'bookId' | 'chapterId' | 'source' | 'workflowKind'>,
) {
  await flushIfNeeded()
  settingsPage.value = false
  if (item.bookId && book.value?.id !== item.bookId) {
    await openBook(item.bookId, item.chapterId || undefined, Boolean(item.chapterId))
  }
  if (!book.value || book.value.id !== item.bookId) {
    notice('无法定位到对应作品，可能已被删除')
    return
  }
  if (item.source === 'organizer') {
    await openOrganizer()
    return
  }
  if (item.workflowKind === 'blueprint' || item.workflowKind === 'blueprint_outlines') {
    showPage('立项蓝图')
    return
  }
  if (item.chapterId && book.value.chapters.some((c) => c.id === item.chapterId)) {
    workPage.value = ''
    changeUrl(bookPath('manuscript'))
    if (detail.value?.id !== item.chapterId) {
      await openChapter(item.chapterId)
    }
    if (
      item.workflowKind === 'archive_outline' ||
      item.workflowKind === 'archive_storyboard' ||
      item.workflowKind === 'archive_reverse_sync'
    ) {
      chapterMode.value = 'storyboard'
      mobilePane.value = '正文'
    } else if (item.source === 'chief_chat') {
      assistantVisible.value = true
      mobilePane.value = '主编'
    } else {
      mobilePane.value = '正文'
    }
    return
  }
  await overview()
  if (item.source === 'chief_chat') {
    assistantVisible.value = true
    mobilePane.value = '主编'
  }
}

const codeViewActive = ref(false)
let savedTitle = typeof document !== 'undefined' ? document.title : ''
let exitSeq = ''

function enterCodeView() {
  if (codeViewActive.value) return
  clearAllNotifications()
  savedTitle = document.title
  document.title = 'setup.py'
  exitSeq = ''
  ;(document.activeElement as HTMLElement | null)?.blur?.()
  codeViewActive.value = true
}

function leaveCodeView() {
  if (!codeViewActive.value) return
  codeViewActive.value = false
  exitSeq = ''
  document.title = savedTitle
}

function isBossKeyEvent(e: KeyboardEvent) {
  const isDesktop =
    window.matchMedia('(any-pointer: fine)').matches ||
    window.matchMedia('(hover: hover)').matches ||
    window.innerWidth >= 768
  if (!isDesktop || e.altKey || !(e.ctrlKey || e.metaKey)) return false
  return (
    e.code === 'Backquote' ||
    e.key === '~' ||
    e.key === '`' ||
    e.key === '～' ||
    e.key === '·' ||
    e.keyCode === 192
  )
}

function handleBossKeyUp(e: KeyboardEvent) {
  if (codeViewActive.value) return
  if (isBossKeyEvent(e)) {
    e.preventDefault()
    e.stopPropagation()
    enterCodeView()
  }
}

function handleShortcut(e: KeyboardEvent) {
  if (codeViewActive.value) {
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const ch =
        e.key.length === 1
          ? e.key.toLowerCase()
          : /^Key([A-Z])$/.test(e.code)
            ? e.code.slice(3).toLowerCase()
            : ''
      if (ch) {
        exitSeq = (exitSeq + ch).slice(-4)
        if (exitSeq === 'exit') {
          e.preventDefault()
          leaveCodeView()
        }
      }
    }
    return
  }
  if (isBossKeyEvent(e)) {
    e.preventDefault()
    e.stopPropagation()
    enterCodeView()
    return
  }
  if (!authed.value) return
  if (typeof document !== 'undefined' && Number(document.body.dataset.xdDialogCount || '0') > 0) {
    return
  }
  if (e.key === 'Escape' && revisionModalGraph.value && !applyingRevision.value && !discardingRevision.value) {
    e.preventDefault()
    revisionModalGraph.value = null
    return
  }
  if (e.key === 'Escape' && (showMoreMenu.value || showTocMenu.value)) {
    e.preventDefault()
    showMoreMenu.value = false
    showTocMenu.value = false
    return
  }
  if (e.key === 'Escape' && assistantVisible.value && !settingsPage.value && !workPage.value && !isReadingView.value) {
    e.preventDefault()
    assistantVisible.value = false
    if (mobilePane.value === '主编') mobilePane.value = '正文'
    return
  }
  const mod = e.ctrlKey || e.metaKey
  if (!mod) return
  if (e.key.toLowerCase() === 'k' && book.value) {
    e.preventDefault()
    void openSearch()
  } else if (e.key.toLowerCase() === 's') {
    if (!isReadingView.value && !settingsPage.value && !agentsPage.value && !workPage.value && detail.value) {
      e.preventDefault()
      flush()
        .then(() => notice('工作稿已保存'))
        .catch(caught)
    } else if (workPage.value === '作品设定' && notesChanged.value) {
      e.preventDefault()
      saveNotes().catch(caught)
    }
  }
}

const LAST_SERVER_ACTIVITY_KEY = 'xuande.lastServerActivityAt'
let lastBookFetchAt = 0
let lastVisibilitySyncAt = 0
let activeSyncSeq = 0

function recordSeenServerActivity(at?: number) {
  if (!at || !Number.isFinite(at) || at <= 0) return
  const prev = Number(safeGetItem(LAST_SERVER_ACTIVITY_KEY) || 0) || 0
  if (at > prev) safeSetItem(LAST_SERVER_ACTIVITY_KEY, String(at))
}

function syncLocalChapterFromBook(b: Book) {
  const serverId = b.meta?.lastChapterId
  if (serverId && b.chapters.some((c) => c.id === serverId)) {
    safeSetItem('xuande.chapter.' + b.id, serverId)
  }
  recordSeenServerActivity(b.meta?.lastChapterAt)
}

function resolveActiveChapter(b: Book | undefined, explicitId?: string): Chapter | undefined {
  if (!b?.chapters.length) return undefined
  if (explicitId) {
    const hit = b.chapters.find((c) => c.id === explicitId)
    if (hit) return hit
  }
  const serverId = b.meta?.lastChapterId
  if (serverId) {
    const hit = b.chapters.find((c) => c.id === serverId)
    if (hit) return hit
  }
  const localId = safeGetItem('xuande.chapter.' + b.id)
  if (localId) {
    const hit = b.chapters.find((c) => c.id === localId)
    if (hit) return hit
  }
  return b.chapters[0]
}

function resolveTargetBook(list: BookSummary[], queryBook: string | null): BookSummary | undefined {
  if (!list.length) return undefined
  if (queryBook) {
    const hit = list.find((b) => b.id === queryBook)
    if (hit) return hit
  }
  const seenAt = Number(safeGetItem(LAST_SERVER_ACTIVITY_KEY) || 0) || 0
  let latest: BookSummary | undefined
  for (const b of list) {
    const at = b.lastChapterAt ?? 0
    if (at > 0 && (!latest || at > (latest.lastChapterAt ?? 0))) latest = b
  }
  if (latest && (latest.lastChapterAt ?? 0) > seenAt) {
    return latest
  }
  return list.find((b) => b.id === safeGetItem('xuande.book')) ?? list[0]
}

function syncActiveChapter(bookId: string, chapterId: string) {
  const seq = ++activeSyncSeq
  if (book.value?.id === bookId) {
    book.value.meta = { ...book.value.meta, lastChapterId: chapterId }
  }
  const idx = books.value.findIndex((b) => b.id === bookId)
  if (idx >= 0) {
    books.value[idx] = { ...books.value[idx], lastChapterId: chapterId }
  }
  void api<{ lastChapterId: string; lastChapterAt: number }>(
    `/books/${bookId}/active-chapter`,
    'PUT',
    { chapterId },
    { keepalive: true },
  )
    .then((res) => {
      if (seq !== activeSyncSeq) return
      if (book.value?.id === bookId) {
        book.value.meta = {
          ...book.value.meta,
          lastChapterId: res.lastChapterId,
          lastChapterAt: res.lastChapterAt,
        }
      }
      const i = books.value.findIndex((b) => b.id === bookId)
      if (i >= 0) {
        books.value[i] = {
          ...books.value[i],
          lastChapterId: res.lastChapterId,
          lastChapterAt: res.lastChapterAt,
        }
      }
      recordSeenServerActivity(res.lastChapterAt)
    })
    .catch(() => {})
}

function handleVisibilityChange() {
  if (document.visibilityState !== 'visible') return
  if (!authed.value || loading.value) return
  const now = Date.now()
  if (now - lastVisibilitySyncAt < 2000) return
  lastVisibilitySyncAt = now
  if (workPage.value === '作品总览' && book.value) {
    void refreshBookOnly().catch(() => {})
  } else if (workPage.value === '我的书架') {
    void api<BookSummary[]>('/books')
      .then((list) => {
        books.value = list
      })
      .catch(() => {})
  } else if (
    !workPage.value &&
    !settingsPage.value &&
    !agentsPage.value &&
    book.value &&
    detail.value &&
    !saving &&
    text.value === detail.value.draft.text
  ) {
    const curBookId = book.value.id
    const curChId = detail.value.id
    const prevVer = detail.value.draft.version
    const prevRev = detail.value.revision
    void api<Detail>(`/books/${curBookId}/chapters/${curChId}`)
      .then((latest) => {
        if (book.value?.id !== curBookId || detail.value?.id !== curChId) return
        if (text.value !== detail.value.draft.text) return
        if (latest.draft.version !== prevVer || latest.revision !== prevRev) {
          setDetail(latest)
          notice('已自动同步另一设备的最新稿件')
        }
      })
      .catch(() => {})
  }
}

onMounted(() => {
  window.addEventListener('popstate', restorePage)
  window.addEventListener('keydown', handleShortcut, true)
  window.addEventListener('keyup', handleBossKeyUp, true)
  document.addEventListener('visibilitychange', handleVisibilityChange)
})
onBeforeUnmount(() => {
  window.removeEventListener('popstate', restorePage)
  window.removeEventListener('keydown', handleShortcut, true)
  window.removeEventListener('keyup', handleBossKeyUp, true)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})

const bp = computed(() => '/books/' + book.value?.id)
const cp = computed(() => bp.value + '/chapters/' + detail.value?.id)
const activeChapterSummary = computed<Chapter | undefined>(() => {
  if (!book.value?.chapters.length) return undefined
  if (!workPage.value && !settingsPage.value && !agentsPage.value && detail.value) {
    return book.value.chapters.find((c) => c.id === detail.value!.id) ?? detail.value
  }
  return resolveActiveChapter(book.value)
})
const currentTocChapterId = computed(() => {
  if (!book.value?.chapters.length) return ''
  if (detail.value && book.value.chapters.some((c) => c.id === detail.value!.id)) {
    return detail.value.id
  }
  return activeChapterSummary.value?.id ?? ''
})

let tocScrollSeq = 0
let tocResizeObserver: ResizeObserver | null = null
let lastTocVisible = false

function scrollTocToChapterNow(chapterId: string): boolean {
  const container = bookContentsRef.value
  if (!container || !chapterId || container.clientHeight <= 0) return false
  const buttons = container.querySelectorAll<HTMLButtonElement>('button.chapter[data-chapter-id]')
  let target: HTMLButtonElement | null = null
  for (const btn of buttons) {
    if (btn.dataset.chapterId === chapterId) {
      target = btn
      break
    }
  }
  if (!target) return false
  const containerRect = container.getBoundingClientRect()
  const itemRect = target.getBoundingClientRect()
  if (containerRect.height <= 0 || itemRect.height <= 0) return false
  const nextTop =
    container.scrollTop +
    (itemRect.top - containerRect.top) -
    (container.clientHeight - itemRect.height) / 2
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
  container.scrollTop = Math.max(0, Math.min(maxScroll, Math.round(nextTop)))
  return true
}

function scheduleTocScrollToCurrent() {
  const seq = ++tocScrollSeq
  void nextTick(() => {
    if (seq !== tocScrollSeq) return
    const chapterId = currentTocChapterId.value
    if (!chapterId) return
    if (!scrollTocToChapterNow(chapterId)) {
      requestAnimationFrame(() => {
        if (seq !== tocScrollSeq) return
        const latestId = currentTocChapterId.value
        if (latestId) scrollTocToChapterNow(latestId)
      })
    }
  })
}

watch(
  bookContentsRef,
  (el) => {
    tocResizeObserver?.disconnect()
    tocResizeObserver = null
    if (!el) {
      lastTocVisible = false
      return
    }
    lastTocVisible = el.clientHeight > 0
    if (lastTocVisible) {
      scheduleTocScrollToCurrent()
    }
    if (typeof ResizeObserver !== 'undefined') {
      tocResizeObserver = new ResizeObserver(() => {
        const visible = el.clientHeight > 0
        if (visible && !lastTocVisible) {
          lastTocVisible = true
          scheduleTocScrollToCurrent()
        } else if (!visible) {
          lastTocVisible = false
        }
      })
      tocResizeObserver.observe(el)
    }
  },
  { flush: 'post' },
)

watch(
  () => book.value?.id,
  (nextId, prevId) => {
    if (nextId && nextId !== prevId) {
      scheduleTocScrollToCurrent()
    }
  },
  { flush: 'post' },
)

watch(
  desktopNavCollapsed,
  (collapsed) => {
    if (!collapsed) scheduleTocScrollToCurrent()
  },
  { flush: 'post' },
)

watch(
  sidebarOpen,
  (open) => {
    if (open) scheduleTocScrollToCurrent()
  },
  { flush: 'post' },
)

onBeforeUnmount(() => {
  tocResizeObserver?.disconnect()
  tocResizeObserver = null
})
const chapterIndex = computed(() =>
  book.value && detail.value ? book.value.chapters.findIndex((c) => c.id === detail.value!.id) : -1,
)
const prevChapter = computed(() =>
  chapterIndex.value > 0 ? book.value?.chapters[chapterIndex.value - 1] : undefined,
)
const nextChapter = computed(() =>
  chapterIndex.value >= 0 && book.value ? book.value.chapters[chapterIndex.value + 1] : undefined,
)
function chapterStateTitle(ch: Chapter) {
  return `${states[ch.archive] ?? ch.archive} · ${(ch.wordCount ?? 0).toLocaleString()} 字`
}
const volumes = computed(() => {
  const ordered = (book.value?.volumes ?? []).map((v) => v.name)
  const used = new Set(book.value?.chapters.map((c) => c.volume) ?? [])
  const out: string[] = []
  for (const name of ordered) if (used.has(name)) out.push(name)
  for (const name of used) if (!out.includes(name)) out.push(name)
  return out
})
const volumeGroups = computed(() => {
  const map = new Map<string, Chapter[]>()
  for (const v of volumes.value) map.set(v, [])
  for (const ch of book.value?.chapters ?? []) {
    const list = map.get(ch.volume)
    if (list) list.push(ch)
  }
  return volumes.value.map((name) => ({ name, chapters: map.get(name) ?? [] }))
})
let timer: ReturnType<typeof setTimeout>
let toast: ReturnType<typeof setTimeout>
let saving: Promise<Draft> | null = null
let chapterReqSeq = 0

function notice(value: string) {
  message.value = value
  clearTimeout(toast)
  toast = setTimeout(() => (message.value = ''), 5500)
}
function caught(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e)
  error.value = msg
  notice(msg)
}
function openHistory() {
  historyText.value = ''
  historyId.value = ''
  showPage('版本对照')
}
function restoreHistory() {
  text.value = historyText.value
  changed()
  workPage.value = ''
}
function globalError(e: Event) {
  caught((e as CustomEvent).detail)
}
onMounted(() => window.addEventListener('workbench-error', globalError))
onBeforeUnmount(() => window.removeEventListener('workbench-error', globalError))
onErrorCaptured((e) => {
  caught(e)
  return false
})
async function init() {
  const query = new URLSearchParams(location.search)
  const isSettings = location.pathname === '/settings'
  const view = query.get('view')
  const needsManuscript = !isSettings && view === 'manuscript'
  const safeIdRe = /^[A-Za-z0-9_-]{1,80}$/
  const rawHintBook = query.get('book') || safeGetItem('xuande.book') || ''
  const hintBook = safeIdRe.test(rawHintBook) ? rawHintBook : ''
  const rawHintChapter =
    query.get('chapter') || (hintBook ? safeGetItem('xuande.chapter.' + hintBook) || '' : '')
  const hintChapter = safeIdRe.test(rawHintChapter) ? rawHintChapter : ''

  const booksPromise = api<BookSummary[]>('/books')
  const settingsPromise = api<{ models?: unknown[]; modelReady?: boolean; writerStyles?: WriterStyleCatalog }>('/settings').catch(() => null)
  const bookPromise =
    hintBook && !isSettings && view !== 'bookshelf'
      ? api<Book>('/books/' + encodeURIComponent(hintBook)).catch(() => null)
      : Promise.resolve(null)
  const chapterPromise =
    hintBook && hintChapter && needsManuscript
      ? api<Detail>('/books/' + encodeURIComponent(hintBook) + '/chapters/' + encodeURIComponent(hintChapter)).catch(() => null)
      : Promise.resolve(null)

  books.value = await booksPromise
  authed.value = true
  void settingsPromise.then((s) => {
    if (s) {
      modelReady.value = Boolean(s.modelReady ?? (Array.isArray(s.models) && s.models.length > 0))
      if (s.writerStyles) writerStyles.value = s.writerStyles
    }
  })
  const target = resolveTargetBook(books.value, query.get('book'))
  for (const b of books.value) recordSeenServerActivity(b.lastChapterAt)
  if (target) {
    const prefetchedBook = target.id === hintBook ? await bookPromise : null
    const prefetchedChapter = target.id === hintBook ? await chapterPromise : null
    if (prefetchedBook) {
      book.value = prefetchedBook
      lastBookFetchAt = Date.now()
      selectedBook.value = target.id
      safeSetItem('xuande.book', target.id)
      syncLocalChapterFromBook(prefetchedBook)
      detail.value = undefined
      text.value = ''
      syncBgArchivingChapters()
      void syncBookRunningArchives(target.id)
      if (needsManuscript) {
        const explicitChapter = query.get('chapter') || undefined
        const first = resolveActiveChapter(prefetchedBook, explicitChapter)?.id
        if (prefetchedChapter && first === prefetchedChapter.id) {
          setDetail(prefetchedChapter)
          safeSetItem('xuande.chapter.' + target.id, first)
          if (explicitChapter) syncActiveChapter(target.id, first)
        } else if (first) {
          await openChapter(first, { syncActive: Boolean(explicitChapter) })
        }
      }
    } else {
      await openBook(target.id, query.get('chapter') || undefined, needsManuscript)
    }
  }
  if (workPage.value !== '稿件变更') await syncPage()
  scheduleTocScrollToCurrent()
}
async function login() {
  try {
    await api('/login', 'POST', { password: password.value })
    password.value = ''
    error.value = ''
    await init()
  } catch (e) {
    caught(e)
  }
}
function requestLogout() {
  confirmLogoutOpen.value = true
}
function cancelLogout() {
  if (loggingOut.value) return
  confirmLogoutOpen.value = false
}
async function confirmLogout() {
  if (loggingOut.value) return
  loggingOut.value = true
  try {
    await flushIfNeeded()
    await api('/logout', 'POST')
    confirmLogoutOpen.value = false
    signedOut()
  } catch (e) {
    caught(e)
  } finally {
    loggingOut.value = false
  }
}
async function confirmLogoutWithSave() {
  if (loggingOut.value) return
  loggingOut.value = true
  try {
    if (notesChanged.value && !bookLocked.value) {
      await saveNotes()
    }
    await flushIfNeeded()
    await api('/logout', 'POST')
    confirmLogoutOpen.value = false
    signedOut()
  } catch (e) {
    caught(e)
  } finally {
    loggingOut.value = false
  }
}
function signedOut() {
  confirmLogoutOpen.value = false
  clearConfirmDialogs()
  closeBrowserGateway()
  readingMode.value = false
  noteDrafts.clear()
  books.value = []
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('xuande.draftBackup.')) localStorage.removeItem(key)
    }
  } catch {
    // ignore restricted storage
  }
  authed.value = false
  book.value = undefined
  detail.value = undefined
  workPage.value = ''
}
function closeMenus() {
  showMoreMenu.value = false
  showTocMenu.value = false
}

const isOnline = ref(typeof navigator === 'undefined' ? true : navigator.onLine)
const pendingLocalBackup = ref<{ bookId: string; chapterId: string; text: string; updatedAt: number } | null>(null)
let backupTimer: ReturnType<typeof setTimeout> | undefined

function backupStorageKey(bookId: string, chapterId: string) {
  return `xuande.draftBackup.${bookId}.${chapterId}`
}
function saveLocalDraftBackup(bookId: string, chapterId: string, content: string, version: string) {
  safeSetItem(
    backupStorageKey(bookId, chapterId),
    JSON.stringify({ text: content, version, updatedAt: Date.now() }),
  )
}
function clearLocalDraftBackup(bookId?: string, chapterId?: string) {
  if (!bookId || !chapterId) return
  safeRemoveItem(backupStorageKey(bookId, chapterId))
  if (
    pendingLocalBackup.value?.bookId === bookId &&
    pendingLocalBackup.value?.chapterId === chapterId
  ) {
    pendingLocalBackup.value = null
  }
}
function checkLocalDraftBackup(bookId: string, d: Detail) {
  pendingLocalBackup.value = null
  const raw = safeGetItem(backupStorageKey(bookId, d.id))
  if (!raw) return
  try {
    const parsed = JSON.parse(raw) as { text?: string; version?: string; updatedAt?: number }
    if (typeof parsed.text === 'string' && parsed.text !== d.draft.text && parsed.text.trim()) {
      pendingLocalBackup.value = {
        bookId,
        chapterId: d.id,
        text: parsed.text,
        updatedAt: Number(parsed.updatedAt || Date.now()),
      }
    } else {
      safeRemoveItem(backupStorageKey(bookId, d.id))
    }
  } catch {
    safeRemoveItem(backupStorageKey(bookId, d.id))
  }
}
function restoreLocalBackup() {
  if (!pendingLocalBackup.value || !detail.value) return
  text.value = pendingLocalBackup.value.text
  pendingLocalBackup.value = null
  changed()
  notice('已恢复本地暂存草稿，正在同步至服务器…')
}
function dismissLocalBackup() {
  if (pendingLocalBackup.value) {
    clearLocalDraftBackup(pendingLocalBackup.value.bookId, pendingLocalBackup.value.chapterId)
  }
}
function hasAnyUnsavedChanges(): boolean {
  if (detail.value && text.value !== detail.value.draft.text && !bookLocked.value) return true
  if (notesChanged.value && !bookLocked.value) return true
  if (storyboardEditorRef.value?.hasUnsaved?.()) return true
  return false
}
function handleBeforeUnload(e: BeforeUnloadEvent) {
  if (!authed.value || !hasAnyUnsavedChanges()) return
  e.preventDefault()
  e.returnValue = ''
}
function handlePageHide() {
  if (!authed.value || bookLocked.value) return
  const d = detail.value
  const b = book.value
  if (b && d && text.value !== d.draft.text && d.draft.base === d.revision) {
    saveLocalDraftBackup(b.id, d.id, text.value, d.draft.version)
    void api<Draft>(
      `/books/${b.id}/chapters/${d.id}/draft`,
      'PUT',
      { text: text.value, base: d.revision, version: d.draft.version },
      { keepalive: true },
    ).catch(() => {})
  }
  if (storyboardEditorRef.value?.hasUnsaved?.()) {
    void storyboardEditorRef.value.flushKeepalive?.()
  }
}
function handleOnline() {
  isOnline.value = true
  if (authed.value && detail.value && text.value !== detail.value.draft.text && !bookLocked.value) {
    notice('网络已恢复，正在自动保存本地暂存稿…')
    void flush().catch(caught)
  }
}
function handleOffline() {
  isOnline.value = false
  if (detail.value && !bookLocked.value) {
    saveState.value = '已离线 · 已暂存本地'
  }
}

onMounted(async () => {
  window.addEventListener('signed-out', signedOut)
  window.addEventListener('click', closeMenus)
  window.addEventListener('beforeunload', handleBeforeUnload)
  window.addEventListener('pagehide', handlePageHide)
  window.addEventListener('online', handleOnline)
  window.addEventListener('offline', handleOffline)
  try {
    await init()
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) caught(e)
  } finally {
    loading.value = false
  }
})
onBeforeUnmount(() => {
  clearTimeout(timer)
  clearTimeout(backupTimer)
  clearTimeout(toast)
  window.removeEventListener('signed-out', signedOut)
  window.removeEventListener('click', closeMenus)
  window.removeEventListener('beforeunload', handleBeforeUnload)
  window.removeEventListener('pagehide', handlePageHide)
  window.removeEventListener('online', handleOnline)
  window.removeEventListener('offline', handleOffline)
})
async function openBook(id: string, chapter?: string, loadChapter = true) {
  await flushIfNeeded()
  book.value = await api<Book>('/books/' + id)
  lastBookFetchAt = Date.now()
  selectedBook.value = id
  safeSetItem('xuande.book', id)
  syncLocalChapterFromBook(book.value)
  detail.value = undefined
  text.value = ''
  activeV2GraphByChapter.value = {}
  chapterGraphSnapshots.value = {}
  dismissedInlineGraphIds.value = {}
  syncBgArchivingChapters()
  void syncBookRunningArchives(id)
  if (!loadChapter && !chapter) return
  const first = resolveActiveChapter(book.value, chapter)?.id
  if (first) {
    await openChapter(first, { syncActive: Boolean(chapter) })
    if (chapter) scheduleTocScrollToCurrent()
  }
}
function isMobileViewport() {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 850px)').matches
}
async function loadChapterAnnotations(bookId: string, chapterId: string) {
  try {
    const items = await apiGetDedup<AnnotationItem[]>(
      `/books/${bookId}/chapters/${chapterId}/annotations`,
    )
    if (book.value?.id !== bookId || detail.value?.id !== chapterId) return
    chapterAnnotations.value = items
    const activeCount = items.filter((a) => a.status === 'open' || a.status === 'accepted').length
    openAnnotationCount.value = activeCount
    if (activeCount > 0 && !isMobileViewport()) {
      showAnnotationRail.value = true
    }
  } catch {
    // ignore background annotation fetch error
  }
}

function isPendingRevisionGraph(g: WorkflowGraph, currentText: string): boolean {
  if (g.status !== 'done') return false
  if (
    g.kind !== 'revise_local' &&
    g.kind !== 'revise_chapter' &&
    g.kind !== 'length_adjust' &&
    !(g.kind === 'draft_generate' && g.summary?.appliedToDraft === false)
  ) {
    return false
  }
  const revText = typeof g.summary?.text === 'string' ? g.summary.text : ''
  if (!revText.trim()) return false
  if (g.summary?.resolution === 'applied' || g.summary?.resolution === 'discarded') return false
  if (revText === currentText) return false
  return true
}

async function loadChapterPendingRevision(bookId: string, chapterId: string) {
  try {
    const graphs = await apiGetDedup<WorkflowGraph[]>(
      `/books/${bookId}/workflows?chapter=${encodeURIComponent(chapterId)}&compact=1`,
    )
    if (book.value?.id !== bookId || detail.value?.id !== chapterId) return
    const activeGraph = graphs.find(
      (g) => g.kind !== 'complete_archive' && (g.status === 'queued' || g.status === 'running'),
    )
    if (activeGraph) {
      setActiveChapterGraph(chapterId, activeGraph.id)
      trackChapterGraph(bookId, chapterId, activeGraph.id, activeGraph)
    } else if (
      activeV2GraphByChapter.value[chapterId] &&
      !graphs.some((g) => g.id === activeV2GraphByChapter.value[chapterId])
    ) {
      setActiveChapterGraph(chapterId, '')
    }
    pendingRevisionGraph.value = graphs.find((g) => isPendingRevisionGraph(g, text.value)) ?? null
  } catch {
    // ignore background workflow fetch error
  }
}

function setDetail(d: Detail, opts?: { preserveChapterMode?: boolean }) {
  const switchedChapter = detail.value?.id !== d.id
  if (switchedChapter) {
    cancelPendingProseScrollRestore()
    confirmReArchiveOpen.value = false
    editorSelection.value = { start: 0, text: '' }
    reviewSelectionRange.value = { start: 0, end: 0 }
    selectionPos.value = null
    if (!d.draft.text.trim()) reviewSelectMode.value = false
    viewFinalizedDiff.value = false
    activeAnnotationId.value = ''
    showStoryboardDrawer.value = false
    annotationFilter.value = 'all'
    chapterAnnotations.value = []
    pendingRevisionGraph.value = null
    revisionModalGraph.value = null
    openAnnotationCount.value = d.openAnnotationCount ?? 0
    // Smart V2 default: blank chapter opens Director Storyboard; existing prose opens Manuscript & Annotations
    if (!opts?.preserveChapterMode) {
      chapterMode.value = d.draft.text.trim() ? 'prose' : 'storyboard'
    }
    showAnnotationRail.value = !isMobileViewport() && (d.openAnnotationCount ?? 0) > 0
  }
  detail.value = d
  text.value = d.draft.text
  if (!d.revision || d.draft.text === d.text) viewFinalizedDiff.value = false
  saveState.value = d.draft.version ? '工作稿已保存' : '工作稿'
  error.value = ''
  if (d.draft.base !== d.revision) {
    remote.value = d
    showPage('稿件变更')
  }
  if (switchedChapter && book.value) {
    checkLocalDraftBackup(book.value.id, d)
    void loadChapterAnnotations(book.value.id, d.id)
    void loadChapterPendingRevision(book.value.id, d.id)
  }
}
async function openChapter(id: string, opts?: { syncActive?: boolean; preserveChapterMode?: boolean }) {
  await flushIfNeeded()
  const seq = ++chapterReqSeq
  chapterLoading.value = true
  try {
    const d = await api<Detail>(bp.value + '/chapters/' + id)
    if (seq !== chapterReqSeq) return
    setDetail(d, { preserveChapterMode: opts?.preserveChapterMode })
    const bid = book.value!.id
    safeSetItem('xuande.chapter.' + bid, id)
    if (opts?.syncActive !== false) {
      syncActiveChapter(bid, id)
    }
    mobilePane.value = '正文'
    sidebarOpen.value = false
  } finally {
    if (seq === chapterReqSeq) chapterLoading.value = false
  }
}
async function refreshBookOnly() {
  if (!book.value) return
  const updated = await api<Book>(bp.value)
  lastBookFetchAt = Date.now()
  book.value = updated
  syncLocalChapterFromBook(updated)
  // Sync current book entry in books list in-place instead of re-fetching GET /books for all books.
  const idx = books.value.findIndex((b) => b.id === updated.id)
  if (idx >= 0) {
    books.value[idx] = {
      ...books.value[idx],
      title: updated.title,
      synopsis: updated.meta.synopsis,
      genre: updated.meta.genre,
      targetWords: updated.meta.targetWords,
      chapterTargetWords: updated.meta.chapterTargetWords,
      chapterWordTolerance: updated.meta.chapterWordTolerance,
      locked: updated.meta.locked,
      lastChapterId: updated.meta.lastChapterId,
      lastChapterAt: updated.meta.lastChapterAt,
      chapterCount: updated.stats.chapterCount,
      finalizedCount: updated.stats.finalizedCount,
      totalWords: updated.stats.totalWords,
      characterCount: updated.stats.characterCount,
      loreCount: updated.stats.loreCount,
      pendingFacts: updated.stats.pendingFacts,
    }
  }
  if (detail.value && !book.value.chapters.some((c) => c.id === detail.value!.id)) {
    detail.value = undefined
    text.value = ''
    const next = resolveActiveChapter(book.value)
    if (!workPage.value && next) await openChapter(next.id, { syncActive: false })
  }
}
async function refresh() {
  if (!book.value) return
  if (!detail.value) {
    await refreshBookOnly()
    return
  }
  const path = cp.value
  const initial = detail.value
  const wasDirty = text.value !== initial.draft.text
  book.value = await api<Book>(bp.value)
  lastBookFetchAt = Date.now()
  syncLocalChapterFromBook(book.value)
  if (!book.value.chapters.some((c) => c.id === initial.id)) {
    detail.value = undefined
    text.value = ''
    const next = resolveActiveChapter(book.value)
    if (next) await openChapter(next.id, { syncActive: false })
    return
  }
  const d = await api<Detail>(path)
  if (path !== cp.value) return
  if (wasDirty || text.value !== initial.draft.text) {
    if (d.revision !== initial.revision || d.draft.version !== initial.draft.version) {
      remote.value = d
      showPage('稿件变更')
    } else detail.value = { ...d, draft: initial.draft }
    return
  }
  setDetail(d)
}
async function flush(): Promise<Draft> {
  clearTimeout(timer)
  if (bookLocked.value && detail.value) return detail.value.draft
  if (saving) {
    await saving
    return flush()
  }
  const d = detail.value!
  if (d.draft.base !== d.revision) {
    remote.value = d
    showPage('稿件变更')
    throw new Error('请先合并外部改稿')
  }
  if (text.value === d.draft.text) return d.draft
  const path = cp.value
  const value = text.value
  saving = api<Draft>(path + '/draft', 'PUT', {
    text: value,
    base: d.revision,
    version: d.draft.version,
  })
  try {
    const result = await saving
    d.draft = result
    clearLocalDraftBackup(book.value?.id, d.id)
    saveState.value = '工作稿已保存'
    if (book.value) {
      book.value.meta = { ...book.value.meta, lastChapterId: d.id }
    }
    const entry = book.value?.chapters.find((c) => c.id === d.id)
    if (entry) entry.wordCount = countWords(value)
    return result
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      remote.value = await api(path)
      showPage('稿件变更')
    } else if (book.value && detail.value) {
      saveLocalDraftBackup(book.value.id, detail.value.id, value, d.draft.version)
      saveState.value = isOnline.value ? '保存失败 · 已暂存本地' : '已离线 · 已暂存本地'
    }
    throw e
  } finally {
    saving = null
  }
}
async function flushIfNeeded() {
  if (detail.value && (saving || text.value !== detail.value.draft.text)) await flush()
  if (!bookLocked.value && storyboardEditorRef.value?.hasUnsaved?.()) {
    await storyboardEditorRef.value.flush?.()
  }
}
function changed() {
  if (bookLocked.value) return
  saveState.value = isOnline.value ? '等待保存' : '已离线 · 已暂存本地'
  clearTimeout(backupTimer)
  backupTimer = setTimeout(() => {
    if (book.value && detail.value) {
      saveLocalDraftBackup(book.value.id, detail.value.id, text.value, detail.value.draft.version)
    }
  }, 300)
  clearTimeout(timer)
  timer = setTimeout(() => {
    if (!isOnline.value) return
    flush().catch(caught)
  }, 650)
}
function nameItem(name: string) {
  if (name !== '新建作品' && bookLocked.value) {
    notice('当前作品已锁定（只读模式），解锁后可调整章节')
    return
  }
  title.value = name === '重命名章节' ? (detail.value?.title ?? '') : ''
  volume.value = detail.value?.volume ?? '第一卷'
  showPage(name)
}
async function toggleBookLock(bookId: string, nextLocked: boolean) {
  if (!bookId || lockingBookId.value) return
  lockingBookId.value = bookId
  try {
    if (book.value?.id === bookId && nextLocked) {
      await flushIfNeeded().catch(() => {})
    }
    const res = await api<{ id: string; locked: boolean; meta: Book['meta'] }>(
      `/books/${bookId}/lock`,
      'PUT',
      { locked: nextLocked },
    )
    const idx = books.value.findIndex((b) => b.id === bookId)
    if (idx >= 0) {
      books.value[idx] = { ...books.value[idx], locked: res.locked }
    }
    if (book.value?.id === bookId) {
      book.value = { ...book.value, meta: res.meta }
      if (res.locked) {
        showTocMenu.value = false
        showWordTarget.value = false
        confirmAiReviewOpen.value = false
        confirmReArchiveOpen.value = false
        selectionPos.value = null
        if (lockedBlockedPages.has(workPage.value)) {
          workPage.value = '作品总览'
        }
      }
    }
    notice(res.locked ? '已锁定作品（只读模式，仍可浏览与导出）' : '已解锁作品，可继续调整')
  } catch (e) {
    caught(e)
  } finally {
    lockingBookId.value = ''
  }
}
async function newItem() {
  if (workPage.value === '新建作品') {
    const b = await api('/books', 'POST', { title: title.value })
    books.value = await api('/books')
    for (const item of books.value) recordSeenServerActivity(item.lastChapterAt)
    await openBook(b.id)
    await overview()
    return
  } else if (workPage.value === '重命名章节') {
    await api(cp.value + '/title', 'PUT', { title: title.value })
    await refresh()
  } else {
    await flushIfNeeded()
    const c = await api(bp.value + '/chapters', 'POST', {
      title: title.value,
      volume: volume.value,
    })
    await openBook(book.value!.id, c.id)
  }
  if (workPage.value !== '稿件变更') showPage('')
}
// ==================== XuanDe V2.0 Workspace & Highlight Engine ====================
type HighlightRange = {
  id: string
  source: AnnotationItem['source']
  start: number
  end: number
}

const highlightText = ref('')
let highlightTimer: ReturnType<typeof setTimeout> | undefined
watch(
  text,
  (val) => {
    clearTimeout(highlightTimer)
    if (val.length <= 4000 || !chapterAnnotations.value.length) {
      highlightText.value = val
    } else {
      highlightTimer = setTimeout(() => {
        highlightText.value = text.value
      }, 60)
    }
  },
  { immediate: true },
)
onBeforeUnmount(() => clearTimeout(highlightTimer))

watch(showAnnotationRail, (open) => {
  if (!open) annotationFilter.value = 'all'
})

type StrippedBodyCache = {
  body: string
  stripped: string
  rawIndices: number[]
}
let strippedBodyCache: StrippedBodyCache | null = null
function getStrippedBody(body: string): StrippedBodyCache {
  if (strippedBodyCache && strippedBodyCache.body === body) return strippedBodyCache
  let stripped = ''
  const rawIndices: number[] = []
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (!/\s/.test(ch)) {
      stripped += ch
      rawIndices.push(i)
    }
  }
  strippedBodyCache = { body, stripped, rawIndices }
  return strippedBodyCache
}

function resolveQuoteSpan(
  body: string,
  quote: string,
  startOffset = -1,
  endOffset = -1,
): { start: number; end: number } | null {
  if (!body) return null
  const rawQuote = quote || ''
  const trimmed = rawQuote.trim()
  const hint = typeof startOffset === 'number' ? startOffset : -1
  const hintEnd = typeof endOffset === 'number' ? endOffset : -1

  if (hint >= 0 && hintEnd > hint && hintEnd <= body.length) {
    const slice = body.slice(hint, hintEnd)
    if (!trimmed || slice === rawQuote || slice === trimmed || slice.trim() === trimmed) {
      return { start: hint, end: hintEnd }
    }
  }
  if (!trimmed) return null

  const positions: number[] = []
  let idx = body.indexOf(trimmed)
  while (idx >= 0) {
    positions.push(idx)
    idx = body.indexOf(trimmed, idx + Math.max(1, trimmed.length))
  }
  if (positions.length > 0) {
    const best =
      hint >= 0
        ? positions.reduce((a, b) => (Math.abs(a - hint) <= Math.abs(b - hint) ? a : b))
        : positions[0]
    return { start: best, end: best + trimmed.length }
  }

  const strippedQuote = trimmed.replace(/\s+/g, '')
  if (!strippedQuote) return null
  const { stripped: strippedBody, rawIndices } = getStrippedBody(body)
  const fuzzyPositions: Array<{ start: number; end: number }> = []
  let fIdx = strippedBody.indexOf(strippedQuote)
  while (fIdx >= 0) {
    const start = rawIndices[fIdx]
    const end = rawIndices[fIdx + strippedQuote.length - 1] + 1
    fuzzyPositions.push({ start, end })
    fIdx = strippedBody.indexOf(strippedQuote, fIdx + Math.max(1, strippedQuote.length))
  }
  if (fuzzyPositions.length > 0) {
    return hint >= 0
      ? fuzzyPositions.reduce((a, b) =>
          Math.abs(a.start - hint) <= Math.abs(b.start - hint) ? a : b,
        )
      : fuzzyPositions[0]
  }
  return null
}

const resolvedAnnotationRanges = computed<HighlightRange[]>(() => {
  if (chapterMode.value !== 'prose') return []
  const body = highlightText.value
  if (!body) return []
  const activeFilter = showAnnotationRail.value ? annotationFilter.value : 'all'
  const ranges: HighlightRange[] = []
  for (const ann of chapterAnnotations.value) {
    if (ann.status !== 'open' && ann.status !== 'accepted') continue
    if (activeFilter === 'continuity' && ann.source !== 'continuity') continue
    if (activeFilter === 'editor' && ann.source !== 'editor' && ann.source !== 'storyboard') continue
    if (activeFilter === 'author' && ann.source !== 'author') continue
    const span = resolveQuoteSpan(body, ann.quote || '', ann.startOffset, ann.endOffset)
    if (span && span.end > span.start) {
      ranges.push({ id: ann.id, source: ann.source, start: span.start, end: span.end })
    }
  }
  return ranges
})

type HighlightSegment = {
  key: string
  text: string
  kind: '' | 'continuity' | 'editor' | 'author'
  active: boolean
}

function sourcePriority(src: AnnotationItem['source']): number {
  if (src === 'author') return 3
  if (src === 'continuity') return 2
  return 1
}

const highlightedSegments = computed<HighlightSegment[]>(() => {
  const body = highlightText.value
  if (!body) return []
  const ranges = resolvedAnnotationRanges.value
  if (!ranges.length) {
    return [{ key: 'plain', text: body, kind: '', active: false }]
  }
  // O(R log R) sweep-line instead of O(S * R) nested filtering across every segment.
  const events: Array<{ pos: number; delta: 1 | -1; range: HighlightRange }> = []
  for (const r of ranges) {
    const start = Math.max(0, Math.min(body.length, r.start))
    const end = Math.max(0, Math.min(body.length, r.end))
    if (end <= start) continue
    events.push({ pos: start, delta: 1, range: r })
    events.push({ pos: end, delta: -1, range: r })
  }
  if (!events.length) return [{ key: 'plain', text: body, kind: '', active: false }]
  events.sort((a, b) => a.pos - b.pos)

  const activeId = activeAnnotationId.value
  const covering = new Set<HighlightRange>()
  const out: HighlightSegment[] = []
  let cursor = 0
  let ei = 0

  const emitSlice = (start: number, end: number) => {
    if (end <= start) return
    if (!covering.size) {
      out.push({ key: `${start}-${end}`, text: body.slice(start, end), kind: '', active: false })
      return
    }
    let top: HighlightRange | null = null
    let hasActive = false
    for (const r of covering) {
      if (r.id === activeId) hasActive = true
      if (!top) {
        top = r
      } else {
        const rAct = r.id === activeId
        const tAct = top.id === activeId
        if (rAct && !tAct) top = r
        else if (rAct === tAct && sourcePriority(r.source) > sourcePriority(top.source)) top = r
      }
    }
    const kind = top!.source === 'author' ? 'author' : top!.source === 'continuity' ? 'continuity' : 'editor'
    out.push({
      key: `${start}-${end}-${top!.id}`,
      text: body.slice(start, end),
      kind,
      active: hasActive,
    })
  }

  while (ei < events.length) {
    const pos = events[ei].pos
    if (pos > cursor) {
      emitSlice(cursor, pos)
      cursor = pos
    }
    while (ei < events.length && events[ei].pos === pos) {
      const ev = events[ei++]
      if (ev.delta === 1) covering.add(ev.range)
      else covering.delete(ev.range)
    }
  }
  if (cursor < body.length) emitSlice(cursor, body.length)
  return out
})

const mobileChromeCollapsed = ref(false)
let userProseScrollUntil = 0
let lastProseScrollTop = 0
let scrollCollapseDelta = 0
let chromeToggleLockUntil = 0

function resetMobileChrome() {
  mobileChromeCollapsed.value = false
  scrollCollapseDelta = 0
  lastProseScrollTop = 0
}

function markUserProseScroll() {
  userProseScrollUntil = performance.now() + 450
}

function handleProseScrollMetrics(metrics: {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}) {
  if (
    !isMobileViewport() ||
    chapterMode.value !== 'prose' ||
    mobileFocus.value ||
    viewFinalizedDiff.value ||
    showMoreMenu.value ||
    showAppearance.value ||
    showWordTarget.value ||
    showStoryboardDrawer.value ||
    showAnnotationRail.value ||
    Boolean(selectionPos.value)
  ) {
    lastProseScrollTop = metrics.scrollTop
    scrollCollapseDelta = 0
    return
  }
  const now = performance.now()
  if (now < chromeToggleLockUntil) {
    lastProseScrollTop = metrics.scrollTop
    return
  }
  if (metrics.scrollTop <= 16) {
    if (mobileChromeCollapsed.value) {
      mobileChromeCollapsed.value = false
      chromeToggleLockUntil = now + 280
      scrollCollapseDelta = 0
    }
    lastProseScrollTop = metrics.scrollTop
    return
  }
  if (now > userProseScrollUntil) {
    lastProseScrollTop = metrics.scrollTop
    scrollCollapseDelta = 0
    return
  }
  const delta = metrics.scrollTop - lastProseScrollTop
  lastProseScrollTop = metrics.scrollTop
  if ((delta > 0 && scrollCollapseDelta < 0) || (delta < 0 && scrollCollapseDelta > 0)) {
    scrollCollapseDelta = 0
  }
  scrollCollapseDelta += delta
  if (
    !mobileChromeCollapsed.value &&
    metrics.scrollHeight - metrics.clientHeight > 160 &&
    metrics.scrollTop > 48 &&
    scrollCollapseDelta >= 36
  ) {
    mobileChromeCollapsed.value = true
    scrollCollapseDelta = 0
    chromeToggleLockUntil = now + 280
  } else if (mobileChromeCollapsed.value && scrollCollapseDelta <= -24) {
    mobileChromeCollapsed.value = false
    scrollCollapseDelta = 0
    chromeToggleLockUntil = now + 280
  }
}

watch(mobileChromeCollapsed, () => {
  scrollCollapseDelta = 0
  chromeToggleLockUntil = performance.now() + 280
})

watch(
  () => [
    detail.value?.id,
    chapterMode.value,
    mobileFocus.value,
    reviewSelectMode.value,
    showAnnotationRail.value,
    viewFinalizedDiff.value,
    showMoreMenu.value,
    showAppearance.value,
    showWordTarget.value,
    showStoryboardDrawer.value,
    sidebarOpen.value,
  ],
  () => {
    resetMobileChrome()
  },
)

function handleViewportResize() {
  if (!isMobileViewport() && mobileChromeCollapsed.value) {
    resetMobileChrome()
  }
}

let scrollSelectionRaf = 0
function handleEditorScroll() {
  syncBackdropScroll()
  if (editor.value) {
    handleProseScrollMetrics({
      scrollTop: editor.value.scrollTop,
      scrollHeight: editor.value.scrollHeight,
      clientHeight: editor.value.clientHeight,
    })
  }
  if (!selectionPos.value || scrollSelectionRaf) return
  scrollSelectionRaf = requestAnimationFrame(() => {
    scrollSelectionRaf = 0
    if (selectionPos.value) syncSelection()
  })
}
function syncBackdropScroll() {
  if (!editor.value || !backdrop.value) return
  backdrop.value.scrollTop = editor.value.scrollTop
  backdrop.value.scrollLeft = editor.value.scrollLeft
}
watch(backdrop, syncBackdropScroll, { flush: 'post' })
watch([showAnnotationRail, showStoryboardDrawer, fontSize], syncBackdropScroll, { flush: 'post' })

let editorResizeObserver: ResizeObserver | null = null
watch(
  editor,
  (el) => {
    editorResizeObserver?.disconnect()
    editorResizeObserver = null
    if (el && typeof ResizeObserver !== 'undefined') {
      editorResizeObserver = new ResizeObserver(() => {
        syncBackdropScroll()
      })
      editorResizeObserver.observe(el)
    }
  },
  { flush: 'post' },
)
onMounted(() => window.addEventListener('resize', handleViewportResize))
onBeforeUnmount(() => {
  window.removeEventListener('resize', handleViewportResize)
  editorResizeObserver?.disconnect()
  editorResizeObserver = null
})

function syncActiveAnnotationFromCaret() {
  const el = editor.value
  if (!el || !resolvedAnnotationRanges.value.length) return
  const caret = el.selectionStart
  const hit = resolvedAnnotationRanges.value.find((r) => caret >= r.start && caret <= r.end)
  if (hit && activeAnnotationId.value !== hit.id) {
    activeAnnotationId.value = hit.id
  }
}

function onAnnotationsChanged(items: AnnotationItem[]) {
  chapterAnnotations.value = items
}

function onAnnotationFilterChanged(f: AnnotationFilterMode) {
  annotationFilter.value = f
}

function isAnnotationRailReady(inst: unknown): inst is AnnotationRailHandle {
  return !!inst && typeof (inst as AnnotationRailHandle).triggerAiReview === 'function'
}

async function waitForAnnotationRail(timeoutMs = 5000): Promise<AnnotationRailHandle | null> {
  if (isAnnotationRailReady(annotationRailRef.value)) return annotationRailRef.value
  await loadAnnotationRail()
  await nextTick()
  if (isAnnotationRailReady(annotationRailRef.value)) return annotationRailRef.value

  return await new Promise<AnnotationRailHandle | null>((resolve) => {
    let settled = false
    let stopRefWatch: (() => void) | undefined
    let stopMountWatch: (() => void) | undefined
    const finish = (inst: AnnotationRailHandle | null) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutId)
      stopRefWatch?.()
      stopMountWatch?.()
      resolve(inst)
    }
    const timeoutId = setTimeout(() => finish(null), timeoutMs)
    stopRefWatch = watch(
      () => annotationRailRef.value,
      (inst) => {
        if (isAnnotationRailReady(inst)) finish(inst)
      },
      { flush: 'post' },
    )
    stopMountWatch = watch(
      () => showAnnotationRail.value && chapterMode.value === 'prose' && !!book.value && !!detail.value,
      (canMount) => {
        if (!canMount) finish(null)
      },
      { flush: 'post' },
    )
    if (isAnnotationRailReady(annotationRailRef.value)) {
      finish(annotationRailRef.value)
    } else if (!(showAnnotationRail.value && chapterMode.value === 'prose' && !!book.value && !!detail.value)) {
      finish(null)
    }
  })
}

function requestAiReview() {
  if (bookLocked.value) {
    notice('当前作品已锁定（只读模式），解锁后可发起 AI 复审')
    return
  }
  if (!text.value.trim() || aiReviewSubmitting.value) return
  void loadAnnotationRail().catch(() => {})
  confirmAiReviewOpen.value = true
}

function cancelAiReview() {
  if (aiReviewSubmitting.value) return
  confirmAiReviewOpen.value = false
}

async function confirmAiReview() {
  if (!text.value.trim() || aiReviewSubmitting.value) return
  aiReviewSubmitting.value = true
  try {
    await flushIfNeeded()
    confirmAiReviewOpen.value = false
    await triggerTopbarAiReview()
  } catch (e) {
    caught(e)
  } finally {
    aiReviewSubmitting.value = false
  }
}

async function triggerTopbarAiReview() {
  if (!text.value.trim() || !book.value || !detail.value) return
  chapterMode.value = 'prose'
  showAnnotationRail.value = true
  annotationFilter.value = 'all'
  const rail = await waitForAnnotationRail()
  if (rail) {
    rail.setFilter('all')
    await rail.triggerAiReview()
    return
  }
  if (!showAnnotationRail.value || !book.value || !detail.value) return
  const res = await api<{ graphId: string }>(
    `/books/${book.value.id}/chapters/${detail.value.id}/annotations/review`,
    'POST',
    {},
  )
  setActiveChapterGraph(detail.value.id, res.graphId)
}

async function handleSelectionAnnotate(issue: string) {
  if (!book.value || !detail.value) return
  const raw = editorSelection.value.text
  const leadingWs = raw.length - raw.trimStart().length
  const quote = raw.trim()
  if (!quote) return
  const startOffset = editorSelection.value.start + leadingWs
  const endOffset = startOffset + quote.length
  await flush()
  const created = await api<AnnotationItem>(
    `/books/${book.value.id}/chapters/${detail.value.id}/annotations`,
    'POST',
    {
      quote,
      startOffset,
      endOffset,
      issue,
    },
  )
  clearEditorSelection()
  chapterAnnotations.value = [created, ...chapterAnnotations.value.filter((a) => a.id !== created.id)]
  openAnnotationCount.value = chapterAnnotations.value.filter(
    (a) => a.status === 'open' || a.status === 'accepted',
  ).length
  annotationFilter.value = 'all'
  showAnnotationRail.value = true
  activeAnnotationId.value = created.id
  await nextTick()
  annotationRailRef.value?.setFilter?.('all')
  await annotationRailRef.value?.refresh?.()
  notice('已添加批注到批注轨道（确认后才执行修改）')
}

function scrollTextareaToRange(
  el: HTMLTextAreaElement,
  start: number,
  end: number,
  options: { focus?: boolean } = {},
) {
  const clampedStart = Math.max(0, Math.min(el.value.length, start))
  const clampedEnd = Math.max(clampedStart, Math.min(el.value.length, end))
  const metrics = getTextareaRangeMetrics(el, clampedStart, clampedEnd)
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
  let targetScroll = el.scrollTop
  if (metrics) {
    const spanHeight = Math.max(metrics.lineHeight, metrics.bottom - metrics.startTop)
    const anchorOffset =
      spanHeight < el.clientHeight * 0.4
        ? (el.clientHeight - spanHeight) * 0.35
        : el.clientHeight * 0.2
    targetScroll = Math.max(0, Math.min(maxScroll, Math.round(metrics.startTop - anchorOffset)))
  } else {
    const approxRatio = el.value.length > 0 ? clampedStart / el.value.length : 0
    targetScroll = Math.max(
      0,
      Math.min(maxScroll, Math.round(approxRatio * el.scrollHeight - el.clientHeight * 0.35)),
    )
  }
  if (options.focus) {
    el.focus({ preventScroll: true })
    el.setSelectionRange(clampedStart, clampedEnd)
  }
  el.scrollTop = targetScroll
  syncBackdropScroll()
  requestAnimationFrame(() => {
    if (editor.value !== el) return
    if (Math.abs(el.scrollTop - targetScroll) > 2) {
      el.scrollTop = targetScroll
    }
    syncBackdropScroll()
  })
}

function locateAnnotationQuote(
  quote: string,
  startOffset: number,
  endOffset: number,
  annotationId = '',
) {
  cancelPendingProseScrollRestore()
  if (annotationId) activeAnnotationId.value = annotationId
  chapterMode.value = 'prose'
  mobilePane.value = '正文'
  viewFinalizedDiff.value = false
  nextTick(() => {
    const body = text.value
    const resolved = resolveQuoteSpan(body, quote, startOffset, endOffset)
    let s = resolved?.start ?? -1
    let e = resolved?.end ?? -1
    if (!resolved) {
      if (startOffset >= 0 && body.length > 0) {
        s = Math.min(body.length, startOffset)
        e = s
        notice('该批注对应原句已在工作稿中改动，已定位至附近位置')
      } else {
        notice('该批注对应原句已在工作稿中改动')
        return
      }
    }
    if (reviewSelectMode.value) {
      if (s >= 0) reviewPaneRef.value?.scrollToOffset(s, e)
      return
    }
    const el = editor.value
    if (!el) return
    if (s >= 0) {
      scrollTextareaToRange(el, s, e, { focus: !isMobileViewport() && e > s })
    }
  })
}

async function openRevisionModal(g: WorkflowGraph) {
  if (g.kind === 'draft_generate') {
    if (detail.value?.id !== g.chapter) { notice('请先打开候选稿对应的章节'); return }
    try {
      const snapshot = await flush()
      if (detail.value?.id !== g.chapter) return
      comparedDraft.value = { ...snapshot }
    } catch (error) { caught(error); return }
  }
  if (typeof g.summary?.text !== 'string' || !g.summary.text.trim()) return
  if (detail.value && g.chapter === detail.value.id && isPendingRevisionGraph(g, text.value)) {
    pendingRevisionGraph.value = g
  }
  revisionModalGraph.value = g
}

function handleRevisionReady(g: WorkflowGraph) {
  if (!detail.value || g.chapter !== detail.value.id) return
  if (!isPendingRevisionGraph(g, text.value)) return
  pendingRevisionGraph.value = g
  if (!seenAutoOpenRevisionIds.has(g.id)) {
    seenAutoOpenRevisionIds.add(g.id)
    revisionModalGraph.value = g
  }
}

async function applyPendingRevision(targetGraph?: WorkflowGraph | null) {
  if (bookLocked.value) return
  const g = targetGraph ?? revisionModalGraph.value ?? pendingRevisionGraph.value
  if (!g || !book.value || !detail.value || applyingRevision.value) return
  if (g.chapter !== detail.value.id) {
    notice('请先切换到该修订对应的章节')
    return
  }
  const nextText = typeof g.summary?.text === 'string' ? g.summary.text : ''
  if (!nextText.trim()) return
  const snapshot = g.kind === 'draft_generate' ? comparedDraft.value : null
  if (g.kind === 'draft_generate' && (revisionModalGraph.value?.id !== g.id || !snapshot)) {
    await openRevisionModal(g)
    return
  }
  if (snapshot && (snapshot.text !== text.value || snapshot.version !== detail.value.draft.version ||
      snapshot.base !== detail.value.revision)) {
    await openRevisionModal(g)
    notice('工作稿已变化，请重新核对差异')
    return
  }
  applyingRevision.value = true
  try {
    clearTimeout(timer)
    if (saving) await saving
    const mode: 'local' | 'chapter' =
      g.kind === 'revise_local' || g.summary?.mode === 'local' ? 'local' : 'chapter'
    const appliedIds = Array.isArray(g.summary?.appliedAnnotationIds)
      ? g.summary.appliedAnnotationIds.map((x: unknown) => String(x))
      : []
    const res = await api<{
      draft: { text: string; base: string; version: string }
      resolvedCount: number
      clearedCount?: number
    }>(`/books/${book.value.id}/chapters/${detail.value.id}/revise/apply`, 'POST', {
      text: nextText,
      base: snapshot?.base ?? detail.value.draft.base,
      version: snapshot?.version ?? detail.value.draft.version,
      appliedAnnotationIds: appliedIds,
      graphId: g.id,
      mode,
    })
    text.value = res.draft.text
    detail.value.draft = res.draft
    saveState.value = '工作稿已保存'
    if (pendingRevisionGraph.value?.id === g.id) pendingRevisionGraph.value = null
    if (revisionModalGraph.value?.id === g.id) revisionModalGraph.value = null
    chapterMode.value = 'prose'
    mobilePane.value = '正文'
    const totalCleaned = (res.resolvedCount ?? 0) + (res.clearedCount ?? 0)
    notice(
      totalCleaned > 0
        ? `已将${mode === 'local' ? '局部' : '整章'}修订落实到草稿，并清理 ${totalCleaned} 条批注`
        : `已将${mode === 'local' ? '局部' : '整章'}修订落实到草稿`,
    )
    await loadChapterAnnotations(book.value.id, detail.value.id)
    await annotationRailRef.value?.refresh?.()
    panel.value?.refresh?.()
    await refreshBookOnly()
  } catch (e) {
    if (snapshot && e instanceof ApiError && e.status === 409) {
      revisionModalGraph.value = null
      comparedDraft.value = null
      await refresh()
      notice('工作稿或候选稿已变化，请重新打开差异对照')
    } else caught(e)
  } finally {
    applyingRevision.value = false
  }
}

async function discardPendingRevision(targetGraph?: WorkflowGraph | null) {
  if (bookLocked.value) return
  const g = targetGraph ?? revisionModalGraph.value ?? pendingRevisionGraph.value
  if (!g || !book.value || !detail.value || discardingRevision.value) return
  discardingRevision.value = true
  try {
    await api(`/books/${book.value.id}/chapters/${detail.value.id}/revise/discard`, 'POST', {
      graphId: g.id,
    })
    if (pendingRevisionGraph.value?.id === g.id) pendingRevisionGraph.value = null
    if (revisionModalGraph.value?.id === g.id) revisionModalGraph.value = null
    panel.value?.refresh?.()
    await annotationRailRef.value?.refresh?.()
    notice('已放弃本次修订候选稿')
  } catch (e) {
    caught(e)
  } finally {
    discardingRevision.value = false
  }
}

async function saveBookWriterStyle(presetId: string) {
  if (!book.value || bookLocked.value || savingWriterStyle.value) return
  savingWriterStyle.value = true
  try {
    const res = await api<{ writerStylePreset: string; meta: Book['meta'] }>(
      `/books/${book.value.id}/writer-style`,
      'PUT',
      { writerStylePreset: presetId },
    )
    if (book.value) {
      book.value.meta = { ...book.value.meta, ...res.meta, writerStylePreset: res.writerStylePreset }
    }
    if (res.writerStylePreset === 'none') {
      notice('已为本书关闭执笔风格预设')
    } else if (!res.writerStylePreset) {
      const def = writerStyles.value.presets.find((p) => p.id === writerStyles.value.defaultId)
      notice(def ? `已切换为跟随全局默认（${def.name}）` : '已切换为跟随全局默认（无预设）')
    } else {
      const preset = writerStyles.value.presets.find((p) => p.id === res.writerStylePreset)
      notice(`已切换执笔风格：${preset?.name ?? res.writerStylePreset}`)
    }
  } catch (e) {
    caught(e)
  } finally {
    savingWriterStyle.value = false
  }
}

async function saveBookStyleReferences(payload: {
  mode: StyleReferencesMode
  refs: StyleReference[]
}) {
  if (!book.value || bookLocked.value) return
  try {
    const res = await api<{ styleReferences: StyleReference[]; meta: Book['meta'] }>(
      `/books/${book.value.id}/style-references`,
      'PUT',
      { styleReferences: payload.refs },
    )
    if (book.value) {
      book.value.meta = { ...book.value.meta, ...res.meta, styleReferences: res.styleReferences }
    }
    notice(
      res.styleReferences.length
        ? `已保存全书默认写作参考（${res.styleReferences.length} 篇）`
        : '已清空全书默认写作参考',
    )
  } catch (e) {
    caught(e)
  }
}

const effectiveChapterStyleRefs = computed<StyleReference[]>(() => {
  const sb = detail.value?.storyboard
  if (sb?.styleReferencesMode === 'none') return []
  if (sb?.styleReferencesMode === 'custom') return sb.styleReferences ?? []
  return book.value?.meta?.styleReferences ?? []
})

async function startV2DraftGenerate(mode: DraftMode) {
  if (!book.value || !detail.value || draftGenerating.value || bookLocked.value) return
  draftGenerating.value = true
  try {
    const path = cp.value
    await flush()
    if (cp.value !== path) return
    const res = await api<{ graphId: string }>(
      `/books/${book.value.id}/chapters/${detail.value.id}/draft/generate`,
      'POST',
      { mode, applyToDraft: true },
    )
    setActiveChapterGraph(detail.value.id, res.graphId)
    trackChapterGraph(book.value.id, detail.value.id, res.graphId)
    chapterMode.value = 'prose'
    mobilePane.value = '正文'
    notice(mode === 'quick' ? '已开始快速起草，写完即交付' : '已开始分场起草，审稿后交付')
  } catch (e) {
    caught(e)
  } finally {
    draftGenerating.value = false
  }
}

// App-level tracking of chapter workflows (draft_generate, annotations_review, revise_*, length_adjust)
// so completions/failures and inline progress work cleanly even when the Chief drawer is closed.
const chapterGraphWatchers = new Map<string, { bookId: string; chapterId: string; stop: () => void }>()
const handledChapterGraphIds = new Set<string>()

function stopAllChapterGraphWatchers() {
  for (const entry of chapterGraphWatchers.values()) entry.stop()
  chapterGraphWatchers.clear()
  chapterGraphSnapshots.value = {}
}

function trackChapterGraph(
  bookId: string,
  chapterId: string,
  graphId: string,
  initialGraph?: WorkflowGraph,
) {
  if (!bookId || !chapterId || !graphId) return
  if (dismissedInlineGraphIds.value[graphId]) {
    const next = { ...dismissedInlineGraphIds.value }
    delete next[graphId]
    dismissedInlineGraphIds.value = next
  }
  if (initialGraph) {
    chapterGraphSnapshots.value = { ...chapterGraphSnapshots.value, [graphId]: initialGraph }
    if (!['queued', 'running'].includes(initialGraph.status)) return
  }
  if (chapterGraphWatchers.has(graphId)) return
  const entry: { bookId: string; chapterId: string; stop: () => void } = {
    bookId,
    chapterId,
    stop: () => {},
  }
  chapterGraphWatchers.set(graphId, entry)
  entry.stop = subscribeWorkflowGraph(bookId, graphId, (graph) => {
    chapterGraphSnapshots.value = { ...chapterGraphSnapshots.value, [graphId]: graph }
    if (['queued', 'running'].includes(graph.status)) return
    chapterGraphWatchers.delete(graphId)
    queueMicrotask(() => entry.stop())
    if (graph.status === 'done') {
      void onV2WorkflowDone(graph)
    } else {
      void onV2WorkflowFailed(graph)
    }
  })
}

const inlineChapterGraphId = computed(() => {
  const gid = activeV2GraphId.value
  if (!gid || dismissedInlineGraphIds.value[gid]) return ''
  const snap = chapterGraphSnapshots.value[gid]
  if (snap) {
    if (snap.kind === 'complete_archive') return ''
    if (snap.status === 'done' || snap.status === 'cancelled') return ''
  }
  // If we don't have a snapshot yet, only render if actively tracked by chapterGraphWatchers
  if (!snap && !chapterGraphWatchers.has(gid)) return ''
  return gid
})

const inlineChapterGraph = computed<WorkflowGraph | null>(() =>
  inlineChapterGraphId.value ? (chapterGraphSnapshots.value[inlineChapterGraphId.value] ?? null) : null,
)

function dismissInlineWorkflow(gid: string) {
  if (!gid) return
  dismissedInlineGraphIds.value = { ...dismissedInlineGraphIds.value, [gid]: true }
}

// App-level tracking of background silent archive workflows so switching chapters,
// visiting other pages, or closing the Assistant panel never leaves TOC badges stuck.
const bgArchiveWatchers = new Map<string, { bookId: string; chapterId: string; stop: () => void }>()
const batchArchivingByBook = new Map<string, Set<string>>()
const handledArchiveGraphIds = new Set<string>()

function syncBgArchivingChapters() {
  const curBookId = book.value?.id
  if (!curBookId) {
    bgArchivingChapters.value = []
    return
  }
  const active = new Set<string>()
  for (const entry of bgArchiveWatchers.values()) {
    if (entry.bookId === curBookId) active.add(entry.chapterId)
  }
  const batchChapters = batchArchivingByBook.get(curBookId)
  if (batchChapters) {
    for (const cid of batchChapters) active.add(cid)
  }
  bgArchivingChapters.value = [...active]
}

function stopAllBgArchiveWatchers() {
  for (const entry of bgArchiveWatchers.values()) entry.stop()
  bgArchiveWatchers.clear()
  batchArchivingByBook.clear()
  bgArchivingChapters.value = []
}

async function settleBgArchiveGraph(bookId: string, graph: WorkflowGraph) {
  const watcher = bgArchiveWatchers.get(graph.id)
  if (watcher) {
    bgArchiveWatchers.delete(graph.id)
    watcher.stop()
    syncBgArchivingChapters()
  }
  if (handledArchiveGraphIds.has(graph.id)) return
  handledArchiveGraphIds.add(graph.id)
  if (handledArchiveGraphIds.size > 200) {
    const first = handledArchiveGraphIds.values().next().value
    if (first) handledArchiveGraphIds.delete(first)
  }
  if (book.value?.id === bookId) {
    if (detail.value && detail.value.id === graph.chapter) {
      await refresh().catch(() => {})
    } else {
      await refreshBookOnly().catch(() => {})
    }
  }
  if (graph.status === 'done') {
    notice(
      graph.summary?.skipped
        ? '已有新版，本次归档已跳过'
        : '后台静默归档完成：正史与文学资产已自动合并入库（可在审计日志随时撤销）',
    )
  } else {
    const reason = String(graph.summary?.error || graph.nodes.find((n) => n.error)?.error || '执行失败')
    notice(`归档入库失败：${reason.slice(0, 70)}（可在「运行状态 → 诊断与报文」查看详情并重试）`)
  }
}

function trackBgArchive(bookId: string, chapterId: string, graphId: string) {
  if (!bookId || !chapterId || !graphId) return
  if (bgArchiveWatchers.has(graphId) || handledArchiveGraphIds.has(graphId)) return
  const entry: { bookId: string; chapterId: string; stop: () => void } = {
    bookId,
    chapterId,
    stop: () => {},
  }
  bgArchiveWatchers.set(graphId, entry)
  syncBgArchivingChapters()

  entry.stop = subscribeWorkflowGraph(bookId, graphId, (graph) => {
    if (['queued', 'running'].includes(graph.status)) return
    bgArchiveWatchers.delete(graphId)
    syncBgArchivingChapters()
    queueMicrotask(() => entry.stop())
    void settleBgArchiveGraph(bookId, graph)
  })
}

async function syncBookRunningArchives(bookId: string, refreshOnChange = false) {
  if (!bookId) return
  try {
    const [graphs, batchRes] = await Promise.all([
      api<WorkflowGraph[]>(`/books/${bookId}/workflows?compact=1`),
      api<{ jobs?: Array<{ chapter: string; status: string }> }>(`/books/${bookId}/archive-range`).catch(
        () => ({ jobs: [] }),
      ),
    ])
    const runningArchives = graphs.filter(
      (g) => g.kind === 'complete_archive' && g.chapter && ['queued', 'running'].includes(g.status),
    )
    const runningIds = new Set(runningArchives.map((g) => g.id))

    const prevBatch = batchArchivingByBook.get(bookId)
    const nextBatch = new Set(
      (batchRes.jobs ?? [])
        .filter((j) => j.chapter && ['queued', 'running'].includes(j.status))
        .map((j) => j.chapter),
    )
    let clearedAny = Boolean(prevBatch && [...prevBatch].some((cid) => !nextBatch.has(cid)))
    if (nextBatch.size > 0) batchArchivingByBook.set(bookId, nextBatch)
    else batchArchivingByBook.delete(bookId)

    for (const g of runningArchives) {
      trackBgArchive(bookId, g.chapter!, g.id)
    }

    for (const [gid, entry] of [...bgArchiveWatchers.entries()]) {
      if (entry.bookId !== bookId || runningIds.has(gid)) continue
      bgArchiveWatchers.delete(gid)
      entry.stop()
      clearedAny = true
      const finished = graphs.find((g) => g.id === gid)
      if (finished && !['queued', 'running'].includes(finished.status)) {
        void settleBgArchiveGraph(bookId, finished)
      }
    }
    syncBgArchivingChapters()
    if (refreshOnChange && clearedAny && book.value?.id === bookId) {
      if (detail.value) await refresh().catch(() => {})
      else await refreshBookOnly().catch(() => {})
    }
  } catch {
    // ignore background archive sync probe errors
  }
}

function onAssistantGraphDispatched(gid: string) {
  setActiveChapterGraph(detail.value?.id, gid)
  if (book.value && detail.value) {
    trackChapterGraph(book.value.id, detail.value.id, gid)
  }
  if (book.value) void syncBookRunningArchives(book.value.id)
}

function requestCompleteChapterV2() {
  if (
    !book.value ||
    !detail.value ||
    completingChapter.value ||
    currentChapterArchiving.value ||
    !text.value.trim() ||
    bookLocked.value
  ) {
    return
  }
  if (detail.value.archive === 'ready') {
    confirmReArchiveOpen.value = true
    return
  }
  void completeChapterV2()
}

function cancelReArchive() {
  if (completingChapter.value) return
  confirmReArchiveOpen.value = false
}

async function confirmReArchive() {
  if (completingChapter.value || currentChapterArchiving.value) return
  await completeChapterV2()
}

async function completeChapterV2() {
  if (
    !book.value ||
    !detail.value ||
    completingChapter.value ||
    currentChapterArchiving.value ||
    !text.value.trim() ||
    bookLocked.value
  ) {
    return
  }
  completingChapter.value = true
  try {
    const draft = await flush()
    const bid = book.value.id
    const cid = detail.value.id
    const res = await api<{ revision: string; graphId: string | null }>(
      `/books/${bid}/chapters/${cid}/complete`,
      'POST',
      { text: draft.text, base: draft.base, version: draft.version },
    )
    confirmReArchiveOpen.value = false
    viewFinalizedDiff.value = false
    if (res.graphId) {
      trackBgArchive(bid, cid, res.graphId)
      setActiveChapterGraph(cid, res.graphId)
      notice('已确认本章完成！正史与人物/词条正在后台静默自动入库，可直接切换下一章写分镜。')
    } else {
      notice('已确认本章完成（定稿已落盘）')
    }
    await refresh()
  } catch (e) {
    confirmReArchiveOpen.value = false
    caught(e)
  } finally {
    completingChapter.value = false
  }
}

async function onV2WorkflowDone(graph: WorkflowGraph) {
  if (graph.kind === 'complete_archive') {
    await settleBgArchiveGraph(book.value?.id ?? '', graph)
    return
  }
  if (
    graph.kind === 'archive_outline' ||
    graph.kind === 'archive_storyboard' ||
    graph.kind === 'archive_reverse_sync'
  ) {
    if (handledReverseSyncGraphIds.has(graph.id)) return
    handledReverseSyncGraphIds.add(graph.id)
    if (handledReverseSyncGraphIds.size > 200) {
      const oldest = handledReverseSyncGraphIds.values().next().value
      if (oldest) handledReverseSyncGraphIds.delete(oldest)
    }
    await refresh().catch(() => {})
    if (detail.value?.id === graph.chapter && chapterMode.value === 'storyboard') {
      void storyboardEditorRef.value?.reload?.()
    }
    const kindLabel =
      graph.kind === 'archive_outline'
        ? '反推本章小纲'
        : graph.kind === 'archive_storyboard'
          ? '拆分分镜卡片'
          : '归档反推同步'
    notice(`${kindLabel}已完成`)
    return
  }
  if (handledChapterGraphIds.has(graph.id)) return
  handledChapterGraphIds.add(graph.id)
  if (handledChapterGraphIds.size > 200) {
    const oldest = handledChapterGraphIds.values().next().value
    if (oldest) handledChapterGraphIds.delete(oldest)
  }
  chapterGraphSnapshots.value = { ...chapterGraphSnapshots.value, [graph.id]: graph }
  await refresh()
  panel.value?.refresh?.()
  if (graph.kind === 'draft_generate') {
    if (graph.summary?.appliedToDraft === false) {
      if (detail.value?.id === graph.chapter && isPendingRevisionGraph(graph, text.value)) {
        pendingRevisionGraph.value = graph
        notice('AI 初稿已保存为候选稿，可打开对照后采纳')
      }
      return
    }
    chapterMode.value = 'prose'
    if (graph.summary?.mode !== 'quick') showAnnotationRail.value = true
    await nextTick()
    annotationRailRef.value?.refresh?.()
    if (book.value && detail.value) void loadChapterAnnotations(book.value.id, detail.value.id)
    const annCount = Number(graph.summary?.mountedAnnotationCount ?? 0)
    notice(
      `初稿已交付（${graph.summary?.wordCount ?? 0} 字）${annCount ? `，已挂载 ${annCount} 条精准批注` : ''}`,
    )
  } else if (graph.kind === 'annotations_review') {
    showAnnotationRail.value = true
    await nextTick()
    annotationRailRef.value?.refresh?.()
    if (book.value && detail.value) void loadChapterAnnotations(book.value.id, detail.value.id)
  } else if (
    graph.kind === 'revise_local' ||
    graph.kind === 'revise_chapter' ||
    graph.kind === 'length_adjust'
  ) {
    if (detail.value && graph.chapter === detail.value.id && isPendingRevisionGraph(graph, text.value)) {
      pendingRevisionGraph.value = graph
      if (activeV2GraphId.value === graph.id && !seenAutoOpenRevisionIds.has(graph.id)) {
        seenAutoOpenRevisionIds.add(graph.id)
        revisionModalGraph.value = graph
        notice(
          graph.kind === 'length_adjust'
            ? `定幅${graph.summary?.mode === 'condense' ? '精简' : '扩写'}已完成，请对照差异确认应用`
            : 'AI 修订已完成，请对照差异确认落实到草稿',
        )
      }
    }
  }
}
async function onV2WorkflowFailed(graph: WorkflowGraph) {
  if (graph.kind === 'complete_archive') {
    await settleBgArchiveGraph(book.value?.id ?? '', graph)
    return
  }
  if (
    graph.kind === 'archive_outline' ||
    graph.kind === 'archive_storyboard' ||
    graph.kind === 'archive_reverse_sync'
  ) {
    if (handledReverseSyncGraphIds.has(graph.id)) return
    handledReverseSyncGraphIds.add(graph.id)
    if (handledReverseSyncGraphIds.size > 200) {
      const oldest = handledReverseSyncGraphIds.values().next().value
      if (oldest) handledReverseSyncGraphIds.delete(oldest)
    }
    await refresh().catch(() => {})
    if (detail.value?.id === graph.chapter && chapterMode.value === 'storyboard') {
      void storyboardEditorRef.value?.reload?.()
    }
    const reason = String(graph.summary?.error || graph.nodes.find((n) => n.error)?.error || '执行失败')
    const kindLabel =
      graph.kind === 'archive_outline'
        ? '反推本章小纲'
        : graph.kind === 'archive_storyboard'
          ? '拆分分镜卡片'
          : '归档反推同步'
    notice(`${kindLabel}失败：${reason.slice(0, 70)}（可在「运行状态 → 诊断与报文」查看详情）`)
    return
  }
  if (handledChapterGraphIds.has(graph.id)) return
  handledChapterGraphIds.add(graph.id)
  if (handledChapterGraphIds.size > 200) {
    const oldest = handledChapterGraphIds.values().next().value
    if (oldest) handledChapterGraphIds.delete(oldest)
  }
  chapterGraphSnapshots.value = { ...chapterGraphSnapshots.value, [graph.id]: graph }
  await refresh().catch(() => {})
  panel.value?.refresh?.()
  const reason = String(graph.summary?.error || graph.nodes.find((n) => n.error)?.error || '执行失败')
  notice(`工作流失败：${reason.slice(0, 70)}（可在「运行状态 → 诊断与报文」查看详情）`)
}
async function discardFinalizedRevision() {
  if (!detail.value?.revision) return
  text.value = detail.value.text
  viewFinalizedDiff.value = false
  await flush()
  notice('已放弃未定稿修订，恢复至当前正式定稿')
}
async function triggerQuickLengthAdjust(mode: 'auto' | 'expand' | 'condense') {
  if (!book.value || !detail.value || lengthAdjusting.value || bookLocked.value) return
  if (!text.value.trim()) {
    notice('当前章节正文为空，无法调整篇幅')
    return
  }
  lengthAdjusting.value = true
  try {
    const path = cp.value
    await flush()
    if (cp.value !== path) return
    const res = await api<{ graphId: string }>(
      `/books/${book.value.id}/chapters/${detail.value.id}/length-adjust`,
      'POST',
      { mode },
    )
    setActiveChapterGraph(detail.value.id, res.graphId)
    trackChapterGraph(book.value.id, detail.value.id, res.graphId)
    const label = mode === 'expand' ? '一键扩写' : mode === 'condense' ? '一键精简' : '定幅调整'
    notice(`已启动${label}任务，完成后将弹出差异对照`)
  } catch (e) {
    caught(e)
  } finally {
    lengthAdjusting.value = false
  }
}
function openWordTargetBar() {
  showWordTarget.value = true
  chapterTargetInput.value = detail.value?.targetWords ? String(detail.value.targetWords) : ''
}
async function chooseConflict(source: 'draft' | 'formal' | 'server') {
  const d = remote.value!
  const value = source === 'formal' ? d.text : source === 'server' ? d.draft.text : text.value
  const saved = await api<Draft>(cp.value + '/draft', 'PUT', {
    text: value,
    base: d.revision,
    version: d.draft.version,
  })
  workPage.value = ''
  setDetail({ ...d, draft: saved })
  notice('已保存所选版本')
}
async function history(id: string) {
  historyId.value = id
  historyText.value = id ? (await api(cp.value + '/history/' + id)).text : ''
}
async function openOutline(id: string) {
  if (!book.value) return
  await selectChapter(id)
  chapterMode.value = 'storyboard'
}
async function openSearch() {
  if (!book.value) return
  await flushIfNeeded()
  settingsPage.value = false
  changeUrl('/?' + new URLSearchParams({ book: book.value.id, view: 'search' }))
  showPage('全书检索')
}
function closeAssetChief() {
  assetChiefOpen.value = false
  panel.value?.refresh()
}

async function openAssetDedupeChief(focusKind: 'all' | 'character' | 'lore' = 'all') {
  if (!book.value) return
  if (bookLocked.value) {
    notice('当前作品已锁定（只读模式），解锁后可由主编评估合并资产')
    return
  }
  const targetDesc =
    focusKind === 'character'
      ? '全书人物卡'
      : focusKind === 'lore'
        ? '全书词条百科'
        : '全书的人物卡与词条百科'
  const prompt = `请先盘点${targetDesc}，深度评估是否存在因名称微调、别名变化或分批整理导致的重复资产。请按「高置信度重复」和「疑似待确认」分组列出评估报告（写明拟保留主名、将收编的旧名、以及各字段融合要点），等我确认后再调用合并工具落库。`
  assetChiefOpen.value = true
  await nextTick()
  void assetChiefRef.value?.sendPrompt(prompt, 'book')
}

async function onAssetChiefBookChanged() {
  await refreshBookOnly()
  panel.value?.refresh()
}

watch(
  () => workPage.value,
  (nextPage) => {
    if (nextPage !== '作品设定' && assetChiefOpen.value) {
      closeAssetChief()
    }
  },
)

async function openOrganizer() {
  if (!book.value) return
  if (bookLocked.value) {
    notice('当前作品已锁定（只读模式），解锁后可使用主编收件箱')
    return
  }
  await flushIfNeeded()
  settingsPage.value = false
  changeUrl('/?' + new URLSearchParams({ book: book.value.id, view: 'organize' }))
  showPage('主编收件箱')
}
async function openBookshelf() {
  await flushIfNeeded()
  settingsPage.value = false
  books.value = await api('/books')
  const params = new URLSearchParams({ view: 'bookshelf' })
  if (book.value) params.set('book', book.value.id)
  changeUrl('/?' + params)
  showPage('我的书架')
}
function toggleWordTarget() {
  if (bookLocked.value) return
  showWordTarget.value = !showWordTarget.value
  if (showWordTarget.value) {
    chapterTargetInput.value = detail.value?.targetWords ? String(detail.value.targetWords) : ''
  }
}
async function saveChapterTarget() {
  if (!detail.value || chapterTargetSaving.value) return
  chapterTargetSaving.value = true
  try {
    const raw = String(chapterTargetInput.value ?? '').trim()
    const val = raw ? Math.round(Number(raw)) : null
    const res = await api<{ targetWords: number | null }>(cp.value + '/target-words', 'PUT', {
      targetWords: val,
    })
    detail.value.targetWords = res.targetWords
    const entry = book.value?.chapters.find((c) => c.id === detail.value!.id)
    if (entry) entry.targetWords = res.targetWords
    showWordTarget.value = false
    notice(res.targetWords ? `本章基准字数已设为 ${res.targetWords.toLocaleString()} 字` : '已恢复沿用全书章节基准字数')
  } finally {
    chapterTargetSaving.value = false
  }
}
function updateCharacter(card: CharacterCard) {
  if (!book.value) return
  const other = book.value.characters.filter((person) => person.id !== card.id)
  book.value.characters = [...other, card].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  if (book.value.stats) book.value.stats.characterCount = book.value.characters.length
  notice('人物卡已保存')
}
function deleteCharacter(id: string) {
  if (!book.value) return
  book.value.characters = book.value.characters.filter((c) => c.id !== id)
  if (book.value.stats) book.value.stats.characterCount = book.value.characters.length
  notice('人物卡已删除')
}
function updateLore(entry: LoreEntry) {
  if (!book.value) return
  const other = (book.value.lore ?? []).filter((item) => item.id !== entry.id)
  book.value.lore = [...other, entry].sort(
    (a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title, 'zh-CN'),
  )
  if (book.value.stats) book.value.stats.loreCount = book.value.lore.length
  notice('词条已保存')
}
function deleteLore(id: string) {
  if (!book.value) return
  book.value.lore = (book.value.lore ?? []).filter((item) => item.id !== id)
  if (book.value.stats) book.value.stats.loreCount = book.value.lore.length
  notice('词条已删除')
}
async function notes(tab: string = 'world', preserveCanonFilter = false) {
  if (!book.value) return
  await flushIfNeeded()
  settingsPage.value = false
  if (!preserveCanonFilter) canonInitialStatus.value = 'all'
  const target = (validAssetKeys.has(tab) ? tab : 'world') as AssetTab
  const query = new URLSearchParams({ book: book.value.id, view: 'notes', section: target })
  changeUrl('/?' + query, workPage.value === '作品设定')
  displayNotes(target)
}
async function openBookPendingCanon(id: string) {
  await flushIfNeeded()
  if (book.value?.id !== id) {
    await openBook(id, undefined, false)
  }
  if (workPage.value === '稿件变更') return
  canonInitialStatus.value = 'pending'
  await notes('canon', true)
}
function noteEdited() {
  if (!book.value) return
  const baseline = normalizeNotes(book.value.notes)
  const snapshot = normalizeNotes(formNotes.value)
  const matches = Object.keys(noteLabels).every(
    (key) => snapshot[key as keyof Notes] === baseline[key as keyof Notes],
  )
  if (matches) {
    noteDrafts.delete(book.value.id)
    return
  }
  if (noteDrafts.size >= 6 && !noteDrafts.has(book.value.id)) {
    const oldest = noteDrafts.keys().next().value
    if (oldest) noteDrafts.delete(oldest)
  }
  noteDrafts.set(book.value.id, snapshot)
}
async function saveNotes() {
  if (!book.value || notesSaving.value || bookLocked.value) return
  const target = book.value.id
  const saved = normalizeNotes(formNotes.value)
  notesSaving.value = true
  try {
    await api('/books/' + target + '/notes', 'PUT', saved)
    if (book.value?.id === target) {
      book.value.notes = saved
      formNotes.value = normalizeNotes(saved)
    }
    const draft = noteDrafts.get(target)
    if (
      draft &&
      Object.keys(noteLabels).every(
        (key) => (draft[key as keyof Notes] ?? '') === saved[key as keyof Notes],
      )
    )
      noteDrafts.delete(target)
    notice('作品设定已保存')
  } finally {
    notesSaving.value = false
  }
}
async function selectBook(id: string) {
  await flushIfNeeded()
  for (const b of books.value) recordSeenServerActivity(b.lastChapterAt)
  await openBook(id, undefined, false)
  if (workPage.value !== '稿件变更') await overview()
}
async function handleMigrationImported(res: { importedBooks: Array<{ id: string }> }) {
  books.value = await api('/books')
  const firstImportedId = res.importedBooks[0]?.id
  if (book.value) {
    const stillExists = books.value.some((b) => b.id === book.value!.id)
    if (stillExists) {
      await openBook(book.value.id, undefined, false)
    } else if (firstImportedId) {
      await openBook(firstImportedId, undefined, false)
    }
  } else if (firstImportedId) {
    await openBook(firstImportedId, undefined, false)
  }
}
async function handleBookDeleted() {
  books.value = await api('/books')
  book.value = undefined
  detail.value = undefined
  text.value = ''
  workPage.value = ''
  if (books.value[0]) {
    await openBook(books.value[0].id)
    await overview()
  } else {
    changeUrl('/')
  }
  notice('作品已删除')
}
async function selectChapter(id: string, opts?: { preserveChapterMode?: boolean }) {
  await flushIfNeeded()
  showPage('', false)
  await openChapter(id, opts)
}
async function jumpToChapter(chapterId: string, quote?: string) {
  await selectChapter(chapterId)
  if (quote) {
    await nextTick()
    await locate(quote)
  }
}
async function order(i: number, d: number) {
  const ids = book.value!.chapters.map((c) => c.id)
  ids.splice(i + d, 0, ...ids.splice(i, 1))
  await api(bp.value + '/order', 'PUT', ids)
  book.value = await api(bp.value)
}
async function autoSortBook() {
  if (!book.value) return
  const res = await api<{ volumeCount: number; chapterCount: number; movedChapters: number }>(
    bp.value + '/sort',
    'POST',
  )
  book.value = await api(bp.value)
  notice(`已按卷号与章号自动排序（${res.volumeCount} 卷 · ${res.chapterCount} 章，调整 ${res.movedChapters} 章）`)
}
function sel() {
  const el = editor.value
  return {
    start: el?.selectionStart ?? 0,
    text: el ? el.value.slice(el.selectionStart, el.selectionEnd) : '',
  }
}
function clearEditorSelection() {
  editorSelection.value = { start: 0, text: '' }
  reviewSelectionRange.value = { start: 0, end: 0 }
  selectionPos.value = null
}

let reviewScrollSyncSeq = 0
let pendingProseScrollRestore: { chapterId: string; scrollTop: number } | null = null

function cancelPendingProseScrollRestore() {
  reviewScrollSyncSeq++
  pendingProseScrollRestore = null
}

function restoreProseScrollTop(
  targetMode: boolean,
  savedScrollTop: number,
  chapterId: string,
  seq: number,
) {
  const apply = (): boolean => {
    if (reviewScrollSyncSeq !== seq) return false
    if (detail.value?.id !== chapterId) return false
    if (reviewSelectMode.value !== targetMode) return false
    if (targetMode) {
      if (!reviewPaneRef.value) return false
      reviewPaneRef.value.setScrollTop(savedScrollTop)
      return true
    }
    const el = editor.value
    if (!el) return false
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    el.scrollTop = Math.max(0, Math.min(maxScroll, savedScrollTop))
    syncBackdropScroll()
    return true
  }

  void nextTick(() => {
    const applied = apply()
    if (applied && reviewScrollSyncSeq === seq) {
      pendingProseScrollRestore = null
    }
    if (!applied) return
    requestAnimationFrame(() => {
      apply()
    })
  })
}

watch(
  reviewPaneRef,
  (inst) => {
    if (!inst || !reviewSelectMode.value || !pendingProseScrollRestore) return
    if (pendingProseScrollRestore.chapterId !== detail.value?.id) return
    const saved = pendingProseScrollRestore.scrollTop
    pendingProseScrollRestore = null
    inst.setScrollTop(saved)
    requestAnimationFrame(() => {
      if (reviewSelectMode.value && reviewPaneRef.value === inst) {
        inst.setScrollTop(saved)
      }
    })
  },
  { flush: 'post' },
)

function toggleReviewSelectMode(next?: boolean) {
  const target = next ?? !reviewSelectMode.value
  if (target === reviewSelectMode.value) return
  if (target && !text.value.trim()) return
  const chapterId = detail.value?.id ?? ''
  const savedScrollTop =
    pendingProseScrollRestore && pendingProseScrollRestore.chapterId === chapterId
      ? pendingProseScrollRestore.scrollTop
      : reviewSelectMode.value
        ? (reviewPaneRef.value?.getScrollTop() ?? 0)
        : (editor.value?.scrollTop ?? 0)
  if (target) {
    void flushIfNeeded().catch(() => {})
    editor.value?.blur()
  }
  clearEditorSelection()
  reviewSelectMode.value = target
  const seq = ++reviewScrollSyncSeq
  if (chapterId && savedScrollTop > 0) {
    pendingProseScrollRestore = { chapterId, scrollTop: savedScrollTop }
    restoreProseScrollTop(target, savedScrollTop, chapterId, seq)
  } else {
    pendingProseScrollRestore = null
  }
}

function onReviewSelect(payload: {
  start: number
  end: number
  text: string
  position: SelectionPosition | null
}) {
  reviewSelectionRange.value = { start: payload.start, end: payload.end }
  editorSelection.value = { start: payload.start, text: payload.text }
  selectionPos.value = viewFinalizedDiff.value ? null : payload.position
}

function syncSelection() {
  const el = editor.value
  const current = sel()
  editorSelection.value = current
  syncActiveAnnotationFromCaret()
  if (!el || !current.text.trim() || viewFinalizedDiff.value) {
    selectionPos.value = null
    return
  }
  selectionPos.value = getTextareaSelectionPosition(el, el.selectionStart, el.selectionEnd)
}
async function handleSelectionAskChief() {
  const snippet = editorSelection.value.text.trim()
  if (!snippet) return
  clearEditorSelection()
  assistantVisible.value = true
  mobilePane.value = '主编'
  await nextTick()
  panel.value?.askChief(`关于本章这段正文：「${snippet}」\n`, 'chapter')
}
async function handleSelectionCopy() {
  const snippet = editorSelection.value.text
  if (!snippet) return
  try {
    await navigator.clipboard.writeText(snippet)
    notice('已复制选中片段')
  } catch {
    notice('复制失败，请使用 Ctrl+C')
  }
}
async function locate(quote: string) {
  const span = resolveQuoteSpan(text.value, quote)
  if (!span) {
    notice('该段已在工作稿中改动')
    return
  }
  cancelPendingProseScrollRestore()
  chapterMode.value = 'prose'
  mobilePane.value = '正文'
  viewFinalizedDiff.value = false
  await nextTick()
  if (reviewSelectMode.value) {
    reviewSelectionRange.value = { start: span.start, end: span.end }
    editorSelection.value = { start: span.start, text: text.value.slice(span.start, span.end) }
    reviewPaneRef.value?.scrollToOffset(span.start, span.end)
    await nextTick()
    void reviewPaneRef.value?.syncGeometry(false)
    return
  }
  if (editor.value) {
    scrollTextareaToRange(editor.value, span.start, span.end, { focus: !isMobileViewport() })
  }
  syncSelection()
}
function archiveRange() {
  showPage('按章归档')
}
</script>
<template>
  <CodeOverlay v-if="codeViewActive" />
  <main v-if="!authed" class="login">
    <section class="login-box">
      <div class="brand">
        <img src="/xuande-icon.png" width="28" height="28" alt="" />
        <strong>Xuan<span>De</span></strong>
      </div>
      <h1>小说工作台</h1>
      <p class="muted" style="margin-bottom: 1.2rem; font-size: 13px">长篇文学资产管理与分场协同创作</p>
      <form v-if="!loading" @submit.prevent="login">
        <label>
          作者密码
          <input
            autofocus
            type="password"
            v-model="password"
            required
            autocomplete="current-password"
          />
        </label>
        <p v-if="error" class="error">{{ error }}</p>
        <button class="primary">进入工作台</button>
      </form>
    </section>
  </main>

  <main
    v-else
    class="studio"
    :class="{
      'nav-open': sidebarOpen && !isReadingView,
      'desktop-nav-collapsed': desktopNavCollapsed,
      'reading-mode': isReadingView,
      'mobile-focus': mobileFocus && !isReadingView && !settingsPage && !agentsPage && !workPage && !!detail && mobilePane === '正文',
    }"
  >
    <aside v-if="!isReadingView" class="app-nav" aria-label="主导航">
      <div class="app-nav-head">
        <a class="brand" href="/" aria-label="XuanDe 主页" @click.left.exact.prevent="goHome">
          <img src="/xuande-icon.png" width="28" height="28" alt="" />
          <strong>Xuan<span>De</span></strong>
        </a>
        <button
          type="button"
          class="desktop-nav-toggle icon"
          title="收起左侧边栏"
          aria-label="收起左侧边栏"
          :aria-expanded="!desktopNavCollapsed"
          @click="toggleDesktopNav"
        >
          <UiIcon name="panel-left-close" />
        </button>
      </div>
      <section class="library book-switch">
        <div class="library-title">
          <h2>当前作品</h2>
          <button class="icon" title="新建作品" aria-label="新建作品" @click="nameItem('新建作品')">
            ＋
          </button>
        </div>
        <button
          v-if="book"
          class="current-book-card"
          :class="{ current: !settingsPage && !agentsPage && workPage === '我的书架' }"
          aria-label="打开我的书架切换作品"
          @click="openBookshelf"
        >
          <span class="cbc-top">
            <strong class="cbc-title">{{ book.title }}</strong>
            <span v-if="bookLocked" class="cbc-lock-tag" title="当前作品已锁定为只读模式">
              <UiIcon name="lock" />只读
            </span>
            <span class="cbc-switch">书架</span>
          </span>
          <span class="cbc-meta">
            <span>{{ book.chapters.length }} 章</span>
            <span>·</span>
            <span>{{ (book.stats?.totalWords ?? 0).toLocaleString() }} 字</span>
            <span v-if="books.length > 1" class="cbc-total">共 {{ books.length }} 本</span>
          </span>
        </button>
        <button
          v-else
          class="current-book-card"
          :class="{ current: !settingsPage && !agentsPage && workPage === '我的书架' }"
          @click="openBookshelf"
        >
          <span class="cbc-top">
            <strong class="cbc-title">我的书架</strong>
            <span class="cbc-switch">管理</span>
          </span>
          <span class="cbc-meta">点击浏览或新建作品</span>
        </button>
        <div v-if="book" class="v2-book-quick-links">
          <button
            type="button"
            :disabled="bookLocked"
            :class="{ current: !settingsPage && !agentsPage && workPage === '立项蓝图' }"
            :title="bookLocked ? '作品已锁定（只读模式）' : '总大纲 + 卷数 + 章数，由主编与策划分批接力生成全书卷章与每章小纲'"
            @click="showPage('立项蓝图')"
          >
            <UiIcon name="compass" />立项蓝图
          </button>
          <button
            type="button"
            :class="{ current: !settingsPage && !agentsPage && workPage === '作品总览' }"
            @click="overview"
          >
            <UiIcon name="layers" />作品总览
          </button>
        </div>
      </section>

      <section v-if="book" ref="bookContentsRef" class="library book-contents">
        <div class="split-title">
          <h3>卷章目录 <small v-if="book.chapters.length" class="toc-count" aria-hidden="true">{{ book.chapters.length }}</small></h3>
          <div v-if="!bookLocked" class="v2-toc-head-ops">
            <button class="icon" aria-label="新建章节" title="新建章节" @click="nameItem('新建章节')">
              ＋
            </button>
            <div class="v2-dropdown-wrap" @click.stop>
              <button
                type="button"
                class="icon"
                aria-label="目录更多操作"
                title="导入手稿、调整章序、批量归档"
                :aria-expanded="showTocMenu"
                @click="showTocMenu = !showTocMenu"
              >
                ⋯
              </button>
              <div v-if="showTocMenu" class="v2-dropdown-menu v2-dropdown-right">
                <button type="button" @click="showTocMenu = false; showPage('导入手稿')">
                  <UiIcon name="download" />导入手稿
                </button>
                <button
                  v-if="book.chapters.length"
                  type="button"
                  @click="showTocMenu = false; showPage('调整章序')"
                >
                  <UiIcon name="layers" />调整章序
                </button>
                <button
                  v-if="book.chapters.length"
                  type="button"
                  @click="showTocMenu = false; archiveRange()"
                >
                  <UiIcon name="archive" />按章归档
                </button>
              </div>
            </div>
          </div>
        </div>
        <div v-for="group in volumeGroups" :key="group.name" class="volume">
          <h4>{{ group.name }}</h4>
          <button
            v-for="ch in group.chapters"
            :key="ch.id"
            :data-chapter-id="ch.id"
            class="chapter"
            :class="{ selected: !settingsPage && !agentsPage && !workPage && detail?.id === ch.id }"
            :title="chapterStateTitle(ch)"
            @click="
              selectChapter(ch.id, {
                preserveChapterMode:
                  !settingsPage &&
                  !agentsPage &&
                  !workPage &&
                  !isReadingView &&
                  Boolean(detail) &&
                  chapterMode === 'storyboard',
              })
            "
          >
            <span class="ch-nav-name">
              <i class="status-dot" :data-state="ch.archive" aria-hidden="true"></i>
              <span>{{ ch.title }}</span>
            </span>
            <small v-if="bgArchivingChapters.includes(ch.id)" class="v2-bg-arch-badge">静默归档…</small>
            <small v-else-if="ch.archive === 'stale'" class="stale-mark">待重建</small>
            <small v-else-if="ch.wordCount" class="ch-nav-wc">{{ ch.wordCount }}</small>
          </button>
        </div>
      </section>

      <nav
        v-if="book"
        class="nav-group v2-assets-nav"
        :class="{ 'is-desktop-collapsed': !desktopAssetsOpen }"
        aria-label="文学资产"
      >
        <div class="v2-assets-desktop-head">
          <button
            type="button"
            class="v2-assets-desktop-toggle"
            :class="{
              'has-active':
                !desktopAssetsOpen &&
                (workPage === '作品设定' || workPage === '全书检索' || workPage === '主编收件箱'),
            }"
            :aria-expanded="desktopAssetsOpen"
            :title="desktopAssetsOpen ? '收起文学资产，扩大目录展示区' : '展开文学资产'"
            @click="desktopAssetsOpen = !desktopAssetsOpen"
          >
            <UiIcon :name="desktopAssetsOpen ? 'chevron-down' : 'chevron-right'" />
            <span>文学资产</span>
            <span class="v2-assets-toggle-hint">{{ desktopAssetsOpen ? '收起' : '展开' }}</span>
          </button>
        </div>
        <div class="v2-assets-mobile-head">
          <button
            type="button"
            class="v2-assets-mobile-toggle"
            :aria-expanded="mobileAssetsOpen"
            @click="mobileAssetsOpen = !mobileAssetsOpen"
          >
            <UiIcon :name="mobileAssetsOpen ? 'chevron-down' : 'chevron-right'" />
            <span>文学资产</span>
            <small class="v2-muted">人物 / 词条 / 正史</small>
          </button>
          <button
            type="button"
            class="v2-assets-mobile-search"
            :class="{ current: workPage === '全书检索' }"
            aria-label="全书检索"
            @click="openSearch"
          >
            <UiIcon name="search" />检索
          </button>
        </div>
        <div
          class="v2-assets-nav-items"
          :class="{ 'is-open': mobileAssetsOpen, 'is-desktop-collapsed': !desktopAssetsOpen }"
        >
          <button
            :class="{ current: workPage === '作品设定' && noteTab === 'characters' }"
            @click="notes('characters')"
          >
            <UiIcon name="user" />人物设定
          </button>
          <button
            :class="{ current: workPage === '作品设定' && noteTab === 'lore' }"
            @click="notes('lore')"
          >
            <UiIcon name="book" />词条百科
          </button>
          <button
            :class="{ current: workPage === '作品设定' && noteTab === 'canon' }"
            @click="notes('canon')"
          >
            <UiIcon name="archive" />正史台账
          </button>
          <button
            :class="{ current: workPage === '作品设定' && noteTab === 'proposals' }"
            @click="notes('proposals')"
          >
            <UiIcon name="clock" />自动入库审计
          </button>
          <button
            :class="{ current: workPage === '作品设定' && (isTextNoteTab || noteTab === 'timeline' || noteTab === 'structure' || noteTab === 'decisions') }"
            @click="notes('world')"
          >
            <UiIcon name="layers" />设定集与时间轴
          </button>
          <div class="v2-nav-tools-row">
            <button
              class="v2-nav-search-desktop"
              :class="{ current: workPage === '全书检索' }"
              aria-label="全书检索"
              title="全书检索 (Ctrl+K)"
              @click="openSearch"
            >
              <UiIcon name="search" />检索
            </button>
            <button
              :disabled="bookLocked"
              :class="{ current: workPage === '主编收件箱' }"
              :title="bookLocked ? '作品已锁定（只读模式）' : '批量导入并整理零碎设定、大纲与草稿文件'"
              @click="openOrganizer"
            >
              <UiIcon name="spark" />收件箱
            </button>
          </div>
        </div>
      </nav>

      <footer class="app-nav-version" aria-label="当前版本">
        <span class="app-nav-version-label">XuanDe</span>
        <span class="app-nav-version-num">v{{ appVersion }}</span>
      </footer>
    </aside>

    <div
      v-if="sidebarOpen && !isReadingView"
      class="mobile-nav-backdrop"
      aria-hidden="true"
      @click="closeMobileDrawer"
    ></div>

    <div class="workspace-frame">
      <header v-if="!isReadingView" class="topbar">
        <div class="breadcrumbs">
          <button
            class="mobile-menu icon"
            aria-label="目录"
            title="目录与作品导航"
            :aria-expanded="sidebarOpen"
            @click="sidebarOpen = !sidebarOpen"
          >
            <UiIcon name="menu" />
          </button>
          <button
            v-if="desktopNavCollapsed"
            type="button"
            class="desktop-nav-expand icon"
            title="展开左侧边栏"
            aria-label="展开左侧边栏"
            aria-expanded="false"
            @click="toggleDesktopNav"
          >
            <UiIcon name="panel-left-open" />
          </button>
          <UiIcon
            class="desktop-crumb"
            :name="agentsPage ? 'activity' : settingsPage ? 'settings' : 'book'"
          />
          <span class="mobile-crumb-prefix">
            {{ settingsPage ? '设置' : '工作台' }}
          </span>
          <i class="mobile-crumb-prefix" aria-hidden="true">›</i>
          <strong>{{ breadcrumb }}</strong>
          <template v-if="workPage">
            <i aria-hidden="true">›</i>
            <strong>{{ workPage === '作品设定' && isAssetHubTab ? '文学资产' : workPage }}</strong>
          </template>
        </div>
        <span v-if="message" class="workspace-status" role="status">{{ message }}</span>
        <div class="topbar-right">
          <button
            v-if="canEnterReadingMode"
            type="button"
            class="reading-mode-entry-btn"
            aria-label="阅读模式"
            title="进入阅读模式（隐藏编辑按钮与工具栏，纯净阅读正文）"
            @click="enterReadingMode"
          >
            <UiIcon name="book" />
            <span>阅读<span class="rm-entry-suffix">模式</span></span>
          </button>
          <button
            v-if="showTopbarAgentCapsule"
            type="button"
            class="topbar-agent-capsule"
            :data-state="agentActiveCount > 0 ? 'running' : 'error'"
            :class="{ current: agentsPage }"
            title="查看全局 Agent 运行状态"
            @click="navigateAgents(true)"
          >
            <span class="tac-dot" aria-hidden="true"></span>
            <span class="tac-text">{{ topbarAgentCapsuleText }}</span>
          </button>
          <button
            type="button"
            class="settings-entry-button"
            :class="{ current: settingsPage }"
            aria-label="设置"
            :title="settingsEntryTitle"
            :aria-current="settingsPage ? 'page' : undefined"
            @click="toggleSettingsHub"
          >
            <UiIcon name="settings" />
            <span
              v-if="!modelReady"
              class="nav-dot-warn topbar-entry-dot"
              aria-hidden="true"
              title="尚未配置模型"
            ></span>
            <span
              v-else-if="hasUnreadFailures && !showTopbarAgentCapsule"
              class="nav-dot-error topbar-entry-dot"
              aria-hidden="true"
              title="有未查看的异常任务"
            ></span>
          </button>
          <button
            type="button"
            class="theme-toggle-button"
            :aria-label="colorTheme === 'dark' ? '切换为白天主题' : '切换为黑夜主题'"
            :title="colorTheme === 'dark' ? '切换为白天主题' : '切换为黑夜主题'"
            @click="toggleColorTheme"
          >
            <UiIcon :name="colorTheme === 'dark' ? 'sun' : 'moon'" />
          </button>
          <button class="exit-button" aria-label="退出" title="退出登录" @click="requestLogout">
            <UiIcon name="exit" />
          </button>
        </div>
      </header>

      <Settings
        v-if="settingsPage"
        :tab="settingsTab"
        :initial-role="settingsRole"
        :initial-focus="settingsFocus"
        :model-ready="modelReady"
        :agent-active-count="agentActiveCount"
        :agent-running-count="agentRunningCount"
        :agent-queued-count="agentQueuedCount"
        :has-unread-failures="hasUnreadFailures"
        :books="books"
        :current-book-id="book?.id"
        :current-chapter-id="detail?.id"
        :debug-target="debugTarget"
        @notice="notice"
        @changed="modelReady = $event"
        @writer-styles-changed="writerStyles = $event"
        @imported="handleMigrationImported"
        @switch-tab="navigateSettings(true, $event)"
        @jump-agent="jumpFromAgent"
        @seen-failures="markAgentFailuresSeen"
        @back="navigateSettings(false)"
      />

      <BookOverview
        v-if="!settingsPage && !agentsPage && book && workPage === '作品总览'"
        :key="book.id"
        :book="book"
        :current="activeChapterSummary"
        :model-ready="modelReady"
        :locking="lockingBookId === book.id"
        :writer-styles="writerStyles"
        @chapter="selectChapter"
        @create="nameItem('新建章节')"
        @import="showPage('导入手稿')"
        @order="showPage('调整章序')"
        @archive="archiveRange"
        @search="openSearch"
        @organize="openOrganizer"
        @note="notes"
        @outline="openOutline"
        @open-settings="navigateSettings(true, $event)"
        @toggle-lock="(locked) => toggleBookLock(book!.id, locked)"
        @refresh="refreshBookOnly"
        @deleted-book="handleBookDeleted"
        @notice="notice"
      />

      <div
        v-show="!settingsPage && !agentsPage && !workPage"
        class="layout"
        :data-pane="mobilePane"
        :data-paper-theme="paperTheme"
        :style="layoutStyle"
        :class="{ 'writing-focus': !assistantVisible || isReadingView, 'reading-layout': isReadingView }"
      >
        <section v-if="!detail" class="empty editor">
          <template v-if="chapterLoading">
            <div class="book-symbol"><UiIcon name="write" /></div>
            <h1>正在打开章节…</h1>
            <p>正在载入正文与工作稿。</p>
          </template>
          <template v-else>
            <div class="book-symbol"><UiIcon name="book" /></div>
            <h1>{{ book ? '写下第一章' : '打开你的书架' }}</h1>
            <p>
              {{
                book
                  ? '新建章节开始写作，或按章导入已有手稿。'
                  : '新建一部作品，统一管理你的手稿、人物档案、世界词条与正史脉络。'
              }}
            </p>
            <div class="actions">
              <button
                class="primary"
                :disabled="Boolean(book) && bookLocked"
                @click="nameItem(book ? '新建章节' : '新建作品')"
              >
                {{ book ? '新建章节' : '新建作品' }}
              </button>
              <button v-if="book" :disabled="bookLocked" @click="showPage('导入手稿')">导入手稿</button>
            </div>
          </template>
        </section>

        <section
          v-else
          class="editor"
          :data-paper-theme="paperTheme"
          :class="{
            'is-reading': isReadingView,
            'mobile-chrome-collapsed': mobileChromeCollapsed && !mobileFocus && chapterMode === 'prose',
          }"
        >
          <ReadingView
            v-if="isReadingView && book"
            :entry="readingEntry"
            :book="book"
            :detail="detail"
            :text="text"
            :chapter-index="chapterIndex"
            :prev-chapter="prevChapter"
            :next-chapter="nextChapter"
            :volume-groups="volumeGroups"
            :paper-theme="paperTheme"
            :font-size="fontSize"
            :word-count="currentWordCount"
            :message="message"
            :suspended="codeViewActive"
            @select-chapter="selectChapter"
            @update:paper-theme="(v) => (paperTheme = v)"
            @update:font-size="(v) => (fontSize = v)"
            @exit="exitReadingMode"
            @exit-to-write="exitReadingMode(undefined, true)"
          />
          <template v-else>
          <header v-if="mobileFocus" class="mobile-focus-bar" aria-label="沉浸写作栏">
            <span class="mobile-focus-title">{{ detail.title }}</span>
            <div class="mobile-focus-actions">
              <button
                v-if="inlineChapterGraphId"
                type="button"
                class="mobile-focus-chip mobile-focus-run"
                title="退出专注查看工作流进度"
                aria-label="查看运行中任务"
                @click="mobileFocus = false"
              >
                <span class="wf-spin" aria-hidden="true"></span>
              </button>
              <button
                v-if="openAnnotationCount > 0"
                type="button"
                class="mobile-focus-chip mobile-focus-ann"
                :title="`查看 ${openAnnotationCount} 条待处理批注`"
                :aria-label="`查看 ${openAnnotationCount} 条批注`"
                @click="mobileFocus = false; showAnnotationRail = true"
              >
                <UiIcon name="bookmark" />{{ openAnnotationCount }}
              </button>
              <span class="mobile-focus-wc">{{ currentWordCount.toLocaleString() }} 字</span>
              <button
                v-if="!bookLocked"
                class="mobile-focus-chip mobile-focus-save"
                :class="{ dirty: saveState === '等待保存' }"
                :title="saveState === '等待保存' ? '有未保存改动，点击保存工作稿' : '工作稿已保存'"
                :aria-label="saveState === '等待保存' ? '保存工作稿（等待保存）' : '保存工作稿（已保存）'"
                @click="flush().then(() => notice('工作稿已保存'))"
              >
                <UiIcon name="save" />
                <i v-if="saveState === '等待保存'" class="unsaved-dot" aria-hidden="true"></i>
              </button>
              <button
                class="mobile-focus-chip"
                :aria-expanded="showAppearance"
                aria-label="排版设置"
                @click="showAppearance = !showAppearance"
              >
                <UiIcon name="sliders" />
              </button>
              <button
                class="mobile-focus-chip"
                aria-label="退出沉浸写作"
                @click="mobileFocus = false"
              >
                <UiIcon name="minimize" />退出
              </button>
            </div>
          </header>
          <span v-if="message && mobileFocus" class="mobile-focus-toast" role="status">{{ message }}</span>

          <div
            v-if="mobileChromeCollapsed && !mobileFocus && chapterMode === 'prose'"
            class="mobile-chrome-reveal-bar"
            role="region"
            aria-label="已收起写作工具栏"
          >
            <span class="mcr-title">{{ detail.title }}</span>
            <div class="mcr-actions">
              <button
                v-if="inlineChapterGraphId"
                type="button"
                class="mcr-run-dot"
                title="展开查看运行中任务"
                aria-label="展开查看运行中任务"
                @click="mobileChromeCollapsed = false"
              >
                <span class="wf-spin" aria-hidden="true"></span>
              </button>
              <button
                v-if="openAnnotationCount > 0"
                type="button"
                class="mcr-ann-chip"
                :title="`查看 ${openAnnotationCount} 条待处理批注`"
                :aria-label="`查看 ${openAnnotationCount} 条批注`"
                @click="mobileChromeCollapsed = false; showAnnotationRail = true"
              >
                <UiIcon name="bookmark" />{{ openAnnotationCount }}
              </button>
              <button
                type="button"
                class="mcr-expand-btn"
                aria-label="展开写作工具栏"
                @click="mobileChromeCollapsed = false"
              >
                展开工具栏 <UiIcon name="chevron-down" />
              </button>
            </div>
          </div>

          <div class="editor-tools-host">
          <header class="editor-tools v2-clean-topbar">
            <div class="v2-mode-switch v2-mode-switch-prominent" role="tablist" aria-label="创作模式切换">
              <button
                type="button"
                role="tab"
                :aria-selected="chapterMode === 'storyboard'"
                :class="{ active: chapterMode === 'storyboard' }"
                @click="chapterMode = 'storyboard'"
              >
                <UiIcon name="plan" />分镜与小纲
                <small v-if="detail.storyboard?.storyboards?.length" class="v2-tab-count">
                  {{ detail.storyboard.storyboards.length }}
                </small>
              </button>
              <button
                type="button"
                role="tab"
                :aria-selected="chapterMode === 'prose'"
                :class="{ active: chapterMode === 'prose' }"
                @click="chapterMode = 'prose'"
              >
                <UiIcon name="write" />正文与批注
                <small v-if="openAnnotationCount" class="v2-tab-count">
                  {{ openAnnotationCount }}
                </small>
              </button>
            </div>

            <div v-if="chapterMode === 'prose'" class="actions editor-tools-actions">
              <button
                type="button"
                :class="{ active: showStoryboardDrawer }"
                title="滑出只读分镜速查抽屉，边写正文边对照导演分镜"
                @click="showStoryboardDrawer = !showStoryboardDrawer"
              >
                <UiIcon name="plan" />分镜速查
              </button>
              <button
                type="button"
                class="v2-review-toggle"
                :class="{ active: reviewSelectMode }"
                :aria-pressed="reviewSelectMode"
                :disabled="!text.trim()"
                title="划词审阅模式：屏蔽手机系统剪贴板弹窗，支持轻点选句、拖动手柄微调并快速批注"
                @click="toggleReviewSelectMode()"
              >
                <UiIcon name="eye" />划词审阅
              </button>
              <button
                type="button"
                class="v2-rail-toggle"
                :class="{ active: showAnnotationRail, 'has-annotations': openAnnotationCount > 0 }"
                :title="openAnnotationCount ? `展开/收起批注轨道（当前 ${openAnnotationCount} 条待处理批注）` : '展开/收起批注轨道'"
                @click="showAnnotationRail = !showAnnotationRail"
              >
                <UiIcon name="bookmark" />批注
                <small v-if="openAnnotationCount" class="v2-rail-count">
                  {{ openAnnotationCount }}
                </small>
              </button>
              <button
                v-if="!bookLocked"
                type="button"
                :disabled="!text.trim() || aiReviewSubmitting"
                title="手动召回 AI 连贯性与文学复审，刷新挂载批注"
                @click="requestAiReview"
              >
                <UiIcon name="review" />AI 复审
              </button>
              <button
                v-if="!bookLocked"
                type="button"
                class="primary"
                :disabled="!text.trim() || completingChapter || currentChapterArchiving"
                :title="
                  currentChapterArchiving
                    ? '本章正在后台归档中，请等待当前归档完成'
                    : detail.archive === 'ready'
                      ? '本章已完成归档，再次点击将弹出二次确认并重新归档'
                      : '确认本章完成：落盘定稿并在后台静默自动归档合并人物/词条/正史，零阻塞进入下一章'
                "
                @click="requestCompleteChapterV2"
              >
                <UiIcon name="check" />{{
                  currentChapterArchiving
                    ? '归档中…'
                    : completingChapter
                      ? '提交中…'
                      : isFinalized && hasFinalizedEdits
                        ? '更新定稿'
                        : '确认本章完成'
                }}
              </button>
            </div>

            <button
              type="button"
              class="v2-chief-drawer-toggle"
              :class="{ active: assistantVisible || mobilePane === '主编' }"
              :aria-expanded="assistantVisible || mobilePane === '主编'"
              aria-label="主编"
              :title="assistantVisible || mobilePane === '主编' ? '收起主编抽屉 (Esc)' : '按需呼出主编对话抽屉'"
              @click="toggleChiefDrawer()"
            >
              <UiIcon name="chat" /><span class="v2-chief-label">主编</span>
            </button>

            <div class="v2-dropdown-wrap v2-more-wrap" @click.stop>
              <button
                type="button"
                class="v2-more-btn"
                aria-label="更多写作选项"
                title="版本、排版、专注写作、基准字数"
                :aria-expanded="showMoreMenu"
                @click="showMoreMenu = !showMoreMenu"
              >
                <span class="v2-more-label">更多 </span><span aria-hidden="true">⋯</span>
              </button>
              <div v-if="showMoreMenu" class="v2-dropdown-menu v2-dropdown-right">
                <button type="button" @click="showMoreMenu = false; enterReadingMode()">
                  <UiIcon name="book" />进入阅读模式
                </button>
                <button type="button" @click="showMoreMenu = false; openHistory()">
                  <UiIcon name="clock" />版本对照
                </button>
                <button type="button" @click="showMoreMenu = false; showAppearance = !showAppearance">
                  <UiIcon name="sliders" />纸面与字号排版
                </button>
                <button v-if="!bookLocked" type="button" @click="showMoreMenu = false; openWordTargetBar()">
                  <UiIcon name="compass" />设置本章基准字数
                </button>
                <button
                  type="button"
                  class="desktop-only"
                  @click="showMoreMenu = false; assistantVisible = !assistantVisible"
                >
                  <UiIcon name="chat" />{{ assistantVisible ? '收起主编（专注写作）' : '展开主编指挥台' }}
                </button>
              </div>
            </div>
          </header>
          </div>

          <div v-if="showAppearance" class="appearance-bar">
            <div class="app-opt">
              <span>纸面风格</span>
              <button :class="{ active: paperTheme === 'paper' }" @click="paperTheme = 'paper'">宣纸</button>
              <button :class="{ active: paperTheme === 'sepia' }" @click="paperTheme = 'sepia'">松烟</button>
              <button :class="{ active: paperTheme === 'night' }" @click="paperTheme = 'night'">夜灯</button>
            </div>
            <div class="app-opt">
              <span>字号</span>
              <button :class="{ active: fontSize === 16 }" @click="fontSize = 16">小</button>
              <button :class="{ active: fontSize === 18 }" @click="fontSize = 18">中</button>
              <button :class="{ active: fontSize === 20 }" @click="fontSize = 20">大</button>
              <button :class="{ active: fontSize === 22 }" @click="fontSize = 22">特大</button>
            </div>
          </div>

          <div
            v-if="chapterMode === 'storyboard' && inlineChapterGraphId && book"
            class="v2-inline-wf-bar is-storyboard"
            role="status"
            aria-label="本章协作工作流进度"
          >
            <WorkflowTraceCard
              :book-id="book.id"
              :graph-id="inlineChapterGraphId"
              :initial-graph="inlineChapterGraph"
              compact
              inline-slim
              :hide-revision-strip="Boolean(pendingRevisionGraph)"
              @retried="onAssistantGraphDispatched"
              @open-debug="openDebugDiagnostics"
              @open-revision="openRevisionModal"
              @dismiss="dismissInlineWorkflow(inlineChapterGraphId)"
            />
          </div>

          <StoryboardEditor
            v-if="chapterMode === 'storyboard' && book"
            ref="storyboardEditorRef"
            :book-id="book.id"
            :chapter-id="detail.id"
            :chapter-title="detail.title"
            :chapter-archive="detail.archive"
            :chapter-revision="detail.revision"
            :archiving="currentChapterArchiving"
            :outline="detail.outline"
            :storyboard="detail.storyboard"
            :book-style-references="book.meta?.styleReferences ?? []"
            :scenes="detail.scenes"
            :generating="draftGenerating"
            :readonly="bookLocked"
            :paper-theme="paperTheme"
            @saved="(sb) => { if (detail) detail.storyboard = sb }"
            @outline-saved="(val) => { if (detail) detail.outline = val }"
            @generate-draft="startV2DraftGenerate"
            @reverse-sync-started="(gid) => { if (detail) setActiveChapterGraph(detail.id, gid) }"
            @reverse-sync-done="onV2WorkflowDone"
          />

          <div
            v-else
            class="v2-prose-split"
            :class="{ 'with-rail': showAnnotationRail, 'with-sb-drawer': showStoryboardDrawer }"
          >
            <!-- Optional read-only Storyboard Quick Reference Drawer -->
            <aside v-if="showStoryboardDrawer" class="v2-sb-quick-drawer" aria-label="分镜速查抽屉">
              <header class="v2-sb-qd-head">
                <strong>本章分镜速查</strong>
                <div class="v2-sb-qd-ops">
                  <button type="button" class="v2-mini-btn" @click="chapterMode = 'storyboard'">去编辑</button>
                  <button type="button" class="v2-icon-btn" aria-label="关闭分镜速查" @click="showStoryboardDrawer = false">
                    <UiIcon name="x" />
                  </button>
                </div>
              </header>
              <div class="v2-sb-qd-body">
                <div v-if="detail.outline" class="v2-sb-qd-block">
                  <h5>本章小纲</h5>
                  <p>{{ detail.outline }}</p>
                </div>
                <div v-if="detail.storyboard?.chapterIntent" class="v2-sb-qd-block">
                  <h5>核心想法与禁区</h5>
                  <p>{{ detail.storyboard.chapterIntent }}</p>
                </div>
                <div class="v2-sb-qd-block">
                  <h5>细节分镜（{{ detail.storyboard?.storyboards?.length ?? 0 }} 条）</h5>
                  <p v-if="!detail.storyboard?.storyboards?.length" class="v2-muted">
                    尚未编写细节分镜，点击右上角「去编辑」添加。
                  </p>
                  <ol v-else class="v2-sb-qd-list">
                    <li v-for="b in detail.storyboard.storyboards" :key="b.id">
                      <div class="v2-sb-qd-item-head">
                        <strong>{{ b.title }}</strong>
                        <span :class="b.priority === 'must_hit' ? 'v2-tag-must' : 'v2-tag-opt'">
                          {{ b.priority === 'must_hit' ? '必达' : '可选' }}
                        </span>
                      </div>
                      <p>{{ b.detail }}</p>
                    </li>
                  </ol>
                </div>
              </div>
            </aside>

            <div :key="detail.id" class="paper">
              <div
                v-if="inlineChapterGraphId && book"
                class="v2-inline-wf-bar"
                role="status"
                aria-label="本章协作工作流进度"
              >
                <WorkflowTraceCard
                  :book-id="book.id"
                  :graph-id="inlineChapterGraphId"
                  :initial-graph="inlineChapterGraph"
                  compact
                  inline-slim
                  :hide-revision-strip="Boolean(pendingRevisionGraph)"
                  @retried="onAssistantGraphDispatched"
                  @open-debug="openDebugDiagnostics"
                  @open-revision="openRevisionModal"
                  @dismiss="dismissInlineWorkflow(inlineChapterGraphId)"
                />
              </div>
              <div class="paper-head">
                <div class="paper-meta" :title="`${detail.volume} · ${states[detail.archive]}`">
                  <span class="paper-meta-vol">{{ detail.volume }}</span>
                  <span class="paper-meta-sep" aria-hidden="true">·</span>
                  <span class="state-chip" :data-state="detail.archive">{{ states[detail.archive] }}</span>
                </div>
                <div class="split-title">
                  <h1>{{ detail.title }}</h1>
                  <button v-if="!bookLocked" class="link" @click="nameItem('重命名章节')">改名</button>
                </div>
              </div>

              <div v-if="pendingRevisionGraph && !bookLocked" class="pending-revision-bar" role="status">
                <span class="pending-revision-info">
                  <UiIcon name="spark" />
                  <strong>
                    AI {{
                      pendingRevisionGraph.kind === 'draft_generate'
                        ? '初稿'
                        : pendingRevisionGraph.kind === 'revise_local'
                          ? '局部调整'
                          : pendingRevisionGraph.kind === 'length_adjust'
                            ? (pendingRevisionGraph.summary?.mode === 'condense' ? '一键精简' : '一键扩写')
                            : '整章调整'
                    }}已完成，尚未落实到草稿
                  </strong>
                  <small>
                    字数 {{ Number(pendingRevisionGraph.summary?.beforeWords ?? 0).toLocaleString() }} →
                    {{ Number(pendingRevisionGraph.summary?.afterWords ?? 0).toLocaleString() }} 字
                  </small>
                </span>
                <div class="pending-revision-actions">
                  <button type="button" class="primary" @click="openRevisionModal(pendingRevisionGraph)">
                    <UiIcon name="eye" />对照差异并应用
                  </button>
                  <button
                    type="button"
                    v-if="pendingRevisionGraph.kind !== 'draft_generate'"
                    :disabled="applyingRevision"
                    @click="applyPendingRevision(pendingRevisionGraph)"
                  >
                    <UiIcon name="check" />{{ applyingRevision ? '应用中…' : '直接应用' }}
                  </button>
                  <button
                    type="button"
                    :disabled="discardingRevision"
                    @click="discardPendingRevision(pendingRevisionGraph)"
                  >
                    放弃
                  </button>
                </div>
              </div>

              <div v-if="isFinalized && hasFinalizedEdits" class="finalized-revise-bar">
                <span class="finalized-revise-info">
                  <UiIcon name="edit" />
                  <strong class="fr-full">正在修订已定稿正文</strong>
                  <strong class="fr-short">改定稿</strong>
                  <small>
                    <span class="fr-full">较正式版 </span>{{
                      finalizedWordDelta > 0
                        ? `+${finalizedWordDelta.toLocaleString()}`
                        : finalizedWordDelta.toLocaleString()
                    }} 字
                  </small>
                </span>
                <div class="finalized-revise-actions">
                  <button
                    type="button"
                    :aria-label="viewFinalizedDiff ? '返回编辑' : '对照定稿'"
                    @click="viewFinalizedDiff = !viewFinalizedDiff"
                  >
                    <UiIcon name="eye" /><span class="fr-full">{{ viewFinalizedDiff ? '返回编辑' : '对照定稿' }}</span><span class="fr-short">{{ viewFinalizedDiff ? '编辑' : '对照' }}</span>
                  </button>
                  <button
                    v-if="!bookLocked"
                    type="button"
                    aria-label="放弃修订"
                    @click="discardFinalizedRevision"
                  >
                    <UiIcon name="reset" /><span class="fr-full">放弃修订</span><span class="fr-short">放弃</span>
                  </button>
                  <button
                    v-if="!bookLocked"
                    type="button"
                    class="primary"
                    aria-label="更新定稿并静默归档"
                    :disabled="completingChapter || currentChapterArchiving"
                    :title="
                      currentChapterArchiving
                        ? '本章正在后台归档中，请等待当前归档完成'
                        : detail.archive === 'ready'
                          ? '本章已完成归档，再次点击将弹出二次确认并更新定稿重新归档'
                          : '更新正式定稿并在后台静默自动归档'
                    "
                    @click="requestCompleteChapterV2"
                  >
                    <UiIcon name="check" /><span class="fr-full">{{
                      currentChapterArchiving ? '归档中…' : completingChapter ? '提交中…' : '更新定稿并静默归档'
                    }}</span><span class="fr-short">{{
                      currentChapterArchiving ? '归档中' : completingChapter ? '提交中' : '更新定稿'
                    }}</span>
                  </button>
                </div>
              </div>

              <DiffView
                v-if="viewFinalizedDiff && isFinalized && hasFinalizedEdits"
                :old-text="detail.text"
                :new-text="text"
                old-label="当前正式定稿"
                new-label="修订工作稿"
                default-mode="inline"
              />

              <div
                v-show="!(viewFinalizedDiff && isFinalized && hasFinalizedEdits)"
                class="manuscript-stage"
                @touchmove.passive="markUserProseScroll"
                @wheel.passive="markUserProseScroll"
              >
                <SelectionToolbar
                  v-if="!bookLocked"
                  :text="editorSelection.text"
                  :position="selectionPos"
                  @annotate="handleSelectionAnnotate"
                  @ask-chief="handleSelectionAskChief"
                  @copy="handleSelectionCopy"
                  @dismiss="clearEditorSelection()"
                />
                <ReviewSelectPane
                  v-if="reviewSelectMode"
                  ref="reviewPaneRef"
                  :text="text"
                  :font-size="fontSize"
                  :annotation-ranges="resolvedAnnotationRanges"
                  :active-annotation-id="activeAnnotationId"
                  :selection-start="reviewSelectionRange.start"
                  :selection-end="reviewSelectionRange.end"
                  :readonly="bookLocked"
                  @select="onReviewSelect"
                  @clear-selection="clearEditorSelection()"
                  @activate-annotation="(id) => (activeAnnotationId = id)"
                  @pane-scroll="handleProseScrollMetrics"
                  @exit="toggleReviewSelectMode(false)"
                />
                <div v-else class="manuscript-editor-wrap">
                  <div
                    v-if="pendingLocalBackup && detail && pendingLocalBackup.chapterId === detail.id"
                    class="v2-local-backup-banner"
                    role="status"
                  >
                    <span>检测到本机未上传的暂存草稿（{{ new Date(pendingLocalBackup.updatedAt).toLocaleString() }}）</span>
                    <div class="actions">
                      <button type="button" class="primary" @click="restoreLocalBackup">恢复暂存稿</button>
                      <button type="button" @click="dismissLocalBackup">忽略</button>
                    </div>
                  </div>
                  <div
                    v-if="resolvedAnnotationRanges.length"
                    ref="backdrop"
                    class="manuscript-backdrop"
                    :style="{ fontSize: fontSize + 'px' }"
                    aria-hidden="true"
                  >
                    <template v-for="seg in highlightedSegments" :key="seg.key">
                      <mark
                        v-if="seg.kind"
                        :class="[`hl-${seg.kind}`, { 'is-active': seg.active }]"
                      >{{ seg.text }}</mark>
                      <template v-else>{{ seg.text }}</template>
                    </template>&#8203;
                  </div>
                  <textarea
                    ref="editor"
                    aria-label="章节正文"
                    class="manuscript"
                    :readonly="bookLocked"
                    :style="{ fontSize: fontSize + 'px' }"
                    v-model="text"
                    @input="changed(); syncSelection(); syncBackdropScroll()"
                    @select="syncSelection"
                    @keyup="syncSelection"
                    @mouseup="syncSelection"
                    @click="syncActiveAnnotationFromCaret"
                    @scroll="handleEditorScroll"
                    :placeholder="bookLocked ? '当前作品已锁定（只读模式）' : '从这一句开始……（也可切至上方「分镜与小纲」撰写细节分镜并让编辑部起草初稿）'"
                    spellcheck="false"
                  ></textarea>
                </div>
              </div>
            </div>

            <AnnotationRail
              v-if="showAnnotationRail && book && detail"
              ref="annotationRailRef"
              :book-id="book.id"
              :chapter-id="detail.id"
              :draft-text="text"
              :draft-base="detail.draft.base"
              :draft-version="detail.draft.version"
              :active-annotation-id="activeAnnotationId"
              :pending-revision="pendingRevisionGraph"
              :inherited-style-references="effectiveChapterStyleRefs"
              :paper-theme="paperTheme"
              :readonly="bookLocked"
              @locate="locateAnnotationQuote"
              @count-changed="(n) => (openAnnotationCount = n)"
              @annotations-changed="onAnnotationsChanged"
              @filter-changed="onAnnotationFilterChanged"
              @active-changed="(id) => (activeAnnotationId = id)"
              @graph-dispatched="onAssistantGraphDispatched"
              @revision-ready="handleRevisionReady"
              @open-revision="openRevisionModal"
              @request-review="requestAiReview"
              @close="showAnnotationRail = false"
            />
          </div>

          <form
            v-if="showWordTarget"
            class="word-target-bar"
            @submit.prevent="saveChapterTarget"
          >
            <label>
              <span>本章基准字数</span>
              <input
                type="number"
                min="200"
                max="50000"
                step="100"
                v-model="chapterTargetInput"
                :placeholder="book?.meta?.chapterTargetWords ? `继承全书 ${book.meta.chapterTargetWords}` : '例如：3000'"
              />
            </label>
            <span class="muted">
              浮动 ±{{ book?.meta?.chapterWordTolerance ?? 20 }}%（全书基准：{{
                book?.meta?.chapterTargetWords
                  ? book.meta.chapterTargetWords.toLocaleString() + ' 字'
                  : '未设'
              }}）
            </span>
            <div class="actions">
              <button class="primary" :disabled="chapterTargetSaving">保存</button>
              <button
                v-if="detail.targetWords"
                type="button"
                :disabled="chapterTargetSaving"
                @click="chapterTargetInput = ''; saveChapterTarget()"
              >
                沿用全书
              </button>
              <button type="button" @click="showWordTarget = false">关闭</button>
            </div>
          </form>

          <footer class="statusbar">
            <div class="status-words">
              <span>{{ currentWordCount.toLocaleString() }} 字</span>
              <button
                class="word-budget-pill"
                :data-state="wordBudgetState"
                :aria-expanded="showWordTarget"
                :title="
                  currentWordBudget
                    ? `目标 ${currentWordBudget.target.toLocaleString()} 字（${currentWordBudget.min.toLocaleString()}–${currentWordBudget.max.toLocaleString()}）${
                        wordBudgetState === 'over'
                          ? ` · 超出 ${(currentWordCount - currentWordBudget.max).toLocaleString()} 字`
                          : wordBudgetState === 'under'
                            ? ` · 不足 ${(currentWordBudget.min - currentWordCount).toLocaleString()} 字`
                            : ' · 已达标'
                      }，点击设置`
                    : '点击设置或覆盖本章基准字数'
                "
                @click="toggleWordTarget"
              >
                <template v-if="currentWordBudget">
                  <span><span class="budget-target-prefix">目标 </span>{{ currentWordBudget.target.toLocaleString() }}<span class="budget-range">（{{
                    currentWordBudget.min.toLocaleString()
                  }}–{{ currentWordBudget.max.toLocaleString() }}）</span></span>
                  <em v-if="wordBudgetState === 'ok'" class="budget-delta">已达标</em>
                  <em v-else-if="wordBudgetState === 'over'" class="budget-delta">超出 {{ (currentWordCount - currentWordBudget.max).toLocaleString() }}</em>
                  <em v-else-if="wordBudgetState === 'under'" class="budget-delta">不足 {{ (currentWordBudget.min - currentWordCount).toLocaleString() }}</em>
                </template>
                <template v-else>
                  <span class="budget-full-label">设置章字数基准</span>
                  <span class="budget-short-label">字数基准</span>
                </template>
              </button>
              <button
                v-if="!bookLocked && text.trim() && currentWordBudget && (wordBudgetState === 'under' || wordBudgetState === 'over')"
                type="button"
                class="quick-length-btn"
                :disabled="lengthAdjusting"
                :data-mode="wordBudgetState === 'under' ? 'expand' : 'condense'"
                :title="
                  wordBudgetState === 'under'
                    ? `一键扩写至 ${currentWordBudget.min.toLocaleString()}–${currentWordBudget.max.toLocaleString()} 字`
                    : `一键精简至 ${currentWordBudget.min.toLocaleString()}–${currentWordBudget.max.toLocaleString()} 字`
                "
                @click="triggerQuickLengthAdjust(wordBudgetState === 'under' ? 'expand' : 'condense')"
              >
                <UiIcon :name="wordBudgetState === 'under' ? 'maximize' : 'minimize'" />
                <span v-if="lengthAdjusting">提交中…</span>
                <span v-else><span class="ql-prefix">一键</span>{{ wordBudgetState === 'under' ? '扩写' : '精简' }}</span>
              </button>
            </div>
            <nav
              v-if="book && chapterIndex >= 0"
              class="statusbar-chapter-nav"
              aria-label="章节切换"
            >
              <button
                type="button"
                class="ch-step-btn"
                :disabled="!prevChapter"
                :title="prevChapter ? `上一章：${prevChapter.title}` : '已是第一章'"
                aria-label="上一章"
                @click="prevChapter && selectChapter(prevChapter.id, { preserveChapterMode: true })"
              >
                <UiIcon name="chevron-left" />
                <span class="ch-step-label">上一章</span>
              </button>
              <span class="chapter-pos-chip">
                <span class="chapter-pos-affix">第 </span>{{ chapterIndex + 1 }}/{{ book.chapters.length }}<span class="chapter-pos-affix"> 章</span>
              </span>
              <button
                v-if="nextChapter"
                type="button"
                class="ch-step-btn"
                :title="`下一章：${nextChapter.title}`"
                aria-label="下一章"
                @click="selectChapter(nextChapter.id, { preserveChapterMode: true })"
              >
                <span class="ch-step-label">下一章</span>
                <UiIcon name="chevron-right" />
              </button>
              <button
                v-else-if="!bookLocked"
                type="button"
                class="ch-step-btn ch-step-new"
                title="新建下一章"
                aria-label="新建下一章"
                @click="nameItem('新建章节')"
              >
                <UiIcon name="plus" />
                <span class="ch-step-label">新建下一章</span>
              </button>
              <span v-else class="ch-step-edge">已至末章</span>
            </nav>
            <div class="statusbar-actions">
              <button
                v-if="chapterMode === 'prose'"
                type="button"
                class="mobile-focus-btn"
                :aria-pressed="mobileFocus"
                title="进入专注写作模式"
                aria-label="专注写作"
                @click="toggleMobileFocus"
              >
                <UiIcon name="maximize" /><span class="mobile-focus-label">专注</span>
              </button>
              <button
                v-if="!bookLocked"
                type="button"
                class="save-draft-btn"
                :class="{ dirty: saveState === '等待保存' }"
                :title="`${saveState === '等待保存' ? '有未保存改动，点击立即保存工作稿' : '工作稿已保存（点击立即保存）'} (Ctrl+S)`"
                :aria-label="saveState === '等待保存' ? '保存工作稿（等待保存）' : '保存工作稿（已保存）'"
                @click="flush().then(() => notice('工作稿已保存'))"
              >
                <UiIcon name="save" />
                <i v-if="saveState === '等待保存'" class="unsaved-dot" aria-hidden="true"></i>
              </button>
            </div>
          </footer>
          </template>
        </section>

        <Assistant
          v-if="book && detail && !isReadingView && (assistantVisible || mobilePane === '主编')"
          :key="book.id"
          ref="panel"
          :book="book.id"
          :chapter="detail"
          :model-ready="modelReady"
          :active-graph-id="activeV2GraphId"
          :readonly="bookLocked"
          @graph-dispatched="onAssistantGraphDispatched"
          @workflow-done="onV2WorkflowDone"
          @workflow-failed="onV2WorkflowFailed"
          @open-revision="openRevisionModal"
          @refresh="refresh"
          @open-settings="navigateSettings(true, $event)"
          @open-debug="openDebugDiagnostics"
          @open-decisions="assistantVisible = false; if (mobilePane === '主编') mobilePane = '正文'; notes('decisions')"
          @close="assistantVisible = false; if (mobilePane === '主编') mobilePane = '正文'"
          @resize="setAssistantWidth"
          @reset-width="resetAssistantWidth"
        />
      </div>

      <section
        v-if="!settingsPage && !agentsPage && workPage && workPage !== '作品总览'"
        :key="workPage"
        class="work-page"
        :aria-label="workPage"
      >
        <header class="work-page-head">
          <h1 ref="pageHeading" tabindex="-1">{{ workPage === '作品设定' && isAssetHubTab ? '文学资产' : workPage }}</h1>
          <div class="actions">
            <button
              v-if="workPage === '作品设定' && book && !bookLocked"
              type="button"
              :class="{ primary: assetChiefOpen }"
              title="唤起主编全书对话，深度评估并合并重复的人物卡与词条"
              @click="
                assetChiefOpen
                  ? closeAssetChief()
                  : openAssetDedupeChief(
                      noteTab === 'characters' ? 'character' : noteTab === 'lore' ? 'lore' : 'all',
                    )
              "
            >
              <UiIcon name="layers" />{{ assetChiefOpen ? '收起主编去重' : '主编去重合并' }}
            </button>
            <button v-if="workPage === '作品设定' && book && !bookLocked" @click="openOrganizer">
              <UiIcon name="spark" />主编收件箱
            </button>
            <button @click="returnToOverview ? overview() : showPage('')">
              {{ returnToOverview ? '返回作品总览' : '返回手稿' }}
            </button>
            <button
              v-if="workPage === '作品设定' && !bookLocked && (isTextNoteTab || notesChanged)"
              class="primary"
              :disabled="notesSaving || !notesChanged"
              @click="saveNotes"
            >
              <UiIcon name="save" />{{ notesSaving ? '保存中…' : '保存设定' }}
            </button>
          </div>
        </header>

        <form v-if="['新建作品', '新建章节', '重命名章节'].includes(workPage)" @submit.prevent="newItem">
          <label>
            {{ workPage === '新建作品' ? '书名' : '章名' }}
            <input v-model.trim="title" autofocus required maxlength="240" />
          </label>
          <label v-if="workPage === '新建章节'">
            卷名
            <input list="volume-list" v-model.trim="volume" required />
            <datalist id="volume-list">
              <option v-for="v in volumes" :key="v">{{ v }}</option>
            </datalist>
          </label>
          <div class="actions">
            <button class="primary">保存</button>
            <button type="button" @click="returnToOverview ? overview() : showPage('')">取消</button>
          </div>
        </form>

        <BlueprintWizard
          v-if="workPage === '立项蓝图' && book"
          :book="book"
          @updated="refreshBookOnly"
          @open-chapter="(id) => { showPage('', false); selectChapter(id) }"
          @close="returnToOverview ? overview() : showPage('')"
        />

        <Import
          v-if="workPage === '导入手稿' && book"
          :book="book.id"
          @done="
            async (id) => {
              showPage('', false)
              await openBook(book!.id, id)
              notice('导入完成，可按章归档')
            }
          "
        />

        <Bookshelf
          v-if="workPage === '我的书架'"
          :books="books"
          :current-id="book?.id ?? ''"
          :locking-id="lockingBookId"
          @select="selectBook"
          @create="nameItem('新建作品')"
          @open-migration="navigateSettings(true, 'migration')"
          @review-pending="openBookPendingCanon"
          @toggle-lock="toggleBookLock"
        />

        <AssetOrganizer
          v-if="workPage === '主编收件箱' && book"
          :book-id="book.id"
          @notice="notice"
          @configure-agent="navigateSettings(true, 'agents', 'organizer')"
          @done="
            async (summary) => {
              await refreshBookOnly()
              await overview()
              notice(summary)
            }
          "
        />

        <GlobalSearch
          v-if="workPage === '全书检索' && book"
          :book-id="book.id"
          @open-chapter="jumpToChapter"
          @open-outline="openOutline"
          @open-section="notes"
        />

        <div
          v-if="workPage === '作品设定' && book"
          class="notes-workspace"
          :class="{ 'has-chief-panel': assetChiefOpen }"
        >
          <nav aria-label="设定分类" class="notes-sections">
            <span class="nav-subhead">文学资产库</span>
            <button
              v-for="s in assetSections.filter((x) => x.group === 'asset')"
              :key="s.key"
              :aria-label="s.label"
              :aria-current="noteTab === s.key ? 'page' : undefined"
              @click="notes(s.key)"
            >
              <span class="sec-label">{{ s.label }}</span>
            </button>
            <span class="nav-subhead">长篇设定集</span>
            <button
              v-for="s in assetSections.filter((x) => x.group === 'note')"
              :key="s.key"
              :aria-current="noteTab === s.key ? 'page' : undefined"
              @click="notes(s.key)"
            >
              {{ s.label }}
            </button>
          </nav>

          <div class="notes-content">
            <div v-if="noteTab === 'characters'">
              <CharacterCards
                :key="book.id"
                :book-id="book.id"
                :cards="book.characters"
                :readonly="bookLocked"
                @saved="updateCharacter"
                @deleted="deleteCharacter"
                @jump="jumpToChapter"
                @request-dedupe="openAssetDedupeChief('character')"
              />
              <details v-if="book.notes.characters" class="legacy-notes">
                <summary>原有人物设定</summary>
                <label>
                  原有人物设定原文
                  <textarea v-model="formNotes.characters" rows="8" :readonly="bookLocked" @input="!bookLocked && noteEdited()"></textarea>
                </label>
              </details>
            </div>

            <LoreVault
              v-else-if="noteTab === 'lore'"
              :book-id="book.id"
              :entries="book.lore ?? []"
              :characters="book.characters"
              :readonly="bookLocked"
              @saved="updateLore"
              @deleted="deleteLore"
              @request-dedupe="openAssetDedupeChief('lore')"
            />

            <ProposalInbox
              v-else-if="noteTab === 'proposals'"
              :book-id="book.id"
              :chapters="book.chapters"
              :readonly="bookLocked"
              @changed="refreshBookOnly"
              @jump="jumpToChapter"
              @notice="notice"
            />

            <CanonLedger
              v-else-if="noteTab === 'canon'"
              :key="book.id"
              :book-id="book.id"
              :chapters="book.chapters"
              :characters="book.characters"
              :initial-status="canonInitialStatus"
              :readonly="bookLocked"
              @jump="jumpToChapter"
              @changed="refreshBookOnly"
              @notice="notice"
            />

            <TimelineView
              v-else-if="noteTab === 'timeline'"
              :book-id="book.id"
              :readonly="bookLocked"
              @jump="selectChapter"
              @changed="refreshBookOnly"
              @notice="notice"
            />

            <OutlineBoard
              v-else-if="noteTab === 'structure'"
              :book="book"
              :readonly="bookLocked"
              @open-chapter="selectChapter"
              @open-outline="openOutline"
              @open-blueprint="showPage('立项蓝图')"
              @refresh="refreshBookOnly"
              @notice="notice"
            />

            <DecisionsLedger
              v-else-if="noteTab === 'decisions'"
              :key="book.id"
              :book-id="book.id"
              :chapters="book.chapters"
              :readonly="bookLocked"
              @changed="panel?.refresh?.()"
              @notice="notice"
            />

            <div v-else class="notes-editor">
              <BookWriterStyleCard
                v-if="noteTab === 'style' && book"
                :book-id="book.id"
                :value="book.meta?.writerStylePreset ?? ''"
                :catalog="writerStyles"
                :readonly="bookLocked"
                :saving="savingWriterStyle"
                @change="saveBookWriterStyle"
                @manage="openWriterStyleLibrary"
              />
              <label :for="'book-note-' + noteTab">{{ noteLabels[noteTab as keyof Notes] }}</label>
              <textarea
                :id="'book-note-' + noteTab"
                v-model="formNotes[noteTab as keyof Notes]"
                :readonly="bookLocked"
                @input="!bookLocked && noteEdited()"
                spellcheck="false"
              ></textarea>
              <small>
                {{ countWords(formNotes[noteTab as keyof Notes]).toLocaleString() }} 字
                <span v-if="!bookLocked && notesChanged"> · 有未保存修改</span>
              </small>
              <StyleRefBar
                v-if="noteTab === 'style' && book"
                placement="book"
                :book-id="book.id"
                :custom-refs="book.meta?.styleReferences ?? []"
                :readonly="bookLocked"
                :paper-theme="paperTheme"
                @update="saveBookStyleReferences"
              />
            </div>
          </div>

          <aside v-if="assetChiefOpen" class="asset-chief-pane" aria-label="主编资产评估与合并">
            <header class="asset-chief-head">
              <div class="v2-chief-brand">
                <span class="v2-chief-dot" aria-hidden="true"></span>
                <strong>主编 · 资产治理</strong>
              </div>
              <div class="asset-chief-head-ops">
                <button
                  v-if="!bookLocked"
                  type="button"
                  class="v2-mini-btn"
                  title="重新请主编全库扫描重复人物与词条"
                  @click="openAssetDedupeChief('all')"
                >
                  <UiIcon name="layers" />全库评估
                </button>
                <button
                  type="button"
                  class="v2-icon-btn"
                  title="收起主编侧栏"
                  aria-label="收起主编侧栏"
                  @click="closeAssetChief"
                >
                  <UiIcon name="x" />
                </button>
              </div>
            </header>
            <div class="asset-chief-body">
              <ChiefChat
                ref="assetChiefRef"
                :key="'asset-chief-' + book.id"
                :book-id="book.id"
                :readonly="bookLocked"
                @book-changed="onAssetChiefBookChanged"
              />
            </div>
          </aside>
        </div>

        <template v-if="workPage === '稿件变更' && remote">
          <p>发现其他版本（本地编辑器 {{ countWords(text).toLocaleString() }} 字 · 服务器工作稿 {{ countWords(remote.draft.text).toLocaleString() }} 字 · 正式正文 {{ countWords(remote.text).toLocaleString() }} 字）。请对比差异后选择继续编辑的版本。</p>
          <DiffView
            :old-text="remote.draft.text || remote.text"
            :new-text="text"
            :old-label="remote.draft.text ? '服务器工作稿' : '磁盘正式正文'"
            new-label="当前编辑器"
            default-mode="inline"
          />
          <details style="margin-top: 12px">
            <summary style="cursor: pointer; font-size: 13px; color: var(--muted)">展开手动融合编辑</summary>
            <label style="margin-top: 8px">当前编辑器（可直接微调后保存）<textarea v-model="text" rows="8"></textarea></label>
          </details>
          <div class="actions" style="margin-top: 12px">
            <button @click="chooseConflict('formal')">采用磁盘正文</button>
            <button @click="chooseConflict('server')">采用服务器工作稿</button>
            <button class="primary" @click="chooseConflict('draft')">保存编辑器内容</button>
          </div>
        </template>

        <template v-if="workPage === '版本对照' && detail">
          <p v-if="!detail.history.length">定稿后会在这里保留版本。</p>
          <template v-else>
            <label>
              历史版本
              <select
                :value="historyId"
                @change="history(($event.target as HTMLSelectElement).value)"
              >
                <option value="">选择版本</option>
                <option v-for="v in detail.history" :key="v.id" :value="v.id">
                  {{ new Date(v.created).toLocaleString() }} ·
                  {{ v.origin === 'external' ? '外部改稿' : v.origin === 'import' ? '导入手稿' : '作者定稿' }}
                </option>
              </select>
            </label>
            <template v-if="historyId">
              <DiffView
                :old-text="historyText"
                :new-text="text"
                old-label="历史正文"
                new-label="当前工作稿"
                default-mode="inline"
              />
              <button v-if="!bookLocked" style="margin-top: 12px" @click="restoreHistory">取回到工作稿</button>
            </template>
          </template>
        </template>

        <template v-if="workPage === '调整章序' && book">
          <div class="actions" style="margin-bottom: 12px">
            <button class="primary" @click="autoSortBook">一键按卷号与章号自动排序</button>
          </div>
          <div v-for="(c, i) in book.chapters" :key="c.id" class="split-title">
            <span>{{ c.volume }} · {{ c.title }}</span>
            <div class="actions">
              <button :disabled="!i" @click="order(i, -1)">上移</button>
              <button :disabled="i === book.chapters.length - 1" @click="order(i, 1)">下移</button>
            </div>
          </div>
        </template>

        <BatchArchive
          v-if="workPage === '按章归档' && book"
          :book-id="book.id"
          :chapters="book.chapters"
          @refresh="refresh(); if (book) void syncBookRunningArchives(book.id)"
          @notice="notice"
        />
      </section>
    </div>

    <Teleport to="body">
      <div
        v-if="revisionModalGraph"
        class="v2-diff-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="修订差异验收"
        @click.self="revisionModalGraph = null"
      >
        <section class="v2-diff-modal">
          <header class="v2-diff-modal-head">
            <div>
              <h3>
                {{
                  revisionModalGraph.kind === 'revise_local'
                    ? '局部并行修订 · 字词级 Diff 验收'
                    : revisionModalGraph.kind === 'draft_generate'
                      ? 'AI 初稿 · 差异对照'
                      : revisionModalGraph.kind === 'length_adjust'
                        ? (revisionModalGraph.summary?.mode === 'condense' ? '一键精简 · 字词级 Diff 验收' : '一键扩写 · 字词级 Diff 验收')
                        : '整章统筹修订 · 字词级 Diff 验收'
                }}
              </h3>
              <p class="v2-muted">
                {{
                  revisionModalGraph.kind === 'revise_local'
                    ? '仅改动批注所指选区，其余未批注段落一字未动'
                    : revisionModalGraph.kind === 'draft_generate'
                      ? '请核对候选稿与作者当前工作稿的差异'
                      : revisionModalGraph.kind === 'length_adjust'
                        ? '保持现有剧情脉络、视角边界与必达分镜不变，按目标字数区间定幅调整'
                        : '携带原始必达分镜与全部有效批注约束统筹修订'
                }}
                · 字数 {{ Number(revisionModalGraph.summary?.beforeWords ?? countWords(text)).toLocaleString() }} →
                {{ Number(revisionModalGraph.summary?.afterWords ?? countWords(String(revisionModalGraph.summary?.text ?? ''))).toLocaleString() }} 字
              </p>
            </div>
            <button type="button" class="v2-icon-btn" aria-label="关闭差异对照" @click="revisionModalGraph = null">
              <UiIcon name="x" />
            </button>
          </header>
          <div class="v2-diff-modal-body">
            <DiffView
              :old-text="revisionModalGraph.kind === 'draft_generate' ? comparedDraft?.text ?? text : text"
              :new-text="String(revisionModalGraph.summary?.text ?? '')"
              old-label="当前工作稿"
              :new-label="
                revisionModalGraph.kind === 'revise_local'
                  ? '局部修订稿'
                  : revisionModalGraph.kind === 'draft_generate'
                    ? 'AI 初稿'
                    : revisionModalGraph.kind === 'length_adjust'
                      ? (revisionModalGraph.summary?.mode === 'condense' ? '精简候选稿' : '扩写候选稿')
                      : '整章修订稿'
              "
              default-mode="inline"
            />
          </div>
          <footer class="v2-diff-modal-foot">
            <span class="v2-muted">
              {{
                revisionModalGraph.kind === 'revise_local'
                  ? '应用后将自动把已处理批注标记为「已解决」'
                  : revisionModalGraph.kind === 'draft_generate'
                    ? (revisionModalGraph.summary?.mode === 'quick' ? '应用后写入初稿和分场，可按需复审' : '应用后写入初稿，并挂载对应批注与引用')
                    : revisionModalGraph.kind === 'length_adjust'
                      ? '应用后将更新草稿正文，并清理本轮旧 AI 批注高亮'
                      : '应用后将更新草稿正文，并清理本轮旧 AI 批注高亮'
              }}
            </span>
            <div class="v2-candidate-actions">
              <button type="button" @click="revisionModalGraph = null">稍后决定</button>
              <button
                type="button"
                :disabled="discardingRevision || applyingRevision"
                @click="discardPendingRevision(revisionModalGraph)"
              >
                放弃修订
              </button>
              <button
                type="button"
                class="primary"
                :disabled="applyingRevision"
                @click="applyPendingRevision(revisionModalGraph)"
              >
                <UiIcon name="check" />{{ applyingRevision ? '应用中…' : '确认应用修改' }}
              </button>
            </div>
          </footer>
        </section>
      </div>
    </Teleport>

    <ActionDialog
      :open="Boolean(confirmReArchiveOpen && detail)"
      tone="warning"
      confirm-tone="primary"
      icon="archive"
      eyebrow="归档复核"
      :title="hasFinalizedEdits ? '确认更新定稿并重新归档' : '确认重新归档本章'"
      :confirm-text="hasFinalizedEdits ? '确认更新并归档' : '确认重新归档'"
      busy-text="提交中…"
      :busy="completingChapter"
      :confirm-disabled="completingChapter || currentChapterArchiving"
      close-label="关闭重新归档确认"
      @cancel="cancelReArchive"
      @confirm="confirmReArchive"
    >
      <template v-if="detail">
        <p v-if="hasFinalizedEdits">
          章节「<strong>{{ detail.title }}</strong>」已完成归档。本次操作会将修订稿更新为正式定稿，并重新在后台执行正史与人物/词条归档，确定继续吗？
        </p>
        <p v-else>
          章节「<strong>{{ detail.title }}</strong>」已完成归档，当前正文较正式定稿无改动。确定要重新发起后台归档吗？
        </p>
        <div class="xd-dialog-callout is-warn">
          <UiIcon name="alert-triangle" />
          <span>
            重新归档会重新提取本章正史与资产增量并消耗新一轮模型调用额度{{
              hasFinalizedEdits ? '；若后续章节已定稿，其归档状态可能标记为待重建' : ''
            }}。
          </span>
        </div>
      </template>
    </ActionDialog>

    <ActionDialog
      :open="Boolean(confirmAiReviewOpen && detail)"
      tone="primary"
      icon="spark"
      eyebrow="编辑部审稿"
      title="确认启动 AI 复审"
      confirm-text="确认启动复审"
      busy-text="启动中…"
      :busy="aiReviewSubmitting"
      close-label="关闭复审确认"
      @cancel="cancelAiReview"
      @confirm="confirmAiReview"
    >
      <template v-if="detail">
        <p>
          确定对章节「<strong>{{ detail.title }}</strong>」的正文发起 AI 复审吗？系统将并发调用连续性审稿与文学审稿（若有分镜则同步核对）并刷新挂载 AI 批注。
        </p>
        <div v-if="openAnnotationCount > 0" class="xd-dialog-callout is-warn">
          <UiIcon name="alert-triangle" />
          <span>
            当前章节已有 {{ openAnnotationCount }} 条未处理批注。重新复审会刷新 AI 批注，你的手工批注将被保留；同时会消耗新一轮模型调用额度。
          </span>
        </div>
      </template>
    </ActionDialog>

    <ActionDialog
      :open="confirmLogoutOpen"
      tone="danger"
      icon="exit"
      eyebrow="离开工作台"
      title="确认退出登录"
      cancel-text="取消"
      :secondary-text="notesChanged && !bookLocked ? '直接退出' : undefined"
      secondary-tone="danger"
      :confirm-text="notesChanged && !bookLocked ? '保存设定并退出' : '确认退出'"
      :confirm-tone="notesChanged && !bookLocked ? 'primary' : 'danger'"
      :busy-text="notesChanged && !bookLocked ? '保存并退出…' : '退出中…'"
      :busy="loggingOut"
      close-label="关闭退出确认"
      @cancel="cancelLogout"
      @secondary="confirmLogout"
      @confirm="notesChanged && !bookLocked ? confirmLogoutWithSave() : confirmLogout()"
    >
      <p>退出后需重新输入作者密码才能进入工作台，未保存的章节工作稿与分镜会在退出前自动保存。</p>
      <div v-if="notesChanged && !bookLocked" class="xd-dialog-callout is-danger">
        <UiIcon name="alert-triangle" />
        <span>当前「作品设定」存在未保存修改。你可以先保存设定再退出，避免修改丢失。</span>
      </div>
    </ActionDialog>

    <ConfirmDialogHost />
    <AgentNotificationToast @jump="jumpFromAgent" />
  </main>
</template>
