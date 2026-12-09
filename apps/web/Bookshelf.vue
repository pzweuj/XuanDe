<script setup lang="ts">
import { computed, ref } from 'vue'
import type { BookSummary } from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  books: BookSummary[]
  currentId: string
  lockingId?: string
}>()

const emit = defineEmits<{
  select: [id: string]
  create: []
  openMigration: []
  reviewPending: [id: string]
  toggleLock: [id: string, locked: boolean]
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
          v-if="books.length > 0"
          v-model="query"
          type="search"
          class="shelf-search"
          aria-label="筛选作品"
          placeholder="搜索书名、题材或简介…"
        />
        <button
          type="button"
          class="ghost-btn"
          aria-label="数据迁移"
          title="导出或导入完整迁移包 (.zip)"
          @click="emit('openMigration')"
        >
          <UiIcon name="archive" />
          <span>迁移</span>
        </button>
        <button
          type="button"
          class="primary shelf-create-btn"
          aria-label="新建作品"
          title="新建作品"
          @click="emit('create')"
        >
          <UiIcon name="plus" />
        </button>
      </div>
    </header>

    <div v-if="!books.length" class="asset-empty">
      书架还是空的。点击右上角「＋」新建作品，开始你的第一部长篇或短篇创作。
    </div>
    <div v-else-if="!filtered.length" class="asset-empty">
      没有找到匹配「{{ query }}」的作品。
    </div>

    <div v-else class="shelf-grid">
      <article
        v-for="b in filtered"
        :key="b.id"
        class="shelf-card"
        :class="{ active: b.id === currentId, locked: b.locked }"
        :aria-label="b.title"
      >
        <div class="shelf-spine" aria-hidden="true"></div>
        <div class="shelf-body">
          <div class="shelf-badges">
            <span v-if="b.id === currentId" class="shelf-active-badge">当前作品</span>
            <span v-if="b.locked" class="shelf-locked-badge"><UiIcon name="lock" />已锁定</span>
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
              <dd>{{ b.chapterCount ?? 0 }} 章 · {{ b.finalizedCount ?? 0 }} 定稿</dd>
            </div>
            <div>
              <dt>资产</dt>
              <dd>{{ b.characterCount ?? 0 }} 人物 · {{ b.loreCount ?? 0 }} 词条</dd>
            </div>
          </dl>

          <footer class="shelf-foot">
            <button
              v-if="b.pendingFacts"
              type="button"
              class="shelf-pending-btn"
              title="点击前往该书正史台账处理待核对记录"
              @click="emit('reviewPending', b.id)"
            >
              <UiIcon name="clock" />
              <span>{{ b.pendingFacts }} 条待核对</span>
              <UiIcon name="chevron-right" />
            </button>
            <span v-else class="shelf-steady muted">{{ b.locked ? '只读保护中' : '状态平稳' }}</span>
            <div class="shelf-foot-actions">
              <button
                type="button"
                class="shelf-lock-btn"
                :class="{ 'is-locked': b.locked }"
                :disabled="lockingId === b.id"
                :aria-pressed="Boolean(b.locked)"
                :aria-label="b.locked ? `解锁作品《${b.title}》` : `锁定作品《${b.title}》`"
                :title="b.locked ? '作品已锁定（只读模式，可导出），点击解锁' : '锁定作品为只读，禁止修改作品与资产（仍可导出）'"
                @click.stop="emit('toggleLock', b.id, !b.locked)"
              >
                <UiIcon :name="b.locked ? 'lock' : 'unlock'" />
                <span>{{ b.locked ? '已锁定' : '锁定' }}</span>
              </button>
              <button
                type="button"
                class="shelf-open-btn"
                :class="b.id === currentId ? '' : 'primary'"
                @click="emit('select', b.id)"
              >
                <UiIcon :name="b.id === currentId ? 'layers' : b.locked ? 'eye' : 'write'" />
                {{ b.id === currentId ? '进入总览' : '切换到本书' }}
              </button>
            </div>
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
  gap: 16px;
}
.shelf-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
}
.shelf-summary {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.shelf-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: nowrap;
}
.shelf-search {
  width: 260px;
  height: 38px;
  padding: 0 12px;
  border-radius: 9px;
  background: var(--sheet);
  font-size: 13.5px;
}
.shelf-create-btn {
  width: 38px;
  height: 38px;
  padding: 0;
  border-radius: 9px;
  flex: none;
  justify-content: center;
}
.shelf-create-btn .ui-icon {
  width: 18px;
  height: 18px;
}
.shelf-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr));
  gap: 16px;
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
  border-color: var(--line-hover);
  box-shadow: var(--shadow-card-hover);
  transform: translateY(-1px);
}
.shelf-card.active {
  border-color: var(--accent);
  box-shadow: var(--shadow-card-hover);
}
.shelf-spine {
  width: 5px;
  flex: none;
  background: var(--line-strong);
}
.shelf-card.active .shelf-spine {
  background: var(--accent);
}
.shelf-card.locked .shelf-spine {
  background: var(--warn-dot);
}
.shelf-body {
  flex: 1;
  min-width: 0;
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.shelf-badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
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
  line-height: 1.45;
}
.shelf-active-badge {
  background: var(--primary-bg);
  color: var(--primary-ink);
}
.shelf-locked-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 8px;
  border-radius: 99px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.45;
  background: var(--warn-bg);
  color: var(--warn-ink);
  border: 1px solid var(--warn-border);
}
.shelf-locked-badge .ui-icon {
  width: 11px;
  height: 11px;
}
.shelf-genre {
  background: var(--field);
  color: var(--ink);
}
.shelf-chapter-goal {
  background: var(--info-bg);
  color: var(--info-ink);
}
.shelf-body h3 {
  margin: 0;
  font-family: 'STIX Two Text', 'Songti SC', SimSun, serif;
  font-size: 19px;
  line-height: 1.35;
  color: var(--ink);
}
.shelf-synopsis {
  margin: 0;
  font-size: 13px;
  line-height: 1.58;
  color: var(--muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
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
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.shelf-stats {
  margin: 2px 0 0;
  padding: 9px 0;
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  display: grid;
  grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.05fr) minmax(0, 1.15fr);
  gap: 8px;
}
.shelf-stats > div {
  min-width: 0;
}
.shelf-stats dt {
  font-size: 11px;
  color: var(--muted);
  line-height: 1.3;
}
.shelf-stats dd {
  margin: 2px 0 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
  line-height: 1.35;
  font-variant-numeric: tabular-nums;
}
.shelf-foot {
  margin-top: auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}
.shelf-steady {
  font-size: 12px;
}
.shelf-pending-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--warn-border);
  background: var(--warn-bg);
  color: var(--warn-ink);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
}
.shelf-pending-btn:hover {
  background: var(--warn-bg-hover);
  border-color: var(--warn-dot);
}
.shelf-pending-btn .ui-icon {
  width: 13px;
  height: 13px;
}
.shelf-foot-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.shelf-lock-btn {
  height: 32px;
  padding: 0 10px;
  font-size: 12px;
  line-height: 1;
  gap: 4px;
  white-space: nowrap;
  color: var(--muted);
}
.shelf-lock-btn .ui-icon {
  width: 13px;
  height: 13px;
}
.shelf-lock-btn.is-locked {
  background: var(--warn-bg);
  border-color: var(--warn-border);
  color: var(--warn-ink);
  font-weight: 600;
}
.shelf-lock-btn.is-locked:hover {
  background: var(--warn-bg-hover);
  border-color: var(--warn-dot);
}
.shelf-open-btn {
  height: 32px;
  padding: 0 12px;
  font-size: 12.5px;
  line-height: 1;
  white-space: nowrap;
}
.shelf-open-btn .ui-icon {
  width: 14px;
  height: 14px;
}
.shelf-add {
  min-height: 210px;
  border-radius: 14px;
}
@media (max-width: 700px) {
  .bookshelf {
    gap: 12px;
  }
  .shelf-toolbar {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .shelf-summary {
    font-size: 12.5px;
  }
  .shelf-tools {
    width: 100%;
  }
  .shelf-search {
    flex: 1;
    width: auto;
    min-width: 0;
  }
  .shelf-grid {
    gap: 12px;
  }
  .shelf-body {
    padding: 13px 14px;
    gap: 8px;
  }
  .shelf-body h3 {
    font-size: 18px;
  }
  .shelf-stats {
    padding: 8px 0;
    gap: 6px;
  }
  .shelf-stats dd {
    font-size: 12px;
  }
  .shelf-add {
    min-height: 48px;
    flex-direction: row;
    gap: 6px;
    font-size: 13px;
    border-radius: 12px;
  }
}
</style>
