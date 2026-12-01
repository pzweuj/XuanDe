<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import {
  api,
  type AnnotationItem,
  type RevisionPlanResult,
  type WorkflowGraph,
} from './client'
import DiffView from './DiffView.vue'
import UiIcon from './UiIcon.vue'
import WorkflowTraceCard from './WorkflowTraceCard.vue'

const props = defineProps<{
  bookId: string
  chapterId: string
  draftText: string
  draftBase: string
  draftVersion: string
  activeAnnotationId?: string
}>()

const emit = defineEmits<{
  locate: [quote: string, startOffset: number, endOffset: number, annotationId: string]
  applied: [draft: { text: string; base: string; version: string }]
  countChanged: [openCount: number]
  annotationsChanged: [items: AnnotationItem[]]
  filterChanged: [filter: 'all' | 'clean' | 'continuity' | 'editor' | 'author']
  activeChanged: [id: string]
  graphDispatched: [graphId: string]
}>()

type FilterMode = 'all' | 'clean' | 'continuity' | 'editor' | 'author'

const annotations = ref<AnnotationItem[]>([])
const loading = ref(false)
const filter = ref<FilterMode>('all')
const showResolved = ref(false)
const errorMsg = ref('')
const statusMsg = ref('')
const railListEl = ref<HTMLDivElement>()

// Inline append-note / dismiss-reason state
const editingNoteId = ref('')
const noteDraft = ref('')
const dismissingId = ref('')
const dismissReason = ref('')

// Quick chapter-level author annotation composer
const showNewForm = ref(false)
const newIssue = ref('')
const newQuote = ref('')

// Active review or revision graph
const activeGraphId = ref('')
const planResult = ref<RevisionPlanResult | null>(null)
const planning = ref(false)
const executing = ref(false)
const applying = ref(false)
const extraInstruction = ref('')

// Candidate revision result ready for Diff confirmation
const candidate = ref<{
  mode: string
  baseText: string
  text: string
  appliedAnnotationIds: string[]
  beforeWords: number
  afterWords: number
} | null>(null)

function emitAnnotationsSnapshot() {
  const activeCount = annotations.value.filter(
    (a) => a.status === 'open' || a.status === 'accepted',
  ).length
  emit('countChanged', activeCount)
  emit('annotationsChanged', annotations.value)
}

async function refresh() {
  if (!props.bookId || !props.chapterId) return
  loading.value = true
  try {
    annotations.value = await api<AnnotationItem[]>(
      `/books/${props.bookId}/chapters/${props.chapterId}/annotations`,
    )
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

watch(
  () => props.activeAnnotationId,
  async (id) => {
    if (!id) return
    await nextTick()
    const el = railListEl.value?.querySelector(`[data-ann-id="${CSS.escape(id)}"]`) as HTMLElement | null
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  },
)

watch(
  () => [props.bookId, props.chapterId],
  () => {
    candidate.value = null
    planResult.value = null
    activeGraphId.value = ''
    void refresh()
  },
  { immediate: true },
)

function setFilter(next: FilterMode) {
  filter.value = next
}

// Expose refresh / review / filter so parent topbar and editor can stay in sync
defineExpose({ refresh, triggerAiReview, setFilter })

const visibleAnnotations = computed(() => {
  if (filter.value === 'clean') return []
  return annotations.value.filter((a) => {
    if (!showResolved.value && (a.status === 'resolved' || a.status === 'dismissed')) return false
    if (filter.value === 'continuity') return a.source === 'continuity'
    if (filter.value === 'editor') return a.source === 'editor' || a.source === 'storyboard'
    if (filter.value === 'author') return a.source === 'author'
    return true
  })
})

const queuedAnnotations = computed(() =>
  annotations.value.filter(
    (a) =>
      (a.source === 'author' && (a.status === 'open' || a.status === 'accepted')) ||
      (a.source !== 'author' && a.status === 'accepted'),
  ),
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

async function setStatus(ann: AnnotationItem, status: AnnotationItem['status'], authorNote?: string) {
  errorMsg.value = ''
  try {
    const updated = await api<AnnotationItem>(
      `/books/${props.bookId}/chapters/${props.chapterId}/annotations/${ann.id}`,
      'PATCH',
      {
        status,
        ...(authorNote !== undefined ? { authorNote } : {}),
      },
    )
    const idx = annotations.value.findIndex((x) => x.id === ann.id)
    if (idx >= 0) annotations.value[idx] = updated
    editingNoteId.value = ''
    dismissingId.value = ''
    planResult.value = null
    emitAnnotationsSnapshot()
  } catch (e: any) {
    errorMsg.value = e?.message || '更新批注状态失败'
  }
}

function openAppendNote(ann: AnnotationItem) {
  editingNoteId.value = ann.id
  noteDraft.value = ann.authorNote || ''
  dismissingId.value = ''
}

function openDismiss(ann: AnnotationItem) {
  dismissingId.value = ann.id
  dismissReason.value = ''
  editingNoteId.value = ''
}

async function removeAnnotation(ann: AnnotationItem) {
  errorMsg.value = ''
  try {
    await api(`/books/${props.bookId}/chapters/${props.chapterId}/annotations/${ann.id}`, 'DELETE')
    annotations.value = annotations.value.filter((x) => x.id !== ann.id)
    planResult.value = null
    emitAnnotationsSnapshot()
  } catch (e: any) {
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
    emitAnnotationsSnapshot()
    emit('activeChanged', created.id)
  } catch (e: any) {
    errorMsg.value = e?.message || '添加批注失败'
  }
}

async function triggerAiReview() {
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
  candidate.value = null
  try {
    const res = await api<{ graphId: string }>(
      `/books/${props.bookId}/chapters/${props.chapterId}/revise/execute`,
      'POST',
      {
        mode,
        annotationIds: queuedAnnotations.value.map((a) => a.id),
        instruction: extraInstruction.value.trim(),
      },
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
    candidate.value = {
      mode: String(g.summary?.mode || 'local'),
      baseText: String(g.summary?.baseText ?? props.draftText),
      text: String(g.summary?.text ?? ''),
      appliedAnnotationIds: Array.isArray(g.summary?.appliedAnnotationIds)
        ? g.summary.appliedAnnotationIds
        : [],
      beforeWords: Number(g.summary?.beforeWords ?? 0),
      afterWords: Number(g.summary?.afterWords ?? 0),
    }
    statusMsg.value = `修订候选稿已就绪（${candidate.value.mode === 'local' ? '局部精准改写' : '整章统筹修订'}），请对照高亮差异确认应用。`
  }
}

function onGraphFailed(g: WorkflowGraph) {
  errorMsg.value = g.summary?.error || '任务执行失败'
}

async function confirmApplyCandidate() {
  if (!candidate.value || applying.value) return
  applying.value = true
  errorMsg.value = ''
  try {
    const res = await api<{ draft: { text: string; base: string; version: string }; resolvedCount: number }>(
      `/books/${props.bookId}/chapters/${props.chapterId}/revise/apply`,
      'POST',
      {
        text: candidate.value.text,
        base: props.draftBase,
        version: props.draftVersion,
        appliedAnnotationIds: candidate.value.appliedAnnotationIds,
      },
    )
    candidate.value = null
    extraInstruction.value = ''
    statusMsg.value = `已应用修订并解决 ${res.resolvedCount} 条批注。`
    emit('applied', res.draft)
    await refresh()
  } catch (e: any) {
    errorMsg.value = e?.message || '应用修订失败'
  } finally {
    applying.value = false
  }
}
</script>

<template>
  <aside class="v2-annotation-rail" aria-label="统一批注轨道">
    <header class="v2-ar-head">
      <div class="v2-ar-title-row">
        <strong>批注轨道</strong>
        <div class="v2-ar-head-btns">
          <button type="button" class="v2-mini-btn" @click="showNewForm = !showNewForm">
            <UiIcon name="plus" />新建批注
          </button>
          <button
            type="button"
            class="v2-mini-btn"
            :disabled="!draftText.trim()"
            title="召回连续性 + 文学 AI 复审并刷新批注"
            @click="triggerAiReview"
          >
            <UiIcon name="review" />AI 复审
          </button>
        </div>
      </div>

      <div class="v2-ar-filters" role="tablist" aria-label="批注来源过滤">
        <button type="button" :class="{ active: filter === 'all' }" @click="filter = 'all'">
          全部 ({{ counts.all }})
        </button>
        <button type="button" :class="{ active: filter === 'clean' }" @click="filter = 'clean'">
          纯净阅读
        </button>
        <button type="button" :class="{ active: filter === 'continuity' }" @click="filter = 'continuity'">
          🟠 连贯 ({{ counts.continuity }})
        </button>
        <button type="button" :class="{ active: filter === 'editor' }" @click="filter = 'editor'">
          🟣 文学 ({{ counts.editor }})
        </button>
        <button type="button" :class="{ active: filter === 'author' }" @click="filter = 'author'">
          🔵 我的 ({{ counts.author }})
        </button>
      </div>
    </header>

    <div v-if="errorMsg" class="v2-banner v2-banner-err">{{ errorMsg }}</div>
    <div v-if="statusMsg" class="v2-banner v2-banner-ok">{{ statusMsg }}</div>

    <WorkflowTraceCard
      v-if="activeGraphId"
      :book-id="bookId"
      :graph-id="activeGraphId"
      compact
      @done="onGraphDone"
      @failed="onGraphFailed"
    />

    <!-- Wide Diff Confirmation Modal (Teleported to body for roomy inspection) -->
    <Teleport to="body">
      <div
        v-if="candidate"
        class="v2-diff-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="修订差异验收"
        @click.self="candidate = null"
      >
        <section class="v2-diff-modal">
          <header class="v2-diff-modal-head">
            <div>
              <h3>
                {{ candidate.mode === 'local' ? '局部并行修订 · 字词级 Diff 验收' : '整章统筹修订 · 字词级 Diff 验收' }}
              </h3>
              <p class="v2-muted">
                {{ candidate.mode === 'local' ? '仅改动批注所指选区，其余未批注段落一字未动' : '携带原始必达分镜与全部有效批注约束统筹修订' }}
                · 字数 {{ candidate.beforeWords.toLocaleString() }} → {{ candidate.afterWords.toLocaleString() }} 字
              </p>
            </div>
            <button type="button" class="v2-icon-btn" aria-label="关闭差异对照" @click="candidate = null">
              <UiIcon name="x" />
            </button>
          </header>
          <div class="v2-diff-modal-body">
            <DiffView
              :old-text="candidate.baseText"
              :new-text="candidate.text"
              old-label="修订前原稿"
              :new-label="candidate.mode === 'local' ? '局部修订稿' : '整章修订稿'"
              default-mode="inline"
            />
          </div>
          <footer class="v2-diff-modal-foot">
            <span class="v2-muted">应用后将自动把已处理批注标记为「已解决」，你可继续微调或点击「AI 复审」</span>
            <div class="v2-candidate-actions">
              <button type="button" @click="candidate = null">放弃</button>
              <button type="button" class="primary" :disabled="applying" @click="confirmApplyCandidate">
                <UiIcon name="check" />{{ applying ? '应用中…' : '确认应用修改' }}
              </button>
            </div>
          </footer>
        </section>
      </div>
    </Teleport>

    <!-- Quick manual annotation form -->
    <form v-if="showNewForm" class="v2-new-ann-form" @submit.prevent="addManualAnnotation">
      <input
        v-model="newQuote"
        type="text"
        placeholder="可选：摘录正文片段（也可直接在左侧划词添加）"
      />
      <textarea
        v-model="newIssue"
        rows="2"
        placeholder="输入你的具体修改意见…"
        aria-label="批注修改意见"
      />
      <div class="v2-new-ann-btns">
        <button type="submit" class="primary v2-mini-btn">保存批注</button>
        <button type="button" class="v2-mini-btn" @click="showNewForm = false">取消</button>
      </div>
    </form>

    <div ref="railListEl" class="v2-ar-list">
      <p v-if="filter === 'clean'" class="v2-empty">
        已开启纯净阅读模式，所有批注与正文高亮已临时隐藏。切换回「全部」可继续审阅。
      </p>
      <p v-else-if="loading" class="v2-empty">正在加载批注…</p>
      <p v-else-if="!visibleAnnotations.length" class="v2-empty">
        当前无待处理批注。可在左侧正文划词「添加批注」，或点击「AI 复审」获取连贯性与文学意见。
      </p>

      <article
        v-for="ann in visibleAnnotations"
        :key="ann.id"
        :data-ann-id="ann.id"
        class="v2-ann-card"
        :class="[
          sourceMeta(ann.source).cls,
          'ann-st-' + ann.status,
          { 'is-active': activeAnnotationId === ann.id },
        ]"
        @click="emit('activeChanged', ann.id)"
      >
        <div class="v2-ann-top">
          <span class="v2-ann-badge" :class="sourceMeta(ann.source).cls">
            {{ sourceMeta(ann.source).label }}
          </span>
          <span v-if="ann.severity === 'critical'" class="v2-sev-crit">硬伤</span>
          <span v-else-if="ann.severity === 'major'" class="v2-sev-maj">重要</span>
          <span v-if="ann.stale" class="v2-stale-tag" title="正文已改动，原引文未找到">原文已改</span>
          <span v-if="ann.status === 'accepted'" class="v2-st-pill">已采纳</span>
          <span v-else-if="ann.status === 'resolved'" class="v2-st-pill done">已解决</span>
          <span v-else-if="ann.status === 'dismissed'" class="v2-st-pill muted">已忽略</span>
          <button
            type="button"
            class="v2-icon-btn v2-ann-del"
            title="删除批注"
            @click="removeAnnotation(ann)"
          >
            <UiIcon name="x" />
          </button>
        </div>

        <button
          v-if="ann.quote"
          type="button"
          class="v2-ann-quote"
          title="点击定位到正文原句"
          @click.stop="emit('locate', ann.quote, ann.startOffset, ann.endOffset, ann.id)"
        >
          「{{ ann.quote }}」
        </button>

        <div class="v2-ann-issue">{{ ann.issue }}</div>
        <div v-if="ann.evidence" class="v2-ann-evidence">依据：{{ ann.evidence }}</div>
        <div v-if="ann.suggestion" class="v2-ann-suggestion">建议：{{ ann.suggestion }}</div>
        <div v-if="ann.authorNote" class="v2-ann-author-note">作者追注：{{ ann.authorNote }}</div>

        <!-- Inline append authorNote form -->
        <form
          v-if="editingNoteId === ann.id"
          class="v2-ann-inline-form"
          @submit.prevent="setStatus(ann, 'accepted', noteDraft)"
        >
          <input
            v-model="noteDraft"
            type="text"
            placeholder="追加具体改法指示（如：按此方向改，但保留他摸刀的动作）"
          />
          <button type="submit" class="primary v2-mini-btn">采纳并保存追注</button>
          <button type="button" class="v2-mini-btn" @click="editingNoteId = ''">取消</button>
        </form>

        <!-- Inline dismiss reason form -->
        <form
          v-else-if="dismissingId === ann.id"
          class="v2-ann-inline-form"
          @submit.prevent="setStatus(ann, 'dismissed', dismissReason)"
        >
          <input
            v-model="dismissReason"
            type="text"
            placeholder="可选：说明忽略理由（记入本章决议，防复审重复误报）"
          />
          <button type="submit" class="v2-mini-btn">确认忽略</button>
          <button type="button" class="v2-mini-btn" @click="dismissingId = ''">取消</button>
        </form>

        <!-- Lightweight action buttons -->
        <div v-else-if="ann.status !== 'resolved'" class="v2-ann-actions">
          <template v-if="ann.source !== 'author'">
            <button
              type="button"
              class="v2-mini-btn"
              :class="{ primary: ann.status === 'accepted' }"
              @click="setStatus(ann, ann.status === 'accepted' ? 'open' : 'accepted')"
            >
              {{ ann.status === 'accepted' ? '取消采纳' : '采纳' }}
            </button>
            <button type="button" class="v2-mini-btn" @click="openAppendNote(ann)">采纳并追注</button>
            <button type="button" class="v2-mini-btn" @click="openDismiss(ann)">忽略</button>
          </template>
          <template v-else>
            <span class="v2-muted">已自动纳入待修改队列（最高优先）</span>
          </template>
        </div>
      </article>

      <label v-if="hiddenCount > 0 || showResolved" class="v2-show-resolved">
        <input v-model="showResolved" type="checkbox" />
        <span>显示已解决 / 已忽略的历史批注（{{ hiddenCount }}）</span>
      </label>
    </div>

    <!-- Bottom Sticky Confirmed Revision Bar -->
    <footer class="v2-ar-footer" aria-label="确认式修订操作条">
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
          class="primary v2-mini-btn"
          :disabled="executing"
          @click="executeRevision(planResult.recommendedMode)"
        >
          <UiIcon name="spark" />确认按建议执行
        </button>
      </div>

      <input
        v-model="extraInstruction"
        type="text"
        class="v2-ar-extra-input"
        placeholder="可选：整章补充修订说明…"
      />

      <div class="v2-ar-confirm-row">
        <span class="v2-ar-queue-count">
          已选 <strong>{{ queuedAnnotations.length }}</strong> 条意见
        </span>
        <div class="v2-ar-confirm-btns">
          <button
            type="button"
            class="v2-mini-btn"
            :disabled="planning || (!queuedAnnotations.length && !extraInstruction.trim())"
            @click="requestPlan"
          >
            {{ planning ? '预判中…' : '主编预判' }}
          </button>
          <button
            type="button"
            class="primary v2-mini-btn"
            :disabled="executing || !queuedAnnotations.length"
            title="未批注段落一字不动，互不重叠选区并行改写"
            @click="executeRevision('local')"
          >
            确认局部调整
          </button>
          <button
            type="button"
            class="v2-mini-btn"
            :disabled="executing || (!queuedAnnotations.length && !extraInstruction.trim())"
            title="统筹重写整章并保留未质疑有效情节"
            @click="executeRevision('chapter')"
          >
            确认整章调整
          </button>
        </div>
      </div>
    </footer>
  </aside>
</template>
