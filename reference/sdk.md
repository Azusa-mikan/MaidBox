# SDK 参考

```python
from telebox import (
    Channel, Chat, ChatSummary, Client, Entity, ForwardHeader,
    ME_ID, Media, Message, MessageEntity, ReplyHeader, TelegramError,
    User, client, command, cron, listen, pip_install, raw,
)
```

`ME_ID` 是 TeleBox 当前登录账号的用户 ID（`int`），与消息发送者和 `sudo` 发起人无关。插件文件顶层即可 `from telebox import ME_ID`，例如用 `await client.send_message(ME_ID, "提醒")` 发到收藏夹。脱离 TeleBox 运行或宿主未提供账号 ID 时，该常量不可导入。

`Message` 在收到时带有一份**本地快照**：读取属性不发网络请求；调用异步方法才会通过 IPC 走 Telegram。调用 `edit()` 成功后，原来的 `msg.text` **不会**自动变成新文本。

## 装饰器与顶层函数

| 签名 | 说明 |
| --- | --- |
| `@command(name: str)` | 注册命令处理函数 `async def handler(msg: Message)`。`name` 需匹配 `[a-z0-9_]+`，不可为 `maid` 或 `__maidbox_health`；函数 docstring 会作为命令说明 |
| `@listen()` | 注册来信监听函数 `async def handler(msg: Message)`。仅接收他人发来的新消息，不接收自身消息与编辑事件 |
| `@cron(expression: str)` | 注册无参定时任务 `async def task()`。表达式沿用宿主 `cronManager`，按 TeleBox 进程时区执行 |
| `pip_install(*packages: str) -> None` | 同步安装第三方包到当前 Python 环境（`sys.executable`）。不含版本约束且已安装的包名直接跳过；无 `pip` 但有 `uv` 时回退 `uv pip install`；失败抛 `RuntimeError`，单次超时 240 秒 |

## `Message` 字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `int` | 消息 ID |
| `chat_id` | `int` | 所属对话 ID（带标记，与 `chat.id` 相同） |
| `chat` | `ChatSummary` | 本地对话摘要（`.id` 和 `.type`） |
| `sender_id` | `int \| None` | 发送者 ID，未知时为 `None` |
| `from_user` | `User \| None` | 快照里已有的用户发送者；未知或发送者是群/频道时为 `None`，不自动查询 |
| `sender_chat` | `Chat \| Channel \| None` | 快照里已有的群/频道发送者；未知或发送者是用户时为 `None` |
| `text` | `str` | 正文或媒体说明；没有文字时为空字符串 `""` |
| `entities` | `list[MessageEntity]` | 格式实体列表；没有时为 `[]` |
| `date` | `int` | 发送时间（Unix 秒） |
| `edit_date` | `int \| None` | 最后编辑时间（Unix 秒）；未编辑时为 `None` |
| `is_private` | `bool` | 是否私聊 |
| `is_group` | `bool` | 是否群组（注意群组与频道标志不强制互斥） |
| `is_channel` | `bool` | 是否频道 |
| `out` | `bool` | 是否自己发出的消息 |
| `reply_to_message_id` | `int \| None` | 被回复消息 ID；非回复时为 `None` |
| `reply_to` | `ReplyHeader \| None` | 完整回复头 |
| `fwd_from` | `ForwardHeader \| None` | 转发来源信息 |
| `media` | `Media \| None` | 任意媒体摘要 |
| `photo` | `Media \| None` | 当 `media.type == "photo"` 时等同 `media`，否则 `None` |
| `document` | `Media \| None` | 当 `media.type == "document"` 时等同 `media`，否则 `None` |
| `grouped_id` | `int \| None` | 媒体组（相册）ID |
| `via_bot_id` | `int \| None` | 通过哪个 Inline Bot 发送 |
| `command` | `str \| None` | 触发的命令名；非命令事件为 `None` |
| `args` | `list[str]` | 按空白切分的参数，不含命令名。连续空白合并，不解析引号；非命令或无参数时为 `[]` |
| `raw_args` | `str` | 命令后的参数原文，保留换行和缩进；非命令或无参数时为 `""`。带预设参数的别名以 TeleBox 展开后的文本为准 |
| `trigger` | `Message \| None` | `sudo` 代执行时的原始触发消息；本人直接执行或非命令时为 `None` |
| `client` | `Client` | 与模块级 `client` 是同一个对象 |

## `Message` 方法

| 方法签名 | 返回值 | 说明 |
| --- | --- | --- |
| `msg.entity_text(entity: MessageEntity)` | `str` | 纯本地操作，按 Telegram UTF-16 坐标从 `msg.text` 截取实体文本 |
| `await msg.edit(text, *, parse_mode=None, entities=None)` | `None` | 编辑这条消息；不更新本地 `msg.text` |
| `await msg.reply(text, *, parse_mode=None, entities=None)` | `Message` | 回复这条消息，返回新发出的 `Message` |
| `await msg.delete()` | `None` | 删除这条消息 |
| `await msg.react(emoji: str)` | `None` | 添加 emoji 回应；空字符串抛 `ValueError` |
| `await msg.get_reply_message()` | `Message \| None` | 取被回复的消息；无回复或目标已删除时返回 `None` |
| `await msg.get_sender()` | `User \| Chat \| Channel \| None` | 获取发送者（优先返回快照里的 `from_user` / `sender_chat`） |
| `await msg.get_chat()` | `User \| Chat \| Channel \| None` | 获取当前对话实体（私聊里对话对象不一定等于发送者） |
| `await msg.download()` | `str \| None` | 下载媒体到临时文件的绝对路径；**仅本次事件内有效** |

::: tip 查询缓存（singleflight）
同一个事件内，重复或并发调用同一条 `msg` 的 `get_reply_message()`、`get_sender()`、`get_chat()` 会复用一次网络请求；失败不缓存。写操作（`edit` / `reply` / `delete` / `react`）每次调用都会实际发送。
:::

## `Client` 方法

`client` 与 `msg.client` 相同。下表中 `chat_id` 接受带标记的整数对话 ID，或当前事件内取得的 `User` / `Chat` / `Channel` 实体代理。

| 方法签名 | 返回值 | 说明 |
| --- | --- | --- |
| `await client.get_users(user_id: int)` | `User` | 按正整数用户 ID 查询用户（同事件内复用结果） |
| `await client.get_messages(chat_id, message_id: int)` | `Message \| None` | 取指定对话的单条消息；消息不存在时返回 `None`（网络/权限错误仍抛异常） |
| `await client.send_message(chat_id, text, *, parse_mode=None, entities=None)` | `Message` | 发送文本消息 |
| `await client.send_photo(chat_id, photo, caption="", *, parse_mode=None, entities=None)` | `Message` | 从本地路径（`str \| PathLike[str]`）发送图片；不接收 URL，不删除源文件 |
| `await client.send_file(chat_id, path, caption="", *, parse_mode=None, entities=None)` | `Message` | 从本地路径（`str \| PathLike[str]`）发送文件；不接收 URL，不删除源文件 |
| `client.get_chat_history(chat_id, limit: int = 100)` | `AsyncIterator[Message]` | 从新到旧的异步迭代器，**直接 `async for`，不要先 `await`**；按页懒加载，`break` 后不再拉下一页 |
| `await client.invoke(request: Request[_Result])` | `_Result` | 调用白名单内的 [Raw API](/reference/raw-api) 请求 |

```python
from telebox import Message, client, command


@command("recent")
async def recent(msg: Message):
    async for item in client.get_chat_history(msg.chat.id, limit=10):
        if item.id != msg.id and item.text:
            await msg.edit(item.text)
            return
    await msg.edit("最近没有带文字的消息")
```

## 辅助数据结构

### `ChatSummary`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `int` | 对话 ID（与 `msg.chat_id` 相同） |
| `type` | `Literal["user", "chat", "channel"]` | 对话类型 |

### 实体：`User` / `Chat` / `Channel`

三者共有 `type`、`id: int`、`display_name: str | None`、`username: str | None`。

- `User`（`type == "user"`）：另有 `first_name: str | None`、`last_name: str | None`
- `Chat`（`type == "chat"`）：另有 `title: str | None`
- `Channel`（`type == "channel"`）：另有 `title: str | None`

::: warning 频道 ID 坑点
发消息时优先传 `msg.chat.id` 或实体代理，不要拿频道实体的原始 `id` 当成带 `-100` 标记的对话 ID。读取 `username` 前先确认类型（发送者可能是 `Channel`）。
:::

### `MessageEntity`

| 字段 | 类型 | 默认值 |
| --- | --- | --- |
| `type` | `str` | — |
| `offset` | `int` | —（**UTF-16 代码单元**） |
| `length` | `int` | —（**UTF-16 代码单元**） |
| `url` | `str \| None` | `None` |
| `language` | `str \| None` | `None` |
| `user_id` | `int \| None` | `None` |
| `document_id` | `int \| None` | `None` |
| `collapsed` | `bool \| None` | `None` |
| `date` | `int \| None` | `None` |
| `relative` | `bool \| None` | `None` |
| `short_time` | `bool \| None` | `None` |
| `long_time` | `bool \| None` | `None` |
| `short_date` | `bool \| None` | `None` |
| `long_date` | `bool \| None` | `None` |
| `day_of_week` | `bool \| None` | `None` |
| `old_text` | `str \| None` | `None` |

### `ReplyHeader`

| 字段 | 类型 | 默认值 |
| --- | --- | --- |
| `chat_id` | `int \| None` | `None` |
| `message_id` | `int \| None` | `None` |
| `top_message_id` | `int \| None` | `None` |
| `story_id` | `int \| None` | `None` |

### `ForwardHeader`

| 字段 | 类型 | 默认值 |
| --- | --- | --- |
| `chat_id` | `int \| None` | `None` |
| `sender_id` | `int \| None` | `None` |
| `sender_name` | `str \| None` | `None` |
| `date` | `int \| None` | `None` |
| `message_id` | `int \| None` | `None` |
| `post_author` | `str \| None` | `None` |
| `saved_from_chat_id` | `int \| None` | `None` |
| `saved_from_message_id` | `int \| None` | `None` |
| `saved_from_sender_id` | `int \| None` | `None` |
| `saved_from_name` | `str \| None` | `None` |
| `saved_date` | `int \| None` | `None` |

### `Media`

| 字段 | 类型 | 默认值 |
| --- | --- | --- |
| `type` | `str` | — |
| `id` | `int \| None` | `None` |
| `file_name` | `str \| None` | `None` |
| `size` | `int \| None` | `None` |
| `mime_type` | `str \| None` | `None` |

## 文本格式与 UTF-16 坐标

- 所有发送/编辑/回复和媒体 `caption` **默认纯文本**。
- `parse_mode` 仅支持 `None` 或 `"html"`；传 `"html"` 前先用 `html.escape()` 转义动态文本。
- `parse_mode` 与 `entities` **互斥**，同时传入会报错。
- `MessageEntity.offset` 和 `length` 按 **UTF-16 代码单元**计算，不是 Python 下标（例如 `"A😀B"` 中 `"B"` 在偏移 `3`）。提取原文请用 `msg.entity_text(entity)`。

```python
from telebox import Message, command


@command("repeat")
async def repeat(msg: Message):
    """原样复制被回复消息的文字和格式实体。"""
    target = await msg.get_reply_message()
    if target is None or not target.text:
        await msg.edit("请回复一条带文字的消息")
        return
    await msg.edit(target.text, entities=target.entities)
```

## 错误处理与常见 `TelegramError.code`

操作失败时抛出 `TelegramError`，可读取 `error.code` 和 `error.message`。本地参数不合法（如空 emoji、传入 URL 代替路径、整数越界）时，可能在 Python 侧直接抛 `TypeError` 或 `ValueError`。

| 错误码 | 含义 | 处理建议 |
| --- | --- | --- |
| `INVALID_REF` | 引用了不属于当前事件的消息/实体代理，或实体类型不匹配 | 改为在当前事件内重新 `get_messages()` / `get_chat()` |
| `EVENT_CLOSED` | 事件已结束，脱离处理函数的后台任务仍在调用 `client` | 确保所有 `client` / `msg` 调用都在本事件返回前 `await` 完成 |
| `CALL_TIMEOUT` | 单次 IPC 调用超过 30 秒未收到结果 | 发送/编辑/删除等写操作可能已生效，**不要直接重发** |
| `INVALID_ARGUMENT` | 宿主拒绝了参数（如同时传 `parse_mode` 和 `entities`） | 检查调用参数 |
| `MESSAGE_EDIT_FORBIDDEN` | Telegram 不允许编辑目标消息 | 确认消息归属与编辑权限 |
| `USER_NOT_FOUND` | `get_users()` 返回的不是用户实体 | 确认传入的是用户 ID |
| `RESULT_TOO_LARGE` | 单条结果超过 1 MiB IPC 帧上限 | 缩小分页或改用范围更小的查询 |
| `TELEGRAM_ERROR` | Telegram API 侧返回的其他错误 | 查看 `error.message` |
| `IPC_CLOSED` / `IPC_BUSY` | 连接已关闭或写入预算耗尽 | 稍后重试或检查 `.maid status` |
