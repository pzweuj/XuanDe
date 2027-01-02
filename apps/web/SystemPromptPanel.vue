<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { api, roleNames, type BookSummary, type WriterStyleCatalog } from './client'
import UiIcon from './UiIcon.vue'

const props = defineProps<{
  active: boolean
  system: { prompt: string; defaultPrompt: string }
  writerStyles?: WriterStyleCatalog
  books?: BookSummary[]
  currentBookId?: string
}>()
const emit = defineEmits<{ saved: [prompt: string]; notice: [message: string] }>()
const draft = ref(props.system.prompt)
const role = ref<keyof typeof roleNames>('chief')
const mode = ref('task')
const writerMode = ref('draft')
const writerStyleOverride = ref('__auto__')
const bookId = ref(props.currentBookId ?? '')
const saving = ref(false)
const dirty = computed(() => draft.value.trim() !== props.system.prompt)
const preview = ref<{
  model: string | null
  writerStylePreset?: { id: string; name: string } | null
  systemPrompt: string
}>()
const error = ref('')
const useStyle = computed(() => role.value === 'writer' || role.value === 'editor')
watch(() => props.system.prompt, (value, old) => {
  if (draft.value === old) draft.value = value
})
watch(role, () => { mode.value = 'task' })
watch(() => props.books, books => {
  if (books && !books.some(b => b.id === bookId.value)) bookId.value = ''
})
watch([() => props.active, draft, role, mode, writerMode, writerStyleOverride, bookId], (_, __, cleanup) => {
  if (!props.active) return
  error.value = ''
  if (!draft.value.trim()) {
    preview.value = undefined
    error.value = '请先填写全局提示词。'
    return
  }
  const controller = new AbortController()
  const timer = setTimeout(async () => {
    try {
      const result = await api<{
        model: string | null
        writerStylePreset?: { id: string; name: string } | null
        systemPrompt: string
      }>('/settings/system/preview', 'POST', {
        role: role.value,
        mode: mode.value,
        writerMode: writerMode.value,
        prompt: draft.value,
        bookId: useStyle.value && bookId.value ? bookId.value : undefined,
        ...(role.value === 'writer' && writerStyleOverride.value !== '__auto__'
          ? { writerStylePreset: writerStyleOverride.value }
          : {}),
      }, { signal: controller.signal })
      if (!controller.signal.aborted) preview.value = result
    } catch (err) {
      if (!controller.signal.aborted) {
        preview.value = undefined
        error.value = err instanceof Error ? err.message : '预览失败'
      }
    }
  }, 250)
  cleanup(() => { clearTimeout(timer); controller.abort() })
}, { immediate: true })

async function save(reset = false) {
  if (reset && !window.confirm('恢复内置 SYSTEM.md 并立即保存？当前全局提示词和未保存的修改将被替换。')) return
  saving.value = true
  try {
    const result = await api<{ prompt: string }>('/settings/system', 'PUT', {
      prompt: reset ? null : draft.value,
    })
    draft.value = result.prompt
    emit('saved', result.prompt)
    emit('notice', reset ? '已恢复默认全局提示词' : '全局提示词已保存')
  } catch (err) {
    emit('notice', err instanceof Error ? err.message : '保存失败')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="system-grid">
    <section aria-labelledby="system-title">
      <header>
        <h2 id="system-title">编辑 SYSTEM.md</h2>
        <span>{{ dirty ? '未保存' : system.prompt === system.defaultPrompt ? '内置默认值' : '已保存' }} · {{ draft.length }} / 20000</span>
      </header>
      <p>全局指令位于模型和角色提示词之前。修改后对后续调用生效。文件交接仍由工作台强制执行。</p>
      <textarea v-model="draft" aria-label="全局系统提示词" maxlength="20000" :disabled="saving" spellcheck="false" />
      <footer>
        <button type="button" :disabled="saving || (draft === system.defaultPrompt && !dirty)" @click="save(true)">
          <UiIcon name="reset" />恢复默认值
        </button>
        <button type="button" class="primary" :disabled="saving || !dirty || !draft.trim()" @click="save()">
          <UiIcon name="save" />保存全局提示词
        </button>
      </footer>
    </section>
    <section aria-labelledby="preview-title">
      <header>
        <h2 id="preview-title">最终系统提示词预览</h2>
        <span v-if="preview">{{ preview.systemPrompt.length }} 字</span>
      </header>
      <p>使用当前草稿和已保存的角色设置，不调用模型。{{ preview?.model ? '绑定模型 · ' + preview.model : '未绑定模型时省略模型提示词。' }}<template v-if="preview?.writerStylePreset"> · 执笔风格：{{ preview.writerStylePreset.name }}</template></p>
      <div class="filters">
        <label>角色
          <select v-model="role"><option v-for="(name, key) in roleNames" :key="key" :value="key">{{ name }}</option></select>
        </label>
        <label v-if="role === 'chief' || role === 'planner'">任务
          <select v-model="mode">
            <option value="task">文件任务</option><option value="chat">作者对话</option>
            <option v-if="role === 'chief'" value="storyboard">分镜核查</option>
          </select>
        </label>
        <label v-if="role === 'writer'">执笔模式
          <select v-model="writerMode">
            <option value="draft">整章起草</option><option value="scene">分场起草</option>
            <option value="local">局部改写</option><option value="chapter">整章修订</option>
            <option value="length">定幅扩精</option><option value="standard">通用执笔</option>
          </select>
        </label>
        <label v-if="role === 'writer' && writerStyles">执笔风格
          <select v-model="writerStyleOverride">
            <option value="__auto__">按作品/全局默认</option>
            <option value="none">不使用预设</option>
            <option v-for="preset in writerStyles.presets" :key="preset.id" :value="preset.id">{{ preset.name }}</option>
          </select>
        </label>
        <label v-if="useStyle">作品文风
          <select v-model="bookId"><option value="">不附加文风</option>
            <option v-for="book in books" :key="book.id" :value="book.id">{{ book.title }}</option>
          </select>
        </label>
      </div>
      <p v-if="mode === 'storyboard'">分镜核查使用专用指令，跳过模型补充与角色指令。</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <pre v-else tabindex="0">{{ preview?.systemPrompt ?? '正在组装提示词…' }}</pre>
    </section>
  </div>
</template>

<style scoped>
.system-grid { display:grid; grid-template-columns:1fr 1fr; gap:20px; max-width:1480px; margin:auto; }
section { min-width:0; display:flex; flex-direction:column; gap:14px; background:var(--paper); border:1px solid var(--line); border-radius:12px; padding:clamp(14px,1.5vw,24px); }
header,footer,.filters { display:flex; flex-wrap:wrap; gap:10px; align-items:center; justify-content:space-between; }
h2 { font-size:16px; margin:0; }
span,p,label { color:var(--muted); font-size:13px; line-height:1.65; margin:0; }
label { flex:1 1 105px; min-width:0; }
select { display:block; width:100%; margin-top:4px; }
textarea,pre { width:100%; min-height:360px; height:52vh; flex:1 1 auto; overflow:auto; margin:0; border:1px solid var(--line-input); border-radius:8px; padding:14px; line-height:1.85; font-size:14px; color:var(--ink); }
textarea { resize:vertical; }
pre { background:var(--field); white-space:pre-wrap; overflow-wrap:anywhere; font-family:inherit; }
@media(max-width:980px) { .system-grid { grid-template-columns:minmax(0,1fr); } }
@media(max-width:540px) { footer button { padding:6px 8px; font-size:12px; } }
</style>
