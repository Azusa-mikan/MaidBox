import importlib
import importlib.metadata
import logging
import shutil
import subprocess
import sys

from packaging.requirements import InvalidRequirement, Requirement
from packaging.version import InvalidVersion

LOG = logging.getLogger(__name__)


def requirement(raw: object) -> Requirement:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError('package specifier must be a non-empty string')
    try:
        spec = Requirement(raw.strip())
    except InvalidRequirement as error:
        raise ValueError('invalid PyPI requirement') from error
    if spec.url is not None:
        raise ValueError('direct URLs are not PyPI requirements')
    return spec


def _installed(spec: Requirement) -> bool:
    if spec.extras:
        return False  # Let the installer verify the dependencies of requested extras.
    try:
        version = importlib.metadata.version(spec.name)
        return not spec.specifier or spec.specifier.contains(version, prereleases=True)
    except (importlib.metadata.PackageNotFoundError, InvalidVersion):
        return False


def pip_install(*packages: str) -> None:
    """Install third-party packages into the current Python environment if missing."""
    pending = []
    for raw in packages:
        spec = requirement(raw)
        if (spec.marker is None or spec.marker.evaluate()) and not _installed(spec):
            pending.append(raw.strip())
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
