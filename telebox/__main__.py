import argparse
import asyncio
import json
import logging
from pathlib import Path

from ._scan import scan


def main():
    parser = argparse.ArgumentParser(description="MaidBox Python bridge runtime")
    parser.add_argument("--scan", action="store_true", help="print the static plugin manifest")
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    try:
        directory = args.directory.resolve()
        if args.scan:
            print(json.dumps(scan(directory), separators=(",", ":")))
            return 0
        from ._runtime import serve_fd

        return asyncio.run(serve_fd(directory))
    except KeyboardInterrupt:
        return 0
    except OSError as error:
        logging.getLogger(__name__).error("Could not start bridge: %s", error)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
