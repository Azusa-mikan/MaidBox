<script setup>
import RawReference from './RawReference.vue'
import { data as raw } from './raw-requests.data.ts'
</script>

# Raw API

Raw API 让你直接调用 Telegram 的底层方法。[SDK](/reference/sdk) 已有现成方法时，优先用它。比如查群里有多少人在线，`await client.get_chat_online_count(chat_id)` 直接返回人数；按 ID 取消息，用 [Client.get_messages()](/reference/sdk#方法签名) 就不必自己区分几种返回结果。

在[可查请求清单](#可查请求清单)选一个 `raw.functions` 请求，告诉 Telegram 要做什么。请求的参数指定在哪个对话操作、要查哪条消息等。如果参数本身是个对象，可以从 `raw.types` 里选对应的输入构造器来创建它。**写好请求并不会执行操作**，在插件事件里调用 `await client.invoke(request)` 才会发出请求并等到结果。

## 查询当前群的在线人数

下面用查在线人数这个熟悉的操作，演示怎样构造 Raw 请求、读取结果。在普通群或超级群里发 `.online`，插件会显示当前在线人数。要查哪个群，由 `peer` 参数指定。

搜 `GetOnlines`，找到 `messages.GetOnlines(*, peer: InputPeer)`。点 `InputPeer` 看可以怎样指定群，这里传当前群的 ID。再点返回类型 `ChatOnlines`，只有 `raw.types.ChatOnlines` 一种结果。点进去能看到 `onlines: int`，所以拿到结果后直接读 `result.onlines`。

```python
from telebox import Message, listener, raw
from telebox.enums import ChatType


@listener("online")
async def online(msg: Message):
    if msg.chat is None or msg.chat.type not in (ChatType.GROUP, ChatType.SUPERGROUP):
        await msg.answer("请在群里使用")
        return
    request = raw.functions.messages.GetOnlines(peer=msg.chat.id)
    result = await msg.client.invoke(request)
    await msg.answer(f"当前在线人数：{result.onlines}")
```

## 用消息 ID 查超级群里的原消息

在超级群里回复同群的一条可见消息并发 `.raw_quote`，插件会按 ID 查原消息，把正文或媒体说明的前 500 个字符显示在群里。标为受保护的消息会跳过。

1. **选在哪个群查。** 搜 `channels.GetMessages`，不要选同名的 `messages.GetMessages`。`channel: InputChannel` 指定频道或超级群，这里直接传当前事件的 `msg.chat`。
2. **指定要找的消息。** `msg.reply_to_message_id` 是你回复的那条消息的 ID。请求的 `id: Sequence[InputMessage]` 接受一组对象，不能直接传 `[target_id]`。点 `InputMessage`，从四种选择里找到按 ID 查的 `raw.types.InputMessageID`。点进去看到 `InputMessageID(*, id: int)`，就知道要写 `id=[raw.types.InputMessageID(id=target_id)]`。
3. **看结果里有没有消息列表。** 点返回类型 `messages.Messages`，能看到四种可能的结果，每一种叫一个返回分支。**只有其中一种是同名的 `raw.types.messages.Messages` 类**。`MessagesNotModified` 只有 `count`；`ChannelMessages`、`Messages` 和 `MessagesSlice` 都有 `messages: list[Message | None]`。先用 `isinstance` 排除没有列表的分支，再跳过空项，按 ID 找原消息。

```python
from telebox import Message, listener, raw
from telebox.enums import ChatType, ParseMode


@listener("raw_quote")
async def raw_quote(msg: Message):
    target_id = msg.reply_to_message_id
    if msg.chat is None or msg.chat.type != ChatType.SUPERGROUP or target_id is None:
        await msg.answer("请在超级群里回复一条消息再执行")
        return

    item = raw.types.InputMessageID(id=target_id)
    request = raw.functions.channels.GetMessages(channel=msg.chat, id=[item])
    result = await msg.client.invoke(request)
    if isinstance(result, raw.types.messages.MessagesNotModified):
        await msg.answer(f"没有返回消息列表，消息数：{result.count}")
        return

    target = next((m for m in result.messages if m is not None and m.id == target_id), None)
    if target is None or target.has_protected_content:
        await msg.answer("找不到原消息或内容受保护")
        return
    body = target.text or target.caption
    await msg.answer(
        f"原消息摘录：{str(body)[:500]}" if body else "原消息没有文字",
        parse_mode=ParseMode.DISABLED,
        disable_web_page_preview=True,
    )
```

读原文时先取 `text`，没有正文再取媒体说明 `caption`。这里的 `Message` 是 [SDK 消息对象](/reference/types)。为了按原样显示摘录，示例用 `ParseMode.DISABLED` 关闭格式解析，并用 `disable_web_page_preview=True` 关闭链接预览。

## 参数与返回值

- **看哪些参数必须填。** 没有默认值的参数发送时必填；`= None` 表示可省略。`*` 后面要写参数名，如 `id=42`。整数用 Python `int`，包括 TL 的宽整数。
- **打开可选功能。** 标为 `Literal[True]` 的可选项只接受 `True`，不开就省略，不能传 `False`。有些选项还需要配套数据，例如上传实况照片时，`InputMediaUploadedPhoto` 的 `live_photo` 和 `video` 要一起传或一起省略。
- **一次传多个值。** 看到 `Sequence[T]`，可以传由 `T` 组成的列表。若 `T` 有多种写法，点类型名选一种；需要构造对象时，不能用字典代替。
- **分清能传什么、能读什么。** 自己创建对象看“输入构造器”，读取结果看“输出字段”。同一个类也可能两边不同：发送 `raw.types.DialogFilter` 时要指定置顶、包含和排除的对话，分别填 `pinned_peers`、`include_peers`、`exclude_peers`。读取返回的筛选器时却拿不到这三组值。
- **复用刚取得的对话或文件。** 有些参数只需把拿到的对象原样传回，自己拼字段无效。例如 `await client.resolve_peer(peer_id)` 返回的对话引用可传给 `InputPeer`，不能传给 `InputChannel`。上传文件用 `await client.save_file(path)`，结果不是 `None` 时才能传给 `InputFile` 字段。`InputPhoto` 也能接收本次事件返回的 `raw.types.Photo` 原对象。这些引用只在当前事件有效，跨事件复用可能报 `INVALID_REF`。
- **读列表前先看哪里可能是 `None`。** `invoke()` 有时直接返回 `bool` 或列表。例如批量查用户的 `users.GetUsers` 返回 `list[User | None]`，要逐项跳过 `None`。如果字段写的是 `list[T] | None`，则要先判断列表本身是不是 `None`。不带 `raw.types.` 的 `Message`、`User`、`Chat` 查 [SDK 类型](/reference/types)。

## 账号、权限与错误

发消息、删消息、改设置都会以当前账号的身份执行。只让可信的命令触发这些操作，不要让别人通过消息内容任意指定请求。清单里的请求仍受 Telegram 的账号类型、群权限和对话类型限制。登录、会话管理、密钥和支付等敏感操作不开放，也不能拼接名字调用清单外的请求。

- 请求还没发出就遇到 `TypeError` 或 `ValueError`，先检查必填参数、对象类型和需要一起传的字段。Telegram 拒绝请求时按 [SDK 错误](/reference/sdk#错误) 处理。
- 一次取回的数据超过 1 MiB 会报 `RESULT_TOO_LARGE`，缩小查询范围或分页再查。
- 发消息等操作超时后先确认结果再重试。`CALL_TIMEOUT` 只表示没及时收到结果，操作可能已经生效。

## 可查请求清单

查怎么调用，搜请求名或按命名空间筛选。查某个参数怎么填、某个结果怎么读，点签名里的类型名，再选具体的类。也可以用空格组合关键词，如 `channels.GetMessages id`、`InputMediaUploadedPhoto file`。点“返回上一级”可沿原路退回。

清单包含 **{{ raw.count }}** 个请求、**{{ raw.inputCount }}** 个输入构造器和 **{{ raw.outputCount }}** 种输出对象。

如果编辑器提示 `_In_InputMessage` 或 `_Out_messages_Messages`，可以直接搜这些别名，分别对应输入 `InputMessage` 和返回 `messages.Messages`。别名不能实例化。长列表只预览几项，点“查看全部”继续查。

<RawReference :entries="raw.entries" />
