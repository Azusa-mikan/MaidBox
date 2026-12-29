import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Api, helpers, utils } from 'teleproto';
import { formatting, handleCall, lookupMessage, page, peer, plain, rawResult, releasePages, resolve_peer, resultMessages, snapshotChat,
  snapshotMe, snapshotMessage, snapshotUpdate, updateName, type CallScope } from '../host/api';

const long = helpers.returnBigInt('9223372036854775807');
const channel = new Api.PeerChannel({channelId: long});
const inputChannel = new Api.InputPeerChannel({channelId: long, accessHash: long});
const marked = utils.getPeerId(channel);

function scope(client: object = {}, tmpDir = '/unused') {
  const refs = new Map<string, unknown>();
  let open = true, next = 0;
  const world = {client: client as CallScope['client'], refs, tmpDir,
    active: () => open,
    register(value: unknown) {
      assert(open);
      const id = `r${++next}`;
      refs.set(id, value);
      return id;
    },
    close() { open = false; releasePages(world); refs.clear(); },
  };
  return world;
}
function message(id: number, text = 'A😀B', peerId: Api.TypePeer = channel) {
  return new Api.Message({id, message: text, date: 1700000000, peerId});
}

test('rich snapshot keeps UTF-16 offsets, separates captions, and exposes no credentials or file contents', () => {
  const msg = message(1), world = scope();
  msg.entities = [new Api.MessageEntityBold({offset: 0, length: 3}),
    new Api.MessageEntityCustomEmoji({offset: 1, length: 2, documentId: long})];
  const accessHash = helpers.returnBigInt('738172908611223344');
  msg.media = new Api.MessageMediaPhoto({photo: new Api.Photo({id: long, accessHash,
    fileReference: Buffer.from('secret'), date: 1700000000, dcId: 2,
    sizes: [new Api.PhotoSize({type: 'm', w: 100, h: 150, size: 2048})]})});
  const view = snapshotMessage(msg, world);
  assert.deepEqual(view.peer, {type: 'channel', id: long.toString()});
  assert.equal(view.chat_id, marked);
  assert.equal(view.text, null);
  assert.equal(view.caption, msg.rawText);
  assert.deepEqual(view.caption_entities, [{type: 'bold', offset: 0, length: 3},
    {type: 'custom_emoji', offset: 1, length: 2, document_id: long.toString()}]);
  const photo = plain(view.photo);
  assert.equal(photo.width, 100);
  assert(typeof photo.file_id === 'string' && photo.file_id.length > 0);
  assert.equal(plain(snapshotMessage(msg, scope()).photo).file_id, photo.file_id);
  const me = snapshotMe(new Api.User({id: long, firstName: 'Alice', accessHash: long, self: true,
    status: new Api.UserStatusOnline({expires: 1700000040}), emojiStatus: new Api.EmojiStatus({documentId: long, until: 1700000100})}));
  assert.deepEqual(me?.emoji_status, {_type: 'EmojiStatus', custom_emoji_id: long.toString(), until_date: 1700000100});
  assert.equal(me?.status, 'online');
  assert.equal(me?.next_offline_date, 1700000040);
  assert(!Object.hasOwn(me!, 'ref'));
  assert.doesNotMatch(JSON.stringify([view, me]), /access.?hash|file.?reference|secret|738172908611223344/i);
});

test('user chat snapshots distinguish bots from private users and preserve the support flag', () => {
  const world = scope(), accessHash = helpers.returnBigInt('738172908611223344');
  const bot = snapshotChat(new Api.User({id: long, accessHash, phone: '55512345', bot: true}), world);
  const support = snapshotChat(new Api.User({id: long, accessHash, phone: '55512345', support: true}), world);
  assert.equal(bot?.chat_type, 'bot');
  assert.equal(bot?.is_support, false);
  assert.equal(support?.chat_type, 'private');
  assert.equal(support?.is_support, true);
  assert.doesNotMatch(JSON.stringify([bot, support]), /access.?hash|phone|738172908611223344|55512345/i);
});

test('native results carry named invite joins, reply quotes, bot identity and reactions without prefetch', () => {
  const world = scope({_entityCache: new Map()});
  const botId = helpers.returnBigInt('1001');
  const sender = new Api.User({id: long, firstName: 'New member'});
  const viaBot = new Api.User({id: botId, firstName: 'Bot', bot: true});
  const joined = new Api.MessageService({id: 10, peerId: channel, fromId: new Api.PeerUser({userId: long}),
    date: 1700000000, action: new Api.MessageActionChatJoinedByLink({inviterId: botId})});
  const msg = new Api.Message({id: 11, peerId: channel, date: 1700000001, viaBotId: botId, message: 'hi',
    replyTo: new Api.MessageReplyHeader({replyToMsgId: 10, replyToTopId: 6, forumTopic: true, quoteText: 'hi', quoteOffset: 3}),
    reactions: new Api.MessageReactions({results: [new Api.ReactionCount({reaction: new Api.ReactionCustomEmoji({documentId: long}),
      count: 2, chosenOrder: 0})]})});
  resultMessages(new Api.Updates({updates: [new Api.UpdateNewChannelMessage({message: joined, pts: 1, ptsCount: 1}),
    new Api.UpdateNewScheduledMessage({message: msg})], users: [sender, viaBot], chats: [], date: 1700000001, seq: 1}), world);
  const event = snapshotMessage(joined, world), view = snapshotMessage(msg, world);
  assert.equal(event.service, 'new_chat_members');
  assert.equal(event.joined_by_link, true);
  assert.equal(event.inviter_id, botId.toString());
  assert(Array.isArray(event.new_chat_members));
  assert.equal(plain(event.new_chat_members[0]).id, long.toString());
  assert.equal(plain(view.via_bot).id, botId.toString());
  assert.equal(plain(view.reply_to).quote_offset, 3);
  assert.equal(view.reply_to_top_message_id, 6);
  assert.equal(view.is_scheduled, true);
  assert.equal(view.from_scheduled, false);
  assert.deepEqual(view.reactions, [{_type: 'Reaction', custom_emoji_id: long.toString(), count: 2, chosen_order: 0}]);
  const delivered = new Api.Message({id: 12, peerId: channel, date: 1700000002, message: 'delivered', fromScheduled: true});
  const deliveredView = snapshotMessage(delivered, world);
  assert.equal(deliveredView.is_scheduled, false);
  assert.equal(deliveredView.from_scheduled, true);
});

test('formatting validates UTF-16 and applies only entities supplied by Python', async () => {
  const world = scope();
  await assert.rejects(formatting({text: 'A😀B', entities: [{type: 'bold', offset: 2, length: 1}]}, world), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(formatting({text: '<b>HTML</b>', parse_mode: 'html'}, world), {code: 'INVALID_ARGUMENT'});
  assert.deepEqual(await formatting({text: '<b>literal</b>'}, world), {parseMode: false});
  const result = await formatting({caption: 'A😀B', caption_entities: [{type: 'custom_emoji', offset: 1, length: 2,
    document_id: long.toString()}]}, world);
  const [emoji] = result.formattingEntities ?? [];
  assert(emoji instanceof Api.MessageEntityCustomEmoji);
  assert.equal(emoji.documentId.toString(), long.toString());
});

test('peer resolution accepts names, self and event references but never accepts a foreign reference', async () => {
  const resolved = new Api.InputPeerSelf();
  const world = scope({async getInputEntity(value: unknown) { assert.equal(value, 'me'); return resolved; }});
  const view = await resolve_peer({peer_id: 'me'}, world);
  assert.deepEqual(Object.keys(view).sort(), ['_type', 'ref']);
  assert.equal(peer({ref: view.ref}, world), resolved);
  assert.equal(peer('@alice_1', world), '@alice_1');
  assert.equal(peer(marked, world).toString(), marked);
  assert.throws(() => peer({ref: view.ref}, scope()), {code: 'INVALID_REF'});
  assert.throws(() => peer('https://example.test/user', world), {code: 'INVALID_ARGUMENT'});
});

test('one-message lookup registers only a matching chat and ID, and ignores late results', async () => {
  let found = [message(2), message(1, '', new Api.PeerUser({userId: long}))];
  const world = scope({getInputEntity: async () => inputChannel, getPeerId: async () => marked,
    async getMessages(target: unknown, params: unknown) {
      assert.equal(target, inputChannel);
      assert.deepEqual(params, {ids: 1});
      return found;
    }});
  assert.equal(await lookupMessage(marked, 1, world), null);
  assert.equal(world.refs.size, 0);
  found = [message(1)];
  assert.equal((await lookupMessage(marked, 1, world))?.id, 1);
  assert.equal(world.refs.size, 1);

  const called = Promise.withResolvers<void>(), reply = Promise.withResolvers<unknown[]>();
  world.client.getMessages = (() => { called.resolve(); return reply.promise; }) as typeof world.client.getMessages;
  const pending = lookupMessage(marked, 1, world);
  await called.promise;
  world.close();
  reply.resolve(found);
  await assert.rejects(pending, {code: 'EVENT_CLOSED'});
  assert.equal(world.refs.size, 0);
});

test('only explicit reply fetch resolves a native sticker pack ID and does not disclose its access hash', async () => {
  const command = message(4, '/getstickers'), reply = message(3, '');
  command.replyTo = new Api.MessageReplyHeader({replyToMsgId: reply.id});
  const accessHash = helpers.returnBigInt('859238590194');
  const setId = new Api.InputStickerSetID({id: long, accessHash});
  const document = new Api.Document({id: long, accessHash, fileReference: Buffer.from('private-reference'), date: 1700000000,
    mimeType: 'image/webp', size: helpers.returnBigInt('200'), dcId: 2,
    attributes: [new Api.DocumentAttributeSticker({alt: '👍', stickerset: setId})]});
  reply.media = new Api.MessageMediaDocument({document});
  let errorMessage: string | undefined, direct = true, requested = false;
  const s = scope({getInputEntity: async () => inputChannel, getPeerId: async () => marked,
    async getMessages(_peer: unknown, p: {ids: unknown}) {
      return p.ids instanceof Api.InputMessageReplyTo && !direct ? [] : [reply];
    }, async invoke(request: unknown) {
      assert(request instanceof Api.messages.GetStickerSet);
      assert(request.stickerset instanceof Api.InputStickerSetID);
      assert.equal(request.stickerset.id.toString(), long.toString());
      assert.equal(request.stickerset.accessHash.toString(), accessHash.toString());
      requested = true;
      if (errorMessage) throw {errorMessage};
      return new Api.messages.StickerSet({set: new Api.StickerSet({id: long, accessHash, title: 'Sample',
        shortName: 'sample_stickers', count: 1, hash: 5}), packs: [], keywords: [], documents: [document]});
    }});
  assert.equal(plain(snapshotMessage(reply, s).sticker).set_name, undefined);
  assert.equal(requested, false);
  const target = s.register(command), fetch = () => handleCall('get_reply_message', target, {}, s);
  const result = plain(await fetch());
  assert.equal(plain(result.sticker).set_name, 'sample_stickers');
  assert.equal(plain(result.media).set_name, 'sample_stickers');
  assert.doesNotMatch(JSON.stringify(result), /859238590194|private-reference/);

  direct = false;
  assert.equal(plain(plain(await fetch()).sticker).set_name, 'sample_stickers');
  errorMessage = 'STICKERSET_INVALID';
  assert.equal(plain(plain(await fetch()).sticker).set_name, undefined);
  errorMessage = 'FLOOD_WAIT_5';
  await assert.rejects(fetch(), {code: 'FLOOD_WAIT', value: 5});
  document.attributes = [new Api.DocumentAttributeSticker({alt: '👍', stickerset: new Api.InputStickerSetEmpty()})];
  requested = false;
  assert.equal(plain(plain(await fetch()).sticker).set_name, undefined);
  assert.equal(requested, false);
});

test('strict edit returns only a new matching native snapshot and propagates MESSAGE_NOT_MODIFIED', async () => {
  const original = message(1), updated = message(1, 'changed');
  let result: unknown = undefined, rpcError: string | undefined;
  const world = scope({getInputEntity: async () => inputChannel, _entityCache: new Map(),
    async invoke(request: unknown, _dc: unknown, opts: Api.ApiCallOptions) {
      assert(request instanceof Api.messages.EditMessage);
      assert.equal(request.id, 1);
      assert.equal(request.message, 'changed');
      assert.equal(request.replyMarkup, undefined);
      assert.equal(opts.maxRetryCount, 0);
      if (rpcError) throw {errorMessage: rpcError};
      return result;
    }});
  const target = world.register(original);
  const edit = () => handleCall('edit', target, {text: 'changed'}, world);
  await assert.rejects(edit(), {code: 'INVALID_RESULT'});
  result = original;
  await assert.rejects(edit(), {code: 'INVALID_RESULT'});
  result = message(1, 'changed', new Api.PeerUser({userId: long}));
  await assert.rejects(edit(), {code: 'INVALID_RESULT'});
  rpcError = 'MESSAGE_NOT_MODIFIED';
  await assert.rejects(edit(), {code: 'MESSAGE_NOT_MODIFIED'});
  assert.equal(world.refs.size, 1);
  rpcError = undefined;
  result = new Api.Updates({updates: [new Api.UpdateEditChannelMessage({message: updated, pts: 1, ptsCount: 1})],
    users: [], chats: [], date: 1700000001, seq: 1});
  const snapshot = await edit() as {ref: string; text: string};
  assert.equal(snapshot.text, 'changed');
  assert.notEqual(snapshot.ref, target);
  assert.equal(world.refs.get(snapshot.ref), updated);
  assert.equal(original.rawText, 'A😀B');
});

test('lazy pages carry an overflow row without skipping and rollback unreturned references', async () => {
  const first = message(2, '😀'.repeat(150000)), second = message(1, first.rawText);
  const world = scope();
  let pulls = 0, closes = 0;
  const source = async function* () { try { pulls++; yield first; pulls++; yield second; } finally { closes++; } };
  const encode = (row: Api.Message) => snapshotMessage(row, world);
  const a = await page({limit: 2}, world, source, encode);
  assert(a.cursor);
  assert.deepEqual(a.items.map(row => plain(row).id), [2]);
  assert.equal(world.refs.size, 1);
  await assert.rejects(page({cursor: a.cursor, limit: 1}, world, source, encode), {code: 'INVALID_CURSOR'});
  await assert.rejects(page({cursor: a.cursor, limit: 2}, scope(), source, encode), {code: 'INVALID_CURSOR'});
  const b = await page({cursor: a.cursor, limit: 2}, world, source, encode);
  assert.deepEqual(b.items.map(row => plain(row).id), [1]);
  assert.equal(b.cursor, null);
  assert.equal(pulls, 2);
  assert.equal(closes, 1);
  assert.equal(world.refs.size, 2);
  await assert.rejects(page({}, world, async function* () { yield message(3, '😀'.repeat(270000)); }, encode), {code: 'RESULT_TOO_LARGE'});
  assert.equal(world.refs.size, 2);
  await assert.rejects(page({}, world, async function* () { yield message(3); throw new Error('iterator ended with an error'); }, encode),
    /iterator ended with an error/);
  assert.equal(world.refs.size, 2);
});

test('release during a native page pull aborts result registration and closes the iterator', async () => {
  const world = scope(), pulling = Promise.withResolvers<void>(), yieldNext = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const source = async function* () {
    try {
      for (let n = 1; n <= 32; n++) yield n;
      pulling.resolve();
      await yieldNext.promise;
      yield 33;
    } finally { closed.resolve(); }
  };
  const encode = (value: number) => ({id: value});
  const first = await page({limit: 0}, world, source, encode);
  assert(first.cursor);
  assert.equal(first.items.length, 32);
  const params = {cursor: first.cursor, limit: 0};
  const next = page(params, world, source, encode);
  await pulling.promise;
  await assert.rejects(page(params, world, source, encode), {code: 'IPC_BUSY'});
  await handleCall('release_page', 'client', {cursor: first.cursor}, world);
  yieldNext.resolve();
  await assert.rejects(next, {code: 'INVALID_CURSOR'});
  await closed.promise;
  await assert.rejects(page(params, world, source, encode), {code: 'INVALID_CURSOR'});
});

test('Raw validates the complete native request before any peer resolution or RPC', async () => {
  const calls: {request: unknown; opts: Api.ApiCallOptions}[] = [];
  let result: unknown = new Api.ChatOnlines({onlines: 7}), resolutions = 0;
  const inputUser = new Api.InputPeerUser({userId: long, accessHash: long});
  const world = scope({async getInputEntity(id: {toString(): string}) {
    resolutions++;
    if (id.toString() === marked) return inputChannel;
    assert.equal(id.toString(), long.toString());
    return inputUser;
  }, async invoke(request: unknown, _dc: unknown, opts: Api.ApiCallOptions) { calls.push({request, opts}); return result; }});
  const invoke = (request: object) => handleCall('invoke', 'client', {request}, world);
  for (const name of ['constructor', 'auth.logOut', 'invokeWithoutUpdates'])
    await assert.rejects(invoke({_: name, query: {_:'messages.getOnlines', peer: marked}}), {code: 'INVALID_ARGUMENT'});
  const react = {_: 'messages.sendReaction', peer: marked, msgId: 1};
  await assert.rejects(invoke({...react, reaction: [{_: 'reactionEmoji', emoticon: '👍', extra: 1}]}), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(invoke({...react, reaction: [{_: 'auth.logOut'}]}), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(invoke({...react, peer: {ref: 'missing'}}), {code: 'INVALID_REF'});
  assert.equal(calls.length, 0);
  assert.equal(resolutions, 0);
  assert.deepEqual(await invoke({_: 'messages.getOnlines', peer: marked}), {_: 'chatOnlines', onlines: 7});
  assert.equal(calls[0].opts.maxRetryCount, 0);
  result = new Api.UpdatesTooLong();
  assert.deepEqual(await invoke({...react, reaction: [{_: 'reactionCustomEmoji', documentId: long.toString()}]}), {_: 'updatesTooLong'});
  const req = calls[1].request;
  assert(req instanceof Api.messages.SendReaction);
  const [emoji] = req.reaction ?? [];
  assert(emoji instanceof Api.ReactionCustomEmoji);
  assert.equal(emoji.documentId.toString(), long.toString());
  result = [new Api.User({id: long, firstName: 'Alice', accessHash: long})];
  await assert.rejects(invoke({_: 'users.getUsers', id: [marked]}), {code: 'INVALID_ARGUMENT'});
  const users = await invoke({_: 'users.getUsers', id: [long.toString()]}) as Array<{_type: string; id: string; ref: string}>;
  const get = calls[2].request;
  assert(get instanceof Api.users.GetUsers);
  assert.equal(users[0]._type, 'User');
  assert.equal(users[0].id, long.toString());
  assert(world.refs.get(users[0].ref) instanceof Api.User);
  assert(!JSON.stringify(users).includes('accessHash'));
});

test('a nested Raw message retains its initialized native object and local sender', async () => {
  const user = new Api.User({id: long, firstName: 'Alice', accessHash: long, phone: '55512345'});
  const room = new Api.PeerUser({userId: long});
  for (const inexact of [false, true]) {
    const msg = new Api.Message({id: 1, message: 'Raw', date: 1700000000, peerId: room, fromId: room});
    const result = new Api.messages.ChannelMessages({inexact, pts: 1, count: 1,
      messages: [msg], users: [user], chats: [], topics: []});
    const world = scope({_entityCache: new Map(), invoke: async () => result});
    const view = await handleCall('invoke', 'client', {request: {_: 'messages.getMessages', id: [{_: 'inputMessageID', id: 1}]}}, world) as {
      inexact?: true; messages: Array<{ref: string; sender: {ref: string; first_name: string}}>;
    };
    assert.equal(Object.hasOwn(view, 'inexact'), inexact);
    assert.equal(view.inexact, inexact ? true : undefined);
    assert.equal(msg.client, world.client);
    assert.equal(world.refs.get(view.messages[0].ref), msg);
    assert.equal(world.refs.get(view.messages[0].sender.ref), user);
    assert.equal(view.messages[0].sender.first_name, 'Alice');
    assert.doesNotMatch(JSON.stringify(view), /accessHash|55512345/);
  }
});

test('only audited native updates are projected, including delete and admin changes but not login notifications', () => {
  const world = scope({_entityCache: new Map()});
  const deleted = new Api.UpdateDeleteChannelMessages({channelId: long, messages: [1, 3], pts: 4, ptsCount: 2});
  assert.equal(updateName(deleted), 'deleted_messages');
  assert.deepEqual(snapshotUpdate(deleted, world), {name: 'deleted_messages', update: {
    _: 'updateDeleteChannelMessages', channelId: long.toString(), messages: [1, 3], pts: 4, ptsCount: 2,
  }});
  const admin = new Api.UpdateChatParticipantAdmin({chatId: long, userId: long, isAdmin: false, version: 7});
  assert.deepEqual(snapshotUpdate(admin, world), {name: 'chat_member_updated', update: {
    _: 'updateChatParticipantAdmin', chatId: long.toString(), userId: long.toString(), isAdmin: false, version: 7,
  }});
  const service = new Api.UpdateServiceNotification({type: 'auth', message: 'secret code',
    media: new Api.MessageMediaEmpty(), entities: []});
  const systemMessage = message(13, 'secret code', new Api.PeerUser({userId: helpers.returnBigInt('777000')}));
  const verification = new Api.UpdateNewMessage({message: systemMessage, pts: 1, ptsCount: 1});
  for (const update of [service, new Api.UpdateLoginToken(), verification]) {
    assert.equal(updateName(update), null);
    assert.equal(snapshotUpdate(update, world), null);
    assert.equal(rawResult(update, 'Update', world), null);
  }
  assert.equal(snapshotUpdate({className: 'UpdateDeleteChannelMessages', SUBCLASS_OF_ID: deleted.SUBCLASS_OF_ID}, world), null);
  assert.throws(() => snapshotMessage(systemMessage, world), {code: 'INVALID_RESULT'});
  assert.equal(world.refs.size, 0);
});

test('bound reply uses Pyrogram quoting defaults, and an explicit reply takes precedence', async () => {
  const inputUser = new Api.InputPeerUser({userId: long, accessHash: long});
  const requests: Api.messages.SendMessage[] = [];
  const world = scope({_entityCache: new Map(),
    getInputEntity: async (id: {toString(): string}) => id.toString() === marked ? inputChannel : inputUser,
    getPeerId: async (input: Api.TypeInputPeer) => utils.getPeerId(input),
    invoke: async (request: unknown) => {
      assert(request instanceof Api.messages.SendMessage);
      requests.push(request);
      return new Api.UpdateShortSentMessage({id: 30 + requests.length, date: 1700000000, pts: 1, ptsCount: 1, out: true});
    }});
  const direct = world.register(message(1, 'private', new Api.PeerUser({userId: long})));
  const group = world.register(message(2));
  await handleCall('reply', direct, {text: 'private reply'}, world);
  await handleCall('reply', group, {text: 'group reply'}, world);
  await handleCall('reply', direct, {text: 'explicit reply', quote: false, reply_to_message_id: 10,
    schedule_date: 1700000900, protect_content: true}, world);
  assert.equal(requests[0].replyTo, undefined);
  assert(requests[1].replyTo instanceof Api.InputReplyToMessage);
  assert.equal(requests[1].replyTo.replyToMsgId, 2);
  assert(requests[2].replyTo instanceof Api.InputReplyToMessage);
  assert.equal(requests[2].replyTo.replyToMsgId, 10);
  assert.equal(requests[2].scheduleDate, 1700000900);
  assert.equal(requests[2].noforwards, true);
  assert(![...world.refs.values()].includes(inputUser));
  assert(![...world.refs.values()].includes(inputChannel));
});

test('message reaction returns success only after the RPC and preserves a bounded Telegram error', async () => {
  let reject = false;
  const world = scope({getInputEntity: async () => inputChannel, async invoke(request: unknown) {
    assert(request instanceof Api.messages.SendReaction);
    if (reject) throw {code: 420, name: 'FloodWaitError', seconds: 72, message: 'private Telegram context'};
    return new Api.UpdatesTooLong();
  }});
  const target = world.register(message(1));
  assert.equal(await handleCall('react', target, {emoji: '👍'}, world), true);
  reject = true;
  await assert.rejects(handleCall('react', target, {emoji: '👍'}, world), {code: '420', message: 'FLOOD_WAIT_72', value: 72});
});

test('generated document dispatch rejects invalid file sources and preserves readable regular files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'maidbox-api-'));
  try {
    const file = join(dir, 'sample.txt'), empty = join(dir, 'empty.txt'), partSize = 64 * 1024;
    const contents = Buffer.alloc(partSize + 6, 0x61);
    contents.write('sample', partSize);
    await writeFile(file, contents);
    await writeFile(empty, '');
    const parts: Api.upload.SaveFilePart[] = [], sent: Api.messages.SendMedia[] = [];
    const world = scope({getInputEntity: async () => inputChannel, getPeerId: async () => marked,
      session: {dcId: 2}, _files: {maxUploadParts: async () => 4000, maxPartSize: partSize},
      async invoke(request: unknown, dc?: number) {
        if (request instanceof Api.upload.SaveFilePart) {
          assert.equal(dc, 2);
          parts.push(request);
          return true;
        }
        assert(request instanceof Api.messages.SendMedia);
        assert.equal(parts.length, 2);
        sent.push(request);
        return new Api.UpdateShortSentMessage({id: 17, date: 1700000000, pts: 1, ptsCount: 1, out: true});
      }, async getMessages(target: unknown, params: {ids: number}) {
        assert.equal(target, inputChannel);
        assert.equal(params.ids, 17);
        return [message(17, '')];
      },
    }, join(dir, 'scratch'));
    const send = (path: string) => handleCall('send_document', 'client', {chat_id: marked,
      document: {_type: 'LocalMedia', path}, caption: ''}, world);
    for (const path of [dir, empty, join(dir, 'missing'), 'https://example.test/file', 'sample.txt'])
      await assert.rejects(send(path), {code: 'INVALID_ARGUMENT'});
    assert.equal(parts.length, 0);
    assert.equal(sent.length, 0);

    assert.equal(plain(await send(file)).id, 17);
    assert.equal(sent.length, 1);
    const media = sent[0].media;
    assert(media instanceof Api.InputMediaUploadedDocument);
    const uploaded = media.file;
    assert(uploaded instanceof Api.InputFile);
    assert.equal(uploaded.name, 'sample.txt');
    assert.equal(uploaded.parts, 2);
    const ordered = parts.sort((a, b) => a.filePart - b.filePart);
    assert.deepEqual(ordered.map(part => part.filePart), [0, 1]);
    assert(ordered.every(part => part.fileId.equals(uploaded.id)));
    assert.deepEqual(Buffer.concat(ordered.map(part => part.bytes)), contents);
    assert.deepEqual(await readFile(file), contents);
  } finally { await rm(dir, {recursive: true, force: true}); }
});
