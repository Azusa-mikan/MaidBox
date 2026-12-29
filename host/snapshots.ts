import { Api, utils } from 'teleproto';
import { fault, register, requireActive, snake, snapshotEntities, type CallScope, type Fields } from './codec';
import { mediaFileIds, profilePhotoFileIds } from './media-ids';
import { stickerSnapshot } from './media';
import { snapshotMarkup } from './messages-input';
import { snapshotPoll } from './messages-poll';

export type NativeMessage = Api.Message | Api.MessageService;
export type Entity = Api.User | Api.Chat | Api.ChatForbidden | Api.Channel | Api.ChannelForbidden | Api.Community | Api.CommunityForbidden;
export function isEntity(value: unknown): value is Entity {
  return value instanceof Api.User || value instanceof Api.Chat || value instanceof Api.ChatForbidden ||
    value instanceof Api.Channel || value instanceof Api.ChannelForbidden || value instanceof Api.Community || value instanceof Api.CommunityForbidden;
}
export function isMessage(value: unknown): value is NativeMessage {
  return value instanceof Api.Message || value instanceof Api.MessageService;
}
export function messageChatId(message: NativeMessage): string {
  return utils.getPeerId(message.peerId);
}
export function isVerificationAccount(value: unknown): boolean {
  const id = String(value);
  return id === '777000' || id === '489000';
}
export function isAccountServiceMessage(value: unknown): boolean {
  return isMessage(value) && (isVerificationAccount(value.senderId) ||
    value.peerId instanceof Api.PeerUser && isVerificationAccount(value.peerId.userId) ||
    value.fromId instanceof Api.PeerUser && isVerificationAccount(value.fromId.userId) ||
    value.fwdFrom?.fromId instanceof Api.PeerUser && isVerificationAccount(value.fwdFrom.fromId.userId));
}
const marked = (peer: Api.TypePeer | undefined) => peer ? utils.getPeerId(peer) : null;
const id = (value: {toString(): string} | undefined) => value?.toString() ?? null;

function restrictions(items: Api.TypeRestrictionReason[] | undefined): Fields[] {
  return (items ?? []).map(item => ({_type: 'Restriction', platform: item.platform, reason: item.reason, text: item.text}));
}
function entityPhoto(owner: Api.User | Api.Chat | Api.Channel | Api.Community, scope?: CallScope): Fields | null {
  const photo = owner.photo;
  if (!(photo instanceof Api.ChatPhoto || photo instanceof Api.UserProfilePhoto)) return null;
  return {_type: 'ChatPhoto', photo_id: id(photo.photoId), has_video: Boolean(photo.hasVideo),
    ...(scope ? profilePhotoFileIds(photo, owner, scope) : {})};
}
function userStatus(status: Api.TypeUserStatus | undefined): Fields {
  if (status instanceof Api.UserStatusOnline) return {status: 'online', next_offline_date: status.expires};
  if (status instanceof Api.UserStatusOffline) return {status: 'offline', last_online_date: status.wasOnline};
  if (status instanceof Api.UserStatusRecently) return {status: 'recently'};
  if (status instanceof Api.UserStatusLastWeek) return {status: 'last_week'};
  if (status instanceof Api.UserStatusLastMonth) return {status: 'last_month'};
  return {status: status instanceof Api.UserStatusEmpty ? 'long_ago' : null};
}
function user(value: Api.User, scope?: CallScope, redacted = false): Fields {
  const status = value.emojiStatus;
  return {_type: 'User', type: 'user', id: value.id.toString(), display_name: utils.getDisplayName(value) || null,
    username: value.username ?? null, first_name: value.firstName ?? null, last_name: value.lastName ?? null,
    ...(!redacted ? {phone_number: value.phone ?? null} : {}), language_code: value.langCode ?? null, photo: entityPhoto(value, scope),
    emoji_status: status instanceof Api.EmojiStatus || status instanceof Api.EmojiStatusCollectible ?
      {_type: 'EmojiStatus', custom_emoji_id: status.documentId.toString(), until_date: status.until ?? null} : null,
    is_self: Boolean(value.self), is_contact: Boolean(value.contact), is_mutual_contact: Boolean(value.mutualContact),
    is_deleted: Boolean(value.deleted), is_bot: Boolean(value.bot), is_verified: Boolean(value.verified),
    is_restricted: Boolean(value.restricted), is_support: Boolean(value.support), is_scam: Boolean(value.scam),
    is_fake: Boolean(value.fake), is_premium: Boolean(value.premium), dc_id: value.photo instanceof Api.UserProfilePhoto ? value.photo.dcId : null,
    restrictions: restrictions(value.restrictionReason), ...userStatus(value.status)};
}
export function snapshotMe(value: unknown): Fields | null {
  return value instanceof Api.User ? user(value, undefined, true) : null;
}
export function snapshotEntity(value: unknown, scope: CallScope, redacted = false): Fields | null {
  requireActive(scope);
  if (!isEntity(value)) return null;
  if (value instanceof Api.User) return {...user(value, scope, redacted), ref: register(value, scope)};
  const channel = value instanceof Api.Channel || value instanceof Api.ChannelForbidden;
  const community = value instanceof Api.Community || value instanceof Api.CommunityForbidden;
  const full = value instanceof Api.Chat || value instanceof Api.Channel || value instanceof Api.Community;
  return {_type: 'Chat', type: channel || community ? 'channel' : 'chat',
    chat_type: channel ? value.megagroup ? 'supergroup' : 'channel' : community ? null : 'group',
    id: value.id.toString(), chat_id: utils.getPeerId(value), ref: register(value, scope),
    display_name: value.title, title: value.title, username: value instanceof Api.Channel ? value.username ?? null : null,
    photo: full ? entityPhoto(value, scope) : null, members_count: 'participantsCount' in value ? value.participantsCount ?? null : null,
    dc_id: full && value.photo instanceof Api.ChatPhoto ? value.photo.dcId : null,
    is_creator: full && Boolean(value.creator), has_protected_content: 'noforwards' in value && Boolean(value.noforwards),
    ...(value instanceof Api.Channel ? {is_verified: Boolean(value.verified), is_restricted: Boolean(value.restricted),
      is_scam: Boolean(value.scam), is_fake: Boolean(value.fake), is_forum: Boolean(value.forum),
      restrictions: restrictions(value.restrictionReason)} : {}),
  };
}
export function snapshotChat(value: unknown, scope: CallScope): Fields | null {
  if (value instanceof Api.User) {
    const {id, display_name, first_name, last_name, username, photo, is_bot, is_verified, is_scam, is_fake, is_restricted,
      is_support, restrictions, dc_id} = user(value, scope, true);
    return {_type: 'Chat', type: 'user', chat_type: is_bot ? 'bot' : 'private', id, chat_id: id, ref: register(value, scope),
      display_name, first_name, last_name, username, photo, is_bot, is_verified, is_scam, is_fake, is_restricted, is_support,
      restrictions, dc_id};
  }
  return snapshotEntity(value, scope);
}

type PhotoDimensions = {size: string; width: number; height: number; file_size: number};
function dimensions(sizes: Api.TypePhotoSize[] | undefined): PhotoDimensions[] {
  return (sizes ?? []).flatMap(size => {
    if (size instanceof Api.PhotoSize || size instanceof Api.PhotoCachedSize || size instanceof Api.PhotoSizeProgressive && size.sizes.length) {
      const file_size = size instanceof Api.PhotoSize ? size.size : size instanceof Api.PhotoCachedSize ? size.bytes.length : size.sizes.at(-1)!;
      return [{size: size.type, width: size.w, height: size.h, file_size}];
    }
    return [];
  });
}
function thumbnail({size, ...shape}: PhotoDimensions, value: Api.Photo | Api.Document,
  scope: CallScope, source?: Api.Message): Fields {
  return {_type: 'Thumbnail', ...shape, ...mediaFileIds(value, scope, source, size)};
}
export function snapshotPhoto(photo: Api.Photo, scope: CallScope, source?: Api.Message): Fields {
  const sizes = dimensions(photo.sizes);
  const largest = sizes.reduce<PhotoDimensions | undefined>((a, b) => !a || b.width * b.height >= a.width * a.height ? b : a, undefined);
  return {_type: 'Photo', type: 'photo', id: photo.id.toString(), ...mediaFileIds(photo, scope, source),
    width: largest?.width, height: largest?.height, file_size: largest?.file_size, date: photo.date,
    thumbs: sizes.filter(size => size !== largest).map(size => thumbnail(size, photo, scope, source))};
}
function snapshotDocument(doc: Api.Document, scope: CallScope, source?: Api.Message, redacted = false): Fields {
  if (doc.attributes.some(item => item instanceof Api.DocumentAttributeSticker || item instanceof Api.DocumentAttributeCustomEmoji))
    return stickerSnapshot(doc, scope, source);
  const audio = doc.attributes.find(item => item instanceof Api.DocumentAttributeAudio);
  const video = doc.attributes.find(item => item instanceof Api.DocumentAttributeVideo);
  const image = doc.attributes.find(item => item instanceof Api.DocumentAttributeImageSize);
  const animated = doc.attributes.some(item => item instanceof Api.DocumentAttributeAnimated);
  const file = doc.attributes.find(item => item instanceof Api.DocumentAttributeFilename);
  const [name, type] = audio ? audio.voice ? ['Voice', 'voice'] : ['Audio', 'audio'] :
    animated ? ['Animation', 'animation'] : video ? video.roundMessage ? ['VideoNote', 'video_note'] : ['Video', 'video'] :
    ['Document', 'document'];
  return {_type: name, type, id: doc.id.toString(), ...mediaFileIds(doc, scope, source), date: doc.date,
    file_name: file?.fileName ?? null, file_size: doc.size.toString(), size: doc.size.toString(), mime_type: doc.mimeType,
    ...(video || image ? {width: (video ?? image)!.w, height: (video ?? image)!.h} : {}),
    ...(video?.roundMessage ? {length: video.w} : {}), ...(video ? {supports_streaming: Boolean(video.supportsStreaming)} : {}),
    ...(video || audio ? {duration: (audio ?? video)!.duration} : {}),
    ...(audio ? {title: audio.title ?? null, performer: audio.performer ?? null,
      ...(!redacted && audio.waveform ? {waveform: {_type: 'Bytes', data: audio.waveform.toString('base64')}} : {})} : {}),
    thumbs: dimensions(doc.thumbs).map(size => thumbnail(size, doc, scope, source))};
}
function snapshotLocation(geo: Api.TypeGeoPoint): Fields | null {
  return geo instanceof Api.GeoPoint ? {_type: 'Location', type: 'location', latitude: geo.lat, longitude: geo.long,
    horizontal_accuracy: geo.accuracyRadius ?? null} : null;
}
function snapshotMedia(message: NativeMessage, scope: CallScope, redacted: boolean): Fields | null {
  const source = message instanceof Api.Message ? message : undefined;
  const media = message.media;
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo)
    return {...snapshotPhoto(media.photo, scope, source), ttl_seconds: media.ttlSeconds ?? null};
  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document)
    return {...snapshotDocument(media.document, scope, source, redacted), ttl_seconds: media.ttlSeconds ?? null};
  if (media instanceof Api.MessageMediaContact) return redacted ? {type: 'contact'} : {_type: 'Contact', type: 'contact', phone_number: media.phoneNumber,
    first_name: media.firstName, last_name: media.lastName, user_id: media.userId.toString(), vcard: media.vcard};
  if (media instanceof Api.MessageMediaVenue) return {_type: 'Venue', type: 'venue', location: snapshotLocation(media.geo),
    title: media.title, address: media.address, foursquare_id: media.venueId || null, foursquare_type: media.venueType || null};
  if (media instanceof Api.MessageMediaGeo || media instanceof Api.MessageMediaGeoLive) {
    const location = snapshotLocation(media.geo);
    return location && media instanceof Api.MessageMediaGeoLive ? {...location, live_period: media.period,
      heading: media.heading ?? null, proximity_alert_radius: media.proximityNotificationRadius ?? null} : location;
  }
  if (media instanceof Api.MessageMediaDice) return {_type: 'Dice', type: 'dice', value: media.value, emoji: media.emoticon};
  if (media instanceof Api.MessageMediaPoll) return {type: 'poll', ...snapshotPoll(media.poll, media.results)};
  if (media instanceof Api.MessageMediaGame && media.game instanceof Api.Game) {
    const game = media.game;
    return {_type: 'Game', type: 'game', id: game.id.toString(), short_name: game.shortName,
      title: game.title, description: game.description,
      photo: game.photo instanceof Api.Photo ? snapshotPhoto(game.photo, scope) : null,
      animation: game.document instanceof Api.Document ? snapshotDocument(game.document, scope, undefined, redacted) : null};
  }
  if (media instanceof Api.MessageMediaWebPage && media.webpage instanceof Api.WebPage) {
    const web = media.webpage;
    return {_type: 'WebPage', type: 'web_page', id: web.id.toString(), url: web.url,
      display_url: web.displayUrl, site_name: web.siteName ?? null, title: web.title ?? null, description: web.description ?? null,
      photo: web.photo instanceof Api.Photo ? snapshotPhoto(web.photo, scope) : null};
  }
  return media && !(media instanceof Api.MessageMediaEmpty) ? {type: snake(media.className.replace(/^MessageMedia/, ''))} : null;
}

function snapshotReply(reply: unknown): Fields | null {
  if (reply instanceof Api.MessageReplyHeader) return {chat_id: marked(reply.replyToPeerId), message_id: reply.replyToMsgId ?? null,
    top_message_id: reply.replyToTopId ?? null, is_topic_message: Boolean(reply.forumTopic), quote_text: reply.quoteText ?? null,
    quote_entities: snapshotEntities(reply.quoteText ?? '', reply.quoteEntities), quote_offset: reply.quoteOffset ?? null};
  if (reply instanceof Api.MessageReplyStoryHeader) return {chat_id: marked(reply.peer), story_id: reply.storyId};
  return null;
}
function snapshotForward(input: NativeMessage['fwdFrom']): Fields | null {
  if (!(input instanceof Api.MessageFwdHeader)) return null;
  const source = marked(input.fromId);
  return {chat_id: input.fromId instanceof Api.PeerUser ? null : source, sender_id: source,
    sender_name: input.fromName ?? null, date: input.date, message_id: input.channelPost ?? null,
    post_author: input.postAuthor ?? null, saved_from_chat_id: marked(input.savedFromPeer),
    saved_from_message_id: input.savedFromMsgId ?? null, saved_from_sender_id: marked(input.savedFromId),
    saved_from_name: input.savedFromName ?? null, saved_date: input.savedDate ?? null};
}
function snapshotReactions(reactions: Api.TypeMessageReactions | undefined): Fields[] | null {
  if (!(reactions instanceof Api.MessageReactions)) return null;
  return reactions.results.flatMap(({reaction, count, chosenOrder}) => {
    const kind = reaction instanceof Api.ReactionEmoji ? {emoji: reaction.emoticon} :
      reaction instanceof Api.ReactionCustomEmoji ? {custom_emoji_id: reaction.documentId.toString()} : null;
    return kind ? [{_type: 'Reaction', ...kind, count, chosen_order: chosenOrder ?? null}] : [];
  });
}
const scheduled = new WeakSet<NativeMessage>();
export function markScheduledMessages(result: unknown): void {
  const updates = result instanceof Api.Updates || result instanceof Api.UpdatesCombined ? result.updates :
    result instanceof Api.UpdateShort ? [result.update] : [result];
  for (const update of updates) if (update instanceof Api.UpdateNewScheduledMessage && isMessage(update.message))
    scheduled.add(update.message);
}

function serviceFields(message: NativeMessage, scope: CallScope, redacted: boolean): Fields {
  const action = message.action;
  if (!action || action instanceof Api.MessageActionEmpty) return {};
  const service = snake(action.className.replace(/^MessageAction/, ''));
  const common = {service};
  const actionEntities: unknown = message.actionEntities;
  const members = Array.isArray(actionEntities) ? actionEntities.filter(isEntity) : [];
  if (action instanceof Api.MessageActionChatAddUser || action instanceof Api.MessageActionChatCreate) return {
    ...(action instanceof Api.MessageActionChatCreate ? {service: 'group_chat_created', group_chat_created: true} : {service: 'new_chat_members'}),
    new_chat_member_ids: action.users.map(userId => userId.toString()),
    new_chat_members: members.map(item => snapshotEntity(item, scope, redacted))};
  if (action instanceof Api.MessageActionChatDeleteUser) return {service: 'left_chat_member', left_chat_member_id: action.userId.toString(),
    left_chat_member: snapshotEntity(members[0], scope, redacted)};
  if (action instanceof Api.MessageActionChatJoinedByLink || action instanceof Api.MessageActionChatJoinedByRequest) {
    const user = message.sender instanceof Api.User ? snapshotEntity(message.sender, scope, redacted) : null;
    const actor = message.fromId instanceof Api.PeerUser ? message.fromId.userId.toString() : null;
    return {service: 'new_chat_members', new_chat_members: user ? [user] : [], new_chat_member_ids: actor ? [actor] : [],
      ...(action instanceof Api.MessageActionChatJoinedByLink ? {joined_by_link: true, inviter_id: action.inviterId.toString()} :
        {joined_by_request: true})};
  }
  if (action instanceof Api.MessageActionChatEditTitle) return {service: 'new_chat_title', new_chat_title: action.title};
  if (action instanceof Api.MessageActionChatEditPhoto && action.photo instanceof Api.Photo)
    return {service: 'new_chat_photo', new_chat_photo: snapshotPhoto(action.photo, scope)};
  if (action instanceof Api.MessageActionChatDeletePhoto) return {service: 'delete_chat_photo', delete_chat_photo: true};
  if (action instanceof Api.MessageActionChannelCreate) return message.isGroup ?
    {service: 'supergroup_chat_created', supergroup_chat_created: true} : {service: 'channel_chat_created', channel_chat_created: true};
  if (action instanceof Api.MessageActionChatMigrateTo)
    return {service: 'migrate_to_chat_id', migrate_to_chat_id: utils.getPeerId(new Api.PeerChannel({channelId: action.channelId}))};
  if (action instanceof Api.MessageActionChannelMigrateFrom)
    return {service: 'migrate_from_chat_id', migrate_from_chat_id: utils.getPeerId(new Api.PeerChat({chatId: action.chatId}))};
  if (action instanceof Api.MessageActionPinMessage) return {service: 'pinned_message'};
  if (action instanceof Api.MessageActionGameScore) return {service: 'game_high_score', game_high_score: action.score};
  if (action instanceof Api.MessageActionGroupCallScheduled) return {service: 'video_chat_scheduled',
    video_chat_scheduled: {_type: 'VideoChatScheduled', start_date: action.scheduleDate}};
  if (action instanceof Api.MessageActionGroupCall) return action.duration === undefined ?
    {service: 'video_chat_started', video_chat_started: {_type: 'VideoChatStarted'}} :
    {service: 'video_chat_ended', video_chat_ended: {_type: 'VideoChatEnded', duration: action.duration}};
  if (action instanceof Api.MessageActionInviteToGroupCall) return {service: 'video_chat_members_invited',
    video_chat_members_invited: {_type: 'VideoChatMembersInvited', users: action.users.flatMap(userId => {
      const found = message._entities?.get(userId.toString());
      return found instanceof Api.User ? [snapshotEntity(found, scope, redacted)] : [];
    })}};
  if (!redacted && action instanceof Api.MessageActionWebViewDataSentMe) return {service: 'web_app_data',
    web_app_data: {_type: 'WebAppData', button_text: action.text, data: action.data}};
  return common;
}

export function snapshotMessage(message: NativeMessage, scope: CallScope, redacted = false): Fields {
  requireActive(scope);
  if (isAccountServiceMessage(message)) fault('INVALID_RESULT', 'Telegram verification messages are not bridged');
  const peer = message.peerId;
  const type = peer instanceof Api.PeerUser ? 'user' : peer instanceof Api.PeerChat ? 'chat' : 'channel';
  const body = message.rawText, media = snapshotMedia(message, scope, redacted), reply = snapshotReply(message.replyTo);
  const caption = !!media && !['web_page', 'webpage'].includes(String(media.type));
  const entities = snapshotEntities(body, message.entities);
  const sender = snapshotEntity(message.sender, scope, redacted), chatId = messageChatId(message);
  const chat = snapshotChat(message.chat, scope) ?? {_type: 'Chat', type, id: utils.getPeerId(peer, false), chat_id: chatId,
    chat_type: type === 'user' ? 'private' : type === 'chat' ? 'group' : message.isGroup === undefined ? null :
      message.isGroup ? 'supergroup' : 'channel'};
  const fwd = snapshotForward(message.fwdFrom);
  const forwarded = message.forward;
  const from = snapshotEntity(forwarded?.sender, scope, redacted), fromChat = snapshotChat(forwarded?.chat, scope);
  const grouped = id(message.groupedId);
  return {_type: 'Message', ref: register(message, scope), id: message.id, chat_id: chatId, chat,
    peer: {type, id: utils.getPeerId(peer, false)}, sender_id: id(message.senderId), sender,
    from_user: sender?.type === 'user' ? sender : null, sender_chat: sender && sender.type !== 'user' ? sender : null,
    text: !caption && body ? body : null, entities: !caption ? entities : [],
    caption: caption && body ? body : null, caption_entities: caption ? entities : [], date: message.date,
    edit_date: message.editDate ?? null, reply_markup: snapshotMarkup(message.replyMarkup),
    is_private: type === 'user', is_group: Boolean(message.isGroup),
    is_channel: type === 'channel', outgoing: Boolean(message.out),
    reply_to: reply, reply_to_message_id: reply?.message_id ?? null, reply_to_top_message_id: reply?.top_message_id ?? null,
    is_topic_message: reply?.is_topic_message ?? false, fwd_from: fwd, forward_from: from?.type === 'user' ? from : null,
    forward_from_chat: fromChat?.type !== 'user' ? fromChat : null, forward_date: fwd?.date ?? null,
    forward_from_message_id: fwd?.message_id ?? null, forward_sender_name: fwd?.sender_name ?? null,
    forward_signature: fwd?.post_author ?? null, via_bot_id: id(message.viaBotId), via_bot: snapshotEntity(message.viaBot, scope, redacted),
    reactions: snapshotReactions(message.reactions), is_scheduled: scheduled.has(message) && !message.fromScheduled,
    from_scheduled: Boolean(message.fromScheduled),
    views: message.views ?? null, forwards: message.forwards ?? null, author_signature: message.postAuthor ?? null,
    mentioned: Boolean(message.mentioned), has_protected_content: Boolean(message.noforwards),
    has_media_spoiler: Boolean(message.media && 'spoiler' in message.media && message.media.spoiler),
    grouped_id: grouped, media_group_id: grouped, media,
    ...(media?._type ? {[String(media.type)]: media} : {}), ...serviceFields(message, scope, redacted)};
}
export function messageResult(value: unknown, scope: CallScope, optional = false): Fields | null {
  requireActive(scope);
  if (isMessage(value)) return snapshotMessage(value, scope);
  if (optional) return null;
  return fault('INVALID_RESULT', 'Telegram did not return a message');
}

export function resultMessages(result: unknown, scope: CallScope): NativeMessage[] {
  requireActive(scope);
  if (isMessage(result)) return [result];
  markScheduledMessages(result);
  const entities = new Map<string, Entity>();
  if (result instanceof Api.Updates || result instanceof Api.UpdatesCombined || result instanceof Api.messages.Messages ||
      result instanceof Api.messages.MessagesSlice || result instanceof Api.messages.ChannelMessages ||
      result instanceof Api.messages.DiscussionMessage) {
    for (const value of [...result.users, ...result.chats]) if (isEntity(value)) entities.set(utils.getPeerId(value), value);
  }
  const updates = result instanceof Api.Updates || result instanceof Api.UpdatesCombined ? result.updates :
    result instanceof Api.UpdateShort ? [result.update] : [];
  const messages: NativeMessage[] = [];
  if (result instanceof Api.messages.Messages || result instanceof Api.messages.MessagesSlice ||
      result instanceof Api.messages.ChannelMessages || result instanceof Api.messages.DiscussionMessage) {
    messages.push(...result.messages.filter(isMessage));
  }
  for (const update of updates) {
    if (update instanceof Api.UpdateNewMessage || update instanceof Api.UpdateNewChannelMessage ||
        update instanceof Api.UpdateEditMessage || update instanceof Api.UpdateEditChannelMessage ||
        update instanceof Api.UpdateNewScheduledMessage) {
      if (isMessage(update.message)) messages.push(update.message);
    }
  }
  for (const message of messages) if (!message.client) message._finishInit(scope.client, entities);
  return messages;
}
export function editedMessage(result: unknown, chatId: string, messageId: number, scope: CallScope, original?: NativeMessage): Fields {
  const updates = result instanceof Api.Updates || result instanceof Api.UpdatesCombined ? result.updates :
    result instanceof Api.UpdateShort ? [result.update] : [];
  const edits = new Set(updates.flatMap(update => update instanceof Api.UpdateEditMessage || update instanceof Api.UpdateEditChannelMessage ||
    update instanceof Api.UpdateNewScheduledMessage ? [update.message] : []));
  const matches = resultMessages(result, scope).filter(msg => msg.id === messageId && messageChatId(msg) === chatId &&
    (result === msg || edits.has(msg)));
  if (matches.length !== 1 || matches[0] === original)
    return fault('INVALID_RESULT', 'Telegram did not return the edited message');
  return snapshotMessage(matches[0], scope);
}
