<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import {
  api,
  characterRoleNames,
  characterStatusNames,
  clientId,
  factKindNames,
  formatDay,
  type CanonFact,
  type CharacterCard,
  type CharacterRole,
  type CharacterStatus,
} from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{ bookId: string; cards: CharacterCard[]; readonly?: boolean }>()
const emit = defineEmits<{
  saved: [card: CharacterCard]
  deleted: [id: string]
  jump: [chapterId: string, quote?: string]
}>()

const draft = ref<CharacterCard>()
const inspecting = ref<CharacterCard>()
const nameField = ref<HTMLInputElement>()
const saving = ref(false)
const error = ref('')
const query = ref('')
const roleFilter = ref<'all' | CharacterRole>('all')
const aliasInput = ref('')
const tagInput = ref('')
const facts = ref<CanonFact[]>([])

const fields = [
  ['appearance', '外貌特征'],
  ['personality', '性格与说话方式'],
  ['motivation', '目标与动机'],
  ['relationships', '人物关系'],
  ['background', '背景与秘密'],
] as const

onMounted(async () => {
  try {
    facts.value = await api<CanonFact[]>(`/books/${props.bookId}/facts`)
  } catch {
    facts.value = []
  }
})

function factsFor(card: CharacterCard) {
  const names = new Set([card.name, ...(card.aliases ?? [])])
  return facts.value.filter((f) => f.status !== 'rejected' && names.has(f.subject))
}

function activeStateFor(card: CharacterCard) {
  const all = factsFor(card).filter((f) => f.status === 'accepted')
  const latest = new Map<string, CanonFact>()
  for (const f of all) latest.set(f.kind + ':' + f.key, f)
  const active = [...latest.values()].filter((f) => f.action !== 'end')
  return {
    all,
    possessions: active.filter((f) => f.kind === 'possession'),
    conditions: active.filter((f) => ['condition', 'temporary'].includes(f.kind)),
    knowledge: active.filter((f) => f.kind === 'knowledge'),
    events: all.filter((f) => ['event', 'open_action'].includes(f.kind)),
  }
}

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  return props.cards.filter((c) => {
    if (roleFilter.value !== 'all' && (c.role || 'supporting') !== roleFilter.value) return false
    if (!q) return true
    return [
      c.name,
      ...(c.aliases ?? []),
      c.faction ?? '',
      ...(c.tags ?? []),
      c.identity,
      c.appearance,
      c.personality,
      c.motivation,
      c.relationships,
      c.background,
    ]
      .join(' ')
      .toLowerCase()
      .includes(q)
  })
})

function splitList(text: string) {
  return [...new Set(text.split(/[，,\n]/).map((s) => s.trim()).filter(Boolean))]
}

async function edit(card?: CharacterCard) {
  if (props.readonly) return
  inspecting.value = undefined
  draft.value = card
    ? {
        ...card,
        aliases: [...(card.aliases ?? [])],
        tags: [...(card.tags ?? [])],
        role: card.role ?? 'supporting',
        faction: card.faction ?? '',
        status: card.status ?? 'active',
      }
    : {
        id: clientId(),
        version: '',
        name: '',
        aliases: [],
        role: 'supporting',
        faction: '',
        status: 'active',
        tags: [],
        identity: '',
        appearance: '',
        personality: '',
        motivation: '',
        relationships: '',
        background: '',
      }
  aliasInput.value = draft.value.aliases.join('，')
  tagInput.value = draft.value.tags.join('，')
  error.value = ''
  await nextTick()
  nameField.value?.focus()
}

async function save() {
  if (!draft.value || saving.value) return
  saving.value = true
  error.value = ''
  try {
    const payload = {
      ...draft.value,
      aliases: splitList(aliasInput.value),
      tags: splitList(tagInput.value),
    }
    const card = await api<CharacterCard>(
      '/books/' + props.bookId + '/characters/' + payload.id,
      'PUT',
      payload,
    )
    emit('saved', card)
    draft.value = undefined
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}

function onCardClick(card: CharacterCard, e: MouseEvent) {
  const target = e.target as HTMLElement | null
  if (target?.closest('button, a, input, select, textarea, label')) return
  if (window.getSelection?.()?.toString().trim()) return
  inspecting.value = card
}

async function remove(card: CharacterCard) {
  if (props.readonly) return
  if (!window.confirm(`确定删除人物卡「${card.name}」？已归档的正史记录不会被删除。`)) return
  await api(`/books/${props.bookId}/characters/${card.id}`, 'DELETE')
  if (inspecting.value?.id === card.id) inspecting.value = undefined
  emit('deleted', card.id)
}
</script>
<template>
  <section class="character-studio" aria-label="人物卡片">
    <form v-if="draft" class="entry-editor" @submit.prevent="save">
      <h2>{{ draft.version ? '编辑人物卡' : '新增人物卡' }}</h2>
      <fieldset :disabled="saving">
        <label>
          人物姓名
          <input ref="nameField" v-model.trim="draft.name" maxlength="240" required />
        </label>
        <label>
          身份
          <input v-model="draft.identity" maxlength="1000" />
        </label>
        <label>
          角色定位
          <select v-model="draft.role">
            <option v-for="(name, k) in characterRoleNames" :key="k" :value="k">{{ name }}</option>
          </select>
        </label>
        <label>
          当前状态
          <select v-model="draft.status">
            <option v-for="(name, k) in characterStatusNames" :key="k" :value="k">{{ name }}</option>
          </select>
          <small class="field-hint">
            仅在角色退场、死亡、失踪等长期命运转变时调整；伤病、持有物品与私密认知等逐章变化由定稿归档自动追踪，无需每章修改。
          </small>
        </label>
        <label>
          别名 / 称谓（逗号分隔，自动联动正史）
          <input v-model="aliasInput" placeholder="例如：小砚，陈大人，阿砚" />
        </label>
        <label>
          所属阵营 / 势力
          <input v-model="draft.faction" maxlength="240" placeholder="例如：渡口船帮 / 官府" />
        </label>
        <label class="wide">
          标签（逗号分隔）
          <input v-model="tagInput" placeholder="例如：视角人物，关键知情者" />
        </label>
        <label
          v-for="[key, label] in fields"
          :key="key"
          :class="{ wide: key === 'background' }"
        >
          {{ label }}
          <small v-if="key === 'background'" class="field-hint">
            （仅策划与连续性审稿可见，绝不自动泄露给执笔）
          </small>
          <textarea
            v-model="draft[key]"
            rows="3"
            :maxlength="key === 'background' ? 20000 : 12000"
          ></textarea>
        </label>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <div class="actions">
          <button class="primary">保存人物卡</button>
          <button type="button" @click="draft = undefined">取消</button>
        </div>
      </fieldset>
    </form>

    <section v-else-if="inspecting" class="dossier-view" :aria-label="inspecting.name + '的完整档案'">
      <header class="dossier-head">
        <div>
          <div class="dossier-badges">
            <span class="role-badge" :data-role="inspecting.role">{{ characterRoleNames[inspecting.role || 'supporting'] }}</span>
            <span class="status-badge" :data-status="inspecting.status">{{ characterStatusNames[inspecting.status || 'active'] }}</span>
            <span v-if="inspecting.faction" class="faction-badge">{{ inspecting.faction }}</span>
          </div>
          <h2>{{ inspecting.name }}</h2>
          <p v-if="inspecting.aliases?.length" class="muted">别名：{{ inspecting.aliases.join(' / ') }}</p>
          <p v-if="inspecting.identity">{{ inspecting.identity }}</p>
        </div>
        <div class="actions">
          <button v-if="!readonly" @click="edit(inspecting)"><UiIcon name="write" />编辑设定</button>
          <button @click="inspecting = undefined">返回列表</button>
        </div>
      </header>

      <div class="dossier-grid">
        <div class="dossier-static">
          <h3>静态人物设定</h3>
          <dl class="dossier-dl">
            <template v-for="[key, label] in fields" :key="key">
              <dt>{{ label }}</dt>
              <dd>{{ inspecting[key] || '尚未填写' }}</dd>
            </template>
          </dl>
        </div>
        <div class="dossier-canon">
          <h3>动态正史档案（自动从定稿归档汇总）</h3>
          <template v-for="state in [activeStateFor(inspecting)]" :key="inspecting.id">
            <div class="canon-group">
              <h4>当前持有物品（{{ state.possessions.length }}）</h4>
              <p v-if="!state.possessions.length" class="muted">暂无记录</p>
              <ul v-else>
                <li v-for="f in state.possessions" :key="f.id">
                  <strong>{{ f.key }}</strong>：{{ f.value }}
                  <button class="link" @click="emit('jump', f.chapter, f.evidence)">{{ f.chapterTitle }}</button>
                </li>
              </ul>
            </div>
            <div class="canon-group">
              <h4>当前状态与伤病（{{ state.conditions.length }}）</h4>
              <p v-if="!state.conditions.length" class="muted">暂无活跃状态</p>
              <ul v-else>
                <li v-for="f in state.conditions" :key="f.id">
                  <strong>{{ f.key }}</strong>：{{ f.value }}
                  <small>（{{ formatDay(f.day) }}）</small>
                </li>
              </ul>
            </div>
            <div class="canon-group">
              <h4>私有认知与已知情报（{{ state.knowledge.length }}）</h4>
              <p v-if="!state.knowledge.length" class="muted">暂无记录</p>
              <ul v-else>
                <li v-for="f in state.knowledge" :key="f.id">
                  <strong>{{ f.key }}</strong>：{{ f.value }}
                </li>
              </ul>
            </div>
            <div class="canon-group">
              <h4>全书轨迹（{{ state.all.length }} 条正史）</h4>
              <p v-if="!state.all.length" class="muted">该人物尚未在已归档正文中产生状态变更。</p>
              <ul v-else>
                <li v-for="f in state.all" :key="f.id">
                  <span class="mini-kind">{{ factKindNames[f.kind] }}</span>
                  <span>{{ f.value }}</span>
                  <button class="link" @click="emit('jump', f.chapter, f.evidence)">
                    {{ f.chapterTitle }} · {{ formatDay(f.day) }}
                  </button>
                </li>
              </ul>
            </div>
          </template>
        </div>
      </div>
    </section>

    <template v-else>
      <div v-if="cards.length" class="asset-toolbar">
        <div class="pill-tabs" role="tablist" aria-label="人物定位筛选">
          <button :class="{ active: roleFilter === 'all' }" @click="roleFilter = 'all'">
            全部 <span>{{ cards.length }}</span>
          </button>
          <button
            v-for="(label, k) in characterRoleNames"
            :key="k"
            :class="{ active: roleFilter === k }"
            @click="roleFilter = k"
          >
            {{ label }}
          </button>
        </div>
        <div class="asset-toolbar-right">
          <input
            v-model="query"
            class="search-input"
            type="search"
            placeholder="搜索姓名、别名、阵营或设定…"
            aria-label="搜索人物"
          />
          <button
            v-if="!readonly"
            type="button"
            class="primary asset-create-btn"
            aria-label="新增人物卡"
            title="新增人物卡"
            @click="edit()"
          >
            <UiIcon name="plus" />
          </button>
        </div>
      </div>

      <div class="character-list">
        <article
          v-for="card in filtered"
          :key="card.id"
          class="entry-card char-card is-clickable"
          tabindex="0"
          :aria-label="card.name"
          @click="onCardClick(card, $event)"
          @keydown.enter.self="inspecting = card"
        >
          <header>
            <UiIcon name="user" />
            <div class="char-title">
              <h2>{{ card.name }}</h2>
              <span v-if="card.aliases?.length" class="char-aliases">{{ card.aliases.join(' / ') }}</span>
            </div>
            <div class="entry-tools" @click.stop>
              <button title="查看动态档案" :aria-label="'查看' + card.name + '档案'" @click="inspecting = card">
                <UiIcon name="eye" />
              </button>
              <button v-if="!readonly" title="编辑人物卡" :aria-label="'编辑' + card.name" @click="edit(card)">
                <UiIcon name="write" />
              </button>
              <button v-if="!readonly" title="删除人物卡" :aria-label="'删除' + card.name" @click="remove(card)">
                <UiIcon name="trash" />
              </button>
            </div>
          </header>
          <div class="char-badges">
            <span class="role-badge" :data-role="card.role || 'supporting'">{{ characterRoleNames[card.role || 'supporting'] }}</span>
            <span v-if="card.faction" class="faction-badge">{{ card.faction }}</span>
            <span v-if="card.status && card.status !== 'active'" class="status-badge" :data-status="card.status">
              {{ characterStatusNames[card.status] }}
            </span>
            <span
              v-if="card._meta?.autoCreatedChapter || card._meta?.lastAutoUpdatedChapter"
              class="v2-auto-badge"
              title="完章后由系统静默归档自动入库/补全，可随时手工编辑或回滚"
            >
              {{ card._meta?.autoCreatedChapter ? '自动入库' : '自动更新' }}
            </span>
            <span
              v-if="card._meta?.manualFields?.length"
              class="v2-lock-badge"
              :title="'作者手工锁定字段（自动入库绝不覆盖）：' + card._meta.manualFields.join('、')"
            >
              🔒 手工锁定 {{ card._meta.manualFields.length }} 项
            </span>
          </div>
          <p v-if="card.identity">{{ card.identity }}</p>
          <p v-if="card.motivation || card.personality" class="excerpt">
            {{ card.motivation || card.personality }}
          </p>
          <footer class="char-foot">
            <span>{{ factsFor(card).length }} 条正史轨迹</span>
            <button class="link" @click="inspecting = card">动态档案 ›</button>
          </footer>
        </article>
        <button v-if="!readonly" class="entry-add" @click="edit()"><UiIcon name="plus" />新增人物卡</button>
      </div>
    </template>
  </section>
</template>
<style scoped>
.character-studio {
  display: grid;
  gap: 16px;
}
.character-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr));
  gap: 14px;
}
.char-card {
  display: flex;
  flex-direction: column;
  padding-bottom: 12px;
}
.char-card.is-clickable {
  cursor: pointer;
  transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease;
}
.char-card.is-clickable:hover {
  border-color: var(--info-border);
  box-shadow: var(--shadow-card-hover);
}
.char-title {
  min-width: 0;
  display: grid;
}
.char-aliases {
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.char-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin: 2px 18px 8px;
}
.role-badge,
.faction-badge,
.status-badge {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 99px;
  font-weight: 600;
}
.role-badge {
  background: var(--info-bg);
  color: var(--info-ink);
}
.role-badge[data-role='protagonist'] {
  background: var(--primary-bg);
  color: var(--primary-ink);
}
.role-badge[data-role='antagonist'] {
  background: var(--err-bg);
  color: var(--err-ink);
}
.faction-badge {
  background: var(--field);
  color: var(--muted);
  font-weight: 500;
}
.status-badge[data-status='deceased'] {
  background: var(--neutral-pill-bg);
  color: var(--neutral-pill-ink);
}
.status-badge[data-status='active'] {
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.entry-card p {
  margin: 4px 18px 8px;
  overflow-wrap: anywhere;
}
.excerpt {
  color: var(--muted);
  font-size: 13px;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
}
.char-foot {
  margin: auto 18px 0;
  padding-top: 8px;
  border-top: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--muted);
}
.field-hint {
  font-weight: 400;
  font-size: 12px;
  color: var(--muted);
}
.dossier-view {
  background: var(--sheet, #fff);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 20px;
  display: grid;
  gap: 18px;
}
.dossier-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  border-bottom: 1px solid var(--line);
  padding-bottom: 14px;
}
.dossier-head h2 {
  margin: 6px 0 4px;
  font: 650 24px/1.3 'Songti SC', SimSun, serif;
}
.dossier-badges {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.dossier-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
  gap: 20px;
}
.dossier-static h3,
.dossier-canon h3 {
  margin: 0 0 12px;
  font-size: 15px;
  color: var(--accent);
}
.dossier-dl {
  margin: 0;
  display: grid;
  gap: 8px;
}
.dossier-dl dt {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.dossier-dl dd {
  margin: 0 0 6px;
  padding: 8px 10px;
  background: var(--paper);
  border-radius: 7px;
  white-space: pre-wrap;
  font-size: 14px;
}
.canon-group {
  margin-bottom: 12px;
  padding: 10px 12px;
  background: var(--paper);
  border-radius: 8px;
}
.canon-group h4 {
  margin: 0 0 6px;
  font-size: 13px;
}
.canon-group ul {
  margin: 0;
  padding-left: 16px;
  display: grid;
  gap: 5px;
  font-size: 13px;
}
.mini-kind {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--info-bg);
  color: var(--info-ink);
  margin-right: 6px;
}
@media (max-width: 700px) {
  .character-studio {
    gap: 12px;
  }
  .character-list {
    gap: 10px;
  }
  .char-badges {
    margin: 2px 14px 6px;
  }
  .entry-card p {
    margin: 4px 14px 6px;
  }
  .char-foot {
    margin: auto 14px 0;
  }
  .entry-add {
    min-height: 48px;
    flex-direction: row;
    gap: 6px;
    padding: 10px 14px;
    font-size: 13px;
  }
  .dossier-view {
    padding: 14px;
    gap: 14px;
  }
  .dossier-head .actions button {
    height: 32px;
    padding: 0 10px;
    font-size: 12.5px;
    line-height: 1;
    white-space: nowrap;
  }
}
</style>
