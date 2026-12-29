import { Api, helpers, utils } from 'teleproto';
import { bool, fault, integer, invalid, invokeNative, isMessage, page, rawResult, requireActive, snapshotEntity,
  snapshotPhoto, text, type CallScope, type Fields } from './api';
import { adminRights, bannedRights, optionalBool, channelPeer, chatPeer, chatPeerId, chatSnapshot, entityMap, input, userPeer,
  isChannel, isUser, messageSnapshot, snapshotMember, updatedChat, updateMessage } from './chats-models';
import { inputCachedPhoto } from './media-ids';
import { uploadMediaFile } from './media-transfer';

export { get_chat_event_log } from './chats-events';

// An invite hash is accepted only in an invite URL, never resolved as a username.
const inviteURL = /^(?:https?:\/\/)?(?:www\.)?t(?:elegram)?\.(?:org|me|dog)\/(?:joinchat\/|\+)([A-Za-z\d_-]+)\/?$/i;
const zero = helpers.returnBigInt(0);

export async function add_chat_members(p: Fields, s: CallScope) {
  const forwardLimit = p.forward_limit == null ? 100 : integer(p.forward_limit, 0);
  const ids = Array.isArray(p.user_ids) ? p.user_ids : [p.user_ids];
  if (!ids.length) return invalid('Provide at least one user');
  const chat = await chatPeer(p.chat_id, s);
  const users: Api.TypeInputPeer[] = [];
  for (const id of ids) users.push(userPeer(await input(id, s)));
  if (isChannel(chat)) {
    const r = await invokeNative(new Api.channels.InviteToChannel({channel: chat, users}), s);
    return r.missingInvitees.length === 0;
  }
  let complete = true;
  for (const userId of users) {
    const r = await invokeNative(new Api.messages.AddChatUser({chatId: chat.chatId, userId, fwdLimit: forwardLimit}), s);
    if (r.missingInvitees.length) complete = false;
  }
  return complete;
}

async function setFolder(p: Fields, s: CallScope, folderId: 0 | 1) {
  const ids = Array.isArray(p.chat_ids) ? p.chat_ids : [p.chat_ids];
  if (!ids.length) return invalid('Provide at least one chat');
  const folderPeers: Api.InputFolderPeer[] = [];
  for (const id of ids) folderPeers.push(new Api.InputFolderPeer({peer: await input(id, s), folderId}));
  await invokeNative(new Api.folders.EditPeerFolders({folderPeers}), s);
  return true;
}

export async function archive_chats(p: Fields, s: CallScope) { return setFolder(p, s, 1); }
export async function unarchive_chats(p: Fields, s: CallScope) { return setFolder(p, s, 0); }

export async function ban_chat_member(p: Fields, s: CallScope) {
  const untilDate = p.until_date == null ? 0 : integer(p.until_date, 0);
  const chat = await chatPeer(p.chat_id, s);
  const participant = await input(p.user_id, s);
  const r = chat instanceof Api.InputPeerChat
    ? await invokeNative(new Api.messages.DeleteChatUser({chatId: chat.chatId, userId: userPeer(participant)}), s)
    : await invokeNative(new Api.channels.EditBanned({channel: chat, participant,
      bannedRights: new Api.ChatBannedRights({untilDate, viewMessages: true, sendMessages: true, sendMedia: true,
        sendStickers: true, sendGifs: true, sendGames: true, sendInline: true, embedLinks: true})}), s);
  return updateMessage(r, s) ?? true;
}

export async function unban_chat_member(p: Fields, s: CallScope) {
  const channel = await channelPeer(p.chat_id, s), participant = await input(p.user_id, s);
  await invokeNative(new Api.channels.EditBanned({channel, participant, bannedRights: new Api.ChatBannedRights({untilDate: 0})}), s);
  return true;
}

export async function restrict_chat_member(p: Fields, s: CallScope) {
  const rights = bannedRights(p.permissions, p.until_date == null ? 0 : integer(p.until_date, 0));
  const channel = await channelPeer(p.chat_id, s), participant = await input(p.user_id, s);
  return updatedChat(await invokeNative(new Api.channels.EditBanned({channel, participant, bannedRights: rights}), s), channel, s);
}

async function createChannel(p: Fields, s: CallScope, megagroup: boolean) {
  const r = await invokeNative(new Api.channels.CreateChannel({title: text(p.title),
    about: p.description == null ? '' : text(p.description), megagroup, broadcast: !megagroup}), s);
  return chatSnapshot('chats' in r ? r.chats.find(chat => chat instanceof Api.Channel) : undefined, s);
}

export async function create_channel(p: Fields, s: CallScope) { return createChannel(p, s, false); }
export async function create_supergroup(p: Fields, s: CallScope) { return createChannel(p, s, true); }

export async function create_group(p: Fields, s: CallScope) {
  const title = text(p.title);
  const users: Api.TypeInputPeer[] = [];
  for (const id of Array.isArray(p.users) ? p.users : [p.users]) users.push(userPeer(await input(id, s)));
  const {updates} = await invokeNative(new Api.messages.CreateChat({title, users}), s);
  s.client._entityCache.add(updates);
  return chatSnapshot('chats' in updates ? updates.chats.find(chat => chat instanceof Api.Chat) : undefined, s);
}

export async function delete_channel(p: Fields, s: CallScope) {
  const channel = await channelPeer(p.chat_id, s);
  await invokeNative(new Api.channels.DeleteChannel({channel}), s);
  return true;
}

export async function delete_supergroup(p: Fields, s: CallScope) { return delete_channel(p, s); }

export async function delete_user_history(p: Fields, s: CallScope) {
  const channel = await channelPeer(p.chat_id, s), participant = await input(p.user_id, s);
  const r = await invokeNative(new Api.channels.DeleteParticipantHistory({channel, participant}), s);
  return r.ptsCount > 0;
}

export async function delete_chat_photo(p: Fields, s: CallScope) {
  const chat = await chatPeer(p.chat_id, s), photo = new Api.InputChatPhotoEmpty();
  await invokeNative(isChannel(chat) ? new Api.channels.EditPhoto({channel: chat, photo})
    : new Api.messages.EditChatPhoto({chatId: chat.chatId, photo}), s);
  return true;
}

export async function set_chat_photo(p: Fields, s: CallScope, id: string) {
  const start = p.video_start_ts;
  if (p.photo == null && p.video == null) return invalid('Provide a photo or video');
  if (start != null && (p.video == null || typeof start !== 'number' || !Number.isFinite(start) || start < 0))
    return invalid('Invalid video start timestamp');
  const chat = await chatPeer(p.chat_id, s);
  let photo: Api.InputChatPhoto | Api.InputChatUploadedPhoto;
  const cached = p.photo == null ? null : await inputCachedPhoto(p.photo, s);
  if (cached) {
    if (p.video != null) return invalid('A cached photo cannot be combined with a video');
    photo = new Api.InputChatPhoto({id: cached});
  } else {
    const file = p.photo == null ? undefined : await uploadMediaFile(p.photo, s, id, false);
    const video = p.video == null ? undefined : await uploadMediaFile(p.video, s, id, false);
    photo = new Api.InputChatUploadedPhoto({file, video, videoStartTs: typeof start === 'number' ? start : undefined});
  }
  await invokeNative(isChannel(chat) ? new Api.channels.EditPhoto({channel: chat, photo})
    : new Api.messages.EditChatPhoto({chatId: chat.chatId, photo}), s);
  return true;
}

function availableReactions(r: Api.TypeChatReactions | undefined): Fields | null {
  if (r instanceof Api.ChatReactionsAll) return {_type: 'ChatReactions', all_are_enabled: true, allow_custom_emoji: Boolean(r.allowCustom)};
  if (!(r instanceof Api.ChatReactionsSome)) return null;
  const reactions: Fields[] = [];
  for (const v of r.reactions) {
    if (v instanceof Api.ReactionEmoji) reactions.push({_type: 'Reaction', emoji: v.emoticon});
    if (v instanceof Api.ReactionCustomEmoji) reactions.push({_type: 'Reaction', custom_emoji_id: v.documentId.toString()});
  }
  return {_type: 'ChatReactions', reactions};
}

async function pinnedMessage(target: Api.TypeInputPeer, targetId: string, id: number | undefined, s: CallScope): Promise<Fields | null> {
  if (!id) return null;
  const ids = [new Api.InputMessageID({id})];
  const r = await invokeNative(isChannel(target) ? new Api.channels.GetMessages({channel: target, id: ids})
    : new Api.messages.GetMessages({id: ids}), s);
  if (!('messages' in r)) return null;
  const message = r.messages.find(m => isMessage(m) && m.id === id && utils.getPeerId(m.peerId) === targetId);
  return messageSnapshot(message, entityMap(r), s);
}

export async function get_chat(p: Fields, s: CallScope) {
  const hash = typeof p.chat_id === 'string' ? inviteURL.exec(p.chat_id)?.[1] : undefined;
  let target: Api.TypeInputPeer;
  if (hash) {
    const invite = await invokeNative(new Api.messages.CheckChatInvite({hash}), s);
    if (invite instanceof Api.ChatInvite) return {_type: 'ChatPreview', title: invite.title,
      type: invite.broadcast ? 'channel' : invite.channel || invite.megagroup ? 'supergroup' : 'group',
      members_count: invite.participantsCount, photo: invite.photo instanceof Api.Photo ? snapshotPhoto(invite.photo, s) : null,
      members: invite.participants?.length ? invite.participants.flatMap(u => snapshotEntity(u, s) ?? []) : null};
    requireActive(s);
    target = await s.client.getInputEntity(invite.chat);
    requireActive(s);
  } else target = await input(p.chat_id, s);

  if (isUser(target)) {
    const r = await invokeNative(new Api.users.GetFullUser({id: target}), s);
    const chat = chatSnapshot(r.users.find(u => u.id.equals(r.fullUser.id)), s);
    return {...chat, bio: r.fullUser.about ?? null, pinned_message: await pinnedMessage(target, r.fullUser.id.toString(), r.fullUser.pinnedMsgId, s)};
  }
  if (!(target instanceof Api.InputPeerChat || isChannel(target))) return invalid('Invalid chat peer');
  const r = target instanceof Api.InputPeerChat ? await invokeNative(new Api.messages.GetFullChat({chatId: target.chatId}), s)
    : await invokeNative(new Api.channels.GetFullChannel({channel: target}), s);
  const full = r.fullChat, entities = entityMap(r);
  if (!(full instanceof Api.ChatFull || full instanceof Api.ChannelFull))
    return fault('INVALID_RESULT', 'Telegram returned an unexpected chat type');
  const targetId = chatPeerId(target);
  const chat = chatSnapshot(entities.get(targetId), s);
  const membersCount = full instanceof Api.ChatFull ? (full.participants instanceof Api.ChatParticipants ? full.participants.participants.length : chat.members_count)
    : full.participantsCount ?? chat.members_count;
  if (full instanceof Api.ChannelFull) {
    chat.can_set_sticker_set = Boolean(full.canSetStickers);
    chat.sticker_set_name = full.stickerset?.shortName ?? null;
    if (full.linkedChatId) {
      const linked = entities.get(utils.getPeerId(new Api.PeerChannel({channelId: full.linkedChatId})));
      if (linked) chat.linked_chat = chatSnapshot(linked, s);
    }
  }
  if ('defaultSendAs' in full && full.defaultSendAs) {
    const from = entities.get(utils.getPeerId(full.defaultSendAs));
    if (from) chat.send_as_chat = chatSnapshot(from, s);
  }
  return {...chat, members_count: membersCount ?? null, description: full.about || null,
    invite_link: full.exportedInvite instanceof Api.ChatInviteExported ? full.exportedInvite.link : null,
    available_reactions: availableReactions(full.availableReactions), pinned_message: await pinnedMessage(target, targetId, full.pinnedMsgId, s)};
}

export async function get_chat_member(p: Fields, s: CallScope) {
  const chat = await chatPeer(p.chat_id, s), user = await input(p.user_id, s);
  if (isChannel(chat)) {
    const r = await invokeNative(new Api.channels.GetParticipant({channel: chat, participant: user}), s);
    return snapshotMember(r.participant, entityMap(r), s);
  }
  if (!isUser(user)) return invalid('Expected a user');
  const r = await invokeNative(new Api.messages.GetFullChat({chatId: chat.chatId}), s);
  if (!(r.fullChat instanceof Api.ChatFull && r.fullChat.participants instanceof Api.ChatParticipants))
    return fault('USER_NOT_PARTICIPANT', 'Member not found');
  const id = user instanceof Api.InputPeerSelf ? r.users.find(u => u instanceof Api.User && u.self)?.id : user.userId;
  const member = id && r.fullChat.participants.participants.find(m => m.userId.equals(id));
  return member ? snapshotMember(member, entityMap(r), s) : fault('USER_NOT_PARTICIPANT', 'Member not found');
}

function participantFilter(kind: unknown, q: string): Api.TypeChannelParticipantsFilter {
  switch (kind ?? 'search') {
    case 'search': return new Api.ChannelParticipantsSearch({q});
    case 'restricted': return new Api.ChannelParticipantsBanned({q});
    case 'banned': return new Api.ChannelParticipantsKicked({q});
    case 'bots': return new Api.ChannelParticipantsBots();
    case 'recent': return new Api.ChannelParticipantsRecent();
    case 'administrators': return new Api.ChannelParticipantsAdmins();
    default: return invalid('Unknown chat member filter');
  }
}

export async function get_chat_members(p: Fields, s: CallScope) {
  return page(p, s, async function* () {
    const query = p.query == null ? '' : text(p.query);
    const filter = participantFilter(p.filter, query);
    const chat = await chatPeer(p.chat_id, s);
    let remaining = p.limit == null ? Infinity : integer(p.limit, 0, Number.MAX_SAFE_INTEGER) || Infinity;
    if (chat instanceof Api.InputPeerChat) {
      const r = await invokeNative(new Api.messages.GetFullChat({chatId: chat.chatId}), s);
      if (!(r.fullChat instanceof Api.ChatFull && r.fullChat.participants instanceof Api.ChatParticipants)) return;
      // Basic-group rosters have no per-member bans or restrictions to report.
      if (filter instanceof Api.ChannelParticipantsKicked || filter instanceof Api.ChannelParticipantsBanned) return;
      const entities = entityMap(r);
      const search = query.trim().toLowerCase();
      const byUsername = search.startsWith('@');
      const name = byUsername ? search.slice(1) : search;
      const adminsOnly = filter instanceof Api.ChannelParticipantsAdmins;
      const botsOnly = filter instanceof Api.ChannelParticipantsBots;
      for (const member of r.fullChat.participants.participants) {
        if (adminsOnly && !(member instanceof Api.ChatParticipantAdmin || member instanceof Api.ChatParticipantCreator)) continue;
        if (botsOnly || search) {
          const user = entities.get(member.userId.toString());
          if (!(user instanceof Api.User) || (botsOnly && !user.bot)) continue;
          if (search && !(name && user.username?.toLowerCase().includes(name)) &&
              (byUsername || !utils.getDisplayName(user).toLowerCase().includes(search))) continue;
        }
        yield {member, entities};
        if (--remaining === 0) return;
      }
      return;
    }
    let offset = 0;
    while (remaining > 0) {
      const r = await invokeNative(new Api.channels.GetParticipants({channel: chat, filter, offset,
        limit: Math.min(remaining, 200), hash: zero}), s);
      if (!(r instanceof Api.channels.ChannelParticipants) || r.participants.length === 0) return;
      const entities = entityMap(r);
      for (const member of r.participants) {
        yield {member, entities};
        if (--remaining === 0) return;
      }
      offset += r.participants.length;
      if (offset >= r.count) return;
    }
  }, ({member, entities}) => snapshotMember(member, entities, s));
}

export async function get_chat_members_count(p: Fields, s: CallScope) {
  const chat = await chatPeer(p.chat_id, s);
  if (chat instanceof Api.InputPeerChat) {
    const r = await invokeNative(new Api.messages.GetChats({id: [chat.chatId]}), s);
    const found = r.chats.find(c => c instanceof Api.Chat && c.id.equals(chat.chatId));
    if (found instanceof Api.Chat) return found.participantsCount;
  } else {
    const r = await invokeNative(new Api.channels.GetFullChannel({channel: chat}), s);
    if (r.fullChat instanceof Api.ChannelFull) {
      if (r.fullChat.participantsCount != null) return r.fullChat.participantsCount;
      const c = r.chats.find(c => c instanceof Api.Channel && c.id.equals(r.fullChat.id));
      if (c instanceof Api.Channel && c.participantsCount != null) return c.participantsCount;
    }
  }
  return fault('PARTICIPANTS_COUNT_UNAVAILABLE', 'Telegram did not expose the member count');
}

export async function get_chat_online_count(p: Fields, s: CallScope) {
  return (await invokeNative(new Api.messages.GetOnlines({peer: await input(p.chat_id, s)}), s)).onlines;
}

export async function get_dialogs(p: Fields, s: CallScope) {
  return page(p, s, async function* () {
    let remaining = p.limit == null ? Infinity : integer(p.limit, 0, Number.MAX_SAFE_INTEGER) || Infinity;
    let offsetPeer: Api.TypeInputPeer = new Api.InputPeerEmpty(), offsetId = 0, offsetDate = 0;
    let excludePinned = false, lastOffset: string | undefined;
    const seen = new Set<string>();
    while (remaining > 0) {
      const limit = Math.min(remaining, 100);
      const r = await invokeNative(new Api.messages.GetDialogs({offsetDate, offsetId, offsetPeer, limit, hash: zero, excludePinned}), s);
      if (r instanceof Api.messages.DialogsNotModified) return;
      const entities = entityMap(r), messages = new Map<string, Api.Message | Api.MessageService>();
      for (const m of r.messages) if (isMessage(m)) messages.set(`${utils.getPeerId(m.peerId)}:${m.id}`, m);
      let last: {d: Api.Dialog; peerId: string; message?: Api.Message | Api.MessageService} | undefined;
      for (const d of r.dialogs) {
        if (!(d instanceof Api.Dialog)) continue;
        const peerId = utils.getPeerId(d.peer), message = messages.get(`${peerId}:${d.topMessage}`);
        last = {d, peerId, message};
        if (seen.has(peerId)) continue;
        const entity = entities.get(peerId);
        if (!entity) continue;
        seen.add(peerId);
        yield {d, entity, message, entities};
        if (--remaining === 0) return;
      }
      if (!(r instanceof Api.messages.DialogsSlice) || r.dialogs.length < limit) return;
      if (!last) {
        if (excludePinned) return;
      } else {
        const key = `${last.peerId}:${last.d.topMessage}`;
        if (key === lastOffset) return;
        lastOffset = key;
        offsetId = last.d.topMessage;
        offsetDate = last.message?.date ?? 0;
        const entity = entities.get(last.peerId);
        offsetPeer = entity ? utils.getInputPeer(entity) : await s.client.getInputEntity(last.d.peer);
      }
      excludePinned = true;
    }
  }, ({d, entity, message, entities}) => ({_type: 'Dialog', chat: chatSnapshot(entity, s),
    top_message: messageSnapshot(message, entities, s), unread_messages_count: d.unreadCount,
    unread_mentions_count: d.unreadMentionsCount, unread_mark: Boolean(d.unreadMark), is_pinned: Boolean(d.pinned)}));
}

export async function get_dialogs_count(p: Fields, s: CallScope) {
  if (optionalBool(p.pinned_only)) {
    const r = await invokeNative(new Api.messages.GetPinnedDialogs({folderId: 0}), s);
    return r.dialogs.filter(d => d instanceof Api.Dialog && d.pinned).length;
  }
  const r = await invokeNative(new Api.messages.GetDialogs({offsetDate: 0, offsetId: 0,
    offsetPeer: new Api.InputPeerEmpty(), limit: 1, hash: zero}), s);
  return 'count' in r ? r.count : r.dialogs.filter(d => d instanceof Api.Dialog).length;
}

export async function get_nearby_chats(p: Fields, s: CallScope) {
  const coordinate = (value: unknown, max: number) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= max
    ? value : invalid('Invalid geographic coordinates');
  const geoPoint = new Api.InputGeoPoint({lat: coordinate(p.latitude, 90), long: coordinate(p.longitude, 180)});
  const r = await invokeNative(new Api.contacts.GetLocated({geoPoint}), s);
  if (!('chats' in r)) return [];
  const peers = new Map<string, number>();
  for (const u of r.updates) if (u instanceof Api.UpdatePeerLocated) {
    for (const v of u.peers) if (v instanceof Api.PeerLocated) peers.set(utils.getPeerId(v.peer), v.distance);
  }
  return r.chats.flatMap(chat => {
    if (chat instanceof Api.ChatEmpty) return [];
    const distance = peers.get(utils.getPeerId(chat));
    return distance === undefined ? [] : [{...chatSnapshot(chat, s), distance}];
  });
}

export async function get_send_as_chats(p: Fields, s: CallScope) {
  const target = await input(p.chat_id, s);
  const r = await invokeNative(new Api.channels.GetSendAs({peer: target}), s);
  const entities = entityMap(r);
  return r.peers.map(row => chatSnapshot(entities.get(utils.getPeerId(row.peer)), s));
}

export async function join_chat(p: Fields, s: CallScope) {
  const hash = typeof p.chat_id === 'string' ? inviteURL.exec(p.chat_id)?.[1] : undefined;
  const target = hash ? undefined : await channelPeer(p.chat_id, s);
  const r = hash ? await invokeNative(new Api.messages.ImportChatInvite({hash}), s)
    : await invokeNative(new Api.channels.JoinChannel({channel: target}), s);
  if (r instanceof Api.messages.ChatInviteJoinResultWebView)
    return fault('CHAT_JOIN_WEB_VIEW_REQUIRED', 'Telegram requires completing this join in its own app');
  const updates = r.updates;
  // The layer wraps joins, so Teleproto does not cache their peers as top-level updates.
  s.client._entityCache.add(updates);
  if (target) return updatedChat(updates, target, s);
  const chat = 'chats' in updates ? updates.chats.find(c => c instanceof Api.Chat || c instanceof Api.Channel) : undefined;
  return chatSnapshot(chat, s);
}

export async function leave_chat(p: Fields, s: CallScope) {
  const remove = optionalBool(p.delete);
  const chat = await chatPeer(p.chat_id, s);
  let r: Api.TypeUpdates;
  if (chat instanceof Api.InputPeerChat) {
    r = await invokeNative(new Api.messages.DeleteChatUser({chatId: chat.chatId, userId: new Api.InputPeerSelf()}), s);
    if (remove) {
      let offset: number;
      do {
        ({offset} = await invokeNative(new Api.messages.DeleteHistory({peer: chat, maxId: 0}), s));
      } while (offset > 0);
    }
  } else r = await invokeNative(new Api.channels.LeaveChannel({channel: chat}), s);
  return {_raw_kind: 'Updates', value: rawResult(r, 'Updates', s)};
}

export async function mark_chat_unread(p: Fields, s: CallScope) {
  return invokeNative(new Api.messages.MarkDialogUnread({peer: await input(p.chat_id, s), unread: true}), s);
}

export async function pin_chat_message(p: Fields, s: CallScope) {
  const id = integer(p.message_id, 1), silent = optionalBool(p.disable_notification), both = optionalBool(p.both_sides);
  const peer = await input(p.chat_id, s);
  const r = await invokeNative(new Api.messages.UpdatePinnedMessage({peer, id, silent, pmOneside: !both && isUser(peer)}), s);
  return updateMessage(r, s);
}

export async function unpin_chat_message(p: Fields, s: CallScope) {
  const id = p.message_id == null ? 0 : integer(p.message_id, 0);
  await invokeNative(new Api.messages.UpdatePinnedMessage({peer: await input(p.chat_id, s), id, unpin: true}), s);
  return true;
}

export async function unpin_all_chat_messages(p: Fields, s: CallScope) {
  const peer = await input(p.chat_id, s);
  let offset: number;
  do {
    ({offset} = await invokeNative(new Api.messages.UnpinAllMessages({peer}), s));
  } while (offset > 0);
  return true;
}

export async function promote_chat_member(p: Fields, s: CallScope) {
  const rights = adminRights(p.privileges);
  const channel = await channelPeer(p.chat_id, s), participant = await input(p.user_id, s);
  const userId = userPeer(participant);
  let rank = '';
  try {
    const r = await invokeNative(new Api.channels.GetParticipant({channel, participant}), s);
    if (r.participant instanceof Api.ChannelParticipantAdmin || r.participant instanceof Api.ChannelParticipantCreator)
      rank = r.participant.rank ?? '';
  } catch (e) {
    if (!(e && typeof e === 'object' && 'errorMessage' in e && e.errorMessage === 'USER_NOT_PARTICIPANT')) throw e;
  }
  await invokeNative(new Api.channels.EditAdmin({channel, userId, adminRights: rights, rank}), s);
  return true;
}

export async function set_administrator_title(p: Fields, s: CallScope) {
  const rank = text(p.title);
  const channel = await channelPeer(p.chat_id, s), participant = await input(p.user_id, s);
  const userId = userPeer(participant);
  const r = await invokeNative(new Api.channels.GetParticipant({channel, participant}), s);
  const member = r.participant;
  if (!(member instanceof Api.ChannelParticipantAdmin || member instanceof Api.ChannelParticipantCreator))
    return invalid('Only administrators and owners have custom titles');
  await invokeNative(new Api.channels.EditAdmin({channel, userId, rank,
    adminRights: member instanceof Api.ChannelParticipantCreator ? new Api.ChatAdminRights({}) : member.adminRights}), s);
  return true;
}

export async function set_chat_description(p: Fields, s: CallScope) {
  const about = text(p.description), peer = await chatPeer(p.chat_id, s);
  return invokeNative(new Api.messages.EditChatAbout({peer, about}), s);
}

export async function set_chat_permissions(p: Fields, s: CallScope) {
  const rights = bannedRights(p.permissions, 0);
  const chat = await chatPeer(p.chat_id, s);
  return updatedChat(await invokeNative(new Api.messages.EditChatDefaultBannedRights({peer: chat, bannedRights: rights}), s), chat, s);
}

export async function set_chat_protected_content(p: Fields, s: CallScope) {
  const enabled = bool(p.enabled);
  await invokeNative(new Api.messages.ToggleNoForwards({peer: await input(p.chat_id, s), enabled}), s);
  return true;
}

export async function set_chat_title(p: Fields, s: CallScope) {
  const title = text(p.title), chat = await chatPeer(p.chat_id, s);
  await invokeNative(isChannel(chat) ? new Api.channels.EditTitle({channel: chat, title})
    : new Api.messages.EditChatTitle({chatId: chat.chatId, title}), s);
  return true;
}

export async function set_chat_username(p: Fields, s: CallScope) {
  const username = p.username == null ? '' : text(p.username);
  return invokeNative(new Api.channels.UpdateUsername({channel: await channelPeer(p.chat_id, s), username}), s);
}

export async function set_send_as_chat(p: Fields, s: CallScope) {
  const peer = await input(p.chat_id, s), sendAs = await input(p.send_as_chat_id, s);
  return invokeNative(new Api.messages.SaveDefaultSendAs({peer, sendAs}), s);
}

export async function set_slow_mode(p: Fields, s: CallScope) {
  const seconds = p.seconds == null ? 0 : integer(p.seconds, 0);
  await invokeNative(new Api.channels.ToggleSlowMode({channel: await channelPeer(p.chat_id, s), seconds}), s);
  return true;
}
