<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import {
  api,
  characterRoleNames,
  countWords,
  loreCategoryNames,
  type CharacterRole,
  type LoreCategory,
  type PiActivityState,
} from './client'
import UiIcon from './UiIcon.vue'
import PiMonitor from './PiMonitor.vue'

interface UploadedDoc {
  name: string
  content: string
}

interface ManuscriptPlanItem {
  sourceFile: string
  volume: string
  title: string
  mode: 'draft' | 'formal'
  reason: string
  startMarker?: string
  endMarker?: string
  text?: string
}

interface OrganizePlan {
  summary: string
  ignoredFiles: { name: string; reason: string }[]
  bookMeta?: {
    genre?: string
    synopsis?: string
    targetWords?: number
    chapterTargetWords?: number
  }
  notes?: {
    world?: string
    outline?: string
    notes?: string
    style?: string
  }
  volumes: { name: string; summary: string }[]
  chapters: { volume: string; title: string; outline: string }[]
  manuscripts: ManuscriptPlanItem[]
  characters: {
    name: string
    aliases: string[]
    role: CharacterRole
    faction: string
    status: 'active' | 'inactive' | 'deceased' | 'unknown'
    tags: string[]
    identity: string
    appearance: string
    personality: string
    motivation: string
    relationships: string
    background: string
  }[]
  lore: {
    title: string
    category: LoreCategory
    aliases: string[]
    tags: string[]
    summary: string
    content: string
    relatedCharacters: string[]
    visibility: 'public' | 'secret'
  }[]
}

const props = defineProps<{ bookId: string }>()
const emit = defineEmits<{ done: [summary: string]; notice: [msg: string]; configureAgent: [] }>()

const rawFiles = ref<{ name: string; file: File }[]>([])
const docs = ref<UploadedDoc[]>([])
const encoding = ref('utf-8')
const instruction = ref('')
const showPaste = ref(false)
const pasteName = ref('零碎笔记.md')
const pasteContent = ref('')
const dragOver = ref(false)
const fileInput = ref<HTMLInputElement>()

interface PendingImportItem {
  name: string
  file: File
  content: string
  selected: boolean
}
const pendingBatch = ref<{
  sourceLabel: string
  skippedCount: number
  items: PendingImportItem[]
} | null>(null)
const pendingSelectedCount = computed(
  () => pendingBatch.value?.items.filter((i) => i.selected).length ?? 0,
)
const pendingSelectedWords = computed(
  () =>
    pendingBatch.value?.items
      .filter((i) => i.selected)
      .reduce((sum, i) => sum + countWords(i.content), 0) ?? 0,
)

const stage = ref('')
const error = ref('')
const analyzing = ref(false)
const applying = ref(false)
const plan = ref<OrganizePlan | null>(null)
const currentJobId = ref('')
const noteMode = ref<'merge' | 'replace'>('merge')
const usageText = ref('')
const jobStatus = ref<'running' | 'done' | 'failed' | ''>('')
const jobActivity = ref<PiActivityState | null>(null)
const jobStartedAt = ref<number>(0)

const includeMeta = ref(true)
const includeNotes = reactive<Record<'world' | 'outline' | 'style' | 'notes', boolean>>({
  world: true,
  outline: true,
  style: true,
  notes: true,
})
const selectedVolumes = ref<boolean[]>([])
const selectedChapters = ref<boolean[]>([])
const selectedManuscripts = ref<boolean[]>([])
const selectedCharacters = ref<boolean[]>([])
const selectedLore = ref<boolean[]>([])

const noteLabels: Record<'world' | 'outline' | 'style' | 'notes', string> = {
  world: '世界观',
  outline: '全书大纲',
  style: '作品文风',
  notes: '作者笔记',
}

let pollTimer: ReturnType<typeof setTimeout> | undefined
let orgStream: EventSource | null = null
function closeOrgStream() {
  if (orgStream) {
    orgStream.close()
    orgStream = null
  }
  clearTimeout(pollTimer)
}
onBeforeUnmount(closeOrgStream)

const totalWords = computed(() => docs.value.reduce((s, d) => s + countWords(d.content), 0))
const docMap = computed(() => new Map(docs.value.map((d) => [d.name, d.content])))

const hasMetaUpdates = computed(() => {
  const m = plan.value?.bookMeta
  return Boolean(m && (m.genre?.trim() || m.synopsis?.trim() || m.targetWords || m.chapterTargetWords))
})

const activeNoteKeys = computed(() =>
  (['world', 'outline', 'style', 'notes'] as const).filter((k) => plan.value?.notes?.[k]?.trim()),
)

const selectedCount = computed(() => {
  if (!plan.value) return 0
  let n = 0
  if (hasMetaUpdates.value && includeMeta.value) n++
  n += activeNoteKeys.value.filter((k) => includeNotes[k]).length
  n += selectedVolumes.value.filter(Boolean).length
  n += selectedChapters.value.filter(Boolean).length
  n += selectedManuscripts.value.filter(Boolean).length
  n += selectedCharacters.value.filter(Boolean).length
  n += selectedLore.value.filter(Boolean).length
  return n
})

function isTextDoc(name: string) {
  return /\.(md|txt|json|yaml|yml)$/i.test(name)
}

async function decodeFile(file: File, enc: string) {
  return new TextDecoder(enc).decode(await file.arrayBuffer())
}

async function decodeUploaded() {
  const fileNames = new Set(rawFiles.value.map((x) => x.name))
  const pasted = docs.value.filter((d) => !fileNames.has(d.name))
  const decoded = await Promise.all(
    rawFiles.value.map(async ({ name, file }) => ({
      name,
      content: await decodeFile(file, encoding.value),
    })),
  )
  docs.value = [...decoded, ...pasted]
  if (pendingBatch.value) {
    for (const item of pendingBatch.value.items) {
      item.content = await decodeFile(item.file, encoding.value)
    }
  }
}

async function openImportConfirm(entries: { name: string; file: File }[], sourceLabel: string) {
  const valid = entries
    .filter((x) => isTextDoc(x.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  const skippedCount = entries.length - valid.length
  if (!valid.length) {
    error.value = '未检测到可读取的文本文件（支持 .md / .txt / .json / .yaml）'
    return
  }
  error.value = ''
  const capped = valid.slice(0, 80)
  const items: PendingImportItem[] = await Promise.all(
    capped.map(async ({ name, file }) => ({
      name,
      file,
      content: await decodeFile(file, encoding.value),
      selected: true,
    })),
  )
  pendingBatch.value = { sourceLabel, skippedCount, items }
}

async function confirmPendingBatch() {
  if (!pendingBatch.value) return
  const chosen = pendingBatch.value.items.filter((i) => i.selected)
  if (!chosen.length) return
  const map = new Map(rawFiles.value.map((x) => [x.name, x]))
  for (const item of chosen) map.set(item.name, { name: item.name, file: item.file })
  rawFiles.value = [...map.values()].slice(0, 200)
  pendingBatch.value = null
  await decodeUploaded()
  emit('notice', `已加入 ${chosen.length} 份材料到主编收件箱`)
}

function setAllPending(flag: boolean) {
  if (!pendingBatch.value) return
  for (const item of pendingBatch.value.items) item.selected = flag
}

async function ingestFileList(list: FileList | File[], sourceLabel: string) {
  const entries = Array.from(list).map((f) => {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath
    return { name: rel && rel.includes('/') ? rel : f.name, file: f }
  })
  await openImportConfirm(entries, sourceLabel)
}

async function readAllDirectoryEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  const out: FileSystemEntry[] = []
  while (true) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    )
    if (!batch.length) break
    out.push(...batch)
  }
  return out
}

async function collectEntryFiles(
  entry: FileSystemEntry,
  prefix = '',
): Promise<{ name: string; file: File }[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    )
    return [{ name: prefix ? `${prefix}/${file.name}` : file.name, file }]
  }
  if (entry.isDirectory) {
    const dir = entry as FileSystemDirectoryEntry
    if (dir.name === '.git' || dir.name === 'node_modules') return []
    const children = await readAllDirectoryEntries(dir.createReader())
    const nextPrefix = prefix ? `${prefix}/${dir.name}` : dir.name
    const out: { name: string; file: File }[] = []
    for (const child of children) out.push(...(await collectEntryFiles(child, nextPrefix)))
    return out
  }
  return []
}

async function pickFiles(e: Event) {
  const input = e.target as HTMLInputElement
  if (input.files?.length) {
    await ingestFileList(input.files, '所选文件')
  }
  input.value = ''
}

async function onDrop(e: DragEvent) {
  dragOver.value = false
  const items = e.dataTransfer?.items
  if (items?.length && typeof items[0].webkitGetAsEntry === 'function') {
    const entries: { name: string; file: File }[] = []
    const topEntries = Array.from(items)
      .map((it) => it.webkitGetAsEntry())
      .filter((en): en is FileSystemEntry => Boolean(en))
    for (const entry of topEntries) {
      entries.push(...(await collectEntryFiles(entry)))
    }
    if (entries.length) {
      const label =
        topEntries.length === 1 && topEntries[0].isDirectory
          ? `拖入文件夹「${topEntries[0].name}」`
          : '拖入的文件'
      await openImportConfirm(entries, label)
      return
    }
  }
  if (e.dataTransfer?.files?.length) await ingestFileList(e.dataTransfer.files, '拖入的文件')
}

function addPasted() {
  if (!pasteContent.value.trim()) return
  docs.value.push({
    name: pasteName.value.trim() || `片段-${docs.value.length + 1}.md`,
    content: pasteContent.value,
  })
  pasteName.value = `零碎笔记-${docs.value.length + 1}.md`
  pasteContent.value = ''
  showPaste.value = false
}

function removeDoc(idx: number) {
  const removed = docs.value[idx]
  docs.value.splice(idx, 1)
  rawFiles.value = rawFiles.value.filter((f) => f.name !== removed.name)
}

function clearDocs() {
  docs.value = []
  rawFiles.value = []
}

function manuscriptWordCount(ms: ManuscriptPlanItem) {
  const raw = ms.text ?? docMap.value.get(ms.sourceFile) ?? ''
  return countWords(raw)
}

function manuscriptPreview(ms: ManuscriptPlanItem) {
  const raw = ms.text ?? docMap.value.get(ms.sourceFile) ?? ''
  return raw.replace(/\s+/g, ' ').slice(0, 110)
}

function setAllManuscriptMode(mode: 'draft' | 'formal') {
  if (!plan.value) return
  for (const ms of plan.value.manuscripts) ms.mode = mode
}

function initSelections(p: OrganizePlan) {
  includeMeta.value = true
  includeNotes.world = true
  includeNotes.outline = true
  includeNotes.style = true
  includeNotes.notes = true
  selectedVolumes.value = p.volumes.map(() => true)
  selectedChapters.value = p.chapters.map(() => true)
  selectedManuscripts.value = (p.manuscripts ?? []).map(() => true)
  selectedCharacters.value = p.characters.map(() => true)
  selectedLore.value = p.lore.map(() => true)
}

async function startAnalyze() {
  if (!docs.value.length || analyzing.value) return
  if (currentJobId.value) {
    const staleId = currentJobId.value
    currentJobId.value = ''
    void api(`/books/${props.bookId}/organize-assets/${staleId}`, 'DELETE').catch(() => {})
  }
  analyzing.value = true
  error.value = ''
  plan.value = null
  usageText.value = ''
  jobStatus.value = 'running'
  jobStartedAt.value = Date.now()
  jobActivity.value = null
  stage.value = `正在把 ${docs.value.length} 份材料交给「收件箱整理」Agent 阅读归类…`
  try {
    const started = await api<{
      id: string
      status: 'running' | 'done' | 'failed'
      stage: string
      activity?: PiActivityState
    }>(
      `/books/${props.bookId}/organize-assets/plan`,
      'POST',
      {
        files: docs.value,
        instruction: instruction.value.trim(),
      },
    )
    currentJobId.value = started.id
    stage.value = started.stage
    if (started.activity) jobActivity.value = started.activity
    watchJobStream(started.id)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    jobStatus.value = 'failed'
    analyzing.value = false
  }
}

function handleJobPayload(res: {
  status: 'running' | 'done' | 'failed'
  stage: string
  error: string
  plan?: OrganizePlan
  activity?: PiActivityState
  usage?: { input: number; output: number; cacheRead: number }
}): boolean {
  stage.value = res.stage
  jobStatus.value = res.status
  if (res.activity) jobActivity.value = res.activity
  if (res.status === 'running') return false
  closeOrgStream()
  analyzing.value = false
  if (res.status === 'failed' || !res.plan) {
    error.value = res.error || '整理任务失败'
    return true
  }
  plan.value = res.plan
  initSelections(res.plan)
  if (res.usage && (res.usage.input || res.usage.output)) {
    const totalIn = (res.usage.input || 0) + (res.usage.cacheRead || 0)
    usageText.value = `Token：输入 ${totalIn.toLocaleString()} · 输出 ${(res.usage.output || 0).toLocaleString()}`
  }
  emit('notice', '收件箱整理已完成归类，请核对后点击确认入库')
  return true
}

function watchJobStream(oid: string) {
  closeOrgStream()
  if (typeof EventSource === 'undefined') {
    void pollJob(oid)
    return
  }
  const es = new EventSource(`/api/books/${props.bookId}/organize-assets/${oid}/stream`)
  orgStream = es
  es.onmessage = (evt) => {
    try {
      const res = JSON.parse(evt.data)
      handleJobPayload(res)
    } catch {
      // ignore keepalive
    }
  }
  es.onerror = () => {
    closeOrgStream()
    if (analyzing.value) void pollJob(oid)
  }
}

async function pollJob(oid: string) {
  try {
    const res = await api<{
      status: 'running' | 'done' | 'failed'
      stage: string
      error: string
      plan?: OrganizePlan
      activity?: PiActivityState
      usage?: { input: number; output: number; cacheRead: number }
    }>(`/books/${props.bookId}/organize-assets/${oid}`)
    if (!handleJobPayload(res)) {
      pollTimer = setTimeout(() => void pollJob(oid), 1000)
    }
  } catch (e) {
    analyzing.value = false
    jobStatus.value = 'failed'
    error.value = e instanceof Error ? e.message : String(e)
  }
}

async function applyPlan() {
  if (!plan.value || applying.value || !selectedCount.value) return
  applying.value = true
  error.value = ''
  try {
    const p = plan.value
    const filteredNotes: Record<string, string> = {}
    for (const k of activeNoteKeys.value) {
      if (includeNotes[k] && p.notes?.[k]?.trim()) filteredNotes[k] = p.notes[k]!
    }
    const chosenManuscripts = (p.manuscripts ?? []).filter((_, i) => selectedManuscripts.value[i])
    const neededFiles = new Set(chosenManuscripts.map((m) => m.sourceFile).filter(Boolean))
    const filesForApply = docs.value.filter((d) => neededFiles.has(d.name))

    const payload = {
      ...(currentJobId.value ? { jobId: currentJobId.value } : {}),
      noteMode: noteMode.value,
      files: filesForApply,
      plan: {
        summary: p.summary,
        ignoredFiles: p.ignoredFiles,
        bookMeta: hasMetaUpdates.value && includeMeta.value ? p.bookMeta : undefined,
        notes: Object.keys(filteredNotes).length ? filteredNotes : undefined,
        volumes: p.volumes.filter((_, i) => selectedVolumes.value[i]),
        chapters: p.chapters.filter((_, i) => selectedChapters.value[i]),
        manuscripts: chosenManuscripts,
        characters: p.characters.filter((_, i) => selectedCharacters.value[i]),
        lore: p.lore.filter((_, i) => selectedLore.value[i]),
      },
    }
    const res = await api<{
      metaUpdated: boolean
      notesUpdated: string[]
      volumesSaved: number
      chaptersCreated: number
      outlinesSaved: number
      manuscriptsSaved: number
      charactersSaved: number
      loreSaved: number
    }>(`/books/${props.bookId}/organize-assets/apply`, 'POST', payload)
    currentJobId.value = ''
    const parts: string[] = []
    if (res.manuscriptsSaved) parts.push(`${res.manuscriptsSaved} 章草稿/正文`)
    if (res.notesUpdated.length) parts.push(`${res.notesUpdated.length} 项设定集`)
    if (res.volumesSaved) parts.push(`${res.volumesSaved} 卷卷纲`)
    if (res.outlinesSaved || res.chaptersCreated)
      parts.push(`${res.chaptersCreated} 新章 / ${res.outlinesSaved} 章小纲`)
    if (res.charactersSaved) parts.push(`${res.charactersSaved} 人物卡`)
    if (res.loreSaved) parts.push(`${res.loreSaved} 词条`)
    emit('done', `主编已归档入库：${parts.join('、') || '已更新作品档案'}`)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    applying.value = false
  }
}
</script>
<template>
  <section class="organizer" aria-label="主编收件箱">
    <div class="org-top-bar">
      <p class="muted org-intro">
        不用自己分头找入口：把散落各处的大纲、世界观、人物设定、笔记，以及<strong>已经写好的章节草稿/正文文件</strong>一股脑拖进来。「收件箱整理」Agent 会自动识别每份文件的性质，无损归入对应章节草稿、卷章小纲、长篇设定集、人物卡（隔离私密背景）与词条百科（区分公开/隐藏），经你核对勾选后一键落盘。
      </p>
      <button type="button" class="org-agent-btn" @click="emit('configureAgent')">
        <UiIcon name="sliders" />配置整理提示词与模型
      </button>
    </div>

    <div class="org-upload-card">
      <div
        class="org-dropzone"
        :class="{ over: dragOver }"
        @dragover.prevent="dragOver = true"
        @dragleave="dragOver = false"
        @drop.prevent="onDrop"
      >
        <input
          ref="fileInput"
          type="file"
          accept=".md,.txt,.json,.yaml,.yml"
          multiple
          hidden
          style="display: none"
          @change="pickFiles"
        />
        <UiIcon name="spark" class="drop-icon" />
        <strong>把零碎大纲、设定稿，或整个草稿文件夹直接拖到这里</strong>
        <span class="muted">拖入文件夹或在文件选择框内 Ctrl+A 多选（最多 200 份），长篇大纲自动启用一次性 Python 沙箱逐字无损切分、用完即毁</span>
        <div class="actions" style="justify-content: center; margin-top: 6px">
          <button type="button" class="primary" @click="fileInput?.click()">
            <UiIcon name="plus" />选择文件（支持多选）
          </button>
          <button type="button" @click="showPaste = !showPaste">
            {{ showPaste ? '收起粘贴框' : '直接粘贴文本' }}
          </button>
        </div>
      </div>

      <div class="org-meta-bar">
        <label class="inline-select">
          <span>文件编码</span>
          <select v-model="encoding" @change="decodeUploaded">
            <option value="utf-8">UTF-8</option>
            <option value="gb18030">GB18030</option>
            <option value="utf-16le">UTF-16LE</option>
          </select>
        </label>
        <div v-if="docs.length" class="actions">
          <span class="muted" style="font-size: 13px">
            已放入 {{ docs.length }} 份材料 · 共 {{ totalWords.toLocaleString() }} 字
          </span>
          <button type="button" @click="clearDocs">清空列表</button>
        </div>
      </div>

      <div v-if="showPaste" class="org-paste-box">
        <label>
          片段名称
          <input v-model="pasteName" placeholder="例如：第一章草稿.md 或 角色想法.md" />
        </label>
        <label>
          粘贴内容
          <textarea v-model="pasteContent" rows="5" placeholder="粘贴零碎的大纲、人物设定或章节草稿…"></textarea>
        </label>
        <button type="button" class="primary" :disabled="!pasteContent.trim()" @click="addPasted">
          加入收件箱
        </button>
      </div>

      <div v-if="docs.length" class="org-file-list">
        <article v-for="(d, idx) in docs" :key="d.name + idx" class="org-file-item">
          <div class="org-file-head">
            <strong :title="d.name">{{ d.name }}</strong>
            <small class="muted">{{ countWords(d.content).toLocaleString() }} 字</small>
            <button type="button" class="icon-btn" title="移除" @click="removeDoc(idx)">
              <UiIcon name="trash" />
            </button>
          </div>
          <p class="muted">{{ d.content.replace(/\s+/g, ' ').slice(0, 100) }}</p>
        </article>
      </div>

      <label>
        给主编的整理要求（可选）
        <input
          v-model="instruction"
          placeholder="例如：把 drafts 里的草稿匹配到对应章节的工作稿里；忽略改写助手.md；以方案A为准"
        />
      </label>

      <div class="actions">
        <button
          class="primary"
          :disabled="!docs.length || analyzing || applying"
          @click="startAnalyze"
        >
          <UiIcon name="spark" />{{ analyzing ? '收件箱整理正在归类…' : `交给整理 Agent 归类（${docs.length} 份）` }}
        </button>
        <span v-if="analyzing" class="muted" role="status">{{ stage }}</span>
      </div>
      <PiMonitor
        v-if="analyzing || jobActivity"
        :active="analyzing"
        :status="jobStatus"
        :stage="stage"
        :activity="jobActivity"
        :started-at="jobStartedAt"
        :usage-text="usageText"
        :default-open="true"
      />
      <p v-if="error" class="error" role="alert" style="margin-top: 10px">{{ error }}</p>
    </div>

    <section v-if="plan" class="org-preview" aria-label="归类预览">
      <header class="org-preview-head">
        <div>
          <h2>主编归类方案预览</h2>
          <p class="muted">{{ plan.summary }}</p>
          <small v-if="usageText" class="muted">{{ usageText }}</small>
        </div>
        <div class="org-apply-controls">
          <label class="inline-select">
            <span>设定集写入方式</span>
            <select v-model="noteMode">
              <option value="merge">追加合并到现有设定</option>
              <option value="replace">覆盖同名设定</option>
            </select>
          </label>
          <button class="primary" :disabled="applying || !selectedCount" @click="applyPlan">
            <UiIcon name="save" />{{ applying ? '入库中…' : `确认入库（已选 ${selectedCount} 项）` }}
          </button>
        </div>
      </header>

      <div v-if="plan.ignoredFiles?.length" class="org-ignored">
        <strong>已自动忽略的文件：</strong>
        <span v-for="(ig, i) in plan.ignoredFiles" :key="i" class="org-ignored-chip">
          {{ ig.name }}（{{ ig.reason || '非作品内容' }}）
        </span>
      </div>

      <details v-if="plan.manuscripts?.length" open class="org-group">
        <summary>
          <strong>章节正文 / 草稿（{{ plan.manuscripts.length }} 章 · 原文无损导入）</strong>
        </summary>
        <div class="actions" style="margin-bottom: 10px">
          <button type="button" @click="setAllManuscriptMode('draft')">全部写入工作稿（可继续改写）</button>
          <button type="button" @click="setAllManuscriptMode('formal')">全部设为正式版本（可按章归档）</button>
        </div>
        <div class="org-sublist">
          <div v-for="(ms, i) in plan.manuscripts" :key="ms.sourceFile + ms.title + i" class="ms-card">
            <label class="check-row">
              <input type="checkbox" v-model="selectedManuscripts[i]" />
              <strong>{{ ms.sourceFile || '粘贴片段' }}</strong>
              <span class="state-chip">{{ manuscriptWordCount(ms).toLocaleString() }} 字</span>
              <small v-if="ms.reason" class="muted">{{ ms.reason }}</small>
            </label>
            <div class="ms-fields">
              <label>
                归属卷
                <input v-model="ms.volume" />
              </label>
              <label>
                目标章节（自动匹配同名章节或新建）
                <input v-model="ms.title" />
              </label>
              <label>
                导入方式
                <select v-model="ms.mode">
                  <option value="draft">写入工作稿（推荐）</option>
                  <option value="formal">设为正式定稿</option>
                </select>
              </label>
            </div>
            <p class="muted ms-snippet">{{ manuscriptPreview(ms) }}</p>
          </div>
        </div>
      </details>

      <details v-if="hasMetaUpdates" open class="org-group">
        <summary>
          <label class="check-summary" @click.stop>
            <input type="checkbox" v-model="includeMeta" />
            <strong>作品档案信息</strong>
          </label>
        </summary>
        <div class="org-meta-grid">
          <div v-if="plan.bookMeta?.genre"><span>题材：</span>{{ plan.bookMeta.genre }}</div>
          <div v-if="plan.bookMeta?.targetWords"><span>目标总字数：</span>{{ plan.bookMeta.targetWords.toLocaleString() }}</div>
          <div v-if="plan.bookMeta?.chapterTargetWords"><span>单章基准字数：</span>{{ plan.bookMeta.chapterTargetWords.toLocaleString() }}</div>
          <div v-if="plan.bookMeta?.synopsis" class="wide"><span>简介：</span>{{ plan.bookMeta.synopsis }}</div>
        </div>
      </details>

      <details v-if="activeNoteKeys.length" open class="org-group">
        <summary><strong>长篇设定集（{{ activeNoteKeys.length }} 项）</strong></summary>
        <div class="org-notes-list">
          <div v-for="k in activeNoteKeys" :key="k" class="org-note-card">
            <label class="check-row">
              <input type="checkbox" v-model="includeNotes[k]" />
              <strong>{{ noteLabels[k] }}</strong>
              <small class="muted">{{ countWords(plan.notes?.[k] ?? '').toLocaleString() }} 字</small>
            </label>
            <textarea v-model="plan.notes![k]" rows="5"></textarea>
          </div>
        </div>
      </details>

      <details v-if="plan.volumes.length || plan.chapters.length" open class="org-group">
        <summary>
          <strong>卷纲与章节小纲（{{ plan.volumes.length }} 卷 · {{ plan.chapters.length }} 章）</strong>
        </summary>
        <div v-if="plan.volumes.length" class="org-sublist">
          <h4>分卷卷纲</h4>
          <label v-for="(v, i) in plan.volumes" :key="v.name + i" class="check-card">
            <input type="checkbox" v-model="selectedVolumes[i]" />
            <div>
              <strong>{{ v.name }}</strong>
              <p class="muted">{{ v.summary || '（无卷纲说明）' }}</p>
            </div>
          </label>
        </div>
        <div v-if="plan.chapters.length" class="org-sublist">
          <h4>分章小纲（共 {{ plan.chapters.length }} 章 · 原文无损提取，自动匹配或新建章节）</h4>
          <div class="org-chapters-scroll">
            <label v-for="(ch, i) in plan.chapters" :key="ch.title + i" class="check-card">
              <input type="checkbox" v-model="selectedChapters[i]" />
              <div class="org-chapter-copy">
                <div class="card-tags">
                  <strong>{{ ch.volume }} · {{ ch.title }}</strong>
                  <span v-if="ch.outline" class="state-chip">{{ countWords(ch.outline).toLocaleString() }} 字</span>
                </div>
                <p class="muted org-outline-text">{{ ch.outline }}</p>
              </div>
            </label>
          </div>
        </div>
      </details>

      <details v-if="plan.characters.length" open class="org-group">
        <summary><strong>人物档案卡（{{ plan.characters.length }} 位）</strong></summary>
        <div class="org-card-grid">
          <label v-for="(c, i) in plan.characters" :key="c.name + i" class="check-card">
            <input type="checkbox" v-model="selectedCharacters[i]" />
            <div class="card-copy">
              <div class="card-tags">
                <strong>{{ c.name }}</strong>
                <span class="state-chip">{{ characterRoleNames[c.role] ?? c.role }}</span>
                <small v-if="c.aliases?.length" class="muted">别名：{{ c.aliases.join('、') }}</small>
              </div>
              <p v-if="c.identity">{{ c.identity }}</p>
              <p v-if="c.background" class="secret-note">私密背景（对执笔隔离）：{{ c.background }}</p>
            </div>
          </label>
        </div>
      </details>

      <details v-if="plan.lore.length" open class="org-group">
        <summary><strong>词条百科（{{ plan.lore.length }} 条）</strong></summary>
        <div class="org-card-grid">
          <label v-for="(l, i) in plan.lore" :key="l.title + i" class="check-card">
            <input type="checkbox" v-model="selectedLore[i]" />
            <div class="card-copy">
              <div class="card-tags">
                <strong>{{ l.title }}</strong>
                <span class="state-chip">{{ loreCategoryNames[l.category] ?? l.category }}</span>
                <span class="state-chip" :data-state="l.visibility === 'secret' ? 'pending' : 'ready'">
                  {{ l.visibility === 'secret' ? '隐藏真相' : '公开常识' }}
                </span>
              </div>
              <p>{{ l.summary || l.content.slice(0, 120) }}</p>
            </div>
          </label>
        </div>
      </details>
    </section>

    <div
      v-if="pendingBatch"
      class="org-modal-backdrop"
      role="presentation"
      @click.self="pendingBatch = null"
    >
      <div class="org-modal" role="alertdialog" aria-modal="true" aria-labelledby="org-confirm-title">
        <header class="org-modal-head">
          <div>
            <h2 id="org-confirm-title">确认加入主编收件箱</h2>
            <p class="muted">
              来源：{{ pendingBatch.sourceLabel }} · 共识别 {{ pendingBatch.items.length }} 份文本文件（已选
              {{ pendingSelectedCount }} 份，约 {{ pendingSelectedWords.toLocaleString() }} 字）
              <template v-if="pendingBatch.skippedCount">
                · 已忽略 {{ pendingBatch.skippedCount }} 份非文本文件
              </template>
            </p>
          </div>
          <label class="inline-select">
            <span>编码</span>
            <select v-model="encoding" @change="decodeUploaded">
              <option value="utf-8">UTF-8</option>
              <option value="gb18030">GB18030</option>
              <option value="utf-16le">UTF-16LE</option>
            </select>
          </label>
        </header>

        <div class="org-modal-bar">
          <div class="actions">
            <button type="button" @click="setAllPending(true)">全选</button>
            <button type="button" @click="setAllPending(false)">全不选</button>
          </div>
          <small class="muted">确认前可取消勾选不需要导入的文件，预览无乱码后点击加入</small>
        </div>

        <div class="org-modal-list">
          <label v-for="(item, idx) in pendingBatch.items" :key="item.name + idx" class="org-modal-item">
            <input type="checkbox" v-model="item.selected" />
            <div class="org-modal-copy">
              <div class="org-modal-row">
                <strong>{{ item.name }}</strong>
                <span class="state-chip">{{ countWords(item.content).toLocaleString() }} 字</span>
              </div>
              <p class="muted">{{ item.content.replace(/\s+/g, ' ').slice(0, 96) }}</p>
            </div>
          </label>
        </div>

        <footer class="org-modal-foot">
          <button type="button" @click="pendingBatch = null">取消</button>
          <button
            type="button"
            class="primary"
            :disabled="!pendingSelectedCount"
            @click="confirmPendingBatch"
          >
            <UiIcon name="plus" />确认加入（{{ pendingSelectedCount }} 份）
          </button>
        </footer>
      </div>
    </div>
  </section>
</template>
<style scoped>
.organizer {
  max-width: 1120px;
  display: grid;
  gap: 22px;
}
.org-top-bar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
}
.org-agent-btn {
  flex: none;
}
.org-intro {
  flex: 1 1 420px;
  font-size: 14px;
  line-height: 1.7;
  margin: 0;
}
.org-upload-card,
.org-preview {
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--sheet);
  padding: 20px;
}
.org-dropzone {
  display: grid;
  justify-items: center;
  text-align: center;
  gap: 6px;
  padding: 26px 18px;
  margin-bottom: 14px;
  border: 1.5px dashed var(--line-dashed);
  border-radius: 12px;
  background: var(--paper);
  transition: border-color 0.15s ease, background-color 0.15s ease;
}
.org-dropzone.over {
  border-color: var(--accent);
  background: var(--info-bg);
}
.drop-icon {
  width: 24px;
  height: 24px;
  color: var(--accent);
}
.org-meta-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 14px;
}
.org-paste-box {
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--paper);
  padding: 14px;
  margin-bottom: 14px;
}
.org-file-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr));
  gap: 10px;
  margin-bottom: 14px;
}
.org-file-item {
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--paper);
  padding: 10px 12px;
}
.org-file-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}
.org-file-head strong {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.org-file-head small {
  margin-left: auto;
  flex: none;
}
.icon-btn {
  border: 0;
  background: transparent;
  padding: 3px;
}
.org-file-item p {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
}
.org-preview {
  display: grid;
  gap: 16px;
}
.org-preview-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 14px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--line);
}
.org-preview-head h2 {
  margin: 0 0 4px;
  font-size: 18px;
}
.org-preview-head p {
  margin: 0;
  font-size: 13px;
}
.org-apply-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.inline-select {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  font-size: 12px;
}
.inline-select select {
  width: auto;
  padding: 5px 10px;
}
.org-ignored {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--warn-bg);
  color: var(--warn-ink);
  font-size: 12px;
}
.org-ignored-chip {
  padding: 2px 8px;
  border-radius: 99px;
  background: var(--warn-soft-bg);
}
.org-group {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 12px 14px;
  background: var(--paper);
}
.org-group > summary {
  cursor: pointer;
  font-size: 14px;
  margin-bottom: 10px;
}
.check-summary,
.check-row {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
  cursor: pointer;
}
.check-summary input,
.check-row input,
.check-card input {
  width: auto;
  margin: 0;
}
.ms-card {
  display: grid;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--sheet);
  border: 1px solid var(--line);
}
.ms-fields {
  display: grid;
  grid-template-columns: minmax(140px, 1fr) minmax(180px, 1.4fr) minmax(150px, 1fr);
  gap: 10px;
}
.ms-fields label {
  margin: 0;
  font-size: 12px;
}
.ms-snippet {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
}
.org-meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 8px 14px;
  font-size: 13px;
}
.org-meta-grid .wide {
  grid-column: 1 / -1;
}
.org-notes-list,
.org-sublist {
  display: grid;
  gap: 10px;
  margin-top: 8px;
}
.org-sublist h4 {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--muted);
}
.org-note-card {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--sheet);
  border: 1px solid var(--line);
}
.org-card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr));
  gap: 10px;
}
.check-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--sheet);
  border: 1px solid var(--line);
  cursor: pointer;
}
.check-card input {
  margin-top: 4px;
}
.check-card p {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.6;
}
.card-copy {
  min-width: 0;
  flex: 1;
}
.card-tags {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.secret-note {
  color: var(--warn-ink);
}
.org-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: var(--backdrop);
  backdrop-filter: blur(2px);
  display: grid;
  place-items: center;
  padding: 20px;
}
.org-modal {
  width: min(760px, 100%);
  max-height: min(82vh, 720px);
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line-strong);
  border-radius: 14px;
  background: var(--sheet);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
}
.org-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding: 18px 20px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--paper);
}
.org-modal-head h2 {
  margin: 0 0 4px;
  font-size: 18px;
}
.org-modal-head p {
  margin: 0;
  font-size: 13px;
}
.org-modal-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--line);
}
.org-modal-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px 20px;
  display: grid;
  gap: 8px;
}
.org-modal-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--paper);
  cursor: pointer;
}
.org-modal-item:hover {
  border-color: var(--line-hover);
}
.org-modal-item input {
  width: auto;
  margin: 3px 0 0;
}
.org-modal-copy {
  min-width: 0;
  flex: 1;
}
.org-modal-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.org-modal-row strong {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.org-modal-copy p {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.5;
}
.org-modal-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  padding: 14px 20px;
  border-top: 1px solid var(--line);
  background: var(--paper);
}
.org-chapters-scroll {
  display: grid;
  gap: 8px;
  max-height: 460px;
  overflow: auto;
  padding-right: 4px;
}
.org-chapter-copy {
  min-width: 0;
  flex: 1;
}
.org-outline-text {
  white-space: pre-wrap;
  max-height: 120px;
  overflow: auto;
  line-height: 1.55;
}
@media (max-width: 750px) {
  .org-upload-card,
  .org-preview {
    padding: 14px;
  }
  .org-agent-btn {
    width: 100%;
    height: 34px;
    justify-content: center;
    font-size: 12.5px;
    line-height: 1;
    white-space: nowrap;
  }
  .org-dropzone {
    padding: 18px 12px;
  }
  .org-dropzone .actions {
    width: 100%;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .org-dropzone .actions button {
    width: 100%;
    height: 36px;
    padding: 0 8px;
    justify-content: center;
    font-size: 12.5px;
    line-height: 1;
    white-space: nowrap;
  }
  .org-meta-bar {
    width: 100%;
  }
  .org-meta-bar .inline-select {
    width: 100%;
    justify-content: space-between;
  }
  .org-meta-bar .inline-select select {
    flex: 1;
    min-width: 0;
    height: 34px;
  }
  .org-upload-card > .actions {
    width: 100%;
  }
  .org-upload-card > .actions > button.primary {
    width: 100%;
    height: 40px;
    justify-content: center;
    white-space: nowrap;
  }
  .ms-fields {
    grid-template-columns: 1fr;
  }
  .org-modal-head {
    flex-direction: column;
  }
}
</style>
