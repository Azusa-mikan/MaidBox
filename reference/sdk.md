# SDK 参考

```python
from telebox import Message, User, client
```

插件收到的 `Message` 带着一份本地快照。读取 `msg.text`、`msg.chat.id`、`sender.first_name` 不发请求；需要取回复原文、查用户或编辑消息时，才调用异步方法。编辑成功不会把原来的 `msg.text` 改成新文本。

## 消息和实体字段

| 字段 | 值 |
| --- | --- |
| `id`、`chat_id`、`sender_id` | 整数 ID；发送者未知时 `sender_id` 为 `None` |
| `chat.id`、`chat.type` | 本地对话摘要；`chat.id` 与 `chat_id` 相同，`type` 是 `user`、`chat` 或 `channel` |
| `text`、`entities` | 原始正文或媒体说明及其格式实体；缺失时分别为空字符串和空列表 |
| `from_user`、`sender_chat` | 快照里已有的发送者实体；未知时为 `None`，不自动查询 |
| `reply_to_message_id`、`reply_to`、`fwd_from` | 回复目标 ID、回复头、转发来源；缺失时为 `None` |
| `media`、`photo`、`document` | 媒体描述；没有对应媒体时为 `None` |
| `date`、`edit_date` | 发送、编辑时间，单位是 Unix 秒；未编辑时 `edit_date` 为 `None` |
| `is_private`、`is_group`、`is_channel`、`out` | 会话类别和发送方向；群组和频道标志不要求互斥 |
| `grouped_id`、`via_bot_id` | 媒体组和 Inline Bot ID；缺失时为 `None` |
| `command`、`args`、`trigger` | 命令名、参数原文、sudo 的原始触发消息；非命令时 `command` 为 `None`、`args` 为空 |

`User`、`Chat`、`Channel` 都有 `type`、`id`、`display_name` 和 `username`。用户另有 `first_name`、`last_name`，群和频道另有 `title`。发送者可能是频道，读取用户名之前先判断类型。向某个对话发消息时，优先传 `msg.chat.id` 或实体代理；不要用频道实体的原始 `id` 代替带标记的对话 ID。

## 消息方法

| 调用 | 返回值 |
| --- | --- |
| `await msg.edit(text)` | `None`；编辑这条消息 |
| `await msg.reply(text)` | 新发送的 `Message` |
| `await msg.delete()` | `None`；删除这条消息 |
| `await msg.react(emoji)` | `None`；给这条消息加回应 |
| `await msg.get_reply_message()` | 被回复的 `Message`；没有回复或目标已不存在时为 `None` |
| `await msg.get_sender()` | `User`、`Chat`、`Channel`，或 `None` |
| `await msg.get_chat()` | 当前对话实体，或 `None`；私聊中的对话对象和发送者不一定相同 |
| `await msg.download()` | 本地临时文件的绝对路径，或 `None` |
| `msg.entity_text(entity)` | 按实体坐标提取到的文本；纯本地操作 |

对同一条消息调用 `get_reply_message()`、`get_sender()` 或 `get_chat()`，相同查询在本次事件里复用结果，并发查询也共用一次调用。失败不缓存。发送、编辑、删除等操作每次显式调用都单独执行。

## 客户端方法

`client` 与 `msg.client` 是同一个客户端代理。下表中的 `chat_id` 接收整数对话 ID 或当前事件的 `User`、`Chat`、`Channel` 代理。

| 调用 | 返回值 |
| --- | --- |
| `await client.get_users(user_id)` | 单个 `User`；参数是正整数用户 ID |
| `await client.get_messages(chat_id, message_id)` | 指定对话的单条 `Message`，不存在时为 `None` |
| `await client.send_message(chat_id, text)` | 新 `Message` |
| `await client.send_photo(chat_id, photo, caption="")` | 新 `Message`；`photo` 是本地文件路径 |
| `await client.send_file(chat_id, path, caption="")` | 新 `Message`；`path` 是本地文件路径 |
| `client.get_chat_history(chat_id, limit=100)` | 新到旧的异步迭代器，不先 `await` |
| `await client.invoke(request)` | [Raw API](/reference/raw-api) 的请求结果 |

历史记录按需分页。`limit` 是整次遍历的条数上限，取到想要的内容即可 `break`；之后不会再拉取下一页。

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

## 跨事件操作旧消息

命令、一次来信或一次定时触发，各自构成一个事件。消息和实体代理只能在取得它们的事件内操作；事件结束后，已有快照还能读，但不能继续调用代理方法。把 `message.chat.id` 和 `message.id` 保存下来，下次用 `await client.get_messages(chat_id, message_id)` 取得新代理。消息删除时返回 `None`；网络错误或无权访问仍会报错，不当作「不存在」。

## 格式和媒体

发送、编辑、回复和媒体说明默认使用**纯文本**。要解析 HTML，显式传 `parse_mode="html"`，并先转义动态插入的文本。要复制已有格式，原样传 `text` 和 `entities=`，不要同时传 `parse_mode`。

例如，回复一条带格式的消息并运行下面的 `.repeat`，可以把那条消息的文字和格式复制到命令消息里：

```python
from telebox import Message, command


@command("repeat")
async def repeat(msg: Message):
    target = await msg.get_reply_message()
    if target is None or not target.text:
        await msg.edit("请回复一条带文字的消息")
        return
    await msg.edit(target.text, entities=target.entities)
```

`MessageEntity.offset` 和 `length` 按 **UTF-16 代码单元**计算，不是 Python 字符下标：`A😀B` 的 `B` 在偏移 3。提取实体文字用 `msg.entity_text(entity)`；修改正文后不要直接复用旧坐标。

`download()` 的结果只在当前事件内可用。需要保留时，处理函数返回前复制到自己的目录。`send_photo()` 和 `send_file()` 接收可读的本地文件路径，不接收 URL；MaidBox 不删除上传源文件。

## 错误处理

操作失败时，可以捕获 `TelegramError`，查看 `error.code` 和 `error.message`。文件路径、格式和整数参数不合法时，也可能在 Python 侧直接抛 `TypeError` 或 `ValueError`。

- `INVALID_REF`：对象不属于当前事件，改用当前事件重新查找的代理。
- `EVENT_CLOSED`：事件已结束，不能从离开处理函数的后台任务继续调用 `client`。
- `CALL_TIMEOUT`：等不到调用结果。发送、回复或删除有可能已生效，不要直接重发。
