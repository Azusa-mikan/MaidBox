from __future__ import annotations

import re
from collections.abc import AsyncIterator
from dataclasses import dataclass, fields
from functools import cached_property
from os import PathLike, fspath
from pathlib import Path
from typing import TYPE_CHECKING, Literal, TypeVar

from ._context import EventContext, TelegramError, current_event
from ._schema import ENTITY_FIELDS, OPERATIONS

if TYPE_CHECKING:
    from ._raw import Request


@dataclass(frozen=True, slots=True)
class MessageEntity:
    type: str
    offset: int
    length: int
    url: str | None = None
    language: str | None = None
    user_id: int | None = None
    document_id: int | None = None
    collapsed: bool | None = None
    date: int | None = None
    relative: bool | None = None
    short_time: bool | None = None
    long_time: bool | None = None
    short_date: bool | None = None
    long_date: bool | None = None
    day_of_week: bool | None = None
    old_text: str | None = None

    def _wire(self) -> dict:
        if self.type not in ENTITY_FIELDS:
            raise ValueError('unsupported message entity type')
        rule = ENTITY_FIELDS[self.type]
        result = {'type': self.type}
        for field in fields(self):
            if field.name == 'type':
                continue
            value = getattr(self, field.name)
            if value is None:
                if field.name in rule and not rule[field.name][1]:
                    raise ValueError(f'missing {field.name} for {self.type} entity')
                continue
            if field.name not in rule:
                raise ValueError(f'unexpected {field.name} for {self.type} entity')
            kind, _ = rule[field.name]
            if kind == 'long':
                value = _long(value)
            elif kind == 'int':
                value = _int(value, -(1 << 31), (1 << 31) - 1)
            elif kind == 'true' and type(value) is not bool or kind == 'string' and not isinstance(value, str):
                raise TypeError(f'invalid {field.name} for {self.type} entity')
            if kind != 'true' or value:
                result[field.name] = value
        return result


@dataclass(frozen=True, slots=True)
class ChatSummary:
    id: int
    type: Literal['user', 'chat', 'channel']


@dataclass(frozen=True, slots=True)
class ReplyHeader:
    chat_id: int | None = None
    message_id: int | None = None
    top_message_id: int | None = None
    story_id: int | None = None


@dataclass(frozen=True, slots=True)
class ForwardHeader:
    chat_id: int | None = None
    sender_id: int | None = None
    sender_name: str | None = None
    date: int | None = None
    message_id: int | None = None
    post_author: str | None = None
    saved_from_chat_id: int | None = None
    saved_from_message_id: int | None = None
    saved_from_sender_id: int | None = None
    saved_from_name: str | None = None
    saved_date: int | None = None


@dataclass(frozen=True, slots=True)
class Media:
    type: str
    id: int | None = None
    file_name: str | None = None
    size: int | None = None
    mime_type: str | None = None


def _record(cls, value, integers=()):
    if value is None:
        return None
    return cls(**{key: int(item) if key in integers and item is not None else item
                  for key, item in value.items()})


def _int(value: object, minimum: int, maximum: int | None = None) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        raise TypeError('expected an integer')
    if value < minimum or maximum is not None and value > maximum:
        raise ValueError('integer out of range')
    return value


def _long(value: object, bits: int = 64) -> str:
    return str(_int(value, -(1 << (bits - 1)), (1 << (bits - 1)) - 1))


def _chat_id(value: object) -> str:
    if isinstance(value, int) and not isinstance(value, bool) and value < 0:
        text = str(value)
        # Teleproto prefixes channel IDs as decimal strings; the marked ID may exceed int64.
        if text.startswith('-100') and len(text) > 4 and text[4] != '0':
            _int(int(text[4:]), 1, (1 << 63) - 1)
            return text
    return _long(value)


def _event() -> EventContext:
    event = current_event.get()
    if event is None or not event.active:
        raise TelegramError('EVENT_CLOSED', 'No active TeleBox event')
    return event


class _Proxy:
    __slots__ = ('_event', '_ref')

    def _check(self) -> EventContext:
        if self._event is not current_event.get() or not self._event.active:
            raise TelegramError('INVALID_REF', 'Reference is outside its event')
        return self._event

    def _wire(self) -> dict:
        self._check()
        return {'ref': self._ref}


class _Entity(_Proxy):
    __slots__ = ('id', 'display_name', 'username')
    id: int
    display_name: str | None
    username: str | None


class User(_Entity):
    __slots__ = ('first_name', 'last_name')
    type: Literal['user'] = 'user'
    first_name: str | None
    last_name: str | None


class Chat(_Entity):
    __slots__ = ('title',)
    type: Literal['chat'] = 'chat'
    title: str | None


class Channel(_Entity):
    __slots__ = ('title',)
    type: Literal['channel'] = 'channel'
    title: str | None


Entity = User | Chat | Channel
ChatId = int | Entity
ParseMode = Literal['html']


def _entity(value: dict | None, event: EventContext) -> Entity | None:
    if value is None:
        return None
    obj = {'user': User, 'chat': Chat, 'channel': Channel}[value['type']]()
    obj._event, obj._ref = event, value['ref']
    obj.id, obj.display_name, obj.username = int(value['id']), value.get('display_name'), value.get('username')
    if isinstance(obj, User):
        obj.first_name, obj.last_name = value.get('first_name'), value.get('last_name')
    else:
        obj.title = value.get('title')
    return obj


def _peer(value: ChatId) -> str | dict:
    return value._wire() if isinstance(value, _Entity) else _chat_id(value)


def _entity_text(text: str, entity: MessageEntity) -> str:
    if not isinstance(entity, MessageEntity):
        raise TypeError('expected MessageEntity')
    offset, length = _int(entity.offset, 0), _int(entity.length, 1)
    data = text.encode('utf-16-le')
    if (offset + length) * 2 > len(data):
        raise ValueError('entity is outside the text')
    try:
        return data[offset * 2:(offset + length) * 2].decode('utf-16-le')
    except UnicodeDecodeError as exc:
        raise ValueError('entity cuts a UTF-16 surrogate pair') from exc


def _format(text: str, parse_mode: ParseMode | None, entities: list[MessageEntity] | None) -> dict:
    if not isinstance(text, str):
        raise TypeError('expected text')
    if parse_mode not in (None, 'html') or parse_mode is not None and entities is not None:
        raise ValueError('use parse_mode="html" or entities, not both')
    if entities is not None:
        if not isinstance(entities, list):
            raise TypeError('expected a list of MessageEntity')
        encoded = []
        for entity in entities:
            _entity_text(text, entity)
            encoded.append(entity._wire())
        return {'entities': encoded}
    return {'parse_mode': parse_mode} if parse_mode else {}


async def _call(event: EventContext, target: str, method: str, params: dict):
    if method not in OPERATIONS['client' if target == 'client' else 'message']:
        raise AssertionError(f'unknown SDK operation: {method}')
    value = await event.call(target, method, params)
    if not event.active:
        raise TelegramError('EVENT_CLOSED', 'The TeleBox event has ended')
    return value


class Message(_Proxy):
    """An event-scoped Telegram message with a local snapshot of its public fields."""

    id: int
    chat_id: int
    sender_id: int | None
    chat: ChatSummary
    from_user: User | None
    sender_chat: Chat | Channel | None
    text: str
    entities: list[MessageEntity]
    date: int
    edit_date: int | None
    is_private: bool
    is_group: bool
    is_channel: bool
    out: bool
    reply_to_message_id: int | None
    reply_to: ReplyHeader | None
    fwd_from: ForwardHeader | None
    media: Media | None
    photo: Media | None
    document: Media | None
    grouped_id: int | None
    via_bot_id: int | None
    command: str | None
    raw_args: str
    trigger: Message | None
    client: Client

    @cached_property
    def args(self) -> list[str]:
        """Command arguments split on whitespace, excluding the command name."""
        return self.raw_args.split()

    @classmethod
    def _from_snapshot(cls, snapshot: dict, event: EventContext, *, command: str | None = None,
                       raw_args: str = '', trigger: Message | None = None) -> Message:
        msg = cls()
        msg._event, msg._ref = event, snapshot['ref']
        msg.id, msg.chat_id = snapshot['id'], int(snapshot['chat_id'])
        msg.chat = ChatSummary(msg.chat_id, snapshot['peer']['type'])
        for name in ('sender_id', 'grouped_id', 'via_bot_id'):
            value = snapshot.get(name)
            setattr(msg, name, int(value) if value is not None else None)
        sender = _entity(snapshot.get('sender'), event)
        msg.from_user = sender if isinstance(sender, User) else None
        msg.sender_chat = sender if isinstance(sender, (Chat, Channel)) else None
        msg.text = snapshot.get('text', '')
        msg.entities = [_record(MessageEntity, item, ('user_id', 'document_id')) for item in snapshot.get('entities', [])]
        msg.date, msg.edit_date = snapshot.get('date', 0), snapshot.get('edit_date')
        for name in ('is_private', 'is_group', 'is_channel', 'out'):
            setattr(msg, name, snapshot.get(name, False))
        msg.reply_to = _record(ReplyHeader, snapshot.get('reply_to'), ('chat_id',))
        msg.reply_to_message_id = msg.reply_to.message_id if msg.reply_to else None
        msg.fwd_from = _record(ForwardHeader, snapshot.get('fwd_from'),
                               ('chat_id', 'sender_id', 'saved_from_chat_id', 'saved_from_sender_id'))
        msg.media = _record(Media, snapshot.get('media'), ('id', 'size'))
        msg.photo = msg.media if msg.media and msg.media.type == 'photo' else None
        msg.document = msg.media if msg.media and msg.media.type == 'document' else None
        msg.command, msg.raw_args, msg.trigger, msg.client = command, raw_args, trigger, client
        return msg

    def entity_text(self, entity: MessageEntity) -> str:
        """Extract an entity's text using Telegram's UTF-16 coordinates."""
        return _entity_text(self.text, entity)

    async def edit(self, text: str, *, parse_mode: ParseMode | None = None,
                   entities: list[MessageEntity] | None = None) -> None:
        """Edit this message without changing the local snapshot."""
        await _call(self._check(), self._ref, 'edit', {'text': text, **_format(text, parse_mode, entities)})

    async def reply(self, text: str, *, parse_mode: ParseMode | None = None,
                    entities: list[MessageEntity] | None = None) -> Message:
        """Reply to this message and return the newly sent message."""
        event = self._check()
        return Message._from_snapshot(await _call(event, self._ref, 'reply', {
            'text': text, **_format(text, parse_mode, entities),
        }), event)

    async def delete(self) -> None:
        """Delete this message."""
        await _call(self._check(), self._ref, 'delete', {})

    async def _query(self, event: EventContext, method: str, decode):
        async def fetch():
            value = await _call(event, self._ref, method, {})
            return decode(value, event) if value is not None else None

        result = await event.singleflight((self._ref, method), fetch)
        self._check()
        return result

    async def get_reply_message(self) -> Message | None:
        """Get the replied-to message, or None when absent or deleted."""
        event = self._check()
        if self.reply_to_message_id is None:
            return None
        return await self._query(event, 'get_reply_message', Message._from_snapshot)

    async def get_sender(self) -> Entity | None:
        """Get the sender, which may be a user, a chat, or a channel."""
        event = self._check()
        return self.from_user or self.sender_chat or await self._query(event, 'get_sender', _entity)

    async def get_chat(self) -> Entity | None:
        """Get the conversation entity, not necessarily the sender."""
        return await self._query(self._check(), 'get_chat', _entity)

    async def react(self, emoji: str) -> None:
        """Add the given emoji reaction to this message."""
        if not isinstance(emoji, str) or not emoji:
            raise ValueError('expected a nonempty emoji string')
        await _call(self._check(), self._ref, 'react', {'emoji': emoji})

    async def download(self) -> str | None:
        """Download media to an absolute path valid until the event ends."""
        return await _call(self._check(), self._ref, 'download', {})


_Result = TypeVar('_Result', covariant=True)


class Client:
    """The TeleBox Telegram client, available from within plugin events."""

    async def get_users(self, user_id: int) -> User:
        """Fetch one user by ID, sharing the result within this event."""
        event = _event()
        user = _long(_int(user_id, 1))

        async def fetch():
            return _entity(await _call(event, 'client', 'get_users', {'user_id': user}), event)

        result = await event.singleflight(('client', 'get_users', user), fetch)
        _event()
        return result

    async def get_messages(self, chat_id: ChatId, message_id: int) -> Message | None:
        """Fetch one message in the given chat; return None if it is missing."""
        event = _event()
        value = await _call(event, 'client', 'get_messages', {
            'chat_id': _peer(chat_id), 'message_id': _int(message_id, 1, (1 << 31) - 1),
        })
        return Message._from_snapshot(value, event) if value is not None else None

    async def send_message(self, chat_id: ChatId, text: str, *, parse_mode: ParseMode | None = None,
                           entities: list[MessageEntity] | None = None) -> Message:
        """Send a message using plain text, HTML or explicit UTF-16 entities."""
        event = _event()
        return Message._from_snapshot(await _call(event, 'client', 'send_message', {
            'chat_id': _peer(chat_id), 'text': text, **_format(text, parse_mode, entities),
        }), event)

    async def _send_media(self, method, chat_id, path, caption, parse_mode, entities) -> Message:
        event = _event()
        path = fspath(path)
        if not isinstance(path, str) or not path or '\x00' in path or re.match(r'^[a-zA-Z][a-zA-Z0-9+.-]*:', path):
            raise ValueError('expected a local file path')
        return Message._from_snapshot(await _call(event, 'client', method, {
            'chat_id': _peer(chat_id), 'path': str(Path(path).absolute()),
            'caption': caption, **_format(caption, parse_mode, entities),
        }), event)

    async def send_photo(self, chat_id: ChatId, photo: str | PathLike[str], caption: str = '', *,
                         parse_mode: ParseMode | None = None, entities: list[MessageEntity] | None = None) -> Message:
        """Send a photo from a local path."""
        return await self._send_media('send_photo', chat_id, photo, caption, parse_mode, entities)

    async def send_file(self, chat_id: ChatId, path: str | PathLike[str], caption: str = '', *,
                        parse_mode: ParseMode | None = None, entities: list[MessageEntity] | None = None) -> Message:
        """Send a document from a local path."""
        return await self._send_media('send_file', chat_id, path, caption, parse_mode, entities)

    async def get_chat_history(self, chat_id: ChatId, limit: int = 100) -> AsyncIterator[Message]:
        """Yield up to limit messages newest first, fetching only consumed pages."""
        remaining = _int(limit, 0)
        if not remaining:
            return
        event, peer, offset = _event(), _peer(chat_id), 0
        while remaining:
            if _event() is not event:
                raise TelegramError('EVENT_CLOSED', 'History iterator is outside its event')
            page = await _call(event, 'client', 'get_chat_history', {
                'chat_id': peer, 'limit': min(remaining, (1 << 53) - 1), 'offset_id': offset,
            })
            if not page:
                return
            for snapshot in page:
                if _event() is not event:
                    raise TelegramError('EVENT_CLOSED', 'History iterator is outside its event')
                if offset and snapshot['id'] >= offset:
                    raise TelegramError('INVALID_RESULT', 'History page did not advance')
                offset = snapshot['id']
                yield Message._from_snapshot(snapshot, event)
                remaining -= 1
                if not remaining:
                    return

    async def invoke(self, request: Request[_Result]) -> _Result:
        """Invoke an allowlisted Raw API request."""
        from ._raw import decode_result, encode_request

        event = _event()
        value = await _call(event, 'client', 'invoke', {'request': encode_request(request)})
        return decode_result(request, value, event)


client = Client()
