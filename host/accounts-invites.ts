import { Api, utils } from 'teleproto';
import { fault, integer, invalid, invokeNative, page, peer, requireActive, text, type CallScope, type Fields } from './api';
import { optionalBool, optionalInt, optionalText, snapshotUser, userPeer } from './accounts-shared';

function inviteLink(value: unknown): string {
  const link = text(value);
  if (!link.trim()) invalid('Expected a non-empty invite link');
  return link;
}

function inviteOptions(p: Fields) {
  const title = optionalText(p.name);
  const expireDate = optionalInt(p.expire_date);
  const usageLimit = p.member_limit === undefined ? undefined : integer(p.member_limit, 0, 99999);
  const requestNeeded = optionalBool(p.creates_join_request);
  if (requestNeeded && usageLimit) invalid('Join requests and a member limit are mutually exclusive');
  return {title, expireDate, usageLimit, requestNeeded};
}

export function snapshotInvite(link: Api.ChatInviteExported, creator: Api.TypeUser | undefined, s: CallScope): Fields {
  return {
    _type: 'ChatInviteLink', invite_link: link.link, creator: snapshotUser(creator, s), date: link.date,
    is_primary: Boolean(link.permanent), is_revoked: Boolean(link.revoked), name: link.title ?? null,
    creates_join_request: Boolean(link.requestNeeded), start_date: link.startDate ?? null, expire_date: link.expireDate ?? null,
    member_limit: link.usageLimit ?? null, member_count: link.usage ?? null, pending_join_request_count: link.requested ?? null,
  };
}

function exported(value: Api.TypeExportedChatInvite): Api.ChatInviteExported {
  return value instanceof Api.ChatInviteExported ? value : fault('INVALID_RESULT', 'Telegram did not return an exported invite link');
}

function inviteResult(value: Api.messages.TypeExportedChatInvite, s: CallScope, replacement = false): Fields {
  const link = exported(replacement && value instanceof Api.messages.ExportedChatInviteReplaced ? value.newInvite : value.invite);
  return snapshotInvite(link, value.users.find(user => user.id.equals(link.adminId)), s);
}

export async function export_chat_invite_link(p: Fields, s: CallScope) {
  return exported(await invokeNative(new Api.messages.ExportChatInvite({peer: peer(p.chat_id, s), legacyRevokePermanent: true}), s)).link;
}

export async function create_chat_invite_link(p: Fields, s: CallScope) {
  const link = exported(await invokeNative(new Api.messages.ExportChatInvite({peer: peer(p.chat_id, s), ...inviteOptions(p)}), s));
  return snapshotInvite(link, undefined, s);
}

export async function edit_chat_invite_link(p: Fields, s: CallScope) {
  const result = await invokeNative(new Api.messages.EditExportedChatInvite({peer: peer(p.chat_id, s),
    link: inviteLink(p.invite_link), ...inviteOptions(p)}), s);
  return inviteResult(result, s);
}

export async function revoke_chat_invite_link(p: Fields, s: CallScope) {
  const result = await invokeNative(new Api.messages.EditExportedChatInvite({peer: peer(p.chat_id, s),
    link: inviteLink(p.invite_link), revoked: true}), s);
  return inviteResult(result, s, true);
}

export async function get_chat_invite_link(p: Fields, s: CallScope) {
  return inviteResult(await invokeNative(new Api.messages.GetExportedChatInvite({peer: peer(p.chat_id, s),
    link: inviteLink(p.invite_link)}), s), s);
}

export async function delete_chat_invite_link(p: Fields, s: CallScope) {
  return invokeNative(new Api.messages.DeleteExportedChatInvite({peer: peer(p.chat_id, s), link: inviteLink(p.invite_link)}), s);
}

export async function delete_chat_admin_invite_links(p: Fields, s: CallScope) {
  return invokeNative(new Api.messages.DeleteRevokedExportedChatInvites({peer: peer(p.chat_id, s), adminId: peer(p.admin_id, s)}), s);
}

export async function get_chat_admins_with_invite_links(p: Fields, s: CallScope) {
  const result = await invokeNative(new Api.messages.GetAdminsWithInvites({peer: peer(p.chat_id, s)}), s);
  const users = new Map(result.users.map(user => [user.id.toString(), user]));
  return result.admins.map(admin => ({
    _type: 'ChatAdminWithInviteLinks', admin: snapshotUser(users.get(admin.adminId.toString()), s),
    chat_invite_links_count: admin.invitesCount, revoked_chat_invite_links_count: admin.revokedInvitesCount,
  }));
}

export async function get_chat_admin_invite_links_count(p: Fields, s: CallScope) {
  const chat = peer(p.chat_id, s);
  const admin = peer(p.admin_id, s);
  const revoked = optionalBool(p.revoked);
  const adminId = userPeer(await s.client.getInputEntity(admin));
  const result = await invokeNative(new Api.messages.GetExportedChatInvites({peer: chat, adminId, revoked, limit: 1}), s);
  return result.count;
}

export async function get_chat_admin_invite_links(p: Fields, s: CallScope) {
  const chat = peer(p.chat_id, s);
  const admin = peer(p.admin_id, s);
  const revoked = optionalBool(p.revoked);
  const limit = optionalInt(p.limit) || Infinity;
  return page(p, s, async function* () {
    const adminId = userPeer(await s.client.getInputEntity(admin));
    let offsetDate: number | undefined;
    let offsetLink: string | undefined;
    let yielded = 0;
    while (yielded < limit) {
      const result = await invokeNative(new Api.messages.GetExportedChatInvites({peer: chat, adminId, revoked, offsetDate, offsetLink,
        limit: Math.min(100, limit - yielded)}), s);
      const last = result.invites.at(-1);
      if (!last) return;
      const end = exported(last);
      if (end.date === offsetDate && end.link === offsetLink) fault('INVALID_RESULT', 'Invite pagination did not advance');
      const users = new Map(result.users.map(user => [user.id.toString(), user]));
      for (const value of result.invites) {
        const link = exported(value);
        yield {link, creator: users.get(link.adminId.toString())};
        if (++yielded >= limit) return;
      }
      if (yielded >= result.count) return;
      offsetDate = end.date;
      offsetLink = end.link;
    }
  }, ({link, creator}) => snapshotInvite(link, creator, s));
}

export async function get_chat_invite_link_joiners_count(p: Fields, s: CallScope) {
  const result = await invokeNative(new Api.messages.GetChatInviteImporters({
    peer: peer(p.chat_id, s), link: inviteLink(p.invite_link), offsetDate: 0, offsetUser: new Api.InputPeerEmpty(), limit: 1,
  }), s);
  return result.count;
}

async function importers(p: Fields, s: CallScope, filter: {link: string} | {requested: true; q?: string}) {
  const chat = peer(p.chat_id, s);
  const limit = optionalInt(p.limit) || Infinity;
  return page(p, s, async function* () {
    let offsetDate = 0;
    let offsetUser: Api.TypeInputPeer = new Api.InputPeerEmpty();
    let offsetId: string | undefined;
    let yielded = 0;
    while (yielded < limit) {
      const result: Api.messages.ChatInviteImporters = await invokeNative(new Api.messages.GetChatInviteImporters({
        peer: chat, ...filter, limit: Math.min(100, limit - yielded), offsetDate, offsetUser,
      }), s);
      const last = result.importers.at(-1);
      if (!last) return;
      const id = last.userId.toString();
      if (offsetDate === last.date && offsetId === id) fault('INVALID_RESULT', 'Join request pagination did not advance');
      const users = new Map(result.users.map(user => [user.id.toString(), user]));
      for (const row of result.importers) {
        yield {
          row, user: users.get(row.userId.toString()),
          approvedBy: row.approvedBy === undefined ? undefined : users.get(row.approvedBy.toString()),
        };
        if (++yielded >= limit) return;
      }
      if (yielded >= result.count) return;
      offsetDate = last.date;
      offsetId = id;
      const lastUser = users.get(id);
      requireActive(s);
      offsetUser = lastUser instanceof Api.User && !lastUser.min && lastUser.accessHash
        ? utils.getInputPeer(lastUser) : userPeer(await s.client.getInputEntity(last.userId));
    }
  }, ({row, user, approvedBy}) => ({
    _type: 'ChatJoiner', user: snapshotUser(user, s), date: row.date,
    bio: row.about ?? null, pending: Boolean(row.requested), approved_by: snapshotUser(approvedBy, s),
  }));
}

export async function get_chat_invite_link_joiners(p: Fields, s: CallScope) {
  return importers(p, s, {link: inviteLink(p.invite_link)});
}

export async function get_chat_join_requests(p: Fields, s: CallScope) {
  return importers(p, s, {requested: true, q: optionalText(p.query) ?? ''});
}

async function hideRequest(p: Fields, s: CallScope, approved: boolean) {
  await invokeNative(new Api.messages.HideChatJoinRequest({peer: peer(p.chat_id, s), userId: peer(p.user_id, s), approved}), s);
  return true;
}

async function hideRequests(p: Fields, s: CallScope, approved: boolean) {
  const link = p.invite_link === undefined ? undefined : inviteLink(p.invite_link);
  await invokeNative(new Api.messages.HideAllChatJoinRequests({peer: peer(p.chat_id, s), approved, link}), s);
  return true;
}

export async function approve_chat_join_request(p: Fields, s: CallScope) {
  return hideRequest(p, s, true);
}

export async function decline_chat_join_request(p: Fields, s: CallScope) {
  return hideRequest(p, s, false);
}

export async function approve_all_chat_join_requests(p: Fields, s: CallScope) {
  return hideRequests(p, s, true);
}

export async function decline_all_chat_join_requests(p: Fields, s: CallScope) {
  return hideRequests(p, s, false);
}
