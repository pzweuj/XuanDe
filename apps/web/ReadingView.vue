<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Book, Chapter, Detail } from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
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
  exit: []
  'exit-to-write': []
}>()

const tocOpen = ref(false)
const showAppearance = ref(false)
const readingIndent = ref(localStorage.getItem('xuande.readingIndent') !== '0')
const scrollRef = ref<HTMLElement | null>(null)
const tocListRef = ref<HTMLElement | null>(null)

watch(readingIndent, (v) => {
  localStorage.setItem('xuande.readingIndent', v ? '1' : '0')
})

interface ReadingBlock {
  text: string
  divider: boolean
}

const paragraphs = computed<ReadingBlock[]>(() => {
  if (!props.text.trim()) return []
  const lines = props.text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: ReadingBlock[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const divider = /^[-—*·•=_~]{2,}$/.test(trimmed.replace(/\s+/g, ''))
    const content = divider
      ? trimmed
      : readingIndent.value
        ? line.replace(/^[\s\u3000]+/, '').trimEnd()
        : line.trimEnd()
    blocks.push({ text: content, divider })
  }
  return blocks
})

watch(
  () => props.detail.id,
  () => {
    tocOpen.value = false
    nextTick(() => {
      if (scrollRef.value) scrollRef.value.scrollTop = 0
    })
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
    emit('exit')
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
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown)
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
          @click="emit('exit')"
        >
          <UiIcon name="minimize" />
          <span>退出阅读</span>
        </button>
      </div>
    </header>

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

    <div ref="scrollRef" class="reading-scroll">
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
