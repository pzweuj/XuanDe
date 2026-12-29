<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { forgetGateway, localKey, saveLocalGateway } from './browserGateway'
import { api, clientId, protocolNames, requestFromNames, type GatewayEntry } from './client'
import UiIcon from './UiIcon.vue'
import { confirmAction } from './confirmDialog'

const props = defineProps<{ entry?: GatewayEntry; refresh: () => Promise<void> }>()
const emit = defineEmits<{ notice: [message: string] }>()
const draft = ref<(GatewayEntry & { key: string }) | null>(null)
const saving = ref(false)
const error = ref('')
const firstField = ref<HTMLInputElement>()
const opener = ref<HTMLButtonElement>()
watch(
  () => draft.value?.requestFrom,
  () => {
    if (draft.value) draft.value.key = ''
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
  const ok = await confirmAction({
    tone: 'danger',
    icon: 'server',
    eyebrow: '配置删除确认',
    title: '删除模型网关',
    subject: `「${props.entry.name}」`,
    message: '确认删除该网关配置吗？',
    warning: '若存在绑定此网关的模型配置，删除后相关模型将无法正常调用；浏览器本地保存的密钥也会一并清除。',
    confirmText: '确认删除',
  })
  if (!ok) return
  saving.value = true
  error.value = ''
  try {
    await api('/settings/gateways/' + props.entry.id, 'DELETE')
    forgetGateway(props.entry.id)
    emit('notice', '网关已删除')
    await props.refresh()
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
      </select></label>
      <label>
        Base URL
        <input v-model.trim="draft.url" type="url" required placeholder="https://gateway.example.com/v1" />
      </label>
      <label>默认协议<select v-model="draft.protocol"><option v-for="(name, id) in protocolNames" :key="id" :value="id">{{ name }}</option></select></label>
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
      <dt>默认协议</dt><dd>{{ protocolNames[entry.protocol] }}</dd>
      <dt>请求发起方</dt><dd>{{ requestFromNames[entry.requestFrom] ?? '服务端' }}</dd>
      <dt>最大并发</dt><dd>{{ entry.maxConcurrency ?? 3 }} 路</dd>
    </dl>
    <p v-if="entry.requestFrom === 'client' && localKey(entry) === undefined" class="field-hint">请在本浏览器编辑并保存此网关后使用。</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
  </article>
  <button v-else ref="opener" class="entry-add" @click="edit"><UiIcon name="plus"/>新增网关</button>
</template>
