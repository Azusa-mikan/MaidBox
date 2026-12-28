# MaidBox

在 Linux 上用熟悉的 Python（类 Pyrogram）写法编写 [TeleBox](https://github.com/TeleBoxOrg/TeleBox)（Teleproto 版）插件。TeleBox 管理 Telegram 连接与命令路由；你只需要编写 `.py` 处理函数。

文档站：[maidbox.azusa-mikan.top](https://maidbox.azusa-mikan.top/)

## 安装

在 Linux 上运行 TeleBox 主版并安装好 `curl` 后，用运行 TeleBox 的账号在 Telegram 里发送：

```text
.exec curl -fsSL -o plugins/maidbox.ts https://github.com/Azusa-mikan/MaidBox/releases/latest/download/maidbox.ts
```

下载成功后，依次发送 `.reload`、`.maid install`、`.reload`，每条执行完成后再发下一条。以后更新也用这套命令。

`.maid install` 在 `TeleBox/maidbox/.venv` 中安装与宿主同版的 `maidbox`，缺少环境时用 `uv` 创建 Python 3.13 虚拟环境。设置了 `MAIDBOX_PYTHON` 则使用指定的解释器。

开发插件时，编辑器选择这个虚拟环境即可。单独的开发项目可用 `uv add --dev maidbox` 安装 SDK 和类型提示。若装过 `maidbox-stubs`，请先移除旧存根包。Python 导入名仍为 `telebox`。

## 第一个插件

把下面的代码保存为 `TeleBox/maidbox_plugins/hello.py`，发送 `.reload` 注册命令，再发 `.hello 小明`，这条消息会变成「你好，小明！」：

```python
from telebox import Message, command


@command("hello")
async def hello(msg: Message):
    await msg.edit(f"你好，{msg.raw_args or '世界'}！")
```

## 文档

- [快速开始](guide/quick-start.md) — 安装、`.maid status` 示例输出、离线安装与类型补全
- [工作原理](guide/concepts.md) — 双进程架构、重载区别与事件作用域
- [从 PagerMaid-Pyro 迁移](guide/migrate.md) — `punyencode` 对照与常见写法差异
- [常用示例](guide/recipes.md) — 装第三方库、HTML 转义、下载媒体、定时编辑旧消息、错误处理
- [SDK 参考](reference/sdk.md) · [Raw API](reference/raw-api.md) · [管理和排障](guide/troubleshooting.md) · [构建与发布](CONTRIBUTING.md)
