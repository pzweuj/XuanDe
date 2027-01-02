import { ApiError, type ImportMigrationResult, type MigrationConflictMode, type MigrationInspectResult } from './client'

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback
  const star = header.match(/filename\*=UTF-8''([^;]+)/i)
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim())
    } catch {
      // ignore malformed URI sequence
    }
  }
  const plain = header.match(/filename="?([^";]+)"?/i)
  return plain?.[1]?.trim() || fallback
}

async function parseJsonSafe(r: Response, fallbackError: string): Promise<any> {
  const text = await r.text()
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError(r.status, fallbackError + `（HTTP ${r.status}）`)
  }
}

export async function exportMigrationZip(options: {
  bookIds?: string[]
  includeAgentSettings?: boolean
  includeGateways?: boolean
  includeSecrets?: boolean
}): Promise<{ filename: string; size: number }> {
  const r = await fetch('/api/migration/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  })
  if (!r.ok) {
    if (r.status === 401) window.dispatchEvent(new Event('signed-out'))
    const data = await parseJsonSafe(r, '导出迁移包失败').catch(() => ({}))
    throw new ApiError(r.status, data?.error || '导出迁移包失败')
  }
  const blob = await r.blob()
  const filename = filenameFromDisposition(
    r.headers.get('Content-Disposition'),
    `xuande-migration-${new Date().toISOString().slice(0, 10)}.zip`,
  )
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return { filename, size: blob.size }
}

export async function inspectMigrationZip(file: File): Promise<MigrationInspectResult> {
  const r = await fetch('/api/migration/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file,
  })
  const data = await parseJsonSafe(r, '解析迁移包失败')
  if (!r.ok) {
    if (r.status === 401) window.dispatchEvent(new Event('signed-out'))
    throw new ApiError(r.status, data?.error || '解析迁移包失败')
  }
  return data
}

export async function importMigrationZip(
  file: File,
  options: {
    conflict: MigrationConflictMode
    bookIds?: string[]
    importAgentSettings?: boolean
    importGateways?: boolean
  },
): Promise<ImportMigrationResult> {
  const qs = new URLSearchParams({
    conflict: options.conflict,
    importAgentSettings: options.importAgentSettings ? '1' : '0',
    importGateways: options.importGateways ? '1' : '0',
  })
  if (options.bookIds !== undefined) {
    qs.set('bookIds', options.bookIds.join(','))
  }
  const r = await fetch('/api/migration/import?' + qs.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file,
  })
  const data = await parseJsonSafe(r, '导入迁移包失败')
  if (!r.ok) {
    if (r.status === 401) window.dispatchEvent(new Event('signed-out'))
    throw new ApiError(r.status, data?.error || '导入迁移包失败')
  }
  return data
}
