<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  api,
  apiGetDedup,
  STYLE_FOCUS_PRESETS,
  type BookSummary,
  type ReferenceBookChapters,
  type ReferenceChapterItem,
  type ReferenceChapterPreview,
  type StyleReference,
} from './client'
import UiIcon from './UiIcon.vue'

const MAX_REFS = 5

const props = defineProps<{
  open: boolean
  currentBookId: string
  currentChapterId?: string
  modelValue: StyleReference[]
  initialTab?: 'books' | 'chapters' | 'selected'
  title?: string
  subtitle?: string
  paperTheme?: 'paper' | 'sepia' | 'night'
}>()

const emit = defineEmits<{
  close: []
  confirm: [refs: StyleReference[]]
}>()

// Responsive mobile detection
const isMobile = ref(
  typeof window !== 'undefined' && window.matchMedia('(max-width: 850px)').matches,
)
let mobileMql: MediaQueryList | null = null
const mobileTab = ref<'books' | 'chapters' | 'selected'>('books')

// Working copy inside modal (confirm commits, cancel discards)
const draftRefs = ref<StyleReference[]>([])
const books = ref<BookSummary[]>([])
const booksLoading = ref(false)
const booksError = ref('')
const bookQuery = ref('')

const activeBookId = ref('')
const chaptersByBook = ref<Record<string, ReferenceBookChapters>>({})
const chaptersLoading = ref(false)
const chaptersError = ref('')
const chapterQuery = ref('')

// Track which selected item has custom input expanded
const customInputOpen = ref<Record<string, boolean>>({})

// Tap-to-select paragraph excerpt sub-sheet
interface ParagraphBlock {
  index: number
  start: number
  end: number
  text: string
}
const excerptTargetKey = ref('')
const excerptLoading = ref(false)
const excerptError = ref('')
const excerptPreview = ref<ReferenceChapterPreview | null>(null)
const excerptParagraphs = ref<ParagraphBlock[]>([])
const excerptPickStart = ref<number | null>(null)
const excerptPickEnd = ref<number | null>(null)

function refKey(r: Pick<StyleReference, 'bookId' | 'chapterId'>) {
  return `${r.bookId}:${r.chapterId}`
}

function cloneRefs(list: StyleReference[]): StyleReference[] {
  return list.map((r) => ({
    bookId: r.bookId,
    chapterId: r.chapterId,
    bookTitle: r.bookTitle || '',
    chapterTitle: r.chapterTitle || '',
    focusTags: [...(r.focusTags || [])],
    customFocus: r.customFocus || '',
    ...(r.excerptStart !== undefined ? { excerptStart: r.excerptStart } : {}),
    ...(r.excerptEnd !== undefined ? { excerptEnd: r.excerptEnd } : {}),
  }))
}

function onMobileChange(e: MediaQueryListEvent) {
  isMobile.value = e.matches
}

function onKeydown(e: KeyboardEvent) {
  if (!props.open) return
  if (e.key === 'Escape') {
    e.preventDefault()
    if (excerptTargetKey.value) {
      closeExcerptPicker()
    } else {
      emit('close')
    }
  }
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    mobileMql = window.matchMedia('(max-width: 850px)')
    isMobile.value = mobileMql.matches
    mobileMql.addEventListener('change', onMobileChange)
    window.addEventListener('keydown', onKeydown)
  }
})

onBeforeUnmount(() => {
  mobileMql?.removeEventListener('change', onMobileChange)
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onKeydown)
  }
})

// Sort books: other books with chapters first, current book after (still selectable!)
const sortedBooks = computed(() => {
  const q = bookQuery.value.trim().toLowerCase()
  const filtered = q
    ? books.value.filter(
        (b) =>
          b.title.toLowerCase().includes(q) ||
          (b.genre || '').toLowerCase().includes(q),
      )
    : books.value
  return [...filtered].sort((a, b) => {
    const aCur = a.id === props.currentBookId ? 1 : 0
    const bCur = b.id === props.currentBookId ? 1 : 0
    if (aCur !== bCur) return aCur - bCur
    const aHas = (a.totalWords ?? 0) > 0 ? 0 : 1
    const bHas = (b.totalWords ?? 0) > 0 ? 0 : 1
    if (aHas !== bHas) return aHas - bHas
    return (b.totalWords ?? 0) - (a.totalWords ?? 0)
  })
})

const selectedCountByBook = computed(() => {
  const map: Record<string, number> = {}
  for (const r of draftRefs.value) {
    map[r.bookId] = (map[r.bookId] || 0) + 1
  }
  return map
})

const selectedKeySet = computed(() => new Set(draftRefs.value.map((r) => refKey(r))))

const activeBook = computed(
  () => books.value.find((b) => b.id === activeBookId.value) ?? null,
)

const activeBookChapters = computed(() => chaptersByBook.value[activeBookId.value] ?? null)

const groupedChapters = computed(() => {
  const data = activeBookChapters.value
  if (!data) return [] as Array<{ volume: string; chapters: ReferenceChapterItem[] }>
  const q = chapterQuery.value.trim().toLowerCase()
  const list = q
    ? data.chapters.filter(
        (c) => c.title.toLowerCase().includes(q) || c.volume.toLowerCase().includes(q),
      )
    : data.chapters
  const groups = new Map<string, ReferenceChapterItem[]>()
  for (const ch of list) {
    const vol = ch.volume || '正文'
    const arr = groups.get(vol)
    if (arr) arr.push(ch)
    else groups.set(vol, [ch])
  }
  return [...groups.entries()].map(([volume, chapters]) => ({ volume, chapters }))
})

const estimatedTotalChars = computed(() => {
  let sum = 0
  for (const r of draftRefs.value) {
    if (r.excerptStart !== undefined && r.excerptEnd !== undefined && r.excerptEnd > r.excerptStart) {
      sum += Math.min(4000, r.excerptEnd - r.excerptStart)
      continue
    }
    const ch = chaptersByBook.value[r.bookId]?.chapters.find((c) => c.id === r.chapterId)
    if (ch) sum += Math.min(4000, ch.wordCount)
  }
  return sum
})

async function loadBooks() {
  booksLoading.value = true
  booksError.value = ''
  try {
    books.value = await apiGetDedup<BookSummary[]>('/books')
    // Prefer picking the first non-current book that has content, else first selected ref's book, else current book
    const preferredBookId =
      draftRefs.value[0]?.bookId ||
      books.value.find((b) => b.id !== props.currentBookId && (b.totalWords ?? 0) > 0)?.id ||
      books.value.find((b) => b.id !== props.currentBookId)?.id ||
      props.currentBookId ||
      books.value[0]?.id ||
      ''
    if (preferredBookId) {
      await selectBook(preferredBookId, false)
    }
  } catch (e: any) {
    booksError.value = e?.message || '加载书架列表失败'
  } finally {
    booksLoading.value = false
  }
}

async function selectBook(bookId: string, jumpToChaptersOnMobile = true) {
  activeBookId.value = bookId
  chapterQuery.value = ''
  chaptersError.value = ''
  if (isMobile.value && jumpToChaptersOnMobile) {
    mobileTab.value = 'chapters'
  }
  if (chaptersByBook.value[bookId]) return
  chaptersLoading.value = true
  try {
    const res = await apiGetDedup<ReferenceBookChapters>(`/books/${bookId}/reference-chapters`)
    chaptersByBook.value = { ...chaptersByBook.value, [bookId]: res }
  } catch (e: any) {
    chaptersError.value = e?.message || '加载章节目录失败'
  } finally {
    chaptersLoading.value = false
  }
}

function isCurrentEditingChapter(bookId: string, chapterId: string) {
  return Boolean(
    props.currentChapterId &&
      bookId === props.currentBookId &&
      chapterId === props.currentChapterId,
  )
}

function toggleChapter(ch: ReferenceChapterItem) {
  if (ch.source === 'empty' || !activeBookId.value) return
  const key = `${activeBookId.value}:${ch.id}`
  const existingIdx = draftRefs.value.findIndex((r) => refKey(r) === key)
  if (existingIdx >= 0) {
    draftRefs.value.splice(existingIdx, 1)
    return
  }
  if (draftRefs.value.length >= MAX_REFS) return
  const bookTitle = activeBook.value?.title || activeBookChapters.value?.title || ''
  draftRefs.value.push({
    bookId: activeBookId.value,
    chapterId: ch.id,
    bookTitle,
    chapterTitle: ch.title,
    focusTags: [],
    customFocus: '',
  })
}

function removeRef(index: number) {
  const item = draftRefs.value[index]
  if (item && excerptTargetKey.value === refKey(item)) {
    closeExcerptPicker()
  }
  draftRefs.value.splice(index, 1)
}

function toggleFocusTag(item: StyleReference, label: string) {
  const idx = item.focusTags.indexOf(label)
  if (idx >= 0) {
    item.focusTags.splice(idx, 1)
  } else if (item.focusTags.length < 6) {
    item.focusTags.push(label)
  }
}

function toggleCustomInput(item: StyleReference) {
  const key = refKey(item)
  customInputOpen.value = {
    ...customInputOpen.value,
    [key]: !customInputOpen.value[key],
  }
}

function splitIntoParagraphs(text: string): ParagraphBlock[] {
  const blocks: ParagraphBlock[] = []
  const re = /[^\n]+/g
  let m: RegExpExecArray | null
  let idx = 0
  while ((m = re.exec(text)) !== null) {
    const trimmed = m[0].trim()
    if (!trimmed) continue
    blocks.push({
      index: idx++,
      start: m.index,
      end: m.index + m[0].length,
      text: trimmed,
    })
  }
  return blocks
}

async function openExcerptPicker(item: StyleReference) {
  const key = refKey(item)
  excerptTargetKey.value = key
  excerptLoading.value = true
  excerptError.value = ''
  excerptPreview.value = null
  excerptParagraphs.value = []
  excerptPickStart.value = null
  excerptPickEnd.value = null
  try {
    const res = await api<ReferenceChapterPreview>(
      `/books/${item.bookId}/chapters/${item.chapterId}/reference-preview`,
    )
    excerptPreview.value = res
    const paras = splitIntoParagraphs(res.text)
    excerptParagraphs.value = paras
    if (
      item.excerptStart !== undefined &&
      item.excerptEnd !== undefined &&
      item.excerptEnd > item.excerptStart
    ) {
      const sIdx = paras.findIndex((p) => p.end > item.excerptStart!)
      let eIdx = -1
      for (let i = paras.length - 1; i >= 0; i--) {
        if (paras[i].start < item.excerptEnd!) {
          eIdx = i
          break
        }
      }
      if (sIdx >= 0 && eIdx >= sIdx) {
        excerptPickStart.value = sIdx
        excerptPickEnd.value = eIdx
      }
    }
  } catch (e: any) {
    excerptError.value = e?.message || '读取章节原文失败'
  } finally {
    excerptLoading.value = false
  }
}

function tapParagraph(idx: number) {
  if (excerptPickStart.value === null) {
    excerptPickStart.value = idx
    excerptPickEnd.value = idx
    return
  }
  if (excerptPickStart.value === idx && excerptPickEnd.value === idx) {
    excerptPickStart.value = null
    excerptPickEnd.value = null
    return
  }
  if (excerptPickEnd.value === excerptPickStart.value) {
    if (idx < excerptPickStart.value) {
      excerptPickEnd.value = excerptPickStart.value
      excerptPickStart.value = idx
    } else {
      excerptPickEnd.value = idx
    }
    return
  }
  // Third tap starts a fresh selection
  excerptPickStart.value = idx
  excerptPickEnd.value = idx
}

function isParagraphSelected(idx: number) {
  if (excerptPickStart.value === null || excerptPickEnd.value === null) return false
  return idx >= excerptPickStart.value && idx <= excerptPickEnd.value
}

const pickedExcerptCharCount = computed(() => {
  if (
    excerptPickStart.value === null ||
    excerptPickEnd.value === null ||
    !excerptPreview.value
  )
    return 0
  const s = excerptParagraphs.value[excerptPickStart.value]?.start ?? 0
  const e = excerptParagraphs.value[excerptPickEnd.value]?.end ?? 0
  return Math.max(0, e - s)
})

function applyExcerptSelection() {
  const item = draftRefs.value.find((r) => refKey(r) === excerptTargetKey.value)
  if (item) {
    if (excerptPickStart.value !== null && excerptPickEnd.value !== null) {
      const start = excerptParagraphs.value[excerptPickStart.value]?.start
      const end = excerptParagraphs.value[excerptPickEnd.value]?.end
      if (start !== undefined && end !== undefined && end > start) {
        item.excerptStart = start
        item.excerptEnd = end
      }
    } else {
      delete item.excerptStart
      delete item.excerptEnd
    }
  }
  closeExcerptPicker()
}

function resetExcerptToFull() {
  excerptPickStart.value = null
  excerptPickEnd.value = null
  applyExcerptSelection()
}

function closeExcerptPicker() {
  excerptTargetKey.value = ''
  excerptPreview.value = null
  excerptParagraphs.value = []
  excerptError.value = ''
}

function clearAll() {
  draftRefs.value = []
  closeExcerptPicker()
}

function submitConfirm() {
  emit('confirm', cloneRefs(draftRefs.value))
}

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      closeExcerptPicker()
      return
    }
    draftRefs.value = cloneRefs(props.modelValue || [])
    customInputOpen.value = {}
    for (const r of draftRefs.value) {
      if (r.customFocus.trim()) {
        customInputOpen.value[refKey(r)] = true
      }
    }
    bookQuery.value = ''
    chapterQuery.value = ''
    mobileTab.value = props.initialTab || (draftRefs.value.length > 0 ? 'selected' : 'books')
    void loadBooks()
  },
)
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="srp-backdrop"
      :class="{ 'is-mobile': isMobile }"
      :data-paper-theme="paperTheme || 'paper'"
      role="dialog"
      aria-modal="true"
      aria-label="选择跨书写作参考章节"
      @click.self="emit('close')"
    >
      <div class="srp-sheet" :class="{ 'is-mobile': isMobile }">
        <!-- Header -->
        <header class="srp-head">
          <div class="srp-head-title">
            <h3>
              <UiIcon name="book" />
              <span>{{ title || '选择写作参考章节（可选）' }}</span>
            </h3>
            <p class="srp-sub">
              {{ subtitle || '仅参考文笔、对白与节奏，自动隔离人物与剧情防串戏；最多选 5 篇。' }}
            </p>
          </div>
          <button
            type="button"
            class="v2-icon-btn srp-close"
            aria-label="关闭选择弹窗"
            @click="emit('close')"
          >
            <UiIcon name="x" />
          </button>
        </header>

        <!-- Mobile Step Tabs -->
        <nav v-if="isMobile && !excerptTargetKey" class="srp-mobile-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            :aria-selected="mobileTab === 'books'"
            :class="{ active: mobileTab === 'books' }"
            @click="mobileTab = 'books'"
          >
            1. 选书 ({{ books.length }})
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="mobileTab === 'chapters'"
            :class="{ active: mobileTab === 'chapters' }"
            @click="mobileTab = 'chapters'"
          >
            2. 选章
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="mobileTab === 'selected'"
            :class="{ active: mobileTab === 'selected' }"
            @click="mobileTab = 'selected'"
          >
            3. 侧重 ({{ draftRefs.length }})
          </button>
        </nav>

        <!-- Excerpt Tap-to-Select Overlay -->
        <div v-if="excerptTargetKey" class="srp-excerpt-pane">
          <div class="srp-excerpt-top">
            <button type="button" class="v2-mini-btn v2-nowrap-btn" @click="closeExcerptPicker">
              <UiIcon name="chevron-left" />返回
            </button>
            <div class="srp-excerpt-meta">
              <strong>{{ excerptPreview?.chapterTitle || '截取参考片段' }}</strong>
              <small>点选起始段与结束段，只带入最想参考的那几段（不选则默认用全章）</small>
            </div>
            <button
              type="button"
              class="v2-mini-btn v2-nowrap-btn"
              @click="resetExcerptToFull"
            >
              用全章
            </button>
          </div>

          <div v-if="excerptLoading" class="srp-empty">正在加载章节正文…</div>
          <div v-else-if="excerptError" class="srp-err">{{ excerptError }}</div>
          <div v-else class="srp-para-list">
            <button
              v-for="p in excerptParagraphs"
              :key="p.index"
              type="button"
              class="srp-para-item"
              :class="{
                selected: isParagraphSelected(p.index),
                edge: p.index === excerptPickStart || p.index === excerptPickEnd,
              }"
              @click="tapParagraph(p.index)"
            >
              <span class="srp-para-num">P{{ p.index + 1 }}</span>
              <span class="srp-para-text">{{ p.text }}</span>
            </button>
          </div>

          <footer class="srp-excerpt-foot">
            <span class="srp-stat">
              <template v-if="excerptPickStart !== null && excerptPickEnd !== null">
                已选 P{{ excerptPickStart + 1 }}–P{{ excerptPickEnd + 1 }}（约 {{ pickedExcerptCharCount.toLocaleString() }} 字）
              </template>
              <template v-else>
                未划定片段（将使用全章，超长自动按段截断）
              </template>
            </span>
            <div class="srp-foot-btns">
              <button type="button" class="v2-mini-btn" @click="closeExcerptPicker">取消</button>
              <button type="button" class="primary v2-mini-btn" @click="applyExcerptSelection">
                <UiIcon name="check" />确定片段
              </button>
            </div>
          </footer>
        </div>

        <!-- Main Picker Body -->
        <template v-else>
          <div class="srp-body" :class="{ 'is-mobile': isMobile }">
            <!-- Column 1: Books -->
            <section
              v-show="!isMobile || mobileTab === 'books'"
              class="srp-col srp-books-col"
              aria-label="书架列表"
            >
              <div class="srp-search-box">
                <UiIcon name="search" />
                <input
                  v-model="bookQuery"
                  type="search"
                  placeholder="搜索书名或题材…"
                  aria-label="搜索书籍"
                />
              </div>
              <div v-if="booksLoading" class="srp-empty">正在读取书架…</div>
              <div v-else-if="booksError" class="srp-err">{{ booksError }}</div>
              <div v-else-if="!sortedBooks.length" class="srp-empty">暂无可选作品</div>
              <div v-else class="srp-book-list">
                <button
                  v-for="b in sortedBooks"
                  :key="b.id"
                  type="button"
                  class="srp-book-item"
                  :class="{ active: b.id === activeBookId }"
                  @click="selectBook(b.id, true)"
                >
                  <div class="srp-book-top">
                    <strong class="srp-book-name">{{ b.title }}</strong>
                    <span v-if="b.id === currentBookId" class="srp-tag-self">本书</span>
                    <span v-if="selectedCountByBook[b.id]" class="srp-count-badge">
                      已选 {{ selectedCountByBook[b.id] }}
                    </span>
                  </div>
                  <div class="srp-book-meta">
                    <span>{{ b.chapterCount }} 章</span>
                    <span>·</span>
                    <span>{{ (b.totalWords || 0).toLocaleString() }} 字</span>
                    <template v-if="b.genre">
                      <span>·</span>
                      <span>{{ b.genre }}</span>
                    </template>
                  </div>
                </button>
              </div>
            </section>

            <!-- Column 2: Chapters of Active Book -->
            <section
              v-show="!isMobile || mobileTab === 'chapters'"
              class="srp-col srp-chapters-col"
              aria-label="章节列表"
            >
              <div class="srp-ch-toolbar">
                <button
                  v-if="isMobile"
                  type="button"
                  class="v2-mini-btn v2-nowrap-btn"
                  @click="mobileTab = 'books'"
                >
                  <UiIcon name="chevron-left" />换书
                </button>
                <div v-if="activeBook" class="srp-active-book-pill">
                  <UiIcon name="book" />
                  <span>{{ activeBook.title }}</span>
                </div>
                <div class="srp-search-box srp-search-inline">
                  <UiIcon name="search" />
                  <input
                    v-model="chapterQuery"
                    type="search"
                    placeholder="按卷名或章名筛选…"
                    aria-label="筛选章节"
                  />
                </div>
              </div>

              <div v-if="chaptersLoading" class="srp-empty">正在读取章节目录…</div>
              <div v-else-if="chaptersError" class="srp-err">{{ chaptersError }}</div>
              <div v-else-if="!groupedChapters.length" class="srp-empty">
                {{ chapterQuery ? '没有匹配的章节' : '这本书还没有章节' }}
              </div>
              <div v-else class="srp-ch-scroll">
                <div v-for="group in groupedChapters" :key="group.volume" class="srp-vol-group">
                  <div class="srp-vol-title">{{ group.volume }}</div>
                  <div class="srp-ch-list">
                    <button
                      v-for="ch in group.chapters"
                      :key="ch.id"
                      type="button"
                      class="srp-ch-item"
                      :class="{
                        selected: selectedKeySet.has(`${activeBookId}:${ch.id}`),
                        disabled:
                          ch.source === 'empty' ||
                          (!selectedKeySet.has(`${activeBookId}:${ch.id}`) &&
                            draftRefs.length >= MAX_REFS),
                      }"
                      :disabled="
                        ch.source === 'empty' ||
                        (!selectedKeySet.has(`${activeBookId}:${ch.id}`) &&
                          draftRefs.length >= MAX_REFS)
                      "
                      @click="toggleChapter(ch)"
                    >
                      <span class="srp-check" aria-hidden="true">
                        <UiIcon
                          v-if="selectedKeySet.has(`${activeBookId}:${ch.id}`)"
                          name="check"
                        />
                      </span>
                      <span class="srp-ch-main">
                        <span class="srp-ch-title">
                          {{ ch.title }}
                          <em v-if="isCurrentEditingChapter(activeBookId, ch.id)" class="srp-cur-tag">当前章</em>
                        </span>
                        <span class="srp-ch-sub">
                          <span class="srp-src-chip" :data-src="ch.source">
                            {{ ch.source === 'revision' ? '定稿' : ch.source === 'draft' ? '草稿' : '空章' }}
                          </span>
                          <span v-if="ch.wordCount > 0">{{ ch.wordCount.toLocaleString() }} 字</span>
                          <span v-else>暂无正文</span>
                        </span>
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            </section>
          </div>

          <!-- Selected References & One-Tap Focus Tags Tray -->
          <section
            v-show="!isMobile || mobileTab === 'selected'"
            class="srp-selected-tray"
            :class="{ 'is-mobile-full': isMobile }"
            aria-label="已选参考与一键侧重配置"
          >
            <div class="srp-tray-head">
              <strong>
                已选参考（{{ draftRefs.length }} / {{ MAX_REFS }}）
              </strong>
              <span class="srp-tray-tip">点一下标签即可指定参考侧重，不点则综合参考</span>
            </div>

            <div v-if="!draftRefs.length" class="srp-tray-empty">
              {{
                isMobile
                  ? '还没选参考章。点上方「1. 选书 / 2. 选章」轻点即可添加，不需要参考也可直接点「完成」。'
                  : '在上方点选任意书的章节即可加入；不选即不使用跨书参考。'
              }}
            </div>

            <div v-else class="srp-selected-list">
              <article
                v-for="(item, idx) in draftRefs"
                :key="refKey(item)"
                class="srp-sel-card"
              >
                <div class="srp-sel-top">
                  <div class="srp-sel-title">
                    <span class="srp-sel-book">{{ item.bookTitle || '参考书' }}</span>
                    <span class="srp-sel-sep">/</span>
                    <strong>{{ item.chapterTitle || '未命名章节' }}</strong>
                    <span
                      v-if="item.excerptStart !== undefined && item.excerptEnd !== undefined"
                      class="srp-excerpt-badge"
                    >
                      片段 {{ (item.excerptEnd - item.excerptStart).toLocaleString() }} 字
                    </span>
                  </div>
                  <div class="srp-sel-ops">
                    <button
                      type="button"
                      class="v2-mini-btn v2-nowrap-btn"
                      title="点选原文段落，只参考精华片段"
                      @click="openExcerptPicker(item)"
                    >
                      <UiIcon name="eye" />{{ item.excerptEnd ? '改片段' : '选片段' }}
                    </button>
                    <button
                      type="button"
                      class="v2-icon-btn v2-danger"
                      title="移除这条参考"
                      aria-label="移除参考"
                      @click="removeRef(idx)"
                    >
                      <UiIcon name="x" />
                    </button>
                  </div>
                </div>

                <!-- One-tap Focus Preset Pills -->
                <div class="srp-preset-row" role="group" aria-label="一键选择参考侧重">
                  <button
                    v-for="preset in STYLE_FOCUS_PRESETS"
                    :key="preset.key"
                    type="button"
                    class="srp-preset-pill"
                    :class="{ active: item.focusTags.includes(preset.label) }"
                    :aria-pressed="item.focusTags.includes(preset.label)"
                    :title="preset.desc"
                    @click="toggleFocusTag(item, preset.label)"
                  >
                    {{ preset.label }}
                  </button>
                  <button
                    type="button"
                    class="srp-preset-pill srp-preset-custom"
                    :class="{ active: customInputOpen[refKey(item)] || Boolean(item.customFocus.trim()) }"
                    @click="toggleCustomInput(item)"
                  >
                    + 自定义
                  </button>
                </div>

                <input
                  v-if="customInputOpen[refKey(item)] || item.customFocus.trim()"
                  v-model="item.customFocus"
                  type="text"
                  maxlength="300"
                  class="srp-custom-input"
                  placeholder="可选：补充一句更具体的侧重（如：重点学开场雨夜的压迫感）"
                  aria-label="自定义参考侧重"
                />
              </article>
            </div>
          </section>

          <!-- Sticky Footer -->
          <footer class="srp-foot">
            <div class="srp-foot-info">
              <span>已选 <strong>{{ draftRefs.length }}</strong> 篇</span>
              <span v-if="estimatedTotalChars > 0" class="srp-foot-chars">
                · 约 {{ estimatedTotalChars.toLocaleString() }} 字
              </span>
            </div>
            <div class="srp-foot-btns">
              <button
                v-if="isMobile && mobileTab !== 'selected' && draftRefs.length > 0"
                type="button"
                class="v2-mini-btn v2-nowrap-btn"
                @click="mobileTab = 'selected'"
              >
                调侧重 ({{ draftRefs.length }})
              </button>
              <button
                v-if="draftRefs.length > 0"
                type="button"
                class="v2-mini-btn v2-nowrap-btn"
                @click="clearAll"
              >
                清空
              </button>
              <button type="button" class="v2-mini-btn v2-nowrap-btn" @click="emit('close')">
                取消
              </button>
              <button type="button" class="primary v2-mini-btn v2-nowrap-btn srp-confirm-btn" @click="submitConfirm">
                <UiIcon name="check" />完成
              </button>
            </div>
          </footer>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.srp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  background: var(--backdrop-strong, rgba(20, 18, 15, 0.56));
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.srp-backdrop.is-mobile {
  align-items: flex-end;
  padding: 0;
}
.srp-sheet {
  width: min(880px, 100%);
  max-height: min(86vh, 780px);
  background: var(--sheet);
  color: var(--ink);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.srp-sheet.is-mobile {
  width: 100%;
  height: 92dvh;
  max-height: 92dvh;
  border-radius: 16px 16px 0 0;
  border-left: none;
  border-right: none;
  border-bottom: none;
}
.srp-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px 12px;
  border-bottom: 1px solid var(--line-soft);
  background: var(--paper);
  flex-shrink: 0;
}
.srp-head-title h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 7px;
}
.srp-sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.45;
}
.srp-close {
  flex-shrink: 0;
}
.srp-mobile-tabs {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
  padding: 8px 12px;
  background: var(--paper);
  border-bottom: 1px solid var(--line-soft);
  flex-shrink: 0;
}
.srp-mobile-tabs button {
  min-height: 36px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--sheet);
  color: var(--ink-soft);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.srp-mobile-tabs button.active {
  background: var(--primary-bg);
  color: var(--primary-ink);
  border-color: var(--primary-border);
}
.srp-body {
  display: grid;
  grid-template-columns: 260px 1fr;
  min-height: 220px;
  flex: 1 1 0;
  overflow: hidden;
  border-bottom: 1px solid var(--line-soft);
}
.srp-body.is-mobile {
  display: flex;
  flex-direction: column;
  border-bottom: none;
}
.srp-col {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.srp-books-col {
  border-right: 1px solid var(--line-soft);
  background: var(--paper);
}
.srp-body.is-mobile .srp-books-col {
  border-right: none;
  flex: 1;
}
.srp-body.is-mobile .srp-chapters-col {
  flex: 1;
}
.srp-search-box {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 10px 10px 8px;
  padding: 0 10px;
  height: 34px;
  border: 1px solid var(--line-input);
  border-radius: 8px;
  background: var(--sheet);
  color: var(--muted);
  flex-shrink: 0;
}
.srp-search-box input {
  width: 100%;
  border: none;
  background: transparent;
  color: var(--ink);
  font-size: 13px;
  outline: none;
  padding: 0;
}
.srp-search-inline {
  margin: 0;
  flex: 1;
  min-width: 120px;
}
.srp-book-list,
.srp-ch-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 4px 10px 12px;
  -webkit-overflow-scrolling: touch;
}
.srp-book-item {
  width: 100%;
  text-align: left;
  padding: 10px 11px;
  margin-bottom: 6px;
  border-radius: 10px;
  border: 1px solid var(--line-soft);
  background: var(--sheet);
  color: var(--ink);
  cursor: pointer;
  transition: border-color 0.12s, background 0.12s;
}
.srp-book-item:hover {
  border-color: var(--line-hover);
  background: var(--hover-soft);
}
.srp-book-item.active {
  border-color: var(--accent);
  background: var(--selected-soft-bg);
}
.srp-book-top {
  display: flex;
  align-items: center;
  gap: 6px;
}
.srp-book-name {
  font-size: 13.5px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}
.srp-tag-self {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--neutral-pill-bg);
  color: var(--neutral-pill-ink);
  flex-shrink: 0;
}
.srp-count-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--info-bg);
  color: var(--info-ink);
  border: 1px solid var(--info-border);
  flex-shrink: 0;
}
.srp-book-meta {
  margin-top: 4px;
  font-size: 12px;
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.srp-ch-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px 8px;
  border-bottom: 1px solid var(--line-soft);
  flex-shrink: 0;
  flex-wrap: wrap;
}
.srp-active-book-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
  max-width: 210px;
}
.srp-active-book-pill span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.srp-vol-group {
  margin-bottom: 10px;
}
.srp-vol-title {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 4px 4px 5px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--muted);
  background: var(--sheet);
}
.srp-ch-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.srp-ch-item {
  width: 100%;
  min-height: 44px;
  display: flex;
  align-items: center;
  gap: 10px;
  text-align: left;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--line-soft);
  background: var(--sheet);
  color: var(--ink);
  cursor: pointer;
  transition: border-color 0.12s, background 0.12s;
}
.srp-ch-item:hover:not(.disabled) {
  border-color: var(--line-hover);
  background: var(--hover-soft);
}
.srp-ch-item.selected {
  border-color: var(--accent);
  background: var(--info-soft-bg);
}
.srp-ch-item.disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.srp-check {
  width: 20px;
  height: 20px;
  border-radius: 6px;
  border: 1.5px solid var(--line-strong);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: var(--sheet);
  color: var(--primary-ink);
}
.srp-ch-item.selected .srp-check {
  background: var(--primary-bg);
  border-color: var(--primary-border);
}
.srp-ch-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.srp-ch-title {
  font-size: 13.5px;
  font-weight: 500;
  line-height: 1.35;
  word-break: break-word;
}
.srp-cur-tag {
  font-style: normal;
  font-size: 11px;
  margin-left: 6px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.srp-ch-sub {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11.5px;
  color: var(--muted);
}
.srp-src-chip {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 11px;
  background: var(--neutral-pill-bg);
  color: var(--neutral-pill-ink);
}
.srp-src-chip[data-src='revision'] {
  background: var(--ok-bg);
  color: var(--ok-ink);
}
.srp-src-chip[data-src='draft'] {
  background: var(--warn-bg);
  color: var(--warn-ink);
}

/* Selected tray + one-tap focus presets */
.srp-selected-tray {
  max-height: 240px;
  overflow-y: auto;
  padding: 10px 14px;
  background: var(--paper);
  flex-shrink: 0;
  -webkit-overflow-scrolling: touch;
}
.srp-selected-tray.is-mobile-full {
  max-height: none;
  flex: 1;
  padding: 12px;
}
.srp-tray-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.srp-tray-head strong {
  font-size: 13px;
}
.srp-tray-tip {
  font-size: 11.5px;
  color: var(--muted);
}
.srp-tray-empty {
  font-size: 12.5px;
  color: var(--muted);
  padding: 10px 4px;
}
.srp-selected-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.srp-sel-card {
  background: var(--sheet);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.srp-sel-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.srp-sel-title {
  font-size: 13px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
}
.srp-sel-book {
  color: var(--muted);
  font-size: 12px;
}
.srp-sel-sep {
  color: var(--muted-weak);
}
.srp-excerpt-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--purple-bg);
  color: var(--purple-ink);
}
.srp-sel-ops {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.srp-preset-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.srp-preset-pill {
  min-height: 30px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--line-input);
  background: var(--paper);
  color: var(--ink-soft);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.12s;
}
.srp-sheet.is-mobile .srp-preset-pill {
  min-height: 36px;
  padding: 6px 12px;
  font-size: 12.5px;
}
.srp-preset-pill:hover {
  border-color: var(--accent);
  color: var(--ink);
}
.srp-preset-pill.active {
  background: var(--info-bg);
  color: var(--info-ink);
  border-color: var(--accent);
  font-weight: 600;
}
.srp-preset-custom {
  border-style: dashed;
}
.srp-custom-input {
  width: 100%;
  padding: 7px 10px;
  border: 1px solid var(--line-input);
  border-radius: 8px;
  background: var(--sheet);
  color: var(--ink);
  font-size: 12.5px;
}

/* Excerpt paragraph selector */
.srp-excerpt-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.srp-excerpt-top {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--line-soft);
  background: var(--paper);
  flex-shrink: 0;
}
.srp-excerpt-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.srp-excerpt-meta strong {
  font-size: 13.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.srp-excerpt-meta small {
  font-size: 11.5px;
  color: var(--muted);
}
.srp-para-list {
  flex: 1;
  overflow-y: auto;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  -webkit-overflow-scrolling: touch;
}
.srp-para-item {
  width: 100%;
  text-align: left;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid var(--line-soft);
  background: var(--sheet);
  color: var(--ink);
  font-size: 13px;
  line-height: 1.6;
  cursor: pointer;
}
.srp-para-item.selected {
  background: var(--info-soft-bg);
  border-color: var(--info-border);
}
.srp-para-item.edge {
  border-color: var(--accent);
  box-shadow: inset 3px 0 0 var(--accent);
}
.srp-para-num {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--muted);
  flex-shrink: 0;
  padding-top: 2px;
}
.srp-para-text {
  flex: 1;
  word-break: break-word;
}
.srp-excerpt-foot,
.srp-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 16px;
  padding-bottom: calc(10px + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--line-soft);
  background: var(--sheet);
  flex-shrink: 0;
  flex-wrap: wrap;
}
.srp-foot-info,
.srp-stat {
  font-size: 12.5px;
  color: var(--ink-soft);
}
.srp-foot-chars {
  color: var(--muted);
}
.srp-foot-btns {
  display: flex;
  align-items: center;
  gap: 8px;
}
.srp-sheet.is-mobile .srp-confirm-btn {
  min-height: 38px;
  padding: 0 16px;
}
.srp-empty {
  padding: 24px 14px;
  text-align: center;
  font-size: 13px;
  color: var(--muted);
}
.srp-err {
  margin: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--err-bg);
  color: var(--err-ink);
  font-size: 12.5px;
}
</style>
