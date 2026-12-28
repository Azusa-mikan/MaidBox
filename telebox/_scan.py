import ast
import re
import sys
from pathlib import Path

HEALTH_COMMAND = "__maidbox_health"
COMMAND_NAME = re.compile(r"[a-z0-9_]+")
INVALID_FILENAME = re.compile(r"[/\\\x00-\x1f\x7f\ud800-\udfff]")
DECLARATIONS = {"command": "commands", "listen": "listeners", "cron": "cronTasks"}


def plugin_filename(value):
    return (isinstance(value, str) and value.endswith(".py") and not value.startswith("_")
            and INVALID_FILENAME.search(value) is None)


def command_name(value):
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


def declarations(file, tree):
    entries = {key: [] for key in DECLARATIONS.values()}
    failures = []
    for node in tree.body:
        if not isinstance(node, (ast.AsyncFunctionDef, ast.FunctionDef)):
            continue
        decorators = [(name, expr) for expr in node.decorator_list
                      if (name := _decorator_name(expr.func if isinstance(expr, ast.Call) else expr))
                      in DECLARATIONS]
        if not decorators:
            continue
        if not isinstance(node, ast.AsyncFunctionDef):
            failures.append(failure(file, "handler must be async", node.name))
            continue
        location = {"file": file, "handler": node.name}
        mixed_cron = len(decorators) > 1 and any(name == "cron" for name, _ in decorators)
        listeners = sum(name == "listen" for name, _ in decorators)
        for name, expr in decorators:
            if not isinstance(expr, ast.Call) or expr.keywords:
                reason = f"invalid @{name} declaration"
            elif name == "listen":
                if not expr.args and listeners == 1:
                    entries["listeners"].append(location)
                    continue
                reason = "expected a single @listen() declaration"
            elif (len(expr.args) != 1 or not isinstance(expr.args[0], ast.Constant)
                  or not isinstance(expr.args[0].value, str)):
                reason = f"@{name} requires a string literal"
            elif name == "command":
                value = expr.args[0].value
                if command_name(value):
                    entries["commands"].append({**location, "name": value,
                                                "description": ast.get_docstring(node) or ""})
                    continue
                reason = "invalid or reserved command name"
            else:
                args = node.args
                if not (mixed_cron or args.posonlyargs or args.args or args.vararg
                        or args.kwonlyargs or args.kwarg):
                    entries["cronTasks"].append({"id": f"{file}:{node.name}", "cron": expr.args[0].value})
                    continue
                reason = "cron requires a parameterless handler with no other bridge decorator"
            failures.append(failure(file, reason, node.name))
    return entries, failures


def read_plugin(path):
    filename = str(path)
    tree = ast.parse(path.read_bytes(), filename=filename)
    return tree, compile(tree, filename, "exec", dont_inherit=True)


def source_failure(file, error):
    if isinstance(error, SyntaxError):
        return failure(file, f"SyntaxError at line {error.lineno}")
    return failure(file, type(error).__name__)


def _unique(entries, key, location, failures, category):
    groups = {}
    for entry in entries:
        groups.setdefault(entry[key], []).append(entry)
    for name, group in groups.items():
        if len(group) == 1:
            continue
        locations = [location(entry) for entry in group]
        reason = f"duplicate {category} {name!r}: " + ", ".join(f"{file}:{handler}" for file, handler in locations)
        failures.extend(failure(file, reason, handler) for file, handler in locations)
    return [entry for entry in entries if len(groups[entry[key]]) == 1]


def entry_location(key, entry):
    if key == "cronTasks":
        return task_location(entry["id"])
    return entry["file"], entry["handler"]


def exclude_conflicts(manifest, failures):
    for key, identity, category in (("commands", "name", "command"), ("cronTasks", "id", "cron task")):
        manifest[key] = _unique(manifest[key], identity, lambda entry: entry_location(key, entry), failures, category)
    listeners = manifest["listeners"]
    locations = [(entry["file"], entry["handler"]) for entry in listeners]
    seen = set()
    duplicates = set()
    for location in locations:
        if location in seen:
            duplicates.add(location)
        seen.add(location)
    failures.extend(failure(file, "duplicate listener", handler) for file, handler in sorted(duplicates))
    manifest["listeners"] = [entry for entry, location in zip(listeners, locations) if location not in duplicates]


def scan(directory: Path):
    manifest = {"files": [], "commands": [], "listeners": [], "cronTasks": [], "failures": []}
    failures = manifest["failures"]
    for path in sorted(directory.iterdir(), key=lambda path: path.name):
        if not plugin_filename(path.name) or path.is_symlink() or not path.is_file():
            continue
        try:
            tree, _ = read_plugin(path)
        except (OSError, SyntaxError, ValueError, RecursionError) as error:
            failures.append(source_failure(path.name, error))
            print(f"{path.name}: {error}", file=sys.stderr)
            continue
        entries, errors = declarations(path.name, tree)
        manifest["files"].append(path.name)
        for key, items in entries.items():
            manifest[key].extend(items)
        failures.extend(errors)
    exclude_conflicts(manifest, failures)
    return manifest


def validate_manifest(manifest):
    if not isinstance(manifest, dict):
        raise ValueError("scan must be an object")
    if not all(isinstance(manifest.get(key), list) for key in ("files", *DECLARATIONS.values())):
        raise ValueError("invalid scan manifest arrays")
    files = manifest["files"]
    if not all(plugin_filename(file) for file in files) or len(set(files)) != len(files):
        raise ValueError("invalid or duplicate plugin filename")
    files = set(files)
    for key in DECLARATIONS.values():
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
                    valid = valid and entry.keys() == {"file", "handler"}
                    identity = file, handler
            if not valid or file not in files or identity in seen:
                raise ValueError(f"invalid or duplicate {key} entry")
            seen.add(identity)
    return manifest
