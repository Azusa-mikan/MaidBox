import ast
import re
from collections.abc import Container
from dataclasses import dataclass
from pathlib import Path

from packaging.specifiers import SpecifierSet
from packaging.version import Version

from ._pip import requirement

HEALTH_COMMAND = "__maidbox_health"
COMMAND_NAME = re.compile(r"[a-z0-9_]+")
PLUGIN_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
INVALID_FILENAME = re.compile(r"[\\:\x00-\x1f\x7f\ud800-\udfff]")
WIRE_KEYS = ("commands", "listeners", "cronTasks")
DECORATORS = {"listener", "cron", "on_load", "on_unload"}
MIN_PRIORITY = -(2**31)
MAX_PRIORITY = 2**31 - 1


def plugin_filename(value: object) -> bool:
    if not isinstance(value, str) or INVALID_FILENAME.search(value):
        return False
    parts = value.split("/")
    return (not parts[0].startswith(("_", ".")) and parts[-1].endswith(".py")
            and len(parts[-1]) > 3 and all(p not in {"", ".", ".."} for p in parts))


def plugin_id(value: object) -> bool:
    return (isinstance(value, str) and PLUGIN_ID.fullmatch(value) is not None
            and value.lower() not in {"public", "shared"})


def command_name(value: object) -> bool:
    return (isinstance(value, str) and COMMAND_NAME.fullmatch(value) is not None
            and value not in {"maid", HEALTH_COMMAND})


def task_location(task_id):
    if not isinstance(task_id, str):
        raise ValueError("invalid cron task ID")
    file, sep, handler = task_id.rpartition(":")
    if not sep or not plugin_filename(file) or not handler.isidentifier():
        raise ValueError("invalid cron task ID")
    return file, handler


def failure(file, reason, handler=None):
    item = {"file": file, "reason": reason}
    if handler is not None:
        item["handler"] = handler
    return item


def _decorator_name(expr):
    if isinstance(expr, ast.Name):
        return expr.id
    if (isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name)
            and expr.value.id == "telebox"):
        return expr.attr
    return None


def _literal(node):
    if isinstance(node, ast.Constant):
        return node.value
    if (isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub))
            and isinstance(node.operand, ast.Constant) and type(node.operand.value) is int):
        return -node.operand.value if isinstance(node.op, ast.USub) else node.operand.value
    raise ValueError("expected a literal value")


def command_description(description: str, parameters: str, doc: str | None) -> str:
    text = description or doc or ""
    return "\n".join(part for part in (text, parameters) if part)


def listener_delivery(has_filter: bool, outgoing: bool | None, edited: bool | None,
                      keywords: Container[str]) -> tuple[bool, bool]:
    # A custom predicate can accept any update; explicit booleans still constrain it.
    return (outgoing if outgoing is not None else has_filter or any(
                key in keywords for key in ("incoming", "is_incoming", "is_outgoing")),
            edited if edited is not None else has_filter or "is_edited" in keywords)


def _listener(expr, location, doc):
    if len(expr.args) > 1 or any(kw.arg is None for kw in expr.keywords):
        raise ValueError("listener accepts one positional argument and named keywords")
    keywords = {kw.arg: kw.value for kw in expr.keywords}
    if expr.args and "command" in keywords:
        raise ValueError("duplicate listener command")
    command = _literal(expr.args[0] if expr.args else keywords.get("command", ast.Constant(None)))
    if command is not None and not command_name(command):
        raise ValueError("invalid or reserved command name")
    static = {key: _literal(keywords[key]) for key in
              ("priority", "outgoing", "edited", "description", "parameters") if key in keywords}
    priority = static.get("priority", 0)
    if type(priority) is not int or not MIN_PRIORITY <= priority <= MAX_PRIORITY:
        raise ValueError("invalid listener priority")
    if any(static.get(key) is not None and type(static[key]) is not bool for key in ("outgoing", "edited")):
        raise ValueError("invalid listener direction or edit condition")
    if any(not isinstance(static.get(key, ""), str) for key in ("description", "parameters")):
        raise ValueError("listener description and parameters must be strings")
    if command is None:
        predicate = keywords.get("filters", ast.Constant(None))
        outgoing, edited = listener_delivery(not (isinstance(predicate, ast.Constant) and predicate.value is None),
                                             static.get("outgoing"), static.get("edited"), keywords)
        return "listeners", {**location, "priority": priority, "outgoing": outgoing, "edited": edited}
    return "commands", {**location, "name": command, "description":
                        command_description(static.get("description", ""), static.get("parameters", ""), doc)}


def declarations(file, tree):
    entries = {key: [] for key in (*WIRE_KEYS, "on_load", "on_unload")}
    failures = []
    for node in tree.body:
        if not isinstance(node, (ast.AsyncFunctionDef, ast.FunctionDef)):
            continue
        decorators = [(name, expr) for expr in node.decorator_list
                      if (name := _decorator_name(expr.func if isinstance(expr, ast.Call) else expr))
                      in DECORATORS]
        if not decorators:
            continue
        location = {"file": file, "handler": node.name}
        try:
            if not isinstance(node, ast.AsyncFunctionDef):
                raise ValueError("handler must be async")
            if len(decorators) > 1 and any(name != "listener" for name, _ in decorators):
                raise ValueError("cron and lifecycle hooks cannot be combined with another handler declaration")
            for name, expr in decorators:
                if not isinstance(expr, ast.Call):
                    raise ValueError(f"expected @{name}(...)")
                if name == "listener":
                    key, row = _listener(expr, location, ast.get_docstring(node))
                elif name == "cron":
                    if len(expr.args) != 1 or expr.keywords or not isinstance(value := _literal(expr.args[0]), str) or not value.strip():
                        raise ValueError("cron requires one non-empty expression literal")
                    key, row = "cronTasks", {"id": f"{file}:{node.name}", "cron": value}
                else:
                    if expr.args or expr.keywords:
                        raise ValueError(f"expected @{name}() without arguments")
                    key, row = name, location
                entries[key].append(row)
        except ValueError as error:
            failures.append(failure(file, str(error), node.name))
    return entries, failures


def read_plugin(path):
    filename = str(path)
    tree = ast.parse(path.read_bytes(), filename=filename)
    return tree, compile(tree, filename, "exec", dont_inherit=True)


def source_failure(file, error):
    if isinstance(error, SyntaxError):
        return failure(file, f"SyntaxError at line {error.lineno}")
    return failure(file, type(error).__name__)


@dataclass(frozen=True, slots=True)
class PluginSpec:
    id: str
    file: str
    name: str
    version: str | None
    author: str
    description: str
    dependencies: dict[str, str]
    requires: tuple[str, ...]

    def info(self):
        return {"id": self.id, "file": self.file, "name": self.name, "author": self.author,
                "description": self.description, "dependencies": dict(self.dependencies),
                **({"version": self.version} if self.version is not None else {})}


def _assignments(tree):
    values = {}
    for node in tree.body:
        if isinstance(node, ast.Assign):
            targets, value = node.targets, node.value
        elif isinstance(node, ast.AnnAssign) and node.value is not None:
            targets, value = [node.target], node.value
        else:
            continue
        for target in targets:
            if isinstance(target, ast.Name) and target.id in {"__plugin_meta__", "__requires__"}:
                if target.id in values:
                    raise ValueError(f"duplicate {target.id}")
                try:
                    values[target.id] = ast.literal_eval(value)
                except (TypeError, ValueError, RecursionError) as error:
                    raise ValueError(f"{target.id} must be a literal") from error
    return values


def metadata(file, tree):
    values = _assignments(tree)
    meta = values.get("__plugin_meta__", {})
    if not isinstance(meta, dict) or meta.keys() - {"id", "name", "version", "author", "description", "dependencies"}:
        raise ValueError("invalid __plugin_meta__ fields")
    default_id = file.split("/")[0] if "/" in file else file.removesuffix(".py")
    id_ = meta.get("id", default_id)
    if not plugin_id(id_):
        raise ValueError("invalid or reserved plugin ID")
    name, author, desc = meta.get("name", id_), meta.get("author", ""), meta.get("description", "")
    if not all(isinstance(value, str) for value in (name, author, desc)):
        raise ValueError("plugin name, author and description must be strings")
    version = meta.get("version")
    if "version" in meta:
        if not isinstance(version, str):
            raise ValueError("plugin version must be a PEP 440 string")
        version = str(Version(version))
    deps = meta.get("dependencies", {})
    if not isinstance(deps, dict) or not all(plugin_id(key) and isinstance(value, str) for key, value in deps.items()):
        raise ValueError("plugin dependencies must map IDs to PEP 440 specifiers (or an empty string)")
    for constraint in deps.values():
        SpecifierSet(constraint)
    requires = values.get("__requires__", ())
    if not isinstance(requires, (tuple, list)):
        raise ValueError("__requires__ must be a list or tuple of PyPI requirements")
    for spec in requires:
        requirement(spec)
    return PluginSpec(id_, file, name, version, author, desc, deps, tuple(requires))


def entry_location(key, entry):
    return task_location(entry["id"]) if key == "cronTasks" else (entry["file"], entry["handler"])


def exclude_conflicts(manifest, failures):
    for key, identity, category in (("commands", lambda row: row["name"], "command"),
                                    ("cronTasks", lambda row: row["id"], "cron task"),
                                    ("listeners", lambda row: entry_location("listeners", row), "listener")):
        groups = {}
        for row in manifest[key]:
            groups.setdefault(identity(row), []).append(row)
        for name, group in groups.items():
            if len(group) > 1:
                locations = [entry_location(key, row) for row in group]
                where = ", ".join(f"{file}:{handler}" for file, handler in locations)
                failures.extend(failure(file, f"duplicate {category} {name!r}: {where}", handler)
                                for file, handler in locations)
        manifest[key] = [row for row in manifest[key] if len(groups[identity(row)]) == 1]


def _children(directory):
    for child in sorted(directory.iterdir(), key=lambda path: path.name):
        if child.is_symlink() or child.name.startswith(".") or child.name == "__pycache__":
            continue
        if child.is_dir() and child.name.isidentifier():
            yield from _children(child)
        elif child.is_file() and child.suffix == ".py" and child.stem.isidentifier():
            yield child


def catalog(directory: Path, *, include_sources: bool = True):
    specs = {}
    sources = {}
    failures = []
    duplicates = set()
    for path in sorted(directory.iterdir(), key=lambda item: item.name):
        if path.is_symlink() or path.name.startswith(("_", ".")):
            continue
        if path.is_dir():
            path = path / "__init__.py"
        file = path.relative_to(directory).as_posix()
        if not plugin_filename(file) or path.is_symlink() or not path.is_file():
            continue
        try:
            tree, _ = read_plugin(path)
            spec = metadata(file, tree)
        except (OSError, SyntaxError, ValueError, RecursionError) as error:
            failures.append(failure(file, str(error)) if isinstance(error, ValueError) else source_failure(file, error))
            continue
        if spec.id in specs:
            failures.append(failure(file, f"duplicate plugin ID {spec.id!r}"))
            duplicates.add(spec.id)
            continue
        specs[spec.id] = spec
        if not include_sources:
            continue
        sources[file] = declarations(file, tree)
        if path.name == "__init__.py":
            for child in _children(path.parent):
                if child == path:
                    continue
                child_file = child.relative_to(directory).as_posix()
                try:
                    tree, _ = read_plugin(child)
                except (OSError, SyntaxError, ValueError, RecursionError):
                    continue  # Only importing this child can fail the plugin.
                sources[child_file] = declarations(child_file, tree)
    for id_ in sorted(duplicates):
        file = specs.pop(id_).file
        failures.append(failure(file, f"duplicate plugin ID {id_!r}"))
    files = {spec.file for spec in specs.values()}
    packages = {file.split("/", 1)[0] for file in files if "/" in file}
    return specs, {file: rows for file, rows in sources.items()
                   if file in files or ("/" in file and file.split("/", 1)[0] in packages)}, failures


def scan(directory: Path):
    specs, sources, failures = catalog(directory)
    manifest = {"files": list(sources), "plugins": [{**spec.info(), "requires": list(spec.requires)}
                                                   for spec in specs.values()],
                "failures": failures, **{key: [] for key in WIRE_KEYS}}
    plugin_entries = {spec.file for spec in specs.values()}
    for file, (entries, errors) in sources.items():
        for key in WIRE_KEYS:
            manifest[key].extend(entries[key])
        if file in plugin_entries:
            failures.extend(errors)
    exclude_conflicts(manifest, failures)
    return manifest


def validate_manifest(manifest):
    if not isinstance(manifest, dict):
        raise ValueError("scan must be an object")
    if not all(isinstance(manifest.get(key), list) for key in ("files", *WIRE_KEYS)):
        raise ValueError("invalid scan manifest arrays")
    files = manifest["files"]
    if not all(plugin_filename(file) for file in files) or len(set(files)) != len(files):
        raise ValueError("invalid or duplicate plugin filename")
    files = set(files)
    if any("/" in file and f"{file.split('/', 1)[0]}/__init__.py" not in files for file in files):
        raise ValueError("missing package entry")
    if "plugins" in manifest:
        rows = manifest["plugins"]
        if not isinstance(rows, list):
            raise ValueError("invalid plugin metadata rows")
        ids, entries = set(), set()
        for row in rows:
            if not isinstance(row, dict) or not plugin_id(row.get("id")) or not plugin_filename(file := row.get("file")):
                raise ValueError("invalid plugin metadata row")
            if (row["id"] in ids or file in entries or file not in files
                    or ("/" in file and (file.count("/") != 1 or not file.endswith("/__init__.py")))):
                raise ValueError("duplicate or invalid plugin metadata row")
            ids.add(row["id"])
            entries.add(file)
    for key in WIRE_KEYS:
        seen = set()
        for entry in manifest[key]:
            if not isinstance(entry, dict):
                raise ValueError(f"invalid {key} entry")
            if key == "cronTasks":
                file, handler = task_location(entry.get("id"))
                identity = entry["id"]
                valid = entry.keys() == {"id", "cron"} and isinstance(entry.get("cron"), str)
            else:
                file, handler = entry.get("file"), entry.get("handler")
                valid = plugin_filename(file) and isinstance(handler, str) and handler.isidentifier()
                if key == "commands":
                    valid = (valid and entry.keys() == {"file", "handler", "name", "description"}
                             and command_name(entry.get("name")) and isinstance(entry.get("description"), str))
                    identity = entry.get("name")
                else:
                    valid = (valid and entry.keys() == {"file", "handler", "priority", "outgoing", "edited"}
                             and type(entry.get("priority")) is int and MIN_PRIORITY <= entry["priority"] <= MAX_PRIORITY
                             and type(entry.get("outgoing")) is bool and type(entry.get("edited")) is bool)
                    identity = file, handler
            if not valid or file not in files or identity in seen:
                raise ValueError(f"invalid or duplicate {key} entry")
            seen.add(identity)
    return manifest
