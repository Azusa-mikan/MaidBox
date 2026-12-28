import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = JSON.parse(readFileSync(new URL('./sdk.schema.json', import.meta.url), 'utf8'));
const contractPath = new URL('./teleproto.signatures.json', import.meta.url);
const primitive = new Set(['int', 'long', 'int128', 'int256', 'double', 'string', 'Bool', 'true', 'bytes']);
const proxyResults = new Set(['Message', 'User', 'Chat']);
const wire = name => name.replace(/(^|\.)([A-Z])/, (_, namespace, initial) => namespace + initial.toLowerCase());
const vectorType = type => type.startsWith('Vector<') ? [type.slice(7, -1), true] : [type, false];
const sorted = entries => Object.fromEntries([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const has = (obj, key) => Object.hasOwn(obj, key);
const assert = (condition, message) => { if (!condition) throw new Error(message); };

function declarations(install) {
  const apiFile = resolve(install, 'tl/generated/api.d.ts');
  const clientFile = resolve(install, 'client/TelegramClient.d.ts');
  const program = ts.createProgram([apiFile, clientFile], {
    module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ESNext, strictNullChecks: true,
    typeRoots: [resolve(install, '../@types')], types: ['node'],
  });
  const checker = program.getTypeChecker();
  const named = (symbol, name) => checker.getExportsOfModule(symbol).find(value => value.name === name);
  const api = named(checker.getSymbolAtLocation(program.getSourceFile(apiFile)), 'Api');
  const client = named(checker.getSymbolAtLocation(program.getSourceFile(clientFile)), 'TelegramClient');
  const members = (owner, member) => checker.getPropertyOfType(
    checker.getDeclaredTypeOfSymbol(owner === 'TelegramClient' ? client : named(api, owner)), member);
  const type = symbol => checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration ?? symbol.declarations[0]);
  const signature = (symbol, path) => {
    assert(symbol, `Teleproto is missing ${path}`);
    const value = type(symbol), flags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrayAsGenericType;
    const calls = checker.getSignaturesOfType(value, ts.SignatureKind.Call);
    return calls.length ? calls.map(call => checker.signatureToString(call, undefined, flags)).join(' / ')
      : checker.typeToString(value, undefined, flags);
  };
  const signatures = {};
  const validate = (label, path) => {
    const [owner, member] = path.split('.');
    signatures[path] = signature(members(owner, member), `${path} for ${label}`);
  };
  for (const operations of Object.values(config.operations)) {
    for (const [name, paths] of Object.entries(operations)) for (const path of paths) validate(name, path);
  }
  for (const [owner, properties] of Object.entries(config.fields)) {
    for (const property of properties) validate(`${owner}.${property}`, `${owner}.${property}`);
  }
  const options = [
    ['TelegramClient.sendMessage', 1, ['message', 'parseMode', 'formattingEntities']],
    ['TelegramClient.sendFile', 1, ['file', 'caption', 'parseMode', 'formattingEntities', 'forceDocument']],
    ['TelegramClient.getMessages', 1, ['ids']], ['TelegramClient.iterMessages', 1, ['limit', 'offsetId']],
    ['Message.edit', 0, ['text', 'parseMode', 'formattingEntities']],
    ['Message.reply', 0, ['message', 'parseMode', 'formattingEntities']], ['Message.downloadMedia', 0, ['outputFile']],
  ];
  for (const [path, index, properties] of options) {
    const fn = members(...path.split('.'));
    const args = checker.getSignaturesOfType(type(fn), ts.SignatureKind.Call)[0].parameters;
    const struct = checker.getNonNullableType(type(args[index]));
    for (const property of properties) {
      const symbol = checker.getPropertyOfType(struct, property);
      assert(symbol, `Teleproto is missing ${path} option ${property}`);
      signatures[`${path}:${property}`] = checker.typeToString(checker.getTypeOfSymbolAtLocation(symbol, args[index].valueDeclaration));
    }
  }
  const requestMap = checker.getDeclaredTypeOfSymbol(named(api, 'RawRequestMap'));
  const resultMap = checker.getDeclaredTypeOfSymbol(named(api, 'RawResultMap'));
  const tsType = (kind, vector) => {
    const value = primitive.has(kind) ? kind : kind.replace(/(^|\.)([^.]+)$/, '$1Type$2');
    return vector ? `${value}[]` : value;
  };
  const validateRaw = (name, definition, [result, vector]) => {
    const request = checker.getPropertyOfType(requestMap, name);
    const output = checker.getPropertyOfType(resultMap, name);
    assert(request && output, `Missing RawRequestMap or RawResultMap entry ${name}`);
    const requestType = request.declarations[0].type;
    const argument = ts.isIntersectionTypeNode(requestType) && requestType.types.find(node =>
      ts.isTypeReferenceNode(node) && node.typeName.getText() === 'ReadonlyInput')?.typeArguments[0];
    const shape = argument && checker.getTypeAtLocation(argument);
    for (const field of definition.fields.filter(field => !field.isFlagsIndicator)) {
      const prop = shape && checker.getPropertyOfType(shape, field.name);
      assert(prop && !!(prop.flags & ts.SymbolFlags.Optional) === optional(field), `TL and RawRequestMap disagree on ${name}.${field.name}`);
      const actual = prop.declarations[0].type.getText().replace(/\bApi\./g, '')
        .replace(/^Array<([^<>]+)>$/, '$1[]').replace(/\b(Type\w+)In(?=\[|$)/g, '$1');
      const expected = field.type === 'true' ? 'boolean' : tsType(field.type, field.isVector);
      assert(actual === expected, `TL and RawRequestMap disagree on ${name}.${field.name}: ${actual}`);
    }
    const actual = output.declarations[0].type.getText().replace(/\bApi\./g, '');
    assert(actual === tsType(result, vector), `TL and RawResultMap disagree on ${name}: ${actual}`);
  };
  return {signatures: sorted(Object.entries(signatures)), validateRaw};
}

const sensitive = /(?:accessHash|authKey|fileReference|fileToken|fileKey|encryptionKey|loginToken|password|secret|privateKey|serverPublicKey|keyFingerprint|cdnToken|^iv$)/i;
const excludedResultTypes = /^(?:auth\.|upload\.|secure|encrypted|phone\.PhoneCall|PhoneCall|InputEncrypted|InputFile|InputMedia|InputWebFile|InputPeer|InputUser|InputChannel|InputPhoto|InputDocument)/i;
const forbiddenField = name => ['__proto__', 'prototype', 'constructor', 'ref', '_'].includes(name);
const optional = field => field.isFlag || field.name === 'randomId' && field.type === 'long' && !field.isVector;
const unsafe = field => forbiddenField(field.name) || sensitive.test(field.name) || excludedResultTypes.test(field.type) ||
  field.type === 'bytes' && !['option', 'options'].includes(field.name);

function rawSchema(schema, decodeDefinition, validateRaw) {
  const definitions = new Map(schema.definitions.map((_, index) => {
    const row = decodeDefinition(schema, index);
    return [row.fullName, row];
  }));
  const byResult = new Map();
  for (const row of definitions.values()) {
    if (row.isFunction) continue;
    if (!byResult.has(row.result)) byResult.set(row.result, []);
    byResult.get(row.result).push(row);
  }
  const original = row => row.fields.filter(field => !field.isFlagsIndicator);
  const groups = fields => {
    const flags = new Map();
    for (const field of fields) {
      if (!field.isFlag) continue;
      const key = `${field.flagField}:${field.flagBit}`;
      if (!flags.has(key)) flags.set(key, []);
      flags.get(key).push(field.name);
    }
    return [...flags.values()].filter(values => values.length > 1);
  };
  const describe = (row, fields) => {
    const [result, vector] = vectorType(row.result);
    return {name: row.fullName, result, vector,
      fields: fields.map(field => [field.name, field.type, field.isVector, optional(field)])};
  };
  const allowedOpaque = new Set(config.valueConstructors);
  const excludedInput = new Set(config.excludedInputTypes);
  const inputKinds = new Set();
  const inputFields = row => {
    const all = original(row), fields = all.filter(field =>
      !forbiddenField(field.name) && !sensitive.test(field.name) && inputKinds.has(field.type));
    if (all.some(field => !field.isFlag && !fields.includes(field))) return null;
    const blocked = groups(all).filter(group => group.some(name => !fields.some(field => field.name === name))).flat();
    return fields.filter(field => !blocked.includes(field.name));
  };
  for (const kind of [...primitive, ...Object.keys(config.opaqueInputs)]) inputKinds.add(kind);
  // Resolve inhabitable TL input types before traversing recursive constructor families.
  let changed;
  do {
    changed = false;
    for (const [kind, variants] of byResult) {
      if (inputKinds.has(kind) || excludedInput.has(kind) || /^(?:auth\.|upload\.|secure|encrypted|InputEncrypted)/i.test(kind)) continue;
      if (variants.some(row => inputFields(row) !== null)) {
        inputKinds.add(kind);
        changed = true;
      }
    }
  } while (changed);

  const inputs = new Map(), outputs = new Map(), requests = new Map(), inputSeen = new Set(), outputSeen = new Set();
  const refs = sorted(Object.entries(config.opaqueInputs));
  const visitInput = kind => {
    if (primitive.has(kind) || inputSeen.has(kind)) return;
    inputSeen.add(kind);
    for (const row of byResult.get(kind) ?? []) {
      if (['InputPeer', 'InputUser', 'InputChannel'].includes(kind) && !allowedOpaque.has(row.fullName)) continue;
      const fields = inputFields(row);
      if (!fields) continue;
      const rule = describe(row, fields), grouped = groups(fields);
      if (grouped.length) rule.groups = grouped;
      inputs.set(wire(row.fullName), rule);
      for (const field of fields) visitInput(field.type);
    }
  };
  const visitOutput = kind => {
    if (primitive.has(kind) || proxyResults.has(kind) || outputSeen.has(kind)) return;
    assert(!excludedResultTypes.test(kind) && byResult.has(kind), `Unsafe or unknown Raw result ${kind}`);
    outputSeen.add(kind);
    for (const row of byResult.get(kind)) {
      const fields = original(row).filter(field => !unsafe(field));
      outputs.set(wire(row.fullName), describe(row, fields));
      for (const field of fields) visitOutput(field.type);
    }
  };
  for (const name of config.requests) {
    const row = [...definitions.values()].find(row => row.isFunction && wire(row.fullName) === name);
    assert(row, `Missing TL definition for ${name}`);
    const fields = inputFields(row);
    assert(fields, `Request ${name} has a required parameter that cannot be transported`);
    const rule = describe(row, fields), grouped = groups(fields);
    if (grouped.length) rule.groups = grouped;
    validateRaw(name, row, [rule.result, rule.vector]);
    requests.set(name, rule);
    for (const field of fields) visitInput(field.type);
    visitOutput(rule.result);
  }
  const entities = sorted(Object.entries(config.entities).map(([name, type]) => {
    const row = definitions.get(name);
    assert(row?.result === 'MessageEntity', `Missing Telegram formatting entity ${name}`);
    return [type, {...describe(row, original(row)), type}];
  }));
  return {RAW_REQUESTS: sorted(requests), RAW_INPUTS: sorted(inputs), RAW_OUTPUTS: sorted(outputs), RAW_REFS: refs, ENTITIES: entities};
}

export async function generate(teleboxRoot, python = 'python3') {
  assert(ts.version === '6.0.3', `Bridge generation requires TypeScript 6.0.3, found ${ts.version}`);
  const require = createRequire(resolve(teleboxRoot, 'package.json'));
  const install = dirname(require.resolve('teleproto'));
  const pkg = JSON.parse(readFileSync(resolve(install, 'package.json'), 'utf8'));
  assert(pkg.version === config.teleprotoVersion, `Bridge generation requires Teleproto ${config.teleprotoVersion}, found ${pkg.version}`);
  const schema = require(resolve(install, 'tl/generated/schema.js'));
  const {decodeDefinition} = require(resolve(install, 'tl/runtime/schema.js'));
  assert(schema.layer === config.schemaLayer, `Expected TL schema layer ${config.schemaLayer}, found ${schema.layer}`);
  const {signatures, validateRaw} = declarations(install);
  const expected = JSON.parse(readFileSync(contractPath, 'utf8'));
  const labels = Object.entries(config.operations).flatMap(([, operations]) => Object.entries(operations));
  for (const [path, signature] of Object.entries(signatures)) {
    const owner = labels.filter(([, values]) => values.includes(path.split(':')[0])).map(([name]) => name).join(', ');
    assert(expected[path] === signature, `Incompatible Teleproto declaration for ${owner || path} (${path}): ${signature}`);
  }
  const maps = rawSchema(schema, decodeDefinition, validateRaw);
  const valueOverrides = {};
  for (const [tag, incoming] of Object.entries(maps.RAW_INPUTS)) {
    const outgoing = maps.RAW_OUTPUTS[tag];
    if (!outgoing) continue;
    const fields = incoming.fields.filter(([key]) => !outgoing.fields.some(([other]) => key === other));
    if (fields.length) valueOverrides[tag] = {...outgoing, fields: [...outgoing.fields,
      ...fields.map(([key, kind, vector]) => [key, kind, vector, true])]};
  }
  const operations = Object.fromEntries(Object.entries(config.operations).map(([kind, ops]) => [kind,
    Object.fromEntries(Object.entries(ops).map(([name, paths]) => [name, paths[0].split('.')[1]]))]));
  const json = value => JSON.stringify(value);
  const rows = value => `{\n${Object.entries(value).map(([key, item]) => `  ${json(key)}: ${json(item)},`).join('\n')}\n}`;
  const mapType = {
    RAW_REQUESTS: 'Record<string, RawRule>', RAW_INPUTS: 'Record<string, RawRule>', RAW_OUTPUTS: 'Record<string, RawRule>',
    RAW_REFS: 'Record<string, readonly string[]>', ENTITIES: 'Record<string, RawRule & {type: string}>',
  };
  const stamp = 'Generated by tools/generate.mjs; do not edit.';
  const tsSource = `// ${stamp}\nexport type RawField = readonly [string, string, boolean, boolean];\n` +
    `export type RawRule = {name: string; result: string; vector: boolean; fields: readonly RawField[]; groups?: readonly (readonly string[])[]};\n` +
    `export const OPERATIONS = ${rows(operations)} as const;\n` + Object.entries(maps).map(([name, value]) =>
      `export const ${name}: ${mapType[name]} = ${rows(value)};\n`).join('\n');
  const pySource = `# ${stamp}\nimport json\nimport keyword\nimport re\n\n` +
    `def snake(value):\n    name = re.sub(r'([a-z0-9])([A-Z])', r'\\1_\\2', value).lower()\n    return name + '_' if keyword.iskeyword(name) else name\n\n` +
    Object.entries({OPERATIONS: operations, ...maps}).map(([name, value]) =>
      `${name} = json.loads(${json(json(value))})\n`).join('') +
    `\nRAW_VALUES = RAW_INPUTS | RAW_OUTPUTS | json.loads(${json(json(valueOverrides))})\n` +
    `ENTITY_FIELDS = {tag: {snake(name): (kind, optional) for name, kind, _, optional in rule['fields']}\n` +
    `                 for tag, rule in ENTITIES.items()}\n`;
  const directory = resolve(root, 'stubs/telebox-stubs');
  await mkdir(directory, {recursive: true});
  execFileSync(python, [resolve(root, 'tools/generate-stubs.py'), root], {
    input: json({...maps, RAW_VALUES: sorted(Object.entries({...maps.RAW_INPUTS, ...maps.RAW_OUTPUTS, ...valueOverrides}))}),
    maxBuffer: 8 << 20, stdio: ['pipe', 'inherit', 'inherit'],
  });
  await Promise.all([
    writeFile(resolve(root, 'host/generated.ts'), tsSource),
    writeFile(resolve(root, 'telebox/_schema.py'), pySource),
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error('usage: node tools/generate.mjs <TeleBox root>');
  await generate(process.argv[2]);
}
