from __future__ import annotations

from base64 import b64decode, b64encode
from collections.abc import Sequence
from dataclasses import field, make_dataclass
from functools import cached_property
from math import isfinite
from threading import RLock
from typing import Generic, TypeVar

from ._context import EventContext, TelegramError, current_event
from ._schema import RAW_INPUTS, RAW_OUTPUTS, RAW_REDACTED, RAW_REQUESTS, RAW_REFS, RAW_VALUES, snake
from ._sdk import Chat, Message, User, _chat_id, _entity, _Entity, _int, _long
from .enums import ChatType

_Result = TypeVar('_Result', covariant=True)
_Kind = TypeVar('_Kind', bound=str, covariant=True)


class Request(Generic[_Result]):
    """Base type of supported Raw API requests."""

    __slots__ = ()


class _Value:
    __slots__ = ('_ref', '_event')

    def _wire_ref(self):
        if self._event is not current_event.get() or not self._event.active:
            raise TelegramError('INVALID_REF', 'Reference is outside its event')
        return {'ref': self._ref}


class _RawRef(_Value, Generic[_Kind]):
    __slots__ = ('_kind',)

    def __init__(self, kind: _Kind, ref: str, event: EventContext):
        self._kind, self._ref, self._event = kind, ref, event


def _opaque_ref(kind: _Kind, value: object, event: EventContext | None) -> _RawRef[_Kind]:
    if (event is None or kind not in RAW_REFS or not isinstance(value, dict)
            or not isinstance(value.get('ref'), str) or not value['ref']):
        raise TelegramError('INVALID_RESULT', 'Invalid opaque Raw reference')
    return _RawRef(kind, value['ref'], event)


class _Namespace:
    def __init__(self, rules, base, name, prefix='', root=None):
        self._rules, self._base, self._name, self._prefix = rules, base, name, prefix
        self._root = root if root is not None else self
        if root is None:
            self._classes, self._tags = {}, {}
            self._lock = RLock()

    @cached_property
    def _members(self):
        namespaces, members = {}, {}
        for tag, rule in self._rules.items():
            namespace, sep, name = rule['name'].removeprefix(self._prefix).partition('.')
            if sep:
                namespaces.setdefault(namespace, {})[tag] = rule
            else:
                members[namespace] = tag
        return members | {name: _Namespace(rules, self._base, self._name, self._prefix + name + '.', self._root)
                          for name, rules in namespaces.items()}

    def __dir__(self):
        with self._root._lock:
            return sorted(self._members)

    def __getattr__(self, name):
        if name.startswith('_'):
            raise AttributeError(name)
        with self._root._lock:
            member = self._members.get(name)
        if member is None:
            raise AttributeError(name)
        return self._class(member) if isinstance(member, str) else member

    def _class(self, tag):
        rule = self._rules[tag]
        root = self._root
        with root._lock:
            cls = root._classes.get(tag)
            if cls is None:
                name = rule['name'].rsplit('.', 1)[-1]
                cls = make_dataclass(name, [
                    (snake(key), object, field(default=None) if optional else field())
                    for key, _, _, optional in rule['fields']
                ], bases=(self._base,), frozen=True, slots=True, kw_only=True,
                    namespace={'__module__': __name__, '__qualname__': self._name + '.' + rule['name']})
                root._classes[tag] = cls
                root._tags[cls] = tag
            return cls


functions = _Namespace(RAW_REQUESTS, Request, 'functions')
types = _Namespace(RAW_VALUES, _Value, 'types')
_REFERENCE_TYPES = {name for names in RAW_REFS.values() for name in names}
_REDACTABLE = {'Updates', *RAW_REDACTED.values()}


class _Base:
    @cached_property
    def Updates(self):
        family = type(None)
        for tag, rule in RAW_OUTPUTS.items():
            if rule['result'] == 'Updates':
                family |= types._class(tag)
        return family


base = _Base()


def _encode(value, kind, vector=False, depth=0):
    if depth > 64:
        raise ValueError('Raw nesting is too deep')
    if vector:
        if not isinstance(value, Sequence) or isinstance(value, (str, bytes, bytearray)):
            raise TypeError('expected a vector')
        return [_encode(item, kind, depth=depth + 1) for item in value]
    if kind == 'int':
        return _int(value, -(1 << 31), (1 << 31) - 1)
    if kind in ('long', 'int128', 'int256'):
        return _long(value, 64 if kind == 'long' else int(kind[3:]))
    if kind == 'double':
        if type(value) not in (float, int) or not isfinite(value):
            raise TypeError('expected a finite number')
        return float(value)
    if kind == 'Bool' or kind == 'true':
        if type(value) is not bool or kind == 'true' and not value:
            raise TypeError('expected a boolean' if kind == 'Bool' else 'expected True')
        return value
    if kind == 'string':
        if not isinstance(value, str):
            raise TypeError('expected text')
        return value
    if kind == 'bytes':
        if not isinstance(value, bytes):
            raise TypeError('expected bytes')
        return b64encode(value).decode('ascii')
    if kind in ('InputPeer', 'InputUser', 'InputChannel'):
        if isinstance(value, _Entity):
            if kind == 'InputUser' and not isinstance(value, User) or kind == 'InputChannel' and (
                not isinstance(value, Chat) or value.type not in (ChatType.CHANNEL, ChatType.SUPERGROUP)
            ):
                raise TypeError(f'expected {kind}')
            return value._wire()
        if isinstance(value, int):
            return _chat_id(value)
        if isinstance(value, str) and value:
            return value
    if isinstance(value, _RawRef):
        if value._kind != kind:
            raise TypeError(f'expected {kind}')
        return value._wire_ref()
    tag = types._tags.get(type(value))
    if kind in RAW_REFS and hasattr(value, '_ref') and RAW_VALUES.get(tag, {}).get('name') in RAW_REFS[kind]:
        return value._wire_ref()
    schema = RAW_INPUTS.get(tag)
    if schema is None or schema['result'] != kind:
        raise TypeError(f'expected {kind}')
    return _encode_object(value, tag, schema, depth)


def _encode_object(value, tag, schema, depth=0):
    result = {'_': tag}
    for key, kind, vector, optional in schema['fields']:
        item = getattr(value, snake(key))
        if item is not None or not optional:
            result[key] = _encode(item, kind, vector, depth + 1)
    for group in schema.get('groups', ()):
        if any(key in result for key in group) and not all(key in result for key in group):
            raise ValueError('grouped Raw fields must be supplied together')
    return result


def encode_request(request):
    tag = functions._tags.get(type(request))
    if tag is None:
        raise TypeError('expected an allowlisted raw.functions request')
    return _encode_object(request, tag, RAW_REQUESTS[tag])


def _decode(value, kind, vector, event, depth=0):
    if depth > 64:
        raise TelegramError('INVALID_RESULT', 'Raw result nesting is too deep')
    if vector:
        if not isinstance(value, list):
            raise TelegramError('INVALID_RESULT', 'Expected a Raw result vector')
        return [_decode(item, kind, False, event, depth + 1) for item in value]
    if value is None:
        if kind in ('Message', 'User', 'Chat') or kind in _REDACTABLE:
            return None
        raise TelegramError('INVALID_RESULT', f'Unexpected null Raw {kind}')
    try:
        if kind in ('long', 'int128', 'int256'):
            n = int(value)
            if not isinstance(value, str) or _long(n, 64 if kind == 'long' else int(kind[3:])) != value:
                raise ValueError('noncanonical integer')
            return n
        if kind == 'bytes':
            decoded = b64decode(value, validate=True)
            if b64encode(decoded).decode('ascii') != value:
                raise ValueError('noncanonical bytes')
            return decoded
        if kind in ('int', 'double', 'Bool', 'true', 'string'):
            return _encode(value, kind)
        if not isinstance(value, dict):
            raise TypeError('expected a Raw result object')
        if kind == 'Message':
            return Message._from_snapshot(value, event)
        if kind in ('User', 'Chat'):
            return _entity(value, event, as_chat=kind == 'Chat')
        tag = value['_']
        schema = RAW_OUTPUTS[tag]
        if schema['result'] != kind:
            raise ValueError('unexpected Raw result family')
        result = types._class(tag)(**{
            snake(key): _decode(value[key], item_type, item_vector, event, depth + 1)
            for key, item_type, item_vector, _ in schema['fields'] if key in value
        })
        if event is not None and schema['name'] in _REFERENCE_TYPES and isinstance(value.get('ref'), str) and value['ref']:
            object.__setattr__(result, '_ref', value['ref'])
            object.__setattr__(result, '_event', event)
        return result
    except (KeyError, TypeError, ValueError, OverflowError):
        raise TelegramError('INVALID_RESULT', f'Invalid Raw {kind} result') from None


def decode_result(request, value, event):
    schema = RAW_REQUESTS[functions._tags[type(request)]]
    return _decode(value, schema['result'], schema['vector'], event)
