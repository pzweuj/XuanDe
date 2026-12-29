<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import UiIcon, { type IconName } from './UiIcon.vue'

export type ActionDialogTone = 'primary' | 'warning' | 'danger' | 'info'
export type ActionDialogButtonTone = 'primary' | 'warning' | 'danger'

const props = withDefaults(
  defineProps<{
    open: boolean
    title: string
    eyebrow?: string
    tone?: ActionDialogTone
    icon?: IconName
    role?: 'alertdialog' | 'dialog'
    wide?: boolean
    cancelText?: string
    confirmText?: string
    busyText?: string
    secondaryText?: string
    secondaryTone?: 'default' | 'danger'
    confirmTone?: ActionDialogButtonTone
    busy?: boolean
    confirmDisabled?: boolean
    closeLabel?: string
    dismissible?: boolean
  }>(),
  {
    tone: 'primary',
    role: 'alertdialog',
    wide: false,
    cancelText: '取消',
    confirmText: '确认',
    secondaryTone: 'default',
    busy: false,
    confirmDisabled: false,
    closeLabel: '关闭确认弹窗',
    dismissible: true,
  },
)

const emit = defineEmits<{
  cancel: []
  confirm: []
  secondary: []
}>()

const titleId = useId()
const descId = useId()

const panelRef = ref<HTMLElement | null>(null)
const cancelBtnRef = ref<HTMLButtonElement | null>(null)
const confirmBtnRef = ref<HTMLButtonElement | null>(null)

const resolvedIcon = computed<IconName>(() => {
  if (props.icon) return props.icon
  if (props.tone === 'danger' || props.tone === 'warning') return 'alert-triangle'
  if (props.tone === 'info') return 'info'
  return 'spark'
})

const resolvedConfirmTone = computed<ActionDialogButtonTone>(() => {
  if (props.confirmTone) return props.confirmTone
  if (props.tone === 'danger') return 'danger'
  if (props.tone === 'warning') return 'warning'
  return 'primary'
})

let previouslyFocused: HTMLElement | null = null
let activeLock = false
let keydownBound = false
let savedOverflow: string | undefined

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    'button:not([disabled])',
    '[href]',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(', ')
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => el.offsetParent !== null || el === document.activeElement,
  )
}

function isTopDialog(): boolean {
  const dialogs = document.querySelectorAll<HTMLElement>('.xd-dialog')
  if (!dialogs.length || !panelRef.value) return false
  return dialogs[dialogs.length - 1] === panelRef.value
}

function onKeydown(e: KeyboardEvent) {
  if (!props.open || !isTopDialog()) return
  if (e.key === 'Escape') {
    if (props.dismissible && !props.busy) {
      e.preventDefault()
      e.stopPropagation()
      emit('cancel')
    } else {
      e.preventDefault()
      e.stopPropagation()
    }
    return
  }
  if (e.key === 'Tab' && panelRef.value) {
    const focusables = getFocusableElements(panelRef.value)
    if (!focusables.length) {
      e.preventDefault()
      return
    }
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const active = document.activeElement as HTMLElement | null
    if (e.shiftKey) {
      if (!active || !panelRef.value.contains(active) || active === first) {
        e.preventDefault()
        last.focus()
      }
    } else {
      if (!active || !panelRef.value.contains(active) || active === last) {
        e.preventDefault()
        first.focus()
      }
    }
  }
}

function acquireDialogState() {
  if (activeLock || typeof document === 'undefined') return
  activeLock = true
  previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  const current = Number(document.body.dataset.xdDialogCount || '0')
  if (current === 0) {
    savedOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
  }
  document.body.dataset.xdDialogCount = String(current + 1)
  if (!keydownBound) {
    window.addEventListener('keydown', onKeydown, true)
    keydownBound = true
  }
}

function releaseDialogState() {
  if (!activeLock || typeof document === 'undefined') return
  activeLock = false
  if (keydownBound) {
    window.removeEventListener('keydown', onKeydown, true)
    keydownBound = false
  }
  const current = Number(document.body.dataset.xdDialogCount || '0')
  const next = Math.max(0, current - 1)
  if (next === 0) {
    delete document.body.dataset.xdDialogCount
    if (savedOverflow !== undefined) {
      document.body.style.overflow = savedOverflow
      savedOverflow = undefined
    } else {
      document.body.style.overflow = ''
    }
  } else {
    document.body.dataset.xdDialogCount = String(next)
  }
  const target = previouslyFocused
  previouslyFocused = null
  if (target && target.isConnected) {
    target.focus({ preventScroll: true })
  }
}

function onBackdropClick() {
  if (!props.dismissible || props.busy) return
  emit('cancel')
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      acquireDialogState()
      void nextTick(() => {
        if (!props.open) return
        if (props.tone === 'danger' && cancelBtnRef.value) {
          cancelBtnRef.value.focus({ preventScroll: true })
        } else if (confirmBtnRef.value && !confirmBtnRef.value.disabled) {
          confirmBtnRef.value.focus({ preventScroll: true })
        } else if (cancelBtnRef.value) {
          cancelBtnRef.value.focus({ preventScroll: true })
        }
      })
    } else {
      releaseDialogState()
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  releaseDialogState()
})
</script>

<template>
  <Teleport to="body">
    <Transition name="xd-dialog">
      <div
        v-if="open"
        class="xd-dialog-backdrop"
        role="presentation"
        @click.self="onBackdropClick"
      >
        <section
          ref="panelRef"
          class="xd-dialog"
          :class="{ 'is-wide': wide }"
          :data-tone="tone"
          :role="role"
          aria-modal="true"
          :aria-labelledby="titleId"
          :aria-describedby="descId"
        >
          <span class="xd-dialog-rule" aria-hidden="true"></span>
          <header class="xd-dialog-head">
            <span class="xd-dialog-emblem" aria-hidden="true">
              <UiIcon :name="resolvedIcon" />
            </span>
            <div class="xd-dialog-heading">
              <span v-if="eyebrow" class="xd-dialog-eyebrow">{{ eyebrow }}</span>
              <h3 :id="titleId" class="xd-dialog-title">{{ title }}</h3>
            </div>
            <button
              v-if="dismissible"
              type="button"
              class="xd-dialog-close"
              :aria-label="closeLabel"
              :disabled="busy"
              @click="emit('cancel')"
            >
              <UiIcon name="x" />
            </button>
          </header>

          <div :id="descId" class="xd-dialog-body">
            <slot />
          </div>

          <footer class="xd-dialog-foot">
            <slot name="footer">
              <span v-if="dismissible" class="xd-dialog-kbd-hint" aria-hidden="true">
                <kbd>Esc</kbd> 取消
              </span>
              <div class="xd-dialog-actions">
                <button
                  ref="cancelBtnRef"
                  type="button"
                  class="xd-dialog-btn xd-dialog-btn-cancel"
                  :disabled="busy"
                  @click="emit('cancel')"
                >
                  {{ cancelText }}
                </button>
                <button
                  v-if="secondaryText"
                  type="button"
                  class="xd-dialog-btn xd-dialog-btn-secondary"
                  :class="{ 'is-danger': secondaryTone === 'danger' }"
                  :disabled="busy"
                  @click="emit('secondary')"
                >
                  {{ secondaryText }}
                </button>
                <button
                  ref="confirmBtnRef"
                  type="button"
                  class="xd-dialog-btn"
                  :class="`xd-dialog-btn-${resolvedConfirmTone}`"
                  :disabled="busy || confirmDisabled"
                  @click="emit('confirm')"
                >
                  <span v-if="busy" class="xd-dialog-spinner" aria-hidden="true"></span>
                  {{ busy && busyText ? busyText : confirmText }}
                </button>
              </div>
            </slot>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>
