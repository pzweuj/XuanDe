<script setup lang="ts">
import { computed, ref } from 'vue'
import { diffText } from './diff'

const props = withDefaults(
  defineProps<{
    oldText: string
    newText: string
    oldLabel?: string
    newLabel?: string
    defaultMode?: 'inline' | 'split'
  }>(),
  {
    oldLabel: '原文',
    newLabel: '新稿',
    defaultMode: 'inline',
  },
)

const mode = ref<'inline' | 'split'>(props.defaultMode)
const diff = computed(() => diffText(props.oldText || '', props.newText || ''))
</script>
<template>
  <section class="diff-view">
    <header class="diff-bar">
      <div class="diff-stats">
        <span class="diff-badge add">+{{ diff.added }} 字</span>
        <span class="diff-badge del">-{{ diff.removed }} 字</span>
        <span v-if="!diff.added && !diff.removed" class="muted">两份文本完全一致</span>
      </div>
      <div class="diff-mode" role="group" aria-label="对照模式">
        <button type="button" :class="{ active: mode === 'inline' }" @click="mode = 'inline'">
          高亮差异
        </button>
        <button type="button" :class="{ active: mode === 'split' }" @click="mode = 'split'">
          左右并排
        </button>
      </div>
    </header>
    <div v-if="mode === 'inline'" class="diff-inline" aria-live="off">
      <template v-for="(seg, idx) in diff.segments" :key="idx">
        <ins v-if="seg.type === 'add'">{{ seg.text }}</ins>
        <del v-else-if="seg.type === 'del'">{{ seg.text }}</del>
        <span v-else>{{ seg.text }}</span>
      </template>
      <p v-if="!diff.segments.length" class="muted">暂无正文内容</p>
    </div>
    <div v-else class="candidate-compare">
      <div>
        <h3>{{ oldLabel }}</h3>
        <pre>{{ oldText || '空白内容' }}</pre>
      </div>
      <div>
        <h3>{{ newLabel }}</h3>
        <pre aria-live="off">{{ newText || '正在生成…' }}</pre>
      </div>
    </div>
  </section>
</template>
<style scoped>
.diff-view {
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: 10px;
}
.diff-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.diff-stats {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  min-width: 0;
}
.diff-badge {
  padding: 2px 8px;
  border-radius: 99px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
}
.diff-badge.add {
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.diff-badge.del {
  background: var(--err-bg);
  color: var(--err-ink);
}
.diff-mode {
  display: inline-flex;
  flex-shrink: 0;
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
  white-space: nowrap;
}
.diff-mode button {
  border: 0;
  border-radius: 0;
  padding: 4px 10px;
  font-size: 12px;
  line-height: 1.35;
  white-space: nowrap;
  flex-shrink: 0;
  background: transparent;
}
.diff-mode button.active {
  background: var(--selection);
  font-weight: 600;
}
.diff-inline {
  padding: 16px 18px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--sheet, #fff);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow: auto;
  max-height: 55vh;
  font: 1.02rem/1.95 'STIX Two Text', 'Songti SC', SimSun, serif;
}
@media (max-width: 850px) {
  .diff-bar {
    gap: 6px;
  }
  .diff-mode button {
    padding: 4px 9px;
    font-size: 12px;
  }
  .diff-inline {
    padding: 12px 13px;
    font-size: 0.96rem;
    line-height: 1.85;
    max-height: 58dvh;
  }
}
.diff-inline ins {
  background: var(--diff-add-bg);
  color: var(--diff-add-ink);
  text-decoration: none;
  border-radius: 2px;
  padding: 0 1px;
}
.diff-inline del {
  background: var(--diff-del-bg);
  color: var(--diff-del-ink);
  text-decoration: line-through;
  border-radius: 2px;
  padding: 0 1px;
}
</style>
