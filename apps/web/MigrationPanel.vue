<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import {
  api,
  type BookSummary,
  type ImportMigrationResult,
  type MigrationConflictMode,
  type MigrationInspectResult,
} from './client'
import { exportMigrationZip, importMigrationZip, inspectMigrationZip } from './migrationApi'
import UiIcon from './UiIcon.vue'
import { confirmAction } from './confirmDialog'

const emit = defineEmits<{
  notice: [message: string]
  imported: [result: ImportMigrationResult]
}>()

// ==================== Export State ====================
const books = ref<BookSummary[]>([])
const loadingBooks = ref(false)
const selectedExportIds = ref<string[]>([])
const includeAgentSettings = ref(true)
const includeGateways = ref(false)
const includeSecrets = ref(false)
const exporting = ref(false)
const exportError = ref('')

watch(includeGateways, (val) => {
  if (!val) includeSecrets.value = false
})

const allExportSelected = computed(
  () => books.value.length > 0 && selectedExportIds.value.length === books.value.length,
)

function toggleAllExport() {
  if (allExportSelected.value) {
    selectedExportIds.value = []
  } else {
    selectedExportIds.value = books.value.map((b) => b.id)
  }
}

function toggleExportBook(id: string) {
  const idx = selectedExportIds.value.indexOf(id)
  if (idx >= 0) selectedExportIds.value.splice(idx, 1)
  else selectedExportIds.value.push(id)
}

async function loadBooks() {
  loadingBooks.value = true
  try {
    const list = await api<BookSummary[]>('/books')
    books.value = list
    selectedExportIds.value = list.map((b) => b.id)
  } finally {
    loadingBooks.value = false
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(ts)
  }
}

const canExport = computed(
  () =>
    !exporting.value &&
    (selectedExportIds.value.length > 0 || includeAgentSettings.value || includeGateways.value),
)

async function runExport() {
  if (!canExport.value) return
  exporting.value = true
  exportError.value = ''
  try {
    const res = await exportMigrationZip({
      bookIds: selectedExportIds.value,
      includeAgentSettings: includeAgentSettings.value,
      includeGateways: includeGateways.value,
      includeSecrets: includeGateways.value && includeSecrets.value,
    })
    emit('notice', `已生成并下载迁移包 ${res.filename}（${formatBytes(res.size)}）`)
  } catch (e) {
    exportError.value = e instanceof Error ? e.message : '导出失败'
  } finally {
    exporting.value = false
  }
}

// ==================== Import State ====================
const fileInput = ref<HTMLInputElement>()
const dragActive = ref(false)
const selectedFile = ref<File | null>(null)
const inspecting = ref(false)
const inspectResult = ref<MigrationInspectResult | null>(null)
const inspectError = ref('')

const selectedImportIds = ref<string[]>([])
const conflictMode = ref<MigrationConflictMode>('skip')
const importAgentSettings = ref(true)
const importGateways = ref(false)
const importing = ref(false)
const importError = ref('')
const importResult = ref<ImportMigrationResult | null>(null)

const hasConflictBooks = computed(() =>
  Boolean(
    inspectResult.value?.books.some(
      (b) => b.existsOnTarget && selectedImportIds.value.includes(b.id),
    ),
  ),
)

const canImport = computed(() => {
  if (!selectedFile.value || !inspectResult.value || importing.value) return false
  return (
    selectedImportIds.value.length > 0 ||
    (importAgentSettings.value && inspectResult.value.hasAgentSettings) ||
    (importGateways.value && inspectResult.value.hasGateways)
  )
})

function toggleImportBook(id: string) {
  const idx = selectedImportIds.value.indexOf(id)
  if (idx >= 0) selectedImportIds.value.splice(idx, 1)
  else selectedImportIds.value.push(id)
}

function clearImportFile() {
  selectedFile.value = null
  inspectResult.value = null
  inspectError.value = ''
  importError.value = ''
  importResult.value = null
  selectedImportIds.value = []
  if (fileInput.value) fileInput.value.value = ''
}

async function handleFile(file: File | undefined | null) {
  if (!file) return
  if (!file.name.toLowerCase().endsWith('.zip')) {
    inspectError.value = '请选择 XuanDe 导出的 .zip 迁移包文件'
    return
  }
  selectedFile.value = file
  inspectResult.value = null
  inspectError.value = ''
  importError.value = ''
  importResult.value = null
  inspecting.value = true
  try {
    const info = await inspectMigrationZip(file)
    inspectResult.value = info
    selectedImportIds.value = info.books.map((b) => b.id)
    importAgentSettings.value = info.hasAgentSettings
    importGateways.value = false
    conflictMode.value = 'skip'
  } catch (e) {
    inspectError.value = e instanceof Error ? e.message : '无法解析该迁移包'
    selectedFile.value = null
  } finally {
    inspecting.value = false
  }
}

function onFileChange(evt: Event) {
  const input = evt.target as HTMLInputElement
  void handleFile(input.files?.[0])
}

function onDrop(evt: DragEvent) {
  dragActive.value = false
  void handleFile(evt.dataTransfer?.files?.[0])
}

async function runImport() {
  if (!canImport.value || !selectedFile.value || !inspectResult.value) return
  if (conflictMode.value === 'overwrite' && hasConflictBooks.value) {
    const ok = await confirmAction({
      tone: 'warning',
      icon: 'alert-triangle',
      eyebrow: '数据覆盖确认',
      title: '确认覆盖已有作品',
      message: '你选择了「覆盖已有作品」模式，继续导入将直接替换当前实例中的同 ID 作品。',
      warning: '目标实例中同 ID 作品的正文、正史台账、版本历史与修订记录将被迁移包完全替换，此操作不可撤销。',
      confirmText: '确认覆盖并导入',
    })
    if (!ok) return
  }
  importing.value = true
  importError.value = ''
  try {
    const res = await importMigrationZip(selectedFile.value, {
      conflict: conflictMode.value,
      bookIds: selectedImportIds.value,
      importAgentSettings: importAgentSettings.value && inspectResult.value.hasAgentSettings,
      importGateways: importGateways.value && inspectResult.value.hasGateways,
    })
    importResult.value = res
    await loadBooks()
    emit('imported', res)
    const parts: string[] = []
    if (res.importedBooks.length) parts.push(`导入 ${res.importedBooks.length} 部作品`)
    if (res.skippedBooks.length) parts.push(`跳过 ${res.skippedBooks.length} 部已存在作品`)
    if (res.agentSettingsImported) parts.push('更新 Agent 设置')
    if (res.gatewaysImported || res.modelsImported) {
      parts.push(`导入 ${res.gatewaysImported} 网关 / ${res.modelsImported} 模型`)
    }
    emit('notice', parts.length ? '迁移导入完成：' + parts.join('，') : '迁移导入已完成')
  } catch (e) {
    importError.value = e instanceof Error ? e.message : '导入失败'
  } finally {
    importing.value = false
  }
}

onMounted(() => {
  void loadBooks()
})
</script>

<template>
  <div class="migration-grid">
    <!-- Export Card -->
    <section class="mig-card" aria-labelledby="mig-export-heading">
      <header class="mig-card-head">
        <div class="mig-card-title">
          <UiIcon name="download" />
          <div>
            <h2 id="mig-export-heading">导出迁移包（.zip）</h2>
            <p>完整打包作品手稿、工作稿、历史版本、章节归档状态、正史台账、人物/词条、批注与主编对话。</p>
          </div>
        </div>
      </header>

      <div class="mig-card-body">
        <div class="mig-block">
          <div class="mig-block-head">
            <h3>选择要导出的作品（{{ selectedExportIds.length }} / {{ books.length }}）</h3>
            <button
              v-if="books.length > 0"
              type="button"
              class="mig-link-btn"
              @click="toggleAllExport"
            >
              {{ allExportSelected ? '取消全选' : '全选作品' }}
            </button>
          </div>

          <div v-if="loadingBooks" class="mig-empty">正在读取书架列表…</div>
          <div v-else-if="!books.length" class="mig-empty">当前实例暂无作品。</div>
          <ul v-else class="mig-book-list">
            <li v-for="b in books" :key="b.id" class="mig-book-item">
              <label class="mig-check-row">
                <input
                  type="checkbox"
                  :checked="selectedExportIds.includes(b.id)"
                  @change="toggleExportBook(b.id)"
                />
                <span class="mig-book-info">
                  <span class="mig-book-name">
                    <strong>{{ b.title }}</strong>
                    <span v-if="b.locked" class="mig-pill warn"><UiIcon name="lock" />已锁定</span>
                  </span>
                  <span class="mig-book-meta">
                    {{ b.chapterCount ?? 0 }} 章（{{ b.finalizedCount ?? 0 }} 定稿）·
                    {{ (b.totalWords ?? 0).toLocaleString() }} 字 ·
                    {{ b.characterCount ?? 0 }} 人物 / {{ b.loreCount ?? 0 }} 词条
                  </span>
                </span>
              </label>
            </li>
          </ul>
        </div>

        <div class="mig-block">
          <h3>附加配置（可选）</h3>
          <div class="mig-options">
            <label class="mig-check-row">
              <input v-model="includeAgentSettings" type="checkbox" />
              <span>
                <strong>包含 Agent 角色提示词与思考强度</strong>
                <small>迁移自定义角色系统提示词与各角色思考档位，不包含登录密码。</small>
              </span>
            </label>
            <label class="mig-check-row">
              <input v-model="includeGateways" type="checkbox" />
              <span>
                <strong>包含网关、模型与角色绑定配置</strong>
                <small>保留请求发起方。客户端密钥不随迁移包导出，请在目标浏览器重新保存网关。</small>
              </span>
            </label>
            <label v-if="includeGateways" class="mig-check-row mig-sub-option">
              <input v-model="includeSecrets" type="checkbox" />
              <span>
                <strong>同时导出服务端网关 API Key（明文写入迁移包）</strong>
                <small class="mig-warn-text">导入目标实例后会立即使用新实例密钥重新加密；请妥善保管并及时删除临时 ZIP。</small>
              </span>
            </label>
          </div>
        </div>

        <p v-if="exportError" class="mig-error" role="alert">{{ exportError }}</p>

        <footer class="mig-card-foot">
          <button
            type="button"
            class="primary"
            :disabled="!canExport"
            @click="runExport"
          >
            <UiIcon name="download" />
            {{ exporting ? '正在生成迁移包…' : '生成并下载迁移包 (.zip)' }}
          </button>
        </footer>
      </div>
    </section>

    <!-- Import Card -->
    <section class="mig-card" aria-labelledby="mig-import-heading">
      <header class="mig-card-head">
        <div class="mig-card-title">
          <UiIcon name="archive" />
          <div>
            <h2 id="mig-import-heading">从迁移包导入</h2>
            <p>上传由其他 XuanDe 实例导出的 <code>.zip</code> 迁移包，先预览内容与归档状态，确认后再写入。</p>
          </div>
        </div>
      </header>

      <div class="mig-card-body">
        <input
          ref="fileInput"
          type="file"
          accept=".zip,application/zip"
          class="mig-file-hidden"
          aria-label="选择迁移包 ZIP 文件"
          @change="onFileChange"
        />

        <div
          v-if="!inspectResult"
          class="mig-dropzone"
          :class="{ active: dragActive, busy: inspecting }"
          role="button"
          tabindex="0"
          @click="fileInput?.click()"
          @keydown.enter.prevent="fileInput?.click()"
          @keydown.space.prevent="fileInput?.click()"
          @dragover.prevent="dragActive = true"
          @dragleave.prevent="dragActive = false"
          @drop.prevent="onDrop"
        >
          <UiIcon name="folder" />
          <strong v-if="inspecting">正在校验并解析迁移包…</strong>
          <strong v-else>点击选择或拖拽 .zip 迁移包到此处</strong>
          <span>仅预览不落盘，确认导入后原样恢复章节归档状态、版本历史与全部文学资产</span>
        </div>

        <div v-else class="mig-preview">
          <div class="mig-file-bar">
            <div class="mig-file-meta">
              <strong>{{ selectedFile?.name }}</strong>
              <span>
                {{ selectedFile ? formatBytes(selectedFile.size) : '' }} ·
                导出于 {{ formatTime(inspectResult.exportedAt) }} ·
                XuanDe v{{ inspectResult.appVersion }}
              </span>
            </div>
            <button type="button" class="mig-link-btn" :disabled="importing" @click="clearImportFile">
              重新选择
            </button>
          </div>

          <div v-if="inspectResult.books.length" class="mig-block">
            <div class="mig-block-head">
              <h3>包内作品（已选 {{ selectedImportIds.length }} / {{ inspectResult.books.length }}）</h3>
            </div>
            <ul class="mig-book-list">
              <li v-for="b in inspectResult.books" :key="b.id" class="mig-book-item">
                <label class="mig-check-row">
                  <input
                    type="checkbox"
                    :checked="selectedImportIds.includes(b.id)"
                    @change="toggleImportBook(b.id)"
                  />
                  <span class="mig-book-info">
                    <span class="mig-book-name">
                      <strong>{{ b.title }}</strong>
                      <span v-if="b.existsOnTarget" class="mig-pill warn">
                        已存在{{ b.existingTitle && b.existingTitle !== b.title ? `（现名：${b.existingTitle}）` : '' }}
                      </span>
                      <span v-if="b.locked" class="mig-pill neutral"><UiIcon name="lock" />已锁定</span>
                    </span>
                    <span class="mig-book-meta">
                      {{ b.chapterCount }} 章 · 已归档 {{ b.readyCount }} 章
                      <template v-if="b.staleCount"> · 待重建 {{ b.staleCount }} 章</template>
                      <template v-if="b.pendingCount"> · 待归档 {{ b.pendingCount }} 章</template>
                      · {{ b.totalWords.toLocaleString() }} 字
                    </span>
                  </span>
                </label>
              </li>
            </ul>
          </div>

          <div v-if="hasConflictBooks" class="mig-block">
            <label class="mig-select-label">
              <span>遇到目标实例已存在的同 ID 作品时</span>
              <select v-model="conflictMode" :disabled="importing">
                <option value="skip">跳过已有作品（保留目标实例现有版本，最安全）</option>
                <option value="overwrite">覆盖已有作品（替换为迁移包中的状态与归档）</option>
                <option value="copy">导入为新副本（分配新 ID，与现有作品并存）</option>
              </select>
            </label>
          </div>

          <div v-if="inspectResult.hasAgentSettings || inspectResult.hasGateways" class="mig-block">
            <h3>包内配置</h3>
            <div class="mig-options">
              <label v-if="inspectResult.hasAgentSettings" class="mig-check-row">
                <input v-model="importAgentSettings" type="checkbox" :disabled="importing" />
                <span>
                  <strong>导入 Agent 角色提示词与思考强度</strong>
                  <small>包含 {{ inspectResult.agentRoleCount }} 个协作角色配置（不影响登录密码）。</small>
                </span>
              </label>
              <label v-if="inspectResult.hasGateways" class="mig-check-row">
                <input v-model="importGateways" type="checkbox" :disabled="importing" />
                <span>
                  <strong>导入网关、模型与角色绑定</strong>
                  <small>
                    包含 {{ inspectResult.gatewayCount }} 个网关、{{ inspectResult.modelCount }} 个模型
                    （{{ inspectResult.hasSecrets ? '含 API Key，将自动用本实例密钥重加密' : '不含 API Key，导入后需手动补填' }}）。
                  </small>
                </span>
              </label>
            </div>
          </div>
        </div>

        <p v-if="inspectError" class="mig-error" role="alert">{{ inspectError }}</p>
        <p v-if="importError" class="mig-error" role="alert">{{ importError }}</p>

        <div v-if="importResult" class="mig-result" role="status">
          <div class="mig-result-head">
            <UiIcon name="check" />
            <strong>导入完成</strong>
          </div>
          <ul v-if="importResult.importedBooks.length" class="mig-result-list">
            <li v-for="item in importResult.importedBooks" :key="item.id">
              <strong>《{{ item.title }}》</strong>
              <span>
                （{{ item.action === 'overwritten' ? '已覆盖' : item.action === 'copied' ? '已导入副本' : '已导入' }} ·
                {{ item.chapterCount }} 章 · 已归档 {{ item.readyCount }} 章
                <template v-if="item.staleCount"> · 待重建 {{ item.staleCount }} 章</template>
                <template v-if="item.pendingCount"> · 待归档 {{ item.pendingCount }} 章</template>）
              </span>
            </li>
          </ul>
          <p v-if="importResult.skippedBooks.length" class="mig-result-note">
            已跳过 {{ importResult.skippedBooks.length }} 部已存在作品：{{ importResult.skippedBooks.map((s) => `《${s.title}》`).join('、') }}
          </p>
          <p v-if="importResult.agentSettingsImported || importResult.gatewaysImported" class="mig-result-note">
            <template v-if="importResult.agentSettingsImported">已同步 Agent 角色提示词与思考强度。</template>
            <template v-if="importResult.gatewaysImported">
              已同步 {{ importResult.gatewaysImported }} 个网关、{{ importResult.modelsImported }} 个模型、{{ importResult.bindingsImported }} 条角色绑定。
            </template>
          </p>
        </div>

        <footer v-if="inspectResult" class="mig-card-foot">
          <button
            type="button"
            class="primary"
            :disabled="!canImport"
            @click="runImport"
          >
            <UiIcon name="archive" />
            {{ importing ? '正在导入并校验归档状态…' : '确认导入迁移包' }}
          </button>
        </footer>
      </div>
    </section>
  </div>
</template>

<style scoped>
.migration-grid {
  max-width: 1480px;
  margin-inline: auto;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
  align-items: start;
}
.mig-card {
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--paper);
  overflow: hidden;
}
.mig-card-head {
  padding: 18px 20px;
  border-bottom: 1px solid var(--line);
}
.mig-card-title {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.mig-card-title .ui-icon {
  margin-top: 2px;
  color: var(--accent);
  flex: none;
}
.mig-card-title h2 {
  margin: 0;
  font-size: 16px;
}
.mig-card-title p {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--muted);
  line-height: 1.5;
}
.mig-card-body {
  padding: 18px 20px 20px;
  display: grid;
  gap: 18px;
}
.mig-block {
  display: grid;
  gap: 10px;
}
.mig-block h3 {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink);
}
.mig-block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.mig-link-btn {
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: 12.5px;
  padding: 2px 6px;
  cursor: pointer;
}
.mig-link-btn:hover {
  text-decoration: underline;
}
.mig-empty {
  padding: 16px;
  border-radius: 9px;
  border: 1px dashed var(--line-strong);
  color: var(--muted);
  font-size: 13px;
  text-align: center;
}
.mig-book-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 8px;
  max-height: 290px;
  overflow: auto;
}
.mig-book-item {
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--sheet);
  padding: 10px 12px;
}
.mig-check-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin: 0;
  cursor: pointer;
  font-weight: 400;
}
.mig-check-row input[type='checkbox'] {
  width: 16px;
  height: 16px;
  margin-top: 2px;
  flex: none;
}
.mig-check-row strong {
  display: block;
  font-size: 13.5px;
  color: var(--ink);
}
.mig-check-row small {
  display: block;
  margin-top: 2px;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.45;
}
.mig-book-info {
  min-width: 0;
  flex: 1;
  display: grid;
  gap: 3px;
}
.mig-book-name {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.mig-book-meta {
  font-size: 12px;
  color: var(--muted);
}
.mig-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
}
.mig-pill .ui-icon {
  width: 11px;
  height: 11px;
}
.mig-pill.warn {
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.mig-pill.neutral {
  background: var(--neutral-pill-bg);
  color: var(--neutral-pill-ink);
}
.mig-options {
  display: grid;
  gap: 10px;
}
.mig-sub-option {
  margin-left: 24px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--warn-border);
  background: var(--warn-soft-bg);
}
.mig-warn-text {
  color: var(--warn-ink) !important;
}
.mig-file-hidden {
  display: none;
}
.mig-dropzone {
  border: 1.5px dashed var(--line-strong);
  border-radius: 11px;
  background: var(--sheet);
  padding: 32px 20px;
  text-align: center;
  cursor: pointer;
  display: grid;
  justify-items: center;
  gap: 8px;
  transition: border-color 0.16s ease, background 0.16s ease;
}
.mig-dropzone:hover,
.mig-dropzone.active {
  border-color: var(--accent);
  background: var(--info-bg);
}
.mig-dropzone .ui-icon {
  width: 28px;
  height: 28px;
  color: var(--accent);
}
.mig-dropzone strong {
  font-size: 14px;
  color: var(--ink);
}
.mig-dropzone span {
  font-size: 12.5px;
  color: var(--muted);
  max-width: 420px;
  line-height: 1.5;
}
.mig-preview {
  display: grid;
  gap: 16px;
}
.mig-file-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 9px;
  background: var(--info-bg);
  border: 1px solid var(--info-border);
}
.mig-file-meta {
  min-width: 0;
  display: grid;
  gap: 2px;
}
.mig-file-meta strong {
  font-size: 13.5px;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mig-file-meta span {
  font-size: 12px;
  color: var(--muted);
}
.mig-select-label {
  display: grid;
  gap: 6px;
  margin: 0;
  font-size: 13px;
  font-weight: 500;
}
.mig-select-label select {
  width: 100%;
}
.mig-error {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--danger-bg, rgba(220, 38, 38, 0.08));
  color: var(--danger-ink, #b91c1c);
  font-size: 13px;
}
.mig-result {
  padding: 12px 14px;
  border-radius: 9px;
  background: var(--ok-bg);
  color: var(--ok-ink);
  display: grid;
  gap: 6px;
  font-size: 13px;
}
.mig-result-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.mig-result-list {
  margin: 0;
  padding-left: 18px;
  display: grid;
  gap: 3px;
}
.mig-result-note {
  margin: 0;
  font-size: 12.5px;
}
.mig-card-foot {
  display: flex;
  justify-content: flex-end;
  padding-top: 6px;
  border-top: 1px solid var(--line-soft, var(--line));
}
@media (max-width: 980px) {
  .migration-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
