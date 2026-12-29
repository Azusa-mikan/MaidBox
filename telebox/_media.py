"""Prepare local file transfers without putting bytes or callbacks on the wire."""

from __future__ import annotations

import asyncio
from contextlib import aclosing
from contextvars import ContextVar
from dataclasses import fields, is_dataclass, replace
from inspect import isawaitable, iscoroutinefunction
from io import BytesIO
import math
import os
from pathlib import Path
import re
import stat
import tempfile
from threading import Event
from typing import TYPE_CHECKING, Protocol, TypeVar
from urllib.parse import urlsplit

from ._context import TelegramError

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
    from ._context import EventContext


_SOURCE = {
    'send_animation': ('animation', 'thumb'), 'send_audio': ('audio', 'thumb'),
    'send_document': ('document', 'thumb'), 'send_photo': ('photo',),
    'send_sticker': ('sticker',), 'send_video': ('video', 'thumb'),
    'send_video_note': ('video_note', 'thumb'), 'send_voice': ('voice',),
    'set_chat_photo': ('photo', 'video'), 'set_profile_photo': ('photo', 'video'),
    'save_file': ('path',),
}
_NESTED = {'send_media_group', 'edit_message_media', 'edit_inline_media'}
MEDIA_METHODS = frozenset(_SOURCE) | _NESTED | {'download_media', 'stream_media', 'send_cached_media', 'delete_profile_photos'}
_CHUNK = 1024 * 1024
_MEMORY_LIMIT = 64 * _CHUNK
_SCHEME = re.compile(r'^[A-Za-z][A-Za-z0-9+.-]*:')
_FILE_IDS = re.compile(
    r'maidbox-file:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
    r'|maidbox-source:[cgu]:[1-9]\d{0,18}:[1-9]\d{0,9}:(?:photo|document):-?[1-9]\d{0,18}:[A-Za-z0-9_]{0,8}',
    re.ASCII,
)
_R = TypeVar('_R', covariant=True)


class _Request(Protocol[_R]):
    def __call__(self, method: str, params: dict[str, object], *,
                 progress: Callable[..., Awaitable[None]] | None = None,
                 progress_args: tuple[object, ...] = ()) -> Awaitable[_R]: ...


class _StopTransmission(Exception):
    pass


_in_progress: ContextVar[Event | None] = ContextVar('media_progress', default=None)


def stop_transmission() -> None:
    """Stop only the transfer whose progress callback is currently running."""
    window = _in_progress.get()
    if window is None or not window.is_set():
        raise RuntimeError('stop_transmission() must be called from a media progress callback')
    raise _StopTransmission()


def _spool(event: EventContext) -> Path:
    if not event.tmp_dir:
        raise TelegramError('EVENT_CLOSED', 'No active media spool directory')
    return Path(event.tmp_dir)


def _local_path(value: str | os.PathLike[str]) -> str:
    path = os.fspath(value)
    if not isinstance(path, str) or not path or '\0' in path or _SCHEME.match(path):
        raise ValueError('expected a local filesystem path')
    absolute = os.path.abspath(path)
    return os.path.join(absolute, '') if path.endswith(os.sep) or os.path.isdir(absolute) else absolute


def _file_id(value: str) -> str:
    if _FILE_IDS.fullmatch(value) is None:
        raise TelegramError('FILE_ID_INVALID', 'External file IDs are not supported; obtain a MaidBox media snapshot')
    return value


def _without_ref(value: object) -> object:
    if isinstance(value, str):
        return _file_id(value)
    file_id = getattr(value, 'file_id', None)
    if isinstance(file_id, str):
        return _file_id(file_id)
    from ._sdk import Message
    if isinstance(value, Message):
        return value
    from ._raw import types as raw_types
    if isinstance(value, raw_types.Document):
        return value._wire_ref()
    raise TypeError('expected a MaidBox file ID, Message or media snapshot')


def _copy_to_spool(reader: Callable[[int], object], root: Path, canceled: Event) -> str:
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=root, prefix='upload-', delete=False) as output:
        try:
            while not canceled.is_set():
                data = reader(_CHUNK)
                if not isinstance(data, (bytes, bytearray, memoryview)):
                    raise TypeError('upload stream must be opened in binary mode')
                if not data:
                    return output.name
                if memoryview(data).nbytes > _CHUNK:
                    raise ValueError('upload stream exceeded the requested chunk size')
                output.write(data)
        except BaseException:
            Path(output.name).unlink(missing_ok=True)
            raise
        Path(output.name).unlink(missing_ok=True)
        raise asyncio.CancelledError


async def _stage(reader: Callable[[int], object], root: Path) -> str:
    canceled = Event()
    task = asyncio.create_task(asyncio.to_thread(_copy_to_spool, reader, root, canceled))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        canceled.set()

        def discard(finished: asyncio.Task[str]) -> None:
            if not finished.cancelled() and finished.exception() is None:
                Path(finished.result()).unlink(missing_ok=True)

        task.add_done_callback(discard)
        raise


async def _source(value: object, event: EventContext, staged: list[Path], local_only: bool = False) -> object:
    if isinstance(value, os.PathLike):
        return {'_type': 'LocalMedia', 'path': _local_path(value)}
    if isinstance(value, str):
        if value.startswith(('maidbox-file:', 'maidbox-source:')) and not local_only:
            return _file_id(value)
        if not local_only and _SCHEME.match(value):
            url = urlsplit(value)
            if url.scheme not in ('http', 'https') or not url.hostname or url.username is not None or url.password is not None or url.fragment:
                raise ValueError('media URL must be HTTP(S) without credentials or fragments')
            return {'_type': 'MediaUrl', 'url': value}
        if local_only or os.path.isfile(value) or os.sep in value or value.startswith('.') or Path(value).suffix:
            return {'_type': 'LocalMedia', 'path': _local_path(value)}
        return _file_id(value)
    reader = getattr(value, 'read', None)
    if callable(reader):
        seekable, seek = getattr(value, 'seekable', None), getattr(value, 'seek', None)
        first = True

        def read_chunk(size: int) -> object:
            nonlocal first
            if first:
                first = False
                if callable(seek) and callable(seekable) and seekable():
                    seek(0)
            return reader(size)

        path = await _stage(read_chunk, _spool(event))
        staged.append(Path(path))
        stream_name = getattr(value, 'name', None)
        if isinstance(stream_name, (str, os.PathLike)):
            name = os.path.basename(os.fspath(stream_name))
        else:
            name = 'file'
        return {'_type': 'LocalMedia', 'path': path, 'name': name or 'file'}
    if local_only:
        raise TypeError('expected a local filesystem path or binary file object')
    return _without_ref(value)


async def _input_media(value: object, event: EventContext, staged: list[Path]) -> object:
    if isinstance(value, dict):
        item = value.copy()
        item['media'] = await _source(item.get('media'), event, staged)
        if item.get('thumb') is not None:
            item['thumb'] = await _source(item['thumb'], event, staged, local_only=True)
        return item
    if not is_dataclass(value) or isinstance(value, type):
        raise TypeError('expected an InputMedia model')
    kwargs = {'media': await _source(getattr(value, 'media', None), event, staged)}
    if any(field.name == 'thumb' for field in fields(value)) and getattr(value, 'thumb', None) is not None:
        kwargs['thumb'] = await _source(getattr(value, 'thumb'), event, staged, local_only=True)
    return replace(value, **kwargs)


def _read_spool(root: Path, filename: object, limit: int) -> bytes:
    if not isinstance(filename, str):
        raise ValueError('invalid media spool result')
    path = Path(filename)
    canonical_root = root.resolve(strict=True)
    if (path.parent.parent != root or not path.parent.name.startswith(('download-', 'chunk-')) or
            path.parent.is_symlink() or path.parent.resolve(strict=True).parent != canonical_root):
        raise ValueError('media spool result is not an event file')
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
    fd = os.open(path, flags)
    try:
        with os.fdopen(fd, 'rb') as file:
            if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
                raise ValueError('media spool result is not a regular file')
            data = file.read(limit + 1)
        if len(data) > limit:
            raise TelegramError('MEDIA_TOO_LARGE', 'Media exceeds the in-memory transfer limit')
        return data
    finally:
        path.unlink(missing_ok=True)
        try:
            path.parent.rmdir()
        except FileNotFoundError:
            pass


async def media_request(method: str, params: dict[str, object], request: _Request[object], *, event: EventContext) -> object:
    p = params.copy()
    callback, progress_args = p.pop('progress', None), p.pop('progress_args', ())
    timeout = p.pop('timeout', None)
    block = p.pop('block', True) if method == 'download_media' else True
    if not isinstance(block, bool):
        raise TypeError('block must be bool')
    if callback is not None and not callable(callback):
        raise TypeError('progress must be callable')
    if not isinstance(progress_args, tuple):
        raise TypeError('progress_args must be a tuple')
    if timeout is not None and (not isinstance(timeout, (int, float)) or isinstance(timeout, bool) or not math.isfinite(timeout) or timeout <= 0):
        raise ValueError('timeout must be a finite positive number of seconds')

    async def progress(current: int, total: int | None, *args: object) -> None:
        if not callable(callback):
            return
        window = Event()
        window.set()
        token = _in_progress.set(window)
        try:
            if iscoroutinefunction(callback):
                await callback(current, total, *args)
            else:
                result = await asyncio.to_thread(callback, current, total, *args)
                if isawaitable(result):
                    await result
        finally:
            window.clear()
            _in_progress.reset(token)

    async def transfer() -> object:
        staged: list[Path] = []
        sent = False
        finished = False
        try:
            async with asyncio.timeout(timeout):
                for key in _SOURCE.get(method, ()):
                    if p.get(key) is not None:
                        local_only = key == 'thumb' or method in ('set_profile_photo', 'save_file') or (method == 'set_chat_photo' and key == 'video')
                        p[key] = await _source(p[key], event, staged, local_only)
                if method in _NESTED:
                    if method == 'send_media_group':
                        items = p.get('media')
                        if not isinstance(items, (list, tuple)) or not 2 <= len(items) <= 10:
                            raise ValueError('a media group must contain 2–10 items')
                        p['media'] = [await _input_media(item, event, staged) for item in items]
                    else:
                        p['media'] = await _input_media(p.get('media'), event, staged)
                elif method == 'download_media':
                    p['message'] = _without_ref(p.get('message'))
                    name = p.get('file_name')
                    if name is not None and not isinstance(name, (str, os.PathLike)):
                        raise TypeError('file_name must be str or PathLike')
                    if p.get('in_memory') or p.get('temporary'):
                        if name is None or not os.path.basename(os.fspath(name)):
                            p.pop('file_name', None)
                        else:
                            p['file_name'] = os.path.basename(os.fspath(name))
                    else:
                        p['file_name'] = _local_path(name or f'downloads{os.sep}')
                elif method == 'send_cached_media':
                    p['file_id'] = _without_ref(p.get('file_id'))
                elif method == 'delete_profile_photos':
                    ids = p.get('photo_ids')
                    if isinstance(ids, (list, tuple)):
                        p['photo_ids'] = [_file_id(item) for item in ids]
                    elif isinstance(ids, str):
                        p['photo_ids'] = _file_id(ids)
                    else:
                        raise TypeError('expected a photo file ID or a list of file IDs')
                elif method == 'save_file' and p.get('file_id') is not None:
                    from ._raw import _RawRef
                    if not isinstance(p['file_id'], _RawRef):
                        raise TypeError('file_id must be the InputFile reference returned by save_file()')
                sent = True
                if callback is None:
                    result = await request(method, p)
                else:
                    result = await request(method, p, progress=progress, progress_args=progress_args)
                finished = True
                if method == 'download_media' and isinstance(result, dict) and result.get('_type') == 'MediaMemory':
                    output = BytesIO(await asyncio.to_thread(_read_spool, _spool(event), result.get('path'), _MEMORY_LIMIT))
                    output.name = result['name']
                    return output
                return result
        except _StopTransmission:
            return None
        finally:
            # A canceled wire await is not evidence that the host has released its file.
            if not sent or finished:
                for path in staged:
                    path.unlink(missing_ok=True)

    if not block:
        event._runtime.defer_transfer(event, transfer)
        return None
    return await transfer()


async def media_iteration(method: str, params: dict[str, object],
                          iterate: Callable[[str, dict[str, object]], AsyncGenerator[object]], *,
                          event: EventContext) -> AsyncIterator[bytes]:
    p = {**params, 'message': _without_ref(params.get('message'))}
    async with aclosing(iterate(method, p)) as source:
        async for item in source:
            if not isinstance(item, dict) or item.get('_type') != 'MediaChunk':
                raise TypeError('invalid media chunk received from host')
            yield await asyncio.to_thread(_read_spool, _spool(event), item.get('path'), _CHUNK)
