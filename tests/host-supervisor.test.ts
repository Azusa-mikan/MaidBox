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
import type { ScanReport } from "../host/manifest";
import { RecoveryBackoff, Supervisor } from "../host/supervisor";
import { encode, FrameReader, type Frame } from "../host/transport";
import { NON_COMMAND_SLOTS, Worker, type WorkerOptions } from "../host/worker";

const version = "0.1.0";
const report: ScanReport = {
  scan: { files: ["hello.py"], commands: [{ file: "hello.py", handler: "hello", name: "hello", description: "" }],
    listeners: [], cronTasks: [{ id: "hello.py:cron", cron: "0 8 * * *" }] }, failures: [],
};
const ready: Frame = {
  type: "ready", protocol_version: 1, runtime_version: version, python_version: "3.13.9", python_path: "/python",
  loadedFiles: report.scan.files, activeCommands: ["hello"], listeners: [], cronTasks: report.scan.cronTasks, failures: [],
};
const task = { kind: "cron", task: "hello.py:cron" } as const;

class Peer extends EventEmitter {
  readonly received: Frame[] = [];
  readonly socket: Duplex;
  readonly pid = process.pid;
  autoExit = true;
  probes = true;
  beforeReady?: Frame;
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
  }
}

const defaultApi: WorkerOptions["api"] = {
  snapshotMessage: (msg, scope) => ({ ref: scope.register(msg), entities: [] }),
  handleCall: async () => null,
};

function workerOptions(tmp: string, extra: Partial<WorkerOptions> = {}): WorkerOptions {
  return { api: defaultApi, client: {} as WorkerOptions["client"], log() {}, onExit() {}, onFault() {}, tmp, report, version, ...extra };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "condition did not become true");
    await setImmediate();
  }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "maidbox-host-"));
  const files = new Files(root, version);
  const peers: Peer[] = [];
  const crons = new Map<string, () => void>();
  let spawned = 0;
  let valid = true;
  let scans = 0;
  files.scan = async () => { scans++; return { report, pythonVersion: "3.13.9" }; };
  const supervisor = new Supervisor(files, {
    valid: () => valid,
    spawn: (_report, callbacks) => {
      const peer = peers[spawned] ?? (peers[spawned] = new Peer());
      spawned++;
      return new Worker(peer as unknown as ChildProcess, workerOptions(files.tmp, callbacks));
    },
    cron: (id, _expression, run) => {
      assert.equal(crons.has(id), false, "old cron remained registered");
      crons.set(id, run);
      return () => { crons.delete(id); };
    },
    log() {},
  });
  t.after(async () => {
    valid = false;
    await supervisor.cleanup();
    await rm(root, { recursive: true, force: true });
  });
  return { files, supervisor, peers, crons, get scans() { return scans; }, get spawned() { return spawned; } };
}

function events(peer: Peer): Frame[] {
  return peer.received.filter(frame => frame.type === "event" && !frame.internal);
}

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
  assert.equal(events(peers[1]).length, 0);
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
        if (frame.type === 'init' && (frame.protocol_version !== 1 || frame.me_id !== '9007199254740993')) process.exit(2);
        const response = Buffer.from(JSON.stringify(frame.type === 'init' ? ${JSON.stringify(ready)} :
          frame.type === 'ping' ? {type: 'pong', id: frame.id, rss_bytes: 3, active_tasks: 0, pending_calls: 0} :
          {type: 'result', id: frame.id, ok: true, value: 'ok'}));
        const header = Buffer.alloc(4); header.writeUInt32BE(response.length);
        socket.write(Buffer.concat([header, response]));
      }
    });
  `], { stdio: ["ignore", "ignore", "inherit", "pipe"] });
  const worker = new Worker(child, workerOptions(tmpdir(), { meId: "9007199254740993" }));
  t.after(() => worker.stop().then(() => {}));
  await worker.ready;
  assert.equal((await worker.probe()).ok, true);
  assert.equal(await worker.stop(), true);
});

test("backoff retries immediately, doubles to the cap, then resets after stability", () => {
  const backoff = new RecoveryBackoff();
  assert.deepEqual(Array.from({ length: 10 }, () => backoff.next()), [0, 5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
  backoff.reset();
  assert.equal(backoff.next(), 0);
});
