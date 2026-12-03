<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  clientId,
  factKindNames,
  type CanonFact,
  type CharacterCard,
  type Scene,
  type WordBudget,
} from './client'

const props = defineProps<{
  scenes: Scene[]
  callbacks?: CanonFact[]
  characters?: CharacterCard[]
  wordBudget?: WordBudget | null
}>()
const emit = defineEmits<{ save: [scenes: Scene[]] }>()
const rows = ref<Scene[]>(JSON.parse(JSON.stringify(props.scenes)))
const cbQuery = ref('')

const plannedWords = computed(() =>
  rows.value.reduce((sum, s) => sum + (Number(s.targetWords) > 0 ? Number(s.targetWords) : 0), 0),
)

function add() {
  rows.value.push({
    id: clientId(),
    pov: '',
    time: '当天',
    goal: '',
    characters: [],
    topics: [],
    visible: [],
    callbacks: [],
  })
}
if (!rows.value.length) add()

function split(e: Event) {
  return (e.target as HTMLInputElement).value
    .split(/[，,\n]/)
    .map((v) => v.trim())
    .filter(Boolean)
}

function move(index: number, delta: number) {
  const next = index + delta
  if (next < 0 || next >= rows.value.length) return
  rows.value.splice(next, 0, ...rows.value.splice(index, 1))
}

function toggleCharacter(s: Scene, name: string) {
  const idx = s.characters.indexOf(name)
  if (idx >= 0) s.characters.splice(idx, 1)
  else s.characters.push(name)
}

function toggleCallback(s: Scene, factId: string) {
  if (!s.callbacks) s.callbacks = []
  const idx = s.callbacks.indexOf(factId)
  if (idx >= 0) s.callbacks.splice(idx, 1)
  else s.callbacks.push(factId)
}

const filteredCallbacks = computed(() => {
  const q = cbQuery.value.trim().toLowerCase()
  const list = props.callbacks ?? []
  if (!q) return list
  return list.filter((f) =>
    [f.subject, f.key, f.value, f.chapterTitle ?? ''].join(' ').toLowerCase().includes(q),
  )
})
</script>
<template>
  <form class="scene-planner" @submit.prevent="emit('save', rows)">
    <p class="muted scene-intro">
      每一场独立建会执笔：执笔仅接收本场视角、出场人物的公开属性、匹配的生效正史与下方勾选的允许呼应旧事。
    </p>
    <div v-if="wordBudget" class="scene-budget-bar">
      <span>
        本章基准 <strong>{{ wordBudget.target.toLocaleString() }} 字</strong>（允许
        {{ wordBudget.min.toLocaleString() }}–{{ wordBudget.max.toLocaleString() }} 字，±{{ wordBudget.tolerancePct }}%）
      </span>
      <span v-if="plannedWords" class="muted">
        当前已填分场合计：<strong>{{ plannedWords.toLocaleString() }} 字</strong>
      </span>
      <span v-else class="muted">
        未填单场字数时，将自动按场数均分（约 {{ Math.round(wordBudget.target / Math.max(1, rows.length)).toLocaleString() }} 字/场）
      </span>
    </div>
    <fieldset v-for="(s, i) in rows" :key="s.id" class="scene-card">
      <legend>
        <span>场景 {{ i + 1 }}</span>
        <span v-if="s.pov">· {{ s.pov }}</span>
      </legend>
      <div class="scene-card-bar">
        <div class="actions">
          <button type="button" :disabled="i === 0" @click="move(i, -1)">上移</button>
          <button type="button" :disabled="i === rows.length - 1" @click="move(i, 1)">下移</button>
          <button type="button" @click="rows.splice(i, 1)">移除此场</button>
        </div>
      </div>
      <div class="pair">
        <label>
          视角人物
          <input list="scene-char-options" v-model="s.pov" required placeholder="输入或选择视角人物" />
        </label>
        <label>
          故事时间
          <input v-model="s.time" placeholder="开篇 / 当天 / 次日 / 一个月后 / 2026-11-30" />
        </label>
      </div>
      <div class="pair">
        <label>
          目标字数（可选）
          <input type="number" min="100" max="20000" step="100" v-model.number="s.targetWords" placeholder="例如：1200" />
        </label>
        <label>
          场景氛围与节奏（可选）
          <input v-model="s.tone" maxlength="240" placeholder="例如：压抑克制，对白短促留白" />
        </label>
      </div>
      <datalist id="scene-char-options">
        <option v-for="c in characters ?? []" :key="c.id" :value="c.name" />
      </datalist>

      <label>
        场景目标（地点、阻力、必须发生的动作与收束点）
        <input v-model="s.goal" required placeholder="例如：林远在渡口核对账册，遭遇船帮盘问后脱身" />
      </label>

      <label>
        在场人物（逗号分隔，或点选下方人物卡）
        <input :value="s.characters.join('，')" @change="s.characters = split($event)" />
      </label>
      <div v-if="characters?.length" class="char-quick-pick">
        <button
          v-for="c in characters"
          :key="c.id"
          type="button"
          class="chip"
          :class="{ selected: s.characters.includes(c.name) || s.pov === c.name }"
          @click="toggleCharacter(s, c.name)"
        >
          {{ c.name }}
        </button>
      </div>

      <label>
        动作与主题关键词（用于自动检索短期状态与公开词条）
        <input :value="s.topics.join('，')" @change="s.topics = split($event)" placeholder="例如：洗手，查账，船票" />
      </label>

      <label>
        允许揭示的线索（每行一条，切勿写入未来真相）
        <textarea :value="s.visible.join('\n')" rows="3" @change="s.visible = split($event)"></textarea>
      </label>

      <div v-if="callbacks?.length" class="cb-box">
        <div class="cb-head">
          <span>允许在本场呼应的旧事（已选 {{ s.callbacks?.length ?? 0 }} 条）</span>
          <input
            v-if="callbacks.length > 5"
            v-model="cbQuery"
            type="search"
            placeholder="筛选旧事…"
            class="cb-search"
          />
        </div>
        <div class="cb-list">
          <label v-for="f in filteredCallbacks" :key="f.id" class="cb-item">
            <input
              type="checkbox"
              :checked="s.callbacks?.includes(f.id) ?? false"
              @change="toggleCallback(s, f.id)"
            />
            <span class="cb-copy">
              <strong>{{ f.subject }} · {{ f.key }}</strong>
              <small>{{ factKindNames[f.kind] }}{{ f.chapterTitle ? ' · ' + f.chapterTitle : '' }}</small>
              <span>{{ f.value }}</span>
            </span>
          </label>
        </div>
      </div>
    </fieldset>
    <div class="actions">
      <button type="button" @click="add">添加一场</button>
      <button class="primary">保存分场</button>
    </div>
  </form>
</template>
<style scoped>
.scene-planner {
  max-width: 960px;
}
.scene-intro {
  font-size: 13px;
  margin-bottom: 14px;
}
.scene-budget-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 14px;
  margin-bottom: 14px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--sheet, #fff);
  font-size: 13px;
}
.scene-card {
  position: relative;
  border-radius: 10px;
  background: var(--sheet, #fff);
  padding: 16px 18px;
}
.scene-card-bar {
  display: flex;
  justify-content: flex-end;
  margin-bottom: 8px;
}
.scene-card-bar button {
  padding: 3px 9px;
  font-size: 12px;
}
.char-quick-pick {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: -6px 0 12px;
}
.chip {
  border-radius: 99px;
  font-size: 12px;
  padding: 3px 10px;
}
.chip.selected {
  background: var(--primary-bg);
  border-color: var(--primary-border);
  color: var(--primary-ink);
}
.cb-box {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--paper);
  display: grid;
  gap: 8px;
}
.cb-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
}
.cb-search {
  width: 180px;
  padding: 3px 8px;
  font-size: 12px;
}
.cb-list {
  display: grid;
  gap: 6px;
  max-height: 220px;
  overflow: auto;
}
.cb-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--sheet, #fff);
  cursor: pointer;
}
.cb-item input {
  width: auto;
  margin-top: 3px;
}
.cb-copy {
  display: grid;
  gap: 2px;
  font-size: 12px;
}
</style>
