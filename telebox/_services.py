from __future__ import annotations

import contextvars
import json
import logging
import os
import re
import sqlite3
import tempfile
from collections.abc import Callable, Iterator, Mapping, MutableMapping
from contextlib import closing, contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, overload

import httpx
import yaml
from pydantic import BaseModel

from ._context import current_event

__all__ = ["Storage", "storage", "config", "data_dir", "logger", "http", "tr"]


@dataclass(slots=True)
class _Scope:
    id: str
    entry: Path
    root: Path
    resources: Path
    active: bool = True
    writable: bool = False
    http: httpx.AsyncClient | None = None
    defaults: dict[Path, bytes] = field(default_factory=dict)

    @property
    def directory(self) -> Path:
        return self.root / "data" / self.id


_scopes: dict[str, _Scope] = {}
_current_scope = contextvars.ContextVar[_Scope | None]("plugin_services", default=None)


@contextmanager
def service_scope(plugin_id: str, directory: Path) -> Iterator[None]:
    """Select services for a plugin's absolute entry file, including its imports."""
    if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", plugin_id)
            or plugin_id.lower() in {"public", "shared"} or not directory.is_absolute()):
        raise ValueError("Invalid plugin service scope")
    entry = directory
    scope = _scopes.get(plugin_id)
    if scope is None:
        package = entry.name == "__init__.py"
        plugins = entry.parent.parent if package else entry.parent
        resources = entry.parent / "resources" if package else plugins / "resources" / entry.stem
        scope = _scopes[plugin_id] = _Scope(plugin_id, entry, plugins.parent / "maidbox", resources)
    elif scope.entry != entry:
        raise RuntimeError(f"Plugin service scope already exists for {plugin_id!r}")
    token = _current_scope.set(scope)
    try:
        yield
    finally:
        _current_scope.reset(token)


def _scope() -> _Scope:
    scope = _current_scope.get()
    if scope is None or not scope.active:
        raise RuntimeError("Plugin services require an active plugin scope")
    return scope


def _in_event() -> bool:
    event = current_event.get()
    return event is not None and event.active


def _require_write(scope: _Scope) -> None:
    if not scope.writable or not _in_event():
        raise RuntimeError("Plugin data can only be written during an active plugin callback")


async def close_services(plugin_id: str) -> None:
    scope = _scopes.pop(plugin_id, None)
    if scope is not None:
        scope.active = False
        if scope.http is not None:
            await scope.http.aclose()


def _write_atomic(path: Path, content: bytes, *, overwrite: bool = True) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    stream = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    temporary = Path(stream.name)
    try:
        with stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        if overwrite:
            temporary.replace(path)
        else:
            try:
                path.hardlink_to(temporary)
            except FileExistsError:
                pass
    finally:
        temporary.unlink(missing_ok=True)


def _activate_services() -> None:
    scope = _scope()
    scope.directory.mkdir(parents=True, exist_ok=True)
    for path, content in scope.defaults.items():
        _write_atomic(path, content, overwrite=False)
    scope.defaults.clear()
    scope.writable = True


class Storage(MutableMapping[str, object]):
    """Persistent string keys and JSON values, private unless .shared is used."""

    def __init__(self, scope: _Scope | None = None, *, shared: bool = False) -> None:
        self._owner = scope
        self._shared = shared

    def _scope(self) -> _Scope:
        scope = _scope()
        if self._owner is not None and self._owner is not scope:
            raise RuntimeError("Storage belongs to another plugin scope")
        return scope

    @property
    def shared(self) -> Storage:
        return Storage(self._scope(), shared=True)

    @contextmanager
    def _connect(self, *, write: bool = False, create: bool = False) -> Iterator[sqlite3.Connection | None]:
        scope = self._scope()
        if write:
            _require_write(scope)
        directory = scope.root / "data" / "public" if self._shared else scope.directory
        path = directory / "storage.sqlite3"
        if create:
            directory.mkdir(parents=True, exist_ok=True)
        elif not path.exists():
            yield None
            return
        mode = "rwc" if create else "rw" if write else "ro"
        with closing(sqlite3.connect(f"{path.as_uri()}?mode={mode}", uri=True)) as connection, connection:
            if create:
                connection.execute("CREATE TABLE IF NOT EXISTS storage (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            yield connection

    @staticmethod
    def _key(key: str) -> str:
        if not isinstance(key, str):
            raise TypeError("Storage keys must be strings")
        return key

    def __getitem__(self, key: str) -> object:
        key = self._key(key)
        with self._connect() as connection:
            row = None if connection is None else connection.execute(
                "SELECT value FROM storage WHERE key = ?", (key,),
            ).fetchone()
        if row is None:
            raise KeyError(key)
        return json.loads(row[0])

    def __setitem__(self, key: str, value: object) -> None:
        key = self._key(key)
        encoded = json.dumps(value, ensure_ascii=False, allow_nan=False)
        with self._connect(write=True, create=True) as connection:
            assert connection is not None
            connection.execute(
                "INSERT INTO storage VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, encoded),
            )

    def __delitem__(self, key: str) -> None:
        key = self._key(key)
        with self._connect(write=True) as connection:
            if (connection is None
                    or not connection.execute("DELETE FROM storage WHERE key = ?", (key,)).rowcount):
                raise KeyError(key)

    def __iter__(self) -> Iterator[str]:
        with self._connect() as connection:
            if connection is None:
                return iter(())
            return iter([row[0] for row in connection.execute("SELECT key FROM storage ORDER BY key")])

    def __len__(self) -> int:
        with self._connect() as connection:
            return 0 if connection is None else connection.execute("SELECT count(*) FROM storage").fetchone()[0]

    def set(self, key: str, value: object) -> None:
        self[key] = value

    def delete(self, key: str) -> bool:
        try:
            del self[key]
        except KeyError:
            return False
        return True


storage = Storage()


def _yaml_name(name: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
        raise ValueError("Expected a YAML file name, not a path")
    return name if name.endswith((".yml", ".yaml")) else f"{name}.yaml"


def _yaml_mapping(text: bytes, path: Path) -> dict[str, object]:
    try:
        value: object = yaml.safe_load(text)
    except yaml.YAMLError as error:
        raise ValueError(f"Invalid YAML in {path}") from error
    if value is None:
        return {}
    if not isinstance(value, dict) or not all(isinstance(key, str) for key in value):
        raise ValueError(f"Expected a YAML mapping with string keys in {path}")
    return value


def _dump_config(value: BaseModel | Mapping[str, object]) -> bytes:
    data: object = value.model_dump(mode="json", by_alias=True, round_trip=True) if isinstance(
        value, BaseModel,
    ) else dict(value)
    if not isinstance(data, dict) or not all(isinstance(key, str) for key in data):
        raise ValueError("Expected config to be a mapping with string keys")
    return yaml.safe_dump(data, allow_unicode=True, sort_keys=False).encode("utf-8")


class Config:
    """Read and write YAML configuration independently of running data."""

    @overload
    def load(self, model: None = None, name: str = "config") -> dict[str, object]: ...

    @overload
    def load[M: BaseModel](self, model: type[M], name: str = "config") -> M: ...

    def load(self, model: type[BaseModel] | None = None, name: str = "config") -> BaseModel | dict[str, object]:
        scope = _scope()
        filename = _yaml_name(name)
        path = scope.directory / "config" / filename
        try:
            content = path.read_bytes()
        except FileNotFoundError:
            resource = scope.resources / filename
            try:
                content = resource.read_bytes()
            except FileNotFoundError:
                content = None
            values = {} if content is None else _yaml_mapping(content, resource)
            result = values if model is None else model.model_validate(values)
            if content is not None or model is not None:
                default = content if content is not None else _dump_config(result)
                if scope.writable and _in_event():
                    _write_atomic(path, default, overwrite=False)
                else:
                    scope.defaults[path] = default
            return result
        values = _yaml_mapping(content, path)
        return values if model is None else model.model_validate(values)

    def save(self, value: BaseModel | Mapping[str, object], name: str = "config") -> None:
        scope = _scope()
        _require_write(scope)
        path = scope.directory / "config" / _yaml_name(name)
        content = _dump_config(value)
        if isinstance(value, BaseModel):
            type(value).model_validate(_yaml_mapping(content, path))
        _write_atomic(path, content)
        scope.defaults.pop(path, None)


config = Config()


def _http() -> httpx.AsyncClient:
    scope = _scope()
    if scope.http is None:
        scope.http = httpx.AsyncClient()
    return scope.http


def __getattr__(name: str) -> httpx.AsyncClient:
    if name == "http":
        return _http()
    raise AttributeError(name)


def _logger() -> logging.Logger:
    return logging.getLogger(f"maidbox.plugin.{_scope().id}")


def _data_dir() -> Path:
    return _scope().directory


class _ScopedProxy[T]:
    _resolve: Callable[[], T]

    def __init__(self, resolve: Callable[[], T]) -> None:
        object.__setattr__(self, "_resolve", resolve)

    def __getattr__(self, name: str) -> object:
        return getattr(self._resolve(), name)

    def __setattr__(self, name: str, value: object) -> None:
        setattr(self._resolve(), name, value)


class _DataDir(_ScopedProxy[Path]):
    def __fspath__(self) -> str:
        return os.fspath(self._resolve())

    def __str__(self) -> str:
        return self.__fspath__()

    def __truediv__(self, part: str | os.PathLike[str]) -> Path:
        return self._resolve() / part

    def __rtruediv__(self, part: str | os.PathLike[str]) -> Path:
        return part / self._resolve()


if TYPE_CHECKING:
    http: httpx.AsyncClient
    logger: logging.Logger
    data_dir: Path
else:
    logger = _ScopedProxy(_logger)
    data_dir = _DataDir(_data_dir)


def resolve_service(annotation: object) -> object:
    if annotation is Storage:
        return Storage(_scope())
    if annotation is httpx.AsyncClient:
        return _http()
    if annotation is Path:
        return _data_dir()
    if annotation is logging.Logger:
        return _logger()
    if annotation is Config:
        _scope()
        return config
    raise LookupError(f"Unsupported service type: {annotation!r}")


_MISSING = object()


def tr(key: str, *, locale: str = "en", default_locale: str = "en", **variables: object) -> str:
    """Look up a message in resources/locales/<locale>.yaml; missing keys return themselves."""
    scope = _scope()
    for language in dict.fromkeys((locale, locale.split("-")[0], default_locale)):
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", language):
            raise ValueError(f"Invalid locale: {language!r}")
        path = scope.resources / "locales" / f"{language}.yaml"
        try:
            messages = _yaml_mapping(path.read_bytes(), path)
        except FileNotFoundError:
            continue
        message = messages.get(key, _MISSING)
        if message is _MISSING and "." in key:
            message = messages
            for part in key.split("."):
                message = message.get(part, _MISSING) if isinstance(message, dict) else _MISSING
        if message is not _MISSING:
            if not isinstance(message, str):
                raise ValueError(f"Expected translation {key!r} to be a string in {path}")
            return message.format_map(variables)
    return key.format_map(variables) if variables else key
