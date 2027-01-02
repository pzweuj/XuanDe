<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Book, Chapter, Detail } from './client'
import { prosePosition, type ProsePosition } from './textarea-caret'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  entry?: { chapterId: string; position: ProsePosition }
  book: Book
  detail: Detail
  text: string
  chapterIndex: number
  prevChapter?: Chapter
  nextChapter?: Chapter
  volumeGroups: Array<{ name: string; chapters: Chapter[] }>
  paperTheme: 'paper' | 'sepia' | 'night'
  fontSize: number
  wordCount: number
  message?: string
  suspended?: boolean
}>()

const emit = defineEmits<{
  'select-chapter': [id: string]
  'update:paperTheme': [value: 'paper' | 'sepia' | 'night']
  'update:fontSize': [value: number]
  exit: [position: ProsePosition]
  'exit-to-write': []
}>()

const tocOpen = ref(false)
const showAppearance = ref(false)
const readingIndent = ref(
  (() => {
    try {
      return localStorage.getItem('xuande.readingIndent') !== '0'
    } catch {
      return true
    }
  })(),
)
const scrollRef = ref<HTMLElement | null>(null)
const tocListRef = ref<HTMLElement | null>(null)
const readProgress = ref(0)

watch(readingIndent, (v) => {
  try {
    localStorage.setItem('xuande.readingIndent', v ? '1' : '0')
  } catch {
    // ignore storage quota errors
  }
})

function scrollMemoryKey(chapterId: string) {
  return `xuande.readScroll.${props.book.id}.${chapterId}`
}

let scrollRaf = 0
function updateReadProgress() {
  const el = scrollRef.value
  if (!el) {
    readProgress.value = 0
    return
  }
  const max = Math.max(0, el.scrollHeight - el.clientHeight)
  readProgress.value = max <= 0 ? 100 : Math.min(100, Math.max(0, Math.round((el.scrollTop / max) * 100)))
  try {
    sessionStorage.setItem(scrollMemoryKey(props.detail.id), String(Math.round(el.scrollTop)))
  } catch {
    // ignore
  }
}

function onReadingScroll() {
  if (scrollRaf) return
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0
    updateReadProgress()
  })
}

let initialScroll: number | undefined
function exitReading() {
  const el = scrollRef.value
  if (!el) return
  updateReadProgress()
  const entry = props.entry
  emit('exit', entry && entry.chapterId === props.detail.id && el.scrollTop === initialScroll
    ? entry.position : prosePosition(el))
}

function restoreChapterScroll(chapterId: string, position?: ProsePosition) {
  initialScroll = undefined
  nextTick(() => {
    const el = scrollRef.value
    if (!el) return
    if (position) {
      prosePosition(el, position)
      initialScroll = el.scrollTop
      updateReadProgress()
      return
    }
    let saved = 0
    try {
      saved = Number(sessionStorage.getItem(scrollMemoryKey(chapterId)) || '0')
    } catch {
      saved = 0
    }
    el.scrollTop = Number.isFinite(saved) && saved > 0 ? saved : 0
    updateReadProgress()
  })
}

interface ReadingBlock {
  text: string
  start: number
  divider: boolean
}

const paragraphs = computed<ReadingBlock[]>(() => {
  if (!props.text.trim()) return []
  const lines = props.text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: ReadingBlock[] = []
  let offset = 0
  for (const line of lines) {
    const lineStart = offset
    offset += line.length + 1
    const trimmed = line.trim()
    if (!trimmed) continue
    const divider = /^[-—*·•=_~]{2,}$/.test(trimmed.replace(/\s+/g, ''))
    const content = divider
      ? trimmed
      : readingIndent.value
        ? line.replace(/^[\s\u3000]+/, '').trimEnd()
        : line.trimEnd()
    blocks.push({ text: content, divider, start: lineStart + line.indexOf(content) })
  }
  return blocks
})

watch(
  () => props.detail.id,
  (id) => {
    tocOpen.value = false
    restoreChapterScroll(id)
  },
)

function scrollTocToCurrent() {
  nextTick(() => {
    const container = tocListRef.value
    if (!container) return
    const active = container.querySelector<HTMLButtonElement>('button.reading-toc-item.selected')
    if (!active) return
    const cRect = container.getBoundingClientRect()
    const iRect = active.getBoundingClientRect()
    if (cRect.height <= 0 || iRect.height <= 0) return
    const nextTop =
      container.scrollTop + (iRect.top - cRect.top) - (container.clientHeight - iRect.height) / 2
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
    container.scrollTop = Math.max(0, Math.min(maxScroll, Math.round(nextTop)))
  })
}

watch(tocOpen, (open) => {
  if (open) {
    showAppearance.value = false
    scrollTocToCurrent()
  }
})

function selectChapter(id: string) {
  tocOpen.value = false
  if (id === props.detail.id) return
  emit('select-chapter', id)
}

function handleKeydown(e: KeyboardEvent) {
  if (props.suspended || e.defaultPrevented) return
  if (e.key === 'Escape') {
    if (tocOpen.value) {
      e.preventDefault()
      tocOpen.value = false
      return
    }
    if (showAppearance.value) {
      e.preventDefault()
      showAppearance.value = false
      return
    }
    e.preventDefault()
    exitReading()
    return
  }
  if (tocOpen.value || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  const target = e.target as HTMLElement | null
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
    return
  }
  const sel = window.getSelection?.()
  if (sel && !sel.isCollapsed) return
  if (e.key === 'ArrowLeft' && props.prevChapter) {
    e.preventDefault()
    emit('select-chapter', props.prevChapter.id)
  } else if (e.key === 'ArrowRight' && props.nextChapter) {
    e.preventDefault()
    emit('select-chapter', props.nextChapter.id)
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeydown)
  restoreChapterScroll(props.detail.id, props.entry?.chapterId === props.detail.id ? props.entry.position : undefined)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown)
  if (scrollRaf) cancelAnimationFrame(scrollRaf)
})
</script>

<template>
  <div class="reading-view">
    <header class="reading-bar" aria-label="阅读模式栏">
      <div class="reading-bar-left">
        <button
          type="button"
          class="reading-bar-btn"
          :class="{ active: tocOpen }"
          aria-label="章节目录"
          :aria-expanded="tocOpen"
          title="打开章节目录"
          @click="tocOpen = !tocOpen"
        >
          <UiIcon name="menu" />
          <span class="reading-btn-label">目录</span>
        </button>
        <div class="reading-bar-crumb">
          <strong class="reading-book-title">{{ book.title }}</strong>
          <span v-if="chapterIndex >= 0" class="reading-chapter-pos">
            第 {{ chapterIndex + 1 }}/{{ book.chapters.length }} 章
          </span>
        </div>
      </div>

      <div class="reading-bar-right">
        <div class="reading-step-group">
          <button
            type="button"
            class="reading-bar-icon-btn"
            :disabled="!prevChapter"
            :title="prevChapter ? `上一章：${prevChapter.title}` : '已是第一章'"
            aria-label="上一章"
            @click="prevChapter && selectChapter(prevChapter.id)"
          >
            <UiIcon name="chevron-left" />
          </button>
          <button
            type="button"
            class="reading-bar-icon-btn"
            :disabled="!nextChapter"
            :title="nextChapter ? `下一章：${nextChapter.title}` : '已是最后一章'"
            aria-label="下一章"
            @click="nextChapter && selectChapter(nextChapter.id)"
          >
            <UiIcon name="chevron-right" />
          </button>
        </div>

        <button
          type="button"
          class="reading-bar-btn"
          :class="{ active: showAppearance }"
          aria-label="阅读排版"
          :aria-expanded="showAppearance"
          title="纸面风格、字号与首行缩进"
          @click="showAppearance = !showAppearance"
        >
          <UiIcon name="sliders" />
          <span class="reading-btn-label">排版</span>
        </button>

        <button
          type="button"
          class="reading-exit-btn"
          aria-label="退出阅读模式"
          title="退出阅读模式并返回编辑 (Esc)"
          @click="exitReading()"
        >
          <UiIcon name="minimize" />
          <span>退出阅读</span>
        </button>
      </div>
    </header>

    <div class="reading-progress-track" aria-hidden="true">
      <div class="reading-progress-fill" :style="{ width: readProgress + '%' }"></div>
    </div>

    <div v-if="showAppearance" class="appearance-bar reading-appearance-bar" aria-label="阅读排版设置">
      <div class="app-opt">
        <span>纸面风格</span>
        <button
          type="button"
          :class="{ active: paperTheme === 'paper' }"
          @click="emit('update:paperTheme', 'paper')"
        >
          宣纸
        </button>
        <button
          type="button"
          :class="{ active: paperTheme === 'sepia' }"
          @click="emit('update:paperTheme', 'sepia')"
        >
          松烟
        </button>
        <button
          type="button"
          :class="{ active: paperTheme === 'night' }"
          @click="emit('update:paperTheme', 'night')"
        >
          夜灯
        </button>
      </div>
      <div class="app-opt">
        <span>字号</span>
        <button type="button" :class="{ active: fontSize === 16 }" @click="emit('update:fontSize', 16)">小</button>
        <button type="button" :class="{ active: fontSize === 18 }" @click="emit('update:fontSize', 18)">中</button>
        <button type="button" :class="{ active: fontSize === 20 }" @click="emit('update:fontSize', 20)">大</button>
        <button type="button" :class="{ active: fontSize === 22 }" @click="emit('update:fontSize', 22)">特大</button>
      </div>
      <div class="app-opt">
        <span>首行缩进</span>
        <button type="button" :class="{ active: readingIndent }" @click="readingIndent = true">开启</button>
        <button type="button" :class="{ active: !readingIndent }" @click="readingIndent = false">关闭</button>
      </div>
    </div>

    <div ref="scrollRef" class="reading-scroll" @scroll.passive="onReadingScroll">
      <article :key="detail.id" class="reading-article" aria-label="阅读模式正文">
        <header class="reading-header">
          <div class="reading-meta">
            <span>{{ detail.volume }}</span>
            <span aria-hidden="true">·</span>
            <span>{{ wordCount.toLocaleString() }} 字</span>
          </div>
          <h1>{{ detail.title }}</h1>
        </header>

        <div
          v-if="paragraphs.length"
          class="reading-prose"
          :class="{ 'is-indented': readingIndent }"
          :style="{ fontSize: fontSize + 'px' }"
        >
          <p
            v-for="(block, idx) in paragraphs"
            :key="idx"
            :data-seg-start="block.start"
            :class="{ 'reading-divider': block.divider }"
          >
            {{ block.text }}
          </p>
        </div>

        <div v-else class="reading-empty">
          <p>本章暂无正文内容。</p>
          <button type="button" class="reading-empty-btn" @click="emit('exit-to-write')">
            返回编辑并开始写作
          </button>
        </div>

        <nav class="reading-chapter-footer" aria-label="章节翻页">
          <button
            v-if="prevChapter"
            type="button"
            class="reading-pager-btn reading-pager-prev"
            @click="selectChapter(prevChapter.id)"
          >
            <UiIcon name="chevron-left" />
            <span class="reading-pager-copy">
              <small>上一章</small>
              <strong>{{ prevChapter.title }}</strong>
            </span>
          </button>
          <span v-else class="reading-pager-edge">已是第一章</span>

          <span v-if="chapterIndex >= 0" class="reading-pager-pos">
            {{ chapterIndex + 1 }} / {{ book.chapters.length }}
          </span>

          <button
            v-if="nextChapter"
            type="button"
            class="reading-pager-btn reading-pager-next"
            @click="selectChapter(nextChapter.id)"
          >
            <span class="reading-pager-copy">
              <small>下一章</small>
              <strong>{{ nextChapter.title }}</strong>
            </span>
            <UiIcon name="chevron-right" />
          </button>
          <span v-else class="reading-pager-edge">已是最后一章</span>
        </nav>
      </article>
    </div>

    <div
      v-if="tocOpen"
      class="reading-toc-backdrop"
      aria-hidden="true"
      @click="tocOpen = false"
    ></div>

    <aside
      v-if="tocOpen"
      class="reading-toc-drawer"
      role="dialog"
      aria-modal="false"
      aria-label="阅读目录"
    >
      <header class="reading-toc-head">
        <div class="reading-toc-title">
          <strong>{{ book.title }}</strong>
          <small>共 {{ book.chapters.length }} 章</small>
        </div>
        <button
          type="button"
          class="reading-bar-icon-btn"
          aria-label="关闭目录"
          @click="tocOpen = false"
        >
          <UiIcon name="x" />
        </button>
      </header>
      <div ref="tocListRef" class="reading-toc-list">
        <div v-for="group in volumeGroups" :key="group.name" class="reading-toc-volume">
          <h4>{{ group.name }}</h4>
          <button
            v-for="ch in group.chapters"
            :key="ch.id"
            type="button"
            class="reading-toc-item"
            :class="{ selected: ch.id === detail.id }"
            @click="selectChapter(ch.id)"
          >
            <span class="reading-toc-name">{{ ch.title }}</span>
            <small v-if="ch.wordCount" class="reading-toc-wc">{{ ch.wordCount.toLocaleString() }} 字</small>
          </button>
        </div>
      </div>
    </aside>

    <span v-if="message" class="reading-toast" role="status">{{ message }}</span>
  </div>
</template>

<style scoped>
.reading-view {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.reading-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex: none;
  min-height: 48px;
  padding: env(safe-area-inset-top, 0px) 18px 0;
  border-bottom: 1px solid var(--line);
  background: var(--sheet);
  color: var(--muted);
  font-size: 13px;
}
.reading-progress-track {
  height: 2px;
  width: 100%;
  background: transparent;
  flex: none;
  overflow: hidden;
}
.reading-progress-fill {
  height: 100%;
  background: var(--accent);
  opacity: 0.72;
  transition: width 0.12s ease-out;
}
.reading-bar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1;
}
.reading-bar-crumb {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.reading-book-title {
  color: var(--ink);
  font-weight: 600;
  font-size: 13.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.reading-chapter-pos {
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
  flex: none;
}
.reading-bar-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.reading-step-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.reading-bar-btn,
.reading-bar-icon-btn,
.reading-exit-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 32px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--paper);
  color: var(--ink);
  font-size: 12.5px;
  white-space: nowrap;
  flex: none;
}
.reading-bar-icon-btn {
  width: 32px;
  padding: 0;
}
.reading-bar-btn .ui-icon,
.reading-bar-icon-btn .ui-icon,
.reading-exit-btn .ui-icon {
  width: 14px;
  height: 14px;
}
.reading-bar-btn:hover:not(:disabled),
.reading-bar-icon-btn:hover:not(:disabled),
.reading-exit-btn:hover:not(:disabled) {
  background: var(--hover-bg);
  border-color: var(--line-strong);
}
.reading-bar-btn.active {
  background: var(--info-bg);
  border-color: var(--info-border);
  color: var(--info-ink);
}
.reading-exit-btn {
  background: var(--primary-bg);
  border-color: var(--primary-border);
  color: var(--primary-ink);
  font-weight: 500;
}
.reading-exit-btn:hover:not(:disabled) {
  background: var(--primary-hover);
  border-color: var(--primary-hover);
  color: var(--primary-ink);
}

.reading-appearance-bar {
  justify-content: center;
}

.reading-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
}
.reading-article {
  width: min(100%, 760px);
  margin-inline: auto;
  padding: clamp(1.6rem, 4.2vw, 3.4rem) clamp(1.25rem, 5vw, 2.8rem) calc(3.8rem + env(safe-area-inset-bottom, 0px));
}
.reading-header {
  padding-bottom: 1.25rem;
  margin-bottom: 1.75rem;
  border-bottom: 1px solid var(--line);
}
.reading-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--muted);
  margin-bottom: 8px;
}
.reading-header h1 {
  margin: 0;
  font-family: var(--font-serif);
  font-size: clamp(1.45rem, 2.8vw, 1.95rem);
  font-weight: 600;
  line-height: 1.4;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.reading-prose {
  font-family: var(--font-serif);
  line-height: 2.08;
  letter-spacing: 0.03em;
  color: var(--ink);
  word-break: break-word;
}
.reading-prose p {
  margin: 0 0 1.05em;
  white-space: pre-wrap;
}
.reading-prose.is-indented p:not(.reading-divider) {
  text-indent: 2em;
}
.reading-prose p.reading-divider {
  text-align: center;
  text-indent: 0;
  color: var(--muted);
  letter-spacing: 0.35em;
  margin: 1.5em 0;
}
.reading-empty {
  padding: 3rem 1rem;
  text-align: center;
  color: var(--muted);
}
.reading-empty p {
  margin: 0 0 1rem;
  font-size: 15px;
}
.reading-empty-btn {
  padding: 7px 16px;
  border-radius: 7px;
  background: var(--primary-bg);
  border: 1px solid var(--primary-border);
  color: var(--primary-ink);
  font-size: 13px;
}
.reading-empty-btn:hover {
  background: var(--primary-hover);
}

.reading-chapter-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 3rem;
  padding-top: 1.5rem;
  border-top: 1px solid var(--line);
}
.reading-pager-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 44%;
  padding: 10px 14px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--paper);
  color: var(--ink);
  text-align: left;
}
.reading-pager-btn:hover {
  background: var(--hover-bg);
  border-color: var(--line-strong);
}
.reading-pager-btn .ui-icon {
  width: 16px;
  height: 16px;
  color: var(--muted);
  flex: none;
}
.reading-pager-next {
  text-align: right;
  margin-left: auto;
}
.reading-pager-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 2px;
}
.reading-pager-copy small {
  font-size: 11px;
  color: var(--muted);
}
.reading-pager-copy strong {
  font-size: 13px;
  font-weight: 550;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.reading-pager-edge {
  font-size: 12.5px;
  color: var(--muted);
  padding: 10px 4px;
}
.reading-pager-pos {
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
  flex: none;
}

.reading-toc-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: rgba(15, 17, 20, 0.36);
}
.reading-toc-drawer {
  position: fixed;
  top: 0;
  left: 0;
  bottom: 0;
  z-index: 45;
  width: min(320px, 84vw);
  display: flex;
  flex-direction: column;
  background: var(--sheet);
  color: var(--ink);
  border-right: 1px solid var(--line);
  box-shadow: var(--shadow-md);
}
.reading-toc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: calc(12px + env(safe-area-inset-top, 0px)) 14px 12px 16px;
  border-bottom: 1px solid var(--line);
  flex: none;
}
.reading-toc-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.reading-toc-title strong {
  font-size: 14px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.reading-toc-title small {
  font-size: 11.5px;
  color: var(--muted);
}
.reading-toc-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 10px calc(16px + env(safe-area-inset-bottom, 0px));
}
.reading-toc-volume {
  margin-bottom: 12px;
}
.reading-toc-volume h4 {
  margin: 0 0 6px;
  padding: 4px 8px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--muted);
  letter-spacing: 0.02em;
}
.reading-toc-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink);
  font-size: 13px;
  text-align: left;
}
.reading-toc-item:hover {
  background: var(--hover-bg);
}
.reading-toc-item.selected {
  background: var(--info-bg);
  border-color: var(--info-border);
  color: var(--info-ink);
  font-weight: 600;
}
.reading-toc-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.reading-toc-wc {
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  flex: none;
}

.reading-toast {
  position: fixed;
  left: 50%;
  bottom: calc(18px + env(safe-area-inset-bottom, 0px));
  transform: translateX(-50%);
  z-index: 30;
  padding: 6px 14px;
  border-radius: 99px;
  background: var(--toast-bg);
  color: var(--toast-ink);
  border: 1px solid var(--toast-border);
  font-size: 12.5px;
  box-shadow: var(--shadow-md);
  pointer-events: none;
}

/* Night Paper Theme Overrides for Reading Mode */
:global(.editor[data-paper-theme='night']) .reading-appearance-bar {
  background: #212429;
  border-color: #2d3137;
  color: #b7bec7;
}
:global(.editor[data-paper-theme='night']) .reading-appearance-bar button.active {
  background: rgba(96, 165, 250, 0.22);
  border-color: rgba(125, 185, 245, 0.6);
  color: #e6f2ff;
}
:global(.editor[data-paper-theme='night']) .reading-toc-drawer {
  background: #1e2126;
}

@media (max-width: 850px) {
  .reading-bar {
    min-height: 44px;
    padding: env(safe-area-inset-top, 0px) 10px 0;
    gap: 6px;
  }
  .reading-bar-left {
    gap: 6px;
  }
  .reading-bar-btn,
  .reading-bar-icon-btn,
  .reading-exit-btn {
    height: 30px;
    padding: 0 8px;
    font-size: 12px;
  }
  .reading-bar-icon-btn {
    width: 30px;
    padding: 0;
  }
  .reading-chapter-footer {
    flex-wrap: wrap;
    gap: 10px;
  }
  .reading-pager-btn {
    max-width: 100%;
    flex: 1 1 42%;
    padding: 9px 11px;
  }
  .reading-pager-pos {
    order: 3;
    width: 100%;
    text-align: center;
  }
}

@media (max-width: 520px) {
  .reading-bar .reading-btn-label,
  .reading-bar .reading-chapter-pos {
    display: none;
  }
  .reading-bar .reading-bar-btn {
    width: 30px;
    padding: 0;
  }
}
</style>
