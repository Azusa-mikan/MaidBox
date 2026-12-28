# 写出第一个插件

把一个 `.py` 文件放进 TeleBox 的插件目录，就能让 `.hello 小明` 变成 `你好，小明！`。

## 安装 MaidBox

你需要一套已经可以登录并执行命令的 **TeleBox 主版（Teleproto）**，以及 Linux 上的 **Python 3.13 或更新版本**。准备同一版的 `maidbox.ts` 和 `runtime.pyz`。如果手里只有源码，先按[构建产物](/guide/build)生成这两个文件。

以下假设产物放在当前目录的 `dist/`。把 `TELEBOX_ROOT` 换成你的 TeleBox 路径，`python3.13` 换成你实际使用的 Python 命令：

```sh
TELEBOX_ROOT="$HOME/TeleBox"
mkdir -p "$TELEBOX_ROOT/plugins" "$TELEBOX_ROOT/maidbox" "$TELEBOX_ROOT/maidbox_plugins"
python3.13 -m venv "$TELEBOX_ROOT/maidbox/.venv"
cp dist/maidbox.ts "$TELEBOX_ROOT/plugins/maidbox.ts"
cp dist/runtime.pyz "$TELEBOX_ROOT/maidbox/runtime.pyz"
```

已有 Python 环境？跳过创建 `.venv`，在**启动 TeleBox 的进程环境**里将 `MAIDBOX_PYTHON` 设为解释器的绝对路径，例如 `/opt/my-env/bin/python`。未设置时，MaidBox 只找 `maidbox/.venv/bin/python`，不会改用系统 Python。插件依赖要装进这个解释器使用的环境。

::: tip 从发布地址下载
如果 `maidbox.ts` 配置了可访问的 HTTPS 发布地址，可以不手动复制 `runtime.pyz`。先执行 TeleBox 的 `.reload`，再由账号本人执行 `.maid install`。本地构建的文件按上面的离线步骤安装即可。
:::

## 发送 `.hello 小明`

将下面的代码保存为 `TeleBox/maidbox_plugins/hello.py`：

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

把同版存根包安装到 **PyCharm 项目使用的解释器**：

```sh
python -m pip install ./dist/telebox_stubs-0.1.0-py3-none-any.whl
```

代码仍然写 `from telebox import Message, command`。这个 wheel 只提供类型提示，真正运行插件的是 `runtime.pyz`，不需要把 wheel 装进 TeleBox 的运行环境。

接下来可以[迁移一个熟悉的插件](/guide/migrate)，或继续看[命令、监听器和定时任务](/guide/plugins)。
