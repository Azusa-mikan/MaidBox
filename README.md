# MaidBox

在 Linux 上用熟悉的 Pyrogram 写法编写 [TeleBox](https://github.com/TeleBoxOrg/TeleBox)（Teleproto 版）插件。TeleBox 管理 Telegram 连接；你只写 Python 处理函数。

## 安装

需要已经能登录并执行命令的 TeleBox 主版，以及 Python 3.13 或更新版本。不用克隆 MaidBox 仓库，也不用构建。

1. 从 [最新 Release](https://github.com/Azusa-mikan/MaidBox/releases/latest) 下载 `maidbox.ts`，放进 `TeleBox/plugins/`。
2. 在实际的 TeleBox 根目录运行 `python3.13 -m venv maidbox/.venv`。已有 Python 3.13+ 环境？按[快速开始](guide/quick-start.md#安装-maidbox)设置 `MAIDBOX_PYTHON`。
3. 用运行 TeleBox 的账号发送 `.reload`，再发 `.maid install`。MaidBox 会下载并校验配套的 Python 运行时。

## 写第一个插件

把下面的代码保存为 `TeleBox/maidbox_plugins/hello.py`。发送 `.reload` 注册命令，再发 `.hello 小明`，这条消息会变成「你好，小明！」。

```python
from telebox import Message, command


@command("hello")
async def hello(msg: Message):
    await msg.edit(f"你好，{msg.args or '世界'}！")
```

[快速开始（含离线安装）](guide/quick-start.md) · [从 PagerMaid-Pyro 迁移](guide/migrate.md) · [SDK 参考](reference/sdk.md) · [构建与发布](guide/build.md)
