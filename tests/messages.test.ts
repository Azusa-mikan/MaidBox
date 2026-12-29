import assert from 'node:assert/strict';
import test from 'node:test';
import { Api, helpers, utils } from 'teleproto';
import { handleCall, snapshotMessage, type CallScope, type Fields } from '../host/api';

const number = helpers.returnBigInt('9007199254740999');
const otherNumber = helpers.returnBigInt('9007199254741000');
const date = 1700000000;
const channel = new Api.PeerChannel({channelId: number});
const user = new Api.PeerUser({userId: otherNumber});
const channelId = utils.getPeerId(channel), userId = utils.getPeerId(user);
const inputChannel = new Api.InputPeerChannel({channelId: number, accessHash: otherNumber});
const inputUser = new Api.InputPeerUser({userId: otherNumber, accessHash: number});

function scope(invoke: (query: Api.AnyRequest, dc?: number, options?: Api.ApiCallOptions) => unknown) {
  const refs = new Map<string, unknown>();
  const controller = new AbortController();
  return {
    client: {
      _entityCache: new Map(),
      getPeerId: (peer: Api.TypeInputPeer) => utils.getPeerId(peer),
      getInputEntity: (peer: {toString(): string}) => {
        if (peer instanceof Api.InputPeerChannel || peer instanceof Api.InputPeerUser) return peer;
        const marked = peer instanceof Api.PeerChannel || peer instanceof Api.PeerUser ? utils.getPeerId(peer) : peer.toString();
        return marked === channelId ? inputChannel : inputUser;
      },
      invoke,
    } as unknown as CallScope['client'],
    refs, tmpDir: '/unused', active: () => !controller.signal.aborted, signal: () => controller.signal,
    register(value: unknown) {
      const name = `r${refs.size + 1}`;
      refs.set(name, value);
      return name;
    },
    close: () => { controller.abort(); refs.clear(); },
  };
}

function message(id: number, init: Partial<ConstructorParameters<typeof Api.Message>[0]> = {}) {
  return new Api.Message({id, peerId: channel, message: `m${id}`, date, ...init});
}

function messages(...items: Api.TypeMessage[]) {
  return new Api.messages.Messages({messages: items, chats: [], users: [], topics: []});
}

function updates(...items: Api.TypeUpdate[]) {
  return new Api.Updates({updates: items, users: [], chats: [], date, seq: 1});
}

const call = (method: string, p: Fields, s: CallScope) => handleCall(method, 'client', p, s, 'c1');

test('history keeps native offset/date across an event cursor and never re-fetches buffered messages', async () => {
  let requests = 0;
  const s = scope(query => {
    assert(query instanceof Api.messages.GetHistory);
    ++requests;
    assert.equal(query.addOffset, -3);
    assert.equal(query.offsetDate, date);
    assert.equal(query.offsetId, 80);
    return messages(...Array.from({length: 35}, (_, i) => message(80 - i)));
  });
  const params = {chat_id: channelId, limit: 35, offset: -3, offset_id: 80, offset_date: date};
  const first = await call('get_chat_history', params, s) as {items: Array<{id: number}>; cursor: string};
  assert.deepEqual(first.items.map(item => item.id), Array.from({length: 32}, (_, i) => 80 - i));
  assert(first.cursor);
  await assert.rejects(call('get_chat_history', {...params, offset_id: 73, cursor: first.cursor}, s), {code: 'INVALID_CURSOR'});
  const tail = await call('get_chat_history', {...params, cursor: first.cursor}, s) as {items: Array<{id: number}>; cursor: null};
  assert.deepEqual(tail.items.map(item => item.id), [48, 47, 46]);
  assert.equal(tail.cursor, null);
  assert.equal(requests, 1);
});

test('history does not apply the initial offset again when fetching the next Telegram chunk', async () => {
  const offsets: number[][] = [];
  const s = scope(query => {
    assert(query instanceof Api.messages.GetHistory);
    offsets.push([query.offsetId, query.offsetDate, query.addOffset]);
    if (offsets.length === 1) return messages(message(80));
    return messages(message(79));
  });
  const view = await call('get_chat_history', {chat_id: channelId, limit: 2, offset: -1, offset_id: 80, offset_date: date}, s) as {items: Fields[]};
  assert.deepEqual(view.items.map(item => item.id), [80, 79]);
  assert.deepEqual(offsets, [[80, date, -1], [80, 0, 0]]);
});

test('global search advances using nextRate and the last result peer, not only message ID', async () => {
  let requests = 0;
  const s = scope(query => {
    assert(query instanceof Api.messages.SearchGlobal);
    assert(query.filter instanceof Api.InputMessagesFilterPhotos);
    if (++requests === 1) {
      assert(query.offsetPeer instanceof Api.InputPeerEmpty);
      return new Api.messages.MessagesSlice({count: 4, nextRate: 800, messages: [message(4)], chats: [], users: [], topics: []});
    }
    assert.equal(query.offsetRate, 800);
    assert.equal(query.offsetId, 4);
    assert.equal(utils.getPeerId(query.offsetPeer), channelId);
    return messages(message(4, {peerId: user}));
  });
  const result = await call('search_global', {query: 'needle', filter: 'photo', limit: 2}, s) as {items: Array<{id: number; chat_id: string}>};
  assert.deepEqual(result.items.map(item => [item.id, item.chat_id]), [[4, channelId], [4, userId]]);
  assert.equal(requests, 2);
});

test('discussion reads the linked root and pages comments on the source channel', async () => {
  let reads = 0;
  const s = scope(query => {
    if (query instanceof Api.messages.GetDiscussionMessage) {
      return new Api.messages.DiscussionMessage({messages: [message(401, {peerId: user})], chats: [], users: [], unreadCount: 2});
    }
    assert(query instanceof Api.messages.GetReplies);
    assert.equal(query.msgId, 28);
    assert.equal(utils.getPeerId(query.peer), channelId);
    assert.equal(query.addOffset, reads++);
    return new Api.messages.MessagesSlice({count: 5, messages: [message(600 - query.addOffset, {peerId: user})], chats: [], users: [], topics: []});
  });
  assert.equal((await call('get_discussion_message', {chat_id: channelId, message_id: 28}, s) as Fields).id, 401);
  const result = await call('get_discussion_replies', {chat_id: channelId, message_id: 28, limit: 2}, s) as {items: Fields[]};
  assert.deepEqual(result.items.map(item => item.id), [600, 599]);
});

test('bulk lookup preserves order, duplicate/missing IDs and bounded reply depth', async () => {
  const parent = message(7, {replyTo: new Api.MessageReplyHeader({replyToMsgId: 3})});
  let lookups = 0;
  const s = scope(query => {
    assert(query instanceof Api.channels.GetMessages);
    ++lookups;
    if (query.id[0] instanceof Api.InputMessageReplyTo) {
      assert.deepEqual(query.id.map(item => item instanceof Api.InputMessageReplyTo && item.id), [7]);
      return messages(message(3, {replyTo: new Api.MessageReplyHeader({replyToMsgId: 1})}));
    }
    return messages(message(9), new Api.MessageEmpty({id: 6}), parent, message(8, {peerId: user}));
  });
  const result = await call('get_messages', {chat_id: channelId, message_ids: [7, 8, 6, 9, 7]}, s) as Fields[];
  assert.deepEqual(result.map(row => row.id), [7, 8, 6, 9, 7]);
  assert.deepEqual(result[1], {_type: 'Message', id: 8, empty: true});
  assert.deepEqual(result[2], {_type: 'Message', id: 6, empty: true});
  const reply = result[0].reply_to_message as Fields;
  assert.equal(reply.id, 3);
  assert(!reply.reply_to_message);
  assert.equal(lookups, 2);
});

test('pin service lookup exposes the pinned message without traversing its own replies', async () => {
  const pin = new Api.MessageService({id: 9, peerId: channel, date,
    action: new Api.MessageActionPinMessage(), replyTo: new Api.MessageReplyHeader({replyToMsgId: 7})});
  const target = message(7, {replyTo: new Api.MessageReplyHeader({replyToMsgId: 3})});
  const lookups: Api.TypeInputMessage[] = [];
  const s = scope(query => {
    assert(query instanceof Api.channels.GetMessages);
    assert.equal(query.id.length, 1);
    const [input] = query.id;
    lookups.push(input);
    if (input instanceof Api.InputMessageID && input.id === pin.id) return messages(pin);
    assert(input instanceof Api.InputMessageReplyTo && input.id === pin.id);
    return messages(target);
  });

  assert.equal(snapshotMessage(pin, s).pinned_message ?? null, null);
  assert.equal(lookups.length, 0);
  const shallow = await call('get_messages', {chat_id: channelId, message_ids: pin.id, replies: 0}, s) as Fields;
  assert.equal(shallow.id, pin.id);
  assert.equal(shallow.pinned_message ?? null, null);
  assert.equal(shallow.reply_to_message ?? null, null);
  assert.equal(lookups.length, 1);
  assert(lookups[0] instanceof Api.InputMessageID);

  lookups.length = 0;
  const expanded = await call('get_messages', {chat_id: channelId, message_ids: pin.id, replies: 3}, s) as Fields;
  const pinned = expanded.pinned_message as Fields;
  assert.equal(pinned.id, target.id);
  assert.equal(pinned.reply_to_message_id, 3);
  assert.equal(pinned.reply_to_message ?? null, null);
  assert.equal(expanded.reply_to_message ?? null, null);
  assert.equal(lookups.length, 2);
  assert(lookups[1] instanceof Api.InputMessageReplyTo);
});

test('private deletion never deletes a same-account message from another chat', async () => {
  const s = scope(query => {
    if (query instanceof Api.messages.GetMessages) return messages(message(5, {peerId: user}), message(6));
    assert(query instanceof Api.messages.DeleteMessages);
    assert.deepEqual(query.id, [5]);
    assert.equal(query.revoke, false);
    return new Api.messages.AffectedMessages({pts: 50, ptsCount: 1});
  });
  assert.equal(await call('delete_messages', {chat_id: userId, message_ids: [5, 6, 5], revoke: false}, s), 1);
});

test('copying an album uses live input media and caption entities, and orders results by random IDs', async () => {
  const nativePhoto = new Api.Photo({id: number, accessHash: otherNumber, fileReference: Buffer.from('reference'),
    dcId: 2, date, sizes: []});
  const media = new Api.MessageMediaPhoto({photo: nativePhoto});
  const s = scope(query => {
    if (query instanceof Api.channels.GetMessages) {
      assert.equal((query.id[0] as Api.InputMessageID).id, 1);
      return messages(message(3, {media, groupedId: number, message: 'original two'}),
        message(1, {media, groupedId: otherNumber}), message(2, {media, groupedId: number, message: 'original one'}));
    }
    assert(query instanceof Api.messages.SendMultiMedia);
    const [a, b] = query.multiMedia;
    assert(a instanceof Api.InputSingleMedia && b instanceof Api.InputSingleMedia);
    assert(a.media instanceof Api.InputMediaPhoto);
    assert.equal(a.message, 'new 😺');
    assert.equal(a.entities?.[0] instanceof Api.MessageEntityBold, true);
    assert.equal(b.message, '');
    assert(query.replyTo instanceof Api.InputReplyToMessage);
    return updates(new Api.UpdateMessageID({id: 41, randomId: a.randomId!}),
      new Api.UpdateMessageID({id: 42, randomId: b.randomId!}),
      new Api.UpdateNewMessage({message: message(42, {peerId: user}), pts: 1, ptsCount: 1}),
      new Api.UpdateNewMessage({message: message(41, {peerId: user}), pts: 2, ptsCount: 1}));
  });
  const values = await call('copy_media_group', {chat_id: userId, from_chat_id: channelId, message_id: 2,
    captions: 'new 😺', captions_entities: [[{type: 'bold', offset: 4, length: 2}]], reply_to_message_id: 30}, s) as Fields[];
  assert.deepEqual(values.map(value => value.id), [41, 42]);
});

test('forwarding selects scheduled results by random ID and excludes unrelated updates', async () => {
  const s = scope(query => {
    assert(query instanceof Api.messages.ForwardMessages);
    assert.deepEqual(query.id, [3, 5]);
    assert.equal(query.scheduleDate, date + 60);
    assert.equal(query.noforwards, true);
    const [a, b] = query.randomId!;
    return updates(new Api.UpdateMessageID({id: 81, randomId: a}), new Api.UpdateMessageID({id: 82, randomId: b}),
      new Api.UpdateNewScheduledMessage({message: message(82, {peerId: user})}),
      new Api.UpdateEditMessage({message: message(81, {peerId: user, message: 'unrelated'}), pts: 1, ptsCount: 1}),
      new Api.UpdateNewScheduledMessage({message: message(81, {peerId: user, message: 'forwarded'})}));
  });
  const result = await call('forward_messages', {chat_id: userId, from_chat_id: channelId, message_ids: [3, 5],
    schedule_date: date + 60, protect_content: true}, s) as Fields[];
  assert.deepEqual(result.map(item => [item.id, item.text, item.is_scheduled]), [[81, 'forwarded', true], [82, 'm82', true]]);
});

test('custom emoji lookup checks each sticker set once and surfaces failures other than an invalid set', async () => {
  const stickerset = new Api.InputStickerSetID({id: number, accessHash: otherNumber});
  const documents = [number, otherNumber].map(id => new Api.Document({id, accessHash: otherNumber,
    fileReference: Buffer.from('reference'), date, mimeType: 'application/x-tgsticker', size: number, dcId: 2,
    attributes: [new Api.DocumentAttributeCustomEmoji({alt: '😺', stickerset})]}));
  let setRequests = 0, errorMessage = 'STICKERSET_INVALID';
  const s = scope(query => {
    if (query instanceof Api.messages.GetCustomEmojiDocuments) return documents;
    assert(query instanceof Api.messages.GetStickerSet);
    setRequests++;
    throw {errorMessage};
  });
  const p = {custom_emoji_ids: [number.toString(), otherNumber.toString()]};
  const result = await call('get_custom_emoji_stickers', p, s) as Fields[];
  assert.equal(setRequests, 1);
  assert.deepEqual(result.map(sticker => [sticker.custom_emoji_id, sticker.set_name]),
    [[number.toString(), undefined], [otherNumber.toString(), undefined]]);
  errorMessage = 'FLOOD_WAIT_17';
  await assert.rejects(call('get_custom_emoji_stickers', p, s), {code: 'FLOOD_WAIT', value: 17});
});

test('poll voting uses Telegram option bytes and joins unordered partial updates by option', async () => {
  const optionA = Buffer.from([11, 0]), optionB = Buffer.from([23]);
  const poll = new Api.Poll({id: number, hash: otherNumber,
    question: new Api.TextWithEntities({text: 'Question?', entities: []}),
    answers: [new Api.PollAnswer({text: new Api.TextWithEntities({text: 'A', entities: []}), option: optionA}),
      new Api.PollAnswer({text: new Api.TextWithEntities({text: 'B', entities: []}), option: optionB})]});
  const s = scope(query => {
    if (query instanceof Api.channels.GetMessages) {
      return messages(message(7, {media: new Api.MessageMediaPoll({poll, results: new Api.PollResults({})})}));
    }
    assert(query instanceof Api.messages.SendVote);
    assert.deepEqual(query.options, [optionB]);
    return new Api.UpdateShort({date, update: new Api.UpdateMessagePoll({pollId: number,
      results: new Api.PollResults({totalVoters: 19, results: [new Api.PollAnswerVoters({option: optionB, chosen: true, voters: 19})]})})});
  });
  const result = await call('vote_poll', {chat_id: channelId, message_id: 7, options: 1}, s) as Fields;
  assert.equal(result.chosen_option_id, 1);
  assert.equal(result.question, 'Question?');
  assert.deepEqual((result.options as Fields[]).map(option => option.voter_count), [0, 19]);
  await assert.rejects(call('vote_poll', {chat_id: channelId, message_id: 7, options: 2}, s), {code: 'INVALID_ARGUMENT'});
});

test('markup edits distinguish removing buttons from sending an empty body and inline edits use the encoded DC', async () => {
  let normal = true;
  const s = scope((query, dc) => {
    if (normal) {
      assert(query instanceof Api.messages.EditMessage);
      assert.equal(query.message, undefined);
      assert(query.replyMarkup instanceof Api.ReplyInlineMarkup);
      assert.deepEqual(query.replyMarkup.rows, []);
      return updates(new Api.UpdateEditChannelMessage({message: message(2), pts: 1, ptsCount: 1}));
    }
    assert(query instanceof Api.messages.EditInlineBotMessage);
    assert(query.id instanceof Api.InputBotInlineMessageID64);
    assert.equal(query.id.ownerId.toString(), number.toString());
    assert.equal(dc, 4);
    assert.equal(query.message, '😀');
    assert(query.entities?.[0] instanceof Api.MessageEntityItalic);
    return true;
  });
  await assert.rejects(call('edit_message_reply_markup', {chat_id: channelId, message_id: 1}, s), {code: 'INVALID_RESULT'});
  normal = false;
  const inline = Buffer.alloc(24);
  inline.writeInt32LE(4, 0);
  inline.writeBigInt64LE(BigInt(number.toString()), 4);
  inline.writeInt32LE(223, 12);
  inline.writeBigInt64LE(-123n, 16);
  assert.equal(await call('edit_inline_text', {inline_message_id: inline.toString('base64url'), text: '😀',
    entities: [{type: 'italic', offset: 0, length: 2}]}, s), true);
});

test('callback forwards non-UTF-8 data, propagates cancellation, and does not retry', async () => {
  const s = scope((query, dc, options) => {
    assert(query instanceof Api.messages.GetBotCallbackAnswer);
    assert.deepEqual(query.data, Buffer.from([255, 0, 160]));
    assert.equal(dc, undefined);
    assert.equal(options?.timeout, 12000);
    assert.equal(options?.maxRetryCount, 0);
    assert.equal(options?.abortSignal, s.signal());
    return new Api.messages.BotCallbackAnswer({message: 'answer', cacheTime: 0});
  });
  assert.deepEqual(await call('request_callback_answer', {chat_id: channelId, message_id: 3, timeout: 12,
    callback_data: {_type: 'Bytes', data: '/wCg'}}, s), {_raw_kind: 'messages.BotCallbackAnswer',
    value: {_: 'messages.botCallbackAnswer', message: 'answer', cacheTime: 0}});
});

test('inline bot query preserves the full 64-bit query ID through send and returns typed updates', async () => {
  const s = scope(query => {
    if (query instanceof Api.messages.GetInlineBotResults) {
      assert(query.peer instanceof Api.InputPeerSelf);
      assert(query.bot instanceof Api.InputUser);
      assert.equal(query.bot.userId.toString(), userId);
      assert.equal(query.offset, 'next-page');
      assert(query.geoPoint instanceof Api.InputGeoPoint);
      assert.equal(query.geoPoint.long, 139.69);
      return new Api.messages.BotResults({queryId: otherNumber, results: [], cacheTime: 0, users: []});
    }
    assert(query instanceof Api.messages.SendInlineBotResult);
    assert.equal(query.queryId.toString(), otherNumber.toString());
    assert.equal(query.id, 'a1');
    return new Api.UpdatesTooLong();
  });
  const result = await call('get_inline_bot_results', {bot: userId, query: 'cats', offset: 'next-page',
    latitude: 35.68, longitude: 139.69}, s) as {value: {queryId: string}};
  assert.equal(result.value.queryId, otherNumber.toString());
  assert.deepEqual(await call('send_inline_bot_result', {chat_id: channelId, query_id: result.value.queryId, result_id: 'a1'}, s),
    {_raw_kind: 'Updates', value: {_: 'updatesTooLong'}});
});

test('non-file send returns Telegram dice result and never fabricates it from the outgoing emoji', async () => {
  const s = scope(query => {
    assert(query instanceof Api.messages.SendMedia);
    assert(query.media instanceof Api.InputMediaDice);
    assert.equal(query.media.emoticon, '🎯');
    assert(query.replyTo instanceof Api.InputReplyToMessage);
    return new Api.UpdateShortSentMessage({id: 61, pts: 1, ptsCount: 1, date, out: true,
      media: new Api.MessageMediaDice({emoticon: '🎯', value: 6})});
  });
  const sent = await call('send_dice', {chat_id: userId, emoji: '🎯', reply_to_message_id: 23}, s) as Fields;
  assert.equal(sent.reply_to_message_id, 23);
  assert.equal(sent.chat_id, userId);
  assert.equal((sent.dice as Fields).value, 6);
});

test('a scheduled send keeps its queue state when Telegram returns a short update wrapper', async () => {
  const s = scope(query => {
    assert(query instanceof Api.messages.SendMessage);
    assert.equal(query.scheduleDate, date + 60);
    return new Api.UpdateShort({date, update: new Api.UpdateNewScheduledMessage({message: message(62)})});
  });
  const sent = await call('send_message', {chat_id: channelId, text: 'later', schedule_date: date + 60}, s) as Fields;
  assert.equal(sent.is_scheduled, true);
});
