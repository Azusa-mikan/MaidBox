import { randomUUID } from 'node:crypto';
import { Api, utils } from 'teleproto';
import { CallError, bool, callContext, fault, formatting, integer, invalid, invoke, invokeNative, isInputPeer, isPlain, keys, own,
  peer, plain, register, requireActive, text, withRefs, type CallScope, type Fields } from './codec';
import { editedMessage, isMessage, messageChatId, messageResult, snapshotChat, snapshotEntity, snapshotMessage, type NativeMessage } from './snapshots';
import { dispatchClient } from './methods';
import { stickerSetName } from './messages';
import { OPERATIONS, isRawRpcReason } from './generated';
import { download_media } from './media';
import { replyMarkup } from './messages-input';

export { CallError, bool, fault, formatting, integer, invalid, invokeNative, isPlain, keys, peer, plain, rawResult, ref, register, requireActive,
  snapshotEntities, snapshotUpdate, text, updateName, type CallScope, type Fields, type Handler } from './codec';
export { editedMessage, isAccountServiceMessage, isMessage, markScheduledMessages, messageChatId, messageResult, resultMessages, snapshotChat, snapshotEntity,
  snapshotMe, snapshotMessage, snapshotPhoto, type NativeMessage } from './snapshots';

const MAX_FRAME = 1 << 20;
const PAGE_SIZE = 32;
const MAX_CURSORS = 16;
const maxId = '\u0000'.repeat(256);
const resultFrame = (id: string, value: unknown) => ({type: 'result', id, ok: true, value});
function wireBytes(value: unknown): number {
  const json = JSON.stringify(value, function (this: Fields, key, item: unknown) {
    const original = this[key];
    if (original != null && typeof original === 'object' && !Array.isArray(original) && !isPlain(original))
      fault('INVALID_RESULT', 'Native object escaped into an RPC result');
    if (typeof item === 'number' && (!Number.isFinite(item) || Number.isInteger(item) && !Number.isSafeInteger(item)) ||
        ['bigint', 'function', 'symbol'].includes(typeof item)) fault('INVALID_RESULT', 'An RPC result contains an invalid scalar');
    return item;
  });
  return Buffer.byteLength(json);
}
type Cursor = {
  iterator: AsyncIterator<unknown>;
  abort: AbortController;
  key: string;
  left: number;
  pending?: IteratorYieldResult<unknown>;
  closed: boolean;
  busy: boolean;
};
const cursors = new WeakMap<CallScope['refs'], Map<string, Cursor>>();
const fullPage = Symbol('full page');

function closePage(pages: Map<string, Cursor>, id: string, state: Cursor, exhausted = false): void {
  if (state.closed) return;
  state.closed = true;
  state.pending = undefined;
  pages.delete(id);
  if (!exhausted) {
    state.abort.abort();
    if (!state.busy) finishPage(state);
  }
}
function finishPage(state: Cursor): void {
  // Iterator cleanup must not obscure the operation's result or error.
  void Promise.resolve().then(() => state.iterator.return?.()).catch(() => {});
}
export function releasePages(scope: CallScope): void {
  const pages = cursors.get(scope.refs);
  if (pages) for (const [id, state] of pages) closePage(pages, id, state);
  cursors.delete(scope.refs);
}

// Canonicalise the incoming JSON only; object property order is not part of the cursor contract.
function canonical(value: unknown, depth = 0): unknown {
  if (depth > 64) invalid('Pagination arguments are too deeply nested');
  if (Array.isArray(value)) return value.map(v => canonical(v, depth + 1));
  if (isPlain(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key], depth + 1)]));
  return value;
}
type Page = {items: unknown[]; cursor: string | null};
export async function page<T>(p: Fields, scope: CallScope, source: () => AsyncIterable<T>,
  encode: (item: T) => unknown | Promise<unknown>): Promise<Page> {
  return withRefs(scope, () => readPage(p, scope, source, encode));
}
async function readPage<T>(p: Fields, scope: CallScope, source: () => AsyncIterable<T>,
  encode: (item: T) => unknown | Promise<unknown>): Promise<Page> {
  requireActive(scope);
  const {cursor, ...other} = p, context = callContext.getStore();
  const key = JSON.stringify([context?.method, canonical(other)]);
  const limit = p.limit === undefined ? 0 : integer(p.limit, 0, Number.MAX_SAFE_INTEGER);
  let pages = cursors.get(scope.refs);
  if (!pages) cursors.set(scope.refs, pages = new Map());
  const id = cursor === undefined ? randomUUID() : text(cursor);
  let state = pages.get(id);
  if (cursor === undefined) {
    if (pages.size >= MAX_CURSORS) fault('IPC_BUSY', 'Too many open pagination cursors in this event');
    state = {iterator: source()[Symbol.asyncIterator](), abort: new AbortController(), key, left: limit || Infinity, closed: false, busy: false};
    pages.set(id, state);
  }
  if (!state || state.key !== key) fault('INVALID_CURSOR', 'Unknown pagination cursor or different parameters');
  if (state.busy) fault('IPC_BUSY', 'A page is already being fetched for this cursor');
  state.busy = true;
  const pageContext = {id: context?.id ?? '', method: context?.method ?? '', signal: context?.signal ?
    AbortSignal.any([context.signal, state.abort.signal]) : state.abort.signal};
  const iterator = state.iterator;
  let exhausted = false;
  const items: unknown[] = [];
  let bytes = Buffer.byteLength(JSON.stringify(resultFrame(context?.id ?? maxId, {items, cursor: id})));
  try {
    while (items.length < PAGE_SIZE && state.left) {
      requireActive(scope);
      if (state.closed) fault('INVALID_CURSOR', 'The pagination cursor was released');
      const next = state.pending ?? await callContext.run(pageContext, () => iterator.next());
      requireActive(scope);
      if (state.closed) fault('INVALID_CURSOR', 'The pagination cursor was released');
      if (next.done) {
        exhausted = true;
        closePage(pages, id, state, true);
        break;
      }
      try {
        const item = await withRefs(scope, async () => {
          const row = await callContext.run(pageContext, () => encode(next.value as T));
          requireActive(scope);
          if (state.closed) fault('INVALID_CURSOR', 'The pagination cursor was released');
          const size = wireBytes(row ?? null) + Number(items.length > 0);
          if (bytes + size > MAX_FRAME) throw fullPage;
          bytes += size;
          return row ?? null;
        });
        items.push(item);
      } catch (error) {
        if (error !== fullPage) throw error;
        if (!items.length) fault('RESULT_TOO_LARGE', 'One item exceeds the RPC frame limit');
        // The iterator advanced, but this item has not crossed IPC yet.
        state.pending = next;
        break;
      }
      state.pending = undefined;
      state.left--;
    }
    if (!state.left) closePage(pages, id, state);
    return {items, cursor: state.closed ? null : id};
  } catch (error) {
    if (state.closed) fault('INVALID_CURSOR', 'The pagination cursor was released');
    closePage(pages, id, state);
    throw error;
  } finally {
    state.busy = false;
    if (state.closed && !exhausted) finishPage(state);
  }
}

async function inputChat(message: NativeMessage, scope: CallScope): Promise<Api.TypeInputPeer> {
  requireActive(scope, true);
  const candidate = message.inputChat ?? peer(messageChatId(message), scope);
  const input = isInputPeer(candidate) ? candidate : await scope.client.getInputEntity(candidate);
  requireActive(scope, true);
  if (!isInputPeer(input) || input instanceof Api.InputPeerEmpty) return fault('INVALID_REF', 'Message has no usable chat');
  return input;
}
export async function resolve_peer(p: Fields, scope: CallScope): Promise<Fields> {
  keys(p, ['peer_id']);
  const target = peer(p.peer_id, scope);
  const result = isInputPeer(target) ? target : await scope.client.getInputEntity(target);
  requireActive(scope);
  if (!isInputPeer(result) || result instanceof Api.InputPeerEmpty) fault('PEER_ID_INVALID', 'Telegram did not resolve a usable peer');
  return {_type: 'InputPeer', ref: register(result, scope)};
}
async function findMessage(chat: unknown, id: number, scope: CallScope): Promise<NativeMessage | undefined> {
  const target = peer(chat, scope), input = isInputPeer(target) ? target : await scope.client.getInputEntity(target);
  requireActive(scope);
  const chatId = await scope.client.getPeerId(input);
  requireActive(scope);
  const messages = await scope.client.getMessages(input, {ids: id});
  requireActive(scope);
  return messages.find(value => isMessage(value) && value.id === id && messageChatId(value) === chatId);
}
export async function lookupMessage(chat: unknown, id: number, scope: CallScope): Promise<Fields | null> {
  return messageResult(await findMessage(chat, id, scope), scope, true);
}

type MessageHandler = (message: NativeMessage, p: Fields, scope: CallScope, callId: string, target: string) => Promise<unknown>;
const formatKeys = ['entities', 'disable_web_page_preview', 'reply_markup'];
const messageHandlers = {
  async edit(message, p, scope) {
    keys(p, ['text'], formatKeys);
    const body = text(p.text);
    const noWebpage = own(p, 'disable_web_page_preview') ? bool(p.disable_web_page_preview) : undefined;
    const {formattingEntities} = await formatting(p, body, scope);
    const markup = own(p, 'reply_markup') ? await replyMarkup(p.reply_markup, scope, true) ??
      new Api.ReplyInlineMarkup({rows: []}) : undefined;
    const input = await inputChat(message, scope);
    const result = await invokeNative(new Api.messages.EditMessage({
      peer: input, id: message.id, message: body, entities: formattingEntities, noWebpage, replyMarkup: markup,
    }), scope);
    return editedMessage(result, messageChatId(message), message.id, scope, message);
  },
  async reply(message, p, scope, callId) {
    keys(p, ['text'], [...formatKeys, 'disable_notification', 'quote', 'reply_to_message_id', 'schedule_date', 'protect_content']);
    const {quote, ...options} = p;
    text(options.text);
    const quoted = quote === undefined ? !(message.peerId instanceof Api.PeerUser) : bool(quote);
    if (own(p, 'reply_to_message_id')) integer(p.reply_to_message_id, 1);
    else if (quoted) options.reply_to_message_id = message.id;
    const input = await inputChat(message, scope), count = scope.refs.size;
    const ref = register(input, scope), ephemeral = count < scope.refs.size;
    try {
      return await dispatchClient('send_message', {...options, chat_id: {ref}}, scope, callId);
    } finally {
      if (ephemeral) scope.refs.delete(ref);
    }
  },
  async delete(message, p, scope) {
    keys(p, [], ['revoke']);
    const revoke = own(p, 'revoke') ? bool(p.revoke) : true;
    const input = await inputChat(message, scope);
    if (input instanceof Api.InputPeerChannel || input instanceof Api.InputPeerChannelFromMessage)
      await invokeNative(new Api.channels.DeleteMessages({channel: utils.getInputChannel(input), id: [message.id]}), scope);
    else await invokeNative(new Api.messages.DeleteMessages({id: [message.id], revoke}), scope);
    return null;
  },
  async get_reply_message(message, p, scope) {
    keys(p, []);
    const reply = message.replyTo;
    if (!(reply instanceof Api.MessageReplyHeader) || !reply.replyToMsgId) return null;
    const expectedChat = reply.replyToPeerId ? utils.getPeerId(reply.replyToPeerId) : messageChatId(message);
    const input = await inputChat(message, scope);
    const items = await scope.client.getMessages(input, {ids: new Api.InputMessageReplyTo({id: message.id})});
    requireActive(scope);
    const match = items.find(value => isMessage(value) && value.id === reply.replyToMsgId && messageChatId(value) === expectedChat) ??
      await findMessage(expectedChat, reply.replyToMsgId, scope);
    if (!match) return null;
    const snapshot = snapshotMessage(match, scope);
    if (isPlain(snapshot.sticker) && match.media instanceof Api.MessageMediaDocument && match.media.document instanceof Api.Document) {
      const attribute = match.media.document.attributes.find(value => value instanceof Api.DocumentAttributeSticker ||
        value instanceof Api.DocumentAttributeCustomEmoji);
      if (attribute?.stickerset instanceof Api.InputStickerSetID) {
        const name = await stickerSetName(attribute.stickerset, scope);
        if (name !== undefined) snapshot.sticker.set_name = name;
      }
    }
    return snapshot;
  },
  async get_sender(message, p, scope) {
    keys(p, []);
    if (message.sender) return snapshotEntity(message.sender, scope);
    const id = message.senderId?.toString();
    if (!id) return null;
    const entity = await scope.client.getEntity(peer(id, scope));
    requireActive(scope);
    if (utils.getPeerId(entity) !== id) fault('INVALID_RESULT', 'Telegram returned the wrong sender');
    return snapshotEntity(entity, scope);
  },
  async get_chat(message, p, scope) {
    keys(p, []);
    if (message.chat) return snapshotChat(message.chat, scope);
    const input = await inputChat(message, scope);
    const entity = await scope.client.getEntity(input);
    requireActive(scope);
    if (utils.getPeerId(entity) !== messageChatId(message)) fault('INVALID_RESULT', 'Telegram returned the wrong chat');
    return snapshotChat(entity, scope);
  },
  async react(message, p, scope) {
    keys(p, ['emoji'], ['big', 'add_to_recent']);
    const emoji = text(p.emoji), big = own(p, 'big') ? bool(p.big) : undefined;
    const addToRecent = own(p, 'add_to_recent') ? bool(p.add_to_recent) : undefined;
    const input = await inputChat(message, scope);
    await invokeNative(new Api.messages.SendReaction({peer: input, msgId: message.id,
      reaction: emoji ? [new Api.ReactionEmoji({emoticon: emoji})] : [], big, addToRecent}), scope);
    return true;
  },
  async download(_message, p, scope, callId, target) {
    keys(p, [], ['file_name', 'in_memory', 'temporary', 'block']);
    if (own(p, 'block')) bool(p.block);
    return download_media({...p, message: {ref: target}}, scope, callId);
  },
} satisfies Record<keyof typeof OPERATIONS.message, MessageHandler>;

function telegramFault(error: unknown): never {
  if (error instanceof CallError) throw error;
  if (error && typeof error === 'object') {
    const {errorMessage, code, seconds, name, value: capture} = error as Fields;
    const numeric = typeof code === 'number' && Number.isSafeInteger(code) && code >= 100 && code < 1000 ? String(code) : undefined;
    const wait = typeof errorMessage === 'string' ? /^(FLOOD_WAIT|FLOOD_PREMIUM_WAIT|SLOWMODE_WAIT)(?:_(\d+))?$/.exec(errorMessage) : null;
    const waitCode = wait?.[1] ?? (name === 'FloodWaitError' ? 'FLOOD_WAIT' : name === 'SlowModeWaitError' ? 'SLOWMODE_WAIT' : undefined);
    if (waitCode) {
      const secondsValue = typeof seconds === 'number' ? seconds : Number(wait?.[2]);
      const value = Number.isSafeInteger(secondsValue) && secondsValue >= 0 ? secondsValue : undefined;
      return fault(numeric ?? waitCode, value === undefined ? waitCode : `${waitCode}_${value}`, value);
    }
    if (isRawRpcReason(errorMessage)) {
      const value = typeof capture === 'number' && Number.isSafeInteger(capture) ? capture :
        typeof capture === 'string' && /^[A-Z0-9_]{1,64}$/i.test(capture) ? capture : undefined;
      return fault(numeric ?? errorMessage, errorMessage, value);
    }
    if (numeric) fault(numeric, 'Telegram operation failed');
  }
  return fault('TELEGRAM_ERROR', 'Telegram operation failed');
}
function hasReference(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 64) return false;
  return own(value, 'ref') || Object.values(value).some(item => hasReference(item, depth + 1));
}

export async function handleCall(method: string, target: string, params: Fields, scope: CallScope, callId = ''): Promise<unknown> {
  return callContext.run({id: callId, method, signal: scope.signal?.(callId)}, async () => {
    requireActive(scope, target !== 'client' || hasReference(params));
    try {
      return await withRefs(scope, async () => {
        const p = plain(params);
        let value: unknown;
        if (target === 'client') {
          if (method === 'invoke') {
            keys(p, ['request']);
            value = await invoke(p.request, scope);
          } else if (method === 'release_page') {
            keys(p, ['cursor']);
            const id = text(p.cursor), pages = cursors.get(scope.refs), state = pages?.get(id);
            if (pages && state) closePage(pages, id, state);
          } else {
            value = await dispatchClient(method, p, scope, callId);
          }
        } else {
          const message = scope.refs.get(target);
          if (!isMessage(message)) fault('INVALID_REF', 'Reference is not a message in this event');
          if (!own(messageHandlers, method)) fault('UNKNOWN_METHOD', 'Unsupported message method');
          const handler: MessageHandler = messageHandlers[method as keyof typeof messageHandlers];
          value = await handler(message, p, scope, callId, target);
        }
        requireActive(scope, target !== 'client');
        if (wireBytes(resultFrame(callId, value ?? null)) > MAX_FRAME)
          fault('RESULT_TOO_LARGE', 'The RPC result exceeds the frame limit');
        return value ?? null;
      });
    } catch (error) {
      return telegramFault(error);
    }
  });
}
