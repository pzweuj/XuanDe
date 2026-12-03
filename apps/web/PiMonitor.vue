<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { protocolNames, thinkingLevelNames, type GatewayProtocol, type PiActivityState } from './client'

const props = defineProps<{
  active: boolean
  status?: string
  stage?: string
  activity?: PiActivityState | null
  startedAt?: number
  usageText?: string
  defaultOpen?: boolean
}>()

const expanded = ref(Boolean(props.defaultOpen))
const now = ref(Date.now())
let ticker: ReturnType<typeof setInterval> | undefined

function syncTicker() {
  if (props.active) {
    if (!ticker) {
      now.value = Date.now()
      ticker = setInterval(() => {
        now.value = Date.now()
      }, 1000)
    }
  } else if (ticker) {
    clearInterval(ticker)
    ticker = undefined
    now.value = Date.now()
  }
}

onMounted(syncTicker)
watch(() => props.active, syncTicker)
onBeforeUnmount(() => {
  if (ticker) clearInterval(ticker)
})

const originTime = computed(() => props.activity?.startedAt || props.startedAt || now.value)
const endTime = computed(() =>
  props.active ? now.value : (props.activity?.finishedAt || now.value),
)
const elapsedSec = computed(() => Math.max(0, Math.floor((endTime.value - originTime.value) / 1000)))

function formatDuration(totalSec: number) {
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function formatOffset(at: number) {
  const sec = Math.max(0, Math.floor((at - originTime.value) / 1000))
  return '+' + formatDuration(sec)
}

const phaseLabel = computed(() => {
  const p = props.activity?.phase
  if (p === 'queued') return '排队中'
  if (p === 'connecting') return '等待模型响应'
  if (p === 'thinking')
    return props.activity?.thinkingChars
      ? `深度思考中（已思考 ${props.activity.thinkingChars.toLocaleString()} 字）`
      : '深度思考中'
  if (p === 'tool') return '正在调用查书工具'
  if (p === 'streaming')
    return props.activity?.outputChars
      ? `流式生成中（已输出 ${props.activity.outputChars.toLocaleString()} 字）`
      : '流式生成中'
  if (p === 'repairing') return '自修复 / 重试中'
  if (p === 'done' || props.status === 'done') return '执行完成'
  if (p === 'cancelled' || props.status === 'cancelled') return '已取消'
  if (p === 'failed' || props.status === 'failed') return '执行异常'
  return props.active ? 'Pi 运行中' : '已结束'
})

const events = computed(() => [...(props.activity?.events ?? [])].reverse())
const protocolLabel = computed(() => {
  const p = props.activity?.protocol as GatewayProtocol | undefined
  return p && p in protocolNames ? protocolNames[p] : (p || '')
})
</script>
<template>
  <section class="pi-monitor" :data-active="active ? 'true' : 'false'" aria-label="Pi 运行状态">
    <button
      type="button"
      class="pi-mon-head"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span class="pi-dot" :data-phase="activity?.phase ?? status ?? ''"></span>
      <span class="pi-mon-summary">
        <strong>Pi {{ phaseLabel }}</strong>
        <small v-if="activity?.role || activity?.model">
          {{ [activity?.role, activity?.model].filter(Boolean).join(' · ') }}
        </small>
      </span>
      <span class="pi-mon-right">
        <span class="pi-timer">{{ active ? '已运行' : '耗时' }} {{ formatDuration(elapsedSec) }}</span>
        <span class="pi-toggle">{{ expanded ? '收起' : '展开详情' }}</span>
      </span>
    </button>

    <div v-if="expanded" class="pi-mon-body">
      <div class="pi-meta-grid">
        <span v-if="stage"><strong>当前阶段：</strong>{{ stage }}</span>
        <span v-if="activity?.role"><strong>执行角色：</strong>{{ activity.role }}</span>
        <span v-if="activity?.model"><strong>使用模型：</strong>{{ activity.model }}</span>
        <span v-if="protocolLabel"><strong>接口协议：</strong>{{ protocolLabel }}</span>
        <span v-if="activity?.thinkingLevel">
          <strong>思考强度：</strong>{{ thinkingLevelNames[activity.thinkingLevel] ?? activity.thinkingLevel }}
        </span>
        <span v-if="activity?.timeoutSec"><strong>单次超时上限：</strong>{{ activity.timeoutSec }} 秒</span>
        <span v-if="activity?.thinkingChars">
          <strong>思考字符：</strong>{{ activity.thinkingChars.toLocaleString() }}
        </span>
        <span v-if="activity?.outputChars">
          <strong>输出字符：</strong>{{ activity.outputChars.toLocaleString() }}
        </span>
        <span v-if="usageText"><strong>{{ usageText }}</strong></span>
      </div>

      <div v-if="activity?.thinkingPreview" class="pi-thinking-box">
        <small class="muted">模型思考片段（实时截取）</small>
        <p>{{ activity.thinkingPreview }}</p>
      </div>

      <ol v-if="events.length" class="pi-events">
        <li v-for="(ev, idx) in events" :key="ev.at + '-' + idx" :data-kind="ev.kind">
          <code>{{ formatOffset(ev.at) }}</code>
          <span>{{ ev.text }}</span>
        </li>
      </ol>
      <p v-else class="muted" style="margin: 0; font-size: 12px">暂无更多详细步骤记录。</p>
    </div>
  </section>
</template>
<style scoped>
.pi-monitor {
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--paper);
  overflow: hidden;
  margin: 8px 0 10px;
}
.pi-monitor[data-active='true'] {
  border-color: var(--info-border);
  background: var(--info-soft-bg);
}
.pi-mon-head {
  width: 100%;
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: 8px 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
}
.pi-mon-head:hover {
  background: var(--hover-soft);
}
.pi-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
  background: var(--muted-weak);
}
.pi-monitor[data-active='true'] .pi-dot {
  background: var(--accent);
  box-shadow: 0 0 0 3px var(--info-ring);
  animation: pi-pulse 1.5s ease-in-out infinite;
}
.pi-dot[data-phase='done'] {
  background: var(--ok-dot);
}
.pi-dot[data-phase='failed'] {
  background: var(--err-dot);
}
@keyframes pi-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.85);
  }
}
.pi-mon-summary {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.pi-mon-summary strong {
  font-size: 12.5px;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pi-mon-summary small {
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pi-mon-right {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
}
.pi-timer {
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  font-weight: 600;
  color: var(--accent);
}
.pi-toggle {
  color: var(--muted);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.pi-mon-body {
  border-top: 1px solid var(--line);
  padding: 10px 12px;
  display: grid;
  gap: 10px;
  background: var(--sheet);
}
.pi-meta-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12px;
  color: var(--muted);
}
.pi-meta-grid strong {
  color: var(--ink);
  font-weight: 600;
}
.pi-thinking-box {
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--paper);
  border: 1px dashed var(--line-dashed);
}
.pi-thinking-box small {
  display: block;
  font-size: 11px;
  margin-bottom: 4px;
}
.pi-thinking-box p {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--muted);
  white-space: pre-wrap;
  word-break: break-word;
}
.pi-events {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 5px;
  max-height: 180px;
  overflow: auto;
  font-size: 12px;
}
.pi-events li {
  display: flex;
  align-items: baseline;
  gap: 8px;
  line-height: 1.45;
}
.pi-events code {
  flex: none;
  font-size: 11px;
  color: var(--muted);
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
}
.pi-events li[data-kind='error'] span {
  color: var(--err-ink);
}
.pi-events li[data-kind='done'] span {
  color: var(--ok-ink);
  font-weight: 600;
}
.pi-events li[data-kind='repair'] span,
.pi-events li[data-kind='retry'] span {
  color: var(--warn-ink);
}
</style>
