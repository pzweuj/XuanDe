<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api, type McpOauthClientItem, type McpStatusSnapshot } from './client'
import UiIcon from './UiIcon.vue'
import { confirmAction } from './confirmDialog'

const emit = defineEmits<{
  notice: [message: string]
}>()

const status = ref<McpStatusSnapshot>({
  keys: [],
  sessions: [],
  endpointPath: '/mcp',
})
const loading = ref(false)
const keyName = ref('')
const creatingKey = ref(false)
const deletingKeyId = ref('')
const deletingClientId = ref('')
const deletingGrantId = ref('')
const oauthClientName = ref('')
const oauthRedirectUris = ref('')
const creatingOauthClient = ref(false)
const revealedKey = ref<{ id: string; name: string; key: string } | null>(null)
const revealedOauthClient = ref<(McpOauthClientItem & { clientSecret?: string }) | null>(null)
const oauthClients = computed(() => status.value.oauth?.clients ?? [])
const oauthGrants = computed(() => status.value.oauth?.grants ?? [])
const oauthAuthorizeUrl = computed(() => origin.value + (status.value.oauth?.authorizePath || '/oauth/authorize'))
const oauthTokenUrl = computed(() => origin.value + (status.value.oauth?.tokenPath || '/oauth/token'))
const clients = {
  claude: { name: 'Claude Code', hint: '在终端运行这条命令。' },
  codex: { name: 'Codex', hint: '将配置添加到 ~/.codex/config.toml。' },
  antigravity: { name: 'Antigravity / JSON', hint: '将配置合并到客户端的 MCP 设置。' },
}
const clientTab = ref<keyof typeof clients>('claude')
const statusError = ref(false)
const origin = computed(() => (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:3000'))
const mcpUrl = computed(() => origin.value + (status.value.endpointPath || '/mcp'))
const activeKeyPlaceholder = computed(() => revealedKey.value?.key || '<你的_XUANDE_MCP_KEY>')

const claudeCliSnippet = computed(
  () =>
    `claude mcp add --transport http xuande "${mcpUrl.value}" --header "Authorization: Bearer ${activeKeyPlaceholder.value}"`,
)
const codexCliSnippet = computed(
  () =>
    `[mcp_servers.xuande]\nurl = "${mcpUrl.value}"\nhttp_headers = { Authorization = "Bearer ${activeKeyPlaceholder.value}" }`,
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

const examples = [
  {
    title: '调用 XuanDe 内置 Agent',
    note: '使用 XuanDe 中为相关角色配置的模型。',
    prompt: '请调用 XuanDe 内置编辑部复审第三章，只写批注，保留原稿。',
  },
  {
    title: '让本地 Agent 创建子 Agent',
    note: '使用本地 Agent 自己的模型，XuanDe 无需配置模型。',
    prompt: '请用你自己的模型创建两个独立子 Agent，分别审查第三章的情节连贯性和文风，把意见写回 XuanDe 的批注，保留原稿。',
  },
]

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
    const snap = await api<McpStatusSnapshot>('/mcp/status')
    status.value = snap
    statusError.value = false
  } catch {
    statusError.value = true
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
  const name = keyName.value.trim() || clients[clientTab.value].name
  if (creatingKey.value) return
  creatingKey.value = true
  try {
    const created = await api<{ id: string; name: string; key: string }>('/mcp/keys', 'POST', { name })
    revealedKey.value = { id: created.id, name: created.name, key: created.key }
    keyName.value = ''
    await refresh()
    emit('notice', '已生成包含新密钥的配置')
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '生成密钥失败')
  } finally {
    creatingKey.value = false
  }
}

async function revokeKey(id: string, name: string) {
  if (deletingKeyId.value) return
  const ok = await confirmAction({
    tone: 'danger',
    icon: 'shield-alert',
    eyebrow: '安全操作确认',
    title: '吊销 MCP 密钥',
    subject: `「${name}」`,
    message: '确认吊销该访问密钥吗？',
    warning: '使用此密钥的外部客户端连接会立即断开，且密钥无法恢复，需要重新生成配置。',
    confirmText: '确认吊销',
  })
  if (!ok) return
  deletingKeyId.value = id
  try {
    await api('/mcp/keys/' + id, 'DELETE')
    if (revealedKey.value?.id === id) revealedKey.value = null
    await refresh()
    emit('notice', '密钥已吊销')
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '吊销失败')
  } finally {
    deletingKeyId.value = ''
  }
}

async function createOauthClient() {
  if (creatingOauthClient.value) return
  const name = oauthClientName.value.trim()
  const redirectUris = oauthRedirectUris.value
    .split(/[\r\n,]+/)
    .map((u) => u.trim())
    .filter(Boolean)
  if (!name) {
    emit('notice', '请输入 OAuth 客户端名称')
    return
  }
  if (redirectUris.length === 0) {
    emit('notice', '请填写至少一个回调地址（Redirect URI）')
    return
  }
  creatingOauthClient.value = true
  try {
    const created = await api<McpOauthClientItem & { clientSecret?: string }>('/mcp/oauth/clients', 'POST', {
      name,
      redirectUris,
      authMethod: 'client_secret_any',
    })
    revealedOauthClient.value = created
    oauthClientName.value = ''
    oauthRedirectUris.value = ''
    await refresh()
    emit('notice', '已创建 OAuth 客户端，请妥善保存 Client Secret')
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '创建 OAuth 客户端失败')
  } finally {
    creatingOauthClient.value = false
  }
}

async function deleteOauthClient(id: string, name: string) {
  if (deletingClientId.value) return
  const ok = await confirmAction({
    tone: 'danger',
    icon: 'shield-alert',
    eyebrow: '安全操作确认',
    title: '删除 OAuth 客户端',
    subject: `「${name}」`,
    message: '确认删除该 OAuth 客户端吗？',
    warning: '删除后，使用此客户端颁发的全部授权和活跃会话将立即失效，无法恢复。',
    confirmText: '确认删除',
  })
  if (!ok) return
  deletingClientId.value = id
  try {
    await api('/mcp/oauth/clients/' + encodeURIComponent(id), 'DELETE')
    if (revealedOauthClient.value?.id === id) revealedOauthClient.value = null
    await refresh()
    emit('notice', 'OAuth 客户端已删除')
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '删除失败')
  } finally {
    deletingClientId.value = ''
  }
}

async function revokeGrant(id: string, name: string) {
  if (deletingGrantId.value) return
  const ok = await confirmAction({
    tone: 'danger',
    icon: 'shield-alert',
    eyebrow: '安全操作确认',
    title: '吊销 OAuth 授权',
    subject: `「${name}」`,
    message: '确认吊销该客户端的 OAuth 授权吗？',
    warning: '吊销后，该客户端的访问令牌和刷新令牌将立即失效，并断开活跃会话，需要重新授权。',
    confirmText: '确认吊销',
  })
  if (!ok) return
  deletingGrantId.value = id
  try {
    await api('/mcp/oauth/grants/' + id, 'DELETE')
    await refresh()
    emit('notice', 'OAuth 授权已吊销')
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '吊销失败')
  } finally {
    deletingGrantId.value = ''
  }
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
    <div class="main-grid">
      <section class="mcp-card">
        <header class="mcp-card-head">
          <h2><UiIcon name="compass" />连接本地 Agent</h2>
          <span v-if="statusError" role="alert">读取状态失败</span>
          <span v-else class="pill" :data-ok="status.sessions.length > 0">
            {{ status.sessions.length ? status.sessions.length + ' 个活跃会话' : '暂无活跃会话' }}
          </span>
        </header>
        <div class="endpoint">
          <code>{{ mcpUrl }}</code>
          <button type="button" title="复制 MCP 地址" aria-label="复制 MCP 地址" @click="copyText(mcpUrl)">
            <UiIcon name="copy" />
          </button>
        </div>
        <div class="tab-bar" role="group" aria-label="选择 MCP 客户端">
          <button
            v-for="(client, id) in clients" :key="id" type="button"
            :aria-pressed="clientTab === id" @click="clientTab = id"
          >{{ client.name }}</button>
        </div>
        <form v-if="!revealedKey" class="key-create-row" @submit.prevent="createKey">
          <input v-model.trim="keyName" maxlength="120" aria-label="密钥备注" placeholder="密钥备注（可选）" />
          <button type="submit" class="primary" :disabled="creatingKey">
            <UiIcon name="plus" />{{ creatingKey ? '生成中…' : '生成密钥和配置' }}
          </button>
        </form>
        <div v-else class="key-actions">
          <button type="button" class="primary" @click="copyText(activeClientSnippet, '已复制接入配置')">
            <UiIcon name="copy" />复制配置
          </button>
          <button type="button" @click="copyText(revealedKey.key, '已复制完整 MCP Key')">仅复制密钥</button>
          <button type="button" class="link" @click="revealedKey = null">完成并隐藏</button>
        </div>
        <p class="hint" v-if="revealedKey" role="status">
          {{ clients[clientTab].hint }}配置含新密钥「{{ revealedKey.name }}」，仅本次可见，请妥善保存。
        </p>
        <p class="hint" v-else>生成后复制到客户端。已有密钥可直接使用配置模板；支持 OAuth 2.0 的客户端也可直接填写 MCP 地址完成授权。</p>
        <details class="preview" :key="revealedKey?.id">
          <summary>{{ revealedKey ? '查看完整配置' : '查看配置模板' }}</summary>
          <p class="hint" v-if="!revealedKey">{{ clients[clientTab].hint }}请将占位符替换为已有密钥。</p>
          <div class="code-block">
            <pre><code>{{ activeClientSnippet }}</code></pre>
            <button type="button" class="copy-btn" v-if="!revealedKey" @click="copyText(activeClientSnippet, '已复制配置模板')">
              <UiIcon name="copy" />复制模板
            </button>
          </div>
        </details>
      </section>

      <section class="mcp-card">
        <h2><UiIcon name="chat" />接入后怎么用</h2>
        <p class="hint">在本地 Agent 的对话里指定作品、章节和执行方式即可。</p>
        <article class="example" v-for="example in examples" :key="example.title">
          <header>
            <h3>{{ example.title }}</h3>
            <button type="button" @click="copyText(example.prompt, '已复制示例，可粘贴给本地 Agent')">
              <UiIcon name="copy" />复制示例
            </button>
          </header>
          <p class="hint">{{ example.note }}</p>
          <blockquote>{{ example.prompt }}</blockquote>
        </article>
      </section>
    </div>

    <details class="disclosure">
      <summary>密钥与连接<span class="muted">{{ status.keys.length }} 个密钥<template v-if="oauthClients.length"> · {{ oauthClients.length }} 个 OAuth 客户端</template><template v-if="oauthGrants.length"> · {{ oauthGrants.length }} 个 OAuth 授权</template> · {{ status.sessions.length }} 个会话</span></summary>
      <div class="detail-body">
        <div class="mcp-card-head">
          <h3>访问密钥</h3>
          <button type="button" @click="refresh" :disabled="loading"><UiIcon name="reset" />刷新状态</button>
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
        <p v-else class="empty-hint">暂无密钥。</p>
        <div class="status-col">
          <h3>OAuth 客户端（App ID / Key）</h3>
          <p class="hint">适用于需要手动填写 Client ID 与 Client Secret 的 OAuth 客户端；同时兼容 Basic 与表单凭据校验，需使用 PKCE（S256）。</p>
          <form v-if="!revealedOauthClient" class="oauth-create-form" @submit.prevent="createOauthClient">
            <input
              v-model.trim="oauthClientName"
              maxlength="120"
              aria-label="OAuth 客户端名称"
              placeholder="客户端名称（例如：自定义 MCP 应用）"
            />
            <textarea
              v-model="oauthRedirectUris"
              rows="2"
              aria-label="回调地址"
              placeholder="回调地址（Redirect URI），每行一个，须与客户端配置完全一致"
            />
            <div>
              <button type="submit" class="primary" :disabled="creatingOauthClient">
                <UiIcon name="plus" />{{ creatingOauthClient ? '创建中…' : '创建 OAuth 客户端' }}
              </button>
            </div>
          </form>
          <div v-else class="oauth-reveal" role="status">
            <p class="hint">已创建「{{ revealedOauthClient.name }}」。Client Secret 仅本次可见，请立即保存。</p>
            <div class="oauth-field">
              <span>Client ID (App ID)</span>
              <code>{{ revealedOauthClient.id }}</code>
              <button type="button" @click="copyText(revealedOauthClient.id, '已复制 Client ID')"><UiIcon name="copy" />复制</button>
            </div>
            <div v-if="revealedOauthClient.clientSecret" class="oauth-field">
              <span>Client Secret (Key)</span>
              <code>{{ revealedOauthClient.clientSecret }}</code>
              <button type="button" @click="copyText(revealedOauthClient.clientSecret, '已复制 Client Secret')"><UiIcon name="copy" />复制</button>
            </div>
            <div class="oauth-field">
              <span>授权端点</span>
              <code>{{ oauthAuthorizeUrl }}</code>
              <button type="button" @click="copyText(oauthAuthorizeUrl, '已复制授权端点')"><UiIcon name="copy" />复制</button>
            </div>
            <div class="oauth-field">
              <span>令牌端点</span>
              <code>{{ oauthTokenUrl }}</code>
              <button type="button" @click="copyText(oauthTokenUrl, '已复制令牌端点')"><UiIcon name="copy" />复制</button>
            </div>
            <div class="oauth-field">
              <span>Scope</span>
              <code>{{ revealedOauthClient.scope }}</code>
              <button type="button" @click="copyText(revealedOauthClient.scope, '已复制 Scope')"><UiIcon name="copy" />复制</button>
            </div>
            <div>
              <button type="button" class="link" @click="revealedOauthClient = null">完成并隐藏</button>
            </div>
          </div>
          <div v-if="oauthClients.length" class="key-list">
            <article v-for="c in oauthClients" :key="c.id" class="key-item">
              <div class="oauth-client-info">
                <div class="key-main">
                  <strong>{{ c.name }}</strong>
                  <code>{{ c.id }}</code>
                </div>
                <div class="key-meta">
                  <span>回调：{{ c.redirectUris.join('、') }}</span>
                  <span>有效授权：{{ c.grantCount }}</span>
                  <span>创建：{{ formatTime(c.created) }}</span>
                </div>
              </div>
              <button
                type="button"
                class="danger-btn"
                :disabled="deletingClientId === c.id"
                @click="deleteOauthClient(c.id, c.name)"
              >
                <UiIcon name="trash" />删除
              </button>
            </article>
          </div>
          <p v-else class="empty-hint">暂无 OAuth 客户端。</p>
        </div>
        <div v-if="oauthGrants.length" class="status-col">
          <h3>OAuth 授权（{{ oauthGrants.length }}）</h3>
          <div class="key-list">
            <article v-for="g in oauthGrants" :key="g.id" class="key-item">
              <div class="key-main">
                <strong>{{ g.clientName }}</strong>
                <code>{{ g.scope }}</code>
              </div>
              <div class="key-meta">
                <span>授权：{{ formatTime(g.created) }}</span>
                <span>最近使用：{{ formatTime(g.lastUsed) }}</span>
              </div>
              <button
                type="button"
                class="danger-btn"
                :disabled="deletingGrantId === g.id"
                @click="revokeGrant(g.id, g.clientName)"
              >
                <UiIcon name="trash" />吊销
              </button>
            </article>
          </div>
        </div>
        <div class="status-col">
          <h3>已连接 MCP 会话（{{ status.sessions.length }}）</h3>
          <div v-if="status.sessions.length" class="status-list">
            <div v-for="s in status.sessions" :key="s.sessionId" class="status-item">
              <strong>{{ s.clientName }} <span v-if="s.clientVersion" class="muted">{{ s.clientVersion }}</span></strong>
              <span class="muted">密钥：{{ s.keyName }} · 最近活跃 {{ formatTime(s.lastSeenAt) }}</span>
            </div>
          </div>
          <p v-else class="empty-hint">暂无活跃 MCP 会话</p>
        </div>
      </div>
    </details>
  </div>
</template>

<style scoped>
.mcp-page { max-width: 1480px; margin-inline: auto; display: grid; gap: 14px; }
.mcp-card { min-width: 0; align-content: start; border: 1px solid var(--line); border-radius: 12px; background: var(--paper); padding: 20px 22px; display: grid; gap: 16px; }
.mcp-card h2 { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 16px; }
.key-create-row { display: flex; gap: 10px; flex-wrap: wrap; }
.key-create-row input { min-width: 0; flex: 1 1 150px; }
.oauth-create-form { display: grid; gap: 8px; }
.oauth-create-form input, .oauth-create-form textarea { width: 100%; min-width: 0; box-sizing: border-box; font: inherit; }
.oauth-reveal { display: grid; gap: 8px; border: 1px solid var(--line-strong); border-radius: 8px; background: var(--paper); padding: 12px; }
.oauth-field { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 8px; font-size: 12.5px; }
.oauth-field span { color: var(--muted); white-space: nowrap; }
.oauth-field code { min-width: 0; overflow-wrap: anywhere; background: var(--sheet); padding: 3px 7px; border-radius: 6px; font-size: 12px; }
.oauth-field button { padding: 4px 8px; font-size: 12px; }
.oauth-client-info { display: grid; gap: 4px; min-width: 0; flex: 1 1 220px; }
.key-list { display: grid; gap: 10px; }
.key-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--sheet); }
.key-main { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.key-main code { font-size: 12px; color: var(--muted); background: var(--paper); padding: 2px 7px; border-radius: 6px; }
.key-meta { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
.danger-btn { color: var(--err-ink, #b91c1c); }
.tab-bar { display: flex; gap: 8px; flex-wrap: wrap; }
.tab-bar button { padding: 6px 12px; font-size: 13px; }
.tab-bar button[aria-pressed='true'] { background: var(--selection); color: var(--ink); border-color: var(--line-strong); font-weight: 600; }
.code-block { position: relative; border: 1px solid var(--line); border-radius: 10px; background: var(--sheet); padding: 12px 14px; overflow: auto; }
.code-block pre { margin: 0; font-size: 12.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-all; }
.copy-btn { margin-top: 8px; font-size: 12px; padding: 5px 10px; }
.hint { margin: 0; font-size: 13px; color: var(--muted); line-height: 1.55; }
.key-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.status-col { border: 1px solid var(--line); border-radius: 10px; background: var(--sheet); padding: 14px; display: grid; gap: 10px; align-content: start; }
.status-col h3 { margin: 0; font-size: 14px; }
.status-list { display: grid; gap: 8px; }
.status-item { border: 1px solid var(--line); border-radius: 8px; background: var(--paper); padding: 9px 11px; display: grid; gap: 4px; font-size: 12.5px; }
.pill { display: inline-flex; width: fit-content; padding: 1px 8px; border-radius: 999px; font-size: 11px; background: var(--neutral-pill-bg); color: var(--neutral-pill-ink); }
.pill[data-ok='true'] { background: var(--ok-bg); color: var(--ok-ink); }
.muted { color: var(--muted); font-size: 12px; word-break: break-word; }
.empty-hint { margin: 0; font-size: 13px; color: var(--muted); }
.main-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.mcp-page { overflow-wrap: anywhere; }
.mcp-page h3 { margin: 0; font-size: 14px; }
.mcp-card-head, .example header, .endpoint { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.endpoint { border-radius: 6px; background: var(--field); padding: 5px 6px 5px 12px; font-size: 13px; }
.endpoint button, .example button { padding: 4px 8px; font-size: 12px; }
.example { display: grid; gap: 5px; border-top: 1px solid var(--line); padding-top: 12px; }
.example blockquote { margin: 4px 0 0; padding-left: 12px; border-left: 2px solid var(--accent); font-size: 14px; line-height: 1.7; }
.disclosure { min-width: 0; border: 1px solid var(--line); border-radius: 10px; background: var(--paper); }
.disclosure > summary { padding: 14px 20px; font-size: 14px; font-weight: 600; }
.disclosure > summary span { margin-left: 12px; font-weight: 400; }
.detail-body { display: grid; gap: 14px; padding: 0 20px 18px; }
.preview summary { font-size: 13px; color: var(--accent); }
.preview[open] > * + * { margin-top: 10px; }
@media (max-width: 900px) {
  .main-grid { grid-template-columns: minmax(0, 1fr); }
  .mcp-card, .disclosure > summary { padding: 14px; }
  .detail-body { padding-inline: 14px; }
  .tab-bar { gap: 4px; }
  .tab-bar button { padding: 6px; font-size: 12px; }
  .oauth-field { grid-template-columns: minmax(0, 1fr) auto; }
  .oauth-field span { grid-column: 1 / -1; }
}
</style>
