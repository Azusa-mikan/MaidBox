# 快速开始

需要一套运行在 Linux 上、已能登录并执行命令的 [TeleBox 主版](https://github.com/TeleBoxOrg/TeleBox)（Teleproto）。

## 安装 MaidBox

1. 从 [最新 Release](https://github.com/Azusa-mikan/MaidBox/releases/latest) 下载 `maidbox.ts`，放进 `TeleBox/plugins/`。
2. 用运行 TeleBox 的账号发送 `.reload`。
3. 发送 `.maid install`。

正常会收到：

```text
已安装 Python 运行时。执行 .reload 注册命令。
```

> 本文用默认前缀 `.` 举例；如果你改过 TeleBox 前缀，换成自己的。

`.maid install` 会下载校验配套的 `TeleBox/maidbox/runtime.pyz`。如果没设置 `MAIDBOX_PYTHON` 且 `TeleBox/maidbox/.venv` 不存在，会调用 `uv` 创建 Python 3.13+ 虚拟环境（自带 `pip`；机器没有 `uv` 时临时下载官方单二进制，用完删除）。

::: details 使用已有 Python 环境
在启动 TeleBox 的环境里设置 `MAIDBOX_PYTHON` 为解释器绝对路径（例如 `/opt/my-env/bin/python`）。`.maid install` 会跳过创建 `maidbox/.venv`，插件依赖安装到这个环境。
:::

::: details 离线安装
从同一个 Release 下载 `maidbox.ts` 和 `runtime.pyz`，分别放到 `TeleBox/plugins/maidbox.ts` 和 `TeleBox/maidbox/runtime.pyz`。在 TeleBox 根目录执行：

```sh
uv venv --seed --python ">=3.13" maidbox/.venv
```

（或设置 `MAIDBOX_PYTHON`。）然后发送 `.reload`。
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
    await msg.edit(f"你好，{msg.args or '世界'}！")
```

目录结构：

```text
TeleBox/
├── plugins/
│   └── maidbox.ts
├── maidbox/
│   ├── .venv/
│   └── runtime.pyz
└── maidbox_plugins/
    └── hello.py
```

## 注册与验证

1. 发送 `.reload`，将 `hello` 注册到 TeleBox 命令表。
2. 发送 `.maid status`，正常输出如下：

```text
MaidBox 运行状态
状态：运行中
版本：0.1.1
PID：12345，运行时间：12 秒
内存占用 (RSS)：32.4 MiB
Python：3.13.14
解释器：/path/to/TeleBox/maidbox/.venv/bin/python
运行时：/path/to/TeleBox/maidbox/runtime.pyz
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

在开发项目使用的 Python 环境里安装 `maidbox-stubs`：

```sh
uv pip install maidbox-stubs
```

代码里仍然写 `from telebox import Message, command`。`maidbox-stubs` 只提供 `.pyi` 类型提示，不需要装进 TeleBox 的 `maidbox/.venv`。

## 下一步

- [工作原理](./concepts.md) — 双进程架构、重载区别与事件作用域
- [从 PagerMaid-Pyro 迁移](./migrate.md) — 旧插件对照
- [常用示例](./recipes.md) — 常见功能写法
