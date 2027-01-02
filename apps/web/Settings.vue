<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, ref, reactive, watch } from 'vue'
import {
  api,
  roleNames,
  thinkingLevelNames,
  type AgentRuntimeItem,
  type BookSummary,
  type ExternalTakeoverConfig,
  type GatewayEntry,
  type ImportMigrationResult,
  type ModelEntry,
  type ThinkingLevel,
  type WriterStyleCatalog,
} from './client'
import SystemPromptPanel from './SystemPromptPanel.vue'
import GatewayCard from './GatewayCard.vue'
import ModelCard from './ModelCard.vue'
import WriterStyleLibrary from './WriterStyleLibrary.vue'
import UiIcon from './UiIcon.vue'
import {
  browserPermission,
  notifyEnabled,
  refreshBrowserPermission,
  showPreviewNotification,
  toggleNotifications,
} from './notifications'
const AgentStatus = defineAsyncComponent(() => import('./AgentStatus.vue'))
const McpSettings = defineAsyncComponent(() => import('./McpSettings.vue'))
const MigrationPanel = defineAsyncComponent(() => import('./MigrationPanel.vue'))
type SettingsTab = 'agents' | 'system' | 'models' | 'mcp' | 'migration' | 'status'
const emit = defineEmits<{
  notice: [message: string]
  changed: [hasModels: boolean]
  writerStylesChanged: [catalog: WriterStyleCatalog]
  imported: [result: ImportMigrationResult]
  switchTab: [tab: SettingsTab]
  jumpAgent: [item: AgentRuntimeItem]
  seenFailures: [at: number]
  back: []
}>()
const dataLoaded = ref(false)
const data = ref<{
  gateways: GatewayEntry[]
  models: ModelEntry[]
  bindings: Partial<Record<keyof typeof roleNames, string>>
  externalTakeover?: ExternalTakeoverConfig
  modelReady?: boolean
  system?: { prompt: string; defaultPrompt: string }
  writerStyles?: WriterStyleCatalog
  agents?: Record<keyof typeof roleNames, { prompt: string; defaultPrompt: string; thinkingLevel: ThinkingLevel }>
}>({ gateways: [], models: [], bindings: {} })
const props = defineProps<{
  tab: SettingsTab
  initialRole?: keyof typeof roleNames
  initialFocus?: string
  modelReady?: boolean
  agentActiveCount?: number
  agentRunningCount?: number
  agentQueuedCount?: number
  hasUnreadFailures?: boolean
  books?: BookSummary[]
  currentBookId?: string
  currentChapterId?: string
  debugTarget?: { bookId?: string; chapterId?: string; graphId?: string; seq?: number } | null
}>()
const hubTabs = [
  { id: 'agents', label: 'Agent 设置', shortLabel: 'Agent', icon: 'agents' },
  { id: 'system', label: '全局提示词', shortLabel: '全局', icon: 'text' },
  { id: 'models', label: '模型设置', shortLabel: '模型', icon: 'layers' },
  { id: 'mcp', label: 'MCP 接入', shortLabel: 'MCP', icon: 'compass' },
  { id: 'migration', label: '数据迁移', shortLabel: '迁移', icon: 'archive' },
  { id: 'status', label: '运行状态', shortLabel: '状态', icon: 'activity' },
] as const
const hasModels = computed(() =>
  dataLoaded.value ? Boolean(data.value.modelReady ?? data.value.models.length > 0) : (props.modelReady ?? true),
)
const roleInfo = {
  chief: { icon: 'agents', description: '理解本章意图，协调策划、执笔与审稿。' },
  planner: { icon: 'plan', description: '拆分场景，安排视角、时间与本场可以揭示的信息。' },
  writer: { icon: 'write', description: '依据本场材料起草正文，或改写作者选中的段落。' },
  continuity: { icon: 'review', description: '核对人物认知、时间线与物品状态，定位正文中的矛盾。' },
  editor: { icon: 'text', description: '审读叙述节奏、重复解释与视角变化，提出局部修改建议。' },
  archivist: { icon: 'archive', description: '从定稿中提取有正文证据的变化，更新作品记录。' },
  organizer: { icon: 'spark', description: '阅读上传的零碎大纲、设定、笔记与章节草稿，分门别类整理并匹配到当前作品。' },
} as const
const pageTitles: Record<SettingsTab, string> = {
  agents: 'Agent 设置',
  system: '全局提示词',
  models: '模型设置',
  mcp: 'MCP 接入',
  migration: '数据迁移',
  status: '运行状态',
}

const selected = ref<keyof typeof roleNames>(props.initialRole ?? 'chief')
watch(
  () => props.initialRole,
  (role) => {
    if (role && role in roleNames) selected.value = role
  },
)
const prompts=reactive<Record<string,string>>({})
const gatewaysSection = ref<HTMLElement>()
const newGatewayCard = ref<InstanceType<typeof GatewayCard>>()
const gatewayMap = computed(() => new Map(data.value.gateways.map((g) => [g.id, g])))
const modelGroups = computed(() => {
  const groups = new Map<string, { id: string; name: string; models: ModelEntry[] }>()
  for (const g of data.value.gateways) {
    groups.set(g.id, { id: g.id, name: g.name, models: [] })
  }
  for (const m of data.value.models) {
    if (!groups.has(m.gateway)) {
      groups.set(m.gateway, { id: m.gateway, name: '未命名网关', models: [] })
    }
    groups.get(m.gateway)!.models.push(m)
  }
  return [...groups.values()].filter((g) => g.models.length > 0)
})
const selectedModel = computed(() => {
  const { externalTakeover, bindings, models } = data.value
  if (externalTakeover?.mode === 'all' || externalTakeover?.roles.includes(selected.value)) return
  return models.find((m) => m.id === bindings[selected.value])
})
const usesExternalModel = computed(() => {
  const { externalTakeover, bindings } = data.value
  return !selectedModel.value && Boolean(
    bindings[selected.value] || externalTakeover?.roles.includes(selected.value) ||
    externalTakeover?.mode === 'all' || externalTakeover?.mode === 'fallback',
  )
})
function modelOptionLabel(m: ModelEntry) {
  const gw = gatewayMap.value.get(m.gateway)?.name
  return gw ? `[${gw}] ${m.name} · ${m.model}` : `${m.name} · ${m.model}`
}
async function refresh() {
  // Older installations may have external gateways. Keep their bindings intact, but
  // only offer ordinary HTTP gateways in the web editors.
  type StoredGateway = Omit<GatewayEntry, 'requestFrom'> & { requestFrom: GatewayEntry['requestFrom'] | 'mcp' | 'bridge' }
  const settings = await api<Omit<typeof data.value, 'gateways'> & { gateways: StoredGateway[] }>('/settings')
  const gateways = settings.gateways.filter((g): g is GatewayEntry => g.requestFrom === 'server' || g.requestFrom === 'client')
  const ids = new Set(gateways.map((g) => g.id))
  data.value = { ...settings, gateways, models: settings.models.filter((m) => ids.has(m.gateway)) }
  dataLoaded.value = true
  emit('changed', Boolean(data.value.modelReady ?? data.value.models.length > 0))
  if (data.value.writerStyles) emit('writerStylesChanged', data.value.writerStyles)
}
function onWriterStylesUpdated(catalog: WriterStyleCatalog) {
  data.value = { ...data.value, writerStyles: catalog }
  emit('writerStylesChanged', catalog)
}
async function maybeScrollToFocus() {
  if (props.tab !== 'agents' || props.initialFocus !== 'writer-styles') return
  if (selected.value !== 'writer') selected.value = 'writer'
  await nextTick()
  if (dataLoaded.value) {
    document.getElementById('writer-styles')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
}
watch(() => [props.initialFocus, props.tab, dataLoaded.value] as const, () => {
  void maybeScrollToFocus()
})
const notifyBusy = ref(false)
const notifyStatus = computed<{ tone: 'off' | 'ok' | 'warn'; text: string }>(() => {
  if (!notifyEnabled.value) {
    return { tone: 'off', text: '已关闭 · 仅在打开开关时向浏览器申请通知权限' }
  }
  if (browserPermission.value === 'granted') {
    return {
      tone: 'ok',
      text: '已授权 · 前台展示定制浮窗卡片，切到后台标签页时同步弹出浏览器通知',
    }
  }
  if (browserPermission.value === 'denied') {
    return {
      tone: 'warn',
      text: '浏览器已拦截系统通知 · 前台仍展示定制浮窗，如需后台提醒请在地址栏允许通知',
    }
  }
  if (browserPermission.value === 'unsupported') {
    return {
      tone: 'warn',
      text: '当前环境不支持浏览器系统通知 · 前台将展示定制浮窗卡片',
    }
  }
  return {
    tone: 'warn',
    text: '尚未授予浏览器通知权限 · 前台展示定制浮窗，重新开启可再次申请权限',
  }
})
async function onToggleNotify() {
  if (notifyBusy.value) return
  notifyBusy.value = true
  try {
    const res = await toggleNotifications(!notifyEnabled.value)
    emit('notice', res.message)
  } finally {
    notifyBusy.value = false
  }
}
function previewNotify() {
  showPreviewNotification()
}
onMounted(async () => {
  refreshBrowserPermission()
  await refresh()
  for (const role of Object.keys(roleNames) as (keyof typeof roleNames)[])
    prompts[role] = data.value.agents![role].prompt
  await maybeScrollToFocus()
})
async function savePrompt(reset=false){
  const role=selected.value
  await api('/settings/agents/'+role,'PUT',{prompt:reset?null:prompts[role]})
  await refresh()
  prompts[role]=data.value.agents![role].prompt
  emit('notice', reset?'已恢复内置提示词':'角色提示词已保存')
}
async function bind(role: string, event: Event) {
  await api('/settings/bindings', 'POST', {
    role,
    model: (event.target as HTMLSelectElement).value,
  })
  await refresh()
  emit('notice', '角色模型已更新')
}
async function setThinking(role: string, event: Event) {
  await api('/settings/agents/' + role, 'PUT', {
    thinkingLevel: (event.target as HTMLSelectElement).value,
  })
  await refresh()
  emit('notice', '角色思考强度已更新')
}
async function openNewGateway() {
  gatewaysSection.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  await newGatewayCard.value?.edit()
}
async function onMigrationImported(result: ImportMigrationResult) {
  await refresh()
  for (const role of Object.keys(roleNames) as (keyof typeof roleNames)[]) {
    if (data.value.agents?.[role]) prompts[role] = data.value.agents[role].prompt
  }
  emit('imported', result)
}
</script>
<template>
  <section class="settings-page">
    <div class="settings-hub-bar">
      <nav class="settings-hub-tabs" aria-label="配置与状态">
        <button
          v-for="item in hubTabs"
          :key="item.id"
          type="button"
          class="settings-hub-tab"
          :class="{ current: tab === item.id }"
          :aria-label="item.label"
          :aria-current="tab === item.id ? 'page' : undefined"
          @click="emit('switchTab', item.id)"
        >
          <UiIcon :name="item.icon" />
          <span class="hub-tab-full">{{ item.label }}</span>
          <span class="hub-tab-short">{{ item.shortLabel }}</span>
          <span
            v-if="item.id === 'models' && !hasModels"
            class="hub-tab-dot warn"
            aria-hidden="true"
            title="尚未配置模型"
          ></span>
          <span
            v-if="item.id === 'status' && (agentActiveCount ?? 0) > 0"
            class="hub-tab-badge"
            :title="`${agentRunningCount ?? 0} 运行中，${agentQueuedCount ?? 0} 排队中`"
          >
            {{ agentActiveCount }}
          </span>
          <span
            v-else-if="item.id === 'status' && hasUnreadFailures"
            class="hub-tab-dot error"
            aria-hidden="true"
            title="有未查看的异常任务"
          ></span>
        </button>
      </nav>
      <button type="button" class="settings-hub-back" @click="emit('back')">
        <UiIcon name="write" />返回工作台
      </button>
    </div>

    <header v-if="tab !== 'status'" class="page-head">
      <div class="heading-group">
        <h1>{{ pageTitles[tab] }}</h1>
        <span class="count" v-if="tab === 'system'">SYSTEM.md · 所有作品与角色</span>
        <span class="count" v-else-if="data.agents && tab !== 'migration' && tab !== 'mcp'">{{ tab === 'agents' ? Object.keys(roleNames).length + ' 个角色' : `${data.gateways.length} 个网关 · ${data.models.length} 个模型` }}</span>
        <span class="count" v-else-if="tab === 'mcp'">Streamable HTTP</span>
        <span class="count" v-else-if="tab === 'migration'">完整书库 · 章节归档状态 · 可选配置</span>
      </div>
      <div class="actions">
        <span class="change-state" v-if="tab === 'agents' && data.agents && prompts[selected] !== data.agents[selected].prompt">有未保存修改</span>
        <template v-if="tab === 'agents' && data.agents">
          <button type="button" @click="savePrompt(true)"><UiIcon name="reset" />恢复内置提示词</button>
          <button type="button" class="primary" :disabled="!prompts[selected]?.trim() || prompts[selected] === data.agents[selected].prompt" @click="savePrompt()"><UiIcon name="save" />保存角色提示词</button>
        </template>
      </div>
    </header>
    <SystemPromptPanel v-if="data.system" v-show="tab === 'system'"
      :active="tab === 'system'" :system="data.system" :writer-styles="data.writerStyles"
      :books="books" :current-book-id="currentBookId"
      @saved="data.system.prompt = $event" @notice="emit('notice', $event)" />
    <div v-if="data.agents" v-show="tab === 'models'" class="models-sections">
      <section ref="gatewaysSection" class="config-section" aria-labelledby="gateways-heading">
        <header class="config-section-head">
          <div class="config-section-title">
            <h2 id="gateways-heading">网关配置</h2>
            <span class="count">{{ data.gateways.length }} 个网关</span>
          </div>
          <p>配置 API 服务地址、默认协议与密钥，可供下方多个模型复用。</p>
        </header>
        <div class="config-grid" role="region" aria-label="网关列表">
          <GatewayCard v-for="g in data.gateways" :key="g.id" :entry="g"
            :refresh="refresh" @notice="emit('notice', $event)" />
          <GatewayCard ref="newGatewayCard" :refresh="refresh" @notice="emit('notice', $event)" />
        </div>
      </section>
      <section class="config-section" aria-labelledby="models-heading">
        <header class="config-section-head">
          <div class="config-section-title">
            <h2 id="models-heading">模型配置</h2>
            <span class="count">{{ data.models.length }} 个模型配置</span>
          </div>
          <p>选择所属网关并填写实际模型 ID；模型专属系统提示词按 Pi 的 <code>APPEND_SYSTEM.md</code> 层级注入，与 Agent 角色提示词叠加生效、互不覆盖。</p>
        </header>
        <div class="config-grid" role="region" aria-label="模型列表">
          <ModelCard v-for="m in data.models" :key="m.id" :entry="m" :gateways="data.gateways"
            :refresh="refresh" @notice="emit('notice', $event)" />
          <ModelCard :gateways="data.gateways" :refresh="refresh"
            @add-gateway="openNewGateway" @notice="emit('notice', $event)" />
        </div>
      </section>
    </div>
    <div v-if="tab === 'agents' && data.agents && !hasModels" class="setup-banner">
      <div class="setup-banner-copy">
        <UiIcon name="layers" />
        <div>
          <strong>尚未配置可用 AI 模型</strong>
          <p>使用内置 Agent 可前往「模型设置」。若用本地 Agent 自建子 Agent，连接 MCP 即可跳过模型配置。</p>
        </div>
      </div>
      <div class="actions">
        <button type="button" @click="emit('switchTab', 'mcp')">
          <UiIcon name="compass" />MCP 接入
        </button>
        <button type="button" class="primary" @click="emit('switchTab', 'models')">
          前往模型设置<UiIcon name="arrow-right" />
        </button>
      </div>
    </div>
    <section v-if="tab === 'agents' && data.agents" class="notify-pref-card" aria-label="任务完成通知设置">
      <div class="notify-pref-main">
        <span class="notify-pref-icon" :data-enabled="notifyEnabled ? 'true' : 'false'" aria-hidden="true">
          <UiIcon name="bell" />
        </span>
        <div class="notify-pref-copy">
          <div class="notify-pref-title-row">
            <h2>任务完成通知</h2>
            <span class="notify-pref-badge" :data-tone="notifyStatus.tone">
              {{ notifyEnabled ? '已开启' : '未开启' }}
            </span>
          </div>
          <p class="notify-pref-desc">
            Agent 完成任务后单次弹出定制提醒；多 Agent 拆分任务仅在全部完成后以最后完成的 Agent 为主触发一次。
          </p>
          <p class="notify-pref-status" :data-tone="notifyStatus.tone">{{ notifyStatus.text }}</p>
        </div>
      </div>
      <div class="notify-pref-controls">
        <button type="button" class="notify-preview-btn" @click="previewNotify">
          <UiIcon name="eye" />预览样式
        </button>
        <button
          type="button"
          role="switch"
          class="notify-switch"
          aria-label="开启 Agent 任务完成通知"
          :aria-checked="notifyEnabled"
          :disabled="notifyBusy"
          @click="onToggleNotify"
        >
          <span class="notify-switch-thumb" aria-hidden="true"></span>
        </button>
      </div>
    </section>
    <div class="role-workspace" v-if="tab === 'agents' && data.agents">
      <nav aria-label="选择角色" class="role-list">
        <h2>协作角色</h2>
        <button v-for="(name, role) in roleNames" :key="role" :aria-label="name"
          :aria-pressed="selected === role" @click="selected = role">
          <UiIcon :name="roleInfo[role].icon"/>{{ name }}
        </button>
      </nav>
      <section class="role-editor">
        <header class="role-head"><h2>{{ roleNames[selected] }}</h2><p>{{ roleInfo[selected].description }}</p></header>
        <div class="config-card">
          <header class="card-head"><h3>执行配置</h3><p>选择此角色使用的模型与思考强度；角色系统提示词对应 Pi 的项目级 <code>AGENTS.md</code>，衔接在模型 <code>APPEND_SYSTEM.md</code> 之后。</p></header>
          <div class="card-fields">
            <label>角色使用的模型
              <select id="role-model" :aria-label="roleNames[selected]" :value="selectedModel?.id ?? ''"
                :disabled="data.externalTakeover?.mode === 'all'" @change="bind(selected, $event)">
                <option v-if="!selectedModel" value="" disabled>{{ usesExternalModel ? '沿用已有外部模型' : '尚未绑定模型' }}</option>
                <optgroup v-for="group in modelGroups" :key="group.id" :label="group.name">
                  <option v-for="m in group.models" :key="m.id" :value="m.id">{{ modelOptionLabel(m) }}</option>
                </optgroup>
              </select>
              <span v-if="selectedModel" class="field-hint">
                所属网关：{{ gatewayMap.get(selectedModel.gateway)?.name ?? '未知网关' }}<template v-if="selectedModel.maxTokens"> · 输出上限 {{ selectedModel.maxTokens.toLocaleString() }} tok</template><template v-if="selectedModel.prompt?.trim()"> · 已启用模型 <code>APPEND_SYSTEM.md</code>（{{ selectedModel.prompt.trim().length }} 字）</template><template v-else> · 未配置模型 <code>APPEND_SYSTEM.md</code></template>
              </span>
            </label>
            <label>思考强度
              <select id="role-thinking" aria-label="思考强度"
                :value="data.agents[selected].thinkingLevel ?? 'high'"
                @change="setThinking(selected, $event)">
                <option v-for="(label, level) in thinkingLevelNames" :key="level" :value="level">{{ label }}</option>
              </select>
              <span class="field-hint">归档与连续性审稿默认低强度，文学审稿默认中强度，其余角色默认高强度；若所选网关或模型不支持推理参数，运行中会自动降级，不影响调用。</span>
            </label>
            <label>角色系统提示词（Pi AGENTS.md）
              <textarea id="role-prompt" v-model="prompts[selected]" rows="12"></textarea>
              <span class="field-hint">
                生效层级：全局 <code>SYSTEM.md</code> → 所绑模型的 <code>APPEND_SYSTEM.md</code>（若有） → 本角色 <code>AGENTS.md</code> → 本书文风 <code>style.md</code>（执笔/文学审稿）。
              </span>
            </label>
          </div>
        </div>
        <WriterStyleLibrary
          v-if="selected === 'writer' && data.writerStyles"
          id="writer-styles"
          :catalog="data.writerStyles"
          @updated="onWriterStylesUpdated"
          @notice="emit('notice', $event)"
        />
      </section>
      <nav class="section-index" aria-label="本页定位">
        <h2>本页</h2>
        <button @click="$el.querySelector('#role-model').scrollIntoView({ block: 'center' })">角色模型</button>
        <button @click="$el.querySelector('#role-thinking').scrollIntoView({ block: 'center' })">思考强度</button>
        <button @click="$el.querySelector('#role-prompt').focus()">系统提示词</button>
        <button v-if="selected === 'writer'" @click="$el.querySelector('#writer-styles')?.scrollIntoView({ block: 'start', behavior: 'smooth' })">风格预设库</button>
      </nav>
    </div>
    <McpSettings v-if="tab === 'mcp'" @notice="emit('notice', $event)" />
    <MigrationPanel
      v-if="tab === 'migration'"
      @notice="emit('notice', $event)"
      @imported="onMigrationImported"
    />
    <AgentStatus
      v-if="tab === 'status'"
      embedded
      :books="books"
      :current-book-id="currentBookId"
      :current-chapter-id="currentChapterId"
      :debug-target="debugTarget"
      @jump="emit('jumpAgent', $event)"
      @notice="emit('notice', $event)"
      @seen-failures="emit('seenFailures', $event)"
      @open-settings="emit('switchTab', $event)"
      @back="emit('back')"
    />
  </section>
</template>
<style scoped>
.settings-page { overflow:auto; flex:1; padding:clamp(16px,2.3vw,36px) clamp(20px,3vw,60px) 48px; }
.settings-hub-bar,.page-head,.role-workspace,.models-sections,.setup-banner,.notify-pref-card { max-width:1480px; margin-inline:auto; }
.settings-hub-bar { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:20px; padding-bottom:14px; border-bottom:1px solid var(--line); }
.settings-hub-tabs { display:inline-flex; align-items:center; flex-wrap:wrap; gap:4px; padding:3px; border-radius:10px; border:1px solid var(--line-strong); background:var(--field); }
.settings-hub-tab { position:relative; display:inline-flex; align-items:center; gap:6px; height:34px; padding:0 13px; border-radius:7px; border:1px solid transparent; background:transparent; color:var(--muted); font-size:13px; font-weight:500; white-space:nowrap; transition:background-color .15s ease, color .15s ease, border-color .15s ease; }
.settings-hub-tab:hover { color:var(--ink); background:var(--selection); }
.settings-hub-tab.current { background:var(--sheet); border-color:var(--line-input); color:var(--ink); font-weight:600; box-shadow:var(--shadow-xs); }
.settings-hub-tab .ui-icon { width:15px; height:15px; }
.hub-tab-short { display:none; }
.hub-tab-dot { width:7px; height:7px; border-radius:50%; flex:none; }
.hub-tab-dot.warn { background:var(--warn-dot); box-shadow:0 0 0 2px var(--warn-ring); }
.hub-tab-dot.error { background:var(--err-dot); box-shadow:0 0 0 2px var(--err-ring); }
.hub-tab-badge { display:inline-flex; align-items:center; justify-content:center; min-width:17px; height:17px; padding:0 5px; border-radius:99px; background:var(--primary-bg); color:var(--primary-ink); font-family:'IBM Plex Mono', ui-monospace, monospace; font-size:10.5px; font-weight:700; line-height:1; }
.settings-hub-back { flex:none; height:36px; padding:0 13px; white-space:nowrap; }
.notify-pref-card { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:16px; padding:15px 18px; margin-bottom:22px; border:1px solid var(--line); border-radius:12px; background:var(--paper); }
.notify-pref-main { display:flex; align-items:flex-start; gap:12px; min-width:0; flex:1 1 320px; }
.notify-pref-icon { width:36px; height:36px; border-radius:10px; flex:none; display:inline-flex; align-items:center; justify-content:center; border:1px solid var(--line-strong); background:var(--sheet); color:var(--muted); transition:background .18s ease, color .18s ease, border-color .18s ease; }
.notify-pref-icon[data-enabled=true] { background:var(--info-bg); border-color:var(--info-border); color:var(--accent); }
.notify-pref-copy { min-width:0; flex:1; }
.notify-pref-title-row { display:flex; align-items:center; gap:8px; }
.notify-pref-title-row h2 { margin:0; font-size:15px; font-weight:600; color:var(--ink); }
.notify-pref-badge { display:inline-flex; align-items:center; padding:1px 8px; border-radius:999px; font-size:11px; font-weight:500; background:var(--neutral-pill-bg); color:var(--neutral-pill-ink); }
.notify-pref-badge[data-tone=ok] { background:var(--ok-bg); color:var(--ok-ink); }
.notify-pref-badge[data-tone=warn] { background:var(--warn-bg); color:var(--warn-ink); }
.notify-pref-desc { margin:4px 0 0; font-size:13px; color:var(--ink-soft); line-height:1.5; }
.notify-pref-status { margin:4px 0 0; font-size:12px; color:var(--muted); line-height:1.45; }
.notify-pref-status[data-tone=ok] { color:var(--ok-ink); }
.notify-pref-status[data-tone=warn] { color:var(--warn-ink); }
.notify-pref-controls { display:flex; align-items:center; gap:12px; flex:none; }
.notify-preview-btn { font-size:12.5px; padding:6px 11px; }
.notify-switch { position:relative; width:46px; height:26px; padding:2px; border-radius:999px; border:1px solid var(--line-strong); background:var(--field); cursor:pointer; display:inline-flex; align-items:center; transition:background .2s ease, border-color .2s ease; }
.notify-switch:hover { border-color:var(--line-hover); }
.notify-switch[aria-checked=true] { background:var(--primary-bg); border-color:var(--primary-border); }
.notify-switch:disabled { opacity:.6; cursor:wait; }
.notify-switch-thumb { width:20px; height:20px; border-radius:50%; background:var(--sheet); box-shadow:0 1px 3px rgba(0,0,0,.22); transform:translateX(0); transition:transform .2s cubic-bezier(.22,1,.36,1); }
.notify-switch[aria-checked=true] .notify-switch-thumb { transform:translateX(20px); background:#fff; }
.setup-banner { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; padding:12px 16px; margin-bottom:20px; border:1px solid var(--warn-border); border-radius:11px; background:var(--warn-soft-bg); }
.setup-banner-copy { display:flex; align-items:flex-start; gap:10px; min-width:0; flex:1 1 260px; }
.setup-banner-copy .ui-icon { margin-top:2px; color:var(--warn-ink); }
.setup-banner-copy strong { display:block; font-size:14px; color:var(--warn-ink-strong); }
.setup-banner-copy p { margin:2px 0 0; font-size:12.5px; color:var(--warn-ink-muted); }
.page-head,.heading-group,.config-section-title { display:flex; align-items:center; gap:14px; }
.page-head { border-bottom:1px solid var(--line); justify-content:space-between; flex-wrap:wrap; padding-bottom:16px; margin-bottom:24px; }
.page-head h1 { font-size:22px; margin:0; }
.count,.change-state,.card-head p,.role-head p,.config-section-head p { font-size:13px; color:var(--muted); }
.models-sections { display:grid; gap:32px; }
.config-section + .config-section { padding-top:28px; border-top:1px solid var(--line); }
.config-section-head { margin:0 0 16px; }
.config-section-head h2 { margin:0; font-size:17px; }
.config-section-head p { margin:4px 0 0; }
.change-state { color:var(--warn-ink); }
.role-workspace { display:grid; grid-template-columns:clamp(142px,12vw,212px) minmax(0,1fr); gap:clamp(18px,1.7vw,32px); }
.role-list,.section-index { display:flex; flex-direction:column; align-self:start; gap:4px; }
.role-list h2,.section-index h2 { margin:0 10px 6px; font-size:12px; font-weight:500; color:var(--muted); }
.role-list button,.section-index button { text-align:left; border:0; background:transparent; padding:9px 12px; color:var(--muted); }
.role-list button:hover,.section-index button:hover,.role-list button[aria-pressed=true] { background:var(--selection); color:var(--ink); }
.role-head { margin:0 0 18px; }
.role-head h2,.card-head h2,.card-head h3 { margin:0; }
.role-head h2 { font-size:18px; }
.card-head p,.role-head p { margin:3px 0 0; }
.config-card { border:1px solid var(--line); border-radius:12px; overflow:hidden; background:var(--paper); }
.card-head { padding:16px 20px; border-bottom:1px solid var(--line); }
.card-head h2,.card-head h3 { font-size:15px; }
.card-fields { display:grid; gap:20px; padding:20px; }
.card-fields label { margin:0; }
.card-fields select { max-width:100%; }
.field-hint { display:block; margin-top:6px; font-size:12px; color:var(--muted); font-weight:400; }
.card-fields textarea { min-height:clamp(290px,37vh,510px); line-height:1.85; font-size:15px; padding:12px 14px; }
.section-index { display:none; }
.config-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr)); gap:16px; align-items:stretch; }
@media(min-width:1600px) {
  .role-workspace { grid-template-columns:210px minmax(0,1fr) 170px; }
  .section-index { display:flex; border-left:1px solid var(--line); padding-left:12px; }
}
@media(max-width:850px) {
  .settings-page { padding:14px 14px 32px; }
  .settings-hub-bar { flex-direction:column; align-items:stretch; gap:8px; margin-bottom:14px; padding-bottom:12px; }
  .settings-hub-tabs { width:100%; display:grid; grid-template-columns:repeat(6,minmax(0,1fr)); gap:2px; padding:3px; }
  .settings-hub-tab { height:32px; padding:0 4px; font-size:12px; gap:3px; justify-content:center; min-width:0; }
  .settings-hub-tab .ui-icon { width:13px; height:13px; }
  .hub-tab-full { display:none; }
  .hub-tab-short { display:inline; overflow:hidden; text-overflow:ellipsis; }
  .settings-hub-back { align-self:flex-end; height:30px; padding:0 10px; font-size:12px; }
  .notify-pref-card { padding:13px 14px; gap:12px; margin-bottom:16px; }
  .notify-pref-controls { width:100%; justify-content:space-between; padding-top:8px; border-top:1px solid var(--line-soft); }
  .page-head { align-items:flex-start; flex-wrap:wrap; gap:10px; margin-bottom:18px; }
  .page-head .actions { gap:6px; }
  .page-head .actions button { padding:5px 10px; font-size:12.5px; }
  .role-workspace { grid-template-columns:minmax(0,1fr); }
  .role-list { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:4px; }
  .role-list h2 { grid-column:1/-1; }
  .role-list button { padding:7px 5px; font-size:13px; justify-content:center; gap:4px; }
  .card-fields { padding:14px; }
}
@media(max-width:520px) {
  .settings-hub-tab .ui-icon { display:none; }
}
</style>
