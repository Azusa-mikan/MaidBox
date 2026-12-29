import { Api, utils } from 'teleproto';
import { fault, formatting, integer, invalid, keys, messageResult, peer, plain, text, type CallScope, type Fields, type Handler } from './api';
import { inlineMessageId, replyMarkup } from './messages-input';
import { markScheduledMessages } from './snapshots';
import { fileFromMessage, mediaFileIds, refreshMedia, resolveMedia } from './media-ids';
import { activeTransfer, uploadMediaFile } from './media-transfer';
export { download_media, stream_media, save_file } from './media-transfer';

type Kind = 'animation' | 'audio' | 'document' | 'photo' | 'sticker' | 'video' | 'video_note' | 'voice';

function bool(value: unknown): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value;
  return invalid('Expected a boolean');
}

function inputOptions(p: Fields) {
  return { spoiler: bool(p.has_spoiler), ttlSeconds: p.ttl_seconds === undefined ? undefined : integer(p.ttl_seconds, 1) };
}

async function prepareInput(kind: Kind | 'cached', value: unknown, p: Fields, s: CallScope, id: string) {
  const options = inputOptions(p);
  if (typeof value === 'string' || (value && typeof value === 'object' && 'ref' in value)) {
    const cached = await resolveMedia(value, s);
    if (!cached) return invalid('Message does not contain downloadable media');
    if ('profile' in cached) return fault('FILE_ID_INVALID', 'A profile thumbnail can only be downloaded');
    if (cached.origin && typeof value !== 'string') await refreshMedia(cached, s);
    activeTransfer(s, id);
    const { value: media, thumbnail } = cached;
    if (thumbnail) return fault('FILE_ID_INVALID', 'A thumbnail cannot be sent as its parent file');
    if (kind !== 'cached' && (kind === 'photo') !== (media instanceof Api.Photo)) {
      return fault('FILE_ID_INVALID', 'The cached file does not match the requested media type');
    }
    return utils.getInputMedia(media, options);
  }
  const input = plain(value);
  if (kind === 'cached') return invalid('Expected a MaidBox file ID');
  if (input._type === 'MediaUrl') {
    keys(input, ['_type', 'url']);
    let url: URL;
    try { url = new URL(text(input.url)); }
    catch { return invalid('Invalid media URL'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname || url.hash) {
      return invalid('Media URL must be HTTP(S) without credentials or fragments');
    }
    return kind === 'photo' ? new Api.InputMediaPhotoExternal({ url: url.href, ...options }) :
      new Api.InputMediaDocumentExternal({ url: url.href, ...options });
  }
  const file = await uploadMediaFile(input, s, id, true, p.file_name === undefined ? undefined : text(p.file_name));
  if (kind === 'photo') return new Api.InputMediaUploadedPhoto({ file, ...options });
  const thumb = p.thumb === undefined ? undefined : await uploadMediaFile(p.thumb, s, id, false);
  const attrs: Api.TypeDocumentAttribute[] = [new Api.DocumentAttributeFilename({ fileName: file.name })];
  const duration = p.duration === undefined ? 0 : integer(p.duration, 0);
  if (kind === 'audio' || kind === 'voice') {
    attrs.push(new Api.DocumentAttributeAudio({
      duration, voice: kind === 'voice',
      performer: p.performer === undefined ? undefined : text(p.performer),
      title: p.title === undefined ? undefined : text(p.title),
    }));
  }
  if (kind === 'video' || kind === 'video_note' || kind === 'animation') {
    const side = kind === 'video_note' ? integer(p.length ?? 1, 1) : undefined;
    attrs.push(new Api.DocumentAttributeVideo({
      duration, w: side ?? integer(p.width ?? 0, 0), h: side ?? integer(p.height ?? 0, 0),
      roundMessage: kind === 'video_note', supportsStreaming: kind === 'video' && (bool(p.supports_streaming) ?? true),
    }));
    if (kind === 'animation') attrs.push(new Api.DocumentAttributeAnimated());
  }
  const inferredMime = utils.getAttributes(file, { forceDocument: true }).mimeType;
  const fallbackMime = kind === 'voice' ? 'audio/ogg' : kind === 'audio' ? 'audio/mpeg' :
    kind === 'video' || kind === 'video_note' || kind === 'animation' ? 'video/mp4' : 'application/octet-stream';
  const mimeType = kind === 'sticker' ? (/\.tgs$/i.test(file.name) ? 'application/x-tgsticker' : /\.webm$/i.test(file.name) ? 'video/webm' : 'image/webp') :
    inferredMime === 'application/octet-stream' ? fallbackMime : inferredMime;
  return new Api.InputMediaUploadedDocument({
    file, thumb, mimeType, attributes: attrs, forceFile: kind === 'document' ? bool(p.force_document) : undefined,
    nosoundVideo: kind === 'animation', ...options,
  });
}

const kinds = {
  InputMediaAnimation: ['animation', ['thumb', 'width', 'height', 'duration', 'has_spoiler']],
  InputMediaAudio: ['audio', ['thumb', 'duration', 'performer', 'title']],
  InputMediaDocument: ['document', ['thumb']],
  InputMediaPhoto: ['photo', ['has_spoiler']],
  InputMediaVideo: ['video', ['thumb', 'width', 'height', 'duration', 'supports_streaming', 'has_spoiler']],
} as const;

function inputKind(item: Fields) {
  const name = text(item._type);
  if (!Object.hasOwn(kinds, name)) return invalid('Expected input animation, audio, document, photo, or video');
  const [kind, options] = kinds[name as keyof typeof kinds];
  keys(item, ['_type', 'media'], ['caption', 'caption_entities', 'parse_mode', ...options]);
  return kind;
}

function sendOptions(p: Fields) {
  return {
    silent: bool(p.disable_notification), noforwards: bool(p.protect_content),
    scheduleDate: p.schedule_date === undefined ? undefined : integer(p.schedule_date, 1),
    replyTo: p.reply_to_message_id === undefined ? undefined : new Api.InputReplyToMessage({ replyToMsgId: integer(p.reply_to_message_id, 1) }),
  };
}

function requestOptions(s: CallScope, id: string): Api.ApiCallOptions {
  return { abortSignal: s.signal?.(id), maxRetryCount: 0, floodSleepThreshold: 0, timeout: 120_000 };
}

async function send(s: CallScope, id: string, p: Fields, kind: Kind | 'cached') {
  activeTransfer(s, id);
  const input = peer(p.chat_id, s);
  const options = sendOptions(p);
  const { formattingEntities } = await formatting(p, s);
  const markup = await replyMarkup(p.reply_markup, s);
  const message = text(p.caption ?? '');
  const target = await s.client.getInputEntity(input);
  const media = await prepareInput(kind, p[kind === 'cached' ? 'file_id' : kind], p, s, id);
  const unsave = kind === 'animation' && bool(p.unsave) === true;
  const request = new Api.messages.SendMedia({ peer: target, media, message, entities: formattingEntities, replyMarkup: markup, ...options });
  activeTransfer(s, id);
  const updates = await s.client.invoke(request, undefined, requestOptions(s, id));
  activeTransfer(s, id);
  markScheduledMessages(updates);
  const result = updates instanceof Api.UpdateShortSentMessage ? (await s.client.getMessages(target, { ids: updates.id }))[0] :
    s.client._getResponseMessage(request, updates, target);
  activeTransfer(s, id);
  if (unsave && result instanceof Api.Message) {
    const doc = fileFromMessage(result);
    if (!(doc instanceof Api.Document)) return fault('INVALID_RESULT', 'Telegram did not return the sent animation');
    const inputDocument = new Api.InputDocument({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference });
    await s.client.invoke(new Api.messages.SaveGif({ id: inputDocument, unsave: true }), undefined, requestOptions(s, id));
  }
  return messageResult(result, s);
}

export const send_animation: Handler = (p, s, id) => send(s, id, p, 'animation');
export const send_audio: Handler = (p, s, id) => send(s, id, p, 'audio');
export const send_cached_media: Handler = (p, s, id) => send(s, id, p, 'cached');
export const send_document: Handler = (p, s, id) => send(s, id, p, 'document');
export const send_photo: Handler = (p, s, id) => send(s, id, p, 'photo');
export const send_sticker: Handler = (p, s, id) => send(s, id, p, 'sticker');
export const send_video: Handler = (p, s, id) => send(s, id, p, 'video');
export const send_video_note: Handler = (p, s, id) => send(s, id, p, 'video_note');
export const send_voice: Handler = (p, s, id) => send(s, id, p, 'voice');

async function materialize(media: Api.TypeInputMedia, p: Fields, s: CallScope, id: string, target: Api.TypeInputPeer) {
  if (media instanceof Api.InputMediaPhoto || media instanceof Api.InputMediaDocument) return media;
  activeTransfer(s, id);
  const uploaded = await s.client.invoke(new Api.messages.UploadMedia({ peer: target, media }), undefined, requestOptions(s, id));
  activeTransfer(s, id);
  const options = inputOptions(p);
  if (uploaded instanceof Api.MessageMediaPhoto && uploaded.photo instanceof Api.Photo) return utils.getInputMedia(uploaded.photo, options);
  if (uploaded instanceof Api.MessageMediaDocument && uploaded.document instanceof Api.Document) return utils.getInputMedia(uploaded.document, options);
  return fault('INVALID_RESULT', 'Telegram did not return the uploaded media');
}

export async function send_media_group(p: Fields, s: CallScope, id: string) {
  if (!Array.isArray(p.media) || p.media.length < 2 || p.media.length > 10) return invalid('A media group must contain 2–10 items');
  const items = p.media.map(plain);
  const group = items.map(inputKind);
  const first = group[0];
  if (group.includes('animation') || (first === 'audio' || first === 'document' ? group.some(k => k !== first) :
    group.some(k => k !== 'photo' && k !== 'video'))) return invalid('Media albums must be all audios, all documents, or photos and videos');
  activeTransfer(s, id);
  const options = sendOptions(p);
  const target = await s.client.getInputEntity(peer(p.chat_id, s));
  const captions = await Promise.all(items.map(async item => ({
    message: text(item.caption ?? ''), entities: (await formatting(item, s)).formattingEntities,
  })));
  const multiMedia: Api.InputSingleMedia[] = [];
  for (const [i, item] of items.entries()) {
    const media = await prepareInput(group[i], item.media, item, s, id);
    multiMedia.push(new Api.InputSingleMedia({ media: await materialize(media, item, s, id, target), ...captions[i] }));
  }
  activeTransfer(s, id);
  const updates = await s.client.invoke(new Api.messages.SendMultiMedia({ peer: target, multiMedia, ...options }), undefined, requestOptions(s, id));
  activeTransfer(s, id);
  markScheduledMessages(updates);
  const result = s.client._getResponseMessage(multiMedia.map(m => m.randomId), updates, target);
  if (!Array.isArray(result) || result.length !== items.length) return fault('INVALID_RESULT', 'Telegram did not return the complete media group');
  return result.map(message => messageResult(message, s));
}

export async function edit_message_media(p: Fields, s: CallScope, id: string) {
  activeTransfer(s, id);
  const item = plain(p.media);
  const target = await s.client.getInputEntity(peer(p.chat_id, s));
  const messageId = integer(p.message_id, 1);
  const { formattingEntities } = await formatting(item, s);
  const markup = await replyMarkup(p.reply_markup, s, true);
  const message = text(item.caption ?? '');
  const media = await prepareInput(inputKind(item), item.media, { ...item, file_name: p.file_name ?? item.file_name }, s, id);
  const request = new Api.messages.EditMessage({ peer: target, id: messageId, media, message, entities: formattingEntities, replyMarkup: markup });
  activeTransfer(s, id);
  const updates = await s.client.invoke(request, undefined, requestOptions(s, id));
  activeTransfer(s, id);
  return messageResult(s.client._getResponseMessage(request, updates, target), s);
}

export async function edit_inline_media(p: Fields, s: CallScope, id: string) {
  activeTransfer(s, id);
  const inline = inlineMessageId(p.inline_message_id);
  const item = plain(p.media);
  const { formattingEntities } = await formatting(item, s);
  const markup = await replyMarkup(p.reply_markup, s, true);
  const media = await prepareInput(inputKind(item), item.media, item, s, id);
  const prepared = await materialize(media, item, s, id, new Api.InputPeerSelf());
  const request = new Api.messages.EditInlineBotMessage({ id: inline, media: prepared, message: text(item.caption ?? ''), entities: formattingEntities, replyMarkup: markup });
  activeTransfer(s, id);
  return s.client.invoke(request, inline.dcId, requestOptions(s, id));
}

export function stickerSnapshot(document: Api.Document, scope: CallScope, source?: Api.Message): Fields {
  const video = document.attributes.find(a => a instanceof Api.DocumentAttributeVideo);
  const image = document.attributes.find(a => a instanceof Api.DocumentAttributeImageSize);
  const sticker = document.attributes.find(a => a instanceof Api.DocumentAttributeSticker);
  const custom = document.attributes.find(a => a instanceof Api.DocumentAttributeCustomEmoji);
  const nativeSet = (sticker ?? custom)?.stickerset;
  return {
    _type: 'Sticker', type: 'sticker', ...mediaFileIds(document, scope, source),
    width: video?.w ?? image?.w ?? 0, height: video?.h ?? image?.h ?? 0,
    is_animated: document.mimeType === 'application/x-tgsticker', is_video: document.mimeType === 'video/webm',
    emoji: (sticker ?? custom)?.alt, set_name: nativeSet instanceof Api.InputStickerSetShortName ? nativeSet.shortName : undefined,
    file_name: document.attributes.find(a => a instanceof Api.DocumentAttributeFilename)?.fileName,
    file_size: document.size.toString(), mime_type: document.mimeType, date: document.date,
    custom_emoji_id: custom ? document.id.toString() : undefined,
  };
}
