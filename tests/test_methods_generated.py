from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase

from telebox._context import EventContext, TelegramError, current_event
from telebox._methods import ClientMethods, MessageMethods
from telebox.enums import ChatMembersFilter, ChatMemberStatus, ChatType
from telebox.types import Chat, User


class StubClient(ClientMethods):
    def __init__(self):
        self.calls = []
        self.closed_cursor = False

    async def _request(self, method, params):
        self.calls.append((method, params))
        return params

    async def _iterate(self, method, params):
        self.calls.append((method, params))
        try:
            yield 'first'
            yield 'second'
        finally:
            self.closed_cursor = True


class BoundMessage(MessageMethods):
    def __init__(self, client, *, private):
        self.client = client
        self.chat = -100123456789
        self.id = 23
        self.is_private = private
        self.reply_markup = None
        self.active = True

    def _check(self):
        if not self.active:
            raise RuntimeError('expired message')


class GeneratedMethodsTest(IsolatedAsyncioTestCase):
    async def test_explicit_reply_beats_default_quote_and_stale_proxy_never_dispatches(self):
        client = StubClient()
        message = BoundMessage(client, private=False)
        await message.reply_photo('photo.jpg', reply_to_message_id=99)
        await message.reply_photo('photo.jpg')
        self.assertEqual([p['reply_to_message_id'] for _, p in client.calls], [99, 23])
        message.active = False
        with self.assertRaisesRegex(RuntimeError, 'expired message'):
            await message.forward('me')
        self.assertEqual([name for name, _ in client.calls], ['send_photo', 'send_photo'])

    async def test_copy_preserves_keyboard_only_when_omitted_and_click_accepts_binary(self):
        client = StubClient()
        message = BoundMessage(client, private=True)
        url = SimpleNamespace(text='Help', url='https://example.test')
        callback = SimpleNamespace(text='Run', callback_data=b'\0\xff')
        message.reply_markup = SimpleNamespace(inline_keyboard=[[url, callback]])
        await message.copy('me')
        await message.copy('me', reply_markup=None)
        self.assertIs(client.calls[0][1]['reply_markup'], message.reply_markup)
        self.assertIsNone(client.calls[1][1]['reply_markup'])
        self.assertEqual(await message.click('Help'), 'https://example.test')
        self.assertEqual((await message.click(1, 0, timeout=3))['callback_data'], b'\0\xff')
        self.assertEqual(client.calls[-1][1]['timeout'], 3)

    async def test_closing_a_partial_iterator_closes_its_source(self):
        client = StubClient()
        stream = client.get_chat_history('me', offset_id=9)
        self.assertEqual(client.calls, [])
        self.assertEqual(await anext(stream), 'first')
        await stream.aclose()
        self.assertTrue(client.closed_cursor)
        self.assertEqual(client.calls[0][1]['offset_id'], 9)


class BoundEntityMethodsTest(IsolatedAsyncioTestCase):
    def setUp(self):
        self.calls = []
        self.responses = []
        self.event = EventContext('bound', self)
        self.addCleanup(current_event.reset, current_event.set(self.event))
        self.addCleanup(self.event.close)

    async def call(self, event, target, method, params):
        self.calls.append((target, method, params))
        return self.responses.pop(0)

    def revoke(self, event):
        pass

    async def test_members_can_be_iterated_directly_and_close_the_host_page(self):
        chat = Chat(id=-123, type=ChatType.GROUP)._bind(self.event, 'group')
        self.responses.extend([{'items': [{'_type': 'ChatMember', 'status': 'administrator',
                                           'user': {'_type': 'User', 'id': '123', 'ref': 'admin'}}],
                                'cursor': 'more-members'}, None])
        members = chat.get_members('Ada', filter=ChatMembersFilter.ADMINISTRATORS)
        self.assertEqual(self.calls, [])
        async for member in members:
            self.assertEqual(member.user.id, 123)
            self.assertIs(member.status, ChatMemberStatus.ADMINISTRATOR)
            break
        await members.aclose()
        self.assertEqual(self.calls, [
            ('client', 'get_chat_members', {'chat_id': {'ref': 'group'}, 'query': 'Ada',
                                             'limit': 0, 'filter': 'administrators'}),
            ('client', 'release_page', {'cursor': 'more-members'}),
        ])

    async def test_user_operations_are_lazy_and_cannot_use_a_cross_event_reference(self):
        user = User(id=123)._bind(self.event, 'user')
        self.responses.extend([True, True, [{'_type': 'Chat', 'id': '-456', 'chat_type': 'group'}]])
        block, unblock, shared = user.block(), user.unblock(), user.get_common_chats()
        self.assertEqual(self.calls, [])
        self.assertTrue(await block)
        self.assertTrue(await unblock)
        self.assertEqual([chat.id for chat in await shared], [-456])
        self.assertEqual(self.calls, [("client", method, {'user_id': {'ref': 'user'}})
                                     for method in ('block_user', 'unblock_user', 'get_common_chats')])

        pending = user.block()
        other = EventContext('unrelated', self)
        token = current_event.set(other)
        try:
            with self.assertRaises(TelegramError) as error:
                await pending
            self.assertEqual(error.exception.code, 'INVALID_REF')
            with self.assertRaises(TelegramError) as error:
                user.unblock()
            self.assertEqual(error.exception.code, 'INVALID_REF')
            self.assertEqual(len(self.calls), 3)
        finally:
            other.close()
            current_event.reset(token)
