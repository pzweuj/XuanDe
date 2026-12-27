<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { browserHeaders } from './browserGateway'
import {
  api,
  apiGetDedup,
  decisionCategoryNames,
  decisionScopeNames,
  type ChiefMessage,
  type EditorialDecision,
  type WorkflowGraph,
} from './client'
import UiIcon from './UiIcon.vue'
import WorkflowTraceCard from './WorkflowTraceCard.vue'

const props = defineProps<{
  bookId: string
  chapterId?: string
  chapterTitle?: string
  activeGraphId?: string
  readonly?: boolean
}>()

const emit = defineEmits<{
  graphDispatched: [graphId: string]
  workflowDone: [graph: WorkflowGraph]
  workflowFailed: [graph: WorkflowGraph]
  bookChanged: []
  openDebug: [graphId?: string]
  openDecisions: []
  openRevision: [graph: WorkflowGraph]
  failedCountChanged: [count: number]
}>()

const scope = ref<'chapter' | 'book'>(props.chapterId ? 'chapter' : 'book')
const messages = ref<ChiefMessage[]>([])
const decisions = ref<EditorialDecision[]>([])
const recentGraphs = ref<WorkflowGraph[]>([])
const wfRefreshTick = ref(0)
const showDecisions = ref(false)
const input = ref('')
const inputEl = ref<HTMLTextAreaElement>()
const sending = ref(false)
const streamingText = ref('')
const liveTools = ref<string[]>([])
const errorMsg = ref('')
const listEl = ref<HTMLDivElement>()

const quickPrompts = [
  { label: '查前文伏笔', text: '帮我查一下前几章留下的关键伏笔和道具流转，有没有遗漏未回收的线索？' },
  {
    label: '资产去重合并',
    text: '请先盘点全书的人物卡与词条百科，深度评估是否存在因名称微调形成的重复资产，按「高置信度重复」和「疑似待确认」列出合并建议方案，等我确认后再执行合并。',
  },
  { label: '记长期规则', text: '记住一条全书长期规范：对话尽量克制留白，减少心理独白与 AI 腔。' },
  { label: '优化本章分镜', text: '结合前文正史与本章小纲，帮我检查并补充本章的细节分镜卡片。' },
  { label: '派发 AI 复审', text: '请立即对当前章节正文派发一次连续性与文学 AI 复审，把问题挂载到批注轨道。' },
]

// Manual decision composer
const newDecScope = ref<'book' | 'volume' | 'chapter'>('book')
const newDecCategory = ref<EditorialDecision['category']>('constraint')
const newDecContent = ref('')

const scopeId = computed(() => (scope.value === 'chapter' ? props.chapterId || '' : ''))
const activeDecisions = computed(() => decisions.value.filter((d) => d.status === 'active'))
const chapterGraphs = computed(() =>
  props.chapterId
    ? recentGraphs.value.filter((g) => g.chapter === props.chapterId)
    : recentGraphs.value,
)
const activeChapterGraph = computed(
  () => chapterGraphs.value.find((g) => g.status === 'running' || g.status === 'queued') ?? null,
)
const graphById = computed(() => new Map(chapterGraphs.value.map((g) => [g.id, g])))
const displayedGraphId = computed(() => {
  if (activeChapterGraph.value) return activeChapterGraph.value.id
  if (props.activeGraphId) {
    const known = graphById.value.get(props.activeGraphId)
    if (!known || !props.chapterId || known.chapter === props.chapterId) {
      return props.activeGraphId
    }
  }
  return chapterGraphs.value[0]?.id || ''
})
const isDisplayedGraphActive = computed(() => {
  if (!displayedGraphId.value) return false
  const g = graphById.value.get(displayedGraphId.value)
  if (g) return g.status === 'running' || g.status === 'queued'
  return displayedGraphId.value === props.activeGraphId
})

async function scrollBottom() {
  await nextTick()
  if (listEl.value) listEl.value.scrollTop = listEl.value.scrollHeight
}

async function loadMessages() {
  if (!props.bookId) return
  try {
    const qs = new URLSearchParams({ scope: scope.value, scopeId: scopeId.value })
    messages.value = await api<ChiefMessage[]>(`/books/${props.bookId}/chief/messages?${qs}`)
    await scrollBottom()
  } catch {
    // ignore load errors
  }
}

async function loadDecisions() {
  if (!props.bookId) return
  try {
    decisions.value = await api<EditorialDecision[]>(`/books/${props.bookId}/decisions`)
  } catch {
    // ignore
  }
}

async function loadRecentGraphs(force = false) {
  if (!props.bookId) return
  const targetBook = props.bookId
  const targetChapter = props.chapterId ?? ''
  try {
    const qs = targetChapter ? `?chapter=${encodeURIComponent(targetChapter)}&compact=1` : '?compact=1'
    const path = `/books/${targetBook}/workflows${qs}`
    const list = force ? await api<WorkflowGraph[]>(path) : await apiGetDedup<WorkflowGraph[]>(path)
    if (props.bookId !== targetBook || (props.chapterId ?? '') !== targetChapter) return
    recentGraphs.value = targetChapter ? list.filter((g) => g.chapter === targetChapter) : list
    const fails = recentGraphs.value.filter(
      (g) => g.status === 'failed' || g.status === 'interrupted',
    ).length
    emit('failedCountChanged', fails)
  } catch {
    // ignore
  }
}

watch(
  () => props.activeGraphId,
  (gid) => {
    if (gid) {
      void loadRecentGraphs(true)
    }
  },
)

watch(
  () => props.bookId,
  () => {
    void loadDecisions()
  },
  { immediate: true },
)

watch(
  () => [props.bookId, props.chapterId],
  () => {
    recentGraphs.value = []
    void loadRecentGraphs()
  },
  { immediate: true },
)

watch(
  () => [props.bookId, props.chapterId, scope.value],
  () => {
    if (!props.chapterId && scope.value === 'chapter') scope.value = 'book'
    void loadMessages()
  },
  { immediate: true },
)

function syncComposerHeight() {
  const el = inputEl.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.max(44, Math.min(132, el.scrollHeight))}px`
}

function useQuickPrompt(text: string) {
  input.value = text
  void nextTick(syncComposerHeight)
}

function handleWorkflowDone(g: WorkflowGraph) {
  void loadRecentGraphs(true)
  emit('workflowDone', g)
}

function handleWorkflowFailed(g: WorkflowGraph) {
  void loadRecentGraphs(true)
  emit('workflowFailed', g)
}

function handleWorkflowRetried(gid: string) {
  emit('graphDispatched', gid)
  void loadRecentGraphs(true)
}

let chatAbortController: AbortController | null = null

function abortActiveChat() {
  if (chatAbortController) {
    chatAbortController.abort()
    chatAbortController = null
  }
}

onBeforeUnmount(() => {
  abortActiveChat()
})

async function sendMessage() {
  const msg = input.value.trim()
  if (!msg || sending.value || !props.bookId) return
  const reqBookId = props.bookId
  const reqScope = scope.value
  const reqScopeId = scopeId.value
  const reqSessionKey = `${reqBookId}:${reqScope}:${reqScopeId}`
  const isSameSession = () => `${props.bookId}:${scope.value}:${scopeId.value}` === reqSessionKey

  errorMsg.value = ''
  sending.value = true
  input.value = ''
  void nextTick(syncComposerHeight)
  streamingText.value = ''
  liveTools.value = []

  abortActiveChat()
  const ac = new AbortController()
  chatAbortController = ac

  // Optimistic local author bubble
  const tempId = 'temp_' + Date.now()
  messages.value.push({
    id: tempId,
    scope: reqScope,
    scopeId: reqScopeId,
    role: 'author',
    content: msg,
    workflowId: '',
    actions: [],
    created: Date.now(),
  })
  await scrollBottom()

  try {
    const resp = await fetch(`/api/books/${reqBookId}/chief/chat`, {
      method: 'POST',
      signal: ac.signal,
      headers: {
        ...await browserHeaders(),
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        scope: reqScope,
        scopeId: reqScopeId,
        message: msg,
        stream: true,
      }),
    })
    if (resp.status === 401) {
      window.dispatchEvent(new Event('signed-out'))
      throw new Error('登录状态已失效，请重新登录')
    }
    if (!resp.ok || !resp.body) {
      const errData = await resp.json().catch(() => ({}))
      throw new Error(errData.error || `主编对话请求失败（HTTP ${resp.status}）`)
    }
    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const lines = buf.split('\n\n')
      buf = lines.pop() ?? ''
      for (const block of lines) {
        const dataLine = block
          .split('\n')
          .find((l) => l.startsWith('data: '))
        if (!dataLine) continue
        let evt: any
        try {
          evt = JSON.parse(dataLine.slice(6))
        } catch {
          continue
        }
        if (!isSameSession()) continue
        if (evt.type === 'delta') {
          streamingText.value += evt.delta
          void scrollBottom()
        } else if (evt.type === 'tool') {
          liveTools.value.push(evt.tool)
        } else if (evt.type === 'done') {
          messages.value = messages.value.filter((m) => m.id !== tempId)
          if (evt.authorMessage) messages.value.push(evt.authorMessage)
          if (evt.chiefMessage) messages.value.push(evt.chiefMessage)
          streamingText.value = ''
          if (evt.workflowId) emit('graphDispatched', evt.workflowId)
          if (Array.isArray(evt.actions) && evt.actions.length) {
            void loadDecisions()
            emit('bookChanged')
          }
          await scrollBottom()
        } else if (evt.type === 'error') {
          throw new Error(evt.error || '主编回复失败')
        }
      }
    }
  } catch (e: any) {
    if (e?.name === 'AbortError' || ac.signal.aborted) {
      if (isSameSession()) errorMsg.value = '已中止本次主编回复'
    } else if (isSameSession()) {
      errorMsg.value = e?.message || '主编回复失败'
    }
  } finally {
    if (chatAbortController === ac) chatAbortController = null
    sending.value = false
    streamingText.value = ''
    liveTools.value = []
  }
}

async function addDecision() {
  if (!newDecContent.value.trim()) return
  try {
    await api(`/books/${props.bookId}/decisions`, 'POST', {
      scope: newDecScope.value,
      scopeId: newDecScope.value === 'chapter' ? props.chapterId || '' : '',
      category: newDecCategory.value,
      content: newDecContent.value.trim(),
    })
    newDecContent.value = ''
    await loadDecisions()
  } catch (e: any) {
    errorMsg.value = e?.message || '保存决议失败'
  }
}

async function toggleDecisionStatus(d: EditorialDecision) {
  await api(`/books/${props.bookId}/decisions/${d.id}`, 'PATCH', {
    status: d.status === 'active' ? 'superseded' : 'active',
  })
  await loadDecisions()
}

async function deleteDecision(d: EditorialDecision) {
  await api(`/books/${props.bookId}/decisions/${d.id}`, 'DELETE')
  await loadDecisions()
}

function prefillPrompt(text: string, targetScope?: 'chapter' | 'book') {
  if (targetScope === 'chapter' && props.chapterId) scope.value = 'chapter'
  else if (targetScope === 'book') scope.value = 'book'
  input.value = text
  void nextTick(() => {
    syncComposerHeight()
    inputEl.value?.focus()
  })
}

async function sendPrompt(text: string, targetScope?: 'chapter' | 'book') {
  const clean = text.trim()
  if (!clean) return
  if (targetScope === 'chapter' && props.chapterId) scope.value = 'chapter'
  else if (targetScope === 'book') scope.value = 'book'
  if (sending.value || props.readonly) {
    prefillPrompt(clean, targetScope)
    return
  }
  await nextTick()
  input.value = clean
  await sendMessage()
}

function refresh() {
  wfRefreshTick.value++
  void loadMessages()
  void loadDecisions()
  void loadRecentGraphs(true)
}

defineExpose({ prefillPrompt, sendPrompt, refresh })
</script>

<template>
  <section class="v2-chief-chat" aria-label="主编全书对话副驾">
    <header class="v2-chief-head">
      <div class="v2-scope-switch">
        <button
          v-if="chapterId"
          type="button"
          :class="{ active: scope === 'chapter' }"
          @click="scope = 'chapter'"
        >
          本章对话
        </button>
        <button type="button" :class="{ active: scope === 'book' }" @click="scope = 'book'">
          全书对话
        </button>
      </div>
      <button type="button" class="v2-mini-btn" @click="showDecisions = !showDecisions">
        <UiIcon name="bookmark" />决议账本 ({{ activeDecisions.length }})
      </button>
    </header>

    <!-- Collapsible Editorial Decisions Drawer -->
    <div v-if="showDecisions" class="v2-decisions-drawer">
      <div class="v2-dec-head">
        <strong>编辑部决议账本（跨轮自动生效）</strong>
        <div class="v2-dec-head-ops">
          <button
            type="button"
            class="v2-mini-btn"
            title="前往「作品设定 → 编辑部决议」完整管理"
            @click="emit('openDecisions')"
          >
            完整管理
          </button>
          <button type="button" class="v2-icon-btn" @click="showDecisions = false">
            <UiIcon name="x" />
          </button>
        </div>
      </div>
      <form v-if="!readonly" class="v2-dec-form" @submit.prevent="addDecision">
        <select v-model="newDecScope" aria-label="决议作用域">
          <option value="book">全书</option>
          <option v-if="chapterId" value="chapter">本章</option>
        </select>
        <select v-model="newDecCategory" aria-label="决议类型">
          <option value="tone">文风基调</option>
          <option value="plot_lock">剧情锁定</option>
          <option value="constraint">创作约束</option>
          <option value="character_rule">人物规范</option>
        </select>
        <input
          v-model="newDecContent"
          type="text"
          placeholder="输入长期规则，如：主角对话冷硬、少用反问句…"
          aria-label="新增决议内容"
        />
        <button type="submit" class="primary v2-mini-btn">记录</button>
      </form>
      <div v-if="!decisions.length" class="v2-muted">
        暂无决议。对话中定下的长期规范也会由主编自动记入此处。
      </div>
      <ul v-else class="v2-dec-list">
        <li v-for="d in decisions" :key="d.id" :class="{ superseded: d.status === 'superseded' }">
          <span class="v2-dec-tag">{{ decisionScopeNames[d.scope] }} · {{ decisionCategoryNames[d.category] }}</span>
          <span class="v2-dec-text">{{ d.content }}</span>
          <div v-if="!readonly" class="v2-dec-ops">
            <button type="button" class="v2-mini-btn" @click="toggleDecisionStatus(d)">
              {{ d.status === 'active' ? '作废' : '恢复' }}
            </button>
            <button type="button" class="v2-icon-btn" title="删除" @click="deleteDecision(d)">
              <UiIcon name="trash" />
            </button>
          </div>
        </li>
      </ul>
    </div>

    <!-- Active / Latest Chapter DAG Workflow Trace Card pinned at top -->
    <WorkflowTraceCard
      v-if="displayedGraphId"
      :book-id="bookId"
      :graph-id="displayedGraphId"
      :initial-graph="graphById.get(displayedGraphId)"
      :compact="!isDisplayedGraphActive"
      :refresh-tick="wfRefreshTick"
      @done="handleWorkflowDone"
      @failed="handleWorkflowFailed"
      @retried="handleWorkflowRetried"
      @open-debug="(gid) => emit('openDebug', gid)"
      @open-revision="(g) => emit('openRevision', g)"
    />

    <div v-if="errorMsg" class="v2-banner v2-banner-err">{{ errorMsg }}</div>

    <!-- Multi-turn Chat Feed -->
    <div ref="listEl" class="v2-chat-feed">
      <div v-if="!messages.length && !sending" class="v2-chat-welcome">
        <p><strong>主编指挥台 · 全书大脑已就绪</strong></p>
        <p class="v2-muted">
          直接用自然语言指挥编辑部：查证前文伏笔、修改某章小纲/分镜、沉淀全书长期规则，或召回 AI 复审。
        </p>
        <div v-if="!readonly" class="v2-chief-quick-chips">
          <button
            v-for="qp in quickPrompts"
            :key="qp.label"
            type="button"
            class="v2-chief-quick-chip"
            @click="useQuickPrompt(qp.text)"
          >
            {{ qp.label }}
          </button>
        </div>
      </div>

      <div
        v-for="m in messages"
        :key="m.id"
        class="v2-chat-msg"
        :class="'role-' + m.role"
      >
        <div class="v2-chat-bubble">
          <div class="v2-chat-text">{{ m.content }}</div>
          <div v-if="m.actions && m.actions.length" class="v2-chat-actions">
            <span v-for="(act, idx) in m.actions" :key="idx" class="v2-action-pill">
              {{
                act.type === 'decision'
                  ? `✓ 已记入决议：${act.content}`
                  : act.type === 'storyboard_updated'
                    ? `✓ 已同步分镜（${act.chapterTitle}）`
                    : act.type === 'outline_updated'
                      ? `✓ 已更新小纲（${act.chapterTitle}）`
                      : act.type === 'characters_merged'
                        ? `✓ 已合并人物：${act.finalName} ← ${(act.absorbedNames || []).join('、')}`
                        : act.type === 'lore_merged'
                          ? `✓ 已合并词条：${act.finalTitle} ← ${(act.absorbedTitles || []).join('、')}`
                          : `✓ 已派发协作任务`
              }}
            </span>
          </div>
          <WorkflowTraceCard
            v-if="m.workflowId && m.workflowId !== displayedGraphId"
            :book-id="bookId"
            :graph-id="m.workflowId"
            :initial-graph="graphById.get(m.workflowId)"
            compact
            :refresh-tick="wfRefreshTick"
            @done="handleWorkflowDone"
            @failed="handleWorkflowFailed"
            @retried="handleWorkflowRetried"
            @open-debug="(gid) => emit('openDebug', gid)"
            @open-revision="(g) => emit('openRevision', g)"
          />
        </div>
      </div>

      <div v-if="sending" class="v2-chat-msg role-chief">
        <div class="v2-chat-bubble">
          <div v-if="liveTools.length" class="v2-live-tools">
            <span v-for="(t, i) in liveTools" :key="i" class="v2-tool-pill">⚙ {{ t }}</span>
          </div>
          <div class="v2-chat-text">{{ streamingText || '主编正在思考与查证…' }}</div>
        </div>
      </div>
    </div>

    <form class="v2-chat-composer" @submit.prevent="!readonly && sendMessage()">
      <textarea
        ref="inputEl"
        v-model="input"
        rows="1"
        :disabled="readonly"
        :placeholder="
          readonly
            ? '当前作品已锁定（只读模式），解锁后可向主编发送指令…'
            : scope === 'chapter'
              ? '向主编发本章指令…'
              : '向主编发全书指令…'
        "
        aria-label="主编对话输入"
        @input="syncComposerHeight"
        @keydown.ctrl.enter.prevent="!readonly && sendMessage()"
        @keydown.meta.enter.prevent="!readonly && sendMessage()"
      />
      <button
        v-if="sending"
        type="button"
        class="v2-chat-send-btn"
        @click="abortActiveChat"
      >
        <UiIcon name="stop" />停止
      </button>
      <button v-else type="submit" class="primary v2-chat-send-btn" :disabled="readonly || !input.trim()">
        <UiIcon name="send" />发送
      </button>
    </form>
  </section>
</template>
