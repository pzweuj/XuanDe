<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { countWords } from './client'
import type { SelectionPosition } from './textarea-caret'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  text: string
  position: SelectionPosition | null
  busy?: boolean
}>()

const emit = defineEmits<{
  annotate: [issue: string]
  askChief: []
  copy: []
  dismiss: []
}>()

const mode = ref<'bar' | 'annotate'>('bar')
const note = ref('')
const noteInput = ref<HTMLInputElement>()

watch(
  () => props.text,
  () => {
    mode.value = 'bar'
    note.value = ''
  },
)

function openAnnotate() {
  mode.value = 'annotate'
  note.value = ''
  void nextTick(() => noteInput.value?.focus())
}

function submitAnnotate() {
  const issue = note.value.trim()
  if (!issue) return
  emit('annotate', issue)
  mode.value = 'bar'
  note.value = ''
}
</script>
<template>
  <div
    v-if="text.trim() && position"
    class="selection-toolbar"
    :class="[`place-${position.placement}`, { expanded: mode !== 'bar' }]"
    :style="{
      left: position.left + 'px',
      top: position.top + 'px',
    }"
    role="toolbar"
    aria-label="正文选区快捷操作"
    @mousedown.prevent
  >
    <div v-if="mode === 'bar'" class="st-row">
      <span class="st-count">已选 {{ countWords(text) }} 字</span>
      <button
        type="button"
        class="st-btn st-primary"
        title="为选中正文添加作者批注（不会自动触发改稿，确认后才执行）"
        @click="openAnnotate"
      >
        <UiIcon name="bookmark" />添加批注
      </button>
      <button
        type="button"
        class="st-btn"
        :disabled="busy"
        title="携带这段正文向主编提问或布置任务"
        @click="emit('askChief')"
      >
        <UiIcon name="chat" />问主编
      </button>
      <button
        type="button"
        class="st-btn st-icon-only"
        title="复制选中片段"
        aria-label="复制选中片段"
        @click="emit('copy')"
      >
        <UiIcon name="copy" />
      </button>
    </div>

    <form
      v-else
      class="st-rewrite-form"
      @submit.prevent="submitAnnotate"
      @mousedown.stop
    >
      <input
        ref="noteInput"
        v-model="note"
        type="text"
        class="st-input"
        placeholder="输入你的修改意见（回车加入批注轨道，确认后才改稿）…"
        aria-label="划词批注意见"
        @keydown.esc.stop.prevent="mode = 'bar'"
      />
      <button type="submit" class="st-btn st-primary" :disabled="!note.trim()">
        <UiIcon name="check" />保存批注
      </button>
      <button type="button" class="st-btn" @click="mode = 'bar'">返回</button>
    </form>
  </div>
</template>
<style scoped>
.selection-toolbar {
  position: absolute;
  z-index: 12;
  transform: translate(-50%, -100%);
  max-width: min(calc(100% - 16px), 460px);
  padding: 5px 6px;
  border-radius: 10px;
  border: 1px solid var(--line-strong);
  background: var(--sheet);
  color: var(--ink);
  box-shadow: var(--shadow-md);
  transition: opacity 0.12s ease;
}
.selection-toolbar.place-below {
  transform: translate(-50%, 0);
}
.st-row {
  display: flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.st-count {
  font-size: 12px;
  color: var(--muted);
  padding: 0 6px 0 4px;
  border-right: 1px solid var(--line);
}
.st-btn {
  padding: 3px 9px;
  font-size: 12px;
  line-height: 1.4;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink);
  gap: 4px;
}
.st-btn:hover:not(:disabled) {
  background: var(--field);
}
.st-btn .ui-icon {
  width: 13px;
  height: 13px;
}
.st-primary {
  background: var(--primary-bg);
  border-color: var(--primary-border);
  color: var(--primary-ink);
}
.st-primary:hover:not(:disabled) {
  background: var(--primary-hover);
  color: var(--primary-ink);
}
.st-icon-only {
  padding: 4px 6px;
}
.st-rewrite-form {
  display: flex;
  align-items: center;
  gap: 5px;
  width: min(420px, 78vw);
}
.st-input {
  flex: 1;
  min-width: 0;
  padding: 4px 8px;
  font-size: 12.5px;
  border-radius: 7px;
  background: var(--paper);
}
@media (max-width: 850px) {
  .selection-toolbar,
  .selection-toolbar.place-below {
    position: sticky;
    top: 4px;
    left: auto !important;
    transform: none;
    margin: 0 auto 8px;
    width: fit-content;
    max-width: 100%;
  }
  .st-rewrite-form {
    width: min(340px, 88vw);
  }
}
</style>
