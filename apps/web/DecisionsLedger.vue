<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  api,
  decisionCategoryNames,
  decisionScopeNames,
  type Chapter,
  type EditorialDecision,
} from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  bookId: string
  chapters: Chapter[]
  readonly?: boolean
}>()

const emit = defineEmits<{
  changed: []
  notice: [msg: string]
}>()

const decisions = ref<EditorialDecision[]>([])
const loading = ref(true)
const errorMsg = ref('')
const statusFilter = ref<'active' | 'superseded' | 'all'>('active')
const categoryFilter = ref<'all' | EditorialDecision['category']>('all')

// New decision form
const newScope = ref<'book' | 'volume' | 'chapter'>('book')
const newScopeId = ref('')
const newCategory = ref<EditorialDecision['category']>('constraint')
const newContent = ref('')
const saving = ref(false)

// Inline edit state
const editingId = ref('')
const editContent = ref('')
const editCategory = ref<EditorialDecision['category']>('constraint')

const volumes = computed(() => {
  const seen = new Set<string>()
  const list: string[] = []
  for (const ch of props.chapters) {
    const v = ch.volume?.trim()
    if (v && !seen.has(v)) {
      seen.add(v)
      list.push(v)
    }
  }
  return list
})

const chapterTitleById = computed(() => new Map(props.chapters.map((c) => [c.id, c.title])))

watch(newScope, (next) => {
  if (next === 'book') newScopeId.value = ''
  else if (next === 'volume') newScopeId.value = volumes.value[0] ?? ''
  else if (next === 'chapter') newScopeId.value = props.chapters[0]?.id ?? ''
})

const activeCount = computed(() => decisions.value.filter((d) => d.status === 'active').length)
const supersededCount = computed(() => decisions.value.filter((d) => d.status === 'superseded').length)

const filteredDecisions = computed(() =>
  decisions.value.filter((d) => {
    if (statusFilter.value !== 'all' && d.status !== statusFilter.value) return false
    if (categoryFilter.value !== 'all' && d.category !== categoryFilter.value) return false
    return true
  }),
)

function scopeDisplay(d: EditorialDecision) {
  const base = decisionScopeNames[d.scope] ?? d.scope
  if (d.scope === 'volume' && d.scopeId) return `${base} · ${d.scopeId}`
  if (d.scope === 'chapter' && d.scopeId) {
    return `${base} · ${chapterTitleById.value.get(d.scopeId) ?? d.scopeId}`
  }
  return base
}

async function load() {
  if (!props.bookId) return
  loading.value = true
  errorMsg.value = ''
  try {
    decisions.value = await api<EditorialDecision[]>(`/books/${props.bookId}/decisions`)
  } catch (e: any) {
    errorMsg.value = e?.message || '读取编辑部决议失败'
  } finally {
    loading.value = false
  }
}

watch(
  () => props.bookId,
  () => void load(),
  { immediate: true },
)

async function addDecision() {
  const content = newContent.value.trim()
  if (!content || saving.value || props.readonly) return
  saving.value = true
  errorMsg.value = ''
  try {
    await api(`/books/${props.bookId}/decisions`, 'POST', {
      scope: newScope.value,
      scopeId: newScope.value === 'book' ? '' : newScopeId.value,
      category: newCategory.value,
      content,
    })
    newContent.value = ''
    await load()
    emit('changed')
    emit('notice', '已记录编辑部决议，后续章节起草与审稿将自动生效')
  } catch (e: any) {
    errorMsg.value = e?.message || '保存决议失败'
  } finally {
    saving.value = false
  }
}

function startEdit(d: EditorialDecision) {
  editingId.value = d.id
  editContent.value = d.content
  editCategory.value = d.category
}

function cancelEdit() {
  editingId.value = ''
  editContent.value = ''
}

async function saveEdit(d: EditorialDecision) {
  const content = editContent.value.trim()
  if (!content || props.readonly) return
  try {
    await api(`/books/${props.bookId}/decisions/${d.id}`, 'PATCH', {
      category: editCategory.value,
      content,
    })
    editingId.value = ''
    await load()
    emit('changed')
    emit('notice', '已更新决议内容')
  } catch (e: any) {
    errorMsg.value = e?.message || '更新决议失败'
  }
}

async function toggleStatus(d: EditorialDecision) {
  if (props.readonly) return
  try {
    const nextStatus = d.status === 'active' ? 'superseded' : 'active'
    await api(`/books/${props.bookId}/decisions/${d.id}`, 'PATCH', { status: nextStatus })
    await load()
    emit('changed')
    emit('notice', nextStatus === 'active' ? '已恢复该决议' : '已作废该决议')
  } catch (e: any) {
    errorMsg.value = e?.message || '更新决议状态失败'
  }
}

async function removeDecision(d: EditorialDecision) {
  if (props.readonly) return
  try {
    await api(`/books/${props.bookId}/decisions/${d.id}`, 'DELETE')
    await load()
    emit('changed')
    emit('notice', '已删除决议')
  } catch (e: any) {
    errorMsg.value = e?.message || '删除决议失败'
  }
}
</script>

<template>
  <section class="dec-hub" aria-label="编辑部决议账本">
    <header class="dec-hub-head">
      <div>
        <h2>编辑部决议账本</h2>
        <p class="muted">
          沉淀全书、单卷或单章的长期文风基调、剧情锁定、创作禁区与人物规范。生效中的决议会自动注入策划分场、双路审稿与 MCP 角色上下文。
        </p>
      </div>
      <div class="dec-hub-stats">
        <span class="dec-stat-pill active">生效中 {{ activeCount }}</span>
        <span v-if="supersededCount" class="dec-stat-pill">已作废 {{ supersededCount }}</span>
      </div>
    </header>

    <form v-if="!readonly" class="dec-composer" @submit.prevent="addDecision">
      <div class="dec-composer-row">
        <label class="dec-field">
          <span>作用域</span>
          <select v-model="newScope" aria-label="决议作用域">
            <option value="book">全书</option>
            <option v-if="volumes.length" value="volume">本卷</option>
            <option v-if="chapters.length" value="chapter">单章</option>
          </select>
        </label>
        <label v-if="newScope === 'volume'" class="dec-field">
          <span>目标卷</span>
          <select v-model="newScopeId" aria-label="目标卷">
            <option v-for="v in volumes" :key="v" :value="v">{{ v }}</option>
          </select>
        </label>
        <label v-else-if="newScope === 'chapter'" class="dec-field">
          <span>目标章节</span>
          <select v-model="newScopeId" aria-label="目标章节">
            <option v-for="c in chapters" :key="c.id" :value="c.id">{{ c.title }}</option>
          </select>
        </label>
        <label class="dec-field">
          <span>类型</span>
          <select v-model="newCategory" aria-label="决议类型">
            <option value="tone">文风基调</option>
            <option value="plot_lock">剧情锁定</option>
            <option value="constraint">创作约束</option>
            <option value="character_rule">人物规范</option>
          </select>
        </label>
      </div>
      <div class="dec-composer-input-row">
        <input
          v-model="newContent"
          type="text"
          maxlength="2000"
          placeholder="输入长期规则，如：主角对话克制冷硬，避免心理独白和反问句…"
          aria-label="新增决议内容"
        />
        <button type="submit" class="primary" :disabled="saving || !newContent.trim()">
          <UiIcon name="plus" />{{ saving ? '保存中…' : '记录决议' }}
        </button>
      </div>
    </form>

    <div class="dec-toolbar">
      <div class="dec-filter-group" role="tablist" aria-label="按状态筛选">
        <button
          type="button"
          :class="{ active: statusFilter === 'active' }"
          @click="statusFilter = 'active'"
        >
          生效中 ({{ activeCount }})
        </button>
        <button
          type="button"
          :class="{ active: statusFilter === 'superseded' }"
          @click="statusFilter = 'superseded'"
        >
          已作废 ({{ supersededCount }})
        </button>
        <button
          type="button"
          :class="{ active: statusFilter === 'all' }"
          @click="statusFilter = 'all'"
        >
          全部 ({{ decisions.length }})
        </button>
      </div>
      <select v-model="categoryFilter" class="dec-cat-select" aria-label="按类型筛选">
        <option value="all">全部类型</option>
        <option value="tone">文风基调</option>
        <option value="plot_lock">剧情锁定</option>
        <option value="constraint">创作约束</option>
        <option value="character_rule">人物规范</option>
      </select>
    </div>

    <div v-if="errorMsg" class="v2-banner v2-banner-err">{{ errorMsg }}</div>
    <p v-if="loading" class="muted">正在加载决议账本…</p>
    <div v-else-if="!filteredDecisions.length" class="dec-empty">
      <p>
        {{
          decisions.length
            ? '当前筛选条件下没有决议记录。'
            : '暂无编辑部决议。在这里直接录入，或在主编抽屉中商定长期规则时由主编自动记入。'
        }}
      </p>
    </div>

    <ul v-else class="dec-list">
      <li
        v-for="d in filteredDecisions"
        :key="d.id"
        class="dec-card"
        :class="{ superseded: d.status === 'superseded' }"
      >
        <div class="dec-card-meta">
          <span class="dec-badge scope">{{ scopeDisplay(d) }}</span>
          <span class="dec-badge cat">{{ decisionCategoryNames[d.category] ?? d.category }}</span>
          <span v-if="d.status === 'superseded'" class="dec-badge status-off">已作废</span>
        </div>

        <form v-if="editingId === d.id" class="dec-edit-form" @submit.prevent="saveEdit(d)">
          <select v-model="editCategory" aria-label="修改决议类型">
            <option value="tone">文风基调</option>
            <option value="plot_lock">剧情锁定</option>
            <option value="constraint">创作约束</option>
            <option value="character_rule">人物规范</option>
          </select>
          <textarea v-model="editContent" rows="2" maxlength="2000" aria-label="修改决议内容" />
          <div class="dec-edit-ops">
            <button type="submit" class="primary v2-mini-btn" :disabled="!editContent.trim()">保存</button>
            <button type="button" class="v2-mini-btn" @click="cancelEdit">取消</button>
          </div>
        </form>
        <p v-else class="dec-card-content">{{ d.content }}</p>

        <div v-if="!readonly && editingId !== d.id" class="dec-card-ops">
          <button type="button" class="v2-mini-btn" @click="startEdit(d)">
            <UiIcon name="edit" />编辑
          </button>
          <button type="button" class="v2-mini-btn" @click="toggleStatus(d)">
            {{ d.status === 'active' ? '作废' : '恢复生效' }}
          </button>
          <button type="button" class="v2-icon-btn" title="删除决议" aria-label="删除决议" @click="removeDecision(d)">
            <UiIcon name="trash" />
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.dec-hub {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: 960px;
}
.dec-hub-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.dec-hub-head h2 {
  margin: 0 0 4px;
  font-size: 18px;
}
.dec-hub-head p {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
}
.dec-hub-stats {
  display: flex;
  gap: 8px;
  align-items: center;
}
.dec-stat-pill {
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  border: 1px solid var(--line-strong);
  background: var(--field);
  color: var(--muted);
}
.dec-stat-pill.active {
  color: var(--accent, var(--primary-bg));
  border-color: color-mix(in srgb, var(--accent, var(--primary-bg)) 35%, var(--line-strong));
  background: color-mix(in srgb, var(--accent, var(--primary-bg)) 10%, var(--sheet));
  font-weight: 600;
}
.dec-composer {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 12px;
  border: 1px solid var(--line-strong);
  background: var(--sheet);
}
.dec-composer-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.dec-field {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--muted);
}
.dec-field select {
  min-width: 112px;
  height: 32px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: 13px;
}
.dec-composer-input-row {
  display: flex;
  gap: 8px;
  align-items: center;
}
.dec-composer-input-row input {
  flex: 1;
  min-width: 0;
  height: 36px;
  padding: 0 11px;
  border-radius: 8px;
  font-size: 14px;
}
.dec-composer-input-row button {
  flex: none;
  height: 36px;
  padding: 0 14px;
  white-space: nowrap;
}
.dec-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.dec-filter-group {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  border: 1px solid var(--line-strong);
  background: var(--field);
}
.dec-filter-group button {
  height: 30px;
  padding: 0 11px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  font-size: 13px;
}
.dec-filter-group button.active {
  background: var(--sheet);
  border-color: var(--line-input);
  color: var(--ink);
  font-weight: 600;
}
.dec-cat-select {
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  font-size: 13px;
}
.dec-empty {
  padding: 28px 18px;
  text-align: center;
  border-radius: 12px;
  border: 1px dashed var(--line-strong);
  color: var(--muted);
  font-size: 13.5px;
}
.dec-empty p {
  margin: 0;
}
.dec-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dec-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 13px 15px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--sheet);
}
.dec-card.superseded {
  opacity: 0.68;
  background: var(--field);
}
.dec-card-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dec-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  border: 1px solid var(--line);
  background: var(--field);
  color: var(--muted);
}
.dec-badge.scope {
  color: var(--ink);
  font-weight: 500;
}
.dec-badge.status-off {
  color: var(--muted);
  text-decoration: line-through;
}
.dec-card-content {
  margin: 0;
  font-size: 14px;
  line-height: 1.65;
  color: var(--ink);
  white-space: pre-wrap;
}
.dec-card.superseded .dec-card-content {
  text-decoration: line-through;
}
.dec-card-ops {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.dec-edit-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dec-edit-form select {
  align-self: flex-start;
  height: 30px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 13px;
}
.dec-edit-form textarea {
  width: 100%;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 14px;
  line-height: 1.5;
}
.dec-edit-ops {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
@media (max-width: 640px) {
  .dec-composer-input-row {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
