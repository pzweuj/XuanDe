<script setup lang="ts">
import { computed, ref } from 'vue'
import type { StyleReference, StyleReferencesMode } from './client'
import StyleRefPickerModal from './StyleRefPickerModal.vue'
import UiIcon from './UiIcon.vue'

const props = withDefaults(
  defineProps<{
    placement: 'book' | 'chapter' | 'revision'
    bookId: string
    chapterId?: string
    /** Effective inherited defaults (for chapter = book defaults; for revision = chapter/book defaults) */
    inheritedRefs?: StyleReference[]
    /** Current mode for chapter/revision placement */
    mode?: StyleReferencesMode
    /** Custom list when placement='book' or mode='custom' */
    customRefs?: StyleReference[]
    readonly?: boolean
    saving?: boolean
    paperTheme?: 'paper' | 'sepia' | 'night'
  }>(),
  {
    inheritedRefs: () => [],
    mode: 'inherit',
    customRefs: () => [],
    readonly: false,
    saving: false,
  },
)

const emit = defineEmits<{
  update: [payload: { mode: StyleReferencesMode; refs: StyleReference[] }]
}>()

const pickerOpen = ref(false)
const pickerInitialTab = ref<'books' | 'chapters' | 'selected'>('books')

const effectiveRefs = computed<StyleReference[]>(() => {
  if (props.placement === 'book') return props.customRefs || []
  if (props.mode === 'none') return []
  if (props.mode === 'custom') return props.customRefs || []
  return props.inheritedRefs || []
})

const hasInherited = computed(() => (props.inheritedRefs?.length ?? 0) > 0)

const pickerSeedRefs = computed<StyleReference[]>(() => {
  if (props.placement === 'book') return props.customRefs || []
  if (props.mode === 'custom') return props.customRefs || []
  if (props.mode === 'inherit') return props.inheritedRefs || []
  return []
})

function shortFocus(item: StyleReference): string {
  const parts: string[] = [...(item.focusTags || [])]
  if (item.customFocus?.trim()) parts.push(item.customFocus.trim())
  if (!parts.length) return ''
  const joined = parts.join('·')
  return joined.length > 16 ? joined.slice(0, 15) + '…' : joined
}

function openPicker(tab?: 'books' | 'chapters' | 'selected') {
  if (props.readonly) return
  pickerInitialTab.value = tab || (pickerSeedRefs.value.length > 0 ? 'selected' : 'books')
  pickerOpen.value = true
}

function onPickerConfirm(nextRefs: StyleReference[]) {
  pickerOpen.value = false
  if (props.placement === 'book') {
    emit('update', { mode: 'custom', refs: nextRefs })
    return
  }
  if (!nextRefs.length) {
    emit('update', {
      mode: hasInherited.value ? 'none' : 'inherit',
      refs: [],
    })
    return
  }
  emit('update', { mode: 'custom', refs: nextRefs })
}

function removeChip(idx: number) {
  if (props.readonly) return
  const next = effectiveRefs.value.filter((_, i) => i !== idx)
  if (props.placement === 'book') {
    emit('update', { mode: 'custom', refs: next })
    return
  }
  if (!next.length) {
    emit('update', {
      mode: hasInherited.value ? 'none' : 'inherit',
      refs: [],
    })
    return
  }
  emit('update', { mode: 'custom', refs: next })
}

function disableForThisScope() {
  if (props.readonly) return
  emit('update', { mode: 'none', refs: [] })
}

function restoreInherit() {
  if (props.readonly) return
  emit('update', { mode: 'inherit', refs: [] })
}

const pickerTitle = computed(() => {
  if (props.placement === 'book') return '全书默认写作参考（可选）'
  if (props.placement === 'revision') return '本次修订的写作参考（可选）'
  return '本章写作参考（可选）'
})

const pickerSubtitle = computed(() => {
  if (props.placement === 'book')
    return '配好后全书起草与改稿自动沿用，单章随时可关闭或换章；不配则完全不影响正常写作。'
  if (props.placement === 'revision')
    return '仅作用于本次局部/整章批注重写，不改动全书默认；点选书章与侧重标签即可。'
  return '仅作用于本章起草与改稿；不选或保持默认即可直接起草，无须每次重复配置。'
})
</script>

<template>
  <!-- Book-level Settings Card -->
  <section v-if="placement === 'book'" class="srb-book-card" aria-label="全书默认写作参考">
    <div class="srb-book-head">
      <div>
        <strong>全书默认写作参考（可选）</strong>
        <p class="srb-book-desc">
          可选取其他书（或本书）的 1～5 个标杆章节作为文风/节奏示范；设置后全书起草与批注重写自动沿用，执笔不会借用其剧情和人名。
        </p>
      </div>
      <button
        v-if="!readonly"
        type="button"
        class="v2-mini-btn v2-nowrap-btn"
        :disabled="saving"
        @click="openPicker(effectiveRefs.length ? 'selected' : 'books')"
      >
        <UiIcon name="plus" />{{ effectiveRefs.length ? '管理参考章' : '选参考章' }}
      </button>
    </div>

    <div v-if="effectiveRefs.length" class="srb-chip-list">
      <div v-for="(item, idx) in effectiveRefs" :key="`${item.bookId}:${item.chapterId}`" class="srb-chip">
        <button
          type="button"
          class="srb-chip-body"
          :disabled="readonly"
          title="点击调整侧重标签或截取片段"
          @click="openPicker('selected')"
        >
          <span class="srb-chip-book">{{ item.bookTitle || '参考书' }}</span>
          <span class="srb-chip-ch">{{ item.chapterTitle || '章节' }}</span>
          <span v-if="shortFocus(item)" class="srb-chip-focus">{{ shortFocus(item) }}</span>
          <span v-if="item.excerptEnd" class="srb-chip-seg">片段</span>
        </button>
        <button
          v-if="!readonly"
          type="button"
          class="srb-chip-x"
          aria-label="移除参考"
          @click="removeChip(idx)"
        >
          <UiIcon name="x" />
        </button>
      </div>
    </div>
    <p v-else class="srb-empty-hint">未设置（可留空，不影响任何正常写作流程）。</p>

    <StyleRefPickerModal
      :open="pickerOpen"
      :current-book-id="bookId"
      :model-value="pickerSeedRefs"
      :initial-tab="pickerInitialTab"
      :title="pickerTitle"
      :subtitle="pickerSubtitle"
      :paper-theme="paperTheme"
      @close="pickerOpen = false"
      @confirm="onPickerConfirm"
    />
  </section>

  <!-- Chapter / Revision Compact Zero-Nag Inline Bar -->
  <div
    v-else
    class="srb-inline"
    :class="[
      `srb-${placement}`,
      { 'is-active': effectiveRefs.length > 0, 'is-disabled-override': mode === 'none' && hasInherited },
    ]"
  >
    <div class="srb-inline-top">
      <span class="srb-inline-label">
        <UiIcon name="book" />
        <template v-if="mode === 'none' && hasInherited">
          {{ placement === 'revision' ? '本次不用参考' : '本章已关闭参考' }}
        </template>
        <template v-else-if="effectiveRefs.length > 0">
          <template v-if="mode === 'inherit'">
            参考 {{ effectiveRefs.length }} 篇<span class="srb-origin-tag">沿用默认</span>
          </template>
          <template v-else>
            {{ placement === 'revision' ? '本次参考' : '本章参考' }} {{ effectiveRefs.length }} 篇
          </template>
        </template>
        <template v-else>
          写作参考<span class="srb-opt-tag">可选</span>
        </template>
      </span>

      <div v-if="!readonly" class="srb-inline-ops">
        <button
          v-if="mode === 'none' && hasInherited"
          type="button"
          class="srb-link-btn"
          @click="restoreInherit"
        >
          恢复默认
        </button>
        <button
          v-if="mode === 'custom' && hasInherited"
          type="button"
          class="srb-link-btn"
          @click="restoreInherit"
        >
          恢复默认
        </button>
        <button
          v-if="effectiveRefs.length > 0 && mode === 'inherit'"
          type="button"
          class="srb-link-btn"
          @click="disableForThisScope"
        >
          {{ placement === 'revision' ? '本次不用' : '本章不用' }}
        </button>
        <button
          type="button"
          class="srb-pick-btn"
          @click="openPicker(effectiveRefs.length ? 'selected' : 'books')"
        >
          <UiIcon :name="effectiveRefs.length ? 'sliders' : 'plus'" />
          {{ effectiveRefs.length ? '调整' : '选参考章' }}
        </button>
      </div>
    </div>

    <!-- Chips row only rendered when there are active references -->
    <div v-if="effectiveRefs.length > 0" class="srb-chip-list srb-chip-compact">
      <div v-for="(item, idx) in effectiveRefs" :key="`${item.bookId}:${item.chapterId}`" class="srb-chip">
        <button
          type="button"
          class="srb-chip-body"
          :disabled="readonly"
          title="点击一键调整侧重标签或更换章节"
          @click="openPicker('selected')"
        >
          <span class="srb-chip-book">{{ item.bookTitle || '参考书' }}</span>
          <span class="srb-chip-ch">{{ item.chapterTitle || '章节' }}</span>
          <span v-if="shortFocus(item)" class="srb-chip-focus">{{ shortFocus(item) }}</span>
          <span v-if="item.excerptEnd" class="srb-chip-seg">片段</span>
        </button>
        <button
          v-if="!readonly"
          type="button"
          class="srb-chip-x"
          aria-label="移除参考"
          @click="removeChip(idx)"
        >
          <UiIcon name="x" />
        </button>
      </div>
    </div>

    <StyleRefPickerModal
      :open="pickerOpen"
      :current-book-id="bookId"
      :current-chapter-id="chapterId"
      :model-value="pickerSeedRefs"
      :initial-tab="pickerInitialTab"
      :title="pickerTitle"
      :subtitle="pickerSubtitle"
      :paper-theme="paperTheme"
      @close="pickerOpen = false"
      @confirm="onPickerConfirm"
    />
  </div>
</template>

<style scoped>
.srb-book-card {
  margin-top: 14px;
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--paper);
}
.srb-book-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.srb-book-head strong {
  font-size: 13.5px;
  color: var(--ink);
}
.srb-book-desc {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.5;
}
.srb-empty-hint {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--muted);
}

.srb-inline {
  min-width: 0;
  max-width: 100%;
  border-radius: 9px;
  border: 1px dashed var(--line-dashed);
  background: var(--paper);
  padding: 6px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.srb-inline.is-active {
  border-style: solid;
  border-color: var(--info-border);
  background: var(--info-soft-bg);
}
.srb-revision {
  padding: 5px 8px;
}
.srb-inline-top {
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.srb-inline-label {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  font-size: 12px;
  color: var(--ink-soft);
  font-weight: 500;
}
.srb-opt-tag,
.srb-origin-tag {
  font-size: 11px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--neutral-pill-bg);
  color: var(--neutral-pill-ink);
  font-weight: 400;
}
.srb-origin-tag {
  background: var(--info-bg);
  color: var(--info-ink);
}
.srb-inline-ops {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.srb-link-btn {
  border: none;
  background: transparent;
  color: var(--muted);
  font-size: 11.5px;
  cursor: pointer;
  padding: 3px 5px;
  border-radius: 5px;
}
.srb-link-btn:hover {
  color: var(--ink);
  background: var(--hover-bg);
}
.srb-pick-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 26px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--line-input);
  background: var(--sheet);
  color: var(--ink);
  font-size: 11.5px;
  cursor: pointer;
}
.srb-pick-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.srb-chip-list {
  min-width: 0;
  max-width: 100%;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.srb-chip-compact {
  margin-top: 0;
}
.srb-chip {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
  border-radius: 999px;
  border: 1px solid var(--info-border);
  background: var(--sheet);
  overflow: hidden;
}
.srb-chip-body {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border: none;
  background: transparent;
  color: var(--ink);
  font-size: 12px;
  cursor: pointer;
  max-width: 100%;
  min-width: 0;
}
.srb-chip-body:hover:not(:disabled) {
  background: var(--hover-soft);
}
.srb-chip-book {
  color: var(--muted);
  font-size: 11px;
  max-width: 90px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.srb-chip-ch {
  font-weight: 500;
  max-width: 130px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.srb-chip-focus {
  font-size: 11px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--info-bg);
  color: var(--info-ink);
  white-space: nowrap;
}
.srb-chip-seg {
  font-size: 10.5px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--purple-bg);
  color: var(--purple-ink);
}
.srb-chip-x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-left: 1px solid var(--line-soft);
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.srb-chip-x:hover {
  background: var(--err-soft-bg);
  color: var(--err-ink);
}

@media (max-width: 850px) {
  .srb-chip-compact {
    width: 100%;
    min-width: 0;
    flex-wrap: nowrap;
    overflow-x: auto;
    padding-bottom: 2px;
    -webkit-overflow-scrolling: touch;
  }
  .srb-chip {
    flex-shrink: 0;
    max-width: 100%;
  }
  .srb-pick-btn {
    min-height: 30px;
    padding: 4px 10px;
  }
  .srb-chip-x {
    width: 28px;
    height: 28px;
  }
}
</style>
