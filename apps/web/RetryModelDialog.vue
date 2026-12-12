<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api, roleNames, type ModelEntry } from './client'

const props = defineProps<{ path: string; task: string }>()
const emit = defineEmits<{ close: []; retried: [id: string] }>()
interface RetryOptions {
  role: keyof typeof roleNames
  originalModelId?: string
  boundModelId?: string
  models: (Pick<ModelEntry, 'id' | 'name' | 'model'> & { gatewayName: string })[]
}

const dialog = ref<HTMLDialogElement>()
const options = ref<RetryOptions>()
const selected = ref('')
const submitting = ref(false)
const error = ref('')
const originalMissing = computed(() => {
  const data = options.value
  return data?.originalModelId && !data.models.some((m) => m.id === data.originalModelId)
})

onMounted(async () => {
  dialog.value?.showModal()
  try {
    const data = await api<RetryOptions>(props.path + '/retry-options')
    const preferred = data.originalModelId || data.boundModelId
    const index = data.models.findIndex((m) => m.id === preferred)
    if (index >= 0) {
      selected.value = data.models[index].id
      data.models.unshift(...data.models.splice(index, 1))
    }
    options.value = data
  } catch (err) {
    error.value = err instanceof Error ? err.message : '读取模型列表失败'
  }
})

async function submit() {
  if (!selected.value || submitting.value) return
  submitting.value = true
  error.value = ''
  try {
    const result = await api<{ graphId: string } | { jobId: string } | { id: string }>(
      props.path + '/retry', 'POST', { modelId: selected.value },
    )
    emit('retried', 'graphId' in result ? result.graphId : 'jobId' in result ? result.jobId : result.id)
    emit('close')
  } catch (err) {
    error.value = err instanceof Error ? err.message : '重试失败'
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="v2-confirm-modal retry-dialog"
      aria-label="选择重试模型"
      @cancel.prevent="!submitting && emit('close')"
      @click.self="!submitting && emit('close')"
    >
      <form @submit.prevent="submit">
        <header class="v2-confirm-modal-head"><h3>选择重试模型</h3></header>
        <div class="v2-confirm-modal-body">
          <strong>{{ task }}</strong>
          <p v-if="!options && !error" role="status">正在读取模型列表…</p>
          <p v-else-if="options && !options.models.length">暂无可用模型，请先在模型设置中添加。</p>
          <template v-else-if="options">
            <p>将重新执行整个任务。所选模型仅供「{{ roleNames[options.role] }}」本次使用，不会更改角色绑定。</p>
            <p v-if="originalMissing" class="v2-confirm-modal-warn">原模型已删除，请选择其他模型。</p>
            <div class="models" role="radiogroup" aria-label="重试模型">
              <label v-for="m in options.models" :key="m.id" :class="{ selected: selected === m.id }">
                <input v-model="selected" type="radio" name="model" :value="m.id" :disabled="submitting" />
                <span><strong>{{ m.name }}</strong><small>{{ m.gatewayName }} · {{ m.model }}</small></span>
                <small v-if="m.id === options.originalModelId">原模型</small>
                <small v-else-if="m.id === options.boundModelId">当前绑定</small>
              </label>
            </div>
          </template>
          <p v-if="error" class="v2-confirm-modal-warn" role="alert">{{ error }}</p>
        </div>
        <footer class="v2-confirm-modal-foot">
          <button type="button" :disabled="submitting" @click="emit('close')">取消</button>
          <button type="submit" class="primary" :disabled="!selected || submitting">
            {{ submitting ? '重试中…' : '确认重试' }}
          </button>
        </footer>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
.retry-dialog {
  padding: 0;
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 32px);
  overflow: auto;
  overflow-wrap: anywhere;
}
.retry-dialog::backdrop {
  background: rgb(0 0 0 / 40%);
}
.models {
  display: grid;
  gap: 6px;
  max-height: min(340px, 42dvh);
  overflow-y: auto;
}
.models label {
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  margin: 0;
  border: 1px solid var(--line);
  border-radius: 8px;
  cursor: pointer;
}
.models label:hover {
  background: var(--hover-soft);
}
.models label.selected {
  background: var(--selected-soft-bg);
  border-color: var(--accent);
}
.models small {
  display: block;
  color: var(--muted);
  font-size: 12px;
}
</style>
