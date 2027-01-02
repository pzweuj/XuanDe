<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  api,
  apiGetDedup,
  clientId,
  states,
  subscribeWorkflowGraph,
  type ChapterStoryboard,
  type DraftMode,
  type Scene,
  type StoryboardBeat,
  type StyleReference,
  type StyleReferencesMode,
  type WorkflowGraph,
} from './client'
import StyleRefBar from './StyleRefBar.vue'
import UiIcon from './UiIcon.vue'
import ActionDialog from './ActionDialog.vue'

type ReverseSyncTarget = 'outline' | 'storyboard'

const props = defineProps<{
  bookId: string
  chapterId: string
  chapterTitle: string
  chapterArchive?: string
  chapterRevision?: string
  archiving?: boolean
  outline: string
  storyboard?: ChapterStoryboard
  bookStyleReferences?: StyleReference[]
  scenes: Scene[]
  generating?: boolean
  readonly?: boolean
  paperTheme?: 'paper' | 'sepia' | 'night'
}>()

const emit = defineEmits<{
  saved: [sb: ChapterStoryboard]
  outlineSaved: [text: string]
  generateDraft: [mode: DraftMode]
  reverseSyncStarted: [graphId: string, target: ReverseSyncTarget]
  reverseSyncDone: [graph: WorkflowGraph]
}>()

const outlineText = ref(props.outline || '')
const outlineVersion = ref('')
const outlineDirty = ref(false)
const outlineSaving = ref<Promise<{ version: string }> | null>(null)
const outlineInputRef = ref<HTMLTextAreaElement | null>(null)
let lastAutoOutlineHeight: number | null = null
let manualOutlineHeight = false

const chapterIntent = ref(props.storyboard?.chapterIntent || '')
const beats = ref<StoryboardBeat[]>((props.storyboard?.storyboards || []).map((b) => ({ ...b })))
const styleReferencesMode = ref<StyleReferencesMode>(
  props.storyboard?.styleReferencesMode || 'inherit',
)
const styleReferences = ref<StyleReference[]>(
  (props.storyboard?.styleReferences || []).map((r) => ({
    ...r,
    focusTags: [...(r.focusTags || [])],
  })),
)
const saving = ref<Promise<ChapterStoryboard> | null>(null)
let storyboardEdit = 0
const dirty = ref(false)
const statusMsg = ref('')
const errorMsg = ref('')
const showMachineScenes = ref(false)
const draftMode = ref<DraftMode>('quick')
const dragIndex = ref<number | null>(null)

const outlineSyncStarting = ref(false)
const storyboardSyncStarting = ref(false)
const confirmSyncTarget = ref<ReverseSyncTarget | null>(null)
const activeSyncGraphs = ref<Record<string, WorkflowGraph>>({})
const cancellingGraphId = ref('')
const syncSubscriptions = new Map<string, () => void>()
const settledSyncGraphIds = new Set<string>()

let outlineTimer: number | undefined
let sbTimer: number | undefined
let loadSeq = 0

const archiveState = computed(() => props.chapterArchive || 'empty')
const isArchived = computed(
  () => archiveState.value === 'ready' && Boolean(props.chapterRevision) && !props.archiving,
)
const archiveDisabledReason = computed(() => {
  if (props.archiving) return '本章正在后台归档中，归档完成后即可点击'
  if (archiveState.value === 'pending') return '本章已定稿但尚未完成归档，归档完成后即可点击'
  if (archiveState.value === 'stale') return '本章归档记录待重建，请先重新归档后再执行'
  if (archiveState.value !== 'ready' || !props.chapterRevision) {
    return '仅已归档章节可用：请先在正文页确认本章完成并等待归档就绪'
  }
  return ''
})

const outlineSyncGraph = computed<WorkflowGraph | null>(() => {
  for (const g of Object.values(activeSyncGraphs.value)) {
    if (
      ['queued', 'running'].includes(g.status) &&
      (g.kind === 'archive_outline' || g.kind === 'archive_reverse_sync')
    ) {
      return g
    }
  }
  return null
})

const storyboardSyncGraph = computed<WorkflowGraph | null>(() => {
  for (const g of Object.values(activeSyncGraphs.value)) {
    if (
      ['queued', 'running'].includes(g.status) &&
      (g.kind === 'archive_storyboard' || g.kind === 'archive_reverse_sync')
    ) {
      return g
    }
  }
  return null
})

const outlineSyncRunning = computed(() => Boolean(outlineSyncGraph.value))
const storyboardSyncRunning = computed(() => Boolean(storyboardSyncGraph.value))

function describeSyncGraph(graph: WorkflowGraph | null, nodeKey: string, fallback: string): string {
  if (!graph) return fallback
  const node = graph.nodes.find((n) => n.nodeKey === nodeKey) ?? graph.nodes[0]
  if (!node) return fallback
  const ls = node.liveState
  const parts: string[] = []
  if (ls?.toolDesc) {
    parts.push(ls.toolDesc)
  } else if (node.liveActivity) {
    parts.push(node.liveActivity)
  } else if (ls?.phase === 'queued') {
    parts.push('排队等待模型槽位…')
  } else if (ls?.phase === 'thinking') {
    parts.push('策划深度梳理中…')
  } else if (ls?.phase === 'streaming') {
    parts.push('正在生成结构化结果…')
  } else {
    parts.push(fallback)
  }
  if (ls?.thinkingChars) parts.push(`思考 ${ls.thinkingChars} 字`)
  if (ls?.outputChars) parts.push(`已输出 ${ls.outputChars} 字`)
  return parts.join(' · ')
}

const outlineLiveText = computed(() =>
  describeSyncGraph(outlineSyncGraph.value, 'planner_reverse_outline', '策划正在根据归档结果概括小纲…'),
)
const storyboardLiveText = computed(() =>
  describeSyncGraph(
    storyboardSyncGraph.value,
    'planner_reverse_storyboard',
    '策划正在根据归档结果拆分导演分镜…',
  ),
)

function syncOutlineHeight(forceReset = false) {
  const el = outlineInputRef.value
  if (!el) return
  if (forceReset) {
    manualOutlineHeight = false
    lastAutoOutlineHeight = null
    el.style.height = ''
  } else if (
    lastAutoOutlineHeight !== null &&
    el.style.height &&
    Math.abs(el.offsetHeight - lastAutoOutlineHeight) > 6
  ) {
    manualOutlineHeight = true
  }
  if (manualOutlineHeight) return

  const style = window.getComputedStyle(el)
  const minH = Number.parseFloat(style.minHeight) || 280
  const maxH = Number.parseFloat(style.maxHeight) || Number.POSITIVE_INFINITY
  const borderY =
    (Number.parseFloat(style.borderTopWidth) || 0) +
    (Number.parseFloat(style.borderBottomWidth) || 0)
  el.style.height = 'auto'
  const desired = Math.ceil(el.scrollHeight + borderY)
  const clamped = Math.max(minH, Math.min(maxH, desired))
  el.style.height = `${clamped}px`
  lastAutoOutlineHeight = el.offsetHeight
}

function scheduleOutlineResize(forceReset = false) {
  void nextTick(() => syncOutlineHeight(forceReset))
}

function onWindowResize() {
  if (!manualOutlineHeight) syncOutlineHeight(false)
}

function clearTimers() {
  if (outlineTimer !== undefined) {
    window.clearTimeout(outlineTimer)
    outlineTimer = undefined
  }
  if (sbTimer !== undefined) {
    window.clearTimeout(sbTimer)
    sbTimer = undefined
  }
}

function clearSyncSubscriptions() {
  for (const stop of syncSubscriptions.values()) stop()
  syncSubscriptions.clear()
  activeSyncGraphs.value = {}
}

onMounted(() => {
  window.addEventListener('resize', onWindowResize)
  scheduleOutlineResize(true)
})

async function flushPendingSaves(keepalive = false) {
  clearTimers()
  const tasks: Promise<unknown>[] = []
  if (outlineDirty.value && !outlineSaving.value && !outlineSyncRunning.value && props.bookId && props.chapterId) {
    tasks.push(saveOutline(true, keepalive))
  }
  if (dirty.value && !saving.value && !storyboardSyncRunning.value && props.bookId && props.chapterId) {
    tasks.push(saveStoryboard(true, keepalive))
  }
  if (tasks.length) await Promise.allSettled(tasks)
}

onBeforeUnmount(() => {
  window.removeEventListener('resize', onWindowResize)
  void flushPendingSaves(true)
  clearSyncSubscriptions()
})

function scheduleOutlineSave() {
  outlineDirty.value = true
  if (outlineTimer !== undefined) window.clearTimeout(outlineTimer)
  outlineTimer = window.setTimeout(() => {
    outlineTimer = undefined
    void saveOutline(true)
  }, 700)
}

function scheduleStoryboardSave() {
  storyboardEdit++
  dirty.value = true
  if (sbTimer !== undefined) window.clearTimeout(sbTimer)
  sbTimer = window.setTimeout(() => {
    sbTimer = undefined
    void saveStoryboard(true)
  }, 700)
}

async function refreshOutlineFromServer() {
  if (!props.bookId || !props.chapterId) return
  const previous = outlineText.value
  const targetBook = props.bookId
  const targetChapter = props.chapterId
  const ol = await api<{ text: string; version: string }>(
    `/books/${targetBook}/chapters/${targetChapter}/outline`,
  )
  if (props.bookId !== targetBook || props.chapterId !== targetChapter || previous !== outlineText.value) return
  outlineText.value = ol.text || ''
  outlineVersion.value = ol.version || ''
  outlineDirty.value = false
  emit('outlineSaved', outlineText.value)
}

async function refreshStoryboardFromServer() {
  if (!props.bookId || !props.chapterId) return
  const edit = storyboardEdit
  const targetBook = props.bookId
  const targetChapter = props.chapterId
  const sb = await api<ChapterStoryboard>(
    `/books/${targetBook}/chapters/${targetChapter}/storyboard`,
  )
  if (props.bookId !== targetBook || props.chapterId !== targetChapter || edit !== storyboardEdit) return
  chapterIntent.value = sb.chapterIntent || ''
  beats.value = (sb.storyboards || []).map((b) => ({ ...b }))
  styleReferencesMode.value = sb.styleReferencesMode || 'inherit'
  styleReferences.value = (sb.styleReferences || []).map((r) => ({
    ...r,
    focusTags: [...(r.focusTags || [])],
  }))
  dirty.value = false
  emit('saved', sb)
}

function trackReverseSyncGraph(
  bookId: string,
  chapterId: string,
  graphId: string,
  initial?: WorkflowGraph,
) {
  if (!bookId || !chapterId || !graphId || syncSubscriptions.has(graphId)) return
  if (initial) {
    activeSyncGraphs.value = { ...activeSyncGraphs.value, [graphId]: initial }
  }
  const stop = subscribeWorkflowGraph(bookId, graphId, (graph) => {
    if (props.bookId !== bookId || props.chapterId !== chapterId) {
      stop()
      syncSubscriptions.delete(graphId)
      return
    }
    if (['queued', 'running'].includes(graph.status)) {
      activeSyncGraphs.value = { ...activeSyncGraphs.value, [graphId]: graph }
      return
    }
    const next = { ...activeSyncGraphs.value }
    delete next[graphId]
    activeSyncGraphs.value = next
    syncSubscriptions.delete(graphId)
    queueMicrotask(() => stop())

    if (settledSyncGraphIds.has(graphId)) return
    settledSyncGraphIds.add(graphId)
    if (settledSyncGraphIds.size > 100) {
      const oldest = settledSyncGraphIds.values().next().value
      if (oldest) settledSyncGraphIds.delete(oldest)
    }

    if (graph.status === 'done') {
      errorMsg.value = ''
      if (graph.summary?.skipped) {
        statusMsg.value = String(graph.summary.reason || '章节状态已变化，已跳过写入')
        emit('reverseSyncDone', graph)
        return
      }
      const reloadJobs: Promise<void>[] = []
      if (graph.kind === 'archive_outline' || graph.kind === 'archive_reverse_sync') {
        reloadJobs.push(refreshOutlineFromServer())
      }
      if (graph.kind === 'archive_storyboard' || graph.kind === 'archive_reverse_sync') {
        reloadJobs.push(refreshStoryboardFromServer())
      }
      void Promise.all(reloadJobs)
        .then(() => {
          if (graph.kind === 'archive_outline') {
            statusMsg.value = '策划已根据归档结果重新概括本章小纲'
          } else if (graph.kind === 'archive_storyboard') {
            const count = Number(graph.summary?.beatCount ?? beats.value.length)
            statusMsg.value = `策划已根据归档结果自动拆分 ${count} 条分镜卡片`
          } else {
            statusMsg.value = '策划已根据归档结果同步更新本章小纲与分镜'
          }
          emit('reverseSyncDone', graph)
        })
        .catch((e: any) => {
          errorMsg.value = e?.message || '读取更新后的小纲/分镜失败'
        })
    } else if (graph.status === 'cancelled') {
      statusMsg.value = '已取消本次归档反推任务'
    } else {
      const reason = String(
        graph.summary?.error || graph.nodes.find((n) => n.error)?.error || '策划反推失败',
      )
      errorMsg.value = `从归档同步失败：${reason}`
    }
  })
  syncSubscriptions.set(graphId, stop)
}

function hydrateFromProps() {
  outlineText.value = props.outline || ''
  outlineVersion.value = ''
  outlineDirty.value = false
  chapterIntent.value = props.storyboard?.chapterIntent || ''
  beats.value = (props.storyboard?.storyboards || []).map((b) => ({ ...b }))
  styleReferencesMode.value = props.storyboard?.styleReferencesMode || 'inherit'
  styleReferences.value = (props.storyboard?.styleReferences || []).map((r) => ({
    ...r,
    focusTags: [...(r.focusTags || [])],
  }))
  dirty.value = false
  statusMsg.value = ''
  errorMsg.value = ''
}

async function loadChapterData(softReload = false) {
  if (!softReload) {
    clearTimers()
    clearSyncSubscriptions()
    confirmSyncTarget.value = null
    outlineSyncStarting.value = false
    storyboardSyncStarting.value = false
    hydrateFromProps()
  }
  if (!props.bookId || !props.chapterId) return
  const targetBook = props.bookId
  const targetChapter = props.chapterId
  const seq = ++loadSeq
  try {
    const [sb, ol, graphs] = await Promise.all([
      api<ChapterStoryboard>(`/books/${targetBook}/chapters/${targetChapter}/storyboard`),
      api<{ text: string; version: string }>(`/books/${targetBook}/chapters/${targetChapter}/outline`),
      apiGetDedup<WorkflowGraph[]>(
        `/books/${targetBook}/workflows?chapter=${encodeURIComponent(targetChapter)}&compact=1`,
      ).catch(() => [] as WorkflowGraph[]),
    ])
    if (seq !== loadSeq || props.bookId !== targetBook || props.chapterId !== targetChapter) return
    if (!dirty.value && !storyboardSyncRunning.value) {
      chapterIntent.value = sb.chapterIntent || ''
      beats.value = (sb.storyboards || []).map((b) => ({ ...b }))
      styleReferencesMode.value = sb.styleReferencesMode || 'inherit'
      styleReferences.value = (sb.styleReferences || []).map((r) => ({
        ...r,
        focusTags: [...(r.focusTags || [])],
      }))
      dirty.value = false
    }
    if (!outlineDirty.value && !outlineSyncRunning.value) {
      outlineText.value = ol.text || ''
      outlineVersion.value = ol.version || ''
      outlineDirty.value = false
    } else if (!outlineVersion.value && ol.version) {
      outlineVersion.value = ol.version
    }
    if (!softReload) {
      statusMsg.value = ''
      errorMsg.value = ''
    }

    for (const g of graphs) {
      if (
        ['queued', 'running'].includes(g.status) &&
        ['archive_outline', 'archive_storyboard', 'archive_reverse_sync'].includes(g.kind)
      ) {
        trackReverseSyncGraph(targetBook, targetChapter, g.id, g)
      }
    }
  } catch (e: any) {
    if (seq !== loadSeq) return
    errorMsg.value = e?.message || '读取分镜失败'
  }
}

watch(
  () => [props.bookId, props.chapterId],
  () => {
    draftMode.value = 'quick'
    scheduleOutlineResize(true)
    void loadChapterData(false)
  },
  { immediate: true },
)

watch(outlineText, () => {
  scheduleOutlineResize(false)
})

watch(
  () => [props.bookId, props.chapterId, props.outline] as const,
  ([bookId, chapterId, next], [prevBookId, prevChapterId]) => {
    if (bookId !== prevBookId || chapterId !== prevChapterId) return
    if (!outlineDirty.value && !outlineSaving.value && !outlineSyncRunning.value && next !== outlineText.value) {
      void refreshOutlineFromServer().catch(() => {})
    }
  },
)

watch(
  () => [props.bookId, props.chapterId, props.storyboard?.updatedAt] as const,
  ([bookId, chapterId, next], [prevBookId, prevChapterId, prev]) => {
    if (bookId !== prevBookId || chapterId !== prevChapterId) return
    if (next && next !== prev && !dirty.value && !saving.value && !storyboardSyncRunning.value) {
      void refreshStoryboardFromServer().catch(() => {})
    }
  },
)

defineExpose({
  reload: () => loadChapterData(true),
  flush: () => flushPendingSaves(false),
  flushKeepalive: () => flushPendingSaves(true),
  hasUnsaved: () => outlineDirty.value || dirty.value,
})

const mustHitCount = computed(() => beats.value.filter((b) => b.priority === 'must_hit').length)

function addBeat() {
  storyboardEdit++
  beats.value.push({
    id: 'beat_' + clientId().slice(0, 8),
    title: '',
    detail: '',
    priority: 'must_hit',
    povHint: '',
    secretNote: '',
  })
  dirty.value = true
}

function removeBeat(idx: number) {
  beats.value.splice(idx, 1)
  scheduleStoryboardSave()
}

function moveBeat(idx: number, delta: number) {
  const next = idx + delta
  if (next < 0 || next >= beats.value.length) return
  const [item] = beats.value.splice(idx, 1)
  beats.value.splice(next, 0, item)
  scheduleStoryboardSave()
}

function onDragStart(idx: number) {
  dragIndex.value = idx
}
function onDrop(targetIdx: number) {
  if (dragIndex.value === null || dragIndex.value === targetIdx) {
    dragIndex.value = null
    return
  }
  const [item] = beats.value.splice(dragIndex.value, 1)
  beats.value.splice(targetIdx, 0, item)
  dragIndex.value = null
  scheduleStoryboardSave()
}

async function saveOutline(silent = false, keepalive = false) {
  if (!outlineDirty.value || outlineSaving.value || outlineSyncRunning.value) return
  if (outlineTimer !== undefined) {
    window.clearTimeout(outlineTimer)
    outlineTimer = undefined
  }
  errorMsg.value = ''
  const targetBook = props.bookId
  const targetChapter = props.chapterId
  const savedText = outlineText.value
  try {
    outlineSaving.value = api<{ version: string }>(
      `/books/${targetBook}/chapters/${targetChapter}/outline`,
      'PUT',
      { text: savedText, version: outlineVersion.value },
      { keepalive },
    )
    const res = await outlineSaving.value
    if (props.bookId !== targetBook || props.chapterId !== targetChapter) return
    outlineVersion.value = res.version
    outlineDirty.value = outlineText.value !== savedText
    if (!silent) statusMsg.value = '本章小纲已保存'
    emit('outlineSaved', savedText)
  } catch (e: any) {
    if (props.bookId !== targetBook || props.chapterId !== targetChapter) return
    errorMsg.value = e?.message || '保存小纲失败'
  } finally {
    outlineSaving.value = null
  }
}

async function saveStoryboard(silent = false, keepalive = false) {
  if (saving.value || storyboardSyncRunning.value) return
  if (sbTimer !== undefined) {
    window.clearTimeout(sbTimer)
    sbTimer = undefined
  }
  const edit = storyboardEdit
  errorMsg.value = ''
  const targetBook = props.bookId
  const targetChapter = props.chapterId
  try {
    const cleanedBeats = beats.value
      .filter((b) => b.title.trim() || b.detail.trim())
      .map((b, i) => ({
        ...b,
        id: b.id || 'beat_' + clientId().slice(0, 8),
        title: b.title.trim() || `分镜 ${i + 1}`,
      }))
    saving.value = api<ChapterStoryboard>(
      `/books/${targetBook}/chapters/${targetChapter}/storyboard`,
      'PUT',
      {
        chapterIntent: chapterIntent.value,
        storyboards: cleanedBeats,
        styleReferencesMode: styleReferencesMode.value,
        styleReferences: styleReferences.value,
      },
      { keepalive },
    )
    const saved = await saving.value
    if (props.bookId !== targetBook || props.chapterId !== targetChapter || edit !== storyboardEdit) return
    if (!silent) {
      beats.value = saved.storyboards.map((b) => ({ ...b }))
      statusMsg.value = '导演分镜已保存'
    }
    styleReferencesMode.value = saved.styleReferencesMode || 'inherit'
    styleReferences.value = (saved.styleReferences || []).map((r) => ({
      ...r,
      focusTags: [...(r.focusTags || [])],
    }))
    dirty.value = false
    emit('saved', saved)
  } catch (e: any) {
    if (props.bookId !== targetBook || props.chapterId !== targetChapter) return
    errorMsg.value = e?.message || '保存分镜失败'
  } finally {
    saving.value = null
  }
}

function requestReverseSync(target: ReverseSyncTarget) {
  if (props.readonly || !isArchived.value) return
  if (target === 'outline') {
    if (outlineSyncRunning.value || outlineSyncStarting.value) return
    if (outlineText.value.trim()) {
      confirmSyncTarget.value = 'outline'
      return
    }
    void executeReverseSync('outline')
    return
  }
  if (storyboardSyncRunning.value || storyboardSyncStarting.value) return
  const hasExistingStoryboard =
    Boolean(chapterIntent.value.trim()) ||
    beats.value.some((b) => b.title.trim() || b.detail.trim())
  if (hasExistingStoryboard) {
    confirmSyncTarget.value = 'storyboard'
    return
  }
  void executeReverseSync('storyboard')
}

function confirmReverseSync() {
  const target = confirmSyncTarget.value
  confirmSyncTarget.value = null
  if (target) void executeReverseSync(target)
}

async function executeReverseSync(target: ReverseSyncTarget) {
  if (props.readonly || !isArchived.value) return
  if (target === 'outline') {
    if (outlineSyncStarting.value || outlineSyncRunning.value) return
    if (outlineTimer !== undefined) {
      window.clearTimeout(outlineTimer)
      outlineTimer = undefined
    }
    outlineSyncStarting.value = true
  } else {
    if (storyboardSyncStarting.value || storyboardSyncRunning.value) return
    if (sbTimer !== undefined) {
      window.clearTimeout(sbTimer)
      sbTimer = undefined
    }
    storyboardSyncStarting.value = true
  }
  errorMsg.value = ''
  statusMsg.value = ''
  const targetBook = props.bookId
  const targetChapter = props.chapterId
  try {
    const res = await api<{ graphId: string; target: ReverseSyncTarget }>(
      `/books/${targetBook}/chapters/${targetChapter}/archive/reverse-sync`,
      'POST',
      { target },
    )
    emit('reverseSyncStarted', res.graphId, target)
    if (props.bookId === targetBook && props.chapterId === targetChapter) {
      trackReverseSyncGraph(targetBook, targetChapter, res.graphId)
    }
  } catch (e: any) {
    errorMsg.value = e?.message || (target === 'outline' ? '启动小纲概括失败' : '启动分镜拆分失败')
  } finally {
    if (target === 'outline') outlineSyncStarting.value = false
    else storyboardSyncStarting.value = false
  }
}

async function cancelSyncGraph(graph: WorkflowGraph | null) {
  if (!graph || cancellingGraphId.value) return
  cancellingGraphId.value = graph.id
  try {
    await api(`/books/${props.bookId}/workflows/${graph.id}/cancel`, 'POST')
  } catch (e: any) {
    errorMsg.value = e?.message || '取消任务失败'
  } finally {
    cancellingGraphId.value = ''
  }
}

async function onStyleRefUpdate(payload: { mode: StyleReferencesMode; refs: StyleReference[] }) {
  storyboardEdit++
  styleReferencesMode.value = payload.mode
  styleReferences.value = payload.refs.map((r) => ({
    ...r,
    focusTags: [...(r.focusTags || [])],
  }))
  dirty.value = true
  await saveStoryboard(true)
}

async function saveAllAndGenerate() {
  const chapter = props.chapterId
  // Clicking the button can blur an editor and start its autosave before the click handler runs.
  await Promise.allSettled([outlineSaving.value, saving.value])
  if (props.chapterId !== chapter) return
  await flushPendingSaves()
  if (props.chapterId !== chapter || outlineDirty.value || dirty.value) return
  emit('generateDraft', draftMode.value)
}
</script>

<template>
  <section :key="chapterId" class="v2-storyboard-workspace" aria-label="分镜与小纲导演区">
    <div v-if="errorMsg" class="v2-banner v2-banner-err" role="alert">{{ errorMsg }}</div>
    <div v-if="statusMsg" class="v2-banner v2-banner-ok" role="status">{{ statusMsg }}</div>

    <div class="v2-sb-columns">
      <!-- Left column: Chapter Outline -->
      <div class="v2-sb-outline-col">
        <div class="v2-sb-col-head">
          <div class="v2-sb-col-title">
            <div class="v2-sb-title-line">
              <h4>本章小纲 · {{ chapterTitle }}</h4>
              <span class="state-chip" :data-state="archiveState">{{ states[archiveState] ?? archiveState }}</span>
            </div>
          </div>
          <div v-if="!readonly" class="v2-sb-head-btns">
            <button
              type="button"
              class="v2-mini-btn v2-nowrap-btn v2-sb-sync-btn"
              :disabled="!isArchived || outlineSyncRunning || outlineSyncStarting"
              :title="
                outlineSyncRunning || outlineSyncStarting
                  ? '策划正在根据已归档结果重新概括本章小纲…'
                  : isArchived
                    ? '由策划基于本章已归档定稿正文、场景切片与正史变化重新概括本章小纲'
                    : archiveDisabledReason
              "
              @click="requestReverseSync('outline')"
            >
              <UiIcon name="spark" />{{
                outlineSyncRunning || outlineSyncStarting ? '概括中…' : '从归档概括小纲'
              }}
            </button>
            <button
              type="button"
              class="v2-mini-btn v2-nowrap-btn"
              :disabled="!outlineDirty || !!outlineSaving || outlineSyncRunning"
              @click="saveOutline(false)"
            >
              <UiIcon name="save" />{{ outlineSaving ? '保存中…' : outlineDirty ? '保存小纲' : '已保存' }}
            </button>
          </div>
        </div>

        <div v-if="outlineSyncRunning" class="v2-sb-sync-progress" role="status">
          <span class="v2-sb-sync-dot" aria-hidden="true" />
          <span class="v2-sb-sync-text">{{ outlineLiveText }}</span>
          <button
            type="button"
            class="v2-mini-btn v2-nowrap-btn"
            :disabled="cancellingGraphId === outlineSyncGraph?.id"
            @click="cancelSyncGraph(outlineSyncGraph)"
          >
            中止
          </button>
        </div>

        <textarea
          ref="outlineInputRef"
          v-model="outlineText"
          class="v2-sb-outline-input"
          rows="16"
          :readonly="readonly || outlineSyncRunning"
          placeholder="记录本章在全书中的核心事件、冲突推进与章末落点…"
          aria-label="分镜视图本章小纲"
          @input="!readonly && !outlineSyncRunning && scheduleOutlineSave()"
          @blur="!readonly && !outlineSyncRunning && outlineDirty && saveOutline(true)"
        />

        <div class="v2-machine-scenes">
          <button type="button" class="v2-collapse-btn" @click="showMachineScenes = !showMachineScenes">
            <UiIcon :name="showMachineScenes ? 'chevron-down' : 'chevron-right'" />
            <span>底层策划执行分场（SceneSpec · {{ scenes.length }} 场）</span>
          </button>
          <div v-if="showMachineScenes" class="v2-machine-scenes-body">
            <p v-if="!scenes.length" class="v2-muted">
              尚未编译机器分场；点击「开始生成本章初稿」时将由策划自动从你的想法与分镜卡片编译脱敏分场单。
            </p>
            <div v-for="(sc, i) in scenes" :key="sc.id" class="v2-scene-card">
              <div class="v2-scene-card-top">
                <strong>第 {{ i + 1 }} 场 · {{ sc.pov }}</strong>
                <span class="v2-muted">{{ sc.time }}</span>
                <span v-if="sc.dependsOn && sc.dependsOn.length === 0" class="v2-tag-parallel">平行双线</span>
              </div>
              <div>{{ sc.goal }}</div>
              <div v-if="sc.visible.length" class="v2-muted">可见线索：{{ sc.visible.join(' / ') }}</div>
            </div>
          </div>
        </div>
      </div>

      <!-- Right column: Author Director Storyboard -->
      <div class="v2-sb-director-col">
        <div class="v2-sb-col-head">
          <div class="v2-sb-col-title">
            <h4>导演分镜区</h4>
            <span class="v2-muted">专注想法、具体动作、台词与反转点（自动脱敏交接）</span>
          </div>
          <div v-if="!readonly" class="v2-sb-head-btns">
            <button
              type="button"
              class="v2-mini-btn v2-nowrap-btn v2-sb-sync-btn"
              :disabled="!isArchived || storyboardSyncRunning || storyboardSyncStarting"
              :title="
                storyboardSyncRunning || storyboardSyncStarting
                  ? '策划正在根据已归档结果自动拆分导演分镜…'
                  : isArchived
                    ? '由策划基于本章已归档定稿正文、场景切片与正史变化自动拆分本章核心想法与细节分镜卡片'
                    : archiveDisabledReason
              "
              @click="requestReverseSync('storyboard')"
            >
              <UiIcon name="plan" />{{
                storyboardSyncRunning || storyboardSyncStarting ? '拆分中…' : '从归档拆分分镜'
              }}
            </button>
            <button
              type="button"
              class="v2-mini-btn v2-nowrap-btn"
              :disabled="!!saving || storyboardSyncRunning"
              @click="saveStoryboard(false)"
            >
              <UiIcon name="save" />{{ saving ? '保存中…' : dirty ? '保存分镜' : '已保存' }}
            </button>
          </div>
        </div>

        <div v-if="storyboardSyncRunning" class="v2-sb-sync-progress" role="status">
          <span class="v2-sb-sync-dot" aria-hidden="true" />
          <span class="v2-sb-sync-text">{{ storyboardLiveText }}</span>
          <button
            type="button"
            class="v2-mini-btn v2-nowrap-btn"
            :disabled="cancellingGraphId === storyboardSyncGraph?.id"
            @click="cancelSyncGraph(storyboardSyncGraph)"
          >
            中止
          </button>
        </div>

        <label class="v2-field">
          <span>本章核心想法、目标氛围与禁区</span>
          <textarea
            v-model="chapterIntent"
            rows="3"
            :readonly="readonly || storyboardSyncRunning"
            placeholder="例：压抑的雨夜试探氛围，重点写出主角不动声色套话的张力；本章绝不提前揭晓幕后真凶。"
            aria-label="本章核心想法"
            @input="!readonly && !storyboardSyncRunning && scheduleStoryboardSave()"
            @blur="!readonly && !storyboardSyncRunning && dirty && saveStoryboard(true)"
          />
        </label>

        <div class="v2-beats-header">
          <strong class="v2-beats-title">细节分镜卡片（{{ beats.length }} 条 · 必达 {{ mustHitCount }} 条）</strong>
          <button
            v-if="!readonly"
            type="button"
            class="v2-mini-btn v2-nowrap-btn"
            :disabled="storyboardSyncRunning"
            @click="addBeat"
          >
            <UiIcon name="plus" />新增分镜卡片
          </button>
        </div>

        <p v-if="!beats.length" class="v2-empty">
          可直接按小纲起草，也可以点击「新增分镜卡片」写下必达的动作、台词、物件或反转点。审稿时会逐条核对。已归档章节也可点击「从归档拆分分镜」自动反推。
        </p>

        <div class="v2-beats-list">
          <article
            v-for="(beat, idx) in beats"
            :key="beat.id"
            class="v2-beat-card"
            :draggable="!readonly && !storyboardSyncRunning"
            @dragstart="!readonly && !storyboardSyncRunning && onDragStart(idx)"
            @dragover.prevent
            @drop="!readonly && !storyboardSyncRunning && onDrop(idx)"
          >
            <div class="v2-beat-top">
              <div class="v2-beat-title-row">
                <span class="v2-beat-num">#{{ idx + 1 }}</span>
                <input
                  v-model="beat.title"
                  type="text"
                  class="v2-beat-title"
                  :readonly="readonly || storyboardSyncRunning"
                  placeholder="分镜标题（如：茶馆试探 / 摸刀停顿）"
                  :aria-label="`分镜 ${idx + 1} 标题`"
                  @input="!readonly && !storyboardSyncRunning && scheduleStoryboardSave()"
                />
              </div>
              <div class="v2-beat-ctrl-row">
                <select
                  v-model="beat.priority"
                  class="v2-beat-priority"
                  :disabled="readonly || storyboardSyncRunning"
                  :aria-label="`分镜 ${idx + 1} 优先级`"
                  @change="!readonly && !storyboardSyncRunning && scheduleStoryboardSave()"
                >
                  <option value="must_hit">必达（内审核对）</option>
                  <option value="optional">可选润色</option>
                </select>
                <div v-if="!readonly" class="v2-beat-icon-ops">
                  <button
                    type="button"
                    class="v2-icon-btn"
                    title="上移"
                    :disabled="idx === 0 || storyboardSyncRunning"
                    @click="moveBeat(idx, -1)"
                  >
                    <UiIcon name="chevron-up" />
                  </button>
                  <button
                    type="button"
                    class="v2-icon-btn"
                    title="下移"
                    :disabled="idx === beats.length - 1 || storyboardSyncRunning"
                    @click="moveBeat(idx, 1)"
                  >
                    <UiIcon name="chevron-down" />
                  </button>
                  <button
                    type="button"
                    class="v2-icon-btn v2-danger"
                    title="删除分镜"
                    :disabled="storyboardSyncRunning"
                    @click="removeBeat(idx)"
                  >
                    <UiIcon name="trash" />
                  </button>
                </div>
              </div>
            </div>

            <textarea
              v-model="beat.detail"
              rows="2"
              class="v2-beat-detail"
              :readonly="readonly || storyboardSyncRunning"
              placeholder="想实现的动作、关键台词、物件细节或反转瞬间…"
              :aria-label="`分镜 ${idx + 1} 详情`"
              @input="!readonly && !storyboardSyncRunning && scheduleStoryboardSave()"
            />

            <div class="v2-beat-extras">
              <input
                v-model="beat.povHint"
                type="text"
                :readonly="readonly || storyboardSyncRunning"
                placeholder="可选视角提示（如：沈砚）"
                @input="!readonly && !storyboardSyncRunning && scheduleStoryboardSave()"
              />
              <input
                v-model="beat.secretNote"
                type="text"
                class="v2-secret-input"
                :readonly="readonly || storyboardSyncRunning"
                placeholder="可选幕后保密备注（仅主编/策划可见，物理屏蔽于执笔）"
                :aria-label="`分镜 ${idx + 1} 幕后备注`"
                @input="!readonly && !storyboardSyncRunning && scheduleStoryboardSave()"
              />
            </div>
          </article>
        </div>

        <StyleRefBar
          v-if="!readonly || (bookStyleReferences?.length || styleReferences.length)"
          placement="chapter"
          :book-id="bookId"
          :chapter-id="chapterId"
          :inherited-refs="bookStyleReferences || []"
          :mode="styleReferencesMode"
          :custom-refs="styleReferences"
          :readonly="readonly || generating || storyboardSyncRunning"
          :paper-theme="paperTheme"
          @update="onStyleRefUpdate"
        />

        <footer v-if="!readonly" class="v2-sb-cta-bar">
          <select v-model="draftMode" aria-label="起草方式" :disabled="generating">
            <option value="quick">快速起草</option>
            <option value="full">分场起草并审稿</option>
          </select>
          <div class="v2-sb-cta-hint">
            {{ draftMode === 'quick'
              ? '策划整理脱敏分场后，执笔一次写完整章。需要批注时，可在正文页点击「AI 复审」。'
              : '逐场写作后检查连续性、文笔和分镜。发现硬伤时自动修订一轮，复核后交付正文和批注。' }}
          </div>
          <button
            type="button"
            class="primary v2-cta-generate"
            :disabled="generating || outlineSyncRunning || storyboardSyncRunning"
            @click="saveAllAndGenerate"
          >
            <UiIcon name="spark" />{{ generating ? '正在生成初稿…' : '开始生成本章初稿' }}
          </button>
        </footer>
      </div>
    </div>

    <!-- Custom overwrite confirmation modal (never native browser dialog) -->
    <ActionDialog
      :open="Boolean(confirmSyncTarget)"
      tone="warning"
      confirm-tone="primary"
      icon="reset"
      eyebrow="归档反推覆盖"
      :title="
        confirmSyncTarget === 'outline'
          ? '确认从归档结果覆盖当前小纲？'
          : '确认从归档结果重新拆分分镜？'
      "
      :confirm-text="confirmSyncTarget === 'outline' ? '确认重新概括' : '确认重新拆分'"
      close-label="关闭确认弹窗"
      @cancel="confirmSyncTarget = null"
      @confirm="confirmReverseSync"
    >
      <p v-if="confirmSyncTarget === 'outline'">
        当前章节已有小纲内容。确认后，将派发<strong>策划（Planner）</strong>严格依据本章已归档定稿正文、场景切片与正史变化重新概括本章小纲，完成后替换当前小纲。
      </p>
      <p v-else>
        当前章节已有核心想法或分镜卡片。确认后，将派发<strong>策划（Planner）</strong>严格依据本章已归档定稿正文、场景切片与正史变化重新生成核心想法并拆分细节分镜卡片，完成后替换当前分镜。
      </p>
      <div class="xd-dialog-callout is-note">
        <UiIcon name="info" />
        <span>已归档正文与正史台账不会被修改；生成完成后可随时手动微调。</span>
      </div>
    </ActionDialog>
  </section>
</template>

<style>
/* Storyboard Director Workspace */
.v2-storyboard-workspace {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  padding: 18px 22px;
  background: var(--paper);
}
.v2-sb-columns {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 1.15fr);
  gap: 18px;
  align-items: start;
  min-width: 0;
}
@media (max-width: 980px) {
  .v2-sb-columns {
    grid-template-columns: minmax(0, 1fr);
  }
}
.v2-sb-outline-col,
.v2-sb-director-col {
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 14px 16px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  max-width: 100%;
  gap: 10px;
}
.v2-nowrap-btn {
  white-space: nowrap;
  flex-shrink: 0;
}
.v2-sb-col-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}
.v2-sb-col-title {
  flex: 1;
  min-width: 0;
}
.v2-sb-title-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.v2-sb-col-head h4 {
  margin: 0;
  font-size: 0.96rem;
  overflow-wrap: anywhere;
}
.v2-sb-head-btns {
  flex: none;
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}
.v2-sb-sync-btn:not(:disabled) {
  border-color: var(--info-border);
  color: var(--info-ink);
  background: var(--info-soft-bg);
}
.v2-sb-sync-btn:not(:disabled):hover {
  background: var(--info-bg);
}
.v2-sb-sync-btn:disabled {
  cursor: not-allowed;
  color: var(--muted);
  background: var(--paper);
  border-color: var(--line);
  opacity: 0.55;
}
.v2-sb-sync-progress {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 7px;
  border: 1px solid var(--info-border);
  background: var(--info-soft-bg);
  color: var(--info-ink);
  font-size: 0.8rem;
}
.v2-sb-sync-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--accent);
  flex: none;
  animation: v2-sb-pulse 1.3s ease-in-out infinite;
}
.v2-sb-sync-text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
@keyframes v2-sb-pulse {
  0%,
  100% {
    opacity: 0.35;
    transform: scale(0.9);
  }
  50% {
    opacity: 1;
    transform: scale(1.1);
  }
}
.v2-sb-outline-input {
  width: 100%;
  min-height: clamp(360px, 52dvh, 640px);
  max-height: 76dvh;
  padding: 12px 14px;
  border: 1px solid var(--line-input);
  border-radius: 7px;
  background: var(--paper);
  font-size: 0.94rem;
  line-height: 1.75;
  resize: vertical;
}
.v2-machine-scenes {
  min-width: 0;
  border-top: 1px solid var(--line);
  padding-top: 8px;
}
.v2-collapse-btn {
  width: 100%;
  justify-content: flex-start;
  text-align: left;
  border: 0;
  background: transparent;
  padding: 4px 2px;
  font-size: 0.83rem;
  color: var(--muted);
}
.v2-machine-scenes-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 8px;
  margin-top: 8px;
}
.v2-scene-card {
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--paper);
  border: 1px solid var(--line);
  font-size: 0.83rem;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 4px;
  overflow-wrap: anywhere;
}
.v2-scene-card-top {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.v2-tag-parallel {
  margin-left: auto;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--info-bg);
  color: var(--info-ink);
  font-size: 11px;
}
.v2-beats-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px 10px;
}
.v2-beats-title {
  flex: 1 1 auto;
  min-width: 0;
}
.v2-beats-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 10px;
}
.v2-beat-card {
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  padding: 10px;
  background: var(--paper);
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 7px;
}
.v2-beat-top {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.v2-beat-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 180px;
  min-width: 0;
}
.v2-beat-ctrl-row {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.v2-beat-icon-ops {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
}
.v2-beat-num {
  font-size: 0.78rem;
  font-weight: 700;
  color: var(--accent);
  flex: none;
}
.v2-beat-title {
  flex: 1;
  min-width: 0;
  padding: 5px 8px;
  border: 1px solid var(--line-input);
  border-radius: 5px;
  background: var(--sheet);
}
.v2-beat-priority {
  width: auto;
  flex: none;
  padding: 4px 22px 4px 8px;
  border: 1px solid var(--line-input);
  border-radius: 5px;
  background: var(--sheet);
  font-size: 0.8rem;
}
.v2-beat-detail {
  width: 100%;
  padding: 7px 9px;
  border: 1px solid var(--line-input);
  border-radius: 5px;
  background: var(--sheet);
  resize: vertical;
}
.v2-beat-extras {
  display: grid;
  grid-template-columns: 1fr 1.6fr;
  gap: 6px;
}
@media (max-width: 640px) {
  .v2-beat-extras {
    grid-template-columns: 1fr;
  }
}
.v2-beat-extras input {
  padding: 5px 8px;
  border: 1px solid var(--line-input);
  border-radius: 5px;
  background: var(--sheet);
  font-size: 0.82rem;
}
.v2-secret-input {
  border-style: dashed !important;
  background: var(--warn-soft-bg) !important;
}
.v2-sb-cta-bar {
  margin-top: 6px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.v2-sb-cta-bar select {
  width: auto;
}
.v2-sb-cta-hint {
  flex: 1;
  min-width: 200px;
  font-size: 0.8rem;
  color: var(--muted);
}
.v2-cta-generate {
  padding: 0.52rem 1.05rem;
  font-weight: 600;
}
</style>
