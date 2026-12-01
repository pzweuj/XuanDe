<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api, workflowKindNames, type WorkflowGraph, type WorkflowNode } from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  bookId: string
  graphId: string
  compact?: boolean
  refreshTick?: number
}>()

const emit = defineEmits<{
  done: [graph: WorkflowGraph]
  failed: [graph: WorkflowGraph]
  updated: [graph: WorkflowGraph]
  retried: [graphId: string]
  openDebug: [graphId: string]
  openRevision: [graph: WorkflowGraph]
}>()

const graph = ref<WorkflowGraph | null>(null)
const expanded = ref(!props.compact)
const inspectNodeKey = ref('')
const cancelling = ref(false)
const retrying = ref(false)
const retryErr = ref('')
let es: EventSource | null = null
let notifiedTerminal = false

const retryableKinds = new Set([
  'complete_archive',
  'annotations_review',
  'draft_generate',
  'revise_local',
  'revise_chapter',
])

const canRetry = computed(
  () =>
    Boolean(graph.value) &&
    retryableKinds.has(graph.value!.kind) &&
    ['failed', 'cancelled', 'interrupted'].includes(graph.value!.status),
)

function closeStream() {
  if (es) {
    es.close()
    es = null
  }
}

function connect(gid: string) {
  closeStream()
  notifiedTerminal = false
  if (!gid || !props.bookId) return
  es = new EventSource(`/api/books/${props.bookId}/workflows/${gid}/stream`)
  es.onmessage = (evt) => {
    try {
      const data = JSON.parse(evt.data) as WorkflowGraph
      graph.value = data
      emit('updated', data)
      if (!['queued', 'running'].includes(data.status)) {
        closeStream()
        if (!notifiedTerminal) {
          notifiedTerminal = true
          if (data.status === 'done') emit('done', data)
          else emit('failed', data)
        }
      }
    } catch {
      // ignore malformed keepalive
    }
  }
  es.onerror = () => {
    // Fallback to one-shot poll if SSE closes prematurely
    closeStream()
    void api<WorkflowGraph>(`/books/${props.bookId}/workflows/${gid}`)
      .then((data) => {
        graph.value = data
        emit('updated', data)
        if (!notifiedTerminal && !['queued', 'running'].includes(data.status)) {
          notifiedTerminal = true
          if (data.status === 'done') emit('done', data)
          else emit('failed', data)
        }
      })
      .catch(() => {})
  }
}

watch(
  () => [props.bookId, props.graphId],
  ([, gid]) => connect(gid),
  { immediate: true },
)

watch(
  () => props.refreshTick,
  () => {
    if (!props.bookId || !props.graphId || isRunning.value) return
    void api<WorkflowGraph>(`/books/${props.bookId}/workflows/${props.graphId}`)
      .then((data) => {
        graph.value = data
      })
      .catch(() => {})
  },
)

onBeforeUnmount(closeStream)

const isRunning = computed(() => graph.value && ['queued', 'running'].includes(graph.value.status))
const kindLabel = computed(() =>
  graph.value ? (workflowKindNames[graph.value.kind] ?? graph.value.kind) : '工作流',
)
const doneCount = computed(
  () => graph.value?.nodes.filter((n) => n.status === 'done' || n.status === 'skipped').length ?? 0,
)
const totalCount = computed(() => graph.value?.nodes.length ?? 0)
const runningNodes = computed(
  () => graph.value?.nodes.filter((n) => n.status === 'running') ?? [],
)
const isCompletedRevision = computed(
  () =>
    Boolean(graph.value) &&
    graph.value!.status === 'done' &&
    (graph.value!.kind === 'revise_local' || graph.value!.kind === 'revise_chapter' ||
      (graph.value!.kind === 'draft_generate' && graph.value!.summary?.appliedToDraft === false)) &&
    typeof graph.value!.summary?.text === 'string' &&
    graph.value!.summary.text.trim().length > 0,
)
const revisionResolution = computed(() => String(graph.value?.summary?.resolution || ''))

function statusIcon(st: WorkflowNode['status']) {
  if (st === 'done') return '✓'
  if (st === 'running') return '◌'
  if (st === 'failed') return '✕'
  if (st === 'skipped') return '–'
  return '○'
}

function durationText(n: WorkflowNode) {
  if (!n.startedAt || !n.finishedAt) return ''
  const ms = Math.max(0, n.finishedAt - n.startedAt)
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}

function toggleInspect(key: string) {
  inspectNodeKey.value = inspectNodeKey.value === key ? '' : key
}

async function cancel() {
  if (!graph.value || cancelling.value) return
  cancelling.value = true
  try {
    await api(`/books/${props.bookId}/workflows/${graph.value.id}/cancel`, 'POST', {})
  } finally {
    cancelling.value = false
  }
}

async function retry() {
  if (!graph.value || retrying.value) return
  retrying.value = true
  retryErr.value = ''
  try {
    const res = await api<{ graphId: string }>(
      `/books/${props.bookId}/workflows/${graph.value.id}/retry`,
      'POST',
      {},
    )
    emit('retried', res.graphId)
  } catch (e: any) {
    retryErr.value = e?.message || '重试失败'
  } finally {
    retrying.value = false
  }
}
</script>

<template>
  <section v-if="graph" class="wf-trace-card" :class="['wf-st-' + graph.status]" aria-label="编辑部协作进度">
    <header class="wf-head">
      <button type="button" class="wf-toggle" :aria-expanded="expanded" @click="expanded = !expanded">
        <UiIcon :name="expanded ? 'chevron-down' : 'chevron-right'" />
        <span class="wf-title">{{ kindLabel }}</span>
        <span class="wf-badge" :class="'badge-' + graph.status">
          {{
            graph.status === 'running'
              ? `执行中 ${doneCount}/${totalCount}`
              : graph.status === 'done'
                ? (graph.summary?.skipped ? '已有新版，已跳过' : '已完成')
                : graph.status === 'failed'
                  ? '失败'
                  : graph.status === 'cancelled'
                    ? '已取消'
                    : graph.status === 'interrupted' ? '已中断' : '排队中'
          }}
        </span>
      </button>
      <div class="wf-head-actions">
        <button
          v-if="isRunning"
          type="button"
          class="wf-cancel-btn"
          :disabled="cancelling"
          @click="cancel"
        >
          <UiIcon name="stop" />取消
        </button>
        <button
          v-else-if="canRetry"
          type="button"
          class="wf-cancel-btn"
          :disabled="retrying"
          @click="retry"
        >
          <UiIcon name="reset" />{{ retrying ? '重试中…' : '重试' }}
        </button>
        <button
          v-if="graph.status === 'failed' || graph.status === 'interrupted'"
          type="button"
          class="wf-cancel-btn"
          title="在 Debug 诊断台查看完整失败明细"
          @click="emit('openDebug', graph.id)"
        >
          <UiIcon name="bug" />详情
        </button>
      </div>
    </header>

    <div v-if="runningNodes.length" class="wf-live-strip">
      <span v-for="rn in runningNodes" :key="rn.nodeKey" class="wf-live-pill">
        <span class="wf-spin" />
        {{ rn.liveActivity || rn.label }}
      </span>
    </div>

    <div v-if="isCompletedRevision" class="wf-revision-strip">
      <span v-if="revisionResolution === 'applied'" class="wf-rev-done">
        <UiIcon name="check" />已落实到工作稿
      </span>
      <span v-else-if="revisionResolution === 'discarded'" class="wf-rev-muted">
        已放弃此修订候选稿
      </span>
      <template v-else>
        <span class="wf-rev-pending">
          {{ graph.kind === 'draft_generate' ? '初稿' : '修订稿' }}待验收（{{ Number(graph!.summary?.beforeWords ?? 0).toLocaleString() }} →
          {{ Number(graph!.summary?.afterWords ?? 0).toLocaleString() }} 字）
        </span>
        <button
          type="button"
          class="primary wf-rev-apply-btn"
          @click="emit('openRevision', graph!)"
        >
          <UiIcon name="eye" />查看差异并应用
        </button>
      </template>
    </div>

    <div v-if="expanded" class="wf-body">
      <ol class="wf-nodes">
        <li
          v-for="node in graph.nodes"
          :key="node.nodeKey"
          class="wf-node"
          :class="['node-' + node.status]"
        >
          <button type="button" class="wf-node-row" :aria-expanded="inspectNodeKey === node.nodeKey" @click="toggleInspect(node.nodeKey)">
            <span class="wf-node-mark">{{ statusIcon(node.status) }}</span>
            <span class="wf-node-label">{{ node.label }}</span>
            <span v-if="node.liveActivity" class="wf-node-live">{{ node.liveActivity }}</span>
            <span v-else-if="node.error" class="wf-node-err">{{ node.error }}</span>
            <span v-else-if="durationText(node)" class="wf-node-dur">{{ durationText(node) }}</span>
          </button>
          <div v-if="inspectNodeKey === node.nodeKey" class="wf-node-detail">
            <div v-if="node.error" class="wf-meta-line wf-node-err-full">错误信息：{{ node.error }}</div>
            <div v-if="node.inputSummary" class="wf-meta-line">输入摘要：{{ node.inputSummary }}</div>
            <div v-if="node.dependsOn.length" class="wf-meta-line">
              前置依赖：{{ node.dependsOn.join(', ') }}
            </div>
            <div v-if="node.result?.scenes" class="wf-sub-block">
              <strong>编译分场（{{ node.result.scenes.length }} 场，已脱敏）</strong>
              <div v-for="(sc, idx) in node.result.scenes" :key="idx" class="wf-scene-mini">
                <span>#{{ Number(idx) + 1 }} [{{ sc.pov }} · {{ sc.time }}]</span>
                <span>{{ sc.goal }}</span>
              </div>
            </div>
            <div v-else-if="node.result?.writerMaterials" class="wf-sub-block">
              <strong>执笔脱敏底料验密（{{ node.result.writerMaterials.length }} 场）</strong>
              <pre class="wf-json">{{ JSON.stringify(node.result.writerMaterials, null, 2) }}</pre>
            </div>
            <pre v-else-if="Object.keys(node.result || {}).length" class="wf-json">{{
              JSON.stringify(node.result, null, 2)
            }}</pre>
          </div>
        </li>
      </ol>

      <div v-if="graph.status === 'done' && graph.kind === 'draft_generate'" class="wf-summary-box">
        <div class="wf-summary-metrics">
          <span>字数：<strong>{{ graph.summary.wordCount ?? 0 }}</strong></span>
          <span>分场：<strong>{{ graph.summary.sceneCount ?? 0 }}</strong></span>
          <span>自修：<strong>{{ graph.summary.repairTriggered ? '已自修 1 轮 + 方式B终审' : '无硬伤直通' }}</strong></span>
          <span>挂载批注：<strong>{{ graph.summary.mountedAnnotationCount ?? 0 }}</strong> 条</span>
        </div>
        <div v-if="graph.summary.repairSummary" class="wf-summary-note">
          {{ graph.summary.repairSummary }}
        </div>
        <div v-if="Array.isArray(graph.summary.storyboardChecks) && graph.summary.storyboardChecks.length" class="wf-beats-check">
          <div class="wf-beats-title">分镜落地简报</div>
          <div
            v-for="b in graph.summary.storyboardChecks"
            :key="b.beatId"
            class="wf-beat-chip"
            :class="'beat-' + b.status"
          >
            <span>{{ b.status === 'hit' ? '✓' : b.status === 'partial' ? '◐' : '✕' }}</span>
            <span>{{ b.title }}</span>
          </div>
        </div>
      </div>

      <div v-else-if="graph.status === 'failed' && graph.summary?.error" class="wf-error-box">
        <div>{{ graph.summary.error }}</div>
        <div v-if="retryErr" class="wf-meta-line">{{ retryErr }}</div>
      </div>
    </div>
  </section>
</template>
