import { randomUUID } from 'node:crypto';
import { Api, helpers, utils } from 'teleproto';
import { fault, ref, requireActive, type CallScope } from './codec';

type Origin = { peer: Api.TypePeer; id: number };
export type FileSource = {
  value: Api.Photo | Api.Document;
  origin?: Origin;
  thumbnail?: string;
};
type ProfileSource = { profile: Api.UserProfilePhoto | Api.ChatPhoto; peer: Api.TypeInputPeer; big: boolean };
export type TransferSource = FileSource | ProfileSource;
const maxFileIds = 8192;
const stores = new WeakMap<CallScope['client'], { files: Map<string, { file: TransferSource; key: string }>; keys: Map<string, string> }>();

function mediaKey(value: Api.Document | Api.Photo) {
  return `${value instanceof Api.Photo ? 'photo' : 'document'}:${value.id.toString()}`;
}

function key(value: FileSource) {
  return `${mediaKey(value.value)}:${value.thumbnail ?? ''}`;
}

export function mediaFileIds(value: Api.Photo | Api.Document, scope: CallScope, source?: Api.Message, thumbnail?: string) {
  const descriptor = { value, thumbnail };
  const fileKey = key(descriptor);
  if (source && source.peerId && fileFromMessage(source)?.id.equals(value.id) && /^[A-Za-z0-9_]{0,8}$/.test(thumbnail ?? '')) {
    const p = source.peerId;
    const address = p instanceof Api.PeerChannel ? `c:${p.channelId}` : p instanceof Api.PeerChat ? `g:${p.chatId}` : `u:${p.userId}`;
    return { file_id: `maidbox-source:${address}:${source.id}:${fileKey}`, file_unique_id: `maidbox:${fileKey}` };
  }
  return { file_id: cacheFileId(scope, fileKey, descriptor), file_unique_id: `maidbox:${fileKey}` };
}

function cacheFileId(scope: CallScope, fileKey: string, file: TransferSource) {
  let store = stores.get(scope.client);
  if (!store) stores.set(scope.client, store = { files: new Map(), keys: new Map() });
  const id = store.keys.get(fileKey) ?? `maidbox-file:${randomUUID()}`;
  store.files.delete(id);
  store.keys.set(fileKey, id);
  store.files.set(id, { file, key: fileKey });
  if (store.files.size > maxFileIds) {
    const oldest = store.files.entries().next().value;
    if (oldest) {
      store.files.delete(oldest[0]);
      store.keys.delete(oldest[1].key);
    }
  }
  return id;
}

export function profilePhotoFileIds(profile: Api.ChatPhoto | Api.UserProfilePhoto,
  owner: Api.User | Api.Chat | Api.Channel | Api.Community, scope: CallScope) {
  let peer: Api.TypeInputPeer;
  try { peer = utils.getInputPeer(owner); }
  catch { return {}; }
  const base = `profile:${utils.getPeerId(owner)}:${profile.photoId}`;
  return {
    small_file_id: cacheFileId(scope, `${base}:small`, { profile, peer, big: false }),
    small_photo_unique_id: `maidbox:${base}:small`,
    big_file_id: cacheFileId(scope, `${base}:big`, { profile, peer, big: true }),
    big_photo_unique_id: `maidbox:${base}:big`,
  };
}

export function fileFromMessage(message: Api.Message): Api.Photo | Api.Document | undefined {
  const media = message.media;
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) return media.photo;
  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) return media.document;
  if (media instanceof Api.MessageMediaWebPage && media.webpage instanceof Api.WebPage) {
    if (media.webpage.document instanceof Api.Document) return media.webpage.document;
    if (media.webpage.photo instanceof Api.Photo) return media.webpage.photo;
  }
}

async function fileAtOrigin(origin: Origin, expected: string, scope: CallScope) {
  requireActive(scope);
  const [message] = await scope.client.getMessages(origin.peer, { ids: origin.id });
  requireActive(scope);
  const file = message instanceof Api.Message && message.id === origin.id &&
    utils.getPeerId(message.peerId) === utils.getPeerId(origin.peer) ? fileFromMessage(message) : undefined;
  if (!file || mediaKey(file) !== expected) {
    return fault('FILE_REFERENCE_EXPIRED', 'The source message no longer contains this file');
  }
  return file;
}

export async function resolveMedia(value: unknown, scope: CallScope): Promise<TransferSource | null> {
  requireActive(scope);
  if (typeof value === 'string') {
    if (value.startsWith('maidbox-source:')) {
      const fields = /^maidbox-source:([cgu]):([1-9]\d{0,18}):([1-9]\d{0,9}):(photo|document):(-?[1-9]\d{0,18}):([A-Za-z0-9_]{0,8})$/.exec(value);
      if (!fields || BigInt(fields[2]) > 9223372036854775807n || Number(fields[3]) > 2147483647) {
        return fault('FILE_ID_INVALID', 'Invalid MaidBox source file ID');
      }
      const id = helpers.returnBigInt(fields[2]);
      const peer = fields[1] === 'c' ? new Api.PeerChannel({ channelId: id }) :
        fields[1] === 'g' ? new Api.PeerChat({ chatId: id }) : new Api.PeerUser({ userId: id });
      const origin = { peer, id: Number(fields[3]) };
      const file = await fileAtOrigin(origin, `${fields[4]}:${fields[5]}`, scope);
      return { value: file, origin, thumbnail: fields[6] || undefined };
    }
    const store = stores.get(scope.client);
    const entry = store?.files.get(value);
    if (!entry || !store) return fault('FILE_ID_INVALID', 'Unknown MaidBox file ID; obtain a fresh media snapshot');
    store.files.delete(value);
    store.files.set(value, entry);
    return entry.file;
  }
  const native = ref(value, scope);
  if (native instanceof Api.Photo || native instanceof Api.Document) return { value: native };
  if (native instanceof Api.MessageService) return null;
  if (!(native instanceof Api.Message)) return fault('INVALID_REF', 'Expected a message or a native media reference');
  const file = fileFromMessage(native);
  return file ? { value: file, origin: { peer: native.peerId, id: native.id } } : null;
}

export async function inputCachedPhoto(value: unknown, scope: CallScope): Promise<Api.InputPhoto | null> {
  if (value && typeof value === 'object' && '_type' in value && value._type === 'LocalMedia') return null;
  const source = await resolveMedia(value, scope);
  if (source && ('profile' in source || source.thumbnail)) return fault('FILE_ID_INVALID', 'A thumbnail cannot be used as its parent photo');
  const file = source?.value;
  if (!(file instanceof Api.Photo)) return fault('FILE_ID_INVALID', 'Expected a cached photo');
  return new Api.InputPhoto({ id: file.id, accessHash: file.accessHash, fileReference: file.fileReference });
}

export function fileReferenceExpired(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('errorMessage' in error)) return false;
  return typeof error.errorMessage === 'string' && /^(?:FILE_REFERENCE_(?:\d+_)?(?:EXPIRED|INVALID)|FILEREF_UPGRADE_NEEDED)$/.test(error.errorMessage);
}

export async function refreshMedia(file: FileSource, scope: CallScope): Promise<FileSource> {
  if (!file.origin) return file;
  file.value = await fileAtOrigin(file.origin, mediaKey(file.value), scope);
  return file;
}

export function fileName(file: TransferSource): string {
  if ('profile' in file) return `profile_${file.profile.photoId}_${file.big ? 'big' : 'small'}.jpg`;
  const value = file.value;
  if (file.thumbnail) return `thumbnail_${value.id}.jpg`;
  if (value instanceof Api.Photo) return `photo_${value.id}.jpg`;
  const name = value.attributes.find(a => a instanceof Api.DocumentAttributeFilename)?.fileName;
  const safeName = name?.split(/[\\/]/u).at(-1)?.replace(/[\0-\x1f\x7f]/gu, '_').slice(0, 60);
  const extension = utils.getExtension(value).replace(/^\./, '');
  return safeName && safeName !== '.' && safeName !== '..' ? safeName : `document_${value.id}.${extension || 'bin'}`;
}

export function downloadLocation(file: TransferSource) {
  if ('profile' in file) return {
    size: null, data: undefined, dcId: file.profile.dcId,
    location: new Api.InputPeerPhotoFileLocation({ peer: file.peer, photoId: file.profile.photoId, big: file.big }),
  };
  const { value, thumbnail } = file;
  const sizes = value instanceof Api.Photo ? value.sizes : value.thumbs ?? [];
  const candidates = sizes.filter(v => v instanceof Api.PhotoSize || v instanceof Api.PhotoSizeProgressive || v instanceof Api.PhotoCachedSize);
  const sizeOf = (v: (typeof candidates)[number]) => v instanceof Api.PhotoCachedSize ? v.bytes.length :
    v instanceof Api.PhotoSizeProgressive ? Math.max(0, ...v.sizes) : v.size;
  const thumb = thumbnail ? candidates.find(v => v.type === thumbnail) : value instanceof Api.Photo ?
    candidates.reduce<(typeof candidates)[number] | undefined>((best, v) => !best || v.w * v.h >= best.w * best.h ? v : best, undefined) : undefined;
  if ((thumbnail || value instanceof Api.Photo) && !thumb) return fault('FILE_ID_INVALID', 'This photo size is unavailable');
  const { id, accessHash, fileReference, dcId } = value;
  const args = { id, accessHash, fileReference, thumbSize: thumb?.type ?? '' };
  const size = thumb ? sizeOf(thumb) : value instanceof Api.Document ? value.size.toJSNumber() : 0;
  return {
    size: Number.isSafeInteger(size) && size > 0 ? size : null,
    data: thumb instanceof Api.PhotoCachedSize ? thumb.bytes : undefined,
    location: value instanceof Api.Photo ? new Api.InputPhotoFileLocation(args) : new Api.InputDocumentFileLocation(args),
    dcId,
  };
}
