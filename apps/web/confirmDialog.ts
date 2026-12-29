import { ref } from 'vue'
import type { IconName } from './UiIcon.vue'

export type ConfirmDialogTone = 'primary' | 'warning' | 'danger' | 'info'

export interface ConfirmDialogOptions {
  title: string
  message: string
  eyebrow?: string
  subject?: string
  warning?: string
  note?: string
  tone?: ConfirmDialogTone
  confirmTone?: 'primary' | 'warning' | 'danger'
  icon?: IconName
  cancelText?: string
  confirmText?: string
  closeLabel?: string
}

export interface ActiveConfirmDialog extends ConfirmDialogOptions {
  id: number
  tone: ConfirmDialogTone
  cancelText: string
  confirmText: string
  resolve: (confirmed: boolean) => void
}

let nextId = 1
const queue: ActiveConfirmDialog[] = []
export const activeConfirmDialog = ref<ActiveConfirmDialog | null>(null)

function showNext() {
  activeConfirmDialog.value = queue.shift() ?? null
}

export function confirmAction(options: ConfirmDialogOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const entry: ActiveConfirmDialog = {
      ...options,
      id: nextId++,
      tone: options.tone ?? 'warning',
      cancelText: options.cancelText ?? '取消',
      confirmText: options.confirmText ?? '确认',
      resolve,
    }
    if (activeConfirmDialog.value) {
      queue.push(entry)
    } else {
      activeConfirmDialog.value = entry
    }
  })
}

export function resolveConfirmDialog(confirmed: boolean): void {
  const current = activeConfirmDialog.value
  if (!current) return
  activeConfirmDialog.value = null
  current.resolve(confirmed)
  showNext()
}

export function clearConfirmDialogs(): void {
  const current = activeConfirmDialog.value
  activeConfirmDialog.value = null
  const pending = queue.splice(0, queue.length)
  current?.resolve(false)
  for (const item of pending) {
    item.resolve(false)
  }
}
