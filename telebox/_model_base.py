from __future__ import annotations

from dataclasses import dataclass, fields
from datetime import datetime, timezone
from os import PathLike
from typing import TYPE_CHECKING, BinaryIO

from ._schema import ENTITY_FIELDS
from .enums import MessageEntityType

if TYPE_CHECKING:
    from ._sdk import User

FileId = str


class Model:
    __slots__ = ()


class Media(Model):
    """Base for media snapshots such as Photo, Document and Video."""

    __slots__ = ()


MediaSource = FileId | PathLike[str] | BinaryIO | Media


def _int(value: object, minimum: int, maximum: int | None = None) -> int:
    if type(value) is not int:
        raise TypeError('expected an integer')
    if value < minimum or maximum is not None and value > maximum:
        raise ValueError('integer out of range')
    return value


def _long(value: object, bits: int = 64) -> str:
    return str(_int(value, -(1 << (bits - 1)), (1 << (bits - 1)) - 1))


def _timestamp(value: datetime) -> int:
    return int((value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)).timestamp())


_ENTITY_ALIASES = {
    'strike': 'strikethrough', 'phone': 'phone_number', 'text_url': 'text_link', 'mention_name': 'text_mention',
    'expandable_blockquote': 'blockquote',
}


@dataclass(frozen=True, slots=True)
class MessageEntity(Model):
    type: MessageEntityType | str
    offset: int
    length: int
    url: str | None = None
    language: str | None = None
    user_id: int | None = None
    document_id: int | None = None
    collapsed: bool | None = None
    date: datetime | int | None = None
    relative: bool | None = None
    short_time: bool | None = None
    long_time: bool | None = None
    short_date: bool | None = None
    long_date: bool | None = None
    day_of_week: bool | None = None
    old_text: str | None = None
    user: User | None = None
    custom_emoji_id: int | None = None

    def __post_init__(self):
        if self.type == 'expandable_blockquote' and self.collapsed is None:
            object.__setattr__(self, 'collapsed', True)
        kind = _ENTITY_ALIASES.get(self.type, self.type)
        if kind in MessageEntityType._value2member_map_:
            object.__setattr__(self, 'type', MessageEntityType(kind))
        if kind == 'pre' and self.language is None:
            object.__setattr__(self, 'language', '')
        if self.custom_emoji_id is not None and self.document_id not in (None, self.custom_emoji_id):
            raise ValueError('document_id and custom_emoji_id disagree')
        document_id = self.document_id if self.document_id is not None else self.custom_emoji_id
        object.__setattr__(self, 'document_id', document_id)
        object.__setattr__(self, 'custom_emoji_id', document_id)
        if self.user is not None:
            if self.user_id not in (None, self.user.id):
                raise ValueError('user and user_id disagree')
            object.__setattr__(self, 'user_id', self.user.id)

    def _wire(self) -> dict:
        if self.user is not None:
            self.user._check()
        kind = str(self.type)
        if kind not in ENTITY_FIELDS:
            raise ValueError(f'unsupported message entity type: {kind}')
        rule = ENTITY_FIELDS[kind]
        result = {'type': kind}
        for field in fields(self):
            if field.name in ('type', 'user', 'custom_emoji_id'):
                continue
            value = getattr(self, field.name)
            if value is None:
                if field.name in rule and not rule[field.name][1]:
                    raise ValueError(f'missing {field.name} for {kind} entity')
                continue
            if field.name not in rule:
                raise ValueError(f'unexpected {field.name} for {kind} entity')
            field_type, _ = rule[field.name]
            if isinstance(value, datetime):
                value = _timestamp(value)
            if field_type == 'long':
                value = _long(value)
            elif field_type == 'int':
                value = _int(value, -(1 << 31), (1 << 31) - 1)
            elif (field_type == 'true' and type(value) is not bool or
                  field_type == 'string' and not isinstance(value, str)):
                raise TypeError(f'invalid {field.name} for {kind} entity')
            if field_type != 'true' or value:
                result[field.name] = value
        return result


@dataclass(slots=True)
class ReplyHeader(Model):
    chat_id: int | None = None
    message_id: int | None = None
    top_message_id: int | None = None
    story_id: int | None = None
    is_topic_message: bool | None = None
    quote_text: str | None = None
    quote_entities: list[MessageEntity] | None = None
    quote_offset: int | None = None


@dataclass(slots=True)
class ForwardHeader(Model):
    chat_id: int | None = None
    sender_id: int | None = None
    sender_name: str | None = None
    date: datetime | None = None
    message_id: int | None = None
    post_author: str | None = None
    saved_from_chat_id: int | None = None
    saved_from_message_id: int | None = None
    saved_from_sender_id: int | None = None
    saved_from_name: str | None = None
    saved_date: datetime | None = None
