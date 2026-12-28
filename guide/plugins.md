# 命令、监听器和定时任务

MaidBox 提供三个装饰器：`@command()` 处理命令，`@listen()` 响应收到的消息，`@cron()` 执行定时任务。同一个 `.py` 文件里可以放多个处理函数。

关于双进程重载区别和事件作用域，见[工作原理](./concepts.md)。

## 命令：`@command("name")`

把下面的代码保存为 `TeleBox/maidbox_plugins/ping.py`。发送 `.reload` 注册后，发 `.ping`，消息会原地变成 `pong`：

```python
from telebox import Message, command


@command("ping")
async def ping(msg: Message):
    """检查插件是否在线。"""
    await msg.edit("pong")
```

命令规则：
- 命令名取自装饰器里的字符串，与文件名和函数名无关。
- 只能包含小写字母、数字和下划线（`[a-z0-9_]+`），不能占用保留名 `maid`（和内部保留名 `__maidbox_health`）。
- 函数的文档字符串（docstring）会自动作为命令说明传给 TeleBox。
- 命令前缀、别名和 `sudo` 路由由 TeleBox 统一管理。普通命令允许按 TeleBox 配置由 `sudo` 代执行；此时 `msg` 是代发的消息，**`msg.trigger` 才是原始触发消息**（本人直接执行时 `msg.trigger` 为 `None`）。

## 监听器：`@listen()`

下面的监听器回应私聊里的「在吗」。保存后执行 `.maid reload`，从另一个账号发来「在吗」测试：

```python
from telebox import Message, listen


@listen()
async def answer(msg: Message):
    if msg.is_private and msg.text == "在吗":
        await msg.reply("在的")
```

监听器行为边界：
- **只触发他人发来的新消息**，不会触发自己发出的消息，也不会触发编辑事件。
- 不做命令解析；匹配条件完全由你的 `if` 决定。
- 宿主忙碌（槽位占满或 IPC 写入受限）时，新的监听事件会被直接丢弃，并计入 `.maid status` 的「忙碌时丢弃监听事件」。
- 同一个函数上只能挂一个 `@listen()`，不接收参数。

::: warning 权限提示
监听器会被陌生人发来的消息触发。删除消息、改配置、调外部写接口等敏感操作，请做成 `@command()` 而不是挂在 `@listen()` 上。
:::

## 定时任务：`@cron("表达式")`

把下面的对话 ID 换成你自己的测试对话 ID，保存后执行 `.maid reload`：

```python
from telebox import client, cron


@cron("0 8 * * *")
async def morning_reminder():
    await client.send_message(123456789, "早上好，该看今天的待办了。")
```

定时任务规则：
- 每天 **08:00** 按 TeleBox 进程所在时区触发，表达式语法沿用宿主的 `cronManager`。
- 定时函数**不接收任何参数**（没有 `Message`），直接从 `telebox` 导入 `client` 发消息。
- 不能把 `@cron()` 和 `@command()` 或 `@listen()` 叠在同一个函数上。
- 上一次执行还没结束时，会跳过下一次触发；离线或重载期间错过的触发不会补跑（跳过次数可在 `.maid status` 的「定时任务跳过」里看到）。

## 加载规则

MaidBox 启动时会先做 AST 静态扫描，再正式导入，所以需要遵守这些约定：

| 规则 | 详情 |
| --- | --- |
| 放哪里 | 必须放在 `TeleBox/maidbox_plugins/` **直属目录**下的 `.py` 文件里（不递归扫描子目录，跳过符号链接） |
| 辅助模块 | 以 `_` 开头的文件（如 `_utils.py`）不会被当成插件入口扫描，可由其他插件正常 `import` |
| 写法 | 处理函数写在模块顶层，必须用 `async def`；装饰器用原名（如 `@command` 或 `@telebox.command`），不要用关键字参数，命令名和 cron 表达式必须写成**字符串字面量** |
| 顶层代码 | 只做导入、定义、只读初始化，以及用 `pip_install()` 安装第三方依赖。发送业务消息、联网请求、写共享状态都放进处理函数 |
| 冲突处理 | 重名命令、重名任务（`文件名:函数名`）或重复监听都会被排除并在 `.maid status` 里报错 |
| 生命周期 | 单个事件最长执行 **60 秒**；不要把 `Message` 或实体交给脱离本函数的后台任务 |

::: tip 启动超时
宿主和运行时把启动加载超时设为了 300 秒（单次 `pip_install` 超时 240 秒）。用法见[常用示例 · 自动安装第三方库](./recipes.md#自动安装第三方库)。
:::
