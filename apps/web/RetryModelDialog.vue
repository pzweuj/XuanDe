<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api, roleNames, type ModelEntry } from './client'
import UiIcon from './UiIcon.vue'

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
      class="xd-dialog retry-dialog"
      data-tone="primary"
      aria-label="选择重试模型"
      @cancel.prevent="!submitting && emit('close')"
      @click.self="!submitting && emit('close')"
    >
      <form class="retry-form" @submit.prevent="submit">
        <span class="xd-dialog-rule" aria-hidden="true"></span>
        <header class="xd-dialog-head">
          <span class="xd-dialog-emblem" aria-hidden="true">
            <UiIcon name="reset" />
          </span>
          <div class="xd-dialog-heading">
            <span class="xd-dialog-eyebrow">任务重试</span>
            <h3 class="xd-dialog-title">选择重试模型</h3>
          </div>
          <button
            type="button"
            class="xd-dialog-close"
            aria-label="关闭重试模型弹窗"
            :disabled="submitting"
            @click="emit('close')"
          >
            <UiIcon name="x" />
          </button>
        </header>
        <div class="xd-dialog-body">
          <div class="xd-dialog-subject">{{ task }}</div>
          <p v-if="!options && !error" role="status">正在读取模型列表…</p>
          <p v-else-if="options && !options.models.length">暂无可用模型，请先在模型设置中添加。</p>
          <template v-else-if="options">
            <p>将重新执行整个任务。所选模型仅供「{{ roleNames[options.role] }}」本次使用，不会更改角色绑定。</p>
            <div v-if="originalMissing" class="xd-dialog-callout is-danger">
              <UiIcon name="alert-triangle" />
              <span>原模型已删除，请选择其他模型。</span>
            </div>
            <div class="models" role="radiogroup" aria-label="重试模型">
              <label v-for="m in options.models" :key="m.id" :class="{ selected: selected === m.id }">
                <input v-model="selected" type="radio" name="model" :value="m.id" :disabled="submitting" />
                <span class="model-info">
                  <strong>{{ m.name }}</strong>
                  <small>{{ m.gatewayName }} · {{ m.model }}</small>
                </span>
                <small v-if="m.id === options.originalModelId" class="model-badge">原模型</small>
                <small v-else-if="m.id === options.boundModelId" class="model-badge">当前绑定</small>
              </label>
            </div>
          </template>
          <div v-if="error" class="xd-dialog-callout is-danger" role="alert">
            <UiIcon name="alert-triangle" />
            <span>{{ error }}</span>
          </div>
        </div>
        <footer class="xd-dialog-foot">
          <span class="xd-dialog-kbd-hint" aria-hidden="true">
            <kbd>Esc</kbd> 取消
          </span>
          <div class="xd-dialog-actions">
            <button
              type="button"
              class="xd-dialog-btn xd-dialog-btn-cancel"
              :disabled="submitting"
              @click="emit('close')"
            >
              取消
            </button>
            <button
              type="submit"
              class="xd-dialog-btn xd-dialog-btn-primary"
              :disabled="!selected || submitting"
            >
              <span v-if="submitting" class="xd-dialog-spinner" aria-hidden="true"></span>
              {{ submitting ? '重试中…' : '确认重试' }}
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
.retry-dialog {
  padding: 0;
  margin: auto;
  width: min(468px, calc(100vw - 24px));
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 32px);
  overflow: hidden;
  overflow-wrap: anywhere;
}
.retry-dialog::backdrop {
  background: rgba(24, 21, 17, 0.44);
  backdrop-filter: blur(6px) saturate(1.06);
  -webkit-backdrop-filter: blur(6px) saturate(1.06);
}
:global(:root[data-theme='dark']) .retry-dialog::backdrop {
  background: rgba(8, 10, 14, 0.68);
}
.retry-form {
  display: flex;
  flex-direction: column;
  max-height: calc(100dvh - 34px);
  min-width: 0;
}
.models {
  display: grid;
  gap: 7px;
  max-height: min(320px, 40dvh);
  overflow-y: auto;
  min-width: 0;
}
.models label {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  margin: 0;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--paper);
  cursor: pointer;
  min-width: 0;
  transition: background-color 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}
.models label:hover {
  background: var(--hover-soft);
  border-color: var(--line-hover);
}
.models label.selected {
  background: var(--selected-soft-bg);
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--info-ring);
}
.models input[type='radio'] {
  width: auto;
  margin: 0;
  accent-color: var(--accent);
}
.model-info {
  min-width: 0;
}
.model-info strong {
  display: block;
  font-size: 13.5px;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.model-info small {
  display: block;
  color: var(--muted);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.model-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--line-strong);
  background: var(--sheet);
  color: var(--muted);
  font-size: 11px;
  white-space: nowrap;
}
.models label.selected .model-badge {
  border-color: var(--info-border);
  color: var(--info-ink);
  background: var(--info-soft-bg);
}
</style>
