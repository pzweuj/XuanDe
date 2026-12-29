<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import {
  api,
  factKindNames,
  formatDay,
  type CanonFact,
  type Chapter,
  type CharacterCard,
  type FactKind,
} from './client'
import UiIcon from './UiIcon.vue'
import { confirmAction } from './confirmDialog'

const props = defineProps<{
  bookId: string
  chapters: Chapter[]
  characters: CharacterCard[]
  initialStatus?: 'all' | 'pending' | 'accepted' | 'rejected'
  readonly?: boolean
}>()
const emit = defineEmits<{
  jump: [chapterId: string, quote?: string]
  changed: []
  notice: [msg: string]
}>()

const facts = ref<CanonFact[]>([])
const loading = ref(true)
const viewMode = ref<'all' | 'possessions' | 'threads'>('all')
const filterKind = ref<'all' | FactKind>('all')
const filterStatus = ref<'all' | 'pending' | 'accepted' | 'rejected'>(props.initialStatus ?? 'all')
watch(
  () => props.initialStatus,
  (next) => {
    if (!next) return
    viewMode.value = 'all'
    filterStatus.value = next
  },
)
const filterSubject = ref('all')
const query = ref('')

const editing = ref<{
  id?: string
  chapter: string
  kind: FactKind
  subject: string
  key: string
  value: string
  evidence: string
  topics: string
  audience: 'visible' | 'private'
  action: 'set' | 'end'
  windowDays: number | null
} | null>(null)
const busy = ref(false)
const batchBusy = ref(false)
const error = ref('')

async function load() {
  loading.value = true
  try {
    facts.value = await api<CanonFact[]>(`/books/${props.bookId}/facts`)
  } finally {
    loading.value = false
  }
}
onMounted(load)

const chapterMap = computed(() => new Map(props.chapters.map((c) => [c.id, c])))
const subjects = computed(() => [...new Set(facts.value.map((f) => f.subject))].sort((a, b) => a.localeCompare(b, 'zh-CN')))
const pendingCount = computed(() => facts.value.filter((f) => f.status === 'pending').length)

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  return facts.value.filter((f) => {
    if (filterKind.value !== 'all' && f.kind !== filterKind.value) return false
    if (filterStatus.value !== 'all' && f.status !== filterStatus.value) return false
    if (filterSubject.value !== 'all' && f.subject !== filterSubject.value) return false
    if (!q) return true
    return [f.subject, f.key, f.value, f.evidence, f.chapterTitle ?? '', ...f.topics]
      .join(' ')
      .toLowerCase()
      .includes(q)
  })
})

// Aggregate possessions by key to show current holder & transfer history.
const possessions = computed(() => {
  const groups = new Map<string, CanonFact[]>()
  for (const f of facts.value) {
    if (f.kind !== 'possession' || f.status !== 'accepted') continue
    if (!groups.has(f.key)) groups.set(f.key, [])
    groups.get(f.key)!.push(f)
  }
  return [...groups.entries()].map(([itemKey, history]) => {
    const latest = history.at(-1)!
    return {
      key: itemKey,
      holder: latest.action === 'end' ? '已失去 / 无归属' : latest.subject,
      active: latest.action !== 'end',
      latest,
      history,
    }
  })
})

// Aggregate foreshadowing, reader disclosures, open actions, and private knowledge.
const threads = computed(() => {
  const active = facts.value.filter(
    (f) => f.status === 'accepted' && ['disclosure', 'open_action', 'knowledge'].includes(f.kind),
  )
  return {
    openActions: active.filter((f) => f.kind === 'open_action'),
    disclosures: active.filter((f) => f.kind === 'disclosure'),
    secrets: active.filter((f) => f.kind === 'knowledge'),
  }
})

function openAdd() {
  if (props.readonly) return
  error.value = ''
  editing.value = {
    chapter: props.chapters[0]?.id ?? '',
    kind: 'condition',
    subject: props.characters[0]?.name ?? '',
    key: '',
    value: '',
    evidence: '作者手动登记',
    topics: '',
    audience: 'visible',
    action: 'set',
    windowDays: null,
  }
}

function onFactCardClick(f: CanonFact, e: MouseEvent) {
  const target = e.target as HTMLElement | null
  if (target?.closest('button, a, input, select, textarea, label')) return
  if (window.getSelection?.()?.toString().trim()) return
  openEdit(f)
}

function openEdit(f: CanonFact) {
  if (props.readonly) return
  error.value = ''
  editing.value = {
    id: f.id,
    chapter: f.chapter,
    kind: f.kind,
    subject: f.subject,
    key: f.key,
    value: f.value,
    evidence: f.evidence,
    topics: f.topics.join('，'),
    audience: f.audience,
    action: f.action,
    windowDays: f.windowDays,
  }
}

async function saveFact() {
  if (!editing.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const topics = editing.value.topics
      .split(/[，,\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (editing.value.id) {
      await api(`/books/${props.bookId}/facts/${editing.value.id}`, 'PUT', {
        kind: editing.value.kind,
        subject: editing.value.subject,
        key: editing.value.key,
        value: editing.value.value,
        evidence: editing.value.evidence,
        topics,
        audience: editing.value.audience,
        action: editing.value.action,
        windowDays: editing.value.kind === 'temporary' ? editing.value.windowDays || 3 : null,
      })
      emit('notice', '正史记录已更新')
    } else {
      await api(`/books/${props.bookId}/facts`, 'POST', {
        chapter: editing.value.chapter,
        kind: editing.value.kind,
        subject: editing.value.subject,
        key: editing.value.key,
        value: editing.value.value,
        evidence: editing.value.evidence,
        topics,
        audience: editing.value.audience,
        action: editing.value.action,
        windowDays: editing.value.kind === 'temporary' ? editing.value.windowDays || 3 : null,
      })
      emit('notice', '已手动登记正史记录')
    }
    editing.value = null
    await load()
    emit('changed')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function setStatus(f: CanonFact, status: 'accepted' | 'rejected') {
  await api(`/books/${props.bookId}/facts/${f.id}`, 'PUT', { status })
  await load()
  emit('changed')
  emit('notice', status === 'accepted' ? '已确认纳入正史' : '已从正史排除')
}

async function confirmAllPending() {
  if (batchBusy.value) return
  const ids = facts.value.filter((f) => f.status === 'pending').map((f) => f.id)
  if (!ids.length) return
  batchBusy.value = true
  try {
    const res = await api<{ count: number }>(`/books/${props.bookId}/facts/batch`, 'POST', {
      status: 'accepted',
      ids,
    })
    await load()
    emit('changed')
    emit('notice', `已一键确认 ${res.count} 条待核对正史`)
  } finally {
    batchBusy.value = false
  }
}

async function rejectAllPending() {
  if (batchBusy.value) return
  const ids = facts.value.filter((f) => f.status === 'pending').map((f) => f.id)
  if (!ids.length) return
  batchBusy.value = true
  try {
    const res = await api<{ count: number }>(`/books/${props.bookId}/facts/batch`, 'POST', {
      status: 'rejected',
      ids,
    })
    await load()
    emit('changed')
    emit('notice', `已批量排除 ${res.count} 条待核对记录`)
  } finally {
    batchBusy.value = false
  }
}

async function toggleEnd(f: CanonFact) {
  const next = f.action === 'end' ? 'set' : 'end'
  await api(`/books/${props.bookId}/facts/${f.id}`, 'PUT', { action: next })
  await load()
  emit('changed')
  emit('notice', next === 'end' ? '已标记为状态终结' : '已恢复为生效状态')
}

async function removeManual(f: CanonFact) {
  const ok = await confirmAction({
    tone: 'danger',
    icon: 'trash',
    eyebrow: '正史台账',
    title: '删除手动正史记录',
    subject: `「${f.subject} · ${f.key}」`,
    message: '确认删除这条手动登记的正史事实记录吗？',
    warning: '删除后该记录将不再参与后续审稿与连续性核对。',
    confirmText: '确认删除',
  })
  if (!ok) return
  await api(`/books/${props.bookId}/facts/${f.id}`, 'DELETE')
  await load()
  emit('changed')
  emit('notice', '手动记录已删除')
}
</script>
<template>
  <section class="canon-ledger" aria-label="正史台账">
    <div class="ledger-head">
      <div class="pill-tabs" role="tablist" aria-label="正史视角">
        <button :class="{ active: viewMode === 'all' }" @click="viewMode = 'all'">
          全部正史 <span>{{ facts.length }}</span>
        </button>
        <button :class="{ active: viewMode === 'possessions' }" @click="viewMode = 'possessions'">
          物品流转 <span>{{ possessions.length }}</span>
        </button>
        <button :class="{ active: viewMode === 'threads' }" @click="viewMode = 'threads'">
          伏笔与认知差 <span>{{ threads.openActions.length + threads.disclosures.length + threads.secrets.length }}</span>
        </button>
      </div>
      <div class="actions">
        <button v-if="pendingCount && viewMode === 'all'" class="warn-chip" @click="filterStatus = filterStatus === 'pending' ? 'all' : 'pending'">
          待核对 {{ pendingCount }} 条
        </button>
        <button
          v-if="!readonly && pendingCount && viewMode === 'all'"
          type="button"
          :disabled="batchBusy"
          @click="confirmAllPending"
        >
          <UiIcon name="check" />{{ batchBusy ? '处理中…' : '一键确认全部待核对' }}
        </button>
        <button
          v-if="!readonly && pendingCount && viewMode === 'all' && filterStatus === 'pending'"
          type="button"
          :disabled="batchBusy"
          @click="rejectAllPending"
        >
          全部排除
        </button>
        <button v-if="!readonly" class="primary" :disabled="!chapters.length" @click="openAdd">
          <UiIcon name="plus" />手动登记正史
        </button>
      </div>
    </div>

    <form v-if="editing" class="entry-editor" @submit.prevent="saveFact">
      <h2>{{ editing.id ? '编辑正史记录' : '手动登记正史记录' }}</h2>
      <fieldset :disabled="busy">
        <label v-if="!editing.id">
          归属章节
          <select v-model="editing.chapter" required>
            <option v-for="c in chapters" :key="c.id" :value="c.id">{{ c.volume }} · {{ c.title }}</option>
          </select>
        </label>
        <label>
          记录类型
          <select v-model="editing.kind">
            <option v-for="(label, k) in factKindNames" :key="k" :value="k">{{ label }}</option>
          </select>
        </label>
        <label>
          主体（人物或“读者”）
          <input list="canon-char-list" v-model.trim="editing.subject" required placeholder="例如：林远 / 读者" />
          <datalist id="canon-char-list">
            <option v-for="c in characters" :key="c.id" :value="c.name" />
            <option value="读者" />
          </datalist>
        </label>
        <label>
          状态键名（用于跨章追踪同一状态）
          <input v-model.trim="editing.key" required placeholder="例如：手背伤势 / 船票 / 凶手身份" />
        </label>
        <label class="wide">
          状态描述
          <textarea
            v-model.trim="editing.value"
            rows="2"
            class="compact-textarea"
            required
            placeholder="例如：右手背擦伤，碰水刺痛 / 持有一张泛黄的旧船票"
          ></textarea>
        </label>
        <label>
          可见边界
          <select v-model="editing.audience">
            <option value="visible">公开可见（在场人物可感知）</option>
            <option value="private">角色私有（仅视角人物知晓）</option>
          </select>
        </label>
        <label>
          状态动作
          <select v-model="editing.action">
            <option value="set">生效 / 变更</option>
            <option value="end">终结 / 回收</option>
          </select>
        </label>
        <label v-if="editing.kind === 'temporary'">
          短期有效窗口（天）
          <input type="number" min="1" max="365" v-model.number="editing.windowDays" placeholder="3" />
        </label>
        <label>
          相关动作关键词（逗号分隔）
          <input v-model="editing.topics" placeholder="例如：洗手，拿东西，查账" />
        </label>
        <label class="wide">
          原文依据 / 备注
          <textarea v-model="editing.evidence" rows="2" maxlength="400"></textarea>
        </label>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <div class="actions">
          <button class="primary">保存记录</button>
          <button type="button" @click="editing = null">取消</button>
        </div>
      </fieldset>
    </form>

    <template v-else-if="viewMode === 'all'">
      <div class="filter-bar">
        <input v-model="query" class="search-input" type="search" placeholder="搜索人物、状态、键名或原文依据…" aria-label="搜索正史" />
        <select v-model="filterKind" aria-label="按类型筛选">
          <option value="all">全部类型</option>
          <option v-for="(label, k) in factKindNames" :key="k" :value="k">{{ label }}</option>
        </select>
        <select v-model="filterSubject" aria-label="按主体筛选">
          <option value="all">全部人物/主体</option>
          <option v-for="s in subjects" :key="s" :value="s">{{ s }}</option>
        </select>
        <select v-model="filterStatus" aria-label="按审核状态筛选">
          <option value="all">全部状态</option>
          <option value="pending">待核对</option>
          <option value="accepted">已确认</option>
          <option value="rejected">已排除</option>
        </select>
      </div>

      <p v-if="loading" class="muted">正在读取全书正史…</p>
      <p v-else-if="!facts.length" class="asset-empty">
        定稿并归档章节后，系统会自动提炼带原文证据的人物状态、物品归属、认知变化与未完动作；你也可以随时点击右上角「手动登记正史」。
      </p>
      <p v-else-if="!filtered.length" class="muted">当前筛选条件下没有记录。</p>

      <div v-else class="fact-cards">
        <article
          v-for="f in filtered"
          :key="f.id"
          class="canon-card is-clickable"
          :data-status="f.status"
          tabindex="0"
          @click="onFactCardClick(f, $event)"
          @keydown.enter.self="openEdit(f)"
        >
          <header class="canon-card-head">
            <div class="canon-badges">
              <span class="kind-pill" :data-kind="f.kind">{{ factKindNames[f.kind] }}</span>
              <strong>{{ f.subject }}</strong>
              <span class="key-tag">{{ f.key }}</span>
              <span v-if="f.action === 'end'" class="mini-pill ended">已终结</span>
              <span v-if="f.audience === 'private'" class="mini-pill private">私有认知</span>
              <span v-if="f.manual" class="mini-pill manual">手动</span>
            </div>
            <span class="status-pill" :data-status="f.status">
              {{ f.status === 'pending' ? '待核对' : f.status === 'rejected' ? '已排除' : '已确认' }}
            </span>
          </header>
          <p class="canon-value">{{ f.value }}</p>
          <blockquote v-if="f.evidence" class="canon-quote">
            <span>{{ f.evidence }}</span>
          </blockquote>
          <footer class="canon-card-foot">
            <div class="canon-meta">
              <button class="link" @click="emit('jump', f.chapter, f.evidence)">
                {{ chapterMap.get(f.chapter)?.title ?? f.chapterTitle ?? '查看章节' }}
              </button>
              <span>· {{ formatDay(f.day) }}</span>
              <span v-if="f.topics.length">· 触发词：{{ f.topics.join('、') }}</span>
            </div>
            <div v-if="!readonly" class="actions">
              <button v-if="f.status !== 'accepted'" @click="setStatus(f, 'accepted')">确认</button>
              <button v-if="f.status !== 'rejected'" @click="setStatus(f, 'rejected')">排除</button>
              <button @click="toggleEnd(f)">{{ f.action === 'end' ? '重新生效' : '标记终结' }}</button>
              <button @click="openEdit(f)">编辑</button>
              <button v-if="f.manual" @click="removeManual(f)">删除</button>
            </div>
          </footer>
        </article>
      </div>
    </template>

    <template v-else-if="viewMode === 'possessions'">
      <p v-if="!possessions.length" class="asset-empty">
        尚无已确认的物品归属记录。归档章节中的物品交接或手动登记「物品归属」后，这里会自动追踪每件重要道具的当前持有者与流转轨迹。
      </p>
      <div v-else class="asset-grid">
        <article
          v-for="item in possessions"
          :key="item.key"
          class="entry-card possession-card is-clickable"
          tabindex="0"
          @click="onFactCardClick(item.latest, $event)"
          @keydown.enter.self="openEdit(item.latest)"
        >
          <header>
            <span class="kind-pill" data-kind="possession">道具</span>
            <h3>{{ item.key }}</h3>
            <span class="holder-badge" :class="{ inactive: !item.active }">当前：{{ item.holder }}</span>
          </header>
          <p class="pos-state">{{ item.latest.value }}</p>
          <ol class="transfer-log">
            <li v-for="step in item.history" :key="step.id">
              <button class="link" @click="emit('jump', step.chapter, step.evidence)">
                {{ chapterMap.get(step.chapter)?.title ?? step.chapterTitle }}
              </button>
              <span>{{ formatDay(step.day) }} · {{ step.subject }}（{{ step.action === 'end' ? '失去' : '持有' }}）：{{ step.value }}</span>
            </li>
          </ol>
        </article>
      </div>
    </template>

    <template v-else>
      <div class="threads-columns">
        <section class="thread-col">
          <h3><UiIcon name="clock" />未完动作（{{ threads.openActions.length }}）</h3>
          <p v-if="!threads.openActions.length" class="muted">暂无未完结动作。</p>
          <article
            v-for="f in threads.openActions"
            :key="f.id"
            class="thread-item is-clickable"
            tabindex="0"
            @click="onFactCardClick(f, $event)"
            @keydown.enter.self="openEdit(f)"
          >
            <div class="thread-top">
              <strong>{{ f.subject }} · {{ f.key }}</strong>
              <span v-if="f.action === 'end'" class="mini-pill ended">已收束</span>
            </div>
            <p>{{ f.value }}</p>
            <footer>
              <button class="link" @click="emit('jump', f.chapter, f.evidence)">
                {{ chapterMap.get(f.chapter)?.title ?? f.chapterTitle }}
              </button>
              <button class="link" @click="toggleEnd(f)">{{ f.action === 'end' ? '恢复' : '标为完成' }}</button>
            </footer>
          </article>
        </section>
        <section class="thread-col">
          <h3><UiIcon name="eye" />读者已获知披露（{{ threads.disclosures.length }}）</h3>
          <p v-if="!threads.disclosures.length" class="muted">暂无读者披露记录。</p>
          <article
            v-for="f in threads.disclosures"
            :key="f.id"
            class="thread-item is-clickable"
            tabindex="0"
            @click="onFactCardClick(f, $event)"
            @keydown.enter.self="openEdit(f)"
          >
            <div class="thread-top">
              <strong>{{ f.key }}</strong>
              <small>{{ formatDay(f.day) }}</small>
            </div>
            <p>{{ f.value }}</p>
            <footer>
              <button class="link" @click="emit('jump', f.chapter, f.evidence)">
                {{ chapterMap.get(f.chapter)?.title ?? f.chapterTitle }}
              </button>
            </footer>
          </article>
        </section>
        <section class="thread-col">
          <h3><UiIcon name="spark" />人物私有认知与秘密（{{ threads.secrets.length }}）</h3>
          <p v-if="!threads.secrets.length" class="muted">暂无人物认知差记录。</p>
          <article
            v-for="f in threads.secrets"
            :key="f.id"
            class="thread-item is-clickable"
            tabindex="0"
            @click="onFactCardClick(f, $event)"
            @keydown.enter.self="openEdit(f)"
          >
            <div class="thread-top">
              <strong>{{ f.subject }}</strong>
              <span class="key-tag">{{ f.key }}</span>
            </div>
            <p>{{ f.value }}</p>
            <footer>
              <button class="link" @click="emit('jump', f.chapter, f.evidence)">
                {{ chapterMap.get(f.chapter)?.title ?? f.chapterTitle }}
              </button>
            </footer>
          </article>
        </section>
      </div>
    </template>
  </section>
</template>
<style scoped>
.canon-ledger {
  display: grid;
  gap: 16px;
}
.ledger-head,
.filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}
.filter-bar > * {
  flex: 1 1 150px;
}
.filter-bar .search-input {
  flex: 2 1 240px;
}
.warn-chip {
  background: var(--warn-bg);
  border-color: var(--warn-border);
  color: var(--warn-ink);
  font-weight: 600;
}
.fact-cards {
  display: grid;
  gap: 12px;
}
.canon-card {
  background: var(--sheet);
  border: 1px solid var(--line);
  border-left: 3px solid var(--accent);
  border-radius: 10px;
  padding: 14px 16px;
  display: grid;
  gap: 8px;
}
.canon-card.is-clickable,
.possession-card.is-clickable,
.thread-item.is-clickable {
  cursor: pointer;
  transition: border-color 0.16s ease, box-shadow 0.16s ease, background-color 0.16s ease;
}
.canon-card.is-clickable:hover,
.possession-card.is-clickable:hover {
  border-color: var(--info-border);
  box-shadow: var(--shadow-card-hover);
}
.thread-item.is-clickable:hover {
  background: var(--info-soft-bg);
}
.canon-card[data-status='pending'] {
  border-left-color: var(--warn-dot);
}
.canon-card[data-status='rejected'] {
  border-left-color: var(--muted-weak);
  opacity: 0.72;
}
.canon-card-head,
.canon-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.canon-badges,
.canon-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 13px;
}
.canon-meta {
  font-size: 12px;
  color: var(--muted);
}
.canon-value {
  margin: 0;
  font-size: 15px;
  line-height: 1.65;
}
.canon-quote {
  margin: 0;
  padding: 6px 12px;
  border-left: 2px solid var(--line-hover);
  background: var(--paper);
  color: var(--muted);
  font-size: 13px;
  border-radius: 0 6px 6px 0;
}
.canon-card-foot .actions button {
  padding: 3px 9px;
  font-size: 12px;
}
.kind-pill,
.status-pill,
.mini-pill,
.key-tag,
.holder-badge {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 99px;
  font-weight: 600;
}
.kind-pill {
  background: var(--info-bg);
  color: var(--info-ink);
}
.kind-pill[data-kind='temporary'] {
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.kind-pill[data-kind='possession'] {
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.kind-pill[data-kind='knowledge'] {
  background: var(--purple-bg);
  color: var(--purple-ink);
}
.kind-pill[data-kind='disclosure'] {
  background: var(--err-bg);
  color: var(--err-ink);
}
.kind-pill[data-kind='open_action'] {
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.key-tag {
  background: var(--field);
  color: var(--muted);
  font-weight: 500;
}
.status-pill[data-status='accepted'] {
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.status-pill[data-status='pending'] {
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.status-pill[data-status='rejected'] {
  background: var(--neutral-pill-bg);
  color: var(--muted);
}
.mini-pill.ended {
  background: var(--neutral-pill-bg);
  color: var(--muted);
}
.mini-pill.private {
  background: var(--purple-bg);
  color: var(--purple-ink);
}
.mini-pill.manual {
  background: var(--info-bg);
  color: var(--info-ink);
}
.possession-card {
  padding: 14px 16px;
  display: grid;
  gap: 8px;
}
.possession-card header {
  padding: 0;
  flex-wrap: wrap;
}
.possession-card h3 {
  margin: 0;
  font-size: 16px;
}
.holder-badge {
  margin-left: auto;
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.holder-badge.inactive {
  background: var(--neutral-pill-bg);
  color: var(--muted);
}
.pos-state {
  margin: 0;
  font-size: 13px;
  color: var(--muted);
}
.transfer-log {
  margin: 0;
  padding-left: 18px;
  display: grid;
  gap: 5px;
  font-size: 12px;
  color: var(--muted);
}
.threads-columns {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 270px), 1fr));
  gap: 14px;
}
.thread-col {
  background: var(--sheet, #fff);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 14px;
  display: grid;
  align-content: start;
  gap: 10px;
}
.thread-col h3 {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line);
}
.thread-item {
  padding: 10px;
  border-radius: 8px;
  background: var(--paper);
  display: grid;
  gap: 4px;
}
.thread-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 13px;
}
.thread-item p {
  margin: 0;
  font-size: 13px;
  color: var(--muted);
}
.thread-item footer {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
}
@media (max-width: 700px) {
  .canon-ledger {
    gap: 12px;
  }
  .ledger-head {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .ledger-head .actions {
    width: 100%;
    gap: 6px;
  }
  .ledger-head .actions button {
    flex: 1 1 auto;
    justify-content: center;
    height: 32px;
    padding: 0 10px;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
  .filter-bar {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }
  .filter-bar > * {
    min-width: 0;
    width: 100%;
  }
  .filter-bar .search-input {
    grid-column: 1 / -1;
    height: 36px;
    padding: 0 11px;
    font-size: 13px;
  }
  .filter-bar select {
    height: 34px;
    padding: 0 6px;
    font-size: 12px;
  }
  .canon-card {
    padding: 12px 13px;
    gap: 7px;
  }
  .canon-card-head {
    flex-wrap: nowrap;
    align-items: flex-start;
  }
  .canon-badges {
    flex: 1;
    min-width: 0;
  }
  .status-pill {
    flex: none;
    white-space: nowrap;
  }
  .canon-card-foot .actions {
    gap: 5px;
  }
  .canon-card-foot .actions button {
    height: 28px;
    padding: 0 9px;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
}
</style>
