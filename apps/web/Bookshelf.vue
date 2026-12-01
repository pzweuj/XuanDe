<script setup lang="ts">
import { computed, ref } from 'vue'
import type { BookSummary } from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  books: BookSummary[]
  currentId: string
}>()

const emit = defineEmits<{
  select: [id: string]
  create: []
}>()

const query = ref('')

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return props.books
  return props.books.filter((b) =>
    [b.title, b.genre ?? '', b.synopsis ?? ''].join(' ').toLowerCase().includes(q),
  )
})

const totalLibraryWords = computed(() =>
  props.books.reduce((sum, b) => sum + (b.totalWords ?? 0), 0),
)

function progressPct(b: BookSummary) {
  if (!b.targetWords || b.targetWords <= 0) return 0
  return Math.min(100, Math.round(((b.totalWords ?? 0) / b.targetWords) * 100))
}
</script>
<template>
  <section class="bookshelf" aria-label="我的书架">
    <header class="shelf-toolbar">
      <div class="shelf-summary">
        <span>共 {{ books.length }} 部作品</span>
        <span>·</span>
        <span>累计 {{ totalLibraryWords.toLocaleString() }} 字</span>
      </div>
      <div class="shelf-tools">
        <input
          v-if="books.length > 2"
          v-model="query"
          type="search"
          class="shelf-search"
          aria-label="筛选作品"
          placeholder="搜索书名、题材或简介…"
        />
        <button class="primary" @click="emit('create')">
          <UiIcon name="plus" />新建作品
        </button>
      </div>
    </header>

    <div v-if="!books.length" class="asset-empty">
      书架还是空的。点击右上角「新建作品」，开始你的第一部长篇或短篇创作。
    </div>
    <div v-else-if="!filtered.length" class="asset-empty">
      没有找到匹配「{{ query }}」的作品。
    </div>

    <div v-else class="shelf-grid">
      <article
        v-for="b in filtered"
        :key="b.id"
        class="shelf-card"
        :class="{ active: b.id === currentId }"
        :aria-label="b.title"
      >
        <div class="shelf-spine" aria-hidden="true"></div>
        <div class="shelf-body">
          <div class="shelf-badges">
            <span v-if="b.id === currentId" class="shelf-active-badge">当前作品</span>
            <span v-if="b.genre" class="shelf-genre">{{ b.genre }}</span>
            <span v-if="b.chapterTargetWords" class="shelf-chapter-goal">
              章基准 {{ b.chapterTargetWords.toLocaleString() }} 字 ±{{ b.chapterWordTolerance ?? 20 }}%
            </span>
          </div>

          <h3>{{ b.title }}</h3>
          <p class="shelf-synopsis">
            {{ b.synopsis?.trim() || '尚未填写作品简介，可在作品总览中补充题材与梗概。' }}
          </p>

          <div v-if="b.targetWords" class="shelf-progress">
            <div class="shelf-track">
              <div class="shelf-fill" :style="{ width: progressPct(b) + '%' }"></div>
            </div>
            <small>
              {{ (b.totalWords ?? 0).toLocaleString() }} / {{ b.targetWords.toLocaleString() }} 字（{{ progressPct(b) }}%）
            </small>
          </div>

          <dl class="shelf-stats">
            <div>
              <dt>字数</dt>
              <dd>{{ (b.totalWords ?? 0).toLocaleString() }}</dd>
            </div>
            <div>
              <dt>章节</dt>
              <dd>{{ b.chapterCount ?? 0 }} 章（{{ b.finalizedCount ?? 0 }} 定稿）</dd>
            </div>
            <div>
              <dt>资产</dt>
              <dd>{{ b.characterCount ?? 0 }} 人物 · {{ b.loreCount ?? 0 }} 词条</dd>
            </div>
          </dl>

          <footer class="shelf-foot">
            <span v-if="b.pendingFacts" class="shelf-pending">{{ b.pendingFacts }} 条待核对</span>
            <span v-else class="muted">状态平稳</span>
            <button
              :class="b.id === currentId ? '' : 'primary'"
              @click="emit('select', b.id)"
            >
              <UiIcon :name="b.id === currentId ? 'layers' : 'write'" />
              {{ b.id === currentId ? '进入总览' : '切换到本书' }}
            </button>
          </footer>
        </div>
      </article>

      <button class="entry-add shelf-add" @click="emit('create')">
        <UiIcon name="plus" />
        <span>新建作品</span>
      </button>
    </div>
  </section>
</template>
<style scoped>
.bookshelf {
  max-width: 1320px;
  display: grid;
  gap: 20px;
}
.shelf-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}
.shelf-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--muted);
}
.shelf-tools {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.shelf-search {
  width: 240px;
  background: var(--sheet);
}
.shelf-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 310px), 1fr));
  gap: 18px;
  align-items: stretch;
}
.shelf-card {
  position: relative;
  display: flex;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--sheet);
  overflow: hidden;
  transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease;
}
.shelf-card:hover {
  border-color: #c2b8a8;
  box-shadow: 0 6px 20px rgba(32, 26, 16, 0.06);
  transform: translateY(-1px);
}
.shelf-card.active {
  border-color: var(--accent);
  box-shadow: 0 4px 16px rgba(36, 75, 102, 0.1);
}
.shelf-spine {
  width: 6px;
  flex: none;
  background: #d9d1c3;
}
.shelf-card.active .shelf-spine {
  background: var(--accent);
}
.shelf-body {
  flex: 1;
  min-width: 0;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.shelf-badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.shelf-active-badge,
.shelf-genre,
.shelf-chapter-goal {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 99px;
  font-size: 11px;
  font-weight: 600;
}
.shelf-active-badge {
  background: var(--accent);
  color: #fff;
}
.shelf-genre {
  background: var(--field);
  color: var(--ink);
}
.shelf-chapter-goal {
  background: #eaf1f5;
  color: #264c66;
}
.shelf-body h3 {
  margin: 0;
  font-family: 'STIX Two Text', 'Songti SC', SimSun, serif;
  font-size: 20px;
  line-height: 1.35;
  color: var(--ink);
}
.shelf-synopsis {
  margin: 0;
  font-size: 13px;
  line-height: 1.65;
  color: var(--muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-height: 2.6em;
}
.shelf-progress {
  display: grid;
  gap: 4px;
}
.shelf-track {
  height: 5px;
  border-radius: 99px;
  background: var(--field);
  overflow: hidden;
}
.shelf-fill {
  height: 100%;
  background: var(--accent);
  border-radius: 99px;
}
.shelf-progress small {
  font-size: 11px;
}
.shelf-stats {
  margin: 2px 0 0;
  padding: 10px 0;
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.shelf-stats dt {
  font-size: 11px;
  color: var(--muted);
}
.shelf-stats dd {
  margin: 2px 0 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink);
}
.shelf-foot {
  margin-top: auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
}
.shelf-pending {
  color: #8a5a14;
  font-weight: 600;
}
.shelf-add {
  min-height: 210px;
  border-radius: 14px;
}
@media (max-width: 700px) {
  .shelf-search {
    width: 100%;
  }
  .shelf-stats {
    grid-template-columns: 1fr 1fr;
  }
}
</style>
