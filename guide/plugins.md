# 包与插件协作

一个插件可以只写一个 `.py` 文件。想把命令、翻译和配置拆开维护，又让它们一起安装、一起停用，就把这些文件放进一个包。**整个包仍是一个插件**，共用一个 ID。

要让用户单独启停某项功能，就把它写成另一个插件。缺了它就不能工作，声明依赖；缺了还能用默认值，用 `plugins.get()`；只想通知其他插件发生了什么，发一个事件。

## 包、元数据与生命周期

先做一个能独立运行的问候插件：发 `.greet 小林` 就能看到「你好，小林！」。后面再装两个城市插件，让 `.greet` 不带参数时也能问候一座城市，并在 `.mycity` 展示城市后记一条日志。本文用默认前缀 `.`，配置过前缀时按实际值替换。

```text
maidbox_plugins/
├── greeting/
│   ├── __init__.py
│   ├── handlers.py
│   └── resources/
│       └── locales/
│           ├── zh.yaml
│           └── en.yaml
├── city_names.py
└── city_report.py
```

先按标签保存下面四个文件，路径都相对于 `maidbox_plugins/`。MaidBox 加载包时先执行入口 `__init__.py`。要让 `handlers.py` 里的命令和事件订阅生效，入口得用 `from . import handlers` 把它导入；只把文件放进目录还不够。

::: code-group

```python [greeting/__init__.py]
__plugin_meta__ = {
    "id": "greeting",
    "name": "问候",
    "version": "1.0.0",
    "author": "示例作者",
    "description": "问候指定的人，未指定时问候默认城市",
}

from . import handlers
```

```python [greeting/handlers.py]
from telebox import Message, ParseMode, listener, logger, plugins, tr


@listener("greet", description="打招呼", parameters="[称呼]")
async def greet(msg: Message):
    name = msg.raw_args
    if not name:
        api = plugins.get("city_names")
        get_city = getattr(api, "default_city", None)
        name = get_city() if callable(get_city) else "世界"
    text = tr("greeting", locale="zh-CN", name=name)
    await msg.edit(text, parse_mode=ParseMode.DISABLED)


@plugins.on("city_report.shown")
async def log_city(city: str):
    logger.info("刚刚展示了 %s", city)
```

```yaml [greeting/resources/locales/zh.yaml]
greeting: "你好，{name}！"
```

```yaml [greeting/resources/locales/en.yaml]
greeting: "Hello, {name}!"
```

:::

发送 `.reload` 注册命令。只装这个包时，发 `.greet`，命令会被编辑成「你好，世界！」。

要换问候语，改语言文件里的 `greeting`，保留 `{name}` 给 `tr()` 填入称呼。这里 `locale="zh-CN"` 让它先找 `zh-CN`，再找 `zh`，最后找默认语言 `en`。如果看到的是键名 `greeting`，检查文件路径和键名是否写对。

### 选定 ID，再给插件改名

要让 MaidBox 在文件改名后仍认出这个插件，给它固定的 `id`。例如把 `greeting.py` 改成包时，在新入口保留 `"id": "greeting"`，并移走旧入口。原来的数据、停用状态以及其他插件里写的依赖名就都能沿用。

插件的名字、版本和依赖都写在 `__plugin_meta__` 里，发 `.maid info greeting` 就能查看。全用默认值时可以省略这个字典；要写就在**入口**顶层用字典字面量赋值一次，只接受以下字段：

- **管理插件、查找数据或让其他插件找到它**，都用 `id`。默认取单文件名去掉 `.py` 或包目录名。ID 重复时冲突的入口都不加载。
- **给人看的名字**写在 `name`，默认显示 ID。用 `author` 署名，`description` 说明插件能做什么，默认都为空。三项都填字符串。
- **让其他插件判断能否调用这一版接口**，在 `version` 写 PEP 440 版本字符串，如 `"1.2.0"`，不能写数字或 `"latest"`。
- **指定自己运行时必须有哪些插件**，在 `dependencies` 字典里用插件 ID 作键，值写能接受的版本范围。下方的 `city_report` 就只接受 1.x 版的 `city_names`。

起 ID 时，推荐用小写字母开头的 Python 标识符，避开关键字，方便写 `from ... import ...`。MaidBox 允许 1–128 个 ASCII 字母、数字、下划线或连字符，首字符必须是字母或数字。`public`、`shared` 不分大小写都保留。

**资源跟着文件走。** 单文件的资源放在 `maidbox_plugins/resources/greeting/`（取文件名，不取显式 ID），改成包要搬到包内的 `resources/`。

只安装可信的插件和库。它们以 TeleBox 的系统用户权限运行，按 ID 分开存储数据并不能限制它们访问文件。元数据不接受 `permissions`，不能靠它授予或收回权限；跨插件调用也不会替调用者检查命令权限。

## 加载规则

命令出现在扫描结果里，却不能执行？先发 `.maid status` 和 `.maid info greeting` 看原因，再按加载顺序排查：

1. **MaidBox 能找到入口吗？** 把 `.py` 文件或带 `__init__.py` 的包直接放在 `maidbox_plugins/` 下。扫描会跳过以 `_` 或 `.` 开头的入口和符号链接，也会查看包内可作为模块的 Python 文件。命令重名会让冲突声明一起失效，别漏查没导入的旧模块。
2. **入口导入了处理器吗？** 不要等到第一条命令或 `on_load()` 才导入。要让扫描器认出声明，用模块顶层的 `async def`，保留 `@listener(...)`、`@cron(...)`、`@on_load()`、`@on_unload()` 原名或写 `@telebox.listener(...)` 等。命令名、说明、参数提示、优先级、`outgoing`、`edited` 和 cron 表达式直接写字面量，`filters=` 可以写组合表达式。
3. **插件启用成功了吗？** 检查处理器是否通过声明校验、依赖是否满足、初始化是否成功。要在启用时发消息，把发送操作放进 `@on_load()`，不要写在模块顶层。

只改实现可用 `.maid reload greeting`；增删或改名原生命令要发 TeleBox 的 `.reload`。重载、启用、停用插件的 `.maid reload`、`.maid enable`、`.maid disable` 只能由账号本人直接执行，不能 `sudo` 代执行。见[管理命令速查](/guide/troubleshooting#管理命令速查)。

## 声明和按需安装第三方库

- **每次运行都要用的库**，写进 `__requires__`。MaidBox 会在导入插件前检查并安装。这个列表或元组在入口顶层用字面量赋值一次。
- **只在打开某项功能后才需要的库**，在相应条件下先调用同步的 `pip_install()`，再导入库。

两种写法都填 **PyPI 发行包名**，不是插件 ID，也不一定是 Python 导入名。例如下面的插件总要用 `humanize`，但只在进程环境中设置了 `EXAMPLE_WITH_EMOJI=1` 时才检查 `emoji`。另存为 `maidbox_plugins/pkg_versions.py`，发 `.reload`，再发 `.pkgversions` 看列出的是一个包还是两个包。

```python
import os
from importlib.metadata import version

from telebox import Message, ParseMode, listener, pip_install

__requires__ = ["humanize>=4,<5"]

WITH_EMOJI = os.getenv("EXAMPLE_WITH_EMOJI") == "1"
if WITH_EMOJI:
    pip_install("emoji>=2,<3")


@listener("pkgversions")
async def package_versions(msg: Message):
    packages = [f"humanize {version('humanize')}"]
    if WITH_EMOJI:
        packages.append(f"emoji {version('emoji')}")
    await msg.edit("\n".join(packages), parse_mode=ParseMode.DISABLED)
```

要避开不兼容的新版，像 `humanize>=4,<5` 这样限定版本。还可以用环境标记指定在哪些环境安装，用 extras 选装库的附加功能。每项都写成 PyPI requirement 字符串，不接受直接 URL。插件共用 Python 环境；两个插件要求的版本互斥时，需要统一版本范围，调换加载顺序没用。

已经装对版本的普通依赖不必重装。`pip_install(*packages)` 会跳过这些包和环境标记不匹配的包，带 extras 的依赖交给安装器核对。优先用当前解释器的 `pip`，缺少 pip 时才尝试 `uv pip`，不是安装失败就换工具重试。

安装会拖慢加载，失败时插件可能无法导入。不要在每次收到消息时安装，也不要把聊天输入当包名。

## 插件间依赖与事件

让 `.mycity` 和 `.greet` 共用同一个默认地名，只需要在 `city_names.py` 里定义一次 `default_city()`。没有它，`city_report` 就无法展示城市；`greeting` 却还能问候「世界」。把下面两个文件和前面的 `greeting/` 放在同一级。

::: code-group

```python [city_names.py]
__plugin_meta__ = {"id": "city_names", "version": "1.0.0"}


def default_city() -> str:
    return "北京"


__plugin_api__ = {"default_city": default_city}
```

```python [city_report.py]
from telebox import Message, ParseMode, listener, plugins

__plugin_meta__ = {
    "version": "1.0.0",
    "dependencies": {"city_names": ">=1,<2"},
}

from maidbox_plugins.city_names import default_city


@listener("mycity")
async def my_city(msg: Message):
    city = default_city()
    await msg.edit(city, parse_mode=ParseMode.DISABLED)
    await plugins.emit("city_report.shown", city)
```

:::

发 `.reload` 后，`.mycity` 显示「北京」，`greeting` 的日志出现「刚刚展示了 北京」。再发 `.greet`，现在得到「你好，北京！」。只安装这两个单文件也能使用 `.mycity`，没有订阅者时不会有那条日志。

### 直接导入还是可选调用

**没有地名就不启用 `.mycity`。** 在 `dependencies` 写 `"city_names": ">=1,<2"`，让 MaidBox 先加载 `city_names` 并检查它声明的版本。只要求装有这个插件、不限版本时写 `""`，它仍是必需的。

要直接调用 `default_city()`，从 `maidbox_plugins.<ID>` 导入入口实际定义或导出的名字。优先用完整路径；`from city_names import default_city` 这种短写只有在没有同名普通模块时才会转向已声明的依赖。

**没有地名也要让 `.greet` 工作。** 不把 `city_names` 写进 `dependencies`。像 `greet()` 那样，缺少称呼时才查 `plugins.get("city_names")`。插件不可用时返回 `None`；可用时返回一个能访问它的公开接口的对象（句柄），`api.id` 是插件 ID。示例用 `getattr` 和 `callable` 检查当前版本有没有可调用的 `default_city`，没有就用「世界」。同步函数直接调用，异步函数要 `await`。

**只想让 `plugins.get()` 的调用者看到 `default_city`**，就在入口定义好函数后写 `__plugin_api__ = {"default_city": default_city}`。这是公开名到对象的映射，不是名字列表。键须为 Python 标识符，不能以 `_` 开头或叫 `id`。省略映射时，句柄能访问入口的公开名字；写空字典则不额外公开成员。映射里的别名不会在模块里自动创建同名变量，也不限制普通 Python 导入。

如果 `default_city()` 里读了 `storage` 或写了日志，用的是 `city_names` 自己的存储和 `logger`。通过句柄调用和声明依赖后直接导入的 Python 函数都如此。每次需要可选插件时重新查，不要跨重载缓存句柄或函数，旧引用可能抛 `PluginUnavailableError`。直接导入的强依赖和使用它的插件则会一起重载。

### 版本冲突和传递失效

试发 `.maid disable city_names`：`city_names` 变为 `disabled`，`city_report` 变为 `blocked`，`.greet` 仍可用并回退到「世界」。用 `.maid enable city_names` 恢复。若另一个插件强依赖 `city_report`，它也会随之停止和重新加载。

- 要让 `.mycity` 一启用就能取到地名，导入时 `city_names` 排在 `city_report` 前面，启用时也是这个顺序。正常停用或局部重载时，先停 `city_report`，再停 `city_names`。每个插件先停止接收工作、取消并等待正在执行的任务，再运行卸载钩子，最后关闭服务。无关插件不随局部重载重启。
- 把 `city_names` 版本改成 `"2.0.0"` 再发 `.maid reload city_names`，提供方可以启用，但 `city_report` 要求 `>=1,<2`，因此被阻塞。用 `.maid info city_report` 看要求和实际版本。恢复兼容版本，或确认接口兼容后调整使用方的约束，再重载相应插件。一个 ID 不能同时装两版。
- 看到 `failed`，检查这个插件的导入和 `on_load()`；看到 `blocked`，沿着 `dependencies` 找缺失、版本不符或启用失败的插件。若两个插件互相要求对方先启用，它们和依赖它们的插件都会被阻塞。要解除这种循环依赖，得改依赖关系，给文件名前加数字没用。

### 自定义事件

`.mycity` 展示完地名后，只需要通知其他插件，不需要知道谁会记日志。它用 `await plugins.emit("city_report.shown", city)` 发出通知，`greeting` 用 `@plugins.on("city_report.shown")` 订阅。事件名用非空字符串，建议带上插件名，避免与别人的事件重名。

要把地名交给订阅者，发送时传 `city`，接收时就写 `async def log_city(city: str)`。顶层异步函数原样接收发送方的 `*args, **kwargs`，不会额外收到 `Client`、`Message` 或服务。订阅者可以直接用自己插件的 `logger` 等服务。

`emit()` 要在活动事件里调用。它会逐个等待已启用的订阅者，不另开后台任务。订阅者抛错会中断后续派发，调用者也会收到异常。正常返回的值不会传回来；需要拿到地名这样的结果时，直接调用插件 API。

### 非消息 Telegram 更新

想知道哪些消息被删、谁加入了群、投票有多少人参与，用 `@plugins.on("telegram.…")` 订阅相应变化。只看新消息或编辑时，用[监听器与过滤器](/reference/filters)。

下面的插件会在日志里记录一次删了多少条消息，并区分投票总人数和单次投票选了几项。存为 `maidbox_plugins/update_log.py`，发送 `.reload`。处理器只收**一个位置参数** `update`，它是 `telebox.raw.types` 下的更新对象，不是 Pyrogram 高层模型，也不需要写 `(client, update, users, chats)`。

```python
from telebox import logger, plugins, raw


@plugins.on("telegram.deleted_messages")
async def deleted(update):
    if isinstance(update, raw.types.UpdateDeleteChannelMessages):
        logger.info("频道或超级群 %s 删除了 %d 条", update.channel_id, len(update.messages))
    else:
        logger.info("删除了 %d 条，对话未知", len(update.messages))


@plugins.on("telegram.poll")
async def poll_changed(update):
    if isinstance(update, raw.types.UpdateMessagePoll):
        total = update.results.total_voters
        if total is not None:
            logger.info("投票 %s：%d 人参与", update.poll_id, total)
    elif isinstance(update, raw.types.UpdateMessagePollVote):
        logger.info("投票 %s：选中了 %d 项", update.poll_id, len(update.options))
```

按要跟踪的变化选下面六种订阅之一。一个订阅可能收到几种不同的更新，先用 `isinstance()` 区分类型，再读字段。以下类型名省略 `raw.types.`。要记录发生时间，原生 `date` 给的是 Unix 秒；要区分对话，注意 `peer` 是原生对象，裸 `channel_id` 不是高层 `Chat.id`。

**查哪些消息被删了：`telegram.deleted_messages`**

- 取被删的消息 ID，读 `UpdateDeleteMessages.messages` 列表。更新还带有记录更新进度的 `pts`、`pts_count`，但没有对话、正文或删除人，不能据此还原消息。
- 要区分在哪个频道或超级群删除，看 `UpdateDeleteChannelMessages` 额外提供的 `channel_id`。删除定时消息等其他类型不在这个订阅里。

**跟踪成员进出、权限和头衔变化：`telegram.chat_member_updated`**

- 对比变更前后的成员信息，看 `UpdateChatParticipant`（普通群，`chat_id`）或 `UpdateChannelParticipant`（频道或超级群，`channel_id`）的 `prev_participant`、`new_participant`。两者和邀请信息 `invite` 都可能为 `None`。`actor_id` 是操作者，`user_id` 是受影响的成员，另有 `date`、更新序号 `qts`。频道版本还可能用 `via_chatlist` 标记通过聊天列表加入。
- 只收到简短更新时，用 `chat_id` 和 `user_id` 确认哪个群的哪位成员有变化，`version` 是版本号。新增成员 `UpdateChatParticipantAdd` 还给出邀请人 `inviter_id` 和 `date`；移除成员 `UpdateChatParticipantDelete` 没有额外字段。看是否成为管理员，读 `UpdateChatParticipantAdmin.is_admin`；看新头衔，读 `UpdateChatParticipantRank.rank`。这些更新都没有完整的新旧成员对象。

**看还有多少人等着入群：`telegram.chat_join_request`**

- 看 `peer` 对应的群还有多少申请待处理，读 `UpdatePendingJoinRequests.requests_pending`。`recent_requesters` 只列出近期申请人 ID，不保证每位申请人一条更新。
- 要看单个申请人的 `user_id`、简介 `about` 和邀请信息 `invite`，得收到 `UpdateBotChatInviteRequester`。它还带有 `peer`、`date`、`qts` 和可能为空的 `query_id`。这是机器人更新，普通账号不能指望收到。

**看用户在线状态：`telegram.user_status`**

先用 `UpdateUserStatus.user_id` 确认用户，再看 `status` 的类型。在线状态何时到期，读 `UserStatusOnline.expires`；上次在线时间，读 `UserStatusOffline.was_online`。受隐私设置限制，`UserStatusRecently`、`UserStatusLastWeek`、`UserStatusLastMonth` 只给大致范围和可选的 `by_me`，`UserStatusEmpty` 没有时间信息。

**区分投票汇总和单次选择：`telegram.poll`**

- 统计参与人数，按 `UpdateMessagePoll.poll_id` 区分投票，读 `results.total_voters`，缺省不等于零。要定位原消息或查看投票内容，先检查 `peer`、`msg_id`、`top_msg_id`、`poll`，它们都可能为空。
- 看一次投票选了哪些项，读 `UpdateMessagePollVote.options`（字节串列表）和 `positions`（位置列表）。更新还有 `poll_id`、`peer`、`qts`。能收到汇总不代表能收到逐票更新或识别匿名投票人。

**接收其他原生更新：`telegram.raw_update`**

例如，要判断谁正在输入，可以先用 `isinstance(update, raw.types.UpdateUserTyping)` 筛出这类更新，再看 `user_id` 和 `action`，`top_msg_id` 可能为空。这个订阅接收宿主允许并能解码的 `Update`，包括上面五类，也可能收到消息类更新。没有统一的 `chat_id`、`message` 或用户表，按 [Raw API](/reference/raw-api) 的类型提示读取。

做统计时不要把同一变化算两次。同时订阅某一类和 `raw_update` 时，宿主会先通知该类订阅者，再通知 Raw 订阅者。某个 Telegram 更新订阅者报错，仍会尝试后续订阅者。

只有宿主能派发 `telegram.*`，插件不能自行 `emit()`。订阅不会扩大 Telegram 的管理员、机器人或隐私权限，也不会绕过宿主对验证消息等敏感更新的过滤。

## 相关写法

<span id="命令与监听器"></span>

- 决定谁能触发命令、哪些消息和编辑要处理，见[命令与监听器](/reference/filters)的权限、优先级与过滤器组合。

<span id="按插件隔离的服务"></span>

- 读配置和资源、保存数据、发 HTTP 请求、记日志或查翻译，见[按插件隔离的服务](/guide/services)。

<span id="定时任务"></span><span id="动态调度"></span>

- 启停时执行代码、定时运行或让任务在重载后继续，见[生命周期与调度](/guide/scheduling)的钩子、静态定时任务、动态调度与持久任务。
