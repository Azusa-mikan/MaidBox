"""Installed-wheel plugin for the isolated TeleBox artifact check."""
import asyncio
import json
from pathlib import Path

from telebox import Client, Message, client, listener, on_load, on_unload, raw, scheduler
from telebox.enums import MessageEntityType
from telebox.errors import TelegramError
from telebox.types import User

from . import events

__plugin_meta__ = {'id': 'artifact_smoke', 'name': 'Wheel smoke plugin', 'version': '1.2.3'}

ROOT = Path(__file__).parent.parent
LOG = ROOT / 'lifecycle.log'
USER_ID = 9_007_199_254_741_123
OTHER_ID = 9_007_199_254_741_127
LOG.touch()


def report(name, value):
    path = ROOT / name
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(value, ensure_ascii=False), encoding='utf-8')
    tmp.replace(path)


@listener(command='hello', description='Say hello.')
async def greet(sdk: Client, msg: Message):
    assert sdk is client and sdk.me.id == 123
    assert msg.text == '.hello' and msg.chat.id == USER_ID
    edited = await msg.edit('A😀<b>B</b>')
    assert edited is not msg and edited.id == msg.id and msg.text == '.hello'
    assert edited.text == 'A😀B'
    (bold,) = edited.entities
    assert bold.type == MessageEntityType.BOLD and bold.offset == 3 and bold.length == 1
    assert edited.entity_text(bold) == 'B'

    single = await sdk.get_users(USER_ID)
    batch = await sdk.get_users([OTHER_ID, USER_ID])
    assert isinstance(single, User) and single.first_name == 'Ada'
    assert all(isinstance(user, User) for user in batch)
    assert [user.id for user in batch] == [OTHER_ID, USER_ID]
    native = await sdk.invoke(raw.functions.users.GetUsers(id=[batch[0]]))
    assert len(native) == 1 and isinstance(native[0], User) and native[0].first_name == 'Grace'

    history = [item.id async for item in sdk.get_chat_history(USER_ID, limit=35)]
    assert history == list(range(100, 65, -1))

    reply = await sdk.ask(USER_ID, 'artifact prompt', timeout=4, reply_only=True)
    assert reply.id == 52 and reply.text == 'early reply' and reply.reply_to_message_id == 51
    assert reply.from_user is not None and reply.from_user.id == USER_ID

    async def run_later():
        # A host-side marker proves the scheduling command has returned before using either reference.
        async with asyncio.timeout(4):
            while not (ROOT / 'command-returned').exists():
                await asyncio.sleep(0.02)
        try:
            await msg.edit('stale reference must not reach Telegram')
        except TelegramError as error:
            assert error.code == 'INVALID_REF'
            fresh = await sdk.get_users(OTHER_ID)
            report('background.json', {'stale': error.code, 'fresh': str(fresh.id)})
        else:
            raise AssertionError('background job could edit a message from another event')

    await scheduler.add('artifact-background', run_later, delay=0)
    report('command.json', {
        'edited': [str(edited.text), bold.offset, edited.entity_text(bold)],
        'single': str(single.id), 'batch': [str(user.id) for user in batch], 'raw': str(native[0].id),
        'history': history, 'reply': [reply.id, str(reply.text)],
    })


@on_load()
async def started():
    with LOG.open('a', encoding='utf-8') as file:
        file.write('load\n')


@on_unload()
async def stopped():
    with LOG.open('a', encoding='utf-8') as file:
        file.write('unload\n')
