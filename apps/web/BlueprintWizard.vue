<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { api, type Book, type WorkflowGraph } from './client'
import UiIcon from './UiIcon.vue'
import WorkflowTraceCard from './WorkflowTraceCard.vue'

const props = defineProps<{
  book: Book
}>()

const emit = defineEmits<{
  updated: []
  openChapter: [cid: string]
  close: []
}>()

const masterOutline = ref(props.book.notes.outline || '')
const volumeCount = ref(Math.max(1, props.book.volumes.length || 3))
const chapterCount = ref(Math.max(10, props.book.chapters.length || 30))
const genre = ref(props.book.meta.genre || '')
const chapterTargetWords = ref(props.book.meta.chapterTargetWords || 3000)
const styleText = ref(props.book.notes.style || '')
const batchSize = ref(12)
const generateOutlines = ref(true)
const overwriteExisting = ref(false)
const submitting = ref(false)
const error = ref('')
const notice = ref('')
const activeGraphId = ref('')

watch(
  () => props.book.id,
  () => {
    masterOutline.value = props.book.notes.outline || ''
    genre.value = props.book.meta.genre || ''
    chapterTargetWords.value = props.book.meta.chapterTargetWords || 3000
    styleText.value = props.book.notes.style || ''
  },
)

const volumeGroups = computed(() => {
  const map = new Map<string, { name: string; summary: string; chapters: typeof props.book.chapters }>()
  for (const v of props.book.volumes) {
    map.set(v.name, { name: v.name, summary: v.summary, chapters: [] })
  }
  for (const ch of props.book.chapters) {
    if (!map.has(ch.volume)) map.set(ch.volume, { name: ch.volume, summary: '', chapters: [] })
    map.get(ch.volume)!.chapters.push(ch)
  }
  return [...map.values()]
})

async function startBlueprint() {
  if (!masterOutline.value.trim()) {
    error.value = '请先粘贴或填写故事总大纲'
    return
  }
  error.value = ''
  notice.value = ''
  submitting.value = true
  try {
    const res = await api<{ graphId: string }>(`/books/${props.book.id}/blueprint/generate`, 'POST', {
      masterOutline: masterOutline.value,
      volumeCount: Number(volumeCount.value) || 3,
      chapterCount: Number(chapterCount.value) || 30,
      genre: genre.value.trim(),
      chapterTargetWords: Number(chapterTargetWords.value) || 0,
      style: styleText.value,
      batchSize: Number(batchSize.value) || 12,
      generateOutlines: generateOutlines.value,
      overwriteExisting: overwriteExisting.value,
    })
    activeGraphId.value = res.graphId
  } catch (e: any) {
    error.value = e?.message || '立项蓝图启动失败'
  } finally {
    submitting.value = false
  }
}

async function generateVolumeOutlines(volumeName: string) {
  error.value = ''
  notice.value = ''
  submitting.value = true
  try {
    const res = await api<{ graphId: string }>(`/books/${props.book.id}/blueprint/outlines`, 'POST', {
      volumeName,
      batchSize: Number(batchSize.value) || 12,
      overwriteExisting: false,
    })
    activeGraphId.value = res.graphId
  } catch (e: any) {
    error.value = e?.message || '批量补齐小纲失败'
  } finally {
    submitting.value = false
  }
}

function onGraphDone(g: WorkflowGraph) {
  emit('updated')
  if (g.kind === 'blueprint') {
    const bp = g.summary?.blueprint || {}
    const ol = g.summary?.outlines || {}
    notice.value = `立项蓝图已完成：共建立 ${bp.volumesCreated ?? 0} 卷、${bp.chaptersCreated ?? 0} 章，自动生成 ${ol.generatedCount ?? 0} 章小纲。`
  } else {
    notice.value = `批量小纲生成完成：新增 ${g.summary?.generated ?? 0} 章小纲，已保护 ${g.summary?.skippedLocked ?? 0} 章既有/已动笔章节。`
  }
}

function onGraphFailed(g: WorkflowGraph) {
  error.value = g.summary?.error || '蓝图生成任务未能完成，请检查模型配置后重试'
}
</script>

<template>
  <section class="v2-blueprint" aria-label="立项蓝图向导">
    <header class="v2-section-head">
      <div>
        <h3>阶段 1 · 立项蓝图向导</h3>
        <p class="v2-sub">
          提供故事总大纲、卷数与章目数，主编拆解分卷锚点与章目，策划按「卷锚点先行 + 卷内分批接力 + 跨卷并行」批量撰写每章小纲。
        </p>
      </div>
      <button type="button" @click="emit('close')">返回</button>
    </header>

    <div v-if="error" class="v2-banner v2-banner-err" role="alert">{{ error }}</div>
    <div v-if="notice" class="v2-banner v2-banner-ok" role="status">{{ notice }}</div>

    <div class="v2-blueprint-grid">
      <div class="v2-card">
        <label class="v2-field">
          <span>故事总大纲</span>
          <textarea
            v-model="masterOutline"
            rows="9"
            placeholder="粘贴你的完整故事梗概、核心人物、主线冲突与结局走向…"
            aria-label="立项故事总大纲"
          />
        </label>

        <div class="v2-form-row">
          <label class="v2-field">
            <span>期望卷数</span>
            <input v-model.number="volumeCount" type="number" min="1" max="30" aria-label="期望卷数" />
          </label>
          <label class="v2-field">
            <span>期望总章数</span>
            <input v-model.number="chapterCount" type="number" min="1" max="500" aria-label="期望总章数" />
          </label>
          <label class="v2-field">
            <span>单章基准字数</span>
            <input v-model.number="chapterTargetWords" type="number" min="0" max="50000" step="200" aria-label="立项单章基准字数" />
          </label>
        </div>

        <div class="v2-form-row">
          <label class="v2-field">
            <span>题材 / 类型（可选）</span>
            <input v-model="genre" type="text" placeholder="如：历史悬疑、东方奇幻" aria-label="立项题材" />
          </label>
          <label class="v2-field">
            <span>每批接力章数（5–15）</span>
            <input v-model.number="batchSize" type="number" min="5" max="15" />
          </label>
        </div>

        <label class="v2-field">
          <span>文风要求（可选，将同步至作品文风）</span>
          <textarea v-model="styleText" rows="2" placeholder="如：克制冷峻，短句推进，重动作与潜台词，少用抒情旁白" />
        </label>

        <div class="v2-check-row">
          <label><input v-model="generateOutlines" type="checkbox" /> 拆卷建章后立即分批生成每章小纲</label>
          <label><input v-model="overwriteExisting" type="checkbox" /> 允许覆盖未起草章节的旧小纲（绝不覆盖已起草/定稿章节）</label>
        </div>

        <div class="v2-actions-bar">
          <button type="button" class="primary" :disabled="submitting" @click="startBlueprint">
            <UiIcon name="spark" />{{ submitting ? '正在启动蓝图编排…' : '开始生成全书立项蓝图' }}
          </button>
        </div>
      </div>

      <div class="v2-blueprint-side">
        <WorkflowTraceCard
          v-if="activeGraphId"
          :book-id="book.id"
          :graph-id="activeGraphId"
          @done="onGraphDone"
          @failed="onGraphFailed"
        />

        <div class="v2-card">
          <div class="v2-card-title">
            <span>当前全书蓝图（{{ volumeGroups.length }} 卷 · {{ book.chapters.length }} 章）</span>
          </div>
          <p v-if="!volumeGroups.length" class="v2-empty">尚未建立卷章结构，请在左侧填写总大纲并点击生成。</p>
          <div v-else class="v2-vol-list">
            <article v-for="vol in volumeGroups" :key="vol.name" class="v2-vol-item">
              <div class="v2-vol-head">
                <strong>{{ vol.name }}</strong>
                <span class="v2-muted">{{ vol.chapters.length }} 章</span>
                <button
                  type="button"
                  class="v2-mini-btn"
                  :disabled="submitting"
                  @click="generateVolumeOutlines(vol.name)"
                >
                  补齐本卷小纲
                </button>
              </div>
              <p v-if="vol.summary" class="v2-vol-summary">{{ vol.summary }}</p>
              <div class="v2-ch-chips">
                <button
                  v-for="ch in vol.chapters"
                  :key="ch.id"
                  type="button"
                  class="v2-ch-chip"
                  :class="{ 'has-outline': ch.hasOutline }"
                  @click="emit('openChapter', ch.id)"
                >
                  <span>{{ ch.title }}</span>
                  <span v-if="ch.hasOutline" class="v2-dot-ok" title="已有小纲">●</span>
                </button>
              </div>
            </article>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style>
/* Blueprint Wizard */
.v2-blueprint {
  display: grid;
  gap: 14px;
}
.v2-section-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.v2-section-head h3 {
  margin: 0 0 4px;
}
.v2-sub {
  margin: 0;
  color: var(--muted);
  font-size: 0.88rem;
}
.v2-blueprint-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
@media (max-width: 960px) {
  .v2-blueprint-grid {
    grid-template-columns: 1fr;
  }
}
.v2-form-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: 10px;
}
.v2-check-row {
  display: grid;
  gap: 8px;
  margin: 8px 0 14px;
  font-size: 0.85rem;
}
.v2-check-row label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  cursor: pointer;
  line-height: 1.45;
}
.v2-blueprint-side {
  display: grid;
  gap: 12px;
}
.v2-vol-list {
  display: grid;
  gap: 10px;
  max-height: 520px;
  overflow-y: auto;
}
.v2-vol-item {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--paper);
}
.v2-vol-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.v2-vol-head .v2-mini-btn {
  margin-left: auto;
}
.v2-vol-summary {
  margin: 6px 0;
  font-size: 0.83rem;
  color: var(--muted);
  white-space: pre-line;
}
.v2-ch-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.v2-ch-chip {
  font-size: 0.78rem;
  padding: 3px 8px;
  border-radius: 999px;
}
.v2-ch-chip.has-outline {
  border-color: var(--ok-border);
  background: var(--ok-soft-bg);
}
.v2-dot-ok {
  color: var(--ok-dot);
  font-size: 10px;
}
</style>
