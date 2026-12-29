"""Opt-in fixture: install only this file in an isolated MaidBox plugin directory.

Set MAIDBOX_TEST_CHAT_ID to the exact numeric ID of the test supergroup in the
TeleBox process environment before loading. In that group send `.pbaccept010 smoke`
(replace `.` if needed). The original message becomes OK/FAIL;
smoke deletes its auxiliary messages even on failure. `cleanup` retries deletion
of tracked messages only. Logs also record chat, owner command and generated IDs
for manual cleanup after a crash/reload (including the command, if desired).

Extra probes: reply to a test message with `rpc <id>`, then `stale`; reply to
A😀B (bold B and a linked span) with `formatting [custom-emoji-document-id]`;
`history <limit>`, `media` then `cleaned`, `rawapi`, `armcron` then `croncheck`.
For `conversation`, reply from a second session of the same account to the
command/result with the exact displayed token within 20s. Another test account
can send `pbaccept010:incoming` to exercise the incoming listener. For sudo
`echo`, trigger only from the configured group: TeleBox owns the command rewrite
before this fixture runs. `slow`, `crash`, `freeze` are explicit supervision
probes, never part of smoke. Clean up before testing crash/freeze.
"""

import asyncio
import logging
import os
import re
import struct
import tempfile
import time
import zlib
from pathlib import Path

from httpx import AsyncClient
from telebox import Client, Message, Storage, client, cron, filters, http, listener, raw, storage
from telebox.enums import ChatType, MessageEntityType, ParseMode
from telebox.errors import TelegramError
from telebox.types import Chat, User

CHAT_ID = os.environ.get('MAIDBOX_TEST_CHAT_ID', '')
if not re.fullmatch(r'-[1-9][0-9]{0,18}', CHAT_ID) or int(CHAT_ID) < -(2**63):
    raise ValueError('MAIDBOX_TEST_CHAT_ID must be the exact negative numeric Telegram chat ID')
GROUP = int(CHAT_ID)
TAG = 'MaidBox-验收-010'
INCOMING = 'pbaccept010:incoming'
GROUP_ONLY = filters.chat(GROUP) & filters.group
ROUTES = {}
SAVED = None
DOWNLOADS = []
CRON = []
CREATED: dict[int, set[int]] = {}


def case(fn):
    ROUTES[fn.__name__] = fn
    return fn


def in_test_group(message: Message) -> None:
    if message.chat is None or message.chat.id != GROUP:
        raise ValueError('引用不在指定测试群')


def track(message: Message, owner: int) -> Message:
    in_test_group(message)
    if not message.outgoing:
        raise ValueError('不跟踪非本账号发出的消息')
    CREATED.setdefault(owner, set()).add(message.id)
    print(f'{TAG} created chat={GROUP} command={owner} message={message.id}', flush=True)
    return message


async def clean(owner: int) -> tuple[list[int], list[int]]:
    pending = CREATED.setdefault(owner, set())
    deleted = []
    for message_id in sorted(pending):
        try:
            message = await client.get_messages(GROUP, message_id, replies=0)
            if message is not None and not message.empty:
                in_test_group(message)
                if not message.outgoing:
                    raise ValueError('不删除非本账号发出的消息')
                await message.delete()
                gone = await client.get_messages(GROUP, message_id, replies=0)
                assert gone is None or gone.empty
        except Exception as error:
            print(f'{TAG} cleanup failed chat={GROUP} message={message_id}: {error!r}', flush=True)
        else:
            pending.remove(message_id)
            deleted.append(message_id)
    if not pending:
        CREATED.pop(owner, None)
    return deleted, sorted(pending)


@case
async def cleanup(_msg, _arg):
    deleted, pending = [], []
    for owner in list(CREATED):
        removed, left = await clean(owner)
        deleted.extend(removed)
        pending.extend(left)
    assert not pending, f'无法删除 {pending}'
    return f'已清理 {deleted}'


@case
async def echo(msg, text):
    return f'{msg.command}|{text}'


async def identity(msg):
    sender, chat = await asyncio.gather(msg.get_sender(), msg.get_chat())
    assert isinstance(sender, User) and sender.id == client.me.id
    if not isinstance(chat, Chat) or chat.id != GROUP or chat.type != ChatType.SUPERGROUP or not chat.title:
        raise ValueError('本验收需要指定的测试超级群')
    fetched = await client.get_chat(GROUP)
    assert fetched.id == chat.id and fetched.type == chat.type
    users = await asyncio.gather(client.get_users(sender.id), client.get_users(sender.id))
    assert users[0] is users[1] and users[0].id == sender.id and users[0].first_name == sender.first_name
    return fetched


@case
async def rpc(msg, previous):
    global SAVED
    prior = await client.get_messages(GROUP, int(previous))
    if prior is None or prior.empty or prior.id != int(previous):
        raise ValueError('未找到指定消息')
    in_test_group(prior)
    if msg.reply_to_message_id is not None:
        left, right = await asyncio.gather(msg.get_reply_message(), msg.get_reply_message())
        assert left is right and left is not None and left.id == msg.reply_to_message_id == prior.id
    chat = await identity(msg)
    reply = track(await prior.reply(f'{TAG} 回复目标={prior.id}'), msg.id)
    assert reply.reply_to_message_id == prior.id
    edited = await reply.edit(f'{TAG} 回复编辑成功 target={prior.id}')
    assert edited.id == reply.id and edited.text != reply.text and reply.text.endswith(f'目标={prior.id}')
    await edited.react('👍')
    sent = track(await client.send_message(chat, f'{TAG} 待删除'), msg.id)
    assert sent.id != reply.id
    await sent.delete()
    gone = await client.get_messages(GROUP, sent.id)
    assert gone is None or gone.empty
    CREATED[msg.id].remove(sent.id)
    SAVED = prior, chat
    return f'目标={prior.id} 回复={reply.id} 已删除={sent.id}'


@case
async def stale(_msg, _arg):
    assert SAVED is not None, '先运行 rpc'
    prior, chat = SAVED
    assert prior.chat.id == chat.id == GROUP
    for kind, operation in (('消息', prior.get_sender), ('聊天', lambda: client.get_chat(chat))):
        try:
            await operation()
        except TelegramError as error:
            assert error.code == 'INVALID_REF', (kind, error.code)
        else:
            raise AssertionError(f'旧{kind}引用仍可调用')
    fresh, fresh_chat = await asyncio.gather(client.get_messages(GROUP, prior.id), client.get_chat(GROUP))
    assert fresh is not None and not fresh.empty and fresh.id == prior.id and fresh_chat.id == GROUP
    return '旧消息和实体拒绝，新查询成功'


def check_rich(message):
    assert message.text == 'A😀B 链接'
    bold = next(entity for entity in message.entities if entity.type == MessageEntityType.BOLD)
    link = next(entity for entity in message.entities if entity.type == MessageEntityType.TEXT_LINK)
    assert bold.offset == 3 and message.entity_text(bold) == 'B'
    assert message.entity_text(link) == '链接' and link.url == 'https://example.invalid/'


@case
async def formatting(msg, document_id):
    origin = await msg.get_reply_message()
    if origin is None:
        raise ValueError('请回复本测试群内的富文本消息')
    in_test_group(origin)
    assert origin.text is not None and origin.text.startswith('A😀B')
    assert any(e.type == MessageEntityType.BOLD and e.offset == 3 and origin.entity_text(e) == 'B'
               for e in origin.entities)
    assert any(e.type == MessageEntityType.TEXT_LINK for e in origin.entities)
    if document_id:
        assert any(e.type == MessageEntityType.CUSTOM_EMOJI and e.custom_emoji_id == int(document_id) > 2**53
                   for e in origin.entities)
    literal = track(await msg.reply('<b>原样</b>', parse_mode=ParseMode.DISABLED), msg.id)
    html = track(await msg.reply('<b>粗体</b>', parse_mode=ParseMode.HTML), msg.id)
    assert literal.text == '<b>原样</b>' and not literal.entities
    assert html.text == '粗体' and [e.type for e in html.entities] == [MessageEntityType.BOLD]
    for mode in (ParseMode.HTML, ParseMode.MARKDOWN):
        try:
            invalid = await origin.reply('不应发送', parse_mode=mode, entities=[])
        except ValueError:
            pass
        else:
            track(invalid, msg.id)
            raise AssertionError(f'{mode} 与显式实体没有互斥')
    copied = track(await origin.reply(origin.text, parse_mode=ParseMode.DEFAULT, entities=origin.entities,
                                      disable_web_page_preview=True), msg.id)
    assert copied.text == origin.text and copied.entities == origin.entities
    tail = ' <b>不解析</b>'
    edited = await copied.edit(origin.text + tail, parse_mode=ParseMode.DISABLED, entities=origin.entities,
                               disable_web_page_preview=True)
    assert edited.id == copied.id and edited.text == origin.text + tail and edited.entities == origin.entities
    return f'纯文本={literal.id} HTML={html.id} 实体复制={copied.id}'


@case
async def history(_msg, argument):
    limit = int(argument)
    assert 1 <= limit <= 250, 'limit 范围为 1..250'
    try:
        async for _ in client.get_chat_history(GROUP, limit=-1):
            raise AssertionError('负数返回了消息')
    except (ValueError, TelegramError) as error:
        assert isinstance(error, ValueError) or error.code == 'INVALID_ARGUMENT'
    else:
        raise AssertionError('未拒绝负数')
    rows = [row async for row in client.get_chat_history(GROUP, limit=limit)]
    ids = [row.id for row in rows]
    assert ids and ids == sorted(set(ids), reverse=True) and len(rows) <= limit
    assert (await rows[0].get_chat()).id == GROUP
    async for first in client.get_chat_history(GROUP, limit=0):
        assert first.id == ids[0]  # 0 now means unlimited; break without fetching the rest.
        break
    else:
        raise AssertionError('limit=0 未返回最新消息')
    return f'实际={len(rows)} 上限={limit} 最新={ids[0]} 最旧={ids[-1]}'


def png() -> bytes:
    def chunk(kind, payload):
        return struct.pack('>I', len(payload)) + kind + payload + struct.pack('>I', zlib.crc32(kind + payload))

    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 64, 64, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress((b'\0' + b'\x24\x80\xba' * 64) * 64)) + chunk(b'IEND', b''))


async def document_roundtrip(msg, root):
    document = Path(root) / 'bridge-test.txt'
    payload = f'{TAG} 文档 🎈\n'.encode()
    document.write_bytes(payload)
    sent = track(await client.send_document(GROUP, document, caption=f'{TAG} <b>文档</b>',
                                            disable_notification=True), msg.id)
    assert sent.document is not None and sent.document.file_name == document.name
    assert sent.text is None and sent.caption == f'{TAG} 文档' and sent.caption_entities
    doc_path = Path(await sent.download(temporary=True))
    assert doc_path.is_absolute() and doc_path.read_bytes() == document.read_bytes() == payload
    return sent.id, doc_path


@case
async def media(msg, _arg):
    assert await msg.download(temporary=True) is None
    with tempfile.TemporaryDirectory(prefix='bridge-live-upload-') as root:
        image = Path(root) / 'bridge-test.png'
        original = png()
        image.write_bytes(original)
        first, second = [track(await client.send_photo(GROUP, image, caption=f'{TAG} 照片 {i}'), msg.id)
                         for i in (1, 2)]
        assert first.id != second.id and first.photo is not None and second.photo is not None
        photo_path = Path(await first.download(temporary=True))
        assert photo_path.is_absolute() and photo_path.stat().st_size > 0
        document_id, doc_path = await document_roundtrip(msg, root)
        assert image.read_bytes() == original
        DOWNLOADS[:] = [photo_path, doc_path]
    return f'照片={first.id},{second.id} 文档={document_id} 下载和原件校验成功'


@case
async def cleaned(_msg, _arg):
    assert DOWNLOADS and all(not path.exists() and not path.parent.exists() for path in DOWNLOADS)
    return '上一事件的下载文件和专用目录已清理'


@case
async def rawapi(msg, _arg):
    chat = await msg.get_chat()
    if chat is None or chat.id != GROUP or chat.type != ChatType.SUPERGROUP:
        raise ValueError('Raw 在线/消息查询只用于指定超级群')
    functions, types = raw.functions, raw.types
    by_id = await client.invoke(functions.messages.GetOnlines(peer=GROUP))
    by_ref = await client.invoke(functions.messages.GetOnlines(peer=chat))
    assert by_id.onlines >= 0 and by_ref.onlines >= 0
    users = await client.invoke(functions.users.GetUsers(id=[types.InputUserSelf()]))
    assert len(users) == 1 and users[0].id == client.me.id
    nested = await client.invoke(functions.channels.GetMessages(channel=chat, id=[types.InputMessageID(id=msg.id)]))
    assert len(nested.messages) == 1 and nested.messages[0].id == msg.id
    target = nested.messages[0]
    in_test_group(target)
    if target.id != msg.id or not target.outgoing:
        raise ValueError('Raw 未返回命令消息，不应编辑')
    edited = await target.edit(f'{TAG} Raw 嵌套消息可编辑')
    assert edited.id == msg.id and edited.text.endswith('Raw 嵌套消息可编辑')
    try:
        await client.invoke(functions.channels.GetMessages(channel=chat, id=[types.InputUserSelf()]))
    except (TypeError, ValueError, TelegramError) as error:
        assert not isinstance(error, TelegramError) or error.code == 'INVALID_ARGUMENT'
    else:
        raise AssertionError('Raw 接受了错误的嵌套类型')
    return f'在线={by_id.onlines}/{by_ref.onlines} 用户={len(users)} 嵌套消息完成编辑'


@case
async def conversation(msg, _arg):
    token = f'{TAG} outgoing {msg.id}'
    match = GROUP_ONLY & filters.outgoing & filters.reply & filters.regex(rf'\A{re.escape(token)}\Z')
    async with client.conversation(GROUP, outgoing=True, filters=match, timeout=20) as inbox:
        await msg.edit(f'请在另一同账号会话回复本消息：{token}', parse_mode=ParseMode.DISABLED)
        response = await inbox.get_response(reply_to_message_id=msg.id)
        track(response, msg.id)
    return f'显式 outgoing 收到={response.id}；cleanup 可清理'


async def smoke(msg, api, store, http_client, log):
    assert msg.client is api is client and http_client.headers is http.headers
    key = f'live_smoke_{msg.id}'
    assert store.get(key) == storage.get(key) is None
    log.info('%s smoke chat=%s command=%s', TAG, GROUP, msg.id)
    history_result = await history(msg, '3')
    await identity(msg)
    try:
        rich = track(await msg.reply('A😀**B** <a href="https://example.invalid/">链接</a>', quote=True,
                                     disable_notification=True, disable_web_page_preview=True), msg.id)
        assert rich.reply_to_message_id == msg.id
        check_rich(rich)
        edited = await rich.edit('<b>原地编辑</b>')
        assert edited.id == rich.id and edited.text == '原地编辑' and rich.text == 'A😀B 链接'
        raw_result = await rawapi(edited, '')
        with tempfile.TemporaryDirectory(prefix='bridge-live-upload-') as root:
            _, path = await document_roundtrip(msg, root)
            DOWNLOADS[:] = [path]
        # Do not depend on Telegram delivering this same RPC sender's own new messages.
        async with api.conversation(GROUP, outgoing=True, filters=GROUP_ONLY & filters.outgoing,
                                    timeout=0.25) as inbox:
            try:
                await inbox.get_response(reply_to_message_id=rich.id)
            except TimeoutError:
                pass
            else:
                raise AssertionError('无人回复的会话未超时')
    finally:
        deleted, pending = await clean(msg.id)
        print(f'{TAG} smoke cleanup chat={GROUP} command={msg.id} deleted={deleted} pending={pending}', flush=True)
    assert not pending, f'待清理={pending}；运行 cleanup 重试'
    return f'用户/群、富文本、文件、会话超时、注入正常；{raw_result}；{history_result}；已清理={deleted}'


@case
async def slow(_msg, argument):
    await asyncio.sleep(int(argument))
    return '慢命令完成'


@case
async def armcron(msg, _arg):
    assert not CRON
    CRON.append([msg.id, 0])
    return '已启用一次定时任务验收'


@case
async def croncheck(_msg, _arg):
    assert len(CRON) == 1 and CRON[0][1] == 2, CRON
    return '运行跨过两个触发点，期间没有重叠'


@case
async def crash(_msg, _arg):
    os._exit(73)


@case
async def freeze(_msg, _arg):
    time.sleep(35)
    raise AssertionError('宿主未及时回收假死进程')


@listener('pbaccept010', filters=GROUP_ONLY & filters.outgoing)
async def bridge_acceptance(msg: Message, api: Client, store: Storage, http_client: AsyncClient, log: logging.Logger):
    if msg.chat is None or msg.chat.id != GROUP or not msg.outgoing:
        return
    action, _, arg = msg.raw_args.partition(' ')
    if msg.trigger is not None:
        if action == 'echo' and msg.trigger.chat is not None and msg.trigger.chat.id == GROUP:
            await msg.edit(f'{TAG} OK sudo: 代发={msg.id} 发起={msg.trigger.id} 参数={arg}',
                           parse_mode=ParseMode.DISABLED)
        return
    print(f'{TAG} {action} chat={GROUP} command={msg.id}', flush=True)
    try:
        result = (await smoke(msg, api, store, http_client, log) if action == 'smoke'
                  else await ROUTES[action](msg, arg))
        report = f'{TAG} OK {action}: {result}'
    except Exception as exc:
        pending = sorted(CREATED.get(msg.id, ()))
        log.exception('%s probe failed chat=%s command=%s', TAG, GROUP, msg.id)
        report = f'{TAG} FAIL {action}: {type(exc).__name__}: {exc}; 待清理={pending}'
    await msg.edit(report[:3500], parse_mode=ParseMode.DISABLED)


@listener(filters=GROUP_ONLY & filters.incoming & filters.regex(r'\Apbaccept010:incoming\Z'))
async def bridge_incoming(api: Client, msg: Message):
    in_test_group(msg)
    assert msg.client is api and msg.matches and msg.text == INCOMING
    track(await msg.reply(f'{TAG} 监听响应 target={msg.id}', quote=True), msg.id)


@cron('*/2 * * * * *')
async def bridge_cron():
    if not CRON:
        return
    owner, state = CRON[0]
    if state == 1:
        CRON.append(None)
        return
    if state != 0:
        return
    CRON[0][1] = 1
    track(await client.send_message(GROUP, f'{TAG} 定时开始'), owner)
    await asyncio.sleep(5)
    track(await client.send_message(GROUP, f'{TAG} 定时结束'), owner)
    CRON[0][1] = 2


@cron('0 25 * * *')
async def bridge_invalid_cron():
    raise AssertionError('无效定时任务不应执行')
