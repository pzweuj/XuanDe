<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api, states, type Chapter } from './client'
import RetryModelDialog from './RetryModelDialog.vue'

interface BatchJob {
  id: string
  chapter: string
  chapterTitle: string
  status: string
  stage: string
  error: string
  result: { accepted?: number; pending?: number; unchanged?: boolean } | null
}

interface ArchiveBatchResponse {
  first: string
  last: string
  ids: string[]
  jobs: BatchJob[]
}

const props = defineProps<{
  bookId: string
  chapters: Chapter[]
}>()
const emit = defineEmits<{
  refresh: []
  notice: [msg: string]
}>()

const finalized = computed(() => props.chapters.filter((c) => c.revision))
const firstId = ref(
  finalized.value.find((c) => c.archive !== 'ready')?.id ?? finalized.value[0]?.id ?? '',
)
const lastId = ref(finalized.value.at(-1)?.id ?? '')
const jobIds = ref<string[]>([])
const jobs = ref<BatchJob[]>([])
const retryJob = ref<BatchJob | null>(null)
const submitting = ref(false)
const loadingBatch = ref(false)
let pollTimer: ReturnType<typeof setInterval> | undefined
let polling = false
let unmounted = false
let loadSeq = 0
let lastCompletedCount = 0

watch(
  finalized,
  (list) => {
    if (!list.some((c) => c.id === firstId.value))
      firstId.value = list.find((c) => c.archive !== 'ready')?.id ?? list[0]?.id ?? ''
    if (!list.some((c) => c.id === lastId.value)) lastId.value = list.at(-1)?.id ?? ''
  },
  { immediate: true },
)

const hasRunning = computed(() =>
  jobs.value.some((j) => ['queued', 'running'].includes(j.status)),
)

const progress = computed(() => {
  if (!jobs.value.length) return { done: 0, total: 0, pct: 0 }
  const done = jobs.value.filter((j) => !['queued', 'running'].includes(j.status)).length
  return { done, total: jobs.value.length, pct: Math.round((done / jobs.value.length) * 100) }
})

function stopPolling() {
  clearInterval(pollTimer)
  pollTimer = undefined
}

async function poll() {
  if (!jobIds.value.length || polling || unmounted) return
  polling = true
  const currentBookId = props.bookId
  const currentIds = [...jobIds.value]
  try {
    const next = await api<BatchJob[]>(
      `/books/${currentBookId}/jobs?ids=${encodeURIComponent(currentIds.join(','))}`,
    )
    if (unmounted || props.bookId !== currentBookId) return
    jobs.value = next
    const completedCount = next.filter((j) => j.status === 'done').length
    const stillRunning = next.some((j) => ['queued', 'running'].includes(j.status))
    if (completedCount > lastCompletedCount) {
      lastCompletedCount = completedCount
      emit('refresh')
    }
    if (!stillRunning) {
      stopPolling()
      emit('refresh')
    }
  } finally {
    polling = false
  }
}

function startPolling(immediate = true) {
  stopPolling()
  if (immediate) void poll()
  pollTimer = setInterval(() => {
    if (document.hidden) return
    void poll()
  }, 1200)
}

async function loadActiveBatch() {
  stopPolling()
  const seq = ++loadSeq
  const currentBookId = props.bookId
  jobIds.value = []
  jobs.value = []
  lastCompletedCount = 0
  if (!currentBookId) return
  loadingBatch.value = true
  try {
    const res = await api<ArchiveBatchResponse>(`/books/${currentBookId}/archive-range`)
    if (unmounted || seq !== loadSeq || props.bookId !== currentBookId) return
    if (!res.jobs.length) return
    jobIds.value = res.ids
    jobs.value = res.jobs
    lastCompletedCount = res.jobs.filter((j) => j.status === 'done').length
    const stillRunning = res.jobs.some((j) => ['queued', 'running'].includes(j.status))
    if (stillRunning) {
      if (res.first && finalized.value.some((c) => c.id === res.first)) firstId.value = res.first
      if (res.last && finalized.value.some((c) => c.id === res.last)) lastId.value = res.last
      startPolling(false)
    }
  } catch {
    // Ignore transient load error; user can still trigger archive manually
  } finally {
    if (seq === loadSeq) loadingBatch.value = false
  }
}

watch(
  () => props.bookId,
  () => void loadActiveBatch(),
  { immediate: true },
)

async function submit() {
  if (!firstId.value || !lastId.value || submitting.value || hasRunning.value) return
  submitting.value = true
  try {
    const res = await api<{ ids: string[] }>(`/books/${props.bookId}/archive-range`, 'POST', {
      first: firstId.value,
      last: lastId.value,
    })
    jobIds.value = res.ids
    lastCompletedCount = 0
    if (!res.ids.length) {
      emit('notice', '所选范围内章节均已归档就绪')
      return
    }
    emit('notice', `已加入 ${res.ids.length} 章归档队列`)
    startPolling(true)
  } finally {
    submitting.value = false
  }
}

function onRetried(id: string) {
  const j = retryJob.value
  if (!j) return
  jobIds.value = jobIds.value.map((x) => (x === j.id ? id : x))
  emit('notice', `已重新排队归档「${j.chapterTitle}」`)
  startPolling(true)
}

onBeforeUnmount(() => {
  unmounted = true
  stopPolling()
})
</script>
<template>
  <section class="batch-archive">
    <p v-if="!finalized.length" class="asset-empty">
      尚未有已定稿章节。先在手稿编辑中点击「整章定稿」或导入手稿，再按顺序提取正史记录。
    </p>
    <template v-else>
      <div class="pair">
        <label>
          起始章
          <select v-model="firstId">
            <option v-for="c in finalized" :key="c.id" :value="c.id">
              {{ c.volume }} · {{ c.title }}（{{ states[c.archive] }}）
            </option>
          </select>
        </label>
        <label>
          结束章
          <select v-model="lastId">
            <option v-for="c in finalized" :key="c.id" :value="c.id">
              {{ c.volume }} · {{ c.title }}（{{ states[c.archive] }}）
            </option>
          </select>
        </label>
      </div>
      <div class="actions">
        <button
          class="primary"
          :disabled="!firstId || !lastId || submitting || hasRunning || loadingBatch"
          @click="submit"
        >
          {{ hasRunning ? '后台归档进行中…' : submitting ? '提交中…' : '按顺序提取记录' }}
        </button>
      </div>

      <div v-if="jobs.length" class="batch-board">
        <header class="batch-progress-head">
          <strong>归档进度：{{ progress.done }} / {{ progress.total }} 章</strong>
          <span>{{ progress.pct }}%</span>
        </header>
        <p v-if="hasRunning" class="batch-hint">
          归档任务在后台按顺序运行，离开此页不会中断，随时可回来查看进度。
        </p>
        <div class="progress-track">
          <div class="progress-fill" :style="{ width: progress.pct + '%' }"></div>
        </div>
        <div class="batch-list">
          <article v-for="j in jobs" :key="j.id" class="batch-row" :data-status="j.status">
            <div class="batch-main">
              <strong>{{ j.chapterTitle }}</strong>
              <span class="state-chip" :data-state="j.status">{{ states[j.status] }}</span>
              <small v-if="j.stage && ['queued', 'running'].includes(j.status)">{{ j.stage }}</small>
              <small v-else-if="j.status === 'done' && j.result">
                {{
                  j.result.unchanged
                    ? '记录已是最新'
                    : `提取 ${j.result.accepted ?? 0} 条明确变化，${j.result.pending ?? 0} 条待核对`
                }}
              </small>
            </div>
            <p v-if="j.error" class="error">{{ j.error }}</p>
            <button
              v-if="['failed', 'cancelled', 'interrupted'].includes(j.status)"
              @click="retryJob = j"
            >
              重试本章
            </button>
          </article>
        </div>
      </div>
    </template>
  </section>
  <RetryModelDialog
    v-if="retryJob"
    :path="`/books/${bookId}/jobs/${retryJob.id}`"
    :task="`归档 · ${retryJob.chapterTitle}`"
    @retried="onRetried"
    @close="retryJob = null"
  />
</template>
<style scoped>
.batch-archive {
  display: grid;
  gap: 16px;
  max-width: 860px;
}
.batch-board {
  background: var(--sheet, #fff);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 16px;
  display: grid;
  gap: 12px;
}
.batch-progress-head {
  display: flex;
  justify-content: space-between;
  font-size: 13px;
}
.batch-hint {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}
.progress-track {
  height: 7px;
  background: var(--field);
  border-radius: 99px;
  overflow: hidden;
}
.progress-fill {
  height: 100%;
  background: var(--accent);
  transition: width 0.25s ease;
}
.batch-list {
  display: grid;
  gap: 8px;
}
.batch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px;
  background: var(--paper);
  border-radius: 8px;
}
.batch-main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
</style>
