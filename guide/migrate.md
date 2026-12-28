# 从 PagerMaid-Pyro 搬到 MaidBox

先搬插件库里一个真实的命令：[IDNA 插件的 `punyencode`](https://github.com/TeamPGM/PagerMaid_Plugins_Pyro/blob/master/idna/main.py)。域名转换的代码不用改，迁移时只看两件事：从哪里拿到域名，怎么把结果写回消息。

## 迁移 `.punyencode`

发 `.punyencode beispiel.例子`，或者回复一条写着 `beispiel.例子` 的消息并发 `.punyencode`。两种写法都会把命令消息改成 `beispiel.xn--fsqu00a`。

::: code-group

```python [PagerMaid-Pyro（上游节选）]
from pagermaid.enums import Message
from pagermaid.listener import listener


@listener(
    command="punyencode", description="编码至 Punycode", parameters="[待编码内容] (支持回复消息)"
)
async def punyencode(message: Message):
    if not (text := message.obtain_message()):
        return await message.edit("请输入参数")
    try:
        encoded = text.encode("idna").decode()
    except Exception:
        return await message.edit("呜呜呜 ~ 转换失败了，可能含有非法字符。")
    await message.edit(f"`{encoded}`")
```

```python [MaidBox]
from telebox import Message, command


@command("punyencode")
async def punyencode(msg: Message):
    """把国际化域名转换成 ASCII。"""
    domain = msg.args
    if not domain:
        replied_to = await msg.get_reply_message()
        if replied_to is not None:
            domain = replied_to.text

    if not domain:
        await msg.edit("请输入域名或回复一条含域名的消息")
        return

    try:
        encoded = domain.encode("idna").decode()
    except UnicodeError:
        await msg.edit("无法转换这个域名")
        return
    await msg.edit(encoded)
```

:::

把 MaidBox 版存为 `TeleBox/maidbox_plugins/idna.py`，发送 TeleBox 的 `.reload` 注册命令后就可以试。

上游用 `obtain_message()` 取输入；MaidBox 版先读 `msg.args`，没有参数才取被回复的消息。最后的 `msg.edit()` 改的是你发的命令消息，结果用纯文本显示。上游同一个文件里的 `punydecode` 不在本例范围内。

## 搬下一个插件时，先看这几处

| 旧插件里的习惯 | MaidBox 写法 |
| --- | --- |
| 用 `@listener(command="...")` 注册命令 | 用 `@command("...")`；函数的文档字符串可以当命令说明 |
| 从 `msg.arguments` 或 `msg.parameter` 取参数 | 读 `msg.args`；需要分词时自己调用 `split()`，多行正文可以直接用原字符串 |
| 直接读 `msg.reply_to_message` | 只判断有没有回复时读 `reply_to_message_id`；要取正文，再 `await msg.get_reply_message()` |
| 在处理器参数里接收客户端 | 命令和监听函数接收一个 `Message`；从 `telebox` 导入 `client`，也可用 `msg.client` |
| 用监听装饰器的过滤参数圈定消息 | 用 `@listen()`，在函数开头检查会话、正文和发起人；需要权限控制的动作写成 TeleBox 命令 |
| 从历史迭代器逐条读取消息 | 保留 `async for`；目标传 `msg.chat.id` 或当前事件的实体代理 |

MaidBox 借鉴了 Pyrogram 的写法，但不提供完整的 Pyrogram 或 PagerMaid-Pyro API。旧装饰器的权限、过滤器、子命令和会话管理不会随文件搬过来。先把处理函数里的业务逻辑接到 [MaidBox SDK](/reference/sdk)；缺少的客户端方法再看 [Raw API](/reference/raw-api)。

尤其留意两处行为差异：**文本默认不解析 Markdown 或 HTML**；**消息代理不能跨事件保存来继续操作**。需要晚些时候编辑旧消息时，只保存对话 ID 和消息 ID，下次显式查询。

PagerMaid-Pyro 对照参考：[上游 `listener` 实现](https://github.com/TeamPGM/PagerMaid-Pyro/blob/master/pagermaid/listener.py)。
