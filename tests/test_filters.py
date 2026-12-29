import asyncio
import re
import unittest
from types import SimpleNamespace

from telebox import Message, filters


def message(**fields):
    return SimpleNamespace(**{
        'text': None, 'caption': None, 'matches': None, 'outgoing': False, 'edited': False,
        'edit_date': None, 'chat': SimpleNamespace(id=-100123, type='supergroup', username='CamelCase'),
        'from_user': SimpleNamespace(id=9007199254740993, username='Alice', is_bot=False, is_self=False),
        'command': None, 'command_parts': None, 'raw_args': '', **fields,
    })


class FilterTest(unittest.IsolatedAsyncioTestCase):
    async def test_custom_async_and_sync_compose_and_short_circuit(self):
        client = SimpleNamespace(me=SimpleNamespace(id=100))
        calls = []

        def starts_with(flt, app, update):
            calls.append(('sync', app))
            return update.text.startswith(flt.prefix)

        async def ends_with(flt, app, update):
            await asyncio.sleep(0)
            calls.append(('async', app))
            return update.text.endswith(flt.suffix)

        start = filters.create(starts_with, name='StartsWith', prefix='a')
        end = filters.create(ends_with, suffix='z')
        self.assertEqual(type(start).__name__, 'StartsWith')
        self.assertTrue(await start(client, message(text='alpha')))
        calls.clear()
        self.assertFalse(await filters.matches(start & end, client, message(text='bz')))
        self.assertTrue(await filters.matches(start | end, client, message(text='ab')))
        self.assertEqual(calls, [('sync', client), ('sync', client)])
        calls.clear()
        self.assertTrue(await filters.matches(start & ~end, client, message(text='ab')))
        self.assertEqual(calls, [('sync', client), ('async', client)])

    async def test_keyword_filters_and_callable_mix(self):
        client = SimpleNamespace(me=SimpleNamespace(id=100))
        predicate = filters.normalize(lambda m: m.text is not None) & filters.conditions(
            groups_only=True, incoming=True, outgoing=False, ignore_edited=True, is_reply=True,
            chat='@CAMELCASE', from_user=['9007199254740993'], regex=re.compile('hello', re.I),
        )
        update = message(text='Hello there', reply_to_message_id=42)
        self.assertTrue(await filters.matches(predicate, client, update))
        for attr, replacement in [('edited', True), ('outgoing', True), ('reply_to_message_id', None), ('text', None)]:
            with self.subTest(attr=attr):
                before = getattr(update, attr)
                setattr(update, attr, replacement)
                self.assertFalse(await filters.matches(predicate, client, update))
                setattr(update, attr, before)
        for options in ({'incomng': True}, {'incoming': 'false'}, {'chat': [{}]}, {'regex': 123}):
            with self.subTest(options=options), self.assertRaises(TypeError):
                filters.conditions(**options)

    async def test_projected_service_and_preview_filters_match_only_their_fields(self):
        fixtures = {
            'game_high_score': 0,
            'video_chat_started': {'_type': 'VideoChatStarted'},
            'video_chat_ended': {'_type': 'VideoChatEnded', 'duration': 0},
            'video_chat_members_invited': {'_type': 'VideoChatMembersInvited', 'users': []},
            'web_page': {'_type': 'WebPage', 'id': '42', 'url': 'https://example.com', 'display_url': 'example.com'},
        }
        blank = Message(id=1)
        for name, value in fixtures.items():
            with self.subTest(name=name):
                self.assertIn(name, filters.__all__)
                predicate = getattr(filters, name)
                snapshot = {'id': 2, name: value}
                if name != 'web_page':
                    snapshot['service'] = name
                positive = Message._from_snapshot(snapshot, None)
                self.assertTrue(await predicate(None, positive))
                self.assertFalse(await predicate(None, blank))
                self.assertTrue(await filters.conditions(**{name: True})(None, positive))
                self.assertFalse(await filters.conditions(**{name: False})(None, positive))
                for other in fixtures.keys() - {name}:
                    self.assertFalse(await getattr(filters, other)(None, positive))

    async def test_scheduled_and_from_scheduled_are_distinct_from_update_direction(self):
        queued = Message._from_snapshot({'id': 1, 'is_scheduled': True, 'from_scheduled': False,
                                         'outgoing': True, 'edited': True}, None)
        delivered = Message._from_snapshot({'id': 2, 'is_scheduled': False, 'from_scheduled': True,
                                            'outgoing': True, 'edited': False}, None)
        ordinary = Message._from_snapshot({'id': 3, 'is_scheduled': False, 'from_scheduled': False,
                                           'outgoing': True, 'edited': True}, None)
        pending = filters.scheduled & ~filters.from_scheduled & filters.outgoing & filters.edited
        sent = filters.conditions(scheduled=False, from_scheduled=True, outgoing=True, ignore_edited=True)
        for predicate, expected in ((pending, (True, False, False)), (sent, (False, True, False))):
            self.assertEqual(tuple([await predicate(None, msg) for msg in (queued, delivered, ordinary)]), expected)
        self.assertIn('scheduled', filters.__all__)
        self.assertIn('from_scheduled', filters.__all__)

    async def test_pinned_service_matches_without_prefetching_pinned_message(self):
        pinned = Message._from_snapshot({'id': 2, 'service': 'pinned_message'}, None)
        other_service = Message._from_snapshot({'id': 3, 'service': 'new_chat_members'}, None)
        ordinary_reply = Message._from_snapshot({'id': 4, 'reply_to_message_id': 2}, None)
        self.assertIsNone(pinned.pinned_message)
        predicate = filters.pinned_message & filters.service
        self.assertTrue(await predicate(None, pinned))
        self.assertTrue(await filters.conditions(pinned_message=True)(None, pinned))
        self.assertFalse(await filters.pinned_message(None, other_service))
        self.assertFalse(await filters.pinned_message(None, ordinary_reply))

    async def test_raw_callable_returns_awaitable_and_errors_are_not_retried(self):
        client = SimpleNamespace(me=SimpleNamespace(id=100))
        calls = []

        async def received(app, msg):
            return app.me.id == 100 and msg.text == 'yes'

        def predicate(app, msg):
            return received(app, msg)

        def broken(app, msg):
            calls.append(msg)
            raise TypeError('in the predicate')

        update = message(text='yes')
        self.assertTrue(await filters.matches(predicate, client, update))
        with self.assertRaisesRegex(TypeError, 'in the predicate'):
            await filters.matches(broken, client, update)
        self.assertEqual(calls, [update])

    async def test_regex_populates_and_clears_matches_on_caption(self):
        update = message(caption='v1, then v23')
        predicate = filters.caption & filters.regex(r'v(\d+)')
        self.assertTrue(await predicate(None, update))
        self.assertEqual([match[1] for match in update.matches], ['1', '23'])
        update.caption = 'nothing here'
        self.assertFalse(await predicate(None, update))
        self.assertIsNone(update.matches)

    async def test_command_addressing_quoted_args_and_registry_metadata(self):
        client = SimpleNamespace(me=SimpleNamespace(username='MaidBot'))
        command = filters.command(['echo', 'a+b'], prefixes=['!', '!!'])
        update = message(caption=r'''!!Echo@MAIDBOT "two words" 'it\'s' "" normal''')
        self.assertTrue(await command(client, update))
        self.assertEqual(update.command_parts, ['echo', 'two words', "it's", '', 'normal'])
        self.assertIsNone(update.command)
        for text in ('!echo@anotherbot', '!echoed', '! echo', '!aaab'):
            self.assertFalse(await command(client, message(text=text)))
        decorated = message(text='!a+b newer', command='alias', raw_args='  original  ')
        self.assertTrue(await command(client, decorated))
        self.assertEqual(decorated.command_parts, ['a+b', 'newer'])
        self.assertEqual((decorated.command, decorated.raw_args), ('alias', '  original  '))

    async def test_peer_filters_saved_messages_and_mutable_membership(self):
        self_user = SimpleNamespace(id=100, username='Me', is_self=True, is_bot=False)
        client = SimpleNamespace(me=self_user)
        saved = message(chat=SimpleNamespace(id=100, username='me', type='private'), from_user=self_user)
        sent_to_group = message(from_user=self_user, outgoing=True)
        predicate = filters.private & filters.chat('self') & filters.incoming & filters.me & filters.user('ME')
        self.assertTrue(await predicate(client, saved))
        self.assertFalse(await predicate(client, sent_to_group))
        senders = filters.user()
        senders.add('@ALICE')
        self.assertTrue(await senders(client, message()))
        senders.discard('@Alice')
        self.assertFalse(await senders(client, message()))
