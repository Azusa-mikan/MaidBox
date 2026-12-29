import { Api, helpers, utils } from 'teleproto';
import { integer, invalid, invokeNative, page, snapshotChat, snapshotEntity, snapshotPhoto, text, type CallScope, type Fields } from './api';
import { optionalBool, channelPeer, entityMap, input, userPeer, messageSnapshot, snapshotMember, snapshotPermissions, structured, type EntityMap } from './chats-models';
import { snapshotInvite } from './accounts-invites';

function eventSnapshot(event: Api.ChannelAdminLogEvent, users: Api.TypeUser[], entities: EntityMap, s: CallScope): Fields {
  const a = event.action;
  const base = {_type: 'ChatEvent', id: event.id.toString(), date: event.date, user: snapshotEntity(entities.get(event.userId.toString()), s)};
  const message = (m: Api.TypeMessage) => messageSnapshot(m, entities, s);
  const member = (m: Api.TypeChannelParticipant) => snapshotMember(m, entities, s);
  const invite = (value: Api.TypeExportedChatInvite) => value instanceof Api.ChatInviteExported
    ? snapshotInvite(value, users.find(u => u.id.equals(value.adminId)), s) : null;
  if (a instanceof Api.ChannelAdminLogEventActionChangeAbout)
    return {...base, action: 'description_changed', old_description: a.prevValue, new_description: a.newValue};
  if (a instanceof Api.ChannelAdminLogEventActionChangeHistoryTTL)
    return {...base, action: 'history_ttl_changed', old_history_ttl: a.prevValue, new_history_ttl: a.newValue};
  if (a instanceof Api.ChannelAdminLogEventActionChangeLinkedChat) {
    const lookup = (id: typeof a.prevValue) => snapshotChat(entities.get(utils.getPeerId(new Api.PeerChannel({channelId: id}))), s);
    return {...base, action: 'linked_chat_changed', old_linked_chat: lookup(a.prevValue), new_linked_chat: lookup(a.newValue)};
  }
  if (a instanceof Api.ChannelAdminLogEventActionChangePhoto)
    return {...base, action: 'photo_changed', old_photo: a.prevPhoto instanceof Api.Photo ? snapshotPhoto(a.prevPhoto, s) : null,
      new_photo: a.newPhoto instanceof Api.Photo ? snapshotPhoto(a.newPhoto, s) : null};
  if (a instanceof Api.ChannelAdminLogEventActionChangeTitle)
    return {...base, action: 'title_changed', old_title: a.prevValue, new_title: a.newValue};
  if (a instanceof Api.ChannelAdminLogEventActionChangeUsername)
    return {...base, action: 'username_changed', old_username: a.prevValue, new_username: a.newValue};
  if (a instanceof Api.ChannelAdminLogEventActionDefaultBannedRights)
    return {...base, action: 'chat_permissions_changed', old_chat_permissions: snapshotPermissions(a.prevBannedRights),
      new_chat_permissions: snapshotPermissions(a.newBannedRights)};
  if (a instanceof Api.ChannelAdminLogEventActionDeleteMessage)
    return {...base, action: 'message_deleted', deleted_message: message(a.message)};
  if (a instanceof Api.ChannelAdminLogEventActionEditMessage)
    return {...base, action: 'message_edited', old_message: message(a.prevMessage), new_message: message(a.newMessage)};
  if (a instanceof Api.ChannelAdminLogEventActionParticipantInvite)
    return {...base, action: 'member_invited', invited_member: member(a.participant)};
  if (a instanceof Api.ChannelAdminLogEventActionParticipantToggleAdmin)
    return {...base, action: 'administrator_privileges_changed', old_administrator_privileges: member(a.prevParticipant),
      new_administrator_privileges: member(a.newParticipant)};
  if (a instanceof Api.ChannelAdminLogEventActionParticipantToggleBan)
    return {...base, action: 'member_permissions_changed', old_member_permissions: member(a.prevParticipant),
      new_member_permissions: member(a.newParticipant)};
  if (a instanceof Api.ChannelAdminLogEventActionStopPoll)
    return {...base, action: 'poll_stopped', stopped_poll: message(a.message)};
  if (a instanceof Api.ChannelAdminLogEventActionParticipantJoin) return {...base, action: 'member_joined'};
  if (a instanceof Api.ChannelAdminLogEventActionParticipantLeave) return {...base, action: 'member_left'};
  if (a instanceof Api.ChannelAdminLogEventActionToggleInvites) return {...base, action: 'invites_enabled', invites_enabled: a.newValue};
  if (a instanceof Api.ChannelAdminLogEventActionTogglePreHistoryHidden) return {...base, action: 'history_hidden', history_hidden: a.newValue};
  if (a instanceof Api.ChannelAdminLogEventActionToggleSignatures) return {...base, action: 'signatures_enabled', signatures_enabled: a.newValue};
  if (a instanceof Api.ChannelAdminLogEventActionToggleSlowMode)
    return {...base, action: 'slow_mode_changed', old_slow_mode: a.prevValue, new_slow_mode: a.newValue};
  if (a instanceof Api.ChannelAdminLogEventActionUpdatePinned)
    return 'pinned' in a.message && a.message.pinned ? {...base, action: 'message_pinned', pinned_message: message(a.message)}
      : {...base, action: 'message_unpinned', unpinned_message: message(a.message)};
  if (a instanceof Api.ChannelAdminLogEventActionExportedInviteEdit)
    return {...base, action: 'invite_link_edited', old_invite_link: invite(a.prevInvite), new_invite_link: invite(a.newInvite)};
  if (a instanceof Api.ChannelAdminLogEventActionExportedInviteRevoke)
    return {...base, action: 'invite_link_revoked', revoked_invite_link: invite(a.invite)};
  if (a instanceof Api.ChannelAdminLogEventActionExportedInviteDelete)
    return {...base, action: 'invite_link_deleted', deleted_invite_link: invite(a.invite)};
  return {...base, action: `unknown-${a.className}`};
}

const eventFields = ['new_restrictions', 'new_privileges', 'new_members', 'chat_info', 'chat_settings',
  'invite_links', 'deleted_messages', 'edited_messages', 'pinned_messages', 'leaving_members', 'video_chats'];

export async function get_chat_event_log(p: Fields, s: CallScope) {
  return page(p, s, async function* () {
    const filter = p.filters == null ? undefined : structured(p.filters, 'ChatEventFilter', eventFields);
    const flags = filter ? Object.fromEntries(eventFields.map(key => [key, optionalBool(filter[key])])) : undefined;
    const eventsFilter = flags && new Api.ChannelAdminLogEventsFilter({join: flags.new_members, invite: flags.new_members,
      leave: flags.leaving_members, ban: flags.new_restrictions, unban: flags.new_restrictions,
      kick: flags.new_restrictions, unkick: flags.new_restrictions, promote: flags.new_privileges,
      demote: flags.new_privileges, info: flags.chat_info, settings: flags.chat_settings, pinned: flags.pinned_messages,
      edit: flags.edited_messages, delete: flags.deleted_messages, groupCall: flags.video_chats, invites: flags.invite_links});
    const rawOffset = p.offset_id ?? 0;
    if (typeof rawOffset !== 'string' && !(typeof rawOffset === 'number' && Number.isSafeInteger(rawOffset)))
      return invalid('Expected an integer event offset');
    const offset = String(rawOffset);
    if (!/^(?:0|[1-9]\d{0,18})$/.test(offset) || BigInt(offset) > (1n << 63n) - 1n)
      return invalid('Invalid event offset');
    const q = p.query == null ? '' : text(p.query);
    const channel = await channelPeer(p.chat_id, s);
    let admins: Api.TypeInputPeer[] | undefined;
    if (p.user_ids != null) {
      if (!Array.isArray(p.user_ids)) return invalid('Expected an array of users');
      admins = [];
      for (const value of p.user_ids) admins.push(userPeer(await input(value, s)));
    }
    let maxId = helpers.returnBigInt(offset);
    let remaining = p.limit == null ? Infinity : integer(p.limit, 0, Number.MAX_SAFE_INTEGER) || Infinity;
    while (remaining > 0) {
      const r = await invokeNative(new Api.channels.GetAdminLog({channel, q, eventsFilter, admins, maxId,
        minId: helpers.returnBigInt(0), limit: Math.min(remaining, 100)}), s);
      const entities = entityMap(r);
      for (const event of r.events) {
        if (!maxId.isZero() && event.id.greaterOrEquals(maxId)) continue;
        yield {event, users: r.users, entities};
        if (--remaining === 0) return;
      }
      const last = r.events.at(-1)?.id;
      if (!last || !maxId.isZero() && last.greaterOrEquals(maxId)) return;
      maxId = last;
    }
  }, ({event, users, entities}) => eventSnapshot(event, users, entities, s));
}
