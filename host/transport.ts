import { Duplex } from "node:stream";
import { TextDecoder } from "node:util";

export const BODY_MAX = 1024 * 1024;
export const BUSINESS_MAX = 4 * BODY_MAX;
export const CONTROL_MAX = 64 * 1024;
export type Frame = Record<string, unknown>;
type Lane = "handshake" | "control" | "business";
type State = "queued" | "writing" | "written" | "dropped";
export class WireError extends Error {
  constructor(readonly code: string, message: string, readonly value?: string | number) { super(message); }
}

export function isRecord(value: unknown): value is Frame {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function encode(frame: Frame): Buffer {
  let json: string;
  try { json = JSON.stringify(frame); }
  catch { throw new WireError("BAD_FRAME", "IPC 帧不能编码为 JSON"); }
  if (!json || json[0] !== "{") throw new WireError("BAD_FRAME", "IPC 帧正文必须是对象");
  const size = Buffer.byteLength(json, "utf8");
  if (size > BODY_MAX) throw new WireError("FRAME_TOO_LARGE", "IPC 消息超过 1 MiB");
  const bytes = Buffer.allocUnsafe(4 + size);
  bytes.writeUInt32BE(size);
  bytes.write(json, 4, size, "utf8");
  return bytes;
}

export class FrameReader {
  private header = Buffer.allocUnsafe(4);
  private body?: Buffer;
  private offset = 0;
  private decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  push(bytes: Buffer, receive: (frame: Frame) => boolean | void): void {
    let start = 0;
    while (start < bytes.length) {
      const block = this.body ?? this.header;
      const count = Math.min(bytes.length - start, block.length - this.offset);
      bytes.copy(block, this.offset, start, start + count);
      start += count;
      this.offset += count;
      if (this.offset !== block.length) continue;
      this.offset = 0;
      if (!this.body) {
        const length = this.header.readUInt32BE();
        if (length < 1 || length > BODY_MAX) throw new WireError("BAD_FRAME", "非法 IPC 帧长度");
        this.body = Buffer.allocUnsafe(length);
        continue;
      }
      this.body = undefined;
      let value: unknown;
      try {
        value = JSON.parse(this.decoder.decode(block));
      } catch {
        throw new WireError("BAD_FRAME", "无效的 UTF-8 JSON IPC 帧");
      }
      if (!isRecord(value)) throw new WireError("BAD_FRAME", "IPC 帧正文必须是对象");
      if (receive(value) === false) return;
    }
  }

  end(): void {
    if (this.body || this.offset) throw new WireError("BAD_FRAME", "IPC 帧被截断");
  }
}

export interface WriteTicket {
  readonly state: State;
  remove(): boolean;
}
interface WriteEntry { bytes: Buffer; state: State; lane: Lane }

export class Transport {
  private reader = new FrameReader();
  private queues: Record<Lane, Set<WriteEntry>> = { handshake: new Set(), control: new Set(), business: new Set() };
  private sizes: Record<Lane, number> = { handshake: 0, control: 0, business: 0 };
  private writing?: WriteEntry;
  private ended = false;
  private sentHandshake = false;
  private scheduled = false;

  constructor(
    private pipe: Duplex,
    receive: (frame: Frame) => void,
    private disconnected: (error: Error) => void,
  ) {
    pipe.on("data", (chunk: Buffer) => {
      if (this.ended) return;
      try {
        this.reader.push(chunk, frame => { receive(frame); return !this.ended; });
      } catch (error) { this.close(error as Error); }
    });
    pipe.on("end", () => {
      try { this.reader.end(); this.close(); } catch (error) { this.close(error as Error); }
    });
    pipe.on("error", error => this.close(error));
    pipe.on("close", () => this.close());
    pipe.on("drain", () => this.schedule());
  }

  get open(): boolean { return !this.ended; }

  send(frame: Frame, lane: Lane = "business"): WriteTicket {
    if (this.ended) throw new WireError("IPC_CLOSED", "IPC 连接已结束");
    if (lane === "handshake" && this.sentHandshake) throw new WireError("BAD_FRAME", "重复 IPC 握手");
    let bytes: Buffer;
    try {
      bytes = encode(frame);
    } catch (error) {
      if (lane === "control") this.close(error as Error);
      throw error;
    }
    const max = lane === "business" ? BUSINESS_MAX : lane === "control" ? CONTROL_MAX : BODY_MAX + 4;
    if (this.sizes[lane] + bytes.length > max) {
      const error = new WireError("IPC_BUSY", lane === "control" ? "IPC 控制队列已满" : "IPC 业务队列已满");
      if (lane === "control") this.close(error);
      throw error;
    }
    if (lane === "handshake") this.sentHandshake = true;
    const entry: WriteEntry = { bytes, state: "queued", lane };
    this.sizes[lane] += bytes.length;
    this.queues[lane].add(entry);
    this.schedule();
    return {
      get state() { return entry.state; },
      remove: () => {
        if (!this.queues[lane].delete(entry)) return false;
        this.release(entry, "dropped");
        return true;
      },
    };
  }

  close(error: Error = new WireError("IPC_CLOSED", "IPC 连接已结束")): void {
    if (this.ended) return;
    this.ended = true;
    for (const queue of Object.values(this.queues)) {
      for (const entry of queue) this.release(entry, "dropped");
      queue.clear();
    }
    if (this.writing) this.release(this.writing, "dropped");
    this.writing = undefined;
    this.pipe.destroy();
    this.disconnected(error);
  }

  private release(entry: WriteEntry, state: "written" | "dropped"): void {
    this.sizes[entry.lane] -= entry.bytes.length;
    // Tickets can outlive the queue; don't retain already released payloads.
    entry.bytes = EMPTY;
    entry.state = state;
  }

  private schedule(): void {
    if (this.ended || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.pump();
    });
  }

  private pump(): void {
    if (this.ended || this.writing || this.pipe.writableNeedDrain) return;
    for (const lane of ["handshake", "control", "business"] as const) {
      const queue = this.queues[lane];
      const entry = queue.values().next().value;
      if (!entry) continue;
      queue.delete(entry);
      this.writing = entry;
      entry.state = "writing";
      try {
        this.pipe.write(entry.bytes, (error?: Error | null) => {
          if (this.ended) return;
          if (error) return this.close(error);
          this.release(entry, "written");
          this.writing = undefined;
          this.schedule();
        });
      } catch (error) { this.close(error as Error); }
      return;
    }
  }
}

const EMPTY = Buffer.alloc(0);
