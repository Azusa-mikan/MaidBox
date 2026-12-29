"""Read-only, offline release coverage reconciliation. See maintainers/coverage.md."""

import argparse
import ast
import hashlib
import json
import keyword
import re
import sys
from collections import Counter
from functools import cached_property
from pathlib import Path

# The auditor does not modify the checkout even when launched without -B.
sys.dont_write_bytecode = True
from snapshot import FUNCTION, annotation, members, native_api, parameters, signature

ROOT = Path(__file__).resolve().parents[2]
DATA = Path(__file__).resolve().parent
DISPATCH = 'host/methods.ts'
SCHEMA = 'tools/methods.schema.json'
RAW_MANIFEST = 'tools/raw.coverage.json'
RAW_SCHEMA = 'telebox/_schema.py'
RAW_HOST = 'host/generated.ts'
RAW_STUB = 'telebox/_raw.pyi'
RAW_TABLES = ('RAW_REQUESTS', 'RAW_INPUTS', 'RAW_OUTPUTS')
OWNERS = {'Client', 'Message', 'Chat', 'User', 'Conversation'}
ADAPTERS = {'accounts', 'chats', 'messages', 'media', 'api'}


def parse_json(text, origin):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError(f'{origin}: duplicate key')
        return result
    return json.loads(text, object_pairs_hook=unique)


def read_json(path):
    return parse_json(path.read_text(encoding='utf-8'), path.name)


def fields(body):
    for node in body:
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            yield node.target.id, annotation(node.annotation)
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    if target.id == '__slots__' and isinstance(node.value, (ast.Tuple, ast.List)):
                        for item in node.value.elts:
                            if isinstance(item, ast.Constant) and isinstance(item.value, str):
                                yield item.value, None
                    else:
                        yield target.id, None
        if isinstance(node, (ast.ClassDef, *FUNCTION)):
            yield node.name, annotation(node.returns) if isinstance(node, FUNCTION) else None


def python_literals(tree):
    result = {}
    for node in tree.body if tree else ():
        if not isinstance(node, (ast.Assign, ast.AnnAssign)):
            continue
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        for target in targets:
            if not isinstance(target, ast.Name) or target.id not in RAW_TABLES:
                continue
            value = node.value
            if isinstance(value, ast.Dict):
                result[target.id] = ast.literal_eval(value)
            elif (isinstance(value, ast.Call) and isinstance(value.func, ast.Attribute) and value.func.attr == 'loads'
                  and isinstance(value.func.value, ast.Name) and value.func.value.id == 'json'
                  and not value.keywords and len(value.args) == 1 and isinstance(value.args[0], ast.Constant)
                  and isinstance(value.args[0].value, str)):
                table = parse_json(value.args[0].value, target.id)
                if not isinstance(table, dict):
                    raise ValueError(f'{target.id}: expected a JSON object')
                result[target.id] = table
    return result


def runtime_statements(body):
    for node in body:
        if isinstance(node, ast.If) and isinstance(node.test, ast.Name) and node.test.id == 'TYPE_CHECKING':
            yield from runtime_statements(node.orelse)
        elif not isinstance(node, ast.AnnAssign) or node.value is not None:
            yield node


def has_lazy_export(body, name):
    getter = next((node for node in body if isinstance(node, ast.FunctionDef) and node.name == '__getattr__'), None)
    if getter is None or not (args := getter.args.posonlyargs + getter.args.args):
        return False
    for node in getter.body:
        if not isinstance(node, ast.If) or not isinstance(test := node.test, ast.Compare) or len(test.ops) != 1:
            continue
        if not (isinstance(test.left, ast.Name) and test.left.id == args[0].arg and isinstance(test.ops[0], ast.Eq)
                and isinstance(test.comparators[0], ast.Constant) and test.comparators[0].value == name):
            continue
        returned = next((statement.value for statement in node.body if isinstance(statement, ast.Return)), None)
        if isinstance(returned, ast.Call) and isinstance(returned.func, ast.Name):
            return any(isinstance(factory, ast.FunctionDef) and factory.name == returned.func.id and meaningful(factory)
                       for factory in body)
    return False


def ts_raw_maps(text):
    maps = {}
    for name, block in re.findall(r'^export const (RAW_\w+)(?::[^=\n]+)?\s*=\s*\{\n(.*?)^\}', text, re.M | re.S):
        maps[name] = {json.loads(key): json.loads(value.split(', ctor: ', 1)[0] + '}' if ', ctor: ' in value else value)
                      for key, value in re.findall(r'^\s*("[\w.]+"): (.*),$', block, re.M)}
    return maps


def ts_imports(text, module, name):
    for names in re.findall(rf'''^import\s*\{{([^}}]*)\}}\s*from\s*['"]\./{re.escape(module)}['"]''', text, re.M):
        if name in {item.strip() for item in names.split(',')}:
            return True
    return False


def ts_export_body(text, name):
    # These maintained adapters use top-level exported functions with a column-zero closing brace.
    match = re.search(rf'^export\s+(?:async\s+)?function\s+{re.escape(name)}\b[^\n]*\n(.*?)^\}}', text, re.M | re.S)
    return match[1] if match else ''


def module_values(tree):
    return {target.id: node.value for node in tree.body if isinstance(node, ast.Assign)
            for target in node.targets if isinstance(target, ast.Name)} if tree else {}


def py_string_set(node):
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in {'set', 'frozenset'}
            and len(node.args) == 1 and not node.keywords):
        node = node.args[0]
    if isinstance(node, (ast.Set, ast.Tuple, ast.List)):
        return {item.value for item in node.elts if isinstance(item, ast.Constant) and isinstance(item.value, str)}
    return set()


def route_facts(stages):
    return ([file for file, detail, matched in stages if matched],
            [f'{file}: {detail}' for file, detail, matched in stages if not matched])


def raw_stubs(tree):
    if not tree:
        return {}
    functions = next((n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == 'functions'), None)
    if functions is None:
        return {}

    def visit(body, prefix=''):
        for n in body:
            if not isinstance(n, ast.ClassDef):
                continue
            name = prefix + n.name[:1].lower() + n.name[1:]
            init = members(n.body).get('__init__')
            if init and n.bases:
                yield name, {'params': parameters(init.args, receiver=False), 'result': ast.unparse(n.bases[0])}
            else:
                yield from visit(n.body, name + '.')
    return dict(visit(functions.body))


def meaningful(node):
    statements = [stmt for stmt in node.body if not (isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant))]
    return bool(statements) and not all(isinstance(stmt, (ast.Pass, ast.Raise)) for stmt in statements)


def base_name(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Subscript):
        return base_name(node.value)
    return None


def snake(name):
    name = re.sub(r'(?<!^)(?=[A-Z])', '_', name).lower()
    return name + '_' if keyword.iskeyword(name) else name


def clean_native_type(type_):
    type_ = type_.replace('Api.', '').replace('ReadonlyArray<', 'Array<')
    type_ = re.sub(r'^Array<([^<>]+)>$', r'\1[]', type_)
    return re.sub(r'\b(Type\w+)In(?=\[|$)', r'\1', ' '.join(type_.split()))


def raw_type(name, vector):
    primitive = {'int', 'long', 'int128', 'int256', 'double', 'string', 'Bool', 'true', 'bytes', 'X'}
    if name == 'true':
        name = 'boolean'
    elif name not in primitive:
        head, dot, tail = name.rpartition('.')
        name = f'{head}{dot}Type{tail}'
    return name + ('[]' if vector else '')


def raw_hint(kind, vector, *, input_type=False):
    primitive = {'int': 'int', 'long': 'int', 'int128': 'int', 'int256': 'int', 'double': 'float',
                 'string': 'str', 'Bool': 'bool', 'true': 'Literal[True]', 'bytes': 'bytes'}
    if not input_type and kind in {'Message', 'User', 'Chat'}:
        hint = f'{kind} | None'
    else:
        hint = primitive.get(kind) or ('_In_' if input_type else '_Out_') + kind.replace('.', '_')
    return f'{"Sequence" if input_type else "list"}[{hint}]' if vector else hint


def raw_wire_matches(runtime, declaration):
    return all(json.dumps(runtime.get(key)) == json.dumps(declaration.get(key))
               for key in ('name', 'result', 'vector', 'fields', 'groups'))


class Sources:
    def __init__(self, root):
        self.root = root
        self.cache = {}
        self.trees = {}
        self.errors = {}

    def text(self, key):
        if key not in self.cache:
            file = self.root / key
            self.cache[key] = file.read_text(encoding='utf-8') if file.is_file() and file.resolve().is_relative_to(self.root) else ''
        return self.cache[key]

    def tree(self, key):
        if key not in self.trees:
            text = self.text(key)
            try:
                self.trees[key] = ast.parse(text, filename=key) if text else None
            except SyntaxError as error:
                self.errors[key] = f'{error.msg} at line {error.lineno}'
                self.trees[key] = None
        return self.trees[key]

    @cached_property
    def classes(self):
        result = {}
        for path in sorted((self.root / 'telebox').rglob('*.py')):
            file = path.relative_to(self.root).as_posix()
            tree = self.tree(file)
            if tree:
                for node in tree.body:
                    if isinstance(node, ast.ClassDef):
                        result.setdefault(node.name, []).append((file, node))
        return result

    def owner_classes(self, owner):
        if owner == 'Conversation':
            return [(file, node) for file, node in self.classes.get(owner, ()) if file == 'telebox/_conversation.py']
        if owner in OWNERS:
            return [(file, node) for file, node in self.classes.get(owner, ()) if file == 'telebox/_sdk.py']
        return self.classes.get(owner, ())

    def class_chain(self, owner, seen=None):
        if seen is None:
            seen = set()
        for file, node in self.owner_classes(owner):
            key = file, node.name
            if key not in seen:
                seen.add(key)
                yield file, node
                for base in node.bases:
                    yield from self.class_chain(base_name(base), seen)

    def method(self, qualified):
        owner, name = qualified.split('.', 1)
        for file, node in self.class_chain(owner):
            funcs = members(node.body)
            aliases = {t.id: a.value.id for a in node.body if isinstance(a, ast.Assign) and isinstance(a.value, ast.Name)
                       for t in a.targets if isinstance(t, ast.Name)}
            if name in funcs or name in aliases:
                return file, funcs.get(name) or funcs.get(aliases[name])
        return None, None

    def field(self, qualified):
        owner, name = qualified.split('.', 1)
        for file, node in self.class_chain(owner):
            declared = dict(fields(node.body))
            if name in declared:
                return file, declared[name]
            for fn in (n for n in node.body if isinstance(n, FUNCTION) and n.name in {'__init__', '_from_snapshot', '_from_wire'}):
                for child in ast.walk(fn):
                    if isinstance(child, (ast.Assign, ast.AnnAssign)):
                        lhs = child.targets if isinstance(child, ast.Assign) else [child.target]
                        for target in lhs:
                            if any(isinstance(a, ast.Attribute) and a.attr == name for a in ast.walk(target)):
                                return file, annotation(child.annotation) if isinstance(child, ast.AnnAssign) else None
        return None, None

    def module_symbol(self, path, name, seen=None):
        seen = set() if seen is None else seen
        if (path, name) in seen:
            return None
        seen.add((path, name))
        tree = self.tree(path)
        if not tree:
            return None
        body = tuple(runtime_statements(tree.body))
        if any(symbol == name for symbol, _ in fields(body)):
            return path
        if has_lazy_export(body, name):
            return path
        for node in body:
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                for alias in node.names:
                    if (alias.asname or alias.name) != name:
                        continue
                    if isinstance(node, ast.ImportFrom) and node.level:
                        parent = Path(path).parents[node.level - 1]
                        module = parent.joinpath(*(node.module or alias.name).split('.'))
                        if not node.module:
                            return next((file.as_posix() for file in (module.with_suffix('.py'), module / '__init__.py')
                                         if self.text(file.as_posix())), None)
                        return (self.module_symbol(module.with_suffix('.py').as_posix(), alias.name, seen)
                                or self.module_symbol((module / '__init__.py').as_posix(), alias.name, seen))
                    return path
        return None

    @cached_property
    def audited_sources(self):
        return [p.relative_to(self.root).as_posix() for folder, suffix in (('host', '*.ts'), ('telebox', '*.py'))
                for p in sorted((self.root / folder).rglob(suffix))]

    def literal_locations(self, value):
        expected = re.compile(rf'''['"`]{re.escape(value)}['"`]''')
        return [file for file in self.audited_sources if expected.search(self.text(file))]

    @cached_property
    def raw_maps(self):
        return ts_raw_maps(self.text(RAW_HOST))

    @cached_property
    def raw_python(self):
        return python_literals(self.tree(RAW_SCHEMA))

    def raw_invoke_route(self):
        api_path, codec_path, raw_path = 'host/api.ts', 'host/codec.ts', 'telebox/_raw.py'
        api, codec = self.text(api_path), self.text(codec_path)
        handle, invoke = ts_export_body(api, 'handleCall'), ts_export_body(codec, 'invoke')
        return route_facts([
            (raw_path, 'missing Python Raw encoder/decoder',
             all(self.module_symbol(raw_path, name) for name in ('encode_request', 'decode_result'))),
            (RAW_SCHEMA, 'missing Python request allowlist', bool(self.raw_python.get('RAW_REQUESTS'))),
            (api_path, 'missing client invoke branch or dispatch to ./codec',
             ts_imports(api, 'codec', 'invoke') and re.search(r'''method\s*===\s*['"]invoke['"]''', handle)
             and re.search(r'''keys\(p,\s*\[['"]request['"]\]\)''', handle)
             and re.search(r'\binvoke\(p\.request,\s*scope\)', handle)),
            (codec_path, 'missing guarded Raw allowlist lookup or native invocation',
             ts_imports(codec, 'generated', 'RAW_REQUESTS') and re.search(r'\bown\(RAW_REQUESTS,\s*tag\)', invoke)
             and 'RAW_REQUESTS[tag]' in invoke and all(call in invoke for call in ('construct(', 'invokeNative(', 'rawResult('))),
            (RAW_HOST, 'missing host request allowlist', bool(self.raw_maps.get('RAW_REQUESTS'))),
        ])

    @cached_property
    def telegram_updates(self):
        declarations = module_values(self.tree('telebox/_plugin_handlers.py'))
        prefix = declarations.get('TELEGRAM_EVENT_PREFIX')
        return getattr(prefix, 'value', None), py_string_set(declarations.get('TELEGRAM_UPDATES'))

    def update_route(self, name):
        prefix, topics = self.telegram_updates
        manifest = self.text('host/manifest.ts')
        known = re.search(r'^const updateNames\s*=\s*\[([^\]]*)\]', manifest, re.M)
        manifest_names = set(re.findall(r'''['"](\w+)['"]''', known[1])) if known else set()
        codec_path = 'host/codec.ts'
        codec = self.text(codec_path)
        projection = ts_export_body(codec, 'snapshotUpdate')
        allowed_types = {rule['name'] for rule in self.raw_maps.get('RAW_OUTPUTS', {}).values() if rule.get('result') == 'Update'}
        if name != 'raw_update':
            classify = ts_export_body(codec, 'updateName')
            matched = re.search(rf'''if\s*\(([^;]+?)\)\s*return\s*['"]{re.escape(name)}['"]\s*;''', classify)
            variants = set(re.findall(r'\binstanceof\s+Api\.(\w+)', matched[1])) if matched else set()
            allowed_types &= variants
        _, subscription = self.method('_Plugins.on')
        _, receive = self.method('Runtime._dispatch_update')
        lexemes = {item.id for item in ast.walk(subscription) if isinstance(item, ast.Name)} if subscription else set()
        calls = {item.func.id for item in ast.walk(receive) if isinstance(item, ast.Call) and isinstance(item.func, ast.Name)} if receive else set()
        return route_facts([
            ('telebox/_plugin_handlers.py', 'event absent from the Telegram prefix/name declarations', prefix == 'telegram.' and name in topics),
            ('telebox/_registry.py', 'missing subscription validation against Telegram event declarations',
             {'TELEGRAM_EVENT_PREFIX', 'TELEGRAM_UPDATES'} <= lexemes),
            ('host/manifest.ts', 'event absent from host manifest', name in manifest_names),
            ('host/supervisor.ts', 'missing host update subscription dispatch',
             'this.host.updates(' in self.text('host/supervisor.ts')),
            ('host/worker.ts', 'missing worker projection call',
             'this.options.api.snapshotUpdate(' in self.text('host/worker.ts')),
            ('host/api.ts', 'missing adapter exports for update projection and classification',
             all(self.handler_path(symbol, 'host/api.ts') == codec_path for symbol in ('snapshotUpdate', 'updateName'))),
            (codec_path, 'missing safe Update projection/classifier',
             re.search(r'''rawResult\([^,]+,\s*['"]Update['"]''', projection) and 'updateName(' in projection),
            (RAW_HOST, 'no allowlisted Update type for this event', bool(allowed_types)),
            ('telebox/_runtime.py', 'missing Python Raw update decode/dispatch', '_decode' in calls),
        ])

    def digest(self):
        # Only maintained source, fixtures and build files; never scan installed user plugins, environments or sessions.
        paths = {p for folder in ('telebox', 'host', 'tools', 'tests', 'reference') for p in (self.root / folder).rglob('*')
                 if p.suffix in {'.py', '.pyi', '.ts', '.mts', '.mjs', '.cjs', '.json', '.md'} and p.is_file()
                 and not p.is_symlink() and p.resolve().is_relative_to(self.root)}
        paths |= {self.root / name for name in ('pyproject.toml', 'package.json', 'uv.lock', 'pnpm-lock.yaml',
                                               'tsconfig.json', 'README.md', 'README.en.md') if (self.root / name).is_file()
                  and not (self.root / name).is_symlink()}
        checksum = hashlib.sha256()
        for path in sorted(paths):
            checksum.update(path.relative_to(self.root).as_posix().encode() + b'\0')
            checksum.update(hashlib.sha256(path.read_bytes()).digest())
        # --root can point to another checkout or a test fixture. The controlling baseline is still this tool's data.
        for name in ('matrix.json', 'native-families.json', 'policy.json', 'samples.json', 'upstream.json'):
            path = DATA / name
            if path not in paths:
                checksum.update(name.encode() + b'\0' + hashlib.sha256(path.read_bytes()).digest())
        return checksum.hexdigest()

    @cached_property
    def dispatch(self):
        return self.text(DISPATCH)

    @cached_property
    def definitions(self):
        if not self.text(SCHEMA):
            return {}
        contract = read_json(self.root / SCHEMA)
        definitions = contract.get('methods', {}).copy()
        for native, row in contract.get('native', {}).items():
            name = row.get('name', snake(native.rsplit('.', 1)[-1]))
            if name in definitions:
                raise ValueError(f'duplicate method definition: {name}')
            definitions[name] = {**row, 'native': native}
        return definitions

    @cached_property
    def dispatch_entries(self):
        return dict(re.findall(r'^\s+(\w+):\s*\[\s*(?:\(\)\s*=>\s*)?(\w+(?:\.\w+)?)\s*,', self.dispatch, re.M))

    def handler_path(self, name, file, seen=None):
        seen = set() if seen is None else seen
        if (file, name) in seen:
            return None
        seen.add((file, name))
        text = self.text(file)
        if re.search(rf'^export\s+(?:(?:async\s+)?function|const)\s+{re.escape(name)}\b', text, re.M):
            return file
        for exports, module in re.findall(r'''^export\s+(\{[\s\w,]+\}|\*)\s+from\s+['"]\./([\w-]+)['"]''', text, re.M):
            pairs = [item.strip().split(' as ') for item in exports.strip('{}').split(',')]
            origin = name if exports == '*' else next((pair[0] for pair in pairs if pair[-1] == name), None)
            if origin and (path := self.handler_path(origin, f'host/{module}.ts', seen)):
                return path
        return None


class Report:
    def __init__(self, source):
        self.source = source
        self.rows = {}
        self.problems = []

    def add(self, id_, group, requirement, **details):
        if id_ in self.rows:
            raise ValueError(f'duplicate capability {id_}')
        status = details.pop('implementation', 'review_required')
        scope = details.pop('scope', 'required')
        row = {'group': group, 'scope': scope, 'requirement': requirement, 'implementation': status, **details}
        if scope == 'required':
            row['evidence_required'] = ['behavior']
        self.rows[id_] = row
        return row

    def function(self, id_, group, requirement, expected=None, *, scope='required'):
        source = self.source
        file, node = source.method(id_)
        facts = [f'{file}:{node.lineno}'] if node else []
        implemented = bool(node and meaningful(node))
        issues = []
        owner, name = id_.split('.', 1)
        if owner == 'Client' and group in {'core', 'additional'} and name != 'invoke':
            definition = source.definitions.get(name, {})
            domain = definition.get('domain')
            if name == 'stop_transmission':
                implemented &= bool(definition.get('localCall')) and name not in source.dispatch_entries
                if definition.get('localCall'):
                    facts.append(SCHEMA)
            elif definition.get('native'):
                local = f'native_{name}'
                dispatched = source.dispatch_entries.get(name) == local
                generated = bool(re.search(rf'^(?:async\s+)?function\s+{local}\b|^const\s+{local}\s*=', source.dispatch, re.M))
                implemented &= dispatched and generated
                facts += [SCHEMA] + ([DISPATCH] if dispatched and generated else [])
            else:
                native = source.handler_path(name, f'host/{domain}.ts') if domain in ADAPTERS else None
                dispatched = domain in ADAPTERS and source.dispatch_entries.get(name) == f'{domain}.{name}'
                facts += ([SCHEMA] if definition else []) + ([DISPATCH] if dispatched else []) + ([native] if native else [])
                implemented &= bool(native and dispatched)
        elif id_ == 'Client.invoke':
            host_facts, issues = source.raw_invoke_route()
            implemented &= not issues
            facts += host_facts
        row = self.add(id_, group, requirement, scope=scope, implementation='present' if implemented else 'missing',
                       locations=facts, expected=expected, issues=issues)
        if scope == 'required':
            row['evidence_required'].append('result')
        if node:
            actual = signature(node)
            row['actual'] = actual
            if expected:
                pairs = {
                    'parameters': ([p[:2] for p in expected['params']], [p[:2] for p in actual['params']]),
                    'defaults': ({p[0]: p[2] for p in expected['params']}, {p[0]: p[2] for p in actual['params']}),
                    'parameter_types': ({p[0]: p[3] for p in expected['params']}, {p[0]: p[3] for p in actual['params']}),
                    'call_mode': (expected['mode'], actual['mode']),
                    'return_annotation': (expected['return'], actual['return']),
                }
                row['comparison'] = {key: 'matches' if left == right else 'unspecified' if left is None else 'differs'
                                     for key, (left, right) in pairs.items()}
                if scope == 'required' and 'differs' in row['comparison'].values():
                    row['evidence_required'].append('compatibility')
        return row

    def field(self, id_, group, requirement, expected=None, *, scope='required'):
        file, hint = self.source.field(id_)
        self.add(f'field.{id_}', group, requirement, scope=scope, implementation='present' if file else 'missing',
                 locations=[file] if file else [], expected=expected, annotation=hint)

    def links(self, ids):
        for dep in ids:
            if dep not in self.rows:
                raise ValueError(f'unknown capability reference: {dep}')
            if self.rows[dep]['scope'] != 'required':
                raise ValueError(f'acceptance depends on non-required capability: {dep}')
        return ids


def reconcile_python(report, baseline, policy):
    source = report.source
    required = policy['required_errors']
    for name, item in baseline['methods'].items():
        group = 'core' if item['core_routes'] else 'additional' if name in policy['additional'] else 'upstream_exclusion'
        note = (policy['additional'].get(name) if group == 'additional' else
                '按上游签名验证位置参数、默认值和结果；校验宿主实际调用、错误传播和适用账号。' if group == 'core' else
                policy['method_exceptions'].get(name, policy['series'].get(item['group'])))
        if not note:
            raise ValueError(f'no disposition for {name}')
        row = report.function(f'Client.{name}', group, note, item, scope='excluded' if group == 'upstream_exclusion' else 'required')
        if row['scope'] == 'excluded' and row['locations']:
            report.problems.append(f'out-of-scope method exposed: Client.{name}')
    expected_dispatch = {name for name, item in baseline['methods'].items() if item['core_routes'] or name in policy['additional']}
    expected_dispatch -= {'invoke', 'stop_transmission'}
    for name in sorted(source.dispatch_entries.keys() - expected_dispatch):
        report.problems.append(f'dispatch entry not covered by independent baseline: {name}')
    for name, item in baseline['bindings'].items():
        note = policy['binding_exceptions'].get(name)
        row = report.function(name, 'binding', note or '按绑定对象补参并保持 API、返回类型与引用生命周期。', item,
                              scope='excluded' if note else 'required')
        if note and row['locations']:
            report.problems.append(f'out-of-scope binding exposed: {name}')
    upstream_fields = baseline['fields']
    extra_fields = policy['extra_fields']
    supporting_fields = policy['supporting_fields']
    field_exceptions = policy['field_exceptions']
    for name in sorted(upstream_fields.keys() | extra_fields.keys() | supporting_fields.keys()):
        item = upstream_fields.get(name)
        extra, supporting = extra_fields.get(name), supporting_fields.get(name)
        excluded = field_exceptions.get(name)
        if excluded and (extra or supporting):
            raise ValueError(f'field is both required and excluded: {name}')
        common = '从适用的快照取得正确值、类型、可空性；访问不得触发 IPC。' if item is not None else None
        group = 'field' if item is not None else 'extra_field' if extra else 'supporting_field'
        note = excluded or ' '.join(part for part in (common, extra, supporting) if part)
        report.field(name, group, note, item, scope='excluded' if excluded else 'required')
    for name, note in policy['extras'].items():
        report.function(name, 'extra_binding', note)
    for name, item in baseline['filters'].items():
        path = source.module_symbol('telebox/filters.py', name)
        report.add(f'filter.{name}', 'filter', '核对匹配范围、否定和短路；不得意外接收其他事件。',
                   implementation='present' if path else 'missing', locations=[path] if path else [], expected=item)
    for name, item in policy['events'].items():
        upstream, note, *excluded = item
        routed = not excluded and name not in {'new_message', 'edited_message'}
        locations, issues = source.update_route(name) if routed else (['host/supervisor.ts', 'telebox/_runtime.py'], [])
        state = ('missing' if issues else 'present') if routed else 'review_required'
        report.add(f'event.{name}', 'event', note, scope='excluded' if excluded else 'required', implementation=state,
                   plugin_event=f'telegram.{name}' if routed else None,
                   related_upstream=f'Client.{upstream}', locations=locations, issues=issues)
    for name, (location, note) in policy['framework'].items():
        path, _, symbol = location.partition(':')
        resolved = source.module_symbol(path, symbol) if path else None
        state = 'review_required' if not path else 'present' if resolved else 'missing'
        locations = [str(resolved) + ':' + symbol] if resolved else ([location] if location else [])
        report.add(f'framework.{name}', 'framework', note, implementation=state, locations=locations)
    manifest_path = source.root / RAW_MANIFEST
    manifest = read_json(manifest_path) if source.text(RAW_MANIFEST) else {}
    declared_errors = manifest.get('errors', {})
    upstream_errors = {}
    for reason, name in baseline['errors'].items():
        upstream_errors.setdefault(name, []).append(reason)
    for name in sorted(upstream_errors.keys() | required.keys() | set(declared_errors.values())):
        declared = sorted(key for key, cls in declared_errors.items() if cls == name)
        target = name in required or bool(declared)
        note = required.get(name, '校验 RPC reason→Python 类型映射、父类和上下文。' if target else
                            '上游目录项未声明专用映射；未知错误仍须走通用 RPCError，不记为已兼容。')
        report.add(f'error.{name}', 'error', note, scope='required' if target else 'unclaimed',
                   upstream_reasons=upstream_errors.get(name, []), declared_patterns=declared,
                   implementation='present' if source.module_symbol('telebox/errors.py', name) else 'missing', locations=['telebox/errors.py'])
    for code, note in policy.get('bridge_errors', {}).items():
        locations = source.literal_locations(code)
        report.add(f'bridge_error.{code}', 'bridge_error', note, implementation='present' if locations else 'missing', locations=locations)
    return manifest


def reconcile_raw(report, baseline, manifest, versions, native_changes):
    source = report.source
    requests = manifest.get('requests', {})
    py = source.raw_python
    ts = source.raw_maps
    stubs = raw_stubs(source.tree(RAW_STUB))
    allowed = {name for name, rule in requests.items() if rule.get('status') == 'allowed'}
    issues = []
    for section in RAW_TABLES:
        python_map = py.get(section, {})
        host_map = ts.get(section, {})
        manifest_map = requests if section == 'RAW_REQUESTS' else manifest.get(section.removeprefix('RAW_').lower(), {})
        if section == 'RAW_REQUESTS':
            declared = allowed
        else:
            declared = {name for name, rule in manifest_map.items() if rule.get('status', 'allowed') == 'allowed'}
        if not python_map or python_map.keys() != declared:
            issues.append(f'{section}: manifest/runtime key mismatch: {sorted(python_map.keys() ^ declared)}')
        if json.dumps(python_map, sort_keys=True) != json.dumps(host_map, sort_keys=True):
            issues.append(f'{section}: Python/TS rule mismatch')
    if set(stubs) != allowed:
        issues.append(f'Raw request stubs vs allowlist: {sorted(set(stubs) ^ allowed)}')
    if not manifest or (manifest.get('teleprotoVersion'), manifest.get('schemaLayer')) != (versions['teleproto'], versions['layer']):
        issues.append('missing/drifted Raw manifest version or layer')
    if baseline.keys() != requests.keys():
        issues.append(f'Raw inventory drift: {len(baseline.keys() - requests.keys())} missing, '
                      f'{len(requests.keys() - baseline.keys())} unknown; see request rows')
    report.add('raw.inventory', 'raw_inventory', '上游全集与允许/排除逐项对账；验证拒绝安全边界和升级差异。',
               implementation='missing' if issues or any(native_changes.values()) else 'present', issues=issues,
               locations=[RAW_MANIFEST, RAW_SCHEMA, RAW_HOST, RAW_STUB])
    for name in sorted(baseline.keys() | requests.keys()):
        expected, rule = baseline.get(name), requests.get(name, {})
        status = rule.get('status')
        reason = rule.get('reason', '')
        excluded = status == 'excluded' and isinstance(reason, str) and bool(reason.strip())
        problems = []
        runtime = py.get('RAW_REQUESTS', {}).get(name)
        stub = stubs.get(name)
        if status not in {'allowed', 'excluded'} or not isinstance(reason, str) or not reason.strip():
            problems.append('No request-specific allowed/excluded reason')
        if status == 'excluded' and (runtime is not None or stub is not None or name in ts.get('RAW_REQUESTS', {})):
            problems.append('Excluded request is exposed')
        if expected is None:
            problems.append('Absent from pinned upstream Raw inventory')
        elif rule:
            native_input = {key: [clean_native_type(kind), bool(optional)] for key, optional, kind in expected['fields']}
            if rule.get('declaration') != {'input': native_input, 'output': clean_native_type(expected['result'])}:
                problems.append('Manifest declaration differs from independently pinned native declaration')
        if name in allowed and expected:
            if name.startswith(('auth.', 'payments.', 'account.getPassword', 'account.updatePassword', 'account.resetPassword')):
                problems.append('Outside declared identity/funds boundary')
            if not runtime or not stub:
                problems.append('Missing runtime whitelist rule or typed constructor')
            elif not raw_wire_matches(runtime, rule):
                problems.append('Manifest vs runtime field/result shape differs')
            if runtime:
                wired = {f[0]: f[1:] for f in runtime['fields']}
                old = {key: (optional, kind) for key, optional, kind in expected['fields']}
                omitted = rule.get('omitted', {}) or {}
                if set(old) != set(wired) | set(omitted) or set(wired) & set(omitted) or not all(omitted.values()):
                    problems.append('Native fields omitted without an explicit reason or extra fields present')
                for field, (kind, vector, optional) in wired.items():
                    if field not in old or clean_native_type(old[field][1]) != raw_type(kind, vector):
                        problems.append(f'{field}: native vs bridge field type differs')
                    if field in old and bool(old[field][0]) != optional and not (field == 'randomId' and optional):
                        problems.append(f'{field}: field optionality differs')
                if raw_type(runtime['result'], runtime['vector']) != clean_native_type(expected['result']):
                    problems.append('Native vs bridge result declaration differs')
                if stub:
                    expected_params = []
                    for field, kind, vector, optional in runtime['fields']:
                        hint = raw_hint(kind, vector, input_type=True) + (' | None' if optional else '')
                        expected_params.append([snake(field), 'kwonly', '...' if optional else None, hint])
                    if expected_params != stub['params']:
                        problems.append('Typed constructor fields/optionality/annotations differ')
                    expected_result = raw_hint(runtime['result'], runtime['vector'])
                    if stub['result'] != f'Request[{expected_result}]':
                        problems.append('Raw stub result annotation differs')
        row = report.add(f'raw.{name}', 'raw_request', reason or '未对账；不能记为覆盖或确认排除。',
                         scope='excluded' if excluded and not problems else 'required', expected=expected, declaration=rule or None,
                         implementation='missing' if problems else 'not_exposed' if excluded else 'present',
                         stub=stub, issues=problems, locations=[RAW_MANIFEST, RAW_SCHEMA, RAW_HOST, RAW_STUB])
        if name in allowed:
            row['evidence_required'].append('result')
    for section in ('inputs', 'outputs'):
        for name, rule in manifest.get(section, {}).items():
            status = rule.get('status', 'allowed')
            contract = py.get(f'RAW_{section.upper()}', {}).get(name)
            reason = rule.get('reason', '')
            scope = 'excluded' if status == 'excluded' and reason and contract is None else 'required'
            valid = contract is not None and status == 'allowed' and bool(reason) and raw_wire_matches(contract, rule)
            state = 'not_exposed' if scope == 'excluded' else 'present' if valid else 'missing'
            report.add(f'raw_{section}.{name}', f'raw_{section}', reason or '校验构造、嵌套字段及作用域内的安全转换。',
                       implementation=state, scope=scope, declaration=rule, runtime=contract, locations=[RAW_MANIFEST, RAW_SCHEMA, RAW_HOST])


def evidence_for(report, evidence, digest):
    if evidence is None:
        evidence = {}
    if evidence:
        if not isinstance(evidence, dict) or 'candidate' not in evidence or set(evidence) - {'candidate', 'entries', 'batches'}:
            raise ValueError('evidence requires candidate and accepts entries and batches')
        if evidence['candidate'] != digest:
            report.problems.append('evidence belongs to a different candidate; ignored')
            evidence = {}
    entries = evidence.get('entries', {})
    batches = evidence.get('batches', [])
    if not isinstance(entries, dict) or any(not isinstance(entry, dict) for entry in entries.values()) or not isinstance(batches, list):
        raise ValueError('entries must be an object of evidence objects and batches must be an array')
    entries = {id_: entry.copy() for id_, entry in entries.items()} if batches else entries
    for batch in batches:
        if not isinstance(batch, dict) or not {'dimension', 'evidence'} <= set(batch) or not isinstance(batch['evidence'], dict):
            raise ValueError('a batch requires a dimension and an evidence object')
        dimension, fact = batch['dimension'], batch['evidence']
        if dimension not in ('behavior', 'result', 'compatibility'):
            raise ValueError(f'unknown batch evidence dimension: {dimension}')
        group = batch.get('raw_group')
        if group is not None:
            if group not in {'raw_request', 'raw_inputs', 'raw_outputs'} or 'targets' in batch or fact.get('level') != 'contract':
                raise ValueError('group-wide evidence is only for systematic Raw contract checks')
            targets = [id_ for id_, row in report.rows.items() if row['group'] == group and dimension in row.get('evidence_required', [])]
        else:
            targets = batch['targets']
        if not isinstance(targets, list) or not targets or not all(isinstance(id_, str) for id_ in targets):
            raise ValueError('an evidence batch must have at least one named target')
        for id_ in targets:
            entry = entries.setdefault(id_, {})
            if dimension in entry:
                raise ValueError(f'conflicting evidence for {id_}:{dimension}')
            entry[dimension] = fact
    for id_ in entries.keys() - report.rows.keys():
        raise ValueError(f'evidence references unknown capability: {id_}')
    for id_, row in report.rows.items():
        dimensions = row.get('evidence_required', [])
        entry = entries.get(id_, {})
        if not isinstance(entry, dict) or entry.keys() - set(dimensions):
            raise ValueError(f'evidence contains an unexpected dimension: {id_}')
        reviewed = {}
        for dimension, fact in entry.items():
            keys = {'verdict', 'reviewer', 'artifact', 'assertion'}
            if not isinstance(fact, dict) or set(fact) - {'level'} != keys or not all(isinstance(v, str) and v.strip() for v in fact.values()):
                raise ValueError(f'invalid evidence for {id_}:{dimension}')
            if fact['verdict'] not in {'pass', 'fail'} or fact.get('level', 'offline') not in {'contract', 'offline', 'live'}:
                raise ValueError(f'invalid evidence verdict or level for {id_}:{dimension}')
            if fact.get('level') == 'contract' and row['group'] not in {'raw_request', 'raw_inputs', 'raw_outputs'}:
                raise ValueError(f'contract-only evidence is limited to Raw: {id_}:{dimension}')
            reviewed[dimension] = fact
        row['evidence'] = reviewed
        behavior = reviewed.get('behavior', {})
        row['behavior_level'] = behavior.get('level', 'offline') if behavior else 'not_recorded'
        row['live_verified'] = behavior.get('level') == 'live' and behavior.get('verdict') == 'pass'
        row['unverified'] = [d for d in dimensions if d not in reviewed]
        row['failed'] = [d for d, fact in reviewed.items() if fact['verdict'] == 'fail']


def native_diff(expected, actual):
    return {'added': sorted(actual.keys() - expected.keys()), 'removed': sorted(expected.keys() - actual.keys()),
            'changed': sorted(name for name in expected.keys() & actual.keys() if expected[name] != actual[name])}


def native_business(families, rows):
    raw_names = {id_.removeprefix('raw.') for id_ in rows if id_.startswith('raw.') and id_ != 'raw.inventory'}
    def describe(id_):
        r = rows[id_]
        return {'id': id_, 'state': r['state'], 'implementation': r['implementation'],
                'reason': r['requirement'], 'live_verified': r['live_verified']}

    catalog = {}
    for name, family in families.items():
        members_ = {}
        for member in family['members'].split():
            high = [describe(id_) for id_ in family.get('high', {}).get(member, [])]
            raw = [describe(f'raw.{tag}') for tag in family.get('raw_aliases', {}).get(member, []) if tag in raw_names]
            for namespace in family.get('raw_namespaces', []):
                tag = f'{namespace}.{member}'
                if tag in raw_names and not any(r['id'] == f'raw.{tag}' for r in raw):
                    raw.append(describe(f'raw.{tag}'))
            paths = high + raw
            if family.get('excluded') and not paths:
                disposition = 'not_applicable'
            elif any(item['implementation'] == 'present' for item in high):
                disposition = 'high_level_present'
            elif any(item['implementation'] == 'present' for item in raw):
                disposition = 'raw_present'
            elif paths and all(item['state'] == 'excluded' for item in paths):
                disposition = 'excluded'
            else:
                disposition = 'not_exposed' if not paths else 'missing'
            members_[member] = {'disposition': disposition, 'high_level': high, 'raw': raw,
                                'reason': family['note'] if paths else (family['note'] if family.get('excluded') else
                                    '没有已对账的高阶或安全 Raw 等价路径，不能据原生成员名宣传可用。')}
        catalog[name] = {'note': family['note'], 'members': members_}
    return catalog


def audit(source, baseline, policy, samples, *, evidence=None, native=None):
    if len(baseline['methods']) != 179 or sum(bool(m['core_routes']) for m in baseline['methods'].values()) != 122:
        raise ValueError('baseline must keep the reviewed 179 / 122 split')
    if set(policy['decisions']) != {f'{i:02}' for i in range(1, 34)} or len(baseline['bindings']) < 56:
        raise ValueError('incomplete decision or binding inventory')
    if Counter(x.split('.')[0] for x in samples) != {'official': 8, 'user': 4, 'third_party': 1}:
        raise ValueError('incomplete sample inventory')
    report = Report(source)
    manifest = reconcile_python(report, baseline, policy)
    changes = native_diff(baseline['raw_requests'], native) if native is not None else {}
    reconcile_raw(report, baseline['raw_requests'], manifest, policy['versions'], changes)
    for id_, (note, related) in policy['decisions'].items():
        report.add(f'decision.{id_}', 'decision', note, depends_on=report.links(related))
    for name, sample in samples.items():
        if not sample['cases']:
            raise ValueError(f'no assertions for sample {name}')
        for case, (note, related) in sample['cases'].items():
            # An undeclared or newly forbidden Raw operation is a broken sample, not a baseline parse failure.
            report.add(f'sample.{name}.{case}', 'sample', note, depends_on=related, source=sample['source'])
            for dep in related:
                if dep not in report.rows:
                    raise ValueError(f'unknown sample capability: {dep}')
                if report.rows[dep]['scope'] != 'required':
                    report.problems.append(f'sample {name}.{case} depends on non-required {dep}')
        for name_, reason in sample['excluded'].items():
            report.add(f'sample_exclusion.{name}.{name_}', 'sample_exclusion', reason, scope='excluded', source=sample['source'])
    report.problems.extend(f'{path}: {detail}' for path, detail in source.errors.items())
    digest = source.digest()
    evidence_for(report, evidence, digest)
    summary = Counter()
    for row in report.rows.values():
        scope = row['scope']
        blocked_by = [dep for dep in row.get('depends_on', []) if report.rows[dep]['state'] != 'verified']
        state = ('missing' if row['implementation'] == 'missing' else 'failed' if row['failed'] else
                 'unverified' if row['unverified'] or blocked_by else 'verified') if scope == 'required' else scope
        if blocked_by:
            row['blocked_by'] = blocked_by
        row['state'] = state
        row['live_verified'] &= state == 'verified'
        summary[state] += 1
    gated = bool(report.problems or any(summary[state] for state in ('missing', 'failed', 'unverified')))
    business = native_business(read_json(DATA / 'native-families.json'), report.rows)
    changed_declarations = {name: {'before': baseline['raw_requests'].get(name), 'after': native.get(name)}
                            for names in changes.values() for name in names}
    return {'candidate': digest, 'versions': policy['versions'], 'summary': dict(summary), 'gate_blocked': gated,
            'problems': report.problems, 'native_changes': changes, 'changed_declarations': changed_declarations,
            'native_business': business, 'rows': report.rows}


def main(argv=None):
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--root', type=Path, default=ROOT, help='candidate checkout (default: current tool checkout)')
    cli.add_argument('--evidence', type=Path, help='reviewer evidence JSON for this candidate')
    cli.add_argument('--teleproto-api', type=Path, help='optional installed Teleproto api.d.ts for added/removed/changed comparison')
    cli.add_argument('--json', action='store_true', help='emit full machine-readable reconciliation')
    cli.add_argument('--strict', action='store_true', help='exit 1 on any missing, failed or unverified requirement')
    args = cli.parse_args(argv)
    try:
        if not args.root.is_dir():
            raise ValueError('candidate root is not a directory')
        result = audit(Sources(args.root.resolve()), *(read_json(DATA / name) for name in ('upstream.json', 'policy.json', 'samples.json')),
                       evidence=read_json(args.evidence) if args.evidence else None,
                       native=native_api(args.teleproto_api) if args.teleproto_api else None)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(f'coverage: {exc}', file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False, sort_keys=True))
    else:
        print('Candidate:', result['candidate'])
        print('Summary:', ', '.join(f'{name}={count}' for name, count in sorted(result['summary'].items())))
        if result['native_changes']:
            print('Native changes:', json.dumps(result['native_changes'], ensure_ascii=False, sort_keys=True))
        for family, data in result['native_business'].items():
            counts = Counter(member['disposition'] for member in data['members'].values())
            print(f'Native {family}:', ', '.join(f'{kind}={count}' for kind, count in sorted(counts.items())))
        for problem in result['problems']:
            print('problem:', problem)
        for id_, row in result['rows'].items():
            if row['state'] in {'missing', 'failed', 'unverified'}:
                detail = (row.get('issues', []) + [f'unverified={d}' for d in row['unverified']]
                          + [f'failed={d}' for d in row['failed']] + [f'blocked_by={d}' for d in row.get('blocked_by', [])])
                print(f'{row["state"]}: {id_}' + (f' ({"; ".join(detail)})' if detail else ''))
        print('Release gate:', 'BLOCKED' if result['gate_blocked'] else 'READY')
    return int(args.strict and result['gate_blocked'])


if __name__ == '__main__':
    sys.exit(main())
