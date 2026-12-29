import { performance } from "node:perf_hooks";
import type { Files } from "./artifact";
import { SetupError } from "./artifact";
import { brief, cronFile, cronHandler, type Failure, type ScanReport } from "./manifest";
import { clearOrphans, startupFailure, type PluginAction, type Probe, type Request, type Worker, type WorkerOptions } from "./worker";
import { WireError } from "./transport";

const INTERVAL = 5_000;
const THRESHOLD = 3;
const STABLE_MS = 60_000;
export type Action = "install" | "uninstall" | PluginAction;
export interface SupervisorHost {
  valid(): boolean;
  spawn(report: ScanReport, callbacks: Pick<WorkerOptions, "onExit" | "onFault">): Worker;
  cron(id: string, expression: string, run: () => void): () => void | Promise<void>;
  updates(run: (update: unknown) => void): () => void | Promise<void>;
  log(message: string, error?: unknown): void;
}
interface Serving {
  worker: Worker;
  timer: NodeJS.Timeout;
  stopCron: Map<string, { expression: string; token: symbol; dispose: () => void | Promise<void> }>;
  cronErrors: Failure[];
  stopUpdates?: { token: symbol; dispose: () => void | Promise<void> };
  activated: boolean;
  activating?: Promise<void>;
  disposing?: Promise<void>;
  probe?: Probe;
  checked?: number;
  failures: number;
  stuck: { command: number; other: number };
  blocked: { command: number; other: number };
  stable?: number;
}

// TeleBox can purge this module while a previous generation is still awaiting child exit.
const ownersKey = Symbol.for("telebox.maidbox.worker-owners.v1");
const processState = process as typeof process & { [ownersKey]?: Map<string, Set<Worker>> };
const owners = processState[ownersKey] ??= new Map<string, Set<Worker>>();

export class RecoveryBackoff {
  private attempts = 0;
  next(): number {
    const delay = this.attempts ? Math.min(300_000, 5_000 * 2 ** Math.min(6, this.attempts - 1)) : 0;
    this.attempts++;
    return delay;
  }
  reset(): void { this.attempts = 0; }
}

export class Supervisor {
  private abort = new AbortController();
  private current?: Worker;
  private candidate?: Worker;
  private service?: Serving;
  private recovery?: AbortController;
  private wantsRestart = false;
  private retry?: NodeJS.Timeout;
  private terminal = false;
  private paused = false;
  private backoff = new RecoveryBackoff();
  private cleanupPromise?: Promise<void>;
  private retirements = new WeakMap<Worker, Promise<boolean>>();
  private work?: Action;
  private workDone?: Promise<unknown>;
  private offSince?: number;
  private exits?: { code?: number | null; signal?: string | null };
  retryAt?: number;
  problem?: { stage: string; reason: string };
  reloadIssue?: string;
  pythonVersion?: string;
  drops = 0;
  cronSkips: Record<string, number> = Object.create(null);

  constructor(readonly files: Files, private host: SupervisorHost) {}

  get operation(): Action | undefined { return this.work; }
  get worker(): Worker | undefined { return this.current && !this.current.exited ? this.current : undefined; }
  get active(): Worker | undefined {
    const worker = this.worker;
    return this.valid() && worker?.serving && this.service?.probe?.ok ? worker : undefined;
  }
  get health(): Readonly<Serving> | undefined { return this.service; }
  get lastExit(): Readonly<{ code?: number | null; signal?: string | null }> | undefined { return this.exits; }
  get starting(): boolean {
    return !!this.worker && !this.worker.stopping && !this.worker.serving && (!this.service?.probe || !!this.service.activating);
  }

  private valid(): boolean { return !this.abort.signal.aborted && this.host.valid(); }

  private record(error: unknown, stage = "启动"): void {
    const fault = error instanceof SetupError ? error : new SetupError(stage, brief(error), false);
    this.problem = { stage: fault.stage, reason: brief(fault) };
    this.terminal = fault.terminal;
  }

  begin(report?: ScanReport, failure?: unknown): void {
    if (!this.valid()) return;
    void clearOrphans(this.files.tmp).catch(error => this.host.log("清理遗留临时目录失败", error));
    if (!report) {
      this.record(failure);
      if (!this.terminal) this.requestRecovery();
      return;
    }
    try {
      const worker = this.current = this.spawn(report);
      void this.watchInitial(worker);
    } catch (error) {
      this.record(error);
      this.requestRecovery();
    }
  }

  private spawn(report: ScanReport): Worker {
    if (!this.valid()) throw new SetupError("停止", "宿主生命周期已结束");
    let owned = owners.get(this.files.runtimeDir);
    if (!owned) owners.set(this.files.runtimeDir, owned = new Set());
    for (const worker of owned) {
      if (worker.exited) owned.delete(worker);
      else if (worker !== this.current) throw new SetupError("回收", "上一代 Python 进程尚未确认退出", false);
    }
    const worker = this.host.spawn(report, {
      onFault: (source, error) => this.fault(source, error),
      onExit: source => {
        owned.delete(source);
        if (!owned.size && owners.get(this.files.runtimeDir) === owned) owners.delete(this.files.runtimeDir);
        if (this.current === source) this.exits = { code: source.exitCode, signal: source.exitSignal };
      },
    });
    owned.add(worker);
    // A synchronous init-queue failure may close the wire before its first consumer awaits it.
    void worker.ready.catch(() => {});
    return worker;
  }

  private async watchInitial(worker: Worker): Promise<void> {
    try {
      await worker.ready;
      if (!this.valid() || this.current !== worker || worker.stopping || !worker.transport.open) return;
      this.checks(worker);
      await this.check(worker, true);
    } catch (error) {
      if (!this.valid() || this.current !== worker || worker.stopping) return;
      this.record(startupFailure(error));
      void worker.stop();
      this.requestRecovery();
    }
  }

  private fault(worker: Worker, error: Error): void {
    if (worker !== this.current || !this.valid()) return;
    if (!worker.manifest) return; // watchInitial/reload owns handshake diagnostics.
    this.record(error, this.service?.activated ? "运行" : "首次探测");
    this.retire(worker);
    this.requestRecovery();
  }

  private checks(worker: Worker): Serving {
    const service: Serving = {
      worker, timer: setInterval(() => { void this.check(worker, true); }, INTERVAL),
      stopCron: new Map(), cronErrors: [], activated: false, failures: 0, stuck: { command: 0, other: 0 }, blocked: { command: 0, other: 0 },
    };
    this.service = service;
    return service;
  }

  private async check(worker: Worker, periodic: boolean): Promise<Probe | undefined> {
    const service = this.service;
    if (!this.valid() || service?.worker !== worker || worker.stopping) return;
    const probe = await worker.probe();
    if (!this.valid() || this.service !== service || worker.stopping) return;
    if (!periodic) return probe;
    service.probe = probe;
    worker.healthy = probe.ok;
    service.checked = Date.now();
    service.failures = probe.ok ? 0 : service.failures + 1;
    service.stuck = worker.capacity();
    for (const key of ["command", "other"] as const) service.blocked[key] = service.stuck[key] ? service.blocked[key] + 1 : 0;
    if (service.failures >= THRESHOLD || service.blocked.command >= THRESHOLD || service.blocked.other >= THRESHOLD) {
      this.record(probe.ok ? new Error(`取消后未退出（${service.blocked.command >= THRESHOLD ? "命令" : "非命令"}）`) : new Error(probe.reason), "运行");
      this.retire(worker);
      this.requestRecovery();
      return probe;
    }
    if (probe.ok && !service.activated && !service.activating) {
      try { await this.activate(service); }
      catch (error) { if (this.service === service) this.fault(worker, error instanceof Error ? error : new Error(brief(error))); }
    }
    if (probe.ok && !service.stuck.command && !service.stuck.other) {
      service.stable ??= performance.now();
      if (performance.now() - service.stable >= STABLE_MS) this.backoff.reset();
    } else service.stable = undefined;
    return probe;
  }

  async probeStatus(): Promise<{ worker: Worker; probe?: Probe } | undefined> {
    const worker = this.worker;
    if (!worker) return;
    const probe = await (this.service?.worker === worker ? this.check(worker, false) :
      worker.manifest && !worker.stopping ? worker.probe() : undefined);
    return worker === this.worker ? { worker, probe } : undefined;
  }

  private activate(service: Serving): Promise<void> {
    const { worker } = service;
    const activate = async () => {
      await worker.activate();
      if (!this.valid() || this.service !== service || this.current !== worker || !worker.transport.open || worker.stopping) {
        throw new SetupError("激活", "Python 不再是选定的进程", false);
      }
      service.activated = true;
      this.problem = undefined;
      this.terminal = false;
      this.reloadIssue = undefined;
      if (this.offSince !== undefined) {
        this.host.log(`恢复业务分发；停用区间 ${new Date(this.offSince).toISOString()} 至 ${new Date().toISOString()}`);
        this.offSince = undefined;
      }
      await this.syncHandlers(service);
    };
    return service.activating ??= activate().finally(() => { service.activating = undefined; });
  }

  private async syncHandlers(service: Serving): Promise<void> {
    const { worker } = service;
    const tasks = worker.manifest!.cronTasks;
    const repeated = new Set<string>();
    const seen = new Map<string, string>();
    for (const task of tasks) {
      if (seen.has(task.id)) repeated.add(task.id);
      seen.set(task.id, task.cron);
    }
    service.disposing = Promise.all([
      this.disposeCron(service, (id, expression) => repeated.has(id) || seen.get(id) !== expression),
      this.syncUpdates(service),
    ]).then(() => {});
    await service.disposing;
    if (!this.valid() || this.service !== service || worker.stopping) return;
    service.cronErrors = [];
    for (const task of tasks) {
      try {
        if (repeated.has(task.id)) throw new Error("重复的定时任务声明");
        if (service.stopCron.has(task.id)) continue;
        const token = Symbol();
        const dispose = this.host.cron(`maidbox:${task.id}`, task.cron, () => {
          if (!this.valid() || this.current !== worker || service.stopCron.get(task.id)?.token !== token) return;
          if (this.active !== worker) { this.skipCron(task.id, "不可用"); return; }
          if (!worker.manifest?.cronTasks.some(row => row.id === task.id && row.cron === task.cron)) return;
          void worker.dispatch({ kind: "cron", task: task.id }).catch(error => {
            if (error instanceof WireError && ["TASK_RUNNING", "IPC_BUSY", "IPC_CLOSED"].includes(error.code)) this.skipCron(task.id, error.code);
            else this.host.log(`定时任务 ${task.id} 失败`, error);
          });
        });
        service.stopCron.set(task.id, { expression: task.cron, token, dispose });
      } catch (error) {
        const failure = { file: cronFile(task.id), handler: cronHandler(task.id), reason: brief(error) };
        if (!service.cronErrors.some(item => item.file === failure.file && item.handler === failure.handler)) service.cronErrors.push(failure);
      }
    }
  }

  private async syncUpdates(service: Serving): Promise<void> {
    const { worker } = service;
    if (!worker.manifest?.updates?.length) return this.disposeUpdates(service);
    if (service.stopUpdates) return;
    const token = Symbol();
    try {
      const dispose = this.host.updates(update => {
        if (service.stopUpdates?.token !== token || this.service !== service || this.active !== worker) return;
        void worker.dispatch({ kind: "update", update }).catch(error => {
          if (error instanceof WireError && ["IPC_BUSY", "FRAME_TOO_LARGE"].includes(error.code)) this.drops++;
          else this.host.log("Telegram 更新监听处理失败", error);
        });
      });
      service.stopUpdates = { token, dispose };
    } catch (error) { this.host.log("订阅 Telegram 更新失败", error); }
  }

  private async disposeUpdates(service: Serving): Promise<void> {
    const registration = service.stopUpdates;
    service.stopUpdates = undefined;
    try { await registration?.dispose(); }
    catch (error) { this.host.log("撤销 Telegram 更新订阅失败", error); }
  }

  private async disposeCron(service: Serving, remove?: (id: string, expression: string) => boolean): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const [id, { expression, dispose }] of service.stopCron) {
      if (remove && !remove(id, expression)) continue;
      service.stopCron.delete(id);
      try { pending.push(Promise.resolve(dispose()).catch(error => this.host.log("撤销定时任务失败", error))); }
      catch (error) { this.host.log("撤销定时任务失败", error); }
    }
    await Promise.all(pending);
  }

  private skipCron(id: string, reason: string): void {
    this.cronSkips[reason] = (this.cronSkips[reason] ?? 0) + 1;
    this.host.log(`跳过定时任务 ${id}：${reason}`);
  }

  async listen(request: Extract<Request, { kind: "message" }>): Promise<void> {
    const worker = this.active;
    if (!worker) return;
    worker.offerMessage(request);
    if (!worker.manifest?.listeners.some(row => (!request.outgoing || row.outgoing) && (!request.edited || row.edited))) return;
    try { await worker.dispatch(request); }
    catch (error) {
      if (error instanceof WireError && ["IPC_BUSY", "FRAME_TOO_LARGE"].includes(error.code)) this.drops++;
      else this.host.log("消息监听处理失败", error);
    }
  }

  private retire(worker: Worker): Promise<boolean> {
    const pending = this.retirements.get(worker);
    if (pending) return pending;
    if (this.service?.worker === worker) {
      const service = this.service;
      this.service = undefined;
      clearInterval(service.timer);
      worker.serving = worker.healthy = false;
      this.offSince ??= Date.now();
      const retire = Promise.all([worker.stop(), this.disposeCron(service), this.disposeUpdates(service), service.disposing])
        .then(([stopped]) => stopped).finally(() => this.retirements.delete(worker));
      this.retirements.set(worker, retire);
      return retire;
    }
    return worker.stop();
  }

  private async stopAll(): Promise<boolean> {
    const current = this.current, candidate = this.candidate;
    const [oldStopped, candidateStopped] = await Promise.all([
      current ? this.retire(current) : true, candidate ? candidate.stop() : true,
    ]);
    if (oldStopped && current === this.current) this.current = undefined;
    if (candidateStopped && candidate === this.candidate) this.candidate = undefined;
    return oldStopped && candidateStopped;
  }

  private clearRetry(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.retryAt = undefined;
    this.wantsRestart = false;
    this.recovery?.abort();
  }

  private requestRecovery(): void {
    if (this.terminal || this.paused || !this.valid()) return;
    this.wantsRestart = true;
    if (this.work || this.recovery || this.retry) return;
    const delay = this.backoff.next();
    this.retryAt = Date.now() + delay;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.retryAt = undefined;
      if (!this.valid() || this.paused || this.terminal || this.work || !this.wantsRestart) return;
      void this.recover();
    }, delay);
  }

  private async recover(): Promise<void> {
    this.wantsRestart = false;
    const recovery = this.recovery = new AbortController();
    try {
      if (!await this.stopAll()) throw new SetupError("回收", "无法确认旧 Python 退出，暂不启动新进程", false);
      if (recovery.signal.aborted || !this.valid()) return;
      if (this.work === "install") { this.wantsRestart = true; return; }
      const { report, pythonVersion } = await this.files.scan(recovery.signal);
      if (recovery.signal.aborted || !this.valid()) return;
      if (this.operation === "install") { this.wantsRestart = true; return; }
      this.pythonVersion = pythonVersion;
      const worker = this.current = this.spawn(report);
      void this.watchInitial(worker);
    } catch (error) {
      if (recovery.signal.aborted || !this.valid()) return;
      if (this.operation === "install") { this.wantsRestart = true; return; }
      this.record(error, "自动恢复");
      this.requestRecovery();
    } finally {
      this.recovery = undefined;
      if (this.wantsRestart) this.requestRecovery();
    }
  }

  change(action: Action, plugin?: string): Promise<string> {
    if (!this.valid()) return Promise.reject(new SetupError("停止", "宿主生命周期已结束"));
    if (this.work) return Promise.reject(new SetupError("忙碌", `${this.work} 正在执行`));
    this.work = action;
    if (action !== "install" && !plugin && action !== "enable" && action !== "disable") this.clearRetry();
    const change = Promise.resolve().then(async () => {
      this.abort.signal.throwIfAborted();
      if (action === "enable" || action === "disable" || (action === "reload" && plugin)) {
        if (!plugin) throw new SetupError("插件管理", "缺少插件 ID", false);
        return this.managePlugin(action, plugin);
      }
      if (action === "install") return this.files.install(this.abort.signal);
      if (action === "uninstall") {
        this.paused = true;
        if (!await this.stopAll()) throw new SetupError("卸载", "无法确认 Python 退出，未卸载 maidbox", false);
        this.abort.signal.throwIfAborted();
        const removed = await this.files.uninstall(this.abort.signal);
        this.problem = undefined;
        this.reloadIssue = undefined;
        return removed ? "removed" : "missing";
      }
      return this.reload();
    }).finally(() => {
      this.work = undefined;
      this.workDone = undefined;
      if (this.wantsRestart) this.requestRecovery();
    });
    this.workDone = change;
    return change;
  }

  private async managePlugin(action: PluginAction, plugin: string): Promise<string> {
    const worker = this.active;
    const service = this.service;
    if (!worker || service?.worker !== worker) throw new SetupError("插件管理", "Python 当前不可用", false);
    const { report } = await this.files.scan(this.abort.signal);
    if (this.active !== worker) throw new SetupError("插件管理", "扫描期间 Python 已不可用", false);
    const previous = worker.manifest;
    try { await worker.manage(action, plugin, report); }
    catch (error) {
      if (error instanceof WireError && error.code === "EVENT_TIMEOUT") this.fault(worker, error);
      throw error;
    } finally {
      if (this.service === service && worker.manifest !== previous) await this.syncHandlers(service);
    }
    return "plugin-changed";
  }

  private async reload(): Promise<"switched" | "probing"> {
    this.reloadIssue = undefined;
    let next: Worker | undefined;
    let replacing = !this.active;
    try {
      const { report, pythonVersion } = await this.files.scan(this.abort.signal);
      if (!this.valid()) throw new SetupError("停止", "宿主生命周期已结束");
      this.pythonVersion = pythonVersion;
      if (this.candidate) {
        if (!await this.candidate.stop()) throw new SetupError("回收", "无法确认旧候选 Python 退出", false);
        this.candidate = undefined;
      }
      const previous = this.current;
      const warm = this.active !== undefined;
      replacing = !warm;
      if (!warm && previous && !await this.retire(previous)) {
        throw new SetupError("回收", "无法确认旧 Python 退出，未启动新进程", false);
      }
      if (!this.valid()) throw new SetupError("停止", "宿主生命周期已结束");
      next = this.spawn(report);
      if (warm) this.candidate = next;
      else this.current = next;
      const ready = await next.ready.catch(error => { throw startupFailure(error); });
      if (!this.valid()) throw new SetupError("停止", "宿主生命周期已结束");
      const probe = await next.probe();
      if (!this.valid() || !next.transport.open || next.exited) throw new SetupError("首次探测", "新 Python 连接已关闭", false);
      if (warm && (!probe.ok || (!(ready.activeCommands.length || ready.listeners.length || ready.cronTasks.length || ready.updates?.length) &&
          (report.failures.length || ready.failures.length)))) {
        throw new SetupError("首次探测", probe.reason ?? "存在加载错误且候选没有可用处理器", false);
      }
      if (warm) {
        replacing = true;
        if (previous && !await this.retire(previous)) throw new SetupError("回收", "无法确认旧 Python 退出，候选未启用", false);
        if (!this.valid() || !next.transport.open || next.exited) throw new SetupError("切换", "候选 Python 已退出", false);
        this.candidate = undefined;
        this.current = next;
      }
      this.paused = false;
      this.terminal = false;
      this.wantsRestart = false;
      const service = this.checks(next);
      service.checked = Date.now();
      service.probe = probe;
      next.healthy = probe.ok;
      service.failures = probe.ok ? 0 : 1;
      if (!probe.ok) return "probing";
      service.stable = performance.now();
      await this.activate(service);
      return "switched";
    } catch (error) {
      if (next && await this.retire(next)) {
        if (this.candidate === next) this.candidate = undefined;
        if (this.current === next) this.current = undefined;
      }
      if (!this.valid()) throw error;
      this.reloadIssue = brief(error);
      if (!replacing && this.active) throw new SetupError("重载", `重载失败，仍在使用原运行时：${brief(error)}`, false);
      this.record(error, "重载");
      this.requestRecovery();
      throw error;
    }
  }

  cleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.abort.abort();
    this.clearRetry();
    return this.cleanupPromise = Promise.all([this.stopAll(), this.workDone?.catch(() => {})]).then(([stopped]) => {
      if (!stopped) this.host.log("宿主结束时未能确认 Python 已退出；后续世代不会与该进程并行分发");
    });
  }
}
