"""Event-scoped waits for Telegram replies; the host owns registrations and refs."""

from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING, TypedDict, Unpack, cast

from ._context import EventContext, TelegramError, current_event
from .filters import FilterLike, matches, normalize

if TYPE_CHECKING:
    from datetime import datetime

    from ._sdk import Client, Peer
    from .enums import ParseMode
    from .types import (
        ForceReply, InlineKeyboardMarkup, Message, MessageEntity, ReplyKeyboardMarkup, ReplyKeyboardRemove,
    )

__all__ = ['Conversation', 'ConversationMixin']

_LOG = logging.getLogger(__name__)


class _SendOptions(TypedDict, total=False):
    parse_mode: ParseMode | None
    entities: list[MessageEntity] | None
    disable_web_page_preview: bool | None
    disable_notification: bool | None
    reply_to_message_id: int | None
    schedule_date: datetime | None
    protect_content: bool | None
    reply_markup: InlineKeyboardMarkup | ReplyKeyboardMarkup | ReplyKeyboardRemove | ForceReply | None


def _event() -> EventContext:
    event = current_event.get()
    if event is None:
        raise TelegramError('EVENT_CLOSED', 'No active bridge event')
    event._check_active()
    return event


async def _discard(event: EventContext, opening: asyncio.Task[str]) -> None:
    try:
        stream = await opening
        await event.call('host', 'conversation_close', {'stream': stream})
    except TelegramError as error:
        if error.code not in ('EVENT_CLOSED', 'IPC_CLOSED'):
            _LOG.warning('Could not release a cancelled conversation', exc_info=True)


class Conversation:
    """A single chat's inbox, opened on entry and released on exit or ``cancel()``."""

    def __init__(self, client: Client, chat_id: Peer | None, *, filters: FilterLike | None = None,
                 timeout: float | None = None, outgoing: bool = False, edited: bool = False):
        if type(outgoing) is not bool or type(edited) is not bool:
            raise TypeError('outgoing and edited must be bool')
        self._client = client
        self._chat_id = chat_id
        self._filter = normalize(filters)
        self._timeout = timeout
        self._outgoing = outgoing
        self._edited = edited
        self._event: EventContext | None = None
        self._stream: str | None = None
        self._reader: asyncio.Task[object] | None = None
        self._sent: Message | None = None
        self._received: Message | None = None

    async def __aenter__(self) -> Conversation:
        from ._sdk import _peer

        if self._event is not None:
            raise RuntimeError('A conversation cannot be entered twice')
        event = _event()
        params: dict[str, object] = {'peer': _peer(self._chat_id)} if self._chat_id is not None else {}
        if self._outgoing:
            params['outgoing'] = True
        if self._edited:
            params['edited'] = True
        self._event = event

        async def open_stream() -> str:
            stream = await event.call('host', 'conversation_open', params)
            if not isinstance(stream, str) or not stream:
                raise TelegramError('INVALID_RESULT', 'Conversation registration returned no token')
            return stream

        opening = asyncio.create_task(open_stream())
        try:
            self._stream = await asyncio.shield(opening)
        except asyncio.CancelledError:
            # The token may already exist; release it on arrival without delaying cancellation.
            asyncio.create_task(_discard(event, opening))
            raise
        return self

    def _binding(self) -> tuple[EventContext, str]:
        if self._event is None or self._stream is None:
            raise TelegramError('CONVERSATION_CLOSED', 'Conversation is not open')
        self._event._check_active()
        return self._event, self._stream

    async def _close(self) -> None:
        if self._stream is None or self._event is None:
            return
        event, stream = self._event, self._stream
        if not event.active:
            self._stream = None
            return
        event._check_active()
        await event.call('host', 'conversation_close', {'stream': stream})
        self._stream = None
        if self._reader is not None and self._reader is not asyncio.current_task():
            self._reader.cancel()

    async def __aexit__(self, exc_type: type[BaseException] | None, *_exc: object) -> None:
        try:
            await self._close()
        except TelegramError:
            if exc_type is None:
                raise
            _LOG.warning('Could not close a conversation', exc_info=True)

    async def cancel(self) -> None:
        """Close this inbox now and interrupt a pending ``get_response()``."""
        await self._close()

    def _peer(self) -> Peer:
        if self._chat_id is not None:
            return self._chat_id
        if self._received is not None:
            return self._received.chat.id
        raise ValueError('A specific chat is required before sending or marking as read')

    async def send_message(self, text: str, **kwargs: Unpack[_SendOptions]) -> Message:
        """Send in the subscribed chat, after its inbox has been registered."""
        self._binding()
        sent = await self._client.send_message(self._peer(), text, **kwargs)
        self._binding()
        self._sent = sent
        return sent

    async def get_response(self, filters: FilterLike | None = None, *, timeout: float | None = None,
                           reply_to_message_id: int | None = None) -> Message:
        """Consume the next matching update; non-matches do not restart the timeout."""
        from ._sdk import Message

        if self._reader is not None:
            raise RuntimeError('Only one response can be awaited per conversation')
        event, stream = self._binding()
        predicate = normalize(filters)
        sent = self._sent
        self._reader = asyncio.current_task()
        try:
            async with asyncio.timeout(self._timeout if timeout is None else timeout):
                while True:
                    value = await event.call('host', 'conversation_next', {'stream': stream})
                    self._binding()
                    if not isinstance(value, dict):
                        raise TelegramError('INVALID_RESULT', 'Expected a conversation message snapshot')
                    message = Message._from_snapshot(value, event)
                    message.edited = value.get('edited', False) is True
                    if sent is not None and message.chat.id == sent.chat.id:
                        # An edited message may predate the prompt; its update is new.
                        if message.id == sent.id or (message.id < sent.id and not message.edited):
                            continue
                    if reply_to_message_id is not None and message.reply_to_message_id != reply_to_message_id:
                        continue
                    if (await matches(self._filter, self._client, message)
                            and await matches(predicate, self._client, message)):
                        self._binding()
                        self._received = message
                        return message
        except asyncio.CancelledError:
            if self._stream is None and event.active:
                raise TelegramError('CONVERSATION_CLOSED', 'Conversation is not open') from None
            raise
        finally:
            self._reader = None

    async def mark_as_read(self, message: Message | int | None = None) -> bool:
        """Mark read through the given message (the last received message by default)."""
        from ._sdk import Chat, Message, User

        self._binding()
        target = self._received if message is None else message
        peer = self._peer()
        if isinstance(target, Message):
            target._check()
            known = self._sent or self._received
            if known is not None:
                chat_id = known.chat.id
            elif isinstance(peer, int):
                chat_id = peer
            elif isinstance(peer, (Chat, User)):
                chat_id = peer.id
            else:
                chat = await self._client.get_chat(peer)
                if not isinstance(chat, Chat):
                    raise TelegramError('INVALID_RESULT', 'Conversation peer did not resolve to a chat')
                chat_id = chat.id
            if chat_id != target.chat.id:
                raise ValueError('Message is not in this conversation')
            maximum = target.id
        else:
            maximum = 0 if target is None else target
        self._binding()
        return await self._client.read_chat_history(peer, max_id=maximum)


class ConversationMixin:
    """Registration-first interaction methods for the shared Telegram client."""

    def conversation(self, chat_id: Peer, *, filters: FilterLike | None = None,
                     timeout: float | None = None, outgoing: bool = False, edited: bool = False) -> Conversation:
        return Conversation(cast('Client', self), chat_id, filters=filters, timeout=timeout,
                            outgoing=outgoing, edited=edited)

    async def listen(self, chat_id: Peer | None = None, filters: FilterLike | None = None,
                     timeout: float | None = None, *, outgoing: bool = False, edited: bool = False,
                     reply_to_message_id: int | None = None) -> Message:
        """Wait for one matching message without sending a prompt."""
        async with Conversation(cast('Client', self), chat_id, filters=filters, timeout=timeout,
                                outgoing=outgoing, edited=edited) as inbox:
            return await inbox.get_response(reply_to_message_id=reply_to_message_id)

    async def ask(self, chat_id: Peer, text: str, filters: FilterLike | None = None,
                  timeout: float | None = None, *, outgoing: bool = False, edited: bool = False,
                  reply_only: bool = False, **kwargs: Unpack[_SendOptions]) -> Message:
        """Register before sending, then wait for a response to the prompt."""
        async with self.conversation(chat_id, filters=filters, timeout=timeout, outgoing=outgoing,
                                     edited=edited) as inbox:
            sent = await inbox.send_message(text, **kwargs)
            return await inbox.get_response(reply_to_message_id=sent.id if reply_only else None)
