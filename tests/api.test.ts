import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Api, helpers, utils } from 'teleproto';
import { handleCall, snapshotMessage, type CallScope } from '../host/api';

const long = helpers.returnBigInt('9223372036854775807');
const peer = new Api.PeerChannel({channelId: long});
const marked = utils.getPeerId(peer);

function scope(client: object = {}) {
  const refs = new Map<string, unknown>();
  let open = true, next = 0;
  return {
    client: client as CallScope['client'], refs, tmpDir: '/unused',
    active: () => open,
    register(value: unknown) {
      assert(open);
      const id = `r${++next}`;
      refs.set(id, value);
      return id;
    },
    close() { open = false; refs.clear(); },
  };
}

function message(id: number, text = 'A😀B', peerId: Api.TypePeer = peer) {
  return new Api.Message({id, message: text, date: 1700000000, peerId});
}

test('snapshot keeps original UTF-16 entities and strips transport credentials', () => {
  const msg = message(1);
  msg.entities = [new Api.MessageEntityBold({offset: 0, length: 3}),
    new Api.MessageEntityCustomEmoji({offset: 1, length: 2, documentId: long})];
  const snapshot = snapshotMessage(msg, scope());
  assert.deepEqual(snapshot.peer, {type: 'channel', id: long.toString()});
  assert.equal(snapshot.chat_id, marked);
  assert.deepEqual(snapshot.entities, [{type: 'bold', offset: 0, length: 3},
    {type: 'custom_emoji', offset: 1, length: 2, document_id: long.toString()}]);
});

test('host rejects invalid UTF-16 and makes plain and HTML formatting explicit', async () => {
  const sent: unknown[] = [];
  const world = scope({sendMessage(target: Parameters<CallScope['client']['sendMessage']>[0], options: unknown) {
    assert.equal(target.toString(), marked);
    sent.push(options);
    return message(2);
  }});
  const send = (params: object) => handleCall('send_message', 'client', {chat_id: marked, text: 'A😀B', ...params}, world);
  await assert.rejects(send({entities: [{type: 'bold', offset: 2, length: 1}]}), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(send({parse_mode: 'html', entities: []}), {code: 'INVALID_ARGUMENT'});
  await send({text: '<b>literal</b>'});
  await send({text: '<b>html</b>', parse_mode: 'html'});
  await send({entities: [{type: 'custom_emoji', offset: 1, length: 2, document_id: long.toString()}]});
  assert.deepEqual(sent.slice(0, 2), [{message: '<b>literal</b>', parseMode: false}, {message: '<b>html</b>', parseMode: 'html'}]);
  const options = sent[2] as {formattingEntities: Api.TypeMessageEntity[]};
  const [emoji] = options.formattingEntities;
  assert(emoji instanceof Api.MessageEntityCustomEmoji);
  assert.equal(emoji.documentId.toString(), long.toString());
});

test('one-message lookup registers only a matching chat and ID, and ignores late results', async () => {
  const native = new Api.InputPeerChannel({channelId: long, accessHash: long});
  let found = [message(2), message(1, '', new Api.PeerUser({userId: long}))];
  const world = scope({getInputEntity: async () => native, getPeerId: async () => marked,
    async getMessages(target: unknown, params: unknown) {
      assert.equal(target, native);
      assert.deepEqual(params, {ids: 1});
      return found;
    },
  });
  const lookup = () => handleCall('get_messages', 'client', {chat_id: marked, message_id: 1}, world);
  assert.equal(await lookup(), null);
  assert.equal(world.refs.size, 0);
  found = [message(1)];
  const match = await lookup() as {id: number};
  assert.equal(match.id, 1);
  assert.equal(world.refs.size, 1);

  const {promise, resolve: finish} = Promise.withResolvers<Api.Message>();
  const late = scope({sendMessage: () => promise});
  const call = handleCall('send_message', 'client', {chat_id: marked, text: 'wait'}, late);
  await Promise.resolve();
  late.close();
  finish(message(3));
  await assert.rejects(call, {code: 'EVENT_CLOSED'});
  assert.equal(late.refs.size, 0);
});

test('an unchanged edit succeeds but a native no-op fails', async () => {
  const world = scope();
  const msg = message(1);
  const target = world.register(msg);
  await assert.rejects(handleCall('edit', target, {text: 'changed'}, world), {code: 'MESSAGE_EDIT_FORBIDDEN'});
  msg.edit = async () => { throw {errorMessage: 'MESSAGE_NOT_MODIFIED'}; };
  assert.equal(await handleCall('edit', target, {text: msg.rawText}, world), null);
});

test('history rolls back an oversized row but keeps prior page refs', async () => {
  const first = message(2, '😀'.repeat(150000)), second = message(1, first.rawText);
  const called: unknown[] = [];
  const world = scope({async *iterMessages(_peer: unknown, options: {offsetId: number}) {
    called.push(options);
    if (options.offsetId === 0) yield first;
    yield second;
  }});
  const page = (offset_id: number) => handleCall('get_chat_history', 'client', {chat_id: marked, limit: 3, offset_id}, world, 'c123');
  assert.deepEqual((await page(0) as {id: number}[]).map(msg => msg.id), [2]);
  assert.equal(world.refs.size, 1);
  assert.deepEqual((await page(2) as {id: number}[]).map(msg => msg.id), [1]);
  assert.deepEqual(called, [{limit: 3, offsetId: 0}, {limit: 3, offsetId: 2}]);
  const oversize = scope({async *iterMessages() { yield message(1, '😀'.repeat(270000)); }});
  await assert.rejects(handleCall('get_chat_history', 'client', {chat_id: marked, limit: 1, offset_id: 0}, oversize), {code: 'RESULT_TOO_LARGE'});
  assert.equal(oversize.refs.size, 0);
});

test('Raw rejects arbitrary methods and validates nested constructors before invoking', async () => {
  const native = new Api.InputPeerChannel({channelId: long, accessHash: long});
  const calls: Record<string, unknown>[] = [];
  let result: unknown = new Api.ChatOnlines({onlines: 7});
  const nativeUser = new Api.InputPeerUser({userId: long, accessHash: long});
  const world = scope({getInputEntity: async (id: {toString(): string}) => {
    if (id.toString() === marked) return native;
    assert.equal(id.toString(), long.toString());
    return nativeUser;
  }, api: {call: async (request: Record<string, unknown>) => {
    calls.push(request);
    return result;
  }}});
  const invoke = (request: object) => handleCall('invoke', 'client', {request}, world);
  for (const name of ['constructor', 'auth.logOut', 'invokeWithoutUpdates']) {
    await assert.rejects(invoke({_: name, query: {_:'messages.getOnlines', peer: marked}}), {code: 'INVALID_ARGUMENT'});
  }
  const react = {_: 'messages.sendReaction', peer: marked, msgId: 1};
  await assert.rejects(invoke({...react, reaction: [{_: 'reactionEmoji', emoticon: '👍', extra: 1}]}), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(invoke({...react, reaction: [{_: 'auth.logOut'}]}), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(invoke({...react, peer: {ref: 'missing'}}), {code: 'INVALID_REF'});
  assert.equal(calls.length, 0);
  assert.deepEqual(await invoke({_: 'messages.getOnlines', peer: marked}), {_: 'chatOnlines', onlines: 7});
  result = new Api.UpdatesTooLong();
  assert.deepEqual(await invoke({...react, reaction: [{_: 'reactionCustomEmoji', documentId: long.toString()}]}), {_: 'updatesTooLong'});
  const [emoji] = calls[1].reaction as Api.ReactionCustomEmoji[];
  assert(emoji instanceof Api.ReactionCustomEmoji);
  assert.equal(emoji.documentId.toString(), long.toString());
  result = [new Api.User({id: long, firstName: 'Alice', accessHash: long})];
  await assert.rejects(invoke({_: 'users.getUsers', id: [marked]}), {
    code: 'INVALID_ARGUMENT', message: 'Resolved peer is not a valid InputUser',
  });
  const users = await invoke({_: 'users.getUsers', id: [long.toString()]});
  const [inputUser] = calls[2].id as Api.TypeInputUser[];
  assert(inputUser instanceof Api.InputUser);
  assert.equal(inputUser.userId.toString(), long.toString());
  assert.deepEqual(users, [{id: long.toString(), ref: 'r1', type: 'user', first_name: 'Alice', last_name: null,
    display_name: 'Alice', username: null}]);
});

test('a nested Raw message retains its initialized native object and local sender', async () => {
  const user = new Api.User({id: long, firstName: 'Alice', accessHash: long});
  const room = new Api.PeerUser({userId: long});
  const msg = new Api.Message({id: 1, message: 'Raw', date: 1700000000, peerId: room, fromId: room});
  for (const inexact of [false, true]) {
    const result = new Api.messages.ChannelMessages({inexact, pts: 1, count: 1,
      messages: [msg], users: [user], chats: [], topics: []});
    const world = scope({_entityCache: new Map(), api: {call: async () => result}});
    const view = await handleCall('invoke', 'client', {request: {_: 'messages.getMessages', id: [{_: 'inputMessageID', id: 1}]}}, world) as {
      inexact?: true; messages: Array<{ref: string; sender: {ref: string; first_name: string}}>;
    };
    assert.equal(Object.hasOwn(view, 'inexact'), inexact);
    assert.equal(view.inexact, inexact ? true : undefined);
    assert.equal(msg.client, world.client);
    assert.equal(view.messages[0].sender.first_name, 'Alice');
    assert.equal(world.refs.get(view.messages[0].ref), msg);
    assert.equal(world.refs.get(view.messages[0].sender.ref), user);
    assert.equal(JSON.stringify(view).includes('accessHash'), false);
  }
});

test('host requires a readable regular upload source and never removes it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'maidbox-api-'));
  try {
    const file = join(dir, 'sample.txt');
    await writeFile(file, 'sample');
    const sent: unknown[] = [];
    const world = scope({sendFile(_peer: unknown, options: unknown) { sent.push(options); return message(1); }});
    const send = (path: string) => handleCall('send_file', 'client', {chat_id: marked, path, caption: ''}, world);
    for (const path of [dir, join(dir, 'missing'), 'https://example.test/file', 'sample.txt']) {
      await assert.rejects(send(path), {code: 'INVALID_ARGUMENT'});
    }
    assert.equal(sent.length, 0);
    await send(file);
    assert.deepEqual(sent, [{file, caption: '', forceDocument: true, parseMode: false}]);
    assert.equal(await readFile(file, 'utf8'), 'sample');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
