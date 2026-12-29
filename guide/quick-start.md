# 快速开始

给 [TeleBox 主版](https://github.com/TeleBoxOrg/TeleBox)（Linux、Teleproto）加一条打招呼的命令：你在 Telegram 发 `.hello 小明`，插件把这条消息改成 `你好，小明！`。

下文的 Telegram 命令都由运行 TeleBox 的账号本人发送。如果改过默认前缀 `.`，请换成你的前缀。

已安装 MaidBox 0.4.0？直接[写第一个插件](#第一个插件)或[设置编辑器](#编辑器类型补全)。

## 安装 MaidBox

安装和更新都从下载最新版 `maidbox.ts` 开始。这个宿主插件负责把 TeleBox 的命令和消息交给 Python。从 0.3 升级请先看[插件改动清单](./migrate.md#从-maidbox-0-3-升级)。

用运行 TeleBox 的账号本人在 Telegram 里发送下面这条命令。它会把文件保存到 `TeleBox/plugins/`，替换已有的同名文件。

```text
.exec curl -fsSL -o plugins/maidbox.ts https://github.com/Azusa-mikan/MaidBox/releases/latest/download/maidbox.ts
```

如果没有 `.exec` 或 `curl`，从 [GitHub Releases](https://github.com/Azusa-mikan/MaidBox/releases) 手动下载 `maidbox.ts`，放进 `TeleBox/plugins/`。

下载成功后依次发送以下命令，**每条完成后再发下一条**：

1. `.reload` — 让 TeleBox 加载刚放进去的 `maidbox.ts`，这样才能使用 `.maid` 管理命令。
2. `.maid install` — 从 PyPI 安装与宿主同版的 `maidbox`，运行插件并提供从 `telebox` 导入的类和函数。已装其他版本就更新，已是同版则跳过安装。首次安装默认会在 `TeleBox/maidbox/.venv` 自动创建 Python 3.13 环境。Linux x86_64 和 ARM64 上无需预装 `uv`，缺少时会自动下载。
3. `.reload` — 让 TeleBox 用装好的 Python 环境重新扫描插件并注册命令。上一步只安装包，不会更新命令表。
4. `.maid status` — 确认看到 `状态：运行中`，且版本与下载的版本一致。以 0.4.0 为例，应显示 `版本：0.4.0` 和 `运行时：maidbox==0.4.0`。如果显示「未安装」，先核对「解释器」是不是安装 `maidbox` 的环境。

::: details 让插件在已有的 Python 环境中运行
已有虚拟环境需要 Python 3.13+，并确保 TeleBox 能调用 `uv`，或该环境中已安装 `pip`。启动 TeleBox 时，把环境变量 `MAIDBOX_PYTHON` 设为该环境的解释器绝对路径，例如 `/opt/my-env/bin/python`。已在运行的 TeleBox 需要重启才能读到新设置。再按上面的步骤安装，`maidbox` 和插件依赖都会装进这个环境。
:::

::: details 从源码构建，或直接安装本地 wheel
手动安装本地 wheel 需准备 `uv` 和 Python 3.13+。已有 `maidbox.ts` 和同版 Python 安装包（wheel）就跳过构建。要自行打包，另备 Node.js 24 和 npm，在 MaidBox 源码目录执行：

```sh
npm ci
npm run build -- --python python3.13
```

从 `dist/` 取出这两个文件。把 `maidbox.ts` 放进 `TeleBox/plugins/`，把 wheel 放进运行 TeleBox 的系统用户的主目录。

用这个用户在 **TeleBox 根目录**执行以下命令，替代 `.maid install`。第一行给插件建一个独立的 Python 环境，第二行把 wheel 装进去。已有 `maidbox/.venv` 就跳过第一行。设置了 `MAIDBOX_PYTHON` 时也跳过第一行，并把第二行的 `--python` 参数换成该解释器的路径。

```sh
uv venv --python 3.13 maidbox/.venv
uv pip install --python maidbox/.venv/bin/python ~/maidbox-0.4.0-py3-none-any.whl
```

安装后发 `.reload` 加载宿主并注册命令，再发 `.maid status` 检查状态。
:::

::: details 完全离线安装
如果 TeleBox 机器不能联网下载依赖，就让 `uv` 只从 `~/wheelhouse/` 安装。提前装好 `uv` 和 Python 3.13，把 `maidbox.ts` 放进 `TeleBox/plugins/`。把同版 MaidBox wheel 和它直接、间接依赖的所有 wheel 放进 `~/wheelhouse/`，选择与目标机器和 Python 版本匹配的文件。

在 TeleBox 根目录执行以下命令，替代 `.maid install`。已有环境就跳过第一行；如果设置了 `MAIDBOX_PYTHON`，把第二行的 `--python` 参数换成该解释器的路径。

```sh
uv venv --offline --python 3.13 maidbox/.venv
uv pip install --offline --no-index --find-links ~/wheelhouse \
  --python maidbox/.venv/bin/python ~/wheelhouse/maidbox-0.4.0-py3-none-any.whl
```

插件通过 `__requires__` 或 `pip_install()` 安装的额外依赖也要提前装到同一环境。安装后发 `.reload` 注册命令，再发 `.maid status` 检查状态。
:::

## 第一个插件

在 `.maid status` 显示的插件目录中创建 `hello.py`，默认路径是 `TeleBox/maidbox_plugins/hello.py`。插件以运行 TeleBox 的系统用户权限执行，只放入可信代码。

```python
from telebox import Message, ParseMode, listener


@listener("hello", description="向指定的人打招呼")
async def hello(msg: Message):
    name = msg.raw_args or "世界"
    await msg.edit(f"你好，{name}！", parse_mode=ParseMode.DISABLED)
```

- **收到哪条命令时运行？** `@listener("hello", ...)` 让 `.hello` 调用下面的函数。命令名不带前缀，`description` 写这条命令的说明。
- **怎么取名字？** 想保留命令后面的整段文字就读 `msg.raw_args`，想按空白分开就读 `msg.args`。发 `.hello 小明 小红` 时，前者是 `"小明 小红"`，后者是 `["小明", "小红"]`。
- **改哪条消息？** `msg.edit()` 直接修改你发的命令，不另发消息。要让名字里的格式标记原样显示，就传 `parse_mode=ParseMode.DISABLED`。

## 注册与验证

1. 保存文件还不会让 TeleBox 识别 `.hello`。再发一次 `.reload`，让 TeleBox 重新扫描插件并注册新命令。
2. 要确认加载的是刚写的文件，发 `.maid info hello`，检查入口是 `hello.py`、状态是「已启用」。这里的 `hello` 是插件 ID，默认取文件名去掉 `.py` 的部分。
3. 发送 `.hello 小明`，这条消息会原地变成 `你好，小明！`。只发 `.hello`，则变成 `你好，世界！`。

只改现有命令的行为，重新加载插件就够了。把 `你好` 改成 `早上好`，保存后发 `.maid reload hello`，再发 `.hello 小明`，这次会看到 `早上好，小明！`。

要重启整个 Python 进程，发 `.maid reload`。这两种重载都不会更新 TeleBox 的命令表。**新增、删除或重命名命令后，发 `.reload`。**

没看到预期结果？用 `.maid list` 确认插件是否在列表中，再看 `.maid status` 的加载失败原因或命令冲突。完整异常在 TeleBox 进程日志中，见[管理和排障](./troubleshooting.md)。

## 编辑器类型补全

想在输入 `msg.` 时看到可用方法、在写 `msg.edit()` 时看到参数提示，给编辑器选一个装有 `maidbox` 的 Python 环境。代码里导入的是 `telebox`。

`maidbox` 已包含 SDK 源码、类型存根和 Raw API 补全。如果项目还依赖旧的 `maidbox-stubs`，先移除它，以免遮住包内的类型提示。

- **直接在 TeleBox 机器上编辑**：在编辑器里选择 `.maid status` 显示的解释器，无需再装一份。
- **在本地单独开发**：为让本地提示和实际运行的接口一致，在本地 Python 3.13+ 环境中从 PyPI 安装 `.maid status` 显示的同版 `maidbox`。例如在 `uv` 项目根目录执行：

  ```sh
  uv add --dev maidbox==0.4.0
  ```

  在编辑器里选择该项目的虚拟环境。写好后把插件复制到 TeleBox 机器的 `maidbox_plugins/`，再按[注册与验证](#注册与验证)加载。

::: details 在本地用自建的 wheel 开发
把与 TeleBox 上配套的 wheel 复制到本机主目录，在本地 `uv` 项目根目录改用以下命令，然后在编辑器里选择该项目的虚拟环境：

```sh
uv add --dev ~/maidbox-0.4.0-py3-none-any.whl
```
:::

## 下一步

跟着[插件开发手册](./development.md)写一个消息书签插件，或查[监听器与过滤器](../reference/filters.md)，让插件处理符合条件的消息。
