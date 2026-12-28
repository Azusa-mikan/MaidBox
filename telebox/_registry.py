import importlib
import importlib.util
import inspect
import logging
import sys
from importlib.machinery import ModuleSpec

from ._scan import declarations, entry_location, exclude_conflicts, failure, read_plugin, source_failure

LOG = logging.getLogger(__name__)
_MARKER = "__telebox_declarations__"


def _declare(kind, value=None):
    def decorate(handler):
        setattr(handler, _MARKER, (*getattr(handler, _MARKER, ()), (kind, value)))
        return handler
    return decorate


def command(name):
    return _declare("commands", name)


def listen():
    return _declare("listeners")


def cron(expression):
    return _declare("cronTasks", expression)


class PluginModules:
    def __init__(self, directory, files):
        self.directory = directory
        self.names = {}
        self.files = {}
        self.attempts = {}
        prefix = f"_telebox_plugin_{id(self):x}"
        for index, file in enumerate(files):
            name = file[:-3]
            spec = importlib.util.find_spec(name) if name.isidentifier() and name not in sys.modules else None
            if (not name.isidentifier() or name in sys.modules
                    or (spec is not None and spec.origin != str(directory / file))):
                name = f"{prefix}_{index}"
            self.names[file] = name
            self.files[name] = file

    def __enter__(self):
        sys.meta_path.insert(0, self)
        self.added_path = str(self.directory) not in sys.path
        if self.added_path:
            sys.path.append(str(self.directory))
        return self

    def __exit__(self, *exc):
        sys.meta_path.remove(self)
        if self.added_path:
            sys.path.remove(str(self.directory))
        for name in self.files:
            sys.modules.pop(name, None)

    def find_spec(self, fullname, path=None, target=None):
        if fullname not in self.files:
            return None
        spec = ModuleSpec(fullname, self, origin=str(self.directory / self.files[fullname]))
        spec.has_location = True
        return spec

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        file = self.files[module.__name__]
        if file in self.attempts:
            raise ImportError(f"plugin {file} was already loaded or failed to load")
        entries = None
        path = self.directory / file
        try:
            if path.is_symlink() or not path.is_file():
                raise FileNotFoundError(file)
            tree, code = read_plugin(path)
            entries, _ = declarations(file, tree)
            exec(code, module.__dict__)
        except (Exception, SystemExit) as error:
            self.attempts[file] = (entries, error)
            raise
        self.attempts[file] = (entries, None)


def _load_failure(file, error):
    if isinstance(error, ModuleNotFoundError) and error.name and all(p.isidentifier() for p in error.name.split(".")):
        return failure(file, f"ModuleNotFoundError: No module named {error.name!r}")
    return source_failure(file, error)


def _handler(module, name, key, entry):
    handler = vars(module).get(name)
    value = entry.get("name") if key == "commands" else entry.get("cron")
    markers = getattr(handler, _MARKER, ())
    if (not inspect.isfunction(handler) or not inspect.iscoroutinefunction(handler)
            or handler.__module__ != module.__name__ or handler.__name__ != name
            or not isinstance(markers, tuple) or (key, value) not in markers):
        return None
    try:
        signature = inspect.signature(handler)
        if key == "cronTasks":
            if signature.parameters:
                return None
        else:
            signature.bind(None)
    except (TypeError, ValueError):
        return None
    return handler


class Registry:
    def __init__(self, modules: PluginModules, manifest):
        self.commands = {}
        self.listeners = []
        self.crons = {}
        self.loaded_files = []
        self.failures = []
        self.listener_entries = []
        self.cron_entries = []
        imported = {}
        current = {"commands": [], "listeners": [], "cronTasks": []}
        for file in manifest["files"]:
            try:
                imported[file] = importlib.import_module(modules.names[file])
            except (Exception, SystemExit) as error:
                original = modules.attempts.get(file, (None, None))[1] or error
                self.failures.append(_load_failure(file, original))
                LOG.error("Import failed for %s", file, exc_info=original)
            else:
                self.loaded_files.append(file)
            entries, _ = modules.attempts.get(file, (None, None))
            if entries is not None:
                for key, values in entries.items():
                    current[key].extend(values)

        exclude_conflicts(current, [])
        for key, actual in current.items():
            signatures = {frozenset(entry.items()) for entry in actual}
            expected = {frozenset(entry.items()) for entry in manifest[key]}
            for entry in manifest[key]:
                file, name = entry_location(key, entry)
                if file not in imported:
                    continue
                if frozenset(entry.items()) not in signatures:
                    self.failures.append(failure(file, "declaration does not match the scan manifest", name))
                    continue
                handler = _handler(imported[file], name, key, entry)
                if handler is None:
                    self.failures.append(failure(file, "imported handler does not match its declaration", name))
                    continue
                if key == "commands":
                    self.commands[entry["name"]] = handler
                elif key == "listeners":
                    self.listeners.append(handler)
                    self.listener_entries.append(entry)
                else:
                    self.crons[entry["id"]] = handler
                    self.cron_entries.append(entry)
            for entry in actual:
                file, name = entry_location(key, entry)
                if file in imported and frozenset(entry.items()) not in expected:
                    self.failures.append(failure(file, "declaration missing from the scan manifest", name))
