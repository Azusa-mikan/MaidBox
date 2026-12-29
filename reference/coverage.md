<script setup>
import SdkReference from './SdkReference.vue'
import { data } from './compatibility.data.ts'
</script>

# Pyrogram 兼容性清单

想知道旧插件里的一行代码还能不能用、要怎么改？搜索 `get_chat_history`、`on_message`、`Message.reply_game` 或 `filters.command` 这样的名字，就能查到它做什么、MaidBox 0.4 里怎么写，以及哪些情况没有等价操作。迁移整个插件见[迁移指南](/guide/migrate)。

Pyrogram {{ data.version }} 的 **179 个 Client 名称**中，122 个常用方法和 7 个补充方法有同名入口，其余 50 个需要改写或没有等价操作。另可查 **58 个对象绑定、126 个属性和 58 个过滤器**。同名不保证参数、结果或账号权限相同。

## 按名称或类别查找

从 MaidBox 0.3 迁移 `send_file()`？发文档用 `send_document()`，发图片用 `send_photo()`，详见[从 MaidBox 0.3 升级](/guide/migrate#从-maidbox-0-3-升级)。

示例是异步处理函数内的片段，装饰器写在函数上方。`client`、`msg` 是当前事件的客户端和消息，`chat`、`user` 是已取得的对象，其余变量换成自己的参数。完整参数见 [Client 方法签名](/reference/sdk#方法签名)和[类型与绑定方法](/reference/types)。

查属性时，读到的是当前对象已经带回的资料，不会自动查询。`None` 表示没有这个值；遇到可空的布尔属性，要分清“没提供”和明确的 `False`。

按需导入示例中用到的名字：

```python
from telebox import filters, listener, plugins, raw
from telebox.enums import ParseMode
```

<SdkReference :entries="data.entries" label="Pyrogram 名称或用法" example="get_chat_history / on_message / invoke" />

## 从消息监听开始改

要让插件收到新消息就运行，把 `@app.on_message()` 换成 `@listener()`，默认只收新来信。`filters` 决定哪些消息能触发函数。显式传入它时，要想清楚是否也要处理自己发出的消息和编辑。下面的插件只在收到私聊新消息 `ping` 时回复，自己的回复不会再次触发它。

```python
from telebox import filters, listener


@listener(filters=filters.private & filters.regex(r"^ping$"), outgoing=False, edited=False)
async def ping(client, msg):
    await msg.reply_text("pong", quote=True)
```

- 原来用 `on_edited_message`：用 `@listener(edited=True)` 收来信编辑；要同时收自己和他人的编辑，用 `@listener(filters=filters.edited)`。
- 原来用 `filters.command` 注册插件命令：优先改为 `@listener("ping")`，默认发 `.ping`，更改宿主前缀后随之变化。`msg.command` 是命令名，参数读 `msg.args` 或 `msg.raw_args`。过滤器自己的前缀默认仍是 `/`。见[监听器与过滤器](/reference/filters)。
- 原来用 `on_deleted_messages` 等非消息装饰器：从 `telebox` 导入 `plugins`，改写成 `@plugins.on("telegram.deleted_messages")`，回调只收一个更新。可订阅的事件和字段见[插件协作](/guide/plugins)。不要把 Bot 收到的回调查询当成用户账号能订阅的事件。

## 读取历史和回复

从新到旧翻聊天记录，用 `async for` 逐条读取 `get_chat_history`。已经知道消息 ID，就用 `await client.get_messages(...)` 一次取一条或一组。下面的片段放在 `async def handle(client, msg)` 内，只查最近十条，跳过触发命令本身：

```python
async for item in client.get_chat_history(msg.chat_id, limit=10):
    if item.id == msg.id:
        continue
    if item.text or item.caption:
        await msg.reply_text(f"最近一条带文字的消息 ID：{item.id}")
        break
else:
    await msg.reply_text("最近十条消息中没有其他带文字的消息")
```

**读取原消息**和**发送回复**是两件事。收到更新时，`msg.reply_to_message` 可能为空，读属性不会自动查询。用 `reply_to_message_id` 判断回复关系，确实需要内容时才查询：

```python
if msg.reply_to_message_id is None:
    await msg.reply_text("请先回复一条消息")
    return

original = await msg.get_reply_message()
if original is None or original.empty:
    await msg.reply_text("原消息不可用")
    return

body = original.text or original.caption or ""
await msg.reply_text(f"原文共 {len(body)} 个字符", quote=True)
```

`quote` 决定新发的消息是否回复当前消息。上例的 `quote=True` 回复 `msg`，而不是刚查到的 `original`。`quote=False` 直接发送普通消息。省略 `quote` 时，私聊默认发送普通消息，非私聊默认回复当前消息。想回复另一条消息时，传 `reply_to_message_id` 指定目标，它比 `quote` 优先。

只想取消息本身、不需要它回复的原文时，传 `replies=0`。`get_messages` 查不到的消息用 `empty=True` 占位。按 ID 或用户名查人时，`get_users` 返回的单个用户或列表项可能直接是 `None`。

## 下载和复用旧媒体

要重新发送旧插件保存过的媒体，先用来源对话和消息 ID 重新取消息。仅剩外部 Pyrogram `file_id` 时没有等价转换，需重新取得源文件。这个旧字符串不能交给 `send_cached_media`、`download_media` 或 `stream_media`。下面的片段在处理函数内把仍可读取的文档下载到临时文件，发往收藏夹：

```python
source = await client.get_messages(source_chat_id, source_message_id, replies=0)
if source.empty or source.document is None:
    return

path = await source.download(temporary=True)
if isinstance(path, str):
    await client.send_document("me", path)
```

临时路径要在本次事件内用完。只想复用文档时，若 `source.document.file_id` 非空，可改用 `await client.send_cached_media("me", source.document.file_id)`。这个 ID 可能依赖原消息或宿主缓存，不保证永久有效。`file_unique_id` 不能用于发送。

要把文件留在磁盘上，默认下载即可，返回值是保存路径。要直接在内存里读，传 `in_memory=True`，得到的是二进制文件对象而不是 `bytes`。超过 64 MiB 请保存到磁盘或用 `stream_media` 分块读取。

不等下载完成就继续处理时，传 `block=False`，此时拿不到最终路径。要中止当前传输，在进度回调里同步调用 `client.stop_transmission()`。这两种情况下载都返回 `None`。更多用法见[媒体实战](/guide/recipes)。

## 没有同名方法时

先看旧代码是让用户操作 Bot，还是让 Bot 回答用户。用户可以用 `get_inline_bot_results` 查询内联结果，用 `send_inline_bot_result` 发出选中的一项，用 `request_callback_answer` 点击回调按钮。它们不能替代 Bot 端的 `answer_inline_query` 或 `answer_callback_query`。

没有现成的高阶方法时，查[支持的 Raw 请求](/reference/raw-api#可查请求清单)，再用 `invoke` 执行。请求需要对话或上传文件时，可用 `resolve_peer` 解析对话、用 `save_file` 只上传而不发消息。两者返回的对象引用只在当前事件可用。

例如，旧代码调用 `invoke(query, retries=..., timeout=...)`，改用 `telebox.raw` 按关键字构造请求，去掉重试、超时和 `sleep_threshold` 参数。以下片段在群聊的消息处理函数内使用；若只要在线人数，直接 `await client.get_chat_online_count(msg.chat_id)` 即可。

```python
from telebox import raw

if msg.is_group:
    request = raw.functions.messages.GetOnlines(peer=msg.chat_id)
    result = await client.invoke(request)
    await msg.reply_text(f"当前在线：{result.onlines}")
```

其他请求可能返回布尔值、列表或不同类型的记录，按各自的声明处理。清单中没有的请求不能靠拼接名称调用。`invoke` 也不能改变 Telegram 对账号类型、管理员权限和对话类型的限制。遇到拒绝时先看 [SDK 错误](/reference/sdk#错误)，不要盲目重发写操作。
