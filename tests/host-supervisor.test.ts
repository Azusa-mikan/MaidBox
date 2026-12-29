import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { Files } from "../host/artifact";
import { parseReady, parseScan, PROTOCOL_VERSION, type ScanReport } from "../host/manifest";
import { RecoveryBackoff, Supervisor } from "../host/supervisor";
import { encode, FrameReader, type Frame } from "../host/transport";
import { EVENT_MS, NON_COMMAND_SLOTS, Worker, type Request, type WorkerOptions } from "../host/worker";

const version = "0.1.0";
const report: ScanReport = {
  scan: { files: ["hello.py"], commands: [{ file: "hello.py", handler: "hello", name: "hello", description: "" }],
    listeners: [], cronTasks: [{ id: "hello.py:cron", cron: "0 8 * * *" }] }, failures: [],
};
const plugin = { id: "hello", file: "hello.py", enabled: true };
const manifest = {
  loadedFiles: ["hello.py"], activeCommands: ["hello"], listeners: [], cronTasks: report.scan.cronTasks, failures: [], plugins: [plugin],
};
const ready: Frame = {
  type: "ready", protocol_version: PROTOCOL_VERSION, runtime_version: version, python_version: "3.13.9", python_path: "/python",
  ...manifest,
};
const command = { kind: "command", command: "hello", args: "", msg: {} as never, rewritten: false } as const;

class Peer extends EventEmitter {
  readonly received: Frame[] = [];
  readonly socket: Duplex;
  readonly pid = process.pid;
  autoExit = true;
  probes = true;
  beforeReady?: Frame;
  activation?: Frame | false;
  management?: Frame;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    const reader = new FrameReader();
    this.socket = new Duplex({
      read() {},
      write: (bytes: Buffer, _encoding, done) => {
        reader.push(bytes, frame => {
          this.received.push(frame);
          this.respond(frame);
        });
        done();
      },
      destroy: (error, done) => {
        done(error);
        if (this.autoExit) queueMicrotask(() => this.finish());
      },
    });
  }

  get stdio() { return [null, null, null, this.socket]; }
  kill(signal: NodeJS.Signals): boolean { if (this.autoExit) this.finish(signal); return true; }
  send(frame: Frame): void { this.socket.push(encode(frame)); }
  finish(signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = signal ? null : 0;
    this.signalCode = signal;
    this.emit("exit", this.exitCode, this.signalCode);
  }

  private respond(frame: Frame): void {
    if (frame.type === "init") this.send(this.beforeReady ?? ready);
    else if (frame.type === "ping") this.send({ type: "pong", id: frame.id, rss_bytes: 5, active_tasks: 0, pending_calls: 0 });
    else if (frame.type === "event" && frame.internal && this.probes) this.send({ type: "result", id: frame.id, ok: true, value: "ok" });
    else if (frame.type === "activate" && this.activation !== false) {
      this.send({ type: "result", id: frame.id, ok: true, value: this.activation ?? manifest });
    } else if (frame.type === "manage" && this.management) {
      this.send({ type: "result", id: frame.id, ok: true, value: this.management });
    } else if (frame.type === "shutdown") {
      this.send({ type: "result", id: frame.id, ok: true, value: null });
    }
  }
}

class NativeUpdate {
  constructor(readonly name: string | null, readonly id: number, readonly privatePayload = false) {}
}

const defaultApi: WorkerOptions["api"] = {
  snapshotMessage: (msg, scope) => ({ ref: scope.register(msg), id: msg.id, entities: [] }),
  messageChatId: msg => String(msg.chatId),
  handleCall: async () => null,
  peer: value => String(value),
  releasePages() {},
  updateName: update => update instanceof NativeUpdate ? update.name : null,
  snapshotUpdate: (update, scope) => update instanceof NativeUpdate && !update.privatePayload ?
    { name: update.name, update: { id: update.id, ref: scope.register(update) } } : null,
};

function workerOptions(tmp: string, extra: Partial<WorkerOptions> = {}): WorkerOptions {
  return { api: defaultApi, client: { getPeerId: async (id: unknown) => String(id) } as WorkerOptions["client"],
    me: async () => ({ _type: "User", id: "9007199254740993" }), log() {}, onExit() {}, onFault() {}, tmp, report, version, ...extra };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "condition did not become true");
    await setImmediate();
  }
}

async function fixture(t: TestContext, api = defaultApi) {
  const root = await mkdtemp(join(tmpdir(), "maidbox-host-"));
  const files = new Files(root, version);
  const peers: Peer[] = [];
  const crons = new Map<string, () => void>();
  const updates = new Set<(native: unknown) => void>();
  let spawned = 0;
  let valid = true;
  let scans = 0;
  const scan = { report };
  files.scan = async () => { scans++; return { report: scan.report, pythonVersion: "3.13.9" }; };
  const supervisor = new Supervisor(files, {
    valid: () => valid,
    spawn: (report, callbacks) => {
      const peer = peers[spawned] ?? (peers[spawned] = new Peer());
      spawned++;
      return new Worker(peer as unknown as ChildProcess, workerOptions(files.tmp, { ...callbacks, report, api }));
    },
    cron: (id, _expression, run) => {
      assert.equal(crons.has(id), false, "old cron remained registered");
      crons.set(id, run);
      return () => { crons.delete(id); };
    },
    updates: hook => {
      assert.equal(updates.size, 0, "already subscribed to native updates");
      updates.add(hook);
      return () => { updates.delete(hook); };
    },
    log() {},
  });
  t.after(async () => {
    valid = false;
    await supervisor.cleanup();
    await rm(root, { recursive: true, force: true });
  });
  return { files, supervisor, peers, crons, updates, scan, get scans() { return scans; }, get spawned() { return spawned; } };
}

function events(peer: Peer): Frame[] {
  return peer.received.filter(frame => frame.type === "event" && !frame.internal);
}

test("package handler paths and plugin identities are checked against static declarations", () => {
  const entry = "pack/__init__.py", module = "pack/handlers.py";
  const handler = { file: module, handler: "edited", priority: 9, edited: true, outgoing: false };
  const plugin = { id: "package-id", file: entry, enabled: true };
  const wireScan = { files: [entry, module], commands: [], cronTasks: [], listeners: [handler], plugins: [{ id: plugin.id, file: entry }], failures: [] };
  const { scan } = parseScan(wireScan);
  const frame = { ...ready, loadedFiles: [entry], activeCommands: [], cronTasks: [], listeners: [handler], plugins: [plugin] };
  assert.deepEqual(parseReady(frame, scan, version).listeners, [handler]);
  assert.throws(() => parseReady({ ...frame, listeners: [{ ...handler, outgoing: true }] }, scan, version), { code: "BAD_MANIFEST" });
  assert.throws(() => parseReady({ ...frame, plugins: [{ ...plugin, id: "not-scanned" }] }, scan, version), { code: "BAD_MANIFEST" });
  assert.throws(() => parseScan({ ...wireScan, files: [module] }), { code: "BAD_MANIFEST" });
  assert.throws(() => parseReady({ ...frame, updates: ["authorization"] }, scan, version), { code: "BAD_MANIFEST" });
  assert.throws(() => parseReady({ ...frame, updates: ["poll", "poll"] }, scan, version), { code: "BAD_MANIFEST" });
});

test("candidate failing its first command probe preserves the old runtime and cron", async t => {
  const { supervisor, peers, crons } = await fixture(t);
  peers[1] = new Peer();
  peers[1].probes = false;
  supervisor.begin(report);
  await waitUntil(() => !!supervisor.active);
  const old = supervisor.active;
  const reload = assert.rejects(supervisor.change("reload"), /仍在使用原运行时.*仅命令探测超时/);
  await waitUntil(() => peers[1].received.some(frame => frame.type === "ping"));
  await assert.rejects(supervisor.change("uninstall"), /reload 正在执行/);
  crons.get("maidbox:hello.py:cron")!();
  await waitUntil(() => events(peers[0]).length === 1);
  await reload;
  assert.equal(supervisor.active, old);
  assert.equal(supervisor.health?.failures, 0);
  assert.equal(events(peers[1]).length, 0);
  assert.equal(peers[1].received.some(frame => frame.type === "activate"), false);
  assert.equal(peers[1].exitCode, 0);
  assert.equal(crons.size, 1);
});

test("hot switch waits for old exit and never forwards a stale cron callback", async t => {
  const { supervisor, peers, crons } = await fixture(t);
  supervisor.begin(report);
  await waitUntil(() => !!supervisor.active);
  const old = supervisor.active!;
  const staleCron = crons.get("maidbox:hello.py:cron")!;
  peers[0].autoExit = false;
  const reload = supervisor.change("reload");
  await waitUntil(() => old.stopping);
  await delay(120);
  assert.equal(supervisor.active, undefined);
  assert.equal(crons.size, 0);
  assert.equal(peers[0].received.some(frame => frame.type === "shutdown"), true);
  assert.equal(peers[1].received.some(frame => frame.type === "activate"), false);
  peers[0].finish();
  assert.equal(await reload, "switched");
  assert.notEqual(supervisor.active, old);
  staleCron();
  await setImmediate();
  assert.equal(events(peers[1]).length, 0);
  crons.get("maidbox:hello.py:cron")!();
  await waitUntil(() => events(peers[1]).length === 1);
});

test("normal saturation is healthy; cancelled execution requires three consecutive blocked rounds", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const host = await fixture(t);
  const { supervisor, peers } = host;
  supervisor.begin(report);
  await waitUntil(() => !!supervisor.active);
  const old = supervisor.active!;
  const fill = (short?: number) => Array.from({ length: NON_COMMAND_SLOTS }, (_, index) =>
    old.dispatch({ kind: "cron", task: `test-${index}` }, index === 0 ? short : undefined).catch(error => error.code));
  async function round() {
    t.mock.timers.tick(5_000);
    await setImmediate();
  }
  const full = fill();
  await waitUntil(() => events(peers[0]).length === NON_COMMAND_SLOTS);
  for (let n = 0; n < 3; n++) await round();
  assert.equal(supervisor.active, old);
  assert.deepEqual(supervisor.health?.blocked, { command: 0, other: 0 });
  for (const frame of events(peers[0])) peers[0].send({ type: "result", id: frame.id, ok: true, value: null });
  assert.deepEqual(await Promise.all(full), full.map(() => undefined));
  const bad = fill(25);
  assert.equal(await bad[0], "EVENT_TIMEOUT");
  await waitUntil(() => peers[0].received.some(frame => frame.type === "cancel"));
  assert.deepEqual(old.capacity(), { command: 0, other: 1 });
  await round();
  await round();
  assert.equal(supervisor.health?.blocked.other, 2);
  assert.equal(supervisor.active, old);
  await round();
  await waitUntil(() => !!supervisor.active && supervisor.active !== old);
  assert.equal(old.exited, true);
  assert.equal(host.scans, 1);
  assert.equal(host.spawned, 2);
  await Promise.all(bad);
});

test("file cleanup waits for both operation settlement and confirmed child exit", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-files-"));
  const peer = new Peer();
  peer.autoExit = false;
  const io = Promise.withResolvers<void>();
  let path: string | undefined;
  let referenceScope: Parameters<WorkerOptions["api"]["handleCall"]>[3] | undefined;
  const worker = new Worker(peer as unknown as ChildProcess, workerOptions(root, {
    api: { ...defaultApi, async handleCall(_method, _target, _params, scope) {
      referenceScope = scope;
      await mkdir(scope.tmpDir, { recursive: true });
      const download = join(scope.tmpDir, "payload");
      await writeFile(download, "test-file");
      path = download;
      await io.promise;
      return download;
    } },
  }));
  t.after(async () => { peer.finish(); io.resolve(); await worker.stop(); await rm(root, { recursive: true, force: true }); });
  await worker.ready;
  worker.serving = true;
  const command = worker.dispatch({ kind: "command", command: "hello", args: "", msg: {} as never, rewritten: false });
  const failed = assert.rejects(command, { code: "IPC_CLOSED" });
  await waitUntil(() => events(peer).length === 1);
  const event = events(peer)[0];
  peer.send({ type: "call", id: "c1", event: event.id, target: (event.message as Frame).ref, method: "download", params: {} });
  await waitUntil(() => !!path);
  worker.transport.close();
  await failed;
  assert.equal(referenceScope?.active(), false);
  assert.equal(referenceScope?.refs.size, 0);
  assert.equal(await readFile(path!, "utf8"), "test-file");
  peer.finish();
  assert.equal(await readFile(path!, "utf8"), "test-file");
  io.resolve();
  await waitUntil(() => !worker.transport.open && worker.exited);
  for (let n = 0; n < 100; n++) {
    try { await readFile(path!); }
    catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ENOENT"); return; }
    await delay(10);
  }
  assert.fail("event temporary files remained after both owners finished");
});

test("pre-ready traffic closes the connection; a real extra fd is bidirectional", async t => {
  const peer = new Peer();
  peer.beforeReady = { type: "pong", id: "p0" };
  const wrong = new Worker(peer as unknown as ChildProcess, workerOptions(tmpdir()));
  await assert.rejects(wrong.ready, { code: "BAD_HANDSHAKE" });
  await wrong.exit;

  const child = spawn(process.execPath, ["-e", `
    const socket = new (require('node:net').Socket)({fd: 3});
    let data = Buffer.alloc(0);
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      while (data.length >= 4 && data.length >= 4 + data.readUInt32BE()) {
        const n = data.readUInt32BE() + 4;
        const frame = JSON.parse(data.subarray(4, n)); data = data.subarray(n);
        if (frame.type === 'init' && (frame.protocol_version !== ${PROTOCOL_VERSION} ||
            frame.me?.id !== '9007199254740993' || frame.me.ref || !frame.tmp_dir)) process.exit(2);
        const response = Buffer.from(JSON.stringify(frame.type === 'init' ? ${JSON.stringify(ready)} :
          frame.type === 'ping' ? {type: 'pong', id: frame.id, rss_bytes: 3, active_tasks: 0, pending_calls: 0} :
          {type: 'result', id: frame.id, ok: true, value: 'ok'}));
        const header = Buffer.alloc(4); header.writeUInt32BE(response.length);
        socket.write(Buffer.concat([header, response]));
      }
    });
  `], { stdio: ["ignore", "ignore", "inherit", "pipe"] });
  const worker = new Worker(child, workerOptions(tmpdir()));
  t.after(() => worker.stop().then(() => {}));
  await worker.ready;
  assert.equal((await worker.probe()).ok, true);
  assert.equal(await worker.stop(), true);
});

async function hostCall(peer: Peer, id: string, event: unknown, method: string, params: Frame = {}): Promise<Frame> {
  peer.send({ type: "call", id, event, method, params, target: "host" });
  await waitUntil(() => peer.received.some(frame => frame.type === "result" && frame.id === id));
  return peer.received.find(frame => frame.type === "result" && frame.id === id)!;
}

function update(id: number, chatId = "123", outgoing = false, edited = false): Extract<Request, { kind: "message" }> {
  return { kind: "message", msg: { id, chatId } as unknown as Extract<Request, { kind: "message" }>["msg"], outgoing, edited };
}

test("candidate owns no host references; activation child scopes are isolated and revoked", async t => {
  const { supervisor, peers } = await fixture(t);
  const peer = peers[0] = new Peer();
  peer.activation = false;
  supervisor.begin(report);
  await waitUntil(() => peer.received.some(frame => frame.type === "activate"));
  const activate = peer.received.find(frame => frame.type === "activate")!;
  const health = peer.received.find(frame => frame.internal === true)!;
  assert.equal(supervisor.active, undefined);
  assert.equal(((await hostCall(peer, "c0", health.id, "scope_open")).error as Frame).code, "EVENT_CLOSED");
  const child = (await hostCall(peer, "c1", activate.id, "scope_open")).value as Frame;
  assert.notEqual(child.event, activate.id);
  assert.equal(child.tmp_dir, join(supervisor.worker!.tmpDir, String(child.event)));
  assert.equal(((await hostCall(peer, "c2", child.event, "scope_close", { event: child.event })).error as Frame).code, "EVENT_CLOSED");
  peer.send({ type: "result", id: activate.id, ok: true, value: manifest });
  // A due job can arrive in the same input read as the activation result.
  peer.send({ type: "background", id: "job1", task: "token", plugin: "hello" });
  await waitUntil(() => events(peer).some(frame => frame.kind === "background"));
  const task = events(peer).find(frame => frame.kind === "background")!;
  assert.notEqual(task.id, activate.id);
  peer.send({ type: "background", id: "job2", task: "token", plugin: "hello" });
  await waitUntil(() => peer.received.some(frame => frame.id === "job2"));
  assert.equal((peer.received.find(frame => frame.id === "job2")?.error as Frame).code, "TASK_RUNNING");
  assert.equal(((await hostCall(peer, "c3", child.event, "scope_open")).error as Frame).code, "EVENT_CLOSED");
});

test("single-plugin update uses a fresh scan, preserves other loaded handlers and replaces only changed cron", async t => {
  const { supervisor, peers, crons, scan } = await fixture(t);
  const untouched = { file: "other.py", handler: "other", name: "other", description: "" };
  const original = { scan: { ...report.scan, files: [plugin.file, "other.py"], commands: [...report.scan.commands, untouched],
    cronTasks: [...report.scan.cronTasks, { id: "other.py:cron", cron: "0 9 * * *" }] }, failures: [] };
  const prepared = { ...manifest, loadedFiles: original.scan.files, activeCommands: ["hello", "other"], cronTasks: original.scan.cronTasks,
    plugins: [plugin, { id: "other", file: "other.py", enabled: true }] };
  const peer = peers[0] = new Peer();
  peer.beforeReady = { ...ready, ...prepared };
  peer.activation = prepared;
  supervisor.begin(original);
  await waitUntil(() => crons.size === 2);
  const old = crons.get("maidbox:hello.py:cron")!;
  const other = crons.get("maidbox:other.py:cron")!;
  const worker = supervisor.active;
  const changedCron = { id: "hello.py:cron", cron: "0 18 * * *" };
  scan.report = { scan: { ...report.scan, commands: [{ ...report.scan.commands[0], name: "renamed" }], cronTasks: [changedCron] }, failures: [] };
  peer.management = { ...prepared, activeCommands: ["renamed", "other"], cronTasks: [changedCron, original.scan.cronTasks[1]],
    error: { code: "PARTIAL", message: "有变更" } };
  await assert.rejects(supervisor.change("reload", "hello"), { code: "PARTIAL" });
  assert.equal(supervisor.active, worker);
  assert.deepEqual(worker?.manifest?.activeCommands, ["renamed", "other"]);
  assert.equal(crons.get("maidbox:other.py:cron"), other);
  assert.notEqual(crons.get("maidbox:hello.py:cron"), old);
  old();
  await setImmediate();
  assert.deepEqual(events(peer), []);
});

test("long-lived ordinary commands can receive conversations without a listener and preserve scope ownership", async t => {
  const { supervisor, peers } = await fixture(t);
  supervisor.begin(report);
  await waitUntil(() => !!supervisor.active);
  const peer = peers[0];
  const worker = supervisor.active!;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const dispatch = worker.dispatch(command);
    await waitUntil(() => events(peer).length === 1);
    const event = events(peer)[0];
    const stream = (await hostCall(peer, "open", event.id, "conversation_open", { peer: "123", edited: true })).value;
    await supervisor.listen(update(18, "456", false, true));
    await supervisor.listen(update(19, "123", true, true));
    peer.send({ type: "call", id: "next", event: event.id, method: "conversation_next", params: { stream }, target: "host" });
    t.mock.timers.tick(EVENT_MS * 2);
    await setImmediate();
    assert.equal(peer.received.some(frame => frame.id === "next" || frame.type === "cancel"), false);
    await supervisor.listen(update(42, "123", false, true));
    await waitUntil(() => peer.received.some(frame => frame.id === "next"));
    const message = peer.received.find(frame => frame.id === "next")!.value as Frame;
    assert.equal(message.id, 42);
    assert.equal(message.edited, true);
    assert.equal(message.outgoing, false);
    assert.match(String(message.ref), new RegExp(`^${event.id}:`));
    assert.equal(events(peer).length, 1);
    const own = (await hostCall(peer, "own", event.id, "conversation_open", { peer: "123", edited: true, outgoing: true })).value;
    await supervisor.listen(update(43, "123", true, true));
    const edited = (await hostCall(peer, "self-edit", event.id, "conversation_next", { stream: own })).value as Frame;
    assert.equal(edited.id, 43);
    assert.equal(edited.outgoing, true);
    peer.send({ type: "result", id: event.id, ok: true, value: null });
    await dispatch;
    assert.equal(((await hostCall(peer, "expired", event.id, "conversation_next", { stream })).error as Frame).code, "EVENT_CLOSED");
  } finally { t.mock.timers.reset(); }
});

test("explicit outgoing/edited listener declarations gate host updates", async t => {
  const { supervisor, peers } = await fixture(t);
  const listeners = [
    { file: "hello.py", handler: "normal", priority: 0, outgoing: false, edited: false },
    { file: "hello.py", handler: "out", priority: 7, outgoing: true, edited: false },
    { file: "hello.py", handler: "edit", priority: 5, outgoing: false, edited: true },
  ];
  const peer = peers[0] = new Peer();
  peer.beforeReady = { ...ready, listeners };
  peer.activation = { ...manifest, listeners };
  supervisor.begin({ scan: { ...report.scan, listeners }, failures: [] });
  await waitUntil(() => !!supervisor.active);
  await supervisor.listen(update(1, "123", true, true));
  assert.deepEqual(events(peer), []);
  const outgoing = supervisor.listen(update(2, "123", true));
  const editing = supervisor.listen(update(3, "123", false, true));
  await waitUntil(() => events(peer).length === 2);
  assert.deepEqual(events(peer).map(frame => [frame.outgoing, frame.edited]), [[true, false], [false, true]]);
  for (const frame of events(peer)) peer.send({ type: "result", id: frame.id, ok: true, value: null });
  await Promise.all([outgoing, editing]);
});

test("native updates are filtered before snapshotting, projected once, and unsubscribed on manifest change and exit", async t => {
  const projected: number[] = [];
  const { supervisor, peers, updates } = await fixture(t, { ...defaultApi,
    snapshotUpdate(update, scope) {
      if (update instanceof NativeUpdate) projected.push(update.id);
      return defaultApi.snapshotUpdate(update, scope);
    },
  });
  const onlyPoll = { ...manifest, updates: ["poll"] };
  const peer = peers[0] = new Peer();
  peer.beforeReady = { ...ready, ...onlyPoll };
  peer.activation = false;
  supervisor.begin(report);
  await waitUntil(() => peer.received.some(frame => frame.type === "activate"));
  assert.equal(updates.size, 0);
  peer.send({ type: "result", id: peer.received.find(frame => frame.type === "activate")!.id, ok: true, value: onlyPoll });
  await waitUntil(() => updates.size === 1);
  const native = [...updates][0];
  native(new NativeUpdate("user_status", 1));
  native(new NativeUpdate(null, 2));
  native(new NativeUpdate("poll", 3));
  await waitUntil(() => events(peer).length === 1);
  assert.deepEqual(projected, [3]);
  const typed = events(peer)[0];
  assert.equal(typed.name, "poll");
  assert.match(String((typed.update as Frame).ref), new RegExp(`^${typed.id}:`));
  peer.send({ type: "result", id: typed.id, ok: true, value: null });
  peer.management = { ...manifest, updates: ["poll", "raw_update"] };
  await supervisor.change("reload", plugin.id);
  assert.equal([...updates][0], native);
  native(new NativeUpdate(null, 4, true));
  native(new NativeUpdate("poll", 5));
  native(new NativeUpdate(null, 6));
  await waitUntil(() => events(peer).length === 3);
  assert.deepEqual(projected, [3, 4, 5, 6]);
  assert.deepEqual(events(peer).map(frame => [(frame.update as Frame).id, frame.name]), [[3, "poll"], [5, "poll"], [6, null]]);
  for (const frame of events(peer).slice(1)) peer.send({ type: "result", id: frame.id, ok: true, value: null });
  peer.management = { ...manifest };
  await supervisor.change("reload", plugin.id);
  assert.equal(updates.size, 0);
  native(new NativeUpdate("poll", 7));
  assert.deepEqual(projected, [3, 4, 5, 6]);
  peer.management = { ...onlyPoll };
  await supervisor.change("reload", plugin.id);
  const previous = [...updates][0];
  const replacement = peers[1] = new Peer();
  replacement.beforeReady = { ...ready, ...onlyPoll };
  replacement.activation = onlyPoll;
  assert.equal(await supervisor.change("reload"), "switched");
  assert.equal(updates.size, 1);
  const last = [...updates][0];
  assert.notEqual(last, previous);
  previous(new NativeUpdate("poll", 8));
  last(new NativeUpdate("poll", 9));
  await waitUntil(() => events(replacement).length === 1);
  assert.equal((events(replacement)[0].update as Frame).id, 9);
  replacement.send({ type: "result", id: events(replacement)[0].id, ok: true, value: null });
  await supervisor.cleanup();
  last(new NativeUpdate("poll", 10));
  assert.equal(updates.size, 0);
  assert.deepEqual(projected, [3, 4, 5, 6, 9]);
});

test("call progress is opt-in and call cancellation does not invalidate sibling RPCs", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-progress-"));
  const peer = new Peer();
  const deferred = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const worker = new Worker(peer as unknown as ChildProcess, workerOptions(root, { api: {
    ...defaultApi, async handleCall(method, _target, _params, scope, id) {
      if (method !== "send_document") throw Object.assign(new Error("Flood wait"), { code: "FLOOD_WAIT", value: 17 });
      assert.ok(id);
      signal = scope.signal?.(id);
      scope.progress?.(id, 4, null);
      await deferred.promise;
      scope.progress?.(id, 8, 8);
      return null;
    },
  } }));
  t.after(async () => { deferred.resolve(); await worker.stop(); await rm(root, { recursive: true, force: true }); });
  await worker.ready;
  worker.healthy = true;
  await worker.activate();
  const dispatch = worker.dispatch(command);
  await waitUntil(() => events(peer).length === 1);
  const event = events(peer)[0];
  peer.send({ type: "call", event: event.id, id: "p1", target: "client", method: "send_document", params: {}, progress: true });
  await waitUntil(() => peer.received.some(frame => frame.type === "call_progress"));
  assert.deepEqual(peer.received.find(frame => frame.type === "call_progress"),
    { type: "call_progress", event: event.id, id: "p1", current: 4, total: null });
  peer.send({ type: "call_cancel", event: event.id, id: "p1" });
  await waitUntil(() => signal?.aborted === true);
  deferred.resolve();
  peer.send({ type: "call", event: event.id, id: "rpc", target: "client", method: "get_me", params: {} });
  await waitUntil(() => peer.received.some(frame => frame.id === "rpc"));
  assert.deepEqual(peer.received.find(frame => frame.id === "rpc")?.error, { code: "FLOOD_WAIT", message: "Flood wait", value: 17 });
  assert.equal(peer.received.filter(frame => frame.id === "p1").length, 1);
  peer.send({ type: "result", id: event.id, ok: true, value: null });
  await dispatch;
});

test("backoff retries immediately, doubles to the cap, then resets after stability", () => {
  const backoff = new RecoveryBackoff();
  assert.deepEqual(Array.from({ length: 10 }, () => backoff.next()), [0, 5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
  backoff.reset();
  assert.equal(backoff.next(), 0);
});
