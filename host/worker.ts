import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Duplex } from "node:stream";
import type { Api, TelegramClient } from "teleproto";
import type * as HostApi from "./api";
import { SetupError, missing } from "./artifact";
import { brief, HEALTH_COMMAND, parseReady, PROTOCOL_VERSION, type Ready, type ScanReport } from "./manifest";
import { isRecord, Transport, WireError, type Frame, type WriteTicket } from "./transport";

export const TOTAL_SLOTS = 16;
export const NON_COMMAND_SLOTS = 12;
export const EVENT_MS = 60_000;
export const PROBE_MS = 2_000;
export const READY_MS = 300_000;
export type Kind = "command" | "message" | "cron";
export type Request =
  | { kind: "command"; command: string; args: string; msg: Api.Message; trigger?: Api.Message; rewritten: boolean }
  | { kind: "message"; msg: Api.Message }
  | { kind: "cron"; task: string };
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
  task?: string;
  scope: HostApi.CallScope;
  open: boolean;
  cancelled: boolean;
  gone: boolean;
  fileOps: number;
  usesTemp: boolean;
  timer?: NodeJS.Timeout;
  ticket?: WriteTicket;
  finish(error?: WireError): void;
}
export interface WorkerOptions {
  tmp: string;
  report: ScanReport;
  version: string;
  client: TelegramClient;
  meId?: string;
  api: Pick<typeof HostApi, "snapshotMessage" | "handleCall">;
  onFault(worker: Worker, error: Error): void;
  onExit(worker: Worker): void;
  log(message: string, error?: unknown): void;
}

const idField = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;
const uint = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const fileMethods = { download: true, send_photo: true, send_file: true };
function errorFrame(id: string, error: WireError): Frame {
  return { type: "result", id, ok: false, error: { code: error.code, message: brief(error) } };
}
function parseError(value: unknown): WireError {
  if (!isRecord(value) || typeof value.code !== "string" || !/^[\w-]{1,64}$/.test(value.code) || typeof value.message !== "string") {
    throw new WireError("BAD_FRAME", "无效的 IPC 错误详情");
  }
  return new WireError(value.code, brief(value.message));
}
function resolveCallError(error: unknown): WireError {
  const code = (error as { code?: unknown } | null)?.code;
  return new WireError(typeof code === "string" && /^[\w-]{1,64}$/.test(code) ? code : "HOST_CALL_FAILED", brief(error));
}

function waitForExit(exit: Promise<void>, timeout: number): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeout);
    void exit.then(() => { clearTimeout(timer); resolve(true); });
  });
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
  readonly scan: ScanReport;
  exited = false;
  serving = false;
  stopping = false;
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
  private calls = new Set<string>();

  constructor(readonly child: ChildProcess, private options: WorkerOptions) {
    this.scan = options.report;
    this.tmpDir = join(options.tmp, `worker-${process.pid}-${child.pid ?? 0}-${randomUUID()}`);
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.exit = new Promise(resolve => { this.resolveExit = resolve; });
    const pipe = child.stdio[3];
    if (!(pipe instanceof Duplex)) throw new Error("无法建立 Python FD 3 双向通道");
    this.transport = new Transport(pipe, frame => this.receive(frame), error => this.disconnect(error));
    child.once("error", error => {
      this.transport.close(error);
      if (!child.pid) this.didExit(null, null);
    });
    child.once("exit", (code, signal) => this.didExit(code, signal));
    this.startupTimer = setTimeout(() => {
      this.transport.close(new WireError("READY_TIMEOUT", "等待 Python ready 超过 30 秒"));
    }, READY_MS);
    try {
      this.initTicket = this.transport.send({
        type: "init", protocol_version: PROTOCOL_VERSION, me_id: options.meId, scan: this.scan.scan,
      }, "handshake");
    } catch (error) { this.transport.close(error as Error); }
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
      this.manifest = parseReady(frame, this.scan.scan, this.options.version);
      clearTimeout(this.startupTimer);
      this.resolveReady(this.manifest);
      return;
    }
    switch (frame.type) {
      case "call":
        void this.handleCall(frame).catch(error => this.transport.close(error as Error));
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
    let resolve!: (value: Probe) => void;
    const done = new Promise<Probe>(fulfill => { resolve = fulfill; });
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
    } else if (event) {
      event.gone = true;
      this.events.delete(event.id);
      this.finishEvent(event, error);
      this.cleanFiles(event);
    }
  }

  capacity(): { command: number; other: number } {
    let cancelled = 0, cancelledOther = 0, other = 0;
    for (const event of this.events.values()) {
      if (event.kind !== "command") other++;
      if (event.cancelled) {
        cancelled++;
        if (event.kind !== "command") cancelledOther++;
      }
    }
    const count = this.events.size;
    const command = count >= TOTAL_SLOTS && count - cancelled < TOTAL_SLOTS ? cancelled : 0;
    return { command, other: (count >= TOTAL_SLOTS || other >= NON_COMMAND_SLOTS) &&
      count - cancelled < TOTAL_SLOTS && other - cancelledOther < NON_COMMAND_SLOTS ? cancelled : 0 };
  }

  dispatch(request: Request, eventMs = EVENT_MS): Promise<void> {
    if (!this.serving || !this.transport.open) return Promise.reject(new WireError("IPC_CLOSED", "Python 当前不可分发"));
    let other = 0;
    for (const event of this.events.values()) {
      if (request.kind === "cron" && event.task === request.task) return Promise.reject(new WireError("TASK_RUNNING", "上次定时任务尚未退出"));
      if (event.kind !== "command") other++;
    }
    if (this.events.size >= TOTAL_SLOTS || (request.kind !== "command" && other >= NON_COMMAND_SLOTS)) {
      return Promise.reject(new WireError("IPC_BUSY", "Python 忙碌，请稍后重试"));
    }
    const id = `e${++this.seq}`;
    let resolve!: () => void;
    let reject!: (error: WireError) => void;
    const done = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    const event: RunningEvent = {
      id, kind: request.kind, task: request.kind === "cron" ? request.task : undefined,
      open: true, cancelled: false, gone: false, fileOps: 0, usesTemp: false,
      scope: {
        client: this.options.client, refs: new Map(), tmpDir: join(this.tmpDir, id),
        active: () => event.open && this.serving && this.transport.open,
        register: value => {
          if (!event.scope.active()) throw new WireError("EVENT_CLOSED", "事件已结束");
          const ref = `${id}:r${++this.seq}`;
          event.scope.refs.set(ref, value);
          return ref;
        },
      },
      finish: error => error ? reject(error) : resolve(),
    };
    try {
      const frame: Frame = { type: "event", id, kind: request.kind };
      if (request.kind === "cron") frame.task = request.task;
      else {
        const snapshot = this.options.api.snapshotMessage(request.msg, event.scope);
        frame.message = snapshot;
        if (request.kind === "command") {
          if (request.rewritten) snapshot.entities = [];
          frame.command = request.command;
          frame.args = request.args;
          frame.trigger = request.trigger ? this.options.api.snapshotMessage(request.trigger, event.scope) : null;
        }
      }
      event.ticket = this.transport.send(frame);
      this.events.set(id, event);
      event.timer = setTimeout(() => this.cancel(event, "timeout"), eventMs);
    } catch (error) { this.finishEvent(event, resolveCallError(error)); }
    return done;
  }

  private finishEvent(event: RunningEvent, error?: WireError): void {
    if (!event.open) return;
    clearTimeout(event.timer);
    event.open = false;
    event.scope.refs.clear();
    event.finish(error);
  }

  private cancel(event: RunningEvent, reason: "shutdown" | "timeout"): void {
    if (!event.open) return;
    this.finishEvent(event, reason === "timeout" ? new WireError("EVENT_TIMEOUT", "Python 事件执行超时") : new WireError("IPC_CLOSED", "Python 运行时正在停止"));
    if (event.ticket?.remove()) {
      event.gone = true;
      this.events.delete(event.id);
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
    if (!idField(eventId) || !idField(target) || !idField(method) || !isRecord(params)) {
      this.transport.send(errorFrame(id, new WireError("INVALID_CALL", "IPC 调用参数无效")), "control");
      return;
    }
    const event = this.events.get(eventId);
    if (!event?.scope.active()) {
      const hasRef = target !== "client" || hasReference(params);
      this.transport.send(errorFrame(id, hasRef ? new WireError("INVALID_REF", "对象引用已失效") :
        new WireError("EVENT_CLOSED", "事件已结束")), "control");
      return;
    }
    if (target !== "client" && !event.scope.refs.has(target)) {
      this.transport.send(errorFrame(id, new WireError("INVALID_REF", "对象引用已失效")), "control");
      return;
    }
    this.calls.add(id);
    const file = Object.prototype.hasOwnProperty.call(fileMethods, method);
    if (file) {
      event.fileOps++;
      if (method === "download") {
        event.usesTemp = true;
        this.fileOwners.add(event);
      }
    }
    try {
      let reply: Frame;
      try {
        const value = await this.options.api.handleCall(method, target, params, event.scope, id);
        reply = { type: "result", id, ok: true, value: value ?? null };
      } catch (error) {
        this.options.log(`调用 ${method} 失败`, error);
        if (!event.scope.active()) return;
        this.transport.send(errorFrame(id, resolveCallError(error)), "control");
        return;
      }
      if (!event.scope.active()) return;
      try { this.transport.send(reply); }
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
      if (file) {
        event.fileOps--;
        this.cleanFiles(event);
      }
    }
  }

  private cleanFiles(event: RunningEvent): void {
    if (!event.gone || event.fileOps || !event.usesTemp || !this.fileOwners.delete(event)) return;
    void rm(event.scope.tmpDir, { recursive: true, force: true }).then(async () => {
      if (this.fileOwners.size) return;
      await rmdir(this.tmpDir).catch(error => {
        if (!missing(error) && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
      });
    }).catch(error => this.options.log("清理事件临时文件失败", error));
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
