import base64
import csv
import hashlib
import json
import subprocess
import sys
import tomllib
from email import message_from_bytes
from pathlib import Path
from zipfile import ZipFile


root, instance = map(Path, sys.argv[1:])
project = tomllib.loads((root / 'pyproject.toml').read_text())['project']
dist = root / 'dist'
runtime = dist / 'runtime.pyz'
wheel_info = f'telebox_stubs-{project["version"]}.dist-info'
with ZipFile(dist / f'telebox_stubs-{project["version"]}-py3-none-any.whl') as wheel:
    stubs = {'telebox-stubs/__init__.pyi', 'telebox-stubs/_raw.pyi'}
    files = {name for name in wheel.namelist() if not name.endswith('/')}
    expected = stubs | {f'{wheel_info}/{file}' for file in ('METADATA', 'WHEEL', 'RECORD')}
    assert expected <= files <= expected | {f'{wheel_info}/top_level.txt'}, files
    metadata = message_from_bytes(wheel.read(f'{wheel_info}/METADATA'))
    assert (metadata['Name'], metadata['Version'], metadata['Requires-Python']) == (
        'telebox-stubs', project['version'], project['requires-python'],
    )
    tag = message_from_bytes(wheel.read(f'{wheel_info}/WHEEL'))
    assert tag['Root-Is-Purelib'] == 'true' and tag['Tag'] == 'py3-none-any'
    rows = list(csv.reader(wheel.read(f'{wheel_info}/RECORD').decode().splitlines()))
    assert len(rows) == len(files) and {row[0] for row in rows} == files
    for name, digest, size in rows:
        if name == f'{wheel_info}/RECORD':
            assert not digest and not size
        else:
            data = wheel.read(name)
            encoded = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b'=').decode()
            assert (digest, size) == (f'sha256={encoded}', str(len(data))), name

with ZipFile(runtime) as app:
    files = set(app.namelist())
    assert {'__main__.py', 'main.py', 'telebox/__init__.py', 'telebox/_schema.py'} <= files
    assert all(name.startswith('telebox/') and name.endswith('.py')
               for name in files - {'__main__.py', 'main.py'})

plugins = instance / 'maidbox_plugins'
plugins.mkdir()
plugins.joinpath('hello.py').write_text('''
from telebox import command, cron, listen

raise RuntimeError('scan must not import the plugin')

@command("hello")
async def greet(msg):
    """Say hello."""

@command("maid")
async def shadow_manager(msg):
    pass

@listen()
async def receive(msg):
    pass

@cron("0 8 * * *")
async def schedule():
    pass
'''.lstrip())
plugins.joinpath('_ignored.py').write_text('not valid Python!')
manifest = json.loads(subprocess.check_output(
    [sys.executable, str(runtime), '--scan', str(plugins)], cwd=instance, timeout=10,
))
assert manifest['files'] == ['hello.py'], manifest
assert manifest['commands'] == [{
    'file': 'hello.py', 'handler': 'greet', 'name': 'hello', 'description': 'Say hello.',
}], manifest
assert manifest['listeners'] == [{'file': 'hello.py', 'handler': 'receive'}], manifest
assert manifest['cronTasks'] == [{'id': 'hello.py:schedule', 'cron': '0 8 * * *'}], manifest
assert manifest['failures'] == [{
    'file': 'hello.py', 'handler': 'shadow_manager', 'reason': 'invalid or reserved command name',
}], manifest
