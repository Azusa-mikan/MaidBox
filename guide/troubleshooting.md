# 管理和排障

发 **`.maid status`**。先看状态与失败原因，再看「原生已注册」「可用命令」和「等待注册」：宿主能找到命令，和当前 Python 进程能执行它，是两件事。

## 根据状态处理

| 看到什么 | 下一步 |
| --- | --- |
| 找不到 `.maid` | 确认 `maidbox.ts` 在 TeleBox 的 `plugins/`，用 TeleBox 的前缀执行 `.reload` |
| 未安装 | 放入配套的 `maidbox/runtime.pyz`；若原生插件配置了发布地址，可由本人执行 `.maid install` |
| 启动失败 | 看报告的失败阶段；解释器出问题时检查 `.venv` 或 `MAIDBOX_PYTHON`，校验失败时换成同一套产物 |
| 等待注册 | 说明 Python 已加载新命令，但原生命令表没有入口；执行 TeleBox 的 `.reload` |
| 已停用 | 本轮没有加载到原处理器；检查出错文件，或在确实删除命令后执行 `.reload` 清除它 |
| 命令冲突 | 改掉 Python 命令名，再执行 `.reload` 注册新入口 |
| 业务阻塞、无响应 | 看状态里的受阻类别、探测结果和恢复进度；需要手动恢复时执行 `.maid reload` |

`.maid status` 同时检查通信和 Python 命令分发，不等于确认 TeleBox 与 Telegram 的连接正常。命令仍无反应时，先在同一会话试一个已知可用的 TeleBox 原生命令，区分宿主和 Python 插件的问题。

## 修改插件后仍在运行原来的代码

先读 `.maid reload` 的回执。新进程启动或探测失败时，只要原进程仍能服务，MaidBox 就保留它。状态会列出最近一次重载失败原因。如果只有个别文件出错，可以先修复报告里的文件；其他有效插件仍可加载。

定位具体异常时看 TeleBox 运行日志；群里的状态只显示简短原因。常见的是插件依赖装到了另一个 Python 环境、文件不在 `maidbox_plugins/` 的直属目录，或扫描时无法识别装饰器。[插件加载规则](/guide/plugins#文件什么时候会被加载)里有对应说明。

## 管理命令速查

| 命令 | 用途 |
| --- | --- |
| `.maid` | 显示帮助 |
| `.maid status` | 查状态和故障原因 |
| `.maid reload` | 只重载 Python 插件与运行时 |
| `.maid install` | 从配置的发布地址安装或更新 `runtime.pyz` |
| `.maid uninstall` | 停止 Python 运行时并移除 `runtime.pyz` |

安装、重载和卸载必须由账号本人直接执行，不允许 sudo 代执行。卸载会保留虚拟环境、Python 插件和原生 `maidbox.ts`；要从 TeleBox 命令表移除已停用的 Python 入口，再执行一次 TeleBox 的 `.reload`。
