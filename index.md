---
layout: home
hero:
  name: MaidBox
  text: 用 Python 写 TeleBox 插件
  tagline: 添加自己的命令，像在 Pyrogram 里一样回复和编辑消息。
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/quick-start
    - theme: alt
      text: 插件开发手册
      link: /guide/development
---

## 安装 MaidBox 0.4.0

在运行 TeleBox 主版的 Linux 机器上准备 `uv` 和 Python 3.13+。从 [GitHub Releases](https://github.com/Azusa-mikan/MaidBox/releases) 下载 `maidbox.ts`，放进 `TeleBox/plugins/`。

由账号本人依次发送 `.reload`、`.maid install`、`.reload`，每条完成后再发下一条。这样会加载 MaidBox、从 PyPI 安装同版 `maidbox`、重新注册命令。发 `.maid status` 确认状态为「运行中」。改过前缀就把 `.` 换成你的前缀。

## 示例

给 TeleBox 加一条统计字符数的命令。把代码保存为 `TeleBox/maidbox_plugins/chars.py`：

```python
from telebox import Message, listener


@listener("chars")
async def chars(msg: Message):
    await msg.edit(f"{len(msg.raw_args)} 个字符")
```

发 `.reload` 注册新命令，再发 `.chars 你好`。`@listener("chars")` 让这条命令调用 `chars`，`msg.raw_args` 取到 `你好`，`edit()` 把原消息改成 `2 个字符`。

- **写插件**：[监听器与过滤器](/reference/filters) · [媒体与会话示例](/guide/recipes) · [Client 与消息方法](/reference/sdk) · [Raw API](/reference/raw-api)
- **移植插件**：[Pyrogram 兼容性](/reference/coverage) · [迁移指南](/guide/migrate)
