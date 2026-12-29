# 实战示例：会话、消息与媒体

带 `@listener` 的完整示例可分别保存到 TeleBox 根目录的 `maidbox_plugins/` 下，文件名用命令名加 `.py`。新增命令后执行 `.reload`。下文用默认前缀 `.`，发命令时换成你的前缀。

## 等待回复与多轮会话

- **只等下一条符合条件的消息**：用 `client.listen()`，不发提示，也不翻历史。如果只想等某个问题的回复，把那条问题消息的 ID 传给 `reply_to_message_id`。
- **现在问一次**：`client.ask()` 先登记等待，再发提示。不要先 `send_message()` 再 `listen()`，否则两次调用之间的快速回复可能漏掉。
- **要追问或控制已读位置**：用 `async with client.conversation(...)`，在同一个会话中依次发送、等待。

### 群里点名，只收指定用户的回答

在群里发 `.askname 123456789`，把数字换成对方的 Telegram 用户 ID。也可以直接回复那个人在本群的消息发 `.askname`。命令由运行 TeleBox 的账号发，回答由**另一个账号**发。

插件会另发一条提问，等被点名的人回复。私聊里用、没有指定用户也没回复可识别的群成员，或指定了自己，插件都只会把命令改成提示，不会开始等。

```python
from telebox import Message, ParseMode, client, filters, listener


@listener("askname", parameters="[用户 ID]")
async def ask_name(msg: Message):
    chat = msg.chat
    if chat is None or not chat.is_group:
        await msg.edit("请在群聊中使用。")
        return

    if msg.args:
        raw = msg.args[0]
        if len(msg.args) != 1 or len(raw) > 19 or not raw.isdecimal() or int(raw) <= 0:
            await msg.edit("请指定一个正整数用户 ID。")
            return
        user_id = int(raw)
    else:
        target = await msg.get_reply_message()
        if not target or target.empty or not target.from_user or target.chat_id != chat.id:
            await msg.edit("请指定用户 ID，或回复本群一位用户的消息。")
            return
        user_id = target.from_user.id
    if client.me and user_id == client.me.id:
        await msg.edit("请指定另一位群成员。")
        return

    try:
        answer = await client.ask(
            chat.id, f"请用户 {user_id} 回复这条消息，告诉我你的名字。",
            filters=filters.user(user_id) & filters.text,
            reply_only=True, timeout=30, parse_mode=ParseMode.DISABLED,
        )
    except TimeoutError:
        await msg.edit("等待回复超时")
        return
    await msg.edit(
        f"收到：{(answer.text or '')[:200]}",
        parse_mode=ParseMode.DISABLED, disable_web_page_preview=True,
    )
```

让旁人先回复提示，再让指定用户直接发一条文字：两条都不会结束等待。只有指定用户在 30 秒内用 Telegram 的**回复**功能回复这条提示，命令才会变成「收到：…」。结果全群可见，不要用它收集隐私信息。

- **防止别人抢答**：把当前群的 `chat.id` 传给 `ask()`，再用 `filters.user(user_id)` 核对回答者的 `from_user`。它不看显示名或转发来源。匿名或以频道身份发言时，不能靠它确认用户。手填 ID 不会验证对方是否在群里。
- **别把对方随口说的话当答案**：加 `reply_only=True`，要求对方回复**这次发出的提示**。它只检查回复的是哪条消息，不检查谁在回复，所以还得保留用户过滤器。再加 `& filters.text`，就只收文字正文，不收图片说明。
- **没人回答也要结束命令**：`timeout=30` 最多等 30 秒。一直没有符合条件的消息会抛 `TimeoutError`，示例把命令改成「等待回复超时」后退出。

如果问题已经发出，在上面的 `try` 中把 `answer = await client.ask(...)` 换成下面的调用。这里 `question_id` 是本群已有问题的消息 ID，不是用户 ID：

```python
answer = await client.listen(
    chat.id, filters=filters.user(user_id) & filters.text,
    reply_to_message_id=question_id, timeout=30,
)
```

### 同一账号换设备回答

另一个设备上的同一账号仍然发的是**出站**消息。上面的群聊示例特意排除了自己。要自己问、自己答，在已有 `msg`、`client`、`filters` 且确认 `msg.chat` 存在的命令回调中，用下面的片段代替点名和等待逻辑：

```python
try:
    answer = await client.ask(
        msg.chat.id, "请用同一账号回复这条提示。",
        outgoing=True, filters=filters.outgoing & filters.text,
        reply_only=True, timeout=30,
    )
except TimeoutError:
    await msg.edit("等待回复超时")
    return
await msg.edit("已收到本账号的回复。")
```

只等自己发的新消息，需要两步：`outgoing=True` 让会话**也收自己发的消息**，`filters.outgoing` 再排除别人发的消息。`listen`、`ask` 和 `conversation` 默认只等别人发来的新消息，所以只写过滤器等不到自己的回复。相比之下，普通消息监听器的 `@listener(outgoing=True)` 已经表示**只收出站**，见[监听器与过滤器](/reference/filters)。

想让修改过的消息也能算答案，给会话传 `edited=True`。如果只等编辑、不收新消息，再加 `filters.edited`。

### 追问第二轮，别把上轮的回答算进来

在 `ask_name()` 已经确定 `chat` 和 `user_id` 后，把从 `try` 到函数末尾的代码替换为以下片段。每次都用本轮提示的 ID 匹配回复：

```python
try:
    async with client.conversation(
        chat.id, filters=filters.user(user_id) & filters.text, timeout=30,
    ) as conv:
        prompt = await conv.send_message("请回复这条消息，告诉我你的名字。")
        name = await conv.get_response(reply_to_message_id=prompt.id)
        prompt = await conv.send_message("请回复这条消息，填写方便联系的时间。")
        slot = await conv.get_response(reply_to_message_id=prompt.id, timeout=60)
except TimeoutError:
    await msg.edit("等待回复超时")
    return
await msg.edit(
    f"已登记：{(name.text or '')[:40]}，{(slot.text or '')[:80]}",
    parse_mode=ParseMode.DISABLED, disable_web_page_preview=True,
)
```

**每轮可以等不同的时间。** `conversation(timeout=30)` 给每轮 30 秒，第二次 `get_response(timeout=60)` 只把第二轮延长到 60 秒。想给某一轮加条件，传 `get_response(filters=...)`，回答还得满足整个会话的条件。不合要求的消息会被跳过，不会重新计时。退出 `async with` 就结束会话；想提前结束并中断正在等的那一轮，用 `await conv.cancel()`。

**同一份问卷按顺序问。** 等第一轮 `get_response()` 返回再等下一轮。在同一个 `conv` 中同时等两条回答会抛 `RuntimeError`。

**同时问几个人，分别开会话。** 一条消息可能被多个会话和普通监听器看到，所以每次提问都要用自己的 `prompt.id` 限定回复。如果每人只能登记一次，插件还要按聊天和用户限制重复发起。每个会话最多暂存 16 条待处理更新，满时丢最旧的一条，不适合做消息归档。

**收到了回答，不会自动把聊天标为已读。** 如果想把第二条回答及之前的消息都标为已读，在 `async with` 内拿到 `slot` 后执行 `await conv.mark_as_read(slot)`。其他人在此之前发的消息也可能一起变成已读。

想标到最近一次收到的回答，可以省略参数。还没收到回答时别这样调：这会传 `max_id=0`，不代表「什么也不标记」。指定位置时，传其他聊天的 `Message` 会抛 `ValueError`；只传整数 ID 则要自己确认它属于这个聊天。

## 文本格式与严格编辑

回复一条消息发 `.whosaid`，查看发言者的名称和用户 ID。直接发命令则查命令消息的发送者。下面用 HTML 加粗标签，并用 `html.escape()` 转义名称，这样名字里的 `<` 和 `&` 也能照原样显示。

要把用户输入原样显示，传 `parse_mode=ParseMode.DISABLED`。省略 `parse_mode` 或传 `None` 都会同时解析 Markdown 与 HTML。只想让 HTML 标签生效，像下面这样传 `ParseMode.HTML`。

```python
import html

from telebox import Message, ParseMode, User, listener


@listener("whosaid")
async def who_said(msg: Message):
    target = await msg.get_reply_message() if msg.reply_to_message_id else msg
    sender = await target.get_sender() if target and not target.empty else None
    if not isinstance(sender, User):
        await msg.edit("这条消息没有可用的用户发送者")
        return

    name = " ".join(part for part in (sender.first_name, sender.last_name) if part) or "未知"
    updated = await msg.edit(
        f"<b>名称：</b>{html.escape(name)}\n<b>ID：</b><code>{sender.id}</code>",
        parse_mode=ParseMode.HTML,
    )
    # updated.text 是编辑后的快照；msg.text 仍是原命令文本。
```

- **改掉命令本身**：用 `await msg.edit(text)`。它返回编辑后的消息，失败时不会另发一条。上例改的是 `.whosaid`，不是被查询的消息。
- **保留命令，另发一条**：用 `await msg.reply(text)`。`quote` 决定新消息是否回复当前消息：`quote=True` 回复它，`quote=False` 直接发普通消息。不传时，私聊默认发普通消息，群里默认回复。想回复另一条消息，用 `reply_to_message_id` 指定那条消息的 ID。
- **自己的消息能改就改，别人的消息就另发**：用 `await msg.answer(text)`。编辑时限已过或不是原作者时，它会改用 `reply()`，其他权限或网络错误仍会抛出。

想保留原文里的粗体、链接等格式，把 `target.text` 和记录格式位置的 `entities=target.entities` 一起传入。媒体说明则用 `target.caption` 和 `entities=target.caption_entities`。不要同时强制 HTML 或 Markdown 解析。

## 下载媒体、处理后回发

回复一条带附件的消息发 `.savecopy`，插件会把文件保存在自己的 `saved/` 目录里，再以文档形式发回当前聊天。只在适合公开副本的聊天里使用。

```python
from telebox import Message, client, data_dir, listener


@listener("savecopy")
async def save_copy(msg: Message):
    target = await msg.get_reply_message()
    if msg.chat is None or target is None or target.empty:
        await msg.edit("请回复一条带媒体的消息")
        return

    directory = data_dir / "saved"
    directory.mkdir(parents=True, exist_ok=True)
    path = await target.download(file_name=directory)
    if path is None:
        await msg.edit("没有可下载的媒体")
        return

    await client.send_document(msg.chat.id, path, caption="备份文件")
    await msg.edit("已保存并回发备份文件。")
```

想在回发前处理文件，在 `download()` 成功后、`send_document()` 前读写 `path` 指向的文件。没有可下载的媒体时拿到的是 `None`，所以示例先检查再上传。要按照片发送，换成 `send_photo()`；上传不会删除源文件。

- **长期留存**：`await target.download()` 返回文件路径，文件默认放在运行时工作目录下的 `downloads/`，命令结束或插件重载后仍在。
- **自己选目录或文件名**：用 `file_name`。示例先建好 `data_dir / "saved"` 再传入。传已有目录或末尾带 `/` 的路径会自动命名，重名时换个名字；指定具体文件名则会在下载成功后替换已有的普通文件。
- **只在这次回调里处理**：用 `temporary=True` 拿到临时文件路径，事件结束后文件会被清理。要留到下次命令再用，就别选这个模式。
- **直接把内容交给能读文件对象的代码**：用 `in_memory=True`，返回二进制文件对象而不是路径。上限 64 MiB，更大的文件改存磁盘。

## 跨事件操作旧消息

想让同一条消息每分钟显示最新时间，发 `.setclock` 新建一条时钟消息，再让定时任务反复编辑它。命令结束后，定时任务不能再拿当时的 `Message` 调用 `edit()`，所以只存聊天和消息 ID，每次更新前重新查询：

```python
from datetime import datetime

from telebox import Message, client, cron, listener, storage


@listener("setclock")
async def set_clock(msg: Message):
    sent = await msg.reply("初始化时钟……")
    storage["clock"] = {"chat_id": sent.chat_id, "message_id": sent.id}
    await msg.edit("已绑定时钟消息")


@cron("* * * * *")
async def tick_clock():
    clock = storage.get("clock")
    if not isinstance(clock, dict):
        return
    target = await client.get_messages(clock["chat_id"], clock["message_id"], replies=0)
    if storage.get("clock") != clock:
        return
    if target.empty:
        del storage["clock"]
        return
    await target.edit(f"当前时间：{datetime.now():%Y-%m-%d %H:%M}")
```

下一次任务触发时，「初始化时钟……」会变成运行环境的本地时间。插件只保存一个 `clock`，再发命令就换一条消息更新。查询期间你可能重新设置了时钟，所以查完再比一次 `storage.get("clock")`，免得误删刚保存的新记录。

只查时钟消息本身，不查它回复了谁，传 `replies=0`。查询成功却找不到时钟消息时，`target.empty` 为真，插件会清除绑定。查询抛出异常则保留记录，等下次调度。每个聊天都要独立计时时，可改用[动态调度](/guide/scheduling)。

## 解析参数与处理错误

回复一条消息发 `.reactto 👍`，给它加一个表情回应，成功后删除命令消息。这个命令只接受一个参数，所以检查按空白切分的 `msg.args`。如果改成接收三个参数，最后一个允许带空格，可用 `msg.raw_args.split(maxsplit=2)` 只切两次。

```python
from telebox import Message, ParseMode, TelegramError, listener


@listener("reactto")
async def react_to(msg: Message):
    target = await msg.get_reply_message()
    if target is None or target.empty or len(msg.args) != 1:
        await msg.edit("请回复一条消息并在命令后带一个表情。")
        return

    try:
        await target.react(msg.args[0])
    except TelegramError as error:
        if error.code == "CALL_TIMEOUT":
            await msg.edit("请求超时，回应可能已生效，请勿盲目重试")
        else:
            await msg.edit(f"操作失败 [{error.code}]：{error.message}", parse_mode=ParseMode.DISABLED)
        return

    await msg.delete()
```

要分清是加回应失败，还是加完后删除命令失败，只把 `react()` 放进 `try`。捕获 `TelegramError` 后，用 `error.code` 区分原因，`error.message` 查看详情。详情可能包含外部文本；在公开群里可只显示错误码，把详情留在本地日志。

没按时收到结果时，先去 Telegram 看回应是否已经加上，不要直接重发。`CALL_TIMEOUT` 只表示宿主没能及时返回结果，不代表 Telegram 未执行。普通命令没有默认总时限，但单次发送、编辑、删除等操作仍可能超时。具体异常类型见 [SDK 错误](/reference/sdk#错误)。

需要安装依赖，见[包与插件协作](/guide/plugins)；要发 HTTP 请求、管理文件或记录日志，见[插件服务与配置](/guide/services)。
