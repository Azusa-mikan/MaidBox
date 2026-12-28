# 编写插件

给 TeleBox 加一个手动触发的能力，用 `@command()`；想响应收到的消息，用 `@listen()`；想按时间运行，用 `@cron()`。同一个文件可以声明多个处理函数。

## 命令：处理一条明确的请求

将示例保存为 `TeleBox/maidbox_plugins/repeat.py`。发 `.reload` 注册后，回复一条带格式的消息并发送 `.repeat`：

```python
from telebox import Message, command


@command("repeat")
async def repeat(msg: Message):
    """复述被回复的消息，保留文本格式。"""
    target = await msg.get_reply_message()
    if target is None or not target.text:
        await msg.edit("请回复一条带文字的消息")
        return
    await msg.edit(target.text, entities=target.entities)
```

命令名取自装饰器里的字符串，与文件名或函数名无关。只用小写字母、数字、下划线，别占用 `maid`。命令前缀、别名和 sudo 路由由 TeleBox 处理。sudo 代执行时，`msg` 是代发的消息，`msg.trigger` 才是原始发起消息；普通命令的 `msg.trigger` 为 `None`。

## 监听器：只回应明确匹配的来信

下面的监听器只回应私聊里的「在吗」。保存后执行 `.maid reload`，从另一个账号发送这句话：

```python
from telebox import Message, listen


@listen()
async def answer(msg: Message):
    if msg.is_private and msg.text == "在吗":
        await msg.reply("在的")
```

监听器只处理收到的新消息，不处理自己发出的消息和编辑事件。它不解析命令。匹配条件由插件决定；删除消息、修改设置等需要权限控制的行为别直接挂在一个会被陌生人触发的监听器上。

## 定时任务：没有消息也能运行

把下面的对话 ID 换成你的测试对话，再保存并执行 `.maid reload`：

```python
from telebox import client, cron


@cron("0 8 * * *")
async def morning_reminder():
    await client.send_message(123456789, "早上好，该看今天的待办了。")
```

这个任务每天 **08:00** 按 TeleBox 进程所在时区运行。表达式沿用宿主的定时任务语法。定时函数不收参数，没有 `Message`，仍然可以用 `client`。同一任务还没执行完就跳过下一次；离线或重载时错过的触发不补跑。

## 文件什么时候会被加载？

- 处理函数写在 `maidbox_plugins/` 直属 `.py` 文件的顶层，用 `async def`。以下划线开头的辅助模块不作为插件入口扫描，可以由插件导入。装饰器用原名，命令名和定时表达式写字符串字面量。
- 文件顶层只做定义、导入和只读初始化。`.maid reload` 可能在旧进程仍工作时导入候选插件；把发送消息、联网、启动后台任务和写共享状态放进处理函数。
- 处理函数可以 `await` 并发操作，但要在本次触发完成；不能把 `Message` 或实体交给一个稍后才运行的后台任务。想在下次操作同一条消息，改为保存 ID，[重新获取代理](/reference/sdk#跨事件操作旧消息)。
