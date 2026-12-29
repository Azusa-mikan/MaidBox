import { spawn } from "node:child_process";
import type { Api, TelegramClient } from "teleproto";
import { Raw } from "teleproto/events";
import { Plugin, type PluginRuntimeContext } from "@utils/pluginBase";
import { getPluginEntry, getPrefixes } from "@utils/pluginManager";
import { tryGetCurrentRuntime } from "@utils/runtimeAccess";
import { cronManager } from "@utils/cronManager";
import { htmlEscape } from "@utils/htmlEscape";
import * as api from "./api";
import { version } from "../package.json";
import { Files, SetupError } from "./artifact";
import { MANAGEMENT_COMMAND, brief, pluginEntry, pluginId, type ScanReport } from "./manifest";
import { Supervisor, type Action } from "./supervisor";
import { WireError } from "./transport";
import { Worker } from "./worker";

const prefix = () => getPrefixes()[0] ?? ".";
const managementCommand = () => `${prefix()}${MANAGEMENT_COMMAND}`;
const log = (message: string, error?: unknown) => {
  if (error === undefined) console.info(`[MaidBox] ${message}`);
  else console.warn(`[MaidBox] ${message}`, error);
};
const unavailable = "不可用";

export function commandText(text: string, name: string, trigger?: Api.Message, rewritten = false): string {
  const sudoPrefixes = process.env.TB_SUDO_PREFIX?.split(/\s+/).filter(Boolean);
  const prefixes = trigger && sudoPrefixes?.length ? sudoPrefixes : getPrefixes();
  const leading = prefixes.find(value => text.startsWith(value));
  const rest = text.slice(leading?.length ?? 0).trimStart();
  // TeleBox copies and normalizes text only when an alias has preset arguments.
  const words = [...rest.matchAll(/\S+/g)];
  if (!words.length) return "";
  let count = 1;
  if (!rewritten) {
    for (let length = words.length; length >= 1; length--) {
      const entry = getPluginEntry(words.slice(0, length).map(word => word[0]).join(" "));
      if (entry?.original === name) { count = length; break; }
    }
  }
  return rest.slice((words[count - 1].index ?? 0) + words[count - 1][0].length).replace(/^(?:\r\n|\s)/, "");
}

interface Differences {
  usable: number;
  pending: string[];
  inactive: string[];
  collisions: string[];
}

export class MaidBox extends Plugin {
  readonly name = "maidbox";
  readonly description = () => `Python 插件桥接器。执行 <code>${htmlEscape(managementCommand())}</code> 查看管理命令。`;
  readonly cmdHandlers: Plugin["cmdHandlers"] = Object.create(null);
  readonly listenMessageHandlerIgnoreEdited = false;
  private readonly files = new Files(process.cwd(), version);
  private registered = new Set<string>();
  private proposed = new Set<string>();
  private scan?: ScanReport;
  private bootstrapIssue?: unknown;
  private pythonVersion?: string;
  private context?: PluginRuntimeContext;
  private supervisor?: Supervisor;
  private retired = false;
  private fallbackOperation?: Action;
  private lifetime = new AbortController();
  private cleanupPromise?: Promise<void>;
  private detachAbort?: () => void;

  constructor() {
    super();
    this.cmdHandlers[MANAGEMENT_COMMAND] = (msg, trigger) => this.manage(msg, trigger);
    try { this.files.prepareSync(); }
    catch (error) { this.bootstrapIssue = new SetupError("目录", brief(error)); return; }
    try {
      const { report, pythonVersion } = this.files.scanSync();
      this.scan = report;
      this.pythonVersion = pythonVersion;
      for (const { name } of report.scan.commands) {
        this.proposed.add(name);
        const existing = getPluginEntry(name);
        if (existing && (existing.original || existing.plugin.name !== this.name)) continue;
        this.cmdHandlers[name] = (msg, trigger) => this.dispatch(name, msg, trigger);
      }
    } catch (error) { this.bootstrapIssue = error; }
  }

  setup(context: PluginRuntimeContext): void {
    if (this.retired || this.context || context.signal.aborted) return;
    this.context = context;
    for (const name of this.proposed) {
      const entry = getPluginEntry(name);
      if (entry?.plugin === this && !entry.original) this.registered.add(name);
    }
    const onAbort = () => { void this.cleanup(); };
    context.signal.addEventListener("abort", onAbort, { once: true });
    this.detachAbort = () => context.signal.removeEventListener("abort", onAbort);
    const valid = () => {
      if (this.retired || context.signal.aborted || this.context !== context) return false;
      const live = tryGetCurrentRuntime();
      return live?.generation === context.generation;
    };
    let me: Promise<api.Fields> | undefined;
    const supervisor = this.supervisor = new Supervisor(this.files, {
      valid,
      spawn: (report, callbacks) => {
        const client = tryGetCurrentRuntime()?.client as TelegramClient | undefined;
        if (!client || !valid()) throw new SetupError("启动", "TeleBox 当前客户端不可用", false);
        const child = spawn(this.files.python, ["-IBu", "-m", "telebox", this.files.plugins], {
          cwd: this.files.root,
          stdio: ["ignore", "inherit", "inherit", "pipe"],
        });
        // Track exit without leaving one permanent TeleBox disposable per local reload.
        const worker = new Worker(child, {
          ...callbacks, log, report, client, api, tmp: this.files.tmp, version,
          me: () => me ??= client.getMe().then(user => {
            const snapshot = api.snapshotMe(user);
            if (!snapshot) throw new SetupError("启动", "无法获取当前账号快照", false);
            return snapshot;
          }).catch(error => { me = undefined; throw error; }),
        });
        context.lifecycle.trackTask(worker.exit, { label: "maidbox:child" });
        return worker;
      },
      cron: (name, expression, run) => {
        const dispose = cronManager.set(name, expression, run, context.lifecycle);
        if (!cronManager.has(name)) throw new Error("无效的定时表达式");
        return dispose;
      },
      updates: run => {
        const client = tryGetCurrentRuntime()?.client as TelegramClient | undefined;
        if (!client || !valid()) throw new SetupError("监听", "TeleBox 当前客户端不可用", false);
        const raw = new Raw({});
        client.addEventHandler(run, raw);
        return context.lifecycle.trackDisposable(() => client.removeEventHandler(run, raw), { label: "maidbox:raw-updates" });
      },
      log,
    });
    supervisor.pythonVersion = this.pythonVersion;
    supervisor.begin(this.scan, this.bootstrapIssue);
  }

  private lazySetup(): void {
    if (this.retired || this.context || getPluginEntry(MANAGEMENT_COMMAND)?.plugin !== this) return;
    const runtime = tryGetCurrentRuntime() as (Partial<PluginRuntimeContext> & { context?: PluginRuntimeContext["lifecycle"] }) | null;
    if (runtime?.context && runtime.signal && runtime.generation !== undefined) {
      this.setup({ generation: runtime.generation, lifecycle: runtime.context, signal: runtime.signal });
    }
  }

  cleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.retired = true;
    this.detachAbort?.();
    this.lifetime.abort();
    return this.cleanupPromise = this.supervisor?.cleanup() ?? Promise.resolve();
  }

  listenMessageHandler = async (msg: Api.Message, options?: { isEdited?: boolean }): Promise<void> => {
    if (this.retired || api.isAccountServiceMessage(msg)) return;
    const owner = tryGetCurrentRuntime()?.meId;
    const outgoing = !!msg.out || !!owner && msg.senderId?.toString() === owner;
    await this.supervisor?.listen({ kind: "message", msg, outgoing, edited: options?.isEdited === true });
  };

  private async dispatch(name: string, msg: Api.Message, trigger?: Api.Message): Promise<void> {
    if (this.retired) return;
    this.lazySetup();
    const worker = this.supervisor?.active;
    if (!worker?.manifest) {
      await this.respond(msg, this.supervisor?.starting ? "MaidBox 正在启动" : await this.unavailableMessage());
      return;
    }
    if (!this.registered.has(name) || !worker.manifest.activeCommands.includes(name)) {
      const file = worker.scan.scan.commands.find(entry => entry.name === name)?.file ?? this.scan?.scan.commands.find(entry => entry.name === name)?.file;
      const failures = [...worker.scan.failures, ...worker.manifest.failures];
      const plugin = file && worker.manifest.plugins.find(item => item.file === pluginEntry(file));
      const reason = failures.find(item => item.file === file || plugin && item.file === plugin.file)?.reason ??
        (plugin && !plugin.enabled ? "插件未启用" : "处理器已删除或发生命令冲突");
      await this.respond(msg, `Python 命令 ${name} 已停用：${reason}`);
      return;
    }
    const rewritten = typeof Object.getOwnPropertyDescriptor(msg, "text")?.value === "string";
    try {
      await worker.dispatch({ kind: "command", command: name, msg, trigger, rewritten, args: commandText(msg.message, name, trigger, rewritten) });
    } catch (error) {
      if (error instanceof WireError && ["IPC_BUSY", "FRAME_TOO_LARGE", "IPC_CLOSED", "EVENT_TIMEOUT"].includes(error.code)) {
        if (!this.retired) await this.respond(msg, brief(error));
        return;
      }
      throw error;
    }
  }

  private async unavailableMessage(): Promise<string> {
    try {
      if (!this.supervisor?.worker && !await this.files.installedVersion()) return `MaidBox 运行时未安装。执行 ${managementCommand()} install。`;
    } catch { /* The status command reports interpreter errors. */ }
    return `MaidBox 暂不可用。执行 ${managementCommand()} status 查看原因。`;
  }

  private async respond(msg: Api.Message, text: string): Promise<void> {
    if (this.retired) return;
    if (text.length > 4000) {
      log(text);
      text = `${text.slice(0, 3900).replace(/[\uD800-\uDBFF]$/, "")}\n… 其余内容见本地日志。`;
    }
    await msg.edit({ text, formattingEntities: [] });
  }

  private help(): string {
    const cmd = managementCommand();
    return [`${cmd} install — 安装或更新运行时并准备虚拟环境`, `${cmd} status — 查看运行状态`,
      `${cmd} reload [插件 ID] — 重载 Python 或指定插件`, `${cmd} uninstall — 仅卸载桥接运行时`,
      `${cmd} list — 列出插件`, `${cmd} info <插件 ID> — 查看插件详情`, `${cmd} enable <插件 ID> — 启用插件`,
      `${cmd} disable <插件 ID> — 停用插件`].join("\n");
  }

  private async manage(msg: Api.Message, trigger?: Api.Message): Promise<void> {
    if (this.retired) return;
    const rewritten = typeof Object.getOwnPropertyDescriptor(msg, "text")?.value === "string";
    const [action, plugin, ...rest] = commandText(msg.message, MANAGEMENT_COMMAND, trigger, rewritten).trim().split(/\s+/);
    if (rest.length || (plugin && !pluginId(plugin))) { await this.respond(msg, this.help()); return; }
    if (action === "status" && !plugin) {
      await this.respond(msg, await this.status());
      return;
    }
    if (action === "list" && !plugin || action === "info" && plugin) {
      this.lazySetup();
      await this.respond(msg, this.pluginInfo(plugin));
      return;
    }
    if (!((action === "install" || action === "uninstall") && !plugin || action === "reload" ||
        (action === "enable" || action === "disable") && plugin)) {
      await this.respond(msg, this.help());
      return;
    }
    const owner = tryGetCurrentRuntime()?.meId;
    if (trigger || !msg.out || !owner || msg.senderId?.toString() !== owner) {
      await this.respond(msg, "仅允许账号本人直接执行此操作，不允许 sudo。");
      return;
    }
    const existing = this.supervisor?.operation ?? this.fallbackOperation;
    if (existing) { await this.respond(msg, `${managementCommand()} ${existing} 正在执行，请稍后再试。`); return; }
    // Local artifact operations also work when the native candidate has not been registered by TeleBox.
    if (action === "reload" || plugin) this.lazySetup();
    const supervisor = this.supervisor;
    let result: string;
    try {
      if (supervisor) result = await supervisor.change(action, plugin);
      else {
        this.fallbackOperation = action;
        try {
          if (action === "install") result = await this.files.install(this.lifetime.signal);
          else if (action === "uninstall") result = await this.files.uninstall(this.lifetime.signal) ? "removed" : "missing";
          else result = "native-reload";
        } finally { this.fallbackOperation = undefined; }
      }
    } catch (error) {
      const reason = brief(error);
      log(`管理操作 ${action} 失败`, error);
      await this.respond(msg, `${error instanceof SetupError ? error.stage : action}：${reason}\n` +
        (action === "uninstall" ? `解释器：${this.files.python}` : `执行 ${managementCommand()} status 查看详情。`));
      return;
    }
    const native = `${prefix()}reload`;
    const bridge = managementCommand();
    switch (result) {
      case "installed": await this.respond(msg, `已安装 Python 运行时。执行 ${native} 注册命令。`); break;
      case "updated": await this.respond(msg, `已更新 Python 运行时。执行 ${native} 注册命令。`); break;
      case "unchanged": await this.respond(msg, `配套 Python 运行时已安装。首次注册命令请执行 ${native}。`); break;
      case "removed": await this.respond(msg, `已卸载 Python 运行时，保留插件及环境。执行 ${native} 可移除旧命令入口。`); break;
      case "missing": await this.respond(msg, "MaidBox 尚未安装。"); break;
      case "probing": await this.respond(msg, `Python 已启动，等待健康检查通过。执行 ${bridge} status 查看进度。`); break;
      case "native-reload": await this.respond(msg, `尚未进入 TeleBox 插件生命周期，请执行 ${native}。`); break;
      case "switched": await this.respond(msg, ["MaidBox 重载完成", ...this.stats()].join("\n")); break;
      case "plugin-changed": await this.respond(msg, [this.pluginInfo(plugin), ...this.stats()].join("\n")); break;
    }
  }

  private pluginInfo(id?: string): string {
    const plugins = this.supervisor?.worker?.manifest?.plugins;
    if (!plugins) return `插件清单暂不可用。执行 ${managementCommand()} status 查看原因。`;
    if (!id) return plugins.length ? ["MaidBox 插件", ...plugins.map(plugin =>
      `${plugin.id} — ${plugin.status ? brief(plugin.status) : plugin.enabled ? "已启用" : "未启用"}${plugin.name ? ` · ${brief(plugin.name)}` : ""}`)].join("\n") :
      "没有发现 Python 插件。";
    const plugin = plugins.find(row => row.id === id);
    if (!plugin) return `没有找到插件 ${id}。`;
    return [`插件：${plugin.name ? `${brief(plugin.name)} (${id})` : id}`, `入口：${plugin.file}`,
      `状态：${plugin.enabled ? "已启用" : "未启用"}${plugin.reason ? `（${brief(plugin.reason)}）` : ""}`,
      ...(plugin.version ? [`版本：${brief(plugin.version)}`] : []), ...(plugin.author ? [`作者：${brief(plugin.author)}`] : []),
      ...Object.entries(plugin.dependencies ?? {}).map(([dependency, constraint]) => `依赖：${dependency}${constraint ? ` ${brief(constraint)}` : ""}`),
      ...(plugin.description ? [brief(plugin.description)] : [])].join("\n");
  }

  private differences(activeCommands?: string[]): Differences {
    const usable = activeCommands?.filter(name => this.registered.has(name) && getPluginEntry(name)?.plugin === this && !getPluginEntry(name)?.original).length ?? 0;
    const pending: string[] = [], inactive: string[] = [], collisions = new Set<string>();
    for (const name of activeCommands ?? this.proposed) {
      const entry = getPluginEntry(name);
      if (entry && (entry.plugin !== this || entry.original)) collisions.add(name);
      else if (activeCommands && !this.registered.has(name) && !entry) pending.push(name);
    }
    if (activeCommands) for (const name of this.registered) if (!activeCommands.includes(name)) inactive.push(name);
    return { usable, pending: pending.sort(), inactive: inactive.sort(), collisions: Array.from(collisions).sort() };
  }

  private stats(): string[] {
    const worker = this.supervisor?.worker;
    const manifest = worker?.serving ? worker.manifest : undefined;
    const health = this.supervisor?.health;
    const { usable, pending, inactive, collisions } = this.differences(manifest?.activeCommands);
    const failures = manifest && worker ? [...worker.scan.failures, ...manifest.failures] : [];
    const fileErrors = new Set(failures.map(item => pluginEntry(item.file)));
    const displayFailures = [...failures, ...(health?.cronErrors ?? [])];
    const result = [
      `加载成功：${manifest?.loadedFiles.length ?? unavailable}，失败：${manifest ? fileErrors.size : unavailable}`,
      `原生已注册：${this.registered.size}，可用命令：${manifest ? usable : unavailable}，消息监听器：${manifest?.listeners.length ?? unavailable}，定时任务：${manifest ? health?.stopCron.size ?? 0 : unavailable}`,
    ];
    if (pending.length) result.push(`等待注册：${pending.join("、")}`);
    if (inactive.length) result.push(`已停用：${inactive.map(name => {
      const file = worker?.scan.scan.commands.find(command => command.name === name)?.file ?? this.scan?.scan.commands.find(command => command.name === name)?.file;
      const entry = file && pluginEntry(file);
      const plugin = entry && manifest?.plugins.find(item => item.file === entry);
      const reason = entry && fileErrors.has(entry) ? "加载失败" : plugin && !plugin.enabled ? "插件未启用" : "处理器已删除或冲突";
      return `${name}（${reason}）`;
    }).join("、")}`);
    if (collisions.length) result.push(`命令冲突：${collisions.join("、")}；请先改名。`);
    if (pending.length || inactive.some(name => !worker?.scan.scan.commands.some(row => row.name === name))) {
      result.push(`执行 ${prefix()}reload 同步 TeleBox 命令表。`);
    }
    const shown = new Set<string>();
    for (const { file, handler, reason } of displayFailures) {
      const line = `${file}${handler ? `:${handler}` : ""}：${reason}`;
      if (shown.has(line)) continue;
      shown.add(line);
      result.push(line);
    }
    return result;
  }

  private async status(): Promise<string> {
    const controller = this.supervisor;
    const probe = await controller?.probeStatus();
    let installed: string | undefined, packageError: string | undefined;
    try { installed = await this.files.installedVersion(); }
    catch (error) { packageError = brief(error); }
    const mismatch = installed && installed !== version;
    const worker = controller?.worker;
    const health = controller?.health;
    const realtime = probe?.worker === worker ? probe?.probe : undefined;
    const checking = realtime ?? health?.probe;
    const issue = controller?.problem ?? (this.bootstrapIssue instanceof SetupError && !controller ?
      { stage: this.bootstrapIssue.stage, reason: brief(this.bootstrapIssue) } : undefined);
    const problem = installed === version && (issue?.stage === "未安装" || issue?.stage === "运行时校验") ? undefined : issue;
    const stuck = health && (health.stuck.command || health.stuck.other);
    let state: string;
    if (!worker && !installed && !packageError) state = "未安装";
    else if (controller?.starting) state = "启动中";
    else if (worker && checking && !checking.ok) state = "无响应";
    else if (worker?.serving && stuck) state = "业务阻塞";
    else if (worker?.serving) state = "运行中";
    else if (packageError || mismatch || (problem && problem.stage !== "运行")) state = "启动失败";
    else state = "已停止";
    const manifest = worker?.manifest;
    const exit = controller?.lastExit;
    const bridge = managementCommand();
    const summary = ["MaidBox 运行状态", `状态：${state}`, `版本：${manifest?.runtime_version ?? unavailable}`,
      `PID：${worker?.child.pid ?? unavailable}，运行时间：${worker ? `${Math.floor((Date.now() - worker.started) / 1000)} 秒` : unavailable}`,
      `内存占用 (RSS)：${checking?.rss === undefined ? unavailable : `${(checking.rss / 1048576).toFixed(1)} MiB`}`,
      `Python：${manifest?.python_version ?? controller?.pythonVersion ?? this.pythonVersion ?? unavailable}`, `解释器：${this.files.python}`,
      `运行时：${installed ? `maidbox==${installed}` : unavailable}`, `插件目录：${this.files.plugins}`,
      ...this.stats(),
      `IPC 往返延迟：${checking?.ping === undefined ? unavailable : `${checking.ping.toFixed(2)} ms`}，命令分发：${checking ? checking.ok ? "正常" : checking.reason ?? "无响应" : unavailable}`,
      `最近定期检查：${health?.checked === undefined ? unavailable : `${Math.max(0, Math.floor((Date.now() - health.checked) / 1000))} 秒前`}，连续失败：${health ? `${health.failures}/3` : unavailable}`,
      `执行中任务：${checking?.tasks ?? unavailable}，待响应请求：${checking?.calls ?? unavailable}`,
    ];
    if (manifest && manifest.python_path !== this.files.python) summary.push(`Python 上报路径：${manifest.python_path}`);
    if (stuck && health) for (const [key, label] of [["command", "命令"], ["other", "非命令"]] as const) {
      if (health.stuck[key]) summary.push(`${label}槽位：${health.stuck[key]} 个已取消未退出；连续 ${health.blocked[key]}/3 轮阻塞`);
    }
    if (controller?.drops) summary.push(`忙碌时丢弃监听事件：${controller.drops}`);
    if (worker?.serving && manifest?.updates?.length) summary.push(`Telegram 更新订阅：${manifest.updates.join("、")}`);
    if (controller && Object.keys(controller.cronSkips).length) summary.push(`定时任务跳过：${Object.entries(controller.cronSkips).map(([reason, count]) => `${reason}=${count}`).join("、")}`);
    const operation = controller?.operation ?? this.fallbackOperation;
    if (operation) summary.push(`管理操作进行中：${operation}`);
    if (controller?.reloadIssue) summary.push(`最近一次重载失败：${controller.reloadIssue}`);
    if (problem) summary.push(`${problem.stage}：${problem.reason}`);
    if (exit && !worker) summary.push(`退出码：${exit.code ?? unavailable}，终止信号：${exit.signal ?? unavailable}`);
    if (controller?.retryAt !== undefined) summary.push(`自动重试：${new Date(controller.retryAt).toISOString()}`);
    if (packageError && problem?.reason !== packageError) summary.push(`读取运行时失败：${packageError}`);
    if (problem?.stage === "目录") summary.push("请检查运行时和插件目录的读写权限，再重载。");
    if (mismatch || problem?.stage === "启动握手" && /不匹配/.test(problem.reason)) summary.push(`执行 ${bridge} install 安装 maidbox==${version}。`);
    else if (state === "未安装") summary.push(`执行 ${bridge} install。`);
    else if (problem?.stage === "解释器") summary.push(`请执行 ${bridge} install 自动创建 maidbox/.venv，或设置 MAIDBOX_PYTHON 为 Python 3.13+ 的绝对路径后重载。`);
    else if (state === "已停止" && !controller?.retryAt) summary.push(`首次注册命令请执行 ${prefix()}reload。`);
    else if (state === "无响应") summary.push(`可执行 ${bridge} reload 手动恢复。`);
    return summary.join("\n");
  }
}

export default new MaidBox();
