<script setup>
import { data as requests } from './raw-requests.data.ts'
</script>

# Raw API

高级 [SDK](/reference/sdk) 没封装的 Telegram TL 方法，可以从 `raw.functions` 构造请求，交给 `await client.invoke()` 执行。

## 基础示例：查询当前群在线人数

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

`GetOnlines(...)` 只在本地构造请求对象，执行 `await client.invoke(...)` 时才真正发请求。返回值是带类型的 Python 对象（`raw.types.ChatOnlines`），直接读 `result.onlines`。

## 传入实体和嵌套类型

`peer` 等参数既可以传 `msg.chat.id`，也可以传当前事件内 `await msg.get_chat()` 拿到的实体。需要嵌套 TL 类型时从 `raw.types` 构造，例如在超级群里按 ID 查询消息：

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

返回结果里的消息、用户和对话仍然是 [SDK 代理](/reference/sdk)，可以在当前事件内继续操作。只需要按 ID 取单条消息时，直接用 `client.get_messages()` 更简洁。

::: warning 错误与限制
- 参数类型不对会在本地抛 `TypeError` / `ValueError`；Telegram 侧拒绝时抛 `TelegramError`。
- 单个响应超过 1 MiB 帧上限时会报 `RESULT_TOO_LARGE`，有分页参数请按页取。
- 与普通 SDK 一样，`CALL_TIMEOUT` 不代表写操作没生效。
:::

## 支持的请求清单

下表由构建脚本直接从类型存根生成并与运行时白名单校验一致。调用时在请求名前加上 `raw.functions.`（例如 `raw.functions.messages.GetOnlines(peer=...)`），参数一律按关键字传入，带 `= ...` 的可选参数可省略。

`_In_` 和 `_Out_` 开头的类型别名完整定义见 [GitHub 上的 `_raw.pyi`](https://github.com/Azusa-mikan/MaidBox/blob/main/stubs/telebox-stubs/_raw.pyi)。

<table class="raw-requests">
  <thead><tr><th>请求</th><th>参数和返回类型</th></tr></thead>
  <tbody>
    <tr v-for="request in requests" :key="request.name">
      <td><code>{{ request.name }}</code></td>
      <td><code>{{ request.parameters || '无参数' }}</code><br>返回 <code>{{ request.result }}</code></td>
    </tr>
  </tbody>
</table>

<style>
.raw-requests td { vertical-align: top; }
.raw-requests code { overflow-wrap: anywhere; }
</style>
