import asyncio
from dataclasses import dataclass
from io import BytesIO
import os
from pathlib import Path
from socket import socketpair
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

from telebox._context import EventContext, TelegramError
from telebox._media import media_iteration, media_request, stop_transmission
from telebox._runtime import Runtime
from telebox._wire import Wire


FILE_ID = 'maidbox-source:g:500:7:document:123:'
CHUNK = 1 << 20


class BoundedSource(BytesIO):
    name = 'example.bin'

    def read(self, size=-1):
        if not 0 < size <= CHUNK:
            raise AssertionError('upload read must be bounded')
        return super().read(size)


@dataclass(slots=True)
class AlbumPhoto:
    media: object
    caption: str = ''


class MediaTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.event = EventContext('media-test', None)
        self.event.tmp_dir = str(self.root)

    async def test_upload_spools_bounded_without_consuming_user_ownership(self):
        data = b'A' * (2 * CHUNK + 5)
        source = BoundedSource(data)
        progress_updates = []
        original = AlbumPhoto(source, 'caption')

        async def upload(method, params):
            photo = params['media'][0]
            self.assertEqual(photo.caption, 'caption')
            self.assertEqual(photo.media['name'], 'example.bin')
            source_path = Path(photo.media['path'])
            self.assertEqual(source_path.parent, self.root)
            self.assertEqual(source_path.read_bytes(), data)
            self.assertEqual(photo.media['_type'], 'LocalMedia')
            return ['sent', 'another']

        result = await media_request('send_media_group', {'media': [original, AlbumPhoto(FILE_ID)]}, upload, event=self.event)
        self.assertEqual(result, ['sent', 'another'])
        self.assertIs(original.media, source)
        self.assertFalse(source.closed)
        self.assertEqual(list(self.root.iterdir()), [])

        def progress(current, total, tag):
            progress_updates.append((current, total, tag))

        async def send(method, params, *, progress, progress_args):
            self.assertNotIn('progress', params)
            self.assertNotIn('progress_args', params)
            self.assertEqual(params['photo'], {'_type': 'LocalMedia', 'path': str(self.root / 'photo.jpg')})
            await progress(5, 10, *progress_args)
            return 'sent'

        await media_request('send_photo', {'photo': self.root / 'photo.jpg', 'progress': progress, 'progress_args': ('tag',)}, send, event=self.event)
        self.assertEqual(progress_updates, [(5, 10, 'tag')])

    async def test_download_returns_named_memory_and_deletes_only_the_spool(self):
        spool = self.root / 'download-private'
        spool.mkdir()
        payload = spool / 'content'
        payload.write_bytes(b'file data')
        user_file = self.root / 'normal'
        user_file.write_bytes(b'leave intact')

        async def request(method, params):
            self.assertEqual(params['message'], FILE_ID)
            self.assertEqual(params['file_name'], 'n.bin')
            return {'_type': 'MediaMemory', 'name': 'n.bin', 'path': str(payload)}

        result = await media_request('download_media', {'message': FILE_ID, 'in_memory': True, 'file_name': 'dir/n.bin'}, request, event=self.event)
        self.assertEqual(result.name, 'n.bin')
        self.assertEqual(result.read(), b'file data')
        self.assertEqual(user_file.read_bytes(), b'leave intact')
        self.assertFalse(spool.exists())

    async def test_stream_is_lazy_and_rejects_paths_outside_event(self):
        stored = self.root / 'chunk-1'
        stored.mkdir()
        payload = stored / 'data'
        payload.write_bytes(b'A' * CHUNK)
        consumed = []

        async def items(method, params):
            self.assertEqual(params['offset'], -2)
            consumed.append('first')
            yield {'_type': 'MediaChunk', 'path': str(payload)}
            consumed.append('second')
            raise AssertionError('closing iterator must not request another page')

        source = media_iteration('stream_media', {'message': FILE_ID, 'offset': -2}, items, event=self.event)
        self.assertEqual(len(await anext(source)), CHUNK)
        self.assertFalse(stored.exists())
        await source.aclose()
        self.assertEqual(consumed, ['first'])

        with TemporaryDirectory() as other:
            outside = Path(other, 'user_data')
            outside.write_bytes(b'private')

            async def hostile(method, params):
                yield {'_type': 'MediaChunk', 'path': str(outside)}

            source = media_iteration('stream_media', {'message': FILE_ID}, hostile, event=self.event)
            with self.assertRaises(ValueError):
                await anext(source)
            self.assertEqual(outside.read_bytes(), b'private')

    async def test_cancellation_leaves_an_in_use_upload_for_host_cleanup(self):
        staged = None
        started = asyncio.Event()

        async def request(method, params):
            nonlocal staged
            staged = Path(params['document']['path'])
            started.set()
            await asyncio.Future()

        task = asyncio.create_task(media_request('send_document', {'document': BoundedSource(b'content')}, request, event=self.event))
        await asyncio.wait_for(started.wait(), 1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(staged.read_bytes(), b'content')

    async def test_timeout_and_stop_do_not_become_successful_persistent_downloads(self):
        with self.assertRaises(RuntimeError):
            stop_transmission()
        interrupted = asyncio.Event()

        async def wait_forever(method, params):
            self.assertTrue(Path(params['file_name']).is_absolute())
            self.assertTrue(params['file_name'].endswith(os.sep))
            try:
                await asyncio.Future()
            finally:
                interrupted.set()

        with self.assertRaises(TimeoutError):
            await media_request('download_media', {'message': FILE_ID, 'timeout': 0.01}, wait_forever, event=self.event)
        self.assertTrue(interrupted.is_set())

        async def progress(current, total):
            stop_transmission()

        async def request(method, params, *, progress, progress_args):
            await progress(1, 100, *progress_args)
            self.fail('stop should interrupt the running transfer')

        self.assertIsNone(await media_request('download_media', {'message': FILE_ID, 'progress': progress}, request, event=self.event))

    async def test_nonblocking_download_is_joined_after_the_handler_returns(self):
        inbound, outbound = socketpair()
        self.addCleanup(inbound.close)
        self.addCleanup(outbound.close)
        runtime = Runtime(Wire(inbound))
        self.event._runtime = runtime
        listener = SimpleNamespace(plugin_id='test-media', path=self.root / 'test_media.py')
        returned, started, completed, release = (asyncio.Event() for _ in range(4))
        path = self.root / 'download.txt'

        async def request(method, params):
            self.assertTrue(returned.is_set())
            self.assertEqual(runtime._call_owner(self.event), 'test-media')
            started.set()
            await release.wait()
            Path(params['file_name']).write_bytes(b'download completed')
            completed.set()
            return str(path)

        async def run():
            with runtime._invoking(self.event, listener):
                result = await media_request('download_media', {'message': FILE_ID, 'file_name': path, 'block': False},
                                             request, event=self.event)
                self.assertIsNone(result)
            returned.set()

        runtime._start_event(self.event, 'command', run)
        event_task = runtime.events[self.event.id].task
        try:
            await asyncio.wait_for(started.wait(), 1)
            self.assertTrue(self.event.active)
            self.assertFalse(event_task.done())
            self.assertFalse(completed.is_set())
        finally:
            release.set()
            await asyncio.wait_for(event_task, 1)
        self.assertEqual(path.read_bytes(), b'download completed')
        self.assertFalse(self.event.active)

    async def test_cancelling_event_aborts_nonblocking_download_before_finishing(self):
        inbound, outbound = socketpair()
        self.addCleanup(inbound.close)
        self.addCleanup(outbound.close)
        runtime = Runtime(Wire(inbound))
        self.event._runtime = runtime
        started, canceled = asyncio.Event(), asyncio.Event()

        async def request(method, params):
            started.set()
            try:
                await asyncio.Future()
            finally:
                canceled.set()

        async def run():
            await media_request('download_media', {'message': FILE_ID, 'block': False}, request, event=self.event)

        runtime._start_event(self.event, 'command', run)
        running = runtime.events[self.event.id]
        try:
            await asyncio.wait_for(started.wait(), 1)
        finally:
            runtime._cancel(running)
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(running.task, 1)
        self.assertTrue(canceled.is_set())
        self.assertFalse(self.event.active)

    async def test_external_credentials_and_auth_urls_are_never_forwarded(self):
        async def reject(*args):
            self.fail('credential-bearing media input reached the bridge')

        with self.assertRaises(TelegramError):
            await media_request('send_cached_media', {'file_id': 'externalFileIdWithHash'}, reject, event=self.event)
        with self.assertRaises(ValueError):
            await media_request('send_photo', {'photo': 'https://user@example.com/a.jpg'}, reject, event=self.event)
        with self.assertRaises(TypeError):
            await media_request('send_document', {'document': b'inline body'}, reject, event=self.event)
        with self.assertRaises(TelegramError):
            await media_request('delete_profile_photos', {'photo_ids': [FILE_ID, 'foreign id']}, reject, event=self.event)
