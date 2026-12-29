<script setup lang="ts">
import { ref, watch } from 'vue'
import ActionDialog from './ActionDialog.vue'
import UiIcon from './UiIcon.vue'
import {
  activeConfirmDialog,
  resolveConfirmDialog,
  type ActiveConfirmDialog,
} from './confirmDialog'

// Keep last rendered snapshot during leave transition so content never flashes blank.
const rendered = ref<ActiveConfirmDialog | null>(null)

watch(
  activeConfirmDialog,
  (val) => {
    if (val) rendered.value = val
  },
  { immediate: true },
)
</script>

<template>
  <ActionDialog
    :open="Boolean(activeConfirmDialog)"
    :title="rendered?.title ?? ''"
    :eyebrow="rendered?.eyebrow"
    :tone="rendered?.tone ?? 'warning'"
    :confirm-tone="rendered?.confirmTone"
    :icon="rendered?.icon"
    :cancel-text="rendered?.cancelText ?? '取消'"
    :confirm-text="rendered?.confirmText ?? '确认'"
    :close-label="rendered?.closeLabel ?? '关闭确认弹窗'"
    @cancel="resolveConfirmDialog(false)"
    @confirm="resolveConfirmDialog(true)"
  >
    <div v-if="rendered?.subject" class="xd-dialog-subject">{{ rendered.subject }}</div>
    <p class="xd-dialog-lead">{{ rendered?.message }}</p>
    <div
      v-if="rendered?.warning"
      class="xd-dialog-callout"
      :class="rendered.tone === 'warning' ? 'is-warn' : 'is-danger'"
    >
      <UiIcon name="alert-triangle" />
      <span>{{ rendered.warning }}</span>
    </div>
    <div v-if="rendered?.note" class="xd-dialog-callout is-note">
      <UiIcon name="info" />
      <span>{{ rendered.note }}</span>
    </div>
  </ActionDialog>
</template>
