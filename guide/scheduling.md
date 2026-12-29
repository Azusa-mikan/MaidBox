# 生命周期与调度

- 每次启用时初始化、停用时清理：用 `@on_load()` 和 `@on_unload()`。
- 时间写在代码里，例如每天 08:00 汇总：用 `@cron("0 8 * * *")`。
- 由命令决定何时执行，还要能查询、改期或取消：用 `scheduler`。只想在 10 秒后删除当前消息，直接在消息回调中写 `await msg.delay_delete(10)` 即可，这是临时任务。

## 启用和停用

想在第一条命令到来前准备好数据，把初始化代码放在 `@on_load()` 下。停用时要关闭自己打开的文件或连接，把清理代码放在 `@on_unload()` 下。重载插件时，旧插件先清理，新插件再初始化。

`on_load()`、`on_unload()` 都不接收参数，返回装饰器。使用原名并带括号，把它们装饰的函数写成模块顶层的 `async def`。函数可以不写参数，也可以按类型注入 `Client` 和[插件服务](/guide/services)。启用和停用不由消息触发，不能要求传入 `Message`。

下面是独立的 `maidbox_plugins/startup.py`。执行 `.reload` 后查看日志，再用 `.maid reload startup` 观察旧插件停用和新插件启用。计数保存在本插件内，重载不会清零。

```python
from logging import Logger

from telebox import Storage, on_load, on_unload


@on_load()
async def start(store: Storage, log: Logger):
    previous = store.get("starts")
    starts = previous + 1 if isinstance(previous, int) else 1
    store["starts"] = starts
    log.info("插件第 %d 次启用", starts)


@on_unload()
async def stop(log: Logger):
    log.info("插件正在停用")
```

1. **导入模块**时只声明处理器和定义函数，不要在顶层写存储、启动定时器或发送消息。
2. **启用**时，框架先准备数据目录，恢复上次保存的任务，再调用 `on_load`。想避免重载时重复添加任务，在这里先用 `scheduler.get(id)` 查一下。等初始化结束，插件才能处理命令、消息和定时任务，所以不要在这里写永不结束的循环。初始化抛异常会导致启用失败，清理代码也要能处理只初始化了一半的情况。
3. **正常停用或重载**时，旧插件先停止接收新任务。框架取消正在执行的业务和后台任务，等它们退出，停止动态计时器，再调用 `on_unload`，最后关闭托管服务。异常退出时 `on_unload` 不一定执行，重要数据要在发生变化时保存。

## 固定时间：用 `@cron` 发提醒

让一个函数在指定的星期、日期或时刻自动执行，用 `@cron(...)`。`cron(expression: str)` 返回装饰器，`expression` 写明什么时候触发。把非空字符串直接写在括号里，不用变量或 `expression=`。不要在同一函数上叠加其他处理器声明。和启用、停用时一样，可以注入 `Client` 和服务，没有 `Message`。

保存为 `maidbox_plugins/weekly.py` 并执行 `.reload`。每周一至周五 17:30，收藏夹会收到一条提醒：

```python
from telebox import Client, cron


@cron("30 17 * * 1-5")
async def wrap_up(client: Client):
    await client.send_message("me", "记下今天的进展和明天要做的事")
```

**每次触发都是新事件。** 要更新旧消息，只保存对话 ID 和消息 ID，触发时用 `client.get_messages(chat_id, message_id, replies=0)` 重新查询，不要把之前的 `Message` 留在全局变量或闭包里。完整时钟插件见[跨事件操作旧消息](/guide/recipes#跨事件操作旧消息)。

### 表达式和时区

只需指定到分钟时写五段。要精确到哪一秒触发，写六段，**秒在最前面**。`*` 表示这一项不限；上例末尾的 `1-5` 把星期限定在周一至周五。

| 什么时候触发 | 表达式 | 字段顺序 |
| --- | --- | --- |
| 每天 08:00 | `0 8 * * *` | 分 时 日 月 星期 |
| 每分钟的第 15 秒 | `15 * * * * *` | 秒 分 时 日 月 星期 |

如果提醒比预期早或晚几个小时，先检查时区。静态 `@cron` 按运行 TeleBox 的宿主时区调度；动态 `scheduler` 的 `cron=` 按 Python 进程的本地时区计算，使用 `TZ` 或系统本地时区。二者都没有单独的 `timezone=` 参数。要指定带时区的单次时间，用下文的 `run_at`。

想改期或取消固定提醒，修改表达式或删除声明后重载插件，例如 `.maid reload weekly`。`scheduler.list()` 不会列出这些写在代码里的静态任务。

如果少收到一次提醒，先看上一次是否还没执行完。同一任务不会同时跑两次，上一轮还在执行就跳过这一轮；宿主忙碌或插件不可用时错过的触发也不补跑。若表达式没有注册成功，查看 `.maid status` 和日志，详见[管理与排障](/guide/troubleshooting)。

## 动态调度：新增、查询、改期和取消

下面的 `maidbox_plugins/tea.py` 给自己的收藏夹发送一条喝水提醒。任务 ID 是 `tea`，整个插件共用一条提醒。保存后执行 `.reload`，依次试试：

1. `.tea add`：创建 60 秒后的持久提醒。重复执行不会推迟它。
2. `.tea show`：查看下次执行时间。也可以先 `.maid reload tea`，再查是否仍在。
3. `.tea later`：从现在起重新等 5 分钟，不是在原时间上加 5 分钟。
4. `.tea cancel`：取消提醒。再查会显示没有待执行的提醒。想看到提醒就再新增一次，等它到期。

```python
from telebox import Job, Message, ParseMode, client, listener, scheduler


async def remind():
    await client.send_message("me", "该喝水了")


def describe(job: Job) -> str:
    if job.next_run is None:
        return "任务仍在，但没有下次执行时间，请检查日志"
    return f"下次提醒：{job.next_run.astimezone():%Y-%m-%d %H:%M:%S %z}"


@listener("tea", parameters="[add 或 show 或 later 或 cancel]")
async def tea(msg: Message):
    action = msg.raw_args.strip() or "show"
    job = scheduler.get("tea")
    if action == "add":
        if job is None:
            job = await scheduler.add("tea", remind, delay=60, persistent=True)
        text = describe(job)
    elif action == "show":
        text = describe(job) if job else "没有待执行的提醒"
    elif action == "later":
        if job is None:
            text = "请先添加提醒"
        else:
            job = await scheduler.update("tea", callback=remind, delay=300)
            text = describe(job)
    elif action == "cancel":
        removed = await scheduler.remove("tea")
        text = "已取消" if removed else "没有待执行的提醒"
    else:
        text = "可用操作：add、show、later、cancel"
    await msg.edit(text, parse_mode=ParseMode.DISABLED)
```

`remind` 和处理命令的 `tea` 是两个函数。传给 `add` 的是函数 `remind`，不是 `remind()`。到期时框架调用 `await remind()`，**不注入任何参数**，所以这里直接导入 `client`。

## `scheduler` 方法速查

在回调中管理本插件创建的任务，从 `telebox` 导入 `scheduler` 和 `Job`。用 `id` 区分任务，其他插件即使用相同的 ID 也互不影响。回调所在的事件结束后，连查询也会报 `EVENT_CLOSED`。

- **新增任务**：`await scheduler.add(id, callback, ...)` 指定到时要调用的函数 `callback`，返回新任务的 `Job`。ID 必须是可打印、非空且不全是空白的字符串，最长 256 个字符。重复添加同一 ID 会抛 `ValueError`，不会替换原任务。
- **查一条**：`scheduler.get(id)` 返回 `Job`，不存在返回 `None`。
- **列出全部动态任务**：`scheduler.list()` 返回由 `Job` 组成的元组，没有任务时返回 `()`。这两个查询都不加 `await`。
- **改期、换回调或改变是否持久保存**：`await scheduler.update(id, ...)` 返回更新后的 `Job`，ID 不存在抛 `KeyError`，不会自动新增。
- **取消任务**：`await scheduler.remove(id)` 删除成功返回 `True`，不存在返回 `False`。已删除的持久任务在重载后也不会恢复。

以下是各方法的调用签名。`Callback` 表示 `Callable[[], Awaitable[object]]`，即不传参数就能调用的异步函数。

```python
async def add(
    id: str, callback: Callback, *, cron: str | None = None,
    interval: float | None = None, delay: float | None = None,
    run_at: datetime | None = None, persistent: bool = False,
) -> Job: ...


def get(id: str) -> Job | None: ...


def list() -> tuple[Job, ...]: ...


async def update(
    id: str, *, callback: Callback | None = None, cron: str | None = None,
    interval: float | None = None, delay: float | None = None,
    run_at: datetime | None = None, persistent: bool | None = None,
) -> Job: ...


async def remove(id: str) -> bool: ...
```

### 时间参数四选一

先选执行一次还是反复执行，再决定是等一段时间还是等到指定时刻。

| 什么时候执行 | 参数示例 | 取值和限制 |
| --- | --- | --- |
| 从现在起等 10 秒，只执行一次 | `delay=10` | 允许 `0`，不能为负数。 |
| 到指定时刻执行一次 | `run_at=when` | 必须是带时区的 `datetime`，不能直接传 `datetime.now()`。 |
| 每隔 60 秒执行，第一次也等 60 秒 | `interval=60` | 最小值为 `0.001` 秒。 |
| 每天本地时间 08:00 执行 | `cron="0 8 * * *"` | 支持上面的五段和六段表达式。 |

新增时必须指定一项，少传或同时传多项都抛 `ValueError`。时间参数和 `persistent` 都要写参数名。`delay` 和 `interval` 只接受有限的 `int` 或 `float` 秒数，不接受布尔值、字符串或 `timedelta`。

如果插件重载后仍要按原计划提醒，新增时传 `persistent=True`；只在本次运行期间有效就省略，默认是 `False`。持久任务对回调的要求见下文。

要把已有的 `tea` 改到明天 UTC 08:00，可把 `.tea later` 分支里的更新语句换成以下片段：

```python
from datetime import UTC, datetime, timedelta

tomorrow = datetime.now(UTC) + timedelta(days=1)
when = tomorrow.replace(hour=8, minute=0, second=0, microsecond=0)
job = await scheduler.update("tea", run_at=when)
```

### 更新会保留什么

**不传时间就保留原计划；传一项时间就替换整个计划。** `update` 的可选参数默认都是 `None`，表示不改这一项。要取消任务得用 `remove`，不能靠传 `None`。

- **从一次改为每小时提醒**：`await scheduler.update("tea", interval=3600)`。从更新时起算，一小时后第一次提醒，旧的单次时间不再生效。
- **改回只提醒一次**：`await scheduler.update("tea", delay=30)`。每次传 `delay=30` 都从更新时重新等 30 秒。
- **让提醒只在本次运行期间有效**：`await scheduler.update("tea", persistent=False)`。原回调和已有的下次执行时间不变。改为 `True` 时会检查回调是否符合持久化要求。省略或传 `None` 则保留原设置。
- **只换到时执行的函数**：`await scheduler.update("tea", callback=remind)`。已有下次执行时间时不会重新计时。省略 `callback` 或传 `None` 沿用旧回调；如果恢复时找不到旧回调，必须传入新回调，否则抛 `ValueError`。

如果任务还在但 `next_run` 已是 `None`，更新时会在取得可用回调后按原计划重新计算时间，除非同时给了新计划。单次任务沿用原来的绝对时刻，可能已经到期；想重新等一段时间就显式传 `delay`。

### `Job` 是只读快照

想看改期后的时间，读 `update` 返回的新 `Job`，或重新调用 `get`、`list`。旧的 `Job` 只记录拿到它那一刻的计划，不会随改期或下一轮触发而改变。

| 想知道什么 | 字段 | 怎么看 |
| --- | --- | --- |
| 要改或删的是哪条任务 | `id: str` | 把这个 ID 传给 `get`、`update` 或 `remove`。 |
| 下一次什么时候触发 | `next_run: datetime \| None` | UTC 时间。`None` 表示记录还在，但当前没有安排下一次触发。 |
| 是否保存到下次启动 | `persistent: bool` | `True` 表示保存，`False` 表示临时任务。 |
| 按什么日程重复 | `cron: str \| None` | cron 表达式，其他计划为 `None`。 |
| 每隔多久重复 | `interval: float \| None` | 间隔秒数，其他计划为 `None`。 |
| 单次任务定在哪一刻 | `run_at: datetime \| None` | UTC 时间，周期任务为 `None`。`delay` 会换算到这个字段，没有单独的 `job.delay`。 |

显示给用户前可像 `describe` 那样用 `.astimezone()` 转为本地时间。`next_run` 不是上一次执行结果；要追踪回调是否成功，在回调里记录日志或保存结果。

## 取消、重入与重载

**取消能阻止哪一次提醒？** 改期或删除只会阻止旧计划中还没开始的那几次，不会中断已经在执行的回调。单次任务在调用回调前就从任务表移除，此时再 `remove` 会返回 `False`。

**上一轮没跑完怎么办？** 同一插件同一 ID 的回调还在执行时，下一轮会跳过。两轮不会同时执行，也不会排队等着补跑。

**只在插件本次运行时执行**，用默认的临时任务 `persistent=False`。停用或重载后不会恢复。回调必须是能无参调用的 `async def`，可以是局部函数。不要用 `asyncio.create_task()` 加长时间 `sleep` 来保留旧消息，原事件结束后不能再通过它操作 Telegram。

**重载后还要继续执行**，用持久任务 `persistent=True`。为了让插件能重新找到回调，除了能无参调用，函数还必须写在本插件入口或已导入子模块的顶层。不能用闭包、实例方法或其他插件的函数。重载前后保持插件 ID、模块和函数名稳定；包入口要导入定义回调的子模块。

**能查到任务却没有下次时间**，先看日志。恢复时如果找不到回调或它新增了必填参数，日志会给出警告，任务的 `next_run` 为 `None`。用 `update(id, callback=新函数)` 修复，或用 `remove` 删除。

### 错过触发后会怎样

- **单次提醒在停用期间到期**：持久任务记住的是具体时刻。插件恢复并能接收后台任务后就会尝试执行，不会从头再等一次 `delay`。
- **周期提醒在停用期间错过几轮**：恢复持久任务时不会补发。`cron` 从恢复时刻找下一个匹配时间，`interval` 从恢复时刻重新等一个间隔。
- **到点时宿主忙不过来**（`IPC_BUSY`）：周期任务跳过当轮，临时单次任务会被移除。持久单次任务依次等 1、2、4 秒再试；仍被拒绝就保留记录并把 `next_run` 设为 `None`，可改期或等下次恢复。

**宿主接收了任务，不等于提醒已发送成功。** 持久单次任务一旦被宿主接收，就不再作为待执行任务保留到下次启动。即使随后回调报错，也不能依靠重载重发。
