<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import {
  api,
  clientId,
  loreCategoryNames,
  type CharacterCard,
  type LoreCategory,
  type LoreEntry,
} from './client'
import UiIcon from './UiIcon.vue'
import { confirmAction } from './confirmDialog'

const props = defineProps<{
  bookId: string
  entries: LoreEntry[]
  characters: CharacterCard[]
  readonly?: boolean
}>()
const emit = defineEmits<{
  saved: [entry: LoreEntry]
  deleted: [id: string]
  requestDedupe: []
}>()

const query = ref('')
const activeCategory = ref<'all' | LoreCategory>('all')
const draft = ref<LoreEntry>()
const titleField = ref<HTMLInputElement>()
const saving = ref(false)
const error = ref('')
const aliasInput = ref('')
const tagInput = ref('')

const categories = Object.entries(loreCategoryNames) as [LoreCategory, string][]

const counts = computed(() => {
  const map: Record<string, number> = { all: props.entries.length }
  for (const [k] of categories) map[k] = 0
  for (const e of props.entries) map[e.category] = (map[e.category] ?? 0) + 1
  return map
})

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  return props.entries.filter((e) => {
    if (activeCategory.value !== 'all' && e.category !== activeCategory.value) return false
    if (!q) return true
    return [e.title, ...e.aliases, ...e.tags, e.summary, e.content, ...e.relatedCharacters]
      .join(' ')
      .toLowerCase()
      .includes(q)
  })
})

async function edit(entry?: LoreEntry) {
  draft.value = entry
    ? {
        ...entry,
        aliases: [...entry.aliases],
        tags: [...entry.tags],
        relatedCharacters: [...entry.relatedCharacters],
      }
    : {
        id: clientId(),
        version: '',
        title: '',
        category: activeCategory.value === 'all' ? 'location' : activeCategory.value,
        aliases: [],
        tags: [],
        summary: '',
        content: '',
        relatedCharacters: [],
        visibility: 'public',
      }
  aliasInput.value = draft.value.aliases.join('，')
  tagInput.value = draft.value.tags.join('，')
  error.value = ''
  await nextTick()
  titleField.value?.focus()
}

function splitList(text: string) {
  return [...new Set(text.split(/[，,\n]/).map((s) => s.trim()).filter(Boolean))]
}

function toggleChar(name: string) {
  if (!draft.value) return
  const list = draft.value.relatedCharacters
  const idx = list.indexOf(name)
  if (idx >= 0) list.splice(idx, 1)
  else list.push(name)
}

async function save() {
  if (props.readonly || !draft.value || saving.value) return
  saving.value = true
  error.value = ''
  try {
    const payload = {
      ...draft.value,
      aliases: splitList(aliasInput.value),
      tags: splitList(tagInput.value),
    }
    const saved = await api<LoreEntry>(`/books/${props.bookId}/lore/${payload.id}`, 'PUT', payload)
    emit('saved', saved)
    draft.value = undefined
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}

function onCardClick(entry: LoreEntry, e: MouseEvent) {
  const target = e.target as HTMLElement | null
  if (target?.closest('button, a, input, select, textarea, label')) return
  if (window.getSelection?.()?.toString().trim()) return
  void edit(entry)
}

async function remove(entry: LoreEntry) {
  if (props.readonly) return
  const ok = await confirmAction({
    tone: 'danger',
    icon: 'trash',
    eyebrow: '不可撤销操作',
    title: '删除词条',
    subject: `「${entry.title}」`,
    message: '确认从词条百科中移除此词条吗？',
    warning: '词条内容将被永久移除，此操作不可撤销。',
    confirmText: '确认删除',
  })
  if (!ok) return
  await api(`/books/${props.bookId}/lore/${entry.id}`, 'DELETE')
  emit('deleted', entry.id)
}
</script>
<template>
  <section class="lore-vault" aria-label="词条百科">
    <form v-if="draft" class="entry-editor" @submit.prevent="save">
      <h2>{{ readonly ? '查看词条（只读）' : draft.version ? '编辑词条' : '新增词条' }}</h2>
      <fieldset :disabled="saving || readonly">
        <label>
          词条名称
          <input ref="titleField" v-model.trim="draft.title" maxlength="240" required placeholder="例如：黑水渡 / 青鸟社 / 潮历规则" />
        </label>
        <label>
          词条分类
          <select v-model="draft.category">
            <option v-for="[k, name] in categories" :key="k" :value="k">{{ name }}</option>
          </select>
        </label>
        <label>
          别名 / 检索触发词（逗号分隔）
          <input v-model="aliasInput" placeholder="场景提及这些词时可匹配到执笔材料" />
        </label>
        <label>
          信息边界（是否对执笔可见）
          <select v-model="draft.visibility">
            <option value="public">公开常识（本场提及可注入执笔）</option>
            <option value="secret">隐藏真相（仅策划与连续性审稿可见）</option>
          </select>
        </label>
        <label class="wide">
          一句话摘要
          <textarea
            v-model="draft.summary"
            rows="2"
            class="compact-textarea"
            maxlength="1000"
            placeholder="简洁概括核心特征，用于卡片与场景情报卡展示"
          ></textarea>
        </label>
        <label class="wide">
          详细设定
          <textarea
            v-model="draft.content"
            rows="8"
            class="tall-textarea"
            maxlength="30000"
            placeholder="记录细节、历史沿革、运作机制、禁忌或写作注意事项…"
          ></textarea>
        </label>
        <label class="wide">
          标签（逗号分隔）
          <input v-model="tagInput" placeholder="例如：核心线索，北方边境，第一卷" />
        </label>
        <div v-if="characters.length" class="wide chip-field">
          <span class="field-caption">关联人物</span>
          <div class="chip-picker">
            <button
              v-for="c in characters"
              :key="c.id"
              type="button"
              class="chip"
              :class="{ selected: draft.relatedCharacters.includes(c.name) }"
              @click="toggleChar(c.name)"
            >
              {{ c.name }}
            </button>
          </div>
        </div>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <div v-if="!readonly" class="actions">
          <button class="primary">保存词条</button>
          <button type="button" @click="draft = undefined">取消</button>
        </div>
      </fieldset>
      <div v-if="readonly" class="actions" style="margin-top: 10px">
        <button type="button" @click="draft = undefined">返回列表</button>
      </div>
    </form>
    <template v-else>
      <div class="asset-toolbar">
        <div class="pill-tabs" role="tablist" aria-label="词条分类筛选">
          <button :class="{ active: activeCategory === 'all' }" @click="activeCategory = 'all'">
            全部 <span>{{ counts.all }}</span>
          </button>
          <button
            v-for="[k, name] in categories"
            :key="k"
            :class="{ active: activeCategory === k }"
            @click="activeCategory = k"
          >
            {{ name }} <span v-if="counts[k]">{{ counts[k] }}</span>
          </button>
        </div>
        <div class="asset-toolbar-right">
          <input v-model="query" class="search-input" type="search" placeholder="检索词条名、别名或内容…" aria-label="检索词条" />
          <button
            v-if="!readonly && entries.length >= 2"
            type="button"
            title="请主编深度评估重复词条并给出合并建议"
            @click="emit('requestDedupe')"
          >
            <UiIcon name="layers" />主编去重
          </button>
          <button
            v-if="!readonly"
            type="button"
            class="primary asset-create-btn"
            aria-label="新增词条"
            title="新增词条"
            @click="edit()"
          >
            <UiIcon name="plus" />
          </button>
        </div>
      </div>

      <p v-if="!entries.length" class="asset-empty">
        将地点、势力、道具、世界规则与伏笔沉淀为独立词条。设为「公开常识」的词条会在分场提及关键词时自动注入执笔材料；设为「隐藏真相」则严守信息边界，绝不提前剧透。
      </p>
      <p v-else-if="!filtered.length" class="muted">没有符合当前筛选条件的词条。</p>

      <div v-else class="asset-grid">
        <article
          v-for="entry in filtered"
          :key="entry.id"
          class="entry-card lore-card is-clickable"
          tabindex="0"
          :aria-label="entry.title"
          @click="onCardClick(entry, $event)"
          @keydown.enter.self="edit(entry)"
        >
          <header>
            <span class="cat-badge" :data-cat="entry.category">{{ loreCategoryNames[entry.category] }}</span>
            <span class="vis-badge" :data-vis="entry.visibility">
              {{ entry.visibility === 'secret' ? '隐藏真相' : '公开常识' }}
            </span>
            <span
              v-if="entry._meta?.autoCreatedChapter || entry._meta?.lastAutoUpdatedChapter"
              class="v2-auto-badge"
              title="完章后由系统静默归档自动入库/补全"
            >
              {{ entry._meta?.autoCreatedChapter ? '自动入库' : '自动更新' }}
            </span>
            <span
              v-if="entry._meta?.manualFields?.length"
              class="v2-lock-badge"
              :title="'作者手工编辑过 ' + entry._meta.manualFields.length + ' 项字段（完章自动入库可按实际剧情覆盖更新，并可在审计页一键撤销）：' + entry._meta.manualFields.join('、')"
            >
              手工编辑 {{ entry._meta.manualFields.length }}
            </span>
            <div class="entry-tools" @click.stop>
              <button
                :title="readonly ? '查看词条' : '编辑词条'"
                :aria-label="(readonly ? '查看' : '编辑') + entry.title"
                @click="edit(entry)"
              >
                <UiIcon :name="readonly ? 'eye' : 'write'" />
              </button>
              <button v-if="!readonly" title="删除词条" :aria-label="'删除' + entry.title" @click="remove(entry)"><UiIcon name="trash" /></button>
            </div>
          </header>
          <h3>{{ entry.title }}</h3>
          <p v-if="entry.aliases.length" class="alias-line">别名：{{ entry.aliases.join(' / ') }}</p>
          <p class="excerpt">{{ entry.summary || entry.content || '尚未填写详细内容' }}</p>
          <footer v-if="entry.tags.length || entry.relatedCharacters.length" class="card-tags">
            <span v-for="c in entry.relatedCharacters" :key="'c-' + c" class="mini-tag person">{{ c }}</span>
            <span v-for="t in entry.tags" :key="'t-' + t" class="mini-tag">{{ t }}</span>
          </footer>
        </article>
      </div>
    </template>
  </section>
</template>
<style scoped>
.lore-vault {
  display: grid;
  gap: 16px;
}
.lore-card {
  display: flex;
  flex-direction: column;
  padding-bottom: 14px;
}
.lore-card.is-clickable {
  cursor: pointer;
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}
.lore-card.is-clickable:hover {
  border-color: var(--info-border);
  box-shadow: var(--shadow-card-hover);
}
.lore-card header {
  padding: 12px 14px 6px 16px;
  gap: 6px;
}
.lore-card h3 {
  margin: 2px 16px 6px;
  font: 650 17px/1.35 'Songti SC', SimSun, serif;
}
.alias-line {
  margin: 0 16px 6px;
  font-size: 12px;
  color: var(--muted);
}
.lore-card .excerpt {
  margin: 0 16px 10px;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.65;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
}
.card-tags {
  margin: auto 16px 0;
  padding-top: 6px;
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.cat-badge,
.vis-badge {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 99px;
  font-weight: 600;
}
.cat-badge {
  background: var(--info-bg);
  color: var(--info-ink);
}
.cat-badge[data-cat='plot'] {
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.cat-badge[data-cat='item'] {
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.cat-badge[data-cat='faction'] {
  background: var(--purple-bg);
  color: var(--purple-ink);
}
.vis-badge[data-vis='public'] {
  background: var(--ok-soft-bg);
  color: var(--ok-ink);
}
.vis-badge[data-vis='secret'] {
  background: var(--err-bg);
  color: var(--err-ink);
}
.mini-tag {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 4px;
  background: var(--field);
  color: var(--muted);
}
.mini-tag.person {
  background: var(--info-bg);
  color: var(--info-ink);
}
.chip-field {
  display: grid;
  gap: 6px;
}
.field-caption {
  font-size: 0.89rem;
  color: var(--ink);
}
.chip-picker {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.chip {
  border-radius: 99px;
  font-size: 12px;
  padding: 4px 11px;
}
.chip.selected {
  background: var(--primary-bg);
  border-color: var(--primary-border);
  color: var(--primary-ink);
}
@media (max-width: 850px) {
  .field-caption {
    font-size: 14px;
    font-weight: 600;
  }
  .chip-picker {
    gap: 8px;
  }
  .chip {
    font-size: 13.5px;
    padding: 7px 13px;
  }
}
@media (max-width: 700px) {
  .lore-vault {
    gap: 12px;
  }
  .lore-card header {
    padding: 10px 12px 4px 14px;
    flex-wrap: wrap;
    gap: 5px;
  }
  .lore-card h3 {
    margin: 2px 14px 4px;
    font-size: 16.5px;
  }
  .alias-line,
  .lore-card .excerpt {
    margin-inline: 14px;
  }
  .card-tags {
    margin-inline: 14px;
  }
}
</style>
