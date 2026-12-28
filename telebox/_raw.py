from __future__ import annotations

from base64 import b64decode, b64encode
from collections.abc import Sequence
from dataclasses import field, make_dataclass
from types import SimpleNamespace
from typing import Generic, TypeVar

from ._context import TelegramError, current_event
from ._schema import RAW_INPUTS, RAW_OUTPUTS, RAW_REQUESTS, RAW_REFS, RAW_VALUES, snake
from ._sdk import Message, _chat_id, _entity, _Entity, _int, _long

_Result = TypeVar('_Result', covariant=True)


class Request(Generic[_Result]):
    """Base type of supported Raw API requests."""

    __slots__ = ()


class _Value:
    __slots__ = ('_ref', '_event')

    def _wire_ref(self):
        if self._event is not current_event.get() or not self._event.active:
            raise TelegramError('INVALID_REF', 'Reference is outside its event')
        return {'ref': self._ref}


def _make(root, tag, schema, base):
    *namespace, name = schema['name'].split('.')
    for namespace_name in namespace:
        if not hasattr(root, namespace_name):
            setattr(root, namespace_name, SimpleNamespace())
        root = getattr(root, namespace_name)
    cls = make_dataclass(name, [
        (snake(key), object, field(default=None) if optional else field())
        for key, _, _, optional in schema['fields']
    ], bases=(base,), frozen=True, slots=True, kw_only=True, namespace={'__module__': __name__})
    setattr(root, name, cls)
    return cls


_functions, _types = SimpleNamespace(), SimpleNamespace()
_REQUEST_CLASSES = {tag: _make(_functions, tag, schema, Request) for tag, schema in RAW_REQUESTS.items()}
_VALUE_CLASSES = {tag: _make(_types, tag, schema, _Value) for tag, schema in RAW_VALUES.items()}
_REQUEST_TAGS = {cls: tag for tag, cls in _REQUEST_CLASSES.items()}
_VALUE_TAGS = {cls: tag for tag, cls in _VALUE_CLASSES.items()}
raw = SimpleNamespace(functions=_functions, types=_types)


def _encode(value, kind, vector=False):
    if vector:
        if not isinstance(value, Sequence) or isinstance(value, (str, bytes, bytearray)):
            raise TypeError('expected a vector')
        return [_encode(item, kind) for item in value]
    if kind == 'int':
        return _int(value, -(1 << 31), (1 << 31) - 1)
    if kind in ('long', 'int128', 'int256'):
        return _long(value, 64 if kind == 'long' else int(kind[3:]))
    if kind == 'double':
        from math import isfinite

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
            return value._wire()
        if isinstance(value, int):
            return _chat_id(value)
    if kind in RAW_REFS and isinstance(value, _Value) and hasattr(value, '_ref'):
        return value._wire_ref()
    tag = _VALUE_TAGS.get(type(value))
    schema = RAW_INPUTS.get(tag)
    if schema is None or schema['result'] != kind:
        raise TypeError(f'expected {kind}')
    return _encode_object(value, tag, schema)


def _encode_object(value, tag, schema):
    result = {'_': tag}
    for key, kind, vector, optional in schema['fields']:
        item = getattr(value, snake(key))
        if item is not None or not optional:
            result[key] = _encode(item, kind, vector)
    for group in schema.get('groups', ()):
        if any(key in result for key in group) and not all(key in result for key in group):
            raise ValueError('grouped Raw fields must be supplied together')
    return result


def encode_request(request):
    tag = _REQUEST_TAGS.get(type(request))
    if tag is None:
        raise TypeError('expected an allowlisted raw.functions request')
    return _encode_object(request, tag, RAW_REQUESTS[tag])


def _decode(value, kind, vector, event):
    if vector:
        return [_decode(item, kind, False, event) for item in value]
    if value is None:
        return None
    if kind in ('long', 'int128', 'int256'):
        return int(value)
    if kind == 'bytes':
        return b64decode(value, validate=True)
    if not isinstance(value, dict):
        return value
    if kind == 'Message':
        return Message._from_snapshot(value, event)
    if kind in ('User', 'Chat'):
        return _entity(value, event)
    tag = value['_']
    schema = RAW_OUTPUTS[tag]
    result = _VALUE_CLASSES[tag](**{snake(key): _decode(value[key], item_type, item_vector, event)
                                    for key, item_type, item_vector, _ in schema['fields'] if key in value})
    if 'ref' in value:
        object.__setattr__(result, '_ref', value['ref'])
        object.__setattr__(result, '_event', event)
    return result


def decode_result(request, value, event):
    schema = RAW_REQUESTS[_REQUEST_TAGS[type(request)]]
    return _decode(value, schema['result'], schema['vector'], event)
