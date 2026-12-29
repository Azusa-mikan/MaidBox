import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { BODY_MAX, CONTROL_MAX, encode, FrameReader, Transport, type Frame } from "../host/transport";

function raw(data: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  return Buffer.concat([header, data]);
}

class PausedPipe extends Duplex {
  readonly frames: Frame[] = [];
  finish?: (error?: Error) => void;
  constructor() { super({ writableHighWaterMark: 16 }); }
  _read(): void {}
  _write(bytes: Buffer, _encoding: BufferEncoding, callback: (error?: Error) => void): void {
    this.frames.push(JSON.parse(bytes.subarray(4).toString()));
    this.finish = callback;
  }
}

test("split header and multibyte body, then coalesced frames", () => {
  const reader = new FrameReader();
  const input = [{ type: "event", args: "你😀\n  好" }, { type: "pong" }, { type: "result" }];
  const all = Buffer.concat(input.map(encode));
  const frames: Frame[] = [];
  const receive = (frame: Frame) => { frames.push(frame); };
  for (const byte of all.subarray(0, 34)) reader.push(Buffer.of(byte), receive);
  reader.push(all.subarray(34), receive);
  reader.end();
  assert.deepEqual(frames, input);
});

test("rejects oversized, zero, invalid UTF-8, BOM, JSON arrays and truncated bodies", () => {
  const huge = Buffer.alloc(4);
  huge.writeUInt32BE(BODY_MAX + 1);
  for (const bytes of [huge, Buffer.alloc(4), raw(Buffer.of(0xff)), raw(Buffer.from("\ufeff{}")), raw(Buffer.from("[]")), raw(Buffer.from("{x"))]) {
    const reader = new FrameReader();
    assert.throws(() => reader.push(bytes, () => assert.fail("delivered malformed frame")), { code: "BAD_FRAME" });
  }
  const bytes = encode({ type: "event" });
  for (const part of [bytes.subarray(0, 2), bytes.subarray(0, -1)]) {
    const reader = new FrameReader();
    reader.push(part, () => assert.fail("delivered incomplete frame"));
    assert.throws(() => reader.end(), { code: "BAD_FRAME" });
  }
  const overhead = Buffer.byteLength(JSON.stringify({ value: "" }));
  assert.equal(encode({ value: "x".repeat(BODY_MAX - overhead) }).length, BODY_MAX + 4);
  assert.throws(() => encode({ value: "😀".repeat(BODY_MAX / 4) }), { code: "FRAME_TOO_LARGE" });
});

test("an unencodable business result does not strand later control frames", async t => {
  const pipe = new PausedPipe();
  const faults: Error[] = [];
  const transport = new Transport(pipe, () => {}, error => faults.push(error));
  t.after(() => transport.close());
  assert.throws(() => transport.send({ type: "result", value: 1n }), { code: "BAD_FRAME" });
  assert.throws(() => transport.send({ toJSON: () => [] }), { code: "BAD_FRAME" });
  const next = { type: "result", id: "call", ok: false, error: { code: "FLOOD_WAIT", message: "Flood wait", value: 23 } };
  transport.send(next, "control");
  await setImmediate();
  assert.deepEqual(pipe.frames, [next]);
  assert.deepEqual(faults, []);
  pipe.finish!();
});

test("one writer prioritizes control after an in-progress frame and allows queued cancellation", async () => {
  const pipe = new PausedPipe();
  const transport = new Transport(pipe, () => {}, () => {});
  const writing = transport.send({ type: "event", id: "e1" });
  await setImmediate();
  const queued = transport.send({ type: "event", id: "e2" });
  const dropped = transport.send({ type: "event", id: "e3" });
  const cancel = transport.send({ type: "cancel", event: "e1" }, "control");
  assert.equal(writing.state, "writing");
  assert.equal(writing.remove(), false);
  assert.equal(dropped.remove(), true);
  assert.equal(dropped.state, "dropped");
  assert.equal(queued.state, "queued");
  assert.equal(cancel.state, "queued");
  assert.deepEqual(pipe.frames.map(frame => frame.type), ["event"]);
  pipe.finish!();
  await setImmediate();
  assert.deepEqual(pipe.frames.map(frame => frame.type), ["event", "cancel"]);
  pipe.finish!();
  await setImmediate();
  assert.deepEqual(pipe.frames.map(frame => frame.id), ["e1", undefined, "e2"]);
  pipe.finish!();
  transport.close();
});

test("write budgets count buffered frames and control overflow disconnects", async () => {
  const pipe = new PausedPipe();
  const faults: Error[] = [];
  const transport = new Transport(pipe, () => {}, error => faults.push(error));
  const frame = { type: "result", value: "z".repeat(BODY_MAX - 64) };
  transport.send(frame);
  await setImmediate();
  transport.send(frame);
  transport.send(frame);
  transport.send(frame);
  assert.throws(() => transport.send(frame), { code: "IPC_BUSY" });
  assert.equal(transport.open, true);
  const control = { type: "result", value: "z".repeat(CONTROL_MAX - 128) };
  transport.send(control, "control");
  assert.throws(() => transport.send(control, "control"), { code: "IPC_BUSY" });
  assert.equal(transport.open, false);
  assert.equal(faults.length, 1);
});
