import importlib
import importlib.metadata
import logging
import re
import shutil
import subprocess
import sys

LOG = logging.getLogger(__name__)
_BARE_NAME = re.compile(r'[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?')


def _installed(spec: str) -> bool:
    if not _BARE_NAME.fullmatch(spec):
        return False
    try:
        importlib.metadata.version(spec)
        return True
    except importlib.metadata.PackageNotFoundError:
        return False


def pip_install(*packages: str) -> None:
    """Install third-party packages into the current Python environment if missing."""
    pending = []
    for raw in packages:
        if not isinstance(raw, str) or not (spec := raw.strip()):
            raise ValueError('package specifier must be a non-empty string')
        if not _installed(spec):
            pending.append(spec)
    if not pending:
        return

    LOG.info('Installing packages: %s', ', '.join(pending))
    try:
        result = subprocess.run(
            [sys.executable, '-m', 'pip', 'install', '--disable-pip-version-check', *pending],
            capture_output=True, text=True, timeout=240,
        )
    except FileNotFoundError as error:
        raise RuntimeError('failed to execute Python interpreter') from error
    if result.returncode != 0 and 'No module named pip' in result.stderr:
        if uv := shutil.which('uv'):
            result = subprocess.run(
                [uv, 'pip', 'install', '--python', sys.executable, *pending],
                capture_output=True, text=True, timeout=240,
            )
        else:
            raise RuntimeError('pip is not available in the current Python environment')
    if result.returncode != 0:
        detail = next(
            (line.strip() for line in reversed((result.stderr or result.stdout).splitlines()) if line.strip()),
            'unknown error',
        )
        raise RuntimeError(f'pip install failed ({", ".join(pending)}): {detail}')
    importlib.invalidate_caches()
