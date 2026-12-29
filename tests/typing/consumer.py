# pyright: strict
"""A plugin-shaped consumer of the installed PEP 561 package (type check only)."""

from collections.abc import AsyncGenerator, AsyncIterator, Coroutine
from datetime import datetime
from logging import Logger
from pathlib import Path
from typing import assert_type

from httpx import AsyncClient, Response
from pydantic import BaseModel

from telebox import (
    Chat, ChatId, ChatType, Client, InputFile, Job, MediaSource, Message, ParseMode, PluginHandle,
    PluginUnavailableError, RichText, Storage, TelegramError, User, client, config, cron, data_dir,
    enums, errors, filters, http, listener, logger, on_load, on_unload, pip_install, plugins, raw,
    scheduler, storage, tr, types,
)
from telebox.enums import ChatMembersFilter
from telebox.errors import ChatWriteForbiddenError, FloodWaitError, RPCError
from telebox.filters import Filter, create
from telebox.types import ChatId as TypedChatId
from telebox.types import ChatMember, Dialog, InlineKeyboardButton, InlineKeyboardMarkup, Message as TypedMessage


class Settings(BaseModel):
    endpoint: str = 'https://example.org/'


def has_body(_filter: Filter, _client: Client, message: TypedMessage) -> bool:
    return bool(message.text or message.caption)


has_text: Filter = create(has_body) & filters.text & ~filters.edited


@listener(command='inspect', filters=has_text, regex=r'inspect', priority=2)
async def inspect_message(message: TypedMessage, tg: Client, *, cache: Storage, session: AsyncClient) -> Message:
    assert_type(tg, Client)
    assert_type(message.date, datetime | None)
    assert_type(message.text, RichText | None)
    assert_type(tg.me, User | None)
    assert_type(session, AsyncClient)
    cache.set('last_id', message.id)
    assert_type(cache['last_id'], object)

    markup = InlineKeyboardMarkup([[InlineKeyboardButton('Open', url='https://example.org/')]])
    assert_type(await message.get_reply_message(), Message | None)
    assert_type(await message.forward('me'), Message)
    return await message.answer('Ready', parse_mode=ParseMode.DISABLED, reply_markup=markup)


async def scoped_handler_call(message: Message) -> None:
    # A decorator that drops or rewrites the original signature breaks this call.
    result = await inspect_message(message, client, cache=storage, session=http)
    assert_type(result, Message)


async def lookups(peer: ChatId, chat: Chat, user: User) -> None:
    assert_type(peer, TypedChatId)
    assert_type(chat.type, ChatType)
    assert_type(await chat.get_member(user), ChatMember)
    members = assert_type(chat.get_members(), AsyncGenerator[ChatMember, None])
    async for member in members:
        assert_type(member, ChatMember)
    assert_type(await user.archive(), bool)
    block = assert_type(user.block(), Coroutine[object, object, bool])
    assert_type(await block, bool)
    assert_type(await user.unblock(), bool)
    assert_type(await user.get_common_chats(), list[Chat])
    assert_type(types.InlineKeyboardMarkup([]), InlineKeyboardMarkup)
    assert_type(enums.ParseMode('disabled'), ParseMode)

    me = assert_type(await client.get_users('me'), User | None)
    if me is not None:
        assert_type(me.id, int)
    users = assert_type(await client.get_users([1, 'me']), list[User | None])
    for found in users:
        if found is not None:
            assert_type(found.id, int)
    assert_type(await client.get_messages(peer, 1), Message)
    assert_type(await client.get_messages(peer, [1, 2]), list[Message])
    assert_type(await client.get_messages(peer, reply_to_message_ids=[1, 2]), list[Message])
    assert_type(await client.forward_messages('me', peer, 1), Message)
    assert_type(await client.forward_messages('me', peer, (1, 2)), list[Message])

    history = client.get_chat_history(peer, limit=10)
    assert_type(history, AsyncIterator[Message])
    async for entry in history:
        assert_type(entry, Message)
    async for member in client.get_chat_members(chat, filter=ChatMembersFilter.ADMINISTRATORS):
        assert_type(member, ChatMember)
    async for dialog in client.get_dialogs(limit=2):
        assert_type(dialog, Dialog)
    async for chunk in client.stream_media('file-id', limit=1):
        assert_type(chunk, bytes)
    async with client.conversation(peer, filters=has_text, timeout=10) as conversation:
        assert_type(await conversation.get_response(), Message)


async def upload_photo(source: MediaSource) -> raw.types.InputMediaUploadedPhoto | None:
    uploaded = assert_type(await client.save_file(source), InputFile | None)
    if uploaded is None:
        return None
    assert_type(uploaded, types.InputFile)
    return raw.types.InputMediaUploadedPhoto(file=uploaded)


async def send_inline_result(peer: ChatId, query_id: int, result_id: str) -> int | None:
    updates = assert_type(await client.send_inline_bot_result(peer, query_id, result_id), raw.base.Updates)
    if isinstance(updates, (raw.types.Updates, raw.types.UpdatesCombined)):
        return assert_type(updates.seq, int)
    return None


async def online_count(peer: Chat) -> int:
    request = raw.functions.messages.GetOnlines(peer=peer)
    try:
        result = await client.invoke(request)
    except FloodWaitError as error:
        assert_type(error.value, int | str | None)
        assert_type(error.message, str)
        return 0
    except ChatWriteForbiddenError as error:
        assert_type(error.code, int | str)
        raise
    except errors.RPCError as error:
        bridge_error: TelegramError = error
        rpc_error: RPCError = error
        logger.warning('%s: %s', bridge_error.code, rpc_error.message)
        raise
    assert_type(result, raw.types.ChatOnlines)
    return result.onlines


@cron('0 * * * *')
async def refresh() -> None:
    settings = assert_type(config.load(Settings), Settings)
    assert_type(config.load(name='settings'), dict[str, object])
    response = await http.get(settings.endpoint)
    assert_type(response, Response)
    assert_type(http, AsyncClient)
    assert_type(data_dir / 'state.json', Path)
    assert_type(logger, Logger)
    assert_type(tr('ready'), str)
    assert_type(storage.shared, Storage)
    storage.set('code', response.status_code)


@on_load()
async def start(cache: Storage) -> None:
    assert_type(await scheduler.add('refresh', refresh, delay=10), Job)
    assert_type(scheduler.get('refresh'), Job | None)
    assert_type(cache.delete('last_id'), bool)
    handle = assert_type(plugins.get('optional'), PluginHandle | None)
    if handle is not None:
        try:
            logger.info('Using %s', handle.id)
        except PluginUnavailableError:
            logger.info('Optional dependency reloaded')


@on_unload()
async def stop() -> None:
    assert_type(await scheduler.remove('refresh'), bool)


def install_extra() -> None:
    assert_type(pip_install('example-extra>=1'), None)
