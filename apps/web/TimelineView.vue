<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { api, factKindNames, formatDay, states, type TimelineChapter } from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{ bookId: string; readonly?: boolean }>()
const emit = defineEmits<{
  jump: [chapterId: string]
  notice: [msg: string]
  changed: []
}>()

const items = ref<TimelineChapter[]>([])
const loading = ref(true)
const editingKey = ref('')
const timeInput = ref('')
const saving = ref(false)

async function load() {
  loading.value = true
  try {
    items.value = await api<TimelineChapter[]>(`/books/${props.bookId}/timeline`)
  } finally {
    loading.value = false
  }
}
onMounted(load)

function startEdit(chapterId: string, sceneId: string, currentTime: string) {
  editingKey.value = chapterId + ':' + sceneId
  timeInput.value = currentTime
}

async function saveTime(ch: TimelineChapter, sceneId: string) {
  if (!timeInput.value.trim() || saving.value) return
  saving.value = true
  try {
    await api(`/books/${props.bookId}/chapters/${ch.chapterId}/timeline/${sceneId}`, 'PUT', {
      revision: ch.revision,
      time: timeInput.value.trim(),
    })
    editingKey.value = ''
    await load()
    emit('changed')
    emit('notice', '故事时间已校正，后续依赖章节已标为待重建')
  } finally {
    saving.value = false
  }
}
</script>
<template>
  <section class="timeline-view" aria-label="故事时间轴">
    <p v-if="loading" class="muted">正在加载全书时间脉络…</p>
    <p v-else-if="!items.length" class="asset-empty">
      新建章节并定稿归档后，这里会按叙事顺序串联全书的日期/相对天数、每场视角与关键事件。
    </p>
    <div v-else class="timeline-track">
      <article v-for="(ch, idx) in items" :key="ch.chapterId" class="tl-chapter">
        <div class="tl-marker">
          <span class="tl-dot" :data-state="ch.archive"></span>
          <span v-if="idx < items.length - 1" class="tl-line"></span>
        </div>
        <div class="tl-body">
          <header class="tl-head">
            <div>
              <span class="tl-vol">{{ ch.volume }}</span>
              <h3>
                <button class="link tl-title" @click="emit('jump', ch.chapterId)">{{ ch.title }}</button>
              </h3>
            </div>
            <div class="tl-meta">
              <span class="day-badge"><UiIcon name="clock" />{{ formatDay(ch.endDay) }}</span>
              <span class="state-chip" :data-state="ch.archive">{{ states[ch.archive] }}</span>
              <small>{{ ch.wordCount.toLocaleString() }} 字</small>
            </div>
          </header>

          <div v-if="ch.spans.length" class="span-list">
            <div v-for="(s, sIdx) in ch.spans" :key="s.id" class="span-row">
              <span class="span-index">场 {{ sIdx + 1 }}</span>
              <span class="span-pov">{{ s.pov }}</span>
              <form
                v-if="editingKey === ch.chapterId + ':' + s.id"
                class="span-edit"
                @submit.prevent="saveTime(ch, s.id)"
              >
                <input v-model="timeInput" required placeholder="当天 / 次日 / 2026-11-30" />
                <button class="primary" :disabled="saving">保存</button>
                <button type="button" @click="editingKey = ''">取消</button>
              </form>
              <template v-else>
                <span class="span-time">{{ s.time }}（{{ formatDay(s.day) }}）</span>
                <button
                  v-if="ch.archive === 'ready' && !readonly"
                  class="link span-fix"
                  @click="startEdit(ch.chapterId, s.id, s.time)"
                >
                  校正时间
                </button>
              </template>
            </div>
          </div>
          <p v-else class="muted tl-empty-hint">
            {{ ch.revision ? '尚未归档场景时间线' : `草稿中（已规划 ${ch.plannedCount} 场）` }}
          </p>

          <ul v-if="ch.facts.length" class="tl-facts">
            <li v-for="f in ch.facts.slice(0, 6)" :key="f.id">
              <span class="tl-fact-kind">{{ factKindNames[f.kind] }}</span>
              <strong>{{ f.subject }}</strong>：{{ f.value }}
            </li>
            <li v-if="ch.facts.length > 6" class="muted">另有 {{ ch.facts.length - 6 }} 条正史记录…</li>
          </ul>
        </div>
      </article>
    </div>
  </section>
</template>
<style scoped>
.timeline-track {
  display: grid;
  gap: 4px;
}
.tl-chapter {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr);
  gap: 14px;
}
.tl-marker {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-top: 18px;
}
.tl-dot {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--muted-weak);
  border: 2px solid var(--paper);
  box-shadow: 0 0 0 2px var(--line-strong);
  flex: none;
}
.tl-dot[data-state='ready'] {
  background: var(--ok-dot);
  box-shadow: 0 0 0 2px var(--ok-border);
}
.tl-dot[data-state='pending'],
.tl-dot[data-state='stale'] {
  background: var(--warn-dot);
  box-shadow: 0 0 0 2px var(--warn-border);
}
.tl-line {
  width: 2px;
  flex: 1;
  background: var(--line);
  margin-top: 6px;
}
.tl-body {
  background: var(--sheet, #fff);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 14px 16px;
  margin-bottom: 12px;
  display: grid;
  gap: 10px;
}
.tl-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.tl-vol {
  font-size: 11px;
  color: var(--muted);
  display: block;
}
.tl-head h3 {
  margin: 2px 0 0;
  font: 650 17px/1.3 'Songti SC', SimSun, serif;
}
.tl-title {
  text-decoration: none;
  font: inherit;
}
.tl-title:hover {
  text-decoration: underline;
}
.tl-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.day-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  padding: 3px 9px;
  border-radius: 99px;
  background: var(--info-bg);
  color: var(--info-ink);
  font-weight: 600;
}
.span-list {
  display: grid;
  gap: 6px;
  padding-top: 4px;
  border-top: 1px dashed var(--line);
}
.span-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
}
.span-index {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 4px;
  background: var(--field);
  color: var(--muted);
}
.span-pov {
  font-weight: 600;
}
.span-time {
  color: var(--muted);
}
.span-fix {
  font-size: 12px;
  color: var(--accent);
}
.span-edit {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.span-edit input {
  width: 170px;
  padding: 3px 8px;
  font-size: 13px;
}
.span-edit button {
  padding: 3px 9px;
  font-size: 12px;
}
.tl-empty-hint {
  margin: 0;
  font-size: 13px;
}
.tl-facts {
  margin: 0;
  padding: 8px 12px;
  list-style: none;
  background: var(--paper);
  border-radius: 8px;
  display: grid;
  gap: 4px;
  font-size: 13px;
}
.tl-fact-kind {
  display: inline-block;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--info-bg);
  color: var(--info-ink);
  margin-right: 6px;
}
</style>
