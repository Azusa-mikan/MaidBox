import { Api, helpers } from 'teleproto';
import { fault, invokeNative, page, peer, requireActive, snapshotPhoto, type CallScope, type Fields } from './api';
import { optionalInt, userPeer } from './accounts-shared';

export async function get_chat_photos_count(p: Fields, s: CallScope) {
  const target = await s.client.getInputEntity(peer(p.chat_id, s));
  if (target instanceof Api.InputPeerChat || target instanceof Api.InputPeerChannel || target instanceof Api.InputPeerChannelFromMessage) {
    const result = await invokeNative(new Api.messages.GetSearchCounters({peer: target, filters: [new Api.InputMessagesFilterChatPhotos()]}), s);
    return result[0]?.count ?? fault('INVALID_RESULT', 'Telegram did not return a chat photo count');
  }
  const result = await invokeNative(new Api.photos.GetUserPhotos({
    userId: userPeer(target), offset: 0, maxId: helpers.returnBigInt('0'), limit: 1,
  }), s);
  return result instanceof Api.photos.PhotosSlice ? result.count : result.photos.length;
}

export async function get_chat_photos(p: Fields, s: CallScope) {
  const chat = peer(p.chat_id, s);
  const limit = optionalInt(p.limit) || Infinity;
  return page(p, s, async function* () {
    const target = await s.client.getInputEntity(chat);
    if (target instanceof Api.InputPeerChat || target instanceof Api.InputPeerChannel || target instanceof Api.InputPeerChannelFromMessage) {
      const result = target instanceof Api.InputPeerChat
        ? await invokeNative(new Api.messages.GetFullChat({chatId: target.chatId}), s)
        : await invokeNative(new Api.channels.GetFullChannel({channel: target}), s);
      const full = result.fullChat;
      const current = 'chatPhoto' in full && full.chatPhoto instanceof Api.Photo ? full.chatPhoto : undefined;
      let yielded = 0;
      if (current) {
        yield current;
        if (++yielded >= limit) return;
      }
      requireActive(s);
      // Teleproto's iterator declaration omits service messages, which chat-photo search returns.
      const history: AsyncIterable<Api.TypeMessage> = s.client.iterMessages(target, {filter: new Api.InputMessagesFilterChatPhotos()});
      for await (const message of history) {
        requireActive(s);
        if (!(message instanceof Api.MessageService) || !(message.action instanceof Api.MessageActionChatEditPhoto)) continue;
        const photo = message.action.photo;
        if (!(photo instanceof Api.Photo) || current?.id.equals(photo.id)) continue;
        yield photo;
        if (++yielded >= limit) return;
      }
    } else {
      const userId = userPeer(target);
      const maxId = helpers.returnBigInt('0');
      let yielded = 0;
      let offset = 0;
      while (yielded < limit) {
        const result = await invokeNative(new Api.photos.GetUserPhotos({userId, offset, maxId, limit: Math.min(100, limit - yielded)}), s);
        if (!result.photos.length) return;
        offset += result.photos.length;
        for (const photo of result.photos) {
          if (!(photo instanceof Api.Photo)) continue;
          yield photo;
          if (++yielded >= limit) return;
        }
        if (!(result instanceof Api.photos.PhotosSlice) || offset >= result.count) return;
      }
    }
  }, photo => snapshotPhoto(photo, s));
}
