<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import {
  api,
  protocolNames,
  subscribeAgentRuntime,
  thinkingLevelNames,
  type AgentRuntimeItem,
  type AgentRuntimeSnapshot,
  type BookSummary,
  type GatewayProtocol,
} from './client'
import UiIcon from './UiIcon.vue'
import RetryModelDialog from './RetryModelDialog.vue'

const ChiefDebugDrawer = defineAsyncComponent(() => import('./ChiefDebugDrawer.vue'))

const props = defineProps<{
  embedded?: boolean
  books?: BookSummary[]
  currentBookId?: string
  currentChapterId?: string
  debugTarget?: { bookId?: string; chapterId?: string; graphId?: string; seq?: number } | null
}>()

const emit = defineEmits<{
  jump: [item: AgentRuntimeItem]
  notice: [msg: string]
  back: []
  'seen-failures': [at: number]
  openSettings: [tab: 'agents' | 'models']
}>()

const pageView = ref<'monitor' | 'debug'>('monitor')
const debugBookId = ref(props.debugTarget?.bookId || props.currentBookId || props.books?.[0]?.id || '')
const debugFocusGraphId = ref(props.debugTarget?.graphId || '')

watch(
  () => [props.currentBookId, props.books?.length],
  () => {
    if (!debugBookId.value) {
      debugBookId.value = props.currentBookId || props.books?.[0]?.id || ''
    }
  },
)

watch(
  () => props.debugTarget?.seq,
  (seq) => {
    if (!seq) return
    if (props.debugTarget?.bookId) debugBookId.value = props.debugTarget.bookId
    else if (!debugBookId.value) debugBookId.value = props.currentBookId || props.books?.[0]?.id || ''
    debugFocusGraphId.value = props.debugTarget?.graphId || ''
    pageView.value = 'debug'
  },
  { immediate: true },
)

const debugChapterId = computed(() =>
  debugBookId.value && debugBookId.value === props.currentBookId
    ? props.currentChapterId || props.debugTarget?.chapterId || ''
    : props.debugTarget?.bookId === debugBookId.value
      ? props.debugTarget?.chapterId || ''
      : '',
)

function onDebugRetried() {
  emit('notice', '已重新发起工作流，可在实时监控中查看进度')
  pageView.value = 'monitor'
}

const snapshot = ref<AgentRuntimeSnapshot | null>(null)
const loading = ref(true)
const connected = ref(false)
const viewMode = ref<'flat' | 'book'>('flat')
const historyFilter = ref<'all' | 'failed' | 'done' | 'cancelled'>('all')
const bookFilter = ref('')
const expandedIds = reactive(new Set<string>())
const busyCancel = reactive(new Set<string>())
const retryItem = ref<AgentRuntimeItem | null>(null)
const now = ref(Date.now())

let unsubscribe: (() => void) | null = null
let ticker: ReturnType<typeof setInterval> | undefined

const activeItems = computed(() => snapshot.value?.active ?? [])
const recentItems = computed(() => snapshot.value?.recent ?? [])
const summary = computed(
  () =>
    snapshot.value?.summary ?? {
      runningCount: 0,
      queuedCount: 0,
      activeCount: 0,
      activeBookCount: 0,
      recentFailedCount: 0,
      latestFailureAt: 0,
      serverTime: now.value,
    },
)

function syncTicker() {
  if (activeItems.value.length > 0) {
    if (!ticker) {
      now.value = Date.now()
      ticker = setInterval(() => {
        now.value = Date.now()
      }, 1000)
    }
  } else if (ticker) {
    clearInterval(ticker)
    ticker = undefined
  }
}

watch(
  () => activeItems.value.length,
  () => syncTicker(),
)

watch(
  () => summary.value.latestFailureAt,
  (ts) => {
    if (ts > 0) emit('seen-failures', ts)
  },
)

const groupedActive = computed(() => {
  const map = new Map<
    string,
    { bookId: string; bookTitle: string; items: AgentRuntimeItem[] }
  >()
  for (const item of activeItems.value) {
    let group = map.get(item.bookId)
    if (!group) {
      group = { bookId: item.bookId, bookTitle: item.bookTitle || '未命名作品', items: [] }
      map.set(item.bookId, group)
    }
    group.items.push(item)
  }
  return [...map.values()]
})

const historyBooks = computed(() => {
  const map = new Map<string, string>()
  for (const item of recentItems.value) {
    if (item.bookId && !map.has(item.bookId)) {
      map.set(item.bookId, item.bookTitle || item.bookId)
    }
  }
  return [...map.entries()].map(([id, title]) => ({ id, title }))
})

const filteredRecent = computed(() =>
  recentItems.value.filter((item) => {
    if (bookFilter.value && item.bookId !== bookFilter.value) return false
    if (historyFilter.value === 'failed') {
      return item.status === 'failed' || item.status === 'interrupted'
    }
    if (historyFilter.value === 'done') return item.status === 'done'
    if (historyFilter.value === 'cancelled') return item.status === 'cancelled'
    return true
  }),
)

const historyCounts = computed(() => {
  const list = bookFilter.value
    ? recentItems.value.filter((i) => i.bookId === bookFilter.value)
    : recentItems.value
  return {
    all: list.length,
    failed: list.filter((i) => i.status === 'failed' || i.status === 'interrupted').length,
    done: list.filter((i) => i.status === 'done').length,
    cancelled: list.filter((i) => i.status === 'cancelled').length,
  }
})

async function refresh() {
  try {
    const data = await api<AgentRuntimeSnapshot>('/runtime/agents')
    snapshot.value = data
    if (data.summary.latestFailureAt > 0) {
      emit('seen-failures', data.summary.latestFailureAt)
    }
  } catch (err) {
    emit('notice', err instanceof Error ? err.message : '刷新运行状态失败')
  } finally {
    loading.value = false
  }
}

function onVisChange() {
  if (document.hidden) {
    if (ticker) {
      clearInterval(ticker)
      ticker = undefined
    }
  } else {
    now.value = Date.now()
    syncTicker()
  }
}

onMounted(() => {
  unsubscribe = subscribeAgentRuntime(
    'full',
    (data) => {
      snapshot.value = data
      loading.value = false
      if (data.summary.latestFailureAt > 0) {
        emit('seen-failures', data.summary.latestFailureAt)
      }
    },
    (isUp) => {
      connected.value = isUp
    },
  )
  document.addEventListener('visibilitychange', onVisChange)
  syncTicker()
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisChange)
  unsubscribe?.()
  unsubscribe = null
  if (ticker) clearInterval(ticker)
})

function toggleExpand(id: string) {
  if (expandedIds.has(id)) expandedIds.delete(id)
  else expandedIds.add(id)
}

async function cancelItem(item: AgentRuntimeItem) {
  if (busyCancel.has(item.id)) return
  busyCancel.add(item.id)
  try {
    const res = await api<{ ok: boolean; cancelled: boolean }>(
      `/runtime/agents/${encodeURIComponent(item.id)}/cancel`,
      'POST',
    )
    emit('notice', res.cancelled ? '已发送中止信号' : '该任务已结束或无法中止')
  } catch (err) {
    emit('notice', err instanceof Error ? err.message : '中止失败')
  } finally {
    busyCancel.delete(item.id)
  }
}

function formatDuration(totalSec: number) {
  const sec = Math.max(0, Math.floor(totalSec))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function isQueued(item: AgentRuntimeItem) {
  return item.status === 'queued' || item.phase === 'queued'
}

function elapsedFor(item: AgentRuntimeItem) {
  if (isQueued(item)) {
    const start = item.queuedAt ?? item.startedAt
    return formatDuration((now.value - start) / 1000)
  }
  const start = item.runningAt ?? item.startedAt
  const end = item.finishedAt ?? now.value
  return formatDuration((end - start) / 1000)
}

function queueWaitText(item: AgentRuntimeItem) {
  if (!item.queuedAt || !item.runningAt) return ''
  const sec = Math.floor((item.runningAt - item.queuedAt) / 1000)
  if (sec < 1) return ''
  return formatDuration(sec)
}

function formatOffset(item: AgentRuntimeItem, at: number) {
  return '+' + formatDuration((at - item.startedAt) / 1000)
}

function formatRelativeTime(ts?: number) {
  if (!ts) return ''
  const diffSec = Math.max(0, Math.floor((now.value - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}时前`
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function formatCompactNum(n: number) {
  if (n >= 10000) return `${(n / 10000).toFixed(1)}w`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function phaseText(item: AgentRuntimeItem) {
  const p = item.phase
  if (p === 'queued') {
    return '排队中（等待并发槽位，不计入执行超时）'
  }
  if (p === 'connecting') return '等待模型响应…'
  if (p === 'thinking') {
    return item.thinkingChars
      ? `深度思考中（已思考 ${item.thinkingChars.toLocaleString()} 字）`
      : '深度思考中…'
  }
  if (p === 'tool') {
    return item.toolDesc ? `正在调用工具：${item.toolDesc}` : '正在调用查书工具…'
  }
  if (p === 'streaming') {
    return item.outputChars
      ? `流式生成中（已输出 ${item.outputChars.toLocaleString()} 字）`
      : '流式生成中…'
  }
  if (p === 'repairing') return '自修复 / 重试中…'
  if (p === 'done') return '执行完成'
  if (p === 'cancelled') return '已中止'
  if (p === 'interrupted') return '服务重启中断'
  if (p === 'failed') return '执行异常'
  return '运行中'
}

function compactPhaseText(item: AgentRuntimeItem) {
  const p = item.phase
  if (p === 'queued') return '排队等待'
  if (p === 'connecting') return '等待响应'
  if (p === 'thinking') {
    return item.thinkingChars ? `思考 ${formatCompactNum(item.thinkingChars)}字` : '思考中'
  }
  if (p === 'tool') return item.toolDesc ? item.toolDesc : '调用工具'
  if (p === 'streaming') {
    return item.outputChars ? `生成 ${formatCompactNum(item.outputChars)}字` : '生成中'
  }
  if (p === 'repairing') return '自修复中'
  if (p === 'done') return '已完成'
  if (p === 'cancelled') return '已中止'
  if (p === 'interrupted') return '已中断'
  if (p === 'failed') return '异常'
  return '运行中'
}

function statusBadgeLabel(status: AgentRuntimeItem['status']) {
  if (status === 'running') return '运行中'
  if (status === 'queued') return '排队中'
  if (status === 'done') return '已完成'
  if (status === 'cancelled') return '已中止'
  if (status === 'interrupted') return '已中断'
  return '异常'
}

function locationSubLabel(item: AgentRuntimeItem) {
  if (item.chapterTitle) {
    return item.volumeName ? `${item.volumeName} · ${item.chapterTitle}` : item.chapterTitle
  }
  if (item.source === 'organizer') return '全书 · 主编收件箱'
  if (item.workflowKind === 'blueprint' || item.workflowKind === 'blueprint_outlines') {
    return '全书 · 立项蓝图'
  }
  if (item.source === 'chief_chat') return '全书 · 主编对话'
  return '全书级任务'
}

function compactChapterLabel(item: AgentRuntimeItem) {
  if (item.chapterTitle) return item.chapterTitle
  if (item.source === 'organizer') return '收件箱'
  if (item.workflowKind === 'blueprint' || item.workflowKind === 'blueprint_outlines') return '立项蓝图'
  if (item.source === 'chief_chat') return '主编对话'
  return '全书'
}

function protocolLabel(p: string) {
  return p && p in protocolNames ? protocolNames[p as GatewayProtocol] : p
}

function usageSummary(item: AgentRuntimeItem) {
  const u = item.usage
  if (!u || (!u.totalTokens && !u.input && !u.output)) return ''
  const parts = [`输入 ${u.input.toLocaleString()}`, `输出 ${u.output.toLocaleString()}`]
  if (u.cacheRead > 0) parts.push(`缓存命中 ${u.cacheRead.toLocaleString()}`)
  return `Token：${parts.join(' · ')}`
}
</script>

<template>
  <section
    :class="props.embedded ? 'agent-status-page agent-status-embedded' : 'work-page agent-status-page'"
    aria-label="全局 Agent 运行状态"
  >
    <header class="as-head">
      <div class="as-head-main">
        <div class="as-title-row">
          <h1>Agent 运行状态</h1>
          <span class="as-conn-pill" :data-live="connected ? 'true' : 'false'">
            <span class="as-conn-dot"></span>
            <span class="as-conn-text">{{ connected ? '实时同步' : '重连中' }}</span>
          </span>
        </div>
        <p class="muted as-subtitle">
          全作品实时监控：工作流、后台归档、立项蓝图、收件箱整理与主编对话一目了然
        </p>
      </div>
      <div class="as-head-actions">
        <div class="as-mode-tabs" role="tablist" aria-label="运行状态视图切换">
          <button
            type="button"
            role="tab"
            :aria-selected="pageView === 'monitor'"
            :class="{ active: pageView === 'monitor' }"
            @click="pageView = 'monitor'"
          >
            <UiIcon name="activity" />实时监控
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="pageView === 'debug'"
            :class="{ active: pageView === 'debug' }"
            @click="pageView = 'debug'"
          >
            <UiIcon name="bug" />诊断与报文
          </button>
        </div>
        <button
          v-if="pageView === 'monitor'"
          type="button"
          class="as-head-btn"
          title="刷新"
          @click="refresh"
          :disabled="loading"
        >
          <UiIcon name="reset" /><span class="as-btn-label">刷新</span>
        </button>
        <button v-if="!props.embedded" type="button" class="as-head-btn" title="返回工作台" @click="emit('back')">
          <UiIcon name="chevron-left" /><span class="as-btn-label">返回工作台</span>
        </button>
      </div>
    </header>

    <section v-if="pageView === 'debug'" class="as-debug-panel" aria-label="工作流与原始报文诊断">
      <div class="as-debug-book-bar">
        <label v-if="books && books.length > 0" class="as-debug-book-select">
          <span>诊断作品</span>
          <select v-model="debugBookId" aria-label="选择要诊断的作品">
            <option v-for="b in books" :key="b.id" :value="b.id">{{ b.title }}</option>
          </select>
        </label>
        <span class="muted as-debug-hint">
          查看按书/按章的工作流节点明细、失败重试、原始 System Prompt / Payload 报文与角色模型绑定。
        </span>
      </div>
      <div v-if="!debugBookId" class="empty-card as-empty">
        当前暂无可诊断的作品，请先创建或打开一部作品。
      </div>
      <ChiefDebugDrawer
        v-else
        :book-id="debugBookId"
        :chapter-id="debugChapterId"
        :focus-graph-id="debugFocusGraphId"
        @close="pageView = 'monitor'"
        @retried="onDebugRetried"
        @open-settings="emit('openSettings', $event)"
      />
    </section>

    <template v-else>
    <!-- Summary KPI Strip (4-card grid on desktop, single compact 4-col bar on mobile) -->
    <section class="as-kpi-grid" aria-label="运行汇总">
      <article class="as-kpi-card" :data-highlight="summary.runningCount > 0 ? 'active' : ''">
        <span class="as-kpi-label">运行中</span>
        <strong class="as-kpi-value">{{ summary.runningCount }}</strong>
        <small class="muted">正在思考、查书或生成</small>
      </article>
      <article class="as-kpi-card" :data-highlight="summary.queuedCount > 0 ? 'warn' : ''">
        <span class="as-kpi-label">排队</span>
        <strong class="as-kpi-value">{{ summary.queuedCount }}</strong>
        <small class="muted">等待并发槽位（不计超时）</small>
      </article>
      <article class="as-kpi-card">
        <span class="as-kpi-label">活跃作品</span>
        <strong class="as-kpi-value">{{ summary.activeBookCount }}</strong>
        <small class="muted">当前有任务运行的作品数</small>
      </article>
      <article class="as-kpi-card" :data-highlight="summary.recentFailedCount > 0 ? 'error' : ''">
        <span class="as-kpi-label">近期异常</span>
        <strong class="as-kpi-value">{{ summary.recentFailedCount }}</strong>
        <small class="muted">最近 50 条中的失败/中断</small>
      </article>
    </section>

    <!-- Active Agents Section -->
    <section class="as-section" aria-label="正在工作的 Agent">
      <div class="as-section-head">
        <div class="as-section-title">
          <h2>当前工作中</h2>
          <span class="as-count-pill" :data-active="activeItems.length > 0 ? 'true' : 'false'">
            {{ activeItems.length }}
          </span>
        </div>
        <div v-if="activeItems.length > 0" class="as-view-switch" role="group" aria-label="列表组织方式">
          <button
            type="button"
            :class="{ active: viewMode === 'flat' }"
            @click="viewMode = 'flat'"
          >
            平铺
          </button>
          <button
            type="button"
            :class="{ active: viewMode === 'book' }"
            @click="viewMode = 'book'"
          >
            按作品
          </button>
        </div>
      </div>

      <div v-if="!loading && activeItems.length === 0" class="empty-card as-empty">
        当前所有 Agent 均处于空闲状态。启动章节起草、双审稿、后台归档、立项蓝图、收件箱整理或主编对话后，这里会实时显示每个 Agent 的位置与进度。
      </div>

      <!-- Flat List (cards on desktop, dense 3-col table on mobile) -->
      <div v-else-if="viewMode === 'flat'" class="as-card-list as-table-wrap">
        <div class="as-table-head" aria-hidden="true">
          <span>作品 / 章节</span>
          <span>角色 · 阶段</span>
          <span class="as-th-right">耗时</span>
        </div>
        <article
          v-for="item in activeItems"
          :key="item.id"
          class="as-agent-card"
          :data-status="item.status"
          :data-phase="item.phase"
          :data-expanded="expandedIds.has(item.id) ? 'true' : 'false'"
        >
          <div class="as-card-main" @click="toggleExpand(item.id)">
            <!-- Col 1: Status dot + Book / Chapter -->
            <div class="as-col-loc">
              <span class="as-live-dot" :data-phase="item.phase"></span>
              <div class="as-loc-text">
                <div class="as-loc-primary">
                  <button
                    type="button"
                    class="as-loc-link"
                    title="一键跳转到对应作品与章节"
                    @click.stop="emit('jump', item)"
                  >
                    <strong class="as-book-name">《{{ item.bookTitle }}》</strong>
                    <span class="as-loc-sep as-desktop-only">›</span>
                    <span class="as-ch-name as-desktop-only">{{ locationSubLabel(item) }}</span>
                  </button>
                </div>
                <span class="as-mobile-sub-loc">{{ compactChapterLabel(item) }}</span>
              </div>
            </div>

            <!-- Col 2: Role + Workflow + Live Phase -->
            <div class="as-col-state">
              <div class="as-state-top">
                <span class="as-role-chip">{{ item.roleLabel }}</span>
                <span class="as-wf-chip">{{ item.workflowLabel }}</span>
                <span
                  v-if="item.taskLabel && item.taskLabel !== item.workflowLabel"
                  class="as-task-label as-desktop-only"
                >
                  {{ item.taskLabel }}
                </span>
              </div>
              <div class="as-state-bottom">
                <span class="as-phase-text as-desktop-only">{{ phaseText(item) }}</span>
                <span class="as-phase-text as-mobile-only">{{ compactPhaseText(item) }}</span>
                <span class="as-meta-sep as-desktop-only">·</span>
                <span class="as-meta-item as-desktop-only">{{ item.model }}</span>
                <span v-if="item.gatewayName" class="as-meta-item muted as-desktop-only">{{ item.gatewayName }}</span>
              </div>
            </div>

            <!-- Col 3: Timer + Actions -->
            <div class="as-col-meta" @click.stop>
              <span
                class="as-timer"
                :class="{ 'is-queued': isQueued(item) }"
                :title="isQueued(item) ? '已排队等待时间（不计入执行超时）' : '已执行时间'"
              >
                {{ isQueued(item) ? `等 ${elapsedFor(item)}` : elapsedFor(item) }}
              </span>
              <button
                type="button"
                class="as-btn-sm as-desktop-only"
                @click="emit('jump', item)"
              >
                <UiIcon name="arrow-right" />直达
              </button>
              <button
                type="button"
                class="as-btn-sm as-desktop-only"
                @click="toggleExpand(item.id)"
              >
                {{ expandedIds.has(item.id) ? '收起' : '详情' }}
              </button>
              <button
                v-if="item.canCancel"
                type="button"
                class="as-btn-sm as-btn-danger as-row-action-btn"
                :title="item.multiNodeWorkflow ? '中止工作流' : '中止'"
                :aria-label="item.multiNodeWorkflow ? '中止工作流' : '中止'"
                :disabled="busyCancel.has(item.id)"
                @click="cancelItem(item)"
              >
                <UiIcon name="stop" /><span class="as-desktop-only">{{ item.multiNodeWorkflow ? '中止工作流' : '中止' }}</span>
              </button>
            </div>
          </div>

          <!-- Expanded PiMonitor-style Details -->
          <div v-if="expandedIds.has(item.id)" class="as-card-detail">
            <div class="as-detail-mobile-actions as-mobile-only">
              <button type="button" class="as-btn-sm" @click="emit('jump', item)">
                <UiIcon name="arrow-right" />直达《{{ item.bookTitle }}》· {{ compactChapterLabel(item) }}
              </button>
              <button
                v-if="item.canCancel"
                type="button"
                class="as-btn-sm as-btn-danger"
                :disabled="busyCancel.has(item.id)"
                @click="cancelItem(item)"
              >
                <UiIcon name="stop" />{{ item.multiNodeWorkflow ? '中止工作流' : '中止' }}
              </button>
            </div>

            <div class="as-detail-meta">
              <span><strong>当前阶段：</strong>{{ phaseText(item) }}</span>
              <span><strong>执行角色：</strong>{{ item.roleLabel }}</span>
              <span><strong>使用模型：</strong>{{ item.model || '未知' }}</span>
              <span v-if="item.gatewayName"><strong>网关：</strong>{{ item.gatewayName }}</span>
              <span v-if="item.protocol"><strong>协议：</strong>{{ protocolLabel(item.protocol) }}</span>
              <span v-if="item.thinkingLevel">
                <strong>思考强度：</strong>{{ thinkingLevelNames[item.thinkingLevel] ?? item.thinkingLevel }}
              </span>
              <span v-if="item.timeoutSec"><strong>超时上限：</strong>{{ item.timeoutSec }} 秒</span>
              <span v-if="queueWaitText(item)"><strong>排队等待：</strong>{{ queueWaitText(item) }}</span>
              <span v-if="item.thinkingChars"><strong>思考字符：</strong>{{ item.thinkingChars.toLocaleString() }}</span>
              <span v-if="item.outputChars"><strong>输出字符：</strong>{{ item.outputChars.toLocaleString() }}</span>
              <span v-if="usageSummary(item)"><strong>{{ usageSummary(item) }}</strong></span>
            </div>

            <div v-if="item.thinkingPreview" class="as-thinking-box">
              <small class="muted">模型思考片段（实时截取）</small>
              <p>{{ item.thinkingPreview }}</p>
            </div>

            <div v-if="item.toolTrace.length" class="as-tool-trace">
              <small class="muted">工具调用记录（{{ item.toolTrace.length }}）</small>
              <ul>
                <li v-for="(t, i) in item.toolTrace" :key="i" :data-error="t.isError ? 'true' : 'false'">
                  <code>{{ t.toolName }}</code>
                  <span>{{ t.summary || (t.isError ? '调用出错' : '完成') }}</span>
                </li>
              </ul>
            </div>

            <ol v-if="item.events.length" class="as-events">
              <li
                v-for="(ev, idx) in [...item.events].reverse()"
                :key="ev.at + '-' + idx"
                :data-kind="ev.kind"
              >
                <code>{{ formatOffset(item, ev.at) }}</code>
                <span>{{ ev.text }}</span>
              </li>
            </ol>
          </div>
        </article>
      </div>

      <!-- Grouped By Book -->
      <div v-else class="as-book-groups">
        <section v-for="group in groupedActive" :key="group.bookId" class="as-book-group">
          <header class="as-group-head">
            <strong>《{{ group.bookTitle }}》</strong>
            <span class="as-count-pill" data-active="true">{{ group.items.length }} 个</span>
          </header>
          <div class="as-card-list as-table-wrap">
            <div class="as-table-head" aria-hidden="true">
              <span>章节 / 范围</span>
              <span>角色 · 阶段</span>
              <span class="as-th-right">耗时</span>
            </div>
            <article
              v-for="item in group.items"
              :key="item.id"
              class="as-agent-card"
              :data-status="item.status"
              :data-phase="item.phase"
              :data-expanded="expandedIds.has(item.id) ? 'true' : 'false'"
            >
              <div class="as-card-main" @click="toggleExpand(item.id)">
                <div class="as-col-loc">
                  <span class="as-live-dot" :data-phase="item.phase"></span>
                  <div class="as-loc-text">
                    <div class="as-loc-primary">
                      <button
                        type="button"
                        class="as-loc-link"
                        title="一键跳转到对应章节"
                        @click.stop="emit('jump', item)"
                      >
                        <span class="as-ch-name as-ch-strong as-desktop-only">{{ locationSubLabel(item) }}</span>
                        <span class="as-ch-name as-ch-strong as-mobile-only">{{ compactChapterLabel(item) }}</span>
                      </button>
                    </div>
                    <span v-if="item.volumeName" class="as-mobile-sub-loc">{{ item.volumeName }}</span>
                  </div>
                </div>

                <div class="as-col-state">
                  <div class="as-state-top">
                    <span class="as-role-chip">{{ item.roleLabel }}</span>
                    <span class="as-wf-chip">{{ item.workflowLabel }}</span>
                    <span
                      v-if="item.taskLabel && item.taskLabel !== item.workflowLabel"
                      class="as-task-label as-desktop-only"
                    >
                      {{ item.taskLabel }}
                    </span>
                  </div>
                  <div class="as-state-bottom">
                    <span class="as-phase-text as-desktop-only">{{ phaseText(item) }}</span>
                    <span class="as-phase-text as-mobile-only">{{ compactPhaseText(item) }}</span>
                    <span class="as-meta-sep as-desktop-only">·</span>
                    <span class="as-meta-item as-desktop-only">{{ item.model }}</span>
                    <span v-if="item.gatewayName" class="as-meta-item muted as-desktop-only">{{ item.gatewayName }}</span>
                  </div>
                </div>

                <div class="as-col-meta" @click.stop>
                  <span
                    class="as-timer"
                    :class="{ 'is-queued': isQueued(item) }"
                    :title="isQueued(item) ? '已排队等待时间（不计入执行超时）' : '已执行时间'"
                  >
                    {{ isQueued(item) ? `等 ${elapsedFor(item)}` : elapsedFor(item) }}
                  </span>
                  <button type="button" class="as-btn-sm as-desktop-only" @click="emit('jump', item)">
                    <UiIcon name="arrow-right" />直达
                  </button>
                  <button type="button" class="as-btn-sm as-desktop-only" @click="toggleExpand(item.id)">
                    {{ expandedIds.has(item.id) ? '收起' : '详情' }}
                  </button>
                  <button
                    v-if="item.canCancel"
                    type="button"
                    class="as-btn-sm as-btn-danger as-row-action-btn"
                    :title="item.multiNodeWorkflow ? '中止工作流' : '中止'"
                    :aria-label="item.multiNodeWorkflow ? '中止工作流' : '中止'"
                    :disabled="busyCancel.has(item.id)"
                    @click="cancelItem(item)"
                  >
                    <UiIcon name="stop" /><span class="as-desktop-only">{{ item.multiNodeWorkflow ? '中止工作流' : '中止' }}</span>
                  </button>
                </div>
              </div>

              <div v-if="expandedIds.has(item.id)" class="as-card-detail">
                <div class="as-detail-mobile-actions as-mobile-only">
                  <button type="button" class="as-btn-sm" @click="emit('jump', item)">
                    <UiIcon name="arrow-right" />直达 {{ compactChapterLabel(item) }}
                  </button>
                  <button
                    v-if="item.canCancel"
                    type="button"
                    class="as-btn-sm as-btn-danger"
                    :disabled="busyCancel.has(item.id)"
                    @click="cancelItem(item)"
                  >
                    <UiIcon name="stop" />{{ item.multiNodeWorkflow ? '中止工作流' : '中止' }}
                  </button>
                </div>
                <div class="as-detail-meta">
                  <span><strong>当前阶段：</strong>{{ phaseText(item) }}</span>
                  <span><strong>执行角色：</strong>{{ item.roleLabel }}</span>
                  <span><strong>使用模型：</strong>{{ item.model || '未知' }}</span>
                  <span v-if="item.gatewayName"><strong>网关：</strong>{{ item.gatewayName }}</span>
                  <span v-if="item.protocol"><strong>协议：</strong>{{ protocolLabel(item.protocol) }}</span>
                  <span v-if="item.thinkingChars"><strong>思考字符：</strong>{{ item.thinkingChars.toLocaleString() }}</span>
                  <span v-if="item.outputChars"><strong>输出字符：</strong>{{ item.outputChars.toLocaleString() }}</span>
                </div>
                <div v-if="item.thinkingPreview" class="as-thinking-box">
                  <small class="muted">模型思考片段（实时截取）</small>
                  <p>{{ item.thinkingPreview }}</p>
                </div>
                <ol v-if="item.events.length" class="as-events">
                  <li
                    v-for="(ev, idx) in [...item.events].reverse()"
                    :key="ev.at + '-' + idx"
                    :data-kind="ev.kind"
                  >
                    <code>{{ formatOffset(item, ev.at) }}</code>
                    <span>{{ ev.text }}</span>
                  </li>
                </ol>
              </div>
            </article>
          </div>
        </section>
      </div>
    </section>

    <!-- Recent History Section -->
    <section class="as-section" aria-label="近期运行记录">
      <div class="as-section-head as-history-head">
        <div class="as-section-title">
          <h2>近期记录</h2>
          <span class="as-count-pill">{{ filteredRecent.length }}</span>
        </div>
        <div class="as-history-controls">
          <div class="pill-tabs as-filter-pills">
            <button
              type="button"
              :class="{ active: historyFilter === 'all' }"
              @click="historyFilter = 'all'"
            >
              全部 <span>{{ historyCounts.all }}</span>
            </button>
            <button
              type="button"
              :class="{ active: historyFilter === 'failed' }"
              @click="historyFilter = 'failed'"
            >
              异常 <span>{{ historyCounts.failed }}</span>
            </button>
            <button
              type="button"
              :class="{ active: historyFilter === 'done' }"
              @click="historyFilter = 'done'"
            >
              完成 <span>{{ historyCounts.done }}</span>
            </button>
            <button
              type="button"
              :class="{ active: historyFilter === 'cancelled' }"
              @click="historyFilter = 'cancelled'"
            >
              中止 <span>{{ historyCounts.cancelled }}</span>
            </button>
          </div>
          <select
            v-if="historyBooks.length > 1"
            v-model="bookFilter"
            class="as-book-select"
            aria-label="按作品筛选"
          >
            <option value="">全部作品</option>
            <option v-for="b in historyBooks" :key="b.id" :value="b.id">《{{ b.title }}》</option>
          </select>
        </div>
      </div>

      <div v-if="filteredRecent.length === 0" class="empty-card as-empty">
        暂无符合条件的近期运行记录。
      </div>

      <div v-else class="as-card-list as-history-list as-table-wrap">
        <div class="as-table-head" aria-hidden="true">
          <span>作品 / 章节</span>
          <span>角色 · 结果</span>
          <span class="as-th-right">耗时</span>
        </div>
        <article
          v-for="item in filteredRecent"
          :key="item.id"
          class="as-agent-card as-history-card"
          :data-status="item.status"
          :data-expanded="expandedIds.has(item.id) ? 'true' : 'false'"
        >
          <div class="as-card-main" @click="toggleExpand(item.id)">
            <!-- Col 1: Status dot/chip + Book / Chapter -->
            <div class="as-col-loc">
              <span class="state-chip as-desktop-only" :data-state="item.status">
                {{ statusBadgeLabel(item.status) }}
              </span>
              <span class="as-static-dot as-mobile-only" :data-state="item.status"></span>
              <div class="as-loc-text">
                <div class="as-loc-primary">
                  <button
                    type="button"
                    class="as-loc-link"
                    title="一键跳转到对应作品与章节"
                    @click.stop="emit('jump', item)"
                  >
                    <strong class="as-book-name">《{{ item.bookTitle }}》</strong>
                    <span class="as-loc-sep as-desktop-only">›</span>
                    <span class="as-ch-name as-desktop-only">{{ locationSubLabel(item) }}</span>
                  </button>
                </div>
                <span class="as-mobile-sub-loc">{{ compactChapterLabel(item) }}</span>
              </div>
            </div>

            <!-- Col 2: Role + Workflow + Result/Error -->
            <div class="as-col-state">
              <div class="as-state-top">
                <span class="as-role-chip">{{ item.roleLabel }}</span>
                <span class="as-wf-chip">{{ item.workflowLabel }}</span>
                <span
                  v-if="item.taskLabel && item.taskLabel !== item.workflowLabel"
                  class="as-task-label as-desktop-only"
                >
                  {{ item.taskLabel }}
                </span>
              </div>
              <div class="as-state-bottom">
                <span v-if="item.error" class="as-err-inline">{{ item.error }}</span>
                <span v-else class="muted as-history-sub">
                  {{ item.model || statusBadgeLabel(item.status) }}
                  <template v-if="usageSummary(item)">
                    <span class="as-desktop-only"> · {{ usageSummary(item) }}</span>
                  </template>
                </span>
              </div>
            </div>

            <!-- Col 3: Duration + Time + Actions -->
            <div class="as-col-meta" @click.stop>
              <span
                class="as-meta-time"
                :title="item.finishedAt ? new Date(item.finishedAt).toLocaleString() : ''"
              >
                <span class="as-time-dur">{{ elapsedFor(item) }}</span>
                <span class="as-time-rel">{{ formatRelativeTime(item.finishedAt ?? item.updatedAt) }}</span>
              </span>
              <button type="button" class="as-btn-sm as-desktop-only" @click="emit('jump', item)">
                <UiIcon name="arrow-right" />直达
              </button>
              <button
                v-if="item.canRetry"
                type="button"
                class="as-btn-sm as-btn-retry as-row-action-btn"
                title="重试工作流"
                aria-label="重试工作流"
                @click="retryItem = item"
              >
                <UiIcon name="reset" /><span class="as-desktop-only">重试</span>
              </button>
              <button type="button" class="as-btn-sm as-desktop-only" @click="toggleExpand(item.id)">
                {{ expandedIds.has(item.id) ? '收起' : '详情' }}
              </button>
            </div>
          </div>

          <div v-if="expandedIds.has(item.id)" class="as-card-detail">
            <div class="as-detail-mobile-actions as-mobile-only">
              <button type="button" class="as-btn-sm" @click="emit('jump', item)">
                <UiIcon name="arrow-right" />直达《{{ item.bookTitle }}》· {{ compactChapterLabel(item) }}
              </button>
              <button
                v-if="item.canRetry"
                type="button"
                class="as-btn-sm as-btn-retry"
                @click="retryItem = item"
              >
                <UiIcon name="reset" />重试
              </button>
            </div>
            <div v-if="item.error" class="as-error-box">
              <strong>异常信息：</strong>
              <p>{{ item.error }}</p>
            </div>
            <div class="as-detail-meta">
              <span><strong>状态：</strong>{{ statusBadgeLabel(item.status) }}</span>
              <span><strong>执行角色：</strong>{{ item.roleLabel }}</span>
              <span v-if="item.model"><strong>使用模型：</strong>{{ item.model }}</span>
              <span v-if="item.gatewayName"><strong>网关：</strong>{{ item.gatewayName }}</span>
              <span v-if="item.protocol"><strong>协议：</strong>{{ protocolLabel(item.protocol) }}</span>
              <span><strong>耗时：</strong>{{ elapsedFor(item) }}</span>
              <span v-if="queueWaitText(item)"><strong>排队等待：</strong>{{ queueWaitText(item) }}</span>
              <span v-if="item.thinkingChars"><strong>思考字符：</strong>{{ item.thinkingChars.toLocaleString() }}</span>
              <span v-if="item.outputChars"><strong>输出字符：</strong>{{ item.outputChars.toLocaleString() }}</span>
              <span v-if="usageSummary(item)"><strong>{{ usageSummary(item) }}</strong></span>
            </div>
            <div v-if="item.toolTrace.length" class="as-tool-trace">
              <small class="muted">工具调用记录（{{ item.toolTrace.length }}）</small>
              <ul>
                <li v-for="(t, i) in item.toolTrace" :key="i" :data-error="t.isError ? 'true' : 'false'">
                  <code>{{ t.toolName }}</code>
                  <span>{{ t.summary || (t.isError ? '调用出错' : '完成') }}</span>
                </li>
              </ul>
            </div>
            <ol v-if="item.events.length" class="as-events">
              <li
                v-for="(ev, idx) in [...item.events].reverse()"
                :key="ev.at + '-' + idx"
                :data-kind="ev.kind"
              >
                <code>{{ formatOffset(item, ev.at) }}</code>
                <span>{{ ev.text }}</span>
              </li>
            </ol>
            <p v-else-if="!item.error" class="muted" style="margin: 0; font-size: 12px">
              无更多过程日志。
            </p>
          </div>
        </article>
      </div>
    </section>
    </template>
  </section>
  <RetryModelDialog
    v-if="retryItem"
    :path="`/runtime/agents/${encodeURIComponent(retryItem.id)}`"
    :task="`${retryItem.workflowLabel} · ${retryItem.chapterTitle || retryItem.bookTitle}`"
    @retried="emit('notice', `已重新发起「${retryItem.workflowLabel}」`)"
    @close="retryItem = null"
  />
</template>

<style scoped>
.as-mode-tabs {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border-radius: 9px;
  border: 1px solid var(--line-strong);
  background: var(--field);
}
.as-mode-tabs button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 11px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
}
.as-mode-tabs button .ui-icon {
  width: 14px;
  height: 14px;
}
.as-mode-tabs button.active {
  background: var(--sheet);
  border-color: var(--line-input);
  color: var(--ink);
  font-weight: 600;
}
.as-debug-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--line-strong);
  background: var(--sheet);
  min-height: 460px;
}
.as-debug-book-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
.as-debug-book-select {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
}
.as-debug-book-select select {
  height: 32px;
  padding: 0 10px;
  border-radius: 7px;
  font-size: 13px;
  min-width: 160px;
}
.as-debug-hint {
  font-size: 12.5px;
}
.as-debug-panel :deep(.v2-debug-drawer) {
  height: auto;
}
.as-debug-panel :deep(.v2-debug-body) {
  max-height: none;
  overflow: visible;
}
.agent-status-page {
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding: 22px 26px 40px;
  max-width: 1120px;
  width: 100%;
  margin: 0 auto;
  overflow: auto;
}
.agent-status-embedded {
  padding: 0;
  max-width: 1480px;
  overflow: visible;
}
.as-mobile-only,
.as-table-head,
.as-mobile-sub-loc {
  display: none;
}
.as-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}
.as-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.as-title-row h1 {
  margin: 0;
  font-size: 1.45rem;
}
.as-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
}
.as-conn-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  padding: 2px 9px;
  border-radius: 99px;
  background: var(--field);
  color: var(--muted);
  border: 1px solid var(--line);
}
.as-conn-pill[data-live='true'] {
  background: var(--ok-bg);
  color: var(--ok-ink);
  border-color: var(--ok-border);
}
.as-conn-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted-weak);
}
.as-conn-pill[data-live='true'] .as-conn-dot {
  background: var(--ok-dot);
}
.as-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.as-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.as-kpi-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 13px 15px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--sheet);
}
.as-kpi-card[data-highlight='active'] {
  border-color: var(--info-border);
  background: var(--info-soft-bg);
}
.as-kpi-card[data-highlight='warn'] {
  border-color: var(--warn-border);
  background: var(--warn-soft-bg);
}
.as-kpi-card[data-highlight='error'] {
  border-color: var(--err-border);
  background: var(--err-soft-bg);
}
.as-kpi-label {
  font-size: 12px;
  color: var(--muted);
}
.as-kpi-value {
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  font-size: 1.65rem;
  line-height: 1.15;
  color: var(--ink);
}
.as-kpi-card[data-highlight='active'] .as-kpi-value {
  color: var(--accent);
}
.as-kpi-card[data-highlight='warn'] .as-kpi-value {
  color: var(--warn-ink);
}
.as-kpi-card[data-highlight='error'] .as-kpi-value {
  color: var(--err-ink);
}
.as-kpi-card small {
  font-size: 11.5px;
}
.as-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.as-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.as-section-head h2 {
  margin: 0;
  font-size: 1rem;
}
.as-section-title {
  display: flex;
  align-items: center;
  gap: 8px;
}
.as-count-pill {
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  font-size: 11.5px;
  font-weight: 600;
  padding: 1px 8px;
  border-radius: 99px;
  background: var(--field);
  color: var(--muted);
}
.as-count-pill[data-active='true'] {
  background: var(--info-bg);
  color: var(--info-ink);
}
.as-view-switch {
  display: inline-flex;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  background: var(--sheet);
}
.as-view-switch button {
  border: 0;
  border-radius: 0;
  padding: 4px 11px;
  font-size: 12px;
  background: transparent;
  color: var(--muted);
}
.as-view-switch button.active {
  background: var(--primary-bg);
  color: var(--primary-ink);
}
.as-empty {
  padding: 20px;
  font-size: 13.5px;
}
.as-card-list {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.as-book-groups {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.as-book-group {
  border: 1px solid var(--line);
  border-radius: 11px;
  padding: 12px;
  background: var(--paper);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.as-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-family: 'STIX Two Text', 'Songti SC', SimSun, serif;
  font-size: 15px;
}
.as-agent-card {
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--sheet);
  overflow: hidden;
}
.as-agent-card[data-status='running'] {
  border-color: var(--info-border);
  background: var(--info-soft-bg);
}
.as-agent-card[data-status='queued'] {
  border-color: var(--warn-border);
  background: var(--warn-soft-bg);
}
.as-agent-card[data-status='failed'],
.as-agent-card[data-status='interrupted'] {
  border-color: var(--err-border);
}
.as-card-main {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1.3fr) auto;
  align-items: center;
  gap: 12px;
  padding: 11px 14px;
  cursor: pointer;
}
.as-card-main:hover {
  background: var(--hover-soft);
}
.as-col-loc {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}
.as-loc-text {
  min-width: 0;
  flex: 1;
}
.as-loc-primary {
  min-width: 0;
}
.as-live-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex: none;
  background: var(--accent);
  box-shadow: 0 0 0 3px var(--info-ring);
  animation: as-pulse 1.5s ease-in-out infinite;
}
.as-live-dot[data-phase='queued'] {
  background: var(--warn-dot);
  box-shadow: 0 0 0 3px var(--warn-ring);
}
.as-static-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--muted-weak);
}
.as-static-dot[data-state='done'] {
  background: var(--ok-dot);
}
.as-static-dot[data-state='failed'],
.as-static-dot[data-state='interrupted'] {
  background: var(--err-dot);
}
.as-static-dot[data-state='cancelled'] {
  background: var(--muted-weak);
}
@keyframes as-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.84);
  }
}
.as-loc-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--ink);
  font-size: 13.5px;
  text-align: left;
  max-width: 100%;
  min-width: 0;
}
.as-loc-link:hover {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.as-book-name {
  font-family: 'STIX Two Text', 'Songti SC', SimSun, serif;
  font-weight: 650;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.as-loc-sep {
  color: var(--muted);
  flex: none;
}
.as-ch-name {
  font-size: 13px;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.as-ch-strong {
  font-weight: 600;
}
.as-col-state {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.as-state-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
}
.as-state-bottom {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12.5px;
  min-width: 0;
}
.as-role-chip {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 5px;
  background: var(--info-bg);
  color: var(--info-ink);
  flex: none;
}
.as-wf-chip {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 5px;
  background: var(--field);
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.as-task-label {
  font-size: 12px;
  color: var(--muted);
}
.as-phase-text {
  color: var(--ink);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.as-history-sub {
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.as-meta-sep {
  color: var(--muted-weak);
}
.as-meta-item {
  font-size: 12px;
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  color: var(--muted);
}
.as-err-inline {
  color: var(--err-ink);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}
.as-col-meta {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex: none;
}
.as-timer {
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--accent);
  padding-right: 4px;
}
.as-timer.is-queued {
  color: var(--warn-ink);
}
.as-meta-time {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--muted);
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  padding-right: 4px;
}
.as-btn-sm {
  padding: 4px 9px;
  font-size: 12px;
  gap: 4px;
  background: var(--paper);
}
.as-btn-sm .ui-icon {
  width: 13px;
  height: 13px;
}
.as-btn-danger {
  color: var(--err-ink);
  border-color: var(--err-border);
}
.as-btn-danger:hover {
  background: var(--err-bg);
}
.as-btn-retry {
  color: var(--accent);
  border-color: var(--info-border);
}
.as-btn-retry:hover {
  background: var(--info-bg);
}
.as-card-detail {
  border-top: 1px solid var(--line);
  padding: 12px 14px;
  background: var(--paper);
  display: grid;
  gap: 10px;
}
.as-detail-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12px;
  color: var(--muted);
}
.as-detail-meta strong {
  color: var(--ink);
  font-weight: 600;
}
.as-thinking-box {
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--sheet);
  border: 1px dashed var(--line-dashed);
}
.as-thinking-box small {
  display: block;
  font-size: 11px;
  margin-bottom: 4px;
}
.as-thinking-box p {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--muted);
  white-space: pre-wrap;
  word-break: break-word;
}
.as-error-box {
  padding: 9px 11px;
  border-radius: 7px;
  background: var(--err-bg);
  border: 1px solid var(--err-border);
  color: var(--err-ink);
  font-size: 12.5px;
}
.as-error-box p {
  margin: 4px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
}
.as-tool-trace small {
  display: block;
  font-size: 11px;
  margin-bottom: 4px;
}
.as-tool-trace ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 4px;
  font-size: 12px;
}
.as-tool-trace li {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.as-tool-trace code {
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--field);
  color: var(--accent);
}
.as-tool-trace li[data-error='true'] span {
  color: var(--err-ink);
}
.as-events {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 5px;
  max-height: 190px;
  overflow: auto;
  font-size: 12px;
}
.as-events li {
  display: flex;
  align-items: baseline;
  gap: 8px;
  line-height: 1.45;
}
.as-events code {
  flex: none;
  font-size: 11px;
  color: var(--muted);
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
}
.as-events li[data-kind='error'] span {
  color: var(--err-ink);
}
.as-events li[data-kind='done'] span {
  color: var(--ok-ink);
  font-weight: 600;
}
.as-events li[data-kind='repair'] span,
.as-events li[data-kind='retry'] span {
  color: var(--warn-ink);
}
.as-history-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.as-filter-pills {
  align-items: center;
}
.as-filter-pills button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 32px;
  padding: 0 12px;
  font-size: 12.5px;
  line-height: 1;
  box-sizing: border-box;
}
.as-book-select {
  width: auto;
  min-width: 136px;
  max-width: 280px;
  height: 32px;
  padding: 0 28px 0 12px;
  font-size: 12.5px;
  line-height: 1.2;
  border-radius: 99px;
  background: var(--sheet);
  box-sizing: border-box;
}

/* Mobile Compact Summary Bar + High-Density Table Layout */
@media (max-width: 820px) {
  .agent-status-page {
    padding: 10px 10px 24px;
    gap: 10px;
  }
  .agent-status-embedded {
    padding: 0;
  }
  .as-desktop-only {
    display: none !important;
  }
  .as-mobile-only {
    display: inline-flex;
  }
  .as-head {
    align-items: center;
    gap: 8px;
    flex-wrap: nowrap;
  }
  .as-head-main {
    min-width: 0;
    flex: 1;
  }
  .as-title-row {
    gap: 6px;
    flex-wrap: nowrap;
  }
  .as-title-row h1 {
    font-size: 1.05rem;
    white-space: nowrap;
  }
  .as-subtitle {
    display: none;
  }
  .as-conn-pill {
    padding: 1px 6px;
    font-size: 10.5px;
    gap: 4px;
    white-space: nowrap;
  }
  .as-conn-dot {
    width: 6px;
    height: 6px;
  }
  .as-head-actions {
    gap: 5px;
    flex: none;
  }
  .as-head-btn {
    padding: 5px 8px;
    font-size: 12px;
    gap: 3px;
  }
  .as-head-btn .as-btn-label {
    display: none;
  }

  /* Single compact 4-column KPI strip (~44px tall total) */
  .as-kpi-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 0;
    border: 1px solid var(--line);
    border-radius: 9px;
    background: var(--sheet);
    overflow: hidden;
  }
  .as-kpi-card {
    padding: 6px 4px;
    border: 0;
    border-right: 1px solid var(--line);
    border-radius: 0;
    align-items: center;
    text-align: center;
    gap: 1px;
  }
  .as-kpi-card:last-child {
    border-right: 0;
  }
  .as-kpi-label {
    font-size: 10.5px;
    line-height: 1.2;
    white-space: nowrap;
  }
  .as-kpi-value {
    font-size: 1.08rem;
    line-height: 1.2;
  }
  .as-kpi-card small {
    display: none;
  }

  /* Section heads */
  .as-section {
    gap: 6px;
  }
  .as-section-head {
    gap: 6px;
  }
  .as-section-head h2 {
    font-size: 0.9rem;
  }
  .as-view-switch button {
    padding: 2px 8px;
    font-size: 11px;
  }
  .as-empty {
    padding: 12px;
    font-size: 12px;
  }

  /* Dense 3-column table container */
  .as-table-wrap {
    gap: 0;
    border: 1px solid var(--line);
    border-radius: 9px;
    background: var(--sheet);
    overflow: hidden;
  }
  .as-table-head {
    display: grid;
    grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr) 74px;
    align-items: center;
    gap: 6px;
    padding: 5px 9px;
    background: var(--paper);
    border-bottom: 1px solid var(--line);
    font-size: 10.5px;
    font-weight: 600;
    color: var(--muted);
  }
  .as-th-right {
    text-align: right;
  }
  .as-agent-card {
    border: 0;
    border-top: 1px solid var(--line);
    border-radius: 0;
  }
  .as-table-head + .as-agent-card {
    border-top: 0;
  }
  .as-card-main {
    grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr) 74px;
    gap: 6px;
    padding: 7px 9px;
    align-items: center;
  }
  .as-col-loc {
    gap: 6px;
  }
  .as-live-dot {
    width: 7px;
    height: 7px;
    box-shadow: 0 0 0 2px var(--info-ring);
  }
  .as-loc-link {
    font-size: 12px;
    line-height: 1.25;
  }
  .as-book-name {
    font-size: 12px;
  }
  .as-ch-strong {
    font-size: 12px;
    display: block;
  }
  .as-mobile-sub-loc {
    display: block;
    font-size: 10.5px;
    line-height: 1.25;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .as-col-state {
    gap: 2px;
  }
  .as-state-top {
    flex-wrap: nowrap;
    gap: 3px;
  }
  .as-role-chip {
    font-size: 10px;
    padding: 0 4px;
    line-height: 1.45;
  }
  .as-wf-chip {
    font-size: 10px;
    padding: 0 4px;
    line-height: 1.45;
  }
  .as-state-bottom {
    font-size: 10.5px;
    line-height: 1.25;
    flex-wrap: nowrap;
  }
  .as-phase-text,
  .as-history-sub,
  .as-err-inline {
    font-size: 10.5px;
    display: block;
    min-width: 0;
    flex: 1;
  }
  .as-col-meta {
    gap: 4px;
  }
  .as-timer {
    font-size: 11px;
    padding-right: 0;
  }
  .as-meta-time {
    flex-direction: column;
    align-items: flex-end;
    gap: 0;
    padding-right: 0;
    font-size: 10px;
    line-height: 1.2;
  }
  .as-time-dur {
    color: var(--ink);
    font-weight: 600;
  }
  .as-time-rel {
    font-size: 9.5px;
    color: var(--muted);
  }
  .as-row-action-btn {
    padding: 3px 5px;
    min-width: 24px;
    height: 24px;
    justify-content: center;
  }
  .as-row-action-btn .ui-icon {
    width: 12px;
    height: 12px;
  }

  /* Mobile book groups */
  .as-book-groups {
    gap: 8px;
  }
  .as-book-group {
    padding: 0;
    border: 0;
    background: transparent;
    gap: 4px;
  }
  .as-group-head {
    font-size: 12.5px;
    padding: 0 2px;
  }

  /* Compact detail panel on mobile */
  .as-card-detail {
    padding: 9px 10px;
    gap: 8px;
  }
  .as-detail-mobile-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .as-detail-mobile-actions .as-btn-sm {
    font-size: 11.5px;
    padding: 4px 8px;
  }
  .as-detail-meta {
    gap: 4px 10px;
    font-size: 11px;
  }

  /* Recent filter bar */
  .as-history-head {
    align-items: stretch;
  }
  .as-history-controls {
    width: 100%;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    overflow: visible;
  }
  .as-filter-pills {
    flex-wrap: nowrap;
    flex: 0 1 auto;
    gap: 4px;
    padding-bottom: 0;
  }
  .as-filter-pills button {
    height: 30px;
    padding: 0 10px;
    font-size: 12px;
    line-height: 1;
  }
  .as-book-select {
    flex: 0 1 auto;
    min-width: 124px;
    max-width: 100%;
    height: 30px;
    font-size: 12px;
    line-height: 1.2;
    padding: 0 26px 0 10px;
    border-radius: 99px;
  }
}
</style>
