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
wheel_info = f'maidbox-{project["version"]}.dist-info'
wheel_path = dist / f'maidbox-{project["version"]}-py3-none-any.whl'
with ZipFile(wheel_path) as wheel:
    files = {name for name in wheel.namelist() if not name.endswith('/')}
    expected = {f'telebox/{path.name}' for path in (root / 'telebox').glob('*.py')}
    expected.update({'telebox/__init__.pyi', 'telebox/_raw.pyi', 'telebox/py.typed'})
    expected.update(f'{wheel_info}/{file}' for file in ('METADATA', 'WHEEL', 'RECORD'))
    assert expected <= files <= expected | {f'{wheel_info}/top_level.txt'}, files
    metadata = message_from_bytes(wheel.read(f'{wheel_info}/METADATA'))
    assert (metadata['Name'], metadata['Version'], metadata['Requires-Python']) == (
        'maidbox', project['version'], project['requires-python'],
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

venv = instance / 'maidbox/.venv'
python = venv / 'bin/python'
subprocess.run(['uv', 'venv', '--python', sys.executable, str(venv)], check=True)
subprocess.run(['uv', 'pip', 'install', '--python', str(python), '--no-index', str(wheel_path)], check=True)
subprocess.run([str(python), '-I', '-c', '''
from telebox import Message, command, raw
assert raw.functions.messages.GetOnlines(peer=123).peer == 123
'''], check=True, cwd=instance)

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
    [str(python), '-I', '-m', 'telebox', '--scan', str(plugins)], cwd=instance, timeout=10,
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
