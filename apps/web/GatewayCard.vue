<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { forgetGateway, localKey, saveLocalGateway } from './browserGateway'
import { api, clientId, protocolNames, requestFromNames, type GatewayEntry } from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{ entry?: GatewayEntry; refresh: () => Promise<void> }>()
const emit = defineEmits<{ notice: [message: string] }>()
const draft = ref<(GatewayEntry & { key: string }) | null>(null)
const saving = ref(false)
const error = ref('')
const firstField = ref<HTMLInputElement>()
const opener = ref<HTMLButtonElement>()
watch(
  () => draft.value?.requestFrom,
  (nextMode) => {
    if (!draft.value) return
    draft.value.key = ''
    if (nextMode === 'mcp' && !draft.value.url.startsWith('mcp://')) {
      draft.value.url = 'mcp://default'
    } else if (
      nextMode === 'bridge' &&
      !draft.value.url.startsWith('bridge://') &&
      !/^https?:\/\//i.test(draft.value.url)
    ) {
      draft.value.url = 'bridge://default'
    } else if (
      (nextMode === 'server' || nextMode === 'client') &&
      /^(mcp|bridge):\/\//i.test(draft.value.url)
    ) {
      draft.value.url = ''
    }
  },
)

async function edit() {
  if (!draft.value) {
    draft.value = {
      ...(props.entry ?? {
        id: clientId(),
        name: '',
        url: '',
        protocol: 'chat',
        requestFrom: 'server',
        maxConcurrency: 3,
      }),
      maxConcurrency: props.entry?.maxConcurrency ?? 3,
      requestFrom: props.entry?.requestFrom ?? 'server',
      key: '',
    }
    error.value = ''
  }
  await nextTick()
  firstField.value?.focus()
}
defineExpose({ edit })
async function close() {
  draft.value = null
  await nextTick()
  opener.value?.focus()
}
async function save() {
  if (!draft.value || saving.value) return
  saving.value = true
  error.value = ''
  try {
    const { key, ...gateway } = draft.value
    const sendPayload =
      gateway.requestFrom === 'server' ? { ...gateway, key } : gateway
    await api('/settings/gateways', 'POST', sendPayload)
    saveLocalGateway(gateway, key)
    draft.value.key = ''
    await props.refresh()
    await close()
    emit('notice', '网关已保存')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}
async function remove() {
  if (!props.entry || saving.value) return
  if (!window.confirm(`确定删除网关「${props.entry.name}」？`)) return
  saving.value = true
  error.value = ''
  try {
    await api('/settings/gateways/' + props.entry.id, 'DELETE')
    forgetGateway(props.entry.id)
    await props.refresh()
    emit('notice', '网关已删除')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}
</script>
<template>
  <form v-if="draft" class="entry-editor" @submit.prevent="save">
    <h3>{{ entry ? '编辑网关' : '新增网关' }}</h3>
    <fieldset :disabled="saving">
      <label>名称<input ref="firstField" v-model.trim="draft.name" required maxlength="240" placeholder="我的网关" /></label>
      <label>请求发起方<select v-model="draft.requestFrom">
        <option value="server">服务端（默认）</option>
        <option value="client">客户端（当前浏览器）</option>
        <option value="mcp">MCP 外部 Agent（接单 / Sampling）</option>
        <option value="bridge">本地 CLI 桥接（本机 claude / codex / 本地网关）</option>
      </select></label>
      <label v-if="draft.requestFrom === 'mcp'">
        目标 Agent 标识
        <input v-model.trim="draft.url" type="text" required placeholder="mcp://default" />
      </label>
      <label v-else-if="draft.requestFrom === 'bridge'">
        桥接节点标识或本机 API 地址
        <input v-model.trim="draft.url" type="text" required placeholder="bridge://default 或 http://127.0.0.1:11434/v1" />
      </label>
      <label v-else>
        Base URL
        <input v-model.trim="draft.url" type="url" required placeholder="https://gateway.example.com/v1" />
      </label>
      <label v-if="draft.requestFrom !== 'mcp'">默认协议<select v-model="draft.protocol"><option v-for="(name, id) in protocolNames" :key="id" :value="id">{{ name }}</option></select></label>
      <label>最大并发数（默认 3）<input v-model.number="draft.maxConcurrency" type="number" min="1" max="16" /></label>
      <label v-if="draft.requestFrom === 'client'">浏览器 API Key
        <input v-model="draft.key" type="password" autocomplete="off" maxlength="8192"
          :placeholder="localKey(draft) ? '留空保留本机密钥' : '无需密钥时可留空'" />
      </label>
      <label v-else-if="draft.requestFrom === 'server'">服务端 API Key<input v-model="draft.key" type="password" autocomplete="off"
        :placeholder="entry && entry.url === draft.url ? '留空保留服务端密钥' : '无需密钥时可留空'" /></label>
      <p v-if="draft.requestFrom === 'client'" class="wide field-hint">
        密钥只保存在此浏览器的本地存储中，退出登录后仍保留，请仅在可信设备使用。网关须允许跨域请求（CORS）。任务期间请保持此标签页打开，断开后不会切换到服务端。
      </p>
      <p v-else-if="draft.requestFrom === 'mcp'" class="wide field-hint">
        由已连接 XuanDe MCP 的外部 Agent（Claude Code / Codex / Antigravity）通过 MCP Sampling 或 <code>model_task_wait</code> 接单执行，无需 API Key。请前往「MCP 接入」页生成并管理 MCP Key。
      </p>
      <p v-else-if="draft.requestFrom === 'bridge'" class="wide field-hint">
        通过本机运行的 <code>xuande-bridge.mjs</code> 反向连接 XuanDe，无需保持浏览器打开。填 <code>bridge://worker名</code> 可调度本机 <code>claude</code> / <code>codex</code> CLI；填本机 HTTP(S) 地址则由本地桥接转发 OpenAI 兼容请求。
      </p>
      <p v-if="draft.requestFrom === 'server' && entry && entry.url !== draft.url.replace(/\/+$/, '')" class="wide field-hint">更换地址会清除旧密钥，请按需重新填写。</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions"><button class="primary">保存网关</button><button type="button" @click="close">取消</button></div>
    </fieldset>
  </form>
  <article v-else-if="entry" class="entry-card" :aria-label="entry.name">
    <header>
      <UiIcon name="server"/><h3>{{ entry.name }}</h3>
      <div class="entry-tools">
        <button ref="opener" aria-label="编辑" title="编辑网关" @click="edit"><UiIcon name="write"/></button>
        <button aria-label="删除" title="删除网关" :disabled="saving" @click="remove"><UiIcon name="trash"/></button>
      </div>
    </header>
    <p class="entry-address">{{ entry.url }}</p>
    <dl>
      <dt>默认协议</dt><dd>{{ entry.requestFrom === 'mcp' ? 'MCP 协议' : protocolNames[entry.protocol] }}</dd>
      <dt>请求发起方</dt><dd>{{ requestFromNames[entry.requestFrom] ?? '服务端' }}</dd>
      <dt>最大并发</dt><dd>{{ entry.maxConcurrency ?? 3 }} 路</dd>
    </dl>
    <p v-if="entry.requestFrom === 'client' && localKey(entry) === undefined" class="field-hint">请在本浏览器编辑并保存此网关后使用。</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
  </article>
  <button v-else ref="opener" class="entry-add" @click="edit"><UiIcon name="plus"/>新增网关</button>
</template>
