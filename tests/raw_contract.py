"""JSON driver for the offline TypeScript Raw contract; run with the installed wheel."""

import asyncio
import json
import keyword
import re
import sys
from base64 import b64decode
from importlib.metadata import distribution
from pathlib import Path

import telebox
from telebox import raw
from telebox._context import EventContext, current_event
from telebox._runtime import Pending, Runtime


def member(namespace, name):
    for part in name.split('.'):
        namespace = getattr(namespace, part)
    return namespace


def argument(name):
    name = re.sub(r'(?<=[a-z0-9])(?=[A-Z])', '_', name).lower()
    return name + '_' if keyword.iskeyword(name) else name


def sample(value, event):
    if isinstance(value, list):
        return [sample(item, event) for item in value]
    if not isinstance(value, dict):
        return value
    if 'name' in value:
        return construct(raw.types, value, event)
    kind, encoded = value['kind'], value['value']
    if kind == 'bytes':
        return b64decode(encoded, validate=True)
    if kind == 'ref':
        return raw._opaque_ref(encoded, {'ref': encoded}, event)
    if kind == 'peer':
        return encoded
    if kind in ('long', 'int128', 'int256'):
        return int(encoded)
    raise AssertionError(f'Unknown sample kind: {kind}')


def construct(namespace, node, event):
    return member(namespace, node['name'])(**{
        argument(key): sample(value, event) for key, value in node['args'].items()
    })


def check_value(actual, expected):
    if isinstance(expected, list):
        assert type(actual) is list and len(actual) == len(expected), (actual, expected)
        for item, witness in zip(actual, expected, strict=True):
            check_value(item, witness)
        return
    if isinstance(expected, dict):
        if 'type' in expected:
            name = expected['type']
            cls = member(raw.types, name[4:]) if name.startswith('raw.') else member(telebox, name)
            assert type(actual) is cls, (type(actual), cls)
            raw_fields = expected.get('raw')
            for key, value in expected['attrs'].items():
                check_value(getattr(actual, argument(key) if raw_fields is not None else key), value)
            if raw_fields is not None:
                for key in raw_fields['absent']:
                    assert getattr(actual, argument(key)) is None, (name, key)
            if expected.get('ref'):
                assert actual._event is current_event.get() and actual._ref, name
            return
        if 'rich' in expected:
            assert type(actual) is telebox.RichText and str(actual) == expected['rich'], (actual, expected)
            return
        expected = int(expected['int']) if 'int' in expected else b64decode(expected['bytes'], validate=True)
    assert type(actual) is type(expected) and actual == expected, (actual, expected)


async def check_errors(cases):
    loop = asyncio.get_running_loop()
    runtime = Runtime(None)
    for case in cases:
        frame = case['frame']
        future = loop.create_future()
        runtime.pending[frame['id']] = Pending(None, future, ())
        runtime._receive(frame)
        error = future.exception()
        assert isinstance(error, telebox.TelegramError), case
        assert type(error.code) is int, case
        assert {
            'type': type(error).__name__, 'code': error.code, 'message': error.message, 'value': error.value,
        } == case['expected'], (case, type(error), error.code, error.message, error.value)


def main(action, data):
    event = EventContext('raw-contract', None)
    current_event.set(event)
    if action == 'encode':
        for name in data.get('denied', ()):
            try:
                member(raw.functions, name)
            except AttributeError:
                continue
            raise AssertionError(f'Unapproved Python request: {name}')
        encoded = []
        for case in data['cases']:
            try:
                encoded.append(raw.encode_request(construct(raw.functions, case['node'], event)))
            except (TypeError, ValueError, AttributeError) as exc:
                raise AssertionError(case.get('label', case['node']['name'])) from exc
        return encoded
    if action == 'decode':
        for case in data:
            request = construct(raw.functions, case['node'], event)
            check_value(raw.decode_result(request, case['value'], event), case['expected'])
        return None
    if action == 'decode-outputs':
        for case in data:
            try:
                check_value(raw._decode(case['value'], case['kind'], case['vector'], event), case['expected'])
            except (AssertionError, AttributeError, telebox.TelegramError) as exc:
                raise AssertionError(case['label']) from exc
        return None
    if action == 'errors':
        return asyncio.run(check_errors(data))
    raise AssertionError(f'Unknown action: {action}')


if __name__ == '__main__':
    wheel = distribution('maidbox')
    package = next(path for path in wheel.files or () if str(path) == 'telebox/__init__.py')
    assert Path(wheel.locate_file(package)).resolve() == Path(telebox.__file__).resolve(), 'Expected the installed wheel'
    json.dump(main(sys.argv[1], json.load(sys.stdin)), sys.stdout, ensure_ascii=True)
