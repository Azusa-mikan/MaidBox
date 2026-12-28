# 常用示例

以下示例都可以直接放进 `TeleBox/maidbox_plugins/` 使用。

## 自动安装第三方库

插件顶部可以直接调用同步函数 `pip_install(*packages)`。包已经装过（且没写版本约束）时会直接跳过，不会拖慢每次重载：

```python
from telebox import Message, command, pip_install

pip_install("httpx>=0.27")
import httpx


@command("ipinfo")
async def ipinfo(msg: Message):
    """查询指定 IP 或本机出口 IP 的信息。"""
    url = f"https://ipinfo.io/{msg.args[0]}/json" if msg.args else "https://ipinfo.io/json"
    await msg.edit("查询中……")
    async with httpx.AsyncClient(timeout=10) as http:
        resp = await http.get(url)
        resp.raise_for_status()
        data = resp.json()
    await msg.edit(f"IP: {data.get('ip')}\n地区: {data.get('city')}, {data.get('country')}")
```

::: tip 重载耗时提示
第一次加载时会真实调用 `pip install`（无 `pip` 但有 `uv` 时回退 `uv pip install`），可能耗时几十秒。装完以后，下次 `.maid reload` 会直接命中缓存。
:::

## 发送带格式的 HTML 消息（防注入）

MaidBox **默认按纯文本发送**，不解析 Markdown 或 HTML。要发粗体、链接或代码块，必须显式传 `parse_mode="html"`，并**对所有动态内容做 `html.escape()`**：

```python
import html
from telebox import Message, command


@command("whoami")
async def whoami(msg: Message):
    """查看被回复用户的基本信息。"""
    target = await msg.get_reply_message() or msg
    sender = await target.get_sender()
    if sender is None:
        await msg.edit("无法获取发送者信息")
        return

    name = html.escape(sender.display_name or "未知")
    username = f"@{html.escape(sender.username)}" if sender.username else "无"
    await msg.edit(
        f"<b>名称：</b>{name}\n"
        f"<b>用户名：</b><code>{username}</code>\n"
        f"<b>ID：</b><code>{sender.id}</code>",
        parse_mode="html",
    )
```

::: warning 注意
`parse_mode` 和 `entities` **不能同时传入**，否则会报参数错误。想原样复制某条消息的格式，直接传 `text` 和 `entities=target.entities`。
:::

## 下载媒体、处理后回发

`await msg.download()` 返回的文件只在**本次事件内**有效，事件结束就会自动清理；如果要保存或继续处理，在函数返回前处理完毕或复制到自己的目录：

```python
from pathlib import Path
from telebox import Message, client, command


@command("save")
async def save_media(msg: Message):
    """把回复的媒体保存到本地 ~/saved_media/。"""
    target = await msg.get_reply_message()
    if target is None or target.media is None:
        await msg.edit("请回复一条带图片或文件的消息")
        return

    tmp_path = await target.download()
    if tmp_path is None:
        await msg.edit("下载失败")
        return

    dest_dir = Path.home() / "saved_media"
    dest_dir.mkdir(parents=True, exist_ok=True)
    name = target.media.file_name or f"{target.chat.id}_{target.id}"
    dest = dest_dir / name
    dest.write_bytes(Path(tmp_path).read_bytes())

    await msg.edit(f"已保存到 {dest}")
```

上传本地文件时使用 `client.send_photo()` 或 `client.send_file()`：

```python
await client.send_file(msg.chat.id, dest, caption="备份文件", parse_mode=None)
```

::: info 说明
`send_photo()` 和 `send_file()` 只接收本地可读路径（`str` 或 `Path`），不接收 URL；上传后 MaidBox **不会删除**你的源文件。
:::

## 跨事件操作旧消息（`command` + `cron`）

不能把 `Message` 对象存进全局变量留给定时任务去 `edit()`。正确做法是**只保存 `chat_id` 和 `message_id`**（要跨重载保留就写到 JSON 文件），下次触发时再用 `client.get_messages()` 重新拿代理：

```python
import json
from datetime import datetime
from pathlib import Path
from telebox import Message, TelegramError, client, command, cron

STATE = Path("maidbox/clock_target.json")


@command("setclock")
async def set_clock(msg: Message):
    """在当前对话发一条消息，交给定时任务每分钟更新。"""
    sent = await msg.reply("初始化时钟……")
    STATE.write_text(json.dumps({"chat_id": sent.chat.id, "message_id": sent.id}))
    await msg.edit("已绑定时钟消息")


@cron("* * * * *")
async def tick_clock():
    if not STATE.exists():
        return
    data = json.loads(STATE.read_text())
    try:
        target = await client.get_messages(data["chat_id"], data["message_id"])
        if target is None:
            STATE.unlink(missing_ok=True)  # 消息已被删除，清理记录
            return
        await target.edit(f"当前时间：{datetime.now():%Y-%m-%d %H:%M}")
    except TelegramError as error:
        if error.code != "CALL_TIMEOUT":
            raise
```

## 解析多参数 & 捕获错误

发送 `.ban 123456 7 广告刷屏` 时，可以直接用 `user_id, days, reason = msg.args` 解包。若原因可能包含空格，用 `msg.raw_args.split(maxsplit=2)` 只切前两处。

下面的 `.react` 只接受一个参数，并捕获 Telegram 写操作的错误：

```python
from telebox import Message, TelegramError, command


@command("react")
async def react(msg: Message):
    """给回复的消息加上指定的 emoji 回应。"""
    target = await msg.get_reply_message()
    if target is None or len(msg.args) != 1:
        await msg.edit("用法：回复一条消息并发送 .react 👍")
        return

    try:
        await target.react(msg.args[0])
    except TelegramError as error:
        if error.code == "CALL_TIMEOUT":
            await msg.edit("请求超时，回应可能已生效，请勿盲目重试")
        else:
            await msg.edit(f"操作失败 [{error.code}]：{error.message}")
        return

    await msg.delete()
```

::: details 为什么命令里不建议盲目重试 `CALL_TIMEOUT`？
`CALL_TIMEOUT` 仅代表等不到宿主在 30 秒内返回结果，但发送、编辑、删除等写操作可能已经在 Telegram 服务器端生效。直接重发可能产生重复消息。
:::
