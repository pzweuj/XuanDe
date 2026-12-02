<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { api, clientId, protocolNames, type GatewayEntry } from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{ entry?: GatewayEntry; refresh: () => Promise<void> }>()
const emit = defineEmits<{ notice: [message: string] }>()
const draft = ref<(GatewayEntry & { key: string }) | null>(null)
const saving = ref(false)
const error = ref('')
const firstField = ref<HTMLInputElement>()
const opener = ref<HTMLButtonElement>()

async function edit() {
  if (!draft.value) {
    draft.value = {
      ...(props.entry ?? { id: clientId(), name: '', url: '', protocol: 'chat', maxConcurrency: 3 }),
      maxConcurrency: props.entry?.maxConcurrency ?? 3,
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
    await api('/settings/gateways', 'POST', draft.value)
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
      <label>Base URL<input v-model.trim="draft.url" type="url" required placeholder="https://gateway.example.com/v1" /></label>
      <label>默认协议<select v-model="draft.protocol"><option v-for="(name, id) in protocolNames" :key="id" :value="id">{{ name }}</option></select></label>
      <label>最大并发数（默认 3）<input v-model.number="draft.maxConcurrency" type="number" min="1" max="16" /></label>
      <label>API Key<input v-model="draft.key" type="password" autocomplete="off" :placeholder="entry ? '留空保留原密钥' : '无需密钥时可留空'" /></label>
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
      <dt>最大并发</dt><dd>{{ entry.maxConcurrency ?? 3 }} 路</dd>
    </dl>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
  </article>
  <button v-else ref="opener" class="entry-add" @click="edit"><UiIcon name="plus"/>新增网关</button>
</template>
