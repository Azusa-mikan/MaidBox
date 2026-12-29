import { AsyncLocalStorage } from 'node:async_hooks';
import { Api, helpers, utils, type TelegramClient } from 'teleproto';
import { ENTITIES, RAW_INPUTS, RAW_OUTPUTS, RAW_REDACTED, RAW_REFS, RAW_REQUESTS, type RawRule } from './generated';
import { isAccountServiceMessage, isVerificationAccount, isEntity, isMessage, markScheduledMessages,
  snapshotEntity, snapshotMessage, type Entity } from './snapshots';

export type Fields = Record<string, unknown>;
export type CallScope = {
  client: TelegramClient;
  refs: Map<string, unknown>;
  register(value: unknown): string;
  tmpDir: string;
  active(): boolean;
  signal?(id: string): AbortSignal;
  progress?(id: string, current: number, total: number | null): void;
};
export type Handler = (p: Fields, s: CallScope, id: string) => Promise<unknown>;
type EntityLike = Parameters<TelegramClient['getInputEntity']>[0];
export const own = Object.hasOwn;

export class CallError extends Error {
  constructor(readonly code: string, message: string, readonly value?: string | number) { super(message); }
}
export function fault(code: string, message: string, value?: string | number): never {
  throw new CallError(code, message, value);
}
export const invalid = (message: string): never => fault('INVALID_ARGUMENT', message);

export const callContext = new AsyncLocalStorage<{id: string; method: string; signal?: AbortSignal}>();
export function requireActive(scope: CallScope, hasRef = false): void {
  if (!scope.active()) fault(hasRef ? 'INVALID_REF' : 'EVENT_CLOSED', 'The TeleBox event has ended');
  if (callContext.getStore()?.signal?.aborted) fault('CALL_CANCELLED', 'The Telegram operation was cancelled');
}

const registrations = new AsyncLocalStorage<{refs: CallScope['refs']; ids: string[]; failed: boolean}>();
export async function withRefs<T>(scope: CallScope, work: () => Promise<T>): Promise<T> {
  const parent = registrations.getStore(), ids: string[] = [];
  const refs = scope.refs, transaction = {refs, ids, failed: false};
  try {
    const result = await registrations.run(transaction, work);
    if (parent?.refs === refs) {
      if (parent.failed) fault('INVALID_RESULT', 'The associated RPC result failed');
      for (const id of ids) parent.ids.push(id);
    }
    return result;
  } catch (error) {
    transaction.failed = true;
    for (const id of ids) refs.delete(id);
    throw error;
  }
}
export function register(value: unknown, scope: CallScope): string {
  requireActive(scope);
  const tracker = registrations.getStore();
  if (tracker?.refs === scope.refs && tracker.failed) fault('INVALID_RESULT', 'The associated RPC result failed');
  const size = scope.refs.size, id = scope.register(value);
  if (tracker?.refs === scope.refs && size < scope.refs.size) tracker.ids.push(id);
  return id;
}

export function plain(value: unknown): Fields {
  if (!isPlain(value)) return invalid('Expected an object');
  return value;
}
export function isPlain(value: unknown): value is Fields {
  if (value === null || typeof value !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
export function keys(value: Fields, required: readonly string[], optional: readonly string[] = []): void {
  if (required.some(key => !own(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key)))
    invalid('Missing or unexpected fields');
}
export function text(value: unknown): string {
  return typeof value === 'string' ? value : invalid('Expected text');
}
export function bool(value: unknown): boolean {
  return typeof value === 'boolean' ? value : invalid('Expected a boolean');
}
export function integer(value: unknown, min = -0x80000000, max = 0x7fffffff): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
    ? value : invalid('Integer out of range');
}
function wide(value: unknown, bits = 64): bigint {
  if (typeof value !== 'string' || value.length > 80 || !/^(?:0|-?[1-9]\d*)$/.test(value) || value.trim() !== value)
    return invalid('Expected a decimal integer string');
  const result = BigInt(value), bound = 1n << BigInt(bits - 1);
  return result >= -bound && result < bound ? result : invalid('Integer out of range');
}
export function ref(value: unknown, scope: CallScope): unknown {
  const obj = plain(value);
  keys(obj, ['ref']);
  const id = text(obj.ref);
  requireActive(scope, true);
  if (!scope.refs.has(id)) fault('INVALID_REF', 'Unknown reference in this event');
  return scope.refs.get(id);
}
export function isInputPeer(value: unknown): value is Api.TypeInputPeer {
  return value instanceof Api.InputPeerUser || value instanceof Api.InputPeerChat || value instanceof Api.InputPeerChannel ||
    value instanceof Api.InputPeerUserFromMessage || value instanceof Api.InputPeerChannelFromMessage ||
    value instanceof Api.InputPeerSelf || value instanceof Api.InputPeerEmpty;
}
export function peer(value: unknown, scope: CallScope): EntityLike {
  requireActive(scope, typeof value === 'object' && value !== null);
  if (typeof value === 'string') {
    if (/^-?\d+$/.test(value) && value.trim() === value) {
      const marked = /^-100([1-9]\d*)$/.exec(value);
      if (wide(marked?.[0] === value ? marked[1] : value) === 0n) invalid('Peer ID must not be zero');
      return helpers.returnBigInt(value);
    }
    if (!/^@?[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value) || value.trim() !== value) invalid('Expected a username or peer ID');
    return value;
  }
  const entity = ref(value, scope);
  return isEntity(entity) || isInputPeer(entity) ? entity : fault('INVALID_REF', 'Reference is not a conversation entity');
}

export const snake = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const wireTag = (name: string) => name.replace(/(^|\.)([A-Z])/, (_, namespace, initial) => namespace + initial.toLowerCase());
function bounds(body: string, offset: number, length: number): boolean {
  const end = offset + length;
  const insidePair = (i: number) => body.charCodeAt(i - 1) >= 0xd800 && body.charCodeAt(i - 1) <= 0xdbff &&
    body.charCodeAt(i) >= 0xdc00 && body.charCodeAt(i) <= 0xdfff;
  return Number.isInteger(offset) && Number.isInteger(length) && offset >= 0 && length > 0 && end <= body.length &&
    !insidePair(offset) && !insidePair(end);
}
const entityRules = new Map(Object.values(ENTITIES).map(rule => [rule.name, rule]));
export function snapshotEntities(body: string, items: Api.TypeMessageEntity[] | undefined): Fields[] {
  return (items ?? []).flatMap(entity => {
    const rule = entityRules.get(entity.className);
    if (!rule || !bounds(body, entity.offset, entity.length)) return [];
    const result: Fields = {type: rule.type};
    for (const [key, kind] of rule.fields) {
      const value = (entity as unknown as Fields)[key];
      if (value != null && (kind !== 'true' || value)) result[snake(key)] = kind === 'long' ? String(value) : value;
    }
    return [result];
  });
}

type Formatting = {parseMode: false; formattingEntities?: Api.TypeMessageEntity[]};
export function formatting(params: Fields, scope: CallScope): Promise<Formatting>;
export function formatting(params: Fields, body: string, scope: CallScope): Promise<Formatting>;
export async function formatting(params: Fields, bodyOrScope: string | CallScope, explicitScope?: CallScope): Promise<Formatting> {
  const scope = typeof bodyOrScope === 'string' ? explicitScope! : bodyOrScope;
  requireActive(scope);
  const entities = own(params, 'entities') ? params.entities : params.caption_entities;
  if (own(params, 'entities') && own(params, 'caption_entities')) invalid('Conflicting entity lists');
  if (own(params, 'parse_mode') && params.parse_mode !== false && params.parse_mode !== 'disabled')
    invalid('Formatting must be parsed by the Python SDK');
  if (entities === undefined) return {parseMode: false};
  const body = typeof bodyOrScope === 'string' ? bodyOrScope : text(params.text ?? params.caption ?? '');
  if (!Array.isArray(entities)) return invalid('Expected an entity list');
  const prepared = entities.map((value: unknown) => {
    const item = plain(value), tag = text(item.type);
    if (!own(ENTITIES, tag)) return invalid('Unsupported message entity');
    const rule = ENTITIES[tag];
    validateFields(item, rule, 'type', snake);
    if (!bounds(body, integer(item.offset, 0), integer(item.length, 1))) invalid('Invalid UTF-16 entity range');
    const attrs: Fields = {};
    for (const [key, kind] of rule.fields) if (own(item, snake(key))) attrs[key] = scalar(item[snake(key)], kind);
    return {rule, attrs};
  });
  const formattingEntities = await Promise.all(prepared.map(async ({rule, attrs}) => {
    if (rule.name === 'MessageEntityMentionName') {
      requireActive(scope);
      const result = await scope.client.getInputEntity(attrs.userId as EntityLike);
      requireActive(scope);
      const userId = inputUser(result);
      return new Api.InputMessageEntityMentionName({offset: attrs.offset as number, length: attrs.length as number, userId});
    }
    return construct(rule, attrs) as Api.TypeMessageEntity;
  }));
  return {parseMode: false, formattingEntities};
}

function scalar(value: unknown, kind: string): unknown {
  switch (kind) {
    case 'int': return integer(value);
    case 'long': case 'int128': case 'int256':
      return helpers.returnBigInt(wide(value, kind === 'long' ? 64 : Number(kind.slice(3))));
    case 'string': return text(value);
    case 'double': return typeof value === 'number' && Number.isFinite(value) ? value : invalid('Expected a finite number');
    case 'Bool': return bool(value);
    case 'true': return value === true ? value : invalid('Expected true');
    case 'bytes': {
      const encoded = text(value), decoded = Buffer.from(encoded, 'base64');
      return decoded.toString('base64') === encoded ? decoded : invalid('Invalid byte value');
    }
    default: return invalid('Unsupported scalar');
  }
}
const scalars = {int: true, long: true, int128: true, int256: true, string: true, double: true, Bool: true, true: true, bytes: true};
const rawReferenceTypes = new Set(Object.values(RAW_REFS).flat());
type Prepared = () => unknown | Promise<unknown>;
function construct(rule: RawRule, fields: Fields): unknown {
  if (!rule.ctor) return fault('INVALID_RESULT', 'Telegram constructor is missing from the generated bindings');
  return rule.ctor(fields);
}
function inputUser(result: Api.TypeInputPeer): Api.TypeInputUser {
  if (result instanceof Api.InputPeerUser || result instanceof Api.InputPeerUserFromMessage ||
      result instanceof Api.InputPeerSelf || result instanceof Api.InputPeerEmpty) return utils.getInputUser(result);
  return invalid('Resolved peer is not a valid InputUser');
}
function rawInput(value: unknown, kind: string, vector: boolean, scope: CallScope, depth: number): Prepared {
  if (depth > 64) invalid('Raw nesting is too deep');
  if (vector) {
    if (!Array.isArray(value)) return invalid('Expected a vector');
    const items = value.map(item => rawInput(item, kind, false, scope, depth + 1));
    return () => Promise.all(items.map(item => item()));
  }
  if (own(scalars, kind)) {
    const result = scalar(value, kind);
    return () => result;
  }
  const hasRef = isPlain(value) && own(value, 'ref');
  if ((kind === 'InputPeer' || kind === 'InputChannel' || kind === 'InputUser') && (hasRef || typeof value === 'string')) {
    const target = peer(value, scope);
    if (isEntity(target) && (kind === 'InputUser' && !(target instanceof Api.User) ||
        kind === 'InputChannel' && !(target instanceof Api.Channel || target instanceof Api.ChannelForbidden ||
          target instanceof Api.Community || target instanceof Api.CommunityForbidden)))
      fault('INVALID_REF', 'Reference has the wrong entity type');
    return async () => {
      requireActive(scope);
      const result = isInputPeer(target) ? target : await scope.client.getInputEntity(target);
      requireActive(scope);
      if (kind === 'InputPeer') return result;
      if (kind === 'InputUser') return inputUser(result);
      if (result instanceof Api.InputPeerChannel || result instanceof Api.InputPeerChannelFromMessage) return utils.getInputChannel(result);
      return invalid(`Resolved peer is not a valid ${kind}`);
    };
  }
  if (hasRef) {
    const target = ref(value, scope);
    if (kind === 'InputPhoto' && target instanceof Api.Photo) return () => utils.getInputPhoto(target);
    if (kind === 'InputDocument' && target instanceof Api.Document) return () => utils.getInputDocument(target);
    if (kind === 'InputStickerSet' && target instanceof Api.StickerSet)
      return () => new Api.InputStickerSetID({id: target.id, accessHash: target.accessHash});
    if (kind === 'InputFile' && (target instanceof Api.InputFile || target instanceof Api.InputFileBig ||
        target instanceof Api.InputFileStoryDocument)) return () => target;
    if (kind === 'InputBotInlineMessageID' && (target instanceof Api.InputBotInlineMessageID ||
        target instanceof Api.InputBotInlineMessageID64)) return () => target;
    fault('INVALID_REF', 'Reference has the wrong Raw type');
  }
  const item = plain(value), tag = text(item._);
  if (!own(RAW_INPUTS, tag) || RAW_INPUTS[tag].result !== kind) return invalid(`Expected ${kind}`);
  const rule = RAW_INPUTS[tag], prepare = rawFields(item, rule, scope, depth);
  return async () => construct(rule, await prepare());
}
function validateFields(value: Fields, rule: RawRule, tag: string, wireKey: (key: string) => string): void {
  keys(value, [tag, ...rule.fields.filter(field => !field[3]).map(([key]) => wireKey(key))],
    rule.fields.filter(field => field[3]).map(([key]) => wireKey(key)));
  for (const group of rule.groups ?? []) {
    if (group.some(key => own(value, wireKey(key))) && !group.every(key => own(value, wireKey(key))))
      invalid('Grouped Telegram fields must be supplied together');
  }
}
function rawFields(value: Fields, rule: RawRule, scope: CallScope, depth: number): () => Promise<Fields> {
  validateFields(value, rule, '_', key => key);
  const fields = rule.fields.filter(([key]) => own(value, key)).map(([key, kind, vector]) =>
    [key, rawInput(value[key], kind, vector, scope, depth + 1)] as const);
  return async () => Object.fromEntries(await Promise.all(fields.map(async ([key, build]) => [key, await build()])));
}

function outputRule(value: unknown): RawRule | undefined {
  const name = (value as Fields | null)?.className;
  if (typeof name !== 'string') return;
  const tag = wireTag(name);
  if (own(RAW_OUTPUTS, tag)) return RAW_OUTPUTS[tag];
}
function isVerificationUpdate(value: unknown): boolean {
  if (value instanceof Api.UpdateShortMessage) return isVerificationAccount(value.userId);
  if (value instanceof Api.UpdateShortChatMessage) return isVerificationAccount(value.fromId);
  if (value instanceof Api.UpdateNewMessage || value instanceof Api.UpdateNewChannelMessage ||
      value instanceof Api.UpdateEditMessage || value instanceof Api.UpdateEditChannelMessage ||
      value instanceof Api.UpdateNewScheduledMessage) return isAccountServiceMessage(value.message);
  return false;
}
export function updateName(value: unknown): string | null {
  if (value instanceof Api.UpdateDeleteMessages || value instanceof Api.UpdateDeleteChannelMessages) return 'deleted_messages';
  if (value instanceof Api.UpdateChatParticipant || value instanceof Api.UpdateChannelParticipant ||
      value instanceof Api.UpdateChatParticipantAdd || value instanceof Api.UpdateChatParticipantAdmin ||
      value instanceof Api.UpdateChatParticipantDelete || value instanceof Api.UpdateChatParticipantRank) return 'chat_member_updated';
  if (value instanceof Api.UpdatePendingJoinRequests || value instanceof Api.UpdateBotChatInviteRequester) return 'chat_join_request';
  if (value instanceof Api.UpdateUserStatus) return 'user_status';
  if (value instanceof Api.UpdateMessagePoll || value instanceof Api.UpdateMessagePollVote) return 'poll';
  return null;
}
const updateTypeId = helpers.unionId('Update');
export function snapshotUpdate(value: unknown, scope: CallScope): {name: string | null; update: unknown} | null {
  if (!value || typeof value !== 'object' || isPlain(value) || !('SUBCLASS_OF_ID' in value) ||
      value.SUBCLASS_OF_ID !== updateTypeId || outputRule(value)?.result !== 'Update' || isVerificationUpdate(value)) return null;
  const update = rawResult(value, 'Update', scope);
  return update !== null ? {name: updateName(value), update} : null;
}

function collectEntities(value: unknown, entities: Map<string, Entity>, seen: Set<object>, depth = 0): void {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  if (depth > 64) fault('INVALID_RESULT', 'Raw result nesting is too deep');
  seen.add(value);
  if (isEntity(value)) {
    entities.set(utils.getPeerId(value), value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectEntities(item, entities, seen, depth + 1);
  } else {
    for (const [key] of outputRule(value)?.fields ?? []) collectEntities((value as Fields)[key], entities, seen, depth + 1);
  }
}
function rawOutput(value: unknown, kind: string, vector: boolean, scope: CallScope, entities: Map<string, Entity>, depth = 0): unknown {
  if (depth > 64) fault('INVALID_RESULT', 'Raw result nesting is too deep');
  if (vector) {
    if (!Array.isArray(value)) fault('INVALID_RESULT', 'Expected a Telegram result vector');
    return value.map(item => rawOutput(item, kind, false, scope, entities, depth + 1));
  }
  if ((kind === 'Update' || kind === 'Updates') && isVerificationUpdate(value)) return null;
  if (value instanceof Api.UpdateNewScheduledMessage) markScheduledMessages(value);
  if (kind === 'Message') {
    if (value instanceof Api.MessageEmpty || isAccountServiceMessage(value)) return null;
    if (!isMessage(value)) return fault('INVALID_RESULT', 'Expected a Telegram message');
    if (!value.client) value._finishInit(scope.client, entities);
    return snapshotMessage(value, scope, true);
  }
  if (kind === 'Chat' || kind === 'User') {
    if (value instanceof Api.ChatEmpty || value instanceof Api.UserEmpty) return null;
    const view = snapshotEntity(value, scope, true);
    if (!view || (kind === 'User') !== (view.type === 'user')) fault('INVALID_RESULT', `Expected a Telegram ${kind}`);
    return view;
  }
  if (kind === 'long' || kind === 'int128' || kind === 'int256') {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) fault('INVALID_RESULT', 'Unsafe Telegram integer');
    const encoded = String(value);
    try { wide(encoded, kind === 'long' ? 64 : Number(kind.slice(3))); }
    catch { fault('INVALID_RESULT', 'Invalid Telegram integer'); }
    return encoded;
  }
  if (kind === 'bytes') return Buffer.isBuffer(value) ? value.toString('base64') : fault('INVALID_RESULT', 'Expected Telegram bytes');
  if (own(scalars, kind)) {
    try { return scalar(value, kind); }
    catch { return fault('INVALID_RESULT', `Invalid Telegram ${kind} result`); }
  }
  const name = (value as Fields | null)?.className;
  if (typeof name === 'string') {
    const tag = wireTag(name);
    if (own(RAW_REDACTED, tag) && RAW_REDACTED[tag] === kind) return null;
  }
  const rule = outputRule(value);
  if (!rule || rule.result !== kind) return fault('INVALID_RESULT', 'Unexpected Telegram constructor');
  const result: Fields = {_: wireTag(rule.name)};
  for (const [key, type, list, optional] of rule.fields) {
    const field = (value as Fields)[key];
    if (optional && (field == null || type === 'true' && field === false)) continue;
    result[key] = rawOutput(field, type, list, scope, entities, depth + 1);
  }
  if (rawReferenceTypes.has(rule.name)) result.ref = register(value, scope);
  return result;
}
export function rawResult(value: unknown, kind: string, scope: CallScope, vector = false): unknown {
  requireActive(scope);
  const entities = new Map<string, Entity>();
  collectEntities(value, entities, new Set());
  return rawOutput(value, kind, vector, scope, entities);
}
export async function invokeNative<R extends Api.AnyRequest>(request: R, scope: CallScope, dcId?: number,
  timeout?: number): Promise<R['__response']> {
  requireActive(scope);
  const result = await scope.client.invoke(request, dcId, {abortSignal: callContext.getStore()?.signal,
    timeout, maxRetryCount: 0, floodSleepThreshold: 0});
  requireActive(scope);
  return result;
}
export async function invoke(value: unknown, scope: CallScope): Promise<unknown> {
  const request = plain(value), tag = text(request._);
  if (!own(RAW_REQUESTS, tag)) return invalid('Unsupported Raw request');
  const rule = RAW_REQUESTS[tag], params = await rawFields(request, rule, scope, 0)();
  const native = construct(rule, params) as Api.AnyRequest;
  // All TL fields are already resolved. Teleproto's convenience casts cannot round-trip e.g. InputUserFromMessage.
  Object.defineProperty(native, 'resolve', {value: async () => { requireActive(scope); }});
  return rawResult(await invokeNative(native, scope), rule.result, scope, rule.vector);
}
