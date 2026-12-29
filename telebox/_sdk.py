from __future__ import annotations

from base64 import b64decode, b64encode
from collections.abc import AsyncGenerator, Iterable, Mapping, Sequence
from contextlib import aclosing
from dataclasses import fields, is_dataclass
from datetime import datetime, timezone
from enum import Enum
from functools import cache
from math import isfinite
from os import PathLike, fspath
from typing import TYPE_CHECKING, BinaryIO, Callable, TypeVar

from . import _model_records as records, enums
from ._context import EventContext, TelegramError, current_event
from ._conversation import ConversationMixin
from ._format import Link, RichText, _entity_text, _format
from ._methods import ChatMethods, ClientMethods, MessageMethods, UserMethods, _PRESERVE_MARKUP
from ._model_base import ForwardHeader, Media, MessageEntity, Model, ReplyHeader, _int, _long, _timestamp
from ._model_records import ForceReply, InlineKeyboardMarkup, ReplyKeyboardMarkup, ReplyKeyboardRemove
from .enums import ChatType, MessageMediaType, MessageServiceType, ParseMode
from .errors import RPCError

if TYPE_CHECKING:
    from ._raw import Request, _RawRef
    from typing import Literal


_Int32Max = (1 << 31) - 1
_Result = TypeVar('_Result', covariant=True)
_ReplyMarkup = InlineKeyboardMarkup | ReplyKeyboardMarkup | ReplyKeyboardRemove | ForceReply
_MISSING_MESSAGE = {'MESSAGE_ID_INVALID', 'MESSAGE_NOT_FOUND'}
_MESSAGE_CACHE, _USER_CACHE, _CHAT_CACHE, _PEER_CACHE = object(), object(), object(), object()
_PINS = {'pin_chat_message', 'unpin_chat_message', 'unpin_all_chat_messages',
         'messages.updatePinnedMessage', 'messages.unpinAllMessages'}
_MESSAGE_WRITES = _PINS | {'edit', 'delete', 'react', 'reply', 'delete_messages', 'delete_user_history',
                           'delete_chat_history', 'copy_message', 'copy_media_group', 'forward_messages',
                           'retract_vote', 'vote_poll', 'stop_poll'}
_USER_WRITES = {
    'update_profile', 'set_username', 'set_profile_photo', 'delete_profile_photos', 'set_emoji_status',
    'add_contact', 'delete_contacts', 'import_contacts',
    'account.updateProfile', 'account.updateUsername', 'account.updateStatus', 'account.updateEmojiStatus',
    'account.toggleUsername', 'account.reorderUsernames',
    'photos.updateProfilePhoto', 'photos.uploadProfilePhoto', 'photos.uploadContactProfilePhoto', 'photos.deletePhotos',
    'contacts.addContact', 'contacts.deleteContacts', 'contacts.deleteByPhones', 'contacts.importContacts',
}
_CHAT_WRITES = _PINS | {
    'set_chat_title', 'set_chat_description', 'set_chat_permissions', 'set_chat_photo', 'delete_chat_photo',
    'set_chat_username', 'set_chat_protected_content', 'set_send_as_chat', 'export_chat_invite_link',
    'create_chat_invite_link', 'edit_chat_invite_link', 'revoke_chat_invite_link', 'delete_chat_invite_link',
    'create_group', 'create_supergroup', 'create_channel', 'join_chat', 'leave_chat', 'delete_channel',
    'delete_supergroup', 'add_chat_members', 'ban_chat_member', 'unban_chat_member', 'restrict_chat_member',
    'approve_chat_join_request', 'approve_all_chat_join_requests',
    'channels.editTitle', 'channels.editPhoto', 'channels.updateUsername', 'channels.toggleUsername',
    'channels.reorderUsernames', 'channels.setDiscussionGroup', 'channels.setStickers', 'channels.toggleForum',
    'channels.createChannel', 'channels.joinChannel', 'channels.leaveChannel', 'channels.deleteChannel',
    'channels.inviteToChannel', 'channels.editBanned',
    'messages.editChatTitle', 'messages.editChatAbout', 'messages.editChatPhoto', 'messages.editChatDefaultBannedRights',
    'messages.toggleNoForwards', 'messages.saveDefaultSendAs', 'messages.exportChatInvite',
    'messages.editExportedChatInvite', 'messages.deleteExportedChatInvite', 'messages.importChatInvite',
    'messages.hideChatJoinRequest', 'messages.hideAllChatJoinRequests', 'messages.createChat',
    'messages.migrateChat', 'messages.addChatUser', 'messages.deleteChatUser',
}
_PEER_WRITES = {
    'set_username', 'set_chat_username', 'add_contact', 'delete_contacts', 'import_contacts',
    'delete_channel', 'delete_supergroup',
    'account.updateUsername', 'account.toggleUsername', 'account.reorderUsernames',
    'channels.updateUsername', 'channels.toggleUsername', 'channels.reorderUsernames', 'channels.deleteChannel',
    'contacts.addContact', 'contacts.deleteContacts', 'contacts.deleteByPhones', 'contacts.importContacts',
    'messages.migrateChat',
}
_PINNED_CONTENT_WRITES = {'edit', 'delete', 'delete_messages', 'delete_user_history', 'delete_chat_history',
                          'messages.editMessage', 'messages.deleteMessages', 'messages.deleteHistory',
                          'channels.deleteMessages', 'channels.deleteHistory', 'channels.deleteParticipantHistory'}


def _invalidate_cache(event: EventContext, cache_group: object) -> None:
    if cache_group not in event.cache:
        return
    event.cache[cache_group] += 1
    for key in tuple(event.cache):
        if isinstance(key, tuple) and key and key[0] is cache_group:
            del event.cache[key]


def _invalidate_after_write(event: EventContext, method: str, result: object) -> None:
    if result is False:
        return
    if (method in _MESSAGE_WRITES
            or method.startswith(('edit_message_', 'send_')) and method != 'send_chat_action'
            or '.' in method and method.split('.', 1)[1].startswith(('edit', 'delete', 'send', 'forward'))):
        _invalidate_cache(event, _MESSAGE_CACHE)
    user_changed = method in _USER_WRITES
    if user_changed:
        _invalidate_cache(event, _USER_CACHE)
    if user_changed or method in _CHAT_WRITES or method in _PINNED_CONTENT_WRITES or method.startswith('edit_message_'):
        _invalidate_cache(event, _CHAT_CACHE)
    if method in _PEER_WRITES:
        _invalidate_cache(event, _PEER_CACHE)


async def _read_cached(event: EventContext, cache_group: object, key: tuple, fetch):
    generation = event.cache.setdefault(cache_group, 0)
    return await event.singleflight((cache_group, generation, *key), fetch,
                                    cache_if=lambda: event.cache[cache_group] == generation)


def _chat_id(value: object) -> str:
    if type(value) is int and value < 0:
        text = str(value)
        # A marked channel ID can have more digits than a signed int64.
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
    _event: EventContext | None
    _ref: str | None

    @property
    def client(self) -> Client:
        return client

    def _bind(self, event: EventContext | None, ref: str | None):
        self._event, self._ref = event, ref
        return self

    def _check(self) -> EventContext:
        event = getattr(self, '_event', None)
        if event is None and isinstance(self, _Entity):
            return _event()
        if event is not None and event is current_event.get() and event.active:
            return event
        raise TelegramError('INVALID_REF', 'Reference is outside its event')

    def _target(self) -> str:
        self._check()
        ref = getattr(self, '_ref', None)
        if not ref:
            raise TelegramError('INVALID_REF', 'This object has no message reference')
        return ref

    def _wire(self) -> str | dict[str, str]:
        return {'ref': self._target()}


class _Entity(_Proxy):
    __slots__ = ()
    id: int

    def _wire(self) -> str | dict[str, str]:
        self._check()
        ref = getattr(self, '_ref', None)
        return {'ref': ref} if ref else _chat_id(self.id)


class User(_Entity, UserMethods, records._UserFields):
    """A local user snapshot, with methods bound to the current event."""

    @property
    def mention(self) -> Link:
        name = self.display_name or ' '.join(part for part in (self.first_name, self.last_name) if part) or str(self.id)
        return Link(f'tg://user?id={self.id}', name)


class Chat(_Entity, ChatMethods, records._ChatFields):
    """A private chat, group, supergroup or channel."""

    @property
    def is_private(self) -> bool:
        return self.type in (ChatType.PRIVATE, ChatType.BOT)

    @property
    def is_group(self) -> bool:
        return self.type in (ChatType.GROUP, ChatType.SUPERGROUP)

    @property
    def is_channel(self) -> bool:
        return self.type == ChatType.CHANNEL


Entity = User | Chat
ChatId = int | str | Entity
if TYPE_CHECKING:
    type Peer = ChatId | _RawRef[Literal['InputPeer']]
else:
    Peer = ChatId


def _entity(value: dict | None, event: EventContext | None, *, as_chat: bool = False) -> Entity | None:
    if value is None:
        return None
    tag = value.get('_type')
    native = value.get('type')
    if 'restriction_reasons' in value and 'restrictions' not in value:
        value = value | {'restrictions': value['restriction_reasons']}
    if not as_chat and (tag == 'User' or tag is None and native == 'user'):
        obj = User(**_record_kwargs(User, value, event))
    else:
        typ = value.get('chat_type') or {'user': 'bot' if value.get('is_bot') else 'private',
                                         'chat': 'group', 'channel': 'channel'}.get(native, native)
        if typ == 'channel' and (value.get('megagroup') or value.get('is_group')):
            typ = 'supergroup'
        ident = value.get('chat_id')
        if ident is None:
            ident = int(value['id'])
            if ident > 0 and native in ('channel', 'chat'):
                ident = -int(f'100{ident}') if native == 'channel' else -ident
        obj = Chat(**_record_kwargs(Chat, value | {'id': ident, 'type': typ}, event))
        if typ == 'bot':
            obj.is_bot = True
    return obj._bind(event, value.get('ref') if event is not None else None)


def _peer(value: Peer) -> str | dict[str, str]:
    if isinstance(value, _Entity):
        return value._wire()
    from ._raw import _RawRef
    if isinstance(value, _RawRef):
        if value._kind != 'InputPeer':
            raise TypeError('expected an InputPeer reference')
        return value._wire_ref()
    if isinstance(value, str):
        if not value or '\x00' in value:
            raise ValueError('expected a peer ID, username or "me"')
        return _chat_id(int(value)) if value.lstrip('-').isdecimal() else str(value)
    return _chat_id(value)


_MEDIA_FIELDS = {name.lower(): name for name in records.__all__ if issubclass(getattr(records, name), Media)}
_MEDIA_FIELDS['video_note'] = 'VideoNote'
_RECORDS = {name: getattr(records, name) for name in records.__all__ if is_dataclass(getattr(records, name))} | {
    'MessageEntity': MessageEntity, 'ReplyHeader': ReplyHeader, 'ForwardHeader': ForwardHeader,
}


@cache
def _record_fields(cls):
    return {field.name: field.type for field in fields(cls)}


def _record_kwargs(cls, data, event):
    hints = _record_fields(cls)
    return {name: _decode(value, event, hints[name]) for name, value in data.items() if name in hints}


def _decode(value, event: EventContext | None, hint: str = ''):
    if value is None:
        return None
    if isinstance(value, list):
        item_type = hint[5:hint.rfind(']')] if hint.startswith('list[') else ''
        return [_decode(item, event, item_type) for item in value]
    if isinstance(value, dict):
        tag = value.get('_type')
        if tag == 'Message' or tag is None and 'id' in value and ('chat_id' in value or hint.startswith('Message')):
            return Message._from_snapshot(value, event)
        if tag in ('User', 'Chat') or tag is None and 'id' in value and value.get('type') in ('user', 'chat', 'channel'):
            return _entity(value, event)
        if tag == 'Bytes':
            return b64decode(value['data'], validate=True)
        if tag in ('InputPeer', 'InputFile'):
            from ._raw import _opaque_ref
            return _opaque_ref(tag, value, event)
        if '_raw_kind' in value:
            from ._raw import _decode as decode_raw
            return decode_raw(value['value'], value['_raw_kind'], False, event)
        if tag in ('MediaMemory', 'MediaChunk'):
            return value
        cls = _RECORDS.get(tag or hint.partition(' | ')[0])
        if cls is not None:
            if cls is records.Poll and 'poll_type' in value:
                value = value | {'type': value['poll_type']}
            return cls(**_record_kwargs(cls, value, event))
        return {key: _decode(item, event) for key, item in value.items()}
    if 'datetime' in hint and isinstance(value, (int, str)):
        return datetime.fromtimestamp(int(value), timezone.utc)
    if hint.startswith('enums.'):
        enum = getattr(enums, hint[6:].partition(' | ')[0])
        try:
            return enum(value)
        except ValueError:
            if ' | str' not in hint:
                raise
    if hint.partition(' | ')[0] == 'int' and isinstance(value, str):
        return int(value)
    if hint.partition(' | ')[0] == 'str' and type(value) is int:
        return str(value)
    return value


def _message_entity(value, event):
    entity = MessageEntity(**_record_kwargs(MessageEntity, value, event))
    return entity


class Message(_Proxy, MessageMethods, records._MessageFields):
    """A local message snapshot and event-scoped reference to the original message."""
    _stopped = False
    _args_cache: tuple[str, list[str]] | None = None

    @property
    def args(self) -> list[str]:
        """Command arguments split on whitespace, without changing raw_args."""
        if self._args_cache is None or self._args_cache[0] != self.raw_args:
            self._args_cache = self.raw_args, self.raw_args.split()
        return self._args_cache[1]

    @property
    def is_private(self) -> bool:
        return self.chat is not None and self.chat.is_private

    @property
    def is_group(self) -> bool:
        return self.chat is not None and self.chat.is_group

    @property
    def is_channel(self) -> bool:
        return self.chat is not None and self.chat.is_channel

    @property
    def link(self) -> str | None:
        """Return the message permalink, or None when the chat has no permalink."""
        chat = self.chat
        if chat is None or self.empty or chat.is_private:
            return None
        if chat.username:
            return f'https://t.me/{chat.username}/{self.id}'
        if chat.type in (ChatType.SUPERGROUP, ChatType.CHANNEL):
            marked = str(chat.id)
            if marked.startswith('-100') and len(marked) > 4 and marked[4] != '0':
                return f'https://t.me/c/{marked[4:]}/{self.id}'
        return None

    @classmethod
    def _from_snapshot(cls, snapshot: dict, event: EventContext | None, *, command: str | None = None,
                       raw_args: str = '', trigger: Message | None = None) -> Message:
        payload = snapshot.copy()
        peer = payload.get('peer') or {}
        chat = payload.pop('chat', None)
        if chat is None and 'chat_id' in payload:
            chat = {'id': payload['chat_id'], 'type': peer.get('type') or 'user',
                    'chat_type': payload.get('chat_type'), 'is_group': payload.get('is_group')}
        elif chat is not None and 'chat_id' not in chat and 'chat_id' in payload:
            chat = chat | {'chat_id': payload['chat_id']}
        sender = _entity(payload.pop('sender', None), event)
        for key, typ in (('from_user', User), ('sender_chat', Chat)):
            if payload.get(key) is None and isinstance(sender, typ):
                payload[key] = sender
        if sender is not None and payload.get('sender_id') is None:
            payload['sender_id'] = sender.id
        if payload.get('reply_to'):
            reply = payload['reply_to']
            for name, old in (('reply_to_message_id', 'message_id'), ('reply_to_top_message_id', 'top_message_id')):
                if payload.get(name) is None:
                    payload[name] = reply.get(old)
        if payload.get('fwd_from'):
            forward = payload['fwd_from']
            for name, old in (('forward_date', 'date'), ('forward_sender_name', 'sender_name'),
                              ('forward_from_message_id', 'message_id'), ('forward_signature', 'post_author')):
                if payload.get(name) is None:
                    payload[name] = forward.get(old)
        if 'outgoing' not in payload:
            payload['outgoing'] = payload.get('out')
        if 'scheduled' not in payload and 'is_scheduled' in payload:
            payload['scheduled'] = payload['is_scheduled']
        media = payload.get('media')
        if isinstance(media, dict):
            kind = media.get('type')
            if not kind and media.get('_type'):
                kind = next((field for field, tag in _MEDIA_FIELDS.items() if tag == media['_type']), None)
            if kind in _MEDIA_FIELDS and payload.get(kind) is None:
                payload[kind] = media | {'_type': _MEDIA_FIELDS[kind], 'file_size': media.get('file_size', media.get('size'))}
            payload['media'] = kind
        elif media is None:
            payload['media'] = next((kind.value for kind in MessageMediaType if payload.get(kind.value) is not None), None)
        service = payload.get('service')
        if service not in MessageServiceType._value2member_map_:
            payload['service'] = next((kind.value for kind in MessageServiceType if payload.get(kind.value)), service)
        for body, entities_name in (('text', 'entities'), ('caption', 'caption_entities')):
            data = payload.pop(entities_name, None)
            entities = [_message_entity(entity, event) for entity in data] if data is not None else None
            payload[entities_name] = entities
            if payload.get(body) is not None:
                payload[body] = RichText(payload[body], entities or ())
        msg = cls(**_record_kwargs(cls, payload, event))._bind(event, snapshot.get('ref'))
        msg.chat = _entity(chat, event, as_chat=True)
        if msg.chat is not None:
            msg.chat_id = msg.chat.id
        msg.command, msg.raw_args, msg.trigger = command, raw_args, trigger
        msg.command_parts = [command, *msg.args] if command is not None else None
        return msg

    def entity_text(self, entity: MessageEntity) -> str:
        """Extract an entity using Telegram's UTF-16 coordinates."""
        return _entity_text(self.text if self.text is not None else self.caption or '', entity)

    async def _operate(self, method: str, params: dict):
        event = self._check()
        target = self._target()
        result = await event.call(target, method, _normalize(method, params))
        _invalidate_after_write(event, method, result)
        return _decode(result, event)

    async def edit(self, text: str, parse_mode: ParseMode | str | None = None,
                   entities: Sequence[MessageEntity] | None = None, disable_web_page_preview: bool | None = None,
                   reply_markup: InlineKeyboardMarkup | None = None) -> Message:
        """Strictly edit this message and return the new snapshot, without mutating this one."""
        result = await self._operate('edit', {
            'text': text, 'parse_mode': parse_mode, 'entities': entities,
            'disable_web_page_preview': disable_web_page_preview, 'reply_markup': reply_markup,
        })
        if not isinstance(result, Message):
            raise TelegramError('INVALID_RESULT', 'Edit did not return the edited message')
        return result

    async def reply(self, text: str, quote: bool | None = None, parse_mode: ParseMode | str | None = None,
                    entities: Sequence[MessageEntity] | None = None, disable_web_page_preview: bool | None = None,
                    disable_notification: bool | None = None, reply_to_message_id: int | None = None,
                    schedule_date: datetime | None = None, protect_content: bool | None = None,
                    reply_markup: _ReplyMarkup | None = None) -> Message:
        """Send a new message in this chat, optionally quoting this message."""
        return await self._operate('reply', {
            'text': text, 'parse_mode': parse_mode, 'entities': entities,
            'quote': quote, 'disable_web_page_preview': disable_web_page_preview,
            'disable_notification': disable_notification, 'reply_to_message_id': reply_to_message_id,
            'schedule_date': schedule_date, 'protect_content': protect_content, 'reply_markup': reply_markup,
        })

    async def answer(self, text: str, parse_mode: ParseMode | str | None = None,
                     entities: Sequence[MessageEntity] | None = None, *, quote: bool | None = None,
                     disable_web_page_preview: bool | None = None, disable_notification: bool | None = None,
                     reply_markup: _ReplyMarkup | None = None) -> Message:
        """Edit an outgoing message when possible; otherwise reply."""
        if (self.outgoing or self.from_user is not None and self.from_user.is_self) and (
            reply_markup is None or isinstance(reply_markup, records.InlineKeyboardMarkup)
        ) and quote is None and disable_notification is None:
            try:
                return await self.edit(text, parse_mode, entities, disable_web_page_preview, reply_markup)
            except TelegramError as exc:
                reason = exc.message if isinstance(exc, RPCError) else exc.code
                if reason not in ('MESSAGE_EDIT_TIME_EXPIRED', 'MESSAGE_AUTHOR_REQUIRED'):
                    raise
        return await self.reply(text, quote, parse_mode, entities, disable_web_page_preview,
                                disable_notification, reply_markup=reply_markup)

    async def delete(self, revoke: bool = True) -> bool:
        await self._operate('delete', {'revoke': revoke})
        return True

    async def _query(self, method: str):
        event = self._check()
        target = self._target()

        async def fetch():
            return await self._operate(method, {})

        cache_group = _MESSAGE_CACHE if method == 'get_reply_message' else _CHAT_CACHE
        return await _read_cached(event, cache_group, (target, method), fetch)

    async def get_reply_message(self) -> Message | None:
        self._check()
        if self.reply_to_message is not None or self.reply_to_message_id is None:
            return self.reply_to_message
        return await self._query('get_reply_message')

    async def get_chat(self) -> Chat | None:
        self._check()
        if self.chat is not None and getattr(self.chat, '_ref', None):
            return self.chat
        result = await self._query('get_chat')
        return result or self.chat

    async def get_sender(self) -> Entity | None:
        self._check()
        return self.from_user or self.sender_chat or await self._query('get_sender')

    async def react(self, emoji: str = '', big: bool = False, add_to_recent: bool | None = None) -> bool:
        if not isinstance(emoji, str):
            raise TypeError('expected an emoji string')
        return await self._operate('react', {
            'emoji': emoji, 'big': None if big is False else big, 'add_to_recent': add_to_recent,
        })

    async def download(self, file_name: str | PathLike[str] = 'downloads/', in_memory: bool = False,
                       block: bool = True, progress: Callable | None = None, progress_args: tuple = (), *,
                       temporary: bool = False, timeout: float | None = None) -> str | BinaryIO | None:
        self._check()
        return await self.client.download_media(self, file_name, in_memory, block, progress, progress_args,
                                                temporary=temporary, timeout=timeout)

    async def obtain_message(self) -> str:
        """Get the command's argument text, falling back to the reply's text or caption."""
        self._check()
        if self.raw_args:
            return self.raw_args
        reply = await self.get_reply_message()
        return (reply.text or reply.caption if reply is not None else None) or ''

    async def obtain_user(self) -> int | None:
        """Get the replied-to user's ID, a command mention/ID, or the private peer's ID."""
        reply = await self.get_reply_message()
        if reply is not None and isinstance(sender := await reply.get_sender(), User):
            return sender.id
        for entity in self.entities or self.caption_entities or ():
            if entity.type == 'text_mention' and entity.user_id is not None:
                return entity.user_id
        if self.args:
            first = self.args[0]
            if first.isascii() and first.isdecimal():
                return _int(int(first), 1, (1 << 63) - 1)
            if first.startswith('@'):
                user = await self.client.get_users(first)
                return user.id if user is not None else None
        if self.is_private:
            return self.chat_id
        return None

    async def safe_delete(self, revoke: bool = True) -> bool:
        """Delete this message, returning False if it is already gone."""
        try:
            return await self.delete(revoke)
        except TelegramError as exc:
            reason = exc.message if isinstance(exc, RPCError) else exc.code
            if reason not in _MISSING_MESSAGE:
                raise
            return False

    async def delay_delete(self, delay: float) -> None:
        from ._jobs import delay_delete
        self._check()
        await delay_delete(self.chat_id, self.id, delay)

    def stop_propagation(self) -> None:
        event = self._check()
        self._stopped = event.stopped = True


_PEERS = {'peer', 'peer_id', 'chat_id', 'chat_ids', 'from_chat_id', 'sender_chat_id', 'send_as_chat_id',
          'user_id', 'user_ids', 'users', 'admin_id', 'from_user', 'bot', 'linked_chat_id', 'channel_id'}
_LONGS = {'query_id', 'custom_emoji_id', 'custom_emoji_ids', 'document_id', 'photo_id', 'photo_ids',
          'file_id', 'sticker_set_id', 'client_id', 'media_group_id', 'effect_id'}
_MESSAGE_IDS = {'message_id', 'message_ids', 'reply_to_message_id', 'reply_to_message_ids', 'root_message_id'}
_LOOKUP_CACHE = {'get_me': _USER_CACHE, 'get_users': _USER_CACHE, 'get_chat': _CHAT_CACHE,
                 'get_messages': _MESSAGE_CACHE, 'resolve_peer': _PEER_CACHE}
_RICH_FIELDS = (('text', 'entities', 'parse_mode'), ('caption', 'caption_entities', 'parse_mode'),
                ('explanation', 'explanation_entities', 'explanation_parse_mode'),
                ('message_text', 'entities', 'parse_mode'), ('quote_text', 'quote_entities', 'quote_parse_mode'))


def _encode_peer(value):
    if isinstance(value, Mapping) and value.keys() == {'ref'} and isinstance(value['ref'], str):
        return dict(value)
    if isinstance(value, Iterable) and not isinstance(value, (str, bytes, Mapping, _Entity)):
        return [_peer(item) for item in value]
    return _peer(value)


def _encode_value(method, key, value):
    if isinstance(value, Enum):
        return value.value
    if value is None or isinstance(value, bool):
        if key in _PEERS or key in _MESSAGE_IDS or key in _LONGS or key in ('limit', 'offset_id'):
            raise TypeError(f'expected an ID for {key}')
        return value
    if key in _PEERS:
        return _encode_peer(value)
    if isinstance(value, _Proxy):
        return value._wire()
    if isinstance(value, MessageEntity):
        return value._wire()
    if isinstance(value, Model) and is_dataclass(value):
        return _encode_value(method, key, {'_type': type(value).__name__,
                                           **{field.name: getattr(value, field.name) for field in fields(value)}})
    if isinstance(value, datetime):
        return _timestamp(value)
    if isinstance(value, bytes):
        return {'_type': 'Bytes', 'data': b64encode(value).decode('ascii')}
    if isinstance(value, PathLike):
        return fspath(value)
    if isinstance(value, str):
        if key in _MESSAGE_IDS:
            raise TypeError(f'expected an integer for {key}')
        return str(value)
    if isinstance(value, int):
        if key in _LONGS or method == 'get_chat_event_log' and key == 'offset_id':
            return _long(value)
        if key in _MESSAGE_IDS:
            minimum = 0 if (method, key) == ('unpin_chat_message', 'message_id') else 1
            return _int(value, minimum, _Int32Max)
        if key in ('limit', 'offset_id', 'offset_date'):
            return _int(value, 0, (1 << 53) - 1)
        return _int(value, -(1 << 53) + 1, (1 << 53) - 1)
    if isinstance(value, float):
        if key in _MESSAGE_IDS or key in _LONGS or key in ('limit', 'offset_id'):
            raise TypeError(f'expected an integer for {key}')
        if not isfinite(value):
            raise ValueError(f'{key} must be finite')
        return value
    if isinstance(value, Mapping):
        tag = value.get('_type', '')
        rich = tag.startswith(('InputMedia', 'InlineQueryResult')) or tag == 'InputTextMessageContent'
        return _normalize(method, value, rich=rich)
    if isinstance(value, Iterable):
        return [_encode_value(method, key, item) for item in value]
    from ._raw import _RawRef
    if isinstance(value, _RawRef):
        return value._wire_ref()
    raise TypeError(f'unsupported value for {key}: {type(value).__name__}')


def _normalize(method: str, params: Mapping, *, rich: bool = True) -> dict:
    result = dict(params)
    if rich and method not in ('request_callback_answer', 'answer_callback_query'):
        for body, entities, mode in _RICH_FIELDS:
            if body in params and params[body] is not None:
                result.update(_format(params[body], params.get(mode), params.get(entities),
                                      field_name=body, entities_name=entities))
    if rich and method == 'copy_media_group' and (captions := params.get('captions')) is not None:
        originals = [captions] if isinstance(captions, str) else captions
        formatted = [_format(caption, params.get('parse_mode'), None) for caption in originals]
        texts = [item['text'] for item in formatted]
        entity_lists = [item.get('entities', []) for item in formatted]
        result['captions'] = texts[0] if isinstance(captions, str) else texts
        result['captions_entities'] = entity_lists
    for _, _, mode in _RICH_FIELDS:
        result.pop(mode, None)
    return {key: _encode_value(method, key, value) for key, value in result.items()
            if value is not None and not (key == 'reply_markup' and value is _PRESERVE_MARKUP)}


def _freeze(value):
    if isinstance(value, dict):
        return dict, tuple((key, _freeze(value[key])) for key in sorted(value))
    if isinstance(value, list):
        return list, tuple(map(_freeze, value))
    return type(value), value


class Client(ClientMethods, ConversationMixin):
    """The TeleBox client; Telegram operations require an active event."""
    _me: User | None = None

    @property
    def me(self) -> User | None:
        """The host's current account snapshot, available without a Telegram request."""
        return self._me

    async def _request(self, method: str, params: dict):
        from ._media import MEDIA_METHODS, media_request

        event = _event()

        async def request(name, args, *, progress=None, progress_args=()):
            payload = _normalize(name, args)

            async def fetch():
                options = {'progress': progress, 'progress_args': progress_args} if progress is not None else {}
                result = await event.call('client', name, payload, **options)
                _invalidate_after_write(event, name, result)
                return _decode(result, event)

            if cache_group := _LOOKUP_CACHE.get(name):
                return await _read_cached(event, cache_group, ('client', name, _freeze(payload)), fetch)
            return await fetch()

        if method in MEDIA_METHODS:
            return await media_request(method, params, request, event=event)
        return await request(method, params)

    async def _iterate(self, method: str, params: dict) -> AsyncGenerator[object, None]:
        from ._media import MEDIA_METHODS, media_iteration

        event = _event()

        async def iterate(name, args):
            payload = _normalize(name, args)
            limit = _int(payload.get('limit', 0), 0, (1 << 53) - 1)
            cursor = None
            try:
                while True:
                    request = payload if cursor is None else payload | {'cursor': cursor}
                    page = await event.call('client', name, request)
                    if not isinstance(page, dict) or not isinstance(page.get('items'), list) or 'cursor' not in page:
                        raise TelegramError('INVALID_RESULT', 'Invalid page received from host')
                    if page['cursor'] is not None and not isinstance(page['cursor'], str):
                        raise TelegramError('INVALID_RESULT', 'Invalid page cursor received from host')
                    cursor = page['cursor']
                    for item in page['items']:
                        if _event() is not event:
                            raise TelegramError('EVENT_CLOSED', 'Iterator is outside its event')
                        yield _decode(item, event)
                        if limit:
                            limit -= 1
                            if limit == 0:
                                return
                    if cursor is None:
                        return
            finally:
                if name != 'stream_media' and cursor is not None and event.active and current_event.get() is event:
                    try:
                        await event.call('client', 'release_page', {'cursor': cursor})
                    except TelegramError:
                        pass

        source = media_iteration(method, params, iterate, event=event) if method in MEDIA_METHODS else iterate(method, params)
        async with aclosing(source):
            async for item in source:
                yield item

    async def invoke(self, request: Request[_Result]) -> _Result:
        """Invoke an allowlisted Raw API request."""
        from ._raw import decode_result, encode_request

        event = _event()
        wire = encode_request(request)
        result = await event.call('client', 'invoke', {'request': wire})
        _invalidate_after_write(event, wire['_'], result)
        return decode_result(request, result, event)


client = Client()


def _set_me(snapshot: dict | None) -> None:
    me = _entity(snapshot, None)
    if me is not None and not isinstance(me, User):
        raise ValueError('init.me must contain a User snapshot')
    client._me = me
