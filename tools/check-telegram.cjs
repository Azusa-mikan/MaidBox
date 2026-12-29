const assert = require('node:assert/strict');

function fixedTelegram(requireLocal) {
  const { Api, helpers, utils } = requireLocal('teleproto');
  const { NewMessage } = requireLocal('teleproto/events');
  const me = new Api.User({ id: helpers.returnBigInt('123'), self: true, firstName: 'MaidBox artifact check' });
  const ada = '9007199254741123', grace = '9007199254741127';
  const users = new Map([['123', me], ...[[ada, 'Ada'], [grace, 'Grace']].map(([id, firstName]) => [id,
    new Api.User({ id: helpers.returnBigInt(id), firstName, accessHash: helpers.returnBigInt('17') }),
  ])]);
  const handlers = new Map();
  const requests = { edits: [], users: [], history: [], sends: [] };
  const date = 1_700_000_000;
  const peerId = new Api.PeerUser({ userId: users.get(ada).id });
  const owner = new Api.PeerUser({ userId: me.id });
  function message(id, text, { out = true, entities, replyTo } = {}) {
    const msg = new Api.Message({ id, peerId, fromId: out ? owner : peerId, message: text, date, out,
      entities, replyTo: replyTo === undefined ? undefined : new Api.MessageReplyHeader({ replyToMsgId: replyTo }),
    });
    msg._finishInit(client, users);
    return msg;
  }
  const client = {
    _entityCache: { get: id => utils.getInputPeer(users.get(String(id))) },
    getMe: async () => me,
    getInputEntity: async peer => peer instanceof Api.InputUser || peer instanceof Api.InputPeerUser
      ? utils.getInputPeer(peer) : utils.getInputPeer(users.get(utils.getPeerId(peer))),
    getPeerId: async peer => utils.getPeerId(peer),
    addEventHandler: (handler, builder) => handlers.set(handler, builder),
    removeEventHandler: handler => handlers.delete(handler),
    async invoke(request) {
      if (request instanceof Api.users.GetUsers && requests.users.length === 2) {
        assert(request.id.every(user => user instanceof Api.InputUser), 'Raw did not resolve InputUser');
      }
      await request.resolve(client, utils);
      request.getBytes();
      if (request instanceof Api.messages.EditMessage) {
        assert.equal(utils.getPeerId(request.peer), ada);
        assert.equal(request.id, 50);
        assert.equal(request.message, 'A😀B');
        assert.equal(request.entities.length, 1);
        const [bold] = request.entities;
        assert(bold instanceof Api.MessageEntityBold);
        requests.edits.push([request.id, bold.offset, bold.length]);
        const edited = message(request.id, request.message, { entities: request.entities });
        return new Api.UpdateShort({ date, update: new Api.UpdateEditMessage({ message: edited, pts: 1, ptsCount: 1 }) });
      }
      if (request instanceof Api.users.GetUsers) {
        const ids = request.id.map(user => {
          assert(user instanceof Api.InputUser);
          return user.userId.toString();
        });
        requests.users.push(ids);
        return ids.map(id => {
          assert(users.has(id), `Unexpected user ${id}`);
          return users.get(id);
        });
      }
      if (request instanceof Api.messages.GetHistory) {
        assert.equal(utils.getPeerId(request.peer), ada);
        requests.history.push([request.offsetId, request.limit]);
        const ids = request.offsetId === 0 ? Array.from({ length: 33 }, (_, index) => 100 - index) : [67, 66];
        assert(request.offsetId === 0 || request.offsetId === 68);
        return new Api.messages.Messages({ messages: ids.map(id => message(id, `history ${id}`)), topics: [], chats: [], users: [] });
      }
      if (request instanceof Api.messages.SendMessage) {
        assert.equal(utils.getPeerId(request.peer), ada);
        requests.sends.push(request.message);
        assert.equal(request.message, 'artifact prompt');
        const reply = new Api.UpdateNewMessage({ message: message(52, 'early reply', { out: false, replyTo: 51 }),
          pts: 2, ptsCount: 1 });
        // Deliver the reply before sending resolves; edited-message builders reject new updates.
        for (const [handler, builder] of handlers) {
          if (!(builder instanceof NewMessage)) continue;
          const event = builder.build(reply);
          if (event) await handler(event);
        }
        return new Api.UpdateShortSentMessage({ id: 51, date, out: true, pts: 3, ptsCount: 1 });
      }
      throw new Error(`Unexpected fixture Telegram request: ${request.className}`);
    },
  };
  return { client, handlers, message, requests, ada, grace };
}

module.exports = { fixedTelegram };
