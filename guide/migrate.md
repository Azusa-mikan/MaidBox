# 从 PagerMaid-Pyro 迁移

先搬官方插件库里一个真实命令：[IDNA 插件的 `punyencode`](https://github.com/TeamPGM/PagerMaid_Plugins_Pyro/blob/master/idna/main.py)。核心业务逻辑一行不用改，迁移时只需看两件事：**怎么拿输入**，**怎么写回结果**。

## 真实案例：迁移 `.punyencode`

发送 `.punyencode beispiel.例子`，或回复一条写着 `beispiel.例子` 的消息并发 `.punyencode`，两种方式都会把命令消息改成 `beispiel.xn--fsqu00a`。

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

把 MaidBox 版存为 `TeleBox/maidbox_plugins/idna.py`，发送 TeleBox 的 `.reload` 即可使用。

两点直观差异：
- 上游用 `obtain_message()` 一次取值；MaidBox 版先读 `msg.args`，为空再去 `await msg.get_reply_message()`。
- 上游 `f"`{encoded}`"` 会被解析成行内代码；MaidBox **默认纯文本**，想保留等宽显示要传 `f"<code>{html.escape(encoded)}</code>", parse_mode="html"`。

> 上游同文件里的 `punydecode` 不在本例范围内。

## 常见习惯对照表

| PagerMaid-Pyro 写法 | MaidBox 写法 |
| --- | --- |
| `@listener(command="foo", description="...")` | `@command("foo")`，用函数 docstring 当命令说明 |
| `msg.arguments` / `msg.parameter` | 读 `msg.args`（原始字符串，保留换行）；需要列表自己 `msg.args.split()` |
| `msg.reply_to_message` | 判断有没有回复用 `msg.reply_to_message_id`；要正文再 `await msg.get_reply_message()` |
| `async def cmd(client, msg):` | 处理器只收一个 `msg`；从 `telebox` 导入 `client`（或用 `msg.client`） |
| `@listener(incoming=True, ...)` 加装饰器过滤参数 | 用 `@listen()`，在函数开头用 `if` 筛选会话、文本和发送者 |
| 捕获 `ImportError` 手动跑 `execute("... pip install ...")` | 在文件顶部直接调用 `pip_install("包名")`（见[常用示例](./recipes.md#自动安装第三方库)） |
| `async for m in client.get_chat_history(...)` | 写法相同（**不先 `await`**）；目标传 `msg.chat.id` 或当前事件实体 |

::: warning 行为差异
1. 默认纯文本，不自动解析 Markdown 或 HTML；富文本需传 `parse_mode="html"` 并先 `html.escape()`。
2. `Message` 和实体代理离开本次事件即失效，跨事件操作请只保存 `chat_id` 和 `message_id`（见[工作原理](./concepts.md#事件作用域)）。
3. 只实现了 Pyrogram / PagerMaid-Pyro 的常用子集；过滤参数、子命令和会话状态机需自行实现，客户端接口查 [SDK 参考](/reference/sdk) 与 [Raw API](/reference/raw-api)。
:::

对照参考：[PagerMaid-Pyro 上游 `listener` 实现](https://github.com/TeamPGM/PagerMaid-Pyro/blob/master/pagermaid/listener.py)。
