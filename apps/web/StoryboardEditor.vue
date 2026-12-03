<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  api,
  clientId,
  type ChapterStoryboard,
  type Scene,
  type StoryboardBeat,
} from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  bookId: string
  chapterId: string
  chapterTitle: string
  outline: string
  storyboard?: ChapterStoryboard
  scenes: Scene[]
  generating?: boolean
  readonly?: boolean
}>()

const emit = defineEmits<{
  saved: [sb: ChapterStoryboard]
  outlineSaved: [text: string]
  generateDraft: [instruction: string]
}>()

const outlineText = ref(props.outline || '')
const outlineVersion = ref('')
const outlineDirty = ref(false)
const outlineSaving = ref(false)

const chapterIntent = ref(props.storyboard?.chapterIntent || '')
const beats = ref<StoryboardBeat[]>((props.storyboard?.storyboards || []).map((b) => ({ ...b })))
const saving = ref(false)
const dirty = ref(false)
const statusMsg = ref('')
const errorMsg = ref('')
const showMachineScenes = ref(false)
const dragIndex = ref<number | null>(null)
let outlineTimer: number | undefined
let sbTimer: number | undefined

function clearTimers() {
  if (outlineTimer !== undefined) {
    window.clearTimeout(outlineTimer)
    outlineTimer = undefined
  }
  if (sbTimer !== undefined) {
    window.clearTimeout(sbTimer)
    sbTimer = undefined
  }
}

onBeforeUnmount(clearTimers)

function scheduleOutlineSave() {
  outlineDirty.value = true
  if (outlineTimer !== undefined) window.clearTimeout(outlineTimer)
  outlineTimer = window.setTimeout(() => {
    outlineTimer = undefined
    void saveOutline(true)
  }, 700)
}

function scheduleStoryboardSave() {
  dirty.value = true
  if (sbTimer !== undefined) window.clearTimeout(sbTimer)
  sbTimer = window.setTimeout(() => {
    sbTimer = undefined
    void saveStoryboard(true)
  }, 700)
}

async function loadChapterData() {
  clearTimers()
  if (!props.bookId || !props.chapterId) return
  try {
    const [sb, ol] = await Promise.all([
      api<ChapterStoryboard>(`/books/${props.bookId}/chapters/${props.chapterId}/storyboard`),
      api<{ text: string; version: string }>(`/books/${props.bookId}/chapters/${props.chapterId}/outline`),
    ])
    chapterIntent.value = sb.chapterIntent || ''
    beats.value = (sb.storyboards || []).map((b) => ({ ...b }))
    outlineText.value = ol.text || ''
    outlineVersion.value = ol.version || ''
    dirty.value = false
    outlineDirty.value = false
    statusMsg.value = ''
    errorMsg.value = ''
  } catch (e: any) {
    errorMsg.value = e?.message || '读取分镜失败'
  }
}

watch(
  () => [props.bookId, props.chapterId],
  () => void loadChapterData(),
  { immediate: true },
)

const mustHitCount = computed(() => beats.value.filter((b) => b.priority === 'must_hit').length)

function addBeat() {
  beats.value.push({
    id: 'beat_' + clientId().slice(0, 8),
    title: '',
    detail: '',
    priority: 'must_hit',
    povHint: '',
    secretNote: '',
  })
  dirty.value = true
}

function removeBeat(idx: number) {
  beats.value.splice(idx, 1)
  scheduleStoryboardSave()
}

function moveBeat(idx: number, delta: number) {
  const next = idx + delta
  if (next < 0 || next >= beats.value.length) return
  const [item] = beats.value.splice(idx, 1)
  beats.value.splice(next, 0, item)
  scheduleStoryboardSave()
}

function onDragStart(idx: number) {
  dragIndex.value = idx
}
function onDrop(targetIdx: number) {
  if (dragIndex.value === null || dragIndex.value === targetIdx) {
    dragIndex.value = null
    return
  }
  const [item] = beats.value.splice(dragIndex.value, 1)
  beats.value.splice(targetIdx, 0, item)
  dragIndex.value = null
  scheduleStoryboardSave()
}

async function saveOutline(silent = false) {
  if (!outlineDirty.value || outlineSaving.value) return
  if (outlineTimer !== undefined) {
    window.clearTimeout(outlineTimer)
    outlineTimer = undefined
  }
  outlineSaving.value = true
  errorMsg.value = ''
  try {
    const res = await api<{ version: string }>(
      `/books/${props.bookId}/chapters/${props.chapterId}/outline`,
      'PUT',
      { text: outlineText.value, version: outlineVersion.value },
    )
    outlineVersion.value = res.version
    outlineDirty.value = false
    if (!silent) statusMsg.value = '本章小纲已保存'
    emit('outlineSaved', outlineText.value)
  } catch (e: any) {
    errorMsg.value = e?.message || '保存小纲失败'
  } finally {
    outlineSaving.value = false
  }
}

async function saveStoryboard(silent = false) {
  if (saving.value) return
  if (sbTimer !== undefined) {
    window.clearTimeout(sbTimer)
    sbTimer = undefined
  }
  saving.value = true
  errorMsg.value = ''
  try {
    const cleanedBeats = beats.value
      .filter((b) => b.title.trim() || b.detail.trim())
      .map((b, i) => ({
        ...b,
        id: b.id || 'beat_' + clientId().slice(0, 8),
        title: b.title.trim() || `分镜 ${i + 1}`,
      }))
    const saved = await api<ChapterStoryboard>(
      `/books/${props.bookId}/chapters/${props.chapterId}/storyboard`,
      'PUT',
      {
        chapterIntent: chapterIntent.value,
        storyboards: cleanedBeats,
      },
    )
    if (!silent) {
      beats.value = saved.storyboards.map((b) => ({ ...b }))
      statusMsg.value = '导演分镜已保存'
    }
    dirty.value = false
    emit('saved', saved)
  } catch (e: any) {
    errorMsg.value = e?.message || '保存分镜失败'
  } finally {
    saving.value = false
  }
}

async function saveAllAndGenerate() {
  clearTimers()
  if (outlineDirty.value) await saveOutline(true)
  if (dirty.value) await saveStoryboard(true)
  emit('generateDraft', '')
}
</script>

<template>
  <section :key="chapterId" class="v2-storyboard-workspace" aria-label="分镜与小纲导演区">
    <div v-if="errorMsg" class="v2-banner v2-banner-err" role="alert">{{ errorMsg }}</div>
    <div v-if="statusMsg" class="v2-banner v2-banner-ok" role="status">{{ statusMsg }}</div>

    <div class="v2-sb-columns">
      <!-- Left column: Chapter Outline -->
      <div class="v2-sb-outline-col">
        <div class="v2-sb-col-head">
          <div class="v2-sb-col-title">
            <h4>本章小纲 · {{ chapterTitle }}</h4>
          </div>
          <button
            v-if="!readonly"
            type="button"
            class="v2-mini-btn v2-nowrap-btn"
            :disabled="!outlineDirty || outlineSaving"
            @click="saveOutline(false)"
          >
            <UiIcon name="save" />{{ outlineSaving ? '保存中…' : outlineDirty ? '保存小纲' : '已保存' }}
          </button>
        </div>
        <textarea
          v-model="outlineText"
          class="v2-sb-outline-input"
          rows="12"
          :readonly="readonly"
          placeholder="记录本章在全书中的核心事件、冲突推进与章末落点…"
          aria-label="分镜视图本章小纲"
          @input="!readonly && scheduleOutlineSave()"
          @blur="!readonly && outlineDirty && saveOutline(true)"
        />

        <div class="v2-machine-scenes">
          <button type="button" class="v2-collapse-btn" @click="showMachineScenes = !showMachineScenes">
            <UiIcon :name="showMachineScenes ? 'chevron-down' : 'chevron-right'" />
            <span>底层策划执行分场（SceneSpec · {{ scenes.length }} 场）</span>
          </button>
          <div v-if="showMachineScenes" class="v2-machine-scenes-body">
            <p v-if="!scenes.length" class="v2-muted">
              尚未编译机器分场；点击「开始生成本章初稿」时将由策划自动从你的想法与分镜卡片编译脱敏分场单。
            </p>
            <div v-for="(sc, i) in scenes" :key="sc.id" class="v2-scene-card">
              <div class="v2-scene-card-top">
                <strong>第 {{ i + 1 }} 场 · {{ sc.pov }}</strong>
                <span class="v2-muted">{{ sc.time }}</span>
                <span v-if="sc.dependsOn && sc.dependsOn.length === 0" class="v2-tag-parallel">平行双线</span>
              </div>
              <div>{{ sc.goal }}</div>
              <div v-if="sc.visible.length" class="v2-muted">可见线索：{{ sc.visible.join(' / ') }}</div>
            </div>
          </div>
        </div>
      </div>

      <!-- Right column: Author Director Storyboard -->
      <div class="v2-sb-director-col">
        <div class="v2-sb-col-head">
          <div class="v2-sb-col-title">
            <h4>导演分镜区</h4>
            <span class="v2-muted">专注想法、具体动作、台词与反转点（自动脱敏交接）</span>
          </div>
          <div v-if="!readonly" class="v2-sb-head-btns">
            <button type="button" class="v2-mini-btn v2-nowrap-btn" :disabled="saving" @click="saveStoryboard(false)">
              <UiIcon name="save" />{{ saving ? '保存中…' : dirty ? '保存分镜' : '已保存' }}
            </button>
          </div>
        </div>

        <label class="v2-field">
          <span>本章核心想法、目标氛围与禁区</span>
          <textarea
            v-model="chapterIntent"
            rows="3"
            :readonly="readonly"
            placeholder="例：压抑的雨夜试探氛围，重点写出主角不动声色套话的张力；本章绝不提前揭晓幕后真凶。"
            aria-label="本章核心想法"
            @input="!readonly && scheduleStoryboardSave()"
            @blur="!readonly && dirty && saveStoryboard(true)"
          />
        </label>

        <div class="v2-beats-header">
          <strong class="v2-beats-title">细节分镜卡片（{{ beats.length }} 条 · 必达 {{ mustHitCount }} 条）</strong>
          <button v-if="!readonly" type="button" class="v2-mini-btn v2-nowrap-btn" @click="addBeat">
            <UiIcon name="plus" />新增分镜卡片
          </button>
        </div>

        <p v-if="!beats.length" class="v2-empty">
          还没有细节分镜卡片。你可以点击「新增分镜卡片」写下必达的动作、台词、物件或反转点，系统会在初稿内审时逐条核对是否落地。
        </p>

        <div class="v2-beats-list">
          <article
            v-for="(beat, idx) in beats"
            :key="beat.id"
            class="v2-beat-card"
            :draggable="!readonly"
            @dragstart="!readonly && onDragStart(idx)"
            @dragover.prevent
            @drop="!readonly && onDrop(idx)"
          >
            <div class="v2-beat-top">
              <div class="v2-beat-title-row">
                <span class="v2-beat-num">#{{ idx + 1 }}</span>
                <input
                  v-model="beat.title"
                  type="text"
                  class="v2-beat-title"
                  :readonly="readonly"
                  placeholder="分镜标题（如：茶馆试探 / 摸刀停顿）"
                  :aria-label="`分镜 ${idx + 1} 标题`"
                  @input="!readonly && scheduleStoryboardSave()"
                />
              </div>
              <div class="v2-beat-ctrl-row">
                <select
                  v-model="beat.priority"
                  class="v2-beat-priority"
                  :disabled="readonly"
                  :aria-label="`分镜 ${idx + 1} 优先级`"
                  @change="!readonly && scheduleStoryboardSave()"
                >
                  <option value="must_hit">必达（内审核对）</option>
                  <option value="optional">可选润色</option>
                </select>
                <div v-if="!readonly" class="v2-beat-icon-ops">
                  <button type="button" class="v2-icon-btn" title="上移" :disabled="idx === 0" @click="moveBeat(idx, -1)">
                    <UiIcon name="chevron-up" />
                  </button>
                  <button
                    type="button"
                    class="v2-icon-btn"
                    title="下移"
                    :disabled="idx === beats.length - 1"
                    @click="moveBeat(idx, 1)"
                  >
                    <UiIcon name="chevron-down" />
                  </button>
                  <button type="button" class="v2-icon-btn v2-danger" title="删除分镜" @click="removeBeat(idx)">
                    <UiIcon name="trash" />
                  </button>
                </div>
              </div>
            </div>

            <textarea
              v-model="beat.detail"
              rows="2"
              class="v2-beat-detail"
              :readonly="readonly"
              placeholder="想实现的动作、关键台词、物件细节或反转瞬间…"
              :aria-label="`分镜 ${idx + 1} 详情`"
              @input="!readonly && scheduleStoryboardSave()"
            />

            <div class="v2-beat-extras">
              <input
                v-model="beat.povHint"
                type="text"
                :readonly="readonly"
                placeholder="可选视角提示（如：沈砚）"
                @input="!readonly && scheduleStoryboardSave()"
              />
              <input
                v-model="beat.secretNote"
                type="text"
                class="v2-secret-input"
                :readonly="readonly"
                placeholder="可选幕后保密备注（仅主编/策划可见，物理屏蔽于执笔）"
                :aria-label="`分镜 ${idx + 1} 幕后备注`"
                @input="!readonly && scheduleStoryboardSave()"
              />
            </div>
          </article>
        </div>

        <footer v-if="!readonly" class="v2-sb-cta-bar">
          <div class="v2-sb-cta-hint">
            手动触发才起草：自动执行「并行考据 → 策划编译脱敏分场 → 执笔群起草 → 3路并行初审 → 硬伤最多自修1轮 → 方式B并行终审 → 交付并挂载批注」。
          </div>
          <button
            type="button"
            class="primary v2-cta-generate"
            :disabled="generating"
            @click="saveAllAndGenerate"
          >
            <UiIcon name="spark" />{{ generating ? '编辑部正在执行初稿闭环…' : '开始生成本章初稿' }}
          </button>
        </footer>
      </div>
    </div>
  </section>
</template>
