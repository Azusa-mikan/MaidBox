# 工作原理

排查命令不响应时，先区分三件事：TeleBox 有没有注册入口，Python 有没有激活处理器，这次调用的事件是否仍有效。用 `.maid status` 对照下面的阶段，完整异常看 TeleBox 的标准输出和错误日志。示例用默认前缀 `.`，改过前缀的实例请替换成实际值。

## 双进程结构

收到一条插件命令时，TeleBox 先认出命令名，把参数和当时的消息内容交给 Python。处理器要编辑这条消息，Python 再把请求发回 TeleBox，由它调用 Telegram 并返回结果。

<div class="mb-arch">
  <div class="mb-node">
    <div class="mb-node-title">TeleBox（Node.js 主进程）</div>
    <div class="mb-node-sub"><code>plugins/maidbox.ts</code></div>
    <ul>
      <li>持有 Telegram 登录会话</li>
      <li>管理命令前缀、别名、<code>sudo</code></li>
      <li>维护原生命令表与定时调度</li>
    </ul>
  </div>

  <div class="mb-link" aria-hidden="true">
    <div class="mb-link-badge">Unix IPC Socket</div>
    <svg class="mb-arrow" viewBox="0 0 120 20" fill="none">
      <line x1="8" y1="10" x2="112" y2="10" stroke="currentColor" stroke-width="2" />
      <polyline points="16,4 8,10 16,16" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      <polyline points="104,4 112,10 104,16" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
    <div class="mb-link-note">JSON 帧（上限 1 MiB）</div>
    <ol class="mb-link-list">
      <li>转发事件 / 参数 / 快照</li>
      <li>代调 Telegram API 并回传</li>
      <li>每 5 秒探活，按需恢复</li>
    </ol>
  </div>

  <div class="mb-node mb-node-py">
    <div class="mb-node-title">python -m telebox（Python 子进程）</div>
    <div class="mb-node-sub"><code>maidbox_plugins/</code></div>
    <ul>
      <li>执行 <code>@listener</code> 命令与监听器</li>
      <li>执行 <code>@cron</code> 与动态调度任务</li>
      <li>管理插件生命周期与服务</li>
    </ul>
  </div>
</div>

排查两边有没有收到请求，从宿主入口 `host/maidbox.ts` 跟到 `host/worker.ts` 和 Python 的 `telebox/_runtime.py`。两边通过子进程的文件描述符 3 交换数据（IPC），标准输出和错误输出留给日志。为区分相邻的两条消息，`host/transport.ts` 在每帧开头用 4 字节标出 UTF-8 JSON 正文的字节数。每帧正文最多 1 MiB。

## 静态索引与正式加载

`.maid status` 里的「原生已注册」统计 TeleBox 为 Python 命令保留了多少入口，「可用命令」只算其中仍归 MaidBox 所有、Python 也有活跃处理器的命令。两个数不一致时，按启动顺序查：

1. **选出运行插件的 Python。** 宿主先保留 `maid` 管理入口，再由 `host/artifact.ts` 检查目录、解释器和已安装的 `maidbox` 版本。默认使用 `maidbox/.venv/bin/python`。要换环境，把 `MAIDBOX_PYTHON` 设为解释器的绝对路径，宿主只会用这个路径。要求 Python 3.13+，包版本与宿主一致。
2. **让 TeleBox 认出哪些词是命令。** `telebox/_scan.py` 只分析源码结构（AST），不执行插件顶层代码。宿主根据声明向 TeleBox 注册命令，再确认哪些入口实际归 MaidBox 所有。与别名或其他插件重名时，查看「命令冲突」。
3. **加载命令对应的处理器。** 宿主启动 `python -IBu -m telebox`，传入插件目录，通过 `init` 发送协议和运行时版本、扫描清单等。Python 校验后由 `telebox/_registry.py` 加载插件，返回 `ready`。单文件直接导入；包从 `__init__.py` 开始，扫描到的子模块若没被导入，处理器不会生效。导入失败也会影响依赖该插件的其他插件。
4. **确认 Python 能响应后再交给它处理业务。** `ready` 只表示握手已到达加载结果这一步。`host/supervisor.ts` 探测成功并选定进程后才请求激活。Python 执行 `@on_load()`，宿主再按活跃清单同步静态定时任务和 Telegram 更新订阅。

### 复现扫描结果

要区分「没扫到声明」和「扫到了但没加载」，可以单独打印扫描清单。在 TeleBox 根目录用 `.maid status` 显示的解释器运行，以下以默认环境为例：

```sh
maidbox/.venv/bin/python -IB -m telebox --scan maidbox_plugins
```

在输出的 JSON 里，先看 `failures` 报了哪些错误，再从 `files` 和 `plugins` 确认文件与插件入口。查命令看 `commands`，例如 `hello.py` 声明了 `hello` 命令，就在这里找对应的名称、文件、处理器和说明。查消息监听器和定时任务分别看 `listeners`、`cronTasks`。这条命令不启动服务、不安装插件依赖，也不注册命令。

- 清单没有声明：查[包入口与依赖](/guide/plugins)和[监听器声明](/reference/filters)。
- 清单有声明、状态显示「已停用」：原生入口还在，Python 已无活跃处理器。用 `.maid info <插件 ID>` 查启用状态、依赖和导入错误。
- 状态显示「等待注册」：Python 已有处理器，TeleBox 尚无入口。用 `.reload` 更新命令表。

## 重载命令的区别

| 改动或故障 | 命令 | 更换范围 |
| --- | --- | --- |
| 修改已有处理器、监听器或定时任务 | `.maid reload <插件 ID>` | 在健康的 Python 进程内重载目标和受影响的依赖者，同步活跃清单 |
| 需要替换整个运行时或恢复无响应进程 | `.maid reload` | 重新扫描并启动 Python 子进程，模块全局变量重新初始化 |
| 增删、改名命令或替换 `plugins/maidbox.ts` | `.reload` | TeleBox 重新加载宿主并重建原生命令表 |

要确认重载后跑的是不是旧代码，比较 `.maid status` 中重载前后的进程号（PID），再看「最近一次重载失败」。局部重载不换进程，整进程重载成功后会换 PID。两种 Python 重载都不重建原生命令表。

执行 `.maid reload` 时，宿主按原进程的状态决定能否先试跑新进程：

- **原进程健康**：先让新进程加载插件并接受首次探测。新进程启动或首次探测失败，或有加载错误且没有可用处理器时，原进程只要仍健康就继续服务。部分插件失败但仍有处理器时，宿主仍可能切换。宿主确认原进程退出后才激活新进程；一旦开始回收原进程，就不保证能切回去。
- **无健康进程**：先回收旧进程，无法确认退出就不再启动。新进程首次探测没成功时可继续等待定期检查，此时还不能分发业务。

## 事件作用域

处理器返回后，为什么还能读 `msg.text`，却不能再用这个 `msg` 编辑消息？文字是 Python 已经收到的快照，编辑则要靠宿主找到原消息。宿主只在本次事件内保留这份对应关系，这就是事件作用域。命令、消息监听、Telegram 更新、生命周期钩子和每次任务调度都有作用域，即便 PID 相同也不能跨事件复用旧消息的对象引用。

<div class="mb-flow">
  <div class="mb-step">
    <div class="mb-step-num">1</div>
    <div class="mb-step-body">
      <div class="mb-step-title">触发事件（命令 / 消息 / 定时任务等）</div>
      <div class="mb-step-desc">宿主为本次触发分配独立的引用表；仅在需要时创建临时目录。</div>
    </div>
  </div>
  <div class="mb-step-arrow" aria-hidden="true">
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none">
      <line x1="12" y1="3" x2="12" y2="19" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
      <polyline points="7,14 12,19 17,14" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  </div>
  <div class="mb-step mb-step-active">
    <div class="mb-step-num">2</div>
    <div class="mb-step-body">
      <div class="mb-step-title">Python 执行异步处理器</div>
      <div class="mb-step-desc">读取 <code>msg.text</code> 等快照字段不走 IPC。编辑、下载或显式查询回复时，宿主按事件校验引用，再代调 Telegram。</div>
    </div>
  </div>
  <div class="mb-step-arrow" aria-hidden="true">
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none">
      <line x1="12" y1="3" x2="12" y2="19" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
      <polyline points="7,14 12,19 17,14" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  </div>
  <div class="mb-step mb-step-end">
    <div class="mb-step-num">3</div>
    <div class="mb-step-body">
      <div class="mb-step-title">事件结束或被取消</div>
      <div class="mb-step-desc">宿主撤销引用并回收临时资源；旧快照仍可读，但不能再用它调用 Telegram。默认持久下载的文件不会随事件删除。</div>
    </div>
  </div>
</div>

`host/worker.ts` 结束事件时会关闭会话流、取消未完成调用、释放分页状态并清空引用。取消不等于 Python 协程已退出，临时文件的清理也可能晚于引用失效。

- **当前事件找不到这个对象**（`INVALID_REF`）：检查是否把旧事件绑定的 `Message` 或 Raw 句柄交给了后台任务。跨事件应保留消息 ID 和对话 ID，在新事件重新查询，见 [Client 与消息方法](/reference/sdk)和 [Raw API](/reference/raw-api)。
- **调用所属的事件已经结束**（`EVENT_CLOSED`）：检查回调是否已返回、超时或因重载被取消。并发操作要在事件内等完；需要独立事件时见[生命周期与调度](/guide/scheduling)。跨重载保存数据见[插件服务与配置](/guide/services)。

## 并发与故障隔离

**Python 还能收到请求、执行命令吗？** `.maid status` 的「IPC 往返延迟」反映宿主发出 `ping` 到收到回应花了多久，「命令分发」还要看 Python 能否执行一条内部命令。宿主每 5 秒同时做这两项探测，最多等 2 秒。写入阻塞表示请求还没写完，IPC 无响应表示没收到 `ping` 的回应，仅命令探测超时表示收到了回应但内部命令没按时成功。检查是否有同步操作长时间阻塞事件循环。手动查状态不推进定期检查的失败计数，也不验证 Telegram 网络连接。

**为什么还在运行却漏掉消息或任务？** 看状态里的「忙碌时丢弃监听事件」和「定时任务跳过」。每个进程最多并发 16 个业务事件，其中非命令最多 12 个。满额时可能返回 `IPC_BUSY`、丢弃监听事件或跳过定时任务。同一静态任务上次未退出也会跳过。普通命令默认没有总时限，单次调用仍受超时控制；消息、更新、定时和后台事件默认限时 60 秒。

**什么时候会自动重启？** 「连续失败」统计最近连续多少轮定期探测失败；「命令槽位」或「非命令槽位」的阻塞计数表示已取消的事件仍未退出，导致同类新事件无法执行。任一项连续达到 3 轮，宿主就会回收进程并逐步延长重试间隔。单纯忙碌不会触发这条规则。解释器或版本不符等需要人工处理的错误，先按[管理和排障](/guide/troubleshooting)修正环境。

**遇到超限能直接重试吗？** `FRAME_TOO_LARGE` 表示帧正文超限；`RESULT_TOO_LARGE` 则表示操作已经执行，但结果无法回传。后者先确认 Telegram 端的实际结果，避免重试造成重复发送。

<style>
.mb-arch {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(140px, 0.85fr) minmax(0, 1fr);
  gap: 12px;
  align-items: stretch;
  margin: 20px 0 24px;
}

.mb-node {
  border: 1px solid var(--vp-c-divider);
  border-top: 3px solid var(--vp-c-brand-1);
  border-radius: 10px;
  background: var(--vp-c-bg-soft);
  padding: 14px 16px;
}

.mb-node-py {
  border-top-color: var(--vp-c-tip-1, var(--vp-c-brand-2));
}

.mb-node-title {
  font-size: 14px;
  font-weight: 700;
  color: var(--vp-c-text-1);
  line-height: 1.4;
}

.mb-node-sub {
  margin: 4px 0 10px;
  font-size: 12px;
}

.mb-node ul {
  margin: 0;
  padding-left: 18px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--vp-c-text-2);
}

.mb-node li {
  margin: 0;
}

.mb-link {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: 6px;
  padding: 10px 6px;
  text-align: center;
  color: var(--vp-c-brand-1);
}

.mb-link-badge {
  font-size: 12px;
  font-weight: 600;
  padding: 2px 10px;
  border-radius: 999px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.mb-arrow {
  width: 100%;
  max-width: 120px;
  height: 20px;
}

.mb-link-note {
  font-size: 12px;
  color: var(--vp-c-text-2);
}

.mb-link-list {
  margin: 4px 0 0;
  padding-left: 18px;
  text-align: left;
  font-size: 12px;
  line-height: 1.55;
  color: var(--vp-c-text-2);
}

.mb-link-list li {
  margin: 0;
}

.mb-flow {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 20px 0 24px;
}

.mb-step {
  display: flex;
  gap: 14px;
  align-items: flex-start;
  padding: 14px 16px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 10px;
  background: var(--vp-c-bg-soft);
}

.mb-step-active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}

.mb-step-end {
  border-color: var(--vp-c-warning-1, var(--vp-c-divider));
}

.mb-step-num {
  flex: 0 0 26px;
  height: 26px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  font-weight: 700;
  background: var(--vp-c-brand-1);
  color: var(--vp-c-white, #fff);
}

.mb-step-end .mb-step-num {
  background: var(--vp-c-warning-1, #d97706);
}

.mb-step-title {
  font-size: 14px;
  font-weight: 700;
  color: var(--vp-c-text-1);
  line-height: 1.4;
}

.mb-step-desc {
  margin-top: 4px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

.mb-step-arrow {
  display: flex;
  justify-content: center;
  color: var(--vp-c-text-3);
  line-height: 0;
}

@media (max-width: 720px) {
  .mb-arch {
    grid-template-columns: 1fr;
  }

  .mb-arrow {
    transform: rotate(90deg);
    width: 36px;
    margin: 4px 0;
  }
}
</style>
