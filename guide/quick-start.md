# 写出第一个插件

把一个 `.py` 文件放进 TeleBox 的插件目录，就能让 `.hello 小明` 变成 `你好，小明！`。

## 安装 MaidBox

需要一套已能登录并执行命令的 [TeleBox 主版](https://github.com/TeleBoxOrg/TeleBox)（Teleproto），以及 Linux 上的 **Python 3.13 或更新版本**。

1. 从 [最新 Release](https://github.com/Azusa-mikan/MaidBox/releases/latest) 下载 `maidbox.ts`，放进 `TeleBox/plugins/`。不用下载源码或提前下载 `runtime.pyz`。
2. 在实际的 TeleBox 根目录运行 `python3.13 -m venv maidbox/.venv`。如果你的解释器命令不同，换成实际使用的 Python。
3. 用运行 TeleBox 的账号发送 `.reload`，再发 `.maid install`。看到运行时安装成功，就可以写第一个插件了。

**已有合适的 Python 环境？** 跳过第 2 步，在启动 TeleBox 的环境里设置 `MAIDBOX_PYTHON`，值为解释器的绝对路径，例如 `/opt/my-env/bin/python`。插件依赖装进这个环境；MaidBox 不会代装。

**离线安装：** 从同一个 Release 下载 `maidbox.ts` 和 `runtime.pyz`。准备好 Python 环境后，把两份文件分别放到 `TeleBox/plugins/maidbox.ts` 和 `TeleBox/maidbox/runtime.pyz`，运行 `.reload` 即可，不必发 `.maid install`。

## 发送 `.hello 小明`

只安装信任的 Python 插件；它们以 TeleBox 的用户权限运行。将下面的代码保存为 `TeleBox/maidbox_plugins/hello.py`：

```python
from telebox import Message, command


@command("hello")
async def hello(msg: Message):
    """向指定的人打招呼。"""
    await msg.edit(f"你好，{msg.args or '世界'}！")
```

1. 在 Telegram 用登录 TeleBox 的账号发送 `.reload`，注册新命令。
2. 发送 `.maid status`，确认状态是「运行中」。
3. 发送 `.hello 小明`。MaidBox 会编辑这条命令消息，不会另发一条回复。

这里用 `.` 举例；如果你改过 TeleBox 的前缀，发命令时用你自己的前缀。

## 下次改代码用哪个重载？

| 你改了什么 | 用哪个命令 |
| --- | --- |
| 已注册命令的代码，或增删改监听器、定时任务 | `.maid reload` |
| 新增或改名的命令要能直接调用，或要移除旧命令入口 | TeleBox 的 `.reload` |
| 替换了原生 `maidbox.ts` | TeleBox 的 `.reload` |

`.maid reload` 只切换 Python 运行时，不重连 Telegram；TeleBox 的 `.reload` 会重建客户端。成功切换后，Python 内存里的变量会重新初始化。

## 在编辑器里补全类型

打开下载 `maidbox.ts` 时用的同一个 [Release](https://github.com/Azusa-mikan/MaidBox/releases)，下载 `telebox_stubs-*.whl`。在下载目录，用 **PyCharm 项目使用的解释器**安装它，例如：

```sh
python -m pip install ./telebox_stubs-0.1.1-py3-none-any.whl
```

代码仍然写 `from telebox import Message, command`。这个 wheel 只提供类型提示，真正运行插件的是 `runtime.pyz`，不需要把 wheel 装进 TeleBox 的运行环境。

接下来可以[迁移一个熟悉的插件](./migrate.md)，或继续看[命令、监听器和定时任务](./plugins.md)。
