import { Api, utils } from 'teleproto';
import { bool, fault, invalid, peer, plain, requireActive, snapshotChat, snapshotEntity, snapshotMessage, type CallScope, type Fields } from './api';

export type ChannelPeer = Api.InputPeerChannel | Api.InputPeerChannelFromMessage;
type UserPeer = Api.InputPeerUser | Api.InputPeerUserFromMessage | Api.InputPeerSelf;
type ChatPeer = Api.InputPeerChat | ChannelPeer;
type Participant = Api.TypeChatParticipant | Api.TypeChannelParticipant;
type Entities = {users: Api.TypeUser[]; chats: Api.TypeChat[]};

export async function input(value: unknown, s: CallScope): Promise<Api.TypeInputPeer> {
  const result = await s.client.getInputEntity(peer(value, s));
  requireActive(s);
  return result;
}

export function isChannel(p: Api.TypeInputPeer): p is ChannelPeer {
  return p instanceof Api.InputPeerChannel || p instanceof Api.InputPeerChannelFromMessage;
}

export function isUser(p: Api.TypeInputPeer): p is UserPeer {
  return p instanceof Api.InputPeerUser || p instanceof Api.InputPeerUserFromMessage || p instanceof Api.InputPeerSelf;
}

export function chatPeerId(p: ChatPeer): string {
  return p instanceof Api.InputPeerChat ? utils.getPeerId(p)
    : utils.getPeerId(new Api.PeerChannel({channelId: p.channelId}));
}

export async function chatPeer(value: unknown, s: CallScope): Promise<ChatPeer> {
  const p = await input(value, s);
  if (p instanceof Api.InputPeerChat || isChannel(p)) return p;
  return invalid('Expected a group, supergroup or channel');
}

export async function channelPeer(value: unknown, s: CallScope): Promise<ChannelPeer> {
  const p = await input(value, s);
  return isChannel(p) ? p : invalid('Expected a supergroup or channel');
}

export function userPeer(p: Api.TypeInputPeer): UserPeer {
  return isUser(p) ? p : invalid('Expected a user');
}

export function optionalBool(value: unknown, fallback = false): boolean {
  return value == null ? fallback : bool(value);
}

export function structured(value: unknown, type: string, keys: readonly string[]): Fields {
  const p = plain(value);
  if (p._type !== type || Object.keys(p).some(key => key !== '_type' && !keys.includes(key)))
    invalid(`Invalid ${type} fields`);
  return p;
}

const permissionNames = ['can_send_messages', 'can_send_media_messages', 'can_send_other_messages', 'can_add_web_page_previews',
  'can_send_polls', 'can_change_info', 'can_invite_users', 'can_pin_messages'] as const;

export function bannedRights(value: unknown, untilDate: number): Api.ChatBannedRights {
  const p = structured(value, 'ChatPermissions', permissionNames);
  const sendMessages = !optionalBool(p.can_send_messages), sendMedia = !optionalBool(p.can_send_media_messages);
  const sendOther = !optionalBool(p.can_send_other_messages);
  return new Api.ChatBannedRights({untilDate, sendMessages, sendPlain: sendMessages, sendMedia,
    sendPhotos: sendMedia, sendVideos: sendMedia, sendRoundvideos: sendMedia,
    sendAudios: sendMedia, sendVoices: sendMedia, sendDocs: sendMedia,
    sendStickers: sendOther, sendGifs: sendOther, sendGames: sendOther, sendInline: sendOther,
    embedLinks: !optionalBool(p.can_add_web_page_previews), sendPolls: !optionalBool(p.can_send_polls),
    changeInfo: !optionalBool(p.can_change_info), inviteUsers: !optionalBool(p.can_invite_users), pinMessages: !optionalBool(p.can_pin_messages)});
}

export function snapshotPermissions(r: Api.ChatBannedRights): Fields {
  return {_type: 'ChatPermissions', can_send_messages: !(r.sendMessages || r.sendPlain),
    can_send_media_messages: !(r.sendMedia || r.sendPhotos && r.sendVideos && r.sendRoundvideos && r.sendAudios && r.sendVoices && r.sendDocs),
    can_send_other_messages: !(r.sendStickers && r.sendGifs && r.sendGames && r.sendInline),
    can_add_web_page_previews: !r.embedLinks, can_send_polls: !r.sendPolls,
    can_change_info: !r.changeInfo, can_invite_users: !r.inviteUsers, can_pin_messages: !r.pinMessages};
}

const privileges = {can_manage_chat: 'other', can_delete_messages: 'deleteMessages', can_manage_video_chats: 'manageCall',
  can_restrict_members: 'banUsers', can_promote_members: 'addAdmins', can_change_info: 'changeInfo',
  can_post_messages: 'postMessages', can_edit_messages: 'editMessages', can_invite_users: 'inviteUsers',
  can_pin_messages: 'pinMessages', is_anonymous: 'anonymous'} as const;

export function adminRights(value: unknown): Api.ChatAdminRights {
  const p = value == null ? {can_manage_chat: true} : structured(value, 'ChatPrivileges', Object.keys(privileges));
  const flags = Object.fromEntries(Object.entries(privileges).map(([key, field]) => [field, optionalBool(p[key], key === 'can_manage_chat')]));
  return new Api.ChatAdminRights(flags);
}

function snapshotPrivileges(rights: Api.ChatAdminRights): Fields {
  return {_type: 'ChatPrivileges', ...Object.fromEntries(Object.entries(privileges).map(([key, field]) => [key, Boolean(rights[field])]))};
}

export type EntityMap = Map<string, Api.TypeUser | Api.TypeChat>;

export function entityMap(r: Entities): EntityMap {
  const entities: EntityMap = new Map();
  for (const u of r.users) if (u instanceof Api.User) entities.set(utils.getPeerId(u), u);
  for (const c of r.chats) if (!(c instanceof Api.ChatEmpty)) entities.set(utils.getPeerId(c), c);
  return entities;
}

export function snapshotMember(m: Participant, entities: EntityMap, s: CallScope): Fields {
  const user = (id: {toString(): string} | undefined) => id == null ? null : snapshotEntity(entities.get(id.toString()), s);
  const base = {_type: 'ChatMember'};
  if (m instanceof Api.ChannelParticipantBanned || m instanceof Api.ChannelParticipantLeft) {
    const entity = entities.get(utils.getPeerId(m.peer));
    const target = m.peer instanceof Api.PeerUser ? {user: snapshotEntity(entity, s)} : {chat: snapshotChat(entity, s)};
    if (m instanceof Api.ChannelParticipantLeft) return {...base, ...target, status: 'left'};
    return {...base, ...target, status: m.bannedRights.viewMessages ? 'banned' : 'restricted',
      joined_date: m.date || null, until_date: m.bannedRights.untilDate || null, is_member: !m.left,
      restricted_by: user(m.kickedBy), permissions: snapshotPermissions(m.bannedRights)};
  }
  const owner = {...base, user: user(m.userId), custom_title: m.rank ?? null};
  if (m instanceof Api.ChatParticipantCreator) return {...owner, status: 'owner'};
  if (m instanceof Api.ChannelParticipantCreator) return {...owner, status: 'owner', privileges: snapshotPrivileges(m.adminRights)};
  const joined = {...owner, joined_date: m.date || null, invited_by: 'inviterId' in m ? user(m.inviterId) : null};
  if (m instanceof Api.ChatParticipantAdmin) return {...joined, status: 'administrator'};
  if (m instanceof Api.ChannelParticipantAdmin) return {...joined, status: 'administrator',
    can_be_edited: Boolean(m.canEdit), promoted_by: user(m.promotedBy), privileges: snapshotPrivileges(m.adminRights)};
  return {...joined, status: 'member'};
}

export function chatSnapshot(value: unknown, s: CallScope): Fields {
  const chat = snapshotChat(value, s);
  if (!chat) return fault('INVALID_RESULT', 'Telegram did not return the requested chat');
  if (value instanceof Api.Chat && value.migratedTo instanceof Api.InputChannel)
    chat.migrated_to_chat_id = utils.getPeerId(new Api.PeerChannel({channelId: value.migratedTo.channelId}));
  if ((value instanceof Api.Chat || value instanceof Api.Channel) && value.defaultBannedRights)
    chat.permissions = snapshotPermissions(value.defaultBannedRights);
  return chat;
}

export function messageSnapshot(value: Api.TypeMessage | undefined, entities: EntityMap, s: CallScope): Fields | null {
  if (!(value instanceof Api.Message || value instanceof Api.MessageService)) return null;
  requireActive(s);
  value._finishInit(s.client, entities, undefined);
  return snapshotMessage(value, s);
}

export function updateMessage(r: Api.TypeUpdates, s: CallScope): Fields | null {
  if (!('chats' in r)) return null;
  for (const u of r.updates) {
    if ((u instanceof Api.UpdateNewMessage || u instanceof Api.UpdateNewChannelMessage) &&
        (u.message instanceof Api.Message || u.message instanceof Api.MessageService))
      return messageSnapshot(u.message, entityMap(r), s);
  }
  return null;
}

export function updatedChat(r: Api.TypeUpdates, target: ChatPeer, s: CallScope): Fields {
  const id = chatPeerId(target);
  const value = 'chats' in r ? r.chats.find(c => !(c instanceof Api.ChatEmpty) && utils.getPeerId(c) === id) : undefined;
  return chatSnapshot(value, s);
}
