"""Behavioral ports of five workflows, with synthetic fixtures at the host boundary."""

import asyncio
import socket
import tempfile
import unittest
from datetime import UTC, datetime
from itertools import count
from pathlib import Path
from textwrap import dedent
from unittest.mock import patch

import httpx

from telebox._runtime import PROTOCOL_VERSION, RUNTIME_VERSION, Runtime
from telebox._scan import scan
from telebox._services import _scope, service_scope
from telebox._wire import Wire, encode

GROUP = '-1001000000001'
RESOURCE_BOT = '9001'
MUSIC_BOT = '9002'
ME = {'_type': 'User', 'type': 'user', 'id': '9007199254740993', 'is_self': True, 'first_name': 'Tester'}
FLOOD_ERROR = {'code': '420', 'message': 'FLOOD_WAIT_7', 'value': 7}


def message(chat, mid, text=None, *, outgoing=False, reply=None, **fields):
    group = chat.startswith('-100')
    if outgoing:
        sender = ME
    else:
        sender = {'_type': 'User', 'type': 'user', 'id': chat if not group else '42', 'is_bot': not group}
    return {'_type': 'Message', 'ref': f'm:{chat}:{mid}', 'id': mid, 'chat_id': chat,
            'chat': {'_type': 'Chat', 'type': 'channel' if group else 'user',
                     'chat_type': 'supergroup' if group else 'private', 'chat_id': chat,
                     'id': chat[4:] if group else chat},
            'date': 1700000000, 'from_user': sender, 'text': text, 'outgoing': outgoing,
            'reply_to_message_id': reply, **fields}


def edit(mid, text, entities=()):
    """Expect editing the existing command ref, not a send/reply in any chat."""
    return (f'm:{GROUP}:{mid}', 'edit', {'text': text, 'entities': list(entities)},
            message(GROUP, mid, text, outgoing=True, entities=list(entities), ref=f'edited:{mid}'))


def host(method, params, response):
    return ('host', method, params, response)


def client(method, params, response):
    return ('client', method, params, response)


class MigrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='maidbox-migration-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / 'plugins'
        self.root.mkdir()
        self.worker = self.root.parent / 'worker'
        self.worker.mkdir()
        self.ids = count(1)
        runtime_socket, host_socket = socket.socketpair()
        self.addCleanup(host_socket.close)
        self.addCleanup(runtime_socket.close)
        self.host = Wire(host_socket)
        self.runtime = Runtime(Wire(runtime_socket))
        self.run_task = None

    async def asyncTearDown(self):
        if self.run_task is not None:
            self.host.socket.close()
            await asyncio.wait_for(self.run_task, 3)

    async def send(self, frame):
        await self.host.write_handshake(encode(frame))

    async def receive(self):
        frame = await asyncio.wait_for(self.host.receive(), 3)
        self.assertIsNotNone(frame, 'runtime disconnected without finishing the event')
        return frame

    async def start(self, source):
        self.entry = self.root / 'migration_example.py'
        self.entry.write_text(dedent(source), encoding='utf-8')
        self.run_task = asyncio.create_task(self.runtime.serve(self.root))
        await self.send({'type': 'init', 'protocol_version': PROTOCOL_VERSION, 'runtime_version': RUNTIME_VERSION,
                         'scan': scan(self.root), 'tmp_dir': str(self.worker), 'me': ME})
        ready = await self.receive()
        self.assertEqual(ready['type'], 'ready', ready)
        self.assertFalse(ready['failures'], ready)
        active = await self.exchange({'type': 'activate'}, lifecycle=True)
        self.assertFalse(active['failures'], active)
        return active

    async def exchange(self, frame, *steps, lifecycle=False, error=None):
        event = f'e{next(self.ids)}'
        await self.send({'id': event, 'tmp_dir': str(self.worker / event), **frame})
        script = iter(steps)
        waiting = None
        child = None
        while True:
            call = await self.receive()
            if call['type'] == 'result':
                self.assertEqual(call['id'], event)
                self.assertEqual(call['ok'], error is None, call)
                self.assertIsNone(waiting, 'timed-out wait did not cancel its host call')
                self.assertIsNone(child, 'lifecycle leaked a child event')
                self.assertIsNone(next(script, None), 'expected host action was not performed')
                if error is not None:
                    self.assertEqual(call['error'], error)
                    return None
                return call['value']
            if call['type'] == 'call_cancel':
                self.assertIsNotNone(waiting, call)
                self.assertEqual((call['id'], call['event']), (waiting, event))
                waiting = None
                continue
            self.assertEqual(call['type'], 'call', call)
            self.assertEqual(call['event'], event)
            self.assertIsNone(waiting, 'next host operation began before cancelling the wait')
            target, method, params = call['target'], call['method'], call['params']
            if lifecycle and (target, method) == ('host', 'scope_open'):
                self.assertEqual(params, {})
                self.assertIsNone(child)
                child = f'{event}-child'
                value = {'event': child, 'tmp_dir': str(self.worker / child)}
            elif lifecycle and (target, method) == ('host', 'scope_close'):
                self.assertIsNotNone(child)
                self.assertEqual(params, {'event': child})
                value = child = None
            else:
                step = next(script, None)
                self.assertIsNotNone(step, f'unexpected host call: {call}')
                expected_target, expected_method, expected_params, value = step
                self.assertEqual((target, method), (expected_target, expected_method))
                for key, expected in expected_params.items():
                    if expected is None:
                        self.assertNotIn(key, params, call)
                    else:
                        actual = params.get(key, [] if key == 'entities' else None)
                        self.assertEqual(actual, expected, call)
            if value is WAIT_FOR_TIMEOUT:
                waiting = call['id']
            elif value is FLOOD_ERROR:
                await self.send({'type': 'result', 'id': call['id'], 'ok': False, 'error': value})
            else:
                await self.send({'type': 'result', 'id': call['id'], 'ok': True, 'value': value})

    async def command(self, name, mid, args='', *, chat=GROUP, outgoing=True, reply=None, steps=()):
        return await self.exchange({'type': 'event', 'kind': 'command', 'command': name, 'args': args,
                                    'rewritten': False,
                                    'message': message(chat, mid, f'.{name} {args}'.rstrip(),
                                                       outgoing=outgoing, reply=reply)}, *steps)

    async def cron(self, task, *steps, error=None):
        return await self.exchange({'type': 'event', 'kind': 'cron', 'task': task}, *steps, error=error)

    async def test_hourly_bio_rotates_and_respects_current_membership(self):
        active = await self.start('''
            from telebox import Client, Message, cron, listener, storage
            from telebox.errors import FloodWait

            @listener('rotate')
            async def rotate(msg: Message):
                if msg.raw_args == 'on':
                    storage['enabled'] = True
                else:
                    storage['enabled'] = False
                await msg.edit('简介轮换已启用' if storage['enabled'] else '简介轮换已暂停')

            @cron('0 * * * *')
            async def biography(api: Client):
                if not storage.get('enabled', False):
                    return
                entries = ('早上好', '晚安' * 45)
                cursor = storage.get('cursor', 0)
                me = await api.get_me()
                limit = 140 if me.is_premium else 70
                try:
                    updated = await api.update_profile(bio=entries[cursor][:limit])
                except FloodWait as error:
                    assert error.value == 7
                    raise
                if updated:
                    storage['cursor'] = (cursor + 1) % len(entries)
        ''')
        task = 'migration_example.py:biography'
        self.assertIn({'id': task, 'cron': '0 * * * *'}, active['cronTasks'])
        await self.cron(task)  # No profile read/write before explicit enable.
        await self.command('rotate', 10, 'on', steps=[edit(10, '简介轮换已启用')])
        await self.cron(task, client('get_me', {}, ME | {'is_premium': False}),
                        client('update_profile', {'bio': '早上好'}, FLOOD_ERROR), error=FLOOD_ERROR)
        # A failed update must not advance the cursor or retry inside the same event.
        for premium, bio in ((False, '早上好'), (False, '晚安' * 35),
                             (True, '早上好'), (True, '晚安' * 45), (True, '早上好')):
            await self.cron(task, client('get_me', {}, ME | {'is_premium': premium}),
                            client('update_profile', {'bio': bio, 'first_name': None, 'last_name': None}, True))
        await self.command('rotate', 11, 'off', steps=[edit(11, '简介轮换已暂停')])
        await self.cron(task)

    async def test_minute_surname_changes_only_the_last_name(self):
        active = await self.start('''
            from datetime import datetime, UTC
            from telebox import Client, cron

            @cron('* * * * *')
            async def surname(api: Client):
                await api.update_profile(last_name=datetime.now(UTC).strftime('%H:%M'))
        ''')
        task = 'migration_example.py:surname'
        self.assertIn({'id': task, 'cron': '* * * * *'}, active['cronTasks'])
        handle = self.runtime.registry.crons[task]
        dates = iter((datetime(2024, 1, 1, 23, 59, tzinfo=UTC), datetime(2024, 1, 2, 0, 0, tzinfo=UTC),
                      datetime(2024, 1, 2, 0, 1, tzinfo=UTC)))

        class TestClock:
            @staticmethod
            def now(zone):
                assert zone is UTC
                return next(dates)

        with patch.dict(handle.func.__globals__, {'datetime': TestClock}):
            await self.cron(task, client('update_profile', {'last_name': '23:59', 'first_name': None, 'bio': None}, True))
            await self.cron(task, client('update_profile', {'last_name': '00:00', 'first_name': None, 'bio': None}, True))
            await self.cron(task, client('update_profile', {'last_name': '00:01', 'first_name': None, 'bio': None},
                                         FLOOD_ERROR), error=FLOOD_ERROR)

    async def test_balance_uses_injected_http_and_plugin_yaml(self):
        resources = self.root / 'resources' / 'migration_example'
        resources.mkdir(parents=True)
        (resources / 'config.yaml').write_text('endpoint: https://balance.invalid/v1/credits\nunits: 点\n', encoding='utf-8')
        await self.start('''
            from decimal import Decimal
            from httpx import AsyncClient, HTTPStatusError, TimeoutException
            from pydantic import BaseModel
            from telebox import Message, config, listener

            class Config(BaseModel):
                endpoint: str
                units: str

            @listener('balance')
            async def balance(http_client: AsyncClient, msg: Message):
                settings = config.load(Config)
                try:
                    response = await http_client.get(settings.endpoint)
                    response.raise_for_status()
                except HTTPStatusError as error:
                    await msg.edit(f'余额暂不可用 ({error.response.status_code})')
                    return
                except TimeoutException:
                    await msg.edit('余额查询超时，请稍后重试')
                    return
                amount = Decimal(response.json()['balance'])
                await msg.edit(f'余额：**{amount:.2f}** {settings.units}')
        ''')
        requests = []

        def response(request):
            requests.append(request)
            if len(requests) == 1:
                return httpx.Response(200, json={'balance': '12.50'})
            if len(requests) == 2:
                return httpx.Response(503)
            raise httpx.ReadTimeout('backend detail: token=synthetic-leak-canary', request=request)

        async with httpx.AsyncClient(transport=httpx.MockTransport(response), trust_env=False) as http_client:
            with service_scope('migration_example', self.entry):
                _scope().http = http_client
            await self.command('balance', 20, steps=[edit(20, '余额：12.50 点',
                                                         [{'type': 'bold', 'offset': 3, 'length': 5}])])
            await self.command('balance', 21, steps=[edit(21, '余额暂不可用 (503)')])
            with self.assertNoLogs('telebox._runtime', level='ERROR'):
                await self.command('balance', 22, steps=[edit(22, '余额查询超时，请稍后重试')])
            self.assertEqual([(req.method, str(req.url)) for req in requests],
                             [('GET', 'https://balance.invalid/v1/credits')] * 3)
            self.assertFalse(any('authorization' in req.headers for req in requests))
            await self.exchange({'type': 'shutdown'}, lifecycle=True)
            self.assertTrue(http_client.is_closed)

    async def test_reply_forward_progress_timeout_searches_history_and_edits_in_place(self):
        await self.start(r'''
            from telebox import Client, Message, filters, listener

            RESOURCE_BOT = 9001

            @listener('resource', filters=filters.reply & filters.outgoing)
            async def resource(msg: Message, api: Client):
                label = await msg.obtain_message()
                source = await msg.get_reply_message()
                assert source is not None and source.id != msg.id and source.document is not None
                prefix = f'完成 {label} '
                async with api.conversation(RESOURCE_BOT, timeout=0.4, filters=filters.incoming) as inbox:
                    prompt = await source.forward(RESOURCE_BOT)
                    progress = []
                    try:
                        while True:
                            update = await inbox.get_response(filters.regex(r'^(进度 \d+%|完成 )'),
                                                              reply_to_message_id=prompt.id)
                            if update.text.startswith(prefix):
                                result = update
                                break
                            if update.text.startswith('进度 '):
                                progress.append(update.text.removeprefix('进度 '))
                    except TimeoutError:
                        result = None
                if result is None:
                    async for candidate in api.search_messages(RESOURCE_BOT, query=f'完成 {label}', limit=5):
                        if candidate.reply_to_message_id == prompt.id and candidate.text.startswith(prefix):
                            result = candidate
                            break
                if result is None:
                    await msg.edit('未找到资源处理结果')
                    return
                url = result.text.removeprefix(prefix)
                edited = await msg.edit(f'📦 **{source.document.file_name}** · {", ".join(progress)} · <a href="{url}">下载</a>')
                assert edited.id == msg.id and msg.text == '.resource'
        ''')
        await self.command('resource', 31)  # Missing reply fails the filter before Telegram calls.
        doc = {'_type': 'Document', 'file_id': 'synthetic-file', 'file_unique_id': 'local-doc', 'file_name': 'book.pdf'}
        source = message(GROUP, 30, document=doc, caption='资料001')
        sent = message(RESOURCE_BOT, 40, outgoing=True, document=doc)
        url = 'https://files.invalid/book.pdf'
        relay = [
            host('conversation_open', {'peer': RESOURCE_BOT, 'outgoing': None}, 'resource-stream'),
            client('forward_messages', {'chat_id': RESOURCE_BOT, 'from_chat_id': GROUP, 'message_ids': 30}, sent),
            host('conversation_next', {'stream': 'resource-stream'}, message(RESOURCE_BOT, 41, '进度 99%', reply=39)),
            host('conversation_next', {'stream': 'resource-stream'}, message(RESOURCE_BOT, 42, '进度 10%', reply=40)),
            host('conversation_next', {'stream': 'resource-stream'}, message(RESOURCE_BOT, 43, '状态公告', reply=40)),
            host('conversation_next', {'stream': 'resource-stream'}, message(RESOURCE_BOT, 44, '进度 80%', reply=40)),
            host('conversation_next', {'stream': 'resource-stream'}, WAIT_FOR_TIMEOUT),
            host('conversation_close', {'stream': 'resource-stream'}, None),
        ]
        query = {'chat_id': RESOURCE_BOT, 'query': '完成 资料001', 'limit': 5}
        first_page = client('search_messages', query | {'cursor': None}, {
            'items': [message(RESOURCE_BOT, 46, '完成 资料001 https://wrong.invalid/', reply=39)], 'cursor': 'page-2',
        })
        for mid, matches in ((32, True), (33, False)):
            items = [message(RESOURCE_BOT, 45, f'完成 资料001 {url}', reply=40)] if matches else []
            report = (edit(mid, '📦 book.pdf · 10%, 80% · 下载', [{'type': 'bold', 'offset': 3, 'length': 8},
                       {'type': 'text_link', 'offset': 25, 'length': 2, 'url': url}])
                      if matches else edit(mid, '未找到资源处理结果'))
            await self.command('resource', mid, reply=30, steps=[
                (f'm:{GROUP}:{mid}', 'get_reply_message', {}, source), *relay, first_page,
                client('search_messages', query | {'cursor': 'page-2'}, {'items': items, 'cursor': None}), report,
            ])

    async def test_netease_query_callback_audio_and_rich_text_fallback(self):
        await self.start(r'''
            import re
            from telebox import Client, Message, filters, listener
            from telebox.enums import ParseMode

            MUSIC_BOT = 9002

            @listener('song', filters=filters.outgoing)
            async def song(api: Client, msg: Message):
                term = msg.raw_args.strip()
                if not term:
                    await msg.edit('请输入歌曲名')
                    return
                if match := re.fullmatch(r'https://music\.163\.com/song\?id=([0-9]+)', term):
                    request = f'/song {match[1]}'
                elif re.fullmatch(r'[0-9]+', term):
                    request = f'/song {term}'
                else:
                    request = f'/search {term}'
                async with api.conversation(MUSIC_BOT, timeout=1, filters=filters.incoming) as inbox:
                    prompt = await inbox.send_message(request)
                    await inbox.mark_as_read(prompt)
                    choices = await inbox.get_response(filters.regex(r'\A(?!搜索中\.\.\.).+'), reply_to_message_id=prompt.id)
                    if not getattr(choices.reply_markup, 'inline_keyboard', None):
                        original = msg.text
                        edited = await msg.edit(choices.text.html, parse_mode=ParseMode.HTML)
                        assert edited is not msg and edited.id == msg.id and msg.text == original
                        assert edited.text.html == choices.text.html
                        return
                    await choices.click(0)
                    audio = await inbox.get_response(filters.audio, reply_to_message_id=choices.id)
                    copied = await audio.copy(msg.chat.id, reply_to_message_id=msg.id)
                    assert copied.chat.id == msg.chat.id and copied.audio.title == audio.audio.title
                await msg.safe_delete()
        ''')
        await self.command('song', 50, steps=[edit(50, '请输入歌曲名')])
        prompt = message(MUSIC_BOT, 60, '/search sample title', outgoing=True)
        choices = message(MUSIC_BOT, 62, '匹配曲目', reply=60, reply_markup={
            '_type': 'InlineKeyboardMarkup', 'inline_keyboard': [[
                {'_type': 'InlineKeyboardButton', 'text': '第一首',
                 'callback_data': {'_type': 'Bytes', 'data': 'cGxheTox'}},
                {'_type': 'InlineKeyboardButton', 'text': '下一页', 'callback_data': {'_type': 'Bytes', 'data': 'cGFnZToy'}},
            ]],
        })
        audio = {'_type': 'Audio', 'file_id': 'fixture-audio', 'file_unique_id': 'fixture-audio-v1',
                 'duration': 180, 'title': 'Sample title'}
        steps = [
            host('conversation_open', {'peer': MUSIC_BOT, 'outgoing': None}, 'music-stream'),
            client('send_message', {'chat_id': MUSIC_BOT, 'text': '/search sample title'}, prompt),
            client('read_chat_history', {'chat_id': MUSIC_BOT, 'max_id': 60}, True),
            host('conversation_next', {'stream': 'music-stream'}, message(MUSIC_BOT, 61, '搜索中...', reply=60)),
            host('conversation_next', {'stream': 'music-stream'}, choices),
            client('request_callback_answer', {'chat_id': MUSIC_BOT, 'message_id': 62,
                                               'callback_data': {'_type': 'Bytes', 'data': 'cGxheTox'}},
                   {'_raw_kind': 'messages.BotCallbackAnswer', 'value': {'_': 'messages.botCallbackAnswer', 'cacheTime': 0}}),
            host('conversation_next', {'stream': 'music-stream'}, message(MUSIC_BOT, 63, '生成中', reply=62)),
            host('conversation_next', {'stream': 'music-stream'}, message(MUSIC_BOT, 64, audio=audio, reply=61)),
            host('conversation_next', {'stream': 'music-stream'}, message(MUSIC_BOT, 65, audio=audio, reply=62)),
            client('copy_message', {'chat_id': GROUP, 'from_chat_id': MUSIC_BOT, 'message_id': 65, 'reply_to_message_id': 51},
                   message(GROUP, 52, audio=audio, outgoing=True, reply=51)),
            host('conversation_close', {'stream': 'music-stream'}, None),
            (f'm:{GROUP}:51', 'delete', {'revoke': True}, None),
        ]
        await self.command('song', 51, 'sample title', steps=steps)
        refusal, entities = '😀 A < B', [{'type': 'bold', 'offset': 3, 'length': 5}]
        for mid, term, song_id in ((53, '12345', 12345), (54, 'https://music.163.com/song?id=67890', 67890)):
            request = f'/song {song_id}'
            await self.command('song', mid, term, steps=[
                host('conversation_open', {'peer': MUSIC_BOT}, 'music-stream'),
                client('send_message', {'chat_id': MUSIC_BOT, 'text': request}, message(MUSIC_BOT, 70, request, outgoing=True)),
                client('read_chat_history', {'chat_id': MUSIC_BOT, 'max_id': 70}, True),
                host('conversation_next', {'stream': 'music-stream'},
                     message(MUSIC_BOT, 71, refusal, reply=70, entities=entities)),
                edit(mid, refusal, entities), host('conversation_close', {'stream': 'music-stream'}, None),
            ])

    async def test_live_fixture_ignores_other_chats_and_unmatched_updates(self):
        fixture = Path(__file__).with_name('live') / 'bridge_acceptance.py'
        with patch.dict('os.environ', {'MAIDBOX_TEST_CHAT_ID': GROUP}):
            await self.start(fixture.read_text(encoding='utf-8'))
        other = '-1001000000002'
        await self.command('pbaccept010', 70, 'echo wrong chat', chat=other)
        await self.command('pbaccept010', 71, 'echo wrong account', outgoing=False)
        await self.command('pbaccept010', 72, 'echo safe',
                           steps=[edit(72, 'MaidBox-验收-010 OK echo: pbaccept010|safe')])

        async def update(chat, text, *, outgoing=False, steps=()):
            await self.exchange({'type': 'event', 'kind': 'message', 'outgoing': outgoing, 'edited': False,
                                 'message': message(chat, 73, text, outgoing=outgoing)}, *steps)

        await update(other, 'pbaccept010:incoming')
        await update(GROUP, 'pbaccept010:incoming', outgoing=True)
        await update(GROUP, 'pbaccept010:incoming\n')
        reply = 'MaidBox-验收-010 监听响应 target=73'
        await update(GROUP, 'pbaccept010:incoming', steps=[
            (f'm:{GROUP}:73', 'reply', {'text': reply, 'quote': True},
             message(GROUP, 74, reply, outgoing=True, reply=73)),
        ])


WAIT_FOR_TIMEOUT = object()
