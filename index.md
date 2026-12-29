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

在 Linux 上运行 TeleBox 主版后，用该账号在 Telegram 里发送下面的命令。首次安装和更新都用这一条。改过前缀就把 `.` 换成你的前缀。

```text
.exec curl -fsSL -o plugins/maidbox.ts https://github.com/Azusa-mikan/MaidBox/releases/latest/download/maidbox.ts
```

没有 `.exec` 或 `curl`？从 [GitHub Releases](https://github.com/Azusa-mikan/MaidBox/releases) 手动下载 `maidbox.ts`，放进 `TeleBox/plugins/`。

下载成功后依次发 `.reload`、`.maid install`、`.reload`，每条完成后再发下一条。首次安装默认会自动准备 Python 3.13 环境。最后发 `.maid status` 确认状态为「运行中」。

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
