import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import sdk from './sdk.data'
import { notes } from './compatibility-notes'
import { excluded, fieldAdvice, filterAdvice } from './compatibility-exceptions'

type Entry = { name: string; group: string; signatures: string[]; detail: string }
type Names = Record<string, unknown>
type Upstream = {
  methods: Record<string, { group: string; core_routes: unknown[] }>
  bindings: Record<string, { alias?: string; delegates?: string[] }>
  fields: Names; filters: Names
}
type Policy = {
  versions: { pyrogram: string }; additional: Names; events: Record<string, [string, string]>
  method_exceptions: Names; binding_exceptions: Names; field_exceptions: Names
}
type Matrix = { tMap: Record<string, Record<string, string>>; groupPy: Record<string, string[]> }
type Method = { args?: string[][]; domain?: string; target?: string }
type Schema = { methods: Record<string, Method>; bindings: Record<string, Record<string, Method>> }

const groups: Record<string, string> = {
  chats: '群组与频道', contacts: '联系人', invite_links: '邀请与入群', messages: '消息', users: '用户',
  auth: '连接与认证', password: '账号密码', bots: 'Bot', utilities: '客户端管理', decorators: '装饰器',
}
const receivers: Record<string, string> = { Message: 'msg', User: 'user', Chat: 'chat', Client: 'client' }

// 默认只传必填参数。补足互斥参数、关键字参数和空调用会改变状态的情形。
const examples: Record<string, string> = {
  'Client.get_chat_history': 'msg.chat_id, limit=10',
  'Client.get_messages': 'msg.chat_id, msg.id, replies=0',
  'Client.send_message': 'msg.chat_id, text, parse_mode=ParseMode.DISABLED',
  'Client.get_users': 'user_id',
  'Client.block_user': 'user_id',
  'Client.unblock_user': 'user_id',
  'Client.download_media': 'msg, temporary=True',
  'Client.stream_media': 'msg, limit=2',
  'Client.invoke': 'raw.functions.messages.GetOnlines(peer=msg.chat_id)',
  'Client.resolve_peer': 'msg.chat_id',
  'Client.get_inline_bot_results': 'bot, query',
  'Client.get_dialogs': 'limit=10',
  'Client.get_chat_members': 'chat_id, limit=10',
  'Client.search_messages': 'chat_id, query, limit=10',
  'Client.search_messages_count': 'chat_id, query',
  'Client.search_global': 'query, limit=10',
  'Client.search_global_count': 'query',
  'Client.unpin_chat_message': 'chat_id, message_id',
  'Client.set_chat_photo': 'chat_id, photo=path',
  'Client.set_profile_photo': 'photo=path',
  'Client.set_emoji_status': 'emoji_status',
  'Client.update_profile': 'bio=bio',
  'Client.promote_chat_member': 'chat_id, user_id, privileges=privileges',
  'Client.edit_chat_invite_link': 'chat_id, invite_link, name=name',
  'Client.send_reaction': 'chat_id, message_id, emoji',
  'Client.edit_message_reply_markup': 'chat_id, message_id, reply_markup=markup',
  'Client.edit_inline_reply_markup': 'inline_message_id, reply_markup=markup',
  'Client.edit_message_text': 'chat_id, message_id, text, parse_mode=ParseMode.DISABLED',
  'Client.edit_message_caption': 'chat_id, message_id, caption, parse_mode=ParseMode.DISABLED',
  'Client.edit_inline_text': 'inline_message_id, text, parse_mode=ParseMode.DISABLED',
  'Client.edit_inline_caption': 'inline_message_id, caption, parse_mode=ParseMode.DISABLED',
  'Message.reply': '"收到", quote=True',
  'Message.reply_text': '"收到", quote=True',
  'Message.edit': '"已完成"',
  'Message.edit_text': '"已完成"',
  'Message.edit_caption': 'caption, parse_mode=ParseMode.DISABLED',
  'Message.edit_reply_markup': 'reply_markup=markup',
  'Message.click': '0',
  'Message.react': 'emoji',
  'Message.download': 'temporary=True',
  'Chat.set_photo': 'photo=path',
  'Chat.get_members': 'limit=10',
  'Chat.promote_member': 'user_id, privileges=privileges',
}

function check(ok: unknown, subject: string): asserts ok {
  if (!ok) throw new Error(`Pyrogram compatibility: ${subject}`)
}

export default {
  watch: [...sdk.watch, '../tools/coverage/{upstream,policy,matrix}.json', '../telebox/_plugin_handlers.py'],
  load(files: string[]) {
    const paths = new Map(files.map(path => [basename(path), path]))
    const source = (name: string) => readFileSync(paths.get(name)!, 'utf8')
    const upstream: Upstream = JSON.parse(source('upstream.json'))
    const policy: Policy = JSON.parse(source('policy.json'))
    const matrix: Matrix = JSON.parse(source('matrix.json'))
    const schema: Schema = JSON.parse(source('methods.schema.json'))
    const declarations = sdk.load(files)
    const methods = new Map(declarations.methods.map(row => [row.name, row]))
    const core = new Set(Object.values(matrix.tMap).flatMap(group => Object.values(group).flatMap(names => names.split(/\s+/))))
    const extra = new Set(Object.keys(policy.additional))
    const events = new Map(Object.entries(policy.events).map(([event, [name]]) => [name, event]))
    const entries: Entry[] = []
    const add = (name: string, group: string, detail: string, code?: string) => {
      check(group && detail, `missing guidance for ${name}`)
      entries.push({ name, group, detail, signatures: code ? [code] : [] })
    }
    check(Object.keys(upstream.methods).length === 179 && core.size === 122 && extra.size === 7, 'Client scope changed')
    check(Object.keys(upstream.bindings).length === 58 && Object.keys(upstream.fields).length === 126 &&
      Object.keys(upstream.filters).length === 58, 'object or filter scope changed')
    check(Object.keys(policy.binding_exceptions).join() === 'Message.reply_game' &&
      Object.keys(policy.field_exceptions).join() === 'Message.reply_to_message' &&
      Object.keys(policy.method_exceptions).sort().join() === 'export_session_string,on_message', 'migration exceptions changed')
    for (const key of [...core, ...extra]) check(upstream.methods[key] && !(core.has(key) && extra.has(key)), key)

    // 复用 SDK 的声明核对和重载；只展示调用方式与结果，不复制完整签名。
    function available(name: string, group: string, method: Method | undefined) {
      const row = methods.get(name)
      check(row?.detail, `missing SDK method or guidance: ${name}`)
      const [owner, key] = name.split('.')
      const args = examples[name] ?? method?.args?.filter(arg => arg.length === 2).map(([param]) => param).join(', ') ?? ''
      const call = `${receivers[owner]}.${key}(${args})`
      const results = row.signatures.map(signature => signature.split(' → ')[1])
      check(results.length && results.every(Boolean), `missing result: ${name}`)
      // 重载可能同时包含单条、列表和两者的联合；保留 list[User | None] 内部的空值。
      const result = results.length === 1 ? results[0] :
        [...new Set(results.flatMap(value => value.split(/ \| (?![^\[\]]*\])/)))].join(' | ')
      const iterator = /^Async(?:Iterator|Generator)\[/.test(result)
      const code = iterator ? `async for item in ${call}:\n    ...` : name === 'Client.stop_transmission' ? call : `await ${call}`
      const hint = name === 'Client.invoke' ? '仅限清单内的请求' : iterator ? `逐项得到 ${result.slice(result.indexOf('[') + 1, -1).split(',')[0]}` :
        `返回 ${result.replace(/^Coroutine\[object, object, (.*)\]$/, '$1')}`
      const note = notes[name] ?? notes[method?.target ?? key] ?? ''
      add(name, group, `${row.detail}${note}\n可用 · ${hint}`, name === 'Client.invoke' ? `result = ${code}` : code)
    }

    const handlers = source('_plugin_handlers.py')
    for (const [key, spec] of Object.entries(upstream.methods)) {
      const name = `Client.${key}`
      check(matrix.groupPy[spec.group]?.includes(key) && core.has(key) === Boolean(spec.core_routes.length), `mapping: ${name}`)
      if (core.has(key) || extra.has(key)) {
        const method = schema.methods[key]
        const category = method?.domain === 'media' ? '文件与媒体' : groups[spec.group]
        available(name, extra.has(key) ? 'Client · 补充方法' : `Client · ${category}`, method)
      } else {
        check(!methods.has(name), `new SDK method: ${name}`)
        const event = events.get(key)
        check(spec.group !== 'decorators' || event, `missing event: ${name}`)
        const [detail, code] = excluded(key, spec.group, event)
        if (code?.startsWith('@plugins.on')) check(event && handlers.includes(`"${event}"`), `unknown update: ${name}`)
        add(name, `无同名方法 · ${groups[spec.group]}`, `${detail}\n${code ? '需改写' : '不支持'}`, code)
      }
    }
    for (const [name, spec] of Object.entries(upstream.bindings)) {
      const [owner, key] = name.split('.')
      const group = `绑定 · ${owner}`
      if (name in policy.binding_exceptions) {
        check(!methods.has(name), `new SDK binding: ${name}`)
        add(name, group, '用游戏回复消息需要 Bot 专用的 send_game，用户账号没有等价操作。只想回复文字可用 await msg.reply_text("收到")。\n不支持')
        continue
      }
      const method = schema.bindings[owner][key]
      const target = method?.target
      if (target) check(spec.delegates?.includes(target) && methods.has(`Client.${target}`), `binding: ${name}`)
      available(name, group, method)
    }

    const fields = new Map<string, string>()
    for (const type of declarations.types) {
      const owner = type.name.replace(/^types\./, '')
      if (!receivers[owner]) continue
      for (const line of type.signatures.join('\n').split('\n')) {
        const match = /^(\w+): (.+)$/.exec(line)
        if (match) fields.set(`${owner}.${match[1]}`, match[2].split(' = ')[0])
      }
    }
    for (const name of Object.keys(upstream.fields)) {
      const declaration = fields.get(name)
      check(declaration, `missing SDK field: ${name}`)
      const [owner, key] = name.split('.')
      const [detail, code] = fieldAdvice(name, declaration)
      add(name, `属性 · ${owner}`, `${detail}\n可读 · ${declaration}`, code ?? `${receivers[owner]}.${key}`)
    }
    const exports = /^__all__ = \[([^\]]+)\]/m.exec(source('filters.py'))?.[1] ?? ''
    const filters = new Set([...exports.matchAll(/['"](\w+)['"]/g)].map(match => match[1]))
    for (const key of Object.keys(upstream.filters)) {
      const name = `filters.${key}`
      check(filters.has(key), `missing SDK filter: ${name}`)
      const [detail, expression] = filterAdvice(key)
      add(name, '过滤器', `${detail}\n可用`, expression ?? name)
    }
    const first = ['Client.get_chat_history', 'Client.on_message', 'Client.invoke', 'Message.reply_game',
      'Message.reply_to_message', 'Client.get_messages', 'Message.download', 'Client.send_cached_media', 'filters.command']
    const order = new Map(first.map((name, index) => [name, index]))
    entries.sort((a, b) => (order.get(a.name) ?? first.length) - (order.get(b.name) ?? first.length))
    return { entries, version: policy.versions.pyrogram }
  },
}
