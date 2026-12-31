<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { api, clientId, protocolNames, type GatewayEntry, type ModelEntry } from './client'
import UiIcon from './UiIcon.vue'
import { confirmAction } from './confirmDialog'

const props = defineProps<{
  entry?: ModelEntry
  gateways: GatewayEntry[]
  refresh: () => Promise<void>
}>()
const emit = defineEmits<{ notice: [message: string]; addGateway: [] }>()
const draft = ref<ModelEntry | null>(null)
const maxTokensInput = ref<string | number>('')
const busy = ref(false)
const feedback = ref('')
const error = ref('')
const firstField = ref<HTMLInputElement>()
const opener = ref<HTMLButtonElement>()
const gateway = computed(() => props.gateways.find(g => g.id === props.entry?.gateway))
watch(() => props.gateways, gateways => {
  if (!draft.value) return
  if (!gateways.some(g => g.id === draft.value!.gateway)) {
    draft.value.gateway = gateways[0]?.id ?? ''
  }
})
async function edit() {
  draft.value = props.entry
    ? { timeoutSec: 1200, maxTokens: null, ...props.entry }
    : {
        id: clientId(),
        name: '',
        model: '',
        gateway: props.gateways[0]?.id ?? '',
        protocol: null,
        prompt: '',
        timeoutSec: 1200,
        maxTokens: null,
      }
  maxTokensInput.value = draft.value.maxTokens != null ? String(draft.value.maxTokens) : ''
  feedback.value = ''
  error.value = ''
  await nextTick()
  firstField.value?.focus()
}
async function close() {
  draft.value = null
  error.value = ''
  await nextTick()
  opener.value?.focus()
}
async function test(id: string) {
  const result = await api('/settings/models/' + id + '/test', 'POST')
  return '模型响应 · ' + result.text
}
async function testSaved() {
  if (!props.entry || busy.value) return
  busy.value = true
  feedback.value = error.value = ''
  try {
    feedback.value = await test(props.entry.id)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
async function save(event: SubmitEvent) {
  if (!draft.value || !draft.value.gateway || busy.value) return
  const rawMax = String(maxTokensInput.value ?? '').trim()
  const parsedMax = rawMax === '' ? null : Number(rawMax)
  if (parsedMax !== null && (!Number.isInteger(parsedMax) || parsedMax < 256 || parsedMax > 1048576)) {
    error.value = '最大输出 tokens 须为 256 至 1048576 之间的整数，或留空跟随角色默认'
    return
  }
  const shouldTest = (event.submitter as HTMLButtonElement | null)?.value === 'test'
  const id = draft.value.id
  busy.value = true
  error.value = ''
  try {
    await api('/settings/models', 'POST', { ...draft.value, maxTokens: parsedMax })
    await props.refresh()
    await close()
    emit('notice', '模型已保存')
    if (shouldTest) {
      try {
        emit('notice', await test(id))
      } catch (e) {
        emit('notice', '模型已保存，测试失败 · ' + (e instanceof Error ? e.message : String(e)))
      }
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
async function remove() {
  if (!props.entry || busy.value) return
  const ok = await confirmAction({
    tone: 'danger',
    icon: 'trash',
    eyebrow: '配置删除确认',
    title: '删除模型配置',
    subject: `「${props.entry.name}」`,
    message: '确认删除该模型配置吗？',
    warning: '若已有 Agent 角色绑定此模型，删除后需在角色设置中重新指定模型。',
    confirmText: '确认删除',
  })
  if (!ok) return
  busy.value = true
  error.value = ''
  try {
    await api('/settings/models/' + props.entry.id, 'DELETE')
    emit('notice', '模型已删除')
    await props.refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <form v-if="draft" class="entry-editor" @submit.prevent="save">
    <h3>{{ entry ? '编辑模型' : '新增模型' }}</h3>
    <fieldset :disabled="busy">
      <label>显示名称<input ref="firstField" v-model.trim="draft.name" required maxlength="240" placeholder="正文写作" /></label>
      <label>模型 ID<input v-model.trim="draft.model" required maxlength="240" placeholder="网关提供的模型标识" /></label>
      <label>所属网关<select v-model="draft.gateway" required>
        <option v-if="!gateways.length" value="" disabled>请先添加网关</option>
        <option v-for="g in gateways" :key="g.id" :value="g.id">{{ g.name }}</option>
      </select></label>
      <button v-if="!gateways.length" type="button" @click="emit('addGateway')">先添加网关</button>
      <label>协议<select v-model="draft.protocol">
        <option :value="null">继承网关</option>
        <option v-for="(name, id) in protocolNames" :key="id" :value="id">{{ name }}</option>
      </select></label>
      <label>单次超时（秒）<input type="number" min="30" max="3600" step="1" v-model.number="draft.timeoutSec" placeholder="默认 1200 秒（20 分钟）" /></label>
      <label>最大输出（tokens）<input type="number" min="256" max="1048576" step="1" v-model="maxTokensInput" placeholder="留空跟随角色默认（12K–32K）" />
        <span class="field-hint">留空时按各 Agent 默认上限（12K–32K）；填具体值则按该上限发送（如 65536、393216），上游若超限会自动阶梯降级。</span>
      </label>
      <label class="wide">
        模型专属系统提示词（Pi APPEND_SYSTEM.md）
        <textarea
          v-model="draft.prompt"
          rows="5"
          maxlength="20000"
          placeholder="可选：按 Pi 的 APPEND_SYSTEM.md 层级追加到全局 SYSTEM.md 之后，不会覆盖 Agent 角色提示词"
        ></textarea>
        <span class="field-hint">
          按 Pi 分层叠加生效：全局 <code>SYSTEM.md</code> → 本项（<code>APPEND_SYSTEM.md</code>）→ Agent 角色规范（<code>AGENTS.md</code>）→ 本书文风（<code>style.md</code>），互不覆盖。
        </span>
      </label>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions"><button :disabled="!draft.gateway" class="primary">保存模型</button>
        <button value="test" :disabled="!draft.gateway">保存并测试</button>
        <button type="button" @click="close">取消</button></div>
    </fieldset>
  </form>
  <article v-else-if="entry" class="entry-card" :aria-label="entry.name">
    <header>
      <UiIcon name="layers"/><h3>{{ entry.name }}</h3>
      <div class="entry-tools">
        <button ref="opener" aria-label="编辑" title="编辑模型" :disabled="busy" @click="edit"><UiIcon name="write"/></button>
        <button :aria-label="busy ? '测试中' : '测试模型'" :title="busy ? '测试中' : '测试模型'" :disabled="busy" @click="testSaved"><UiIcon name="play"/></button>
        <button aria-label="删除" title="删除模型" :disabled="busy" @click="remove"><UiIcon name="trash"/></button>
      </div>
    </header>
    <p class="entry-address">{{ entry.model }}</p>
    <dl>
      <dt>网关</dt><dd>{{ gateway?.name }}</dd>
      <dt>协议</dt><dd>{{ protocolNames[entry.protocol ?? gateway?.protocol ?? 'chat'] }}</dd>
      <dt>超时</dt><dd>{{ entry.timeoutSec ?? 1200 }} 秒</dd>
      <dt>输出上限</dt><dd>{{ entry.maxTokens ? `${entry.maxTokens.toLocaleString()} tok` : '跟随角色默认' }}</dd>
      <template v-if="entry.prompt?.trim()"><dt>APPEND_SYSTEM</dt><dd>已配置（{{ entry.prompt.trim().length }} 字）</dd></template>
    </dl>
    <p v-if="busy" role="status">测试中…</p>
    <p v-else-if="feedback" role="status">{{ feedback }}</p><p v-if="error" class="error" role="alert">{{ error }}</p>
  </article>
  <button v-else ref="opener" :disabled="busy" class="entry-add" @click="edit"><UiIcon name="plus"/>新增模型</button>
</template>
