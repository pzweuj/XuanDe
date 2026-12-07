import { ref } from 'vue'
import type { AgentTaskNotification } from './client'

export type BrowserNotifyPermission = 'granted' | 'denied' | 'default' | 'unsupported'

export interface ActiveTaskNotification {
  key: string
  item: AgentTaskNotification
  preview: boolean
  durationMs: number
  paused: boolean
  onJump?: (item: AgentTaskNotification) => void
}

interface ActiveNotificationInternal extends ActiveTaskNotification {
  remainingMs: number
  startedAt: number
  timer?: ReturnType<typeof setTimeout>
}

interface ClaimRecord {
  id: string
  at: number
}

const NOTIFY_ENABLED_KEY = 'xuande.agentNotifyEnabled'
const NOTIFIED_IDS_KEY = 'xuande.notifiedTaskIds'
const CHANNEL_NAME = 'xuande-task-notify'
const AUTO_DISMISS_MS = 7500
const NATIVE_CLOSE_MS = 8500
const MAX_VISIBLE_CARDS = 3
const MAX_CLAIM_RECORDS = 80
const CLAIM_TTL_MS = 24 * 60 * 60 * 1000
const HIDDEN_CLAIM_DELAY_MS = 160
const PENDING_HIDDEN_TTL_MS = 120_000

function isBrowserNotificationSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof Notification !== 'undefined' &&
    window.isSecureContext !== false
  )
}

export function readBrowserPermission(): BrowserNotifyPermission {
  if (!isBrowserNotificationSupported()) return 'unsupported'
  const perm = Notification.permission
  if (perm === 'granted' || perm === 'denied' || perm === 'default') return perm
  return 'unsupported'
}

function readStoredEnabled(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(NOTIFY_ENABLED_KEY) === '1'
  } catch {
    return false
  }
}

function writeStoredEnabled(enabled: boolean) {
  try {
    localStorage.setItem(NOTIFY_ENABLED_KEY, enabled ? '1' : '0')
  } catch {
    // ignore storage quota errors
  }
}

function readClaimRecords(): ClaimRecord[] {
  try {
    const raw = localStorage.getItem(NOTIFIED_IDS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const cutoff = Date.now() - CLAIM_TTL_MS
    return parsed.filter(
      (r): r is ClaimRecord =>
        Boolean(r && typeof r.id === 'string' && typeof r.at === 'number' && r.at >= cutoff),
    )
  } catch {
    return []
  }
}

function writeClaimRecords(records: ClaimRecord[]) {
  try {
    const trimmed = records.slice(-MAX_CLAIM_RECORDS)
    localStorage.setItem(NOTIFIED_IDS_KEY, JSON.stringify(trimmed))
  } catch {
    // ignore storage errors
  }
}

export const notifyEnabled = ref<boolean>(readStoredEnabled())
export const browserPermission = ref<BrowserNotifyPermission>(readBrowserPermission())
export const activeNotifications = ref<ActiveTaskNotification[]>([])

const internals = new Map<string, ActiveNotificationInternal>()
const claimedIds = new Set<string>(readClaimRecords().map((r) => r.id))
const pendingHidden: Array<{
  item: AgentTaskNotification
  onJump: (item: AgentTaskNotification) => void
  queuedAt: number
}> = []
let channel: BroadcastChannel | null = null
let listenersBound = false
let previewSeq = 0

function syncActiveList() {
  activeNotifications.value = [...internals.values()].map((entry) => ({
    key: entry.key,
    item: entry.item,
    preview: entry.preview,
    durationMs: entry.durationMs,
    paused: entry.paused,
    onJump: entry.onJump,
  }))
}

export function refreshBrowserPermission(): BrowserNotifyPermission {
  const next = readBrowserPermission()
  browserPermission.value = next
  return next
}

function isAlreadyClaimed(taskId: string): boolean {
  if (claimedIds.has(taskId)) return true
  const stored = readClaimRecords()
  if (stored.some((r) => r.id === taskId)) {
    claimedIds.add(taskId)
    return true
  }
  return false
}

function claimNotificationOnce(taskId: string): boolean {
  if (isAlreadyClaimed(taskId)) return false
  claimedIds.add(taskId)
  const records = readClaimRecords()
  if (!records.some((r) => r.id === taskId)) {
    records.push({ id: taskId, at: Date.now() })
    writeClaimRecords(records)
  }
  try {
    channel?.postMessage({ type: 'claimed', id: taskId })
  } catch {
    // ignore channel errors
  }
  return true
}

function formatLocation(item: AgentTaskNotification): string {
  if (item.chapterTitle) {
    return item.volumeName ? `${item.volumeName} · ${item.chapterTitle}` : item.chapterTitle
  }
  if (item.source === 'organizer') return '主编收件箱'
  if (item.workflowKind === 'blueprint' || item.workflowKind === 'blueprint_outlines') {
    return '立项蓝图'
  }
  if (item.source === 'chief_chat') return '主编对话'
  return '全书任务'
}

function showInPageCard(
  item: AgentTaskNotification,
  onJump?: (item: AgentTaskNotification) => void,
  preview = false,
) {
  const key = preview ? `preview:${++previewSeq}` : item.id
  if (internals.has(key)) return

  // Enforce max visible cards by dismissing oldest
  while (internals.size >= MAX_VISIBLE_CARDS) {
    const oldestKey = internals.keys().next().value
    if (!oldestKey) break
    dismissNotification(oldestKey)
  }

  const entry: ActiveNotificationInternal = {
    key,
    item,
    preview,
    durationMs: AUTO_DISMISS_MS,
    remainingMs: AUTO_DISMISS_MS,
    startedAt: Date.now(),
    paused: false,
    onJump,
  }
  entry.timer = setTimeout(() => {
    dismissNotification(key)
  }, entry.remainingMs)
  internals.set(key, entry)
  syncActiveList()
}

function showNativeBrowserNotification(
  item: AgentTaskNotification,
  onJump: (item: AgentTaskNotification) => void,
): boolean {
  if (!isBrowserNotificationSupported() || Notification.permission !== 'granted') return false
  try {
    const statusText = item.status === 'done' ? '已完成' : '执行异常'
    const title = `${item.workflowLabel}${statusText} · XuanDe`
    const loc = formatLocation(item)
    const line1 = item.bookTitle ? `《${item.bookTitle}》 · ${loc}` : loc
    const line2 =
      item.status === 'failed' && item.error
        ? `异常：${item.error.slice(0, 90)}`
        : item.agentCount > 1
          ? `最后完成：${item.roleLabel}（共 ${item.agentCount} 个 Agent）`
          : `${item.roleLabel}${item.taskLabel && item.taskLabel !== item.workflowLabel ? ' · ' + item.taskLabel : ''}`

    const native = new Notification(title, {
      body: `${line1}\n${line2}`,
      icon: '/xuande-192.png',
      badge: '/xuande-192.png',
      tag: `xuande-task-${item.id}`,
      silent: false,
      requireInteraction: false,
    })
    const autoClose = setTimeout(() => {
      try {
        native.close()
      } catch {
        // ignore
      }
    }, NATIVE_CLOSE_MS)
    native.onclick = () => {
      clearTimeout(autoClose)
      try {
        window.focus()
      } catch {
        // ignore
      }
      try {
        native.close()
      } catch {
        // ignore
      }
      onJump(item)
    }
    native.onclose = () => {
      clearTimeout(autoClose)
    }
    return true
  } catch {
    return false
  }
}

function flushPendingHidden() {
  if (typeof document === 'undefined' || document.visibilityState !== 'visible') return
  if (!pendingHidden.length) return
  const now = Date.now()
  const items = pendingHidden.splice(0, pendingHidden.length)
  if (!notifyEnabled.value) return
  for (const entry of items) {
    if (now - entry.queuedAt > PENDING_HIDDEN_TTL_MS) continue
    if (!claimNotificationOnce(entry.item.id)) continue
    showInPageCard(entry.item, entry.onJump, false)
  }
}

export function initNotificationListeners() {
  if (listenersBound || typeof window === 'undefined') return
  listenersBound = true

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(CHANNEL_NAME)
      channel.onmessage = (evt) => {
        const data = evt.data as { type?: string; id?: string } | null
        if (data?.type === 'claimed' && typeof data.id === 'string') {
          claimedIds.add(data.id)
        }
      }
    } catch {
      channel = null
    }
  }

  window.addEventListener('storage', (evt) => {
    if (evt.key === NOTIFY_ENABLED_KEY) {
      notifyEnabled.value = evt.newValue === '1'
    } else if (evt.key === NOTIFIED_IDS_KEY) {
      for (const r of readClaimRecords()) claimedIds.add(r.id)
    }
  })

  window.addEventListener('focus', () => {
    refreshBrowserPermission()
    flushPendingHidden()
  })

  document.addEventListener('visibilitychange', () => {
    refreshBrowserPermission()
    if (document.visibilityState === 'visible') {
      flushPendingHidden()
    }
  })
}

export async function toggleNotifications(enable: boolean): Promise<{
  enabled: boolean
  permission: BrowserNotifyPermission
  message: string
}> {
  if (!enable) {
    notifyEnabled.value = false
    writeStoredEnabled(false)
    pendingHidden.length = 0
    return {
      enabled: false,
      permission: refreshBrowserPermission(),
      message: '已关闭任务完成通知',
    }
  }

  // Only request browser permission when user explicitly turns notifications ON
  let perm = refreshBrowserPermission()
  if (perm === 'default' && isBrowserNotificationSupported()) {
    try {
      const res = await Notification.requestPermission()
      perm = res === 'granted' || res === 'denied' || res === 'default' ? res : 'unsupported'
      browserPermission.value = perm
    } catch {
      perm = refreshBrowserPermission()
    }
  }

  notifyEnabled.value = true
  writeStoredEnabled(true)

  if (perm === 'granted') {
    return {
      enabled: true,
      permission: perm,
      message: '已开启任务完成通知（已获浏览器通知授权）',
    }
  }
  if (perm === 'denied') {
    return {
      enabled: true,
      permission: perm,
      message: '已开启站内定制通知；浏览器系统通知已被拦截，如需后台提醒请在地址栏允许通知',
    }
  }
  if (perm === 'unsupported') {
    return {
      enabled: true,
      permission: perm,
      message: '已开启站内定制通知；当前非安全连接环境不支持浏览器系统通知',
    }
  }
  return {
    enabled: true,
    permission: perm,
    message: '已开启站内定制通知；浏览器通知尚未授权，重新开启可再次申请权限',
  }
}

export function dispatchTaskNotification(
  item: AgentTaskNotification,
  onJump: (item: AgentTaskNotification) => void,
  opts: { suppressed?: boolean } = {},
) {
  initNotificationListeners()
  if (!item?.id) return
  if (opts.suppressed) {
    claimNotificationOnce(item.id)
    return
  }
  if (!notifyEnabled.value) return
  if (isAlreadyClaimed(item.id)) return

  const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible'
  if (isVisible) {
    if (!claimNotificationOnce(item.id)) return
    showInPageCard(item, onJump, false)
    return
  }

  // Hidden tab: yield briefly so any visible sibling tab can claim and show the custom in-page card first
  setTimeout(() => {
    if (!notifyEnabled.value || isAlreadyClaimed(item.id)) return
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      if (!claimNotificationOnce(item.id)) return
      showInPageCard(item, onJump, false)
      return
    }
    const perm = refreshBrowserPermission()
    if (perm === 'granted') {
      if (!claimNotificationOnce(item.id)) return
      showNativeBrowserNotification(item, onJump)
      return
    }
    // Browser system notification unavailable: queue briefly to show once upon returning to tab
    if (pendingHidden.length >= MAX_VISIBLE_CARDS) {
      pendingHidden.shift()
    }
    pendingHidden.push({ item, onJump, queuedAt: Date.now() })
  }, HIDDEN_CLAIM_DELAY_MS)
}

export function showPreviewNotification(onJump?: (item: AgentTaskNotification) => void) {
  const now = Date.now()
  const sample: AgentTaskNotification = {
    id: `preview-${now}`,
    seq: 0,
    source: 'workflow',
    status: 'done',
    bookId: '',
    bookTitle: '山河纪',
    chapterId: '',
    chapterTitle: '第十二章 雨夜破局',
    volumeName: '第一卷',
    role: 'writer',
    roleLabel: '执笔',
    workflowKind: 'draft_generate',
    workflowLabel: '章节起草',
    taskLabel: '终稿润色与场景衔接',
    agentCount: 4,
    model: 'preview',
    error: '',
    startedAt: now - 42_000,
    finishedAt: now,
  }
  showInPageCard(sample, onJump, true)
}

export function pauseNotification(key: string) {
  const entry = internals.get(key)
  if (!entry || entry.paused) return
  if (entry.timer) {
    clearTimeout(entry.timer)
    entry.timer = undefined
  }
  const elapsed = Date.now() - entry.startedAt
  entry.remainingMs = Math.max(400, entry.remainingMs - elapsed)
  entry.paused = true
  syncActiveList()
}

export function resumeNotification(key: string) {
  const entry = internals.get(key)
  if (!entry || !entry.paused) return
  entry.paused = false
  entry.startedAt = Date.now()
  entry.timer = setTimeout(() => {
    dismissNotification(key)
  }, entry.remainingMs)
  syncActiveList()
}

export function dismissNotification(key: string) {
  const entry = internals.get(key)
  if (!entry) return
  if (entry.timer) clearTimeout(entry.timer)
  internals.delete(key)
  syncActiveList()
}

export function clearAllNotifications() {
  for (const entry of internals.values()) {
    if (entry.timer) clearTimeout(entry.timer)
  }
  internals.clear()
  pendingHidden.length = 0
  syncActiveList()
}
