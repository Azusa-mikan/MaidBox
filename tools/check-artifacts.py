import base64
import csv
import hashlib
import json
import os
import subprocess
import sys
import tomllib
from email import message_from_bytes
from pathlib import Path
from shutil import copyfile
from zipfile import ZipFile


root, instance = (Path(path).resolve() for path in sys.argv[1:])
project = tomllib.loads((root / 'pyproject.toml').read_text())['project']
version = project['version']
dist = root / 'dist'
wheel_info = f'maidbox-{version}.dist-info'
wheel_path = dist / f'maidbox-{version}-py3-none-any.whl'
assert dist.is_dir() and not dist.is_symlink(), dist
wheels = [path.name for path in dist.iterdir() if path.name.lower().endswith('.whl')]
assert wheels == [wheel_path.name], f'Expected only {wheel_path.name} in dist/, found {wheels}'
assert wheel_path.is_file() and not wheel_path.is_symlink(), wheel_path
assert json.loads((root / 'package.json').read_text())['version'] == version

source = {}
for path in (root / 'telebox').rglob('*'):
    name = path.relative_to(root)
    if any(part.startswith('.') or part == '__pycache__' for part in name.parts):
        continue
    if path.is_file() and (path.suffix in {'.py', '.pyi'} or path.name == 'py.typed'):
        assert not path.is_symlink(), path
        source[name.as_posix()] = path
required = {'telebox/__init__.pyi', 'telebox/_raw.pyi', 'telebox/py.typed'}
assert required <= source.keys(), required - source.keys()
with ZipFile(wheel_path) as wheel:
    names = [name for name in wheel.namelist() if not name.endswith('/')]
    files = set(names)
    assert len(names) == len(files), 'wheel contains duplicate entries'
    expected = set(source) | {f'{wheel_info}/{file}' for file in ('METADATA', 'WHEEL', 'RECORD')}
    assert expected <= files <= expected | {f'{wheel_info}/top_level.txt'}, (expected - files, files - expected)
    for name, path in source.items():
        assert wheel.read(name) == path.read_bytes(), f'{name} is stale in {wheel_path.name}'
    metadata = message_from_bytes(wheel.read(f'{wheel_info}/METADATA'))
    assert (metadata['Name'], metadata['Version'], metadata['Requires-Python']) == (
        'maidbox', version, project['requires-python'],
    )
    requirements = metadata.get_all('Requires-Dist', [])
    assert sorted(requirements) == sorted(project['dependencies']), requirements
    tag = message_from_bytes(wheel.read(f'{wheel_info}/WHEEL'))
    assert tag['Root-Is-Purelib'] == 'true' and tag.get_all('Tag') == ['py3-none-any']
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
assert not venv.exists() and not venv.is_symlink(), venv
python = venv / 'bin/python'
subprocess.run(['uv', 'venv', '--no-config', '--no-python-downloads', '--python', sys.executable, str(venv)],
               check=True, cwd=instance)


def uv_pip(action, *args):
    env = os.environ.copy()
    env.pop('UV_COMPILE_BYTECODE', None)
    subprocess.run(['uv', 'pip', action, '--no-config', '--python', str(python), *args],
                   check=True, cwd=instance, env=env)


def installed(code, *args):
    subprocess.run([str(python), '-IB', '-c', code, *args], check=True, cwd=instance, timeout=10)


def verify_install():
    uv_pip('check', '--offline')
    installed('''
import sys
import telebox
from importlib.metadata import version
from telebox import Message, listener, plugins, raw
from telebox.enums import ChatType, ParseMode
from telebox.types import Message as TypedMessage, ChatPermissions, InputMediaPhoto

assert version('maidbox') == sys.argv[1]
assert Message is TypedMessage
assert callable(listener) and callable(plugins.get)
assert not hasattr(telebox, 'command') and not hasattr(telebox, 'listen')
assert raw.functions.messages.GetOnlines(peer=123).peer == 123
''', version)


def install_wheel():
    uv_pip('install', '--no-index', '--offline', '--strict', str(wheel_path))
    verify_install()


# Resolve dependencies in isolation first; the package cycle may not use any index.
uv_pip('install', '--only-binary', ':all:', *project['dependencies'])
install_wheel()
uv_pip('uninstall', '--offline', 'maidbox')
installed('''
from importlib.metadata import distributions
from importlib.util import find_spec
from pathlib import Path
from sysconfig import get_path

assert find_spec('telebox') is None
assert not any(dist.metadata['Name'] == 'maidbox' for dist in distributions())
site = Path(get_path('purelib'))
assert not (site / 'telebox').exists()
assert not list(site.glob('maidbox-*.dist-info'))
''')
install_wheel()

plugins = instance / 'maidbox_plugins'
package = plugins / 'hello'
package.mkdir(parents=True)
copyfile(Path(__file__).with_name('check-business.py'), package / '__init__.py')
package.joinpath('events.py').write_text('''
from telebox import cron

@cron("0 8 * * *")
async def schedule():
    pass
'''.lstrip(), encoding='utf-8')
plugins.joinpath('observe.py').write_text('''
from pathlib import Path
from telebox import listener

@listener(priority=10, outgoing=True, edited=True)
async def receive(msg):
    Path(__file__).with_name('listener-ran').touch()
'''.lstrip(), encoding='utf-8')
package.joinpath('unused.py').write_text("raise RuntimeError('unimported package modules must not run')\n",
                                      encoding='utf-8')
plugins.joinpath('reserved.py').write_text('''
from telebox import listener

@listener("maid")
async def shadow_manager(msg):
    pass
'''.lstrip(), encoding='utf-8')
plugins.joinpath('_ignored.py').write_text('not valid Python!', encoding='utf-8')
manifest = json.loads(subprocess.check_output(
    [str(python), '-IB', '-m', 'telebox', '--scan', str(plugins)], cwd=instance, timeout=10,
))
assert not (plugins / 'lifecycle.log').exists(), 'scanning imported the plugin'
assert set(manifest['files']) == {'hello/__init__.py', 'hello/events.py', 'hello/unused.py', 'observe.py', 'reserved.py'}, manifest
assert manifest['commands'] == [{
    'file': 'hello/__init__.py', 'handler': 'greet', 'name': 'hello', 'description': 'Say hello.',
}], manifest
assert manifest['listeners'] == [{
    'file': 'observe.py', 'handler': 'receive', 'priority': 10, 'outgoing': True, 'edited': True,
}], manifest
assert manifest['cronTasks'] == [{'id': 'hello/events.py:schedule', 'cron': '0 8 * * *'}], manifest
assert manifest['failures'] == [{
    'file': 'reserved.py', 'handler': 'shadow_manager', 'reason': 'invalid or reserved command name',
}], manifest
assert any(row['id'] == 'artifact_smoke' and row['file'] == 'hello/__init__.py' and row['version'] == '1.2.3'
           for row in manifest['plugins']), manifest
# The live fixture must be loadable without an unrelated rejected declaration.
plugins.joinpath('reserved.py').unlink()
