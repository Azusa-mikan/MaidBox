import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, link, mkdir, mkdtemp, open, realpath, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { Api, helpers } from 'teleproto';
import { fault, integer, invalid, plain, ref, register, requireActive, text, type CallScope, type Fields } from './codec';
import { downloadLocation, fileName, fileReferenceExpired, refreshMedia, resolveMedia, type TransferSource } from './media-ids';

const CHUNK = 1024 * 1024;
const MEMORY_LIMIT = 64 * CHUNK;
const REQUEST_TIMEOUT = 120_000;
const CHUNK_LIMIT = Math.floor(Number.MAX_SAFE_INTEGER / CHUNK);
const uploadRanges = new WeakMap<Api.InputFile | Api.InputFileBig, { size: number; dcId: number; partSize: number; scope: CallScope }>();

function absolute(value: unknown): string {
  const path = text(value);
  if (!isAbsolute(path) || path.includes('\0')) return invalid('Expected an absolute local file path');
  return path;
}

export function activeTransfer(scope: CallScope, id: string): void {
  requireActive(scope);
  if (scope.signal?.(id)?.aborted) fault('CALL_CANCELLED', 'Media transfer canceled');
}

function localFile(value: unknown) {
  const input = plain(value);
  if (input._type !== 'LocalMedia' || Object.keys(input).some(k => !['_type', 'path', 'name'].includes(k))) {
    return invalid('Expected a local media file');
  }
  return { path: absolute(input.path), name: input.name === undefined ? undefined : text(input.name) };
}

async function openRegular(path: string) {
  const canonical = await realpath(path).catch(() => invalid('Upload source is not readable'));
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    .catch(() => invalid('Upload source is not readable'));
  try {
    const info = await handle.stat();
    if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size === 0) return invalid('Upload source must be a nonempty regular file');
    return { handle, size: info.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readPart(handle: FileHandle, size: number, partSize: number, part: number, scope: CallScope, id: string) {
  const offset = part * partSize;
  const length = Math.min(partSize, size - offset);
  const bytes = Buffer.allocUnsafe(length);
  for (let read = 0; read < length;) {
    activeTransfer(scope, id);
    const { bytesRead } = await handle.read(bytes, read, length - read, offset + read);
    if (!bytesRead) return fault('MEDIA_INCOMPLETE', 'The source ended before the requested upload part');
    read += bytesRead;
  }
  activeTransfer(scope, id);
  return bytes;
}

async function transmitPart(fileId: Api.InputFile['id'], part: number, bytes: Buffer, total: number | undefined,
  dcId: number, scope: CallScope, id: string, signal: AbortSignal | undefined) {
  activeTransfer(scope, id);
  const params = { fileId, filePart: part, bytes };
  const req = total === undefined ? new Api.upload.SaveFilePart(params) : new Api.upload.SaveBigFilePart({ ...params, fileTotalParts: total });
  const accepted = await scope.client.invoke(req, dcId, { abortSignal: signal, timeout: REQUEST_TIMEOUT, maxRetryCount: 0, floodSleepThreshold: 0 });
  activeTransfer(scope, id);
  if (!accepted) return fault('FILE_PART_INVALID', 'Telegram rejected the uploaded part');
}

export async function uploadMediaFile(value: unknown, scope: CallScope, id: string, progress = true, nameOverride?: string) {
  const input = localFile(value);
  const name = nameOverride ?? input.name ?? basename(input.path);
  if (!name || name === '.' || name === '..' || /[\\/\0-\x1f\x7f]/u.test(name)) return invalid('Invalid upload filename');
  activeTransfer(scope, id);
  const maxParts = await scope.client._files.maxUploadParts();
  activeTransfer(scope, id);
  const { handle, size } = await openRegular(input.path);
  const abort = new AbortController();
  const signal = scope.signal?.(id);
  const uploadSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  try {
    // Match Teleproto's disk uploader, but keep the descriptor pinned and make every part cancellable.
    const maxPartSize = 512 * 1024;
    if (Math.ceil(size / maxPartSize) > maxParts) return fault('MEDIA_TOO_LARGE', 'This account cannot upload files of this size');
    let partSize = 64 * 1024;
    while (Math.ceil(size / partSize) > 4000 && partSize < maxPartSize) partSize *= 2;
    partSize = Math.min(partSize, Math.max(scope.client._files.maxPartSize, 64 * 1024));
    if (Math.ceil(size / partSize) > maxParts) partSize = maxPartSize;
    const parts = Math.ceil(size / partSize);
    const dcId = scope.client.session.dcId;
    const nativeId = helpers.generateRandomLong(true);
    const big = size > 10 * CHUNK;
    const checksum = big ? undefined : createHash('md5');
    let sent = 0, last = Date.now();
    if (progress) scope.progress?.(id, 0, size);
    for (let start = 0; start < parts; start += 4) {
      const writes: Promise<void>[] = [];
      try {
        for (let part = start; part < Math.min(parts, start + 4); part++) {
          uploadSignal.throwIfAborted();
          const bytes = await readPart(handle, size, partSize, part, scope, id);
          uploadSignal.throwIfAborted();
          checksum?.update(bytes);
          writes.push(transmitPart(nativeId, part, bytes, big ? parts : undefined, dcId, scope, id, uploadSignal).then(() => {
            sent += bytes.length;
            const now = Date.now();
            if (progress && (sent === size || now - last >= 100)) {
              last = now;
              scope.progress?.(id, sent, size);
            }
          }).catch(error => { abort.abort(error); throw error; }));
          // A network part can fail while the next part is still being read from disk.
          void writes.at(-1)!.catch(() => {});
        }
        await Promise.all(writes);
      } catch (error) {
        abort.abort(error);
        await Promise.allSettled(writes);
        throw abort.signal.reason;
      }
    }
    const attrs = { id: nativeId, name, parts };
    const file = checksum ? new Api.InputFile({ ...attrs, md5Checksum: checksum.digest('hex') }) : new Api.InputFileBig(attrs);
    uploadRanges.set(file, { scope, size, dcId, partSize });
    return file;
  } finally { await handle.close(); }
}

export async function save_file(p: Fields, scope: CallScope, id: string): Promise<Fields | null> {
  activeTransfer(scope, id);
  const part = integer(p.file_part ?? 0, 0);
  if (p.file_id === undefined) {
    if (part !== 0) return invalid('A file part requires an uploaded file reference');
    const input = await uploadMediaFile(p.path, scope, id);
    return { _type: 'InputFile', ref: register(input, scope) };
  }
  const input = ref(p.file_id, scope);
  const range = input instanceof Api.InputFile || input instanceof Api.InputFileBig ? uploadRanges.get(input) : undefined;
  if (!range || range.scope.refs !== scope.refs || !(input instanceof Api.InputFile || input instanceof Api.InputFileBig)) {
    return fault('INVALID_REF', 'Expected a file uploaded in this event');
  }
  if (part >= input.parts) return invalid('File part is outside the original upload range');
  const { handle, size } = await openRegular(localFile(p.path).path);
  try {
    if (size !== range.size) return invalid('File size differs from the original upload');
    const bytes = await readPart(handle, size, range.partSize, part, scope, id);
    await transmitPart(input.id, part, bytes, input instanceof Api.InputFileBig ? input.parts : undefined, range.dcId, scope, id, scope.signal?.(id));
    return null;
  } finally { await handle.close(); }
}

async function* parts(file: TransferSource, scope: CallScope, id: string, start: number, limit?: number): AsyncGenerator<Buffer> {
  let offset = start, refreshed = false;
  const signal = scope.signal?.(id);
  for (;;) {
    activeTransfer(scope, id);
    const { data, location, dcId, size } = downloadLocation(file);
    if (size !== null && offset >= size) return;
    const count = size === null ? (limit === undefined ? undefined : start + limit - offset) :
      Math.min(size, limit === undefined ? size : start + limit) - offset;
    if (data !== undefined) {
      const out = data.subarray(offset, count === undefined ? undefined : offset + count);
      if (out.length) yield out;
      return;
    }
    const idle = new AbortController();
    const timer = setTimeout(() => idle.abort(), REQUEST_TIMEOUT);
    timer.unref();
    try {
      for await (const chunk of scope.client.iterDownload(location, {
        dcId, offset, limit: count, requestSize: CHUNK, signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal,
      })) {
        timer.refresh();
        activeTransfer(scope, id);
        const remaining = Math.min(limit === undefined ? Infinity : start + limit - offset, size === null ? Infinity : size - offset);
        const out = remaining < chunk.length ? chunk.subarray(0, remaining) : chunk;
        if (!out.length) break;
        offset += out.length;
        yield out;
        if ((limit !== undefined && offset >= start + limit) || (size !== null && offset >= size)) return;
      }
      if (size !== null && offset < size && (limit === undefined || offset < start + limit)) {
        fault('MEDIA_INCOMPLETE', 'Telegram ended the download before the advertised file size');
      }
      return;
    } catch (error) {
      if (idle.signal.aborted && !signal?.aborted) fault('CALL_TIMEOUT', 'Telegram stopped providing media data');
      if (refreshed || 'profile' in file || !file.origin || !fileReferenceExpired(error)) throw error;
      await refreshMedia(file, scope);
      refreshed = true;
    } finally { clearTimeout(timer); }
  }
}

async function downloadTarget(p: Fields, scope: CallScope, file: TransferSource) {
  const fallback = fileName(file);
  const inMemory = p.in_memory === true;
  if (inMemory || p.temporary === true) {
    const name = p.file_name === undefined ? fallback : basename(text(p.file_name));
    if (!name || name === '.' || name === '..' || /[\\/\0-\x1f\x7f]/u.test(name)) return invalid('Invalid download filename');
    await mkdir(scope.tmpDir, { recursive: true, mode: 0o700 });
    const work = await mkdtemp(join(scope.tmpDir, 'download-'));
    return { name, work, scratch: join(work, name), destination: undefined, automatic: false };
  }
  const requested = p.file_name === undefined ? join(process.cwd(), 'downloads') + sep : absolute(p.file_name);
  const directory = requested.endsWith(sep) || (await stat(requested).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }))?.isDirectory() === true;
  const parent = directory ? requested : dirname(requested);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const canonical = await realpath(parent);
  const name = directory ? fallback : basename(requested);
  const work = await mkdtemp(join(canonical, '.maidbox-download-'));
  return { name, work, scratch: join(work, 'partial'), destination: join(canonical, name), automatic: directory };
}

export async function download_media(p: Fields, scope: CallScope, id: string): Promise<unknown> {
  activeTransfer(scope, id);
  const file = await resolveMedia(p.message, scope);
  if (!file) return null;
  if ((p.in_memory !== undefined && typeof p.in_memory !== 'boolean') ||
      (p.temporary !== undefined && typeof p.temporary !== 'boolean')) return invalid('Expected a boolean download mode');
  const total = downloadLocation(file).size;
  if (p.in_memory === true && total !== null && total > MEMORY_LIMIT) {
    return fault('MEDIA_TOO_LARGE', 'In-memory downloads are limited to 64 MiB; download to disk instead');
  }
  const { name, work, scratch, destination, automatic } = await downloadTarget(p, scope, file);
  let keep = false;
  try {
    let bytes = 0, last = Date.now();
    const handle = await open(scratch, 'wx', 0o600);
    try {
      scope.progress?.(id, 0, total);
      for await (const chunk of parts(file, scope, id, 0)) {
        if (p.in_memory === true && bytes + chunk.length > MEMORY_LIMIT) {
          fault('MEDIA_TOO_LARGE', 'In-memory downloads are limited to 64 MiB; download to disk instead');
        }
        await handle.writeFile(chunk);
        bytes += chunk.length;
        const now = Date.now();
        if (bytes !== total && now - last >= 100) {
          last = now;
          scope.progress?.(id, bytes, total);
        }
      }
    } finally { await handle.close(); }
    activeTransfer(scope, id);
    scope.progress?.(id, bytes, total ?? bytes);
    if (destination) {
      if (automatic) {
        let candidate = destination;
        for (let suffix = 1;; suffix++) {
          try { await link(scratch, candidate); return candidate; }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            activeTransfer(scope, id);
            candidate = `${destination}.${suffix}`;
          }
        }
      }
      const target = await lstat(destination).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return null;
      });
      if (target && !target.isFile()) return invalid('Download destination must be a regular file');
      activeTransfer(scope, id);
      await rename(scratch, destination);
      return destination;
    }
    keep = true;
    return p.in_memory === true ? { _type: 'MediaMemory', path: scratch, name } : scratch;
  } finally {
    if (!keep) await rm(work, { recursive: true, force: true });
  }
}

export async function stream_media(p: Fields, scope: CallScope, id: string) {
  activeTransfer(scope, id);
  const file = await resolveMedia(p.message, scope);
  if (!file) return invalid('Message does not contain downloadable media');
  const { size } = downloadLocation(file);
  const limit = p.limit === undefined ? 0 : integer(p.limit, 0, CHUNK_LIMIT);
  const givenOffset = p.offset === undefined ? 0 : integer(p.offset, -CHUNK_LIMIT, CHUNK_LIMIT);
  if (givenOffset < 0 && size === null) return invalid('Negative media offsets require a known file size');
  const offset = givenOffset < 0 ? Math.max(0, Math.ceil((size ?? 0) / CHUNK) + givenOffset) : givenOffset;
  const cursor = p.cursor === undefined ? offset : integer(Number(text(p.cursor)), offset, CHUNK_LIMIT);
  if (p.cursor !== undefined && String(cursor) !== p.cursor) return invalid('Invalid media cursor');
  const byteOffset = cursor * CHUNK;
  if ((limit && cursor - offset >= limit) || (size !== null && byteOffset >= size)) return { items: [], cursor: null };
  await mkdir(scope.tmpDir, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(scope.tmpDir, 'chunk-'));
  const path = join(work, 'data');
  let keep = false;
  try {
    let bytes = 0;
    const handle = await open(path, 'wx', 0o600);
    try {
      for await (const part of parts(file, scope, id, byteOffset, CHUNK)) {
        await handle.writeFile(part);
        bytes += part.length;
      }
    } finally { await handle.close(); }
    activeTransfer(scope, id);
    if (!bytes) return { items: [], cursor: null };
    keep = true;
    const hasNext = bytes === CHUNK && !(limit && cursor - offset + 1 >= limit) && (size === null || byteOffset + bytes < size);
    return { items: [{ _type: 'MediaChunk', path }], cursor: hasNext ? String(cursor + 1) : null };
  } finally { if (!keep) await rm(work, { recursive: true, force: true }); }
}
