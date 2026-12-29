from __future__ import annotations

import asyncio
import builtins
import importlib
import inspect
import json
import logging
import os
import sys
from collections import defaultdict
from collections.abc import Awaitable, Callable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import wraps
from graphlib import CycleError, TopologicalSorter
from importlib.machinery import ModuleSpec
from importlib.util import spec_from_file_location
from pathlib import Path
from tempfile import NamedTemporaryFile
from types import ModuleType
from typing import Protocol

from packaging.specifiers import SpecifierSet

from ._context import current_event
from ._pip import pip_install
from ._plugin_handlers import (MARKER, TELEGRAM_EVENT_PREFIX, TELEGRAM_UPDATES, Declaration, Handler,
                               cron, declare, listener, on_load, on_unload)
from ._scan import (WIRE_KEYS, PluginSpec, catalog, command_description, declarations, entry_location,
                    failure, metadata, plugin_id, read_plugin, scan, source_failure, validate_manifest)
from ._services import close_services, service_scope

__all__ = ("listener", "cron", "on_load", "on_unload", "plugins", "PluginHandle", "PluginUnavailableError")
LOG = logging.getLogger(__name__)
_NAMESPACE = "maidbox_plugins"
_OWNER: ContextVar[_Generation | None] = ContextVar("maidbox_plugin_generation", default=None)


class PluginUnavailableError(LookupError):
    """A plugin is disabled, unavailable, or the referenced generation has ended."""


class LifecycleRunner(Protocol):
    def __call__(self, plugin_id: str, path: Path, handlers: tuple[Handler, ...], *,
                 activating: bool) -> Awaitable[None]: ...


Drain = Callable[[str], Awaitable[None]]


@dataclass(slots=True)
class _Generation:
    spec: PluginSpec
    path: Path
    phase: str = "importing"
    modules: dict[str, tuple[str, ModuleType, dict, list]] = field(default_factory=dict)
    handlers: list[tuple[dict, Handler]] = field(default_factory=list)
    errors: list[dict] = field(default_factory=list)
    api: dict[str, object] | None = None
    running: dict[asyncio.Task, int] = field(default_factory=dict)
    builtins: dict[str, object] | None = None

    @property
    def name(self):
        return f"{_NAMESPACE}.{self.spec.id}"

    @contextmanager
    def scope(self, *, importing: bool = False, lifecycle: bool = False) -> Iterator[None]:
        if not (self.phase == "active" or (importing and self.phase == "importing")
                or (lifecycle and self.phase in {"activating", "stopping"})):
            raise PluginUnavailableError(f"plugin {self.spec.id!r} is not active")
        token = _OWNER.set(self)
        try:
            with service_scope(self.spec.id, self.path):
                yield
        finally:
            _OWNER.reset(token)

    def check_api(self, *, synchronous: bool = True) -> None:
        owner = _OWNER.get()
        declared = owner is not None and self.spec.id in owner.spec.dependencies
        if owner is None or owner.phase not in {"stopping", "retired"}:
            if self.phase == "active":
                return
            if synchronous and declared and self.phase == "prepared" and owner.phase in {"importing", "prepared"}:
                return
        if declared and owner.phase == "stopping" and self.phase in {"active", "stopping"}:
            return
        raise PluginUnavailableError(f"plugin {self.spec.id!r}: API handle no longer available")

    @contextmanager
    def work(self) -> Iterator[None]:
        try:
            task = asyncio.current_task()
        except RuntimeError:
            task = None
        if task is not None:
            self.running[task] = self.running.get(task, 0) + 1
        token = _OWNER.set(self)
        try:
            with service_scope(self.spec.id, self.path):
                yield
        finally:
            _OWNER.reset(token)
            if task is not None:
                if self.running[task] == 1:
                    del self.running[task]
                else:
                    self.running[task] -= 1


def _scoped_export(generation: _Generation, value):
    if inspect.iscoroutinefunction(value):
        @wraps(value)
        async def invoke(*args, **kwargs):
            generation.check_api(synchronous=False)
            with generation.work():
                return await value(*args, **kwargs)
        return invoke
    if inspect.isfunction(value):
        @wraps(value)
        def invoke(*args, **kwargs):
            generation.check_api()
            with generation.work():
                return value(*args, **kwargs)
        return invoke
    if isinstance(value, _ScopedModule):
        return _DependencyView(generation, value)
    return value


class _DependencyView:
    def __init__(self, generation: _Generation, module: ModuleType):
        self._generation = generation
        self._module = module

    def __getattr__(self, name: str) -> object:
        self._generation.check_api()
        value = ModuleType.__getattribute__(self._module, name)
        return _scoped_export(self._generation, value)


class _ScopedModule(ModuleType):
    def __getattribute__(self, name: str):
        value = super().__getattribute__(name)
        if name.startswith("_"):
            return value
        generation = super().__getattribute__("_maidbox_generation")
        owner = _OWNER.get()
        if owner is generation or owner is None or generation.spec.id not in owner.spec.dependencies:
            return value
        generation.check_api()
        return _scoped_export(generation, value)


class PluginHandle:
    """Access the public API of one generation; get a new handle after a reload."""

    __slots__ = ("_generation",)

    def __init__(self, generation: _Generation):
        self._generation = generation

    @property
    def id(self) -> str:
        return self._generation.spec.id

    def __getattr__(self, name: str) -> object:
        generation = self._generation
        generation.check_api()
        if name.startswith("_"):
            raise AttributeError(name)
        api = generation.api if generation.api is not None else vars(sys.modules[generation.name])
        try:
            value = api[name]
        except KeyError:
            raise AttributeError(name) from None
        return _scoped_export(generation, value)


class _Plugins:
    registry: Registry | None = None

    def get(self, id: str) -> PluginHandle | None:
        """Return a generation-bound API handle, or None if this optional plugin is unavailable."""
        if not plugin_id(id):
            raise ValueError("invalid plugin ID")
        record = self.registry.records.get(id) if self.registry is not None else None
        if record is not None and record.generation is not None:
            try:
                record.generation.check_api()
            except PluginUnavailableError:
                return None
            return PluginHandle(record.generation)
        return None

    def on(self, event: str):
        """Subscribe an async module-level callback to a custom or supported Telegram event."""
        self._check_event(event)
        if event.startswith(TELEGRAM_EVENT_PREFIX) and event.removeprefix(TELEGRAM_EVENT_PREFIX) not in TELEGRAM_UPDATES:
            raise ValueError(f"unsupported Telegram update subscription: {event!r}")
        return declare(Declaration("event", event))

    async def emit(self, event: str, /, *args, **kwargs) -> None:
        """Await active subscribers in the current event; do not create a new host event."""
        self._check_event(event)
        if event.startswith(TELEGRAM_EVENT_PREFIX):
            raise ValueError("Telegram update events cannot be emitted by plugins")
        context = current_event.get()
        if context is None or not context.active:
            raise RuntimeError("plugin events require an active MaidBox event")
        if self.registry is None:
            return
        for handler in self.registry.events.get(event, ()):
            await handler.invoke_event(*args, **kwargs)

    @staticmethod
    def _check_event(event: str) -> None:
        if not isinstance(event, str) or not event.strip():
            raise ValueError("expected a non-empty plugin event name")


plugins = _Plugins()


@dataclass(slots=True)
class _Record:
    spec: PluginSpec
    authorized: dict[str, dict[str, set[frozenset]]]
    generation: _Generation | None = None
    status: str = "prepared"
    reason: str | None = None

    def info(self):
        return {**self.spec.info(), "enabled": self.status in {"prepared", "active"},
                "status": self.status, "reason": self.reason}


def _authorized(manifest):
    authorized = {}
    for key in WIRE_KEYS:
        for row in manifest[key]:
            file, _ = entry_location(key, row)
            authorized.setdefault(file, {}).setdefault(key, set()).add(frozenset(row.items()))
    return authorized


def _load_failure(file, error):
    if isinstance(error, ModuleNotFoundError) and error.name and all(p.isidentifier() for p in error.name.split(".")):
        return failure(file, f"ModuleNotFoundError: No module named {error.name!r}")
    return source_failure(file, error)


def _source_within(root: Path, path: Path) -> bool:
    return not path.is_symlink() and root in path.resolve().parents and path.is_file()


class Registry:
    """Plugin generations, authorization, dependency order and lifecycle for a single worker."""

    def __init__(self, directory: Path, manifest):
        if plugins.registry is not None or _NAMESPACE in sys.modules:
            raise RuntimeError("a plugin registry already owns this worker's namespace")
        self.directory = directory.resolve()
        self.state_file = self.directory.parent / "maidbox" / "disabled-plugins.json"
        self.disabled = self._read_disabled()
        self.active = False
        self.closed = False
        self.lock = asyncio.Lock()
        self.records: dict[str, _Record] = {}
        self.commands: dict[str, Handler] = {}
        self.listeners: list[Handler] = []
        self.crons: dict[str, Handler] = {}
        self.events: dict[str, tuple[Handler, ...]] = {}
        self.loaded_files: list[str] = []
        self.listener_entries: list[dict] = []
        self.cron_entries: list[dict] = []
        self.failures: list[dict] = []
        self._cleanup: set[str] = set()
        self._namespace = ModuleType(_NAMESPACE)
        self._namespace.__spec__ = ModuleSpec(_NAMESPACE, loader=None, is_package=True)
        self._namespace.__path__ = []
        self._install_manifest(manifest)
        sys.modules[_NAMESPACE] = self._namespace
        sys.meta_path.insert(0, self)
        plugins.registry = self
        for id_ in self._order(self.records):
            self._prepare(self.records[id_], active=False)
        self._refresh()

    def _read_disabled(self) -> set[str]:
        try:
            values = json.loads(self.state_file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return set()
        if not isinstance(values, list) or not all(plugin_id(value) for value in values):
            raise ValueError("invalid disabled-plugins.json")
        return set(values)

    def _set_enabled(self, id_: str, enabled: bool) -> None:
        updated = self.disabled - {id_} if enabled else self.disabled | {id_}
        if updated == self.disabled:
            return
        self.state_file.parent.mkdir(exist_ok=True)
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.state_file.parent, delete=False) as out:
            temporary = Path(out.name)
            try:
                json.dump(sorted(updated), out)
                out.flush()
                os.fsync(out.fileno())
                out.close()
                os.replace(temporary, self.state_file)
            finally:
                temporary.unlink(missing_ok=True)
        self.disabled = updated

    def _local_specs(self, manifest):
        manifest = validate_manifest(manifest)
        specs, _, errors = catalog(self.directory, include_sources=False)
        permitted = set(manifest["files"])
        by_file = {spec.file: spec for spec in specs.values()}
        supplied = {row["id"]: row for row in manifest.get("plugins", [])}
        for file in manifest["files"]:
            if ("/" not in file or file.endswith("/__init__.py") and file.count("/") == 1) and file not in by_file:
                if not any(row["file"] == file for row in errors):
                    errors.append(failure(file, "plugin disappeared after declaration scan"))
        accepted = {}
        for id_, spec in specs.items():
            if spec.file not in permitted:
                continue
            if "plugins" in manifest:
                row = supplied.get(id_, {})
                current = {**spec.info(), "requires": list(spec.requires)}
                if (row.get("file") != spec.file or row.get("version") != spec.version
                        or any(key in row and row[key] != value for key, value in current.items())):
                    errors.append(failure(spec.file, "plugin metadata does not match the declaration scan"))
                    continue
            accepted[id_] = spec
        return accepted, _authorized(manifest), errors

    def _install_manifest(self, manifest):
        specs, authorized, self.scan_errors = self._local_specs(manifest)
        self.records.update((id_, _Record(spec, authorized)) for id_, spec in specs.items())

    def find_spec(self, fullname, path=None, target=None):
        prefix, _, rest = fullname.partition(".")
        if prefix != _NAMESPACE or not rest:
            return None
        id_, _, suffix = rest.partition(".")
        record = self.records.get(id_)
        generation = record.generation if record else None
        if generation is None or generation.phase not in {"importing", "prepared", "activating", "active", "stopping"}:
            raise ModuleNotFoundError(f"plugin {id_!r} is not available", name=fullname)
        if target is not None:
            raise ImportError("plugin reload must be requested through the registry")
        if not suffix:
            if generation.phase != "importing":
                raise ImportError("plugin reload must be requested through the registry")
            file = generation.path
        else:
            if generation.path.name != "__init__.py" or not all(part.isidentifier() for part in suffix.split(".")):
                raise ModuleNotFoundError(f"No module named {fullname!r}", name=fullname)
            base = generation.path.parent.joinpath(*suffix.split("."))
            candidates = (base / "__init__.py", base.with_suffix(".py"))
            file = next((candidate for candidate in candidates if _source_within(generation.path.parent, candidate)), None)
            if file is None:
                if base.is_dir() and not base.is_symlink() and generation.path.parent in base.resolve().parents:
                    return ModuleSpec(fullname, loader=None, is_package=True)
                raise ModuleNotFoundError(f"No module named {fullname!r}", name=fullname)
        if not _source_within(self.directory, file):
            raise ModuleNotFoundError(f"No module named {fullname!r}", name=fullname)
        return spec_from_file_location(fullname, file, loader=self,
                                       submodule_search_locations=[] if file.name == "__init__.py" else None)

    def create_module(self, spec):
        module = _ScopedModule(spec.name)
        id_ = spec.name.split(".")[1]
        module._maidbox_generation = self.records[id_].generation
        return module

    def _importer(self, generation):
        def import_dependency(name, globals=None, locals=None, fromlist=(), level=0):
            first = name.partition(".")[0]
            if (level or first not in generation.spec.dependencies or first in sys.modules
                    or importlib.util.find_spec(first) is not None):
                return builtins.__import__(name, globals, locals, fromlist, level)
            imported = builtins.__import__(f"{_NAMESPACE}.{name}", globals, locals, fromlist, level)
            module = imported if fromlist else sys.modules[f"{_NAMESPACE}.{first}"]
            return _DependencyView(module._maidbox_generation, module)
        return import_dependency

    def exec_module(self, module):
        _, id_, *_ = module.__name__.split(".")
        generation = self.records[id_].generation
        path = Path(module.__file__)
        file = path.relative_to(self.directory).as_posix()
        tree, code = read_plugin(path)
        if file == generation.spec.file and metadata(file, tree) != generation.spec:
            raise ImportError("plugin metadata changed after declaration scan")
        rows, errors = declarations(file, tree)
        # Always execute source; timestamp-based .pyc files can keep a just-replaced generation alive.
        phase = generation.phase
        namespace = vars(module)
        if generation.builtins is None:
            generation.builtins = dict(vars(builtins), __import__=self._importer(generation))
        namespace["__builtins__"] = generation.builtins
        old_owner = _OWNER.get()
        if phase == "prepared" and old_owner is not None and id_ in old_owner.spec.dependencies:
            with generation.work():
                exec(code, namespace)
        else:
            with generation.scope(importing=True, lifecycle=phase in {"activating", "stopping"}):
                exec(code, namespace)
        generation.modules[module.__name__] = (file, module, rows, errors)

    def _order(self, ids):
        requested = set(ids) & self.records.keys()
        graph = TopologicalSorter({id_: [dep for dep in record.spec.dependencies if dep in requested]
                                   for id_, record in self.records.items() if id_ in requested})
        try:
            graph.prepare()
        except CycleError:
            pass  # A cycle cannot prevent unrelated nodes from loading.
        while graph.is_active():
            batch = graph.get_ready()
            yield from batch
            graph.done(*batch)
            requested.difference_update(batch)
        for id_ in sorted(requested):
            record = self.records[id_]
            if record.generation is None:
                if id_ in self.disabled:
                    record.status, record.reason = "disabled", None
                else:
                    record.status, record.reason = "blocked", "plugin dependency cycle or dependency on a cycle"

    def _dependency_problem(self, record, *, active):
        for id_, specifier in record.spec.dependencies.items():
            dep = self.records.get(id_)
            if dep is None:
                return f"missing dependency {id_!r}"
            phases = {"active"} if active else {"active", "prepared"}
            if dep.generation is None or dep.generation.phase not in phases:
                return f"dependency {id_!r} is {dep.status}"
            version = dep.spec.version
            if specifier and (version is None or not SpecifierSet(specifier).contains(version, prereleases=True)):
                return f"dependency {id_!r}: requires {specifier}, found {version or 'no version'}"
        return None

    def _prepare(self, record: _Record, *, active: bool) -> None:
        id_, file = record.spec.id, record.spec.file
        if id_ in self.disabled:
            record.status, record.reason = "disabled", None
            return
        if problem := self._dependency_problem(record, active=active):
            record.status, record.reason = "blocked", problem
            return
        generation = record.generation = _Generation(record.spec, self.directory / file)
        try:
            if record.spec.requires:
                pip_install(*record.spec.requires)
            module = importlib.import_module(generation.name)
            namespace = vars(module)
            if "__plugin_api__" in namespace:
                api = namespace["__plugin_api__"]
                if not isinstance(api, Mapping) or not all(isinstance(key, str) and key.isidentifier()
                                                           and not key.startswith("_") and key != "id" for key in api):
                    raise TypeError("__plugin_api__ must be a mapping with public identifier keys")
                generation.api = dict(api)
            self._bind(record, generation)
        except (Exception, SystemExit) as error:
            record.status = "failed"
            record.reason = _load_failure(file, error)["reason"]
            LOG.error("Import failed for %s", file, exc_info=error)
            self._drop(record)
            return
        generation.phase = record.status = "prepared"
        record.reason = None

    def _bind(self, record, generation):
        for file, module, decls, errors in sorted(generation.modules.values(), key=lambda item: item[0]):
            generation.errors.extend(errors)
            authorized = record.authorized.get(file, {})
            matched = {key: set() for key in WIRE_KEYS}
            for key, rows in decls.items():
                for row in rows:
                    _, name = entry_location(key, row)
                    row_key = frozenset(row.items())
                    if key in WIRE_KEYS and row_key not in authorized.get(key, ()):
                        if not any(failure_row.get("file") == file and failure_row.get("handler") == name
                                   for failure_row in self.scan_errors):
                            generation.errors.append(failure(file, "declaration missing from the scan manifest", name))
                        continue
                    if key in WIRE_KEYS:
                        matched[key].add(row_key)
                    func = vars(module).get(name)
                    marker = self._matching_marker(func, module, name, key, row)
                    if marker is None:
                        generation.errors.append(failure(file, "imported handler does not match its declaration", name))
                        continue
                    self._bind_one(generation, file, name, row, func, marker)
            for key, expected in authorized.items():
                for row_key in expected - matched[key]:
                    _, name = entry_location(key, dict(row_key))
                    generation.errors.append(failure(file, "declaration does not match the scan manifest", name))
            for name, func in vars(module).items():
                if not self._own_function(func, module, name):
                    continue
                for marker in getattr(func, MARKER, ()):
                    if marker.kind == "event":
                        self._bind_one(generation, file, name, {"file": file, "handler": name}, func, marker)

    @staticmethod
    def _own_function(func, module, name):
        return (inspect.isfunction(func) and inspect.iscoroutinefunction(func)
                and func.__module__ == module.__name__ and func.__name__ == name)

    def _matching_marker(self, func, module, name, key, row):
        if not self._own_function(func, module, name):
            return None
        for marker in getattr(func, MARKER, ()):
            if marker.kind != key or marker.value != row.get("name", row.get("cron")):
                continue
            if key == "listeners" and (marker.priority != row["priority"]
                                       or marker.outgoing and not row["outgoing"]
                                       or marker.edited and not row["edited"]):
                continue
            if key == "commands" and command_description(
                    marker.description, marker.parameters, inspect.getdoc(func)) != row["description"]:
                continue
            return marker
        return None

    @staticmethod
    def _bind_one(generation, file, name, row, func, marker):
        try:
            handler = Handler.bind(generation, func, marker)
        except (TypeError, NameError, ValueError, AttributeError) as error:
            LOG.warning("Invalid callback parameters for %s:%s", file, name, exc_info=error)
            generation.errors.append(failure(file, "invalid callback signature or type annotation", name))
        else:
            generation.handlers.append((row, handler))

    def _drop(self, record):
        generation = record.generation
        if generation is None:
            return
        generation.phase = "retired"
        record.generation = None
        self._namespace.__dict__.pop(record.spec.id, None)
        name = generation.name
        for key in list(sys.modules):
            if key == name or key.startswith(name + "."):
                del sys.modules[key]
        generation.modules.clear()
        generation.handlers.clear()
        generation.api = None
        generation.builtins = None
        self._cleanup.add(record.spec.id)

    async def _close_services(self):
        for id_ in sorted(self._cleanup):
            await close_services(id_)
            self._cleanup.remove(id_)

    def _refresh(self):
        loaded, failures = [], list(self.scan_errors)
        commands, listeners, crons, events = defaultdict(list), [], {}, defaultdict(list)
        wanted = "active" if self.active else "prepared"
        for id_ in sorted(self.records, key=lambda item: self.records[item].spec.file):
            record = self.records[id_]
            if record.reason and record.status != "disabled":
                failures.append(failure(record.spec.file, record.reason))
            generation = record.generation
            if generation is None or generation.phase != wanted:
                continue
            loaded.append(record.spec.file)
            failures.extend(generation.errors)
            for row, handler in generation.handlers:
                kind = handler.declaration.kind
                if kind == "commands":
                    commands[row["name"]].append((row, handler))
                elif kind == "listeners":
                    listeners.append((row, handler))
                elif kind == "cronTasks":
                    crons[row["id"]] = (row, handler)
                elif kind == "event":
                    events[handler.declaration.value].append(handler)
        self.commands = {}
        for name, group in commands.items():
            if len(group) == 1:
                self.commands[name] = group[0][1]
            else:
                failures.extend(failure(row["file"], f"duplicate command {name!r}", row["handler"]) for row, _ in group)
        listeners.sort(key=lambda pair: -pair[1].priority)
        self.listener_entries = [row for row, _ in listeners]
        self.listeners = [handler for _, handler in listeners]
        self.cron_entries = [row for row, _ in crons.values()]
        self.crons = {key: handler for key, (_, handler) in crons.items()}
        self.events = {key: tuple(handlers) for key, handlers in events.items()}
        self.loaded_files = loaded
        self.failures = list({tuple(row.items()): row for row in failures}.values())

    def ready(self):
        updates = sorted(event.removeprefix(TELEGRAM_EVENT_PREFIX) for event in self.events
                         if event.startswith(TELEGRAM_EVENT_PREFIX))
        return {"loadedFiles": self.loaded_files, "activeCommands": list(self.commands),
                "listeners": self.listener_entries, "cronTasks": self.cron_entries, "failures": self.failures,
                "plugins": [record.info() for record in self.records.values()],
                **({"updates": updates} if updates else {})}

    def active_path(self, id_: str) -> Path | None:
        record = self.records.get(id_)
        if record is not None and record.generation is not None and record.generation.phase == "active":
            return record.generation.path
        return None

    @staticmethod
    async def _hooks(generation, run, *, activating):
        kind = "on_load" if activating else "on_unload"
        handlers = tuple(handler for _, handler in generation.handlers if handler.declaration.kind == kind)
        await run(generation.spec.id, generation.path, handlers, activating=activating)

    async def _activate_one(self, record, run):
        generation = record.generation
        if generation is None:
            return
        if problem := self._dependency_problem(record, active=True):
            record.status, record.reason = "blocked", problem
            self._drop(record)
            return
        generation.phase = "activating"
        try:
            await self._hooks(generation, run, activating=True)
        except (Exception, SystemExit) as error:
            record.status, record.reason = "failed", f"on_load failed ({type(error).__name__})"
            LOG.error("Activation failed for %s", record.spec.file, exc_info=error)
            generation.phase = "stopping"
        else:
            record.status = generation.phase = "active"

    async def _stop(self, record, run, drain):
        generation = record.generation
        if generation is None:
            return None
        if generation.phase == "prepared":
            self._drop(record)
            return None
        generation.phase = "stopping"
        if drain is not None:
            await drain(record.spec.id)
        pending = tuple(generation.running)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.wait(pending)
        try:
            await self._hooks(generation, run, activating=False)
        except (Exception, SystemExit) as error:
            reason = f"on_unload failed ({type(error).__name__})"
            LOG.error("Deactivation failed for %s", record.spec.file, exc_info=error)
            return reason
        finally:
            self._drop(record)
            await self._close_services()
        return None

    async def activate(self, run: LifecycleRunner, drain: Drain | None = None) -> None:
        async with self.lock:
            if self.closed or self.active:
                raise RuntimeError("plugin registry cannot be activated")
            self.active = True
            try:
                await self._close_services()
                for id_ in self._order(self.records):
                    record = self.records[id_]
                    await self._activate_one(record, run)
                    if record.generation is not None and record.generation.phase == "stopping":
                        await self._stop(record, run, drain)
                    await self._close_services()
            finally:
                self._refresh()

    def _dependents(self, id_):
        children = defaultdict(list)
        for name, record in self.records.items():
            for dependency in record.spec.dependencies:
                children[dependency].append(name)
        affected = {id_}
        pending = [id_]
        while pending:
            for child in children[pending.pop()]:
                if child not in affected:
                    affected.add(child)
                    pending.append(child)
        return affected

    async def manage(self, action, plugin_id, run: LifecycleRunner, drain: Drain, *, manifest=None):
        async with self.lock:
            record = self.records.get(plugin_id)
            if action == "list":
                return {"plugins": [item.info() for item in self.records.values()]}
            if action == "info":
                if record is None:
                    raise PluginUnavailableError(f"unknown plugin {plugin_id!r}")
                return {"plugin": record.info()}
            if action not in {"enable", "disable", "reload"}:
                raise ValueError("unknown plugin action")
            if self.closed or not self.active:
                raise RuntimeError("plugin registry is not active")
            if action == "disable" and record is None:
                raise PluginUnavailableError(f"unknown plugin {plugin_id!r}")
            fresh = {}
            if action != "disable":
                if manifest is None:
                    manifest = scan(self.directory)
                fresh, authorized, scan_errors = self._local_specs(manifest)
                if plugin_id not in fresh:
                    if record is None or action == "enable":
                        raise PluginUnavailableError(f"no valid source for plugin {plugin_id!r}")
                    if (self.directory / record.spec.file).exists():
                        raise PluginUnavailableError(f"updated declarations for plugin {plugin_id!r} are not valid")
                if action == "reload" and plugin_id in self.disabled:
                    raise PluginUnavailableError(f"plugin {plugin_id!r} is disabled; enable it first")
            affected = self._dependents(plugin_id)
            if action == "enable" and record is not None and record.status == "active":
                return {"plugin": record.info()}
            ordered = list(self._order(affected))
            previously_active = {id_ for id_ in ordered if self.active_path(id_) is not None}
            if action != "reload":
                self._set_enabled(plugin_id, action == "enable")
            unload_errors = []
            try:
                # Quiesce affected dispatch before awaiting any drain. Unrelated plugins stay active.
                for id_ in ordered:
                    generation = self.records[id_].generation
                    if generation is not None and generation.phase == "active":
                        generation.phase = "stopping"
                        self.records[id_].status = "stopping"
                self._refresh()
                for id_ in reversed(ordered):
                    item = self.records[id_]
                    if reason := await self._stop(item, run, drain):
                        unload_errors.append(reason)
                if action != "disable":
                    for id_ in affected.copy():
                        if id_ in fresh:
                            self.records[id_] = _Record(fresh[id_], authorized)
                        elif id_ in self.records:
                            item = self.records[id_]
                            item.status, item.reason = "failed", "plugin source is missing or invalid"
                    # Discover new prerequisites without restarting existing ones.
                    pending = [dep for id_ in affected if id_ in self.records
                               for dep in self.records[id_].spec.dependencies]
                    while pending:
                        dep = pending.pop()
                        if dep not in self.records and dep in fresh:
                            self.records[dep] = _Record(fresh[dep], authorized)
                            affected.add(dep)
                            pending.extend(fresh[dep].dependencies)
                    target_files = {self.records[id_].spec.file for id_ in affected if id_ in self.records}
                    if record is not None:
                        target_files.add(record.spec.file)
                    self.scan_errors = [row for row in self.scan_errors if row["file"] not in target_files]
                    self.scan_errors.extend(row for row in scan_errors if row["file"] in target_files)
                for id_ in self._order(affected):
                    item = self.records[id_]
                    if action != "disable" and id_ not in fresh:
                        continue
                    self._prepare(item, active=True)
                    await self._close_services()
                    await self._activate_one(item, run)
                    if item.generation is not None and item.generation.phase == "stopping":
                        await self._stop(item, run, drain)
                    await self._close_services()
            finally:
                self._refresh()
            selected = self.records.get(plugin_id)
            if unload_errors:
                raise PluginUnavailableError(unload_errors[0])
            if action != "disable":
                if selected is None or selected.status != "active":
                    raise PluginUnavailableError((selected.reason if selected else None) or "plugin is not active")
                for id_ in sorted(previously_active - {plugin_id}):
                    item = self.records[id_]
                    if item.status != "active":
                        raise PluginUnavailableError(f"{id_}: {item.reason or item.status}")
            return {"plugin": selected.info()}

    async def shutdown(self, run: LifecycleRunner, drain: Drain) -> None:
        async with self.lock:
            first_error = None
            try:
                for id_ in reversed(list(self._order(self.records))):
                    reason = await self._stop(self.records[id_], run, drain)
                    if reason is not None and first_error is None:
                        first_error = f"{id_}: {reason}"
            finally:
                await self.close()
            if first_error is not None:
                raise RuntimeError(first_error)

    async def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            for record in self.records.values():
                self._drop(record)
            await self._close_services()
        finally:
            if self in sys.meta_path:
                sys.meta_path.remove(self)
            if sys.modules.get(_NAMESPACE) is self._namespace:
                del sys.modules[_NAMESPACE]
            if plugins.registry is self:
                plugins.registry = None
            self._refresh()
