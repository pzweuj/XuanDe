<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api, type McpStatusSnapshot } from './client'
import UiIcon from './UiIcon.vue'

const emit = defineEmits<{
  notice: [message: string]
  changed: []
  switchTab: [tab: 'agents' | 'models' | 'mcp' | 'migration']
}>()

const status = ref<McpStatusSnapshot>({
  keys: [],
  sessions: [],
  workers: [],
  pendingTasks: [],
  endpointPath: '/mcp',
  bridgePath: '/api/mcp/bridge',
  bridgeScriptPath: '/mcp/bridge.mjs',
})
const loading = ref(false)
const keyName = ref('')
const creatingKey = ref(false)
const deletingKeyId = ref('')
const revealedKey = ref<{ id: string; name: string; key: string } | null>(null)
const clientTab = ref<'claude' | 'codex' | 'antigravity'>('claude')
const bridgeMode = ref<'claude' | 'codex' | 'openai'>('claude')
const bridgeWorker = ref('default')
const bridgeUpstream = ref('http://127.0.0.1:11434/v1')
const mcpTarget = ref('default')
const quickSetting = ref<'mcp' | 'bridge' | ''>('')

const origin = computed(() => (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:3000'))
const mcpUrl = computed(() => origin.value + (status.value.endpointPath || '/mcp'))
const activeKeyPlaceholder = computed(() => revealedKey.value?.key || '<你的_XUANDE_MCP_KEY>')

const claudeCliSnippet = computed(
  () =>
    `claude mcp add --transport http xuande ${mcpUrl.value} \\\n  --header "Authorization: Bearer ${activeKeyPlaceholder.value}"`,
)
const codexCliSnippet = computed(
  () =>
    `# 在 ~/.codex/config.toml 中添加：\n[mcp_servers.xuande]\nurl = "${mcpUrl.value}"\nhttp_headers = { Authorization = "Bearer ${activeKeyPlaceholder.value}" }`,
)
const antigravityJsonSnippet = computed(() =>
  JSON.stringify(
    {
      mcpServers: {
        xuande: {
          serverUrl: mcpUrl.value,
          headers: {
            Authorization: `Bearer ${activeKeyPlaceholder.value}`,
          },
        },
      },
    },
    null,
    2,
  ),
)

const activeClientSnippet = computed(() => {
  if (clientTab.value === 'claude') return claudeCliSnippet.value
  if (clientTab.value === 'codex') return codexCliSnippet.value
  return antigravityJsonSnippet.value
})

const mcpWorkerPrompt = computed(
  () =>
    `你已连接 XuanDe MCP。请作为 XuanDe 的外部模型接单节点（target="${mcpTarget.value.trim() || 'default'}"）：循环调用 model_task_wait(target="${mcpTarget.value.trim() || 'default'}", waitSec=25)，领到任务后严格按 systemPrompt 与 prompt 生成完整结果，再调用 model_task_submit 提交并继续等待下一条任务。`,
)

const bridgeDownloadCmd = computed(
  () =>
    `curl -fsSL -H "Authorization: Bearer ${activeKeyPlaceholder.value}" "${origin.value}/mcp/bridge.mjs" -o xuande-bridge.mjs`,
)

const bridgeRunCmd = computed(() => {
  const worker = bridgeWorker.value.trim() || 'default'
  const base = `node xuande-bridge.mjs --url "${origin.value}" --key "${activeKeyPlaceholder.value}" --mode ${bridgeMode.value} --worker ${worker}`
  if (bridgeMode.value === 'openai') {
    return `${base} --upstream "${bridgeUpstream.value.trim() || 'http://127.0.0.1:11434/v1'}"`
  }
  return base
})

function formatTime(ts: number | null | undefined) {
  if (!ts) return '尚未使用'
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

async function refresh() {
  loading.value = true
  try {
    status.value = await api<McpStatusSnapshot>('/mcp/status')
  } finally {
    loading.value = false
  }
}

async function copyText(text: string, label = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text)
    emit('notice', label)
  } catch {
    emit('notice', '复制失败，请手动选中复制')
  }
}

async function createKey() {
  const name = keyName.value.trim() || '默认 Agent Key'
  if (creatingKey.value) return
  creatingKey.value = true
  try {
    const created = await api<{ id: string; name: string; key: string }>('/mcp/keys', 'POST', { name })
    revealedKey.value = { id: created.id, name: created.name, key: created.key }
    keyName.value = ''
    await refresh()
    emit('notice', 'MCP Key 已生成，请立即复制保存（离开页面后将不再展示明文）')
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '生成 Key 失败')
  } finally {
    creatingKey.value = false
  }
}

async function revokeKey(id: string, name: string) {
  if (deletingKeyId.value) return
  if (!window.confirm(`确定吊销 MCP Key「${name}」？使用该 Key 的外部 Agent 和本地桥接会立即断开。`)) return
  deletingKeyId.value = id
  try {
    await api('/mcp/keys/' + id, 'DELETE')
    if (revealedKey.value?.id === id) revealedKey.value = null
    await refresh()
    emit('notice', 'MCP Key 已吊销')
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '吊销失败')
  } finally {
    deletingKeyId.value = ''
  }
}

async function quickSetup(mode: 'mcp' | 'bridge') {
  if (quickSetting.value) return
  quickSetting.value = mode
  try {
    const target = (mode === 'mcp' ? mcpTarget.value : bridgeWorker.value).trim() || 'default'
    const res = await api<{ gatewayId: string; modelId: string; url: string }>('/mcp/quick-setup', 'POST', {
      mode,
      target,
      model: mode === 'bridge' ? bridgeMode.value : 'default',
    })
    emit('changed')
    emit(
      'notice',
      mode === 'mcp'
        ? `已创建 MCP 外部 Agent 模型（${res.url}），可前往「Agent 设置」绑定到任意写作角色`
        : `已创建本地 CLI 桥接模型（${res.url}），启动本机桥接后即可在「Agent 设置」绑定使用`,
    )
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '创建失败')
  } finally {
    quickSetting.value = ''
  }
}

function downloadBridgeScript() {
  window.open('/api/mcp/bridge-script', '_blank')
}

let pollTimer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  void refresh()
  pollTimer = setInterval(() => {
    if (document.hidden || loading.value) return
    void refresh()
  }, 8000)
})
onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer)
})
</script>

<template>
  <div class="mcp-page">
    <!-- 1. MCP API Key Management -->
    <section class="mcp-card">
      <header class="mcp-card-head">
        <div>
          <h2>MCP 访问密钥（Key）</h2>
          <p>生成专用 Bearer Key 后，可将 XuanDe 交付给 Claude Code、Codex、Antigravity 等 Agent 操控全部写作功能，也可用于本地 CLI 桥接鉴权。</p>
        </div>
        <button type="button" @click="refresh" :disabled="loading">
          <UiIcon name="reset" />刷新状态
        </button>
      </header>

      <form class="key-create-row" @submit.prevent="createKey">
        <input
          v-model.trim="keyName"
          type="text"
          maxlength="120"
          placeholder="密钥备注名称，如：Claude Code 本机 / Codex / Antigravity"
        />
        <button type="submit" class="primary" :disabled="creatingKey">
          <UiIcon name="plus" />{{ creatingKey ? '生成中…' : '生成 MCP Key' }}
        </button>
      </form>

      <div v-if="revealedKey" class="revealed-box" role="status">
        <div class="revealed-head">
          <strong>新密钥「{{ revealedKey.name }}」已生成（仅本次展示完整明文，下方配置示例已自动填入）</strong>
          <button type="button" class="primary" @click="copyText(revealedKey.key, '已复制完整 MCP Key')">
            <UiIcon name="copy" />复制 Key
          </button>
        </div>
        <code class="revealed-token">{{ revealedKey.key }}</code>
      </div>

      <div v-if="status.keys.length" class="key-list">
        <article v-for="k in status.keys" :key="k.id" class="key-item">
          <div class="key-main">
            <strong>{{ k.name }}</strong>
            <code>{{ k.prefix }}</code>
          </div>
          <div class="key-meta">
            <span>创建：{{ formatTime(k.created) }}</span>
            <span>最近使用：{{ formatTime(k.lastUsed) }}</span>
          </div>
          <button
            type="button"
            class="danger-btn"
            :disabled="deletingKeyId === k.id"
            @click="revokeKey(k.id, k.name)"
          >
            <UiIcon name="trash" />吊销
          </button>
        </article>
      </div>
      <p v-else class="empty-hint">尚未生成 MCP Key，请先在上方创建一个密钥。</p>
    </section>

    <!-- 2. MCP Client Configuration -->
    <section class="mcp-card">
      <header class="mcp-card-head">
        <div>
          <h2>外部 Agent 接入配置（Streamable HTTP）</h2>
          <p>
            MCP 端点：<code>{{ mcpUrl }}</code> · 已开放全功能写作闭环工具（书库、卷章、大纲/文风、分镜、人物/词条/正史/决议、直接写稿与批注、定稿归档、内置编辑部 DAG 工作流与主编对话）。
          </p>
        </div>
      </header>

      <div class="tab-bar" role="tablist">
        <button type="button" :aria-selected="clientTab === 'claude'" @click="clientTab = 'claude'">Claude Code</button>
        <button type="button" :aria-selected="clientTab === 'codex'" @click="clientTab = 'codex'">Codex</button>
        <button type="button" :aria-selected="clientTab === 'antigravity'" @click="clientTab = 'antigravity'">Antigravity / 通用 JSON</button>
      </div>

      <div class="code-block">
        <pre><code>{{ activeClientSnippet }}</code></pre>
        <button type="button" class="copy-btn" @click="copyText(activeClientSnippet, '已复制接入配置')">
          <UiIcon name="copy" />复制配置
        </button>
      </div>
    </section>

    <!-- 3. Dual-Mode External Agent as a XuanDe Model -->
    <section class="mcp-card">
      <header class="mcp-card-head">
        <div>
          <h2>将外部 Agent 接入为 XuanDe 模型（双模式）</h2>
          <p>无需单独购买 API，也可把 Claude Code / Codex / Antigravity 或本机 CLI 绑定为 XuanDe 的任意写作角色（执笔、主编、策划、审稿、归档）。</p>
        </div>
        <button type="button" @click="emit('switchTab', 'models')">
          <UiIcon name="layers" />前往模型设置
        </button>
      </header>

      <div class="mode-grid">
        <!-- Mode A: MCP External Agent Model -->
        <article class="mode-box">
          <h3>模式 A：MCP 外部 Agent 接单模型</h3>
          <p class="mode-desc">
            直接复用已连接的 MCP 会话，无需额外启动本地进程。若客户端支持 MCP Sampling 会自动采样；否则由 Agent 调用 <code>model_task_wait</code> 接单写作并提交回 XuanDe。
          </p>
          <label class="inline-field">
            目标标识（对应 <code>mcp://标识</code>）
            <input v-model.trim="mcpTarget" type="text" placeholder="default" maxlength="64" />
          </label>
          <div class="mode-actions">
            <button type="button" class="primary" :disabled="quickSetting !== ''" @click="quickSetup('mcp')">
              <UiIcon name="plus" />{{ quickSetting === 'mcp' ? '创建中…' : '一键创建 MCP 模型' }}
            </button>
            <button type="button" @click="copyText(mcpWorkerPrompt, '已复制 Agent 接单引导词')">
              <UiIcon name="copy" />复制接单引导词
            </button>
          </div>
        </article>

        <!-- Mode B: Local CLI Bridge -->
        <article class="mode-box">
          <h3>模式 B：本地 CLI 桥接（无需常开浏览器）</h3>
          <p class="mode-desc">
            延续「请求由本地发起」思路：在本机运行零依赖 <code>xuande-bridge.mjs</code> 通过 WebSocket 反向连接 XuanDe，直接调用本机 <code>claude</code> / <code>codex</code> CLI 或本地 OpenAI 网关。
          </p>
          <div class="bridge-form">
            <label class="inline-field">
              本地后端模式
              <select v-model="bridgeMode">
                <option value="claude">Claude Code CLI（claude -p）</option>
                <option value="codex">Codex CLI（codex exec）</option>
                <option value="openai">本地 OpenAI 兼容网关（Ollama / Strata 等）</option>
              </select>
            </label>
            <label class="inline-field">
              节点标识（对应 <code>bridge://标识</code>）
              <input v-model.trim="bridgeWorker" type="text" placeholder="default" maxlength="64" />
            </label>
            <label v-if="bridgeMode === 'openai'" class="inline-field wide">
              本机 OpenAI API 地址
              <input v-model.trim="bridgeUpstream" type="url" placeholder="http://127.0.0.1:11434/v1" />
            </label>
          </div>
          <div class="code-block compact">
            <pre><code># 1. 下载零依赖桥接脚本（Node.js &gt;= 22）
{{ bridgeDownloadCmd }}

# 2. 启动本地桥接
{{ bridgeRunCmd }}</code></pre>
            <button
              type="button"
              class="copy-btn"
              @click="copyText(bridgeDownloadCmd + '\n' + bridgeRunCmd, '已复制桥接启动命令')"
            >
              <UiIcon name="copy" />复制命令
            </button>
          </div>
          <div class="mode-actions">
            <button type="button" class="primary" :disabled="quickSetting !== ''" @click="quickSetup('bridge')">
              <UiIcon name="plus" />{{ quickSetting === 'bridge' ? '创建中…' : '一键创建桥接模型' }}
            </button>
            <button type="button" @click="downloadBridgeScript">
              <UiIcon name="download" />下载 xuande-bridge.mjs
            </button>
          </div>
        </article>
      </div>
    </section>

    <!-- 4. Live Status Panel -->
    <section class="mcp-card">
      <header class="mcp-card-head">
        <div>
          <h2>实时在线状态</h2>
          <p>每 8 秒自动刷新，展示当前已连接的 MCP 客户端、在线本地桥接节点与待接单推理任务。</p>
        </div>
      </header>

      <div class="status-grid">
        <div class="status-col">
          <h3>已连接 MCP 会话（{{ status.sessions.length }}）</h3>
          <div v-if="status.sessions.length" class="status-list">
            <div v-for="s in status.sessions" :key="s.sessionId" class="status-item">
              <strong>{{ s.clientName }} <span v-if="s.clientVersion" class="muted">{{ s.clientVersion }}</span></strong>
              <span class="pill" :data-ok="s.supportsSampling ? 'true' : 'false'">
                {{ s.supportsSampling ? '支持 Sampling' : '工具接单模式' }}
              </span>
              <span class="muted">Key：{{ s.keyName }} · 最近活跃 {{ formatTime(s.lastSeenAt) }}</span>
            </div>
          </div>
          <p v-else class="empty-hint">暂无活跃 MCP 会话</p>
        </div>

        <div class="status-col">
          <h3>在线本地桥接节点（{{ status.workers.length }}）</h3>
          <div v-if="status.workers.length" class="status-list">
            <div v-for="w in status.workers" :key="w.id" class="status-item">
              <strong>bridge://{{ w.workerId }}</strong>
              <span class="pill" data-ok="true">{{ w.mode }}</span>
              <span class="muted">执行中任务：{{ w.activeTasks }} · Key：{{ w.keyName }}</span>
            </div>
          </div>
          <p v-else class="empty-hint">暂无在线本地桥接节点</p>
        </div>

        <div class="status-col">
          <h3>待处理 MCP 模型任务（{{ status.pendingTasks.length }}）</h3>
          <div v-if="status.pendingTasks.length" class="status-list">
            <div v-for="t in status.pendingTasks" :key="t.taskId" class="status-item">
              <strong>mcp://{{ t.target }} · {{ t.modelName }}</strong>
              <span class="pill" :data-ok="t.status === 'claimed' ? 'true' : 'false'">
                {{ t.status === 'claimed' ? `已认领 (${t.claimedBy})` : '等待接单' }}
              </span>
              <span class="muted">{{ t.promptPreview }}</span>
            </div>
          </div>
          <p v-else class="empty-hint">当前无排队任务</p>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.mcp-page { max-width: 1480px; margin-inline: auto; display: grid; gap: 22px; }
.mcp-card { border: 1px solid var(--line); border-radius: 12px; background: var(--paper); padding: 20px 22px; display: grid; gap: 16px; }
.mcp-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.mcp-card-head h2 { margin: 0; font-size: 16px; }
.mcp-card-head p { margin: 4px 0 0; font-size: 13px; color: var(--muted); line-height: 1.55; }
.key-create-row { display: flex; gap: 10px; flex-wrap: wrap; }
.key-create-row input { flex: 1 1 280px; }
.revealed-box { border: 1px solid var(--ok-border, var(--line-strong)); background: var(--ok-bg); border-radius: 10px; padding: 12px 14px; display: grid; gap: 8px; }
.revealed-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 13px; color: var(--ok-ink); }
.revealed-token { display: block; padding: 8px 10px; border-radius: 6px; background: var(--sheet); font-size: 13px; word-break: break-all; user-select: all; }
.key-list { display: grid; gap: 10px; }
.key-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--sheet); }
.key-main { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.key-main code { font-size: 12px; color: var(--muted); background: var(--paper); padding: 2px 7px; border-radius: 6px; }
.key-meta { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
.danger-btn { color: var(--err-ink, #b91c1c); }
.tab-bar { display: flex; gap: 8px; flex-wrap: wrap; }
.tab-bar button { padding: 6px 12px; font-size: 13px; }
.tab-bar button[aria-selected='true'] { background: var(--selection); color: var(--ink); border-color: var(--line-strong); font-weight: 600; }
.code-block { position: relative; border: 1px solid var(--line); border-radius: 10px; background: var(--sheet); padding: 12px 14px; overflow: auto; }
.code-block pre { margin: 0; font-size: 12.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-all; padding-right: 92px; }
.code-block.compact pre { font-size: 12px; }
.copy-btn { position: absolute; top: 10px; right: 10px; font-size: 12px; padding: 5px 10px; }
.mode-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); gap: 16px; }
.mode-box { border: 1px solid var(--line); border-radius: 10px; background: var(--sheet); padding: 16px; display: grid; gap: 12px; align-content: start; }
.mode-box h3 { margin: 0; font-size: 15px; }
.mode-desc { margin: 0; font-size: 13px; color: var(--muted); line-height: 1.55; }
.bridge-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.inline-field { display: grid; gap: 5px; font-size: 12.5px; color: var(--ink-soft); }
.inline-field.wide { grid-column: 1 / -1; }
.mode-actions { display: flex; gap: 10px; flex-wrap: wrap; }
.status-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); gap: 14px; }
.status-col { border: 1px solid var(--line); border-radius: 10px; background: var(--sheet); padding: 14px; display: grid; gap: 10px; align-content: start; }
.status-col h3 { margin: 0; font-size: 14px; }
.status-list { display: grid; gap: 8px; }
.status-item { border: 1px solid var(--line); border-radius: 8px; background: var(--paper); padding: 9px 11px; display: grid; gap: 4px; font-size: 12.5px; }
.pill { display: inline-flex; width: fit-content; padding: 1px 8px; border-radius: 999px; font-size: 11px; background: var(--neutral-pill-bg); color: var(--neutral-pill-ink); }
.pill[data-ok='true'] { background: var(--ok-bg); color: var(--ok-ink); }
.muted { color: var(--muted); font-size: 12px; word-break: break-word; }
.empty-hint { margin: 0; font-size: 13px; color: var(--muted); }
</style>
