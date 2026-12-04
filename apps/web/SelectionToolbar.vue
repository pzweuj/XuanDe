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
const noteInput = ref<HTMLTextAreaElement>()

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

function submitOnEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  submitAnnotate()
}
</script>
<template>
  <div
    v-if="text.trim() && position"
    class="selection-toolbar"
    :class="{ 'st-expanded': mode === 'annotate' }"
    :style="{
      '--anchor-x': position.left + 'px',
      '--anchor-y': position.placement === 'above'
        ? `calc(${position.top}px - 100% - 8px)`
        : `calc(${position.top}px + 8px)`,
    }"
    role="toolbar"
    aria-label="正文选区快捷操作"
    @mousedown.prevent
    @pointerdown.stop
    @touchstart.stop
    @contextmenu.prevent
  >
    <div v-if="mode === 'bar'" class="st-row">
      <div class="st-head">
        <span class="st-count">已选 {{ countWords(text) }} 字</span>
        <button
          type="button"
          class="st-dismiss"
          title="清除选区"
          aria-label="清除选区"
          @click="emit('dismiss')"
        >
          <UiIcon name="x" />
        </button>
      </div>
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
        class="st-btn"
        title="复制选中片段"
        aria-label="复制选中片段"
        @click="emit('copy')"
      >
        <UiIcon name="copy" /><span class="st-copy-label">复制</span>
      </button>
    </div>

    <form
      v-else
      class="st-rewrite-form"
      @submit.prevent="submitAnnotate"
      @mousedown.stop
    >
      <textarea
        ref="noteInput"
        v-model="note"
        rows="3"
        class="st-input"
        placeholder="输入修改意见，回车保存"
        aria-label="划词批注意见"
        @keydown.enter.exact="submitOnEnter"
        @keydown.esc.stop.prevent="mode = 'bar'"
      ></textarea>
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
  top: 0;
  left: 0;
  --toolbar-width: 360px;
  --button-height: 40px;
  width: min(var(--toolbar-width), calc(100% - 8px));
  max-height: calc(100% - 8px);
  overflow: auto;
  transform: translate(
    clamp(4px, calc(var(--anchor-x) - 50%), calc(100cqw - 100% - 4px)),
    clamp(4px, var(--anchor-y), calc(100cqh - 100% - 4px))
  );
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--line-strong);
  background: var(--sheet);
  color: var(--ink);
  box-shadow: var(--shadow-md);
  transition: opacity 0.12s ease;
}
.selection-toolbar.st-expanded {
  --toolbar-width: 420px;
}
.st-row {
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) minmax(0, 1.1fr) minmax(0, .9fr);
  gap: 8px 4px;
}
.st-head {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.st-count {
  font-size: 14px;
  color: var(--muted);
}
.st-dismiss {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.st-dismiss:hover {
  background: var(--field);
  color: var(--ink);
}
.st-dismiss .ui-icon {
  width: 14px;
  height: 14px;
}
.st-btn {
  justify-content: center;
  min-height: var(--button-height);
  padding: 5px 6px;
  font-size: 16px;
  line-height: 1.4;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink);
  gap: 6px;
  white-space: nowrap;
}
.st-btn:hover:not(:disabled) {
  background: var(--field);
}
.st-btn .ui-icon {
  width: 18px;
  height: 18px;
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
.st-rewrite-form {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
.st-input {
  flex: 0 0 100%;
  min-width: 0;
  padding: 8px 10px;
  font-size: 16px;
  line-height: 1.5;
  resize: none;
  border-radius: 7px;
  background: var(--paper);
}
@media (max-width: 850px), (pointer: coarse) {
  .selection-toolbar {
    --button-height: 46px;
  }
}
@container (max-width: 330px) {
  .st-row {
    grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr) 46px;
  }
  .st-copy-label {
    display: none;
  }
}
@container (max-width: 260px) {
  .st-row {
    grid-template-columns: 1fr;
  }
  .st-copy-label {
    display: inline;
  }
}
</style>
