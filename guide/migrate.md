# 迁移指南

先选一条旧命令，记下**谁能触发、怎样取参数、编辑哪条消息**，再移植处理器。[安装 MaidBox 0.4.0](/guide/quick-start#安装-maidbox) 后，把下文的 MaidBox 示例放在 `maidbox_plugins/` 下。新增或改名原生命令后发 `.reload`；示例用默认前缀 `.`，换过前缀就用自己的。

- 独立 Pyrogram 插件：要继续识别 `/argcount "New York"`，还是让 TeleBox 管理命令前缀和权限？两种写法连参数个数都可能不同。
- PagerMaid-Pyro（PGM）：让同一条命令既能读参数，也能读被回复的消息。保留业务函数，重点改取值和权限判断。
- [MaidBox 0.3](#从-maidbox-0-3-升级)：让旧命令继续处理同一条消息、发回同一种文件，检查升级后哪些内容会被解析或留在磁盘上。

手边有具体方法名时，先查 [Pyrogram 兼容性检索](/reference/coverage)，再查 [Client 方法签名](/reference/sdk#方法签名)和[类型与绑定方法](/reference/types)。同名不保证参数、返回值或可用范围完全相同。

## 从独立 Pyrogram 插件迁移

先保留原插件的行为：只处理本人发送的 `/argcount` 新消息，把引号里的词算作一个参数，再回复这条命令。编辑原消息不应触发第二次。第一个标签是原应用中的处理器片段（`app` 已定义），第二个是可独立保存为 `arg_count.py` 的 MaidBox 插件。

::: code-group

```python [Pyrogram 处理器]
from pyrogram import Client, filters
from pyrogram.types import Message


@app.on_message(filters.me & filters.command("argcount"))
async def count_args(client: Client, msg: Message):
    args = msg.command[1:]
    await msg.reply_text(f"参数个数：{len(args)}", quote=True)
```

```python [MaidBox：保留斜杠和引号分词]
from telebox import Client, Message, filters, listener


@listener(filters=filters.me & filters.command("argcount"), edited=False)
async def count_args(client: Client, msg: Message):
    assert msg.command_parts  # filters.command 已匹配命令名
    args = msg.command_parts[1:]
    await msg.reply_text(f"参数个数：{len(args)}", quote=True)
```

:::

发送 `/argcount "New York" 7`，应收到回复「参数个数：2」。两参数处理器 `async def handler(client, msg)`、过滤器的 `&` 组合和 `await msg.reply_text(...)` 都可以保留。这里 `quote=True` 让结果在私聊里也回复命令消息。

- **只让本人触发一次。** 把 `@app.on_message(...)` 换成 `@listener(filters=..., edited=False)`。显式 `filters=` 可能匹配出站消息和编辑，所以保留 `filters.me` 限定本人，`edited=False` 排除编辑。只处理编辑则用 `edited=True`。过滤器要写在 `filters=`，第一个位置留给原生命令名。
- **保留引号里的空格。** `filters.command()` 从正文或媒体说明里识别命令并拆分参数。这次 `msg.command_parts` 是 `['argcount', 'New York', '7']`，跳过第一项就得到两个参数。普通监听器里 `msg.command` 仍为 `None`。
- **保留固定前缀。** `filters.command()` 默认匹配 `/`，改成点号可传 `prefixes="."`。这只改变匹配的文本，**不会注册 TeleBox 命令**，也不跟随它的前缀、别名或 `sudo` 权限。去掉 `filters.me` 可能让陌生人也能触发。

### 改由 TeleBox 路由

要让账号本人或 TeleBox 授权的代执行者使用命令，改用下面的版本替换 `arg_count.py`，再发 `.reload`。不要同时保留一个匹配相同输入的普通监听器，否则可能重复执行或绕开命令权限。

```python
from telebox import Message, listener


@listener("argcount", description="统计空白分隔的参数个数")
async def count_args(msg: Message):
    await msg.reply_text(f"参数个数：{len(msg.args)}", quote=True)
```

这次 `.argcount "New York" 7` 得到 **3**。原生命令的 `msg.args` 按空白切分，不解释引号，初始 `msg.command_parts` 为 `[msg.command, *msg.args]`。想保留引号、换行或缩进，读 `msg.raw_args`。要保留原先的引号分词规则，就不能直接换成 `msg.args`。

要判断触发了哪条原生命令，直接看 `msg.command`。这里它是字符串 `"argcount"`，照搬旧写法 `msg.command[1:]` 得到的是 `"rgcount"`，不是参数列表。

**如果原来只允许本人，别把授权代执行也算作本人。** `msg` 是执行命令的消息，代执行时 `msg.trigger` 才是原始触发消息。只允许直接执行，可以在处理器开头用 `if msg.trigger is not None: return` 拒绝代执行。要检查发起人的身份、群管理权，查 `msg.trigger or msg` 的发送者和成员权限，无法确认就拒绝，不能只看执行消息的 `outgoing`。详见[命令权限与过滤器](/reference/filters)。

其他常用迁法：

- 读最近 20 条历史，仍写 `async for item in client.get_chat_history(chat_id, limit=20)`，不先 `await`。发消息的 `client.send_message()`、编辑文字的 `msg.edit_text()` 等已支持的方法不必改成简写。
- 安排普通消息监听器的执行顺序，用 `priority`，数值高的先执行，不要直接传旧处理器的 `group`。同一条消息默认继续交给后面的监听器；`msg.stop_propagation()` 只停止后续 MaidBox 消息监听器。
- 只等下一条符合条件的消息，用 `client.listen()`；先发问题再等回答，用 `client.ask()`。见[会话示例](/guide/recipes)。
- 删除消息、投票等改成 [`@plugins.on()` 订阅](/guide/plugins#非消息-telegram-更新)，参数是一个具体的 Raw 更新对象。不要把 Pyrogram 的高层回调签名照搬过来。

## 从 PagerMaid-Pyro 迁移

让用户既能把域名写在命令后面，也能回复一条已有的域名消息，结果仍显示在原命令上。以官方插件库 [IDNA 插件的 `punyencode`](https://github.com/TeamPGM/PagerMaid_Plugins_Pyro/blob/master/idna/main.py) 为例，域名编码逻辑和 `@listener(command="punyencode", ...)` 都能保留。换成 `telebox` 导入后，取域名要写 **`await msg.obtain_message()`**。下面的新版把编码和解码交给同一个处理器，按 `msg.command` 选择方向。

::: code-group

```python [PagerMaid-Pyro（上游节选）]
from pagermaid.enums import Message
from pagermaid.listener import listener


@listener(
    command="punyencode", description="编码至 Punycode", parameters="[待编码内容] (支持回复消息)"
)
async def punyencode(message: Message):
    if not (text := message.obtain_message()):
        return await message.edit("请输入参数")
    try:
        encoded = text.encode("idna").decode()
    except Exception:
        return await message.edit("呜呜呜 ~ 转换失败了，可能含有非法字符。")
    await message.edit(f"`{encoded}`")
```

```python [MaidBox：idna.py]
from html import escape

from telebox import Message, ParseMode, listener


@listener("punyencode", description="编码至 Punycode", parameters="[域名]（支持回复）")
@listener("punydecode", description="解码 Punycode", parameters="[域名]（支持回复）")
async def convert_domain(msg: Message):
    text = await msg.obtain_message()
    if not text:
        await msg.edit("请提供域名或回复一条带域名的消息")
        return
    try:
        if msg.command == "punyencode":
            domain = text.encode("idna").decode("ascii")
        else:
            domain = text.encode("ascii").decode("idna")
    except UnicodeError:
        await msg.edit("无法转换，请检查域名")
        return
    await msg.edit(f"<code>{escape(domain)}</code>", parse_mode=ParseMode.HTML)
```

:::

发 `.reload` 后试 `.punyencode beispiel.例子`，命令被编辑成行内代码 `beispiel.xn--fsqu00a`。回复结果发 `.punydecode`，得到 `beispiel.例子`。同时带参数和回复时，非空参数原文优先；没有参数才取回复的正文或媒体说明，都没有则返回空字符串。这里用 HTML 转义动态结果，避免把输入里的标记当成格式。

### 旧插件还用到了什么

- **逐个处理参数**，读 `msg.args`；**保留整段原文**，读 `msg.raw_args`。按这两种需求替换 `msg.parameter` / `msg.arguments`。要取被回复消息的文件或发送者，改用 `target = await msg.get_reply_message()`，`obtain_message()` 只给字符串。
- **找命令要操作的用户**，写 `user_id = await msg.obtain_user()`。先找被回复消息的用户发送者，再尝试文本提及、首参数中的数字 ID 或 `@用户名`，私聊还可回退到对方 ID。找不到时可能返回 `None`；拿到 ID 后，需要用户对象再 `await client.get_users(user_id)`。操作目标不能证明发命令的人有权限。
- **只收别人发来的新消息**，原来写 `@listener(incoming=True, ...)` 的地方可以用空的 `@listener()`。若还要用 `filters=` 筛选，同时写 `outgoing=False, edited=False` 来保持这个范围。
- **保留命令原有的权限限制**，不能把 `need_admin`、`is_plugin` 照搬，也不能删掉参数就改成公开监听。保留命令名让 TeleBox 检查命令权限，群管理权限另行核对。
- **安装插件需要的库**，不用再等 `ImportError` 后自己运行安装命令。固定依赖放入口 `__requires__`，按条件安装用 [`pip_install()`](/guide/plugins#声明和按需安装第三方库)。插件自己的配置、状态和 HTTP 请求见[插件服务与配置](/guide/services)。

## 从 MaidBox 0.3 升级

升级后仍要让 `.copydoc` 把被回复消息的附件作为文档发回当前对话，发完不在磁盘上留下副本。取回复的写法可以保留；发文档要换成 `send_document()`，下载时要加 `temporary=True`，否则文件会留下来。

先备份插件和持久数据，保留原来的插件 ID。升级时，账号本人在 Telegram 里发送[安装说明中的完整 `.exec curl` 命令](/guide/quick-start#安装-maidbox)更新宿主，再依次发送 `.reload`、`.maid install`、`.reload`。每一步都等成功后再发下一条。宿主会从 PyPI 安装同版 `maidbox`。不能用 `.exec` 时，才手动替换 `TeleBox/plugins/maidbox.ts`，再执行后面三条命令。

0.4 不提供 `command`、`listen` 装饰器或 `ME_ID`、`send_file()` 的过渡别名。旧代码仅供识别，**只保存新版**。

::: code-group

```python [MaidBox 0.3 旧写法]
from telebox import client, command


@command("copydoc")
async def copy_doc(msg):
    target = await msg.get_reply_message()
    if target is None:
        await msg.edit("请回复一条带附件的消息")
        return
    path = await target.download()
    if path:
        await client.send_file(msg.chat_id, path)
```

```python [MaidBox 0.4：copy_doc.py]
from telebox import Client, Message, listener


@listener("copydoc")
async def copy_doc(client: Client, msg: Message):
    target = await msg.get_reply_message()
    if target is None:
        await msg.edit("请回复一条带附件的消息")
        return
    path = await target.download(temporary=True)
    if path is None:
        await msg.edit("没有下载到文件")
        return
    assert isinstance(path, str)  # 未启用 in_memory，下载结果是磁盘路径
    await client.send_document(msg.chat_id, path)
    await msg.edit("已作为文档发送")
```

:::

发 `.reload` 后，回复一条文件消息发 `.copydoc`。对话里会收到一份文档，命令改成「已作为文档发送」，这次处理结束后临时副本会回收。要看命令是否可用，发 `.maid status`；找插件 ID 用 `.maid list`，查加载详情用 `.maid info <插件 ID>`。

要在处理器中调用 `client`，仍然可以 `from telebox import client`。新版示例只是换了种写法：标注参数 `client: Client`，由 MaidBox 调用时传入。

### 逐项替换旧假设

| 想保留的行为 | 从 0.3 改到 0.4 |
| --- | --- |
| 注册命令或监听普通消息 | 把 `@command("foo")` 改成 `@listener("foo")`，`@listen()` 改成 `@listener()`。`client.listen()` 是等待消息的方法，不是装饰器。 |
| 给自己发消息或取自己的 ID | 发给自己可直接传 `"me"`。若 0.3.1 插件导入了 `ME_ID`，升级后去掉这个导入。需要数字 ID 时，先检查 `client.me is not None`，再读 `client.me.id`，不用 `await`。 |
| 区分私聊、机器人、群和频道 | 用 `Chat` 和 `ChatType` 替代 `Channel` / `ChatSummary` 和 `chat.type == "user"`。按 `PRIVATE`、`BOT`、`GROUP`、`SUPERGROUP`、`CHANNEL` 区分。 |
| 判断消息是否由自己发出 | 把 `msg.out` 改成 `msg.outgoing`。 |
| 取发送或编辑时间的 Unix 秒数 | `date` / `edit_date` 现在是 `datetime` 或 `None`，有值时用 `.timestamp()` 取秒。 |
| 同时搜索正文和媒体说明 | 用 `msg.text or msg.caption or ""`。`msg.text` 不再包含说明，也不保证有值。 |
| 取文档文件名 | 先确认 `msg.document` 存在，再读 `.file_name`。旧写法 `msg.media.file_name` 不再适用，`msg.media` 只表示类别。照片、视频等读各自的快照。 |
| 按 ID 查一条消息，不展开回复链 | 用 `await client.get_messages(chat_id, message_ids=mid, replies=0)`。旧的 `message_id=` 改为 `message_ids=` 或第二个位置参数，`replies=0` 跳过回复链。消息缺失看 `.empty`。 |
| 最多读最近 100 条历史 | 给 `get_chat_history(chat_id)` 显式传 `limit=100`。现在默认 `limit=0`，不限条数。 |
| 让命令最多执行 60 秒 | 用 `asyncio.timeout(60)` 包住业务。普通命令默认没有总时限，单次 Telegram 调用仍可能超时。 |

## 三种迁移都要核对的行为

### 默认格式、回复与编辑

**想把用户输入或外部结果原样发出去**，传 `parse_mode=ParseMode.DISABLED`。0.3 默认按纯文本处理，0.4 发送、回复和编辑默认同时解析 Markdown 与 HTML，`parse_mode=None` 也不会关闭解析。

要自己排版，用 `ParseMode.HTML` 并转义动态部分。要保留原消息的格式，传原文和 `entities=`；媒体说明传 `caption=` 和 `caption_entities=`，不要再强制解析一遍。

- **另发一条消息**，用 `await msg.reply(text)` 或 `reply_text()`。`quote` 决定新消息是否回复当前消息：`quote=True` 回复当前消息，`quote=False` 直接发送普通消息。省略时，私聊直接发送普通消息，其他对话回复当前消息。显式传入 `reply_to_message_id` 时，优先回复指定的消息。
- **只改原消息**，用 `updated = await msg.edit(text)`，编辑失败不会另发。要读改后的文字，看 `updated.text`；0.4 返回新快照，`msg.text` 还是原文。
- **让插件根据消息来源决定怎么答**，用 `msg.answer()`。通常自己发的尝试编辑，收到的就回复。编辑超过时限或作者不符时可以改为回复，其他权限或网络错误仍会抛出。

### 空值、文件与跨事件操作

- **判断是不是回复**，看 `msg.reply_to_message_id`。要读被回复的消息，用 `await msg.get_reply_message()`，目标不可用时返回 `None`。直接读 `msg.reply_to_message` 不会发起查询。若改用 `get_messages()` 按 ID 查询，缺失要看 `.empty`。
- **判断谁发的消息**，先检查 `from_user` 是否有值。以频道身份发送时看 `sender_chat`，不要直接连写 `msg.from_user.id`。
- **决定下载的文件留多久。** 只在本次处理里用，像 0.3 那样自动回收，传 `temporary=True`。想留在磁盘上，直接 `await msg.download()`，文件默认保存在工作目录的 `downloads/`，事件结束和重载都不清理。要在内存里处理，传 `in_memory=True`，得到二进制文件对象（上限 64 MiB）。
- **下载完就要发回**，先等下载完成并检查结果。没有可下载的媒体或传输停止时可能返回 `None`；`block=False` 不等待完成，也不会给你完成后的路径。发文档用 `send_document()`，发照片用 `send_photo()`，上传不会删除原文件。
- **重新发送旧插件保存的媒体**，能访问原消息时，按对话和消息 ID 重新取媒体；只有文件时重新上传。MaidBox 使用自己的文件标识，不要搬用 Pyrogram 的 `file_id`。
- **让下次回调或定时任务操作旧消息**，保存 `chat_id` 和消息 ID，到时重新查。不要保存 `Message` 留给下次操作，跨事件使用旧引用可能报 `INVALID_REF`。见[文件与跨事件示例](/guide/recipes)。

### 错误与重试

文档没发出去时，先分清是没拿到文件、发得太频繁，还是 Telegram 拒绝了请求。返回 `None`、消息 `.empty` 和调用抛错不能一律当成「找不到」。

要单独记录限流时需要等多久，先捕获 `FloodWait`，再用 `RPCError` 捕获其他 Telegram RPC 错误，最后用 `TelegramError` 处理其余 Telegram 调用错误。原来从 `pyrogram.errors` 导入的 `FloodWait` 现在从 `telebox.errors` 导入。

下面的辅助函数会把错误类别和代码记到日志里并重新抛出异常，不把原始错误文本发到聊天里。把它加到 `copy_doc.py`，沿用文件中的 `Client` 和 `Message` 导入。把原处理器中的 `await client.send_document(msg.chat_id, path)` 换成 `await send_copy(client, msg, path)`，保留成功后的编辑。

```python
from telebox import TelegramError, logger
from telebox.errors import FloodWait, RPCError


async def send_copy(client: Client, msg: Message, path: str):
    try:
        await client.send_document(msg.chat_id, path)
    except FloodWait as exc:
        logger.warning("发送受限，等待秒数：%s", exc.value)
        raise
    except RPCError as exc:
        logger.warning("Telegram RPC 失败：%s (%s)", type(exc).__name__, exc.code)
        raise
    except TelegramError as exc:
        logger.warning("文档发送失败：%s", exc.code)
        raise
```

限流时看 `exc.value`，不要在同一事件里立即循环重发。等待用户回复超时要另处理 `TimeoutError`。写操作超时不代表服务器一定没收到，先核对结果再重试，避免重复发送。更多分类见 [SDK 错误](/reference/sdk#错误)；高层方法确实未覆盖时，再核对 [Raw API 可查请求清单](/reference/raw-api#可查请求清单)。
