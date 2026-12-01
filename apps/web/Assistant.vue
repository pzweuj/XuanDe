<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import ChiefChat from './ChiefChat.vue'
import UiIcon from './UiIcon.vue'
import type { Detail, WorkflowGraph } from './client'

const props = withDefaults(
  defineProps<{
    book: string
    chapter: Detail
    modelReady?: boolean
    activeGraphId?: string
  }>(),
  {
    modelReady: true,
    activeGraphId: '',
  },
)

const emit = defineEmits<{
  openSettings: [tab: 'agents' | 'models']
  refresh: []
  close: []
  resize: [width: number]
  resetWidth: []
  graphDispatched: [graphId: string]
  workflowDone: [graph: WorkflowGraph]
}>()

const chatRef = ref<InstanceType<typeof ChiefChat>>()
const resizing = ref(false)
let dragStartX = 0
let dragStartWidth = 0

function startResize(e: PointerEvent) {
  const aside = (e.currentTarget as HTMLElement)?.closest('.assistant') as HTMLElement | null
  if (!aside) return
  e.preventDefault()
  resizing.value = true
  dragStartX = e.clientX
  dragStartWidth = aside.getBoundingClientRect().width
  document.body.classList.add('is-resizing-assistant')
  window.addEventListener('pointermove', onResizeMove)
  window.addEventListener('pointerup', stopResize)
  window.addEventListener('pointercancel', stopResize)
}

function onResizeMove(e: PointerEvent) {
  if (!resizing.value) return
  emit('resize', dragStartWidth + (dragStartX - e.clientX))
}

function stopResize() {
  if (!resizing.value) return
  resizing.value = false
  document.body.classList.remove('is-resizing-assistant')
  window.removeEventListener('pointermove', onResizeMove)
  window.removeEventListener('pointerup', stopResize)
  window.removeEventListener('pointercancel', stopResize)
}

onBeforeUnmount(stopResize)

function askChief(prompt: string, scope: 'chapter' | 'book' = 'chapter') {
  chatRef.value?.prefillPrompt(prompt, scope)
}

function refresh() {
  chatRef.value?.refresh()
}

defineExpose({ askChief, refresh })
</script>

<template>
  <aside class="assistant v2-chief-sidebar" aria-label="主编指挥台">
    <div
      class="assistant-resizer"
      :class="{ dragging: resizing }"
      role="separator"
      aria-orientation="vertical"
      aria-label="拖动调整主编指挥台宽度，双击恢复默认"
      title="拖动调整宽度，双击恢复默认"
      @pointerdown="startResize"
      @dblclick="emit('resetWidth')"
    ></div>

    <header class="assistant-head v2-chief-topbar">
      <div class="v2-chief-brand">
        <span class="v2-chief-dot" aria-hidden="true"></span>
        <h2>主编指挥台</h2>
      </div>
      <button
        type="button"
        class="assistant-close"
        title="收起主编指挥台，专注写作"
        aria-label="收起主编指挥台"
        @click="emit('close')"
      >
        <UiIcon name="x" />
      </button>
    </header>

    <div v-if="!modelReady" class="v2-model-alert" role="status">
      <span>尚未配置可用模型，配置后即可驱动主编与编辑部 Agent 协作。</span>
      <button type="button" class="primary v2-mini-btn" @click="emit('openSettings', 'models')">
        前往配置
      </button>
    </div>

    <div class="assistant-body v2-chief-body">
      <ChiefChat
        ref="chatRef"
        :book-id="book"
        :chapter-id="chapter.id"
        :chapter-title="chapter.title"
        :active-graph-id="activeGraphId"
        @graph-dispatched="emit('graphDispatched', $event)"
        @workflow-done="emit('workflowDone', $event)"
        @book-changed="emit('refresh')"
      />
    </div>
  </aside>
</template>
