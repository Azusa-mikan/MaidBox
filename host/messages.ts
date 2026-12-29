import { Api, helpers, utils } from 'teleproto';
import {
  editedMessage, fault, formatting, integer, invalid, invokeNative, page, peer, rawResult, requireActive, resultMessages,
  snapshotMessage, text, type CallScope, type Fields,
} from './api';
import { stickerSnapshot } from './media';
import { bytes, flag, inlineMessageId, int, list, long, replyMarkup, str } from './messages-input';
import { snapshotPoll } from './messages-poll';
import { isInputPeer } from './codec';

const id = (value: unknown) => integer(value, 1);
const hash = helpers.returnBigInt('0');
type Message = Api.Message | Api.MessageService;
type InputPeer = Api.TypeInputPeer;

async function inputPeer(value: unknown, scope: CallScope): Promise<InputPeer> {
  requireActive(scope);
  const resolved = await scope.client.getInputEntity(peer(value, scope));
  requireActive(scope);
  return resolved instanceof Api.InputPeerEmpty ? fault('PEER_ID_INVALID', 'Telegram did not resolve a usable chat') : resolved;
}

const channelPeer = (chat: InputPeer): chat is Api.InputPeerChannel | Api.InputPeerChannelFromMessage =>
  chat instanceof Api.InputPeerChannel || chat instanceof Api.InputPeerChannelFromMessage;

function replyTo(value: unknown) {
  return value === undefined ? undefined : new Api.InputReplyToMessage({replyToMsgId: id(value)});
}

async function* chunks(
  limit: number, fetch: (take: number) => Promise<Api.messages.TypeMessages>, scope: CallScope,
  advance: (result: Api.messages.TypeMessages, last: Message | undefined) => boolean,
) {
  let left = limit || Infinity;
  while (left > 0) {
    requireActive(scope);
    const result = await fetch(Math.min(left, 100));
    const messages = resultMessages(result, scope);
    if (!advance(result, messages.at(-1))) return;
    for (const message of messages) {
      yield message;
      if (--left === 0) return;
    }
  }
}

function messageCount(result: Api.messages.TypeMessages): number {
  return 'count' in result ? result.count : result.messages.length;
}

function history(chat: InputPeer, limit: number, offsetId: number, offsetDate: number, addOffset: number) {
  return new Api.messages.GetHistory({peer: chat, limit, offsetId, offsetDate, addOffset, minId: 0, maxId: 0, hash});
}

export async function get_chat_history(p: Fields, s: CallScope) {
  return page(p, s, async function* () {
    const chat = await inputPeer(p.chat_id, s);
    let offsetId = int(p.offset_id, 0), first = true;
    const offsetDate = int(p.offset_date, 0), offset = int(p.offset, 0, -0x80000000);
    yield* chunks(int(p.limit, 0), limit => invokeNative(history(chat, limit, offsetId, first ? offsetDate : 0,
      first ? offset : 0), s), s, (result, last) => {
      const next = last?.id ?? ('messages' in result ? result.messages.at(-1)?.id : undefined);
      if (next === undefined || !first && next === offsetId) return false;
      offsetId = next;
      first = false;
      return true;
    });
  }, (message: Message) => snapshotMessage(message, s));
}

export async function get_chat_history_count(p: Fields, s: CallScope) {
  const chat = await inputPeer(p.chat_id, s);
  requireActive(s);
  return messageCount(await invokeNative(history(chat, 1, 0, 0, 0), s));
}

const filters = {
  empty: new Api.InputMessagesFilterEmpty(), photo: new Api.InputMessagesFilterPhotos(), video: new Api.InputMessagesFilterVideo(),
  photo_video: new Api.InputMessagesFilterPhotoVideo(), document: new Api.InputMessagesFilterDocument(),
  url: new Api.InputMessagesFilterUrl(), animation: new Api.InputMessagesFilterGif(), voice_note: new Api.InputMessagesFilterVoice(),
  video_note: new Api.InputMessagesFilterRoundVideo(), audio_video_note: new Api.InputMessagesFilterRoundVideo(),
  audio: new Api.InputMessagesFilterMusic(), chat_photo: new Api.InputMessagesFilterChatPhotos(),
  phone_call: new Api.InputMessagesFilterPhoneCalls({}), mention: new Api.InputMessagesFilterMyMentions(),
  location: new Api.InputMessagesFilterGeo(), contact: new Api.InputMessagesFilterContacts(), pinned: new Api.InputMessagesFilterPinned(),
};

function searchFilter(value: unknown): Api.TypeMessagesFilter {
  const name = str(value, 'empty');
  if (!Object.hasOwn(filters, name)) invalid('Invalid messages filter');
  return filters[name as keyof typeof filters];
}

async function localSearch(p: Fields, s: CallScope) {
  const query = str(p.query), filter = searchFilter(p.filter);
  const chat = await inputPeer(p.chat_id, s);
  const fromId = p.from_user === undefined ? undefined : await inputPeer(p.from_user, s);
  return (limit: number, addOffset: number) => invokeNative(new Api.messages.Search({
    peer: chat, q: query, filter, fromId, offsetId: 0, minDate: 0, maxDate: 0, minId: 0, maxId: 0, addOffset, limit, hash,
  }), s);
}

export async function search_messages(p: Fields, s: CallScope) {
  const limit = Math.abs(int(p.limit, 0, -0x7fffffff));
  return page({...p, limit}, s, async function* () {
    const search = await localSearch(p, s);
    let offset = int(p.offset, 0, -0x80000000);
    yield* chunks(limit, take => search(take, offset), s, result => {
      const size = 'messages' in result ? result.messages.length : 0;
      offset += size;
      return size !== 0;
    });
  }, (message: Message) => snapshotMessage(message, s));
}

export async function search_messages_count(p: Fields, s: CallScope) {
  const search = await localSearch(p, s);
  requireActive(s);
  return messageCount(await search(1, 0));
}

function globalSearch(p: Fields, s: CallScope) {
  const q = str(p.query), filter = searchFilter(p.filter);
  return (limit: number, offsetId = 0, offsetRate = 0, offsetPeer: InputPeer = new Api.InputPeerEmpty()) =>
    invokeNative(new Api.messages.SearchGlobal({q, filter, minDate: 0, maxDate: 0, offsetId, offsetRate, offsetPeer, limit}), s);
}

export async function search_global(p: Fields, s: CallScope) {
  const limit = Math.abs(int(p.limit, 0, -0x7fffffff));
  return page({...p, limit}, s, async function* () {
    const search = globalSearch(p, s);
    let left = limit || Infinity;
    let offsetId = 0, offsetRate = 0, offsetPeer: InputPeer = new Api.InputPeerEmpty(), previous = '';
    while (left > 0) {
      requireActive(s);
      const result = await search(Math.min(left, 100), offsetId, offsetRate, offsetPeer);
      const messages = resultMessages(result, s);
      const last = messages.at(-1);
      if (!last) return;
      offsetId = last.id;
      offsetRate = result instanceof Api.messages.MessagesSlice ? result.nextRate ?? last.date : last.date;
      const key = `${utils.getPeerId(last.peerId)}:${offsetId}:${offsetRate}`;
      if (key === previous) return;
      previous = key;
      for (const message of messages) {
        yield message;
        if (--left === 0) return;
      }
      requireActive(s);
      offsetPeer = isInputPeer(last.inputChat) ? last.inputChat : await s.client.getInputEntity(last.peerId);
    }
  }, (message: Message) => snapshotMessage(message, s));
}

export async function search_global_count(p: Fields, s: CallScope) {
  requireActive(s);
  return messageCount(await globalSearch(p, s)(1));
}

export async function get_discussion_message(p: Fields, s: CallScope) {
  const chat = await inputPeer(p.chat_id, s);
  requireActive(s);
  const result = await invokeNative(new Api.messages.GetDiscussionMessage({peer: chat, msgId: id(p.message_id)}), s);
  const message = resultMessages(result, s)[0];
  return message ? (await snapshotsWithReplies([message], 1, s))[0] : fault('MESSAGE_ID_INVALID', 'Discussion message not found');
}

function discussionReplies(s: CallScope, chat: InputPeer, msgId: number, addOffset: number, limit: number) {
  return invokeNative(new Api.messages.GetReplies({peer: chat, msgId, addOffset, limit,
    offsetId: 0, offsetDate: 0, minId: 0, maxId: 0, hash}), s);
}

export async function get_discussion_replies(p: Fields, s: CallScope) {
  return page(p, s, async function* () {
    const chat = await inputPeer(p.chat_id, s), msgId = id(p.message_id);
    let offset = 0;
    yield* chunks(int(p.limit, 0), limit => discussionReplies(s, chat, msgId, offset, limit), s, result => {
      const size = 'messages' in result ? result.messages.length : 0;
      offset += size;
      return size !== 0;
    });
  }, (message: Message) => snapshotMessage(message, s));
}

export async function get_discussion_replies_count(p: Fields, s: CallScope) {
  const chat = await inputPeer(p.chat_id, s);
  requireActive(s);
  return messageCount(await discussionReplies(s, chat, id(p.message_id), 0, 1));
}

function ids(value: unknown) {
  return (Array.isArray(value) ? value : [value]).map(id);
}

async function fetchMessages(chat: InputPeer, ids: number[], s: CallScope, byReply = false): Promise<Message[]> {
  const channel = channelPeer(chat) ? utils.getInputChannel(chat) : undefined;
  const chatId = await s.client.getPeerId(chat);
  const output: Message[] = [];
  for (let offset = 0; offset < ids.length; offset += 100) {
    const input = ids.slice(offset, offset + 100).map(n => byReply ? new Api.InputMessageReplyTo({id: n}) : new Api.InputMessageID({id: n}));
    requireActive(s);
    const result = channel ? await invokeNative(new Api.channels.GetMessages({channel, id: input}), s) :
      await invokeNative(new Api.messages.GetMessages({id: input}), s);
    const requested = new Set(input.map(item => item.id));
    for (const message of resultMessages(result, s)) {
      // messages.getMessages is not scoped to a private chat; verify both the peer and requested IDs.
      if (byReply || requested.has(message.id) && utils.getPeerId(message.peerId) === chatId) output.push(message);
    }
  }
  return output;
}

async function messagesRepliedTo(chat: InputPeer, parents: Message[], s: CallScope) {
  const expected = new Map<number, string>();
  for (const parent of parents) {
    const header = parent.replyTo;
    if (header instanceof Api.MessageReplyHeader && header.replyToMsgId !== undefined) {
      expected.set(parent.id, `${utils.getPeerId(header.replyToPeerId ?? parent.peerId)}:${header.replyToMsgId}`);
    }
  }
  if (!expected.size) return new Map<number, Message>();
  const replies = await fetchMessages(chat, [...expected.keys()], s, true);
  const byTarget = new Map(replies.map(msg => [`${utils.getPeerId(msg.peerId)}:${msg.id}`, msg]));
  const result = new Map<number, Message>();
  for (const [parent, target] of expected) {
    const reply = byTarget.get(target);
    if (reply) result.set(parent, reply);
  }
  return result;
}

async function snapshotsWithReplies(messages: Message[], depth: number, s: CallScope) {
  type Node = {message: Message; snapshot: Fields; seen: Set<string>};
  const initial: Node[] = messages.map(message => ({message, snapshot: snapshotMessage(message, s), seen: new Set()}));
  let pending = initial;
  while (depth-- > 0 && pending.length) {
    const groups = new Map<string, Node[]>();
    for (const node of pending) {
      if (!(node.message.replyTo instanceof Api.MessageReplyHeader)) continue;
      const key = utils.getPeerId(node.message.peerId);
      node.seen.add(`${key}:${node.message.id}`);
      const nodes = groups.get(key);
      if (nodes) nodes.push(node);
      else groups.set(key, [node]);
    }
    pending = [];
    for (const [chatId, nodes] of groups) {
      requireActive(s);
      const known = nodes[0].message.inputChat;
      const chat = isInputPeer(known) ? known : await s.client.getInputEntity(chatId);
      const replies = await messagesRepliedTo(chat, nodes.map(n => n.message), s);
      for (const {message, snapshot, seen} of nodes) {
        const reply = replies.get(message.id);
        if (!reply || seen.has(`${utils.getPeerId(reply.peerId)}:${reply.id}`)) continue;
        const child = snapshotMessage(reply, s);
        if (message instanceof Api.MessageService && message.action instanceof Api.MessageActionPinMessage) {
          snapshot.pinned_message = child;
        } else {
          snapshot.reply_to_message = child;
          pending.push({message: reply, snapshot: child, seen});
        }
      }
    }
  }
  return initial.map(n => n.snapshot);
}

export async function get_messages(p: Fields, s: CallScope) {
  const byReply = p.message_ids === undefined;
  const input = byReply ? p.reply_to_message_ids : p.message_ids;
  const numbers = ids(input), depth = int(p.replies, 1, -0x80000000);
  const chat = await inputPeer(p.chat_id, s);
  const parents = await fetchMessages(chat, numbers, s);
  const found = byReply ? await messagesRepliedTo(chat, parents, s) : new Map(parents.map(message => [message.id, message]));
  const keys = [...found.keys()];
  const snapshots = await snapshotsWithReplies([...found.values()], depth < 0 ? Infinity : depth, s);
  const byId = new Map(keys.map((key, i) => [key, snapshots[i]]));
  const ordered = numbers.map(n => byId.get(n) ?? {_type: 'Message', id: n, empty: true});
  return Array.isArray(input) ? ordered : ordered[0];
}

async function sourceMessage(value: unknown, messageId: number, s: CallScope) {
  const chat = await inputPeer(value, s);
  const [message] = await fetchMessages(chat, [messageId], s);
  return message ?? fault('MESSAGE_ID_INVALID', 'Message not found');
}

async function album(value: unknown, messageId: number, s: CallScope) {
  const chat = await inputPeer(value, s);
  const start = Math.max(1, messageId - 9), end = Math.min(0x7fffffff, messageId + 9);
  const messages = await fetchMessages(chat, Array.from({length: end - start + 1}, (_, i) => start + i), s);
  const group = messages.find(message => message.id === messageId)?.groupedId;
  if (!group) return invalid('The message does not belong to a media group');
  const groupId = group.toString();
  return messages.filter((m): m is Api.Message => m instanceof Api.Message && m.groupedId?.toString() === groupId)
    .sort((a, b) => a.id - b.id);
}

export async function get_media_group(p: Fields, s: CallScope) {
  return (await album(p.chat_id, id(p.message_id), s)).map(message => snapshotMessage(message, s));
}

export async function stickerSetName(stickerset: Api.TypeInputStickerSet, scope: CallScope): Promise<string | undefined> {
  if (stickerset instanceof Api.InputStickerSetShortName) return stickerset.shortName;
  if (!(stickerset instanceof Api.InputStickerSetID)) return undefined;
  try {
    const set = await invokeNative(new Api.messages.GetStickerSet({stickerset, hash: 0}), scope);
    return set instanceof Api.messages.StickerSet ? set.set.shortName : undefined;
  } catch (error) {
    if (error && typeof error === 'object' && 'errorMessage' in error && error.errorMessage === 'STICKERSET_INVALID') return undefined;
    throw error;
  }
}

export async function get_custom_emoji_stickers(p: Fields, s: CallScope) {
  const ids = list(p.custom_emoji_ids).map(long);
  const names = new Map<string, string | undefined>();
  const result: Fields[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const documents = await invokeNative(new Api.messages.GetCustomEmojiDocuments({documentId: ids.slice(i, i + 200)}), s);
    for (const document of documents) {
      if (!(document instanceof Api.Document)) continue;
      const sticker = document.attributes.find(a => a instanceof Api.DocumentAttributeCustomEmoji || a instanceof Api.DocumentAttributeSticker);
      if (!sticker) fault('INVALID_RESULT', 'Telegram document has no sticker attributes');
      const snapshot = stickerSnapshot(document, s);
      if (sticker.stickerset instanceof Api.InputStickerSetID) {
        const key = sticker.stickerset.id.toString();
        if (!names.has(key)) names.set(key, await stickerSetName(sticker.stickerset, s));
        snapshot.set_name = names.get(key);
      }
      result.push(snapshot);
    }
  }
  return result;
}

export async function delete_messages(p: Fields, s: CallScope) {
  const requested = [...new Set(ids(p.message_ids))], revoke = flag(p.revoke) ?? true;
  const chat = await inputPeer(p.chat_id, s);
  const numbers = channelPeer(chat) ? requested : (await fetchMessages(chat, requested, s)).map(message => message.id);
  let affected = 0;
  for (let offset = 0; offset < numbers.length; offset += 100) {
    const batch = numbers.slice(offset, offset + 100);
    requireActive(s);
    const result = channelPeer(chat)
      ? await invokeNative(new Api.channels.DeleteMessages({channel: utils.getInputChannel(chat), id: batch}), s)
      : await invokeNative(new Api.messages.DeleteMessages({id: batch, revoke}), s);
    affected += result.ptsCount;
  }
  return affected;
}

export async function read_chat_history(p: Fields, s: CallScope) {
  const chat = await inputPeer(p.chat_id, s), maxId = int(p.max_id, 0);
  requireActive(s);
  if (channelPeer(chat)) return invokeNative(new Api.channels.ReadHistory({channel: utils.getInputChannel(chat), maxId}), s);
  await invokeNative(new Api.messages.ReadHistory({peer: chat, maxId}), s);
  return true;
}

export async function forward_messages(p: Fields, s: CallScope) {
  const numbers = ids(p.message_ids);
  if (!numbers.length) return [];
  const fromPeer = await inputPeer(p.from_chat_id, s), chat = await inputPeer(p.chat_id, s);
  const expectedChat = await s.client.getPeerId(chat);
  const options = {silent: flag(p.disable_notification), noforwards: flag(p.protect_content),
    scheduleDate: p.schedule_date === undefined ? undefined : int(p.schedule_date, 0)};
  const sent: Fields[] = [];
  for (let offset = 0; offset < numbers.length; offset += 100) {
    const batch = numbers.slice(offset, offset + 100);
    const randomId = batch.map(() => helpers.generateRandomLong(true));
    requireActive(s);
    const result = await invokeNative(new Api.messages.ForwardMessages({fromPeer, toPeer: chat, id: batch, randomId, ...options}), s);
    sent.push(...orderedSent(result, randomId.map(String), expectedChat, s).map(message => snapshotMessage(message, s)));
  }
  return Array.isArray(p.message_ids) ? sent : sent[0] ?? fault('MESSAGE_ID_INVALID', 'No forwarded message returned');
}

function orderedSent(result: Api.TypeUpdates, randomIds: string[], expectedChat: string, s: CallScope) {
  const messages = resultMessages(result, s).filter(message => utils.getPeerId(message.peerId) === expectedChat);
  if (!(result instanceof Api.Updates || result instanceof Api.UpdatesCombined)) return messages;
  const sent = new Set(result.updates.flatMap(u => u instanceof Api.UpdateNewMessage || u instanceof Api.UpdateNewChannelMessage ||
    u instanceof Api.UpdateNewScheduledMessage ? [u.message] : []));
  const newMessages = messages.filter(message => sent.has(message));
  const translatedIds = new Map(result.updates.flatMap(u => u instanceof Api.UpdateMessageID && u.randomId !== undefined ?
    [[u.randomId.toString(), u.id] as const] : []));
  if (!translatedIds.size) return newMessages;
  const byId = new Map(newMessages.map(message => [message.id, message]));
  return randomIds.flatMap(random => {
    const translated = translatedIds.get(random);
    const message = translated === undefined ? undefined : byId.get(translated);
    return message ? [message] : [];
  });
}

const actions = {
  typing: new Api.SendMessageTypingAction(), upload_photo: new Api.SendMessageUploadPhotoAction({progress: 0}),
  record_video: new Api.SendMessageRecordVideoAction(), upload_video: new Api.SendMessageUploadVideoAction({progress: 0}),
  record_audio: new Api.SendMessageRecordAudioAction(), upload_audio: new Api.SendMessageUploadAudioAction({progress: 0}),
  upload_document: new Api.SendMessageUploadDocumentAction({progress: 0}), find_location: new Api.SendMessageGeoLocationAction(),
  record_video_note: new Api.SendMessageRecordRoundAction(), upload_video_note: new Api.SendMessageUploadRoundAction({progress: 0}),
  playing: new Api.SendMessageGamePlayAction(), choose_contact: new Api.SendMessageChooseContactAction(),
  speaking: new Api.SpeakingInGroupCallAction(), import_history: new Api.SendMessageHistoryImportAction({progress: 0}),
  choose_sticker: new Api.SendMessageChooseStickerAction(), cancel: new Api.SendMessageCancelAction(),
};

export async function send_chat_action(p: Fields, s: CallScope) {
  const name = text(p.action);
  if (!Object.hasOwn(actions, name)) invalid('Invalid chat action');
  const action = actions[name as keyof typeof actions], chat = await inputPeer(p.chat_id, s);
  return invokeNative(new Api.messages.SetTyping({peer: chat, action}), s);
}

export async function send_reaction(p: Fields, s: CallScope) {
  const chat = await inputPeer(p.chat_id, s), emoji = str(p.emoji);
  requireActive(s);
  await invokeNative(new Api.messages.SendReaction({peer: chat, msgId: id(p.message_id), big: flag(p.big),
    reaction: emoji ? [new Api.ReactionEmoji({emoticon: emoji})] : []}), s);
  return true;
}

export async function send_message(p: Fields, s: CallScope) {
  const body = text(p.text), {formattingEntities} = await formatting(p, body, s);
  return send(p, s, undefined, body, formattingEntities);
}

async function sendOptions(p: Fields, s: CallScope) {
  return {replyTo: replyTo(p.reply_to_message_id), silent: flag(p.disable_notification),
    noforwards: flag(p.protect_content), scheduleDate: p.schedule_date === undefined ? undefined : int(p.schedule_date, 0),
    replyMarkup: await replyMarkup(p.reply_markup, s)};
}

async function send(p: Fields, s: CallScope, media?: Api.TypeInputMedia, message = '', entities?: Api.TypeMessageEntity[]) {
  const options = await sendOptions(p, s), chat = await inputPeer(p.chat_id, s);
  const expectedChat = await s.client.getPeerId(chat);
  const randomId = helpers.generateRandomLong(true);
  const payload = {peer: chat, message, entities, randomId, ...options};
  const request = media ? new Api.messages.SendMedia({...payload, media}) :
    new Api.messages.SendMessage({...payload, noWebpage: flag(p.disable_web_page_preview), clearDraft: true});
  const result = await invokeNative(request, s);
  if (result instanceof Api.UpdateShortSentMessage) {
    if (media && !result.media) {
      const [fetched] = await fetchMessages(chat, [result.id], s);
      if (!fetched) fault('INVALID_RESULT', 'Telegram did not return the sent media');
      return snapshotMessage(fetched, s);
    }
    const peerId = utils.getPeer(helpers.returnBigInt(expectedChat)) as Api.TypePeer;
    const native = new Api.Message({peerId, id: result.id, date: result.date,
      media: result.media, message, entities: result.entities ?? entities, out: result.out, replyMarkup: options.replyMarkup,
      ttlPeriod: result.ttlPeriod,
      noforwards: options.noforwards, replyTo: options.replyTo ?
        new Api.MessageReplyHeader({replyToMsgId: options.replyTo.replyToMsgId}) : undefined});
    requireActive(s);
    native._finishInit(s.client, new Map(), chat);
    return snapshotMessage(native, s);
  }
  const [sent] = orderedSent(result, [randomId.toString()], expectedChat, s);
  return sent ? snapshotMessage(sent, s) : fault('INVALID_RESULT', 'Telegram did not return the sent message');
}

function coordinate(value: unknown, bound: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > bound) return invalid('Invalid geographical coordinate');
  return value;
}

function geoPoint(p: Fields) {
  return new Api.InputGeoPoint({lat: coordinate(p.latitude, 90), long: coordinate(p.longitude, 180)});
}

export async function send_contact(p: Fields, s: CallScope) {
  return send(p, s, new Api.InputMediaContact({phoneNumber: text(p.phone_number), firstName: text(p.first_name),
    lastName: str(p.last_name), vcard: str(p.vcard)}));
}

export async function send_dice(p: Fields, s: CallScope) {
  return send(p, s, new Api.InputMediaDice({emoticon: str(p.emoji, '🎲')}));
}

export async function send_location(p: Fields, s: CallScope) {
  return send(p, s, new Api.InputMediaGeoPoint({geoPoint: geoPoint(p)}));
}

export async function send_venue(p: Fields, s: CallScope) {
  return send(p, s, new Api.InputMediaVenue({geoPoint: geoPoint(p), title: text(p.title), address: text(p.address),
    provider: '', venueId: str(p.foursquare_id), venueType: str(p.foursquare_type)}));
}

function pollText(value: string) {
  return new Api.TextWithEntities({text: value, entities: []});
}

export async function send_poll(p: Fields, s: CallScope) {
  const question = pollText(text(p.question)), options = list(p.options).map(text);
  const type = str(p.type, 'regular');
  if (type !== 'regular' && type !== 'quiz') invalid('Invalid poll type');
  const solution = p.explanation === undefined ? undefined : text(p.explanation);
  const fmt = solution === undefined ? undefined : await formatting({text: solution, entities: p.explanation_entities ?? []}, solution, s);
  const correctAnswers = p.correct_option_id === undefined ? undefined : [integer(p.correct_option_id, 0, options.length - 1)];
  const poll = new Api.Poll({id: helpers.generateRandomLong(true), hash, question,
    answers: options.map(option => new Api.InputPollAnswer({text: pollText(option)})),
    publicVoters: !(flag(p.is_anonymous) ?? true), multipleChoice: flag(p.allows_multiple_answers), quiz: type === 'quiz',
    closed: flag(p.is_closed), closeDate: p.close_date === undefined ? undefined : int(p.close_date, 0),
    closePeriod: p.open_period === undefined ? undefined : int(p.open_period, 0)});
  return send(p, s, new Api.InputMediaPoll({poll, correctAnswers, solution, solutionEntities: fmt?.formattingEntities}));
}

function pollMedia(message: Message): Api.MessageMediaPoll {
  if (!(message instanceof Api.Message) || !(message.media instanceof Api.MessageMediaPoll)) return invalid('The message is not a poll');
  return message.media;
}

async function updatedPoll(result: Api.TypeUpdates, p: Fields, s: CallScope, previous: Api.MessageMediaPoll, closed = false) {
  const updates = result instanceof Api.Updates || result instanceof Api.UpdatesCombined ? result.updates :
    result instanceof Api.UpdateShort ? [result.update] : [];
  const update = updates.find(u => u instanceof Api.UpdateMessagePoll && u.pollId.equals(previous.poll.id));
  if (update instanceof Api.UpdateMessagePoll) {
    const poll = update.poll ?? previous.poll;
    if (!closed || poll.closed) {
      const snapshot = snapshotPoll(poll.answers.length ? poll : previous.poll, update.results);
      snapshot.is_closed = Boolean(poll.closed);
      return snapshot;
    }
  }
  const message = resultMessages(result, s).find(m => m.id === p.message_id && m instanceof Api.Message &&
    m.media instanceof Api.MessageMediaPoll && m.media.poll.id.equals(previous.poll.id));
  const media = pollMedia(message ?? await sourceMessage(p.chat_id, id(p.message_id), s));
  if (closed && !media.poll.closed) fault('INVALID_RESULT', 'Telegram did not confirm poll closure');
  return snapshotPoll(media.poll, media.results);
}

export async function vote_poll(p: Fields, s: CallScope) {
  const messageId = id(p.message_id), media = pollMedia(await sourceMessage(p.chat_id, messageId, s));
  const indices = Array.isArray(p.options) ? p.options : [p.options];
  const options = indices.map(i => {
    const answer = media.poll.answers[integer(i, 0, media.poll.answers.length - 1)];
    return answer instanceof Api.PollAnswer ? answer.option : invalid('Invalid poll option');
  });
  const chat = await inputPeer(p.chat_id, s);
  requireActive(s);
  const result = await invokeNative(new Api.messages.SendVote({peer: chat, msgId: messageId, options}), s);
  return updatedPoll(result, p, s, media);
}

export async function retract_vote(p: Fields, s: CallScope) {
  const messageId = id(p.message_id), media = pollMedia(await sourceMessage(p.chat_id, messageId, s));
  const chat = await inputPeer(p.chat_id, s);
  const result = await invokeNative(new Api.messages.SendVote({peer: chat, msgId: messageId, options: []}), s);
  return updatedPoll(result, p, s, media);
}

export async function stop_poll(p: Fields, s: CallScope) {
  const messageId = id(p.message_id), media = pollMedia(await sourceMessage(p.chat_id, messageId, s));
  const reply = await replyMarkup(p.reply_markup, s, true), chat = await inputPeer(p.chat_id, s);
  const poll = new Api.Poll({id: media.poll.id, hash: media.poll.hash, closed: true, question: pollText(''), answers: []});
  requireActive(s);
  const result = await invokeNative(new Api.messages.EditMessage({peer: chat, id: messageId,
    media: new Api.InputMediaPoll({poll}), replyMarkup: reply}), s);
  return updatedPoll(result, p, s, media, true);
}

async function edit(p: Fields, s: CallScope, body?: string, entities?: Api.TypeMessageEntity[]) {
  const chat = await inputPeer(p.chat_id, s), msgId = id(p.message_id);
  const expectedChat = await s.client.getPeerId(chat);
  const markup = await replyMarkup(p.reply_markup, s, true) ?? (body === undefined ? new Api.ReplyInlineMarkup({rows: []}) : undefined);
  requireActive(s);
  const result = await invokeNative(new Api.messages.EditMessage({peer: chat, id: msgId, message: body, entities,
    noWebpage: flag(p.disable_web_page_preview), replyMarkup: markup}), s);
  return editedMessage(result, expectedChat, msgId, s);
}

export async function edit_message_text(p: Fields, s: CallScope) {
  const body = text(p.text), {formattingEntities} = await formatting(p, body, s);
  return edit(p, s, body, formattingEntities);
}

export async function edit_message_caption(p: Fields, s: CallScope) {
  const body = text(p.caption), {formattingEntities} = await formatting(p, body, s);
  return edit(p, s, body, formattingEntities);
}

export async function edit_message_reply_markup(p: Fields, s: CallScope) {
  return edit(p, s);
}

async function editInline(p: Fields, s: CallScope, body?: string, entities?: Api.TypeMessageEntity[]) {
  const inlineId = inlineMessageId(p.inline_message_id);
  const markup = await replyMarkup(p.reply_markup, s, true) ?? (body === undefined ? new Api.ReplyInlineMarkup({rows: []}) : undefined);
  requireActive(s);
  return invokeNative(new Api.messages.EditInlineBotMessage({id: inlineId, message: body, entities,
    noWebpage: flag(p.disable_web_page_preview), replyMarkup: markup}), s, inlineId.dcId);
}

export async function edit_inline_caption(p: Fields, s: CallScope) {
  const body = text(p.caption), {formattingEntities} = await formatting(p, body, s);
  return editInline(p, s, body, formattingEntities);
}

export async function edit_inline_text(p: Fields, s: CallScope) {
  const body = text(p.text), {formattingEntities} = await formatting(p, body, s);
  return editInline(p, s, body, formattingEntities);
}

export async function edit_inline_reply_markup(p: Fields, s: CallScope) {
  return editInline(p, s);
}

function requireCopyable(message: Api.Message) {
  const chat = message.chat;
  if (message.noforwards || (chat instanceof Api.Channel || chat instanceof Api.Chat) && chat.noforwards) {
    fault('CHAT_FORWARDS_RESTRICTED', 'The source message is protected');
  }
}

export async function copy_message(p: Fields, s: CallScope) {
  const sourceChat = await inputPeer(p.from_chat_id, s);
  const [source] = await fetchMessages(sourceChat, [id(p.message_id)], s);
  if (!(source instanceof Api.Message) || source.media instanceof Api.MessageMediaGame) return null;
  requireCopyable(source);
  const media = source.media;
  const body = source.message ?? '';
  if (!media || media instanceof Api.MessageMediaEmpty || media instanceof Api.MessageMediaWebPage) {
    return send({...p, disable_web_page_preview: !(media instanceof Api.MessageMediaWebPage)}, s, undefined, body, source.entities);
  }
  if (media instanceof Api.MessageMediaPoll) {
    return send_poll({...p, question: media.poll.question.text, options: media.poll.answers.map(a => a.text.text)}, s);
  }
  if (media instanceof Api.MessageMediaContact) {
    return send(p, s, new Api.InputMediaContact({phoneNumber: media.phoneNumber, firstName: media.firstName,
      lastName: media.lastName, vcard: media.vcard}));
  }
  if (media instanceof Api.MessageMediaVenue) {
    return send(p, s, new Api.InputMediaVenue({geoPoint: utils.getInputGeo(media.geo), title: media.title,
      address: media.address, provider: media.provider, venueId: media.venueId, venueType: media.venueType}));
  }
  if (media instanceof Api.MessageMediaGeo || media instanceof Api.MessageMediaDice) {
    return send(p, s, utils.getInputMedia(media));
  }
  if (!(media instanceof Api.MessageMediaPhoto || media instanceof Api.MessageMediaDocument)) return invalid('This media cannot be copied');
  const input = utils.getInputMedia(media, {spoiler: media.spoiler});
  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document && media.document.attributes.some(
    a => a instanceof Api.DocumentAttributeSticker || a instanceof Api.DocumentAttributeCustomEmoji ||
      a instanceof Api.DocumentAttributeVideo && a.roundMessage)) return send(p, s, input);
  if (p.caption === undefined) return send(p, s, input, body, source.entities);
  const caption = text(p.caption), {formattingEntities} = await formatting(p, caption, s);
  return send(p, s, input, caption, formattingEntities);
}

export async function copy_media_group(p: Fields, s: CallScope) {
  const source = await album(p.from_chat_id, id(p.message_id), s);
  const captions = p.captions === undefined || typeof p.captions === 'string' ? p.captions : list(p.captions).map(text);
  const entries = p.captions_entities === undefined ? [] : list(p.captions_entities);
  const randomIds = source.map(() => helpers.generateRandomLong(true));
  const multiMedia = await Promise.all(source.map(async (message, index) => {
    requireCopyable(message);
    const media = message.media;
    if (!(media instanceof Api.MessageMediaPhoto || media instanceof Api.MessageMediaDocument)) return invalid('This media cannot be copied');
    const override = typeof captions === 'string' ? index === 0 ? captions : '' : captions?.[index] || undefined;
    const body = override ?? message.message ?? '';
    const entities = override !== undefined ?
      (await formatting({caption: body, caption_entities: entries[index] ?? []}, body, s)).formattingEntities : message.entities;
    return new Api.InputSingleMedia({media: utils.getInputMedia(media, {spoiler: media.spoiler}),
      randomId: randomIds[index], message: body, entities});
  }));
  const chat = await inputPeer(p.chat_id, s), options = await sendOptions(p, s);
  const expectedChat = await s.client.getPeerId(chat);
  const result = await invokeNative(new Api.messages.SendMultiMedia({peer: chat, multiMedia, ...options}), s);
  const snapshots = orderedSent(result, randomIds.map(String), expectedChat, s).map(message => snapshotMessage(message, s));
  if (snapshots.length !== source.length) fault('TELEGRAM_ERROR', 'Telegram did not return every copied album message');
  return snapshots;
}

function botResult(value: unknown, kind: 'messages.BotCallbackAnswer' | 'messages.BotResults' | 'Updates', s: CallScope) {
  return {_raw_kind: kind, value: rawResult(value, kind, s)};
}

export async function request_callback_answer(p: Fields, s: CallScope) {
  const data = bytes(p.callback_data), timeout = int(p.timeout, 10, 1) * 1000;
  if (timeout > 0x7fffffff) invalid('Callback timeout exceeds the RPC limit');
  const chat = await inputPeer(p.chat_id, s);
  requireActive(s);
  try {
    const result = await invokeNative(new Api.messages.GetBotCallbackAnswer({peer: chat, msgId: id(p.message_id), data}), s, undefined, timeout);
    return botResult(result, 'messages.BotCallbackAnswer', s);
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') fault('-503', 'Timeout');
    throw error;
  }
}

export async function get_inline_bot_results(p: Fields, s: CallScope) {
  const bot = utils.getInputUser(await inputPeer(p.bot, s));
  const geo = p.latitude !== undefined && p.longitude !== undefined ? geoPoint(p) : undefined;
  try {
    const result = await invokeNative(new Api.messages.GetInlineBotResults({bot, peer: new Api.InputPeerSelf(),
      query: str(p.query), offset: str(p.offset), geoPoint: geo}), s);
    return botResult(result, 'messages.BotResults', s);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === -503 &&
        'errorMessage' in error && typeof error.errorMessage === 'string' && error.errorMessage.toUpperCase() === 'TIMEOUT') {
      fault('-503', 'Timeout');
    }
    throw error;
  }
}

export async function send_inline_bot_result(p: Fields, s: CallScope) {
  const chat = await inputPeer(p.chat_id, s);
  const result = await invokeNative(new Api.messages.SendInlineBotResult({peer: chat, queryId: long(p.query_id),
    id: text(p.result_id), randomId: helpers.generateRandomLong(true), replyTo: replyTo(p.reply_to_message_id),
    silent: flag(p.disable_notification)}), s);
  return botResult(result, 'Updates', s);
}
