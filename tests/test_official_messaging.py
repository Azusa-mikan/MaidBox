"""Official messaging workflows through the real Python worker, with no Telegram host.

Only the socket peer is synthetic: it checks every call before returning a fixture.
The sample plugins exist only in a temporary plugin directory.
"""

import asyncio
import socket
import tempfile
import unittest
from dataclasses import dataclass
from itertools import count
from pathlib import Path
from textwrap import dedent
from types import SimpleNamespace
from unittest.mock import patch

import test_migration as migration
from telebox._runtime import PROTOCOL_VERSION, RUNTIME_VERSION, Runtime
from telebox._scan import scan
from telebox._wire import Wire
from test_migration import GROUP, ME, client, edit, message

PLUGIN = 'official_example'
OTHER_GROUP = '-1001000000002'
DOCUMENT = '9007199254740997'
EPOCH = 1700000000


@dataclass(frozen=True)
class Fault:
    code: str


def user(id, name, **fields):
    return {'_type': 'User', 'type': 'user', 'id': str(id), 'first_name': name, **fields}


def mention(offset, length, id):
    return {'type': 'text_mention', 'offset': offset, 'length': length, 'user_id': str(id)}


class OfficialMessagingTests(unittest.IsolatedAsyncioTestCase):
    send = migration.MigrationTests.send
    receive = migration.MigrationTests.receive
    command = migration.MigrationTests.command

    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='maidbox-official-')))
        self.root = directory / 'plugins'
        self.root.mkdir()
        self.worker = directory / 'worker'
        self.worker.mkdir()
        self.ids = count(1)

    async def start(self, source, *, me=ME):
        (self.root / f'{PLUGIN}.py').write_text(dedent(source), encoding='utf-8')
        runtime_socket, host_socket = socket.socketpair()
        self.addCleanup(runtime_socket.close)
        self.addCleanup(host_socket.close)
        self.host = Wire(host_socket)
        runtime = Runtime(Wire(runtime_socket))
        task = asyncio.create_task(runtime.serve(self.root))

        async def disconnect():
            host_socket.close()
            await asyncio.wait_for(task, 3)

        self.addAsyncCleanup(disconnect)
        self.disconnect = disconnect
        await self.send({'type': 'init', 'protocol_version': PROTOCOL_VERSION,
                         'runtime_version': RUNTIME_VERSION, 'scan': scan(self.root),
                         'tmp_dir': str(self.worker), 'me': me})
        ready = await self.receive()
        self.assertEqual(ready['type'], 'ready', ready)
        self.assertFalse(ready['failures'], ready)
        active = await self.exchange({'type': 'activate'}, lifecycle=True)
        self.assertFalse(active['failures'], active)

    async def exchange(self, frame, *steps, lifecycle=False):
        event = f'e{next(self.ids)}'
        child = f'{event}-plugin'
        if lifecycle:
            steps = (('host', 'scope_open', {}, {'event': child, 'tmp_dir': str(self.worker / child)}),
                     ('host', 'scope_close', {'event': child}, None))
        await self.send({'id': event, 'tmp_dir': str(self.worker / event), **frame})
        for target, method, params, value in steps:
            call = await self.receive()
            self.assertEqual((call['type'], call.get('event'), call.get('target'),
                              call.get('method'), call.get('params')),
                             ('call', event, target, method, params), call)
            await self.respond(call, value)
        result = await self.receive()
        self.assertEqual((result['type'], result['id'], result.get('ok')), ('result', event, True), result)
        return result['value']

    async def respond(self, call, value):
        outcome = ({'ok': False, 'error': {'code': value.code, 'message': 'Synthetic RPC failure'}}
                   if isinstance(value, Fault) else {'ok': True, 'value': value})
        await self.send({'type': 'result', 'id': call['id'], **outcome})

    async def incoming(self, snapshot, *steps, edited=False):
        await self.exchange({'type': 'event', 'kind': 'message', 'message': snapshot,
                             'outgoing': snapshot['outgoing'], 'edited': edited}, *steps)

    async def test_idna_argument_wins_and_reply_is_read_only_on_demand(self):
        await self.start('''
            from telebox import Message, listener

            @listener('punyencode')
            @listener('punydecode')
            async def convert_domain(msg: Message):
                source = await msg.obtain_message()
                if not source:
                    await msg.edit('Give a domain or reply to one.')
                    return
                try:
                    domain = (source.encode('idna').decode('ascii') if msg.command == 'punyencode'
                              else source.encode('ascii').decode('idna'))
                except UnicodeError:
                    await msg.edit('Invalid domain.')
                    return
                original = msg.text
                updated = await msg.edit(f'`{domain}`')
                assert updated is not msg and updated.id == msg.id and msg.text == original
                assert updated.entity_text(updated.entities[0]) == domain
        ''')
        plain = 'bücher.example'
        encoded = 'xn--bcher-kva.example'
        # A reply is present, but the host expects an immediate edit, not a reply fetch.
        await self.command('punyencode', 10, plain, reply=9, steps=[
            edit(10, encoded, [{'type': 'code', 'offset': 0, 'length': 21}]),
        ])
        await self.command('punydecode', 11, reply=10, steps=[
            (f'm:{GROUP}:11', 'get_reply_message', {}, message(GROUP, 10, caption=encoded)),
            edit(11, plain, [{'type': 'code', 'offset': 0, 'length': 14}]),
        ])
        await self.command('punyencode', 12, steps=[edit(12, 'Give a domain or reply to one.')])
        await self.command('punydecode', 13, 'xn--', steps=[edit(13, 'Invalid domain.')])

    async def test_atadmins_pages_and_mentions_only_live_human_administrators(self):
        await self.start('''
            from telebox import Client, Message, filters, listener
            from telebox.enums import ChatMembersFilter

            @listener('atadmins', filters=filters.group)
            async def request_help(client: Client, msg: Message):
                people = [member.user.mention async for member in client.get_chat_members(
                    msg.chat.id, filter=ChatMembersFilter.ADMINISTRATORS)
                    if member.user is not None and not (member.user.is_bot or member.user.is_deleted)]
                if not people:
                    await msg.edit('No human administrators.')
                    return
                header = msg.raw_args or 'Help requested'
                await client.send_message(msg.chat.id, f'{header}: {", ".join(people)}',
                                          reply_to_message_id=msg.reply_to_message_id)
                await msg.safe_delete()
        ''')

        def admin(person, status='administrator'):
            return {'_type': 'ChatMember', 'status': status, 'user': person}

        def page(*items, cursor=None):
            return {'items': list(items), 'cursor': cursor}

        request = {'chat_id': GROUP, 'filter': 'administrators', 'query': '', 'limit': 0}
        helper_bot = admin(user(4101, 'Helper Bot', is_bot=True))
        deleted = admin(user(4102, 'Deleted', is_deleted=True))
        # A page with no eligible users must not terminate iteration early.
        ada = admin(user(4103, '😀 Ada'), 'owner')
        lin = admin(user(4104, 'Lin & Co'))
        text = 'Review: 😀 Ada, Lin & Co'
        entities = [mention(8, 6, 4103), mention(16, 8, 4104)]
        sent = message(GROUP, 22, text, reply=19, outgoing=True, entities=entities)
        await self.command('atadmins', 20, 'Review', reply=19, steps=[
            client('get_chat_members', request, page(helper_bot, deleted, cursor='more-admins')),
            client('get_chat_members', request | {'cursor': 'more-admins'}, page(ada, lin)),
            client('send_message', {'chat_id': GROUP, 'text': text, 'entities': entities,
                                    'reply_to_message_id': 19}, sent),
            (f'm:{GROUP}:20', 'delete', {'revoke': True}, True),
        ])
        await self.command('atadmins', 21, steps=[
            client('get_chat_members', request, page(helper_bot, deleted)),
            edit(21, 'No human administrators.'),
        ])
        await self.command('atadmins', 23, chat='4105')

    async def test_get_status_uses_current_layer_and_preserves_wide_emoji_ids(self):
        source = '''
            from datetime import timedelta, timezone
            from telebox import Client, Message, listener, raw
            from telebox.enums import MessageEntityType
            from telebox.errors import DocumentInvalid

            @listener('get_status')
            async def show_emoji(client: Client, msg: Message):
                if msg.reply_to_message_id is not None:
                    source = await msg.get_reply_message()
                    if source is None or source.from_user is None:
                        await msg.edit('No replied user.')
                        return
                    peer = await client.resolve_peer(source.chat.id)
                    target = raw.types.InputUserFromMessage(peer=peer, msg_id=source.id,
                                                           user_id=source.from_user.id)
                else:
                    account = await client.get_me() if msg.raw_args == 'refresh' else client.me
                    if account is None or not account.is_premium:
                        await msg.edit('Premium required for your own status.')
                        return
                    assert account.is_self and account.id == client.me.id
                    target = raw.types.InputUserSelf()

                try:
                    person, = await client.invoke(raw.functions.users.GetUsers(id=[target]))
                except DocumentInvalid:
                    await msg.edit('Status document unavailable.')
                    return
                status = person.emoji_status if person is not None else None
                if status is None:
                    await msg.edit('No emoji status.')
                    return
                expiry = status.until_date
                if expiry is not None and expiry <= msg.date:
                    await msg.edit('Emoji status expired.')
                    return
                text = f'Emoji <emoji id="{status.custom_emoji_id}">🔥</emoji>'
                if expiry is not None:
                    local = expiry.astimezone(timezone(timedelta(hours=8)))
                    text += f' until {local:%Y-%m-%d %H:%M:%S %z}'
                updated = await msg.edit(text)
                entity, = updated.entities
                assert entity.type == MessageEntityType.CUSTOM_EMOJI
                assert type(entity.custom_emoji_id) is int and entity.document_id == status.custom_emoji_id
                assert updated.entity_text(entity) == '🔥'
        '''
        premium = ME | {'is_premium': True}
        await self.start(source, me=premium)

        def status(until=None):
            return {'_type': 'EmojiStatus', 'custom_emoji_id': DOCUMENT, 'until_date': until}

        def get_user(target, result):
            return client('invoke', {'request': {'_': 'users.getUsers', 'id': [target]}}, result)

        self_target = {'_': 'inputUserSelf'}
        emoji = {'type': 'custom_emoji', 'offset': 6, 'length': 2, 'document_id': DOCUMENT}
        await self.command('get_status', 30, steps=[
            get_user(self_target, [premium | {'emoji_status': status()}]), edit(30, 'Emoji 🔥', [emoji]),
        ])
        await self.command('get_status', 31, 'refresh', steps=[
            client('get_me', {}, premium), get_user(self_target, [premium | {'emoji_status': None}]),
            edit(31, 'No emoji status.'),
        ])
        sender = user('9007199254740999', 'Rin')
        reply = message(GROUP, 29, 'status source', from_user=sender)
        target = {'_': 'inputUserFromMessage', 'peer': {'ref': 'source-chat'}, 'msgId': 29, 'userId': sender['id']}
        await self.command('get_status', 32, reply=29, steps=[
            (f'm:{GROUP}:32', 'get_reply_message', {}, reply),
            client('resolve_peer', {'peer_id': GROUP}, {'_type': 'InputPeer', 'ref': 'source-chat'}),
            get_user(target, [sender | {'emoji_status': status(EPOCH + 100)}]),
            edit(32, 'Emoji 🔥 until 2023-11-15 06:15:00 +0800', [emoji]),
        ])
        await self.command('get_status', 33, steps=[
            get_user(self_target, [premium | {'emoji_status': status(EPOCH - 1)}]),
            edit(33, 'Emoji status expired.'),
        ])
        await self.command('get_status', 34, steps=[
            get_user(self_target, Fault('DOCUMENT_INVALID')), edit(34, 'Status document unavailable.'),
        ])
        await self.exchange({'type': 'shutdown'}, lifecycle=True)
        await self.disconnect()
        await self.start(source, me=ME | {'is_premium': False})
        await self.command('get_status', 35, steps=[edit(35, 'Premium required for your own status.')])
        await self.command('get_status', 36, reply=29, steps=[
            (f'm:{GROUP}:36', 'get_reply_message', {}, None), edit(36, 'No replied user.'),
        ])
        await self.command('get_status', 37, reply=29, steps=[
            (f'm:{GROUP}:37', 'get_reply_message', {}, reply),
            client('resolve_peer', {'peer_id': GROUP}, {'_type': 'InputPeer', 'ref': 'source-chat'}),
            get_user(target, [sender | {'emoji_status': None}]), edit(37, 'No emoji status.'),
        ])

    async def test_keyword_persists_rules_and_targets_only_matching_incoming_messages(self):
        source = r'''
            import re
            from datetime import timedelta
            from telebox import Client, Message, filters, listener, storage
            from telebox.errors import ChatAdminRequired
            from telebox.types import ChatPermissions

            # Defense in depth: this example never moderates outside its synthetic fixtures.
            CHATS = {-1001000000001, -1001000000002}
            SENDERS = {4201, 4202}
            command_scope = filters.chat(CHATS) & filters.me

            def rules(chat_id):
                return storage.get(f'rules:{chat_id}', {})

            @listener('keyword', filters=command_scope)
            async def configure(msg: Message):
                rule_key = f'rules:{msg.chat.id}'
                alias_key = f'inherit:{msg.chat.id}'
                current = rules(msg.chat.id)
                match msg.args:
                    case ['add', action, pattern] if action in ('restrict', 'ban'):
                        try:
                            re.compile(pattern)
                        except re.error:
                            await msg.edit('Invalid rule pattern.')
                            return
                        storage[rule_key] = current | {pattern: action}
                        await msg.edit(f'Rule saved: {action}')
                    case ['list']:
                        await msg.edit(', '.join(f'{pattern}: {current[pattern]}' for pattern in sorted(current))
                                       or 'No rules.')
                    case ['remove', pattern] if pattern in current:
                        del current[pattern]
                        storage[rule_key] = current
                        await msg.edit('Rule removed.')
                    case ['inherit', origin] if origin in {str(chat) for chat in CHATS - {msg.chat.id}}:
                        storage[alias_key] = int(origin)
                        await msg.edit('Inheritance saved.')
                    case _:
                        await msg.edit('Unknown rule command.')

            @listener(filters=filters.chat(CHATS) & filters.incoming & ~filters.forwarded & filters.regex(r'^alert:'),
                      edited=False)
            async def respond(client: Client, msg: Message):
                account, person = client.me, msg.from_user
                if account is None or account.id != 9007199254740993 or person is None or person.id not in SENDERS:
                    return
                inherited = storage.get(f'inherit:{msg.chat.id}')
                for pattern, action in (rules(inherited) | rules(msg.chat.id)).items():
                    if not re.fullmatch(pattern, msg.text or msg.caption):
                        continue
                    until = msg.date + timedelta(minutes=10)
                    try:
                        if action == 'restrict':
                            await client.restrict_chat_member(msg.chat.id, person.id,
                                                              ChatPermissions(can_send_messages=False), until)
                        else:
                            await client.ban_chat_member(msg.chat.id, person.id, until)
                    except ChatAdminRequired:
                        await msg.reply('Action refused: administrator required.', quote=True)
                        return
                    reply = await msg.reply(f'{person.mention}: {action} applied.', quote=True)
                    if action == 'restrict':
                        await reply.delay_delete(15)
                    return
        '''
        await self.start(source)
        flood = user(4201, 'Ada')
        spam = user(4202, 'Lin')
        pattern = 'alert:flood[0-9]+'
        await self.incoming(message(GROUP, 40, 'alert:flood7', from_user=flood))  # No configured rule.
        await self.command('keyword', 41, f'add restrict {pattern}', steps=[edit(41, 'Rule saved: restrict')])
        await self.command('keyword', 42, 'add ban alert:spam', steps=[edit(42, 'Rule saved: ban')])
        await self.command('keyword', 43, f'inherit {GROUP}', chat=OTHER_GROUP, steps=[
            (f'm:{OTHER_GROUP}:43', 'edit', {'text': 'Inheritance saved.', 'entities': []},
             message(OTHER_GROUP, 43, 'Inheritance saved.', outgoing=True)),
        ])
        await self.exchange({'type': 'shutdown'}, lifecycle=True)
        await self.disconnect()
        await self.start(source)
        await self.command('keyword', 44, 'list', steps=[edit(44, f'{pattern}: restrict, alert:spam: ban')])
        await self.command('keyword', 45, f'remove {pattern}', outgoing=False)
        # Keep the allowed author constant to isolate the effect of direction and edit flags.
        await self.incoming(message(GROUP, 46, 'alert:flood7', outgoing=True, from_user=flood))
        await self.incoming(message(GROUP, 47, 'alert:flood7', from_user=flood, forward_date=EPOCH - 1))
        await self.incoming(message(GROUP, 48, 'alert:flood7', from_user=flood), edited=True)
        await self.incoming(message(GROUP, 49, 'alert:flood7 control', from_user=flood))
        await self.incoming(message('-1001000000003', 50, 'alert:flood7', from_user=flood))
        await self.incoming(message(GROUP, 51, 'alert:flood7', from_user=user(4299, 'Unlisted')))

        async def sleep(seconds):
            self.assertEqual(seconds, 15)
            sleeping.set()
            await wake.wait()

        sleeping, wake = asyncio.Event(), asyncio.Event()
        clock = SimpleNamespace(now=EPOCH)
        # Move only the scheduler's clock; the socket deadlines still use real monotonic time.
        job_asyncio = SimpleNamespace(sleep=sleep, create_task=asyncio.create_task,
                                       current_task=asyncio.current_task, gather=asyncio.gather)
        with (patch('telebox._jobs.time', SimpleNamespace(time=lambda: clock.now)),
              patch('telebox._jobs.asyncio', job_asyncio)):
            msg = message(OTHER_GROUP, 52, caption='alert:flood7', from_user=flood)
            text, entities = 'Ada: restrict applied.', [mention(0, 3, 4201)]
            reply = message(OTHER_GROUP, 53, text, outgoing=True, reply=52, entities=entities)
            await self.incoming(msg,
                client('restrict_chat_member', {'chat_id': OTHER_GROUP, 'user_id': flood['id'],
                                                'permissions': {'_type': 'ChatPermissions', 'can_send_messages': False},
                                                'until_date': EPOCH + 600}, reply['chat']),
                (msg['ref'], 'reply', {'text': text, 'entities': entities, 'quote': True}, reply),
            )
            await asyncio.wait_for(sleeping.wait(), 3)
            clock.now += 15
            wake.set()
            due = await self.receive()
            self.assertEqual((due['type'], due['plugin']), ('background', PLUGIN), due)
            await self.respond(due, None)
            await self.exchange({'type': 'event', 'kind': 'background', 'plugin': PLUGIN, 'task': due['task']},
                                client('delete_messages', {'chat_id': OTHER_GROUP, 'message_ids': 53, 'revoke': True}, 1))

        msg = message(GROUP, 54, 'alert:spam', from_user=spam)
        ban = {'chat_id': GROUP, 'user_id': spam['id'], 'until_date': EPOCH + 600}
        text, entities = 'Lin: ban applied.', [mention(0, 3, 4202)]
        await self.incoming(msg, client('ban_chat_member', ban, True),
                            (msg['ref'], 'reply', {'text': text, 'entities': entities, 'quote': True},
                             message(GROUP, 55, text, outgoing=True, reply=54, entities=entities)))

        msg = message(GROUP, 56, 'alert:spam', from_user=spam)
        denied = 'Action refused: administrator required.'
        await self.incoming(msg, client('ban_chat_member', ban, Fault('CHAT_ADMIN_REQUIRED')),
                            (msg['ref'], 'reply', {'text': denied, 'entities': [], 'quote': True},
                             message(GROUP, 57, denied, outgoing=True, reply=56)))
        await self.command('keyword', 58, f'remove {pattern}', steps=[edit(58, 'Rule removed.')])
        await self.incoming(message(OTHER_GROUP, 59, 'alert:flood7', from_user=flood))
        await self.command('keyword', 60, 'add restrict [', steps=[edit(60, 'Invalid rule pattern.')])
        await self.command('keyword', 61, 'list', steps=[edit(61, 'alert:spam: ban')])
