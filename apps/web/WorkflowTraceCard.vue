<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue'
import {
  api,
  roleNames,
  subscribeWorkflowGraph,
  thinkingLevelNames,
  workflowKindNames,
  type ThinkingLevel,
  type WorkflowGraph,
  type WorkflowNode,
} from './client'
import UiIcon from './UiIcon.vue'

const RetryModelDialog = defineAsyncComponent(() => import('./RetryModelDialog.vue'))

const props = defineProps<{
  bookId: string
  graphId: string
  initialGraph?: WorkflowGraph | null
  compact?: boolean
  inlineSlim?: boolean
  hideRevisionStrip?: boolean
  refreshTick?: number
}>()

const emit = defineEmits<{
  done: [graph: WorkflowGraph]
  failed: [graph: WorkflowGraph]
  updated: [graph: WorkflowGraph]
  retried: [graphId: string]
  openDebug: [graphId: string]
  openRevision: [graph: WorkflowGraph]
  dismiss: []
}>()

const graph = ref<WorkflowGraph | null>(null)
const expanded = ref(!props.compact)
const inspectNodeKey = ref('')
const cancelling = ref(false)
const retryOpen = ref(false)
const now = ref(Date.now())
let unsubscribeStream: (() => void) | null = null
let ticker: ReturnType<typeof setInterval> | undefined
let notifiedTerminal = false

const retryableKinds = new Set([
  'complete_archive',
  'archive_outline',
  'archive_storyboard',
  'archive_reverse_sync',
  'annotations_review',
  'draft_generate',
  'revise_local',
  'revise_chapter',
  'length_adjust',
])

const canRetry = computed(
  () =>
    Boolean(graph.value) &&
    retryableKinds.has(graph.value!.kind) &&
    ['failed', 'cancelled', 'interrupted'].includes(graph.value!.status),
)

const isRunning = computed(() =>
  Boolean(graph.value && ['queued', 'running'].includes(graph.value.status)),
)

function syncTicker() {
  if (isRunning.value) {
    if (!ticker) {
      now.value = Date.now()
      ticker = setInterval(() => {
        now.value = Date.now()
      }, 1000)
    }
  } else if (ticker) {
    clearInterval(ticker)
    ticker = undefined
    now.value = Date.now()
  }
}

watch(isRunning, syncTicker, { immediate: true })

function closeStream() {
  if (unsubscribeStream) {
    unsubscribeStream()
    unsubscribeStream = null
  }
}

function connect(gid: string) {
  closeStream()
  notifiedTerminal = false
  if (!gid || !props.bookId) {
    graph.value = null
    return
  }
  if (props.initialGraph && props.initialGraph.id === gid) {
    graph.value = props.initialGraph
    // Already finished: render immediately without opening an unnecessary EventSource SSE connection.
    if (!['queued', 'running'].includes(props.initialGraph.status)) {
      notifiedTerminal = true
      return
    }
  } else if (graph.value?.id !== gid) {
    graph.value = null
  }
  unsubscribeStream = subscribeWorkflowGraph(props.bookId, gid, (data) => {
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
  })
}

watch(
  () => [props.bookId, props.graphId],
  ([, gid]) => connect(gid),
  { immediate: true },
)

watch(
  () => props.initialGraph,
  (g) => {
    if (g && g.id === props.graphId && !isRunning.value) {
      graph.value = g
    }
  },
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

onBeforeUnmount(() => {
  closeStream()
  if (ticker) clearInterval(ticker)
})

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
    (graph.value!.kind === 'revise_local' ||
      graph.value!.kind === 'revise_chapter' ||
      graph.value!.kind === 'length_adjust' ||
      (graph.value!.kind === 'draft_generate' && graph.value!.summary?.appliedToDraft === false)) &&
    typeof graph.value!.summary?.text === 'string' &&
    graph.value!.summary.text.trim().length > 0,
)
const revisionResolution = computed(() => String(graph.value?.summary?.resolution || ''))

function formatElapsedMs(ms: number, live: boolean) {
  const safe = Math.max(0, ms)
  if (live) {
    const totalSec = Math.floor(safe / 1000)
    const m = Math.floor(totalSec / 60)
    const s = totalSec % 60
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  if (safe < 1000) return `${Math.round(safe)}ms`
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`
  const totalSec = Math.round(safe / 1000)
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${m}m${String(s).padStart(2, '0')}s`
}

function formatClock(ts: number | null) {
  if (!ts) return ''
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

const totalDurationText = computed(() => {
  const g = graph.value
  if (!g) return ''
  const starts = g.nodes.map((n) => n.startedAt).filter((x): x is number => typeof x === 'number')
  const origin = starts.length ? Math.min(...starts) : g.created
  if (!origin) return ''
  if (isRunning.value) {
    return formatElapsedMs(now.value - origin, true)
  }
  const ends = g.nodes.map((n) => n.finishedAt).filter((x): x is number => typeof x === 'number')
  const end = ends.length ? Math.max(...ends) : g.updated
  if (!end || end < origin) return ''
  return formatElapsedMs(end - origin, false)
})

function roleLabel(role: string) {
  return roleNames[role as keyof typeof roleNames] ?? role
}

function statusIcon(st: WorkflowNode['status']) {
  if (st === 'done') return '✓'
  if (st === 'running') return '◌'
  if (st === 'failed') return '✕'
  if (st === 'skipped') return '–'
  return '○'
}

function formatCompactCount(n: number) {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function nodeStatusText(n: WorkflowNode) {
  if (n.status === 'running') {
    const ls = n.liveState
    if (ls?.phase === 'connecting') return '等待响应'
    if (ls?.phase === 'thinking') {
      return ls.thinkingChars ? `思考中 ${formatCompactCount(ls.thinkingChars)}字` : '思考中'
    }
    if (ls?.phase === 'tool') return '调用工具'
    if (ls?.phase === 'streaming') {
      return ls.outputChars ? `输出中 ${formatCompactCount(ls.outputChars)}字` : '输出中'
    }
    if (ls?.phase === 'repairing') return '自修复中'
    return '运行中'
  }
  if (n.status === 'done') return '已完成'
  if (n.status === 'failed') return '失败'
  if (n.status === 'skipped') return '已跳过'
  return n.dependsOn.length ? '等待前置' : '排队中'
}

function durationText(n: WorkflowNode) {
  if (!n.startedAt) return ''
  if (n.status === 'running') {
    return formatElapsedMs(now.value - n.startedAt, true)
  }
  if (!n.finishedAt) return ''
  return formatElapsedMs(n.finishedAt - n.startedAt, false)
}

function nodeSubline(n: WorkflowNode) {
  if (n.status === 'running') {
    const parts: string[] = []
    if (n.liveState?.model) parts.push(n.liveState.model)
    const activity = n.liveState?.toolDesc || n.liveActivity || n.liveState?.stepLabel || ''
    if (activity) parts.push(activity)
    return parts.join(' · ')
  }
  if (n.status === 'failed' && n.error) return n.error
  if (n.status === 'skipped' && typeof n.result?.reason === 'string' && n.result.reason) {
    return n.result.reason
  }
  return ''
}

function thinkingLabel(level?: string) {
  if (!level) return ''
  return thinkingLevelNames[level as ThinkingLevel] ?? level
}

async function toggleInspect(key: string) {
  if (inspectNodeKey.value === key) {
    inspectNodeKey.value = ''
    return
  }
  inspectNodeKey.value = key
  // Lazy-fetch full uncompacted graph details (e.g. writerMaterials) if the card was hydrated from a compact list.
  if (graph.value && !isRunning.value && props.bookId && props.graphId) {
    const node = graph.value.nodes.find((n) => n.nodeKey === key)
    if (node && node.nodeKey === 'draft_scenes' && !node.result?.writerMaterials) {
      try {
        graph.value = await api<WorkflowGraph>(`/books/${props.bookId}/workflows/${props.graphId}`)
      } catch {
        // keep current snapshot
      }
    }
  }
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

</script>

<template>
  <section
    v-if="graph"
    class="wf-trace-card"
    :class="['wf-st-' + graph.status, { 'wf-inline-slim': inlineSlim, 'is-expanded': expanded }]"
    aria-label="编辑部协作进度"
  >
    <header class="wf-head">
      <button type="button" class="wf-toggle" :aria-expanded="expanded" @click="expanded = !expanded">
        <UiIcon :name="expanded ? 'chevron-down' : 'chevron-right'" />
        <template v-if="inlineSlim && !expanded && isRunning">
          <span class="wf-spin" />
          <span class="wf-title">{{ kindLabel }}</span>
          <span class="wf-slim-phase">
            {{
              runningNodes.length === 1
                ? nodeStatusText(runningNodes[0])
                : `执行中 ${doneCount}/${totalCount}`
            }}
          </span>
          <span v-if="totalDurationText" class="wf-total-dur is-live">
            {{ totalDurationText }}
          </span>
        </template>
        <template v-else>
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
          <span v-if="totalDurationText" class="wf-total-dur" :class="{ 'is-live': isRunning }">
            {{ totalDurationText }}
          </span>
        </template>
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
          @click="retryOpen = true"
        >
          <UiIcon name="reset" />重试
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
        <button
          v-if="inlineSlim"
          type="button"
          class="wf-cancel-btn wf-slim-dismiss"
          title="收起进度条"
          aria-label="收起进度条"
          @click="emit('dismiss')"
        >
          <UiIcon name="x" />
        </button>
      </div>
    </header>

    <div v-if="runningNodes.length && (!inlineSlim || expanded)" class="wf-live-strip">
      <span v-for="rn in runningNodes" :key="rn.nodeKey" class="wf-live-pill">
        <span class="wf-spin" />
        <span class="wf-live-text">
          {{ rn.liveActivity || rn.label }}
        </span>
        <span class="wf-live-phase">{{ nodeStatusText(rn) }}</span>
        <span v-if="durationText(rn)" class="wf-live-dur">{{ durationText(rn) }}</span>
      </span>
    </div>

    <div v-if="isCompletedRevision && !hideRevisionStrip" class="wf-revision-strip">
      <span v-if="revisionResolution === 'applied'" class="wf-rev-done">
        <UiIcon name="check" />已落实到工作稿
      </span>
      <span v-else-if="revisionResolution === 'discarded'" class="wf-rev-muted">
        已放弃此修订候选稿
      </span>
      <template v-else>
        <span class="wf-rev-pending">
          {{
            graph.kind === 'draft_generate'
              ? '初稿'
              : graph.kind === 'length_adjust'
                ? (graph.summary?.mode === 'condense' ? '精简稿' : '扩写稿')
                : '修订稿'
          }}待验收（{{ Number(graph!.summary?.beforeWords ?? 0).toLocaleString() }} →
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
          <button
            type="button"
            class="wf-node-row"
            :aria-expanded="inspectNodeKey === node.nodeKey"
            @click="toggleInspect(node.nodeKey)"
          >
            <span class="wf-node-mark" :class="{ 'is-spinning': node.status === 'running' }">
              {{ statusIcon(node.status) }}
            </span>
            <div class="wf-node-content">
              <div class="wf-node-main">
                <span class="wf-node-role-tag">{{ roleLabel(node.role) }}</span>
                <span class="wf-node-label">{{ node.label }}</span>
                <div class="wf-node-right">
                  <span class="wf-node-status" :class="'st-' + node.status">
                    {{ nodeStatusText(node) }}
                  </span>
                  <span
                    v-if="durationText(node)"
                    class="wf-node-dur"
                    :class="{ 'is-live': node.status === 'running' }"
                  >
                    {{ durationText(node) }}
                  </span>
                </div>
              </div>
              <div
                v-if="nodeSubline(node)"
                class="wf-node-subline"
                :class="{
                  'is-live': node.status === 'running',
                  'is-err': node.status === 'failed',
                }"
              >
                {{ nodeSubline(node) }}
              </div>
            </div>
          </button>
          <div v-if="inspectNodeKey === node.nodeKey" class="wf-node-detail">
            <div class="wf-node-meta-grid">
              <span><strong>子 Agent：</strong>{{ roleLabel(node.role) }}</span>
              <span><strong>状态：</strong>{{ nodeStatusText(node) }}</span>
              <span v-if="durationText(node)">
                <strong>{{ node.status === 'running' ? '已运行：' : '耗时：' }}</strong>{{ durationText(node) }}
              </span>
              <span v-if="node.startedAt"><strong>开始：</strong>{{ formatClock(node.startedAt) }}</span>
              <span v-if="node.finishedAt"><strong>结束：</strong>{{ formatClock(node.finishedAt) }}</span>
              <span v-if="node.liveState?.model"><strong>模型：</strong>{{ node.liveState.model }}</span>
              <span v-if="node.liveState?.thinkingLevel">
                <strong>思考：</strong>{{ thinkingLabel(node.liveState.thinkingLevel) }}
              </span>
              <span v-if="node.liveState?.thinkingChars">
                <strong>思考字数：</strong>{{ node.liveState.thinkingChars.toLocaleString() }}
              </span>
              <span v-if="node.liveState?.outputChars">
                <strong>输出字数：</strong>{{ node.liveState.outputChars.toLocaleString() }}
              </span>
            </div>
            <div v-if="node.liveActivity" class="wf-meta-line">实时动态：{{ node.liveActivity }}</div>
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
              <strong>执笔脱敏材料（{{ node.result.sceneCount ?? node.result.writerMaterials.length }} 场）</strong>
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
          <span v-if="graph.summary.mode === 'quick'">快速起草 · 未审稿</span>
          <template v-else>
            <span>自修：<strong>{{ graph.summary.repairTriggered ? '已修订 1 轮并复核' : '初审未发现硬伤' }}</strong></span>
            <span>挂载批注：<strong>{{ graph.summary.mountedAnnotationCount ?? 0 }}</strong> 条</span>
          </template>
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
      </div>
    </div>
  </section>
  <RetryModelDialog
    v-if="retryOpen && graph"
    :path="`/books/${bookId}/workflows/${graph.id}`"
    :task="kindLabel"
    @retried="emit('retried', $event)"
    @close="retryOpen = false"
  />
</template>
