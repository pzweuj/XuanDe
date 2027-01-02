<script setup lang="ts">
import { computed, ref } from 'vue'
import type { WriterStyleCatalog, WriterStylePreset } from './client'
import UiIcon from './UiIcon.vue'

const props = withDefaults(
  defineProps<{
    bookId: string
    value?: string
    catalog: WriterStyleCatalog
    readonly?: boolean
    saving?: boolean
  }>(),
  {
    value: '',
    readonly: false,
    saving: false,
  },
)

const emit = defineEmits<{
  change: [presetId: string]
  manage: []
}>()

const expanded = ref(false)

const globalDefaultPreset = computed<WriterStylePreset | undefined>(() =>
  props.catalog.defaultId
    ? props.catalog.presets.find((p) => p.id === props.catalog.defaultId)
    : undefined,
)

const isMissingCustom = computed(() => {
  const v = (props.value ?? '').trim()
  if (!v || v === 'none') return false
  return !props.catalog.presets.some((p) => p.id === v)
})

const activePreset = computed<WriterStylePreset | undefined>(() => {
  const v = (props.value ?? '').trim()
  if (v === 'none') return undefined
  if (v) {
    const direct = props.catalog.presets.find((p) => p.id === v)
    if (direct) return direct
  }
  return globalDefaultPreset.value
})

const showDisablePill = computed(
  () => Boolean(props.catalog.defaultId) || props.value === 'none',
)

function pick(presetId: string) {
  if (props.readonly || props.saving) return
  if (presetId === (props.value ?? '')) return
  emit('change', presetId)
}
</script>

<template>
  <section class="bws-card" aria-label="本书执笔风格预设">
    <div class="bws-head">
      <div class="bws-title-group">
        <strong>执笔风格预设</strong>
        <span class="bws-tag">仅对执笔生效</span>
      </div>
      <button type="button" class="bws-manage-btn" @click="emit('manage')">
        管理风格库<UiIcon name="arrow-right" />
      </button>
    </div>

    <div class="bws-pills" role="group" aria-label="选择本书执笔风格预设">
      <button
        type="button"
        class="bws-pill"
        :class="{ active: !value }"
        :aria-pressed="!value"
        :disabled="readonly || saving"
        @click="pick('')"
      >
        跟随全局<span class="bws-pill-sub">· {{ globalDefaultPreset ? globalDefaultPreset.name : '无' }}</span>
      </button>
      <button
        v-if="showDisablePill"
        type="button"
        class="bws-pill"
        :class="{ active: value === 'none' }"
        :aria-pressed="value === 'none'"
        :disabled="readonly || saving"
        @click="pick('none')"
      >
        不使用预设
      </button>
      <button
        v-for="p in catalog.presets"
        :key="p.id"
        type="button"
        class="bws-pill"
        :class="{ active: value === p.id }"
        :aria-pressed="value === p.id"
        :disabled="readonly || saving"
        @click="pick(p.id)"
      >
        {{ p.name }}
      </button>
    </div>

    <div v-if="activePreset" class="bws-summary">
      <p class="bws-summary-text">
        <span class="bws-summary-label">当前生效：</span>
        <strong>{{ activePreset.name }}</strong>
        <template v-if="activePreset.description"> — {{ activePreset.description }}</template>
        <span v-if="isMissingCustom" class="bws-fallback-hint">（原预设已删除，已回退全局默认）</span>
      </p>
      <button type="button" class="bws-toggle-btn" @click="expanded = !expanded">
        {{ expanded ? '收起' : '查看提示词' }}
        <UiIcon :name="expanded ? 'chevron-up' : 'chevron-down'" />
      </button>
    </div>
    <p v-else class="bws-empty-hint">
      <template v-if="isMissingCustom">原自定义预设已删除，当前已回退为不使用预设。</template>
      <template v-else>当前未叠加风格预设，执笔仅使用基础执笔指令与下方作品文风。</template>
    </p>

    <pre v-if="expanded && activePreset" class="bws-preview">{{ activePreset.prompt }}</pre>
  </section>
</template>

<style scoped>
.bws-card {
  margin-bottom: 14px;
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--paper);
}
.bws-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.bws-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
}
.bws-title-group strong {
  font-size: 13.5px;
  color: var(--ink);
}
.bws-tag {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--neutral-pill-bg, var(--field));
  color: var(--muted);
}
.bws-manage-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: 12.5px;
  font-weight: 500;
}
.bws-manage-btn:hover {
  background: var(--info-bg);
}
.bws-manage-btn .ui-icon {
  width: 14px;
  height: 14px;
}
.bws-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 10px;
}
.bws-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--line-strong);
  background: var(--sheet);
  color: var(--ink-soft);
  font-size: 12.5px;
  font-weight: 500;
  transition: border-color .15s ease, background-color .15s ease, color .15s ease;
}
.bws-pill:hover:not(:disabled) {
  border-color: var(--line-hover);
  color: var(--ink);
}
.bws-pill.active {
  background: var(--info-bg);
  border-color: var(--info-border);
  color: var(--accent);
  font-weight: 600;
}
.bws-pill:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.bws-pill-sub {
  font-weight: 400;
  color: var(--muted);
}
.bws-pill.active .bws-pill-sub {
  color: var(--accent);
  opacity: 0.85;
}
.bws-summary {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}
.bws-summary-text,
.bws-empty-hint {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--muted);
}
.bws-empty-hint {
  margin-top: 10px;
}
.bws-summary-text strong {
  color: var(--ink);
  font-weight: 600;
}
.bws-fallback-hint {
  color: var(--warn-ink);
}
.bws-toggle-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 6px;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
}
.bws-toggle-btn:hover {
  color: var(--ink);
}
.bws-toggle-btn .ui-icon {
  width: 13px;
  height: 13px;
}
.bws-preview {
  margin: 8px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--field);
  color: var(--ink-soft);
  font-size: 12.5px;
  line-height: 1.7;
  font-family: inherit;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
