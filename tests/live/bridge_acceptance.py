import asyncio
import os
import struct
import tempfile
import time
import zlib
from pathlib import Path

from telebox import Channel, Message, TelegramError, User, client, command, cron, listen, raw

GROUP = int(os.environ['MAIDBOX_TEST_CHAT_ID'])
TAG = 'MaidBox-验收-010'
INCOMING = 'pbaccept010:incoming'
ROUTES = {}
SAVED = None
DOWNLOADS = []
CRON = []


def case(fn):
    ROUTES[fn.__name__] = fn
    return fn


@case
async def echo(msg, text):
    return f'{msg.command}|{text}'


@case
async def rpc(msg, previous):
    global SAVED
    prior = await client.get_messages(GROUP, int(previous))
    assert prior is not None and prior.id == int(previous) and prior.chat.id == GROUP
    left, right = await asyncio.gather(msg.get_reply_message(), msg.get_reply_message())
    if msg.reply_to_message_id is not None:
        assert left is right and left is not None and left.id == prior.id
    assert msg.is_group and not msg.is_private and msg.chat.type == 'channel'
    sender, chat = await asyncio.gather(msg.get_sender(), msg.get_chat())
    assert isinstance(sender, User) and sender.id == msg.sender_id and chat is not None
    assert isinstance(chat, Channel) and chat.id == int(str(GROUP)[4:]) and chat.title
    users = await asyncio.gather(client.get_users(sender.id), client.get_users(sender.id))
    assert users[0] is users[1] and users[0].first_name == sender.first_name
    reply = await prior.reply(f'{TAG} 回复目标={prior.id}')
    assert reply.reply_to_message_id == prior.id
    assert await reply.edit(f'{TAG} 回复编辑成功 target={prior.id}') is None
    await reply.react('👍')
    sent = await msg.client.send_message(chat, f'{TAG} 待删除')
    assert sent.id != reply.id and sent.chat_id == GROUP
    assert await sent.delete() is None
    assert await client.get_messages(GROUP, sent.id) is None
    SAVED = prior, chat
    return f'目标={prior.id} 回复={reply.id} 已删除={sent.id}'


@case
async def stale(msg, _):
    prior, chat = SAVED
    assert prior.text and prior.chat.id == GROUP
    for operation in (prior.get_sender, lambda: client.send_message(chat, '不应发送')):
        try:
            await operation()
        except TelegramError as error:
            assert error.code == 'INVALID_REF', error.code
        else:
            raise AssertionError('旧引用仍可调用')
    fresh = await client.get_messages(msg.chat.id, prior.id)
    assert fresh is not None and fresh.id == prior.id
    return '旧消息和实体拒绝，新查询成功'


@case
async def formatting(msg, document_id):
    literal = await client.send_message(GROUP, '<b>原样</b>')
    html = await client.send_message(GROUP, '<b>粗体</b>', parse_mode='html')
    assert literal.text == '<b>原样</b>' and not literal.entities
    assert html.text == '粗体' and [e.type for e in html.entities] == ['bold']
    try:
        await client.send_message(GROUP, '不应发送', parse_mode='html', entities=[])
    except ValueError:
        pass
    else:
        raise AssertionError('HTML 与实体没有互斥')
    origin = await msg.get_reply_message()
    assert origin is not None and origin.text.startswith('A😀B')
    assert any(e.type == 'bold' and e.offset == 3 and origin.entity_text(e) == 'B' for e in origin.entities)
    assert any(e.type == 'text_link' for e in origin.entities)
    if document_id:
        assert any(e.type == 'custom_emoji' and e.document_id == int(document_id) > 2**53 for e in origin.entities)
    copied = await origin.reply(origin.text, entities=origin.entities)
    assert copied.text == origin.text and copied.entities == origin.entities
    return f'纯文本={literal.id} HTML={html.id} 实体复制={copied.id}'


@case
async def history(msg, argument):
    limit = int(argument)
    assert [item async for item in client.get_chat_history(GROUP, 0)] == []
    try:
        async for _ in client.get_chat_history(GROUP, -1):
            raise AssertionError('负数返回了消息')
    except ValueError:
        pass
    else:
        raise AssertionError('未拒绝负数')
    rows = [row async for row in client.get_chat_history(GROUP, limit)]
    ids = [row.id for row in rows]
    assert ids and ids == sorted(set(ids), reverse=True) and len(rows) <= limit
    assert await rows[0].get_chat() is not None
    async for first in client.get_chat_history(GROUP, limit):
        assert first.id == ids[0]
        break
    return f'实际={len(rows)} 上限={limit} 最新={ids[0]} 最旧={ids[-1]}'


def png() -> bytes:
    def chunk(kind, payload):
        return struct.pack('>I', len(payload)) + kind + payload + struct.pack('>I', zlib.crc32(kind + payload))

    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 64, 64, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress((b'\0' + b'\x24\x80\xba' * 64) * 64)) + chunk(b'IEND', b''))


@case
async def media(msg, _):
    assert await msg.download() is None
    with tempfile.TemporaryDirectory(prefix='bridge-live-upload-') as root:
        image = Path(root) / 'bridge-test.png'
        document = Path(root) / 'bridge-test.txt'
        image.write_bytes(png())
        payload = f'{TAG} 文档 🎈\n'.encode()
        document.write_bytes(payload)
        first, second = [await client.send_photo(GROUP, image, f'{TAG} 照片 {i}') for i in (1, 2)]
        assert first.id != second.id and first.photo is not None and second.photo is not None
        photo_path = Path(await first.download())
        assert photo_path.is_absolute() and photo_path.stat().st_size > 0
        sent = await client.send_file(GROUP, document, f'{TAG} 文档')
        assert sent.document is not None and sent.document.file_name == document.name
        doc_path = Path(await sent.download())
        assert doc_path.is_absolute() and doc_path.read_bytes() == payload
        assert document.read_bytes() == payload and image.is_file()
        DOWNLOADS[:] = [photo_path, doc_path]
    return f'照片={first.id},{second.id} 文档={sent.id} 下载和原件校验成功'


@case
async def cleaned(msg, _):
    assert DOWNLOADS and all(not path.exists() and not path.parent.exists() for path in DOWNLOADS)
    return '上一事件的下载文件和专用目录已清理'


@case
async def rawapi(msg, _):
    chat = await msg.get_chat()
    functions, types = raw.functions, raw.types
    by_id = await client.invoke(functions.messages.GetOnlines(peer=GROUP))
    by_ref = await client.invoke(functions.messages.GetOnlines(peer=chat))
    assert by_id.onlines >= 0 and by_ref.onlines >= 0
    users = await client.invoke(functions.users.GetUsers(id=[types.InputUserSelf()]))
    assert len(users) == 1 and users[0].id == msg.sender_id
    nested = await client.invoke(functions.channels.GetMessages(channel=chat, id=[types.InputMessageID(id=msg.id)]))
    assert len(nested.messages) == 1 and nested.messages[0].id == msg.id
    assert await nested.messages[0].edit(f'{TAG} Raw 嵌套消息可编辑') is None
    try:
        await client.invoke(functions.channels.GetMessages(channel=chat, id=[types.InputUserSelf()]))
    except (TypeError, ValueError, TelegramError):
        pass
    else:
        raise AssertionError('Raw 接受了错误的嵌套类型')
    return f'在线={by_id.onlines}/{by_ref.onlines} 用户={len(users)} 嵌套消息完成编辑'


@case
async def slow(msg, argument):
    await asyncio.sleep(int(argument))
    return '慢命令完成'


@case
async def armcron(msg, _):
    assert not CRON
    CRON.append(0)
    return '已启用一次定时任务验收'


@case
async def croncheck(msg, _):
    assert CRON == [2], CRON
    return '运行跨过两个触发点，期间没有重叠'


@case
async def crash(msg, _):
    os._exit(73)


@case
async def freeze(msg, _):
    time.sleep(35)
    raise AssertionError('宿主未及时回收假死进程')


@command('pbaccept010')
async def bridge_acceptance(msg: Message):
    if msg.chat.id != GROUP or not msg.out:
        return
    action, _, arg = msg.raw_args.partition(' ')
    if msg.trigger is not None:
        if action == 'echo':
            await msg.edit(f'{TAG} OK sudo: 代发={msg.id} 发起={msg.trigger.id} 参数={arg}')
        return
    print(f'{TAG} {action}', flush=True)
    try:
        result = await ROUTES[action](msg, arg)
    except Exception as exc:
        await msg.edit(f'{TAG} FAIL {action}: {type(exc).__name__}: {exc}')
        return
    await msg.edit(f'{TAG} OK {action}: {result}')


@listen()
async def bridge_incoming(msg: Message):
    if msg.chat.id == GROUP and msg.text == INCOMING:
        await msg.reply(f'{TAG} 监听响应 target={msg.id}')


@cron('*/2 * * * * *')
async def bridge_cron():
    if CRON and CRON[0] == 1:
        CRON.append(-1)
        return
    if CRON != [0]:
        return
    CRON[0] = 1
    await client.send_message(GROUP, f'{TAG} 定时开始')
    await asyncio.sleep(5)
    await client.send_message(GROUP, f'{TAG} 定时结束')
    if CRON == [1]:
        CRON[0] = 2


@cron('0 25 * * *')
async def bridge_invalid_cron():
    await client.send_message(GROUP, f'{TAG} FAIL 无效定时任务不应执行')
