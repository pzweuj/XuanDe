<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue'
import { api, type SearchHit } from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{ bookId: string }>()
const emit = defineEmits<{
  openChapter: [chapterId: string, quote?: string]
  openOutline: [chapterId: string]
  openSection: [section: string]
}>()

const query = ref('')
const hits = ref<SearchHit[]>([])
const loading = ref(false)
const searched = ref(false)
const inputEl = ref<HTMLInputElement>()
let debounce: ReturnType<typeof setTimeout> | undefined

const typeLabels: Record<SearchHit['type'], string> = {
  chapter: '章节正文',
  outline: '章节小纲',
  character: '人物档案',
  lore: '词条百科',
  fact: '正史记录',
  note: '作品设定',
}

async function runSearch() {
  const q = query.value.trim()
  if (!q) {
    hits.value = []
    searched.value = false
    return
  }
  loading.value = true
  try {
    hits.value = await api<SearchHit[]>(
      `/books/${props.bookId}/search?q=${encodeURIComponent(q)}`,
    )
    searched.value = true
  } finally {
    loading.value = false
  }
}

function onInput() {
  clearTimeout(debounce)
  debounce = setTimeout(() => void runSearch(), 220)
}

function openHit(hit: SearchHit) {
  if (hit.type === 'chapter' && hit.chapterId) {
    emit('openChapter', hit.chapterId, hit.matchText)
  } else if (hit.type === 'outline' && hit.chapterId) {
    emit('openOutline', hit.chapterId)
  } else if (hit.type === 'character') {
    emit('openSection', 'characters')
  } else if (hit.type === 'lore') {
    emit('openSection', 'lore')
  } else if (hit.type === 'fact') {
    emit('openSection', 'canon')
  } else if (hit.type === 'note' && hit.section) {
    emit('openSection', hit.section)
  }
}

onMounted(async () => {
  await nextTick()
  inputEl.value?.focus()
})
</script>
<template>
  <section class="global-search" aria-label="全书检索">
    <form class="search-form" @submit.prevent="runSearch">
      <div class="search-box">
        <UiIcon name="search" />
        <input
          ref="inputEl"
          v-model="query"
          type="search"
          aria-label="检索全书资产与正文"
          placeholder="输入人名、地名、道具、台词、伏笔关键词…（跨章节正文、小纲、人物、词条、正史与设定）"
          @input="onInput"
        />
        <button class="primary" :disabled="loading || !query.trim()">检索</button>
      </div>
    </form>

    <p v-if="loading" class="muted">正在全书检索…</p>
    <p v-else-if="searched && !hits.length" class="asset-empty">
      全书正文与文学资产中未找到包含「{{ query }}」的内容。
    </p>
    <p v-else-if="!searched" class="asset-empty">
      支持同时检索所有章节正文、章节小纲、人物档案、词条百科、已归档正史与全书设定。快捷键：<code>Ctrl + K</code>。
    </p>

    <div v-else class="hit-list">
      <p class="muted">找到 {{ hits.length }} 条匹配结果</p>
      <button v-for="(hit, idx) in hits" :key="hit.type + hit.id + idx" class="hit-row" @click="openHit(hit)">
        <div class="hit-top">
          <span class="hit-type" :data-type="hit.type">{{ typeLabels[hit.type] }}</span>
          <strong>{{ hit.title }}</strong>
          <small>{{ hit.subtitle }}</small>
        </div>
        <p class="hit-snippet">{{ hit.snippet }}</p>
      </button>
    </div>
  </section>
</template>
<style scoped>
.global-search {
  display: grid;
  gap: 16px;
  max-width: 980px;
}
.search-box {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px 6px 14px;
  background: var(--sheet, #fff);
  border: 1px solid var(--line);
  border-radius: 10px;
}
.search-box input {
  border: 0;
  background: transparent;
  padding: 6px 4px;
  flex: 1;
}
.search-box input:focus-visible {
  outline: none;
}
.hit-list {
  display: grid;
  gap: 8px;
}
.hit-row {
  display: grid;
  gap: 5px;
  text-align: left;
  width: 100%;
  padding: 12px 16px;
  background: var(--sheet, #fff);
  border: 1px solid var(--line);
  border-radius: 10px;
}
.hit-row:hover {
  border-color: var(--accent);
  background: var(--hover-soft);
}
.hit-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.hit-type {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 99px;
  font-weight: 600;
  background: var(--info-bg);
  color: var(--info-ink);
}
.hit-type[data-type='character'] {
  background: var(--purple-bg);
  color: var(--purple-ink);
}
.hit-type[data-type='lore'] {
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.hit-type[data-type='fact'] {
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.hit-snippet {
  margin: 0;
  font-size: 13px;
  color: var(--muted);
  line-height: 1.6;
}
@media (max-width: 700px) {
  .search-box {
    padding: 4px 6px 4px 10px;
    gap: 6px;
  }
  .search-box input {
    min-width: 0;
    font-size: 13.5px;
  }
  .search-box button {
    flex: none;
    height: 34px;
    padding: 0 12px;
    font-size: 13px;
    line-height: 1;
    white-space: nowrap;
  }
}
</style>
