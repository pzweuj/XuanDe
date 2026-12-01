<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api, states, type Chapter } from './client'

interface BatchJob {
  id: string
  chapter: string
  chapterTitle: string
  status: string
  stage: string
  error: string
  result: { accepted?: number; pending?: number; unchanged?: boolean } | null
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
const submitting = ref(false)
let pollTimer: ReturnType<typeof setInterval> | undefined

watch(
  finalized,
  (list) => {
    if (!list.some((c) => c.id === firstId.value))
      firstId.value = list.find((c) => c.archive !== 'ready')?.id ?? list[0]?.id ?? ''
    if (!list.some((c) => c.id === lastId.value)) lastId.value = list.at(-1)?.id ?? ''
  },
  { immediate: true },
)

const progress = computed(() => {
  if (!jobs.value.length) return { done: 0, total: 0, pct: 0 }
  const done = jobs.value.filter((j) => !['queued', 'running'].includes(j.status)).length
  return { done, total: jobs.value.length, pct: Math.round((done / jobs.value.length) * 100) }
})

async function poll() {
  if (!jobIds.value.length) return
  jobs.value = await api<BatchJob[]>(
    `/books/${props.bookId}/jobs?ids=${encodeURIComponent(jobIds.value.join(','))}`,
  )
  const stillRunning = jobs.value.some((j) => ['queued', 'running'].includes(j.status))
  if (!stillRunning) {
    clearInterval(pollTimer)
    pollTimer = undefined
    emit('refresh')
  }
}

function startPolling() {
  clearInterval(pollTimer)
  void poll()
  pollTimer = setInterval(() => void poll(), 1200)
}

async function submit() {
  if (!firstId.value || !lastId.value || submitting.value) return
  submitting.value = true
  try {
    const res = await api<{ ids: string[] }>(`/books/${props.bookId}/archive-range`, 'POST', {
      first: firstId.value,
      last: lastId.value,
    })
    jobIds.value = res.ids
    if (!res.ids.length) {
      emit('notice', '所选范围内章节均已归档就绪')
      return
    }
    emit('notice', `已加入 ${res.ids.length} 章归档队列`)
    startPolling()
  } finally {
    submitting.value = false
  }
}

async function retryJob(j: BatchJob) {
  const res = await api<{ id: string }>(`/books/${props.bookId}/jobs/${j.id}/retry`, 'POST')
  jobIds.value = jobIds.value.map((x) => (x === j.id ? res.id : x))
  emit('notice', `已重新排队归档「${j.chapterTitle}」`)
  startPolling()
}

onBeforeUnmount(() => clearInterval(pollTimer))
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
        <button class="primary" :disabled="!firstId || !lastId || submitting" @click="submit">
          按顺序提取记录
        </button>
      </div>

      <div v-if="jobs.length" class="batch-board">
        <header class="batch-progress-head">
          <strong>归档进度：{{ progress.done }} / {{ progress.total }} 章</strong>
          <span>{{ progress.pct }}%</span>
        </header>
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
              @click="retryJob(j)"
            >
              重试本章
            </button>
          </article>
        </div>
      </div>
    </template>
  </section>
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
