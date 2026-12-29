<script setup>
import SdkReference from './SdkReference.vue'
import { data as sdk } from './sdk.data.ts'

const entries = [...sdk.types, ...sdk.methods.filter(entry => !/^(Client|Conversation)\./.test(entry.name))]
</script>

# 类型、枚举和绑定方法

拿到 `msg` 后，读 `msg.caption` 看媒体说明，调用 `await msg.reply_photo(...)` 在原对话发图。要用图片回复当前消息，传 `quote=True`；只发图片，传 `quote=False`。要换目标对话或只有 ID，查 [Client 方法签名](/reference/sdk#方法签名)。

## 类型与方法检索

搜 `Message` 查完整字段，搜 `Message.caption`、`ChatType.SUPERGROUP` 或 `Message.reply_photo` 查具体用法。也能按参数名、返回类型和中文用途搜索。分类选 `Message`、`Chat` 或 `User` 只看这个对象的绑定方法和属性。

- **读结果或构造参数**：从 `telebox.types` 导入对象、输入类型和别名，例如 `from telebox.types import Chat, InputMediaPhoto, Message`。`User`、`Chat`、`Message` 也可从 `telebox` 导入。
- **判断类别或选择模式**：从 `telebox.enums` 导入枚举，例如 `from telebox.enums import ChatType, ParseMode`。比较时直接用 `ChatType.SUPERGROUP`，需要字符串 `"supergroup"` 时读它的 `.value`。
- **看懂签名中的辅助类型**：这些名称说明可以传什么、可能得到什么，不是 `telebox.types` 的导入名。例如 `ReplyMarkup` 代表几种可选键盘，实际传 `InlineKeyboardMarkup` 等具体对象。

能查到 `BotCommand`、`InlineQueryResult` 等数据类型，不代表用户账号能像机器人一样设置命令菜单或回答内联查询。

<SdkReference :entries="entries" label="类型、枚举和绑定方法" example="Message.reply_photo / ChatType" complete />

## 绑定方法

已经拿到消息、对话或用户，就能在对象上直接调用方法，省去重复填写 ID。这些方法叫绑定方法。签名里的 `Message`、`Chat`、`User` 指拿到的实例，不用自己传 `self`，`*` 后面的参数要写名字。

普通请求用 `await`。`user.block()`、`user.unblock()`、`user.get_common_chats()` 返回协程，也要 `await`。逐个读取群成员用 `async for member in chat.get_members()`。取一段带格式的文字用 `msg.entity_text(...)`，停止本次更新后续的 MaidBox 监听器用 `msg.stop_propagation()`，这两个都不加 `await`。

- `await msg.reply_text("收到", quote=True)` 在原对话回复当前消息。传 `quote=False` 直接发送普通消息。省略 `quote` 时，私聊发送普通消息，非私聊回复当前消息。显式指定 `reply_to_message_id` 时优先回复指定消息。只想给命令反馈时比较 [reply、answer 和 edit](/reference/sdk#发送、编辑还是转发)。
- `await msg.copy("me")` 复制到收藏夹，省去的是**源**对话和消息 ID。`reply_markup` 的默认值 `...` 表示省略时沿用原键盘，不要传入省略号；显式传 `None` 不带原键盘。保留转发来源用 `await msg.forward("me")`。
- `await chat.get_member(user.id)` 查询此人在当前群的身份；`await user.get_common_chats()` 返回与你同在的群组列表。`await user.block()` 是个人拉黑，`await chat.ban_member(user.id)` 是在群内移除或封禁。

这些对象上的 `client` 指向同一个客户端。快照不会因编辑自动改变，后续要读结果请接住返回值。跨命令和定时任务只存 ID，别留着旧对象继续调方法，见[参数与对象生命周期](/reference/sdk#参数、异步迭代与对象生命周期)。

## Message：先判断消息里有什么

- **正文或媒体说明**：`text` 和 `caption` 是 `RichText | None`，对应 `entities` 和 `caption_entities`。只取内容用 `msg.text or msg.caption`，两者都没有时结果为 `None`。保留格式或输出未经解析的输入，见[富文本](/reference/sdk#富文本)。
- **判断消息里有什么**：`msg.media` 告诉你是照片、视频还是其他媒体，要取文件信息则看 `msg.photo`、`msg.video`、`msg.document` 等对象。判断入群、置顶等服务通知看 `msg.service`，例如新加入的成员在 `msg.new_chat_members`。没有正文不等于消息已删除；按 ID 查询的空项看 `msg.empty`。
- **发送者**：`from_user` 是用户，`sender_chat` 是以对话身份发言的群或频道。都没有时可 `await msg.get_sender()`，结果为 `User | Chat | None`。`sender_id` 不一定是用户 ID。判断是不是己方发出看 `outgoing`。
- **找出这条消息在回复谁**：`reply_to_message_id` 指向直接回复的那条消息，`reply_to_top_message_id` 指向整个讨论串的开头。要读原文先看 `reply_to_message`，没有时可 `await msg.get_reply_message()`；批量查询见[消息和回复链](/reference/sdk#按-id-查消息和回复链)。
- **命令参数**：`raw_args` 保留参数原文，`args` 按空白切词。`await msg.obtain_message()` 先取非空参数，否则取原消息的正文或说明，都没有时返回 `""`。要找命令针对的用户 ID，用 `await msg.obtain_user()`，没有结果是 `None`。命令和匹配规则见[监听器与过滤器](/reference/filters)。

例如 `.origin` 回复一条消息时，优先给出原消息的链接；没有链接时给出消息 ID。读取属性不需要 `await`，查找被回复的消息才需要。

```python
from telebox import Message, listener
from telebox.enums import ParseMode


@listener("origin")
async def origin(msg: Message):
    original = await msg.get_reply_message()
    if original is None or original.empty:
        await msg.answer("没有找到原消息")
        return
    text = original.link or f"消息 ID：{original.id}"
    await msg.answer(text, parse_mode=ParseMode.DISABLED)
```

## Chat、User 和成员身份

`msg.chat` 表示消息所在的对话，不一定是发送者。有 `Chat` 时，`chat.is_private` 包含用户和机器人私聊，`chat.is_group` 包含普通群和超级群，`chat.is_channel` 只指频道。要区分普通群和超级群，比较 `chat.type == ChatType.SUPERGROUP`。消息时间是按 UTC 解码的 `datetime`，不是 Unix 秒数；可选字段可能没填，先判空再格式化。

`User` 描述一个账号；`user.username` 可能没有，`user.mention` 是按用户 ID 生成的链接。`ChatMember` 描述某个账号或对话在群里的身份，用 `ChatMemberStatus` 判断 `status`，不要只凭头衔判断权限。`ChatPermissions` 表示普通成员能做什么，`ChatPrivileges` 表示授予哪些管理员权限。查询示例见[用户、对话和群成员](/reference/sdk#用户、对话和群成员)。

## 给参数选类型

- **指定操作对象**：`ChatId` 可用带正负号的 ID、十进制字符串、用户名、`"me"`、`Chat` 或 `User`。`Peer` 还可以是 `resolve_peer` 的结果。`Entity` 表示用户或对话，别和表示正文格式的 `MessageEntity` 混用。
- **指定要发的文件**：`MediaSource` 说明文件从哪来，不是所有方法都接受所有来源。给相册加一张照片用 `InputMediaPhoto(media=path, caption="封面")`。`Photo` 是收到的照片，`InputFile` 是 `save_file` 上传后得到的句柄。下载、复用和进度回调见[文件与传输进度](/reference/sdk#文件与传输进度)。
- **在同一个对话里连续提问**：用 `client.conversation(...)` 取得[会话对象 Conversation](/reference/sdk#对话与等待消息)。`Unpack[SendOptions]` 表示把发送选项直接写进调用，例如 `await inbox.send_message(text, parse_mode=ParseMode.DISABLED)`，不是传一个 `options` 字典。
- `BotResults`、`BotCallbackAnswer`、`Updates` 是特定 [Raw 返回类型](/reference/raw-api#可查请求清单)的简写。`Iterable`、`Sequence`、`AsyncIterator` 等可从 `collections.abc` 导入；`Coroutine[object, object, bool]` 表示等待后得到 `bool`。
- `datetime.fromtimestamp(0, timezone.utc)` 用的是 `from datetime import datetime, timezone`。在历史查询里这个默认值表示不指定起始日期；在封禁或限制成员时表示不指定解除时间。保留默认行为就不用传这个参数。
