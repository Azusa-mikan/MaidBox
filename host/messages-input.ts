import { Api, helpers, utils } from 'teleproto';
import { integer, invalid, peer, plain, requireActive, text, type CallScope, type Fields } from './codec';

export const int = (value: unknown, fallback: number, min = 0) => value === undefined ? fallback : integer(value, min);
export const str = (value: unknown, fallback = '') => value === undefined ? fallback : text(value);
export const flag = (value: unknown) => value === undefined || typeof value === 'boolean' ? value : invalid('Expected a boolean');
export const list = (value: unknown): unknown[] => Array.isArray(value) ? value : invalid('Expected a list');

export function long(value: unknown) {
  const raw = text(value);
  if (!/^(?:0|-?[1-9]\d{0,18})$/.test(raw)) invalid('Expected a decimal 64-bit integer');
  const id = BigInt(raw);
  if (id < -(1n << 63n) || id >= 1n << 63n) invalid('64-bit integer out of range');
  return helpers.returnBigInt(raw);
}

export function bytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  const p = plain(value);
  const encoded = text(p.data), decoded = Buffer.from(encoded, 'base64');
  if (p._type !== 'Bytes' || Object.keys(p).length !== 2 || decoded.toString('base64') !== encoded) {
    invalid('Expected canonical base64 bytes');
  }
  return decoded;
}

export function inlineMessageId(value: unknown): Api.TypeInputBotInlineMessageID {
  const raw = text(value).replace(/={1,2}$/, '');
  const id = Buffer.from(raw, 'base64url');
  if ((id.length !== 20 && id.length !== 24) || id.toString('base64url') !== raw) {
    invalid('Invalid inline message ID');
  }
  const dcId = integer(id.readInt32LE(0), 1, 5);
  const owner = helpers.returnBigInt(id.readBigInt64LE(4).toString());
  return id.length === 20
    ? new Api.InputBotInlineMessageID({dcId, id: owner, accessHash: helpers.returnBigInt(id.readBigInt64LE(12).toString())})
    : new Api.InputBotInlineMessageID64({dcId, ownerId: owner, id: id.readInt32LE(12),
      accessHash: helpers.returnBigInt(id.readBigInt64LE(16).toString())});
}

function object(value: unknown, kind: string, keys: string[]) {
  const p = plain(value);
  if (p._type !== kind || Object.keys(p).some(k => k !== '_type' && !keys.includes(k))) {
    invalid(`Invalid ${kind}`);
  }
  return p;
}

async function inlineButton(value: unknown, scope: CallScope): Promise<Api.KeyboardInlineButton> {
  const actions = ['callback_data', 'url', 'web_app', 'login_url', 'user_id', 'switch_inline_query',
    'switch_inline_query_current_chat', 'callback_game'];
  const p = object(value, 'InlineKeyboardButton', ['text', ...actions]);
  const label = text(p.text);
  const selected = actions.filter(k => p[k] !== undefined);
  if (selected.length !== 1) invalid('Inline keyboard buttons need exactly one action');
  let type: Api.TypeInlineButtonType;
  switch (selected[0]) {
    case 'callback_data':
      type = new Api.InlineButtonTypeCallback({data: bytes(p.callback_data)}); break;
    case 'url':
      type = new Api.InlineButtonTypeUrl({url: text(p.url)}); break;
    case 'web_app':
      type = new Api.InlineButtonTypeWebView({url: text(object(p.web_app, 'WebAppInfo', ['url']).url)}); break;
    case 'login_url': {
      const login = object(p.login_url, 'LoginUrl', ['url', 'bot_username', 'forward_text', 'request_write_access', 'button_id']);
      requireActive(scope);
      type = new Api.InputInlineButtonTypeUrlAuth({url: text(login.url),
        bot: login.bot_username === undefined ? new Api.InputUserSelf() :
          utils.getInputUser(await scope.client.getInputEntity(peer(login.bot_username, scope))),
        fwdText: login.forward_text === undefined ? undefined : text(login.forward_text),
        requestWriteAccess: flag(login.request_write_access)});
      break;
    }
    case 'user_id':
      requireActive(scope);
      type = new Api.InputInlineButtonTypeUserProfile({
        userId: utils.getInputUser(await scope.client.getInputEntity(peer(p.user_id, scope)))}); break;
    case 'switch_inline_query':
      type = new Api.InlineButtonTypeSwitchInline({query: text(p.switch_inline_query)}); break;
    case 'switch_inline_query_current_chat':
      type = new Api.InlineButtonTypeSwitchInline({query: text(p.switch_inline_query_current_chat), samePeer: true}); break;
    case 'callback_game':
      object(p.callback_game, 'CallbackGame', []);
      type = new Api.InlineButtonTypeGame(); break;
    default: return invalid('Invalid inline keyboard action');
  }
  return new Api.KeyboardInlineButton({text: label, type});
}

function keyboardButton(value: unknown): Api.KeyboardButton {
  if (typeof value === 'string') return new Api.KeyboardButton({text: value, type: new Api.ButtonTypeDefault()});
  const p = object(value, 'KeyboardButton', ['text', 'request_contact', 'request_location', 'web_app']);
  const contact = flag(p.request_contact), location = flag(p.request_location);
  if (Number(!!contact) + Number(!!location) + Number(p.web_app !== undefined) > 1) {
    invalid('Keyboard buttons accept only one action');
  }
  const type = contact ? new Api.ButtonTypeRequestPhone() : location ? new Api.ButtonTypeRequestGeoLocation() :
    p.web_app === undefined ? new Api.ButtonTypeDefault() : new Api.ButtonTypeSimpleWebView({
      url: text(object(p.web_app, 'WebAppInfo', ['url']).url),
    });
  return new Api.KeyboardButton({text: text(p.text), type});
}

export async function replyMarkup(value: unknown, scope: CallScope, inlineOnly = false): Promise<Api.TypeReplyMarkup | undefined> {
  if (value == null) return undefined;
  const kind = plain(value)._type;
  if (kind === 'InlineKeyboardMarkup') {
    const p = object(value, kind, ['inline_keyboard']);
    const rows = await Promise.all(list(p.inline_keyboard).map(async row => new Api.KeyboardInlineButtonRow({
      buttons: await Promise.all(list(row).map(button => inlineButton(button, scope))),
    })));
    return new Api.ReplyInlineMarkup({rows});
  }
  if (inlineOnly) return invalid('Expected an inline keyboard');
  if (kind === 'ReplyKeyboardMarkup') {
    const p = object(value, kind, ['keyboard', 'resize_keyboard', 'one_time_keyboard', 'selective', 'placeholder', 'is_persistent']);
    return new Api.ReplyKeyboardMarkup({rows: list(p.keyboard).map(row => new Api.KeyboardButtonRow({
      buttons: list(row).map(keyboardButton),
    })), resize: flag(p.resize_keyboard), singleUse: flag(p.one_time_keyboard), selective: flag(p.selective),
    persistent: flag(p.is_persistent), placeholder: p.placeholder === undefined ? undefined : text(p.placeholder)});
  }
  if (kind === 'ReplyKeyboardRemove') {
    const p = object(value, kind, ['selective']);
    return new Api.ReplyKeyboardHide({selective: flag(p.selective)});
  }
  if (kind === 'ForceReply') {
    const p = object(value, kind, ['selective', 'placeholder']);
    return new Api.ReplyKeyboardForceReply({selective: flag(p.selective),
      placeholder: p.placeholder === undefined ? undefined : text(p.placeholder)});
  }
  return invalid('Invalid reply markup');
}

export function snapshotMarkup(value: Api.TypeReplyMarkup | undefined): Fields | null {
  if (value instanceof Api.ReplyInlineMarkup) {
    const inline_keyboard = value.rows.flatMap(row => {
      const buttons = row.buttons.flatMap((button): Fields[] => {
        const p: Fields = {_type: 'InlineKeyboardButton', text: button.text};
        const type = button.type;
        if (type instanceof Api.InlineButtonTypeCallback && !type.requiresPassword) {
          p.callback_data = {_type: 'Bytes', data: type.data.toString('base64')};
        } else if (type instanceof Api.InlineButtonTypeUrl) p.url = type.url;
        else if (type instanceof Api.InlineButtonTypeSwitchInline) {
          p[type.samePeer ? 'switch_inline_query_current_chat' : 'switch_inline_query'] = type.query;
        } else if (type instanceof Api.InlineButtonTypeUserProfile) p.user_id = type.userId.toString();
        else if (type instanceof Api.InlineButtonTypeGame) p.callback_game = {_type: 'CallbackGame'};
        else return [];
        return [p];
      });
      return buttons.length ? [buttons] : [];
    });
    return inline_keyboard.length ? {_type: 'InlineKeyboardMarkup', inline_keyboard} : null;
  }
  if (value instanceof Api.ReplyKeyboardMarkup) {
    const keyboard = value.rows.flatMap(row => {
      const buttons = row.buttons.flatMap((button): Fields[] => {
        const type = button.type, p: Fields = {_type: 'KeyboardButton', text: button.text};
        if (type instanceof Api.ButtonTypeRequestPhone) p.request_contact = true;
        else if (type instanceof Api.ButtonTypeRequestGeoLocation) p.request_location = true;
        else if (!(type instanceof Api.ButtonTypeDefault)) return [];
        return [p];
      });
      return buttons.length ? [buttons] : [];
    });
    return keyboard.length ? {_type: 'ReplyKeyboardMarkup', keyboard, resize_keyboard: Boolean(value.resize),
      one_time_keyboard: Boolean(value.singleUse), selective: Boolean(value.selective), is_persistent: Boolean(value.persistent),
      placeholder: value.placeholder} : null;
  }
  if (value instanceof Api.ReplyKeyboardHide) return {_type: 'ReplyKeyboardRemove', selective: Boolean(value.selective)};
  if (value instanceof Api.ReplyKeyboardForceReply) return {_type: 'ForceReply', selective: Boolean(value.selective), placeholder: value.placeholder};
  return null;
}
