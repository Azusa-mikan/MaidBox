# 快速开始

需要一套运行在 Linux 上、已能登录并执行命令的 [TeleBox 主版](https://github.com/TeleBoxOrg/TeleBox)（Teleproto）。

## 安装 MaidBox

首次安装和更新都可以直接在 Telegram 里完成。用运行 TeleBox 的账号发送以下命令，下载最新版 `maidbox.ts`：

```text
.exec curl -fsSL -o plugins/maidbox.ts https://github.com/Azusa-mikan/MaidBox/releases/latest/download/maidbox.ts
```

如果 TeleBox 所在机器没有 `curl`，也可以从 [最新 Release](https://github.com/Azusa-mikan/MaidBox/releases/latest) 手动下载 `maidbox.ts`，放进 `TeleBox/plugins/`。

下载成功后，逐条发送以下命令，等每条执行完成再发下一条：

1. `.reload` 加载新版 `maidbox.ts`。
2. `.maid install` 安装或更新 Python 运行时。
3. `.reload` 注册 Python 插件命令。

> 本文用默认前缀 `.` 举例；如果你改过 TeleBox 前缀，换成自己的。

`.maid install` 将与 `maidbox.ts` 同版的 `maidbox` 包安装到 `TeleBox/maidbox/.venv`。环境不存在时，用 `uv` 创建 Python 3.13 虚拟环境并预装 `pip`。机器没有 `uv` 时，创建环境所用的 `uv` 会临时下载，随后用环境里的 `pip` 安装包。

从 0.2.x 或更早版本升级时，旧插件里的 `msg.args.split()` 改成 `msg.args`，直接读取参数原文则改用 `msg.raw_args`。0.1.x 的 `maidbox/runtime.pyz` 不再加载。

::: details 使用已有 Python 环境
在启动 TeleBox 的环境里设置 `MAIDBOX_PYTHON` 为 Python 3.13+ 解释器的绝对路径（例如 `/opt/my-env/bin/python`）。安装、更新、卸载 `maidbox` 和安装插件依赖都会使用这个环境。请确保有 `uv` 或该解释器的 `pip`。
:::

::: details 离线安装
从同一个 Release 下载 `maidbox.ts` 和 `maidbox-*.whl`，将前者放进 `TeleBox/plugins/`，后者放到 TeleBox 根目录。准备好本地 Python 3.13 和 `uv`，在根目录执行（已有环境则跳过第一行）：

```sh
uv venv --offline --python 3.13 maidbox/.venv
uv pip install --no-index --python maidbox/.venv/bin/python ./maidbox-0.3.1-py3-none-any.whl
```

将文件名换成实际下载的版本。使用自定义解释器时把 `--python` 后的路径换成 `MAIDBOX_PYTHON` 指定的路径。安装后发送 `.reload`。
:::

## 第一个插件

::: warning 权限
Python 插件以 TeleBox 的系统用户权限运行，只加载来源可信的文件。
:::

将以下代码保存为 `TeleBox/maidbox_plugins/hello.py`：

```python
from telebox import Message, command


@command("hello")
async def hello(msg: Message):
    """向指定的人打招呼。"""
    await msg.edit(f"你好，{msg.raw_args or '世界'}！")
```

发送 `.hello 小明 小红` 时，`msg.raw_args` 是 `"小明 小红"`，`msg.args` 是 `["小明", "小红"]`。

目录结构：

```text
TeleBox/
├── plugins/
│   └── maidbox.ts
├── maidbox/
│   └── .venv/
└── maidbox_plugins/
    └── hello.py
```

## 注册与验证

1. 发送 `.reload`，将 `hello` 注册到 TeleBox 命令表。
2. 发送 `.maid status`，正常输出如下：

```text
MaidBox 运行状态
状态：运行中
版本：0.3.1
PID：12345，运行时间：12 秒
内存占用 (RSS)：32.4 MiB
Python：3.13.14
解释器：/path/to/TeleBox/maidbox/.venv/bin/python
运行时：maidbox==0.3.1
插件目录：/path/to/TeleBox/maidbox_plugins
加载成功：1，失败：0
原生已注册：1，可用命令：1，消息监听器：0，定时任务：0
IPC 往返延迟：0.42 ms，命令分发：正常
最近定期检查：2 秒前，连续失败：0/3
执行中任务：0，待响应请求：0
```

3. 发送 `.hello 小明`，这条消息会被编辑为：

```text
你好，小明！
```

::: tip 排查
如果状态不是「运行中」，看 `.maid status` 里的失败阶段；完整 Python 异常在 TeleBox 进程的标准输出 / 日志里。对照表见[管理和排障](./troubleshooting.md)。
:::

## 编辑器类型补全

在 TeleBox 所在机器上开发，直接在编辑器里选择 `.maid status` 显示的解释器。`maidbox` 已包含 SDK 源码、类型存根和 Raw API 补全。

单独开发时，在 Python 3.13+ 的项目中安装：

```sh
uv add --dev maidbox
```

如果旧环境中装过 `maidbox-stubs`，先从项目依赖移除它；通过 `uv pip` 安装的可执行 `uv pip uninstall maidbox-stubs`。旧存根会优先于新包内的类型提示。代码仍写 `from telebox import Message, command`。

## 下一步

- [工作原理](./concepts.md) — 双进程架构、重载区别与事件作用域
- [从 PagerMaid-Pyro 迁移](./migrate.md) — 旧插件对照
- [常用示例](./recipes.md) — 常见功能写法
