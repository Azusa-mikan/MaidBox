import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { clientHelp, objectHelp } from './sdk-help';

type Entry = { name: string; group: string; signatures: string[]; detail?: string };
type Binding = { target?: string; bind?: Record<string, string> };
type Schema = {
  methods: Record<string, { overloads?: unknown[] }>;
  native?: Record<string, { name?: string }>;
  bindings: Record<string, Record<string, Binding>>;
};

// These extract the declaration layouts emitted by the SDK generators, not arbitrary Python.
const classes = (source: string) => [...source.matchAll(/^class (\w+)(?:\(([^\n]*)\))?:\n([\s\S]*?)(?=^\S|(?![\s\S]))/gm)];
const members = (body: string) => body.matchAll(/^(?:    @(overload|property)\n)?    (async )?def (\w+)\(([\s\S]*?)\)(?: -> ([^\n]+?))?:[ \t]*(?:\.\.\.)?$/gm);
const parametersOf = (args: string) => args.trim().replace(/^(?:self|cls)(?:\s*,\s*|$)/, '').replace(/\s*\n\s*/g, ' ').replace(/,\s*$/, '');
const declarations = (body: string) => [...body.matchAll(/^    ([a-zA-Z]\w*: .+)$/gm)].map(([, field]) => field);
const order = (a: Entry, b: Entry) => a.name.localeCompare(b.name, 'en');

function exportsOf(source: string) {
  const names = /^__all__ = [[(]([^]*?)[\])]/m.exec(source)?.[1];
  if (!names) throw new Error('SDK reference: missing public __all__');
  return [...names.matchAll(/['"](\w+)['"]/g)].map(([, name]) => name);
}

function bindingNote(owner: string, binding: Binding) {
  const values: Record<string, string> = {
    self: owner === 'Chat' ? '当前对话' : '当前用户', 'self.username or self': '当前对话的用户名或对话本身',
    'self.chat': '本条消息所在的对话', 'self.id': '本条消息的 ID', option: '传入的 option',
    reply_to_message_id: '优先回复指定 ID 的消息；未指定时，quote=True 回复当前消息，quote=False 发送普通消息，省略则私聊普通发送、非私聊回复当前消息',
    'self.reply_markup if isinstance(reply_markup, _PreserveMarkup) else reply_markup': '省略时沿用原键盘，传 None 不复制键盘',
  };
  const args = Object.entries(binding.bind ?? {}).map(([key, value]) => {
    if (!values[value]) throw new Error(`SDK reference: unknown binding ${binding.target}.${key}: ${value}`);
    return `${key}：${values[value]}`;
  });
  return `调用 Client.${binding.target}（${args.join('；')}）。`;
}

function methodRows(generated: string, core: string, conversation: string, schema: Schema) {
  const rows = new Map<string, Entry>();
  const help = new Map(Object.entries(clientHelp).flatMap(([group, methods]) =>
    Object.entries(methods).map(([method, detail]) => [method, { group: `Client · ${group}`, detail }] as const)));
  const clientMethods = new Set(Object.keys(schema.methods));
  for (const [key, rule] of Object.entries(schema.native ?? {})) {
    const native = key.split('.').at(-1)!;
    clientMethods.add(rule.name ?? native.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
  }
  const epoch = /^_EPOCH = (.+)$/m.exec(generated)?.[1];
  if (!epoch) throw new Error('SDK reference: missing default date');
  for (const [, className, , body] of classes([generated, core, conversation].join('\n'))) {
    const owner = className === 'ConversationMixin' ? 'Client' : className.replace(/Methods$/, '');
    if (!['Client', 'Message', 'Chat', 'User', 'Conversation'].includes(owner)) continue;
    const methods = [...members(body)];
    if (methods.length !== [...body.matchAll(/^    (?:async )?def /gm)].length) {
      throw new Error(`SDK reference: unparsed declaration in ${className}`);
    }
    for (const [, decorator, isAsync, method, args, returns] of methods) {
      if (method.startsWith('_')) continue;
      const name = `${owner}.${method}`;
      if (!returns) throw new Error(`SDK reference: missing return type for ${name}`);
      const parameters = parametersOf(args).replace(/\b_EPOCH\b/g, epoch).replace(/\b_ReplyMarkup\b/g, 'ReplyMarkup')
        .replace(' | _PreserveMarkup = _PRESERVE_MARKUP', ' = ...').replace('Unpack[_SendOptions]', 'Unpack[SendOptions]')
        .replace('Request[_Result]', 'raw.Request[T]');
      const iterates = /^(?:AsyncIterator|AsyncGenerator)\[/.test(returns);
      const usage = iterates ? `用 async for 逐项读取。${parameters.includes('limit: int = 0') ? 'limit 限制本次迭代的总量，0 不设上限。' : ''}` :
        /^(?:Awaitable|Coroutine)\[/.test(returns) ? '返回可等待对象，需要 await。' : '';
      const signature = decorator === 'property' ? `${name}: ${returns}` :
        `${isAsync && !iterates ? 'await ' : ''}${name}(${parameters}) → ${returns === '_Result' ? 'T' : returns}`;
      const binding = schema.bindings[owner]?.[method];
      const client = owner === 'Client' ? help.get(method) : undefined;
      const purpose = client?.detail ?? objectHelp[name] ?? (binding?.target ? help.get(binding.target)?.detail : undefined)
        ?? (owner === 'Message' && method.startsWith('is_') ? objectHelp[`Chat.${method}`] : undefined);
      if (!purpose) throw new Error(`SDK reference: missing Chinese explanation for ${name}`);
      const detail = [purpose, usage, binding?.target && bindingNote(owner, binding)].filter(Boolean).join(' ');
      const entry = rows.get(name) ?? { name, group: client?.group ?? owner, signatures: [], detail };
      if (decorator === 'overload' || !entry.signatures.length) entry.signatures.push(signature);
      rows.set(name, entry);
    }
  }
  const generatedNames = new Set(classes(generated).flatMap(([, owner, , body]) =>
    [...members(body)].filter(([, , , method]) => !method.startsWith('_')).map(([, , , method]) => `${owner.replace(/Methods$/, '')}.${method}`)));
  const expected = new Set([...Array.from(clientMethods.keys(), name => `Client.${name}`),
    ...Object.entries(schema.bindings).flatMap(([owner, bindings]) => Object.keys(bindings).map(name => `${owner}.${name}`))]);
  const missing = [...expected].filter(name => !generatedNames.has(name));
  const unexpected = [...generatedNames].filter(name => !expected.has(name));
  if (missing.length || unexpected.length) {
    throw new Error(`SDK reference: generated methods do not match methods.schema.json (missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'})`);
  }
  for (const [method, rule] of Object.entries(schema.methods)) {
    if (rows.get(`Client.${method}`)?.signatures.length !== (rule.overloads?.length || 1)) {
      throw new Error(`SDK reference: overload mismatch for Client.${method}`);
    }
  }
  for (const name of [...Array.from(help.keys(), method => `Client.${method}`), ...Object.keys(objectHelp), ...expected]) {
    if (!rows.has(name)) throw new Error(`SDK reference: missing method declaration for ${name}`);
  }
  return [...rows.values()].sort(order);
}

function typeRows(sources: Record<string, string>) {
  const publicTypes = sources['types.py'];
  const exports = new Set(exportsOf(publicTypes));
  const reexports = new Map([...publicTypes.matchAll(/^from \.(\w+) import (\w+) as (\w+)$/gm)]
    .map(([, module, name, exported]) => [exported, { module, name }]));
  const models = new Map<string, { module: string; parents: string; body: string }>();
  const aliases = new Map<string, string>();
  for (const module of new Set([...reexports.values()].map(declaration => declaration.module))) {
    const source = sources[`${module}.py`];
    for (const [, name, parents, body] of classes(source)) models.set(name, { module, parents, body });
    // TYPE_CHECKING can give a public alias a wider type than its runtime fallback.
    for (const [, name, value] of source.matchAll(/^(?: {0,4}type )?([A-Z]\w*) = (.+)$/gm)) {
      aliases.set(`${module}.${name}`, value);
    }
  }
  const fields = (name: string): string[] => {
    const model = models.get(name);
    if (!model) return [];
    const inherited = (model.parents ?? '').split(',').flatMap(parent => fields(parent.trim().replace(/^records\./, '')));
    const properties = [...members(model.body)].filter(([, decorator]) => decorator === 'property')
      .map(([, , , property, , returns]) => `${property}: ${returns}`);
    const merged = new Map<string, string>();
    for (const field of [...inherited, ...declarations(model.body), ...properties]) merged.set(field.split(':', 1)[0], field);
    return [...merged.values()];
  };
  const descriptions: Record<string, string> = {
    Chat: '查看消息所在的对话。id 可直接用来发消息，type 区分私聊、群组和频道。私聊不一定有 title。',
    User: '查看用户或机器人的资料。display_name 是显示名，username 可能未设置。用 is_self 判断是不是自己。',
    Message: '读消息内容或直接回复、编辑它。正文看 text，媒体说明看 caption。按 ID 查到空消息时先判断 empty，再访问 chat 等字段。',
    MessageEntity: '标出正文或说明里哪段文字带哪种格式。offset 是起点，length 是长度，都按 UTF-16 代码单元计算。',
    Link: '把网址或用户链接插进文本。再次调用可换显示文字或标记格式。',
    RichText: '保留正文或说明的格式，像 str 一样读取文字。用 html 或 markdown 取带标记的版本。',
    ReplyHeader: '查看回复的是哪条消息。message_id 是直接回复目标，top_message_id 是讨论串开头，quote_text 是引用的选段。',
    ForwardHeader: '查看转发来源。原发送者可能只有名字，没有可供查询的 ID。',
    Entity: '判断查到的对象是用户还是对话。例如 get_sender 也可能返回代表频道的 Chat。',
    Media: '识别照片、文档、视频等媒体对象的共同基类。具体文件信息看相应子类。',
    MediaSource: '指定要发送的文件从哪里来。按方法选择本地路径、二进制流、文件 ID 或媒体对象，不等同于上传句柄 InputFile。',
    FileId: '再次发送或下载已有媒体时用的 MaidBox 文件标识，不是 Pyrogram 或 Bot API 的文件 ID。',
    InputFile: '继续操作 save_file 上传的文件，例如重传其中一块。句柄仅在本次事件中有效。',
    ChatId: '指定要操作的对话。可传保留正负号的整数 ID、十进制字符串、用户名、"me" 或用户与对话对象。',
    Peer: '指定请求涉及的用户、群或频道。可以传 ChatId，也接受 resolve_peer 返回的 InputPeer。',
    ChatPermissions: '设置普通成员能做什么。可改全群默认权限，也可限制单个成员。',
    ChatPrivileges: '指定授予管理员哪些权限。普通成员权限用 ChatPermissions。',
    ChatMember: '查看某个成员在群里的身份和权限。status 区分普通成员、管理员等；成员可能以用户或对话的身份出现。',
    ChatPreview: '加入前通过邀请链接查看标题和人数。预览没有可直接发消息的 ID。',
    Dialog: '读取聊天列表里的一项。top_message 是最近消息，可能为空。unread_mark 是手动未读标记，不是未读数。',
    ChatMemberUpdated: '对比 old_chat_member 和 new_chat_member，查看成员身份或权限的变化。',
    ChatEvent: '查看一条管理日志。user 是操作者，action 指明发生了什么，再看对应的新旧值。',
    ChatEventFilter: '选择 get_chat_event_log 要查的变更，例如 deleted_messages=True 查删消息记录。',
    ChatReactions: '查看对话允许哪些表态，以及能否使用自定义表情。',
    ChatPhoto: '取用户、群或频道的头像。按需要选择小图或大图的文件 ID。',
    ChatInviteLink: '查看邀请链接的网址、到期时间、人数限制和审批要求。invite_link 是可分享的网址。',
    ChatAdminWithInviteLinks: '按管理员查看创建的邀请链接数和已撤销的链接数。',
    ChatJoinRequest: '查看谁申请加入哪个群。from_user 是申请人，invite_link 可能没有。',
    ChatJoiner: '从入群记录或待审批列表读取申请人 user、申请时间和审批情况。',
    InviteLinkImporter: '查看通过邀请链接加入的用户及对应时间。',
    Restriction: '查看 Telegram 限制访问的原因、适用平台和提示文字。',
    EmojiStatus: '给账号设置状态表情。custom_emoji_id 选表情，until_date 指定何时结束。',
    InputPhoneContact: '按电话号码和姓名构造要导入的联系人，交给 import_contacts。',
    ImportedContacts: '查看批量导入结果。users 是匹配到的用户，retry_contacts 标出需重试的联系人。',
    ImportedContact: '通过 client_id 把导入的联系人和匹配到的 user_id 对应起来。',
    PopularContact: '读取某个联系人的导入人数统计，client_id 对应提交的联系人。',
    Contact: '读取消息里的联系人名片，包括姓名、电话和可能存在的用户 ID。',
    InputMedia: '发送相册或替换附件时选择具体子类，例如 InputMediaPhoto。',
    InputMediaPhoto: '把照片放进相册或替换原附件。media 指定图片，caption 写说明，has_spoiler 控制是否先遮住图片。',
    InputMediaVideo: '把视频放进相册或替换原附件。thumb 提供缩略图，supports_streaming 标明能否边下边播。',
    InputMediaAudio: '把音乐放进媒体组或替换原附件。performer 填表演者，title 填曲名。',
    InputMediaDocument: '把文件放进媒体组或替换原附件，说明写在 caption 里。',
    InputMediaAnimation: '把原附件换成动画。media 指定动画文件，thumb 提供缩略图。',
    Animation: '读取消息中的 GIF 或无声动画信息，包括时长、尺寸和文件 ID。',
    Audio: '读取音乐的曲名、表演者和文件信息；语音消息看 Voice。',
    Document: '读取文档的文件名、大小和 MIME 类型。要复用文件看 file_id。',
    Photo: '读取照片尺寸和文件 ID。thumbs 提供可用的缩略图。',
    Sticker: '读取贴纸所属的贴纸包、关联表情和文件信息。',
    Thumbnail: '取媒体的缩略图。它的 file_id 指向小图，不是原文件。',
    StrippedThumbnail: '从 data 取消息附带的精简预览数据，不是完整图片。',
    Video: '读取普通视频的尺寸、时长和文件信息。圆形视频看 VideoNote。',
    VideoNote: '读取圆形视频消息。length 是画面边长，duration 是时长。',
    Voice: '读取语音消息的时长、波形和文件信息。音乐曲目看 Audio。',
    Location: '从位置消息中读取经纬度。',
    Venue: '读取带名称和地址的地点卡片。坐标在 location 里。',
    Dice: '查看随机动画的结果。emoji 区分玩法，value 是 Telegram 给出的点数。',
    Poll: '查看投票的问题、选项和票数。is_closed 表示投票是否已结束。',
    PollOption: '读取一个投票选项的文字和得票数。',
    Reaction: '查看一种表态的数量和选择顺序，按 emoji 或 custom_emoji_id 识别表情。',
    MessageReactions: '汇总一条消息收到的各类表态。',
    WebPage: '读取消息里链接的网页预览，包括标题、摘要和预览媒体。',
    Game: '读取游戏消息的标题、简介和预览图片。',
    GameHighScore: '查看游戏排行榜上的玩家、分数和名次。',
    VideoChatStarted: '识别通知群视频聊天已开始的服务消息。',
    VideoChatEnded: '从结束通知里读取这次视频聊天持续了多久。',
    VideoChatScheduled: '从预约通知里读取视频聊天计划开始的时间。',
    VideoChatMembersInvited: '查看这次邀请了哪些成员参加视频聊天。',
    InlineKeyboardButton: '设置消息下方的一个按钮。text 是标签，callback_data 触发回调，url 打开链接。',
    InlineKeyboardMarkup: '给消息下方加按钮。inline_keyboard 每一项是一行按钮。',
    KeyboardButton: '设置回复键盘上的一个按键，例如请求用户分享联系人或位置。',
    ReplyKeyboardMarkup: '在输入区显示回复键盘。keyboard 按行放置文字或 KeyboardButton。',
    ReplyKeyboardRemove: '移除之前显示的回复键盘，不是删除消息下方的内联按钮。',
    ForceReply: '提示收件人回复这条消息。placeholder 可给输入框加提示文字。',
    LoginUrl: '设置按钮打开的登录网址以及是否请求发送消息的权限。',
    CallbackGame: '标识按下后启动游戏的内联按钮。',
    WebAppInfo: '指定按钮要打开的网页应用地址。',
    WebAppData: '读取网页应用发回的数据以及对应的按钮文字。',
    SentWebAppMessage: '从网页应用发送结果中取内联消息 ID。',
    MenuButton: '选择机器人菜单按钮按下后显示命令还是打开网页应用。',
    MenuButtonCommands: '让菜单按钮显示机器人命令列表。',
    MenuButtonDefault: '让菜单按钮沿用默认设置。',
    MenuButtonWebApp: '用菜单按钮打开指定的网页应用，text 设置按钮文字。',
    BotCommand: '描述机器人命令菜单中的命令和说明，不是注册插件命令的装饰器。',
    BotCommandScope: '指定哪类用户或对话能看到这组机器人命令。',
    BotCommandScopeDefault: '指定未被更具体范围覆盖时显示的默认命令。',
    BotCommandScopeAllChatAdministrators: '给所有群组的管理员指定命令。',
    BotCommandScopeAllGroupChats: '给所有群聊指定命令。',
    BotCommandScopeAllPrivateChats: '给所有私聊指定命令。',
    BotCommandScopeChat: '只给指定对话设置命令。',
    BotCommandScopeChatAdministrators: '只给指定群的管理员设置命令。',
    BotCommandScopeChatMember: '只给指定对话中的某位成员设置命令。',
    InputMessageContent: '指定选中内联结果后实际发出的消息内容。',
    InputTextMessageContent: '让选中的内联结果发出一段文字。message_text 是正文，parse_mode 控制格式解析。',
    InlineQueryResult: '描述内联机器人提供的一个候选结果，不是整页查询结果。',
    InlineQueryResultArticle: '展示带标题的文章候选项，input_message_content 决定选中后发送的内容。',
    InlineQueryResultContact: '把联系人名片列为内联候选项。',
    InlineQueryResultLocation: '把地图坐标列为内联候选项。',
    InlineQueryResultVenue: '把带名称和地址的地点列为内联候选项。',
    InlineQueryResultAnimation: '用动画网址提供一个内联结果。',
    InlineQueryResultAudio: '用音频网址提供一个音乐结果，title 填曲名。',
    InlineQueryResultDocument: '用文件网址提供一个文档结果。',
    InlineQueryResultPhoto: '用图片网址提供一个照片结果。',
    InlineQueryResultVideo: '用视频网址提供一个视频结果。',
    InlineQueryResultVoice: '用语音文件网址提供一个语音结果。',
    InlineQueryResultCachedAnimation: '用已有动画的文件 ID 提供内联结果，不填网址。',
    InlineQueryResultCachedAudio: '用已有音乐的文件 ID 提供内联结果，不填网址。',
    InlineQueryResultCachedDocument: '用已有文档的文件 ID 提供内联结果，不填网址。',
    InlineQueryResultCachedPhoto: '用已有照片的文件 ID 提供内联结果，不填网址。',
    InlineQueryResultCachedSticker: '用已有贴纸的文件 ID 提供内联结果。',
    InlineQueryResultCachedVideo: '用已有视频的文件 ID 提供内联结果，不填网址。',
    InlineQueryResultCachedVoice: '用已有语音的文件 ID 提供内联结果，不填网址。',
    ChatAction: '用 send_chat_action 告诉对方你正在输入或上传文件。CANCEL 停止显示状态。',
    ChatEventAction: '判断管理日志记录的是哪种变更，例如修改群简介或取消置顶。',
    ChatMemberStatus: '从 member.status 判断成员身份，例如 OWNER 是群主，ADMINISTRATOR 是管理员。',
    ChatMembersFilter: '选择 get_chat_members 要列出哪些成员，例如 BOTS 只看机器人，ADMINISTRATORS 只看管理员。',
    ChatType: '从 chat.type 判断对话类型。GROUP 是普通群，SUPERGROUP 是超级群，CHANNEL 是频道。',
    MessageEntityType: '判断一段文字带什么格式，例如 BOLD 是粗体，TEXT_LINK 是带链接的文字。',
    MessageMediaType: '从 msg.media 判断附带什么内容。例如 PHOTO 表示照片，实际照片在 msg.photo。',
    MessageServiceType: '从 msg.service 判断发生了哪种群组或频道事件，例如成员加入或消息置顶。',
    MessagesFilter: '在 search_messages 或 search_global 中限定消息类型。EMPTY 不限类型，不是只找空消息。',
    ParseMode: '决定是否把文本标记转成格式。DEFAULT 同时解析 Markdown 和 HTML，DISABLED 原样发送。',
    PollType: '选择投票方式。REGULAR 是普通投票，QUIZ 可以设置正确答案。',
    UserStatus: '从 user.status 判断用户在线状态。RECENTLY 等只表示大致时间，不是精确的最后上线时刻。',
    ReplyMarkup: '给消息配内联按钮、回复键盘或回复提示。根据方法签名选择具体对象。',
    RawDocument: '把 Raw 请求得到的文档交给下载方法，不需要先转成 Message。',
    BotResults: '读取内联机器人返回的一页候选项。把 next_offset 传给下一次查询取得后续结果。',
    BotCallbackAnswer: '读取点击内联回调按钮后机器人给出的应答。',
    Updates: '读取 Telegram 对操作返回的更新，不保证是单条消息，也可能为 None。',
  };
  const rows: Entry[] = [...exports].map(name => {
    const declaration = reexports.get(name);
    if (!declaration) throw new Error(`SDK reference: missing type re-export for ${name}`);
    const candidate = models.get(declaration.name);
    const model = candidate?.module === declaration.module ? candidate : undefined;
    const alias = aliases.get(`${declaration.module}.${declaration.name}`);
    if (!model && !alias) throw new Error(`SDK reference: missing type declaration for ${name}`);
    const signatures = [];
    if (model) {
      for (const [, , , method, args, returns] of members(model.body)) {
        if (method === '__new__' || method === '__init__') signatures.push(`${name}(${parametersOf(args)})`);
        else if (method === '__call__') signatures.push(`${name} 实例(${parametersOf(args)}) → ${returns}`);
      }
      const body = fields(declaration.name);
      if (body.length) signatures.push(body.join('\n'));
      if (!signatures.length) signatures.push(`class ${name}${model.parents ? `(${model.parents})` : ''}`);
    } else if (name === 'InputFile') signatures.push('InputFile');
    else signatures.push(`${name} = ${alias!.replace("_RawRef[Literal['InputPeer']]", 'InputPeer')}`);
    return { name: `types.${name}`, group: 'telebox.types', signatures, detail: descriptions[name] };
  });
  const enums = sources['enums.py'];
  const groups = new Map(classes(enums).map(([, name, , body]) => [name, body]));
  for (const name of exportsOf(enums)) {
    const body = groups.get(name);
    if (!body) throw new Error(`SDK reference: missing enum declaration for ${name}`);
    const values = [...body.matchAll(/^    ([A-Z]\w* = .+)$/gm)].map(([, value]) => value);
    rows.push({ name: `enums.${name}`, group: 'telebox.enums', signatures: [values.join('\n')], detail: descriptions[name] });
  }
  const helper = '签名中的辅助类型';
  const rawAliases = new Map([...sources['_raw.pyi'].matchAll(/^(\w+): TypeAlias = (.+)$/gm)].map(([, name, hint]) => [name, hint]));
  for (const [, name, hint] of sources['_methods.py'].matchAll(/^type (\w+) = (.+)$/gm)) {
    if (exports.has(name)) continue;
    const raw = rawAliases.get(hint);
    if (hint.startsWith('_Out_') && !raw) throw new Error(`SDK reference: missing Raw return type ${hint}`);
    const value = raw?.replace(/\btypes\./g, 'raw.types.') ?? hint.replace('RawTypes.', 'raw.types.');
    const signature = name === 'InputPeer' ? 'InputPeer' : `${name} = ${value}`;
    const detail = name === 'InputPeer' ? '把对话传给要求 InputPeer 的 Raw 请求。用 await client.resolve_peer(...) 获取，仅在当前事件中使用。' :
      name === 'Progress' ? '显示上传或下载进度。回调依次接收已传字节数、总字节数或 None，以及 progress_args 中的各项。' :
      raw ? `${descriptions[name] ?? ''}在 Raw API 中搜索 ${hint}。` : descriptions[name];
    rows.push({ name, group: helper, signatures: [signature], detail });
  }
  const options = classes(sources['_conversation.py']).find(([, name]) => name === '_SendOptions');
  const predicate = /^FilterLike: TypeAlias = (.+)$/m.exec(sources['filters.py']);
  const result = /^_Result: TypeAlias = (.+)$/m.exec(sources['filters.py']);
  if (!options || !predicate || !result) throw new Error('SDK reference: missing conversation options or filter types');
  rows.push({ name: 'FilterLike', group: helper, signatures: [`FilterLike = ${predicate[1].replace(/_Result/g, result[1])}`],
    detail: '筛选哪些消息可以触发处理或算作回答。传 telebox.filters 的过滤器，或返回布尔值的同步或异步函数。' },
    { name: 'SendOptions', group: helper, signatures: [declarations(options[3]).join('\n')],
      detail: '控制 Client.ask 和 Conversation.send_message 发出的提示，不筛选回答。逐项传入，例如 parse_mode=ParseMode.DISABLED 原样发送文字，disable_notification=True 静默发送。' });
  return rows.sort(order);
}

function errorRows(source: string) {
  const exported = new Set(exportsOf(source));
  const aliases = new Map<string, string[]>();
  const reasons = new Map<string, string[]>();
  for (const [, alias, name] of source.matchAll(/^(\w+) = (\w+)$/gm)) {
    if (exported.has(alias)) aliases.set(name, [...(aliases.get(name) ?? []), alias]);
  }
  for (const [, reason, name] of source.matchAll(/^    ['"]([A-Z0-9_]+)['"]: (\w+),$/gm)) {
    reasons.set(name, [...(reasons.get(name) ?? []), reason]);
  }
  for (const [, prefix, suffix, name] of source.matchAll(/^    \(re\.compile\('\^([A-Z0-9_]+)\(\\\\d\+\)([A-Z0-9_]*)\$', re\.ASCII\), (\w+)\),$/gm)) {
    reasons.set(name, [...(reasons.get(name) ?? []), `${prefix}<n>${suffix}`]);
  }
  const factory = /^def (rpc_error\(.+?\)) -> TelegramError:/m.exec(source);
  if (!factory) throw new Error('SDK reference: missing rpc_error');
  const rows: Entry[] = [
    { name: 'errors.TelegramError', group: 'TelegramError', signatures: ['TelegramError(code: int | str, message: str, value: int | str | None = None)'],
      detail: 'Telegram 请求和桥接调用的共同异常基类。先捕获具体错误，再用它处理其余情况。' },
    { name: 'errors.rpc_error', group: 'TelegramError', signatures: [`${factory[1]} → TelegramError`],
      detail: '按错误码和原因构造对应的异常对象，不会自行抛出。' },
  ];
  const advice: Record<string, string> = {
    RPCError: '捕获 Telegram 拒绝的请求。按 code 区分大类，具体原因看 message。',
    BadRequestError: '请求参数或目标状态不符合要求。先核对 ID、参数组合和消息内容。',
    ForbiddenError: '当前账号不能执行这项操作。核对对话访问权限和群内权限。',
    UnauthorizedError: 'Telegram 未接受当前账号的授权。',
    NotFoundError: 'Telegram 未找到请求的目标。先核对 ID 和访问范围。',
    InvalidDCError: '请求需要转到另一个 Telegram 数据中心处理。',
    AuthKeyError: 'Telegram 报告授权相关错误，查看 message 辨别具体原因。',
    ServerError: 'Telegram 处理请求时出错。重试写操作前先确认是否已经生效。',
    TimedOutError: 'Telegram 处理请求超时，不代表消息一定没有发出。',
    FloodError: '请求受到频率限制。按具体错误的等待要求再操作。',
    FloodWaitError: '请求太频繁，先暂停。exc.value 给出建议等待的秒数。',
    SlowModeWaitError: '群慢速模式限制了发言频率。exc.value 给出还需等待的秒数。',
    ChatAdminRequiredError: '这项操作需要管理权限。检查当前账号在目标群或频道的权限。',
    ChatWriteForbiddenError: '当前账号不能向这个对话发消息。先查发言权限。',
    MessageNotModifiedError: '编辑没有改变消息。先比较正文、格式和按钮是否真的有变化。',
    MessageEditTimeExpiredError: '已超过允许编辑的时间。要另发消息可用 reply。',
    MessageAuthorRequiredError: '只有原作者能执行这项操作。先确认消息由谁发出。',
    MessageIdInvalidError: '消息 ID 不可用。核对 ID 是否属于目标对话、消息是否仍存在。',
    PeerIdInvalidError: '无法识别目标用户或对话。检查用户名或带正负号的完整 ID。',
    UserPrivacyRestrictedError: '对方的隐私设置不允许这项操作。',
  };
  const documented = new Set(['TelegramError', 'rpc_error']);
  for (const [, name, parent, body] of classes(source)) {
    if (!exported.has(name)) continue;
    const variants = aliases.get(name) ?? [];
    const reason = reasons.get(name) ?? [];
    const code = /^    _default_code = (\d+)$/m.exec(body)?.[1];
    const notes = [code && `RPC 码：${code}`, reason.length && `Telegram 原因：${reason.join('、')}`,
      variants.length && `别名：${variants.map(alias => `errors.${alias}`).join('、')}`];
    const detail = [advice[name], notes.filter(Boolean).join('；')].filter(Boolean).join(' ');
    rows.push({ name: `errors.${name}`, group: parent, signatures: [`class ${name}(${parent})`], detail });
    documented.add(name);
    for (const alias of variants) documented.add(alias);
  }
  if ([...exported].some(name => !documented.has(name))) throw new Error('SDK reference: missing exported error declarations');
  return rows.sort(order);
}

export default {
  watch: ['../telebox/{_methods,_sdk,_conversation,_model_base,_model_records,_format,types,enums,errors,filters}.py',
    '../telebox/_raw.pyi', '../tools/methods.schema.json'],
  load(files: string[]) {
    const sources = Object.fromEntries(files.map(path => [basename(path), readFileSync(path, 'utf8').replace(/\r\n/g, '\n')]));
    const schema: Schema = JSON.parse(sources['methods.schema.json']);
    return { methods: methodRows(sources['_methods.py'], sources['_sdk.py'], sources['_conversation.py'], schema),
      types: typeRows(sources), errors: errorRows(sources['errors.py']) };
  },
};
