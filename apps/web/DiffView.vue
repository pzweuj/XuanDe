<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { diffText, type DiffSegment } from './diff'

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
const onlyChanges = ref(false)
const activeHunk = ref(0)
const inlineEl = ref<HTMLDivElement | null>(null)
const diff = computed(() => diffText(props.oldText || '', props.newText || ''))

type DisplayItem =
  | { kind: 'seg'; seg: DiffSegment; hunkIndex: number | null }
  | { kind: 'fold'; hiddenChars: number }

const displayInfo = computed(() => {
  const items: DisplayItem[] = []
  let hunkCount = 0
  let prevWasChange = false
  const segs = diff.value.segments
  const contextChars = 140

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]
    if (seg.type !== 'same') {
      const hunkIndex = prevWasChange ? null : hunkCount++
      prevWasChange = true
      items.push({ kind: 'seg', seg, hunkIndex })
      continue
    }
    prevWasChange = false
    if (!onlyChanges.value || seg.text.length <= contextChars * 2 + 60) {
      items.push({ kind: 'seg', seg, hunkIndex: null })
      continue
    }
    const isFirst = i === 0
    const isLast = i === segs.length - 1
    if (isFirst) {
      const hidden = seg.text.length - contextChars
      items.push({ kind: 'fold', hiddenChars: hidden })
      items.push({ kind: 'seg', seg: { type: 'same', text: seg.text.slice(-contextChars) }, hunkIndex: null })
    } else if (isLast) {
      const hidden = seg.text.length - contextChars
      items.push({ kind: 'seg', seg: { type: 'same', text: seg.text.slice(0, contextChars) }, hunkIndex: null })
      items.push({ kind: 'fold', hiddenChars: hidden })
    } else {
      const hidden = seg.text.length - contextChars * 2
      items.push({ kind: 'seg', seg: { type: 'same', text: seg.text.slice(0, contextChars) }, hunkIndex: null })
      items.push({ kind: 'fold', hiddenChars: hidden })
      items.push({ kind: 'seg', seg: { type: 'same', text: seg.text.slice(-contextChars) }, hunkIndex: null })
    }
  }
  return { items, hunkCount }
})

watch(
  () => [props.oldText, props.newText],
  () => {
    activeHunk.value = 0
  },
)

function jumpHunk(delta: number) {
  const total = displayInfo.value.hunkCount
  if (!total || !inlineEl.value) return
  activeHunk.value = (activeHunk.value + delta + total) % total
  const target = inlineEl.value.querySelector(`[data-hunk="${activeHunk.value}"]`) as HTMLElement | null
  target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}
</script>
<template>
  <section class="diff-view">
    <header class="diff-bar">
      <div class="diff-stats">
        <span class="diff-badge add">+{{ diff.added }} 字</span>
        <span class="diff-badge del">-{{ diff.removed }} 字</span>
        <span v-if="!diff.added && !diff.removed" class="muted">两份文本完全一致</span>
        <span v-else-if="displayInfo.hunkCount > 0" class="muted">共 {{ displayInfo.hunkCount }} 处改动</span>
      </div>
      <div class="diff-controls">
        <template v-if="mode === 'inline' && displayInfo.hunkCount > 0">
          <button
            type="button"
            class="diff-ctrl-btn"
            :class="{ active: onlyChanges }"
            @click="onlyChanges = !onlyChanges"
          >
            {{ onlyChanges ? '展开全文' : '仅看变更' }}
          </button>
          <button
            v-if="displayInfo.hunkCount > 1"
            type="button"
            class="diff-ctrl-btn"
            title="上一处改动"
            @click="jumpHunk(-1)"
          >
            ↑
          </button>
          <button
            v-if="displayInfo.hunkCount > 1"
            type="button"
            class="diff-ctrl-btn"
            title="下一处改动"
            @click="jumpHunk(1)"
          >
            ↓
          </button>
        </template>
        <div class="diff-mode" role="group" aria-label="对照模式">
          <button type="button" :class="{ active: mode === 'inline' }" @click="mode = 'inline'">
            高亮差异
          </button>
          <button type="button" :class="{ active: mode === 'split' }" @click="mode = 'split'">
            左右并排
          </button>
        </div>
      </div>
    </header>
    <div v-if="mode === 'inline'" ref="inlineEl" class="diff-inline" aria-live="off">
      <template v-for="(item, idx) in displayInfo.items" :key="idx">
        <span v-if="item.kind === 'fold'" class="diff-fold-pill" @click="onlyChanges = false">
          … 已折叠未改动约 {{ item.hiddenChars }} 字（点击展开全文） …
        </span>
        <ins
          v-else-if="item.seg.type === 'add'"
          :data-hunk="item.hunkIndex !== null ? item.hunkIndex : undefined"
        >{{ item.seg.text }}</ins>
        <del
          v-else-if="item.seg.type === 'del'"
          :data-hunk="item.hunkIndex !== null ? item.hunkIndex : undefined"
        >{{ item.seg.text }}</del>
        <span v-else>{{ item.seg.text }}</span>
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
.diff-controls {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.diff-ctrl-btn {
  padding: 4px 8px;
  font-size: 12px;
  line-height: 1.35;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: transparent;
}
.diff-ctrl-btn.active {
  background: var(--selection);
  font-weight: 600;
}
.diff-fold-pill {
  display: block;
  margin: 8px 0;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px dashed var(--line);
  color: var(--muted);
  font: 12px/1.5 system-ui, sans-serif;
  text-align: center;
  cursor: pointer;
}
.diff-fold-pill:hover {
  color: var(--ink);
  background: var(--soft);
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
