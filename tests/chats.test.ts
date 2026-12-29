import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Api, helpers, utils } from 'teleproto';
import { handleCall, plain, type CallScope } from '../host/api';
import * as chats from '../host/chats';

const wide = helpers.returnBigInt('9223372036854775807');
const secret = helpers.returnBigInt('8241872564520345678');
const groupId = helpers.returnBigInt(77);
const date = 1710000000;
const groupPeer = new Api.InputPeerChat({chatId: groupId});
const channelPeer = new Api.InputPeerChannel({channelId: wide, accessHash: secret});
const userPeer = new Api.InputPeerUser({userId: wide, accessHash: secret});
const channel = new Api.Channel({id: wide, title: 'Supergroup', photo: new Api.ChatPhotoEmpty(), date, megagroup: true, accessHash: secret});
const group = new Api.Chat({id: groupId, title: 'Basic group', photo: new Api.ChatPhotoEmpty(), date, participantsCount: 2, version: 1});
const user = new Api.User({id: wide, firstName: 'Self', self: true, accessHash: secret});
const groupIdWire = utils.getPeerId(group), channelIdWire = utils.getPeerId(channel);
const update = (...values: Api.TypeChat[]) => new Api.Updates({updates: [], users: [], chats: values, seq: 1, date});

function scope(invoke: (request: Api.AnyRequest, options?: Api.ApiCallOptions) => unknown, overrides: object = {}) {
  const refs = new Map<string, unknown>();
  let active = true;
  const native: unknown = {
    getInputEntity: async (value: {toString(): string}) => {
      switch (value.toString()) {
        case groupIdWire: return groupPeer;
        case channelIdWire: case 'publicgroup': return channelPeer;
        case wide.toString(): return userPeer;
        case 'me': return new Api.InputPeerSelf();
        default: throw new Error('Unexpected input peer');
      }
    },
    _entityCache: {add() {}},
    invoke: (request: Api.AnyRequest, _dc?: number, options?: Api.ApiCallOptions) => invoke(request, options),
    ...overrides,
  };
  return {
    client: native as CallScope['client'], refs, tmpDir: '/unused', active: () => active,
    register(value: unknown) { const id = `r${refs.size + 1}`; refs.set(id, value); return id; },
    close() { active = false; refs.clear(); },
  } satisfies CallScope & {close(): void};
}

function noSecrets(value: unknown) {
  const wire = JSON.stringify(value);
  assert.doesNotMatch(wire, /access_?hash|file_?reference/i);
  assert.ok(!wire.includes(secret.toString()));
}

test('member writes distinguish basic groups, channel-backed groups and private peers', async () => {
  const params = {user_ids: [wide.toString(), 'me'], forward_limit: 33};
  const requests: Api.AnyRequest[] = [];
  const s = scope((r, options) => {
    requests.push(r);
    assert.equal(options?.maxRetryCount, 0);
    if (r instanceof Api.messages.AddChatUser || r instanceof Api.channels.InviteToChannel)
      return new Api.messages.InvitedUsers({updates: update(),
        missingInvitees: r instanceof Api.channels.InviteToChannel ? [new Api.MissingInvitee({userId: wide})] : []});
    return update();
  });
  const basic = {chat_id: groupIdWire}, supergroup = {chat_id: channelIdWire};
  assert.equal(await chats.add_chat_members({...basic, ...params}, s), true);
  assert.equal(await chats.add_chat_members({...supergroup, ...params}, s), false);
  await assert.rejects(chats.add_chat_members({chat_id: wide.toString(), ...params}, s), {code: 'INVALID_ARGUMENT'});
  const [add, addSelf, invite] = requests;
  assert.ok(add instanceof Api.messages.AddChatUser && addSelf instanceof Api.messages.AddChatUser);
  assert.equal(add.chatId.toString(), groupId.toString());
  assert.equal(add.fwdLimit, 33);
  assert.ok(addSelf.userId instanceof Api.InputPeerSelf);
  assert.ok(invite instanceof Api.channels.InviteToChannel);
  assert.deepEqual(invite.users.map(peer => typeof peer === 'object' && 'className' in peer ? peer.className : null), ['InputPeerUser', 'InputPeerSelf']);

  await chats.ban_chat_member({...basic, user_id: wide.toString()}, s);
  await chats.ban_chat_member({...supergroup, user_id: wide.toString(), until_date: date}, s);
  const [remove, ban] = requests.slice(3);
  assert.ok(remove instanceof Api.messages.DeleteChatUser);
  assert.ok(ban instanceof Api.channels.EditBanned);
  assert.equal(ban.bannedRights.viewMessages, true);
  assert.equal(ban.bannedRights.untilDate, date);
});

test('members preserve actor, rank and restrictions without leaking entity access hashes', async () => {
  const member = new Api.ChannelParticipantBanned({left: true, peer: new Api.PeerChannel({channelId: wide}),
    kickedBy: wide, date, bannedRights: new Api.ChatBannedRights({untilDate: date + 30, sendPlain: true, sendPhotos: true})});
  const s = scope(r => {
    if (r instanceof Api.channels.GetParticipant)
      return new Api.channels.ChannelParticipant({participant: member, users: [user], chats: [channel]});
    assert.ok(r instanceof Api.messages.GetFullChat);
    return new Api.messages.ChatFull({users: [user], chats: [group], fullChat: new Api.ChatFull({id: groupId, about: '',
      participants: new Api.ChatParticipants({chatId: groupId, version: 1, participants: [new Api.ChatParticipantAdmin({userId: wide, inviterId: wide, date})]}),
      notifySettings: new Api.PeerNotifySettings({})})});
  });
  const restricted = await chats.get_chat_member({chat_id: channelIdWire, user_id: channelIdWire}, s);
  assert.equal(restricted.status, 'restricted');
  assert.equal(restricted.is_member, false);
  assert.equal(restricted.until_date, date + 30);
  assert.equal(plain(restricted.chat).chat_type, 'supergroup');
  assert.equal(plain(restricted.restricted_by).id, wide.toString());
  assert.equal(plain(restricted.permissions).can_send_messages, false);
  const admin = await chats.get_chat_member({chat_id: groupIdWire, user_id: 'me'}, s);
  assert.equal(admin.status, 'administrator');
  assert.equal(admin.joined_date, date);
  assert.equal(plain(admin.invited_by).id, wide.toString());
  noSecrets([restricted, admin]);
});

test('basic group member filters select actual roles and search matches before applying the limit', async () => {
  const users = [
    new Api.User({id: helpers.returnBigInt(1), firstName: 'Unrelated'}),
    new Api.User({id: helpers.returnBigInt(2), firstName: 'Maria', lastName: 'Reyes'}),
    new Api.User({id: helpers.returnBigInt(3), firstName: 'Maintenance', username: 'cleanup_bot', bot: true}),
    new Api.User({id: helpers.returnBigInt(4), firstName: 'Moderator'}),
    new Api.User({id: helpers.returnBigInt(5), firstName: 'Creator'}),
  ];
  const inviterId = users[4].id;
  const participants = [
    ...users.slice(0, 3).map(u => new Api.ChatParticipant({userId: u.id, inviterId, date})),
    new Api.ChatParticipantAdmin({userId: users[3].id, inviterId, date}),
    new Api.ChatParticipantCreator({userId: inviterId}),
  ];
  const s = scope(r => {
    assert.ok(r instanceof Api.messages.GetFullChat);
    return new Api.messages.ChatFull({users, chats: [group], fullChat: new Api.ChatFull({id: groupId, about: '',
      participants: new Api.ChatParticipants({chatId: groupId, version: 1, participants}),
      notifySettings: new Api.PeerNotifySettings({})})});
  });
  const params = {chat_id: groupIdWire};
  const admins = await chats.get_chat_members({...params, filter: 'administrators'}, s);
  assert.deepEqual(admins.items.map(item => [plain(plain(item).user).id, plain(item).status]),
    [['4', 'administrator'], ['5', 'owner']]);
  const limited = await chats.get_chat_members({...params, filter: 'administrators', limit: 1}, s);
  assert.deepEqual(limited.items.map(item => plain(plain(item).user).id), ['4']);
  const byName = await chats.get_chat_members({...params, query: 'mArIa rEy', limit: 1}, s);
  assert.deepEqual(byName.items.map(item => plain(plain(item).user).id), ['2']);
  const byUsername = await chats.get_chat_members({...params, query: '@CLEANUP_', limit: 1}, s);
  assert.deepEqual(byUsername.items.map(item => plain(plain(item).user).id), ['3']);
  const bots = await chats.get_chat_members({...params, filter: 'bots'}, s);
  assert.deepEqual(bots.items.map(item => plain(plain(item).user).id), ['3']);
  for (const filter of ['banned', 'restricted']) {
    const result = await chats.get_chat_members({...params, filter}, s);
    assert.deepEqual(result, {items: [], cursor: null});
  }
});

test('member iteration resumes at the next server offset and rejects mismatched or revoked cursors', async () => {
  const offsets: number[] = [];
  const s = scope(r => {
    assert.ok(r instanceof Api.channels.GetParticipants);
    assert.ok(r.filter instanceof Api.ChannelParticipantsKicked);
    assert.equal(r.filter.q, 'query');
    offsets.push(r.offset);
    const count = Math.min(32, 64 - r.offset);
    const users = Array.from({length: count}, (_, i) => new Api.User({id: helpers.returnBigInt(r.offset + i + 1), accessHash: secret}));
    const participants = users.map(u => new Api.ChannelParticipant({userId: u.id, date}));
    return new Api.channels.ChannelParticipants({count: 64, participants, users, chats: []});
  });
  const params = {chat_id: channelIdWire, filter: 'banned', query: 'query', limit: 35};
  const first = await chats.get_chat_members(params, s);
  assert.equal(first.items.length, 32);
  assert.ok(first.cursor);
  assert.deepEqual(offsets, [0]);
  await assert.rejects(chats.get_chat_members({...params, query: 'different', cursor: first.cursor}, s), {code: 'INVALID_CURSOR'});
  const next = await chats.get_chat_members({...params, cursor: first.cursor}, s);
  assert.deepEqual(next.items.map(item => plain(plain(item).user).id), ['33', '34', '35']);
  assert.equal(next.cursor, null);
  assert.deepEqual(offsets, [0, 32]);
  noSecrets(next);
  s.close();
  await assert.rejects(chats.get_chat_members({...params, cursor: first.cursor}, s), {code: 'EVENT_CLOSED'});
});

test('invite preview and join use distinct RPCs and never report WebView joins as success', async () => {
  const hash = 'Synthetic-Invite_39';
  const url = `https://t.me/+${hash}`;
  let needsWebView = false;
  const s = scope(r => {
    if (r instanceof Api.messages.CheckChatInvite) {
      assert.equal(r.hash, hash);
      return new Api.ChatInvite({title: 'Preview', photo: new Api.PhotoEmpty({id: wide}), participantsCount: 1,
        color: 0, participants: [user]});
    }
    if (r instanceof Api.channels.JoinChannel)
      return new Api.messages.ChatInviteJoinResultOk({updates: update(group, channel)});
    assert.ok(r instanceof Api.messages.ImportChatInvite);
    assert.equal(r.hash, hash);
    return needsWebView ? new Api.messages.ChatInviteJoinResultWebView({botId: wide, queryId: secret, users: [user]})
      : new Api.messages.ChatInviteJoinResultOk({updates: update(group)});
  });
  const preview = await chats.get_chat({chat_id: url}, s);
  assert.equal(preview._type, 'ChatPreview');
  assert.equal(preview.members_count, 1);
  const byLink = await chats.join_chat({chat_id: url}, s);
  const byUsername = await chats.join_chat({chat_id: 'publicgroup'}, s);
  assert.equal(byLink.chat_type, 'group');
  assert.equal(byUsername.chat_type, 'supergroup');
  noSecrets([preview, byLink, byUsername]);
  needsWebView = true;
  await assert.rejects(chats.join_chat({chat_id: url}, s), {code: 'CHAT_JOIN_WEB_VIEW_REQUIRED'});
});

test('full chat lookup preserves a basic group migration target and projects private chats as Chat', async () => {
  const old = new Api.Chat({id: groupId, title: group.title, photo: group.photo, date, participantsCount: 2, version: 1,
    migratedTo: new Api.InputChannel({channelId: wide, accessHash: secret})});
  const s = scope(r => {
    if (r instanceof Api.users.GetFullUser) {
      assert.ok(r.id instanceof Api.InputPeerSelf);
      return new Api.users.UserFull({fullUser: new Api.UserFull({id: wide, about: 'Bio', settings: new Api.PeerSettings({}),
        notifySettings: new Api.PeerNotifySettings({}), commonChatsCount: 0}), users: [user], chats: []});
    }
    assert.ok(r instanceof Api.messages.GetFullChat);
    return new Api.messages.ChatFull({chats: [channel, old], users: [], fullChat: new Api.ChatFull({id: groupId, about: 'About',
      participants: new Api.ChatParticipantsForbidden({chatId: groupId}), notifySettings: new Api.PeerNotifySettings({})})});
  });
  const oldChat = await chats.get_chat({chat_id: groupIdWire}, s);
  const selfChat = await chats.get_chat({chat_id: 'me'}, s);
  assert.equal(plain(oldChat).migrated_to_chat_id, channelIdWire);
  assert.equal(plain(oldChat).description, 'About');
  assert.equal(plain(selfChat).bio, 'Bio');
  assert.equal(plain(selfChat).chat_type, 'private');
  assert.equal(selfChat._type, 'Chat');
  noSecrets([oldChat, selfChat]);
});

test('admin log keeps 64-bit offsets and passes only known filter flags', async () => {
  const ids: string[] = [];
  const s = scope(r => {
    assert.ok(r instanceof Api.channels.GetAdminLog);
    ids.push(r.maxId.toString());
    assert.equal(r.eventsFilter?.promote, true);
    assert.equal(r.eventsFilter?.demote, true);
    assert.equal(r.eventsFilter?.kick, false);
    return new Api.channels.AdminLogResults({users: [user], chats: [], events: [new Api.ChannelAdminLogEvent({
      id: r.maxId.prev(), userId: wide, date, action: new Api.ChannelAdminLogEventActionChangeTitle({prevValue: 'Old', newValue: 'New'}),
    })]});
  });
  const log = await chats.get_chat_event_log({chat_id: channelIdWire, offset_id: wide.toString(), limit: 2,
    filters: {_type: 'ChatEventFilter', new_privileges: true}}, s);
  assert.deepEqual(ids, [wide.toString(), wide.prev().toString()]);
  const event = plain(log.items[0]);
  assert.equal(event.id, wide.prev().toString());
  assert.equal(event.new_title, 'New');
  assert.equal(event.action, 'title_changed');
  noSecrets(log);
});

test('dialog rows do not attach another peer’s message when top message IDs overlap', async () => {
  const channelTarget = new Api.PeerChannel({channelId: wide});
  const privateTarget = new Api.PeerUser({userId: wide});
  const basicTarget = new Api.PeerChat({chatId: groupId});
  const rows = [channelTarget, privateTarget, basicTarget].map((peer, i) => new Api.Dialog({peer, topMessage: 11,
    pinned: i === 0, unreadMark: i === 1, readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 3, unreadMentionsCount: 2,
    unreadReactionsCount: 0, unreadPollVotesCount: 0, notifySettings: new Api.PeerNotifySettings({})}));
  const messages = [channelTarget, privateTarget].map((peerId, i) => new Api.Message({id: 11,
    peerId, message: i ? 'private' : 'group', date}));
  const result = {users: [user], chats: [channel, group], messages};
  const s = scope(r => {
    if (r instanceof Api.messages.GetPinnedDialogs) return new Api.messages.PeerDialogs({
      ...result, dialogs: rows.slice(0, 1), state: new Api.updates.State({pts: 0, qts: 0, date, seq: 0, unreadCount: 0}),
    });
    assert.ok(r instanceof Api.messages.GetDialogs);
    return new Api.messages.Dialogs({...result, dialogs: rows});
  });
  const page = await chats.get_dialogs({limit: 3}, s);
  const [first, second, third] = page.items.map(plain);
  assert.equal(plain(first.top_message).text, 'group');
  assert.equal(plain(second.top_message).text, 'private');
  assert.equal(third.top_message, null);
  assert.equal(plain(second.chat).chat_type, 'private');
  assert.equal(second.unread_messages_count, 3);
  assert.equal(second.unread_mentions_count, 2);
  assert.equal(second.unread_mark, true);
  assert.equal(first.is_pinned, true);
  assert.equal(await chats.get_dialogs_count({pinned_only: true}, s), 1);
  assert.equal(await chats.get_dialogs_count({}, s), 3);
  noSecrets(page);
});

test('default rights invert permissions and reject nested fields before changing a chat', async () => {
  let changes = 0;
  const s = scope(r => {
    assert.ok(r instanceof Api.messages.EditChatDefaultBannedRights);
    ++changes;
    assert.equal(r.bannedRights.sendPlain, false);
    assert.equal(r.bannedRights.sendPhotos, true);
    assert.equal(r.bannedRights.embedLinks, true);
    const updated = new Api.Chat({id: groupId, title: group.title, photo: group.photo, date, participantsCount: 2,
      version: 1, defaultBannedRights: r.bannedRights});
    return update(updated);
  });
  const permissions = {_type: 'ChatPermissions', can_send_messages: true};
  const params = {chat_id: groupIdWire};
  const changed = await chats.set_chat_permissions({...params, permissions}, s);
  assert.equal(plain(changed.permissions).can_send_messages, true);
  assert.equal(plain(changed.permissions).can_send_media_messages, false);
  await assert.rejects(chats.set_chat_permissions({...params, permissions: {...permissions, access_hash: secret.toString()}}, s),
    {code: 'INVALID_ARGUMENT'});
  assert.equal(changes, 1);
});

test('unpin default does not unpin everything and native errors are redacted', async () => {
  const s = scope(r => {
    assert.ok(r instanceof Api.messages.UpdatePinnedMessage);
    assert.equal(r.unpin, true);
    assert.equal(r.id, 0);
    throw Object.assign(new Error(`Private RPC detail: ${secret}`), {errorMessage: 'CHAT_ADMIN_REQUIRED'});
  });
  await assert.rejects(handleCall('unpin_chat_message', 'client', {chat_id: channelIdWire}, s), error => {
    assert.ok(error instanceof Error && 'code' in error);
    assert.equal(error.code, 'CHAT_ADMIN_REQUIRED');
    assert.doesNotMatch(error.message, /Private RPC detail/);
    return true;
  });
});
