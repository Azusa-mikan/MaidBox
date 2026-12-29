"""Offline behavioral examples for getstickers, chat_transfer, audio_to_voice and clean_member."""

import asyncio
import csv
import json
import socket
import tempfile
import unittest
import wave
from collections import deque
from contextlib import aclosing
from dataclasses import dataclass
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from telebox import Message, client, data_dir, filters, raw
from telebox._context import EventContext, current_event
from telebox._runtime import Runtime
from telebox._services import close_services, service_scope
from telebox._wire import Wire, encode
from telebox.enums import ChatMemberStatus, ChatType, MessageEntityType
from telebox.errors import (
    BadRequest, ChatAdminRequired, FloodWait, PeerIdInvalid, StickersetInvalid,
    UserAdminInvalid, UsernameInvalid, UsernameNotOccupied,
)
from telebox.types import Audio, Document, Sticker, Voice

GROUP = '-1001000000001'
ACCOUNT = '9007199254740993'
CALLER = '42'
DOCUMENT = 9007199254740997
DATE = datetime(2025, 1, 15, tzinfo=UTC)
EPOCH = int(DATE.timestamp())
CANCEL = object()


def user(uid, **fields):
    return {'_type': 'User', 'type': 'user', 'id': uid, **fields}


def chat(cid=GROUP, kind='supergroup', **fields):
    native = {'private': 'user', 'group': 'chat', 'supergroup': 'channel', 'channel': 'channel'}[kind]
    native_id = cid[4:] if native == 'channel' else cid.lstrip('-')
    return {'_type': 'Chat', 'type': native, 'chat_type': kind, 'id': native_id, 'chat_id': cid, **fields}


def message(mid, *, sender=None, reply=None, outgoing=False, **fields):
    sender = sender or (ACCOUNT if outgoing else CALLER)
    return {'_type': 'Message', 'id': mid, 'ref': f'msg:{mid}', 'chat_id': GROUP, 'chat': chat(), 'date': EPOCH,
            'from_user': user(sender, is_self=sender == ACCOUNT), 'outgoing': outgoing, 'reply_to_message_id': reply} | fields


def member(uid, status='member', *, restrict=None):
    result = {'_type': 'ChatMember', 'user': user(uid), 'status': status}
    if restrict is not None:
        result['privileges'] = {'_type': 'ChatPrivileges', 'can_restrict_members': restrict}
    return result


def page(*items, cursor=None):
    return {'items': list(items), 'cursor': cursor}


def edit(mid, text, **fields):
    return Step('edit', {'text': text}, message(mid, text=text, **fields), target=f'msg:{mid}')


def delete(mid):
    return Step('delete', {'revoke': True}, True, target=f'msg:{mid}')


def media(kind, mid, file_name, mime_type, size, **fields):
    doc_id = DOCUMENT + mid
    return {'_type': kind, 'type': kind.lower(), 'id': str(doc_id), 'file_name': file_name,
            'mime_type': mime_type, 'file_size': str(size),
            'file_id': f'maidbox-source:c:{GROUP[4:]}:{mid}:document:{doc_id}:',
            'file_unique_id': f'maidbox:document:{doc_id}:', **fields}


@dataclass(frozen=True)
class Failure:
    code: str
    value: int | None = None


@dataclass(frozen=True)
class Step:
    method: str
    params: dict
    reply: object
    target: str = 'client'
    progress: tuple[int, int] | None = None


async def sticker_from(message):
    source = await message.get_reply_message() or message
    if source.sticker:
        return source.sticker
    for entity in source.entities or ():
        if entity.type == MessageEntityType.CUSTOM_EMOJI:
            results = await client.get_custom_emoji_stickers([entity.document_id])
            return next(iter(results), None)
    return None


class OfficialMediaTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()

    async def run_flow(self, workflow, *steps):
        """Drive the real SDK and Runtime call path; only the external host is scripted."""
        host_socket, worker_socket = socket.socketpair()
        with host_socket, worker_socket:
            host, worker = Wire(host_socket), Wire(worker_socket)
            runtime = Runtime(worker)
            event = EventContext('official-media', runtime)
            event.tmp_dir = str(self.root / 'event')
            expected = deque(steps)

            async def serve_host(task):
                while True:
                    frame = await host.receive()
                    self.assertTrue(expected, f'unexpected host call: {frame}')
                    step = expected.popleft()
                    self.assertEqual((frame['type'], frame['event'], frame['target'], frame['method']),
                                     ('call', event.id, step.target, step.method), frame)
                    for name, value in step.params.items():
                        self.assertEqual(frame['params'][name], value, frame)
                    call_id = frame['id']
                    reply = step.reply(frame['params']) if callable(step.reply) else step.reply
                    if reply is CANCEL:
                        task.cancel()
                        self.assertEqual(await host.receive(), {'type': 'call_cancel', 'event': event.id, 'id': call_id})
                        continue
                    if step.progress is not None:
                        self.assertTrue(frame.get('progress'), frame)
                        current, total = step.progress
                        await host.write_handshake(encode({'type': 'call_progress', 'id': call_id,
                                                           'event': event.id, 'current': current, 'total': total}))
                    if isinstance(reply, Failure):
                        outcome = {'ok': False, 'error': {'code': reply.code, 'message': reply.code, 'value': reply.value}}
                    else:
                        outcome = {'ok': True, 'value': reply}
                    await host.write_handshake(encode({'type': 'result', 'id': call_id} | outcome))

            async def receive_replies():
                while True:
                    runtime._receive(await worker.receive())

            token = current_event.set(event)
            try:
                task = asyncio.create_task(workflow(event))
            finally:
                current_event.reset(token)
            pumps = (asyncio.create_task(serve_host(task)), asyncio.create_task(receive_replies()),
                     asyncio.create_task(worker.write()))
            try:
                async with asyncio.timeout(5):
                    done, _ = await asyncio.wait((task, *pumps), return_when=asyncio.FIRST_COMPLETED)
                    for pump in pumps:
                        if pump in done:
                            pump.result()
                            self.fail('bridge pump ended before the workflow')
                    result = task.result()
                    self.assertFalse(expected, f'host operations not performed: {list(expected)}')
                    return result
            finally:
                event.close()
                for running in (task, *pumps):
                    running.cancel()
                await asyncio.gather(task, *pumps, return_exceptions=True)

    def supplying_file(self, payload):
        def download(params):
            path = Path(params['file_name'])
            self.assertTrue(path.is_relative_to(self.root), path)
            path.write_bytes(payload)
            return str(path)

        return download

    async def test_getstickers_handles_empty_lookup_and_no_pack(self):
        emoji = {'type': 'custom_emoji', 'offset': 1, 'length': 2, 'document_id': str(DOCUMENT)}
        cases = (
            (message(11, text='x🟢', entities=[emoji]),
             [Step('get_custom_emoji_stickers', {'custom_emoji_ids': [str(DOCUMENT)]}, [])],
             'Reply to a sticker'),
            (message(11, sticker=media('Sticker', 11, 'standalone.webp', 'image/webp', 4, width=1, height=1)),
             [], 'Sticker has no pack'),
        )
        for source, lookup, notice in cases:
            with self.subTest(notice=notice):
                async def flow(event):
                    command = Message._from_snapshot(message(10, reply=11, outgoing=True), event)
                    sticker = await sticker_from(command)
                    if sticker is None:
                        return (await command.edit('Reply to a sticker')).text
                    if not sticker.set_name:
                        return (await command.edit('Sticker has no pack')).text
                    self.fail('pack lookup should not have been attempted')

                self.assertEqual(await self.run_flow(flow,
                    Step('get_reply_message', {}, source, target='msg:10'), *lookup,
                    edit(10, notice, outgoing=True)), notice)

    async def test_getstickers_downloads_pack_files_and_replies_with_an_archive(self):
        plugin_id = 'official-media-stickers'
        self.addAsyncCleanup(close_services, plugin_id)
        entry = self.root / 'plugins' / 'sticker_export.py'
        pack_name = 'fixture_pack'
        payloads = (b'first synthetic sticker', b'another synthetic sticker')
        request = {'_': 'messages.getStickerSet', 'hash': 0,
                   'stickerset': {'_': 'inputStickerSetShortName', 'shortName': pack_name}}
        kinds = [('webp', 'image/webp', False, False), ('tgs', 'application/x-tgsticker', True, False),
                 ('webm', 'video/webm', False, True)]

        for extension, mime, animated, video in kinds:
            with self.subTest(extension=extension), service_scope(plugin_id, entry):
                directory = Path(data_dir)
                archive_path = directory / 'stickers.zip'
                files = [f'{index}.{extension}' for index in range(len(payloads))]
                directory.mkdir(parents=True, exist_ok=True)
                sticker = media('Sticker', 11, files[0], mime, len(payloads[0]), set_name=pack_name,
                                is_animated=animated, is_video=video, width=1, height=1)
                first_id = int(sticker['id'])
                if animated:
                    sticker['file_id'] = 'maidbox-file:00000000-0000-4000-8000-000000000001'
                    sticker['custom_emoji_id'] = str(first_id)
                    source = message(11, text='⭐', entities=[{'type': 'custom_emoji', 'offset': 0,
                                                             'length': 1, 'document_id': str(first_id)}])
                    lookup = [Step('get_custom_emoji_stickers', {'custom_emoji_ids': [str(first_id)]}, [sticker])]
                else:
                    source, lookup = message(11, sticker=sticker), []
                pack = {'_': 'messages.stickerSet', 'set': {'_': 'stickerSet', 'id': str(DOCUMENT),
                        'title': 'Synthetic pack', 'shortName': pack_name, 'count': len(payloads), 'hash': 17},
                        'packs': [{'_': 'stickerPack', 'emoticon': '⭐', 'documents': [str(first_id), str(first_id + 1)]},
                                  {'_': 'stickerPack', 'emoticon': '🟢', 'documents': [str(first_id + 1)]}],
                        'keywords': [], 'documents': [
                            {'_': 'document', 'ref': f'doc:{index}', 'id': str(first_id + index), 'date': EPOCH,
                             'mimeType': mime, 'size': str(len(payload)), 'dcId': 1, 'attributes': []}
                            for index, payload in enumerate(payloads)]}

                def upload(params):
                    self.assertEqual(params['document'], {'_type': 'LocalMedia', 'path': str(archive_path)})
                    with ZipFile(archive_path) as archive:
                        self.assertCountEqual(archive.namelist(), ['pack.json', *files])
                        self.assertEqual([archive.read(name) for name in files], list(payloads))
                        self.assertEqual(json.loads(archive.read('pack.json')), {files[0]: ['⭐'], files[1]: ['⭐', '🟢']})
                    return message(12, document=media('Document', 12, archive_path.name, 'application/zip',
                                                      archive_path.stat().st_size))

                async def flow(event):
                    command = Message._from_snapshot(message(10, reply=11, outgoing=True), event)
                    selected = await sticker_from(command)
                    self.assertIsInstance(selected, Sticker)
                    self.assertEqual((selected.id, selected.mime_type, selected.file_size), (first_id, mime, len(payloads[0])))
                    pack = await client.invoke(raw.functions.messages.GetStickerSet(
                        stickerset=raw.types.InputStickerSetShortName(short_name=selected.set_name), hash=0))
                    self.assertIsInstance(pack, raw.types.messages.StickerSet)
                    status = await command.edit(f'Downloading {pack.set.count} stickers')
                    suffix = 'webm' if selected.is_video else 'tgs' if selected.is_animated else 'webp'
                    updates = []

                    async def progress(current, total, name):
                        updates.append((name, current, total))

                    try:
                        metadata = {}
                        with ZipFile(archive_path, 'w') as archive:
                            for index, document in enumerate(pack.documents):
                                path = directory / f'{index}.{suffix}'
                                try:
                                    # The selected sticker has a file ID; other pack entries have native refs.
                                    handle = selected.file_id if document.id == selected.id else document
                                    downloaded = await client.download_media(handle, path, progress=progress,
                                                                           progress_args=(path.name,))
                                    archive.write(downloaded, path.name)
                                finally:
                                    path.unlink(missing_ok=True)
                                metadata[path.name] = [row.emoticon for row in pack.packs if document.id in row.documents]
                            archive.writestr('pack.json', json.dumps(metadata, ensure_ascii=False))
                        sent = await client.send_document(status.chat.id, archive_path, caption=pack.set.short_name,
                                                          reply_to_message_id=status.reply_to_message_id)
                        self.assertEqual(sent.document.file_name, archive_path.name)
                    finally:
                        archive_path.unlink(missing_ok=True)
                    await status.safe_delete()
                    return updates

                downloads = [Step('download_media', {'message': handle, 'file_name': str(directory / name)},
                                  self.supplying_file(payload), progress=(len(payload), len(payload)))
                             for name, handle, payload in zip(files, [sticker['file_id'], {'ref': 'doc:1'}], payloads)]
                result = await self.run_flow(flow, Step('get_reply_message', {}, source, target='msg:10'), *lookup,
                    Step('invoke', {'request': request}, pack), edit(10, 'Downloading 2 stickers', outgoing=True, reply=11),
                    *downloads, Step('send_document', {'chat_id': GROUP, 'caption': pack_name, 'reply_to_message_id': 11}, upload),
                    delete(10))
                self.assertEqual(result, [(name, len(payload), len(payload)) for name, payload in zip(files, payloads)])
                self.assertEqual(list(directory.iterdir()), [])

    async def test_getstickers_reports_a_missing_pack_from_raw_lookup(self):
        async def flow(event):
            command = Message._from_snapshot(message(10, reply=11, outgoing=True), event)
            sticker = await sticker_from(command)
            try:
                await client.invoke(raw.functions.messages.GetStickerSet(
                    stickerset=raw.types.InputStickerSetShortName(short_name=sticker.set_name), hash=0))
            except StickersetInvalid:
                return (await command.edit('Sticker pack is unavailable')).text
            self.fail('missing pack unexpectedly resolved')

        sticker = media('Sticker', 11, 'gone.webp', 'image/webp', 4, set_name='missing_pack')
        result = await self.run_flow(flow, Step('get_reply_message', {}, message(11, sticker=sticker), target='msg:10'),
            Step('invoke', {'request': {'_': 'messages.getStickerSet', 'hash': 0,
                 'stickerset': {'_': 'inputStickerSetShortName', 'shortName': 'missing_pack'}}}, Failure('STICKERSET_INVALID')),
            edit(10, 'Sticker pack is unavailable', outgoing=True))
        self.assertEqual(result, 'Sticker pack is unavailable')

    async def test_chat_transfer_exports_only_group_and_channel_dialogs(self):
        rows = [['name', 'id', 'username', 'members'], ['Fixtures, 群', '-77', '', '9'],
                ['Supergroup', GROUP, 'fixture_group', '32'],
                ['Channel', '-1009007199254740995', 'fixture_channel', '81']]
        path = self.root / 'chats.csv'

        def dialog(snapshot):
            return {'_type': 'Dialog', 'chat': snapshot, 'unread_messages_count': 0,
                    'unread_mentions_count': 0, 'unread_mark': False, 'is_pinned': False}

        def upload(params):
            self.assertEqual(params['document'], {'_type': 'LocalMedia', 'path': str(path)})
            with path.open(newline='', encoding='utf-8-sig') as file:
                self.assertEqual(list(csv.reader(file)), rows)
            self.assertTrue(path.read_bytes().startswith(b'\xef\xbb\xbf'))
            return message(12, document=media('Document', 12, path.name, 'text/csv', path.stat().st_size))

        async def flow(event):
            command = Message._from_snapshot(message(10, outgoing=True), event)
            status = await command.edit('Exporting dialogs')
            try:
                with path.open('w', newline='', encoding='utf-8-sig') as file:
                    writer = csv.writer(file)
                    writer.writerow(('name', 'id', 'username', 'members'))
                    async for item in client.get_dialogs():
                        dialog_chat = item.chat
                        self.assertIsInstance(dialog_chat.type, ChatType)
                        if dialog_chat.type in {ChatType.GROUP, ChatType.SUPERGROUP, ChatType.CHANNEL}:
                            writer.writerow((dialog_chat.title, dialog_chat.id, dialog_chat.username or '',
                                             dialog_chat.members_count))
                sent = await client.send_document(status.chat.id, path, caption='Dialog export')
                self.assertEqual(sent.document.file_name, 'chats.csv')
            finally:
                path.unlink()
            await status.safe_delete()

        await self.run_flow(flow, edit(10, 'Exporting dialogs', outgoing=True),
            Step('get_dialogs', {}, page(dialog(chat('71', 'private', first_name='Not exported')),
                                        dialog(chat('-77', 'group', title='Fixtures, 群', members_count=9)),
                                        cursor='dialogs-2')),
            Step('get_dialogs', {'cursor': 'dialogs-2'}, page(
                dialog(chat(title='Supergroup', username='fixture_group', members_count=32)),
                dialog(chat('-1009007199254740995', 'channel', title='Channel', username='fixture_channel',
                            members_count=81)))),
            Step('send_document', {'chat_id': GROUP, 'caption': 'Dialog export'}, upload), delete(10))
        self.assertFalse(path.exists())

    async def test_chat_transfer_imports_csv_or_arguments_and_accounts_for_rpc_failures(self):
        contents = ('\ufeffname,id,username,members\r\nGroup,-77,,9\r\n'
                    'Missing,-1001,fixture_missing,1\r\n'
                    'Invalid,-1002,fixture_invalid,2\r\n'
                    'Retry,-1003,fixture_retry,3\r\n').encode()
        path = self.root / 'import.csv'

        async def flow(event, args=''):
            command = Message._from_snapshot(message(10, reply=None if args else 11, outgoing=True),
                                             event, command='chat_transfer', raw_args=args)
            if command.args:
                targets = command.args
            else:
                reply = await command.get_reply_message()
                if not reply or not reply.document or Path(reply.document.file_name).suffix.lower() != '.csv':
                    return (await command.edit('Reply to a CSV export')).text
                await command.edit('Importing dialogs')
                downloaded = await reply.download(path)
                self.assertEqual(downloaded, str(path))
                try:
                    with Path(downloaded).open(newline='', encoding='utf-8-sig') as file:
                        targets = [row['username'] for row in csv.DictReader(file)]
                finally:
                    Path(downloaded).unlink()
            joined, invalid, missing, waits = [], [], [], []
            for name in filter(None, targets):
                try:
                    try:
                        result = await client.join_chat(name)
                    except FloodWait as error:
                        waits.append(error.value)  # Record the delay instead of sleeping or using Telegram.
                        result = await client.join_chat(name)
                    joined.append(result.username)
                except UsernameInvalid:
                    invalid.append(name)
                except UsernameNotOccupied:
                    missing.append(name)
            return len(targets), joined, invalid, missing, waits

        imported = await self.run_flow(flow,
            Step('get_reply_message', {}, message(11, document=media('Document', 11, 'groups.CSV', 'text/csv', len(contents))),
                 target='msg:10'), edit(10, 'Importing dialogs', outgoing=True),
            Step('download_media', {'message': {'ref': 'msg:11'}, 'file_name': str(path)}, self.supplying_file(contents)),
            Step('join_chat', {'chat_id': 'fixture_missing'}, Failure('USERNAME_NOT_OCCUPIED')),
            Step('join_chat', {'chat_id': 'fixture_invalid'}, Failure('USERNAME_INVALID')),
            Step('join_chat', {'chat_id': 'fixture_retry'}, Failure('FLOOD_WAIT', 7)),
            Step('join_chat', {'chat_id': 'fixture_retry'}, chat(username='fixture_retry')))
        self.assertEqual(imported, (4, ['fixture_retry'], ['fixture_invalid'], ['fixture_missing'], [7]))
        self.assertFalse(path.exists())
        self.assertEqual(await self.run_flow(lambda event: flow(event, '@fixture_arg'),
            Step('join_chat', {'chat_id': '@fixture_arg'}, chat(username='fixture_arg'))),
            (1, ['fixture_arg'], [], [], []))
        self.assertEqual(await self.run_flow(flow,
            Step('get_reply_message', {}, message(11, document=media('Document', 11, 'groups.txt', 'text/plain', 4)),
                 target='msg:10'), edit(10, 'Reply to a CSV export', outgoing=True)), 'Reply to a CSV export')

    async def test_audio_to_voice_validates_download_and_sends_only_to_the_source_reply(self):
        pcm = b'\0' * 320
        fixture = BytesIO()
        with wave.open(fixture, 'wb') as audio:
            audio.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
            audio.writeframes(pcm)
        payload = fixture.getvalue()
        path = self.root / 'silence.wav'

        def upload(params):
            self.assertEqual(params['voice'], {'_type': 'LocalMedia', 'path': str(path)})
            self.assertEqual(path.read_bytes(), payload)
            return message(12, voice=media('Voice', 12, 'silence.wav', 'audio/wav', len(payload), duration=1))

        async def flow(event):
            command = Message._from_snapshot(message(10, reply=11, outgoing=True), event)
            source = await command.get_reply_message()
            attachment = (source.audio or source.document) if source else None
            if not isinstance(attachment, (Audio, Document)) or attachment.mime_type != 'audio/wav':
                return (await command.edit('Reply to a WAV audio file')).text
            status = await command.edit('Preparing voice file')
            updates = []

            async def progress(current, total, phase):
                updates.append((phase, current, total))

            try:
                downloaded = await source.download(path, progress=progress, progress_args=('download',))
                self.assertEqual(downloaded, str(path))
                with wave.open(downloaded, 'rb') as audio:
                    self.assertEqual(audio.getframerate(), 8000)
                    self.assertEqual(audio.readframes(audio.getnframes()), pcm)
                # Encoding is not a bridge operation; the host accepts these synthetic input bytes.
                sent = await client.send_voice(status.chat.id, Path(downloaded), reply_to_message_id=source.id,
                                               progress=progress, progress_args=('upload',))
                self.assertIsInstance(sent.voice, Voice)
            except wave.Error:
                return (await status.edit('Invalid WAV data')).text
            finally:
                path.unlink(missing_ok=True)
            await status.safe_delete()
            return updates

        for kind in ('Audio', 'Document'):
            with self.subTest(kind=kind):
                source = message(11, **{kind.lower(): media(kind, 11, 'silence.wav', 'audio/wav', len(payload))})
                done = (len(payload), len(payload))
                result = await self.run_flow(flow, Step('get_reply_message', {}, source, target='msg:10'),
                    edit(10, 'Preparing voice file', outgoing=True),
                    Step('download_media', {'message': {'ref': 'msg:11'}, 'file_name': str(path)},
                         self.supplying_file(payload), progress=done),
                    Step('send_voice', {'chat_id': GROUP, 'reply_to_message_id': 11}, upload, progress=done), delete(10))
                self.assertEqual(result, [('download', *done), ('upload', *done)])
                self.assertFalse(path.exists())
        self.assertEqual(await self.run_flow(flow,
            Step('get_reply_message', {}, message(11, text='No audio attached'), target='msg:10'),
            edit(10, 'Reply to a WAV audio file', outgoing=True)), 'Reply to a WAV audio file')
        self.assertEqual(await self.run_flow(flow, Step('get_reply_message', {}, source, target='msg:10'),
            edit(10, 'Preparing voice file', outgoing=True),
            Step('download_media', {'message': {'ref': 'msg:11'}, 'file_name': str(path)},
                 self.supplying_file(b'invalid WAV header')),
            edit(10, 'Invalid WAV data', outgoing=True)), 'Invalid WAV data')
        self.assertFalse(path.exists())

    def permissions(self, account_status='administrator', *, restrict=True, caller_status='owner'):
        return [Step('get_me', {}, user(ACCOUNT, is_self=True)),
                Step('get_chat_member', {'chat_id': GROUP, 'user_id': ACCOUNT},
                     member(ACCOUNT, account_status, restrict=restrict)),
                Step('get_chat_member', {'chat_id': GROUP, 'user_id': CALLER}, member(CALLER, caller_status))]

    async def clean_members(self, event):
        command = Message._from_snapshot(message(10, text='clean_member'), event)
        group_id = command.chat.id
        account = await client.get_me()
        own = await client.get_chat_member(group_id, account.id)
        admins = {ChatMemberStatus.OWNER, ChatMemberStatus.ADMINISTRATOR}
        if own.status not in admins:
            return (await command.answer('Account is not an administrator')).text
        caller = await client.get_chat_member(group_id, command.from_user.id)
        if caller.status not in admins:
            return (await command.answer('Caller is not an administrator')).text
        if own.status is not ChatMemberStatus.OWNER and not (own.privileges and own.privileges.can_restrict_members):
            return (await command.answer('Account cannot restrict members')).text

        prompt = await command.answer('Choose history or volume')
        allowed = filters.chat(group_id) & filters.user(command.from_user.id)
        try:
            async with client.conversation(group_id, filters=allowed) as inbox:
                mode = await inbox.get_response()
                await mode.safe_delete()
                ask = 'Enter minimum age in days' if mode.text == 'history' else 'Enter minimum message count'
                prompt = await prompt.edit(ask)
                threshold = await inbox.get_response()
                minimum = int(threshold.text)
                await threshold.safe_delete()
                prompt = await prompt.edit('Type find for a dry run, or cancel')
                selection = await inbox.get_response()
                await selection.safe_delete()
        except asyncio.CancelledError:
            return (await prompt.edit('Cancelled')).text
        if selection.text != 'find':
            return (await prompt.edit('Cancelled')).text

        found = []
        async for row in client.get_chat_members(group_id):
            uid = row.user.id
            if mode.text == 'history':
                async with aclosing(client.search_messages(group_id, from_user=uid, limit=1)) as history:
                    latest = await anext(history, None)
                qualifies = latest is not None and (DATE - latest.date).days >= minimum
            else:
                try:
                    qualifies = await client.search_messages_count(group_id, from_user=uid) < minimum
                except PeerIdInvalid:
                    continue
            if qualifies:
                found.append(uid)
        await prompt.edit(f'Found {len(found)} members (dry run)')
        return found

    async def test_clean_member_denies_missing_account_caller_or_restriction_rights(self):
        cases = (
            (self.permissions('member')[:2], 'Account is not an administrator'),
            (self.permissions(caller_status='member'), 'Caller is not an administrator'),
            (self.permissions(restrict=False), 'Account cannot restrict members'),
        )
        for lookups, denial in cases:
            with self.subTest(denial=denial):
                result = await self.run_flow(self.clean_members, *lookups,
                    Step('reply', {'text': denial}, message(20, outgoing=True, text=denial), target='msg:10'))
                self.assertEqual(result, denial)

    def clarification(self, mode, threshold):
        prompt = 'Choose history or volume'
        ask = 'Enter minimum age in days' if mode == 'history' else 'Enter minimum message count'
        return [Step('reply', {'text': prompt}, message(20, outgoing=True, text=prompt), target='msg:10'),
                Step('conversation_open', {'peer': GROUP}, 'cleanup-inbox', target='host'),
                self.response(message(21, sender='99', text='ignore unrelated sender')),
                self.response(message(22, chat_id='42', chat=chat('42', 'private'), text='ignore wrong chat')),
                self.response(message(23, text=mode)), delete(23), edit(20, ask, outgoing=True),
                self.response(message(24, text=str(threshold))), delete(24),
                edit(20, 'Type find for a dry run, or cancel', outgoing=True)]

    @staticmethod
    def response(result):
        return Step('conversation_next', {'stream': 'cleanup-inbox'}, result, target='host')

    async def test_clean_member_dry_run_pages_members_and_checks_history_or_total(self):
        first = '9007199254740999'
        second, third = '451', '452'

        def latest(uid, mid, age, *, cursor=None):
            return Step('search_messages', {'chat_id': GROUP, 'from_user': uid, 'limit': 1},
                        page(message(mid, sender=uid, date=EPOCH - 86400 * age), cursor=cursor))

        searches = {
            'history': (7, [latest(first, 32, 10, cursor='older-history'),
                             Step('release_page', {'cursor': 'older-history'}, None)],
                        [latest(second, 33, 1), Step('search_messages',
                            {'chat_id': GROUP, 'from_user': third, 'limit': 1}, page())]),
            'volume': (3, [Step('search_messages_count', {'chat_id': GROUP, 'from_user': first}, 2)],
                       [Step('search_messages_count', {'chat_id': GROUP, 'from_user': second}, 3),
                        Step('search_messages_count', {'chat_id': GROUP, 'from_user': third}, Failure('PEER_ID_INVALID'))]),
        }
        for mode, (threshold, first_page, second_page) in searches.items():
            with self.subTest(mode=mode):
                # The host script rejects every unlisted call, including ban_chat_member.
                found = await self.run_flow(self.clean_members, *self.permissions(), *self.clarification(mode, threshold),
                    self.response(message(25, text='find')), delete(25),
                    Step('conversation_close', {'stream': 'cleanup-inbox'}, None, target='host'),
                    Step('get_chat_members', {'chat_id': GROUP}, page(member(first), cursor='members-2')), *first_page,
                    Step('get_chat_members', {'chat_id': GROUP, 'cursor': 'members-2'}, page(member(second), member(third))),
                    *second_page, edit(20, 'Found 1 members (dry run)', outgoing=True))
                self.assertEqual(found, [int(first)])

    async def test_clean_member_cancels_clarification_without_traversing_members(self):
        endings = {'pending call cancelled': [self.response(CANCEL)],
                   'explicit cancel': [self.response(message(25, text='cancel')), delete(25)]}
        for kind, ending in endings.items():
            with self.subTest(kind=kind):
                result = await self.run_flow(self.clean_members, *self.permissions(), *self.clarification('volume', 3),
                    *ending, Step('conversation_close', {'stream': 'cleanup-inbox'}, None, target='host'),
                    edit(20, 'Cancelled', outgoing=True))
                self.assertEqual(result, 'Cancelled')

    async def test_clean_member_ban_rpc_uses_utc_and_reports_typed_failures(self):
        names = [(None, None), ('CHAT_ADMIN_REQUIRED', ChatAdminRequired), ('USER_ADMIN_INVALID', UserAdminInvalid),
                 ('PEER_ID_INVALID', PeerIdInvalid), ('CHAT_ID_INVALID', BadRequest), ('FLOOD_WAIT', FloodWait)]
        params = {'chat_id': GROUP, 'user_id': '451', 'until_date': EPOCH}
        for code, expected in names:
            with self.subTest(code=code):
                async def flow(_event):
                    return await client.ban_chat_member(int(GROUP), 451, until_date=DATE)

                if expected is None:
                    self.assertIs(await self.run_flow(flow, Step('ban_chat_member', params, True)), True)
                else:
                    value = 5 if expected is FloodWait else None
                    with self.assertRaises(expected) as error:
                        await self.run_flow(flow, Step('ban_chat_member', params, Failure(code, value)))
                    self.assertEqual(error.exception.value, value)
