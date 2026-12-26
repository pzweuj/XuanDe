<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  api,
  characterRoleNames,
  loreCategoryNames,
  type AssetAuditLog,
  type AssetProposal,
  type Chapter,
  type CharacterRole,
  type LoreCategory,
} from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  bookId: string
  chapters: Chapter[]
  readonly?: boolean
}>()
const emit = defineEmits<{
  changed: []
  jump: [chapterId: string, quote?: string]
  notice: [msg: string]
}>()

const proposals = ref<AssetProposal[]>([])
const auditLogs = ref<AssetAuditLog[]>([])
const revertingId = ref('')
const loading = ref(true)
const statusFilter = ref<'pending' | 'accepted' | 'dismissed' | 'all' | 'audit'>('audit')
const selectedChapter = ref(props.chapters[0]?.id ?? '')
const curating = ref(false)
const curateStage = ref('')
const editingId = ref('')
const editDraft = ref<Record<string, any>>({})
const busyId = ref('')
const selectedIds = ref<string[]>([])
const batchBusy = ref(false)
let source: EventSource | undefined

async function load() {
  loading.value = true
  try {
    const [propsList, logsList] = await Promise.all([
      api<AssetProposal[]>(`/books/${props.bookId}/proposals`),
      api<AssetAuditLog[]>(`/books/${props.bookId}/assets/audit`).catch(() => [] as AssetAuditLog[]),
    ])
    proposals.value = propsList
    auditLogs.value = logsList
    const pendingSet = new Set(proposals.value.filter((p) => p.status === 'pending').map((p) => p.id))
    selectedIds.value = selectedIds.value.filter((id) => pendingSet.has(id))
  } finally {
    loading.value = false
  }
}

const auditFieldLabels: Record<string, string> = {
  name: '姓名',
  aliases: '别名',
  title: '名称',
  status: '状态',
  role: '定位',
  faction: '阵营',
  tags: '标签',
  identity: '身份',
  appearance: '外貌',
  personality: '性格',
  motivation: '动机',
  relationships: '关系',
  background: '背景',
  customFields: '自定义条目',
  summary: '摘要',
  content: '内容',
  relatedCharacters: '关联人物',
  category: '分类',
  visibility: '可见性',
  _meta: '编辑记录',
}

function changedCustomFieldLabels(beforeVal: unknown, afterVal: unknown): string[] {
  const beforeList = Array.isArray(beforeVal) ? beforeVal : []
  const afterList = Array.isArray(afterVal) ? afterVal : []
  const byKey = new Map<string, string>()
  for (const item of beforeList) {
    if (!item || typeof item !== 'object') continue
    const f = item as { label?: unknown; value?: unknown; visibility?: unknown }
    const lbl = String(f.label ?? '').trim()
    if (lbl) byKey.set(lbl.toLowerCase(), `${String(f.value ?? '')}\0${String(f.visibility ?? '')}`)
  }
  const labels: string[] = []
  for (const item of afterList) {
    if (!item || typeof item !== 'object') continue
    const f = item as { label?: unknown; value?: unknown; visibility?: unknown }
    const lbl = String(f.label ?? '').trim()
    if (!lbl) continue
    const sig = `${String(f.value ?? '')}\0${String(f.visibility ?? '')}`
    if (byKey.get(lbl.toLowerCase()) !== sig) labels.push(lbl)
  }
  return labels
}

function auditChangedSummary(log: AssetAuditLog): string {
  if (log.action !== 'update' || !log.before || !log.after) return ''
  const changed = Object.keys(log.after)
    .filter((k) => k !== '_meta' && JSON.stringify(log.before?.[k]) !== JSON.stringify(log.after?.[k]))
    .map((k) => {
      if (k === 'customFields') {
        const labels = changedCustomFieldLabels(log.before?.[k], log.after?.[k])
        return labels.length ? `自定义条目（${labels.join('、')}）` : auditFieldLabels[k]
      }
      return auditFieldLabels[k] ?? k
    })
  return changed.length ? '已更新字段：' + changed.join('、') : ''
}

function revertLabel(log: AssetAuditLog) {
  const result = log.revertResult
  if (!result) return '已撤销'
  const fieldNames = (keys: string[]) => keys.map((k) => auditFieldLabels[k] ?? k).join('、')
  return [result.outcome === 'partial' ? '部分撤销' : result.outcome === 'preserved' ? '已保留' : '全部撤销',
    result.restored.length ? '已撤销：' + fieldNames(result.restored) : '',
    result.preserved.length ? '已保留：' + fieldNames(result.preserved) : ''].filter(Boolean).join(' · ')
}
async function revertLog(log: AssetAuditLog) {
  if (revertingId.value || log.reverted) return
  revertingId.value = log.id
  try {
    const updated = await api<AssetAuditLog>(`/books/${props.bookId}/assets/audit/${log.id}/revert`, 'POST', {})
    await load()
    emit('changed')
    emit('notice', revertLabel(updated))
  } catch (error) {
    emit('notice', error instanceof Error ? error.message : '撤销失败，请重试')
  } finally {
    revertingId.value = ''
  }
}
onMounted(load)
onBeforeUnmount(() => source?.close())

const counts = computed(() => ({
  pending: proposals.value.filter((p) => p.status === 'pending').length,
  accepted: proposals.value.filter((p) => p.status === 'accepted').length,
  dismissed: proposals.value.filter((p) => p.status === 'dismissed').length,
  all: proposals.value.length,
}))

const filtered = computed(() =>
  statusFilter.value === 'all'
    ? proposals.value
    : proposals.value.filter((p) => p.status === statusFilter.value),
)
const pendingFiltered = computed(() => filtered.value.filter((p) => p.status === 'pending'))
const selectedSet = computed(() => new Set(selectedIds.value))
const allPendingSelected = computed(
  () =>
    pendingFiltered.value.length > 0 &&
    pendingFiltered.value.every((p) => selectedSet.value.has(p.id)),
)

function toggleSelect(id: string) {
  const set = new Set(selectedIds.value)
  if (set.has(id)) set.delete(id)
  else set.add(id)
  selectedIds.value = [...set]
}

function toggleAllPending() {
  if (allPendingSelected.value) {
    const rm = new Set(pendingFiltered.value.map((p) => p.id))
    selectedIds.value = selectedIds.value.filter((id) => !rm.has(id))
  } else {
    const set = new Set(selectedIds.value)
    for (const p of pendingFiltered.value) set.add(p.id)
    selectedIds.value = [...set]
  }
}

async function runBatch(action: 'accept' | 'dismiss', ids: string[]) {
  if (!ids.length || batchBusy.value) return
  batchBusy.value = true
  try {
    const res = await api<{ count: number }>(`/books/${props.bookId}/proposals/batch`, 'POST', {
      action,
      ids,
    })
    editingId.value = ''
    selectedIds.value = []
    await load()
    emit('changed')
    emit(
      'notice',
      action === 'accept'
        ? `已批量采纳 ${res.count} 条文学资产并入库`
        : `已批量忽略 ${res.count} 条资产提案`,
    )
  } finally {
    batchBusy.value = false
  }
}

function titleOf(p: AssetProposal) {
  return p.kind === 'character'
    ? String(p.data.name ?? '未命名人物')
    : String(p.data.title ?? '未命名词条')
}

function onProposalCardClick(p: AssetProposal, e: MouseEvent) {
  if (p.status !== 'pending' || editingId.value === p.id) return
  const target = e.target as HTMLElement | null
  if (target?.closest('button, a, input, select, textarea, label')) return
  if (window.getSelection?.()?.toString().trim()) return
  startEdit(p)
}

function startEdit(p: AssetProposal) {
  editingId.value = p.id
  const copy = JSON.parse(JSON.stringify(p.data))
  if (p.kind === 'lore') {
    if (!copy.category || !(copy.category in loreCategoryNames)) copy.category = 'other'
    if (copy.visibility !== 'public' && copy.visibility !== 'secret') copy.visibility = 'public'
  }
  editDraft.value = copy
}

async function accept(p: AssetProposal) {
  busyId.value = p.id
  try {
    const body = editingId.value === p.id ? { data: editDraft.value } : {}
    await api(`/books/${props.bookId}/proposals/${p.id}/accept`, 'POST', body)
    if (editingId.value === p.id) editingId.value = ''
    await load()
    emit('changed')
    emit('notice', `已采纳「${titleOf(p)}」并写入${p.kind === 'character' ? '人物档案' : '词条百科'}`)
  } finally {
    busyId.value = ''
  }
}

async function dismiss(p: AssetProposal) {
  busyId.value = p.id
  try {
    await api(`/books/${props.bookId}/proposals/${p.id}/dismiss`, 'POST')
    if (editingId.value === p.id) editingId.value = ''
    await load()
    emit('changed')
    emit('notice', `已忽略提案「${titleOf(p)}」`)
  } finally {
    busyId.value = ''
  }
}

async function remove(p: AssetProposal) {
  busyId.value = p.id
  try {
    await api(`/books/${props.bookId}/proposals/${p.id}`, 'DELETE')
    await load()
    emit('changed')
  } finally {
    busyId.value = ''
  }
}

async function runCurate() {
  if (!selectedChapter.value || curating.value) return
  curating.value = true
  curateStage.value = '启动 Pi 资产提炼…'
  try {
    const { id } = await api<{ id: string }>(
      `/books/${props.bookId}/chapters/${selectedChapter.value}/jobs`,
      'POST',
      { kind: 'curate' },
    )
    source?.close()
    source = new EventSource(`/api/books/${props.bookId}/jobs/${id}/events`)
    source.onmessage = async (event) => {
      let value: any
      try {
        value = JSON.parse(event.data)
      } catch {
        return
      }
      if (value.stage) curateStage.value = value.stage
      if (!['queued', 'running'].includes(value.status)) {
        source?.close()
        source = undefined
        curating.value = false
        curateStage.value = ''
        if (value.status === 'done') {
          const job = await api(`/books/${props.bookId}/jobs/${id}`)
          const n = job.result?.createdProposals ?? 0
          await load()
          emit('changed')
          statusFilter.value = 'pending'
          emit('notice', n ? `已从章节提炼 ${n} 条文学资产提案` : '本章未发现需要新建档的人物或词条')
        } else {
          emit('notice', value.error || '提炼失败')
        }
      }
    }
    source.onerror = async () => {
      source?.close()
      source = undefined
      try {
        const job = await api(`/books/${props.bookId}/jobs/${id}`)
        if (job.status === 'done') {
          await load()
          emit('changed')
          emit('notice', '资产提炼已完成')
        } else if (['failed', 'cancelled'].includes(job.status)) {
          emit('notice', job.error || '提炼已终止')
        } else {
          emit('notice', '提炼连接中断，请稍后刷新查看结果')
        }
      } catch {
        emit('notice', '提炼连接中断，请稍后刷新重试')
      } finally {
        curating.value = false
        curateStage.value = ''
      }
    }
  } catch (e) {
    curating.value = false
    curateStage.value = ''
    emit('notice', e instanceof Error ? e.message : String(e))
  }
}
</script>
<template>
  <section class="proposal-inbox" aria-label="自动入库审计">
    <header class="inbox-head">
      <div class="pill-tabs" role="tablist" aria-label="提案状态筛选">
        <button :class="{ active: statusFilter === 'audit' }" @click="statusFilter = 'audit'">
          自动入库审计 <span>{{ auditLogs.length }}</span>
        </button>
        <button :class="{ active: statusFilter === 'pending' }" @click="statusFilter = 'pending'">
          待审核 <span>{{ counts.pending }}</span>
        </button>
        <button :class="{ active: statusFilter === 'accepted' }" @click="statusFilter = 'accepted'">
          已采纳 <span>{{ counts.accepted }}</span>
        </button>
        <button :class="{ active: statusFilter === 'dismissed' }" @click="statusFilter = 'dismissed'">
          已忽略 <span>{{ counts.dismissed }}</span>
        </button>
        <button :class="{ active: statusFilter === 'all' }" @click="statusFilter = 'all'">
          全部 <span>{{ counts.all }}</span>
        </button>
      </div>

      <div v-if="chapters.length && !readonly" class="curate-bar">
        <select v-model="selectedChapter" aria-label="选择要提炼资产的章节" :disabled="curating">
          <option v-for="c in chapters" :key="c.id" :value="c.id">
            {{ c.volume }} · {{ c.title }}
          </option>
        </select>
        <button class="primary" :disabled="curating" @click="runCurate">
          <UiIcon name="spark" />{{ curating ? curateStage || '提炼中…' : '从章节提炼草案' }}
        </button>
      </div>
    </header>

    <p v-if="loading" class="muted">正在读取文学资产提案与审计记录…</p>
    <div v-else-if="statusFilter === 'audit'" class="v2-audit-list">
      <p v-if="!auditLogs.length" class="asset-empty">
        暂无自动入库记录。V2.0 完章确认后，系统会在后台静默自动入库新人物、词条与正史并在此留痕，支持随时一键回滚。
      </p>
      <article v-for="log in auditLogs" :key="log.id" class="v2-audit-card" :class="{ reverted: log.reverted }">
        <div class="v2-audit-top">
          <span class="v2-auto-badge">
            {{ log.assetKind === 'character' ? '人物卡' : log.assetKind === 'lore' ? '词条百科' : '正史记录' }} ·
            {{ log.action === 'merge' ? '主编合并' : log.action === 'create' ? '自动新建' : '自动更新' }}
          </span>
          <strong>
            {{
              log.after?.name ||
              log.after?.title ||
              (log.after?.subject ? `${log.after.subject} · ${log.after.key}` : log.assetId.slice(0, 8))
            }}
          </strong>
          <span class="v2-muted">
            {{ log.chapterTitle || (log.revision === 'chief_merge' ? '主编资产合并' : '章节归档') }}
          </span>
          <button
            v-if="!log.reverted && !readonly"
            type="button"
            class="v2-mini-btn"
            :disabled="revertingId === log.id"
            @click="revertLog(log)"
          >
            <UiIcon name="reset" />{{ revertingId === log.id ? '撤销中…' : '一键撤销' }}
          </button>
          <span v-else-if="log.reverted" class="v2-muted">{{ revertLabel(log) }}</span>
        </div>
        <div v-if="log.action === 'merge' && Array.isArray(log.after?.mergedFrom) && log.after.mergedFrom.length" class="v2-audit-desc">
          已合并并移除：{{ log.after.mergedFrom.join('、') }}
          <template v-if="log.after?.mergeReason"> · {{ log.after.mergeReason }}</template>
        </div>
        <div v-if="auditChangedSummary(log)" class="v2-audit-desc">
          {{ auditChangedSummary(log) }}
        </div>
        <div v-if="log.after?.value || log.after?.summary || log.after?.identity" class="v2-audit-desc">
          {{ log.after?.value || log.after?.summary || log.after?.identity }}
        </div>
      </article>
    </div>
    <p v-else-if="!filtered.length" class="asset-empty">
      {{
        statusFilter === 'pending'
          ? '目前没有待审核的资产提案。与策划讨论新设定、章节定稿归档，或点击右上角「从章节提炼草案」，Pi Agent 会自动将新出现的重要人物、地点、势力、道具与规则汇总到这里等待你一键采纳入库。'
          : '该状态下暂无提案记录。'
      }}
    </p>

    <template v-else>
      <div v-if="pendingFiltered.length > 0 && !readonly" class="proposal-batch-bar">
        <label class="prop-check-all">
          <input
            type="checkbox"
            :checked="allPendingSelected"
            @change="toggleAllPending"
          />
          <span>全选当前待审（{{ pendingFiltered.length }}）</span>
        </label>
        <div class="actions">
          <button
            v-if="selectedIds.length > 0"
            type="button"
            class="primary"
            :disabled="batchBusy"
            @click="runBatch('accept', selectedIds)"
          >
            <UiIcon name="check" />批量入库（{{ selectedIds.length }}）
          </button>
          <button
            v-if="selectedIds.length > 0"
            type="button"
            :disabled="batchBusy"
            @click="runBatch('dismiss', selectedIds)"
          >
            批量忽略（{{ selectedIds.length }}）
          </button>
          <button
            type="button"
            :class="selectedIds.length ? '' : 'primary'"
            :disabled="batchBusy"
            @click="runBatch('accept', pendingFiltered.map((p) => p.id))"
          >
            <UiIcon name="check" />{{ batchBusy ? '入库中…' : `全部一键入库（${pendingFiltered.length}）` }}
          </button>
        </div>
      </div>

      <div class="proposal-list">
      <article
        v-for="p in filtered"
        :key="p.id"
        class="proposal-card"
        :class="{
          selected: p.status === 'pending' && selectedSet.has(p.id),
          'is-clickable': p.status === 'pending' && editingId !== p.id,
        }"
        :data-status="p.status"
        :aria-label="titleOf(p)"
        @click="onProposalCardClick(p, $event)"
      >
        <header class="prop-top">
          <div class="prop-badges">
            <input
              v-if="p.status === 'pending' && !readonly"
              type="checkbox"
              class="prop-item-check"
              :aria-label="'勾选提案 ' + titleOf(p)"
              :checked="selectedSet.has(p.id)"
              @change="toggleSelect(p.id)"
            />
            <span class="prop-kind" :data-kind="p.kind">
              {{ p.mode === 'update' ? '补充更新' : '新建' }}{{ p.kind === 'character' ? '人物' : '词条' }}
            </span>
            <span v-if="p.kind === 'character' && p.data.role" class="sub-badge">
              {{ characterRoleNames[p.data.role as CharacterRole] ?? p.data.role }}
            </span>
            <span v-if="p.kind === 'lore' && p.data.category" class="sub-badge">
              {{ loreCategoryNames[p.data.category as LoreCategory] ?? p.data.category }}
            </span>
            <span v-if="p.kind === 'lore' && p.data.visibility === 'secret'" class="sub-badge secret">
              隐藏真相
            </span>
          </div>
          <span class="state-chip" :data-state="p.status === 'accepted' ? 'ready' : p.status">
            {{ p.status === 'pending' ? '待审核' : p.status === 'accepted' ? '已入库' : '已忽略' }}
          </span>
        </header>

        <h3>{{ titleOf(p) }}</h3>
        <p class="prop-reason">{{ p.reason }}</p>
        <blockquote v-if="p.evidence" class="prop-evidence">{{ p.evidence }}</blockquote>

        <div v-if="editingId === p.id" class="prop-edit">
          <template v-if="p.kind === 'character'">
            <label>人物姓名<input v-model.trim="editDraft.name" /></label>
            <label>身份<input v-model="editDraft.identity" /></label>
            <label>所属阵营<input v-model="editDraft.faction" /></label>
            <label>外貌特征<textarea v-model="editDraft.appearance" rows="2"></textarea></label>
            <label>性格与说话方式<textarea v-model="editDraft.personality" rows="2"></textarea></label>
            <label>目标与动机<textarea v-model="editDraft.motivation" rows="2"></textarea></label>
          </template>
          <template v-else>
            <label>词条名称<input v-model.trim="editDraft.title" /></label>
            <label>
              词条分类
              <select v-model="editDraft.category">
                <option v-for="(label, k) in loreCategoryNames" :key="k" :value="k">{{ label }}</option>
              </select>
            </label>
            <label>
              信息边界
              <select v-model="editDraft.visibility">
                <option value="public">公开常识</option>
                <option value="secret">隐藏真相</option>
              </select>
            </label>
            <label>一句话摘要<input v-model="editDraft.summary" /></label>
            <label>详细设定<textarea v-model="editDraft.content" rows="3"></textarea></label>
          </template>
        </div>

        <dl v-else class="prop-fields">
          <template v-if="p.kind === 'character'">
            <template v-if="p.data.identity"><dt>身份</dt><dd>{{ p.data.identity }}</dd></template>
            <template v-if="p.data.faction"><dt>阵营</dt><dd>{{ p.data.faction }}</dd></template>
            <template v-if="p.data.aliases?.length"><dt>别名</dt><dd>{{ p.data.aliases.join(' / ') }}</dd></template>
            <template v-if="p.data.appearance"><dt>外貌</dt><dd>{{ p.data.appearance }}</dd></template>
            <template v-if="p.data.personality"><dt>性格语态</dt><dd>{{ p.data.personality }}</dd></template>
            <template v-if="p.data.motivation"><dt>目标动机</dt><dd>{{ p.data.motivation }}</dd></template>
            <template v-if="p.data.relationships"><dt>人物关系</dt><dd>{{ p.data.relationships }}</dd></template>
            <template v-if="p.data.background"><dt>背景秘密</dt><dd>{{ p.data.background }}</dd></template>
          </template>
          <template v-else>
            <template v-if="p.data.summary"><dt>摘要</dt><dd>{{ p.data.summary }}</dd></template>
            <template v-if="p.data.content"><dt>详情</dt><dd>{{ p.data.content }}</dd></template>
            <template v-if="p.data.aliases?.length"><dt>别名/触发词</dt><dd>{{ p.data.aliases.join(' / ') }}</dd></template>
            <template v-if="p.data.relatedCharacters?.length"><dt>关联人物</dt><dd>{{ p.data.relatedCharacters.join('、') }}</dd></template>
          </template>
        </dl>

        <footer class="prop-foot">
          <button class="link" @click="emit('jump', p.chapter, p.evidence)">
            来源：{{ p.chapterTitle || '查看章节' }}
          </button>
          <div v-if="!readonly" class="actions">
            <template v-if="p.status === 'pending'">
              <button v-if="editingId !== p.id" @click="startEdit(p)">微调字段</button>
              <button v-else @click="editingId = ''">取消微调</button>
              <button class="primary" :disabled="busyId === p.id" @click="accept(p)">
                <UiIcon name="check" />采纳入库
              </button>
              <button :disabled="busyId === p.id" @click="dismiss(p)">忽略</button>
            </template>
            <button v-else :disabled="busyId === p.id" @click="remove(p)">删除记录</button>
          </div>
        </footer>
      </article>
      </div>
    </template>
  </section>
</template>
<style scoped>
.proposal-inbox {
  display: grid;
  gap: 16px;
}
.inbox-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}
.curate-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.curate-bar select {
  width: auto;
  min-width: 180px;
  background: var(--sheet);
}
.proposal-list {
  display: grid;
  gap: 12px;
}
.proposal-batch-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid var(--warn-border);
  background: var(--warn-soft-bg);
  font-size: 13px;
}
.prop-check-all {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  cursor: pointer;
  user-select: none;
  font-weight: 500;
}
.prop-check-all input,
.prop-item-check {
  width: 15px;
  height: 15px;
  margin: 0;
  padding: 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.proposal-card.selected {
  border-color: var(--accent);
  background: var(--selected-soft-bg);
}
.proposal-card {
  background: var(--sheet);
  border: 1px solid var(--line);
  border-left: 3px solid var(--warn-dot);
  border-radius: 11px;
  padding: 16px 18px;
  display: grid;
  gap: 8px;
}
.proposal-card.is-clickable {
  cursor: pointer;
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}
.proposal-card.is-clickable:hover {
  border-color: var(--info-border);
  box-shadow: var(--shadow-card-hover);
}
.proposal-card[data-status='accepted'] {
  border-left-color: var(--ok-dot);
}
.proposal-card[data-status='dismissed'] {
  border-left-color: var(--muted-weak);
  opacity: 0.72;
}
.prop-top,
.prop-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.prop-badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.prop-kind {
  font-size: 11px;
  padding: 2px 9px;
  border-radius: 99px;
  font-weight: 600;
  background: var(--purple-bg);
  color: var(--purple-ink);
}
.prop-kind[data-kind='lore'] {
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.sub-badge {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 99px;
  background: var(--field);
  color: var(--muted);
}
.sub-badge.secret {
  background: var(--err-bg);
  color: var(--err-ink);
}
.proposal-card h3 {
  margin: 0;
  font: 650 18px/1.3 'Songti SC', SimSun, serif;
}
.prop-reason {
  margin: 0;
  font-size: 13px;
  color: var(--ink);
}
.prop-evidence {
  margin: 0;
  padding: 6px 12px;
  border-left: 2px solid var(--line-hover);
  background: var(--paper);
  color: var(--muted);
  font-size: 13px;
  border-radius: 0 6px 6px 0;
}
.prop-fields {
  margin: 2px 0 0;
  padding: 10px 12px;
  background: var(--paper);
  border-radius: 8px;
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 5px 12px;
  font-size: 13px;
}
.prop-fields dt {
  color: var(--muted);
  font-weight: 600;
}
.prop-fields dd {
  margin: 0;
  white-space: pre-wrap;
}
.prop-edit {
  padding: 12px;
  background: var(--paper);
  border-radius: 8px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}
.prop-edit label {
  margin: 0;
}
.prop-foot {
  padding-top: 6px;
  border-top: 1px solid var(--line);
  font-size: 12px;
}
@media (max-width: 850px) {
  .prop-edit {
    grid-template-columns: minmax(0, 1fr);
    padding: 12px 10px;
    gap: 12px;
  }
  .prop-edit label {
    font-size: 14px;
    font-weight: 600;
    gap: 6px;
  }
  .prop-edit input,
  .prop-edit select,
  .prop-edit textarea {
    width: 100%;
    font-size: 16px;
    font-weight: 400;
    padding: 10px 12px;
    border-radius: 8px;
  }
  .prop-edit input,
  .prop-edit select {
    min-height: 44px;
  }
  .prop-edit textarea {
    min-height: 112px;
    line-height: 1.65;
  }
}
@media (max-width: 700px) {
  .proposal-inbox {
    gap: 12px;
  }
  .inbox-head {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .curate-bar {
    width: 100%;
    flex-wrap: nowrap;
    gap: 7px;
  }
  .curate-bar select {
    flex: 1;
    min-width: 0;
    width: auto;
    height: 36px;
    padding: 0 8px;
    font-size: 12.5px;
  }
  .curate-bar button {
    flex: none;
    height: 36px;
    padding: 0 11px;
    font-size: 12.5px;
    line-height: 1;
    white-space: nowrap;
  }
  .proposal-batch-bar {
    padding: 10px 12px;
    gap: 8px;
  }
  .proposal-batch-bar .actions {
    width: 100%;
    gap: 6px;
  }
  .proposal-batch-bar .actions button {
    flex: 1;
    height: 32px;
    padding: 0 8px;
    justify-content: center;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
  .proposal-card {
    padding: 13px 14px;
  }
  .prop-top {
    flex-wrap: nowrap;
    align-items: flex-start;
  }
  .prop-badges {
    flex: 1;
    min-width: 0;
  }
  .prop-top .state-chip {
    flex: none;
    white-space: nowrap;
  }
  .prop-foot .actions {
    width: 100%;
    gap: 6px;
  }
  .prop-foot .actions button {
    flex: 1;
    height: 30px;
    padding: 0 8px;
    justify-content: center;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
}
</style>
