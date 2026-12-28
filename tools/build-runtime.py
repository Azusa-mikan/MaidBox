import sys
from pathlib import Path
from zipfile import ZipFile, ZipInfo


def build(output: Path, version: str) -> None:
    sources = [Path('main.py'), *sorted(Path('telebox').rglob('*.py'))]
    if Path('telebox/__init__.py') not in sources:
        raise SystemExit('Missing telebox/__init__.py')
    with ZipFile(output, 'w') as archive:
        archive.writestr(ZipInfo('__main__.py'), 'from main import main\n\nraise SystemExit(main())\n')
        for source in sources:
            archive.writestr(ZipInfo(source.as_posix()), source.read_bytes())

    sys.path.insert(0, str(output))
    from telebox._runtime import RUNTIME_VERSION

    if RUNTIME_VERSION != version:
        raise SystemExit(f'Runtime version {RUNTIME_VERSION!r} differs from project version {version!r}')


if __name__ == '__main__':
    build(Path(sys.argv[1]), sys.argv[2])
