import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Api, helpers } from 'teleproto';
import { inputCachedPhoto, mediaFileIds, profilePhotoFileIds, resolveMedia } from '../host/media-ids';
import { download_media, save_file, stream_media, uploadMediaFile } from '../host/media-transfer';
import { edit_inline_media, send_media_group } from '../host/media';
import type { CallScope } from '../host/codec';

const long = helpers.returnBigInt;
const CHUNK = 1 << 20;
const peer = new Api.PeerChat({ chatId: long(500) });
const target = new Api.InputPeerChat({ chatId: peer.chatId });

function document(id = '9223372036854775806', size = 3, secret = 'secret') {
  return new Api.Document({
    id: long(id), size: long(size), dcId: 3, date: 1700000000,
    accessHash: long('9223372036854775807'), fileReference: Buffer.from(secret), mimeType: 'application/octet-stream',
    attributes: [new Api.DocumentAttributeFilename({ fileName: '../note.bin' })],
  });
}

function message(doc: Api.Document, id = 7) {
  return new Api.Message({ id, peerId: peer, date: 1700000000, message: '', media: new Api.MessageMediaDocument({ document: doc }) });
}

function world(client: object, tmpDir: string, options: Partial<CallScope> = {}) {
  const refs = new Map<string, unknown>();
  return { client: client as CallScope['client'], tmpDir, refs, active: () => true, register(value: unknown) {
    const ref = `r${refs.size + 1}`;
    refs.set(ref, value);
    return ref;
  }, ...options } satisfies CallScope;
}

async function sandbox(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'maidbox-media-'));
  t.after(() => rm(path, { force: true, recursive: true }));
  return path;
}

const local = (path: string) => ({ _type: 'LocalMedia', path });

test('source IDs survive a fresh client, but cannot resolve a replaced file', async () => {
  const doc = document();
  const sourced = mediaFileIds(doc, world({}, '/unused'), message(doc));
  assert(!JSON.stringify(sourced).includes(doc.accessHash.toString()));
  assert(!JSON.stringify(sourced).includes(doc.fileReference.toString()));
  let actual = message(document(undefined, 3, 'new-reference'));
  const s = world({ async getMessages(chat: Api.PeerChat, { ids }: { ids: number }) {
    assert.equal(chat.chatId.toString(), '500');
    assert.equal(ids, 7);
    return [actual];
  } }, '/unused');
  const resolved = await resolveMedia(sourced.file_id, s);
  assert(resolved && 'value' in resolved);
  assert.equal(resolved.value.fileReference.toString(), 'new-reference');
  actual = message(document('123'));
  await assert.rejects(resolveMedia(sourced.file_id, s), { code: 'FILE_REFERENCE_EXPIRED' });
  actual = message(doc);
  actual.peerId = new Api.PeerChat({ chatId: long(501) });
  await assert.rejects(resolveMedia(sourced.file_id, s), { code: 'FILE_REFERENCE_EXPIRED' });
  const originless = mediaFileIds(doc, s);
  await assert.rejects(resolveMedia(originless.file_id, world({}, '/unused')), { code: 'FILE_ID_INVALID' });
  await assert.rejects(resolveMedia('external-telegram-id', s), { code: 'FILE_ID_INVALID' });
});

test('profile-photo IDs download the requested size and never carry the peer access hash', async t => {
  const dir = await sandbox(t);
  const accessHash = long('9007199254741400');
  const profile = new Api.UserProfilePhoto({ photoId: long(70), dcId: 4 });
  const user = new Api.User({ id: long(55), accessHash, photo: profile });
  const sizes: boolean[] = [];
  const s = world({ async *iterDownload(location: Api.InputPeerPhotoFileLocation, { dcId }: { dcId: number }) {
    assert(location instanceof Api.InputPeerPhotoFileLocation);
    assert.equal(dcId, 4);
    assert.equal(location.photoId.toString(), '70');
    sizes.push(Boolean(location.big));
    yield Buffer.from(location.big ? 'big' : 'small');
  } }, join(dir, 'spool'));
  const ids = profilePhotoFileIds(profile, user, s);
  assert(ids.small_file_id && ids.big_file_id);
  assert(!JSON.stringify(ids).includes(accessHash.toString()));
  const out = join(dir, 'profile.jpg');
  assert.equal(await download_media({ message: ids.small_file_id, file_name: out }, s, 'small'), out);
  assert.equal(await readFile(out, 'utf8'), 'small');
  await download_media({ message: ids.big_file_id, file_name: out }, s, 'big');
  assert.equal(await readFile(out, 'utf8'), 'big');
  assert.deepEqual(sizes, [false, true]);
  await assert.rejects(inputCachedPhoto(ids.small_file_id, s), { code: 'FILE_ID_INVALID' });
});

test('disk download atomically replaces only on completion and resumes expired reads', async t => {
  const dir = await sandbox(t);
  const out = join(dir, 'existing.bin');
  await writeFile(out, 'preserved');
  let failed = true;
  const calls: [string, number][] = [];
  const progress: [number, number | null][] = [];
  const s = world({
    async getMessages() { return [message(document(undefined, 3, 'fresh'))]; },
    async *iterDownload(location: Api.InputDocumentFileLocation, { offset }: { offset: number }) {
      calls.push([location.fileReference.toString(), offset]);
      if (failed) { yield Buffer.from('a'); throw new Error('interrupted'); }
      if (location.fileReference.toString() === 'secret') {
        yield Buffer.from('a');
        throw Object.assign(new Error('expired'), { errorMessage: 'FILE_REFERENCE_EXPIRED' });
      }
      yield Buffer.from('bc');
    },
  }, join(dir, 'spool'), { progress: (_id, bytes, total) => { progress.push([bytes, total]); } });
  const ref = { ref: s.register(message(document())) };
  const p = { message: ref, file_name: out };
  await assert.rejects(download_media(p, s, 'd'));
  assert.equal(await readFile(out, 'utf8'), 'preserved');
  assert.deepEqual(await readdir(dir), ['existing.bin']);
  failed = false;
  assert.equal(await download_media(p, s, 'd'), out);
  assert.deepEqual(calls.slice(-2), [['secret', 0], ['fresh', 1]]);
  assert.deepEqual(progress.at(-1), [3, 3]);
  assert.equal(await readFile(out, 'utf8'), 'abc');
});

test('one stream page uses one bounded chunk; limits, negative offsets and memory caps are honored', async t => {
  const dir = await sandbox(t);
  const nativeArgs: Array<{ offset: number, limit: number, requestSize: number }> = [];
  const s = world({ async *iterDownload(_loc: unknown, options: (typeof nativeArgs)[number]) {
    nativeArgs.push(options);
    yield Buffer.alloc(CHUNK, 0x61);
  } }, dir);
  const ref = { ref: s.register(message(document(undefined, CHUNK * 3))) };
  const first = await stream_media({ message: ref, limit: 2, offset: -2 }, s, 'stream');
  assert.equal(first.cursor, '2');
  assert.equal((await readFile(first.items[0].path)).length, CHUNK);
  assert.equal(nativeArgs[0].offset, CHUNK);
  assert.equal(nativeArgs[0].limit, CHUNK);
  const second = await stream_media({ message: ref, limit: 2, offset: -2, cursor: first.cursor }, s, 'stream');
  assert.equal(nativeArgs[1].offset, 2 * CHUNK);
  assert.notEqual(second.items[0].path, first.items[0].path);
  assert.equal(second.cursor, null);
  const oversized = { ref: s.register(message(document(undefined, CHUNK * 65))) };
  await assert.rejects(download_media({ message: oversized, in_memory: true }, s, 'memory'), { code: 'MEDIA_TOO_LARGE' });
  assert.equal(nativeArgs.length, 2);
});

test('a stream page joins native short fragments and rejects a premature EOF without leaving a chunk', async t => {
  const dir = await sandbox(t);
  const s = world({ async *iterDownload(_location: unknown, { offset }: { offset: number }) {
    if (offset === 0) {
      yield Buffer.alloc(CHUNK / 4, 0x61);
      yield Buffer.alloc(3 * CHUNK / 4, 0x62);
    } else yield Buffer.from('only part of the remaining data');
  } }, dir);
  const ref = { ref: s.register(message(document(undefined, CHUNK * 2))) };
  const first = await stream_media({ message: ref }, s, 'first');
  assert.equal(first.cursor, '1');
  const data = await readFile(first.items[0].path);
  assert.deepEqual(data.subarray(0, CHUNK / 4), Buffer.alloc(CHUNK / 4, 0x61));
  assert.deepEqual(data.subarray(CHUNK / 4), Buffer.alloc(3 * CHUNK / 4, 0x62));
  await assert.rejects(stream_media({ message: ref, cursor: first.cursor }, s, 'early-eof'), { code: 'MEDIA_INCOMPLETE' });
  assert.equal((await readdir(dir)).length, 1);
});

test('upload pins a validated source and explicit repair only reads the registered event part', async t => {
  const dir = await sandbox(t);
  const path = join(dir, 'source.bin');
  const moved = join(dir, 'moved.bin');
  const contents = Buffer.concat([Buffer.alloc(65536, 0x61), Buffer.from('END')]);
  await writeFile(path, contents);
  const requests: Api.upload.SaveFilePart[] = [];
  const client = {
    session: { dcId: 3 },
    _files: { maxPartSize: 524288, async maxUploadParts() { return 4000; } },
    async invoke(request: Api.upload.SaveFilePart, dc: number, options: Api.ApiCallOptions) {
      assert.equal(dc, 3);
      assert.equal(options.maxRetryCount, 0);
      assert(request instanceof Api.upload.SaveFilePart);
      requests.push(request);
      if (request.filePart === 0) {
        await rename(path, moved);
        await writeFile(path, 'unrelated replacement');
      }
      return true;
    },
  };
  const s = world(client, join(dir, 'spool'));
  const uploaded = await save_file({ path: local(path) }, s, 'u');
  assert(uploaded && typeof uploaded.ref === 'string');
  assert(!JSON.stringify(uploaded).includes('secret'));
  await assert.rejects(save_file({ path: local(path), file_id: { ref: uploaded.ref }, file_part: 2 }, s, 'repair'), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(Buffer.concat(requests.map(part => part.bytes)), contents);
  await save_file({ path: local(moved), file_id: { ref: uploaded.ref }, file_part: 1 }, s, 'repair');
  assert.equal(requests[2].fileId.toString(), requests[0].fileId.toString());
  assert.equal(requests[2].filePart, 1);
  assert.equal(requests[2].bytes.toString(), 'END');
  await assert.rejects(save_file({ path: local(moved), file_id: { ref: uploaded.ref }, file_part: 1 }, world(client, s.tmpDir), 'repair'), { code: 'INVALID_REF' });
  await assert.rejects(uploadMediaFile(local(dirname(path)), s, 'u'), { code: 'INVALID_ARGUMENT' });
  assert.equal(await readFile(path, 'utf8'), 'unrelated replacement');
});

test('large uploads never load the whole file, report exact bytes and repair the short last part', async t => {
  const dir = await sandbox(t);
  const path = join(dir, 'big.dat');
  const length = 11 * CHUNK + 11;
  const file = await open(path, 'wx');
  try { await file.truncate(length); } finally { await file.close(); }
  const updates: [number, number | null][] = [];
  let uploadedBytes = 0, uploadedParts = 0;
  const s = world({ session: { dcId: 3 }, _files: { maxPartSize: 524288, async maxUploadParts() { return 4000; } },
    async invoke(req: Api.upload.SaveBigFilePart) {
      assert(req instanceof Api.upload.SaveBigFilePart);
      assert.equal(req.fileTotalParts, 177);
      assert(req.bytes.length <= 65536);
      uploadedBytes += req.bytes.length;
      uploadedParts++;
      return true;
    },
  }, dir, { progress: (_id, current, total) => { updates.push([current, total]); } });
  const result = await save_file({ path: local(path) }, s, 'upload');
  assert(typeof result?.ref === 'string');
  assert.equal(uploadedParts, 177);
  assert.equal(uploadedBytes, length);
  assert.deepEqual(updates.at(-1), [length, length]);
  await save_file({ path: local(path), file_id: { ref: result.ref }, file_part: 176 }, s, 'repair');
  assert.equal(uploadedParts, 178);
  assert.equal(uploadedBytes, length + 11);
});

test('canceling an upload aborts the native request and never sends the media', async t => {
  const dir = await sandbox(t);
  const path = join(dir, 'source.bin');
  await writeFile(path, 'abc');
  const abort = new AbortController();
  const started = Promise.withResolvers<void>();
  const s = world({ session: { dcId: 3 }, _files: { maxPartSize: 524288, async maxUploadParts() { return 4000; } },
    async invoke(_req: Api.upload.SaveFilePart, _dc: number, options: Api.ApiCallOptions) {
      const native = Promise.withResolvers<boolean>();
      options.abortSignal?.addEventListener('abort', () => native.reject(options.abortSignal?.reason), { once: true });
      started.resolve();
      return native.promise;
    },
  }, dir, { signal: () => abort.signal });
  const upload = uploadMediaFile(local(path), s, 'u');
  await started.promise;
  abort.abort(new Error('canceled by caller'));
  await assert.rejects(upload, /canceled by caller/);
  assert.equal(await readFile(path, 'utf8'), 'abc');
});

test('media group materializes each item and preserves its own caption entities', async () => {
  const f = document();
  const photo = new Api.Photo({ id: long(11), dcId: 3, date: f.date, fileReference: f.fileReference, accessHash: f.accessHash, sizes: [] });
  const items = [1, 2].map(count => ({ _type: 'InputMediaPhoto', media: { _type: 'MediaUrl', url: `https://example.com/${count}.jpg` },
    caption: 'A😀B', caption_entities: [{ type: count === 1 ? 'bold' : 'italic', offset: 1, length: 2 }] }));
  const s = world({ async getInputEntity() { return target; },
    async invoke(request: Api.messages.UploadMedia | Api.messages.SendMultiMedia) {
      if (request instanceof Api.messages.UploadMedia) {
        assert(request.media instanceof Api.InputMediaPhotoExternal);
        return new Api.MessageMediaPhoto({ photo });
      }
      assert(request instanceof Api.messages.SendMultiMedia);
      assert(request.multiMedia[0].entities?.[0] instanceof Api.MessageEntityBold);
      assert(request.multiMedia[1].entities?.[0] instanceof Api.MessageEntityItalic);
      for (const item of request.multiMedia) assert(item.media instanceof Api.InputMediaPhoto);
      return new Api.Updates({ updates: [], chats: [], users: [], date: 1700000000, seq: 1 });
    },
    _getResponseMessage() { return [message(f, 7), message(f, 8)]; },
  }, '/unused');
  const result = await send_media_group({ chat_id: '-500', media: items }, s, 'album');
  assert.deepEqual(result.map(x => x?.id), [7, 8]);
  await assert.rejects(send_media_group({ chat_id: '-500', media: [items[0], { ...items[1], _type: 'InputMediaAudio' }] }, s, 'album'),
    { code: 'INVALID_ARGUMENT' });
});

test('inline edit materializes a URL before editing in the inline message DC', async () => {
  const doc = document();
  const id = Buffer.alloc(20);
  id.writeInt32LE(4);
  id.writeBigInt64LE(42n, 4);
  id.writeBigInt64LE(123n, 12);
  const s = world({ async invoke(req: Api.messages.UploadMedia | Api.messages.EditInlineBotMessage, dc?: number) {
    if (req instanceof Api.messages.UploadMedia) {
      assert(req.peer instanceof Api.InputPeerSelf);
      return new Api.MessageMediaDocument({ document: doc });
    }
    assert.equal(dc, 4);
    assert(req.media instanceof Api.InputMediaDocument);
    assert.equal(req.message, 'replacement');
    return true;
  } }, '/unused');
  assert.equal(await edit_inline_media({ inline_message_id: id.toString('base64url'),
    media: { _type: 'InputMediaDocument', media: { _type: 'MediaUrl', url: 'https://example.com/file.bin' }, caption: 'replacement' } }, s, 'edit'), true);
});
