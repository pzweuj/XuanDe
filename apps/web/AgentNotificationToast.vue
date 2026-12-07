<script setup lang="ts">
import type { AgentTaskNotification } from './client'
import {
  activeNotifications,
  dismissNotification,
  pauseNotification,
  resumeNotification,
  type ActiveTaskNotification,
} from './notifications'
import UiIcon from './UiIcon.vue'

const emit = defineEmits<{
  jump: [item: AgentTaskNotification]
}>()

function formatLocation(item: AgentTaskNotification) {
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

function formatDuration(item: AgentTaskNotification) {
  const sec = Math.max(0, Math.round((item.finishedAt - item.startedAt) / 1000))
  if (sec < 1) return ''
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return s > 0 ? `${m}m ${s}s` : `${m}m`
}

function handleJump(entry: ActiveTaskNotification) {
  dismissNotification(entry.key)
  if (entry.preview) return
  if (entry.onJump) {
    entry.onJump(entry.item)
  } else {
    emit('jump', entry.item)
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="activeNotifications.length"
      class="xn-viewport"
      role="region"
      aria-label="Agent 任务完成提醒"
      aria-live="polite"
    >
      <TransitionGroup name="xn-card" tag="div" class="xn-stack">
        <article
          v-for="entry in activeNotifications"
          :key="entry.key"
          class="xn-card"
          :data-status="entry.item.status"
          :data-paused="entry.paused ? 'true' : 'false'"
          @mouseenter="pauseNotification(entry.key)"
          @mouseleave="resumeNotification(entry.key)"
          @focusin="pauseNotification(entry.key)"
          @focusout="resumeNotification(entry.key)"
        >
          <span class="xn-accent" aria-hidden="true"></span>
          <div class="xn-body">
            <header class="xn-head">
              <span class="xn-emblem" :data-status="entry.item.status" aria-hidden="true">
                <UiIcon :name="entry.item.status === 'done' ? 'check' : 'activity'" />
              </span>
              <div class="xn-head-text">
                <div class="xn-title-row">
                  <strong class="xn-title">
                    {{ entry.item.workflowLabel }}{{ entry.item.status === 'done' ? '已完成' : '执行异常' }}
                  </strong>
                  <span v-if="formatDuration(entry.item)" class="xn-duration">
                    {{ formatDuration(entry.item) }}
                  </span>
                </div>
                <div class="xn-chips">
                  <span class="xn-chip xn-chip-role">
                    {{ entry.item.agentCount > 1 ? `最后完成 · ${entry.item.roleLabel}` : entry.item.roleLabel }}
                  </span>
                  <span v-if="entry.item.agentCount > 1" class="xn-chip xn-chip-multi">
                    共 {{ entry.item.agentCount }} 个 Agent
                  </span>
                </div>
              </div>
              <button
                type="button"
                class="xn-close"
                aria-label="关闭提醒"
                title="关闭"
                @click="dismissNotification(entry.key)"
              >
                <UiIcon name="x" />
              </button>
            </header>

            <div class="xn-meta">
              <div class="xn-loc">
                <UiIcon name="book" />
                <span class="xn-book" v-if="entry.item.bookTitle">《{{ entry.item.bookTitle }}》</span>
                <span class="xn-sep" v-if="entry.item.bookTitle" aria-hidden="true">›</span>
                <span class="xn-ch">{{ formatLocation(entry.item) }}</span>
              </div>
              <p v-if="entry.item.status === 'failed' && entry.item.error" class="xn-err">
                {{ entry.item.error }}
              </p>
              <p
                v-else-if="entry.item.taskLabel && entry.item.taskLabel !== entry.item.workflowLabel"
                class="xn-sub"
              >
                {{ entry.item.agentCount > 1 ? '末位节点：' : '执行任务：' }}{{ entry.item.taskLabel }}
              </p>
            </div>

            <footer class="xn-foot">
              <span class="xn-tag">{{ entry.preview ? '定制样式预览' : '单次提醒' }}</span>
              <div class="xn-actions">
                <button
                  type="button"
                  class="xn-btn xn-btn-ghost"
                  @click="dismissNotification(entry.key)"
                >
                  知道了
                </button>
                <button
                  v-if="!entry.preview && entry.item.bookId"
                  type="button"
                  class="xn-btn xn-btn-primary"
                  @click="handleJump(entry)"
                >
                  前往查看<UiIcon name="arrow-right" />
                </button>
              </div>
            </footer>
          </div>

          <span
            class="xn-progress"
            :style="{ '--xn-duration': entry.durationMs + 'ms' }"
            aria-hidden="true"
          ></span>
        </article>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<style scoped>
.xn-viewport {
  position: fixed;
  right: 22px;
  bottom: 22px;
  z-index: 1200;
  width: min(392px, calc(100vw - 28px));
  pointer-events: none;
}

.xn-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.xn-card {
  position: relative;
  display: flex;
  overflow: hidden;
  pointer-events: auto;
  border-radius: 14px;
  border: 1px solid var(--line-strong);
  background: var(--sheet);
  color: var(--ink);
  box-shadow:
    var(--shadow-lg),
    0 0 0 1px rgba(255, 255, 255, 0.04) inset;
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  transition:
    transform 0.24s cubic-bezier(0.22, 1, 0.36, 1),
    border-color 0.2s ease,
    box-shadow 0.2s ease;
}

.xn-card:hover {
  border-color: var(--line-hover);
  transform: translateY(-2px);
}

.xn-accent {
  width: 4px;
  flex: none;
  background: linear-gradient(180deg, var(--ok-dot) 0%, var(--accent) 100%);
}

.xn-card[data-status='failed'] .xn-accent {
  background: linear-gradient(180deg, var(--err-dot) 0%, var(--danger-solid) 100%);
}

.xn-body {
  flex: 1;
  min-width: 0;
  padding: 13px 14px 12px 13px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.xn-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.xn-emblem {
  width: 32px;
  height: 32px;
  border-radius: 10px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--ok-bg);
  color: var(--ok-ink);
  border: 1px solid var(--ok-border);
}

.xn-emblem[data-status='failed'] {
  background: var(--err-bg);
  color: var(--err-ink);
  border-color: var(--err-border);
}

.xn-emblem :deep(.ui-icon) {
  width: 16px;
  height: 16px;
}

.xn-head-text {
  flex: 1;
  min-width: 0;
}

.xn-title-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.xn-title {
  font-size: 14.5px;
  font-weight: 650;
  line-height: 1.3;
  color: var(--ink);
  letter-spacing: -0.01em;
}

.xn-duration {
  font-size: 11.5px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.xn-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 4px;
}

.xn-chip {
  display: inline-flex;
  align-items: center;
  padding: 1.5px 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.45;
  font-weight: 500;
}

.xn-chip-role {
  background: var(--info-bg);
  color: var(--info-ink);
  border: 1px solid var(--info-border);
}

.xn-chip-multi {
  background: var(--field);
  color: var(--muted);
  border: 1px solid var(--line);
}

.xn-close {
  flex: none;
  width: 26px;
  height: 26px;
  padding: 0;
  margin: -2px -4px 0 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition:
    background 0.15s ease,
    color 0.15s ease;
}

.xn-close:hover {
  background: var(--hover-bg);
  color: var(--ink);
}

.xn-close :deep(.ui-icon) {
  width: 14px;
  height: 14px;
}

.xn-meta {
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--paper);
  border: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.xn-loc {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12.5px;
  color: var(--ink-soft);
  min-width: 0;
}

.xn-loc :deep(.ui-icon) {
  width: 13px;
  height: 13px;
  flex: none;
  color: var(--muted);
}

.xn-book {
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 48%;
}

.xn-sep {
  color: var(--muted-weak);
  flex: none;
}

.xn-ch {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.xn-sub {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.xn-err {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--err-ink);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.xn-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.xn-tag {
  font-size: 11px;
  color: var(--muted-weak);
  letter-spacing: 0.02em;
}

.xn-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.xn-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
  transition:
    background 0.15s ease,
    border-color 0.15s ease,
    color 0.15s ease;
}

.xn-btn :deep(.ui-icon) {
  width: 13px;
  height: 13px;
}

.xn-btn-ghost {
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
}

.xn-btn-ghost:hover {
  background: var(--hover-bg);
  color: var(--ink);
  border-color: var(--line-hover);
}

.xn-btn-primary {
  border: 1px solid var(--primary-border);
  background: var(--primary-bg);
  color: var(--primary-ink);
}

.xn-btn-primary:hover {
  background: var(--primary-hover);
}

.xn-progress {
  position: absolute;
  left: 4px;
  right: 0;
  bottom: 0;
  height: 2.5px;
  background: linear-gradient(90deg, var(--ok-dot), var(--accent));
  opacity: 0.72;
  transform-origin: left center;
  animation: xn-countdown var(--xn-duration, 7500ms) linear forwards;
}

.xn-card[data-status='failed'] .xn-progress {
  background: var(--err-dot);
}

.xn-card[data-paused='true'] .xn-progress {
  animation-play-state: paused;
}

@keyframes xn-countdown {
  from {
    transform: scaleX(1);
  }
  to {
    transform: scaleX(0);
  }
}

.xn-card-enter-active {
  transition:
    opacity 0.28s cubic-bezier(0.22, 1, 0.36, 1),
    transform 0.32s cubic-bezier(0.22, 1, 0.36, 1);
}

.xn-card-leave-active {
  transition:
    opacity 0.2s ease,
    transform 0.22s ease;
}

.xn-card-enter-from {
  opacity: 0;
  transform: translateY(16px) scale(0.96);
}

.xn-card-leave-to {
  opacity: 0;
  transform: translateX(18px) scale(0.97);
}

.xn-card-move {
  transition: transform 0.28s cubic-bezier(0.22, 1, 0.36, 1);
}

@media (max-width: 680px) {
  .xn-viewport {
    top: 56px;
    bottom: auto;
    left: 12px;
    right: 12px;
    width: auto;
  }

  .xn-card-enter-from {
    transform: translateY(-14px) scale(0.97);
  }
}
</style>
