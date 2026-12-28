# 工作原理

MaidBox 由两个进程和一层事件作用域组成。

## 双进程结构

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
      <li>每 5s 探活 / 自动恢复</li>
    </ol>
  </div>

  <div class="mb-node mb-node-py">
    <div class="mb-node-title">python -m telebox（Python 子进程）</div>
    <div class="mb-node-sub"><code>maidbox_plugins/*.py</code></div>
    <ul>
      <li>执行 <code>@command</code> / <code>@listen</code></li>
      <li>执行 <code>@cron</code> 定时任务</li>
      <li>调用第三方 Python 库</li>
    </ul>
  </div>
</div>

### 重载命令的区别

| 改动内容 | 命令 | 原因 |
| --- | --- | --- |
| 修改已有命令的函数体，或增删改 `@listen` / `@cron` | `.maid reload` | 只重启 Python 子进程；新进程探活失败时保留旧进程 |
| 新增、改名或删除 `@command` | `.reload` | 重建 TeleBox 运行时与 Telegram 客户端，同步原生命令表（否则会显示「等待注册」或「已停用」） |
| 替换 `plugins/maidbox.ts` | `.reload` | 需要重载 Node.js 宿主插件 |

::: tip 全局变量
切换 Python 子进程后，模块里的全局变量会重新初始化。需要持久化的数据写入文件或数据库。
:::

### 并发与故障隔离

宿主限制总并发槽位为 16（其中非命令槽位 12），单次事件超时 60 秒，每 5 秒向 Python 进程探测一次健康状态。若无响应或取消后的任务连续 3 轮未退出，宿主会回收并按退避策略重启子进程。槽位占满时新来的监听事件会被丢弃（可在 `.maid status` 查看计数）。

## 事件作用域

每次触发（命令、收到的消息或定时任务）会创建独立的事件作用域，函数结束时销毁：

<div class="mb-flow">
  <div class="mb-step">
    <div class="mb-step-num">1</div>
    <div class="mb-step-body">
      <div class="mb-step-title">触发事件（命令 / 来信 / 定时任务）</div>
      <div class="mb-step-desc">宿主为本次触发分配独立的临时引用表和临时下载目录。</div>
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
      <div class="mb-step-title">执行你的 <code>async def</code> 处理函数</div>
      <div class="mb-step-desc"><code>msg.text</code>、<code>msg.chat.id</code> 等快照字段随时可读；<code>msg.edit()</code>、<code>msg.download()</code>、<code>client.send_message()</code> 都在此刻有效。</div>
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
      <div class="mb-step-title">函数返回，或满 60 秒超时取消</div>
      <div class="mb-step-desc">清空引用表并自动删除临时下载文件。此后调用旧 <code>msg</code> 方法抛 <code>INVALID_REF</code>，脱离函数的后台任务调 <code>client</code> 抛 <code>EVENT_CLOSED</code>。</div>
    </div>
  </div>
</div>

限制事件作用域是为了避免消息代理长期滞留内存、及时清理下载的临时文件，并防止热重载时旧事件操作新进程。

- 跨事件操作同一条消息时，只保存 `msg.chat.id` 和 `msg.id`，下次用 `await client.get_messages(chat_id, message_id)` 重新获取。
- 需要保留 `await msg.download()` 的文件时，在函数返回前复制到自己的目录。
- 同一事件内可以用 `asyncio.gather()` 并发操作，在函数返回前 `await` 完即可。

## 静态扫描与导入

启动或重载分两阶段读取 `maidbox_plugins/`：

1. **静态扫描（AST）**：不执行代码，只读取直属 `.py` 文件（跳过 `_` 开头的文件和符号链接）顶层带 `@command` / `@listen` / `@cron` 的 `async def` 函数，生成声明清单供 Node.js 注册命令。
2. **正式导入**：执行模块并校验声明与实际函数是否一致。单个文件导入失败（语法错、`pip_install` 失败或运行报错）只停用该文件，不影响其他插件。

因此装饰器须使用原名，命令名和 cron 表达式须为字符串字面量，辅助模块以 `_` 开头命名。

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
