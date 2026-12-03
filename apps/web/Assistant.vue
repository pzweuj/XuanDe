<script setup lang="ts">
import { defineAsyncComponent, onBeforeUnmount, ref } from 'vue'
import ChiefChat from './ChiefChat.vue'
import UiIcon from './UiIcon.vue'
import type { Detail, WorkflowGraph } from './client'

const ChiefDebugDrawer = defineAsyncComponent(() => import('./ChiefDebugDrawer.vue'))

const props = withDefaults(
  defineProps<{
    book: string
    chapter: Detail
    modelReady?: boolean
    activeGraphId?: string
    readonly?: boolean
  }>(),
  {
    modelReady: true,
    activeGraphId: '',
    readonly: false,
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
  workflowFailed: [graph: WorkflowGraph]
  openRevision: [graph: WorkflowGraph]
}>()

const chatRef = ref<InstanceType<typeof ChiefChat>>()
const resizing = ref(false)
const showDebug = ref(false)
const debugGraphId = ref('')
const failedCount = ref(0)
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
  showDebug.value = false
  chatRef.value?.prefillPrompt(prompt, scope)
}

function openDebug(graphId = '') {
  debugGraphId.value = graphId
  showDebug.value = true
}

function toggleDebug() {
  if (showDebug.value) {
    showDebug.value = false
  } else {
    debugGraphId.value = props.activeGraphId || ''
    showDebug.value = true
  }
}

function refresh() {
  chatRef.value?.refresh()
}

defineExpose({ askChief, openDebug, refresh })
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
      <div class="v2-chief-topbar-ops">
        <button
          type="button"
          class="v2-debug-toggle-btn"
          :class="{ active: showDebug, 'has-errors': failedCount > 0 }"
          :aria-pressed="showDebug"
          title="查看工作流、归档与模型调用的详细错误日志"
          @click="toggleDebug"
        >
          <UiIcon name="bug" />
          <span>{{ showDebug ? '返回对话' : 'Debug' }}</span>
          <small v-if="!showDebug && failedCount > 0" class="v2-debug-err-badge">{{ failedCount }}</small>
        </button>
        <button
          type="button"
          class="assistant-close"
          title="收起主编指挥台，专注写作"
          aria-label="收起主编指挥台"
          @click="emit('close')"
        >
          <UiIcon name="x" />
        </button>
      </div>
    </header>

    <div v-if="!modelReady" class="v2-model-alert" role="status">
      <span>尚未配置可用模型，配置后即可驱动主编与编辑部 Agent 协作。</span>
      <button type="button" class="primary v2-mini-btn" @click="emit('openSettings', 'models')">
        前往配置
      </button>
    </div>

    <div class="assistant-body v2-chief-body">
      <ChiefDebugDrawer
        v-if="showDebug"
        :book-id="book"
        :chapter-id="chapter.id"
        :focus-graph-id="debugGraphId"
        @close="showDebug = false"
        @retried="(gid) => emit('graphDispatched', gid)"
        @open-settings="emit('openSettings', $event)"
      />
      <ChiefChat
        v-show="!showDebug"
        ref="chatRef"
        :book-id="book"
        :chapter-id="chapter.id"
        :chapter-title="chapter.title"
        :active-graph-id="activeGraphId"
        :readonly="readonly"
        @graph-dispatched="emit('graphDispatched', $event)"
        @workflow-done="emit('workflowDone', $event)"
        @workflow-failed="emit('workflowFailed', $event)"
        @book-changed="emit('refresh')"
        @open-debug="openDebug"
        @open-revision="(g) => emit('openRevision', g)"
        @failed-count-changed="(n) => (failedCount = n)"
      />
    </div>
  </aside>
</template>
