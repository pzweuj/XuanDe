<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api, computeWordBudget, type BookMeta, type Chapter } from './client'

const props = defineProps<{ bookId: string; chapter: Chapter; bookMeta?: BookMeta }>()
const emit = defineEmits<{ saved: [text: string, targetWords: number | null] }>()
const path = '/books/' + props.bookId + '/chapters/' + props.chapter.id + '/outline'
const targetPath = '/books/' + props.bookId + '/chapters/' + props.chapter.id + '/target-words'
const stored = ref<{ text: string; version: string }>()
const draft = ref('')
const storedTarget = ref<number | null>(props.chapter.targetWords ?? null)
const targetInput = ref<string>(props.chapter.targetWords ? String(props.chapter.targetWords) : '')
const busy = ref(false)
const error = ref('')

const parsedTarget = computed<number | null>(() => {
  const s = String(targetInput.value ?? '').trim()
  if (!s) return null
  const n = Math.round(Number(s))
  return Number.isFinite(n) && n > 0 ? n : null
})
const effectiveBudget = computed(() => computeWordBudget(props.bookMeta, parsedTarget.value))
const dirty = computed(
  () => Boolean(stored.value && (draft.value !== stored.value.text || parsedTarget.value !== storedTarget.value)),
)

async function load() {
  error.value = ''
  try {
    const data = await api<{ text: string; version: string }>(path)
    stored.value = data
    draft.value = data.text
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}
async function save() {
  if (!stored.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const text = draft.value
    const nextTarget = parsedTarget.value
    if (text !== stored.value.text) {
      const result = await api(path, 'PUT', { text, version: stored.value.version })
      stored.value = { text, version: result.version }
    }
    if (nextTarget !== storedTarget.value) {
      const res = await api<{ targetWords: number | null }>(targetPath, 'PUT', {
        targetWords: nextTarget,
      })
      storedTarget.value = res.targetWords
      targetInput.value = res.targetWords ? String(res.targetWords) : ''
    }
    emit('saved', text, storedTarget.value)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
onMounted(load)
</script>
<template>
  <form class="notes-editor" @submit.prevent="save">
    <p class="muted">{{ chapter.volume }} · {{ chapter.title }}</p>
    <label class="chapter-target-field">
      本章基准字数（留空则沿用全书基准{{ bookMeta?.chapterTargetWords ? ' ' + bookMeta.chapterTargetWords.toLocaleString() + ' 字' : '' }}）
      <input
        type="number"
        min="200"
        max="50000"
        step="100"
        v-model="targetInput"
        :placeholder="bookMeta?.chapterTargetWords ? `继承全书基准 ${bookMeta.chapterTargetWords}` : '例如：3000'"
      />
      <small v-if="effectiveBudget" class="muted">
        当前生效区间：{{ effectiveBudget.min.toLocaleString() }} ～ {{ effectiveBudget.max.toLocaleString() }} 字（±{{ effectiveBudget.tolerancePct }}%，{{ effectiveBudget.source === 'chapter' ? '本章单独设定' : '继承全书基准' }}）
      </small>
    </label>
    <label for="chapter-outline">本章小纲</label>
    <textarea id="chapter-outline" v-model="draft" :disabled="!stored" placeholder="这一章从哪里开始？人物要做什么决定？写到哪里收束？"></textarea>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <button class="primary" :disabled="!stored || busy || !dirty">保存小纲</button>
    <button v-if="!stored && error" type="button" @click="load">重新读取</button>
  </form>
</template>
<style scoped>
.chapter-target-field {
  max-width: 460px;
  font-size: 14px;
  font-weight: 500;
  margin-bottom: 14px;
}
.chapter-target-field small {
  text-align: left;
  font-weight: 400;
}
</style>
