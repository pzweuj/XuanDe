<script setup lang="ts">
import { ref } from 'vue'
import { api, clientId } from './client'
const props = defineProps<{ book: string }>()
const emit = defineEmits<{ done: [cid: string] }>()
const request = clientId()
const files = ref<File[]>([]),
  items = ref<{ title: string; text: string }[]>([]),
  volume = ref('第一卷'),
  encoding = ref('utf-8'),
  busy = ref(false)
async function decode() {
  items.value = await Promise.all(
    files.value.map(async (f) => ({
      title: f.name.replace(/\.(md|txt)$/i, ''),
      text: new TextDecoder(encoding.value).decode(await f.arrayBuffer()),
    })),
  )
}
async function pick(e: Event) {
  const picked = Array.from((e.target as HTMLInputElement).files ?? [])
  if (picked.length > 200) {
    alert('单次最多导入 200 个文件')
    return
  }
  const totalBytes = picked.reduce((sum, f) => sum + f.size, 0)
  if (totalBytes > 50 * 1024 * 1024) {
    alert('单次导入文件总大小不能超过 50 MB')
    return
  }
  files.value = picked
  await decode()
}
function move(i: number, d: number) {
  items.value.splice(i + d, 0, ...items.value.splice(i, 1))
}
async function submit() {
  busy.value = true
  try {
    const v = await api('/books/' + props.book + '/import', 'POST', {
      volume: volume.value,
      items: items.value,
      request,
    })
    emit('done', v.ids[0])
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <form @submit.prevent="submit">
    <label
      >每个文件导入为一章<input type="file" accept=".md,.txt" multiple required @change="pick"
    /></label>
    <div class="pair">
      <label>收录到卷<input v-model="volume" required /></label
      ><label
        >文件编码<select v-model="encoding" @change="decode">
          <option>utf-8</option>
          <option>gb18030</option>
          <option>utf-16le</option>
        </select></label
      >
    </div>
    <article v-for="(item, i) in items" class="import-item">
      <div class="actions">
        <input aria-label="章名" v-model="item.title" required /><button
          type="button"
          :disabled="i === 0"
          @click="move(i, -1)"
        >
          上移</button
        ><button type="button" :disabled="i === items.length - 1" @click="move(i, 1)">下移</button>
      </div>
      <p>{{ item.text.slice(0, 120) }}</p>
    </article>
    <button class="primary" :disabled="busy || !items.length">导入 {{ items.length }} 章</button>
  </form>
</template>
