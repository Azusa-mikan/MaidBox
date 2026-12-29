"""Freeze public signatures/declarations from already available upstream sources."""

import argparse
import ast
import json
import re
from pathlib import Path

FUNCTION = (ast.FunctionDef, ast.AsyncFunctionDef)
OBJECT_FILES = {
    'Message': 'messages_and_media/message.py',
    'Chat': 'user_and_chats/chat.py',
    'User': 'user_and_chats/user.py',
}


def parse(path):
    return ast.parse(path.read_text(encoding='utf-8'), filename=str(path))


def annotation(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        try:
            node = ast.parse(node.value, mode='eval').body
        except SyntaxError:
            return node.value
    return None if node is None else ast.unparse(node)


def parameters(args, *, receiver=True):
    positional = args.posonlyargs + args.args
    defaults = [None] * (len(positional) - len(args.defaults)) + args.defaults
    rows = []

    def append(arg, kind, default=None):
        rows.append([arg.arg, kind, ast.unparse(default) if default is not None else None,
                     annotation(arg.annotation)])

    for i, (arg, default) in enumerate(zip(positional, defaults, strict=True)):
        append(arg, 'posonly' if i < len(args.posonlyargs) else 'pos', default)
    if args.vararg:
        append(args.vararg, 'vararg')
    for arg, default in zip(args.kwonlyargs, args.kw_defaults, strict=True):
        append(arg, 'kwonly', default)
    if args.kwarg:
        append(args.kwarg, 'kwarg')
    return rows[1:] if not receiver else rows


def signature(node, *, receiver=False):
    yields = any(isinstance(item, (ast.Yield, ast.YieldFrom)) for item in ast.walk(node))
    mode = ('async_iterator' if yields else 'async') if isinstance(node, ast.AsyncFunctionDef) else 'sync'
    return {'params': parameters(node.args, receiver=receiver), 'return': annotation(node.returns), 'mode': mode}


def members(body):
    return {item.name: item for item in body if isinstance(item, FUNCTION)}


def class_body(tree, name):
    return next(node.body for node in tree.body if isinstance(node, ast.ClassDef) and node.name == name)


def pyrogram(path, matrix):
    methods = {}
    group_init = parse(path / 'methods/__init__.py')
    group_imports = {n.module: n.names[0].name for n in group_init.body if isinstance(n, ast.ImportFrom) and n.level == 1}
    if group_imports.keys() != matrix['groupPy'].keys():
        raise ValueError('Methods module and matrix contain different groups')
    for group, class_name in group_imports.items():
        tree = parse(path / f'methods/{group}/__init__.py')
        base_class = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == class_name)
        parents = {n.id for n in base_class.bases if isinstance(n, ast.Name)}
        composed = {n.module for n in tree.body if isinstance(n, ast.ImportFrom) and n.level == 1
                    and parents & {a.asname or a.name for a in n.names}}
        if composed != set(matrix['groupPy'][group]):
            raise ValueError(f'{group}: upstream composed methods differ from matrix: {sorted(composed ^ set(matrix["groupPy"][group]))}')
    routes = {}
    for tier, mapping in matrix['tMap'].items():
        for calls, names in mapping.items():
            for name in names.split():
                routes.setdefault(name, []).append([tier, calls.split()])
    if len(routes) != 122:
        raise ValueError(f'expected 122 core names, got {len(routes)}')
    for group, names in matrix['groupPy'].items():
        for name in names:
            file = f'methods/{group}/{name}.py'
            tree = parse(path / file)
            fn = next(n for n in ast.walk(tree) if isinstance(n, FUNCTION) and n.name == name)
            if name in methods:
                raise ValueError(f'duplicate upstream method {name}')
            methods[name] = {'source': file, 'group': group, 'core_routes': routes.pop(name, []), **signature(fn)}
    if routes or len(methods) != 179:
        raise ValueError(f'incomplete 179-method matrix; unmatched routes: {sorted(routes)}')
    bindings, fields = {}, {}
    for owner, file in OBJECT_FILES.items():
        file = f'types/{file}'
        body = class_body(parse(path / file), owner)
        functions = members(body)
        for name, fn in functions.items():
            if name.startswith('_') or any(isinstance(d, ast.Name) and d.id == 'property' for d in fn.decorator_list):
                continue
            calls = sorted({n.func.attr for n in ast.walk(fn) if isinstance(n, ast.Call)
                            and isinstance(n.func, ast.Attribute) and isinstance(n.func.value, ast.Attribute)
                            and n.func.value.attr == '_client' and n.func.attr in methods})
            if owner == 'Message' and name == 'copy':
                calls = ['copy_message', *calls]
            bindings[f'{owner}.{name}'] = {'source': file, 'delegates': calls, **signature(fn)}
        for node in body:
            if isinstance(node, ast.Assign) and isinstance(node.value, ast.Name) and node.value.id in functions:
                for target in node.targets:
                    if isinstance(target, ast.Name) and not target.id.startswith('_'):
                        bindings[f'{owner}.{target.id}'] = {'source': file, 'alias': f'{owner}.{node.value.id}',
                                                          **signature(functions[node.value.id])}
        for name, _, default, hint in parameters(functions['__init__'].args, receiver=False):
            fields[f'{owner}.{name}'] = {'source': file, 'annotation': hint, 'default': default}
        for name, fn in functions.items():
            if not name.startswith('_') and any(isinstance(d, ast.Name) and d.id == 'property' for d in fn.decorator_list):
                fields[f'{owner}.{name}'] = {'source': file, 'annotation': annotation(fn.returns), 'property': True}
    if len(bindings) < 56:
        raise ValueError('incomplete upstream bound methods')
    filters = {}
    for node in parse(path / 'filters.py').body:
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Name) and node.value.func.id == 'create':
            filters[node.targets[0].id] = {'source': 'filters.py'}
        elif isinstance(node, FUNCTION) and node.name in {'command', 'create', 'regex'}:
            filters[node.name] = {'source': 'filters.py', **signature(node, receiver=True)}
        elif isinstance(node, ast.ClassDef) and node.name in {'chat', 'user'}:
            filters[node.name] = {'source': 'filters.py', **signature(members(node.body)['__init__'])}
    error_map = next(ast.literal_eval(n.value) for n in parse(path / 'errors/exceptions/all.py').body
                     if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == 'exceptions' for t in n.targets))
    errors = {}
    for code, group in error_map.items():
        for reason, name in group.items():
            errors[f'{code}:{reason}'] = name
    return {'methods': methods, 'bindings': bindings, 'fields': fields, 'filters': filters, 'errors': errors}


def native_api(path):
    text = path.read_text(encoding='utf-8')
    interfaces = {name: body for name, body in re.findall(r'^  export interface (\w+) \{\n(.*?)^  \}', text, re.M | re.S)}
    requests = dict(re.findall(r'^    "([\w.]+)": \{ _: "\1" \}(?: & ReadonlyInput<(\w+)>)?;$', interfaces['RawRequestMap'], re.M))
    results = dict(re.findall(r'^    "([\w.]+)": ([^;]+);$', interfaces['RawResultMap'], re.M))
    if (not requests or requests.keys() != results.keys()
            or len(requests) != len(re.findall(r'^    "', interfaces['RawRequestMap'], re.M))
            or len(results) != len(re.findall(r'^    "', interfaces['RawResultMap'], re.M))):
        raise ValueError(f'Raw maps disagree: request-only={sorted(requests.keys() - results.keys())}, result-only={sorted(results.keys() - requests.keys())}')
    return {name: {'result': results[name], 'fields': sorted([list(field) for field in re.findall(
        r'^    (\w+)(\??): ([^;]+);$', interfaces[param_type] if param_type else '', re.M)])}
        for name, param_type in requests.items()}


def dump_rows(sections):
    # One reviewable line per inventory item; no source bodies copied.
    return '{\n' + ',\n'.join('  ' + json.dumps(section) + ': {\n' + ',\n'.join(
        f'    {json.dumps(key)}: {json.dumps(row, ensure_ascii=False, sort_keys=True)}'
        for key, row in sorted(rows.items())) + '\n  }' for section, rows in sections.items()) + '\n}\n'


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--pyrogram', type=Path, required=True, help='Pyrogram package directory')
    cli.add_argument('--matrix', type=Path, required=True, help='local copy of the reviewed 179/122 input matrix')
    cli.add_argument('--teleproto-api', type=Path, required=True, help='Teleproto tl/generated/api.d.ts')
    cli.add_argument('--out', type=Path, required=True)
    args = cli.parse_args()
    rows = pyrogram(args.pyrogram, json.loads(args.matrix.read_text(encoding='utf-8')))
    rows['raw_requests'] = native_api(args.teleproto_api)
    args.out.write_text(dump_rows(rows), encoding='utf-8')


if __name__ == '__main__':
    main()
