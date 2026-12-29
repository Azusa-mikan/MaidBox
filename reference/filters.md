# 监听器与过滤器

给函数加上 `@listener(...)`，就能让它在指定命令或消息到来时自动运行。用过滤器挑出谁发的、发在哪儿、带什么内容的消息，还能从中提取编号、拆出命令参数。

- 要让账号本人或获授权的人执行操作，用 `@listener("命令名")`。
- 要根据消息内容自动处理，省略命令名。**`filters.command()` 只认文本，不注册命令，也不检查 TeleBox 命令权限。**

例如，给自己一个查看当前聊天 ID 的命令，同时只在指定群收到新照片或视频时记一条日志。把群 ID 换成实际值，发送 `.whereami` 可查 ID（`.` 是默认前缀）。

```python
from telebox import Message, filters, listener, logger


@listener("whereami", description="查看当前聊天 ID")
async def whereami(msg: Message):
    if msg.trigger is not None or msg.chat is None:  # 这个命令不接受 sudo 代执行
        return
    await msg.edit(f"聊天 ID：{msg.chat.id}")


@listener(
    filters=filters.chat(-1001234567890) & (filters.photo | filters.video),
    outgoing=False, edited=False,
)
async def media_arrived(msg: Message):
    logger.info("收到媒体，消息 ID：%s", msg.id)
```

速查：[投递范围](#普通消息的投递范围) · [关键字别名](#关键字条件与别名) · [内置谓词](#内置谓词速查) · [用户和聊天](#用户和聊天) · [正则捕获](#正则捕获) · [命令文本](#命令文本与参数) · [自定义过滤器](#组合与自定义过滤器)

## @listener 参数与注册

把 `@listener(...)` 写在处理函数上方。只需要消息就写 `async def handle(msg)`，还要调用客户端就写 `async def handle(client, msg)`。用 `Message`、`Client` 标注类型后可调整顺序，也可[注入服务](/guide/services)。

| 想做什么 | 参数 | 怎么填 |
| --- | --- | --- |
| 注册一个命令 | `command: str` 或 `None` | `@listener("whereami")` 等同于 `@listener(command="whereami")`。只写名称，不带前缀，限 `[a-z0-9_]+`，保留 `maid`、`__maidbox_health`。省略或传 `None` 改为普通监听。 |
| 只处理满足条件的消息 | `filters` | 传一个 `filters.Filter`、组合表达式或同步、异步函数。函数接收 `(msg)` 或 `(client, msg)`。默认 `None`，改用过滤器会扩大[参与筛选的消息范围](#普通消息的投递范围)。 |
| 让某个普通监听器先执行 | `priority: int` | 数值越大越先，默认 `0`，范围 `-2147483648` 到 `2147483647`。不能用它抢占同名命令。 |
| 在命令帮助中说明功能 | `description: str` | 留空时取函数文档字符串。 |
| 提示用户命令后面该填什么 | `parameters: str` | 例如 `"[文件名]"`。非空时在帮助里另起一行，不会解析或校验用户输入。 |
| 只看自己发出或收到的消息 | `outgoing` | `True` 只收发出的消息，`False` 只收传入的消息。`None` 沿用默认范围。 |
| 区分修改旧消息和发送新消息 | `edited` | `True` 只收编辑，`False` 只收新消息。`None` 沿用默认范围。 |
| 再按群、发送者、内容等缩小范围 | `**conditions` | 直接写 `groups_only=True`、`photo=True` 等[关键字条件](#关键字条件与别名)。不能把任意消息字段都当作参数。 |

完整写法是 `listener(command=None, *, filters=None, priority=0, description="", parameters="", outgoing=None, edited=None, **conditions)`，返回装饰器。只有 `command` 能按位置传入，过滤器要写成 `filters=...`。

**让 MaidBox 找到处理函数。** MaidBox 先读源码建立静态索引。在模块顶层写 `@listener(...)` 或 `@telebox.listener(...)` 和 `async def`，装饰器要带括号。装饰器别名、循环注册、嵌套函数、类方法不会被这样索引。包内子模块还要由入口导入，见[插件包与协作](/guide/plugins)。

- 让扫描时就能确定的参数直接写在装饰器里：命令名、优先级、说明、参数提示、`outgoing`、`edited` 都要写字面量，不能引用变量。`filters=` 和其他条件可用变量或表达式，但要逐个写出关键字，不能展开 `**options`。
- 让多个命令共用一段代码，可以在同一函数上叠加不同命令名。不要叠加两个无命令的监听器：同文件同函数的普通监听会冲突。多个插件声明同一命令名也会冲突。新增或改名的命令用 `.reload` 重新注册。

## 命令权限与触发顺序

**谁可以执行命令？** 注册命令先由 TeleBox 识别前缀和别名、检查账号与 `sudo` 权限，再由 MaidBox 对执行消息 `msg` 判断过滤器。要知道实际执行了哪个命令，看 `msg.command`，这里存的是注册名。

**只准本人直接执行**时，像开头那样拒绝非空 `msg.trigger`。`sudo` 代执行时，`msg.trigger` 才是对方发来的原始消息，`filters.me`、`user=` 和 `outgoing=True` 判断的都是执行消息 `msg`，不能据此排除代执行。要跟踪命令文本后来的修改，另写普通监听；命令事件的 `msg.edited` 为 `False`，加 `edited=True` 不会触发。

**普通监听不检查命令权限。** 陌生人、机器人或转发来的命令文本也可能命中。不要用 `regex=` 或 `filters.command()` 代替受保护的命令。普通监听也可能看到命令文本，两条路径独立，不能靠优先级安排它与命令的先后。

**同一条消息有多个普通监听器想处理时**，先按方向和编辑状态筛选，再按 `priority` 从高到低逐个判断过滤器、执行匹配的函数。同级按登记顺序，同文件内按声明顺序。过滤器或处理函数抛出普通异常会记录错误，默认仍继续后续监听。

要让后面的 MaidBox 普通监听器跳过这条消息，调用 `msg.stop_propagation()`，不用 `await`。要结束当前函数还需 `return`；单写 `return` 只结束自己。停止传播不影响 TeleBox 原生插件、独立的命令处理或已经收到消息的会话等待者。

## 普通消息的投递范围

**写自动回复时，别让自己的回复再触发一次。** `@listener(text=True)` 默认只看新收到的正文。换成 `@listener(filters=filters.text)`，自己发出的正文和双方编辑过的正文也会触发。要保留原来的范围，明确写 `outgoing=False, edited=False`，再限制发送者、聊天和触发文本。

| 想收到哪些消息 | 写法 |
| --- | --- |
| 别人新发来的消息 | `@listener()` |
| 新收到的正文或媒体说明含「通知」 | `@listener(regex=r"通知")` |
| 收到和发出的消息，包括编辑 | `@listener(filters=filters.all)` |
| 仅自己新发出的消息 | `@listener(outgoing=True)` |
| 仅收到的消息被编辑时 | `@listener(edited=True)` |
| 仅编辑，不论谁发的 | `@listener(filters=filters.edited)` |
| 收到的新消息及其编辑 | `@listener(filters=filters.incoming)` |
| 仅新收到的正文 | `@listener(filters=filters.text, outgoing=False, edited=False)` |

**为什么换个写法就多收了消息？** 仅写正文、群、用户、正则等关键字时，MaidBox 默认跳过自己发出的消息和编辑。传入非 `None` 的 `filters=` 后，两类消息都会参与筛选。方向和编辑分开判断：`outgoing=True` 是**只收**发出的消息，不是「也收」；`edited=True` 同样只收编辑。

- 判断谁发的：Telegram 标记为发出，或发送者 ID 是当前账号，都算出站；其余算入站。判断是不是编辑：看这次收到的是不是修改通知，不看历史上有没有 `edit_date`。
- 不写 `filters=` 也能改变范围。写出 `incoming`、`is_incoming` 或 `is_outgoing` 就会先考虑两个方向，再按条件取舍；`is_edited` 对新消息和编辑同理。这里看的是**有没有写这个关键字**，即使这些别名的值是 `None` 也会影响范围。想保留默认就省略它们。
- `filters.all` 只匹配实际送到监听器的消息，不含被排除的 Telegram 验证账号消息。要知道消息何时被删除等，见[非消息事件](/guide/plugins)。

## 关键字条件与别名

只看群里新收到的照片，可以直接写 `@listener(groups_only=True, photo=True)`。如果还写了 `filters=`，先判断它，再逐个检查关键字。多个条件要**全部**成立，别名也一样；允许多位发送者时写 `users=[123, 456]`，不要写 `user=123, from_user=456`。

| 想筛什么 | 任选一种写法 | 怎么填 |
| --- | --- | --- |
| 消息发在哪个聊天 | `chat`、`chats`、`chat_id`、`chat_ids` | 聊天 ID、用户名或名单，同 `filters.chat(...)`。 |
| 谁发的消息 | `user`、`users`、`from_user`、`from_users`、`user_id`、`user_ids` | 用户 ID、用户名或名单，同 `filters.user(...)`。 |
| 正文或媒体说明里有哪些文字 | `regex`、`pattern` | 正则字符串或已编译的文本正则，匹配结果在 `msg.matches`。要传 `flags`，写 `filters=filters.regex(...)`。 |
| 要求或排除某种消息 | 下表任一内置谓词名，或加 `is_` 前缀 | `reply=True`、`is_reply=True` 都只要回复；`reply=False` 排除回复，`None` 不加条件。方向和编辑还受上节投递规则影响。 |
| 只看群、私聊或频道 | `groups_only`、`private_only`、`channels_only` | `True` 分别要求 `filters.group`、`filters.private`、`filters.channel`；`False` 或 `None` 不限制。 |
| 跳过后来对消息的修改 | `ignore_edited` | `True` 排除编辑；`False` 或 `None` 不加条件，不会主动开启编辑投递。 |

要注册命令请写 `command=`，它不是 `filters.command()` 的简写。开关用 `True`、`False`，不要传 `1` 或 `"false"`。未知关键字或不合类型的值会报错。

## 内置谓词速查

按第一列找到想处理的消息，把对应的过滤器填到 `filters=` 后面，**不加括号**，例如 `filters=filters.photo`。这些判断条件也叫谓词，只看当前 `msg` 已有的信息，不会向 Telegram 补查。表中未特别说明的字段都按真值判断。排除机器人不等于认出了发送者：没有用户信息的消息也能满足 `~filters.bot`。

### 方向、身份与聊天

| 想筛出 | 写法 | 判断依据 |
| --- | --- | --- |
| 所有投递来的消息 | `filters.all` | 本身不排除任何消息，仍需满足其他条件。 |
| 收到的消息 | `filters.incoming` | 不算出站的消息，即 `~filters.outgoing`。 |
| 发出的消息 | `filters.outgoing` | 看 `outgoing`，包括自动发出的回复。 |
| 对已有消息的修改 | `filters.edited` | 先看 `edited`；仅当标志缺失或为 `None` 时才看 `edit_date`。 |
| 当前账号发的消息 | `filters.me` | 出站或 `from_user.is_self` 为真；比 `filters.user("me")` 范围宽。 |
| 机器人发的消息 | `filters.bot` | 看发送者的 `from_user.is_bot`，不看聊天类型。 |
| 私聊，包括和机器人的对话 | `filters.private` | `chat.type` 为 `private` 或 `bot`。 |
| 普通群和超级群的消息 | `filters.group` | `chat.type` 为 `group` 或 `supergroup`。 |
| 频道消息，不含超级群 | `filters.channel` | `chat.type` 为 `channel`。 |
| 还在等待定时发送的消息 | `filters.scheduled` | 看预约状态 `scheduled`。 |
| 已按预约发出的消息 | `filters.from_scheduled` | 看 `from_scheduled`，与方向、编辑标志分开判断。 |

### 文字、来源与交互

| 想筛出 | 写法 | 判断依据 |
| --- | --- | --- |
| 带文字正文的消息 | `filters.text` | 只看 `text`，不检查媒体说明。 |
| 带说明的照片、视频等媒体 | `filters.caption` | 只看 `caption`，不检查正文。 |
| 对其他消息的回复 | `filters.reply` | 有 `reply_to_message_id` 即可，不用等 `reply_to_message` 加载。 |
| 提到了当前账号的消息 | `filters.mentioned` | 看 Telegram 的 `mentioned` 标志，不靠查找 `@` 字符。 |
| 转发来的消息 | `filters.forwarded` | 有原消息的发送时间 `forward_date`。 |
| 关联频道转来的帖子 | `filters.linked_channel` | 按 `forward_from_chat` 非 `None` 且 `from_user` 为 `None` 判断，不另查频道关联关系。 |
| 通过机器人发送的消息 | `filters.via_bot` | 要有 `via_bot` 对象，仅有 `via_bot_id` 不够。 |
| 消息下方带按钮的消息 | `filters.inline_keyboard` | `reply_markup` 是 `InlineKeyboardMarkup`。 |
| 带回复键盘的消息 | `filters.reply_keyboard` | `reply_markup` 是 `ReplyKeyboardMarkup`。 |
| 带网页预览的消息 | `filters.web_page` | `web_page` 不为 `None`；仅含网址不一定命中。 |

### 媒体与附件

| 想筛出 | 写法 | 判断依据 |
| --- | --- | --- |
| 含媒体的消息 | `filters.media` | 有 `media` 类型，包括网页预览，不限于可下载文件。 |
| 相册中的每条消息 | `filters.media_group` | 有 `media_group_id`，不是整组一次触发。 |
| 标为剧透的媒体 | `filters.media_spoiler` | 看 `has_media_spoiler`。 |
| 以照片形式发送的图片 | `filters.photo` | 有 `photo`；以文件发送的图片可能在 `document`。 |
| 普通文件 | `filters.document` | 有 `document`，不等于任意附件。 |
| 动画 | `filters.animation` | 有 `animation`。 |
| 贴纸 | `filters.sticker` | 有 `sticker`。 |
| 普通视频 | `filters.video` | 有 `video`。 |
| 圆形视频消息 | `filters.video_note` | 有 `video_note`。 |
| 音乐等音频文件 | `filters.audio` | 有 `audio`。 |
| 语音消息 | `filters.voice` | 有 `voice`。 |
| 联系人名片 | `filters.contact` | 有 `contact`。 |
| 分享的位置 | `filters.location` | 有 `location`。 |
| 带场所信息的地点 | `filters.venue` | 有 `venue`。 |
| 投票消息 | `filters.poll` | 有 `poll`，不订阅投票结果更新。 |
| 掷骰子等消息 | `filters.dice` | 有 `dice`。 |
| 游戏消息 | `filters.game` | 有 `game`，不是游戏得分通知。 |

### 服务消息与群变动

| 想筛出 | 写法 | 判断依据 |
| --- | --- | --- |
| 成员变动、置顶等服务消息 | `filters.service` | 有服务消息类型 `service`。只关心某一种时可单独用下面的条件。 |
| 新成员加入 | `filters.new_chat_members` | 成员列表 `new_chat_members` 或 ID 列表 `new_chat_member_ids` 非空。 |
| 成员离开 | `filters.left_chat_member` | 有离开成员 `left_chat_member` 或其 ID `left_chat_member_id`。 |
| 修改聊天标题 | `filters.new_chat_title` | 有新标题 `new_chat_title`。 |
| 更换聊天头像 | `filters.new_chat_photo` | 有新头像 `new_chat_photo`。 |
| 移除聊天头像 | `filters.delete_chat_photo` | 看 `delete_chat_photo`。 |
| 创建普通群 | `filters.group_chat_created` | 看 `group_chat_created`。 |
| 创建超级群 | `filters.supergroup_chat_created` | 看 `supergroup_chat_created`。 |
| 创建频道 | `filters.channel_chat_created` | 看 `channel_chat_created`。 |
| 旧群迁往新群的通知 | `filters.migrate_to_chat_id` | `migrate_to_chat_id` 给出新群 ID。 |
| 新群从旧群迁来的通知 | `filters.migrate_from_chat_id` | `migrate_from_chat_id` 给出旧群 ID。 |
| 置顶消息的通知 | `filters.pinned_message` | `pinned_message` 不为 `None`，或 `service` 为 `pinned_message`。未取回被置顶的消息也可命中。 |
| 游戏得分通知 | `filters.game_high_score` | `game_high_score` 不为 `None`，得分为 `0` 也命中。 |
| 视频聊天开始 | `filters.video_chat_started` | `video_chat_started` 不为 `None`。 |
| 视频聊天结束 | `filters.video_chat_ended` | `video_chat_ended` 不为 `None`。 |
| 邀请成员加入视频聊天 | `filters.video_chat_members_invited` | `video_chat_members_invited` 不为 `None`，成员列表可为空。 |

## 用户和聊天

要跟踪某个人在不同群里发的消息，选 `filters.user`；要跟踪某个群里的消息，不管是谁发的，选 `filters.chat`。两者用 `&` 组合，就能限定某人在某个群里的发言。

| 想限定 | 写法 | 传 `"me"` 或 `"self"` 时 |
| --- | --- | --- |
| 发送用户 | `filters.user(users=None)` 比对 `msg.from_user` 的 ID 或用户名；没有用户对象时不匹配，不回退到 `sender_chat`。 | 只看自己发的消息，要求发送用户标有 `is_self`，不限在哪个聊天。 |
| 消息所在聊天 | `filters.chat(chats=None)` 比对 `msg.chat` 的 ID 或用户名；群里匹配的是群，不是群成员。 | 只看收藏夹，即 `msg.chat.id == client.me.id`。 |

只选一个人或聊天，传整数 ID、数字字符串或用户名。要让名单中任一个都能触发，传列表等可迭代对象。保留群 ID 的负号；用户名可带 `@`，忽略大小写。用户名可能变化，授权时优先用核实过的数字 ID。省略参数或传 `None` 会得到空集合，谁也不匹配。

例如，仅记录指定群里值班成员发来的新文档。按实际情况替换示例 ID 和用户名；若只想整理自己发到收藏夹的文件，把组合换成 `filters.chat("me") & filters.user("self") & filters.document`，并去掉 `outgoing=False`。

```python
from telebox import filters, listener, logger

rooms = filters.chat([-1001234567890, "@project_news"])
on_duty = filters.user(123456789)


@listener(filters=rooms & on_duty & filters.document, outgoing=False, edited=False)
async def report_file(msg):
    logger.info("收到值班文件，消息 ID：%s", msg.id)


@listener("handover", description="切换到晚班名单")
async def handover(msg):
    if msg.trigger is not None:
        return
    on_duty.discard(123456789)
    on_duty.update([234567890, "@night_shift"])
    rooms.add("-1009876543210")
    await msg.edit("已切换到晚班名单")
```

发送 `.handover` 切换名单后，下一条消息就按新名单判断。添加一项用 `add`，批量添加用 `update`，移除用 `discard` 或 `remove`。这些方法都会按创建名单时的规则处理 ID 和用户名。删除不存在的成员时，`discard` 忽略，`remove` 抛 `KeyError`。

直接改原来的集合，不要只给变量重新赋值，否则监听器仍在用旧名单。重载后要保留名单，请用[插件存储](/guide/services)恢复。

## 正则捕获

要从消息里找出工单编号、版本号等固定格式的文字，用 `filters.regex(pattern, flags=0)`。只要找到一处就匹配，所有不重叠的匹配结果都会按出现顺序放进 `msg.matches`。它用 `finditer` 搜正文，正文为空才搜媒体说明（`msg.text or msg.caption`）。只搜媒体说明用 `filters.caption & filters.regex(...)`。

把要找的格式写在 `pattern` 里，可以是正则字符串或已编译的 `re.Pattern[str]`。要忽略大小写可传 `flags=re.I`；如果模式已编译，就在编译时指定标志，不要再传非零 `flags`。

例如，群友发来一张截图，媒体说明写着 `修复 BUG-12 和 bug-35`，下面的监听器会记下 `12, 35`。单发同样的纯文本不会触发，`XBUG-12`、`BUG-35a` 也不算独立编号。

```python
import re
from telebox import filters, listener, logger

issues = filters.regex(r"(?<!\w)BUG-(?P<number>[0-9]+)(?!\w)", flags=re.I)


@listener(filters=filters.group & filters.caption & issues, outgoing=False, edited=False)
async def collect_issues(msg):
    numbers = [match.group("number") for match in msg.matches]
    logger.info("发布说明关联编号：%s", ", ".join(numbers))
```

- 取第一个完整编号 `BUG-12`，读 `msg.matches[0].group(0)`。只取数字 `12`，读 `.group("number")` 或 `.group(1)`。这里 `(?P<number>[0-9]+)` 把第一组数字命名为 `number`；两边的 `(?<!\w)`、`(?!\w)` 排除紧挨字母、数字或下划线的情况。
- 只接受**整条消息**恰好是一个编号，用 `r"\ABUG-([0-9]+)\Z"`。要匹配点号本身写 `r"\."`。不要用能匹配空串的 `.*` 判断有无内容。
- 要在函数里读取捕获结果，把正则放在必须成立的 `&` 分支。写成 `其他条件 | 正则` 时，左侧成立就不会运行正则。同一条普通消息的监听器共用 `msg`，每次执行正则都会覆盖 `msg.matches`，没找到或正文和说明都为空时设为 `None`。多个正则只保留最后执行的结果。

## 命令文本与参数

要从 `/pack "red tea"` 这样的消息里读出命令名和清单项，用 `filters.command(commands, prefixes="/", case_sensitive=False)`。匹配后，`msg.command_parts` 的第一项是命令名，之后每项是一个参数，`red tea` 算一项。它只检查文本，谁可以触发仍要另设条件。

例如，只响应一位同事在私聊发来的 `/pack` 或 `/bundle`，回复打包清单的项数。用对方的实际用户 ID 替换示例值。

```python
from telebox import filters, listener


@listener(
    filters=filters.private & filters.user(123456789) & filters.command(["pack", "bundle"]),
    outgoing=False, edited=False,
)
async def count_items(msg):
    items = msg.command_parts[1:]
    await msg.reply(f"清单共 {len(items)} 项")
```

- **选命令名。** `commands` 填不带前缀的名称或名称集合，按字面量匹配完整命令词，`/packed` 不匹配 `pack`。要区分 `/pack` 和 `/PACK`，写 `case_sensitive=True`，默认忽略大小写。
- **选前缀。** 默认认 `/`，**不跟随** TeleBox 前缀。要同时接受 `.pack` 和 `/pack`，写 `prefixes=[".", "/"]`。一个字符串表示一个完整前缀，多个前缀先试最长的。`None`、空集合或 `""` 允许无前缀，容易误收普通对话。
- **让消息被识别。** 把前缀放在正文开头，没有正文时放在媒体说明开头，紧接命令名。` /pack`、`/ pack` 都不匹配。想指明发给哪个账号，可写 `/pack@用户名`。只接受当前账号的 `client.me.username`，用户名忽略大小写；当前账号没有用户名时不接受带 `@` 的写法。
- **把带空格的内容当作一项。** 参数默认按空白分开，成对的单、双引号能保留组内空格和空参数，`\"`、`\'` 可表示引号。缺引号不会自动拒绝整条消息。

普通监听收到 `/PACK "red tea" 'two cups' ""` 后：

| 想取什么 | 读哪个字段 | 结果 |
| --- | --- | --- |
| 命令名和按引号拆好的参数 | `msg.command_parts` | `['pack', 'red tea', 'two cups', '']`，首项去掉前缀和 `@用户名`，默认转为小写。 |
| 保留引号的参数原文 | `msg.raw_args` | `"red tea" 'two cups' ""` |
| 只按空白切开的参数 | `msg.args` | `['"red', 'tea"', "'two", "cups'", '""']`，相当于 `raw_args.split()`，不识别引号。 |
| TeleBox 注册的命令名 | `msg.command` | `None`，匹配文本不会把普通消息变成注册命令。 |

要读取这次拆出的参数，确保 `filters.command()` 实际执行且匹配成功。对普通消息，每次执行它都会先清空 `command_parts` 和 `raw_args`，命中后才填入。注册命令则由 TeleBox 提供命令名和参数，默认不会按引号拆分；额外执行 `filters.command()` 仍需匹配实际文本，成功时写 `command_parts`，不会覆盖注册命令的 `command` 和 `raw_args`。

## 组合与自定义过滤器

只看群里的照片或视频，还要排除转发，写 `filters.group & (filters.photo | filters.video) & ~filters.forwarded`。用 `&` 要求同时满足，`|` 接受任一条件，`~` 排除某种消息。保留括号，让群和非转发两个限制对照片、视频都生效。不要用 Python 的 `and`、`or`、`not`。

**先筛选，再查询。** `&`、`|` 从左到右判断，一旦能确定结果就跳过右侧。把只读消息字段、能排除多数消息的条件放在前面，把需要向 Telegram 查询的条件放在后面。

**只想按自己的规则判断**，直接把函数传给 `filters=`。例如只处理新收到的「签到」，写 `@listener(filters=lambda msg: msg.text == "签到", outgoing=False, edited=False)`。函数返回 `True` 才匹配，参数可写 `(msg)` 或 `(client, msg)`，两种都能接收时优先传两个。同步函数在线程中执行；异步函数或返回的可等待结果，MaidBox 会等到拿到结果再判断。

**想把自定义规则和内置条件组合**，用 `filters.create(func, name=None, **kwargs)` 把函数变成过滤器：

- 把判断逻辑写进 `func(flt, client, msg)`，同步或异步都可以，返回布尔值。第一个参数 `flt` 是创建出来的过滤器本身。
- 要让同一段逻辑匹配不同前缀，可以传 `prefix="复核："`，在函数里读 `flt.prefix`。这些额外关键字会变成过滤器的属性，名称不能以 `_` 开头。
- 要给生成的过滤器类起名，传 `name`。需要标注过滤器类型或自己写过滤器类时，用基类 `filters.Filter`。子类要实现同步或异步 `__call__(self, client, message)`；要匹配全部消息用 `filters.all`，不要直接实例化基类。

例如，只记录群成员回复照片时写的「复核：…」。先用同步条件筛选文字，再异步读取被回复的消息；不符合前面条件的消息不会发起查询。

```python
from telebox import filters, listener, logger


def starts_with(flt, client, msg):
    return bool(msg.text and msg.text.startswith(flt.prefix))


async def replies_to_photo(flt, client, msg):
    target = await msg.get_reply_message()
    return bool(target and target.photo)


review = filters.create(starts_with, name="Review", prefix="复核：")
photo_reply = filters.create(replies_to_photo)


@listener(
    filters=filters.incoming & ~filters.edited & filters.group & filters.reply & review & photo_reply,
)
async def review_photo(msg):
    logger.info("待复核照片 ID：%s", msg.reply_to_message_id)
```
