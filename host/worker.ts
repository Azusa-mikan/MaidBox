import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Duplex } from "node:stream";
import type { Api, TelegramClient } from "teleproto";
import type * as HostApi from "./api";
import { SetupError, missing } from "./artifact";
import { brief, HEALTH_COMMAND, mergeActiveScan, parseManifest, parseReady, pluginId, PROTOCOL_VERSION, type Ready, type Scan, type ScanReport } from "./manifest";
import { isRecord, Transport, WireError, type Frame, type WriteTicket } from "./transport";

export const TOTAL_SLOTS = 16;
export const NON_COMMAND_SLOTS = 12;
export const EVENT_MS = 60_000;
export const PROBE_MS = 2_000;
export const READY_MS = 300_000;
const LIFECYCLE_MS = 60_000;
const SHUTDOWN_MS = 2_000;
const MAX_CALLS = 64;
const MAX_STREAMS = 16;
const INBOX_SIZE = 16;
export type PluginAction = "enable" | "disable" | "reload";
export type Request =
  | { kind: "command"; command: string; args: string; msg: Api.Message; trigger?: Api.Message; rewritten: boolean }
  | { kind: "message"; msg: Api.Message; outgoing: boolean; edited: boolean }
  | { kind: "update"; update: unknown }
  | { kind: "cron"; task: string }
  | { kind: "background"; task: string; plugin: string };
type Kind = Request["kind"] | "activate" | "manage" | "shutdown" | "scope";
type MessageUpdate = Extract<Request, { kind: "message" }>;
export interface Probe {
  ok: boolean;
  reason?: string;
  ping?: number;
  rss?: number;
  tasks?: number;
  calls?: number;
}
interface Probing extends Probe {
  pingId: string;
  eventId: string;
  sent: number;
  commandOk: boolean;
  timer: NodeJS.Timeout;
  writes: WriteTicket[];
  done: Promise<Probe>;
  resolve(value: Probe): void;
}
interface RunningEvent {
  id: string;
  kind: Kind;
  taskKey?: string;
  parent?: RunningEvent;
  management?: ScanReport;
  scope: HostApi.CallScope;
  streams: Map<string, Conversation>;
  calls: Set<RunningCall>;
  open: boolean;
  cancelled: boolean;
  gone: boolean;
  timer?: NodeJS.Timeout;
  ticket?: WriteTicket;
  finish(error?: WireError, value?: unknown): void;
}
interface Conversation {
  peer?: string;
  outgoing: boolean;
  edited: boolean;
  inbox: MessageUpdate[];
  wake?: () => void;
  closed: boolean;
}
interface RunningCall {
  event: RunningEvent;
  abort: AbortController;
  progress: boolean;
  ticket?: WriteTicket;
}
export interface WorkerOptions {
  tmp: string;
  report: ScanReport;
  version: string;
  client: TelegramClient;
  me(): Promise<HostApi.Fields>;
  api: Pick<typeof HostApi, "snapshotMessage" | "handleCall" | "releasePages" | "peer" | "messageChatId" | "snapshotUpdate" | "updateName">;
  onFault(worker: Worker, error: Error): void;
  onExit(worker: Worker): void;
  log(message: string, error?: unknown): void;
}

const idField = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;
const uint = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
function errorFrame(id: string, error: WireError): Frame {
  return { type: "result", id, ok: false, error: { code: error.code, message: brief(error), value: error.value } };
}
function parseError(value: unknown): WireError {
  if (!isRecord(value) || typeof value.code !== "string" || !/^[\w-]{1,64}$/.test(value.code) || typeof value.message !== "string") {
    throw new WireError("BAD_FRAME", "无效的 IPC 错误详情");
  }
  return new WireError(value.code, brief(value.message), safeErrorValue(value.value));
}
function safeErrorValue(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && value.length <= 220) return brief(value);
}
function resolveCallError(error: unknown): WireError {
  const details = error as { code?: unknown; value?: unknown } | null;
  const code = typeof details?.code === "number" && Number.isSafeInteger(details.code) ? String(details.code) : details?.code;
  return new WireError(typeof code === "string" && /^[\w-]{1,64}$/.test(code) ? code : "HOST_CALL_FAILED",
    brief(error), safeErrorValue(details?.value));
}

function waitForExit(exit: Promise<void>, timeout: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolve(false), timeout);
  void exit.then(() => { clearTimeout(timer); resolve(true); });
  return promise;
}

function pidGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

export async function clearOrphans(tmp: string): Promise<void> {
  const children = await readdir(tmp, { withFileTypes: true }).catch(error => {
    if (missing(error)) return [];
    throw error;
  });
  for (const entry of children) {
    const match = /^worker-([1-9]\d*)-([1-9]\d*)-[0-9a-f-]{36}$/.exec(entry.name);
    // Both owners must be absent; uncertainty (e.g. a reused PID) leaves the directory intact.
    if (entry.isDirectory() && match && pidGone(+match[1]) && pidGone(+match[2])) {
      await rm(join(tmp, entry.name), { recursive: true, force: true });
    }
  }
}

export class Worker {
  readonly started = Date.now();
  readonly ready: Promise<Ready>;
  readonly exit: Promise<void>;
  readonly transport: Transport;
  readonly tmpDir: string;
  scan: ScanReport;
  private authorized: Scan;
  exited = false;
  serving = false;
  healthy = false;
  stopping = false;
  private activated = false;
  private activationStarted = false;
  manifest?: Ready;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | null;
  private resolveReady!: (value: Ready) => void;
  private rejectReady!: (error: Error) => void;
  private resolveExit!: () => void;
  private startupTimer: NodeJS.Timeout;
  private initTicket?: WriteTicket;
  private reaping?: Promise<boolean>;
  private seq = 0;
  private probing?: Probing;
  private events = new Map<string, RunningEvent>();
  private fileOwners = new Set<RunningEvent>();
  private calls = new Map<string, RunningCall>();
  private creatingRoot = true;
  private removingFiles = 0;

  constructor(readonly child: ChildProcess, private options: WorkerOptions) {
    this.scan = options.report;
    this.authorized = this.scan.scan;
    this.tmpDir = join(options.tmp, `worker-${process.pid}-${child.pid ?? 0}-${randomUUID()}`);
    const ready = Promise.withResolvers<Ready>();
    this.ready = ready.promise;
    this.resolveReady = ready.resolve;
    this.rejectReady = ready.reject;
    const exit = Promise.withResolvers<void>();
    this.exit = exit.promise;
    this.resolveExit = exit.resolve;
    const pipe = child.stdio[3];
    if (!(pipe instanceof Duplex)) throw new Error("无法建立 Python FD 3 双向通道");
    this.transport = new Transport(pipe, frame => this.receive(frame), error => this.disconnect(error));
    child.once("error", error => {
      this.transport.close(error);
      if (!child.pid) this.didExit(null, null);
    });
    child.once("exit", (code, signal) => this.didExit(code, signal));
    this.startupTimer = setTimeout(() => {
      this.transport.close(new WireError("READY_TIMEOUT", `等待 Python ready 超过 ${READY_MS / 1000} 秒`));
    }, READY_MS);
    void this.initialize();
  }

  private async initialize(): Promise<void> {
    try {
      await mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
      this.creatingRoot = false;
      if (this.exited) { this.cleanRoot(); return; }
      if (!this.transport.open || this.stopping) return;
      const me = await this.options.me();
      if (!this.transport.open || this.stopping) return;
      if (me._type !== "User" || typeof me.id !== "string" || !/^[1-9][0-9]{0,19}$/.test(me.id) || "ref" in me) {
        throw new WireError("INVALID_ME", "无法获取当前账号快照");
      }
      this.initTicket = this.transport.send({ type: "init", protocol_version: PROTOCOL_VERSION,
        runtime_version: this.options.version, scan: this.scan.scan, tmp_dir: this.tmpDir, me }, "handshake");
    } catch (error) {
      this.creatingRoot = false;
      this.cleanRoot();
      this.transport.close(error as Error);
    }
  }

  private didExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.exitSignal = signal;
    this.transport.close(new WireError("PROCESS_EXIT", `Python 进程退出 (${code ?? signal ?? "未知"})`));
    for (const event of this.events.values()) {
      event.gone = true;
      this.cleanFiles(event);
    }
    this.events.clear();
    this.cleanRoot();
    this.resolveExit();
    this.options.onExit(this);
  }

  private disconnect(error: Error): void {
    clearTimeout(this.startupTimer);
    this.serving = false;
    this.rejectReady(error);
    this.finishProbe(false, brief(error));
    for (const event of this.events.values()) this.finishEvent(event, new WireError("IPC_CLOSED", brief(error)));
    if (!this.stopping) this.options.onFault(this, error);
  }

  private receive(frame: Frame): void {
    if (!this.manifest) {
      if (!this.initTicket || this.initTicket.state === "queued") throw new WireError("BAD_HANDSHAKE", "发送 init 前收到 Python 消息");
      if (frame.type === "startup_error") throw parseError(frame.error);
      if (frame.type !== "ready") throw new WireError("BAD_HANDSHAKE", "ready 前收到非握手帧");
      this.manifest = parseReady(frame, this.scan.scan, this.options.version, this.scan.failures.map(row => row.file));
      clearTimeout(this.startupTimer);
      this.resolveReady(this.manifest);
      return;
    }
    switch (frame.type) {
      case "call":
        void this.handleCall(frame).catch(error => this.transport.close(error as Error));
        return;
      case "call_cancel": {
        if (!idField(frame.id) || !idField(frame.event) || Object.keys(frame).length !== 3) {
          throw new WireError("BAD_FRAME", "无效的 IPC 调用取消");
        }
        const call = this.calls.get(frame.id);
        if (call?.event.id === frame.event) {
          call.abort.abort();
          call.ticket?.remove();
        }
        return;
      }
      case "background":
        this.background(frame);
        return;
      case "result":
        this.result(frame);
        return;
      case "pong":
        this.pong(frame);
        return;
      case "ready":
      case "startup_error":
      case "init":
        throw new WireError("BAD_HANDSHAKE", "收到重复的握手帧");
      default:
        if (!idField(frame.id)) throw new WireError("BAD_FRAME", "未知 IPC 帧没有可匹配的请求 ID");
        this.transport.send(errorFrame(frame.id, new WireError("UNSUPPORTED_OPERATION", "不支持的 IPC 请求")), "control");
    }
  }

  probe(): Promise<Probe> {
    if (this.probing) return this.probing.done;
    if (!this.manifest || !this.transport.open || this.stopping) return Promise.resolve({ ok: false, reason: "IPC 连接不可用" });
    const { promise: done, resolve } = Promise.withResolvers<Probe>();
    const probe: Probing = {
      ok: false, commandOk: false, pingId: `p${++this.seq}`, eventId: `e${++this.seq}`,
      sent: performance.now(), writes: [], resolve, done,
      timer: setTimeout(() => {
        const reason = probe.writes.some(ticket => ticket.state !== "written") ? "IPC 写入阻塞" :
          probe.ping === undefined ? "IPC 无响应" : "仅命令探测超时";
        this.finishProbe(false, reason);
      }, PROBE_MS),
    };
    this.probing = probe;
    try {
      probe.writes.push(this.transport.send({ type: "ping", id: probe.pingId }, "control"));
      probe.writes.push(this.transport.send({ type: "event", id: probe.eventId, kind: "command", command: HEALTH_COMMAND, internal: true }, "control"));
    } catch (error) { this.finishProbe(false, brief(error)); }
    return done;
  }

  private finishProbe(ok: boolean, reason?: string): void {
    const probe = this.probing;
    if (!probe) return;
    this.probing = undefined;
    clearTimeout(probe.timer);
    for (const ticket of probe.writes) ticket.remove();
    probe.resolve({ ok, reason, ping: probe.ping, rss: probe.rss, tasks: probe.tasks, calls: probe.calls });
  }

  private pong(frame: Frame): void {
    if (!idField(frame.id)) throw new WireError("BAD_FRAME", "无效的 IPC 探测 ID");
    const probe = this.probing;
    if (!probe || frame.id !== probe.pingId || probe.ping !== undefined) return;
    if (!uint(frame.rss_bytes) || !uint(frame.active_tasks) || !uint(frame.pending_calls)) {
      throw new WireError("BAD_FRAME", "无效的 IPC 探测统计");
    }
    probe.ping = performance.now() - probe.sent;
    probe.rss = frame.rss_bytes;
    probe.tasks = frame.active_tasks;
    probe.calls = frame.pending_calls;
    if (probe.commandOk) this.finishProbe(true);
  }

  private result(frame: Frame): void {
    if (!idField(frame.id)) throw new WireError("BAD_FRAME", "无效的 IPC 响应 ID");
    const probe = this.probing;
    const event = this.events.get(frame.id);
    if (probe?.eventId !== frame.id && !event) return;
    let error: WireError | undefined;
    if (frame.ok === false) error = parseError(frame.error);
    else if (frame.ok !== true || !("value" in frame)) throw new WireError("BAD_FRAME", "无效的 IPC 响应");
    if (probe?.eventId === frame.id) {
      if (error || frame.value !== "ok") {
        // Leave the other probe its deadline so errors retain the correct IPC classification.
        return;
      }
      probe.commandOk = true;
      if (probe.ping !== undefined) this.finishProbe(true);
    } else if (event && !event.parent) {
      let manifestError: WireError | undefined;
      if (event.open && !error && (event.kind === "activate" || event.kind === "manage")) {
        const previous = this.manifest!;
        const next = event.management;
        const scan = next ? mergeActiveScan(next.scan, this.authorized, previous) : this.authorized;
        const known = [...scan.files, ...(next ? previous.plugins.map(row => row.file) : []),
          ...(next ?? this.scan).failures.map(row => row.file)];
        const manifest = parseManifest(frame.value, scan, known, next ? previous.plugins : []);
        if (isRecord(frame.value) && "error" in frame.value) manifestError = parseError(frame.value.error);
        if (next) {
          this.authorized = scan;
          this.scan = next;
        }
        this.manifest = { ...previous, ...manifest };
        if (event.kind === "activate" && !manifestError && !this.stopping) {
          this.serving = this.activated = true;
        }
      }
      this.endScope(event, error ?? manifestError, frame.value);
    }
  }

  capacity(): { command: number; other: number } {
    let cancelled = 0, cancelledOther = 0, other = 0, count = 0;
    for (const event of this.events.values()) {
      if (event.kind === "scope" || event.kind === "manage" || event.kind === "activate" || event.kind === "shutdown") continue;
      count++;
      if (event.kind !== "command") other++;
      if (event.cancelled) {
        cancelled++;
        if (event.kind !== "command") cancelledOther++;
      }
    }
    const command = count >= TOTAL_SLOTS && count - cancelled < TOTAL_SLOTS ? cancelled : 0;
    return { command, other: (count >= TOTAL_SLOTS || other >= NON_COMMAND_SLOTS) &&
      count - cancelled < TOTAL_SLOTS && other - cancelledOther < NON_COMMAND_SLOTS ? cancelled : 0 };
  }

  async dispatch(request: Request, eventMs?: number): Promise<void> {
    await this.enqueue(request, eventMs);
  }

  private enqueue(request: Request, eventMs?: number): Promise<unknown> {
    if (!this.serving || !this.transport.open || this.stopping) throw new WireError("IPC_CLOSED", "Python 当前不可分发");
    let updateName: string | null = null;
    if (request.kind === "update") {
      const subscriptions = this.manifest?.updates;
      if (!subscriptions?.length) return Promise.resolve();
      updateName = this.options.api.updateName(request.update);
      if (!subscriptions.includes("raw_update") && !subscriptions.some(name => name === updateName)) return Promise.resolve();
    }
    const taskKey = request.kind === "cron" ? JSON.stringify([request.task]) : request.kind === "background" ?
      JSON.stringify([request.plugin, request.task]) : undefined;
    let other = 0, count = 0;
    for (const event of this.events.values()) {
      if (taskKey && event.taskKey === taskKey) throw new WireError("TASK_RUNNING", "上次定时任务尚未退出");
      if (event.kind === "scope" || event.kind === "manage" || event.kind === "activate" || event.kind === "shutdown") continue;
      count++;
      if (event.kind !== "command") other++;
    }
    if (count >= TOTAL_SLOTS || (request.kind !== "command" && other >= NON_COMMAND_SLOTS)) {
      throw new WireError("IPC_BUSY", "Python 忙碌，请稍后重试");
    }
    return this.submit(request.kind, event => {
      event.taskKey = taskKey;
      if (request.kind === "cron") return { type: "event", kind: request.kind, task: request.task };
      if (request.kind === "background") return { type: "event", kind: request.kind, task: request.task, plugin: request.plugin };
      if (request.kind === "message") return { type: "event", kind: request.kind, outgoing: request.outgoing,
        edited: request.edited, message: this.messageSnapshot(request, event.scope) };
      if (request.kind === "update") {
        const snapshot = this.options.api.snapshotUpdate(request.update, event.scope);
        if (!snapshot) return null;
        if (snapshot.name !== updateName) throw new WireError("INVALID_RESULT", "Telegram 更新分类不一致");
        return { type: "event", kind: "update", name: snapshot.name, update: snapshot.update };
      }
      const message = this.options.api.snapshotMessage(request.msg, event.scope);
      if (request.rewritten) message.entities = [];
      return { type: "event", kind: request.kind, message, command: request.command, args: request.args,
        rewritten: request.rewritten, trigger: request.trigger ? this.options.api.snapshotMessage(request.trigger, event.scope) : null };
    }, eventMs ?? (request.kind === "command" ? undefined : EVENT_MS));
  }

  async activate(): Promise<unknown> {
    if (this.activationStarted || this.stopping || !this.manifest || !this.transport.open) {
      throw new WireError("IPC_CLOSED", "Python 无法激活");
    }
    this.activationStarted = true;
    return this.submit("activate", () => ({ type: "activate" }), LIFECYCLE_MS, "control");
  }

  async manage(action: PluginAction, plugin: string, report: ScanReport): Promise<unknown> {
    if (!this.serving || !this.healthy || !this.transport.open || this.stopping) {
      throw new WireError("IPC_CLOSED", "Python 当前不可管理");
    }
    return this.submit("manage", event => {
      event.management = report;
      return { type: "manage", action, plugin, scan: report.scan };
    }, LIFECYCLE_MS);
  }

  private scope(kind: Kind, finish: RunningEvent["finish"], parent?: RunningEvent): RunningEvent {
    const id = `e${++this.seq}`;
    const event: RunningEvent = {
      id, kind, parent, finish, open: true, cancelled: false, gone: false, calls: new Set(), streams: new Map(),
      scope: {
        client: this.options.client, refs: new Map(), tmpDir: join(this.tmpDir, id),
        active: () => event.open && this.transport.open,
        register: value => {
          if (!event.scope.active()) throw new WireError("EVENT_CLOSED", "事件已结束");
          const ref = `${id}:r${++this.seq}`;
          event.scope.refs.set(ref, value);
          return ref;
        },
        signal: callId => {
          const call = this.calls.get(callId);
          return call?.event === event ? call.abort.signal : AbortSignal.abort();
        },
        progress: (callId, current, total) => this.progress(event, callId, current, total),
      },
    };
    this.events.set(id, event);
    if (parent) this.fileOwners.add(event);
    return event;
  }

  private submit(kind: Kind, frame: (event: RunningEvent) => Frame | null, eventMs?: number, lane?: "control"): Promise<unknown> {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const event = this.scope(kind, (error, value) => error ? reject(error) : resolve(value));
    try {
      const payload = frame(event);
      if (!payload) {
        this.endScope(event);
        return promise;
      }
      this.fileOwners.add(event);
      event.ticket = this.transport.send({ ...payload, id: event.id, tmp_dir: event.scope.tmpDir }, lane);
      if (eventMs !== undefined) event.timer = setTimeout(() => this.cancel(event, "timeout"), eventMs);
    } catch (error) {
      this.endScope(event);
      throw resolveCallError(error);
    }
    return promise;
  }

  private background(frame: Frame): void {
    const { id, task, plugin } = frame;
    if (!idField(id) || this.calls.has(id)) throw new WireError("BAD_FRAME", "无效的后台调用 ID");
    try {
      if (!idField(task) || !pluginId(plugin) || Object.keys(frame).length !== 4) throw new WireError("INVALID_CALL", "无效的后台任务");
      if (!this.healthy || !this.serving || !this.manifest?.plugins.some(row => row.id === plugin && row.enabled)) {
        throw new WireError("IPC_CLOSED", "插件当前不可运行后台任务");
      }
      const done = this.enqueue({ kind: "background", task, plugin });
      void done.catch(error => this.options.log(`后台任务 ${plugin} 失败`, error));
    } catch (error) {
      this.transport.send(errorFrame(id, resolveCallError(error)), "control");
      return;
    }
    this.transport.send({ type: "result", id, ok: true, value: null }, "control");
  }

  private finishEvent(event: RunningEvent, error?: WireError, value?: unknown): void {
    if (!event.open) return;
    clearTimeout(event.timer);
    event.open = false;
    for (const child of this.events.values()) if (child.parent === event) this.endScope(child, error);
    for (const stream of event.streams.values()) {
      stream.closed = true;
      stream.wake?.();
      stream.inbox.length = 0;
    }
    event.streams.clear();
    for (const call of event.calls) {
      call.abort.abort();
      call.ticket?.remove();
    }
    this.options.api.releasePages(event.scope);
    event.scope.refs.clear();
    event.finish(error, value);
  }

  private endScope(event: RunningEvent, error?: WireError, value?: unknown): void {
    event.gone = true;
    this.events.delete(event.id);
    this.finishEvent(event, error, value);
    this.cleanFiles(event);
  }

  private cancel(event: RunningEvent, reason: "shutdown" | "timeout"): void {
    if (!event.open) return;
    this.finishEvent(event, reason === "timeout" ? new WireError("EVENT_TIMEOUT", "Python 事件执行超时") : new WireError("IPC_CLOSED", "Python 运行时正在停止"));
    if (event.ticket?.remove()) {
      this.endScope(event);
      return;
    }
    if (!this.transport.open) return;
    event.cancelled = true;
    try { this.transport.send({ type: "cancel", event: event.id, reason }, "control"); }
    catch { /* A control write failure already closed the channel. */ }
  }

  private async handleCall(frame: Frame): Promise<void> {
    const { id, event: eventId, target, method, params } = frame;
    if (!idField(id) || this.calls.has(id)) throw new WireError("BAD_FRAME", "无效或重复的 IPC 调用 ID");
    if (!idField(eventId) || !idField(target) || !idField(method) || !isRecord(params) ||
        (frame.progress !== undefined && typeof frame.progress !== "boolean")) {
      this.transport.send(errorFrame(id, new WireError("INVALID_CALL", "IPC 调用参数无效")), "control");
      return;
    }
    const event = this.events.get(eventId);
    if (!event?.scope.active()) {
      const hasRef = target !== "client" && target !== "host" || hasReference(params);
      this.transport.send(errorFrame(id, hasRef ? new WireError("INVALID_REF", "对象引用已失效") :
        new WireError("EVENT_CLOSED", "事件已结束")), "control");
      return;
    }
    if (target !== "client" && target !== "host" && !event.scope.refs.has(target)) {
      this.transport.send(errorFrame(id, new WireError("INVALID_REF", "对象引用已失效")), "control");
      return;
    }
    if (this.calls.size >= MAX_CALLS) {
      this.transport.send(errorFrame(id, new WireError("IPC_BUSY", "宿主调用额度已用尽")), "control");
      return;
    }
    const call: RunningCall = { event, abort: new AbortController(), progress: frame.progress === true };
    this.calls.set(id, call);
    event.calls.add(call);
    const scope: HostApi.CallScope = {
      ...event.scope,
      active: () => !call.abort.signal.aborted && event.scope.active(),
      register: value => {
        if (call.abort.signal.aborted) throw new WireError("EVENT_CLOSED", "调用已取消");
        return event.scope.register(value);
      },
    };
    try {
      let reply: Frame;
      try {
        const value = await (target === "host" ? this.hostCall(method, params, scope, call) :
          this.options.api.handleCall(method, target, params, scope, id));
        reply = { type: "result", id, ok: true, value: value ?? null };
      } catch (error) {
        if (!scope.active()) return;
        this.options.log(`调用 ${method} 失败`, error);
        this.transport.send(errorFrame(id, resolveCallError(error)), "control");
        return;
      }
      if (!scope.active()) return;
      try { this.transport.send(reply, target === "host" && (method === "scope_open" || method === "scope_close") ? "control" : "business"); }
      catch (error) {
        if (!this.transport.open) return;
        const code = (error as WireError).code;
        const failure = code === "FRAME_TOO_LARGE" ? new WireError("RESULT_TOO_LARGE", "操作已执行，结果超过 IPC 帧上限") :
          code === "IPC_BUSY" ? new WireError("IPC_RESULT_BACKPRESSURE", "操作已执行，IPC 结果队列已满") :
            new WireError("HOST_CALL_FAILED", "操作结果无法编码");
        this.transport.send(errorFrame(id, failure), "control");
      }
    } finally {
      this.calls.delete(id);
      event.calls.delete(call);
      this.cleanFiles(event);
    }
  }

  private progress(event: RunningEvent, id: string, current: number, total: number | null): void {
    const call = this.calls.get(id);
    if (!call?.progress || call.event !== event || call.abort.signal.aborted || !event.scope.active() ||
        !uint(current) || (total !== null && !uint(total)) || call.ticket?.state === "writing") return;
    call.ticket?.remove();
    try { call.ticket = this.transport.send({ type: "call_progress", id, event: event.id, current, total }); }
    catch (error) {
      if (!(error instanceof WireError && ["IPC_BUSY", "IPC_CLOSED"].includes(error.code))) throw error;
    }
  }

  private async hostCall(method: string, params: Frame, scope: HostApi.CallScope, call: RunningCall): Promise<unknown> {
    const { event, abort } = call;
    const invalid = new WireError("INVALID_CALL", "IPC 宿主调用参数无效");
    switch (method) {
      case "scope_open": {
        if (Object.keys(params).length || !["activate", "manage", "shutdown"].includes(event.kind)) throw invalid;
        let children = 0;
        for (const child of this.events.values()) if (child.parent === event) children++;
        if (children >= TOTAL_SLOTS) throw new WireError("IPC_BUSY", "生命周期作用域额度已用尽");
        const child = this.scope("scope", () => {}, event);
        return { event: child.id, tmp_dir: child.scope.tmpDir };
      }
      case "scope_close": {
        if (Object.keys(params).length !== 1 || !idField(params.event)) throw invalid;
        const child = this.events.get(params.event);
        if (!child || child.parent !== event) throw new WireError("EVENT_CLOSED", "生命周期作用域无效");
        this.endScope(child);
        return null;
      }
      case "conversation_open": {
        if (Object.keys(params).some(key => !["peer", "edited", "outgoing"].includes(key)) ||
            (params.outgoing !== undefined && typeof params.outgoing !== "boolean") ||
            (params.edited !== undefined && typeof params.edited !== "boolean")) throw invalid;
        if (!this.serving || this.stopping) throw new WireError("IPC_CLOSED", "Python 当前不接收对话消息");
        const peer = params.peer === undefined ? undefined : await scope.client.getPeerId(this.options.api.peer(params.peer, scope))
          .catch(() => { throw new WireError("PEER_RESOLUTION_FAILED", "无法解析对话对象"); });
        if (!scope.active() || !this.serving) throw new WireError("EVENT_CLOSED", "事件已结束");
        if (event.streams.size >= MAX_STREAMS) throw new WireError("IPC_BUSY", "当前事件的对话额度已用尽");
        const token = `s${++this.seq}`;
        event.streams.set(token, { peer, outgoing: params.outgoing === true, edited: params.edited === true, inbox: [], closed: false });
        return token;
      }
      case "conversation_close":
      case "conversation_next": {
        if (Object.keys(params).length !== 1 || !idField(params.stream)) throw invalid;
        const stream = event.streams.get(params.stream);
        if (method === "conversation_close") {
          if (stream) {
            event.streams.delete(params.stream);
            stream.closed = true;
            stream.inbox.length = 0;
            stream.wake?.();
          }
          return null;
        }
        if (!stream) throw new WireError("CONVERSATION_CLOSED", "对话已关闭");
        if (stream.wake) throw new WireError("IPC_BUSY", "该对话已有等待者");
        if (!stream.inbox.length) {
          const { promise, resolve } = Promise.withResolvers<void>();
          stream.wake = resolve;
          const onAbort = () => resolve();
          abort.signal.addEventListener("abort", onAbort, { once: true });
          try { await promise; }
          finally {
            abort.signal.removeEventListener("abort", onAbort);
            delete stream.wake;
          }
        }
        if (!scope.active() || stream.closed) throw new WireError("CONVERSATION_CLOSED", "对话已关闭");
        return this.messageSnapshot(stream.inbox.shift()!, scope);
      }
      default:
        throw new WireError("UNSUPPORTED_OPERATION", "不支持的宿主调用");
    }
  }

  offerMessage(update: MessageUpdate): void {
    let chat: string | undefined;
    for (const event of this.events.values()) {
      for (const stream of event.streams.values()) {
        if (update.outgoing && !stream.outgoing || update.edited && !stream.edited ||
            stream.peer !== undefined && stream.peer !== (chat ??= this.options.api.messageChatId(update.msg))) continue;
        if (stream.inbox.length === INBOX_SIZE) stream.inbox.shift();
        stream.inbox.push(update);
        stream.wake?.();
      }
    }
  }

  private messageSnapshot(update: MessageUpdate, scope: HostApi.CallScope): Frame {
    const snapshot = this.options.api.snapshotMessage(update.msg, scope);
    snapshot.edited = update.edited;
    snapshot.outgoing = update.outgoing;
    snapshot.out = update.outgoing;
    return snapshot;
  }

  private cleanFiles(event: RunningEvent): void {
    if (!event.gone || event.calls.size || !this.fileOwners.has(event)) return;
    this.fileOwners.delete(event);
    this.removingFiles++;
    void rm(event.scope.tmpDir, { recursive: true, force: true }).catch(error => {
      this.options.log("清理事件临时文件失败", error);
    }).finally(() => {
      this.removingFiles--;
      this.cleanRoot();
    });
  }

  private cleanRoot(): void {
    if (!this.exited || this.creatingRoot || this.fileOwners.size || this.removingFiles) return;
    void rmdir(this.tmpDir).catch(error => {
      if (!missing(error) && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") this.options.log("清理进程临时目录失败", error);
    });
  }

  async stop(): Promise<boolean> {
    if (this.exited) return true;
    if (this.reaping) return this.reaping;
    this.serving = false;
    this.stopping = true;
    this.finishProbe(false, "Python 正在停止");
    clearTimeout(this.startupTimer);
    for (const event of this.events.values()) this.cancel(event, "shutdown");
    const reap = async () => {
      if (this.transport.open && (this.activated || this.activationStarted)) {
        try {
          await this.submit("shutdown", () => ({ type: "shutdown" }), SHUTDOWN_MS, "control");
        } catch (error) {
          if (!this.exited) this.options.log("Python 优雅关闭失败", error);
        }
      }
      if (this.transport.open) await waitForExit(this.exit, 100);
      this.transport.close();
      if (this.exited || await waitForExit(this.exit, 750)) return true;
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        try { this.child.kill(signal); } catch (error) { this.options.log(`无法发送 ${signal}`, error); }
        if (await waitForExit(this.exit, 750)) return true;
      }
      return this.exited;
    };
    try { return await (this.reaping = reap()); }
    finally { this.reaping = undefined; }
  }
}

function hasReference(params: Frame): boolean {
  const pending: unknown[] = [params];
  while (pending.length) {
    const item = pending.pop();
    if (Array.isArray(item)) { for (const value of item) pending.push(value); }
    else if (isRecord(item)) {
      if (Object.prototype.hasOwnProperty.call(item, "ref")) return true;
      for (const key in item) pending.push(item[key]);
    }
  }
  return false;
}

export function startupFailure(error: unknown): SetupError {
  const code = (error as WireError | null)?.code;
  return new SetupError("启动握手", brief(error), code === "PROTOCOL_MISMATCH" || code === "RUNTIME_MISMATCH");
}
