---
layout: home
hero:
  name: MaidBox
  text: 用 Pyrogram 的写法<br>写 TeleBox 插件
  actions:
    - theme: brand
      text: 写第一个插件
      link: /guide/quick-start
    - theme: alt
      text: 从 PagerMaid-Pyro 迁移
      link: /guide/migrate
---

## 一个文件，一条命令

把 `hello.py` 放进 TeleBox 的 `maidbox_plugins/`，就能用 `.hello 小明` 打招呼。Telegram 连接、命令前缀和别名由 TeleBox 管，你只写 Python 里的处理函数。

```python
from telebox import Message, command


@command("hello")
async def hello(msg: Message):
    await msg.edit(f"你好，{msg.args or '世界'}！")
```

想自动回应来信，或按时发送提醒？看[监听器和定时任务](/guide/plugins)。高级 SDK 没有封装的调用，可以查 [Raw API](/reference/raw-api)。

