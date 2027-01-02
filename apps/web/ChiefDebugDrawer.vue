<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  api,
  roleNames,
  states,
  workflowKindNames,
  type DebugBundle,
  type DebugCallDetail,
  type DebugCallItem,
  type WorkflowGraph,
} from './client'
import UiIcon from './UiIcon.vue'
import RetryModelDialog from './RetryModelDialog.vue'

const props = defineProps<{
  bookId: string
  chapterId?: string
  focusGraphId?: string
}>()

const emit = defineEmits<{
  close: []
  retried: [graphId: string]
  openSettings: [tab: 'agents' | 'models']
}>()

const tab = ref<'workflows' | 'calls' | 'bindings'>('workflows')
const scope = ref<'chapter' | 'book'>('book')
const onlyFailed = ref(false)
const loading = ref(false)
const errorMsg = ref('')
const copyMsg = ref('')
const bundle = ref<DebugBundle | null>(null)
const expandedGraphId = ref(props.focusGraphId || '')
const expandedCallId = ref<number | null>(null)
const callDetails = ref<Record<number, DebugCallDetail>>({})
const loadingCallId = ref<number | null>(null)
const retryGraph = ref<WorkflowGraph | null>(null)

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

const filteredWorkflows = computed<WorkflowGraph[]>(() => {
  const list = bundle.value?.workflows ?? []
  if (!onlyFailed.value) return list
  return list.filter((g) => g.status === 'failed' || g.status === 'interrupted' || g.status === 'cancelled')
})

const filteredCalls = computed<DebugCallItem[]>(() => {
  const list = bundle.value?.calls ?? []
  if (!onlyFailed.value) return list
  return list.filter((c) => c.profile?.status === 'failed' || Boolean(c.profile?.error))
})

const failedCount = computed(() => {
  const wfFails = (bundle.value?.workflows ?? []).filter(
    (g) => g.status === 'failed' || g.status === 'interrupted',
  ).length
  const callFails = (bundle.value?.calls ?? []).filter(
    (c) => c.profile?.status === 'failed' || Boolean(c.profile?.error),
  ).length
  return Math.max(wfFails, callFails)
})

function fmtTime(ts?: number | null) {
  if (!ts) return '—'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fmtDur(ms?: number | null) {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return ''
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

function roleLabel(r: string) {
  return (roleNames as Record<string, string>)[r] ?? r
}

const nodeStatusLabels: Record<string, string> = {
  pending: '未执行',
  running: '执行中',
  done: '已完成',
  failed: '失败',
  skipped: '已跳过',
}

async function load() {
  if (!props.bookId) return
  loading.value = true
  errorMsg.value = ''
  try {
    const qs = new URLSearchParams({ limit: '40' })
    if (scope.value === 'chapter' && props.chapterId) {
      qs.set('chapter', props.chapterId)
    }
    const data = await api<DebugBundle>(`/books/${props.bookId}/debug?${qs}`)
    bundle.value = data
    if (props.focusGraphId && data.workflows.some((w) => w.id === props.focusGraphId)) {
      expandedGraphId.value = props.focusGraphId
    } else if (!expandedGraphId.value) {
      const firstFailed = data.workflows.find((w) => w.status === 'failed' || w.status === 'interrupted')
      expandedGraphId.value = firstFailed?.id ?? data.workflows[0]?.id ?? ''
    }
  } catch (e: any) {
    errorMsg.value = e?.message || '加载 Debug 诊断信息失败'
  } finally {
    loading.value = false
  }
}

watch(
  () => [props.bookId, props.chapterId, scope.value],
  () => void load(),
  { immediate: true },
)

watch(
  () => props.focusGraphId,
  (gid) => {
    if (gid) {
      tab.value = 'workflows'
      expandedGraphId.value = gid
      void load()
    }
  },
)

function toggleGraph(id: string) {
  expandedGraphId.value = expandedGraphId.value === id ? '' : id
}

function toggleCall(id: number) {
  expandedCallId.value = expandedCallId.value === id ? null : id
}

function jumpToCall(callId: number) {
  tab.value = 'calls'
  onlyFailed.value = false
  expandedCallId.value = callId
}

async function loadCallPayload(callId: number) {
  if (callDetails.value[callId] || loadingCallId.value === callId) return
  loadingCallId.value = callId
  try {
    const detail = await api<DebugCallDetail>(`/books/${props.bookId}/debug/calls/${callId}`)
    callDetails.value = { ...callDetails.value, [callId]: detail }
  } catch (e: any) {
    errorMsg.value = e?.message || '读取调用报文失败'
  } finally {
    loadingCallId.value = null
  }
}

function onRetried(graphId: string) {
  emit('retried', graphId)
  emit('close')
}

async function copyReport() {
  if (!bundle.value) return
  const report = {
    exportedAt: new Date().toISOString(),
    bookId: props.bookId,
    chapterId: props.chapterId || '',
    bindings: bundle.value.bindings,
    failedWorkflows: bundle.value.workflows
      .filter((w) => w.status !== 'done')
      .slice(0, 10)
      .map((w) => ({
        id: w.id,
        kind: w.kind,
        status: w.status,
        chapterTitle: w.chapterTitle,
        created: fmtTime(w.created),
        summary: w.summary,
        nodes: w.nodes.map((n) => ({
          nodeKey: n.nodeKey,
          role: n.role,
          status: n.status,
          error: n.error,
          callIds: n.callIds,
          _error: n.result?._error,
        })),
      })),
    recentCalls: bundle.value.calls.slice(0, 15).map((c) => ({
      id: c.id,
      run: c.run,
      role: c.role,
      chapterTitle: c.chapterTitle,
      profile: c.profile,
      instructionsLen: c.instructionsLen,
      materialLen: c.materialLen,
      toolsCount: c.tools.length,
    })),
  }
  try {
    await navigator.clipboard.writeText(JSON.stringify(report, null, 2))
    copyMsg.value = '已复制诊断 JSON'
    setTimeout(() => (copyMsg.value = ''), 2400)
  } catch {
    errorMsg.value = '剪贴板不可用，请手动展开条目复制'
  }
}

function canRetry(g: WorkflowGraph) {
  return (
    retryableKinds.has(g.kind) &&
    (g.status === 'failed' || g.status === 'cancelled' || g.status === 'interrupted')
  )
}
</script>

<template>
  <section class="v2-debug-drawer" aria-label="主编 Debug 诊断台">
    <div class="v2-debug-toolbar">
      <div class="v2-scope-switch">
        <button type="button" :class="{ active: scope === 'book' }" @click="scope = 'book'">
          全书
        </button>
        <button
          v-if="chapterId"
          type="button"
          :class="{ active: scope === 'chapter' }"
          @click="scope = 'chapter'"
        >
          本章
        </button>
      </div>
      <div class="v2-debug-toolbar-ops">
        <button type="button" class="v2-mini-btn" :disabled="loading" @click="load">
          <UiIcon name="reset" />{{ loading ? '刷新中…' : '刷新' }}
        </button>
        <button type="button" class="v2-mini-btn" :disabled="!bundle" @click="copyReport">
          <UiIcon name="copy" />{{ copyMsg || '复制诊断' }}
        </button>
      </div>
    </div>

    <div class="v2-debug-tabs">
      <button type="button" :class="{ active: tab === 'workflows' }" @click="tab = 'workflows'">
        工作流 ({{ bundle?.workflows.length ?? 0 }})
      </button>
      <button type="button" :class="{ active: tab === 'calls' }" @click="tab = 'calls'">
        调用日志 ({{ bundle?.calls.length ?? 0 }})
      </button>
      <button type="button" :class="{ active: tab === 'bindings' }" @click="tab = 'bindings'">
        模型绑定
      </button>
      <label v-if="tab !== 'bindings'" class="v2-debug-filter-check">
        <input v-model="onlyFailed" type="checkbox" />
        <span>仅失败{{ failedCount ? ` (${failedCount})` : '' }}</span>
      </label>
    </div>

    <div v-if="errorMsg" class="v2-banner v2-banner-err">{{ errorMsg }}</div>

    <div class="v2-debug-body">
      <!-- Tab 1: Workflows -->
      <template v-if="tab === 'workflows'">
        <div v-if="!filteredWorkflows.length" class="v2-empty">
          {{ onlyFailed ? '当前范围内没有失败的工作流记录。' : '暂无工作流执行记录。' }}
        </div>
        <article
          v-for="g in filteredWorkflows"
          :key="g.id"
          class="v2-dbg-card"
          :class="['dbg-st-' + g.status]"
        >
          <header class="v2-dbg-card-head" @click="toggleGraph(g.id)">
            <div class="v2-dbg-card-title">
              <UiIcon :name="expandedGraphId === g.id ? 'chevron-down' : 'chevron-right'" />
              <strong>{{ workflowKindNames[g.kind] ?? g.kind }}</strong>
              <span class="wf-badge" :class="'badge-' + g.status">{{ states[g.status] ?? g.status }}</span>
            </div>
            <div class="v2-dbg-card-meta">
              <span v-if="g.chapterTitle">{{ g.chapterTitle }}</span>
              <span>{{ fmtTime(g.created) }}</span>
            </div>
          </header>

          <div v-if="g.summary?.error" class="v2-dbg-err-box">
            <div class="v2-dbg-err-title">
              <strong>失败原因</strong>
              <span v-if="g.summary.failedNodeLabel"> · {{ g.summary.failedNodeLabel }}</span>
            </div>
            <pre class="v2-dbg-err-pre">{{ g.summary.error }}</pre>
          </div>

          <div v-if="canRetry(g)" class="v2-dbg-card-actions">
            <button
              type="button"
              class="primary v2-mini-btn"
              @click.stop="retryGraph = g"
            >
              <UiIcon name="reset" />重新执行此工作流
            </button>
          </div>

          <div v-if="expandedGraphId === g.id" class="v2-dbg-nodes">
            <div
              v-for="n in g.nodes"
              :key="n.nodeKey"
              class="v2-dbg-node"
              :class="'node-' + n.status"
            >
              <div class="v2-dbg-node-top">
                <span class="v2-dbg-node-key">{{ n.label }}</span>
                <span class="v2-dbg-node-role">{{ roleLabel(n.role) }}</span>
                <span v-if="n.startedAt && n.finishedAt" class="v2-muted">
                  {{ fmtDur(n.finishedAt - n.startedAt) }}
                </span>
                <span class="state-chip" :data-state="n.status">{{ nodeStatusLabels[n.status] ?? n.status }}</span>
              </div>
              <div v-if="n.error" class="v2-dbg-node-err">{{ n.error }}</div>
              <pre v-if="n.result?._error" class="wf-json">{{ JSON.stringify(n.result._error, null, 2) }}</pre>
              <div v-if="n.callIds?.length" class="v2-dbg-call-links">
                <span>关联模型调用：</span>
                <button
                  v-for="cid in n.callIds"
                  :key="cid"
                  type="button"
                  class="v2-mini-btn"
                  @click="jumpToCall(cid)"
                >
                  Call #{{ cid }}
                </button>
              </div>
            </div>
          </div>
        </article>
      </template>

      <!-- Tab 2: LLM Calls -->
      <template v-else-if="tab === 'calls'">
        <div v-if="!filteredCalls.length" class="v2-empty">
          {{ onlyFailed ? '当前范围内没有失败的模型调用记录。' : '暂无模型调用日志。' }}
        </div>
        <article
          v-for="c in filteredCalls"
          :key="c.id"
          class="v2-dbg-card"
          :class="{ 'dbg-st-failed': c.profile?.status === 'failed' || Boolean(c.profile?.error) }"
        >
          <header class="v2-dbg-card-head" @click="toggleCall(c.id)">
            <div class="v2-dbg-card-title">
              <UiIcon :name="expandedCallId === c.id ? 'chevron-down' : 'chevron-right'" />
              <strong>#{{ c.id }} · {{ roleLabel(c.role) }}</strong>
              <span v-if="c.profile?.stepLabel" class="v2-muted">{{ c.profile.stepLabel }}</span>
              <span
                class="state-chip"
                :data-state="c.profile?.status || (c.profile?.error ? 'failed' : 'done')"
              >
                {{ states[c.profile?.status || 'done'] ?? c.profile?.status ?? '已完成' }}
              </span>
            </div>
            <div class="v2-dbg-card-meta">
              <span>{{ c.profile?.model || '—' }}</span>
              <span v-if="c.profile?.protocol">{{ c.profile.protocol }}</span>
              <span v-if="c.profile?.durationMs !== undefined">{{ fmtDur(c.profile.durationMs) }}</span>
              <span v-if="c.profile?.startedAt">{{ fmtTime(c.profile.startedAt) }}</span>
            </div>
          </header>

          <div v-if="c.profile?.error" class="v2-dbg-err-box">
            <pre class="v2-dbg-err-pre">{{ c.profile.error }}</pre>
            <div v-if="c.profile.errorCode || c.profile.errorCause" class="v2-muted">
              <span v-if="c.profile.errorCode">code: {{ c.profile.errorCode }}</span>
              <span v-if="c.profile.errorCause"> · cause: {{ c.profile.errorCause }}</span>
            </div>
          </div>

          <div v-if="expandedCallId === c.id" class="v2-dbg-call-detail">
            <dl class="v2-dbg-kv">
              <dt>网关</dt>
              <dd>{{ c.profile?.gatewayUrl || '—' }}</dd>
              <dt>参数</dt>
              <dd>
                思考 {{ c.profile?.thinkingLevel ?? '—' }} · maxTokens {{ c.profile?.maxTokens ?? '—' }} · 超时
                {{ c.profile?.timeoutSec ?? '—' }}s
              </dd>
              <dt>报文体积</dt>
              <dd>
                System {{ c.instructionsLen.toLocaleString() }} 字 · Input {{ c.materialLen.toLocaleString() }} 字
                <template v-if="c.profile?.thinkingChars || c.profile?.outputChars">
                  · 思考 {{ c.profile.thinkingChars ?? 0 }} / 输出 {{ c.profile.outputChars ?? 0 }} 字
                </template>
              </dd>
              <dt v-if="c.profile?.usage?.totalTokens">Tokens</dt>
              <dd v-if="c.profile?.usage?.totalTokens">
                输入 {{ c.profile.usage.input }} · 输出 {{ c.profile.usage.output }} · 总计
                {{ c.profile.usage.totalTokens }}
              </dd>
            </dl>

            <div v-if="Array.isArray(c.profile?.activityEvents) && c.profile.activityEvents.length" class="v2-dbg-events">
              <strong>Pi 执行轨迹（{{ c.profile.activityEvents.length }}）</strong>
              <ul>
                <li v-for="(ev, idx) in c.profile.activityEvents" :key="idx">
                  <span class="v2-muted">{{ fmtTime(ev.at) }}</span>
                  <span class="v2-dbg-ev-kind">[{{ ev.kind }}]</span>
                  <span>{{ ev.text }}</span>
                </li>
              </ul>
            </div>

            <div v-if="c.tools?.length" class="v2-dbg-events">
              <strong>工具调用（{{ c.tools.length }}）</strong>
              <ul>
                <li v-for="(t, idx) in c.tools" :key="idx">
                  <strong>{{ t.toolName }}</strong>
                  <span v-if="t.isError" class="v2-sev-crit">失败</span>
                  <span class="v2-muted">{{ t.summary }}</span>
                </li>
              </ul>
            </div>

            <pre v-if="c.profile?.errorStack" class="wf-json">{{ c.profile.errorStack }}</pre>

            <div class="v2-dbg-payload-ops">
              <button
                type="button"
                class="v2-mini-btn"
                :disabled="loadingCallId === c.id"
                @click="loadCallPayload(c.id)"
              >
                <UiIcon name="eye" />
                {{
                  loadingCallId === c.id
                    ? '载入中…'
                    : callDetails[c.id]
                      ? '已载入原始报文'
                      : '查看原始 Prompt / Payload'
                }}
              </button>
            </div>

            <div v-if="callDetails[c.id]" class="v2-dbg-raw">
              <details>
                <summary>System Prompt（{{ callDetails[c.id].instructions.length }} 字）</summary>
                <pre class="wf-json">{{ callDetails[c.id].instructions }}</pre>
              </details>
              <details>
                <summary>Input Material（{{ callDetails[c.id].material.length }} 字）</summary>
                <pre class="wf-json">{{ callDetails[c.id].material }}</pre>
              </details>
            </div>
          </div>
        </article>
      </template>

      <!-- Tab 3: Role Bindings -->
      <template v-else>
        <div class="v2-dbg-bindings">
          <div v-for="b in bundle?.bindings ?? []" :key="b.role" class="v2-dbg-bind-row">
            <div class="v2-dbg-bind-top">
              <strong>{{ roleLabel(b.role) }}</strong>
              <span class="state-chip" :data-state="b.bound ? 'ready' : 'failed'">
                {{ b.bound ? b.modelId : '未绑定' }}
              </span>
            </div>
            <div v-if="b.bound" class="v2-dbg-card-meta">
              <span>{{ b.gatewayName }} ({{ b.protocol }})</span>
              <span>思考: {{ b.thinkingLevel }}</span>
              <span v-if="b.timeoutSec">超时: {{ b.timeoutSec }}s</span>
              <span v-if="b.maxTokens">maxTokens: {{ b.maxTokens }}</span>
            </div>
            <div v-if="b.bound" class="v2-dbg-url">{{ b.gatewayUrl }}</div>
          </div>
          <button
            type="button"
            class="v2-mini-btn"
            style="justify-self: start; margin-top: 4px"
            @click="emit('openSettings', 'models')"
          >
            <UiIcon name="sliders" />前往模型与超时设置
          </button>
        </div>
      </template>
    </div>
  </section>
  <RetryModelDialog
    v-if="retryGraph"
    :path="`/books/${bookId}/workflows/${retryGraph.id}`"
    :task="workflowKindNames[retryGraph.kind] ?? retryGraph.kind"
    @retried="onRetried"
    @close="retryGraph = null"
  />
</template>

<style>
/* Chief Topbar Debug Button & Debug Diagnostics Drawer */
.v2-chief-topbar-ops {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.v2-debug-toggle-btn {
  padding: 3px 9px;
  font-size: 12px;
  gap: 4px;
  white-space: nowrap;
  border-radius: 7px;
}
.v2-debug-toggle-btn .ui-icon {
  width: 14px;
  height: 14px;
}
.v2-debug-toggle-btn.has-errors:not(.active) {
  border-color: var(--err-border);
  color: var(--err-ink);
  background: var(--err-soft-bg);
}
.v2-debug-toggle-btn.active {
  background: var(--primary-bg);
  border-color: var(--primary-border);
  color: var(--primary-ink);
}
.v2-debug-err-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--danger-solid);
  color: #fff;
  font-size: 10.5px;
  font-weight: 700;
}
.v2-debug-drawer {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  gap: 8px;
}
.v2-debug-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.v2-debug-toolbar-ops {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.v2-debug-toolbar-ops button {
  white-space: nowrap;
}
.v2-debug-tabs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--line);
}
.v2-debug-tabs > button {
  padding: 3px 9px;
  font-size: 12px;
  border-radius: 999px;
  white-space: nowrap;
}
.v2-debug-tabs > button.active {
  background: var(--primary-bg);
  border-color: var(--primary-border);
  color: var(--primary-ink);
}
.v2-debug-filter-check {
  margin: 0 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--muted);
  cursor: pointer;
  white-space: nowrap;
}
.v2-debug-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-right: 2px;
}
.v2-dbg-card {
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--sheet);
  padding: 8px 10px;
  display: grid;
  gap: 7px;
  font-size: 12.5px;
}
.v2-dbg-card.dbg-st-failed,
.v2-dbg-card.dbg-st-interrupted {
  border-color: var(--err-border);
}
.v2-dbg-card-head {
  display: grid;
  gap: 3px;
  cursor: pointer;
}
.v2-dbg-card-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}
.v2-dbg-card-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11.5px;
  color: var(--muted);
}
.v2-dbg-err-box {
  padding: 7px 9px;
  border-radius: 6px;
  background: var(--err-bg);
  border: 1px solid var(--err-border);
  color: var(--err-ink);
  display: grid;
  gap: 4px;
}
.v2-dbg-err-title {
  font-size: 11.5px;
}
.v2-dbg-err-pre {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
}
.v2-dbg-card-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.v2-dbg-nodes {
  display: grid;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--line);
}
.v2-dbg-node {
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--paper);
  border: 1px solid var(--line);
  display: grid;
  gap: 4px;
}
.v2-dbg-node.node-failed {
  border-color: var(--err-border);
}
.v2-dbg-node-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  font-size: 12px;
}
.v2-dbg-node-key {
  font-weight: 600;
  flex: 1;
  min-width: 120px;
}
.v2-dbg-node-role {
  font-size: 11px;
  color: var(--muted);
}
.v2-dbg-node-err {
  color: var(--err-ink);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}
.v2-dbg-call-links {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  font-size: 11.5px;
  color: var(--muted);
}
.v2-dbg-call-detail {
  display: grid;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--line);
}
.v2-dbg-kv {
  margin: 0;
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 10px;
  font-size: 12px;
}
.v2-dbg-kv dt {
  color: var(--muted);
}
.v2-dbg-kv dd {
  margin: 0;
  word-break: break-all;
}
.v2-dbg-events {
  display: grid;
  gap: 4px;
  font-size: 11.5px;
}
.v2-dbg-events ul {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 3px;
  max-height: 180px;
  overflow-y: auto;
}
.v2-dbg-events li {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  padding: 3px 6px;
  border-radius: 5px;
  background: var(--paper);
}
.v2-dbg-ev-kind {
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  color: var(--accent);
}
.v2-dbg-payload-ops {
  display: flex;
  gap: 6px;
}
.v2-dbg-raw {
  display: grid;
  gap: 6px;
}
.v2-dbg-raw details {
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 5px 8px;
  background: var(--paper);
}
.v2-dbg-bindings {
  display: grid;
  gap: 7px;
}
.v2-dbg-bind-row {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--sheet);
  border: 1px solid var(--line);
  display: grid;
  gap: 4px;
  font-size: 12.5px;
}
.v2-dbg-bind-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.v2-dbg-url {
  font-size: 11px;
  color: var(--muted);
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  word-break: break-all;
}
.layout[data-paper-theme='night'] .v2-dbg-err-box {
  background: rgba(186, 68, 56, 0.18);
  border-color: rgba(186, 68, 56, 0.4);
  color: #f3a197;
}
.layout[data-paper-theme='night'] .v2-dbg-node-err,
.layout[data-paper-theme='night'] .wf-node-err-full {
  color: #f3a197;
}
.layout[data-paper-theme='night'] .v2-debug-toggle-btn.has-errors:not(.active) {
  background: rgba(186, 68, 56, 0.2);
  border-color: rgba(240, 149, 139, 0.45);
  color: #f3a197;
}
</style>
