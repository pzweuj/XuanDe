<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api, computeWordBudget, states, type Book, type Chapter, type WriterStyleCatalog } from './client'
import { exportMigrationZip } from './migrationApi'
import UiIcon, { type IconName } from './UiIcon.vue'
import { confirmAction } from './confirmDialog'

const props = withDefaults(
  defineProps<{
    book: Book
    current?: Chapter
    modelReady?: boolean
    locking?: boolean
    writerStyles?: WriterStyleCatalog
  }>(),
  { modelReady: true, locking: false },
)
const emit = defineEmits<{
  chapter: [id: string]
  outline: [id: string]
  create: []
  import: []
  order: []
  archive: []
  search: []
  organize: []
  note: [key: string]
  openSettings: [tab: 'agents' | 'models']
  toggleLock: [locked: boolean]
  refresh: []
  deletedBook: []
  notice: [msg: string]
}>()

const isLocked = computed(() => Boolean(props.book.meta?.locked))
const editingMeta = ref(false)
watch(isLocked, (locked) => {
  if (locked) editingMeta.value = false
})
const exportMenuOpen = ref(false)
const exportMenuRef = ref<HTMLElement>()
const exportingZip = ref(false)

async function exportBookMigration() {
  if (exportingZip.value) return
  exportMenuOpen.value = false
  exportingZip.value = true
  try {
    const res = await exportMigrationZip({
      bookIds: [props.book.id],
      includeAgentSettings: false,
      includeGateways: false,
    })
    emit('notice', `已导出作品迁移包 ${res.filename}`)
  } catch (e) {
    emit('notice', e instanceof Error ? e.message : '导出迁移包失败')
  } finally {
    exportingZip.value = false
  }
}

function onDocumentClick(e: MouseEvent) {
  if (!exportMenuOpen.value) return
  if (exportMenuRef.value && !exportMenuRef.value.contains(e.target as Node)) {
    exportMenuOpen.value = false
  }
}

function onDocumentKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && exportMenuOpen.value) {
    exportMenuOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('click', onDocumentClick)
  document.addEventListener('keydown', onDocumentKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick)
  document.removeEventListener('keydown', onDocumentKeydown)
})
const metaTitle = ref('')
const metaGenre = ref('')
const metaSynopsis = ref('')
const metaTarget = ref(0)
const metaChapterTarget = ref(0)
const metaChapterTolerance = ref(20)
const savingMeta = ref(false)

const bookChapterBudget = computed(() => computeWordBudget(props.book.meta, null))
const draftChapterBudget = computed(() =>
  computeWordBudget(
    {
      synopsis: '',
      genre: '',
      targetWords: 0,
      chapterTargetWords: Number(metaChapterTarget.value) || 0,
      chapterWordTolerance: Number(metaChapterTolerance.value) || 20,
    },
    null,
  ),
)

const volumes = computed(() => {
  const metaList = props.book.volumes ?? []
  const metaMap = new Map(metaList.map((v) => [v.name, v.summary]))
  const groups = new Map<string, { summary: string; chapters: Chapter[] }>()
  for (const v of metaList) {
    groups.set(v.name, { summary: v.summary, chapters: [] })
  }
  for (const ch of props.book.chapters) {
    if (!groups.has(ch.volume)) groups.set(ch.volume, { summary: metaMap.get(ch.volume) ?? '', chapters: [] })
    groups.get(ch.volume)!.chapters.push(ch)
  }
  return [...groups].filter(([, g]) => g.chapters.length > 0)
})

const sorting = ref(false)
async function autoSort() {
  if (sorting.value || isLocked.value) return
  sorting.value = true
  try {
    const res = await api<{ volumeCount: number; chapterCount: number; movedChapters: number }>(
      `/books/${props.book.id}/sort`,
      'POST',
    )
    emit('refresh')
    emit(
      'notice',
      `已按卷号与章号自动排序（${res.volumeCount} 卷 · ${res.chapterCount} 章，调整 ${res.movedChapters} 章）`,
    )
  } finally {
    sorting.value = false
  }
}

const finished = computed(() => props.book.chapters.filter((ch) => ch.revision).length)
const totalWords = computed(
  () => props.book.stats?.totalWords ?? props.book.chapters.reduce((s, c) => s + (c.wordCount ?? 0), 0),
)
const targetPct = computed(() => {
  const t = props.book.meta?.targetWords ?? 0
  if (!t) return 0
  return Math.min(100, Math.round((totalWords.value / t) * 100))
})

interface NextActionItem {
  id: string
  tone: 'warn' | 'info' | 'ready'
  icon: IconName
  title: string
  desc: string
  cta: string
  run: () => void
}

const nextActions = computed<NextActionItem[]>(() => {
  const items: NextActionItem[] = []
  if (isLocked.value) {
    if (props.current) {
      const ch = props.current
      items.push({
        id: 'continue',
        tone: 'ready',
        icon: 'eye',
        title: `只读浏览：《${ch.title}》`,
        desc: `${ch.volume} · ${(ch.wordCount ?? 0).toLocaleString()} 字 · 作品已锁定，仍可浏览与导出`,
        cta: '阅读正文',
        run: () => emit('chapter', ch.id),
      })
    }
    return items
  }
  if (props.modelReady === false) {
    items.push({
      id: 'model',
      tone: 'warn',
      icon: 'layers',
      title: '尚未配置 AI 模型',
      desc: '先添加网关与模型，即可启用主编调度、策划分场、执笔起草与审稿。',
      cta: '去配置模型',
      run: () => emit('openSettings', 'models'),
    })
  }
  if (!props.book.chapters.length) {
    items.push({
      id: 'first-chapter',
      tone: 'info',
      icon: 'plus',
      title: '建立第一章，开启创作',
      desc: '可新建空白章节逐步规划，或直接按章导入已有的 Markdown / TXT 手稿。',
      cta: '立即新建章节',
      run: () => emit('create'),
    })
  } else {
    const stale = props.book.stats?.staleCount ?? 0
    if (stale > 0) {
      items.push({
        id: 'stale',
        tone: 'warn',
        icon: 'archive',
        title: `${stale} 章正史受前文改动影响`,
        desc: '建议按章节顺序一键重建归档，避免后续分场记忆失真。',
        cta: '去按章重建',
        run: () => emit('archive'),
      })
    }
    const pendingProposals = props.book.stats?.pendingProposals ?? 0
    if (pendingProposals > 0) {
      items.push({
        id: 'proposals',
        tone: 'info',
        icon: 'spark',
        title: `${pendingProposals} 条人物/词条提案待审核`,
        desc: '审核并一键采纳入库，下次写稿即可自动生效。',
        cta: '审核提案',
        run: () => emit('note', 'proposals'),
      })
    }
    if (!items.length && props.current) {
      const ch = props.current
      items.push({
        id: 'continue',
        tone: 'ready',
        icon: 'write',
        title: `推荐继续：《${ch.title}》`,
        desc: `${ch.volume} · ${(ch.wordCount ?? 0).toLocaleString()} 字${
          ch.sceneCount ? ` · 已规划 ${ch.sceneCount} 个分场` : ' · 尚未分场'
        }${ch.hasOutline ? ' · 已有小纲' : ''}`,
        cta: '进入手稿',
        run: () => emit('chapter', ch.id),
      })
    }
  }
  return items.slice(0, 2)
})

const resources = [
  { key: 'world', name: '世界观', icon: 'compass' as const },
  { key: 'outline', name: '全书大纲', icon: 'plan' as const },
  { key: 'characters', name: '人物设定', icon: 'user' as const },
  { key: 'lore', name: '词条百科', icon: 'bookmark' as const },
  { key: 'proposals', name: '资产提案', icon: 'spark' as const },
  { key: 'canon', name: '正史台账', icon: 'archive' as const },
  { key: 'timeline', name: '故事时间轴', icon: 'clock' as const },
  { key: 'notes', name: '作者笔记', icon: 'write' as const },
  { key: 'style', name: '作品文风', icon: 'text' as const },
]

function resourceSummary(key: string) {
  if (key === 'characters') return `${props.book.characters.length} 位人物档案`
  if (key === 'lore') return `${props.book.lore?.length ?? 0} 条世界/势力/道具词条`
  if (key === 'proposals') {
    const n = props.book.stats?.pendingProposals ?? 0
    return n ? `${n} 条待审核的人物/词条提案` : 'AI 提炼的资产草案收件箱'
  }
  if (key === 'canon') {
    const a = props.book.stats?.acceptedFacts ?? 0
    return `${a} 条已确认正史`
  }
  if (key === 'timeline') return `${props.book.stats?.readyCount ?? 0} 章已建立时间脉络`
  if (key === 'style') {
    const noteText = props.book.notes.style?.trim() ?? ''
    const sel = (props.book.meta?.writerStylePreset ?? '').trim()
    const preset =
      sel === 'none' || !props.writerStyles
        ? undefined
        : (sel
            ? props.writerStyles.presets.find((p) => p.id === sel)
            : undefined) ??
          (props.writerStyles.defaultId
            ? props.writerStyles.presets.find((p) => p.id === props.writerStyles!.defaultId)
            : undefined)
    if (preset) {
      return `风格：${preset.name}` + (noteText ? ` · ${noteText.slice(0, 60)}` : ' · 未填补充文风')
    }
    return noteText.slice(0, 80) || '尚未填写'
  }
  return props.book.notes[key as keyof Book['notes']]?.trim().slice(0, 80) || '尚未填写'
}

function startEditMeta() {
  if (isLocked.value) return
  metaTitle.value = props.book.title
  metaGenre.value = props.book.meta?.genre ?? ''
  metaSynopsis.value = props.book.meta?.synopsis ?? ''
  metaTarget.value = props.book.meta?.targetWords ?? 0
  metaChapterTarget.value = props.book.meta?.chapterTargetWords ?? 0
  metaChapterTolerance.value = props.book.meta?.chapterWordTolerance ?? 20
  editingMeta.value = true
}

async function saveMeta() {
  if (!metaTitle.value.trim() || savingMeta.value) return
  savingMeta.value = true
  try {
    const chTarget = Number(metaChapterTarget.value) || 0
    await api(`/books/${props.book.id}`, 'PUT', {
      title: metaTitle.value.trim(),
      genre: metaGenre.value.trim(),
      synopsis: metaSynopsis.value,
      targetWords: Number(metaTarget.value) || 0,
      chapterTargetWords: chTarget,
      chapterWordTolerance: Math.min(50, Math.max(5, Number(metaChapterTolerance.value) || 20)),
    })
    editingMeta.value = false
    emit('refresh')
    emit('notice', '作品信息已更新')
  } finally {
    savingMeta.value = false
  }
}

async function removeChapter(ch: Chapter) {
  if (isLocked.value) return
  const ok = await confirmAction({
    tone: 'danger',
    icon: 'trash',
    eyebrow: '不可撤销操作',
    title: '删除章节',
    subject: `「${ch.title}」`,
    message: '确认删除该章节及其全部工作稿与历史版本吗？',
    warning: '章节正文、小纲、分镜及历史版本将被一并清除，删除后无法撤销。',
    confirmText: '确认删除',
  })
  if (!ok) return
  await api(`/books/${props.book.id}/chapters/${ch.id}`, 'DELETE')
  emit('refresh')
  emit('notice', `已删除章节「${ch.title}」`)
}

async function removeBook() {
  if (isLocked.value) return
  const ok = await confirmAction({
    tone: 'danger',
    icon: 'trash',
    eyebrow: '高危操作 · 不可恢复',
    title: '彻底删除整部作品',
    subject: `《${props.book.title}》`,
    message: '确认彻底删除整部作品及其全部内容吗？',
    warning: '该作品下的所有分卷、章节手稿、版本历史、人物卡、词条与正史记录将被永久清除，无法恢复。',
    confirmText: '彻底删除作品',
  })
  if (!ok) return
  await api(`/books/${props.book.id}`, 'DELETE')
  emit('deletedBook')
}
</script>
<template>
  <section class="book-overview" aria-label="作品总览">
    <header class="book-cover">
      <div class="cover-top">
        <span v-if="book.meta?.genre" class="genre-pill">{{ book.meta.genre }}</span>
        <div class="cover-utils">
          <button
            type="button"
            class="ghost-btn lock-toggle-btn"
            :class="{ 'is-locked': isLocked }"
            :disabled="locking"
            :aria-pressed="isLocked"
            :aria-label="isLocked ? '解锁作品' : '锁定作品'"
            :title="isLocked ? '点击解锁作品，恢复编辑与资产调整' : '锁定作品为只读模式，禁止修改作品与资产（仍可导出）'"
            @click="emit('toggleLock', !isLocked)"
          >
            <UiIcon :name="isLocked ? 'lock' : 'unlock'" />
          </button>
          <button
            type="button"
            class="ghost-btn"
            :disabled="isLocked"
            :title="isLocked ? '作品已锁定，解锁后可编辑作品信息' : '编辑作品信息'"
            @click="startEditMeta"
          >
            <UiIcon name="write" />编辑作品信息
          </button>
          <span class="cover-util-sep" aria-hidden="true"></span>
          <div ref="exportMenuRef" class="v2-dropdown-wrap">
            <button
              type="button"
              class="ghost-btn export-trigger"
              aria-haspopup="menu"
              :aria-expanded="exportMenuOpen"
              @click="exportMenuOpen = !exportMenuOpen"
            >
              <UiIcon name="download" />导出<UiIcon name="chevron-down" class="export-caret" :class="{ open: exportMenuOpen }" />
            </button>
            <div v-if="exportMenuOpen" class="v2-dropdown-menu v2-dropdown-right export-menu" role="menu" aria-label="选择导出格式">
              <a
                class="export-menu-item"
                role="menuitem"
                :href="`/api/books/${encodeURIComponent(book.id)}/export?format=md`"
                download
                @click="exportMenuOpen = false"
              >
                <UiIcon name="text" />
                <span>Markdown (.md)</span>
              </a>
              <a
                class="export-menu-item"
                role="menuitem"
                :href="`/api/books/${encodeURIComponent(book.id)}/export?format=txt`"
                download
                @click="exportMenuOpen = false"
              >
                <UiIcon name="book" />
                <span>TXT (.txt)</span>
              </a>
              <button
                type="button"
                class="export-menu-item"
                role="menuitem"
                :disabled="exportingZip"
                @click="exportBookMigration"
              >
                <UiIcon name="archive" />
                <span>{{ exportingZip ? '正在打包迁移包…' : '完整迁移包 (.zip)' }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
      <h1>{{ book.title }}</h1>
      <p v-if="book.meta?.synopsis" class="book-synopsis">{{ book.meta.synopsis }}</p>
      <div class="book-counts">
        <span class="book-counts-main">
          {{ volumes.length }} 卷<i aria-hidden="true">／</i>{{ book.chapters.length }} 章<i aria-hidden="true">／</i>{{ finished }} 章已定稿<i aria-hidden="true">／</i>{{ totalWords.toLocaleString() }} 字
        </span>
        <span v-if="bookChapterBudget" class="book-counts-budget">
          <i class="desktop-sep" aria-hidden="true">／</i>每章基准 {{ bookChapterBudget.target.toLocaleString() }} 字（±{{ bookChapterBudget.tolerancePct }}%，{{ bookChapterBudget.min.toLocaleString() }}–{{ bookChapterBudget.max.toLocaleString() }}）
        </span>
      </div>
      <div v-if="book.meta?.targetWords" class="target-bar">
        <div class="target-track"><div class="target-fill" :style="{ width: targetPct + '%' }"></div></div>
        <small>目标进度 {{ targetPct }}%（{{ totalWords.toLocaleString() }} / {{ book.meta.targetWords.toLocaleString() }} 字）</small>
      </div>
      <div class="cover-actions" :class="{ 'has-current': !!current }">
        <button v-if="current" class="primary cover-primary-btn" @click="emit('chapter', current.id)">
          <UiIcon :name="isLocked ? 'eye' : 'write'" />{{ isLocked ? '阅读正文' : '继续写作' }}
        </button>
        <button v-else class="primary cover-primary-btn" :disabled="isLocked" @click="emit('create')">
          <UiIcon name="plus" />新建章节
        </button>
        <div class="cover-secondary-actions">
          <button v-if="current" class="ghost-btn solid" :disabled="isLocked" @click="emit('create')">
            <UiIcon name="plus" />新建章节
          </button>
          <button class="ghost-btn solid" :disabled="isLocked" @click="emit('import')">
            <UiIcon name="folder" />导入手稿
          </button>
          <button class="ghost-btn solid" @click="emit('search')">
            <UiIcon name="search" />全书检索
          </button>
        </div>
        <small v-if="current" class="cover-current-hint">{{ current.volume }} · {{ current.title }}</small>
      </div>
    </header>

    <section v-if="nextActions.length" class="next-step-strip" aria-label="下一步建议">
      <div
        v-for="item in nextActions"
        :key="item.id"
        class="next-step-card"
        :data-tone="item.tone"
      >
        <span class="next-step-icon"><UiIcon :name="item.icon" /></span>
        <div class="next-step-copy">
          <strong>{{ item.title }}</strong>
          <small>{{ item.desc }}</small>
        </div>
        <button type="button" :class="item.tone === 'warn' ? 'primary' : ''" @click="item.run">
          {{ item.cta }}<UiIcon name="arrow-right" />
        </button>
      </div>
    </section>

    <form v-if="editingMeta" class="entry-editor meta-editor" @submit.prevent="saveMeta">
      <h2>作品档案信息</h2>
      <fieldset :disabled="savingMeta">
        <label>书名<input v-model.trim="metaTitle" required maxlength="240" /></label>
        <label>题材 / 类型<input v-model="metaGenre" maxlength="120" placeholder="例如：历史悬疑 / 奇幻长篇 / 现实主义" /></label>
        <label>目标总字数<input type="number" min="0" step="10000" v-model.number="metaTarget" placeholder="例如：300000" /></label>
        <label>
          单章基准字数（0 表示不限）
          <input type="number" min="0" max="50000" step="500" v-model.number="metaChapterTarget" placeholder="例如：3000" />
        </label>
        <label>
          允许上下浮动幅度（%）
          <input type="number" min="5" max="50" step="5" v-model.number="metaChapterTolerance" />
          <small v-if="draftChapterBudget" class="muted">
            单章允许区间：{{ draftChapterBudget.min.toLocaleString() }} ～ {{ draftChapterBudget.max.toLocaleString() }} 字（自动下发给策划分场与执笔）
          </small>
          <small v-else class="muted">设置单章基准字数后，系统将按浮动区间自动约束分场与执笔篇幅。</small>
        </label>
        <label class="wide">一句话梗概 / 作品简介<textarea v-model="metaSynopsis" rows="3" maxlength="4000"></textarea></label>
        <div class="actions">
          <button class="primary">保存信息</button>
          <button type="button" @click="editingMeta = false">取消</button>
          <button type="button" class="danger-btn" @click="removeBook"><UiIcon name="trash" />删除整部作品</button>
        </div>
      </fieldset>
    </form>

    <section class="asset-kpi-strip" aria-label="文学资产概览">
      <button class="kpi-card" @click="emit('note', 'characters')">
        <span class="kpi-icon"><UiIcon name="user" /></span>
        <div>
          <strong>{{ book.characters.length }}</strong>
          <span>人物档案</span>
        </div>
      </button>
      <button class="kpi-card" @click="emit('note', 'lore')">
        <span class="kpi-icon"><UiIcon name="bookmark" /></span>
        <div>
          <strong>{{ book.lore?.length ?? 0 }}</strong>
          <span>词条百科</span>
        </div>
      </button>
      <button class="kpi-card" @click="emit('note', 'canon')">
        <span class="kpi-icon"><UiIcon name="archive" /></span>
        <div>
          <strong>{{ book.stats?.acceptedFacts ?? 0 }}</strong>
          <span>已确认正史</span>
        </div>
      </button>
      <button class="kpi-card" :class="{ alert: (book.stats?.pendingProposals ?? 0) > 0 }" @click="emit('note', 'proposals')">
        <span class="kpi-icon"><UiIcon name="spark" /></span>
        <div>
          <strong>{{ book.stats?.pendingProposals ?? 0 }}</strong>
          <span>待审资产提案</span>
        </div>
      </button>
    </section>

    <div class="overview-columns">
      <section class="contents">
        <header class="section-bar">
          <h2>卷章目录</h2>
          <div class="actions">
            <button @click="emit('note', 'structure')">
              卷章结构板
              <template v-if="(book.volumes?.length ?? 0) > volumes.length">
                （含 {{ (book.volumes?.length ?? 0) - volumes.length }} 空卷）
              </template>
            </button>
            <button :disabled="isLocked" @click="emit('import')">导入手稿</button>
            <button v-if="current" :disabled="isLocked" @click="emit('create')"><UiIcon name="plus" />新建章节</button>
          </div>
        </header>
        <p v-if="!volumes.length" class="empty-contents">建好第一章，或导入已有的 Markdown、TXT 手稿。</p>
        <details v-for="[name, group] in volumes" :key="name" open class="volume-group">
          <summary>
            <span>{{ name }}</span>
            <small>
              {{ group.chapters.length }} 章 ·
              {{ group.chapters.reduce((s, c) => s + (c.wordCount ?? 0), 0).toLocaleString() }} 字
            </small>
            <em v-if="group.summary" class="vol-desc">{{ group.summary.slice(0, 60) }}</em>
          </summary>
          <div v-for="ch in group.chapters" :key="ch.id" class="chapter-line">
            <button class="contents-row" @click="emit('chapter', ch.id)">
              <UiIcon name="text" />
              <div class="ch-main">
                <strong>{{ ch.title }}</strong>
                <span class="ch-sub">
                  {{ (ch.wordCount ?? 0).toLocaleString() }} 字
                  <template v-if="ch.targetWords"> · 目标 {{ ch.targetWords.toLocaleString() }} 字</template>
                  <template v-if="ch.sceneCount"> · {{ ch.sceneCount }} 场</template>
                  <template v-if="ch.hasOutline"> · 有小纲</template>
                </span>
              </div>
              <small class="state-chip" :data-state="ch.archive">{{ states[ch.archive] }}</small>
            </button>
            <button class="outline-link" :aria-label="ch.title + '的小纲'" @click="emit('outline', ch.id)">小纲</button>
            <button
              v-if="!isLocked"
              class="del-link"
              title="删除章节"
              :aria-label="'删除' + ch.title"
              @click="removeChapter(ch)"
            >
              <UiIcon name="trash" />
            </button>
          </div>
        </details>
        <footer v-if="book.chapters.length" class="actions">
          <button :disabled="sorting || isLocked" @click="autoSort">
            {{ sorting ? '排序中…' : '按卷章号排序' }}
          </button>
          <button :disabled="isLocked" @click="emit('order')">调整章序</button>
          <button :disabled="!finished || isLocked" @click="emit('archive')">按章归档</button>
        </footer>
      </section>

      <section class="resources">
        <header class="section-bar">
          <h2>文学资产与设定</h2>
          <button :disabled="isLocked" @click="emit('organize')"><UiIcon name="spark" />主编收件箱（批量导入）</button>
        </header>
        <button v-for="item in resources" :key="item.key" @click="emit('note', item.key)">
          <span class="resource-icon"><UiIcon :name="item.icon" /></span>
          <span class="resource-copy">
            <strong>{{ item.name }}</strong>
            <small>{{ resourceSummary(item.key) }}</small>
          </span>
          <span aria-hidden="true">›</span>
        </button>
      </section>
    </div>
  </section>
</template>
<style scoped>
.book-overview {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: clamp(16px, 2.6vw, 38px);
  border-top: 1px solid var(--line);
}
.book-cover,
.meta-editor,
.next-step-strip,
.asset-kpi-strip,
.overview-columns {
  max-width: 1480px;
  margin-inline: auto;
}
.lock-toggle-btn {
  justify-content: center;
  padding: 5px 7px;
  min-width: 30px;
  min-height: 30px;
}
.lock-toggle-btn.is-locked {
  background: var(--warn-bg);
  border-color: var(--warn-border);
  color: var(--warn-ink);
  font-weight: 600;
}
.lock-toggle-btn.is-locked:hover {
  background: var(--warn-bg-hover);
  border-color: var(--warn-dot);
}
.cover-util-sep {
  width: 1px;
  height: 16px;
  background: var(--cover-sep);
  margin: 0 2px;
}
.cover-current-hint {
  margin-left: auto;
}
.next-step-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr));
  gap: 12px;
  margin-top: 14px;
}
.next-step-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 15px;
  border-radius: 11px;
  border: 1px solid var(--line);
  background: var(--sheet);
}
.next-step-card[data-tone='warn'] {
  border-color: var(--warn-border);
  background: var(--warn-soft-bg);
}
.next-step-card[data-tone='info'] {
  border-color: var(--info-border);
  background: var(--info-soft-bg);
}
.next-step-card[data-tone='ready'] {
  border-color: var(--ok-border);
  background: var(--ok-soft-bg);
}
.next-step-icon {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  display: grid;
  place-items: center;
  flex: none;
  background: var(--field);
  color: var(--accent);
}
.next-step-card[data-tone='warn'] .next-step-icon {
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.next-step-card[data-tone='ready'] .next-step-icon {
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.next-step-copy {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 2px;
}
.next-step-copy strong {
  font-size: 13.5px;
  color: var(--ink);
}
.next-step-copy small {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.5;
}
.next-step-card button {
  flex: none;
  font-size: 12.5px;
  padding: 5px 11px;
  white-space: nowrap;
}
.book-cover {
  padding: clamp(22px, 3vw, 44px);
  border: 1px solid var(--cover-border);
  border-radius: 14px;
  background:
    var(--cover-overlay),
    url('./art/book-pages.webp') center right / cover no-repeat;
  color: var(--cover-ink);
}
.cover-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}
.genre-pill {
  font-size: 12px;
  padding: 2px 10px;
  border-radius: 99px;
  background: var(--cover-pill-bg);
  color: var(--cover-pill-ink);
  font-weight: 600;
}
.cover-utils {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ghost-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 6px;
  font-size: 12px;
  text-decoration: none;
  color: var(--cover-pill-ink);
  background: var(--cover-ghost-bg);
  border: 1px solid var(--cover-ghost-border);
}
.ghost-btn:hover {
  background: var(--cover-ghost-hover);
}
.ghost-btn.solid {
  font-size: 0.89rem;
  padding: 0.38rem 0.74rem;
}
.export-caret {
  width: 13px;
  height: 13px;
  opacity: 0.72;
  transition: transform 0.16s ease;
}
.export-caret.open {
  transform: rotate(180deg);
}
.export-menu {
  min-width: 152px;
}
.export-menu-item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 6px 10px;
  border: 0;
  background: transparent;
  border-radius: 7px;
  color: var(--ink);
  font-size: 12.5px;
  text-decoration: none;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}
.export-menu-item:hover {
  background: var(--field);
}
.book-cover h1 {
  max-width: 75%;
  overflow-wrap: anywhere;
  margin: 0;
  font: 650 clamp(30px, 3.4vw, 50px) / 1.25 'STIX Two Text', 'Songti SC', SimSun, serif;
}
.book-synopsis {
  max-width: 700px;
  margin: 10px 0 0;
  font-size: 14px;
  line-height: 1.65;
  color: var(--cover-muted);
}
.book-counts {
  margin: 10px 0 16px;
  font-size: 13px;
  color: var(--cover-muted);
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  row-gap: 4px;
}
.book-counts i {
  font-style: normal;
  margin: 0 7px;
  opacity: 0.45;
}
.target-bar {
  max-width: 380px;
  margin-bottom: 16px;
  display: grid;
  gap: 4px;
}
.target-track {
  height: 6px;
  background: var(--cover-track);
  border-radius: 99px;
  overflow: hidden;
}
.target-fill {
  height: 100%;
  background: var(--cover-fill);
}
.cover-actions,
.section-bar,
.contents-row,
.resources button {
  display: flex;
  align-items: center;
}
.cover-actions {
  flex-wrap: wrap;
  gap: 10px;
}
.cover-secondary-actions {
  display: contents;
}
.cover-actions .primary {
  background: var(--primary-bg);
  border-color: var(--primary-border);
}
.cover-actions small {
  color: var(--cover-muted);
  overflow-wrap: anywhere;
}
.meta-editor {
  margin-top: 16px;
}
.danger-btn {
  margin-left: auto;
  color: var(--err-ink);
  border-color: var(--err-border);
  background: var(--err-soft-bg);
}
.asset-kpi-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr));
  gap: 12px;
  margin-top: 18px;
}
.kpi-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 13px 16px;
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 11px;
  text-align: left;
}
.kpi-card:hover {
  border-color: var(--accent);
  background: var(--hover-soft);
}
.kpi-card.alert {
  border-color: var(--warn-border);
  background: var(--warn-soft-bg);
}
.kpi-icon {
  width: 36px;
  height: 36px;
  border-radius: 9px;
  display: grid;
  place-items: center;
  background: var(--field);
  color: var(--accent);
  flex: none;
}
.kpi-card.alert .kpi-icon {
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.kpi-card strong {
  display: block;
  font-size: 20px;
  line-height: 1.2;
}
.kpi-card span {
  font-size: 12px;
  color: var(--muted);
}
.overview-columns {
  display: grid;
  grid-template-columns: minmax(0, 1.85fr) minmax(240px, 1fr);
  align-items: start;
  gap: clamp(16px, 2vw, 28px);
  margin-top: 18px;
}
.contents,
.resources {
  background: var(--sheet, #fff);
  border: 1px solid var(--line);
  border-radius: 12px;
  overflow: hidden;
  min-width: 0;
}
.section-bar {
  min-height: 60px;
  gap: 12px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--line);
  justify-content: space-between;
  flex-wrap: wrap;
}
.section-bar h2 {
  margin: 0;
  font-size: 17px;
}
.section-bar button,
.contents footer button {
  font-size: 12px;
}
.empty-contents {
  padding: 24px 18px;
  color: var(--muted);
}
.volume-group summary {
  padding: 10px 18px;
  background: var(--paper);
  color: var(--ink-soft);
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.volume-group summary small {
  margin-left: 10px;
  font-weight: 400;
}
.vol-desc {
  display: block;
  margin-top: 3px;
  font-style: normal;
  font-weight: 400;
  font-size: 12px;
  color: var(--muted);
}
.contents-row,
.resources button {
  border: 0;
  border-radius: 0;
  width: 100%;
  background: transparent;
  text-align: left;
  gap: 12px;
  padding: 13px 18px;
}
.contents-row:hover,
.resources button:hover {
  background: var(--hover-soft);
}
.chapter-line {
  display: flex;
  align-items: center;
  padding-right: 12px;
  gap: 6px;
}
.chapter-line .contents-row {
  min-width: 0;
  flex: 1;
}
.ch-main {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 2px;
}
.ch-main strong {
  overflow-wrap: anywhere;
  font-weight: 550;
}
.ch-sub {
  font-size: 12px;
  color: var(--muted);
}
.outline-link {
  font-size: 12px;
  padding: 4px 10px;
}
.del-link {
  border: 0;
  background: transparent;
  color: var(--muted);
  padding: 5px;
}
.del-link:hover {
  color: var(--err-ink);
  background: var(--err-bg);
}
.chapter-line + .chapter-line,
.resources button + button {
  border-top: 1px solid var(--line-soft);
}
.contents-row .ui-icon,
.resources button > span:last-child {
  color: var(--muted);
}
.contents footer {
  padding: 12px 18px;
  border-top: 1px solid var(--line);
}
.resource-icon {
  padding: 8px;
  border-radius: 8px;
  display: grid;
  background: var(--field);
  color: var(--accent);
}
.resource-copy {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 2px;
}
.resource-copy small {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
@media (max-width: 900px) {
  .overview-columns {
    grid-template-columns: minmax(0, 1fr);
  }
  .book-cover h1 {
    max-width: 100%;
  }
}
@media (max-width: 700px) {
  .book-overview {
    padding: 12px 12px calc(24px + env(safe-area-inset-bottom, 0px));
  }
  .book-cover {
    padding: 15px 14px 14px;
    border-radius: 13px;
  }
  .cover-top {
    flex-wrap: nowrap;
    gap: 8px;
    margin-bottom: 10px;
  }
  .genre-pill {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 11.5px;
    padding: 2px 9px;
  }
  .cover-utils {
    flex: none;
    flex-wrap: nowrap;
    gap: 5px;
  }
  .cover-util-sep {
    display: none;
  }
  .cover-utils .ghost-btn {
    height: 30px;
    padding: 0 8px;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
    gap: 4px;
  }
  .cover-utils .lock-toggle-btn {
    width: 30px;
    padding: 0;
  }
  .cover-utils .ghost-btn .ui-icon {
    width: 13px;
    height: 13px;
  }
  .book-cover h1 {
    font-size: 26px;
    line-height: 1.25;
  }
  .book-synopsis {
    margin-top: 8px;
    font-size: 13px;
    line-height: 1.6;
  }
  .book-counts {
    flex-direction: column;
    align-items: flex-start;
    gap: 5px;
    margin: 10px 0 12px;
    font-size: 12.5px;
  }
  .book-counts i {
    margin: 0 5px;
  }
  .book-counts .desktop-sep {
    display: none;
  }
  .book-counts-budget {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 6px;
    background: var(--cover-pill-bg);
    font-size: 11.5px;
    color: var(--cover-pill-ink);
  }
  .target-bar {
    max-width: 100%;
    margin-bottom: 14px;
  }
  .target-bar small {
    font-size: 12px;
  }
  .cover-actions {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .cover-primary-btn {
    width: 100%;
    height: 40px;
    padding: 0 14px;
    justify-content: center;
    border-radius: 9px;
    font-size: 14px;
    font-weight: 600;
    line-height: 1;
  }
  .cover-secondary-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 7px;
  }
  .cover-actions.has-current .cover-secondary-actions {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .cover-secondary-actions .ghost-btn.solid {
    width: 100%;
    height: 34px;
    padding: 0 6px;
    justify-content: center;
    border-radius: 8px;
    font-size: 12px;
    line-height: 1;
    gap: 4px;
    white-space: nowrap;
  }
  .cover-secondary-actions .ghost-btn.solid .ui-icon {
    width: 13px;
    height: 13px;
  }
  .cover-current-hint {
    margin: 0;
    font-size: 12px;
    color: var(--cover-muted);
    text-align: center;
  }
  .next-step-strip {
    margin-top: 12px;
    gap: 8px;
  }
  .next-step-card {
    display: grid;
    grid-template-columns: 32px minmax(0, 1fr);
    align-items: start;
    gap: 8px 10px;
    padding: 12px;
  }
  .next-step-icon {
    width: 32px;
    height: 32px;
  }
  .next-step-card button {
    grid-column: 1 / -1;
    width: 100%;
    height: 34px;
    padding: 0 12px;
    justify-content: center;
    font-size: 12.5px;
    line-height: 1;
    border-radius: 8px;
  }
  .asset-kpi-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    margin-top: 12px;
  }
  .kpi-card {
    padding: 10px 12px;
    gap: 10px;
  }
  .kpi-icon {
    width: 32px;
    height: 32px;
  }
  .kpi-card strong {
    font-size: 18px;
  }
  .overview-columns {
    gap: 12px;
    margin-top: 12px;
  }
  .section-bar {
    min-height: 0;
    padding: 10px 14px;
    gap: 8px;
  }
  .section-bar h2 {
    font-size: 15.5px;
  }
  .section-bar .actions {
    width: 100%;
    gap: 6px;
  }
  .section-bar .actions button {
    flex: 1;
    justify-content: center;
  }
  .section-bar .actions button,
  .section-bar > button {
    height: 30px;
    padding: 0 9px;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
  .volume-group summary {
    padding: 9px 14px;
  }
  .contents-row,
  .resources button {
    padding: 11px 14px;
    gap: 10px;
  }
  .chapter-line {
    padding-right: 8px;
    gap: 4px;
  }
  .outline-link {
    height: 28px;
    padding: 0 8px;
    font-size: 11.5px;
    line-height: 1;
  }
  .contents footer.actions {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
    padding: 10px 12px;
  }
  .contents footer.actions button {
    width: 100%;
    height: 32px;
    padding: 0 6px;
    justify-content: center;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
}
</style>
