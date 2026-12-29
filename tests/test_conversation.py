import asyncio
import itertools
import unittest
from collections import defaultdict

from telebox import client, filters
from telebox._context import EventContext, TelegramError, current_event

CHAT_A = -1001234567890
CHAT_B = -1009876543210
_CLOSED = object()


def update(chat_id, message_id, text, *, reply_to=None, outgoing=False, edited=False):
    channel_id = str(abs(chat_id) - 10**12)
    return {
        '_type': 'Message', 'id': message_id, 'chat_id': str(chat_id),
        'peer': {'type': 'channel', 'id': channel_id},
        'chat': {'_type': 'Chat', 'type': 'channel', 'chat_type': 'supergroup',
                 'id': channel_id, 'chat_id': str(chat_id)},
        'is_group': True, 'is_private': False, 'is_channel': True,
        'text': text, 'outgoing': outgoing, 'out': outgoing, 'edited': edited,
        'date': 1_700_000_000, 'edit_date': 1_700_000_010 if edited else None,
        'reply_to': {'message_id': reply_to} if reply_to is not None else None,
        'reply_to_message_id': reply_to,
    }


class Host:
    def __init__(self):
        self.streams = {}
        self.requests = asyncio.Queue()
        self.refs = defaultdict(dict)
        self.peer_refs = defaultdict(dict)
        self.read = []
        self.ids = itertools.count(1)
        self.send_ids = defaultdict(lambda: itertools.count(100, 10))
        self.after_send = None
        self.before_open = None
        self.closed = asyncio.Event()

    def _snapshot(self, event_id, message):
        ref = f'm{next(self.ids)}'
        self.refs[event_id][ref] = message
        return {**message, 'ref': ref}

    def publish(self, message):
        for event_id, params, queue in self.streams.values():
            if params.get('peer', message['chat_id']) != message['chat_id']:
                continue
            if (message['outgoing'] and not params.get('outgoing')
                    or message['edited'] and not params.get('edited')):
                continue
            queue.put_nowait(message)

    def _peer_id(self, event_id, value):
        if isinstance(value, dict):
            return self.peer_refs[event_id][value['ref']]
        return value

    async def call(self, event, target, method, params):
        if target == 'host':
            if method == 'conversation_open':
                stream = f's{next(self.ids)}'
                if 'peer' in params:
                    params = {**params, 'peer': self._peer_id(event.id, params['peer'])}
                self.streams[stream] = (event.id, params, asyncio.Queue())
                if self.before_open is not None:
                    await self.before_open()
                return stream
            stream = params['stream']
            entry = self.streams.get(stream)
            queue = entry[2] if entry is not None and entry[0] == event.id else None
            if method == 'conversation_close':
                if queue is not None:
                    del self.streams[stream]
                    queue.put_nowait(_CLOSED)
                    self.closed.set()
                return None
            if method == 'conversation_next':
                if queue is None:
                    raise TelegramError('CONVERSATION_CLOSED', 'closed')
                self.requests.put_nowait(stream)
                message = await queue.get()
                if message is _CLOSED:
                    raise TelegramError('CONVERSATION_CLOSED', 'closed')
                return self._snapshot(event.id, message)
        elif target == 'client':
            if method == 'send_message':
                chat_id = int(params['chat_id'])
                sent = update(chat_id, next(self.send_ids[chat_id]), params['text'], outgoing=True)
                self.publish(sent)
                if self.after_send is not None:
                    self.after_send(sent)
                return self._snapshot(event.id, sent)
            if method == 'read_chat_history':
                self.read.append((int(self._peer_id(event.id, params['chat_id'])), params['max_id']))
                return True
            if method == 'resolve_peer':
                ref = f'p{next(self.ids)}'
                self.peer_refs[event.id][ref] = params['peer_id']
                return {'_type': 'InputPeer', 'ref': ref}
            if method == 'get_chat':
                chat_id = int(self._peer_id(event.id, params['chat_id']))
                return update(chat_id, 1, '')['chat']
        elif method in ('delete', 'get_reply_message'):
            scope = self.refs[event.id]
            if target not in scope:
                raise TelegramError('INVALID_REF', 'wrong ref')
            if method == 'delete':
                del scope[target]
                return None
            calling = scope[target]
            parent = next((other for other in scope.values()
                           if other['chat_id'] == calling['chat_id'] and other['id'] == calling['reply_to_message_id']), None)
            return self._snapshot(event.id, parent) if parent is not None else None
        raise AssertionError((target, method, params))

    def revoke(self, event):
        self.refs.pop(event.id, None)
        self.peer_refs.pop(event.id, None)
        for stream, (owner, _, queue) in tuple(self.streams.items()):
            if owner == event.id:
                del self.streams[stream]
                queue.put_nowait(_CLOSED)


class ConversationTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.host = Host()
        self.event = EventContext('source', self.host)
        token = current_event.set(self.event)
        self.addCleanup(current_event.reset, token)
        self.addCleanup(self.event.close)

    async def requested(self):
        return await asyncio.wait_for(self.host.requests.get(), 1)

    async def test_ask_captures_early_reply_and_skips_stale_and_unrelated(self):
        def on_send(sent):
            chat_id, prompt = int(sent['chat_id']), sent['id']
            self.host.publish(update(chat_id, prompt - 1, 'OLD', reply_to=prompt))
            self.host.publish(update(chat_id, prompt + 1, 'OTHER', reply_to=prompt - 1))
            self.host.publish(update(chat_id, prompt + 2, 'ignore me', reply_to=prompt))
            self.host.publish(update(chat_id, prompt + 3, 'READY', reply_to=prompt, outgoing=True))

        self.host.after_send = on_send
        reply = await client.ask(CHAT_A, 'PROMPT', filters.regex(r'^[A-Z]+$'), timeout=1,
                                 outgoing=True, reply_only=True)
        self.assertEqual((reply.id, reply.text), (103, 'READY'))
        self.assertEqual(reply.matches[0].group(), 'READY')
        self.assertFalse(self.host.streams)
        ref = reply._ref
        parent = await reply.get_reply_message()
        self.assertEqual((parent.id, parent.text), (100, 'PROMPT'))
        other = EventContext('other', self.host)
        token = current_event.set(other)
        try:
            for scoped in (reply, parent):
                with self.assertRaises(TelegramError) as error:
                    await scoped.delete()
                self.assertEqual(error.exception.code, 'INVALID_REF')
        finally:
            other.close()
            current_event.reset(token)
        await reply.delete()
        await parent.delete()
        self.assertNotIn(ref, self.host.refs[self.event.id])
        self.assertNotIn(parent._ref, self.host.refs[self.event.id])

    async def test_multi_turn_includes_edits_and_marks_last_response(self):
        async with client.conversation(CHAT_A, timeout=1, outgoing=True, edited=True) as convo:
            first = await convo.send_message('First prompt')
            self.host.publish(update(CHAT_A, first.id + 1, 'Pending'))
            reply = await convo.get_response(filters.text)
            second = await convo.send_message('Second prompt')
            self.host.publish(update(CHAT_A, reply.id, 'Complete', outgoing=True, edited=True))
            final = await convo.get_response(filters.edited & filters.outgoing)
            self.assertEqual((final.id, final.text, final.edited), (reply.id, 'Complete', True))
            self.assertLess(final.id, second.id)
            self.assertTrue(await convo.mark_as_read())
            self.assertEqual(self.host.read, [(CHAT_A, reply.id)])

    async def test_concurrent_chats_are_independent_and_default_to_new_incoming(self):
        first = asyncio.create_task(client.listen(CHAT_A, timeout=1))
        second = asyncio.create_task(client.listen(CHAT_B, timeout=1, filters=filters.outgoing, outgoing=True))
        await self.requested()
        await self.requested()
        self.host.publish(update(CHAT_A, 1, 'unwanted outbound', outgoing=True))
        self.host.publish(update(CHAT_A, 2, 'unwanted edit', edited=True))
        self.host.publish(update(CHAT_B, 3, 'matching outbound', outgoing=True))
        self.host.publish(update(CHAT_A, 4, 'matching inbound'))
        a, b = await asyncio.gather(first, second)
        self.assertEqual((a.chat.id, a.id, b.chat.id, b.id), (CHAT_A, 4, CHAT_B, 3))
        self.assertFalse(self.host.streams)

    async def test_timeout_bounds_filter_evaluation_and_closes_registration(self):
        async def slow_filter(_message):
            await asyncio.Future()

        async with client.conversation(CHAT_A) as convo:
            self.host.publish(update(CHAT_A, 1, 'first candidate'))
            with self.assertRaises(TimeoutError):
                await convo.get_response(slow_filter, timeout=0)
            self.host.publish(update(CHAT_A, 2, 'another turn'))
            self.assertEqual((await convo.get_response(timeout=1)).id, 2)
        self.assertFalse(self.host.streams)
        with self.assertRaises(TimeoutError):
            await client.listen(CHAT_A, timeout=0)
        self.assertFalse(self.host.streams)

    async def test_task_cancel_and_explicit_cancel_release_pending_waits(self):
        listener = asyncio.create_task(client.listen(CHAT_A))
        await self.requested()
        listener.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await listener
        self.assertFalse(self.host.streams)
        async with client.conversation(CHAT_A) as convo:
            response = asyncio.create_task(convo.get_response())
            await self.requested()
            await convo.cancel()
            with self.assertRaises(TelegramError) as error:
                await asyncio.wait_for(response, 1)
            self.assertEqual(error.exception.code, 'CONVERSATION_CLOSED')
        self.assertFalse(self.host.streams)

    async def test_explicit_cancel_interrupts_an_async_filter(self):
        entered = asyncio.Event()

        async def slow_filter(_message):
            entered.set()
            await asyncio.Future()

        async with client.conversation(CHAT_A) as convo:
            self.host.publish(update(CHAT_A, 9, 'match in progress'))
            response = asyncio.create_task(convo.get_response(slow_filter))
            await asyncio.wait_for(entered.wait(), 1)
            await convo.cancel()
            with self.assertRaises(TelegramError) as error:
                await asyncio.wait_for(response, 1)
            self.assertEqual(error.exception.code, 'CONVERSATION_CLOSED')

    async def test_cancelled_entry_releases_registration_before_token_delivery(self):
        registered, unblock = asyncio.Event(), asyncio.Event()

        async def before_open():
            registered.set()
            await unblock.wait()

        self.host.before_open = before_open
        listener = asyncio.create_task(client.listen(CHAT_A))
        await asyncio.wait_for(registered.wait(), 1)
        listener.cancel()
        try:
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(listener, 1)
        finally:
            unblock.set()
        await asyncio.wait_for(self.host.closed.wait(), 1)
        self.assertFalse(self.host.streams)

    async def test_mark_explicit_message_read_in_opaque_peer_conversation(self):
        peer = await client.resolve_peer(CHAT_A)
        async with client.conversation(peer) as opaque, client.conversation(CHAT_A) as source:
            self.host.publish(update(CHAT_A, 42, 'read this'))
            message = await source.get_response(timeout=1)
            await opaque.mark_as_read(message)
        self.assertEqual(self.host.read, [(CHAT_A, 42)])

    async def test_cannot_mark_foreign_chat_message_as_read(self):
        async with client.conversation(CHAT_A) as a, client.conversation(CHAT_B) as b:
            self.host.publish(update(CHAT_B, 1, 'other chat'))
            foreign = await b.get_response(timeout=1)
            with self.assertRaisesRegex(ValueError, 'not in this conversation'):
                await a.mark_as_read(foreign)
            self.assertFalse(self.host.read)
