# 管理和排障

先发 `.maid status`。它会检查宿主通信和 Python 命令分发，并列出「状态」「失败原因」「原生已注册」和「可用命令」。

## 状态与报错对照表

| `.maid status` 看到什么 | 含义与下一步 |
| --- | --- |
| 找不到 `.maid` | `maidbox.ts` 没放对位置，或还没重载 TeleBox。确认它在 `TeleBox/plugins/maidbox.ts`，用你的前缀执行 `.reload` |
| `状态：未安装` | 缺少 `TeleBox/maidbox/runtime.pyz`。本人执行 `.maid install`（离线时手动放入同版 `runtime.pyz`） |
| `状态：启动失败` | 看下方具体阶段：<br>· **解释器**：执行 `.maid install` 自动建 `maidbox/.venv`，或检查 `MAIDBOX_PYTHON` 绝对路径及 Python ≥ 3.13<br>· **运行时校验 / 摘要不匹配**：`maidbox.ts` 和 `runtime.pyz` 不是同一版，重新执行 `.maid install` 或替换成同一套 Release 产物<br>· **目录**：检查 `maidbox/` 和 `maidbox_plugins/` 读写权限 |
| `等待注册：xxx` | Python 进程已经加载了命令 `xxx`，但 TeleBox 原生命令表还没有入口。执行 TeleBox 的 `.reload` |
| `已停用：xxx` | 本轮 Python 没加载到原处理器（加载报错或函数已删除）。修好报错文件后 `.maid reload`，或确实删了命令就执行 `.reload` 清理入口 |
| `命令冲突：xxx` | 与 TeleBox 原生命令或其他插件重名。改掉 Python 里的 `@command(...)` 名字，再执行 `.reload` |
| `状态：业务阻塞` / `无响应` | 看状态里的「命令槽位 / 非命令槽位」阻塞计数和最近探测原因；通常是有异步任务卡死或未响应取消，执行 `.maid reload` 手动恢复（连续 3 轮失败宿主也会自动重启） |

::: info 日志在哪里看？
Telegram 里的 `.maid status` 为了控制消息长度，只显示简短原因；**完整 Python 异常堆栈、导入错误和 `pip_install` 日志都输出在 TeleBox 进程的标准输出 / 日志里**（例如 systemd 的 `journalctl`、Docker 日志或前台终端）。
:::

## 改了代码，但跑的还是旧逻辑

先看 `.maid reload` 返回的回执。MaidBox 采用**热切换**：

- 新 Python 进程启动或首次探活失败时，只要旧进程仍健康，MaidBox 会**自动保留旧进程继续服务**，并在 `.maid status` 里记录「最近一次重载失败」。
- 如果是**单个插件文件报错**（比如依赖没装好、`pip_install` 失败），只有那个文件会被停用，其他正常插件不受影响。

高频漏查点：
1. 文件放进了子目录，而不是 `maidbox_plugins/` **直属目录**，或者使用了符号链接。
2. 第三方依赖装到了系统 Python，而不是 `.maid status` 里显示的「解释器」路径。
3. 装饰器使用了别名或变量而不是字符串字面量，AST 扫描未识别（见[加载规则](./plugins.md#加载规则)）。

## 管理命令速查

| 命令 | 用途 | 能否 `sudo` 代执行 |
| --- | --- | --- |
| `.maid` | 显示简短帮助 | 不限 |
| `.maid status` | 查看运行状态、加载统计、槽位阻塞和故障原因 | 不限 |
| `.maid reload` | 只重启 Python 子进程，重载插件与运行时 | **不允许** |
| `.maid install` | 下载/更新 `runtime.pyz`，缺失时用 `uv` 自动创建 `maidbox/.venv` | **不允许** |
| `.maid uninstall` | 停止 Python 运行时并删除 `runtime.pyz` | **不允许** |

::: warning 卸载保留了什么
`.maid uninstall` 只删除 `runtime.pyz`，**不会**删除 `maidbox/.venv`、`maidbox_plugins/` 里的插件，以及 `plugins/maidbox.ts`。想彻底移除已停用的旧命令入口，卸载后再执行一次 TeleBox 的 `.reload`。
:::

## 判断是宿主问题还是 MaidBox 问题

`.maid status` 正常，**不等于** TeleBox 与 Telegram 的连接没有断开。如果命令完全没反应，先在同一个对话里试一个已知可用的 TeleBox 原生命令（比如 `.ping` 或 `.help`），快速区分是宿主连接问题还是 Python 插件问题。
