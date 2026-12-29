<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { enumPurpose, fieldPurpose } from './compatibility-members'

type Entry = { name: string; group: string; signatures: string[]; detail?: string }
const props = defineProps<{ entries: readonly Entry[]; label: string; example: string; complete?: boolean }>()
const query = ref('')
const group = ref('')
const page = ref(1)
const pageSize = 15
const groups = computed(() => [...new Set(props.entries.map(entry => entry.group))])
const searchIndex = computed(() => props.entries.map(entry => {
  const signatures = entry.signatures.join('\n')
  const fields = /^(types|enums)\./.test(entry.name)
    ? Array.from(signatures.matchAll(/^(\w+)(?::| =)/gm), m => `${entry.name}.${m[1]}`).join(' ') : ''
  return [entry.name, entry.group, signatures, entry.detail, fields].join(' ').toLowerCase()
}))
const matches = computed(() => {
  const terms = query.value.toLowerCase().trim().split(/\s+/).filter(Boolean)
    .map(term => term.replace(/^telebox\./, '').replace(/^types\.(?=(message|chat|user)\.)/, '').replace(/\(\)$/, ''))
  if (!group.value && !terms.length) return props.entries
  const index = terms.length ? searchIndex.value : null
  const found = props.entries.filter((entry, i) => {
    if (group.value && entry.group !== group.value) return false
    return index === null || terms.every(term => index[i].includes(term))
  })
  // A type or method can appear in many other entries' signatures and notes.
  if (terms.length === 1) {
    const member = /^(?:(?:types|enums)\.)?(\w+)\.(\w+)$/.exec(terms[0])
    if (member) {
      const owner = found.find(entry => /^(types|enums)\./.test(entry.name) && entry.name.toLowerCase().endsWith(`.${member[1]}`))
      if (owner) {
        const declaration = owner.signatures.join('\n').split('\n').find(line =>
          /^(\w+)(?::| =)/.exec(line)?.[1].toLowerCase() === member[2])
        if (declaration) {
          const [kind, type] = owner.name.split('.')
          const key = `${type}.${declaration.split(/[: ]/, 1)[0]}`
          const detail = kind === 'enums' ? enumPurpose[key] : fieldPurpose[key]
          return [{ ...owner, detail, signatures: [declaration] }]
        }
      }
    }
    const exact = found.findIndex(entry => {
      const name = entry.name.toLowerCase()
      return name === terms[0] || name.endsWith(`.${terms[0]}`)
    })
    if (exact > 0) found.unshift(...found.splice(exact, 1))
  }
  return found
})
const pages = computed(() => Math.max(1, Math.ceil(matches.value.length / pageSize)))
const visible = computed(() => matches.value.slice((page.value - 1) * pageSize, page.value * pageSize))

function displaySignature(signature: string) {
  if (signature.length < 120 || !/^(?:await )?(?:Client|Conversation|Message|Chat|User)\.\w+\(/.test(signature)) return signature
  // Break before named arguments, never inside a tuple, generic type or default expression.
  return signature.replace('(', '(\n  ').replace(/, (?=\*\*?\w+:|\w+:|\*, )/g, ',\n  ').replace(') → ', '\n) → ')
}
watch([query, group], () => { page.value = 1 })
// Keep all declarations available to browser Find and readers without scripts.
const fullText = computed(() => props.entries.map(entry =>
  [entry.name, entry.detail, ...entry.signatures].filter(Boolean).join('\n')).join('\n\n'))
</script>

<template>
  <div class="reference-catalog" role="region" :aria-label="label">
    <details v-if="complete && !query && !group">
      <summary>展开全部{{ label }}（可用浏览器查找）</summary>
      <code class="signature">{{ fullText }}</code>
    </details>
    <div class="controls">
      <label>搜索{{ label }} <input v-model="query" type="search" :placeholder="example"></label>
      <label v-if="groups.length > 1">分类
        <select v-model="group" :aria-label="`${label}分类`">
          <option value="">全部</option>
          <option v-for="item in groups" :key="item">{{ item }}</option>
        </select>
      </label>
    </div>
    <div class="controls pager">
      <span role="status" aria-atomic="true">{{ matches.length }} 条结果 · 第 {{ page }} / {{ pages }} 页</span>
      <button type="button" :disabled="page <= 1" @click="page--">上一页</button>
      <button type="button" :disabled="page >= pages" @click="page++">下一页</button>
    </div>
    <dl v-if="visible.length">
      <template v-for="entry in visible" :key="entry.name">
        <dt><code>{{ entry.name }}</code> <small>{{ entry.group }}</small></dt>
        <dd>
          <p v-if="entry.detail">{{ entry.detail }}</p>
          <code v-for="signature in entry.signatures" :key="signature" class="signature">{{ displaySignature(signature) }}</code>
        </dd>
      </template>
    </dl>
    <p v-else>没有匹配项。试试减少关键词或将分类改为「全部」。</p>
  </div>
</template>

<style scoped>
.reference-catalog details { margin-bottom: 0.85rem; }
.reference-catalog summary { cursor: pointer; color: var(--vp-c-brand-1); }
.controls { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; align-items: center; }
.controls label { display: flex; align-items: center; flex-wrap: wrap; gap: 0.4rem; max-width: 100%; }
.controls input, .controls select, .controls button {
  border: 1px solid var(--vp-c-text-3);
  border-radius: 0.35rem;
  padding: 0.3rem 0.55rem;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  min-width: 0;
  max-width: 100%;
  min-height: 2.5rem;
}
.reference-catalog :focus-visible { outline: 2px solid var(--vp-c-brand-1); outline-offset: 2px; }
.controls button:disabled { opacity: 0.45; cursor: not-allowed; }
.pager { margin-top: 0.75rem; }
.reference-catalog dt { border-top: 1px solid var(--vp-c-divider); margin-top: 0.85rem; padding-top: 0.75rem; }
.reference-catalog small { color: var(--vp-c-text-2); }
.reference-catalog dd { margin: 0.35rem 0 0; }
.reference-catalog dd p { margin: 0.4rem 0 0; white-space: pre-line; }
.reference-catalog code, .reference-catalog dd { overflow-wrap: anywhere; }
.reference-catalog .signature { display: block; white-space: pre-wrap; margin: 0.45rem 0; line-height: 1.65; padding: 0.5rem; }
</style>
