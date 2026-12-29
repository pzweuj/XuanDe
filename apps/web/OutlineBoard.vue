<script setup lang="ts">
import { computed, ref } from 'vue'
import { api, states, type Book, type Chapter, type VolumeMeta } from './client'
import UiIcon from './UiIcon.vue'
import ActionDialog from './ActionDialog.vue'

const props = defineProps<{ book: Book; readonly?: boolean }>()
const emit = defineEmits<{
  openChapter: [chapterId: string]
  openOutline: [chapterId: string]
  openBlueprint: []
  refresh: []
  notice: [msg: string]
}>()

const editingVol = ref<string | null>(null)
const volSummary = ref('')
const volRename = ref('')
const savingVol = ref(false)
const newVolName = ref('')
const addingVol = ref(false)
const sorting = ref(false)
const busy = ref(false)

// Batch selection mode for chapters
const batchMode = ref(false)
const selectedIds = ref<Set<string>>(new Set())

// Custom confirmation modal state (never native browser alert/confirm/dialog)
const deleteVolTarget = ref<{ name: string; chapterCount: number } | null>(null)
const deleteVolMode = ref<'move' | 'delete_chapters'>('move')
const deleteVolMoveTo = ref('')
const deleteChapterTarget = ref<Chapter | null>(null)
const confirmBatchDelete = ref(false)

const volumeGroups = computed(() => {
  const byName = new Map<string, { meta: VolumeMeta; chapters: Chapter[] }>()
  for (const v of props.book.volumes ?? []) {
    byName.set(v.name, { meta: v, chapters: [] })
  }
  for (const ch of props.book.chapters) {
    if (!byName.has(ch.volume)) {
      byName.set(ch.volume, { meta: { name: ch.volume, summary: '', position: byName.size }, chapters: [] })
    }
    byName.get(ch.volume)!.chapters.push(ch)
  }
  return [...byName.values()]
})

const otherVolumesForDelete = computed(() => {
  if (!deleteVolTarget.value) return []
  return volumeGroups.value
    .map((g) => g.meta.name)
    .filter((name) => name !== deleteVolTarget.value!.name)
})

const selectedCount = computed(() => {
  const validIds = new Set(props.book.chapters.map((c) => c.id))
  let n = 0
  for (const id of selectedIds.value) if (validIds.has(id)) n++
  return n
})

function toggleBatchMode() {
  batchMode.value = !batchMode.value
  selectedIds.value = new Set()
}

function onChapterCardClick(ch: Chapter, e: MouseEvent) {
  const target = e.target as HTMLElement | null
  if (target?.closest('button, a, input, select, textarea, label')) return
  if (window.getSelection?.()?.toString().trim()) return
  if (batchMode.value) toggleSelectChapter(ch.id)
  else emit('openChapter', ch.id)
}

function toggleSelectChapter(id: string) {
  const next = new Set(selectedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedIds.value = next
}

function toggleSelectVolumeChapters(chapters: Chapter[]) {
  const next = new Set(selectedIds.value)
  const allSelected = chapters.length > 0 && chapters.every((c) => next.has(c.id))
  for (const c of chapters) {
    if (allSelected) next.delete(c.id)
    else next.add(c.id)
  }
  selectedIds.value = next
}

function isVolumeAllSelected(chapters: Chapter[]) {
  return chapters.length > 0 && chapters.every((c) => selectedIds.value.has(c.id))
}

function startEditVolume(v: VolumeMeta) {
  editingVol.value = v.name
  volSummary.value = v.summary
  volRename.value = v.name
}

async function saveVolume(oldName: string) {
  if (savingVol.value) return
  savingVol.value = true
  try {
    let targetName = oldName
    if (volRename.value.trim() && volRename.value.trim() !== oldName) {
      await api(`/books/${props.book.id}/volumes/rename`, 'PUT', {
        oldName,
        newName: volRename.value.trim(),
      })
      targetName = volRename.value.trim()
    }
    await api(`/books/${props.book.id}/volumes`, 'PUT', {
      name: targetName,
      summary: volSummary.value,
    })
    editingVol.value = null
    emit('refresh')
    emit('notice', '卷纲与卷信息已保存')
  } finally {
    savingVol.value = false
  }
}

async function createVolume() {
  if (!newVolName.value.trim()) return
  await api(`/books/${props.book.id}/volumes`, 'PUT', {
    name: newVolName.value.trim(),
    summary: '',
  })
  newVolName.value = ''
  addingVol.value = false
  emit('refresh')
  emit('notice', '新卷已建立')
}

async function moveChapter(ch: Chapter, targetVolume: string) {
  if (!targetVolume || targetVolume === ch.volume) return
  await api(`/books/${props.book.id}/chapters/${ch.id}/volume`, 'PUT', { volume: targetVolume })
  emit('refresh')
  emit('notice', `已将「${ch.title}」移至 ${targetVolume}`)
}

async function autoSort() {
  if (sorting.value) return
  sorting.value = true
  try {
    const res = await api<{ volumeCount: number; chapterCount: number; movedChapters: number }>(
      `/books/${props.book.id}/sort`,
      'POST',
    )
    emit('refresh')
    emit(
      'notice',
      `已按卷号与章号自动排序（${res.volumeCount} 卷 · ${res.chapterCount} 章，调整 ${res.movedChapters} 章顺序）`,
    )
  } finally {
    sorting.value = false
  }
}

function openDeleteVolume(group: { meta: VolumeMeta; chapters: Chapter[] }) {
  deleteVolTarget.value = { name: group.meta.name, chapterCount: group.chapters.length }
  const others = volumeGroups.value
    .map((g) => g.meta.name)
    .filter((n) => n !== group.meta.name)
  deleteVolMoveTo.value = others[0] ?? ''
  deleteVolMode.value = others.length > 0 ? 'move' : 'delete_chapters'
}

async function confirmDeleteVolume() {
  if (!deleteVolTarget.value || busy.value) return
  busy.value = true
  try {
    const target = deleteVolTarget.value
    const payload =
      target.chapterCount === 0
        ? { name: target.name, mode: 'empty' }
        : deleteVolMode.value === 'move'
          ? { name: target.name, mode: 'move', targetVolume: deleteVolMoveTo.value }
          : { name: target.name, mode: 'delete_chapters' }
    const res = await api<{
      deletedVolume: string
      movedChapters: number
      deletedChapters: number
    }>(`/books/${props.book.id}/volumes/delete`, 'POST', payload)
    deleteVolTarget.value = null
    if (editingVol.value === target.name) editingVol.value = null
    emit('refresh')
    if (res.movedChapters > 0) {
      emit('notice', `已将 ${res.movedChapters} 章转移，并删除分卷「${res.deletedVolume}」`)
    } else if (res.deletedChapters > 0) {
      emit('notice', `已删除分卷「${res.deletedVolume}」及其下 ${res.deletedChapters} 章`)
    } else {
      emit('notice', `已删除空分卷「${res.deletedVolume}」`)
    }
  } finally {
    busy.value = false
  }
}

async function executeDeleteChapter() {
  if (!deleteChapterTarget.value || busy.value) return
  busy.value = true
  try {
    const ch = deleteChapterTarget.value
    await api(`/books/${props.book.id}/chapters/${ch.id}`, 'DELETE')
    deleteChapterTarget.value = null
    selectedIds.value.delete(ch.id)
    emit('refresh')
    emit('notice', `已删除章节「${ch.title}」`)
  } finally {
    busy.value = false
  }
}

async function executeBatchDelete() {
  if (busy.value) return
  const validIds = new Set(props.book.chapters.map((c) => c.id))
  const ids = [...selectedIds.value].filter((id) => validIds.has(id))
  if (!ids.length) {
    confirmBatchDelete.value = false
    return
  }
  busy.value = true
  try {
    const res = await api<{ deleted: number }>(`/books/${props.book.id}/chapters/batch-delete`, 'POST', {
      ids,
    })
    confirmBatchDelete.value = false
    selectedIds.value = new Set()
    batchMode.value = false
    emit('refresh')
    emit('notice', `已批量删除 ${res.deleted} 个章节`)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <section class="outline-board" aria-label="卷章结构板">
    <header class="board-head">
      <div>
        <h2>卷纲与章节结构板</h2>
        <p class="muted">管理全书分卷、卷级大纲与每章的小纲/分场就绪度，支持一键按卷章号排序与批量清理。</p>
      </div>
      <div v-if="!readonly" class="actions">
        <button type="button" class="primary" @click="emit('openBlueprint')">
          <UiIcon name="compass" />立项蓝图向导
        </button>
        <button
          v-if="volumeGroups.length"
          type="button"
          :disabled="sorting"
          @click="autoSort"
        >
          {{ sorting ? '排序中…' : '一键按卷章号排序' }}
        </button>
        <template v-if="book.chapters.length">
          <button
            v-if="batchMode && selectedCount"
            type="button"
            class="danger-btn"
            @click="confirmBatchDelete = true"
          >
            <UiIcon name="trash" />批量删除已选（{{ selectedCount }} 章）
          </button>
          <button type="button" @click="toggleBatchMode">
            {{ batchMode ? '退出批量管理' : '批量管理章节' }}
          </button>
        </template>
        <form v-if="addingVol" class="inline-form" @submit.prevent="createVolume">
          <input v-model.trim="newVolName" placeholder="例如：第二卷 霜降" required />
          <button class="primary">创建</button>
          <button type="button" @click="addingVol = false">取消</button>
        </form>
        <button v-else @click="addingVol = true"><UiIcon name="plus" />新建分卷</button>
      </div>
    </header>

    <div v-if="!volumeGroups.length" class="asset-empty">
      尚未创建任何分卷与章节。
    </div>

    <div v-else class="vol-stack">
      <article v-for="group in volumeGroups" :key="group.meta.name" class="vol-card">
        <header class="vol-card-head">
          <div class="vol-title-block">
            <UiIcon name="folder" />
            <h3>{{ group.meta.name }}</h3>
            <span v-if="!group.chapters.length" class="empty-vol-chip">空卷</span>
            <small>
              {{ group.chapters.length }} 章 ·
              {{ group.chapters.reduce((s, c) => s + (c.wordCount ?? 0), 0).toLocaleString() }} 字
            </small>
          </div>
          <div v-if="!readonly" class="actions">
            <button
              v-if="batchMode && group.chapters.length"
              type="button"
              @click="toggleSelectVolumeChapters(group.chapters)"
            >
              {{ isVolumeAllSelected(group.chapters) ? '取消全选本卷' : '全选本卷' }}
            </button>
            <button type="button" @click="startEditVolume(group.meta)">编辑卷名与卷纲</button>
            <button
              type="button"
              class="danger-ghost"
              :aria-label="'删除分卷' + group.meta.name"
              @click="openDeleteVolume(group)"
            >
              <UiIcon name="trash" />删除分卷
            </button>
          </div>
        </header>

        <form
          v-if="editingVol === group.meta.name"
          class="vol-edit-form"
          @submit.prevent="saveVolume(group.meta.name)"
        >
          <label>
            卷名
            <input v-model.trim="volRename" required />
          </label>
          <label>
            本卷大纲 / 核心弧光
            <textarea v-model="volSummary" rows="3" placeholder="本卷的核心冲突、阶段目标、转折点与结局…"></textarea>
          </label>
          <div class="actions">
            <button class="primary" :disabled="savingVol">保存卷纲</button>
            <button type="button" @click="editingVol = null">取消</button>
          </div>
        </form>
        <p v-else-if="group.meta.summary" class="vol-summary">{{ group.meta.summary }}</p>
        <p v-else class="vol-summary muted">尚未填写本卷大纲，点击右上角补充后将同步提供给策划。</p>

        <div v-if="group.chapters.length" class="ch-card-grid">
          <div
            v-for="ch in group.chapters"
            :key="ch.id"
            class="ch-card is-clickable"
            :class="{ selected: batchMode && selectedIds.has(ch.id) }"
            tabindex="0"
            @click="onChapterCardClick(ch, $event)"
            @keydown.enter.self="batchMode ? toggleSelectChapter(ch.id) : emit('openChapter', ch.id)"
          >
            <div class="ch-card-top">
              <label v-if="batchMode" class="ch-select-label">
                <input
                  type="checkbox"
                  :checked="selectedIds.has(ch.id)"
                  @change="toggleSelectChapter(ch.id)"
                />
                <strong>{{ ch.title }}</strong>
              </label>
              <strong v-else>{{ ch.title }}</strong>
              <span class="state-chip" :data-state="ch.archive">{{ states[ch.archive] }}</span>
            </div>
            <div class="ch-card-meta">
              <span>{{ (ch.wordCount ?? 0).toLocaleString() }} 字</span>
              <span>· {{ ch.sceneCount ?? 0 }} 场</span>
              <span v-if="ch.hasOutline" class="tag-ok">已有小纲</span>
              <span v-else class="tag-muted">缺小纲</span>
              <span v-if="ch.pendingFactCount" class="tag-warn">{{ ch.pendingFactCount }} 待核对</span>
            </div>
            <div class="ch-card-actions">
              <button @click="emit('openChapter', ch.id)">正文</button>
              <button @click="emit('openOutline', ch.id)">小纲</button>
              <select
                v-if="!readonly && volumeGroups.length > 1"
                class="vol-move"
                :aria-label="'移动' + ch.title + '所属卷'"
                :value="ch.volume"
                @change="moveChapter(ch, ($event.target as HTMLSelectElement).value)"
              >
                <option v-for="vg in volumeGroups" :key="vg.meta.name" :value="vg.meta.name">
                  移至：{{ vg.meta.name }}
                </option>
              </select>
              <button
                v-if="!readonly"
                type="button"
                class="ch-del-btn"
                title="删除章节"
                :aria-label="'删除章节' + ch.title"
                @click="deleteChapterTarget = ch"
              >
                <UiIcon name="trash" />
              </button>
            </div>
          </div>
        </div>
        <p v-else class="muted empty-vol-tip">该分卷下暂无章节，可直接点击右上角「删除分卷」清理。</p>
      </article>
    </div>

    <!-- Delete Volume Modal -->
    <ActionDialog
      :open="Boolean(deleteVolTarget)"
      wide
      tone="danger"
      icon="trash"
      eyebrow="分卷结构调整"
      :title="deleteVolTarget ? `删除分卷「${deleteVolTarget.name}」` : ''"
      confirm-text="确认删除分卷"
      busy-text="处理中…"
      :busy="busy"
      :confirm-disabled="Boolean(deleteVolTarget && deleteVolTarget.chapterCount > 0 && deleteVolMode === 'move' && !deleteVolMoveTo)"
      close-label="关闭删除分卷弹窗"
      @cancel="deleteVolTarget = null"
      @confirm="confirmDeleteVolume"
    >
      <template v-if="deleteVolTarget">
        <p v-if="deleteVolTarget.chapterCount === 0">
          该分卷下目前没有章节，删除后将仅移除该分卷与卷纲记录。
        </p>
        <template v-else>
          <p>
            该分卷下共有 <strong>{{ deleteVolTarget.chapterCount }}</strong> 个章节，请选择如何处理这些章节：
          </p>
          <div class="ob-radio-list">
            <label v-if="otherVolumesForDelete.length" class="ob-radio-row">
              <input type="radio" value="move" v-model="deleteVolMode" />
              <div>
                <strong>将章节转移至其他分卷后删除本卷</strong>
                <select v-model="deleteVolMoveTo" :disabled="deleteVolMode !== 'move'" style="margin-top: 6px">
                  <option v-for="vn in otherVolumesForDelete" :key="vn" :value="vn">{{ vn }}</option>
                </select>
              </div>
            </label>
            <label class="ob-radio-row danger-row">
              <input type="radio" value="delete_chapters" v-model="deleteVolMode" />
              <div>
                <strong>连同该卷全部 {{ deleteVolTarget.chapterCount }} 章一并永久删除</strong>
                <small class="muted">将同时删除这些章节的正文、工作稿、小纲、分场与历史版本，不可撤销。</small>
              </div>
            </label>
          </div>
        </template>
      </template>
    </ActionDialog>

    <!-- Delete Single Chapter Modal -->
    <ActionDialog
      :open="Boolean(deleteChapterTarget)"
      tone="danger"
      icon="trash"
      eyebrow="不可撤销操作"
      :title="deleteChapterTarget ? `删除章节「${deleteChapterTarget.title}」` : ''"
      confirm-text="确认删除章节"
      busy-text="删除中…"
      :busy="busy"
      close-label="关闭删除章节弹窗"
      @cancel="deleteChapterTarget = null"
      @confirm="executeDeleteChapter"
    >
      <p>确定删除该章节及其全部工作稿、小纲、分场、正史记录与历史版本吗？</p>
      <div class="xd-dialog-callout is-danger">
        <UiIcon name="alert-triangle" />
        <span>删除后所有正文、历史版本与相关记录将被永久清除，无法撤销。</span>
      </div>
    </ActionDialog>

    <!-- Batch Delete Chapters Modal -->
    <ActionDialog
      :open="confirmBatchDelete"
      tone="danger"
      icon="trash"
      eyebrow="批量不可撤销操作"
      :title="`批量删除 ${selectedCount} 个章节`"
      :confirm-text="`确认删除（${selectedCount} 章）`"
      busy-text="删除中…"
      :busy="busy"
      close-label="关闭批量删除弹窗"
      @cancel="confirmBatchDelete = false"
      @confirm="executeBatchDelete"
    >
      <p>确定永久删除已选中的 <strong>{{ selectedCount }}</strong> 个章节及其全部草稿、小纲与历史版本吗？</p>
      <div class="xd-dialog-callout is-danger">
        <UiIcon name="alert-triangle" />
        <span>批量删除操作无法撤销，请确认已选章节无误后再继续。</span>
      </div>
    </ActionDialog>
  </section>
</template>
<style scoped>
.outline-board {
  display: grid;
  gap: 16px;
}
.board-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}
.board-head h2 {
  margin: 0 0 4px;
  font-size: 18px;
}
.board-head p {
  margin: 0;
  font-size: 13px;
}
.inline-form {
  display: flex;
  align-items: center;
  gap: 6px;
}
.inline-form input {
  width: 180px;
}
.vol-stack {
  display: grid;
  gap: 16px;
}
.vol-card {
  background: var(--sheet, #fff);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 16px 18px;
  display: grid;
  gap: 12px;
}
.vol-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.vol-title-block {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.vol-title-block h3 {
  margin: 0;
  font: 650 17px/1.3 'Songti SC', SimSun, serif;
}
.empty-vol-chip {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--warn-bg);
  color: var(--warn-ink);
  border: 1px solid var(--warn-border);
}
.empty-vol-tip {
  margin: 0;
  font-size: 12.5px;
}
.vol-summary {
  margin: 0;
  padding: 10px 12px;
  background: var(--paper);
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.7;
  white-space: pre-wrap;
}
.vol-edit-form {
  padding: 12px;
  background: var(--paper);
  border-radius: 8px;
}
.ch-card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 240px), 1fr));
  gap: 10px;
}
.ch-card {
  border: 1px solid var(--line);
  border-radius: 9px;
  padding: 12px;
  background: var(--paper);
  display: grid;
  gap: 8px;
}
.ch-card.is-clickable {
  cursor: pointer;
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}
.ch-card.is-clickable:hover {
  border-color: var(--info-border);
  box-shadow: var(--shadow-card-hover);
}
.ch-card.selected {
  border-color: var(--accent);
  background: var(--info-soft-bg);
}
.ch-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ch-select-label {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  cursor: pointer;
}
.ch-select-label input {
  width: auto;
  margin: 0;
}
.ch-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
}
.tag-ok {
  color: var(--ok-ink);
  font-weight: 600;
}
.tag-warn {
  color: var(--warn-ink);
  font-weight: 600;
}
.ch-card-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.ch-card-actions button {
  padding: 3px 9px;
  font-size: 12px;
}
.vol-move {
  width: auto;
  padding: 3px 8px;
  font-size: 12px;
  background: var(--sheet);
}
.ch-del-btn {
  margin-left: auto;
  color: var(--err-ink);
  border-color: var(--err-border);
  background: transparent;
}
.ch-del-btn:hover {
  background: var(--err-bg);
  border-color: var(--err-dot);
}
.danger-ghost {
  color: var(--err-ink);
  border-color: var(--err-border);
}
.danger-ghost:hover {
  background: var(--err-bg);
  border-color: var(--err-dot);
}
.danger-btn {
  background: var(--danger-solid);
  color: #fff;
  border-color: var(--danger-solid);
}
.danger-btn:hover {
  background: var(--danger-solid-hover);
}
.ob-radio-list {
  display: grid;
  gap: 10px;
}
.ob-radio-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 0;
  padding: 11px 13px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--paper);
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease;
}
.ob-radio-row:hover {
  border-color: var(--line-hover);
  background: var(--hover-soft);
}
.ob-radio-row input {
  width: auto;
  margin: 3px 0 0;
  accent-color: var(--accent);
}
.ob-radio-row strong {
  display: block;
  font-size: 13px;
  color: var(--ink);
}
.ob-radio-row small {
  display: block;
  margin-top: 3px;
  font-size: 12px;
}
.ob-radio-row.danger-row {
  border-color: var(--err-border);
  background: var(--err-soft-bg);
}
.ob-radio-row.danger-row input {
  accent-color: var(--err-dot);
}
.ob-radio-row.danger-row strong {
  color: var(--err-ink);
}
@media (max-width: 850px) {
  .vol-edit-form {
    padding: 12px 10px;
    gap: 12px;
  }
  .vol-edit-form label {
    font-size: 14px;
    font-weight: 600;
    gap: 6px;
  }
  .vol-edit-form input,
  .vol-edit-form textarea {
    width: 100%;
    font-size: 16px;
    font-weight: 400;
    padding: 11px 12px;
    border-radius: 8px;
  }
  .vol-edit-form input {
    min-height: 44px;
  }
  .vol-edit-form textarea {
    min-height: 150px;
    line-height: 1.65;
  }
  .vol-edit-form .actions button {
    flex: 1 1 0;
    min-height: 42px;
    justify-content: center;
  }
}
@media (max-width: 700px) {
  .outline-board {
    gap: 12px;
  }
  .board-head {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }
  .board-head > .actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 7px;
    width: 100%;
  }
  .board-head > .actions > button {
    width: 100%;
    height: 34px;
    padding: 0 8px;
    justify-content: center;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
  .inline-form {
    grid-column: 1 / -1;
    width: 100%;
  }
  .inline-form input {
    flex: 1;
    min-width: 0;
    width: auto;
    height: 34px;
  }
  .inline-form button {
    flex: none;
    height: 34px;
    padding: 0 11px;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
  .vol-stack {
    gap: 12px;
  }
  .vol-card {
    padding: 13px 12px;
    gap: 10px;
  }
  .vol-card-head .actions {
    width: 100%;
    display: flex;
    gap: 6px;
  }
  .vol-card-head .actions button {
    flex: 1;
    height: 32px;
    padding: 0 8px;
    justify-content: center;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
  .ch-card {
    padding: 10px 11px;
    gap: 7px;
  }
  .ch-card-actions {
    flex-wrap: nowrap;
    gap: 5px;
    width: 100%;
  }
  .ch-card-actions button {
    flex: none;
    height: 30px;
    padding: 0 9px;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
  .vol-move {
    flex: 1;
    min-width: 0;
    width: auto;
    height: 30px;
    padding: 0 6px;
    font-size: 12px;
  }
  .ch-del-btn {
    flex: none;
    width: 30px;
    height: 30px;
    padding: 0;
    justify-content: center;
    margin-left: 0;
  }
}
</style>
