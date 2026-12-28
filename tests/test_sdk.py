import asyncio
import unittest
from pathlib import Path

from telebox import Channel, Message, MessageEntity, TelegramError, User, client, raw
from telebox._context import EventContext, current_event


CHAT = -1009223372036854775807
WIDE = 9223372036854775807


def snapshot(id=42, **fields):
    return {'ref': f'm{id}', 'id': id, 'chat_id': str(CHAT), 'peer': {'type': 'channel', 'id': str(WIDE)},
            'text': 'A😀B', **fields}


class Host:
    def __init__(self):
        self.calls = []
        self.respond = None

    async def call(self, event, target, method, params):
        self.calls.append((target, method, params))
        return await self.respond(method, params)

    def revoke(self, event):
        pass


class SdkTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.host = Host()
        self.event = EventContext('sdk-test', self.host)
        token = current_event.set(self.event)
        self.addCleanup(current_event.reset, token)
        self.addCleanup(self.event.close)

    def test_command_args_preserve_raw_text(self):
        text = '  123456\t7\n  广告刷屏  '
        msg = Message._from_snapshot(snapshot(), self.event, command='ban', raw_args=text)
        self.assertEqual(msg.args, ['123456', '7', '广告刷屏'])
        self.assertEqual(msg.raw_args, text)
        self.assertIs(msg.args, msg.args)

        for command, raw_args in ((None, ''), ('ban', ''), ('ban', ' \t\n')):
            msg = Message._from_snapshot(snapshot(), self.event, command=command, raw_args=raw_args)
            self.assertEqual(msg.args, [])
            self.assertEqual(msg.raw_args, raw_args)

    async def test_utf16_entities_and_format_options(self):
        msg = Message._from_snapshot(snapshot(entities=[{'type': 'custom_emoji', 'offset': 1, 'length': 2,
                                                         'document_id': str(WIDE)}]), self.event)
        self.assertEqual(msg.chat.id, CHAT)
        self.assertEqual(msg.entities[0].document_id, WIDE)
        self.assertEqual(msg.entity_text(msg.entities[0]), '😀')
        self.assertEqual(msg.entity_text(MessageEntity('bold', 3, 1)), 'B')
        for entity in (MessageEntity('bold', 2, 1), MessageEntity('bold', 1, 1), MessageEntity('bold', 4, 1)):
            with self.assertRaises(ValueError):
                await msg.edit(msg.text, entities=[entity])
        with self.assertRaises(ValueError):
            await msg.edit(msg.text, parse_mode='html', entities=[])
        with self.assertRaises(ValueError):
            await msg.edit(msg.text, entities=[MessageEntity('text_link', 3, 1)])
        self.assertEqual(self.host.calls, [])

        async def respond(method, params):
            return None

        self.host.respond = respond
        self.assertIsNone(await msg.edit(msg.text, entities=msg.entities))
        self.assertIsNone(await msg.edit('<b>literal</b>'))
        self.assertEqual(self.host.calls, [('m42', 'edit', {'text': msg.text, 'entities': [
            {'type': 'custom_emoji', 'offset': 1, 'length': 2, 'document_id': str(WIDE)},
        ]}), ('m42', 'edit', {'text': '<b>literal</b>'})])
        self.assertEqual(msg.text, 'A😀B')

    async def test_sender_snapshot_and_scope_are_local(self):
        msg = Message._from_snapshot(snapshot(sender={'ref': 'channel', 'type': 'channel', 'id': str(WIDE),
                                                      'title': 'Announcements'}), self.event)
        self.assertIsNone(msg.from_user)
        self.assertIsInstance(msg.sender_chat, Channel)
        self.assertIs(await msg.get_sender(), msg.sender_chat)
        self.assertIsNone(await msg.get_reply_message())
        self.assertEqual(self.host.calls, [])
        self.event.close()
        self.assertEqual(msg.sender_chat.title, 'Announcements')
        for call in (msg.get_sender, msg.get_reply_message):
            with self.assertRaises(TelegramError) as error:
                await call()
            self.assertEqual(error.exception.code, 'INVALID_REF')

    async def test_queries_share_success_cancel_and_retry_failures(self):
        entered, responded = asyncio.Event(), asyncio.Event()
        msg = Message._from_snapshot(snapshot(reply_to={'message_id': 41, 'top_message_id': 40}), self.event)
        self.assertEqual(msg.reply_to_message_id, 41)
        self.assertEqual(msg.reply_to.top_message_id, 40)

        async def respond(method, params):
            entered.set()
            await responded.wait()
            return snapshot(41)

        self.host.respond = respond
        cancelled = asyncio.create_task(msg.get_reply_message())
        await entered.wait()
        other = asyncio.create_task(msg.get_reply_message())
        cancelled.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await cancelled
        responded.set()
        reply = await other
        self.assertIs(await msg.get_reply_message(), reply)
        self.assertEqual(len(self.host.calls), 1)

        async def users(method, params):
            if len(self.host.calls) == 2:
                raise TelegramError('CALL_TIMEOUT', 'Timed out')
            return {'ref': 'u1', 'type': 'user', 'id': str(WIDE), 'first_name': 'Alice'}

        self.host.respond = users
        with self.assertRaisesRegex(TelegramError, 'Timed out'):
            await client.get_users(WIDE)
        user = await client.get_users(WIDE)
        self.assertIsInstance(user, User)
        self.assertIs(await client.get_users(WIDE), user)
        self.assertEqual(self.host.calls[-1][2], {'user_id': str(WIDE)})
        self.assertEqual(len(self.host.calls), 3)

    async def test_single_lookup_and_lazy_short_history_pages(self):
        async def respond(method, params):
            if method == 'get_messages':
                return None
            return {0: [snapshot(9)], 9: [snapshot(8), snapshot(7)]}[params['offset_id']]

        self.host.respond = respond
        for invalid in (True, 0, -1, 1 << 31, 1.0):
            with self.assertRaises((ValueError, TypeError)):
                await client.get_messages(CHAT, invalid)
        self.assertEqual(self.host.calls, [])
        self.assertIsNone(await client.get_messages(CHAT, (1 << 31) - 1))
        self.assertEqual(self.host.calls.pop(), ('client', 'get_messages',
                                                  {'chat_id': str(CHAT), 'message_id': (1 << 31) - 1}))
        self.assertEqual([msg async for msg in client.get_chat_history(CHAT, 0)], [])
        with self.assertRaises(ValueError):
            await anext(client.get_chat_history(CHAT, -1))
        history = client.get_chat_history(CHAT, 3)
        self.assertEqual(self.host.calls, [])
        self.assertEqual((await anext(history)).id, 9)
        self.assertEqual(len(self.host.calls), 1)
        self.assertEqual([msg.id async for msg in history], [8, 7])
        self.assertEqual([request[2] for request in self.host.calls], [
            {'chat_id': str(CHAT), 'limit': 3, 'offset_id': 0},
            {'chat_id': str(CHAT), 'limit': 2, 'offset_id': 9},
        ])

    async def test_raw_nested_values_and_local_paths(self):
        async def respond(method, params):
            if method == 'invoke':
                if params['request']['_'] == 'messages.getOnlines':
                    return {'_': 'chatOnlines', 'onlines': 7}
                return {'_': 'updatesTooLong'}
            return snapshot()

        self.host.respond = respond
        result = await client.invoke(raw.functions.messages.GetOnlines(peer=CHAT))
        self.assertIsInstance(result, raw.types.ChatOnlines)
        self.assertEqual(result.onlines, 7)
        with self.assertRaises(TypeError):
            await client.invoke(raw.functions.messages.SendReaction(peer=CHAT, msg_id=1, reaction=[{'_': 'reactionEmoji'}]))
        self.assertEqual(len(self.host.calls), 1)
        await client.invoke(raw.functions.messages.SendReaction(peer=CHAT, msg_id=1, reaction=[
            raw.types.ReactionCustomEmoji(document_id=WIDE),
        ]))
        self.assertEqual(self.host.calls[-1][2]['request']['reaction'], [
            {'_': 'reactionCustomEmoji', 'documentId': str(WIDE)},
        ])
        await client.send_photo(CHAT, Path('a picture.jpg'), '<b>photo</b>', parse_mode='html')
        self.assertEqual(self.host.calls[-1][2], {'chat_id': str(CHAT), 'path': str(Path('a picture.jpg').absolute()),
                                                  'caption': '<b>photo</b>', 'parse_mode': 'html'})
