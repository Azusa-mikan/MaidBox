import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Api, helpers } from 'teleproto';
import { handleCall, type CallScope, type Fields } from '../host/api';

const id = helpers.returnBigInt('9007199254741123');
const hash = helpers.returnBigInt('9007199254741301');
const user = new Api.User({id, accessHash: hash, firstName: 'Ada'});
const peerUser = new Api.InputPeerUser({userId: id, accessHash: hash});
const peerChat = new Api.InputPeerChat({chatId: id});
const link = 'https://t.me/+invite';
const date = 1_700_000_000;

function scope(stub: Record<string, unknown>): CallScope {
  const refs = new Map<string, unknown>();
  let nextRef = 0;
  return {
    client: stub as unknown as CallScope['client'], refs, tmpDir: '/unused', active: () => true,
    register(value) {
      const ref = `ref-${++nextRef}`;
      refs.set(ref, value);
      return ref;
    },
  };
}

function call(s: CallScope, method: string, p: Fields = {}) {
  return handleCall(method, 'client', p, s, 'accounts-test');
}

function invite(overrides: Partial<ConstructorParameters<typeof Api.ChatInviteExported>[0]> = {}) {
  return new Api.ChatInviteExported({link, adminId: id, date, ...overrides});
}

test('user lookups preserve scalar/list shape, duplicate IDs, empty users, and event-local references', async () => {
  const resolved: unknown[] = [];
  const s = scope({
    getMe: async () => user,
    async getInputEntity(value: unknown) {
      resolved.push(value);
      return value === '@group' ? peerChat : value === 'me' ? new Api.InputPeerSelf() : peerUser;
    },
    async invoke(request: unknown) {
      assert.ok(request instanceof Api.users.GetUsers);
      assert.ok(request.id.every(value => value instanceof Api.InputPeerSelf || value instanceof Api.InputPeerUser && value.userId.equals(id)));
      return request.id.length === 1 ? [user] : [user, new Api.UserEmpty({id}), user];
    },
  });
  const me = await call(s, 'get_me') as Fields;
  assert.equal(me._type, 'User');
  assert.equal(me.id, id.toString());
  assert.equal(Object.hasOwn(me, 'access_hash'), false);
  const found = await call(s, 'get_users', {user_ids: {ref: me.ref}}) as Fields;
  assert.equal(resolved[0], user);
  assert.equal(found.first_name, 'Ada');
  assert.equal((await call(s, 'get_users', {user_ids: 'me'}) as Fields).id, me.id);
  const rows = await call(s, 'get_users', {user_ids: [id.toString(), '@ada', id.toString()]}) as (Fields | null)[];
  assert.deepEqual(rows.map(value => value?.id ?? null), [id.toString(), null, id.toString()]);
  await assert.rejects(call(s, 'get_users', {user_ids: '@group'}), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(call(scope({}), 'get_users', {user_ids: {ref: me.ref}}), {code: 'INVALID_REF'});
});

test('profile updates preserve empty fields and validate tagged emoji statuses before invoking Telegram', async () => {
  const requests: unknown[] = [];
  const s = scope({
    async invoke(request: unknown) {
      if (request instanceof Api.account.UpdateUsername) {
        assert.equal(request.username, '');
        return user;
      }
      if (request instanceof Api.account.UpdateProfile) {
        assert.equal(request.firstName, undefined);
        assert.equal(request.lastName, '');
        assert.equal(request.about, 'New bio');
        return user;
      }
      requests.push(request);
      return true;
    },
  });
  assert.equal(await call(s, 'set_username', {username: ''}), true);
  assert.equal(await call(s, 'update_profile', {last_name: '', bio: 'New bio'}), true);
  assert.equal(await call(s, 'set_emoji_status', {emoji_status: {_type: 'EmojiStatus', custom_emoji_id: id.toString(), until_date: date}}), true);
  assert.equal(await call(s, 'set_emoji_status'), true);
  const [set, clear] = requests;
  assert.ok(set instanceof Api.account.UpdateEmojiStatus && set.emojiStatus instanceof Api.EmojiStatus);
  assert.ok(set.emojiStatus.documentId.equals(id));
  assert.equal(set.emojiStatus.until, date);
  assert.ok(clear instanceof Api.account.UpdateEmojiStatus && clear.emojiStatus instanceof Api.EmojiStatusEmpty);
  await assert.rejects(call(s, 'set_emoji_status', {emoji_status: {_type: 'EmojiStatus', custom_emoji_id: '9223372036854775808'}}), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(call(s, 'set_emoji_status', {emoji_status: {_type: 'EmojiStatus', custom_emoji_id: '1', flags: 0}}), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(call(s, 'set_profile_photo', {photo: 'photo.jpg', video: 'video.mp4'}), {code: 'INVALID_ARGUMENT'});
});

test('contact count counts contact records, and imports serialize long correlation IDs', async () => {
  const clientId = helpers.returnBigInt('0');
  const s = scope({
    async invoke(request: unknown) {
      if (request instanceof Api.contacts.ImportContacts) {
        const [contact] = request.contacts;
        assert.ok(contact instanceof Api.InputPhoneContact);
        assert.equal(contact.phone, '+12025550123');
        assert.equal(contact.firstName, 'Ada');
        assert.equal(contact.lastName, '');
        assert.ok(contact.clientId.equals(clientId));
        return new Api.contacts.ImportedContacts({imported: [new Api.ImportedContact({userId: id, clientId})],
          popularInvites: [new Api.PopularContact({clientId, importers: 2})], retryContacts: [id], users: [user]});
      }
      assert.ok(request instanceof Api.contacts.GetContacts);
      return new Api.contacts.Contacts({contacts: [new Api.Contact({userId: id, mutual: true})], savedCount: 37, users: []});
    },
  });
  assert.equal(await call(s, 'get_contacts_count'), 1);
  const p = {contacts: [{_type: 'InputPhoneContact', phone: '++12025550123', first_name: 'Ada', last_name: ''}]};
  const result = await call(s, 'import_contacts', p) as Fields;
  assert.equal(result._type, 'ImportedContacts');
  assert.deepEqual(result.retry_contacts, [id.toString()]);
  assert.deepEqual(result.imported, [{_type: 'ImportedContact', user_id: id.toString(), client_id: '0'}]);
  assert.deepEqual(result.popular_invites, [{_type: 'PopularContact', client_id: '0', importers: 2}]);
  await assert.rejects(call(s, 'import_contacts', {contacts: [{...p.contacts[0], note: 'not part of InputPhoneContact'}]}), {code: 'INVALID_ARGUMENT'});
});

test('invite options distinguish clear and omission, and revocation returns the replacement primary link', async () => {
  const s = scope({
    async invoke(request: unknown) {
      if (request instanceof Api.messages.ExportChatInvite) {
        assert.equal(request.legacyRevokePermanent, true);
        return invite({permanent: true});
      }
      assert.ok(request instanceof Api.messages.EditExportedChatInvite);
      assert.equal(request.link, link);
      if (!request.revoked) {
        assert.equal(request.title, '');
        assert.equal(request.expireDate, 0);
        assert.equal(request.usageLimit, 0);
        assert.equal(request.requestNeeded, false);
        return new Api.messages.ExportedChatInvite({invite: invite({title: ''}), users: [user]});
      }
      return new Api.messages.ExportedChatInviteReplaced({invite: invite({revoked: true}),
        newInvite: invite({link: `${link}-new`, permanent: true}), users: [user]});
    },
  });
  const chat_id = '@group';
  assert.equal(await call(s, 'export_chat_invite_link', {chat_id}), link);
  const edited = await call(s, 'edit_chat_invite_link', {chat_id, invite_link: link,
    name: '', expire_date: 0, member_limit: 0, creates_join_request: false}) as Fields;
  assert.equal(edited.name, '');
  assert.equal((edited.creator as Fields).id, id.toString());
  const replacement = await call(s, 'revoke_chat_invite_link', {chat_id, invite_link: link}) as Fields;
  assert.equal(replacement.invite_link, `${link}-new`);
  assert.equal(replacement.is_primary, true);
  await assert.rejects(call(s, 'create_chat_invite_link', {chat_id, member_limit: 4, creates_join_request: true}), {code: 'INVALID_ARGUMENT'});
});

test('join request pages preserve server offsets and user snapshots without restarting the query', async () => {
  const requests: Api.messages.GetChatInviteImporters[] = [];
  const first = Array.from({length: 100}, (_, i) => new Api.ChatInviteImporter({
    userId: id, date: date - i, requested: true, about: `row ${i}`, approvedBy: id,
  }));
  const last = new Api.ChatInviteImporter({userId: id, date: date - 100, requested: true, about: 'final'});
  const s = scope({async invoke(request: unknown) {
    assert.ok(request instanceof Api.messages.GetChatInviteImporters);
    requests.push(request);
    return new Api.messages.ChatInviteImporters({count: 101, users: [user], importers: requests.length === 1 ? first : [last]});
  }});
  const p = {chat_id: '@group', query: 'Ada', limit: 101};
  const next = (cursor?: string) => call(s, 'get_chat_join_requests', cursor ? {...p, cursor} : p) as Promise<{
    cursor: string | null; items: Fields[];
  }>;
  let page = await next();
  assert.equal(requests.length, 1);
  assert.ok(page.cursor);
  const item = page.items[0];
  assert.equal(item._type, 'ChatJoiner');
  assert.equal(item.pending, true);
  assert.equal((item.approved_by as Fields).id, id.toString());
  assert.equal((item.user as Fields).first_name, 'Ada');
  const items = [...page.items];
  await assert.rejects(call(scope({}), 'get_chat_join_requests', {...p, cursor: page.cursor}), {code: 'INVALID_CURSOR'});
  while (page.cursor) {
    page = await next(page.cursor);
    items.push(...page.items);
  }
  assert.deepEqual(items.map(value => value.bio), [...first.map(value => value.about), 'final']);
  assert.deepEqual(requests.map(value => [value.offsetDate, value.limit, value.q, value.requested]),
    [[0, 100, 'Ada', true], [date - 99, 1, 'Ada', true]]);
  assert.ok(requests[0].offsetUser instanceof Api.InputPeerEmpty);
  assert.ok(requests[1].offsetUser instanceof Api.InputPeerUser && requests[1].offsetUser.userId.equals(id));
});

test('approval and denial use distinct flags and propagate Telegram errors', async () => {
  const denied = {errorMessage: 'CHAT_ADMIN_REQUIRED'};
  const s = scope({
    async invoke(request: unknown, _dc: unknown, options: Fields) {
      assert.equal(options.maxRetryCount, 0);
      if (request instanceof Api.messages.HideChatJoinRequest) {
        assert.equal(request.approved, true);
        return new Api.UpdatesTooLong();
      }
      assert.ok(request instanceof Api.messages.HideAllChatJoinRequests);
      assert.equal(request.approved, false);
      assert.equal(request.link, link);
      throw denied;
    },
  });
  assert.equal(await call(s, 'approve_chat_join_request', {chat_id: '@group', user_id: id.toString()}), true);
  await assert.rejects(call(s, 'decline_all_chat_join_requests', {chat_id: '@group', invite_link: link}), {code: 'CHAT_ADMIN_REQUIRED'});
  await assert.rejects(call(s, 'approve_all_chat_join_requests', {chat_id: '@group', invite_link: ''}), {code: 'INVALID_ARGUMENT'});
});

test('profile photo count uses the slice count and the chat-photo search filter for groups', async () => {
  const s = scope({
    async getInputEntity(value: unknown) { return value === '@group' ? peerChat : peerUser; },
    async invoke(request: unknown) {
      if (request instanceof Api.photos.GetUserPhotos) {
        assert.ok(request.userId instanceof Api.InputPeerUser);
        assert.equal(request.limit, 1);
        return new Api.photos.PhotosSlice({count: 77, photos: [], users: []});
      }
      assert.ok(request instanceof Api.messages.GetSearchCounters);
      assert.equal(request.peer, peerChat);
      assert.ok(request.filters[0] instanceof Api.InputMessagesFilterChatPhotos);
      return [new Api.messages.SearchCounter({count: 5, filter: request.filters[0]})];
    },
  });
  assert.equal(await call(s, 'get_chat_photos_count', {chat_id: '@user'}), 77);
  assert.equal(await call(s, 'get_chat_photos_count', {chat_id: '@group'}), 5);
});

test('profile photo IDs round-trip to deletion without exposing access hashes or file references', async () => {
  const photo = new Api.Photo({id, accessHash: hash, fileReference: Buffer.from('opaque'), dcId: 2, date,
    sizes: [new Api.PhotoSize({type: 'x', w: 500, h: 300, size: 4096})]});
  const s = scope({
    async getInputEntity() { return new Api.InputPeerSelf(); },
    async invoke(request: unknown) {
      if (request instanceof Api.photos.GetUserPhotos) {
        assert.ok(request.userId instanceof Api.InputPeerSelf);
        assert.equal(request.limit, 1);
        return new Api.photos.PhotosSlice({count: 7, photos: [photo], users: []});
      }
      assert.ok(request instanceof Api.photos.DeletePhotos);
      const [target] = request.id;
      assert.ok(target instanceof Api.InputPhoto);
      assert.ok(target.id.equals(id));
      assert.deepEqual(target.fileReference, photo.fileReference);
      return [id];
    },
  });
  const page = await call(s, 'get_chat_photos', {chat_id: 'me', limit: 1}) as {cursor: string | null; items: Fields[]};
  assert.equal(page.cursor, null);
  const [row] = page.items;
  assert.equal(row._type, 'Photo');
  assert.equal(row.width, 500);
  assert.equal(row.height, 300);
  assert.equal(row.file_size, 4096);
  assert.equal(Object.hasOwn(row, 'access_hash'), false);
  assert.equal(Object.hasOwn(row, 'file_reference'), false);
  assert.equal(await call(s, 'delete_profile_photos', {photo_ids: row.file_id}), true);
});

test('profile video uploads an explicit local file and uses the video field of the profile RPC', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'maidbox-accounts-'));
  try {
    const path = join(dir, 'profile.mp4');
    const bytes = Buffer.concat([Buffer.alloc(64 * 1024, 0x61), Buffer.from([1, 2, 3])]);
    await writeFile(path, bytes);
    const parts: Api.upload.SaveFilePart[] = [];
    const s = scope({
      session: {dcId: 3},
      _files: {maxPartSize: 512 * 1024, async maxUploadParts() { return 4000; }},
      async invoke(request: unknown, dcId?: number) {
        if (request instanceof Api.upload.SaveFilePart) {
          assert.equal(dcId, 3);
          parts.push(request);
          return true;
        }
        assert.ok(request instanceof Api.photos.UploadProfilePhoto);
        assert.equal(request.file, undefined);
        assert.ok(request.video instanceof Api.InputFile);
        assert.equal(request.video.name, 'profile.mp4');
        assert.equal(request.video.parts, 2);
        assert.deepEqual(parts.map(part => part.filePart), [0, 1]);
        assert.deepEqual(parts.map(part => part.bytes.length), [64 * 1024, 3]);
        assert.deepEqual(Buffer.concat(parts.map(part => part.bytes)), bytes);
        for (const part of parts) assert.ok(request.video.id.equals(part.fileId));
        return new Api.photos.Photo({photo: new Api.PhotoEmpty({id}), users: [user]});
      },
    });
    assert.equal(await call(s, 'set_profile_photo', {video: {_type: 'LocalMedia', path}}), true);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
