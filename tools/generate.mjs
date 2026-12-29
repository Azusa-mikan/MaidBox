import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { fieldExclusion, kindExclusion, requestExclusion, variantExclusion } from './raw-policy.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = JSON.parse(readFileSync(new URL('./sdk.schema.json', import.meta.url), 'utf8'));
const contractPath = new URL('./teleproto.signatures.json', import.meta.url);
const coveragePath = new URL('./raw.coverage.json', import.meta.url);
const primitive = new Set(['int', 'long', 'int128', 'int256', 'double', 'string', 'Bool', 'true', 'bytes']);
const proxies = new Set(['Message', 'User', 'Chat']);
const wire = name => name.replace(/(^|\.)([A-Z])/, (_, ns, initial) => ns + initial.toLowerCase());
const vectorType = type => type.startsWith('Vector<') ? [type.slice(7, -1), true] : [type, false];
const sorted = entries => Object.fromEntries([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const has = (obj, key) => Object.hasOwn(obj, key);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const json = JSON.stringify;
const original = row => row.fields.filter(field => !field.isFlagsIndicator);
const autoRandom = field => field.name === 'randomId' && !field.isVector && field.type === 'long';
const summarize = row => [row.fullName, row.constructorId, row.result,
  row.fields.map(f => [f.name, f.type, f.isVector, f.isFlagsIndicator, f.isFlag ? [f.flagField, f.flagBit] : null])];

function declarations(install) {
  const apiFile = resolve(install, 'tl/generated/api.d.ts');
  const clientFile = resolve(install, 'client/TelegramClient.d.ts');
  const program = ts.createProgram([apiFile, clientFile], {
    module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ESNext, strictNullChecks: true,
    typeRoots: [resolve(install, '../@types')], types: ['node'],
  });
  const checker = program.getTypeChecker();
  const named = (symbol, name) => symbol && checker.getExportsOfModule(symbol).find(value => value.name === name);
  const api = named(checker.getSymbolAtLocation(program.getSourceFile(apiFile)), 'Api');
  const client = named(checker.getSymbolAtLocation(program.getSourceFile(clientFile)), 'TelegramClient');
  const symbolFor = name => name.split('.').reduce(named, api);
  const members = (owner, member) => {
    const symbol = owner === 'TelegramClient' ? client : symbolFor(owner);
    return symbol && checker.getPropertyOfType(checker.getDeclaredTypeOfSymbol(symbol), member);
  };
  const type = symbol => checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration ?? symbol.declarations[0]);
  const flags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrayAsGenericType;
  const signatures = new Map();
  const problems = [];
  const signature = (symbol, path, label) => {
    if (!symbol) { problems.push(`Missing Teleproto declaration ${path} for ${label}`); return; }
    const value = type(symbol);
    const calls = checker.getSignaturesOfType(value, ts.SignatureKind.Call);
    signatures.set(path, calls.length ? calls.map(call => checker.signatureToString(call, undefined, flags)).join(' / ')
      : checker.typeToString(value, undefined, flags));
  };
  for (const ops of Object.values(config.operations)) {
    for (const [name, paths] of Object.entries(ops)) {
      for (const path of paths) signature(members(...path.split('.')), path, name);
    }
  }
  for (const [owner, properties] of Object.entries(config.fields)) {
    for (const property of properties) signature(members(owner, property), `${owner}.${property}`, owner);
  }
  for (const [path, index, properties] of [
    ['Message.edit', 0, ['text', 'parseMode', 'formattingEntities']],
    ['Message.reply', 0, ['message', 'parseMode', 'formattingEntities']], ['Message.downloadMedia', 0, ['outputFile']],
  ]) {
    const method = members(...path.split('.'));
    const arg = method && checker.getSignaturesOfType(type(method), ts.SignatureKind.Call)[0]?.parameters[index];
    const shape = arg && checker.getNonNullableType(type(arg));
    for (const property of properties) {
      const prop = shape && checker.getPropertyOfType(shape, property);
      signature(prop, `${path}:${property}`, path);
    }
  }
  const map = name => {
    const symbol = named(api, name);
    if (!symbol) { problems.push(`Missing Teleproto declaration ${name}`); return null; }
    return checker.getDeclaredTypeOfSymbol(symbol);
  };
  const requestMap = map('RawRequestMap'), resultMap = map('RawResultMap');
  const clean = text => text.replace(/\bApi\./g, '').replace(/\bReadonlyArray</g, 'Array<')
    .replace(/^Array<([^<>]+)>$/, '$1[]').replace(/\b(Type\w+)In(?=\[|$)/g, '$1').replace(/\s+/g, ' ');
  const tsType = (kind, vector) => {
    const name = kind === 'true' ? 'boolean' : primitive.has(kind) ? kind : kind.replace(/(^|\.)([^.]+)$/, '$1Type$2');
    return vector ? `${name}[]` : name;
  };
  function describeRequest(tag) {
    const request = requestMap && checker.getPropertyOfType(requestMap, tag);
    const output = resultMap && checker.getPropertyOfType(resultMap, tag);
    const node = request?.declarations[0].type;
    const arg = node && ts.isIntersectionTypeNode(node) && node.types.find(value =>
      ts.isTypeReferenceNode(value) && value.typeName.getText() === 'ReadonlyInput')?.typeArguments?.[0];
    const shape = arg ? checker.getTypeAtLocation(arg) : node && ts.isTypeLiteralNode(node) && checker.getTypeAtLocation(node);
    const props = shape ? checker.getPropertiesOfType(shape).filter(prop => arg || prop.name !== '_') : [];
    return {input: shape ? sorted(props.map(prop => [prop.name, [clean(prop.declarations[0].type.getText()),
      !!(prop.flags & ts.SymbolFlags.Optional)]])) : null, output: output ? clean(output.declarations[0].type.getText()) : null};
  }
  function validateRequest(row, tag, declaration) {
    const expected = sorted(original(row).map(f => [f.name, [tsType(f.type, f.isVector), f.isFlag]]));
    if (!declaration.input || Object.keys(expected).length !== Object.keys(declaration.input).length ||
        Object.entries(expected).some(([key, [kind, flag]]) => {
          const actual = declaration.input[key];
          return !actual || actual[0] !== kind || (actual[1] !== flag && !autoRandom(original(row).find(f => f.name === key)));
        }) || declaration.output !== tsType(...vectorType(row.result))) {
      problems.push(`TL and RawRequestMap/RawResultMap disagree on ${tag}`);
    }
  }
  function validateNative(row, requireClass) {
    const symbol = symbolFor(row.fullName);
    const id = symbol && checker.getPropertyOfType(checker.getDeclaredTypeOfSymbol(symbol), 'CONSTRUCTOR_ID');
    const decl = symbol?.declarations.find(ts.isClassDeclaration);
    if (!decl || (!proxies.has(row.result) && (!id || type(id).value !== row.constructorId))) {
      problems.push(`Missing or changed native declaration ${row.fullName}`);
    }
    if (requireClass && decl && !row.isFunction) {
      const shape = decl.heritageClauses?.[0]?.types[0]?.typeArguments?.[0];
      const props = shape ? checker.getPropertiesOfType(checker.getTypeAtLocation(shape)) : [];
      const fields = original(row);
      if (props.length !== fields.length || fields.some(f => {
        const prop = props.find(p => p.name === f.name);
        const expected = tsType(f.type, f.isVector);
        return !prop || (!!(prop.flags & ts.SymbolFlags.Optional) !== f.isFlag && !autoRandom(f)) ||
          (clean(prop.declarations[0].type.getText()) !== expected &&
           !(f.type === 'true' && clean(prop.declarations[0].type.getText()) === 'true'));
      })) problems.push(`TL and native constructor fields disagree on ${row.fullName}`);
    }
  }
  const tags = new Set([requestMap, resultMap].flatMap(m => m ? checker.getPropertiesOfType(m).map(s => s.name) : []));
  return {signatures: sorted(signatures), tags, describeRequest, validateRequest, validateNative, problems};
}

function rawSchema(schema, decodeDefinition, decl, approved) {
  const rows = schema.definitions.map((_, index) => decodeDefinition(schema, index));
  const defs = new Map(rows.map(row => [row.fullName, row]));
  const byResult = new Map();
  for (const row of rows) {
    if (row.isFunction) continue;
    if (!byResult.has(row.result)) byResult.set(row.result, []);
    byResult.get(row.result).push(row);
  }
  const groups = fields => {
    const flags = new Map();
    for (const field of fields.filter(f => f.isFlag)) {
      const key = `${field.flagField}:${field.flagBit}`;
      if (!flags.has(key)) flags.set(key, []);
      flags.get(key).push(field.name);
    }
    return [...flags.values()].filter(values => values.length > 1);
  };
  const describe = (row, fields, input = false) => {
    const [result, vector] = vectorType(row.result);
    const rule = {name: row.fullName, result, vector,
      fields: fields.map(f => [f.name, f.type, f.isVector, f.isFlag || input && row.isFunction && autoRandom(f)])};
    const correlated = input ? groups(fields) : [];
    if (correlated.length) rule.groups = correlated;
    return rule;
  };
  const refs = sorted(Object.entries(config.opaqueInputs));
  const inputKinds = new Set([...primitive, ...Object.keys(refs)]);
  function select(row, direction, kinds) {
    const all = original(row), omitted = {};
    for (const field of all) {
      const reason = fieldExclusion(row, field, direction) ??
        (!kinds.has(field.type) ? `No safe ${direction} representation for ${field.type}` : null);
      if (reason) omitted[field.name] = reason;
    }
    if (direction === 'input') {
      for (const group of groups(all)) {
        if (group.some(key => has(omitted, key))) {
          for (const key of group) omitted[key] ??= 'Shares a TL flag with a field that cannot be bridged';
        }
      }
    }
    return {fields: all.filter(f => !has(omitted, f.name)), omitted,
      blocked: direction === 'input' ? all.find(f => !f.isFlag && has(omitted, f.name)) : null};
  }
  let changed;
  do {
    changed = false;
    for (const [kind, variants] of byResult) {
      if (!inputKinds.has(kind) && !kindExclusion(kind, 'input') && variants.some(row =>
        !variantExclusion(row, 'input') && !select(row, 'input', inputKinds).blocked)) {
        inputKinds.add(kind);
        changed = true;
      }
    }
  } while (changed);
  const outputKinds = new Set([...primitive, ...proxies]);
  for (const [kind, variants] of byResult) {
    if (!kindExclusion(kind, 'output') && !variants.every(row => variantExclusion(row, 'output'))) outputKinds.add(kind);
  }
  const inputs = new Map(), outputs = new Map(), requests = new Map(), redacted = new Map();
  const coverage = {requests: new Map(), inputs: new Map(), outputs: new Map()};
  function record(map, tag, row, selection, reason, details = {}) {
    const {name, ...rule} = describe(row, reason ? [] : selection.fields, map !== 'outputs');
    const omitted = Object.entries(selection.omitted);
    coverage[map].set(tag, {name, status: reason ? 'excluded' : 'allowed',
      reason: reason ?? (map === 'requests' ? 'Reviewed business operation with validated wire types' : 'Reachable through an approved Raw operation'),
      ...rule, ...(omitted.length ? {omitted: sorted(omitted)} : {}), signature: summarize(row), ...details});
  }
  function visit(kind, direction, seen) {
    if (primitive.has(kind) || direction === 'output' && proxies.has(kind) || seen.has(kind)) return;
    seen.add(kind);
    const key = direction === 'input' ? 'inputs' : 'outputs';
    const kinds = direction === 'input' ? inputKinds : outputKinds;
    for (const row of byResult.get(kind) ?? []) {
      const tag = wire(row.fullName), selection = select(row, direction, kinds);
      const reason = kindExclusion(kind, direction) ?? variantExclusion(row, direction) ??
        (selection.blocked ? `Required field ${selection.blocked.name}: ${selection.omitted[selection.blocked.name]}` : null);
      record(key, tag, row, selection, reason);
      if (reason) {
        if (direction === 'output') redacted.set(tag, kind);
        continue;
      }
      decl.validateNative(row, true);
      (direction === 'input' ? inputs : outputs).set(tag, describe(row, selection.fields, direction === 'input'));
      for (const field of selection.fields) visit(field.type, direction, seen);
    }
  }
  const inputSeen = new Set(), outputSeen = new Set();
  for (const row of rows.filter(row => row.isFunction)) {
    const tag = wire(row.fullName), [result] = vectorType(row.result);
    decl.tags.delete(tag);
    const declaration = decl.describeRequest(tag);
    const selection = select(row, 'input', inputKinds);
    const reason = requestExclusion(tag) ??
      (selection.blocked ? `Required field ${selection.blocked.name}: ${selection.omitted[selection.blocked.name]}` : null) ??
      (!outputKinds.has(result) ? `No safe result representation for ${result}` : null) ??
      (approved && !approved.has(tag) ? 'New request requires an explicit policy review' : null);
    record('requests', tag, row, selection, reason, {declaration});
    if (reason) continue;
    decl.validateRequest(row, tag, declaration);
    decl.validateNative(row, true);
    requests.set(tag, describe(row, selection.fields, true));
    for (const field of selection.fields) visit(field.type, 'input', inputSeen);
    visit(result, 'output', outputSeen);
  }
  for (const tag of decl.tags) decl.problems.push(`Map entry without a TL request: ${tag}`);
  const entities = sorted(Object.entries(config.entities).map(([name, tag]) => {
    const row = defs.get(name);
    assert(row?.result === 'MessageEntity', `Missing Telegram formatting entity ${name}`);
    decl.validateNative(row, true);
    return [tag, {...describe(row, original(row)), type: tag}];
  }));
  return {maps: {RAW_REQUESTS: sorted(requests), RAW_INPUTS: sorted(inputs), RAW_OUTPUTS: sorted(outputs),
    RAW_REDACTED: sorted(redacted), RAW_REFS: refs, ENTITIES: entities},
    coverage: Object.fromEntries(Object.entries(coverage).map(([key, value]) => [key, sorted(value)]))};
}

function rpcSchema(install, require) {
  const {rpcErrorsDict, rpcErrorsRe, baseErrors} = require(resolve(install, 'errors/RPCErrorList.js'));
  const aliases = require(resolve(install, 'errors/aliases.js')).aliases_exports;
  const classes = new Map();
  function register(cls) {
    if (classes.has(cls.name) || cls.name === 'RPCError') return;
    const parent = Object.getPrototypeOf(cls);
    assert(/^[A-Z]\w*Error$/.test(cls.name) && parent.name, `Unsupported Teleproto RPC class ${cls.name}`);
    register(parent);
    classes.set(cls.name, [parent.name, new cls({capture: 1}).code]);
  }
  for (const cls of [...baseErrors.values(), ...rpcErrorsDict.values(), ...rpcErrorsRe.values()]) register(cls);
  const exact = sorted([...rpcErrorsDict].map(([reason, cls]) => {
    assert(/^[A-Za-z\d_]+$/.test(reason), `Unsupported RPC reason ${reason}`);
    return [reason, cls.name];
  }));
  const patterns = Array.from(rpcErrorsRe, ([pattern, cls]) => {
    assert(!pattern.flags && /^\^[A-Z0-9_]*\(\\d\+\)[A-Z0-9_]*\$$/.test(pattern.source), `Unsupported RPC reason pattern ${pattern}`);
    return [pattern.source, cls.name];
  });
  return {classes: Object.fromEntries(classes), exact, patterns,
    base: Object.fromEntries(Array.from(baseErrors, ([code, cls]) => [code, cls.name])),
    aliases: sorted(Object.entries(aliases).map(([name, cls]) => [name, cls.name]))};
}

const changes = (before = {}, after = {}) => ({
  added: Object.keys(after).filter(key => !has(before, key)),
  removed: Object.keys(before).filter(key => !has(after, key)),
  changed: Object.keys(after).filter(key => has(before, key) && json(before[key]) !== json(after[key])),
});
const changed = diff => Object.values(diff).some(values => values.length);
const rows = (value, render = json) => `{\n${Object.entries(value).map(([key, item]) => `  ${json(key)}: ${render(item)},`).join('\n')}\n}`;
const jsonRows = value => `{\n${Object.entries(value).map(([key, item]) => `  ${json(key)}: ${json(item)}`).join(',\n')}\n}`;
const optionalJson = path => {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
};

export async function generate(teleboxRoot, python = 'python3', {report = false, accept = false} = {}) {
  assert(ts.version === '6.0.3', `Bridge generation requires TypeScript 6.0.3, found ${ts.version}`);
  const require = createRequire(resolve(teleboxRoot, 'package.json'));
  const install = dirname(require.resolve('teleproto'));
  const pkg = JSON.parse(readFileSync(resolve(install, 'package.json'), 'utf8'));
  const schema = require(resolve(install, 'tl/generated/schema.js'));
  const {decodeDefinition} = require(resolve(install, 'tl/runtime/schema.js'));
  const decl = declarations(install);
  const expected = optionalJson(coveragePath);
  const {maps, coverage} = rawSchema(schema, decodeDefinition, decl, new Set(config.requests));
  const rpc = rpcSchema(install, require);
  const errors = sorted([...Object.entries(rpc.exact), ...rpc.patterns]);
  const snapshot = {teleprotoVersion: pkg.version, schemaLayer: schema.layer, ...coverage, errors};
  const signatures = {...decl.signatures, 'Raw.opaqueInputs': maps.RAW_REFS, 'Raw.entities': maps.ENTITIES,
    'Raw.rpcClasses': rpc.classes, 'Raw.rpcBase': rpc.base, 'Raw.rpcPatterns': rpc.patterns, 'Raw.rpcAliases': rpc.aliases};
  const previous = optionalJson(contractPath);
  const version = [pkg.version, schema.layer], pinned = [config.teleprotoVersion, config.schemaLayer];
  const diff = Object.fromEntries(['requests', 'inputs', 'outputs', 'errors'].map(key => [key, changes(expected[key], snapshot[key])]));
  const declarationDiff = changes(previous, signatures);
  const uncovered = Object.fromEntries(Object.entries(coverage.requests).filter(([, row]) => row.status === 'excluded')
    .map(([tag, row]) => [tag, row.reason]));
  const unreviewed = Object.entries(uncovered).filter(([, reason]) => reason.startsWith('New request')).map(([tag]) => tag);
  const denied = config.requests.filter(tag => coverage.requests[tag]?.status !== 'allowed');
  if (report) {
    const requestChanges = Object.fromEntries([...diff.requests.added, ...diff.requests.changed, ...diff.requests.removed]
      .map(tag => [tag, {before: expected.requests?.[tag] ?? null, after: coverage.requests[tag] ?? null}]));
    console.log(json({version, pinned, ...diff, requestChanges, declarations: declarationDiff,
      incompatible: decl.problems, denied, unreviewed, uncovered}, null, 2));
    return;
  }
  assert(json(version) === json(pinned), `Expected Teleproto ${pinned.join('/layer ')}, found ${version.join('/layer ')}; run --report`);
  assert(!decl.problems.length, decl.problems.join('\n'));
  assert(!denied.length, `Reviewed Raw requests failed safety or are missing: ${denied.map(tag => `${tag}: ${uncovered[tag] ?? 'missing'}`).join('; ')}`);
  assert(!unreviewed.length, `Unreviewed Raw requests: ${unreviewed.join(', ')}; run --report`);
  if (!accept) {
    const categories = Object.entries({...diff, declarations: declarationDiff}).filter(([, data]) => changed(data));
    assert(expected.teleprotoVersion === pkg.version && expected.schemaLayer === schema.layer && !categories.length,
      `Teleproto contract changed: ${json(Object.fromEntries(categories))}; run --report, review changes, then use --accept`);
  }

  const overrides = {};
  for (const [tag, incoming] of Object.entries(maps.RAW_INPUTS)) {
    const outgoing = maps.RAW_OUTPUTS[tag];
    if (!outgoing) continue;
    const fields = incoming.fields.filter(([key]) => !outgoing.fields.some(([other]) => key === other));
    if (fields.length) overrides[tag] = {...outgoing, fields: [...outgoing.fields,
      ...fields.map(([key, kind, vector]) => [key, kind, vector, true])]};
  }
  const operations = Object.fromEntries(Object.entries(config.operations).map(([kind, ops]) => [kind,
    Object.fromEntries(Object.entries(ops).map(([name, paths]) => [name, paths[0].split('.')[1]]))]));
  const stamp = 'Generated by tools/generate.mjs; do not edit.';
  const mapType = {RAW_REFS: 'Record<string, readonly string[]>', RAW_REDACTED: 'Record<string, string>',
    ENTITIES: 'Record<string, RawRule & {type: string}>'};
  const factory = ({name, ...rule}) => {
    const ctor = `Api.${name}`;
    const args = rule.fields.length ? 'fields' : '()';
    const value = rule.fields.length ? 'fields' : 'undefined';
    return `${json({name, ...rule}).slice(0, -1)}, ctor: ${args} => new ${ctor}(${value} as unknown as ConstructorParameters<typeof ${ctor}>[0])}`;
  };
  const tsSource = `// ${stamp}\nimport { Api } from 'teleproto';\n\nexport type RawField = readonly [string, string, boolean, boolean];\n` +
    `export type RawRule = {name: string; result: string; vector: boolean; fields: readonly RawField[]; groups?: readonly (readonly string[])[]; ctor?: (fields: Record<string, unknown>) => unknown};\n` +
    `export const OPERATIONS = ${rows(operations)} as const;\n` + Object.entries(maps).map(([name, value]) =>
      `export const ${name}: ${mapType[name] ?? 'Record<string, RawRule>'} = ${rows(value,
        ['RAW_REQUESTS', 'RAW_INPUTS', 'ENTITIES'].includes(name) ? factory : json)};\n`).join('\n') +
    `\nconst rpcReasons = new Set(${json(Object.keys(rpc.exact))});\n` +
    `const rpcPatterns = [${rpc.patterns.map(([pattern]) => `/${pattern}/`).join(', ')}];\n` +
    `export function isRawRpcReason(value: unknown): value is string {\n` +
    `  return typeof value === 'string' && value.length <= 128 && (rpcReasons.has(value) || rpcPatterns.some(pattern => pattern.test(value)));\n}\n`;
  const pySource = `# ${stamp}\nimport json\nimport keyword\nimport re\n\n` +
    `def snake(value):\n    name = re.sub(r'([a-z0-9])([A-Z])', r'\\1_\\2', value).lower()\n    return name + '_' if keyword.iskeyword(name) else name\n\n` +
    Object.entries({OPERATIONS: operations, ...maps}).map(([name, value]) =>
      `${name} = json.loads(${json(json(value))})\n`).join('') +
    `\nRAW_VALUES = RAW_INPUTS | RAW_OUTPUTS | json.loads(${json(json(overrides))})\n` +
    `ENTITY_FIELDS = {tag: {snake(name): (kind, optional) for name, kind, _, optional in rule['fields']}\n` +
    `                 for tag, rule in ENTITIES.items()}\n`;
  execFileSync(python, [resolve(root, 'tools/generate-stubs.py'), root], {
    input: json({...maps, rpc, RAW_VALUES: sorted(Object.entries({...maps.RAW_INPUTS, ...maps.RAW_OUTPUTS, ...overrides}))}),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  await Promise.all([
    writeFile(resolve(root, 'host/generated.ts'), tsSource),
    writeFile(resolve(root, 'telebox/_schema.py'), pySource),
    ...(accept ? [writeFile(contractPath, json(signatures, null, 2) + '\n'), writeFile(coveragePath,
      `{\n${Object.entries(snapshot).map(([key, item]) => `  ${json(key)}: ${typeof item === 'object' ? jsonRows(item) : json(item)}`).join(',\n')}\n}\n`)] : []),
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [teleboxRoot, mode] = process.argv.slice(2);
  if (!teleboxRoot || (mode && !['--report', '--accept'].includes(mode)) || process.argv.length > 4) {
    throw new Error('usage: node tools/generate.mjs <TeleBox root> [--report | --accept]');
  }
  await generate(teleboxRoot, process.env.MAIDBOX_PYTHON ?? 'python3', {report: mode === '--report', accept: mode === '--accept'});
}
