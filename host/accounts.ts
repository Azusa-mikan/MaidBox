import { Api, helpers } from 'teleproto';
import { fault, invalid, invokeNative, peer, plain, snapshotChat, text, type CallScope, type Fields } from './api';
import { optionalBool, optionalInt, optionalText, snapshotUser, userPeer } from './accounts-shared';
import { inputCachedPhoto } from './media-ids';
import { uploadMediaFile } from './media-transfer';

export { get_chat_photos, get_chat_photos_count } from './accounts-photos';
export {
  approve_all_chat_join_requests, approve_chat_join_request, create_chat_invite_link,
  decline_all_chat_join_requests, decline_chat_join_request, delete_chat_admin_invite_links,
  delete_chat_invite_link, edit_chat_invite_link, export_chat_invite_link,
  get_chat_admin_invite_links, get_chat_admin_invite_links_count, get_chat_admins_with_invite_links,
  get_chat_invite_link, get_chat_invite_link_joiners, get_chat_invite_link_joiners_count,
  get_chat_join_requests, revoke_chat_invite_link,
} from './accounts-invites';

function requiredUser(value: Api.TypeUser | undefined, s: CallScope): Fields {
  return snapshotUser(value, s) ?? fault('INVALID_RESULT', 'Telegram did not return a user');
}

function structured(value: unknown, tag: string, fields: string[]): Fields {
  const item = plain(value);
  if (item._type !== tag || Object.keys(item).some(key => key !== '_type' && !fields.includes(key))) {
    invalid(`Expected ${tag}`);
  }
  return item;
}

export async function get_users(p: Fields, s: CallScope) {
  const many = Array.isArray(p.user_ids);
  const targets = (Array.isArray(p.user_ids) ? p.user_ids : [p.user_ids]).map(value => peer(value, s));
  if (!targets.length) return [];
  const id = await Promise.all(targets.map(async target => userPeer(await s.client.getInputEntity(target))));
  const users = await invokeNative(new Api.users.GetUsers({id}), s);
  return many ? users.map(user => snapshotUser(user, s)) : snapshotUser(users[0], s);
}

export async function get_common_chats(p: Fields, s: CallScope) {
  const user = userPeer(await s.client.getInputEntity(peer(p.user_id, s)));
  const result = await invokeNative(new Api.messages.GetCommonChats({userId: user, maxId: helpers.returnBigInt('0'), limit: 100}), s);
  return result.chats.flatMap(chat => {
    const item = snapshotChat(chat, s);
    return item ? [item] : [];
  });
}

export async function set_username(p: Fields, s: CallScope) {
  const username = p.username == null ? '' : text(p.username);
  return Boolean(await invokeNative(new Api.account.UpdateUsername({username}), s));
}

export async function update_profile(p: Fields, s: CallScope) {
  const firstName = optionalText(p.first_name);
  const lastName = optionalText(p.last_name);
  const about = optionalText(p.bio);
  return Boolean(await invokeNative(new Api.account.UpdateProfile({firstName, lastName, about}), s));
}

export async function set_profile_photo(p: Fields, s: CallScope, id: string) {
  if ((p.photo === undefined) === (p.video === undefined)) invalid('Specify exactly one of photo or video');
  const file = await uploadMediaFile(p.photo ?? p.video, s, id, false);
  return Boolean(await invokeNative(new Api.photos.UploadProfilePhoto(p.photo === undefined ? {video: file} : {file}), s));
}

export async function delete_profile_photos(p: Fields, s: CallScope) {
  const ids = (Array.isArray(p.photo_ids) ? p.photo_ids : [p.photo_ids]).map(text);
  if (!ids.length) return false;
  const photos = await Promise.all(ids.map(async id => await inputCachedPhoto(id, s) ?? fault('FILE_ID_INVALID', 'Expected a photo file ID')));
  return (await invokeNative(new Api.photos.DeletePhotos({id: photos}), s)).length > 0;
}

export async function get_default_emoji_statuses(_p: Fields, s: CallScope) {
  const result = await invokeNative(new Api.account.GetDefaultEmojiStatuses({hash: helpers.returnBigInt('0')}), s);
  if (!(result instanceof Api.account.EmojiStatuses)) return [];
  return result.statuses.flatMap(status => status instanceof Api.EmojiStatus || status instanceof Api.EmojiStatusCollectible
    ? [{_type: 'EmojiStatus', custom_emoji_id: status.documentId.toString(), until_date: status.until ?? null}]
    : []);
}

export async function set_emoji_status(p: Fields, s: CallScope) {
  let emojiStatus: Api.TypeEmojiStatus;
  if (p.emoji_status == null) emojiStatus = new Api.EmojiStatusEmpty();
  else {
    const status = structured(p.emoji_status, 'EmojiStatus', ['custom_emoji_id', 'until_date']);
    const id = text(status.custom_emoji_id);
    if (!/^[1-9][0-9]{0,18}$/.test(id) || BigInt(id) > 0x7fffffffffffffffn) invalid('Invalid custom emoji ID');
    emojiStatus = new Api.EmojiStatus({documentId: helpers.returnBigInt(id), until: optionalInt(status.until_date)});
  }
  return invokeNative(new Api.account.UpdateEmojiStatus({emojiStatus}), s);
}

export async function add_contact(p: Fields, s: CallScope) {
  const result = await invokeNative(new Api.contacts.AddContact({id: peer(p.user_id, s),
    firstName: text(p.first_name), lastName: optionalText(p.last_name) ?? '', phone: optionalText(p.phone_number) ?? '',
    addPhonePrivacyException: optionalBool(p.share_phone_number),
  }), s);
  return requiredUser('users' in result ? result.users[0] : undefined, s);
}

export async function delete_contacts(p: Fields, s: CallScope) {
  const many = Array.isArray(p.user_ids);
  const targets = (Array.isArray(p.user_ids) ? p.user_ids : [p.user_ids]).map(value => peer(value, s));
  if (!targets.length) return null;
  const id = await Promise.all(targets.map(async target => userPeer(await s.client.getInputEntity(target))));
  const result = await invokeNative(new Api.contacts.DeleteContacts({id}), s);
  if (!('updates' in result) || !result.updates.length) return null;
  return many ? result.users.map(user => snapshotUser(user, s)) : snapshotUser(result.users[0], s);
}

async function contacts(s: CallScope): Promise<Api.contacts.Contacts | null> {
  const result = await invokeNative(new Api.contacts.GetContacts({hash: helpers.returnBigInt('0')}), s);
  return result instanceof Api.contacts.Contacts ? result : null;
}

export async function get_contacts(_p: Fields, s: CallScope) {
  return (await contacts(s))?.users.map(user => snapshotUser(user, s)) ?? [];
}

export async function get_contacts_count(_p: Fields, s: CallScope) {
  return (await contacts(s))?.contacts.length ?? 0;
}

export async function import_contacts(p: Fields, s: CallScope) {
  if (!Array.isArray(p.contacts)) return invalid('Expected a list of InputPhoneContact');
  const contacts = p.contacts.map((value, clientId) => {
    const entry = structured(value, 'InputPhoneContact', ['phone', 'first_name', 'last_name']);
    const phone = text(entry.phone).replace(/^\++|\++$/g, '');
    if (!phone.trim()) invalid('Expected a contact phone number');
    return new Api.InputPhoneContact({phone: `+${phone}`, firstName: text(entry.first_name), lastName: optionalText(entry.last_name) ?? '',
      clientId: helpers.returnBigInt(String(clientId))});
  });
  const result = await invokeNative(new Api.contacts.ImportContacts({contacts}), s);
  return {
    _type: 'ImportedContacts',
    imported: result.imported.map(row => ({_type: 'ImportedContact', user_id: row.userId.toString(), client_id: row.clientId.toString()})),
    popular_invites: result.popularInvites.map(row => ({_type: 'PopularContact', client_id: row.clientId.toString(), importers: row.importers})),
    retry_contacts: result.retryContacts.map(id => id.toString()),
    users: result.users.flatMap(user => {
      const item = snapshotUser(user, s);
      return item ? [item] : [];
    }),
  };
}
