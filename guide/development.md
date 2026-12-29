# MaidBox 0.4 插件开发手册

## 先让命令显示被回复的消息 ID

[安装 MaidBox](/guide/quick-start#安装-maidbox) 后，在 TeleBox 根目录新建 `maidbox_plugins/bookmark.py`，写入：

```python
from telebox import Message, listener


@listener("mbbookmark")
async def bookmark(msg: Message):
    if msg.reply_to_message_id is None:
        await msg.edit("请回复本聊天的一条消息再保存书签。")
        return
    await msg.edit(f"你回复了消息 #{msg.reply_to_message_id}。")
```

1. 用运行 TeleBox 的账号发 `.reload` 注册命令，再发 `.maid info bookmark`。应看到入口 `bookmark.py` 和「已启用」。`bookmark` 是默认插件 ID，`mbbookmark` 才是命令名。
2. 在测试聊天里直接发 `.mbbookmark`，命令本身会变成「请回复本聊天的一条消息再保存书签。」
3. 发一条「周五交稿」，用 Telegram 的**回复**功能选中它，再发 `.mbbookmark`。这次会看到「你回复了消息 #…。」原消息没变。

如果你的前缀是 `,`，就发 `,reload`、`,maid info bookmark` 和 `,mbbookmark`。装饰器里始终不写前缀。没有回执时，先查[命令没有反应](/guide/troubleshooting)。

发 `.mbbookmark` 时，TeleBox 怎么知道要调用哪个函数？看函数上面的 `@listener("mbbookmark")`。参数写成 `msg: Message`，MaidBox 就把你刚发的**命令消息**传给 `msg`，不是把「周五交稿」传进来。

只想知道你回复了哪条消息，读 `msg.reply_to_message_id` 就够了，不必再请求 Telegram。没有回复任何消息时，这个值是 `None`。要把结果显示在命令原来的位置，用 `await msg.edit(...)`。现在能看到编号了，但还没保存书签，也不知道原消息是否仍然可读。

## 保存书签，再用另一条命令查看

回复消息发 `.mbbookmark` 就能记住它，以后在同一聊天发 `.mbbookshow` 就能看预览。每个聊天只留一条书签，保存新书签不会修改或删除原消息。用下面的完整版本**替换** `bookmark.py`，不要追加第二个同名命令。

```python
from telebox import Client, Message, ParseMode, Storage, listener


@listener("mbbookmark", description="把被回复的消息记为本聊天的书签")
async def bookmark(msg: Message, store: Storage):
    chat = msg.chat
    if chat is None:
        await msg.edit("无法识别当前聊天。")
        return
    if msg.reply_to_message_id is None:
        await msg.edit("请回复本聊天的一条消息再保存书签。")
        return

    target = await msg.get_reply_message()
    if target is None or target.empty:
        await msg.edit("回复的消息已不可用，未更改书签。")
        return
    if target.chat is None or target.chat.id != chat.id:
        await msg.edit("只能保存本聊天的消息。")
        return

    store[f"bookmark:{chat.id}"] = target.id
    await msg.edit(f"已记住消息 #{target.id}。")


@listener("mbbookshow", description="查看本聊天的消息书签")
async def show_bookmark(client: Client, msg: Message, store: Storage):
    chat = msg.chat
    if chat is None:
        await msg.edit("无法识别当前聊天。")
        return

    message_id = store.get(f"bookmark:{chat.id}")
    if not isinstance(message_id, int):
        await msg.edit("本聊天还没有书签。")
        return

    target = await client.get_messages(chat.id, message_id, replies=0)
    if target.empty:
        await msg.edit("原消息已删除或不可用。")
        return

    if target.text:
        label, body = "正文", target.text
    elif target.caption:
        label, body = "媒体说明", target.caption
    else:
        note = "媒体没有文字说明。" if target.media else "消息没有文字。"
        await msg.edit(f"书签 #{message_id}：{note}")
        return

    preview = body[:200] + ("…" if len(body) > 200 else "")
    await msg.edit(
        f"书签 #{message_id} · {label}\n{preview}",
        parse_mode=ParseMode.DISABLED,
        disable_web_page_preview=True,
    )
```

这次多了 `mbbookshow`，再发一次 `.reload`。按下面的顺序试一遍：

1. 在没有书签的聊天发 `.mbbookshow`，看到「本聊天还没有书签。」
2. 回复「周五交稿」发送 `.mbbookmark`，看到「已记住消息 #…。」再发 `.mbbookshow`，编号下方会显示「周五交稿」。预览对当前聊天的成员可见。
3. 换一张带说明的图片做书签，再查会显示「媒体说明」和说明文字；没有说明的图片只显示提示。换到另一个聊天，不会读到这里的书签。
4. 编辑原消息，再查能看到新内容。删掉原消息后再查，若查询返回空消息，会显示「原消息已删除或不可用。」

### 为什么要查两次消息？

**保存时，先确认你选的消息还能打开。** 命令里可能只有回复编号，`msg.reply_to_message` 里没有原消息。用 `await msg.get_reply_message()` 取原消息，拿不到、消息为空或不属于本聊天就退出。最后才执行 `store[...] = target.id`，这样查不到原消息时就不会覆盖旧书签。

**想让重载后的插件还记得书签，只存编号。** 给函数加上 `store: Storage`，就能读写这个插件自己的持久数据。键里带上 `chat.id`，不同聊天就不会互相覆盖。不要把整个 `Message` 留到下一条命令里用：它只能在这次处理消息时调用 Telegram 方法。

**查看时，重新取原消息才能看到最新内容。** 给函数加上 `client: Client`，或直接用 `msg.client`。MaidBox 按类型提供这些参数，顺序不限。`await client.get_messages(chat.id, message_id, replies=0)` 按聊天和消息编号取一条消息。只看它本身，不需要查它又回复了谁，所以传 `replies=0`。

查询成功但找不到可用消息时，`target.empty` 为真。没权限或网络出错则会抛异常，不代表消息已删除，别因此清掉书签。想改成从最近十条消息里找有文字的一条，用 `async for` 遍历 `client.get_chat_history(chat.id, limit=10)`，不要先 `await`。更多返回形式见 [SDK 方法签名](/reference/sdk#方法签名)。

**预览只显示前 200 个字符。** 有正文就读 `text`，图片等媒体的说明读 `caption`。为免原文里的标签改变显示效果，传 `parse_mode=ParseMode.DISABLED`；为免链接下方多出网页卡片，传 `disable_web_page_preview=True`。

要在代码里接着读编辑后的内容，用 `edit()` 返回的新消息，原来的 `msg.text` 仍是命令。想保留命令、另发结果则用 `reply()`，见[文本格式与严格编辑](/guide/recipes#文本格式与严格编辑)。

## 加一个参数，只看编号

有时不想把正文再发到群里。让 `.mbbookshow id` 只显示存下来的编号：在 `show_bookmark()` 判断完 `message_id` 有效之后、查询 `target` 之前插入这段，和 `target = ...` 同级缩进：

```python
if msg.args == ["id"]:
    await msg.edit(f"书签 #{message_id}")
    return
if msg.args:
    await msg.edit("只支持参数 id，或不带参数查看预览。")
    return
```

只改了函数体，发 `.maid reload bookmark` 即可。试试 `.mbbookshow id` 和 `.mbbookshow other`，分别显示编号和用法。编号分支不请求原消息，即使原消息已删也能显示记录。不带参数的 `.mbbookshow` 仍会查询原消息。

判断用户有没有写 `id`，看 `msg.args`。发 `.mbbookshow id` 得到 `["id"]`，只发 `.mbbookshow` 得到 `[]`。它去掉命令名，按空白切分，不解析引号。想保留参数中的空格或换行，读 `msg.raw_args`。

想让命令帮助也列出可选参数，把查看函数的装饰器换成 `@listener(command="mbbookshow", description="查看本聊天的消息书签", parameters="[id]")`，再发 `.reload`。`description` 说明命令做什么，`parameters` 提示怎么填参数，实际输入仍要由函数检查。

## 换命令名，排查注册问题

比如把查看命令改成 `.mbshow`，只改装饰器里的 `"mbbookshow"` 为 `"mbshow"`，不用改函数名或文件名。执行 TeleBox 的 `.reload`，再发 `.mbshow`。插件 ID 没变，原书签仍在。

- **让 TeleBox 认出新名字、移除旧名字**：新增、删除或改名后发 `.reload`。命令名只能含小写英文字母、数字、下划线，避开 `maid`、`__maidbox_health` 和已有命令。
- **只让改过的代码生效**：发 `.maid reload bookmark` 重载书签插件和依赖它的插件。要让所有 Python 插件在新进程里重新加载，发 `.maid reload`。这两条都不会给 TeleBox 增加命令入口。

想让编辑器提示方法和参数，选择 `.maid status` 显示的解释器。在另一台机器上写插件时，给本地开发环境安装同版的 `maidbox`（本版为 `maidbox==0.4.0`），代码里仍然导入 `telebox`。见[编辑器类型补全](/guide/quick-start#编辑器类型补全)。

想在加载前看 MaidBox 能从源码里找出哪些命令，在 TeleBox 根目录运行下面的静态扫描。若使用自定义环境，把解释器换成 `.maid status` 显示的路径。

```sh
maidbox/.venv/bin/python -m telebox --scan maidbox_plugins
```

在输出的 `commands` 里找 `mbbookmark` 和查看命令，在 `failures` 里找语法错误或重名冲突。找不到命令时，把 `async def` 放在模块顶层，装饰器直接写 `@listener` 或 `@telebox.listener`，不要给它起别名。命令名和说明直接写字符串，不用变量。扫描不执行代码、不安装依赖，也不注册命令。

扫描有命令却调不起来？发 `.maid status` 区分「等待注册」「已停用」「命令冲突」，再用 `.maid info bookmark` 查插件。需要暂停或恢复时看[管理命令速查](/guide/troubleshooting#管理命令速查)。

要确认是否进入了查看函数，在文件顶部加 `from telebox import logger`，在 `show_bookmark()` 开头加 `logger.info("开始查找书签")`。发 `.maid reload bookmark` 后调用查看命令，在 TeleBox 进程日志中找这句话。能看到日志但没有预览，就沿着 `store.get()`、查询和编辑依次排查；不必把消息正文写进日志。

## 接下来改哪里？

- 想在收到消息时自动收藏？不带命令名的监听器不走 TeleBox 命令权限，先限定谁能触发。见[监听器与过滤器](/reference/filters)。只想在命令里等某个人回复，见[等待回复与多轮会话](/guide/recipes#等待回复与多轮会话)。
- 想保存文件、配置预览长度、发 HTTP 请求或记日志？看[插件服务与配置](/guide/services)。想定期检查书签，用[生命周期与调度](/guide/scheduling)。
- 想拆成包、加依赖或与其他插件共享功能？看[包与插件协作](/guide/plugins)。已有 Pyrogram、PagerMaid-Pyro 或 MaidBox 0.3 代码，可按[迁移指南](/guide/migrate)改写，再查 [Pyrogram 兼容性](/reference/coverage)、[类型与绑定方法](/reference/types)或 [Raw API](/reference/raw-api)。
