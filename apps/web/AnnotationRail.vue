<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  api,
  apiGetDedup,
  type AnnotationItem,
  type RevisionPlanResult,
  type StyleReference,
  type StyleReferencesMode,
  type WorkflowGraph,
} from './client'
import StyleRefBar from './StyleRefBar.vue'
import UiIcon from './UiIcon.vue'
import WorkflowTraceCard from './WorkflowTraceCard.vue'

const props = defineProps<{
  bookId: string
  chapterId: string
  draftText: string
  draftBase: string
  draftVersion: string
  activeAnnotationId?: string
  pendingRevision?: WorkflowGraph | null
  inheritedStyleReferences?: StyleReference[]
  paperTheme?: 'paper' | 'sepia' | 'night'
  readonly?: boolean
}>()

const emit = defineEmits<{
  locate: [quote: string, startOffset: number, endOffset: number, annotationId: string]
  countChanged: [openCount: number]
  annotationsChanged: [items: AnnotationItem[]]
  filterChanged: [filter: 'all' | 'continuity' | 'editor' | 'author']
  activeChanged: [id: string]
  graphDispatched: [graphId: string]
  revisionReady: [graph: WorkflowGraph]
  openRevision: [graph: WorkflowGraph]
  requestReview: []
  close: []
}>()

type FilterMode = 'all' | 'continuity' | 'editor' | 'author'

const annotations = ref<AnnotationItem[]>([])
const loading = ref(false)
const filter = ref<FilterMode>('all')
const showResolved = ref(false)
const errorMsg = ref('')
const statusMsg = ref('')
const railListEl = ref<HTMLDivElement>()

// Mobile card-modal responsive state
const isMobile = ref(
  typeof window !== 'undefined' && window.matchMedia('(max-width: 850px)').matches,
)
const mobileViewMode = ref<'card' | 'list'>('card')
const activeCardIndex = ref(0)
let mobileMql: MediaQueryList | null = null
let touchStartX = 0
let touchStartY = 0
let touchTracking = false

// Optimistic mutation tracking (zero-lag accept/dismiss/batch with stale-response protection)
const mutationSeq = new Map<string, number>()
const pendingIds = ref<Record<string, boolean>>({})
const batchPending = ref(false)

// Inline append-note / dismiss-reason / delete-confirm / author-edit state
const editingNoteId = ref('')
const noteDraft = ref('')
const editingAuthorId = ref('')
const editAuthorQuote = ref('')
const editAuthorIssue = ref('')
const savingAuthorEdit = ref(false)
const dismissingId = ref('')
const dismissReason = ref('')
const confirmingDeleteId = ref('')

// Quick chapter-level author annotation composer
const showNewForm = ref(false)
const newIssue = ref('')
const newQuote = ref('')

// Active review or revision graph
const activeGraphId = ref('')
const wfRefreshTick = ref(0)
const planResult = ref<RevisionPlanResult | null>(null)
const planning = ref(false)
const executing = ref(false)
const reviewing = ref(false)
const extraInstruction = ref('')
const revStyleMode = ref<StyleReferencesMode>('inherit')
const revStyleRefs = ref<StyleReference[]>([])

function onRevStyleRefUpdate(payload: { mode: StyleReferencesMode; refs: StyleReference[] }) {
  revStyleMode.value = payload.mode
  revStyleRefs.value = payload.refs.map((r) => ({
    ...r,
    focusTags: [...(r.focusTags || [])],
  }))
}

function onMobileMediaChange(e: MediaQueryListEvent) {
  isMobile.value = e.matches
}

function onModalKeydown(e: KeyboardEvent) {
  if (!isMobile.value) return
  const tag = (e.target as HTMLElement | null)?.tagName
  const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
  if (e.key === 'Escape') {
    e.preventDefault()
    emit('close')
    return
  }
  if (isTyping || mobileViewMode.value !== 'card') return
  if (e.key === 'ArrowLeft') {
    e.preventDefault()
    prevCard()
  } else if (e.key === 'ArrowRight') {
    e.preventDefault()
    nextCard()
  }
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    mobileMql = window.matchMedia('(max-width: 850px)')
    isMobile.value = mobileMql.matches
    mobileMql.addEventListener('change', onMobileMediaChange)
    window.addEventListener('keydown', onModalKeydown)
  }
})

onBeforeUnmount(() => {
  mobileMql?.removeEventListener('change', onMobileMediaChange)
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onModalKeydown)
  }
})

function emitAnnotationsSnapshot() {
  const activeCount = annotations.value.filter(
    (a) => a.status === 'open' || a.status === 'accepted',
  ).length
  emit('countChanged', activeCount)
  emit('annotationsChanged', annotations.value)
}

async function syncActiveGraph() {
  if (!props.bookId || !props.chapterId) return
  try {
    const list = await apiGetDedup<WorkflowGraph[]>(
      `/books/${props.bookId}/workflows?chapter=${encodeURIComponent(props.chapterId)}&compact=1`,
    )
    const active = list.find(
      (g) =>
        ['queued', 'running'].includes(g.status) &&
        (g.kind === 'annotations_review' || g.kind === 'revise_local' || g.kind === 'revise_chapter'),
    )
    if (active && !activeGraphId.value) activeGraphId.value = active.id
  } catch {
    // ignore background workflow probe errors
  }
}

async function refresh(dedup = false) {
  if (!props.bookId || !props.chapterId) return
  loading.value = true
  wfRefreshTick.value++
  try {
    const path = `/books/${props.bookId}/chapters/${props.chapterId}/annotations`
    annotations.value = dedup ? await apiGetDedup<AnnotationItem[]>(path) : await api<AnnotationItem[]>(path)
    emitAnnotationsSnapshot()
  } catch (e: any) {
    errorMsg.value = e?.message || '读取批注失败'
  } finally {
    loading.value = false
  }
}

watch(
  () => filter.value,
  (f) => emit('filterChanged', f),
  { immediate: true },
)

const visibleAnnotations = computed(() => {
  return annotations.value.filter((a) => {
    if (!showResolved.value && (a.status === 'resolved' || a.status === 'dismissed')) return false
    if (filter.value === 'continuity') return a.source === 'continuity'
    if (filter.value === 'editor') return a.source === 'editor' || a.source === 'storyboard'
    if (filter.value === 'author') return a.source === 'author'
    return true
  })
})

const currentCard = computed<AnnotationItem | null>(
  () => visibleAnnotations.value[activeCardIndex.value] ?? null,
)

watch(
  () => visibleAnnotations.value.length,
  (len) => {
    if (len === 0) activeCardIndex.value = 0
    else if (activeCardIndex.value >= len) activeCardIndex.value = len - 1
  },
)

watch(
  () => props.activeAnnotationId,
  async (id) => {
    if (!id) return
    const idx = visibleAnnotations.value.findIndex((a) => a.id === id)
    if (idx >= 0) activeCardIndex.value = idx
    if (isMobile.value) return
    await nextTick()
    const el = railListEl.value?.querySelector(`[data-ann-id="${CSS.escape(id)}"]`) as HTMLElement | null
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  },
)

watch(
  () => [props.bookId, props.chapterId],
  () => {
    planResult.value = null
    activeGraphId.value = ''
    statusMsg.value = ''
    errorMsg.value = ''
    activeCardIndex.value = 0
    mobileViewMode.value = 'card'
    editingAuthorId.value = ''
    confirmingDeleteId.value = ''
    mutationSeq.clear()
    pendingIds.value = {}
    revStyleMode.value = 'inherit'
    revStyleRefs.value = []
    void refresh(true)
    void syncActiveGraph()
  },
  { immediate: true },
)

watch(
  () => props.pendingRevision?.id,
  () => {
    wfRefreshTick.value++
    if (!props.pendingRevision) {
      extraInstruction.value = ''
    }
  },
)

function setFilter(next: FilterMode) {
  filter.value = next
  activeCardIndex.value = 0
}

// Expose refresh / review / filter so parent topbar and editor can stay in sync
defineExpose({ refresh, triggerAiReview, setFilter })

const queuedAnnotations = computed(() =>
  annotations.value.filter(
    (a) =>
      (a.source === 'author' && (a.status === 'open' || a.status === 'accepted')) ||
      (a.source !== 'author' && a.status === 'accepted'),
  ),
)

// Selectable AI annotations in current filter view for one-click Accept All
const selectableAiAnnotations = computed(() =>
  visibleAnnotations.value.filter(
    (a) => a.source !== 'author' && (a.status === 'open' || a.status === 'accepted'),
  ),
)
const acceptedAiCount = computed(
  () => selectableAiAnnotations.value.filter((a) => a.status === 'accepted').length,
)
const unacceptedAiCount = computed(
  () => selectableAiAnnotations.value.filter((a) => a.status === 'open').length,
)
const allAiAccepted = computed(
  () => selectableAiAnnotations.value.length > 0 && unacceptedAiCount.value === 0,
)

const hiddenCount = computed(
  () => annotations.value.filter((a) => a.status === 'resolved' || a.status === 'dismissed').length,
)

const counts = computed(() => {
  const active = annotations.value.filter((a) => a.status === 'open' || a.status === 'accepted')
  return {
    all: active.length,
    continuity: active.filter((a) => a.source === 'continuity').length,
    editor: active.filter((a) => a.source === 'editor' || a.source === 'storyboard').length,
    author: active.filter((a) => a.source === 'author').length,
  }
})

function sourceMeta(source: AnnotationItem['source']) {
  if (source === 'continuity') return { label: '连续性', cls: 'src-continuity' }
  if (source === 'editor') return { label: '文学审稿', cls: 'src-editor' }
  if (source === 'storyboard') return { label: '分镜核对', cls: 'src-storyboard' }
  return { label: '我的批注', cls: 'src-author' }
}

function prevCard() {
  if (activeCardIndex.value > 0) {
    activeCardIndex.value--
    editingAuthorId.value = ''
    confirmingDeleteId.value = ''
    const cur = visibleAnnotations.value[activeCardIndex.value]
    if (cur) emit('activeChanged', cur.id)
  }
}

function nextCard() {
  if (activeCardIndex.value < visibleAnnotations.value.length - 1) {
    activeCardIndex.value++
    editingAuthorId.value = ''
    confirmingDeleteId.value = ''
    const cur = visibleAnnotations.value[activeCardIndex.value]
    if (cur) emit('activeChanged', cur.id)
  }
}

function selectCardAt(idx: number) {
  if (idx < 0 || idx >= visibleAnnotations.value.length) return
  activeCardIndex.value = idx
  mobileViewMode.value = 'card'
  editingAuthorId.value = ''
  confirmingDeleteId.value = ''
  const cur = visibleAnnotations.value[idx]
  if (cur) emit('activeChanged', cur.id)
}

function onCardTouchStart(e: TouchEvent) {
  if (e.touches.length !== 1) return
  const target = e.target as HTMLElement | null
  if (target?.closest('input, textarea, select')) return
  touchStartX = e.touches[0].clientX
  touchStartY = e.touches[0].clientY
  touchTracking = true
}

function onCardTouchEnd(e: TouchEvent) {
  if (!touchTracking || e.changedTouches.length !== 1) return
  touchTracking = false
  const dx = e.changedTouches[0].clientX - touchStartX
  const dy = e.changedTouches[0].clientY - touchStartY
  if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.35) {
    if (dx < 0) nextCard()
    else prevCard()
  }
}

function locateQuote(ann: AnnotationItem) {
  emit('locate', ann.quote, ann.startOffset, ann.endOffset, ann.id)
  if (isMobile.value) emit('close')
}

function onCardClick(ann: AnnotationItem, idx: number, e: MouseEvent) {
  if (isMobile.value) {
    selectCardAt(idx)
    return
  }
  const target = e.target as HTMLElement | null
  if (target?.closest('button, input, textarea, select, a, form')) return
  const sel = typeof window !== 'undefined' ? window.getSelection() : null
  if (sel && !sel.isCollapsed && sel.toString().trim()) return
  emit('activeChanged', ann.id)
  if (ann.quote) {
    emit('locate', ann.quote, ann.startOffset, ann.endOffset, ann.id)
  }
}

async function setStatus(
  ann: AnnotationItem,
  status: AnnotationItem['status'],
  authorNote?: string,
) {
  errorMsg.value = ''
  const idx = annotations.value.findIndex((x) => x.id === ann.id)
  if (idx < 0) return

  const prev = { ...annotations.value[idx] }
  const seq = (mutationSeq.get(ann.id) ?? 0) + 1
  mutationSeq.set(ann.id, seq)

  // Instant optimistic UI update so taps feel immediate with zero lag
  annotations.value[idx] = {
    ...prev,
    status,
    ...(authorNote !== undefined ? { authorNote } : {}),
    updated: Date.now(),
  }
  editingNoteId.value = ''
  dismissingId.value = ''
  planResult.value = null
  emitAnnotationsSnapshot()

  pendingIds.value = { ...pendingIds.value, [ann.id]: true }
  try {
    const updated = await api<AnnotationItem>(
      `/books/${props.bookId}/chapters/${props.chapterId}/annotations/${ann.id}`,
      'PATCH',
      {
        status,
        ...(authorNote !== undefined ? { authorNote } : {}),
      },
    )
    if (mutationSeq.get(ann.id) === seq) {
      const curIdx = annotations.value.findIndex((x) => x.id === ann.id)
      if (curIdx >= 0) {
        annotations.value[curIdx] = { ...updated, stale: prev.stale }
        emitAnnotationsSnapshot()
      }
    }
  } catch (e: any) {
    if (mutationSeq.get(ann.id) === seq) {
      const curIdx = annotations.value.findIndex((x) => x.id === ann.id)
      if (curIdx >= 0) annotations.value[curIdx] = prev
      emitAnnotationsSnapshot()
      errorMsg.value = e?.message || '更新批注状态失败，已恢复原状态'
    }
  } finally {
    if (mutationSeq.get(ann.id) === seq) {
      const next = { ...pendingIds.value }
      delete next[ann.id]
      pendingIds.value = next
    }
  }
}

async function toggleAcceptAll() {
  const targets = allAiAccepted.value
    ? selectableAiAnnotations.value
    : selectableAiAnnotations.value.filter((a) => a.status === 'open')
  if (!targets.length) return

  errorMsg.value = ''
  const targetStatus: AnnotationItem['status'] = allAiAccepted.value ? 'open' : 'accepted'
  const snapshots = new Map<string, { prev: AnnotationItem; seq: number }>()
  const ids: string[] = []
  const now = Date.now()
  const nextPending = { ...pendingIds.value }

  for (const item of targets) {
    const idx = annotations.value.findIndex((x) => x.id === item.id)
    if (idx < 0) continue
    const prev = { ...annotations.value[idx] }
    const seq = (mutationSeq.get(item.id) ?? 0) + 1
    mutationSeq.set(item.id, seq)
    snapshots.set(item.id, { prev, seq })
    ids.push(item.id)
    nextPending[item.id] = true
    annotations.value[idx] = { ...prev, status: targetStatus, updated: now }
  }
  if (!ids.length) return

  pendingIds.value = nextPending
  batchPending.value = true
  editingNoteId.value = ''
  dismissingId.value = ''
  planResult.value = null
  emitAnnotationsSnapshot()

  try {
    const res = await api<{ ok: boolean; updated: AnnotationItem[] }>(
      `/books/${props.bookId}/chapters/${props.chapterId}/annotations/batch`,
      'POST',
      { ids, status: targetStatus },
    )
    const updatedMap = new Map((res.updated ?? []).map((u) => [u.id, u]))
    for (const [aid, snap] of snapshots) {
      if (mutationSeq.get(aid) !== snap.seq) continue
      const serverItem = updatedMap.get(aid)
      if (!serverItem) continue
      const curIdx = annotations.value.findIndex((x) => x.id === aid)
      if (curIdx >= 0) {
        annotations.value[curIdx] = { ...serverItem, stale: snap.prev.stale }
      }
    }
    emitAnnotationsSnapshot()
  } catch (e: any) {
    for (const [aid, snap] of snapshots) {
      if (mutationSeq.get(aid) !== snap.seq) continue
      const curIdx = annotations.value.findIndex((x) => x.id === aid)
      if (curIdx >= 0) annotations.value[curIdx] = snap.prev
    }
    emitAnnotationsSnapshot()
    errorMsg.value = e?.message || '批量更新批注失败，已恢复原状态'
  } finally {
    const cleared = { ...pendingIds.value }
    for (const [aid, snap] of snapshots) {
      if (mutationSeq.get(aid) === snap.seq) delete cleared[aid]
    }
    pendingIds.value = cleared
    batchPending.value = false
  }
}

function openAppendNote(ann: AnnotationItem) {
  editingNoteId.value = ann.id
  noteDraft.value = ann.authorNote || ''
  editingAuthorId.value = ''
  dismissingId.value = ''
  confirmingDeleteId.value = ''
}

function openAuthorEdit(ann: AnnotationItem) {
  editingAuthorId.value = ann.id
  editAuthorQuote.value = ann.quote || ''
  editAuthorIssue.value = ann.issue || ''
  editingNoteId.value = ''
  dismissingId.value = ''
  confirmingDeleteId.value = ''
}

function cancelAuthorEdit() {
  editingAuthorId.value = ''
  editAuthorQuote.value = ''
  editAuthorIssue.value = ''
}

async function saveAuthorEdit(ann: AnnotationItem) {
  const nextIssue = editAuthorIssue.value.trim()
  if (!nextIssue || savingAuthorEdit.value) return
  const nextQuote = editAuthorQuote.value.trim()
  errorMsg.value = ''
  savingAuthorEdit.value = true

  const idx = annotations.value.findIndex((x) => x.id === ann.id)
  if (idx < 0) {
    savingAuthorEdit.value = false
    return
  }
  const prev = { ...annotations.value[idx] }
  const seq = (mutationSeq.get(ann.id) ?? 0) + 1
  mutationSeq.set(ann.id, seq)

  annotations.value[idx] = {
    ...prev,
    quote: nextQuote,
    issue: nextIssue,
    updated: Date.now(),
  }
  editingAuthorId.value = ''
  planResult.value = null
  emitAnnotationsSnapshot()
  pendingIds.value = { ...pendingIds.value, [ann.id]: true }

  try {
    const updated = await api<AnnotationItem>(
      `/books/${props.bookId}/chapters/${props.chapterId}/annotations/${ann.id}`,
      'PATCH',
      {
        quote: nextQuote,
        issue: nextIssue,
      },
    )
    if (mutationSeq.get(ann.id) === seq) {
      const curIdx = annotations.value.findIndex((x) => x.id === ann.id)
      if (curIdx >= 0) {
        const stale = Boolean(updated.quote && updated.startOffset < 0)
        annotations.value[curIdx] = { ...updated, stale }
        emitAnnotationsSnapshot()
      }
    }
  } catch (e: any) {
    if (mutationSeq.get(ann.id) === seq) {
      const curIdx = annotations.value.findIndex((x) => x.id === ann.id)
      if (curIdx >= 0) annotations.value[curIdx] = prev
      emitAnnotationsSnapshot()
      errorMsg.value = e?.message || '保存批注修改失败，已恢复原内容'
    }
  } finally {
    savingAuthorEdit.value = false
    if (mutationSeq.get(ann.id) === seq) {
      const next = { ...pendingIds.value }
      delete next[ann.id]
      pendingIds.value = next
    }
  }
}

function openDismiss(ann: AnnotationItem) {
  dismissingId.value = ann.id
  dismissReason.value = ''
  editingNoteId.value = ''
  editingAuthorId.value = ''
  confirmingDeleteId.value = ''
}

function requestDelete(ann: AnnotationItem) {
  confirmingDeleteId.value = ann.id
  editingNoteId.value = ''
  editingAuthorId.value = ''
  dismissingId.value = ''
}

async function removeAnnotation(ann: AnnotationItem) {
  errorMsg.value = ''
  confirmingDeleteId.value = ''
  const prevList = [...annotations.value]
  annotations.value = annotations.value.filter((x) => x.id !== ann.id)
  planResult.value = null
  emitAnnotationsSnapshot()
  try {
    await api(`/books/${props.bookId}/chapters/${props.chapterId}/annotations/${ann.id}`, 'DELETE')
  } catch (e: any) {
    annotations.value = prevList
    emitAnnotationsSnapshot()
    errorMsg.value = e?.message || '删除批注失败'
  }
}

async function addManualAnnotation() {
  if (!newIssue.value.trim()) return
  errorMsg.value = ''
  try {
    const created = await api<AnnotationItem>(
      `/books/${props.bookId}/chapters/${props.chapterId}/annotations`,
      'POST',
      {
        quote: newQuote.value.trim(),
        issue: newIssue.value.trim(),
      },
    )
    annotations.value.unshift(created)
    newIssue.value = ''
    newQuote.value = ''
    showNewForm.value = false
    activeCardIndex.value = 0
    mobileViewMode.value = 'card'
    emitAnnotationsSnapshot()
    emit('activeChanged', created.id)
  } catch (e: any) {
    errorMsg.value = e?.message || '添加批注失败'
  }
}

async function triggerAiReview() {
  if (reviewing.value) return
  reviewing.value = true
  errorMsg.value = ''
  statusMsg.value = ''
  planResult.value = null
  try {
    const res = await api<{ graphId: string }>(
      `/books/${props.bookId}/chapters/${props.chapterId}/annotations/review`,
      'POST',
      {},
    )
    activeGraphId.value = res.graphId
    emit('graphDispatched', res.graphId)
  } catch (e: any) {
    errorMsg.value = e?.message || '启动 AI 复审失败'
  } finally {
    reviewing.value = false
  }
}

async function requestPlan() {
  if (!queuedAnnotations.value.length && !extraInstruction.value.trim()) return
  planning.value = true
  errorMsg.value = ''
  try {
    planResult.value = await api<RevisionPlanResult>(
      `/books/${props.bookId}/chapters/${props.chapterId}/revise/plan`,
      'POST',
      {
        annotationIds: queuedAnnotations.value.map((a) => a.id),
        instruction: extraInstruction.value.trim(),
      },
    )
  } catch (e: any) {
    errorMsg.value = e?.message || '预判修订方案失败'
  } finally {
    planning.value = false
  }
}

async function executeRevision(mode: 'local' | 'chapter' | 'auto_plan') {
  if (!queuedAnnotations.value.length && !extraInstruction.value.trim()) {
    errorMsg.value = '请先采纳 AI 批注、添加划词批注或填写补充要求'
    return
  }
  executing.value = true
  errorMsg.value = ''
  statusMsg.value = ''
  try {
    const body: Record<string, unknown> = {
      mode,
      annotationIds: queuedAnnotations.value.map((a) => a.id),
      instruction: extraInstruction.value.trim(),
    }
    if (revStyleMode.value === 'none') {
      body.styleReferences = []
    } else if (revStyleMode.value === 'custom') {
      body.styleReferences = revStyleRefs.value
    }
    const res = await api<{ graphId: string }>(
      `/books/${props.bookId}/chapters/${props.chapterId}/revise/execute`,
      'POST',
      body,
    )
    activeGraphId.value = res.graphId
    emit('graphDispatched', res.graphId)
    planResult.value = null
  } catch (e: any) {
    errorMsg.value = e?.message || '修订执行启动失败'
  } finally {
    executing.value = false
  }
}

function onGraphDone(g: WorkflowGraph) {
  if (g.kind === 'annotations_review') {
    statusMsg.value = `AI 复审完成：已挂载 ${g.summary?.mountedCount ?? 0} 条最新批注。`
    void refresh()
  } else if (g.kind === 'revise_local' || g.kind === 'revise_chapter') {
    if (g.summary?.resolution === 'applied') {
      statusMsg.value = '本次修订已落实到工作稿。'
    } else if (g.summary?.resolution === 'discarded') {
      statusMsg.value = ''
    } else if (typeof g.summary?.text === 'string' && g.summary.text.trim()) {
      statusMsg.value = `修订候选稿已就绪（${g.kind === 'revise_local' ? '局部精准改写' : '整章统筹修订'}），请对照高亮差异确认应用。`
      emit('revisionReady', g)
      if (isMobile.value) emit('close')
    }
  }
}

function onGraphFailed(g: WorkflowGraph) {
  errorMsg.value = g.summary?.error || '任务执行失败'
}
</script>

<template>
  <Teleport to="body" :disabled="!isMobile">
    <div
      :class="isMobile ? 'v2-ar-modal-backdrop' : 'v2-ar-rail-host'"
      :data-paper-theme="paperTheme || 'paper'"
      :role="isMobile ? 'dialog' : undefined"
      :aria-modal="isMobile ? 'true' : undefined"
      :aria-label="isMobile ? '批注卡片审阅弹窗' : undefined"
      @click.self="isMobile && emit('close')"
    >
      <aside
        class="v2-annotation-rail"
        :class="{ 'is-mobile-modal': isMobile }"
        aria-label="统一批注轨道"
      >
        <header class="v2-ar-head">
          <div class="v2-ar-title-row">
            <div class="v2-ar-title-group">
              <strong>{{ isMobile ? '批注审阅' : '批注轨道' }}</strong>
              <span v-if="isMobile && visibleAnnotations.length" class="v2-ar-mobile-counter">
                {{ activeCardIndex + 1 }}/{{ visibleAnnotations.length }}
              </span>
            </div>
            <div class="v2-ar-head-btns">
              <button
                v-if="!readonly"
                type="button"
                class="v2-mini-btn v2-nowrap-btn"
                @click="showNewForm = !showNewForm"
              >
                <UiIcon name="plus" />{{ isMobile ? '新建' : '新建批注' }}
              </button>
              <button
                v-if="!readonly"
                type="button"
                class="v2-mini-btn v2-nowrap-btn"
                :disabled="!draftText.trim() || reviewing"
                title="召回连续性 + 文学 AI 复审并刷新批注"
                @click="emit('requestReview')"
              >
                <UiIcon name="review" />AI 复审
              </button>
              <button
                v-if="isMobile"
                type="button"
                class="v2-icon-btn v2-ar-close-btn"
                aria-label="关闭批注弹窗"
                @click="emit('close')"
              >
                <UiIcon name="x" />
              </button>
            </div>
          </div>

          <div class="v2-ar-filters" role="tablist" aria-label="批注来源过滤">
            <button
              type="button"
              role="tab"
              :aria-selected="filter === 'all'"
              :class="{ active: filter === 'all' }"
              @click="setFilter('all')"
            >
              全部 ({{ counts.all }})
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="filter === 'continuity'"
              :class="{ active: filter === 'continuity' }"
              @click="setFilter('continuity')"
            >
              🟠 连贯 ({{ counts.continuity }})
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="filter === 'editor'"
              :class="{ active: filter === 'editor' }"
              @click="setFilter('editor')"
            >
              🟣 文学 ({{ counts.editor }})
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="filter === 'author'"
              :class="{ active: filter === 'author' }"
              @click="setFilter('author')"
            >
              🔵 我的 ({{ counts.author }})
            </button>
          </div>

          <!-- One-click Accept All / Unaccept All bar (Desktop & Mobile) -->
          <div
            v-if="(selectableAiAnnotations.length > 0 && !readonly) || (isMobile && visibleAnnotations.length > 1)"
            class="v2-ar-batch-bar"
          >
            <button
              v-if="!readonly && selectableAiAnnotations.length > 0"
              type="button"
              class="v2-mini-btn v2-nowrap-btn v2-ar-batch-btn"
              :class="{ primary: !allAiAccepted, 'is-all-accepted': allAiAccepted }"
              :aria-pressed="allAiAccepted"
              @click="toggleAcceptAll"
            >
              <UiIcon name="check" />
              {{
                allAiAccepted
                  ? `取消全选采纳 (${selectableAiAnnotations.length})`
                  : `一键全选采纳 (${unacceptedAiCount})`
              }}
            </button>
            <span v-if="!readonly && selectableAiAnnotations.length > 0" class="v2-ar-batch-stat">
              已采纳 {{ acceptedAiCount }}/{{ selectableAiAnnotations.length }}
            </span>
            <span v-else-if="readonly" class="v2-ar-batch-stat">只读查看模式</span>
            <button
              v-if="isMobile && visibleAnnotations.length > 1"
              type="button"
              class="v2-mini-btn v2-nowrap-btn v2-ar-view-toggle"
              @click="mobileViewMode = mobileViewMode === 'card' ? 'list' : 'card'"
            >
              {{ mobileViewMode === 'card' ? '列表' : '卡片' }}
            </button>
          </div>
        </header>

        <div v-if="errorMsg" class="v2-banner v2-banner-err">{{ errorMsg }}</div>
        <div v-if="statusMsg" class="v2-banner v2-banner-ok">{{ statusMsg }}</div>

        <div v-if="pendingRevision" class="v2-ar-pending-rev">
          <div>
            <strong>
              {{
                pendingRevision.kind === 'draft_generate'
                  ? '初稿'
                  : pendingRevision.kind === 'revise_local'
                    ? '局部调整'
                    : pendingRevision.kind === 'length_adjust'
                      ? (pendingRevision.summary?.mode === 'condense' ? '一键精简' : '一键扩写')
                      : '整章调整'
              }}已完成，待验收
            </strong>
            <small class="v2-muted">
              字数 {{ Number(pendingRevision.summary?.beforeWords ?? 0).toLocaleString() }} →
              {{ Number(pendingRevision.summary?.afterWords ?? 0).toLocaleString() }} 字
            </small>
          </div>
          <button
            type="button"
            class="primary v2-mini-btn v2-nowrap-btn"
            @click="emit('openRevision', pendingRevision); isMobile && emit('close')"
          >
            <UiIcon name="eye" />对照应用
          </button>
        </div>

        <WorkflowTraceCard
          v-if="activeGraphId"
          :book-id="bookId"
          :graph-id="activeGraphId"
          :refresh-tick="wfRefreshTick"
          compact
          @done="onGraphDone"
          @failed="onGraphFailed"
          @open-revision="(g) => { emit('openRevision', g); isMobile && emit('close') }"
        />

        <!-- Quick manual annotation form -->
        <form v-if="showNewForm" class="v2-new-ann-form" @submit.prevent="addManualAnnotation">
          <input
            v-model="newQuote"
            type="text"
            placeholder="可选：摘录正文片段（也可直接在正文划词添加）"
          />
          <textarea
            v-model="newIssue"
            rows="2"
            placeholder="输入你的具体修改意见…"
            aria-label="批注修改意见"
          />
          <div class="v2-new-ann-btns">
            <button type="submit" class="primary v2-mini-btn v2-nowrap-btn">保存批注</button>
            <button type="button" class="v2-mini-btn v2-nowrap-btn" @click="showNewForm = false">取消</button>
          </div>
        </form>

        <!-- Mobile Card-Deck View -->
        <div
          v-if="isMobile && mobileViewMode === 'card'"
          class="v2-ar-mobile-stage"
          @touchstart.passive="onCardTouchStart"
          @touchend="onCardTouchEnd"
        >
          <p v-if="loading" class="v2-empty">正在加载批注…</p>
          <p v-else-if="!currentCard" class="v2-empty">
            当前无待处理批注。可在正文划词「添加批注」，或点击上方「AI 复审」获取连贯性与文学意见。
          </p>

          <template v-else>
            <div class="v2-ar-carousel-nav">
              <button
                type="button"
                class="v2-mini-btn v2-nowrap-btn v2-ar-nav-btn"
                :disabled="activeCardIndex <= 0"
                aria-label="上一条批注"
                @click="prevCard"
              >
                <UiIcon name="chevron-left" />上一条
              </button>
              <span class="v2-ar-carousel-pos">
                第 <strong>{{ activeCardIndex + 1 }}</strong> / {{ visibleAnnotations.length }} 条
              </span>
              <button
                type="button"
                class="v2-mini-btn v2-nowrap-btn v2-ar-nav-btn"
                :disabled="activeCardIndex >= visibleAnnotations.length - 1"
                aria-label="下一条批注"
                @click="nextCard"
              >
                下一条<UiIcon name="chevron-right" />
              </button>
            </div>

            <div class="v2-ar-card-scroll">
              <article
                :key="currentCard.id"
                :data-ann-id="currentCard.id"
                class="v2-ann-card v2-ann-card-mobile"
                :class="[
                  sourceMeta(currentCard.source).cls,
                  'ann-st-' + currentCard.status,
                  { 'is-syncing': pendingIds[currentCard.id] },
                ]"
              >
                <div class="v2-ann-top">
                  <span class="v2-ann-badge" :class="sourceMeta(currentCard.source).cls">
                    {{ sourceMeta(currentCard.source).label }}
                  </span>
                  <span v-if="currentCard.severity === 'critical'" class="v2-sev-crit">硬伤</span>
                  <span v-else-if="currentCard.severity === 'major'" class="v2-sev-maj">重要</span>
                  <span v-if="currentCard.stale" class="v2-stale-tag" title="正文已改动，原引文未找到">原文已改</span>
                  <span v-if="currentCard.status === 'accepted'" class="v2-st-pill">✓ 已采纳</span>
                  <span v-else-if="currentCard.status === 'resolved'" class="v2-st-pill done">已解决</span>
                  <span v-else-if="currentCard.status === 'dismissed'" class="v2-st-pill muted">已忽略</span>
                  <div v-if="!readonly && confirmingDeleteId === currentCard.id" class="v2-ann-del-confirm" @click.stop>
                    <button
                      type="button"
                      class="v2-mini-btn v2-ann-del-yes v2-nowrap-btn"
                      @click.stop="removeAnnotation(currentCard)"
                    >
                      确认删除
                    </button>
                    <button
                      type="button"
                      class="v2-mini-btn v2-nowrap-btn"
                      @click.stop="confirmingDeleteId = ''"
                    >
                      取消
                    </button>
                  </div>
                  <button
                    v-else-if="!readonly"
                    type="button"
                    class="v2-icon-btn v2-ann-del"
                    title="删除批注"
                    aria-label="删除批注"
                    @click.stop="requestDelete(currentCard)"
                  >
                    <UiIcon name="trash" />
                  </button>
                </div>

                <button
                  v-if="currentCard.quote && editingAuthorId !== currentCard.id"
                  type="button"
                  class="v2-ann-quote v2-ann-quote-mobile"
                  title="点击定位到正文原句"
                  @click.stop="locateQuote(currentCard)"
                >
                  <span class="v2-ann-quote-text">「{{ currentCard.quote }}」</span>
                  <span class="v2-ann-quote-jump">定位正文 ›</span>
                </button>

                <!-- Inline edit author annotation form (Mobile) -->
                <form
                  v-if="editingAuthorId === currentCard.id"
                  class="v2-ann-inline-form"
                  @click.stop
                  @submit.prevent="saveAuthorEdit(currentCard)"
                >
                  <input
                    v-model="editAuthorQuote"
                    type="text"
                    placeholder="可选：正文摘录片段（留空为整章级批注）"
                    aria-label="编辑正文摘录"
                  />
                  <textarea
                    v-model="editAuthorIssue"
                    rows="3"
                    required
                    placeholder="输入你的修改意见…"
                    aria-label="编辑批注修改意见"
                    @keydown.ctrl.enter.prevent="saveAuthorEdit(currentCard)"
                    @keydown.meta.enter.prevent="saveAuthorEdit(currentCard)"
                  />
                  <div class="v2-ann-inline-actions">
                    <button
                      type="submit"
                      class="primary v2-mini-btn v2-nowrap-btn"
                      :disabled="savingAuthorEdit || !editAuthorIssue.trim()"
                    >
                      保存修改
                    </button>
                    <button
                      type="button"
                      class="v2-mini-btn v2-nowrap-btn"
                      @click.stop="cancelAuthorEdit"
                    >
                      取消
                    </button>
                  </div>
                </form>

                <template v-else>
                  <div class="v2-ann-issue">{{ currentCard.issue }}</div>
                  <div v-if="currentCard.evidence" class="v2-ann-evidence">
                    <strong>依据：</strong>{{ currentCard.evidence }}
                  </div>
                  <div v-if="currentCard.suggestion" class="v2-ann-suggestion">
                    <strong>建议：</strong>{{ currentCard.suggestion }}
                  </div>
                  <div v-if="currentCard.authorNote" class="v2-ann-author-note">
                    作者追注：{{ currentCard.authorNote }}
                  </div>
                </template>

                <!-- Inline append authorNote form -->
                <form
                  v-if="editingNoteId === currentCard.id"
                  class="v2-ann-inline-form"
                  @submit.prevent="setStatus(currentCard, 'accepted', noteDraft)"
                >
                  <input
                    v-model="noteDraft"
                    type="text"
                    placeholder="追加具体改法指示（如：按此方向改，但保留他摸刀的动作）"
                  />
                  <div class="v2-ann-inline-actions">
                    <button type="submit" class="primary v2-mini-btn v2-nowrap-btn">采纳并保存</button>
                    <button type="button" class="v2-mini-btn v2-nowrap-btn" @click.stop="editingNoteId = ''">取消</button>
                  </div>
                </form>

                <!-- Inline dismiss reason form -->
                <form
                  v-else-if="dismissingId === currentCard.id"
                  class="v2-ann-inline-form"
                  @submit.prevent="setStatus(currentCard, 'dismissed', dismissReason)"
                >
                  <input
                    v-model="dismissReason"
                    type="text"
                    placeholder="可选：说明忽略理由（记入本章决议，防复审重复误报）"
                  />
                  <div class="v2-ann-inline-actions">
                    <button type="submit" class="v2-mini-btn v2-nowrap-btn">确认忽略</button>
                    <button type="button" class="v2-mini-btn v2-nowrap-btn" @click.stop="dismissingId = ''">取消</button>
                  </div>
                </form>

                <!-- Mobile spacious touch action buttons -->
                <div
                  v-else-if="!readonly && editingAuthorId !== currentCard.id && currentCard.status !== 'resolved'"
                  class="v2-ann-actions v2-ann-actions-mobile"
                >
                  <template v-if="currentCard.source !== 'author'">
                    <button
                      type="button"
                      class="v2-ann-accept-btn v2-nowrap-btn"
                      :class="{ primary: currentCard.status === 'accepted', 'is-accepted': currentCard.status === 'accepted' }"
                      :aria-pressed="currentCard.status === 'accepted'"
                      @click.stop="setStatus(currentCard, currentCard.status === 'accepted' ? 'open' : 'accepted')"
                    >
                      <UiIcon name="check" />{{ currentCard.status === 'accepted' ? '已采纳' : '采纳' }}
                    </button>
                    <button
                      type="button"
                      class="v2-ann-note-btn v2-nowrap-btn"
                      @click.stop="openAppendNote(currentCard)"
                    >
                      采纳并追注
                    </button>
                    <button
                      type="button"
                      class="v2-ann-dismiss-btn v2-nowrap-btn"
                      @click.stop="openDismiss(currentCard)"
                    >
                      忽略
                    </button>
                  </template>
                  <template v-else>
                    <button
                      type="button"
                      class="v2-mini-btn v2-nowrap-btn v2-ann-edit-btn"
                      @click.stop="openAuthorEdit(currentCard)"
                    >
                      <UiIcon name="edit" />编辑批注
                    </button>
                    <span class="v2-muted">已纳入待修改队列（最高优先）</span>
                  </template>
                </div>
              </article>
            </div>

            <div class="v2-ar-swipe-hint">
              <span>左右滑动或点上方按钮切换</span>
              <label v-if="hiddenCount > 0 || showResolved" class="v2-show-resolved-inline">
                <input v-model="showResolved" type="checkbox" />
                <span>含已处理 ({{ hiddenCount }})</span>
              </label>
            </div>
          </template>
        </div>

        <!-- Desktop Rail List OR Mobile Quick List Mode -->
        <div v-else ref="railListEl" class="v2-ar-list">
          <p v-if="loading" class="v2-empty">正在加载批注…</p>
          <p v-else-if="!visibleAnnotations.length" class="v2-empty">
            当前无待处理批注。可在左侧正文划词「添加批注」，或点击「AI 复审」获取连贯性与文学意见。
          </p>

          <article
            v-for="(ann, idx) in visibleAnnotations"
            :key="ann.id"
            :data-ann-id="ann.id"
            class="v2-ann-card"
            :class="[
              sourceMeta(ann.source).cls,
              'ann-st-' + ann.status,
              { 'is-active': activeAnnotationId === ann.id, 'is-syncing': pendingIds[ann.id] },
            ]"
            @click="onCardClick(ann, idx, $event)"
          >
            <div class="v2-ann-top">
              <span class="v2-ann-badge" :class="sourceMeta(ann.source).cls">
                {{ sourceMeta(ann.source).label }}
              </span>
              <span v-if="ann.severity === 'critical'" class="v2-sev-crit">硬伤</span>
              <span v-else-if="ann.severity === 'major'" class="v2-sev-maj">重要</span>
              <span v-if="ann.stale" class="v2-stale-tag" title="正文已改动，原引文未找到">原文已改</span>
              <span v-if="ann.status === 'accepted'" class="v2-st-pill">✓ 已采纳</span>
              <span v-else-if="ann.status === 'resolved'" class="v2-st-pill done">已解决</span>
              <span v-else-if="ann.status === 'dismissed'" class="v2-st-pill muted">已忽略</span>
              <div v-if="!readonly && confirmingDeleteId === ann.id" class="v2-ann-del-confirm" @click.stop>
                <button
                  type="button"
                  class="v2-mini-btn v2-ann-del-yes v2-nowrap-btn"
                  @click.stop="removeAnnotation(ann)"
                >
                  确认删除
                </button>
                <button
                  type="button"
                  class="v2-mini-btn v2-nowrap-btn"
                  @click.stop="confirmingDeleteId = ''"
                >
                  取消
                </button>
              </div>
              <button
                v-else-if="!readonly"
                type="button"
                class="v2-icon-btn v2-ann-del"
                title="删除批注"
                aria-label="删除批注"
                @click.stop="requestDelete(ann)"
              >
                <UiIcon name="trash" />
              </button>
            </div>

            <button
              v-if="ann.quote && editingAuthorId !== ann.id"
              type="button"
              class="v2-ann-quote"
              title="点击定位到正文原句"
              @click.stop="locateQuote(ann)"
            >
              「{{ ann.quote }}」
            </button>

            <!-- Inline edit author annotation form (Desktop / List) -->
            <form
              v-if="editingAuthorId === ann.id"
              class="v2-ann-inline-form"
              @click.stop
              @submit.prevent="saveAuthorEdit(ann)"
            >
              <input
                v-model="editAuthorQuote"
                type="text"
                placeholder="可选：正文摘录片段（留空为整章级批注）"
                aria-label="编辑正文摘录"
              />
              <textarea
                v-model="editAuthorIssue"
                rows="3"
                required
                placeholder="输入你的修改意见…"
                aria-label="编辑批注修改意见"
                @keydown.ctrl.enter.prevent="saveAuthorEdit(ann)"
                @keydown.meta.enter.prevent="saveAuthorEdit(ann)"
              />
              <div class="v2-ann-inline-actions">
                <button
                  type="submit"
                  class="primary v2-mini-btn v2-nowrap-btn"
                  :disabled="savingAuthorEdit || !editAuthorIssue.trim()"
                >
                  保存修改
                </button>
                <button
                  type="button"
                  class="v2-mini-btn v2-nowrap-btn"
                  @click.stop="cancelAuthorEdit"
                >
                  取消
                </button>
              </div>
            </form>

            <template v-else>
              <div class="v2-ann-issue">{{ ann.issue }}</div>
              <div v-if="ann.evidence" class="v2-ann-evidence">依据：{{ ann.evidence }}</div>
              <div v-if="ann.suggestion" class="v2-ann-suggestion">建议：{{ ann.suggestion }}</div>
              <div v-if="ann.authorNote" class="v2-ann-author-note">作者追注：{{ ann.authorNote }}</div>
            </template>

            <!-- Inline append authorNote form -->
            <form
              v-if="editingNoteId === ann.id"
              class="v2-ann-inline-form"
              @click.stop
              @submit.prevent="setStatus(ann, 'accepted', noteDraft)"
            >
              <input
                v-model="noteDraft"
                type="text"
                placeholder="追加具体改法指示（如：按此方向改，但保留他摸刀的动作）"
              />
              <div class="v2-ann-inline-actions">
                <button type="submit" class="primary v2-mini-btn v2-nowrap-btn">采纳并保存追注</button>
                <button type="button" class="v2-mini-btn v2-nowrap-btn" @click.stop="editingNoteId = ''">取消</button>
              </div>
            </form>

            <!-- Inline dismiss reason form -->
            <form
              v-else-if="dismissingId === ann.id"
              class="v2-ann-inline-form"
              @click.stop
              @submit.prevent="setStatus(ann, 'dismissed', dismissReason)"
            >
              <input
                v-model="dismissReason"
                type="text"
                placeholder="可选：说明忽略理由（记入本章决议，防复审重复误报）"
              />
              <div class="v2-ann-inline-actions">
                <button type="submit" class="v2-mini-btn v2-nowrap-btn">确认忽略</button>
                <button type="button" class="v2-mini-btn v2-nowrap-btn" @click.stop="dismissingId = ''">取消</button>
              </div>
            </form>

            <!-- Lightweight action buttons -->
            <div
              v-else-if="!readonly && editingAuthorId !== ann.id && ann.status !== 'resolved'"
              class="v2-ann-actions"
            >
              <template v-if="ann.source !== 'author'">
                <button
                  type="button"
                  class="v2-mini-btn v2-ann-accept-btn v2-nowrap-btn"
                  :class="{ primary: ann.status === 'accepted', 'is-accepted': ann.status === 'accepted' }"
                  :aria-pressed="ann.status === 'accepted'"
                  @click.stop="setStatus(ann, ann.status === 'accepted' ? 'open' : 'accepted')"
                >
                  {{ ann.status === 'accepted' ? '✓ 已采纳' : '采纳' }}
                </button>
                <button
                  type="button"
                  class="v2-mini-btn v2-ann-note-btn v2-nowrap-btn"
                  @click.stop="openAppendNote(ann)"
                >
                  采纳并追注
                </button>
                <button
                  type="button"
                  class="v2-mini-btn v2-ann-dismiss-btn v2-nowrap-btn"
                  @click.stop="openDismiss(ann)"
                >
                  忽略
                </button>
              </template>
              <template v-else>
                <button
                  type="button"
                  class="v2-mini-btn v2-nowrap-btn v2-ann-edit-btn"
                  @click.stop="openAuthorEdit(ann)"
                >
                  <UiIcon name="edit" />编辑
                </button>
                <span class="v2-muted">已纳入待修改队列（最高优先）</span>
              </template>
            </div>
          </article>

          <label v-if="hiddenCount > 0 || showResolved" class="v2-show-resolved">
            <input v-model="showResolved" type="checkbox" />
            <span>显示已解决 / 已忽略的历史批注（{{ hiddenCount }}）</span>
          </label>
        </div>

        <!-- Bottom Sticky Confirmed Revision Bar -->
        <footer v-if="!readonly" class="v2-ar-footer" aria-label="确认式修订操作条">
          <div v-if="planResult" class="v2-plan-preview">
            <div class="v2-plan-head">
              <strong>主编预判建议：{{ planResult.recommendedMode === 'local' ? '局部并行调整' : '整章统筹调整' }}</strong>
              <button type="button" class="v2-icon-btn" @click="planResult = null"><UiIcon name="x" /></button>
            </div>
            <p>{{ planResult.reason }}</p>
            <div v-if="planResult.blocks.length" class="v2-plan-blocks">
              <span v-for="blk in planResult.blocks" :key="blk.blockId" class="v2-plan-chip">
                {{ blk.blockId }}（{{ blk.annotationCount }} 条）
              </span>
            </div>
            <button
              type="button"
              class="primary v2-mini-btn v2-nowrap-btn"
              :disabled="executing"
              @click="executeRevision(planResult.recommendedMode)"
            >
              <UiIcon name="spark" />确认按建议执行
            </button>
          </div>

          <StyleRefBar
            placement="revision"
            :book-id="bookId"
            :chapter-id="chapterId"
            :inherited-refs="inheritedStyleReferences || []"
            :mode="revStyleMode"
            :custom-refs="revStyleRefs"
            :readonly="readonly || executing"
            :paper-theme="paperTheme"
            @update="onRevStyleRefUpdate"
          />

          <input
            v-model="extraInstruction"
            type="text"
            class="v2-ar-extra-input"
            placeholder="可选：整章补充修订说明…"
          />

          <div class="v2-ar-confirm-row">
            <span class="v2-ar-queue-count">
              已选 <strong>{{ queuedAnnotations.length }}</strong> 条{{ isMobile ? '' : '意见' }}
            </span>
            <div class="v2-ar-confirm-btns">
              <button
                type="button"
                class="v2-mini-btn v2-nowrap-btn"
                :disabled="planning || (!queuedAnnotations.length && !extraInstruction.trim())"
                @click="requestPlan"
              >
                {{ planning ? '预判中…' : '主编预判' }}
              </button>
              <button
                type="button"
                class="primary v2-mini-btn v2-nowrap-btn"
                :disabled="executing || !queuedAnnotations.length"
                title="未批注段落一字不动，互不重叠选区并行改写"
                @click="executeRevision('local')"
              >
                {{ isMobile ? '局部调整' : '确认局部调整' }}
              </button>
              <button
                type="button"
                class="v2-mini-btn v2-nowrap-btn"
                :disabled="executing || (!queuedAnnotations.length && !extraInstruction.trim())"
                title="统筹重写整章并保留未质疑有效情节"
                @click="executeRevision('chapter')"
              >
                {{ isMobile ? '整章调整' : '确认整章调整' }}
              </button>
            </div>
          </div>
        </footer>
      </aside>
    </div>
  </Teleport>
</template>

<style>
/* Annotation Rail */
.v2-annotation-rail {
  display: flex;
  flex-direction: column;
  background: var(--paper);
  min-height: 0;
  overflow: hidden;
}
.v2-ar-head {
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
  background: var(--sheet);
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 8px;
}
.v2-ar-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.v2-ar-title-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.v2-ar-mobile-counter {
  font-size: 11.5px;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--field);
  color: var(--accent);
  white-space: nowrap;
}
.v2-ar-head-btns {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.v2-ar-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.v2-ar-filters button {
  padding: 2px 7px;
  font-size: 0.76rem;
  border-radius: 999px;
  white-space: nowrap;
  flex: none;
}
.v2-ar-filters button.active {
  background: var(--primary-bg);
  color: var(--primary-ink);
  border-color: var(--primary-border);
}
.v2-ar-batch-bar {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  padding-top: 4px;
  border-top: 1px dashed var(--line);
}
.v2-ar-batch-btn {
  gap: 4px;
  font-weight: 550;
}
.v2-ar-batch-btn .ui-icon {
  width: 13px;
  height: 13px;
}
.v2-ar-batch-btn.is-all-accepted {
  background: var(--ok-bg);
  border-color: var(--ok-border);
  color: var(--ok-ink);
}
.v2-ar-batch-stat {
  font-size: 11.5px;
  color: var(--muted);
  white-space: nowrap;
}
.v2-ar-view-toggle {
  margin-left: auto;
}
.v2-ar-list {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.v2-new-ann-form {
  padding: 10px;
  border-bottom: 1px solid var(--line);
  background: var(--sheet);
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
}
.v2-new-ann-form input,
.v2-new-ann-form textarea {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid var(--line-input);
  border-radius: 6px;
  background: var(--paper);
  font-size: 0.84rem;
}
.v2-new-ann-btns {
  display: flex;
  gap: 6px;
}
.v2-ann-card {
  background: var(--sheet);
  border: 1px solid var(--line);
  border-left: 3px solid var(--accent);
  border-radius: 8px;
  padding: 9px 10px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  max-width: 100%;
  gap: 5px;
  font-size: 0.84rem;
  transition: background-color 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}
.v2-ann-card > * {
  min-width: 0;
  max-width: 100%;
}
.v2-ann-card.is-syncing {
  box-shadow: 0 0 0 1px var(--info-ring);
}
.v2-ann-accept-btn {
  transition: transform 0.08s ease, background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.v2-ann-accept-btn:active {
  transform: scale(0.96);
}
.v2-ann-accept-btn.is-accepted {
  background: var(--ok-solid);
  border-color: var(--ok-solid);
  color: #fff;
}
.v2-ann-accept-btn.is-accepted:hover {
  background: var(--ok-solid-hover);
}
.v2-ann-card.src-continuity {
  border-left-color: var(--warn-dot);
}
.v2-ann-card.src-editor {
  border-left-color: var(--purple-accent);
}
.v2-ann-card.src-author {
  border-left-color: var(--blue-accent);
}
.v2-ann-card.src-storyboard {
  border-left-color: var(--ok-dot);
}
.v2-ann-card.ann-st-accepted {
  background: var(--ok-soft-bg);
}
.v2-ann-card.ann-st-resolved,
.v2-ann-card.ann-st-dismissed {
  opacity: 0.65;
}
.v2-ann-top {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.v2-ann-del {
  margin-left: auto;
  color: var(--muted);
}
.v2-ann-del:hover {
  color: var(--err-ink);
  border-color: var(--err-border);
  background: var(--err-soft-bg);
}
.v2-ann-del-confirm {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.v2-ann-del-yes {
  background: var(--err-bg) !important;
  border-color: var(--err-border) !important;
  color: var(--err-ink) !important;
  font-weight: 600;
}
.v2-ann-del-yes:hover {
  background: var(--err-bg-hover) !important;
}
.v2-ann-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
}
.v2-ann-badge.src-continuity {
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.v2-ann-badge.src-editor {
  background: var(--purple-bg);
  color: var(--purple-ink);
}
.v2-ann-badge.src-author {
  background: var(--blue-bg);
  color: var(--blue-ink);
}
.v2-ann-badge.src-storyboard {
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.v2-sev-crit {
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--err-bg);
  color: var(--err-ink);
  font-weight: 600;
}
.v2-sev-maj {
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.v2-stale-tag {
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--neutral-pill-bg);
  color: var(--neutral-pill-ink);
}
.v2-st-pill {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--ok-bg);
  color: var(--ok-ink);
  font-weight: 600;
}
.v2-st-pill.done {
  background: var(--neutral-pill-bg);
  color: var(--ink-soft);
}
.v2-st-pill.muted {
  background: var(--neutral-pill-bg);
  color: var(--neutral-pill-ink);
}
.v2-ann-quote {
  border: 0;
  background: var(--paper);
  padding: 4px 7px;
  border-radius: 5px;
  text-align: left;
  font-size: 0.8rem;
  color: var(--ink-soft);
  display: block;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.v2-ann-quote:hover {
  background: var(--hover-bg);
}
.v2-ann-issue {
  font-weight: 500;
  color: var(--ink);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.v2-ann-evidence,
.v2-ann-suggestion {
  font-size: 0.79rem;
  color: var(--muted);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.v2-ann-author-note {
  font-size: 0.8rem;
  color: var(--blue-ink);
  background: var(--blue-soft-bg);
  padding: 4px 7px;
  border-radius: 5px;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.v2-ann-actions {
  display: flex;
  align-items: stretch;
  gap: 5px;
  flex-wrap: nowrap;
  max-width: 360px;
  margin-top: 2px;
}
.v2-ann-actions button {
  min-width: 0;
  justify-content: center;
  padding-left: 6px;
  padding-right: 6px;
}
.v2-ann-actions .v2-ann-accept-btn {
  flex: 1.05 1 0;
}
.v2-ann-actions .v2-ann-note-btn {
  flex: 1.35 1 0;
}
.v2-ann-actions .v2-ann-dismiss-btn {
  flex: 0.7 1 0;
}
.v2-ann-actions .v2-ann-edit-btn {
  flex: 0 0 auto;
  padding-left: 9px;
  padding-right: 9px;
}
.v2-ann-inline-form {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: 6px;
}
.v2-ann-inline-form input,
.v2-ann-inline-form textarea {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: 6px 9px;
  border: 1px solid var(--line-input);
  border-radius: 6px;
  font-size: 0.82rem;
  font-family: inherit;
  background: var(--sheet);
  color: var(--ink);
}
.v2-ann-inline-form textarea {
  resize: vertical;
  line-height: 1.5;
}
.v2-ann-inline-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  width: 100%;
}
.v2-show-resolved {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 0.8rem;
  color: var(--muted);
  margin: 4px 0 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--field);
  cursor: pointer;
  user-select: none;
  align-self: flex-start;
  line-height: 1.35;
}
.v2-show-resolved:hover {
  background: var(--hover-bg);
  color: var(--ink);
}
.v2-chief-quick-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.v2-chief-quick-chip {
  padding: 3px 9px;
  font-size: 0.78rem;
  border-radius: 999px;
  background: var(--sheet);
  border: 1px solid var(--line-input);
  color: var(--ink);
}
.v2-chief-quick-chip:hover {
  background: var(--info-bg);
  border-color: var(--info-border);
  color: var(--info-ink);
}
.assistant-body.v2-chief-body {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 12px 14px;
}
.v2-candidate-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.v2-candidate-actions button {
  white-space: nowrap;
  flex-shrink: 0;
}
.v2-ar-footer {
  padding: 10px;
  border-top: 1px solid var(--line);
  background: var(--sheet);
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 7px;
}
.v2-plan-preview {
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--info-soft-bg);
  border: 1px solid var(--info-border);
  font-size: 0.8rem;
  display: grid;
  gap: 5px;
}
.v2-plan-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.v2-plan-preview p {
  margin: 0;
}
.v2-plan-blocks {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.v2-plan-chip {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--sheet);
  border: 1px solid var(--info-border);
  font-size: 11px;
}
.v2-ar-extra-input {
  width: 100%;
  padding: 5px 8px;
  border: 1px solid var(--line-input);
  border-radius: 6px;
  font-size: 0.8rem;
  background: var(--paper);
}
.v2-ar-confirm-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.v2-ar-queue-count {
  font-size: 0.8rem;
}
.v2-ar-confirm-btns {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
}
</style>
