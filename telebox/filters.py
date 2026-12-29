"""Composable, local predicates for listeners and conversations."""

from __future__ import annotations

import asyncio
import inspect
import re
from collections.abc import Awaitable, Callable, Iterable
from typing import TYPE_CHECKING, TypeAlias, cast

if TYPE_CHECKING:
    from ._sdk import Client, Message

__all__ = [
    'Filter', 'all', 'animation', 'audio', 'bot', 'caption', 'channel', 'channel_chat_created',
    'chat', 'command', 'contact', 'create', 'delete_chat_photo', 'dice', 'document', 'edited',
    'forwarded', 'from_scheduled', 'game', 'game_high_score', 'group', 'group_chat_created',
    'incoming', 'inline_keyboard', 'left_chat_member', 'linked_channel', 'location', 'me', 'media',
    'media_group', 'media_spoiler', 'mentioned', 'migrate_from_chat_id', 'migrate_to_chat_id',
    'new_chat_members', 'new_chat_photo', 'new_chat_title', 'outgoing', 'photo', 'pinned_message',
    'poll', 'private', 'regex', 'reply', 'reply_keyboard', 'scheduled', 'service', 'sticker',
    'supergroup_chat_created', 'text', 'user', 'venue', 'via_bot', 'video', 'video_chat_ended',
    'video_chat_members_invited', 'video_chat_started', 'video_note', 'voice', 'web_page',
]

_Result: TypeAlias = bool | Awaitable[bool]


async def _invoke[R](func: Callable[..., R | Awaitable[R]], *args: object) -> R:
    if inspect.iscoroutinefunction(func) or inspect.iscoroutinefunction(getattr(func, '__call__', None)):
        result = func(*args)
    else:
        result = await asyncio.to_thread(func, *args)
    return await result if inspect.isawaitable(result) else result


class Filter:
    """An awaitable predicate that composes with ``&``, ``|`` and ``~``."""

    def __call__(self, client: Client, message: Message) -> _Result:
        raise NotImplementedError

    async def _matches(self, client: Client, message: Message) -> bool:
        return bool(await _invoke(self, client, message))

    def __and__(self, other: Filter) -> Filter:
        if not isinstance(other, Filter):
            return NotImplemented
        return _Expression(self, other, 'and')

    def __or__(self, other: Filter) -> Filter:
        if not isinstance(other, Filter):
            return NotImplemented
        return _Expression(self, other, 'or')

    def __invert__(self) -> Filter:
        return _Expression(self, None, 'not')


class _AsyncFilter(Filter):
    async def __call__(self, client: Client, message: Message) -> bool:
        raise NotImplementedError

    async def _matches(self, client: Client, message: Message) -> bool:
        return await self(client, message)


class _Expression(_AsyncFilter):
    def __init__(self, left: Filter, right: Filter | None, operation: str):
        self.left, self.right, self.operation = left, right, operation

    async def __call__(self, client: Client, message: Message) -> bool:
        first = await self.left._matches(client, message)
        if self.right is None:
            return not first
        if self.operation == 'and':
            return first and await self.right._matches(client, message)
        return first or await self.right._matches(client, message)


class _Local(_AsyncFilter):
    def __init__(self, predicate: Callable[[Message], object]):
        self._predicate = predicate

    async def __call__(self, client: Client, message: Message) -> bool:
        return bool(self._predicate(message))


class _Adapter(_AsyncFilter):
    def __init__(self, func: Callable[..., _Result], takes_client: bool):
        self._func = func
        self._takes_client = takes_client

    async def __call__(self, client: Client, message: Message) -> bool:
        args = (client, message) if self._takes_client else (message,)
        return bool(await _invoke(self._func, *args))


FilterLike: TypeAlias = Filter | Callable[['Message'], _Result] | Callable[['Client', 'Message'], _Result]


def normalize(predicate: FilterLike | None) -> Filter | None:
    if predicate is None or isinstance(predicate, Filter):
        return predicate
    if not callable(predicate):
        raise TypeError('filters must be a Filter or a callable')
    try:
        signature = inspect.signature(predicate)
    except (TypeError, ValueError):
        return _Adapter(predicate, True)
    for argc in (2, 1):
        try:
            signature.bind(*(None,) * argc)
        except TypeError:
            continue
        return _Adapter(predicate, argc == 2)
    raise TypeError('a filter callable must accept (message) or (client, message)')


async def matches(predicate: FilterLike | None, client: Client, message: Message) -> bool:
    candidate = normalize(predicate)
    return candidate is None or await candidate._matches(client, message)


def create(func: Callable[[Filter, Client, Message], _Result], name: str | None = None, **kwargs: object) -> Filter:
    """Wrap ``func(filter, client, message)`` and expose parameters on the filter."""
    if not callable(func):
        raise TypeError('filter function must be callable')
    if any(key.startswith('_') for key in kwargs):
        raise TypeError('filter parameters cannot begin with an underscore')

    async def evaluate(self: Filter, client: Client, message: Message) -> bool:
        return bool(await _invoke(func, self, client, message))

    cls = type(name or getattr(func, '__name__', 'CustomFilter'), (_AsyncFilter,), {'__call__': evaluate})
    result: Filter = cls()
    vars(result).update(kwargs)
    return result


def _field(name: str) -> Filter:
    return _Local(lambda message: getattr(message, name, None))


def _present(name: str) -> Filter:
    return _Local(lambda message: getattr(message, name, None) is not None)


def _chat_type(*kinds: str) -> Filter:
    return _Local(lambda message: getattr(getattr(message, 'chat', None), 'type', None) in kinds)


def _is_edited(message: Message) -> bool:
    flag = getattr(message, 'edited', None)
    return bool(message.edit_date) if flag is None else bool(flag)


all = _Local(lambda _: True)
outgoing = _field('outgoing')
incoming = ~outgoing
edited = _Local(_is_edited)
me = _Local(lambda message: message.outgoing or getattr(message.from_user, 'is_self', False))
bot = _Local(lambda message: getattr(message.from_user, 'is_bot', False))
private = _chat_type('private', 'bot')
group = _chat_type('group', 'supergroup')
channel = _chat_type('channel')
text = _field('text')
caption = _field('caption')
reply = _field('reply_to_message_id')
forwarded = _field('forward_date')
linked_channel = _Local(lambda message: message.forward_from_chat is not None and message.from_user is None)
media = _field('media')
media_group = _field('media_group_id')
media_spoiler = _field('has_media_spoiler')
audio = _field('audio')
document = _field('document')
photo = _field('photo')
sticker = _field('sticker')
animation = _field('animation')
game = _field('game')
video = _field('video')
voice = _field('voice')
video_note = _field('video_note')
contact = _field('contact')
location = _field('location')
venue = _field('venue')
poll = _field('poll')
dice = _field('dice')
service = _field('service')
new_chat_members = _field('new_chat_members') | _field('new_chat_member_ids')
left_chat_member = _field('left_chat_member') | _field('left_chat_member_id')
new_chat_title = _field('new_chat_title')
new_chat_photo = _field('new_chat_photo')
delete_chat_photo = _field('delete_chat_photo')
group_chat_created = _field('group_chat_created')
supergroup_chat_created = _field('supergroup_chat_created')
channel_chat_created = _field('channel_chat_created')
migrate_to_chat_id = _field('migrate_to_chat_id')
migrate_from_chat_id = _field('migrate_from_chat_id')
pinned_message = _present('pinned_message') | _Local(lambda message: message.service == 'pinned_message')
game_high_score = _present('game_high_score')
video_chat_started = _present('video_chat_started')
video_chat_ended = _present('video_chat_ended')
video_chat_members_invited = _present('video_chat_members_invited')
web_page = _present('web_page')
scheduled = _field('scheduled')
from_scheduled = _field('from_scheduled')
mentioned = _field('mentioned')
via_bot = _field('via_bot')
inline_keyboard = _Local(lambda message: _has_markup(message, 'InlineKeyboardMarkup'))
reply_keyboard = _Local(lambda message: _has_markup(message, 'ReplyKeyboardMarkup'))


def _has_markup(message: Message, name: str) -> bool:
    from . import types

    return isinstance(message.reply_markup, getattr(types, name))


def regex(pattern: str | re.Pattern[str], flags: int = 0) -> Filter:
    """Search message text or caption, exposing all matches on ``message.matches``."""
    compiled = re.compile(pattern, flags)
    if not isinstance(compiled.pattern, str):
        raise TypeError('a text regex pattern is required')

    def test(message: Message) -> bool:
        value = message.text or message.caption
        message.matches = (list(compiled.finditer(value)) or None) if value else None
        return message.matches is not None

    return _Local(test)


_ARGUMENT = re.compile(r'''"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\S+)''')


def command(commands: str | Iterable[str], prefixes: str | Iterable[str] | None = '/',
            case_sensitive: bool = False) -> Filter:
    """Match a command token and store its parsed tokens in ``message.command_parts``."""
    names = (commands,) if isinstance(commands, str) else tuple(commands)
    starts = (prefixes,) if isinstance(prefixes, str) else tuple(prefixes or ())
    starts = tuple(sorted(set(starts), key=len, reverse=True)) or ('',)
    choices = set(names) if case_sensitive else {name.casefold() for name in names}

    class CommandFilter(_AsyncFilter):
        async def __call__(self, client: Client, message: Message) -> bool:
            return test(client, message)

    def test(client: Client, message: Message) -> bool:
        body = message.text or message.caption or ''
        if message.command is None:
            message.command_parts = None
            message.raw_args = ''
        for prefix in starts:
            if not body.startswith(prefix):
                continue
            parts = body[len(prefix):].split(maxsplit=1)
            if not parts or body[len(prefix)].isspace():
                continue
            name, separator, addressed = parts[0].partition('@')
            if not case_sensitive:
                name = name.casefold()
            if name not in choices:
                continue
            if separator:
                username = getattr(client.me, 'username', None)
                if not username or addressed.casefold() != username.casefold():
                    continue
            tail = parts[1] if len(parts) == 2 else ''
            message.command_parts = [name] + [
                re.sub(r'''\\(["'])''', r'\1', next(value for value in arg.groups() if value is not None))
                for arg in _ARGUMENT.finditer(tail)
            ]
            if message.command is None:
                message.raw_args = tail
            return True
        return False

    return CommandFilter()


_Peer: TypeAlias = int | str
_Peers: TypeAlias = _Peer | Iterable[_Peer] | None


def _peer_key(value: _Peer) -> _Peer:
    if isinstance(value, str):
        key = value.lstrip('@').casefold()
        if key in ('self', 'me'):
            return 'me'
        if re.fullmatch(r'-?[0-9]+', key):
            return int(key)
        return key
    if type(value) is int:
        return value
    raise TypeError('expected a peer ID or username')


class _PeerFilter(_AsyncFilter, set[_Peer]):
    def __init__(self, peers: _Peers):
        values = () if peers is None else (peers,) if isinstance(peers, (int, str)) else peers
        set.__init__(self, (_peer_key(value) for value in values))

    def add(self, element: _Peer) -> None:
        super().add(_peer_key(element))

    def discard(self, element: _Peer) -> None:
        super().discard(_peer_key(element))

    def remove(self, element: _Peer) -> None:
        super().remove(_peer_key(element))

    def update(self, *others: Iterable[_Peer]) -> None:
        super().update(_peer_key(value) for other in others for value in other)

    def _peer_matches(self, peer: object, *, is_self: bool) -> bool:
        if peer is None:
            return False
        username = getattr(peer, 'username', None)
        return (getattr(peer, 'id', None) in self or bool(username and username.casefold() in self)
                or (is_self and 'me' in self))


class user(_PeerFilter):
    """Match sender IDs, usernames or ``me``/``self``."""

    def __init__(self, users: _Peers = None):
        super().__init__(users)

    async def __call__(self, client: Client, message: Message) -> bool:
        return self._peer_matches(message.from_user, is_self=bool(getattr(message.from_user, 'is_self', False)))


class chat(_PeerFilter):
    """Match chat IDs, usernames or Saved Messages (``me``/``self``)."""

    def __init__(self, chats: _Peers = None):
        super().__init__(chats)

    async def __call__(self, client: Client, message: Message) -> bool:
        own_id = getattr(client.me, 'id', None) if 'me' in self else None
        return self._peer_matches(message.chat, is_self=own_id is not None and message.chat.id == own_id)


_BOOL = {name: globals()[name] for name in __all__ if isinstance(globals()[name], Filter)}
_ONLY = {'groups_only': group, 'private_only': private, 'channels_only': channel}


def conditions(**kwargs: object) -> Filter:
    """Compile listener keyword conditions; all supplied restrictions must match."""
    result: Filter = all
    for name, value in kwargs.items():
        if value is None and (name in _BOOL or name.removeprefix('is_') in _BOOL or name in _ONLY or name == 'ignore_edited'):
            continue
        if name in ('chat', 'chats', 'chat_id', 'chat_ids', 'user', 'users', 'from_user', 'from_users', 'user_id', 'user_ids'):
            factory = chat if name.startswith('chat') else user
            condition = factory(cast(_Peers, value))
        elif name in ('regex', 'pattern'):
            if not isinstance(value, (str, re.Pattern)):
                raise TypeError(f'{name} must be a regex pattern')
            condition = regex(value)
        elif name == 'ignore_edited' or name in _ONLY:
            if type(value) is not bool:
                raise TypeError(f'{name} must be bool')
            if not value:
                continue
            condition = ~edited if name == 'ignore_edited' else _ONLY[name]
        elif (candidate := _BOOL.get(name.removeprefix('is_'))) is not None:
            if type(value) is not bool:
                raise TypeError(f'{name} must be bool')
            condition = candidate if value else ~candidate
        else:
            raise TypeError(f'unknown filter condition: {name}')
        result = condition if result is all else result & condition
    return result
