import { content, fieldPurpose, service } from './compatibility-members'

type Advice = [detail: string, example?: string]

const botOnly = '只有 Bot 收到这类更新，用户账号没有等价订阅；把处理逻辑留在 Bot 端。'
const lifecycle = '删掉这次调用，插件自己的资源用 @on_load() 和 @on_unload() 管理。'
const events: Record<string, Advice> = {
  new_message: ['收到新消息时运行处理函数，回调可写 async def handle(client, msg)。@listener() 默认只收新来信。显式传 filters 时，若仍只要新来信，请同时写 outgoing=False, edited=False。', '@listener()'],
  edited_message: ['消息被编辑后再处理一次。例子只收来信编辑；也要处理自己的编辑时用 @listener(filters=filters.edited)。', '@listener(edited=True, outgoing=False)'],
  deleted_messages: ['消息被删除时，按批次处理删除的消息 ID。回调只收一个更新，未必能确定对话，不能对已删除消息调用绑定方法。'],
  chat_member_updated: ['跟踪成员进出群或权限改变。回调只收一个更新，不保证新旧成员资料和权限字段都齐全。'],
  chat_join_request: ['有待处理的入群申请时收到通知。回调只收一个更新，可能只给待审数量和最近申请人。要逐个处理，另用 get_chat_join_requests。'],
  user_status: ['跟踪用户在线状态的变化。回调只收一个更新；受隐私设置限制，不保证给出精确时间。'],
  poll: ['投票状态变化时收到通知。回调只收一个投票更新。若要匹配含投票的新来信，改用 @listener(filters=filters.poll, outgoing=False, edited=False)。'],
  raw_update: ['查看 Telegram 更新中可供插件读取的内容。回调只收一个经过筛选的更新，不再传原生 update、users、chats 三个参数。'],
  disconnect: ['原来在网络断开时运行的代码没有等价回调。释放插件资源可用 @on_unload()，但卸载不代表网络断开。'],
  callback_query: ['接收别人点击回调按钮时发来的请求。' + botOnly + '主动点击按钮用 await msg.click(0)。'],
  inline_query: ['接收用户发给内联机器人的查询。' + botOnly + '主动查询用 await client.get_inline_bot_results(bot, query)。'],
  chosen_inline_result: ['获知用户选中了哪条内联结果。' + botOnly + '主动发送选中结果用 send_inline_bot_result。'],
}

const unavailable: Record<string, Advice> = {
  export_session_string: ['导出登录会话会暴露账号凭据，插件没有导出接口。删除导出和保存逻辑；只需识别当前账号时取 (await client.get_me()).id。'],
  add_handler: ['要让函数在收到消息时运行，改在模块中声明异步监听函数；非消息更新按事件名用 @plugins.on。不能直接传 Pyrogram Handler 或沿用其分组。', '@listener()'],
  remove_handler: ['要让函数停止响应某些消息，改用过滤器。插件卸载时一并移除声明的监听器，没有等价的动态移除方法。'],
  run: ['要让插件持续处理消息，声明异步监听函数即可。删掉 run 和等待循环。', '@listener()'],
  start: ['启动客户端由宿主负责。' + lifecycle], stop: ['停止客户端由宿主负责。' + lifecycle],
  restart: ['插件不能重启客户端。' + lifecycle], initialize: ['初始化客户端由宿主负责。' + lifecycle],
  terminate: ['结束客户端运行由宿主负责。' + lifecycle],
  connect: ['建立连接由宿主负责。删去连接调用，直接在插件事件中使用注入的 client。'],
  disconnect: ['插件不能关闭宿主连接。删除断开连接的调用；结束本次处理直接 return。'],
  sign_in_bot: ['要以 Bot 身份登录，请使用独立的 Bot 程序。这里的用户账号不能切换成 Bot。'],
  send_game: ['发起 Bot 游戏需要 Bot 身份。用户账号没有等价的发送方法，Message.reply_game 也不可用。'],
  answer_callback_query: ['回答按钮点击产生的回调是 Bot 端操作；以用户身份点击按钮用 await msg.click(0)，两者方向相反。'],
  answer_inline_query: ['提供内联查询结果是 Bot 端操作。以用户身份查询结果用 await client.get_inline_bot_results(bot, query)。'],
}

const actions: Record<string, string> = {
  accept_terms_of_service: '接受 Telegram 服务条款', check_password: '提交两步验证密码',
  get_password_hint: '读取密码提示', log_out: '退出当前账号', recover_password: '找回两步验证密码',
  resend_code: '重新发送登录验证码', send_code: '请求登录验证码', send_recovery_code: '请求密码恢复码',
  sign_in: '登录用户账号', sign_up: '注册新账号', change_cloud_password: '更改两步验证密码',
  enable_cloud_password: '开启两步验证', remove_cloud_password: '关闭两步验证',
  answer_web_app_query: '回答 Web App 查询', delete_bot_commands: '清空机器人命令列表',
  get_bot_commands: '读取机器人命令列表', set_bot_commands: '设置机器人命令列表',
  get_bot_default_privileges: '查看机器人默认申请的管理员权限', set_bot_default_privileges: '更改机器人默认申请的管理员权限',
  get_chat_menu_button: '查看机器人私聊的菜单按钮', set_chat_menu_button: '设置机器人私聊的菜单按钮',
  get_game_high_scores: '读取游戏排行榜', set_game_score: '提交游戏分数',
}

export function excluded(name: string, group: string, event?: string): Advice {
  if (event) {
    const [detail, listener] = events[event]
    const subscribe = ['deleted_messages', 'chat_member_updated', 'chat_join_request', 'user_status', 'poll', 'raw_update'].includes(event)
    return [detail, subscribe ? `@plugins.on("telegram.${event}")` : listener]
  }
  if (unavailable[name]) return unavailable[name]
  if (!actions[name]) throw new Error(`Missing migration advice: ${name}`)
  if (group === 'bots') return [`${actions[name]}是 Bot 端操作。用户账号没有等价方法，请把这段逻辑留在 Bot 端。`]
  return [`${actions[name]}请在插件外完成。没有等价插件接口，移除相关流程，不在插件中收集验证码或密码。`]
}

const entityOffsets = '位置按 UTF-16 计算，用 msg.entity_text(entity) 取原文。'
const fieldNotes: Record<string, Advice> = {
  'Chat.id': ['直接使用带标记的 ID，不要自行去掉负号或频道前缀。'],
  'Chat.type': ['按 ChatType 判断。'],
  'Chat.title': ['私聊对方的名字看 first_name 和 last_name。'],
  'Chat.username': ['私有群或未设置用户名的对方可能没有这个值。'],
  'Chat.invite_link': ['看不到链接不代表没有设置。'],
  'Chat.members_count': ['这不是当前在线人数。'],
  'Chat.permissions': ['不是某个管理员的权限。'],
  'Chat.pinned_message': ['简略资料里不一定带有原文。'],
  'User.id': ['用户名可以改，保存用户时优先记下 ID。'],
  'User.username': ['不是显示名，对方可能没有设置。'],
  'User.photo': ['要查历史头像用 get_chat_photos。'],
  'User.mention': ['返回 Link 对象，不是 HTML 字符串。'],
  'User.phone_number': ['可能因隐私设置不可见。识别用户用 user.id。'],
  'User.status': ['隐私设置可能只允许看到大致时间。'],
  'Message.id': ['跨对话保存消息时也要记下 chat_id。'],
  'Message.chat': ['空消息可能没有 chat，确需查询时 await msg.get_chat()。'],
  'Message.from_user': ['频道或匿名发送时可为空；也检查 sender_chat，或用 await msg.get_sender() 并区分 User、Chat 和 None。'],
  'Message.sender_chat': ['不能当成 User；普通用户发言看 from_user。'],
  'Message.author_signature': ['不能当作用户 ID。'],
  'Message.reply_to_message': ['读属性不会自动查询。先看 reply_to_message_id，再显式查询；原消息不可用时仍可能返回 None。', 'original = await msg.get_reply_message()'],
  'Message.reply_to_message_id': ['有 ID 不保证能读到原消息；需要内容时 await msg.get_reply_message()。'],
  'Message.reply_to_top_message_id': ['不一定是直接回复的消息 ID。'],
  'Message.command': ['这里是字符串或 None，不是 Pyrogram 的参数列表。需要含命令名的分词读 command_parts，原始参数读 raw_args。', 'parts = msg.command_parts or []'],
  'Message.matches': ['由 filters.regex 写入。可能为 None，先判断再取第一项。'],
  'Message.empty': ['get_messages 可能只给 id 和 empty=True，不要在这种消息上调用绑定方法。'],
  'Message.link': ['私聊、空消息或无法构造链接时为 None。'],
  'Message.text': ['媒体说明看 caption。只取可见文字用 str(msg.text or msg.caption or "")，原样发回时禁用格式解析。'],
  'Message.caption': ['和 text 一样是带格式信息的 RichText。'],
  'Message.entities': [entityOffsets], 'Message.caption_entities': [entityOffsets],
  'Message.media': ['这不是可下载对象。读 msg.photo 等具体字段，或向 download_media 传 msg。'],
  'Message.media_group_id': ['查整组用 await msg.get_media_group()，不要把组标识当消息 ID。'],
  'Message.reply_markup': ['先判断键盘类型和按钮数据；await msg.click(0) 可能发消息或触发回调。'],
  'Message.forward_from': ['受隐私设置影响。'],
  'Message.forward_sender_name': ['不能靠这个名字确定对方账号。'],
  'Message.via_bot': ['不一定是发信人。'],
  'Message.web_app_data': ['用户账号不一定会收到。'],
  'Message.new_chat_members': ['缺少完整用户对象时可能只给 new_chat_member_ids，过滤器也会匹配这种情况。'],
  'Message.left_chat_member': ['缺少用户对象时也检查 left_chat_member_id。'],
  'Message.pinned_message': ['收到置顶通知不代表已经取得这条消息。'],
  'Message.reactions': ['未提供时不能假定所有计数都为零。'],
}

export function fieldAdvice(name: string, declaration: string): Advice {
  const purpose = fieldPurpose[name]
  if (!purpose) throw new Error(`Missing field purpose: ${name}`)
  const [note, code] = fieldNotes[name] ?? ['']
  if (name.endsWith('.client')) return [purpose + '在当前事件中调用，不要把绑定对象传到下一次事件。']
  if (/^Message\.(photo|animation|audio|document|video|video_note|voice|sticker)$/.test(name)) {
    return [purpose + '先判媒体对象和 file_id 都非空。只能复用 MaidBox 的 file_id，不要传 Pyrogram 保存的字符串。']
  }
  if (declaration.includes('datetime')) return [purpose + '时间带 UTC 时区，可能为 None。']
  return [purpose + note, code]
}

const filters: Record<string, Advice> = {
  all: ['处理所有送达的消息。显式 filters 会放开默认方向和编辑限制，不等于裸 @listener()。'],
  create: ['把自己的判断函数做成过滤器。回调签名为 (filter, client, message)，可同步或异步。附加参数从 filter 读取，名称不能以下划线开头。', 'filters.create(lambda f, client, msg: bool(msg.text))'],
  command: ['匹配正文或说明开头的命令，默认前缀是 /。命中后读 msg.command_parts，不读 msg.command[1:]。注册随宿主前缀变化的插件命令请用 @listener("ping")。', 'filters.command("ping", prefixes=".")'],
  regex: ['用正则表达式搜索正文或媒体说明，所有匹配写入 msg.matches；不匹配非消息更新。', 'filters.regex(r"^ping$")'],
  chat: ['只收指定对话的消息。可传 ID 或用户名；"me" 指收藏夹，不是本人发出的全部消息。', 'filters.chat("me")'],
  user: ['只收指定用户发来的消息。按 from_user 匹配，匿名或频道身份不是 User。', 'filters.user(user_id)'],
  me: ['匹配自己发出的消息或 from_user.is_self 为真的消息，不等同于 filters.chat("me")。'],
  bot: ['只收机器人发来的消息，看 from_user.is_bot。通过内联机器人发送的消息另看 filters.via_bot。'],
  incoming: ['筛出来信，按非 outgoing 判断。只要新来信时另加 edited=False，或直接用 @listener()。'],
  outgoing: ['只收自己发出的消息。自动回复时注意避免触发自身。'],
  group: ['匹配普通群和超级群中的消息。'], private: ['匹配用户私聊和机器人私聊中的消息。'],
  channel: ['匹配频道里的帖子，判断的是对话类型，不是发送者身份。'],
  linked_channel: ['筛出可能从关联频道转来的消息。检查 forward_from_chat 非空且没有 from_user，不会联网查询关联群。'],
  text: ['匹配有正文的文字消息。媒体下方的说明用 filters.caption。'],
  caption: ['匹配带文字说明的媒体消息。纯文字消息用 filters.text。'],
  reply: ['筛出回复其他消息的消息。按 reply_to_message_id 判断，不加载原消息；内容用 await msg.get_reply_message() 取。'],
  forwarded: ['筛出转发消息。按 forward_date 判断，不要求能看到原发送者。'],
  media: ['筛出有媒体类型的消息，不能据此断定附件一定能下载。'],
  media_group: ['筛出相册里的消息。按 media_group_id 判断，一次匹配一条而非整组。'],
  media_spoiler: ['筛出带剧透遮罩的媒体。检查 has_media_spoiler，不判断正文里的剧透格式。'],
  mentioned: ['筛出提到当前账号的消息。'], via_bot: ['筛出通过内联机器人发送的消息。'],
  scheduled: ['匹配等待定时发送的消息。'], from_scheduled: ['匹配从定时队列发出的消息。'],
  service: ['匹配入群、置顶、更名等系统通知。'],
  new_chat_members: ['匹配新成员入群通知。有成员对象或仅有 new_chat_member_ids 就能匹配。'],
  left_chat_member: ['匹配成员离开或被移除的通知。有成员对象或仅有 left_chat_member_id 就能匹配。'],
  pinned_message: ['匹配置顶通知。即使匹配，msg.pinned_message 仍可能为 None。'],
  game: ['识别游戏消息，不代表用户账号能调用 send_game。'],
  poll: ['匹配含投票的消息；投票变化用 @plugins.on("telegram.poll")。'],
  inline_keyboard: ['匹配消息下方带内联按钮的消息，不保证每个按钮都有 callback_data。'],
  reply_keyboard: ['匹配带回复键盘的消息，不含强制回复或移除键盘。'],
}

export function filterAdvice(name: string): Advice {
  if (filters[name]) return filters[name]
  if (service[name]) return [`匹配${service[name]}的系统通知。`]
  if (content[name]) return [`筛出包含${content[name]}的消息，匹配后读 msg.${name}。`]
  throw new Error(`Missing filter purpose: ${name}`)
}
