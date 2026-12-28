import { constants } from 'node:fs';
import { access, mkdir, realpath, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { Api, helpers, utils, type TelegramClient } from 'teleproto';
import { OPERATIONS, ENTITIES, RAW_INPUTS, RAW_OUTPUTS, RAW_REFS, RAW_REQUESTS, type RawRule } from './generated';

export type CallScope = {
  client: TelegramClient;
  refs: Map<string, unknown>;
  register(value: unknown): string;
  tmpDir: string;
  active(): boolean;
};

type Fields = Record<string, unknown>;
type NativeMessage = Api.Message | Api.MessageService;
type Entity = Api.User | Api.Chat | Api.ChatForbidden | Api.Channel | Api.ChannelForbidden;
type EntityLike = Parameters<TelegramClient['getInputEntity']>[0];
const MAX_FRAME = 1 << 20;
const MAX_INT = 0x7fffffff;
const decimal = /^(?:0|-?[1-9]\d*)$/;
const channelId = /^-100([1-9]\d*)$/;
const isEntity = (obj: unknown): obj is Entity => obj instanceof Api.User || obj instanceof Api.Chat ||
  obj instanceof Api.ChatForbidden || obj instanceof Api.Channel || obj instanceof Api.ChannelForbidden;
const isMessage = (obj: unknown): obj is NativeMessage => obj instanceof Api.Message || obj instanceof Api.MessageService;
const own = (obj: object, key: PropertyKey) => Object.hasOwn(obj, key);

class CallError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function fault(code: string, message: string): never {
  throw new CallError(code, message);
}
const invalid = (message: string): never => fault('INVALID_ARGUMENT', message);

function requireActive(scope: CallScope, hasRef = false): void {
  if (!scope.active()) fault(hasRef ? 'INVALID_REF' : 'EVENT_CLOSED', 'The TeleBox event has ended');
}

function register(value: unknown, scope: CallScope): string {
  requireActive(scope);
  return scope.register(value);
}

function plain(value: unknown): Fields {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return invalid('Expected an object');
  return value as Fields;
}

function keys(value: Fields, required: string[], optional: string[] = []): void {
  if (required.some(key => !own(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key)))
    invalid('Missing or unexpected fields');
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : invalid('Expected text');
}

function integer(value: unknown, min = -0x80000000, max = MAX_INT): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
    ? value : invalid('Integer out of range');
}

function wide(value: unknown, bits = 64): bigint {
  if (typeof value !== 'string' || value.length > 80 || !decimal.test(value) || value.trim() !== value)
    return invalid('Expected a decimal integer string');
  const result = BigInt(value), bound = 1n << BigInt(bits - 1);
  return result >= -bound && result < bound ? result : invalid('Integer out of range');
}

function chatNumber(value: unknown): EntityLike {
  const id = text(value);
  const marked = channelId.exec(id);
  wide(marked?.[0] === id ? marked[1] : id);
  return helpers.returnBigInt(id);
}

function ref(value: unknown, scope: CallScope): unknown {
  const obj = plain(value);
  keys(obj, ['ref']);
  const id = text(obj.ref);
  requireActive(scope, true);
  if (!scope.refs.has(id)) fault('INVALID_REF', 'Unknown reference in this event');
  return scope.refs.get(id);
}

function peer(value: unknown, scope: CallScope): EntityLike {
  if (typeof value === 'string') return chatNumber(value);
  const entity = ref(value, scope);
  return isEntity(entity) ? entity : fault('INVALID_REF', 'Reference is not a conversation entity');
}

function snapshotEntity(value: unknown, scope: CallScope): Fields | null {
  if (!isEntity(value)) return null;
  const type = value instanceof Api.User ? 'user'
    : value instanceof Api.Channel || value instanceof Api.ChannelForbidden ? 'channel' : 'chat';
  return {
    ref: register(value, scope), type, id: value.id.toString(), display_name: utils.getDisplayName(value) || null,
    username: 'username' in value ? value.username ?? null : null,
    ...(value instanceof Api.User ? { first_name: value.firstName ?? null, last_name: value.lastName ?? null }
      : { title: value.title ?? null }),
  };
}

function snapshotMedia(message: NativeMessage): Fields | null {
  if (message.photo instanceof Api.Photo) return {type: 'photo', id: message.photo.id.toString()};
  if (message.document instanceof Api.Document) {
    const doc = message.document;
    const attribute = doc.attributes.find(item => item instanceof Api.DocumentAttributeFilename);
    return {type: 'document', id: doc.id.toString(), file_name: attribute?.fileName ?? null,
      size: doc.size.toString(), mime_type: doc.mimeType};
  }
  const media = message.media;
  return media && !(media instanceof Api.MessageMediaEmpty) ? {type: media.className.replace(/^MessageMedia/, '').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()} : null;
}

function marked(peer: Api.TypePeer | undefined): string | null {
  return peer ? utils.getPeerId(peer) : null;
}

function snapshotReply(reply: unknown): Fields | null {
  if (reply instanceof Api.MessageReplyHeader) return {chat_id: marked(reply.replyToPeerId),
    message_id: reply.replyToMsgId ?? null, top_message_id: reply.replyToTopId ?? null};
  if (reply instanceof Api.MessageReplyStoryHeader) return {chat_id: marked(reply.peer), story_id: reply.storyId};
  return null;
}

function snapshotForward(input: NativeMessage['fwdFrom']): Fields | null {
  if (!(input instanceof Api.MessageFwdHeader)) return null;
  const source = marked(input.fromId);
  return {chat_id: input.fromId instanceof Api.PeerUser ? null : source, sender_id: source,
    sender_name: input.fromName ?? null, date: input.date, message_id: input.channelPost ?? null,
    post_author: input.postAuthor ?? null, saved_from_chat_id: marked(input.savedFromPeer),
    saved_from_message_id: input.savedFromMsgId ?? null, saved_from_sender_id: marked(input.savedFromId),
    saved_from_name: input.savedFromName ?? null, saved_date: input.savedDate ?? null};
}

const entityField = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const entityRules = Object.fromEntries(Object.values(ENTITIES).map(rule => [rule.name, rule]));
const rawReferenceTypes = new Set(Object.values(RAW_REFS).flat());
const wireTag = (name: string) => name.replace(/(^|\.)([A-Z])/, (_, namespace, initial) => namespace + initial.toLowerCase());

function bounds(body: string, offset: number, length: number): boolean {
  const end = offset + length;
  const insidePair = (at: number) => body.charCodeAt(at - 1) >= 0xd800 && body.charCodeAt(at - 1) <= 0xdbff &&
    body.charCodeAt(at) >= 0xdc00 && body.charCodeAt(at) <= 0xdfff;
  return offset >= 0 && length > 0 && end <= body.length && !insidePair(offset) && !insidePair(end);
}

export function snapshotMessage(message: NativeMessage, scope: CallScope): Fields {
  requireActive(scope);
  const peer = message.peerId;
  const type = peer instanceof Api.PeerUser ? 'user' : peer instanceof Api.PeerChat ? 'chat' : 'channel';
  const body = message.rawText ?? '';
  const entities = [];
  for (const entity of message.entities ?? []) {
    const rule = own(entityRules, entity.className) ? entityRules[entity.className] : undefined;
    if (!rule || !bounds(body, entity.offset, entity.length)) continue;
    const item: Fields = {type: rule.type};
    for (const [key, kind] of rule.fields) {
      const value = (entity as unknown as Fields)[key];
      if (value != null) item[entityField(key)] = kind === 'long' ? String(value) : value;
    }
    entities.push(item);
  }
  return {
    ref: register(message, scope), id: message.id, chat_id: message.chatId?.toString() ?? utils.getPeerId(peer),
    peer: {type, id: utils.getPeerId(peer, false)}, sender_id: message.senderId?.toString() ?? null,
    sender: snapshotEntity(message.sender, scope), text: body, entities, date: message.date,
    edit_date: message.editDate ?? null, is_private: Boolean(message.isPrivate), is_group: Boolean(message.isGroup),
    is_channel: Boolean(message.isChannel), out: Boolean(message.out), reply_to: snapshotReply(message.replyTo),
    fwd_from: snapshotForward(message.fwdFrom), media: snapshotMedia(message),
    grouped_id: message.groupedId?.toString() ?? null, via_bot_id: message.viaBotId?.toString() ?? null,
  };
}

function messageResult(message: unknown, scope: CallScope, optional = false): Fields | null {
  if (isMessage(message)) return snapshotMessage(message, scope);
  if (optional) return null;
  return fault('INVALID_RESULT', 'Telegram did not return a message');
}

function native(name: string, fields: Fields): unknown {
  // Only generator-approved names reach this resolver.
  let api: unknown = Api;
  for (const key of name.split('.')) api = (api as Fields)[key];
  return new (api as new (fields: Fields) => unknown)(fields);
}

async function formatting(params: Fields, body: string, scope: CallScope) {
  if (own(params, 'parse_mode') && own(params, 'entities')) invalid('parse_mode and entities are mutually exclusive');
  if (own(params, 'parse_mode') && params.parse_mode !== 'html') invalid('Unsupported parse mode');
  const parseMode = params.parse_mode === 'html' ? 'html' : false;
  if (!own(params, 'entities')) return {parseMode};
  if (!Array.isArray(params.entities)) return invalid('Expected an entity list');
  const prepared = params.entities.map((value: unknown) => {
    const entity = plain(value);
    const rule = ENTITIES[text(entity.type)];
    if (!rule || !own(ENTITIES, text(entity.type))) return invalid('Unsupported message entity');
    keys(entity, ['type', ...rule.fields.filter(field => !field[3]).map(([key]) => entityField(key))],
      rule.fields.filter(field => field[3]).map(([key]) => entityField(key)));
    const offset = integer(entity.offset, 0), length = integer(entity.length, 1);
    if (!bounds(body, offset, length)) invalid('Invalid UTF-16 entity range');
    const attrs: Fields = {};
    for (const [key, kind] of rule.fields) {
      if (own(entity, entityField(key))) attrs[key] = scalar(entity[entityField(key)], kind);
    }
    return {rule, attrs};
  });
  const formattingEntities = await Promise.all(prepared.map(async ({rule, attrs}) => {
    if (rule.name === 'MessageEntityMentionName') {
      requireActive(scope);
      const userId = utils.getInputUser(await scope.client.getInputEntity(attrs.userId as EntityLike));
      return new Api.InputMessageEntityMentionName({offset: attrs.offset as number, length: attrs.length as number, userId});
    }
    return native(rule.name, attrs) as Api.TypeMessageEntity;
  }));
  return {parseMode, formattingEntities};
}

function scalar(value: unknown, kind: string): unknown {
  switch (kind) {
    case 'int': return integer(value);
    case 'long': case 'int128': case 'int256':
      return helpers.returnBigInt(wide(value, kind === 'long' ? 64 : Number(kind.slice(3))));
    case 'string': return text(value);
    case 'double': return typeof value === 'number' && Number.isFinite(value) ? value : invalid('Expected a finite number');
    case 'Bool': case 'true':
      return typeof value === 'boolean' && (kind === 'Bool' || value) ? value : invalid('Expected a boolean');
    case 'bytes': {
      const encoded = text(value), decoded = Buffer.from(encoded, 'base64');
      return decoded.toString('base64') === encoded ? decoded : invalid('Invalid byte value');
    }
    default: return invalid('Unsupported scalar');
  }
}

const scalars = new Set(['int', 'long', 'int128', 'int256', 'string', 'double', 'Bool', 'true', 'bytes']);
type Prepared = () => unknown | Promise<unknown>;

function rawInput(value: unknown, kind: string, vector: boolean, scope: CallScope, depth: number): Prepared {
  if (depth > 64) invalid('Raw nesting is too deep');
  if (vector) {
    if (!Array.isArray(value)) return invalid('Expected a vector');
    const items = value.map(item => rawInput(item, kind, false, scope, depth + 1));
    return () => Promise.all(items.map(item => item()));
  }
  if (scalars.has(kind)) {
    const result = scalar(value, kind);
    return () => result;
  }
  if (kind === 'InputPeer' || kind === 'InputChannel' || kind === 'InputUser') {
    if (typeof value === 'string' || value && typeof value === 'object' && own(value, 'ref')) {
      const target = peer(value, scope);
      if (isEntity(target) && (kind === 'InputUser' && !(target instanceof Api.User) ||
          kind === 'InputChannel' && !(target instanceof Api.Channel || target instanceof Api.ChannelForbidden)))
        fault('INVALID_REF', 'Reference has the wrong entity type');
      return async () => {
        requireActive(scope);
        const result = await scope.client.getInputEntity(target);
        if (kind === 'InputPeer') return result;
        if (kind === 'InputUser') {
          if (result instanceof Api.InputPeerUser || result instanceof Api.InputPeerUserFromMessage ||
              result instanceof Api.InputPeerSelf || result instanceof Api.InputPeerEmpty) return utils.getInputUser(result);
        } else if (result instanceof Api.InputPeerChannel || result instanceof Api.InputPeerChannelFromMessage) {
          return utils.getInputChannel(result);
        }
        return invalid(`Resolved peer is not a valid ${kind}`);
      };
    }
  } else if (own(RAW_REFS, kind) && value && typeof value === 'object' && own(value, 'ref')) {
    const target = ref(value, scope) as {className?: string} | null;
    if (!target?.className || !RAW_REFS[kind].includes(target.className)) fault('INVALID_REF', 'Reference has the wrong Raw type');
    if (kind === 'InputPhoto' && target instanceof Api.Photo) return () => utils.getInputPhoto(target);
    if (kind === 'InputDocument' && target instanceof Api.Document) return () => utils.getInputDocument(target);
    if (kind === 'InputStickerSet' && target instanceof Api.StickerSet)
      return () => new Api.InputStickerSetID({id: target.id, accessHash: target.accessHash});
    fault('INVALID_REF', 'Reference has the wrong Raw type');
  }
  const item = plain(value), tag = text(item._);
  if (!own(RAW_INPUTS, tag) || RAW_INPUTS[tag].result !== kind) return invalid(`Expected ${kind}`);
  const prepare = rawFields(item, RAW_INPUTS[tag], scope, depth);
  return async () => native(RAW_INPUTS[tag].name, await prepare());
}

function rawFields(value: Fields, rule: RawRule, scope: CallScope, depth: number): () => Promise<Fields> {
  keys(value, ['_', ...rule.fields.filter(field => !field[3]).map(([key]) => key)],
    rule.fields.filter(field => field[3]).map(([key]) => key));
  for (const group of rule.groups ?? []) {
    if (group.some(key => own(value, key)) && !group.every(key => own(value, key))) invalid('Grouped Raw fields must be supplied together');
  }
  const fields = rule.fields.filter(([key]) => own(value, key)).map(([key, kind, vector]) =>
    [key, rawInput(value[key], kind, vector, scope, depth + 1)] as const);
  return async () => Object.fromEntries(await Promise.all(fields.map(async ([key, build]) => [key, await build()])));
}

function collectEntities(value: unknown, entities: Map<string, Entity>, seen: Set<object>): void {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (isEntity(value)) {
    entities.set(utils.getPeerId(value), value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectEntities(item, entities, seen);
    return;
  }
  const object = value as Fields;
  const tag = typeof object.className === 'string' ? wireTag(object.className) : '';
  const rule = own(RAW_OUTPUTS, tag) ? RAW_OUTPUTS[tag] : null;
  if (rule) for (const [key] of rule.fields) collectEntities(object[key], entities, seen);
}

function rawOutput(value: unknown, kind: string, vector: boolean, scope: CallScope, entities: Map<string, Entity>, depth = 0): unknown {
  if (depth > 64) fault('INVALID_RESULT', 'Raw result nesting is too deep');
  if (vector) {
    if (!Array.isArray(value)) fault('INVALID_RESULT', 'Expected a Telegram result vector');
    return value.map(item => rawOutput(item, kind, false, scope, entities, depth + 1));
  }
  if (kind === 'Message') {
    if (!isMessage(value)) return null;
    value._finishInit(scope.client, entities);
    return snapshotMessage(value, scope);
  }
  if (kind === 'Chat' || kind === 'User') return snapshotEntity(value, scope);
  if (kind === 'long' || kind === 'int128' || kind === 'int256') {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) fault('INVALID_RESULT', 'Unsafe Telegram integer');
    const encoded = String(value);
    wide(encoded, kind === 'long' ? 64 : Number(kind.slice(3)));
    return encoded;
  }
  if (kind === 'bytes') return Buffer.isBuffer(value) ? value.toString('base64') : fault('INVALID_RESULT', 'Expected Telegram bytes');
  if (scalars.has(kind)) return scalar(value, kind);
  const item = value as Fields | null, name = item?.className;
  const tag = typeof name === 'string' ? wireTag(name) : '';
  if (!own(RAW_OUTPUTS, tag) || RAW_OUTPUTS[tag].result !== kind)
    return fault('INVALID_RESULT', 'Unexpected Telegram constructor');
  const result: Fields = {_ : tag};
  for (const [key, type, list, optional] of RAW_OUTPUTS[tag].fields) {
    const field = item![key];
    // Teleproto decodes an unset TL flags.N?true field as false.
    if (optional && (field == null || (type === 'true' && field === false))) continue;
    result[key] = rawOutput(field, type, list, scope, entities, depth + 1);
  }
  if (typeof name === 'string' && rawReferenceTypes.has(name)) result.ref = register(value, scope);
  return result;
}

async function invoke(value: unknown, scope: CallScope) {
  const request = plain(value), tag = text(request._);
  if (!own(RAW_REQUESTS, tag)) return invalid('Unsupported Raw request');
  const rule = RAW_REQUESTS[tag], params = await rawFields(request, rule, scope, 0)();
  requireActive(scope);
  // The generated rules have already checked the request instead of a TS generic.
  const api = scope.client.api as {call(request: Fields): Promise<unknown>};
  const result = await api.call({_: tag, ...params});
  requireActive(scope);
  const entities = new Map<string, Entity>();
  collectEntities(result, entities, new Set());
  return rawOutput(result, rule.result, rule.vector, scope, entities);
}

async function upload(path: unknown): Promise<string> {
  const requested = text(path);
  if (!isAbsolute(requested) || requested.includes('://') || requested.includes('\0')) return invalid('Expected an absolute local file path');
  try {
    const canonical = await realpath(requested);
    if (!(await stat(canonical)).isFile()) return invalid('Upload path must be a readable regular file');
    await access(canonical, constants.R_OK);
    return canonical;
  } catch {
    return invalid('Upload path must be a readable regular file');
  }
}

async function history(scope: CallScope, params: Fields, callId: string): Promise<Fields[]> {
  const limit = Math.min(integer(params.limit, 1, Number.MAX_SAFE_INTEGER), 100);
  let offsetId = integer(params.offset_id, 0);
  const result: Fields[] = [];
  let bytes = Buffer.byteLength(JSON.stringify({type: 'result', id: callId, ok: true, value: []}));
  for await (const message of scope.client.iterMessages(peer(params.chat_id, scope), {limit, offsetId})) {
    requireActive(scope);
    if (!isMessage(message) || offsetId && message.id >= offsetId) fault('INVALID_RESULT', 'History is not ordered newest first');
    const refs: string[] = [];
    const snapshot = snapshotMessage(message, {...scope, register(value) {
      const id = scope.register(value);
      refs.push(id);
      return id;
    }});
    const size = Buffer.byteLength(JSON.stringify(snapshot)) + Number(result.length > 0);
    if (bytes + size > MAX_FRAME) {
      for (const id of refs) scope.refs.delete(id);
      if (!result.length) fault('RESULT_TOO_LARGE', 'A history message exceeds the frame limit');
      break;
    }
    result.push(snapshot);
    bytes += size;
    offsetId = message.id;
  }
  return result;
}

const formatKeys = ['parse_mode', 'entities'];
const messageHandlers = {
  async edit(message, params, scope) {
    keys(params, ['text'], formatKeys);
    const body = text(params.text), options = await formatting(params, body, scope);
    requireActive(scope, true);
    try {
      const result = await message.edit({text: body, ...options});
      if (!result) fault('MESSAGE_EDIT_FORBIDDEN', 'Telegram could not edit this message');
    } catch (error) {
      if (telegramCode(error) !== 'MESSAGE_NOT_MODIFIED') throw error;
    }
    return null;
  },
  async reply(message, params, scope) {
    keys(params, ['text'], formatKeys);
    const body = text(params.text), options = await formatting(params, body, scope);
    requireActive(scope, true);
    return messageResult(await message.reply({message: body, ...options}), scope);
  },
  async delete(message, params) {
    keys(params, []);
    await message.delete();
    return null;
  },
  async get_reply_message(message, params, scope) {
    keys(params, []);
    if (!message.replyToMsgId) return null;
    return messageResult(await message.getReplyMessage(), scope, true);
  },
  async get_sender(message, params, scope) {
    keys(params, []);
    return snapshotEntity(await message.getSender(), scope);
  },
  async get_chat(message, params, scope) {
    keys(params, []);
    return snapshotEntity(await message.getChat(), scope);
  },
  async react(message, params) {
    keys(params, ['emoji']);
    const emoji = text(params.emoji);
    if (!emoji) invalid('Expected a nonempty emoji');
    await message.react(new Api.ReactionEmoji({emoticon: emoji}));
    return null;
  },
  async download(message, params, scope) {
    keys(params, []);
    if (!isAbsolute(scope.tmpDir)) fault('INVALID_RESULT', 'Expected an absolute event directory');
    await mkdir(scope.tmpDir, {recursive: true, mode: 0o700});
    requireActive(scope, true);
    const result = await message.downloadMedia({outputFile: join(scope.tmpDir, randomUUID())});
    if (result === undefined) return null;
    if (typeof result !== 'string' || !isAbsolute(result) || dirname(result) !== scope.tmpDir)
      fault('INVALID_RESULT', 'Telegram did not return an event-local download path');
    return result;
  },
} satisfies Record<keyof typeof OPERATIONS.message, (message: NativeMessage, params: Fields, scope: CallScope) => Promise<unknown>>;

async function sendMedia(params: Fields, scope: CallScope, forceDocument: boolean) {
  keys(params, ['chat_id', 'path', 'caption'], formatKeys);
  const target = peer(params.chat_id, scope), caption = text(params.caption);
  const file = await upload(params.path);
  requireActive(scope);
  if (!forceDocument && !utils.isImage(file)) invalid('Photo path must have a supported image extension');
  const options = await formatting(params, caption, scope);
  requireActive(scope);
  return messageResult(await scope.client.sendFile(target, {file, caption, forceDocument, ...options}), scope);
}

const clientHandlers = {
  async get_users(params, scope) {
    keys(params, ['user_id']);
    const id = wide(params.user_id);
    if (id <= 0n) invalid('Expected a positive user ID');
    const user = await scope.client.getEntity(helpers.returnBigInt(id));
    if (!(user instanceof Api.User)) fault('USER_NOT_FOUND', 'Telegram did not return a user');
    return snapshotEntity(user, scope);
  },
  async get_messages(params, scope) {
    keys(params, ['chat_id', 'message_id']);
    const id = integer(params.message_id, 1);
    const target = await scope.client.getInputEntity(peer(params.chat_id, scope));
    requireActive(scope);
    const chat = await scope.client.getPeerId(target);
    requireActive(scope);
    const messages = await scope.client.getMessages(target, {ids: id});
    const match = messages.find(message => isMessage(message) && message.id === id &&
      (message.chatId?.toString() ?? utils.getPeerId(message.peerId)) === chat);
    return messageResult(match, scope, true);
  },
  async send_message(params, scope) {
    keys(params, ['chat_id', 'text'], formatKeys);
    const target = peer(params.chat_id, scope), body = text(params.text), options = await formatting(params, body, scope);
    requireActive(scope);
    return messageResult(await scope.client.sendMessage(target, {message: body, ...options}), scope);
  },
  send_photo: (params, scope) => sendMedia(params, scope, false),
  send_file: (params, scope) => sendMedia(params, scope, true),
  get_chat_history: (params, scope, id) => {
    keys(params, ['chat_id', 'limit', 'offset_id']);
    return history(scope, params, id);
  },
  invoke: (params, scope) => {
    keys(params, ['request']);
    return invoke(params.request, scope);
  },
} satisfies Record<keyof typeof OPERATIONS.client, (params: Fields, scope: CallScope, id: string) => Promise<unknown>>;

function telegramCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const {errorMessage, code} = error as Fields;
  if (typeof errorMessage === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(errorMessage)) return errorMessage;
  if (typeof code === 'number' && Number.isSafeInteger(code) && code >= 100 && code < 1000) return String(code);
}

function hasReference(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 64) return false;
  return own(value, 'ref') || Object.values(value).some(item => hasReference(item, depth + 1));
}

export async function handleCall(method: string, target: string, params: Fields, scope: CallScope, callId = ''): Promise<unknown> {
  if (!scope.active()) requireActive(scope, target !== 'client' || hasReference(params));
  try {
    if (target === 'client') {
      if (!own(OPERATIONS.client, method)) fault('UNKNOWN_METHOD', 'Unsupported client method');
      return await clientHandlers[method as keyof typeof clientHandlers](plain(params), scope, callId);
    }
    const instance = scope.refs.get(target);
    if (!isMessage(instance)) fault('INVALID_REF', 'Reference is not a message in this event');
    if (!own(OPERATIONS.message, method)) fault('UNKNOWN_METHOD', 'Unsupported message method');
    return await messageHandlers[method as keyof typeof messageHandlers](instance, plain(params), scope);
  } catch (error) {
    if (error instanceof CallError) throw error;
    const code = telegramCode(error);
    if (code) fault(code, code.replaceAll('_', ' '));
    fault('TELEGRAM_ERROR', 'Telegram operation failed');
  }
}
