<script setup>
import { data as requests } from './raw-requests.data.ts'
</script>

# Raw API

高级 SDK 没有封装的功能，可以用 `raw.functions` 构造请求，再交给 `await client.invoke()`。例如查询当前群在线人数：

```python
from telebox import Message, client, command, raw


@command("online")
async def online(msg: Message):
    """查询当前群的在线人数。"""
    if not msg.is_group:
        await msg.edit("请在群里使用")
        return
    result = await client.invoke(raw.functions.messages.GetOnlines(peer=msg.chat.id))
    await msg.edit(f"当前在线人数：{result.onlines}")
```

保存后用 TeleBox 的 `.reload` 注册 `.online`。`GetOnlines(...)` 只构造本地请求对象，执行 `await client.invoke(...)` 时才查询 Telegram。返回的是 `raw.types.ChatOnlines`；通过 `result.onlines` 取整数，不用自己解析字典。

## 传入实体和嵌套类型

`GetOnlines` 的 `peer` 可以传 `msg.chat.id`，也可以传当前事件里 `await msg.get_chat()` 取到的实体。需要嵌套 TL 类型时从 `raw.types` 取，例如在超级群里按 ID 查询一条消息：

```python
from telebox import Message, client, command, raw


@command("raw_quote")
async def raw_quote(msg: Message):
    """在超级群里用 Raw API 引用一条消息。"""
    target_id = msg.reply_to_message_id
    if not msg.is_group or msg.chat.type != "channel" or target_id is None:
        await msg.edit("请在超级群里回复一条消息再执行")
        return
    chat = await msg.get_chat()
    if chat is None:
        await msg.edit("无法获取当前群的实体")
        return
    result = await client.invoke(raw.functions.channels.GetMessages(
        channel=chat,
        id=[raw.types.InputMessageID(id=target_id)],
    ))
    target = next((item for item in result.messages if item is not None), None)
    await msg.edit(target.text if target and target.text else "没有找到带文字的消息")
```

结果里的消息、用户和对话仍然是 [SDK 代理](/reference/sdk)，可以在当前事件内继续操作。普通 TL 数据用有类型的 Python 对象表示。实际业务只需要按 ID 取单条消息时，用 `client.get_messages()` 更直接。

## 支持的请求

下表列出可以传给 `client.invoke()` 的请求。请求名前加 `raw.functions.`，例如 `messages.GetOnlines` 写成 `raw.functions.messages.GetOnlines(peer=...)`。参数按关键字传入，带 `= ...` 的可以省略。`_In_` 和 `_Out_` 开头的是类型别名，完整定义见 [GitHub 上的类型存根](https://github.com/Azusa-mikan/MaidBox/blob/main/stubs/telebox-stubs/_raw.pyi)。

<table class="raw-requests">
  <thead><tr><th>请求</th><th>参数和返回类型</th></tr></thead>
  <tbody>
    <tr v-for="request in requests" :key="request.name">
      <td><code>{{ request.name }}</code></td>
      <td><code>{{ request.parameters || '无参数' }}</code><br>返回 <code>{{ request.result }}</code></td>
    </tr>
  </tbody>
</table>

本地参数不合规时先修正参数；Telegram 拒绝请求时捕获 `TelegramError`。结果过大时会报 `RESULT_TOO_LARGE`，有分页参数就按页取。和普通 SDK 方法一样，超时不代表写操作没有生效。

<style>
.raw-requests td { vertical-align: top; }
.raw-requests code { overflow-wrap: anywhere; }
</style>
