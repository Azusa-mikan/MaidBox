<script setup>
import SdkReference from './SdkReference.vue'
import { data as sdk } from './sdk.data.ts'

const methods = sdk.methods.filter(entry => /^(Client|Conversation)\./.test(entry.name))
</script>

# Client API 与会话

手里有对话 ID，用 `await client.send_message(chat_id, text)` 发普通消息。已经拿到 `msg`，用 `await msg.reply(text)` 在原对话发新消息，是否回复当前消息由 [`quote`](#发送、编辑还是转发) 控制；要修改本条，用 `await msg.edit(text)`。查 [Client 和 Conversation 签名](#方法签名)；查 `Message.reply_photo`、`Chat.get_members`、`User.block` 等对象方法和字段，去[类型、枚举和绑定方法](/reference/types)。

在插件里发消息、查用户和管理群组，都可以调用 `client` 的方法。处理函数只接收 `msg` 时，用 `msg.client`。也可以像下面这样声明 `client: Client` 参数，或用 `from telebox import client` 直接导入。三种写法拿到的是同一个对象。

```python
from telebox import Client, Message, listener


@listener("whoami")
async def whoami(client: Client, msg: Message):
    me = client.me
    await msg.answer(f"当前账号 ID：{me.id}" if me else "当前账号未知")
```

只想知道当前账号是谁，像 `.whoami` 一样直接读 `client.me`。它是本地已有的账号资料，不用 `await`，也可能是 `None`。`await client.update_profile(...)` 改名后只返回是否成功，`client.me` 仍是原来的快照。要读新名字，用 `me = await client.get_me()`，再读 `me.first_name`。

## 方法签名

可搜完整名称 `Client.get_messages`、`Conversation.get_response`，也能搜参数 `reply_to_message_id`、返回类型或中文用途。多个关键词用空格隔开。要看对象已替你传了哪些参数，查[绑定方法](/reference/types#绑定方法)。

- **确定要传什么**：同名的多条签名是重载，按实参选一条。`get_users(123)` 查一个用户，`get_users([123])` 即使只查一人也会拿到列表。`| None` 表示可以传空值，有 `=` 才表示能省略；`*` 之后必须写参数名。
- **拿到结果**：带 `await` 的调用等到完成后，得到箭头右侧的结果。要逐条读 `AsyncIterator` 或 `AsyncGenerator` 返回的内容，直接用 `async for`。要开始多轮对话，用 `async with client.conversation(...)`。签名里的 `Client` 表示所属类型，调用时用小写的 `client` 实例。
- `Peer`、`MediaSource` 等[参数类型](/reference/types)可以按名查询。`raw.Request[T]` 中的 `T` 对应[具体 Raw 请求的返回类型](/reference/raw-api#可查请求清单)。

<SdkReference :entries="methods" label="方法" example="Client.get_messages / 会话" complete />

### 参数、异步迭代与对象生命周期 {#参数、异步迭代与对象生命周期}

`chat_id` 指定在哪个对话操作。操作当前对话用 `msg.chat.id`，保留负号和频道的 `-100…` 标记；发到自己的收藏夹用 `"me"`。标作 `ChatId` 的参数还可以传十进制 ID 字符串、用户名或本次事件中的 `Chat` / `User`。标作 `Peer` 时也能传 `await client.resolve_peer(...)` 返回的 `InputPeer`。指定发送或查询时间时给 `datetime` 带上时区，省略时区会按 UTC 处理。

`get_chat_history` 从新到旧按需翻页。`limit` 是本次迭代的**总条数**，默认 `0` 不设上限。只要最近几条就传正数；`break` 后不会再取下一页。只要数量，用 `await client.get_chat_history_count(chat_id)`。

- **从上次停下的地方续读**：假设最后读到的消息 ID 是 80，下次用 `client.get_chat_history(chat_id, offset_id=80, limit=20)` 从 80 之前的消息继续读，不重复读 80。不必自己给 ID 减一，消息编号可能不连续。
- **从某个时间往前查**：不知道消息 ID 时，用 `offset_date` 传入 `datetime`，查该时刻以前的历史。找到想要的位置后，续读用最后一条的 ID 即可。
- **相对起点挪动几条**：`offset` 为正就向更旧的方向跳过相应条数，为负就向更新的方向移动起点。例如 `offset_id=80, offset=-1` 可把 80 本身也读进来。迭代顺序仍是从新到旧。

同一次 `async for` 中，`offset_date` 和 `offset` 只在首次向 Telegram 取消息时使用。之后自动按上一批最后一条的 ID 继续，不会每批再跳过一次。

下面的 `.recent` 在最近十条里找一条有文字的消息，跳过命令本身，只报告消息编号和文字长度，不复制正文或媒体说明。

```python
from telebox import Message, listener


@listener("recent")
async def recent(msg: Message):
    if msg.chat is None:
        return
    async for item in msg.client.get_chat_history(msg.chat.id, limit=10):
        body = item.text or item.caption
        if item.id != msg.id and body:
            await msg.answer(f"消息 ID：{item.id}，文字长度：{len(body)} 个字符")
            break
    else:
        await msg.answer("最近十条消息里没有其他文字")
```

要在下次命令或定时任务中操作同一条消息，保存对话 ID 和消息 ID，届时重新查询。消息、用户和对话的属性只反映拿到对象时的内容，读取不会发请求；带引用的对象、文件句柄或迭代器不能跨事件继续调用。同一事件内相同的查询可能复用结果，不缓存失败。命令可以等待多次请求，但每次请求仍可能超时。后台任务见[生命周期与调度](/guide/scheduling)。

## 按 ID 查消息和回复链 {#按-id-查消息和回复链}

`get_messages` 可以取指定消息，也可以直接取它回复的那条消息。两种 ID 选一种。假设消息 30 回复 20，20 又回复 10：

- **取消息本身**：把 30 传给 `message_ids`，例如 `await client.get_messages(chat_id, 30)`，拿到消息 30。
- **取它回复的原消息**：`await client.get_messages(chat_id, reply_to_message_ids=30)` 直接取 20。反过来，要看大家对帖子的评论，用 `get_discussion_replies`。
- **一次取多条**：`await client.get_messages(chat_id, [30, 20], replies=0)` 按输入顺序返回列表。查不到的项仍占位，先看 `item.empty`，不要直接用 `item.chat.id`。只有一项的列表也返回列表。

`replies` 控制从结果往回查几层回复关系，不是要取几条评论。查 30 时默认 `replies=1`，能取到就把 20 放进 `reply_to_message`。设为 `2` 可从 20 的 `reply_to_message` 再读到 10。只要消息本身就传 `0`；负数会沿回复链一直往回查，长对话建议限制层数。

已经有 `msg` 时，`msg.reply_to_message is None` 可能只是快照没有展开。用 `original = await msg.get_reply_message()`，没有可用原文才会拿到 `None`。权限或网络错误仍会抛出，见[错误](#错误)。

## 发送、编辑还是转发 {#发送、编辑还是转发}

`quote` 控制发送新消息时是否回复当前消息。`msg.reply()` 和带 `quote` 的 `reply_*` 都遵循这条规则。在处理函数里，下面三种写法选一种：

```python
await msg.reply("你好", quote=True)   # 回复当前消息
await msg.reply("你好", quote=False)  # 直接发送普通消息
await msg.reply("你好")               # 默认私聊发送普通消息，非私聊回复当前消息
```

显式指定 `reply_to_message_id` 时，优先回复该 ID 对应的消息，不再看 `quote`。

- **另发一条**：`client.send_message` 默认发送普通消息，传 `reply_to_message_id=msg.id` 可回复当前消息。
- **必须改原文**：`edited = await msg.edit("已完成")` 返回新快照，旧的 `msg.text` 不变。媒体说明用 `edit_message_caption`，换附件用 `edit_message_media`。普通消息的编辑返回 `Message`，`edit_inline_*` 用 `inline_message_id`，返回 `bool`。
- **给命令反馈**：`msg.answer()` 优先编辑自己的命令，否则用 `msg.reply()` 发新消息。把 `quote` 或 `disable_notification` 设为 `True` 或 `False`，或使用非内联键盘，会跳过编辑，直接发新消息。传 `None` 不会让它跳过编辑。尝试编辑后，只有编辑时限已过或要求原作者时才改为发新消息，其他错误仍会抛出。
- **搬运原消息**：`forward_messages` 保留转发来源，`copy_message` 不带来源。后者遇到服务消息、游戏消息或找不到原消息时返回 `None`，并不能绕过内容保护。要连同相册其余项目一起复制，用 `copy_media_group`。

发送方法里常见的几个选项改变的是**新消息**：

- `disable_notification=True` 让消息静默送达，不响提示音。`disable_web_page_preview=True` 则隐藏正文中链接的网页预览，链接本身还在。
- `schedule_date` 指定 Telegram 何时发出这条消息，传 `datetime`。`protect_content=True` 限制收件人转发和保存内容。
- `reply_markup` 给消息配按钮或键盘，不决定回复谁。要把按钮放在消息下方，传 `InlineKeyboardMarkup`。具体方法能接收哪种键盘，见[类型和绑定方法](/reference/types)。

## 用户、对话和群成员 {#用户、对话和群成员}

`await client.get_users(user_id)` 查用户资料，可能是 `None`。批量传入 ID 或用户名时，返回列表按输入顺序保留空项。名字和用户名也可能为空，展示时可用 `user.display_name or user.first_name or str(user.id)`。

`await client.get_chat(chat_id)` 查对话资料，传邀请链接可能得到没有 `id` 的 `ChatPreview`。`get_dialogs()` 读的是聊天列表，每项是 `Dialog`，通过 `dialog.chat` 取对话。找发送者则用 `await msg.get_sender()`，频道发帖或匿名发言时可能是 `Chat`，也可能查不到。

判断某个人在群里的权限用 `get_chat_member`，不是 `get_users`。下面的 `.role` 回复一条用户消息时查该用户，传 `@用户名` 或数字 ID 也可以。管理员权限看 `member.privileges`，普通成员限制看 `member.permissions`，两者都可能未提供。

```python
from telebox import Message, listener
from telebox.enums import ParseMode


@listener("role")
async def role(msg: Message):
    if not msg.is_group or msg.chat is None:
        await msg.answer("请在群里使用")
        return
    user_id = await msg.obtain_user()
    if user_id is None:
        await msg.answer("请回复用户消息或提供用户 ID")
        return
    member = await msg.chat.get_member(user_id)
    await msg.answer(f"成员身份：{member.status.value}", parse_mode=ParseMode.DISABLED)
```

要列出管理员，用 `async for member in client.get_chat_members(chat_id, filter=ChatMembersFilter.ADMINISTRATORS)`，从 `telebox.enums` 导入 `ChatMembersFilter`。成员可见范围和管理操作取决于当前账号的群权限。

## 模型与枚举

查 [Message 字段、ChatType 枚举和绑定方法](/reference/types)。例如识别图片看 `msg.media`，拿文件 ID 要先确认 `msg.photo` 不为空，再读 `msg.photo.file_id`。

## 富文本

`parse_mode` 控制要不要把正文或媒体说明里的标记变成粗体、链接等格式。原样显示用户输入、网页内容或日志时，传 `ParseMode.DISABLED`，避免误解析。自己写格式时，默认的 `None` 或 `ParseMode.DEFAULT` 同时识别 Markdown 和 HTML；只认一种语法就选 `ParseMode.MARKDOWN` 或 `ParseMode.HTML`。

- **直接指定哪段文字带格式**：`entities` 描述正文里的格式区间，`caption_entities` 描述媒体说明里的区间。显式传入后不再解析标记，不能同时选择 `MARKDOWN` 或 `HTML`。传 `entities=[]` 可去掉所有格式。
- **取出带格式的那段原文**：用 `msg.entity_text(entity)`。实体的 `offset` 表示从哪里开始，`length` 表示覆盖多长，两者都按 Telegram 的 **UTF-16 代码单元**算。例如 `A😀B` 中 `B` 的偏移是 `3`，不要直接用这个数切 Python 字符串。
- **保留收到的格式**：正文和说明是带格式信息的字符串 `RichText`。默认模式下直接传原值会保留格式，先用 f-string 拼接或转成普通 `str` 则不会自动保留。要查看带标记的文本，可在本地读 `.html` 或 `.markdown`。
- **让名字可以点开**：把 `user.mention` 生成的 `Link` 插入文本，或用 `user.mention("自定义名字")` 更换显示文字。其他网址用 `telebox.types.Link(url, text)`。

`.repeat` 保留原消息的格式，`.literal` 原样显示命令参数，哪怕参数中含有 HTML 标签。

```python
from telebox import Message, listener
from telebox.enums import ParseMode


@listener("repeat")
async def repeat(msg: Message):
    target = await msg.get_reply_message()
    if target is None:
        await msg.answer("请回复一条消息")
        return
    if target.text is not None:
        await msg.answer(target.text, entities=target.entities)
    elif target.caption is not None:
        await msg.answer(target.caption, entities=target.caption_entities)
    else:
        await msg.answer("原消息没有正文或说明")


@listener("literal")
async def literal(msg: Message):
    await msg.answer(msg.raw_args or "请在命令后输入文字", parse_mode=ParseMode.DISABLED)
```

## 文件与传输进度

`file_name` 决定下载到哪里，`temporary` 决定文件要不要在事件结束后保留，`in_memory` 决定要拿文件对象还是磁盘路径。只读一部分内容时可以跳过整份下载。

| 操作 | 选择 |
| --- | --- |
| 下载并保留 | `await msg.download()` 默认保存至 `downloads/`，返回路径。可传 `file_name` 指定路径；显式指定相同文件名会替换已有的普通文件。无可下载媒体时返回 `None` |
| 事件内临时文件 | `await msg.download(temporary=True)`，只在当前事件内使用路径 |
| 内存文件 | `await msg.download(in_memory=True)`，成功返回二进制文件对象；较大文件改用磁盘或分块读取 |
| 分块读取 | `async for chunk in client.stream_media(message)`，每项是 `bytes`。`offset` 跳过开头多少块，`limit` 最多读多少块，默认 `0` 读到结尾 |
| 上传或复用 | 用 `send_document`、`send_photo` 等，视方法可传本地路径、已打开的二进制流或 MaidBox 文件 ID；支持 URL 的媒体方法只接受无凭据、无片段的 HTTP(S) URL，交由 Telegram 取回 |

**再次发送已有媒体**：从 `msg.document`、`msg.photo` 等对象上取 `file_id`，确认不是 `None` 后交给 `send_cached_media`。这里用的是 MaidBox 文件 ID，不是 Pyrogram 或 Bot API 的 ID。源消息或文件引用失效时需要重新获取媒体。

**从本地发送**：给 `send_document` 等方法传路径或二进制流即可，不必把大文件整份读入内存。`save_file` 只上传不发消息；它返回的 `InputFile` 是本次事件内使用的上传句柄，不能当作 `file_id` 或普通 `MediaSource` 传给发送方法。

**发送相册**：给 `send_media_group` 传 2–10 个 `InputMediaPhoto`、`InputMediaVideo`、`InputMediaAudio` 或 `InputMediaDocument` 对象。每项的说明写在自己的 `caption` 里，发出后拿到的是消息列表。下载与重发的其他例子见[实战与媒体](/guide/recipes)。

`block` 控制调用是否等到下载结束。下载后还要处理文件，就保留默认的 `block=True`。传 `block=False` 会立即返回 `None`，下载可以在本次事件中继续，但不会延长事件的寿命。要限制下载耗时，用 `timeout` 指定最多等多少秒，传正数。

`progress` 让你在传输过程中显示进度。传入同步或异步函数，前两个参数是已传输字节数和总字节数（未知为 `None`）。要给函数额外传参，用 `progress_args` 元组。下例把“下载”和“上传”传给 `phase`，方便从日志区分两个阶段。进度通知可能合并或丢弃，是否成功以调用结果为准。

```python
from telebox import Message, listener, logger


def report(current: int, total: int | None, phase: str) -> None:
    logger.info("%s %d/%s 字节", phase, current, total if total is not None else "未知")


@listener("resend")
async def resend(msg: Message):
    source = await msg.get_reply_message()
    if source is None or msg.chat is None:
        await msg.answer("请回复一条带文件的消息")
        return
    path = await source.download(temporary=True, progress=report, progress_args=("下载",))
    if not isinstance(path, str):
        await msg.answer("没有拿到可上传的文件")
        return
    sent = await msg.client.send_document(msg.chat.id, path, progress=report, progress_args=("上传",))
    if sent is None:
        await msg.answer("没有取得发送结果")
```

要中途停止这次上传或下载，在进度回调内调用 `client.stop_transmission()`，无需 `await`。被停止的传输返回 `None`。不能在回调外调用它来停止其他传输。

## 对话与等待消息

- **只等一条**：`await client.listen(chat_id, filters=...)` 不发送提示。不传 `chat_id` 时不限对话。它不是[消息监听装饰器](/reference/filters)。
- **问一次**：`await client.ask(chat_id, "问题", timeout=20, reply_only=True)` 先开始接收，再发提示，返回回答的 `Message`。`reply_only` 控制回答是否必须直接回复这条提示。默认 `False`，下一条匹配消息就算回答；设为 `True` 仍可能有多人回复。要指定答题人，再用 `filters` 筛选发送者。
- **问多轮**：`async with client.conversation(...)` 中，`inbox.send_message()` 返回提示本身，`get_response()` 再取回答。会话过滤器和本轮过滤器都要满足。同一会话不能并发等待两次。`await inbox.cancel()` 或退出上下文会关闭会话。

`reply_to_message_id` 在发送和等待时控制的不是同一条消息。传给 `ask()` 或 `Conversation.send_message()`，指定**发出的提示回复哪条消息**；传给 `listen()` 或 `get_response()`，则只接收**直接回复指定消息的回答**。要让 `ask()` 只接收对提示的直接回复，用 `reply_only=True`。

`filters` 决定哪些消息算回答。默认只收他人的新消息。会话里的 `outgoing=True` 表示**也收**己方消息，`edited=True` 表示也收编辑更新；和 `@listener(outgoing=True)` 只收己方消息不同。同账号和指定用户的写法见[实战示例](/guide/recipes)。

`timeout` 控制每轮最多等多少秒。默认 `None` 不设等待期限，`get_response(timeout=...)` 可单独调整这一轮。收到不匹配的消息不会重新计时，超时抛 `TimeoutError`，不是返回 `None`。

下面的 `.confirm` 接受任何人直接回复提示的文字。`mark_as_read` 会把截至回答的消息标为已读，不希望改变已读状态时去掉这一行。

```python
from telebox import Client, Message, filters, listener


@listener("confirm")
async def confirm(client: Client, msg: Message):
    if msg.chat is None:
        return
    try:
        async with client.conversation(msg.chat.id, filters=filters.text, timeout=20) as inbox:
            prompt = await inbox.send_message("请回复本条消息：确认 / 取消")
            response = await inbox.get_response(reply_to_message_id=prompt.id)
            await inbox.mark_as_read(response)
    except TimeoutError:
        await msg.answer("等待超时")
        return
    await msg.answer("已确认" if response.text == "确认" else "已取消")
```

## 错误

想对限流单独处理，先捕获 `FloodWait`，再用 `TelegramError` 处理其余请求错误。只关心 Telegram 拒绝的请求时捕获它的子类 `RPCError`。如果参数类型或取值不对，调用可能在本地就抛 `TypeError` 或 `ValueError`，要分开处理。

`exc.code` 帮你区分错误类别，Telegram RPC 用数字码，桥接错误可以是字符串。`exc.message` 说明具体原因。`exc.value` 带回额外信息，用不到时是 `None`；例如 `FloodWait` 建议等多少秒就看它，不是读 `.x`。

- **换对象再查**：`INVALID_REF` 表示引用不可用，`EVENT_CLOSED` 表示事件已结束。不能用旧对象重试，在有效事件中按 ID 重新查询。
- **少取一些**：`RESULT_TOO_LARGE` 表示单次响应超过 1 MiB，缩小查询范围、减少回复层数或分页取。
- **先确认写操作是否生效**：`CALL_TIMEOUT`、取消或收不到响应都不代表 Telegram 没有执行。发送、编辑前先核对现状，不要盲目重发。`IPC_BUSY` / `IPC_CLOSED` 表示桥接繁忙或关闭。Telegram 返回限流、权限或隐私错误时不会自动补发。

```python
from telebox import Message, listener, logger
from telebox.enums import ParseMode
from telebox.errors import FloodWait, TelegramError


@listener("inspect_peer")
async def inspect_peer(msg: Message):
    if msg.chat is None:
        return
    try:
        chat = await msg.client.get_chat(msg.chat.id)
    except FloodWait as exc:
        logger.warning("Telegram 限流，等待建议：%s 秒", exc.value)
        return
    except TelegramError as exc:
        logger.warning("查询失败 [%s] %s", exc.code, exc.message)
        return
    await msg.answer(chat.title or str(msg.chat.id), parse_mode=ParseMode.DISABLED)
```

按 `errors.FloodWait`、`ForbiddenError`、错误码或 Telegram 原因搜索。`FLOOD_WAIT_<n>` 中的 `<n>` 是实际秒数，例如收到 `FLOOD_WAIT_30` 可搜 `FLOOD_WAIT`。`FloodWait` 和 `FloodWaitError` 是同一个异常类。遇到 `CHAT_ADMIN_REQUIRED` 先检查所在群和当前账号的管理权限；`MESSAGE_NOT_MODIFIED` 则先比较准备提交的内容和现有消息。

<SdkReference :entries="sdk.errors" label="错误类型" example="FloodWait / CHAT_ADMIN_REQUIRED" complete />

## 迁移时留意

查旧方法和参数对应关系用 [Pyrogram 兼容性检索](/reference/coverage)和[迁移指南](/guide/migrate)。注册命令、限制触发者看[监听器与过滤器](/reference/filters)；读写配置、文件或日志看[插件服务](/guide/services)；打包和声明依赖看[插件包与协作](/guide/plugins)。
