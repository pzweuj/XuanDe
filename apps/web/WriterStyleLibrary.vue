<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { api, type WriterStyleCatalog, type WriterStylePreset } from './client'
import { confirmAction } from './confirmDialog'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  catalog: WriterStyleCatalog
}>()

const emit = defineEmits<{
  updated: [catalog: WriterStyleCatalog]
  notice: [message: string]
}>()

const creating = ref(false)
const busy = ref(false)
const selectedId = ref<string>(
  props.catalog.defaultId || props.catalog.presets[0]?.id || '',
)

const form = reactive({
  id: '',
  name: '',
  category: '',
  description: '',
  prompt: '',
})

const selectedPreset = computed<WriterStylePreset | undefined>(() =>
  creating.value
    ? undefined
    : props.catalog.presets.find((p) => p.id === selectedId.value),
)

const isDefault = computed(
  () => !creating.value && Boolean(selectedId.value) && props.catalog.defaultId === selectedId.value,
)

const isDirty = computed(() => {
  if (creating.value) {
    return Boolean(form.name.trim() || form.prompt.trim() || form.description.trim() || form.category.trim())
  }
  const cur = selectedPreset.value
  if (!cur || form.id !== cur.id) return false
  return (
    form.name !== cur.name ||
    form.category !== cur.category ||
    form.description !== cur.description ||
    form.prompt !== cur.prompt
  )
})

function loadPreset(preset?: WriterStylePreset) {
  if (!preset) {
    form.id = ''
    form.name = ''
    form.category = ''
    form.description = ''
    form.prompt = ''
    return
  }
  form.id = preset.id
  form.name = preset.name
  form.category = preset.category
  form.description = preset.description
  form.prompt = preset.prompt
}

watch(
  () => props.catalog.presets,
  (list) => {
    if (creating.value) return
    const cur = list.find((p) => p.id === selectedId.value)
    if (cur) {
      if (form.id !== cur.id || !isDirty.value) loadPreset(cur)
      return
    }
    const fallback = list.find((p) => p.id === props.catalog.defaultId) ?? list[0]
    selectedId.value = fallback?.id ?? ''
    loadPreset(fallback)
  },
  { immediate: true },
)

function selectPreset(preset: WriterStylePreset) {
  creating.value = false
  selectedId.value = preset.id
  loadPreset(preset)
}

function startCreate() {
  creating.value = true
  loadPreset()
}

function cancelCreate() {
  creating.value = false
  const fallback =
    props.catalog.presets.find((p) => p.id === selectedId.value) ??
    props.catalog.presets[0]
  selectedId.value = fallback?.id ?? ''
  loadPreset(fallback)
}

function duplicateCurrent() {
  const base = selectedPreset.value
  if (!base) return
  creating.value = true
  form.id = ''
  form.name = `${base.name.slice(0, 34)} 副本`
  form.category = base.category
  form.description = base.description
  form.prompt = base.prompt
}

async function save() {
  if (busy.value || !form.name.trim() || !form.prompt.trim()) return
  busy.value = true
  try {
    const res = await api<WriterStyleCatalog & { preset: WriterStylePreset }>(
      '/settings/writer-styles',
      'POST',
      {
        id: creating.value ? undefined : form.id,
        name: form.name.trim(),
        category: form.category.trim(),
        description: form.description.trim(),
        prompt: form.prompt.trim(),
      },
    )
    const nextCatalog: WriterStyleCatalog = {
      presets: res.presets,
      defaultId: res.defaultId,
    }
    creating.value = false
    selectedId.value = res.preset.id
    loadPreset(res.preset)
    emit('updated', nextCatalog)
    emit('notice', res.preset.builtin ? '内置风格修改已保存' : `风格「${res.preset.name}」已保存`)
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '保存风格失败')
  } finally {
    busy.value = false
  }
}

async function setGlobalDefault(presetId: string) {
  if (busy.value) return
  busy.value = true
  try {
    const res = await api<WriterStyleCatalog>('/settings/writer-styles/default', 'PUT', {
      presetId: presetId || '',
    })
    emit('updated', res)
    const found = res.presets.find((p) => p.id === res.defaultId)
    emit('notice', found ? `已将「${found.name}」设为全局默认执笔风格` : '已改为默认不叠加风格预设')
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '更新全局默认风格失败')
  } finally {
    busy.value = false
  }
}

async function removeOrReset() {
  const cur = selectedPreset.value
  if (busy.value || !cur) return
  if (cur.builtin) {
    busy.value = true
    try {
      const res = await api<WriterStyleCatalog & { resetBuiltin?: boolean; preset?: WriterStylePreset }>(
        `/settings/writer-styles/${encodeURIComponent(cur.id)}`,
        'DELETE',
      )
      const nextCatalog: WriterStyleCatalog = { presets: res.presets, defaultId: res.defaultId }
      if (res.preset) loadPreset(res.preset)
      emit('updated', nextCatalog)
      emit('notice', `已恢复内置风格「${cur.name}」默认内容`)
    } catch (e) {
      emit('notice', e instanceof Error ? e.message : '恢复内置风格失败')
    } finally {
      busy.value = false
    }
    return
  }
  const ok = await confirmAction({
    tone: 'danger',
    icon: 'trash',
    eyebrow: '删除自定义风格',
    title: '删除执笔风格预设',
    subject: `「${cur.name}」`,
    message: '删除后，使用该风格的作品将自动回退到全局默认执笔风格。',
    confirmText: '确认删除',
  })
  if (!ok) return
  busy.value = true
  try {
    const res = await api<WriterStyleCatalog>(
      `/settings/writer-styles/${encodeURIComponent(cur.id)}`,
      'DELETE',
    )
    const nextCatalog: WriterStyleCatalog = { presets: res.presets, defaultId: res.defaultId }
    const fallback = res.presets.find((p) => p.id === res.defaultId) ?? res.presets[0]
    selectedId.value = fallback?.id ?? ''
    loadPreset(fallback)
    emit('updated', nextCatalog)
    emit('notice', `已删除自定义风格「${cur.name}」`)
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '删除风格失败')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="config-card ws-card" aria-labelledby="writer-styles-title">
    <header class="card-head ws-head">
      <div class="ws-head-copy">
        <div class="ws-title-row">
          <h3 id="writer-styles-title">执笔风格预设库</h3>
          <span class="ws-meta-pill">仅对执笔生效 · {{ catalog.presets.length }} 套</span>
        </div>
        <p>
          按题材沉淀文风笔法与对白节奏；在每部作品的「资料库 → 作品文风」中可一键切换。注入层级位于执笔 <code>AGENTS.md</code> 与本书 <code>style.md</code> 之间，不影响审稿、策划等角色。
        </p>
      </div>
      <button type="button" class="ws-new-btn" :disabled="busy" @click="startCreate">
        <UiIcon name="plus" />新建风格
      </button>
    </header>

    <div class="card-fields ws-body">
      <div class="ws-default-row">
        <label for="ws-global-default">全局默认（未单独指定的作品自动沿用）</label>
        <select
          id="ws-global-default"
          :value="catalog.defaultId"
          :disabled="busy"
          @change="setGlobalDefault(($event.target as HTMLSelectElement).value)"
        >
          <option value="">不使用风格预设（仅基础执笔指令）</option>
          <option v-for="p in catalog.presets" :key="p.id" :value="p.id">
            {{ p.name }}{{ p.category ? `（${p.category}）` : '' }}
          </option>
        </select>
      </div>

      <div class="ws-pills" role="tablist" aria-label="风格预设列表">
        <button
          v-for="p in catalog.presets"
          :key="p.id"
          type="button"
          class="ws-pill"
          :class="{ active: !creating && selectedId === p.id }"
          role="tab"
          :aria-selected="!creating && selectedId === p.id"
          @click="selectPreset(p)"
        >
          <span
            v-if="catalog.defaultId === p.id"
            class="ws-default-dot"
            title="全局默认"
            aria-hidden="true"
          ></span>
          <span>{{ p.name }}</span>
          <span v-if="!p.builtin" class="ws-pill-tag custom">自定</span>
          <span v-else-if="p.customized" class="ws-pill-tag edited">已改</span>
        </button>
        <button
          v-if="creating"
          type="button"
          class="ws-pill active"
          role="tab"
          aria-selected="true"
        >
          <span>新风格草稿</span>
        </button>
      </div>

      <div class="ws-editor">
        <div class="ws-editor-grid">
          <label>风格名称
            <input
              v-model="form.name"
              type="text"
              maxlength="40"
              placeholder="例如：仙侠凡人流 / 轻快日轻"
              :disabled="busy"
            />
          </label>
          <label>题材标签（可选）
            <input
              v-model="form.category"
              type="text"
              maxlength="40"
              placeholder="例如：仙侠 / 西幻 / 悬疑"
              :disabled="busy"
            />
          </label>
        </div>

        <label>一句话说明（可选，展示在书内切换卡片）
          <input
            v-model="form.description"
            type="text"
            maxlength="160"
            placeholder="例如：半雅半白、斗法讲法理、多轮机锋对白"
            :disabled="busy"
          />
        </label>

        <label>
          <span class="ws-label-row">
            <span>风格提示词（仅对执笔生效）</span>
            <span class="ws-char-count">{{ form.prompt.length }} / 6000</span>
          </span>
          <textarea
            v-model="form.prompt"
            class="ws-textarea"
            rows="6"
            maxlength="6000"
            placeholder="描述语感、句式节奏、核心描写重点、对白风格与题材专属避坑…"
            :disabled="busy"
          ></textarea>
          <span class="field-hint">
            建议 150～300 字高密度指令，专注于笔法、语域与对白质感；防剧透、视角守恒与去 AI 腔仍由底层执笔规则统一保障。
          </span>
        </label>

        <footer class="ws-actions">
          <div class="ws-actions-left">
            <template v-if="!creating && selectedPreset">
              <button type="button" :disabled="busy" @click="duplicateCurrent">
                <UiIcon name="copy" />复制为新风格
              </button>
              <button
                v-if="selectedPreset.builtin && selectedPreset.customized"
                type="button"
                :disabled="busy"
                @click="removeOrReset"
              >
                <UiIcon name="reset" />恢复内置默认
              </button>
              <button
                v-else-if="!selectedPreset.builtin"
                type="button"
                class="ws-danger-btn"
                :disabled="busy"
                @click="removeOrReset"
              >
                <UiIcon name="trash" />删除风格
              </button>
            </template>
          </div>
          <div class="ws-actions-right">
            <template v-if="creating">
              <button type="button" :disabled="busy" @click="cancelCreate">取消</button>
              <button
                type="button"
                class="primary"
                :disabled="busy || !form.name.trim() || !form.prompt.trim()"
                @click="save"
              >
                <UiIcon name="save" />创建风格
              </button>
            </template>
            <template v-else-if="selectedPreset">
              <button
                type="button"
                :disabled="busy"
                @click="setGlobalDefault(isDefault ? '' : selectedPreset.id)"
              >
                <UiIcon :name="isDefault ? 'check' : 'spark'" />
                {{ isDefault ? '取消全局默认' : '设为全局默认' }}
              </button>
              <button
                type="button"
                class="primary"
                :disabled="busy || !isDirty || !form.name.trim() || !form.prompt.trim()"
                @click="save"
              >
                <UiIcon name="save" />保存修改
              </button>
            </template>
          </div>
        </footer>
      </div>
    </div>
  </section>
</template>

<style scoped>
.ws-card { margin-top: 20px; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; background: var(--paper); }
.ws-head { padding: 16px 20px; border-bottom: 1px solid var(--line); display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.ws-head-copy { flex: 1 1 320px; min-width: 0; }
.ws-head h3 { margin: 0; font-size: 15px; font-weight: 600; color: var(--ink); }
.ws-head p { margin: 4px 0 0; font-size: 13px; color: var(--muted); line-height: 1.55; }
.ws-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ws-meta-pill { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 500; background: var(--info-bg); border: 1px solid var(--info-border); color: var(--accent); }
.ws-new-btn { flex: none; white-space: nowrap; }
.ws-body { display: grid; gap: 18px; padding: 20px; }
.ws-default-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px 14px; border-radius: 8px; background: var(--field); border: 1px solid var(--line); }
.ws-default-row label { margin: 0; display: block; flex: 1 1 220px; font-size: 13px; color: var(--ink-soft); font-weight: 500; }
.ws-default-row select { flex: 0 1 320px; max-width: 100%; background: var(--sheet); }
.ws-pills { display: flex; flex-wrap: wrap; gap: 8px; }
.ws-pill { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--line-strong); background: var(--sheet); color: var(--ink-soft); font-size: 13px; font-weight: 500; transition: border-color .15s ease, background-color .15s ease, color .15s ease; }
.ws-pill:hover { border-color: var(--line-hover); color: var(--ink); }
.ws-pill.active { background: var(--info-bg); border-color: var(--info-border); color: var(--accent); font-weight: 600; }
.ws-default-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); flex: none; }
.ws-pill-tag { font-size: 10.5px; padding: 0 5px; border-radius: 4px; font-weight: 500; line-height: 1.5; }
.ws-pill-tag.custom { background: var(--selection); color: var(--ink-soft); }
.ws-pill-tag.edited { background: var(--warn-bg); color: var(--warn-ink); }
.ws-editor { display: grid; gap: 16px; padding-top: 16px; border-top: 1px solid var(--line); }
.ws-editor label { margin: 0; }
.ws-editor-grid { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr); gap: 14px; }
.ws-label-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ws-char-count { font-size: 12px; font-weight: 400; color: var(--muted); }
.ws-textarea { min-height: 168px; line-height: 1.8; font-size: 14.5px; padding: 11px 14px; resize: vertical; }
.ws-actions { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; padding-top: 14px; border-top: 1px solid var(--line-soft); }
.ws-actions-left, .ws-actions-right { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.ws-danger-btn { color: var(--err-ink, #c0392b); }
@media (max-width: 850px) {
  .ws-head, .ws-body { padding: 14px; }
}
@media (max-width: 720px) {
  .ws-editor-grid { grid-template-columns: minmax(0, 1fr); }
  .ws-default-row select { flex: 1 1 100%; }
}
</style>
