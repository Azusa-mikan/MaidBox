# MaidBox 0.1.0

在 Linux 上用熟悉的 Pyrogram 写法编写 [TeleBox](https://github.com/TeleBoxOrg/TeleBox)（Teleproto 版）插件。TeleBox 负责注册命令和管理 Telegram 客户端；Python 插件通过 `telebox` 提供的装饰器和异步 API 工作。

[快速开始](guide/quick-start.md) · [从 PagerMaid-Pyro 迁移](guide/migrate.md) · [SDK 参考](reference/sdk.md) · [构建与发布](guide/build.md)

本地预览文档：`npm ci && npm run docs:dev`。

## 安装

准备一套已安装的 TeleBox、Python 3.13 或更新版本，以及同一版的 `maidbox.ts` 与 `runtime.pyz`。以下命令在桥接器源码目录运行，假设产物已按下文构建到 `dist/`。使用拿到的发布文件时，把命令中的 `dist/` 换成文件所在目录。

```sh
TELEBOX_ROOT=/你的/TeleBox
mkdir -p "$TELEBOX_ROOT/maidbox" "$TELEBOX_ROOT/maidbox_plugins"
python3.13 -m venv "$TELEBOX_ROOT/maidbox/.venv"
cp dist/maidbox.ts "$TELEBOX_ROOT/plugins/maidbox.ts"
```

如果已经有合适的 Conda 或虚拟环境，不需要另建 `.venv`。在 **启动 TeleBox 的进程环境** 中设置 `MAIDBOX_PYTHON`，例如 `export MAIDBOX_PYTHON=/你的/环境/bin/python`。默认只用 `maidbox/.venv/bin/python`，不会回退到系统 Python，也不会代装插件依赖。业务依赖请装进实际运行插件的环境，例如 `"$TELEBOX_ROOT/maidbox/.venv/bin/python" -m pip install httpx`。

- **在线：** 首先在 Telegram 中执行 TeleBox 的 `.reload`，再由账号本人执行 `.maid install`。命令从插件内置的固定 HTTPS 地址下载运行时，验证 SHA-256 后才替换本地文件。
- **离线：** 执行 `cp dist/runtime.pyz "$TELEBOX_ROOT/maidbox/runtime.pyz"`。必须和 `maidbox.ts` 配套，不需要执行 `.maid install`。

把以下示例保存为 `TeleBox/maidbox_plugins/hello.py`，执行 TeleBox 的 `.reload` 注册命令，然后发送 `.hello 小明`。

```python
from telebox import Message, command


@command("hello")
async def hello(msg: Message):
    """向指定的人打招呼。"""
    await msg.edit(f"你好，{msg.args or '世界'}！")
```

**日常只用 `.maid reload`**：它只重载 Python，适合修改已有命令、监听器 `@listen()` 和定时任务 `@cron()`，不重连 Telegram，也不下载运行时。第一次注册命令、让新增或改名的命令可用、清除已停用的原生入口，或替换 `maidbox.ts` 后，才用 TeleBox 的 `.reload`；这个命令会重建客户端。`.maid` 显示帮助，`.maid status` 用于排障，`.maid uninstall` 停止运行时并只删除 `runtime.pyz`。安装、重载和卸载桥接运行时不能通过 sudo 代执行。命令示例使用 `.`，实际前缀由 TeleBox 决定。

只运行信任的 Python 插件：同一批插件共享 Python 进程和权限，不是沙箱。文件顶层只做定义和只读初始化，因为局部重载可能在旧进程仍处理事件时导入新插件。

### 在 PyCharm 中开发

在 PyCharm 使用的项目解释器中安装同版类型包：

```sh
python -m pip install ./dist/telebox_stubs-0.1.0-py3-none-any.whl
```

仍然写 `from telebox import Message, command`。这个 wheel 只提供 PEP 561 存根和补全；不能独立运行插件，不需要装到 TeleBox 的运行环境。

## 本地构建

需要 Linux、Node.js 24、npm、`uv`、已安装的 Python 3.13+，以及装好依赖的 TeleBox（0.1.0 以 Teleproto **1.236.0** 为目标）。只在桥接器源码目录执行：

```sh
npm ci
npm run build -- --telebox-root "$TELEBOX_ROOT" --release-base "$RELEASE_BASE" --python python3.13
```

`TELEBOX_ROOT` 指向上面准备的 TeleBox。将 `RELEASE_BASE` 设为你实际使用的**该版本的 HTTPS 发布目录**；构建把 `runtime.pyz` 加到地址末尾，不查 Git remote，不上传任何文件，也不改动 TeleBox。可省略 `--python`，默认使用 `python3`。构建调用锁定的 TypeScript 6.0.3 生成 SDK 和类型存根，再用锁定的 esbuild 打包宿主插件。相同源码、TeleBox 声明、发布地址和工具链得到相同产物。

`dist/` 下有三个文件：

| 文件 | 用途 |
| --- | --- |
| `maidbox.ts` | 放进 TeleBox 的 `plugins/`；内置配套版本、固定下载地址和 SHA-256 |
| `runtime.pyz` | Python 可直接运行的 zipapp；在线安装时由发布地址提供，或离线复制到 `maidbox/` |
| `telebox_stubs-0.1.0-py3-none-any.whl` | 给开发环境安装的类型存根 |

### 可选：验证产物与本地 HTTPS 安装

```sh
npm run check:artifacts -- --telebox-root "$TELEBOX_ROOT" --python python3.13
```

检查会执行 zipapp 的 `--scan`、检查 wheel，并在临时目录用已安装 TeleBox 的加载器加载 `maidbox.ts`，验证原生注册与离线 SHA-256 检查。它不启动 TeleBox、不连接 Telegram、不修改 TeleBox 目录。

要验证真实下载，另用回环地址 `https://127.0.0.1:4443` 构建，并在第一个终端启动只绑定回环的 HTTPS 文件服务：

```sh
npm run build -- --telebox-root "$TELEBOX_ROOT" --release-base https://127.0.0.1:4443 --python python3.13
TLS_DIR=$(mktemp -d)
openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$TLS_DIR/key.pem" -out "$TLS_DIR/cert.pem"
printf '测试证书路径：%s\n' "$TLS_DIR/cert.pem"
python3.13 - "$TLS_DIR" <<'PY'
import ssl, sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

certs = Path(sys.argv[1])
with ThreadingHTTPServer(('127.0.0.1', 4443), partial(SimpleHTTPRequestHandler, directory='dist')) as server:
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(certs / 'cert.pem', certs / 'key.pem')
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    server.serve_forever()
PY
```

在第二个终端（同一源码目录），将 `CERT` 设为上面打印的测试证书路径，再运行：

```sh
NODE_EXTRA_CA_CERTS="$CERT" npm run check:artifacts -- --telebox-root "$TELEBOX_ROOT" --python python3.13 --install
```

`--install` 调用产物里的 `.maid install` 管理处理器，确认实际下载的字节和本地产物一致。只为这次检查信任测试证书，TLS 与 SHA-256 验证都保持启用。测试完成后停止服务、删除临时证书目录；测试构建内置回环地址，不作为正式发布包。
