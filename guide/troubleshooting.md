# 管理和排障

## 命令没有反应

用运行 TeleBox 的账号在同一聊天里试下面三步。示例用默认前缀 `.`，如果改成了 `,`，就发 `,help`、`,maid status` 等。

1. **试一个平时可用的 TeleBox 原生命令**，如 `.help`。它也不响应，先检查前缀、命令权限、TeleBox 进程和 Telegram 连接。`.maid status` 的探测只检查宿主与 Python 的通信和命令分发。
2. **发 `.maid status`**。原生命令可用却找不到 `.maid`，确认宿主文件是 `TeleBox/plugins/maidbox.ts`，执行 TeleBox 的 `.reload`，再看宿主加载日志。能看到状态但不是「运行中」，先按下文的启动或阻塞症状处理。
3. **发 `.maid list`，再发 `.maid info bookmark`**。把 `bookmark` 换成清单里的插件 ID，不是 `.mbbookmark` 这样的命令名。确认入口文件、启用状态、失败原因和依赖。

Telegram 回执只显示简要错误，过长的内容会截断。查 Python 异常堆栈、导入错误、依赖安装输出时，看 TeleBox 进程的标准输出和错误日志，例如前台终端、systemd 服务日志或容器日志。`.maid status` 会显示本机路径，排查时选合适的聊天，转发日志前隐去敏感信息。

## 运行中，但某个命令不能用

发 `.maid status`，先看 TeleBox 认得多少个 Python 命令（「原生已注册」），再看其中有多少个能找到对应的 Python 函数（「可用命令」）。要查某个命令为什么不能用，在统计下方找它的名字：

- **新命令没反应，显示「等待注册」**：Python 已加载新函数，TeleBox 还不认识这个命令。发 `.reload`，不是 `.maid reload`。
- **旧命令提示「已停用」**：TeleBox 还认得命令，但 Python 端已经不能执行它了。发 `.maid list` 查插件。如果是 `disabled`，用 `.maid enable bookmark` 恢复，重载不会撤销停用。若是 `failed` 或 `blocked`，先处理下节的加载问题。如果你确实删了命令，用 `.reload` 移除旧入口。
- **执行了别的命令，或显示「命令冲突」**：名字被占用了。改掉 `@listener("命令名")` 里的名字再 `.reload`。两个 Python 插件声明同名命令时也要改名，留意文件旁边的扫描错误。

如果插件已启用、入口也可用，却只在某些聊天或某些账号下不触发，先查 TeleBox 权限，再检查装饰器的聊天、发送者和方向条件。给命令加的 `filters=` 仍能拦下已经路由到 Python 的消息。见[监听器与过滤器](/reference/filters)。若命令已经发出提问但收不到回答，检查是否要求明确回复、是否用同一账号测试，见[会话示例](/guide/recipes#等待回复与多轮会话)。

## 找不到插件，或插件未启用

**清单没有这个 ID。** 看 `.maid status` 的「插件目录」和文件错误。单文件直接放在 `maidbox_plugins/` 下，包要有 `__init__.py`，并由入口实际导入声明处理器的子模块。不要用符号链接、以 `.` 或 `_` 开头的入口，也不要让两个入口声明同一插件 ID。若元数据指定了 ID，以它为准。

**扫描不到命令。** 按[开发手册](/guide/development)运行静态扫描，检查 `commands` 和 `failures`。处理器放模块顶层，装饰器不用别名，命令名和 cron 表达式直接写字面量。修复后用 `.reload` 重新注册。

**插件自己加载失败（`failed`）。** 发 `.maid info <插件 ID>` 看原因，再去日志里找最先报错的导入或加载函数。若出现 `ModuleNotFoundError`，检查缺少的包是不是装在了另一个 Python 环境里，以 `.maid status` 显示的解释器为准。修好后发 `.maid reload <插件 ID>`；若首次加载就缺少原生命令入口，再发 `.reload`。

**插件依赖的其他插件没准备好（`blocked`）。** 发 `.maid info <插件 ID>` 看它依赖谁。缺少的插件要补齐，已停用的要启用，版本不符或互相依赖就调整[插件依赖声明](/guide/plugins)。先恢复被依赖的插件，再查原来的插件；若仍未恢复，重载它并查看新原因。

## 改了代码，却还在跑旧逻辑

- **只改了书签函数**：发 `.maid reload bookmark`。它在原进程里重新加载 `bookmark` 和依赖它的插件，其他插件照常运行。新声明解析不了时，旧函数可能仍在运行；导入或启动失败时，插件也可能已不可用。看这次重载的回执和 `.maid info bookmark`，不要只看命令有没有反应。
- **想让所有插件从头加载**：发 `.maid reload` 换一个 Python 进程。若新进程启动或首次检查失败，旧进程仍可用时会接着处理命令。发 `.maid status` 看「最近一次重载失败」，修好后再发 `.maid reload`。对比前后的进程号（PID）看有没有换进程，再查加载统计，确认目标插件也加载了。
- **想让新命令能用、旧名字失效**：增删或改名后发 TeleBox 的 `.reload` 更新命令表。上面两种 Python 重载都不更新这张表。提示「尚未进入 TeleBox 插件生命周期」时，也发 `.reload`。

## 未安装、启动失败或已停止

首次安装或更新时，账号本人在 Telegram 里先发送[完整的 `.exec curl` 命令](/guide/quick-start#安装-maidbox)下载宿主，再依次发送 `.reload`、`.maid install`、`.reload`，**每一步都等成功后再发下一条**。第一次重载让新宿主生效，安装命令让宿主从 PyPI 安装同版 `maidbox`，最后一次重载注册插件命令。不能用 `.exec` 时，可从 [GitHub Releases](https://github.com/Azusa-mikan/MaidBox/releases) 手动下载 `maidbox.ts` 放入 `TeleBox/plugins/`，再执行后面三条命令。

仍不能启动时，发 `.maid status`，看「解释器」「运行时」和具体失败阶段。自定义环境或离线安装见[安装 MaidBox](/guide/quick-start#安装-maidbox)。

- **找不到默认环境或 `maidbox` 包（未安装）**：本人发 `.maid install`，缺少默认环境时宿主会用 `uv` 创建 `maidbox/.venv`。安装完成后发 `.reload`。
- **无法运行 Python 或读取运行时版本（解释器 / 读取运行时失败）**：检查 `maidbox/.venv/bin/python` 是否可执行、版本是否为 Python 3.13+。想换一个解释器，在启动 TeleBox 的环境里把 `MAIDBOX_PYTHON` 设为它的绝对路径，再重启 TeleBox。
- **宿主和 Python 包对不上（运行时校验 / 启动握手不匹配）**：先确认已用 `.reload` 加载目标版本的 `maidbox.ts`，再发 `.maid install`，完成后发 `.reload`。它按当前宿主版本安装，不会更新宿主文件。若提示已安装同版但仍不匹配，核对解释器和宿主文件来源。
- **无法准备目录或读取插件声明（目录 / 扫描）**：检查运行 TeleBox 的系统用户能否读写 `maidbox/` 和 `maidbox_plugins/`。扫描失败时，用同一解释器手动运行静态扫描查看错误。修好后发 `.reload`。
- **还在等启动或进程已退出（启动中 / 已停止）**：若显示正在检查或「自动重试」时间，等这一轮结束再查状态。若没有重试，查看退出码、终止信号和对应日志；修复运行错误后用 `.maid reload`，首次注册或刚安装完则用 `.reload`。

## 命令变慢、无响应或业务阻塞

发 `.maid status`，先区分是 Python 没有正常回应，还是旧任务占着位置不退出：

- **无响应**：宿主这次没能确认 Python 能正常接收命令。看「命令分发」旁的原因和「连续失败」次数。
- **业务阻塞**：有任务已经收到取消请求，却还占着运行名额。看「命令槽位」或「非命令槽位」列出的未退出数量和连续阻塞轮数。

定期检查连续失败 3 轮，或同类槽位连续阻塞 3 轮，宿主会尝试自动恢复。反复发 `.maid status` 不会加快这个计数。

需要手动恢复时发 `.maid reload`。恢复后若能确定问题插件，先 `.maid disable <插件 ID>`，检查回调有没有同步阻塞、无限等待或吞掉取消异常，修复后 `.maid enable <插件 ID>`。若只有部分消息或任务没处理，查看「忙碌时丢弃监听事件」和「定时任务跳过」，对照[调度与后台任务](/guide/scheduling)缩短回调或调整任务安排。

只有一次写操作报 `CALL_TIMEOUT`？先在 Telegram 确认是否已经生效，别直接重发。它和等用户回答时抛出的 `TimeoutError` 不同，见[错误处理示例](/guide/recipes#解析参数与处理错误)。

## 管理命令速查

所有命令先受 TeleBox 的命令权限约束。表中的「可代执行」指 MaidBox 允许经授权的 `sudo`，不是对任何人开放。其余操作必须由运行 TeleBox 的账号以本人身份直接发送，不能通过 `sudo` 或以频道身份发送。若提示有管理操作正在执行，等它结束后再发下一条。

| 想做什么 | 发送命令 | 可代执行 |
| --- | --- | --- |
| 查看管理命令帮助 | `.maid` | 是 |
| 检查 Python 是否响应，查解释器、加载结果和故障原因 | `.maid status` | 是 |
| 找到插件 ID，查看哪些插件已启用 | `.maid list` | 是 |
| 查看一个插件的入口文件、启用状态、失败原因和依赖 | `.maid info <插件 ID>` | 是 |
| 换一个 Python 进程，重新加载所有插件 | `.maid reload` | 否 |
| 只重载指定插件和依赖它的插件 | `.maid reload <插件 ID>` | 否 |
| 恢复已停用的插件 | `.maid enable <插件 ID>` | 否 |
| 停用插件，重启后仍停用 | `.maid disable <插件 ID>` | 否 |
| 从 PyPI 安装与当前宿主同版的 `maidbox`，完成后用 `.reload` 注册命令 | `.maid install` | 否 |
| 停止 Python 运行时，从所选解释器卸载 `maidbox` | `.maid uninstall` | 否 |

卸载会保留虚拟环境、第三方依赖、`maidbox_plugins/`、`maidbox/data/` 和 `plugins/maidbox.ts`。要移除残留的 Python 命令入口，卸载后再发一次 TeleBox 的 `.reload`；宿主文件仍在时，`.maid` 管理入口仍会保留。
