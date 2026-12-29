<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'

type Entry = { name: string; group: string; signatures: string[]; detail?: string; family?: string }
const props = defineProps<{ entries: readonly Entry[] }>()
const query = ref('')
const group = ref('')
const groups = computed(() => [...new Set(props.entries.map(entry => entry.group))])
const results = ref<HTMLElement | null>(null)
const pageSize = 12
const preview = 6
const page = ref(1)
const trail = ref<{ entry: Entry; page: number }[]>([])
const current = computed(() => trail.value.at(-1)?.entry)
const isAlias = (name: string) => name.startsWith('_')
const label = (name: string) => isAlias(name) ? name.replace(/^_(In|Out)_/, '').replaceAll('_', '.') : name
const key = (entry: Entry) => (entry.family?.startsWith('_In_') ? 'in:' : '') + entry.name
const targets = computed(() => new Map(props.entries.map(entry => [key(entry), entry])))

// Keep aliases intact in the index. Only split signatures on the visible page into links.
const index = computed(() => props.entries.map(entry => {
  const text = [entry.name, entry.family, ...entry.signatures, entry.detail].join(' ')
  const qualified = text.match(/_(?:In|Out)_\w+_\w+/g)?.map(label).join(' ')
  return `${text} ${qualified ?? ''}`.toLowerCase()
}))
const terms = computed(() => query.value.toLowerCase().split(/\s+/).filter(Boolean))
const matches = computed(() => {
  const text = query.value.trim().toLowerCase()
  if (!group.value && !text) return props.entries
  const exact: Entry[] = [], rest: Entry[] = []
  props.entries.forEach((entry, i) => {
    if (group.value && group.value !== entry.group) return
    if (!terms.value.every(term => index.value[i].includes(term))) return
    const name = label(entry.name).toLowerCase()
    const direct = text && (entry.name.toLowerCase() === text || name === text || name.endsWith('.' + text))
    if (direct) exact.push(entry)
    else rest.push(entry)
  })
  return exact.concat(rest)
})
const total = computed(() => current.value ? (isAlias(current.value.name) ? current.value.signatures.length : 1) : matches.value.length)
const pages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)))
const start = computed(() => (page.value - 1) * pageSize)
const visible = computed(() => current.value ? [current.value] : matches.value.slice(start.value, start.value + pageSize))
watch([query, group], () => { page.value = 1; trail.value = [] })

function lines(entry: Entry) {
  if (current.value) return isAlias(entry.name) ? entry.signatures.slice(start.value, start.value + pageSize) : entry.signatures
  if (entry.signatures.length <= preview) return entry.signatures
  const shown = entry.signatures.slice(0, preview)
  const term = terms.value.find(word => !shown.some(line => line.toLowerCase().includes(word)))
  const hit = term && entry.signatures.find(line => line.toLowerCase().includes(term))
  if (hit) shown[preview - 1] = hit
  return shown
}
function parts(line: string, entry: Entry) {
  return line.split(/(_(?:In|Out)_\w+|raw\.types\.[\w.]+)/g).map((part, i) => {
    if (i % 2 === 0) return { text: part.replace(/_RawRef\[Literal\['(\w+)'\]\]/g, '$1（不透明引用）') }
    const input = entry.name.startsWith('_In_') && targets.value.has('in:' + part)
    return { text: label(part), target: targets.value.get(input ? 'in:' + part : part) }
  })
}
async function navigate(entry?: Entry) {
  if (entry) {
    trail.value.push({ entry, page: page.value })
    page.value = 1
  } else {
    page.value = trail.value.pop()!.page
  }
  await nextTick()
  results.value?.focus({ preventScroll: true })
  results.value?.scrollIntoView({ block: 'start' })
}
</script>

<template>
  <div class="raw-catalog">
    <div class="controls">
      <label>搜索 Raw 请求和类型 <input v-model="query" type="search" placeholder="channels.GetMessages / peer"></label>
      <label>分类
        <select v-model="group">
          <option value="">全部</option>
          <option v-for="item in groups" :key="item">{{ item }}</option>
        </select>
      </label>
    </div>
    <div ref="results" class="results" tabindex="-1">
      <div class="controls">
        <button v-if="current" type="button" @click="navigate()">{{ trail.length > 1 ? '返回上一级' : '返回搜索结果' }}</button>
        <span role="status">
          <template v-if="!current">{{ total }} 条结果</template>
          <template v-else-if="isAlias(current.name)">{{ total }} 个分支</template>
          <template v-if="!current || pages > 1"> · 第 {{ page }} / {{ pages }} 页</template>
        </span>
        <template v-if="!current || pages > 1">
          <button type="button" :disabled="page <= 1" @click="page--">上一页</button>
          <button type="button" :disabled="page >= pages" @click="page++">下一页</button>
        </template>
      </div>
      <dl v-if="visible.length">
        <template v-for="entry in visible" :key="key(entry)">
          <dt v-if="isAlias(entry.name)">
            {{ entry.name.startsWith('_In_') ? '可以传什么' : '可能返回什么' }} · <code>{{ label(entry.name) }}</code>
            <small>{{ entry.name }}</small>
          </dt>
          <dt v-else>
            <code>{{ entry.name }}</code> <small>{{ entry.group }}</small>
            <button v-if="entry.family" type="button" class="link" @click="navigate(targets.get(entry.family))">{{ label(entry.family) }}</button>
          </dt>
          <dd>
            <p v-if="entry.detail">{{ entry.detail }}</p>
            <code v-for="line in lines(entry)" :key="line" class="signature">
              <template v-for="(part, i) in parts(line, entry)" :key="i">
                <button v-if="part.target" type="button" class="link" @click="navigate(part.target)">{{ part.text }}</button>
                <template v-else>{{ part.text }}</template>
              </template>
            </code>
            <span v-if="!entry.signatures.length">没有公开字段。</span>
            <button v-if="!current && entry.signatures.length > preview" type="button" class="link" @click="navigate(entry)">
              查看全部 {{ entry.signatures.length }} 个{{ isAlias(entry.name) ? '分支' : '字段' }}
            </button>
          </dd>
        </template>
      </dl>
      <p v-else>没有匹配项。试试减少关键词或将分类改为「全部」。</p>
    </div>
  </div>
</template>

<style scoped>
.raw-catalog { overflow-wrap: anywhere; }
.controls, label { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; max-width: 100%; }
.controls { column-gap: 1rem; }
input, select, .controls button {
  border: 1px solid var(--vp-c-text-3);
  border-radius: 0.35rem;
  padding: 0.3rem 0.55rem;
  background: var(--vp-c-bg-soft);
  max-width: 100%;
}
button:disabled { opacity: 0.45; cursor: not-allowed; }
.results { margin-top: 0.75rem; scroll-margin-top: 8rem; }
:focus-visible { outline: 2px solid var(--vp-c-brand-1); outline-offset: 2px; }
dt { border-top: 1px solid var(--vp-c-divider); margin-top: 0.85rem; padding-top: 0.75rem; }
small { color: var(--vp-c-text-2); margin: 0 0.5rem; }
dd { margin: 0.35rem 0 0; }
dd p { margin: 0.4rem 0 0; white-space: pre-line; }
.signature { display: block; white-space: pre-wrap; margin: 0.25rem 0; }
.link { color: var(--vp-c-brand-1); text-decoration: underline; font: inherit; text-align: left; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
</style>
