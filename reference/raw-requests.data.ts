import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type * as Host from '../host/generated';

type RawRule = Host.RawRule;
type Schema = Pick<typeof Host,
  'RAW_REQUESTS' | 'RAW_INPUTS' | 'RAW_OUTPUTS' | 'RAW_REFS' | 'RAW_REDACTED'>;

type Entry = { name: string; group: string; signatures: string[]; detail?: string; family?: string };
const scalars: Record<string, string> = {
  int: 'int', long: 'int', int128: 'int', int256: 'int', double: 'float',
  string: 'str', bytes: 'bytes', Bool: 'bool', true: 'Literal[True]',
};
const proxies: Record<string, true> = { Chat: true, User: true, Message: true };
const extraInputs: Record<string, string[]> = {
  InputPeer: ['int', 'str', 'User', 'Chat', "_RawRef[Literal['InputPeer']]"],
  InputChannel: ['int', 'str', 'Chat'], InputUser: ['int', 'str', 'User'],
  InputFile: ["_RawRef[Literal['InputFile']]"],
};
const notes: Record<string, string> = {
  'messages.GetOnlines': '查询群里有多少人在线。peer 指定群，人数从结果的 onlines 读取。',
  'channels.GetMessages': '按消息 ID 查频道或超级群里的消息。channel 指定对话，id 传一组 InputMessage 对象。',
  'users.GetUsers': '批量查询用户资料。id 传一组用户，读取返回列表时跳过 None。',
  InputMessageID: '按编号选中一条消息。id 填消息 ID，不是群或用户的 ID。',
  InputMediaUploadedPhoto: '把已上传的照片作为媒体发送。file 填本次事件上传得到的文件引用。',
  _In_InputMessage: '选择要查的消息。已知消息 ID 时选 InputMessageID，给它传入整数 id。',
  _In_InputPeer: '指定要操作的对话。可传对话 ID、用户名、"me"、当前事件的 User / Chat，或 await client.resolve_peer(peer_id) 返回的引用。',
  _In_InputChannel: '选择频道或超级群。可以直接传当前事件里对应的 Chat，不能传普通群。',
  _In_InputUser: '指定一个用户。可以传用户 ID、用户名或当前事件的 User 对象。',
  _In_InputFile: '传入刚上传的文件。先调用 await client.save_file(path)，确认结果不是 None 再原样传入。路径和文件 ID 都不能替代这个引用。',
  _Out_ChatOnlines: '读取当前在线人数，看 ChatOnlines 的 onlines 字段。',
  _Out_messages_Messages: '取消息列表时先排除只有 count 的 MessagesNotModified。其余三种结果都能读 messages，列表中可能有 None。',
};

function snake(key: string) {
  const name = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  return name === 'from' ? 'from_' : name;
}

function alias(kind: string, input: boolean) {
  return (input ? '_In_' : '_Out_') + kind.replaceAll('.', '_');
}

function hint(kind: string, vector: boolean, input: boolean) {
  const type = scalars[kind] ?? (!input && proxies[kind] ? `${kind} | None` : alias(kind, input));
  return vector ? `${input ? 'Sequence' : 'list'}[${type}]` : type;
}

function field(key: string, type: string, optional: boolean) {
  return `${snake(key)}: ${type}${optional && !type.endsWith(' | None') ? ' | None' : ''}`;
}

function check(ok: boolean, where: string): asserts ok {
  if (!ok) throw new Error(`Raw API: declaration mismatch at ${where}`);
}

// A Python class can cover two distinct field sets. Its __init__ is not the wire contract:
// input-only fields on a shared class default to None so it can also be decoded.
function checkClass(body: string, input: RawRule | undefined, output: RawRule | undefined, ref: boolean) {
  const name = (input ?? output!).name;
  const incoming = new Map(input?.fields.map(f => [f[0], f]));
  const outgoing = new Map(output?.fields.map(f => [f[0], f]));
  const declarations: string[] = [];
  const params: string[] = [];
  for (const key of new Set([...outgoing.keys(), ...incoming.keys()])) {
    const i = incoming.get(key), o = outgoing.get(key);
    if (i && o) check(JSON.stringify(i) === JSON.stringify(o), `${name}.${key}`);
    const [, kind, vector, optional] = o ?? i!;
    const types = new Set<string>();
    if (i) types.add(hint(kind, vector, true));
    if (o) types.add(hint(kind, vector, false));
    const defaulted = optional || (!!output && !o);
    const declaration = field(key, [...types].join(' | '), defaulted);
    declarations.push(declaration);
    params.push(declaration + (defaulted ? ' = ...' : ''));
  }
  declarations.push(`def __init__(_obj, /${params.length ? ', *, ' + params.join(', ') : ''}) -> None: ...`);
  if (ref) declarations.push('def _wire_ref(self) -> dict[str, str]: ...');
  check(body.trim().replace(/\n +/g, '\n') === declarations.join('\n'), `${name} fields / __init__`);
}

function checkClasses(source: string, requests: boolean, references: Map<string, string>, schema: Schema) {
  const { RAW_REQUESTS, RAW_INPUTS, RAW_OUTPUTS } = schema;
  const section = requests ? 'functions' : 'types';
  const block = new RegExp(`^class ${section}:\\n([\\s\\S]*?)(?=^\\S|(?![\\s\\S]))`, 'm').exec(source)?.[1];
  check(!!block, section);
  const inputs = Object.values(requests ? RAW_REQUESTS : RAW_INPUTS);
  const outputs = requests ? [] : Object.values(RAW_OUTPUTS);
  const incoming = new Map(inputs.map(rule => [rule.name, rule]));
  const outgoing = new Map(outputs.map(rule => [rule.name, rule]));
  check(incoming.size === inputs.length && outgoing.size === outputs.length, `${section} duplicate names`);
  let namespace = '';
  for (const [, indent, member, result, body] of block.matchAll(/^( {4}| {8})class (\w+)(?:\(Request\[(.+)\]\))?:\n([\s\S]*?)(?=^ {4,8}class |(?![\s\S]))/gm)) {
    if (!result && !body.trim() && indent.length === 4) {
      namespace = member;
      continue;
    }
    const name = indent.length === 4 ? member : `${namespace}.${member}`;
    const input = incoming.get(name), output = outgoing.get(name);
    check(!!input || !!output, `${section}.${name}`);
    check(result === (requests ? hint(input!.result, input!.vector, false) : undefined), `${name} result`);
    checkClass(body, input, output, !!output && references.has(name));
    incoming.delete(name);
    outgoing.delete(name);
  }
  check(!incoming.size && !outgoing.size, `missing ${section}: ${[...incoming.keys(), ...outgoing.keys()].join(', ')}`);
}

function readAliases(source: string, references: Map<string, string>, schema: Schema): Entry[] {
  const { RAW_INPUTS, RAW_OUTPUTS, RAW_REFS, RAW_REDACTED } = schema;
  const expected = new Map<string, string[]>();
  function add(name: string, ...branches: string[]) {
    if (!expected.has(name)) expected.set(name, []);
    expected.get(name)!.push(...branches);
  }
  for (const rule of Object.values(RAW_INPUTS)) add(alias(rule.result, true), `types.${rule.name}`);
  for (const [kind, options] of Object.entries(extraInputs)) add(alias(kind, true), ...options);
  for (const rule of Object.values(RAW_OUTPUTS)) {
    add(alias(rule.result, false), `types.${rule.name}`);
    for (const [kind, names] of Object.entries(RAW_REFS)) {
      if (!names.includes(rule.name)) continue;
      add(alias(kind, true), `types.${rule.name}`);
      references.set(rule.name, kind);
    }
  }
  for (const kind of new Set(['Updates', ...Object.values(RAW_REDACTED)])) add(alias(kind, false), 'None');
  const entries: Entry[] = [];
  const aliasesUsed = new Set(source.match(/\b_(?:In|Out)_\w+\b/g));
  for (const [, name, value] of source.matchAll(/^(_(?:In|Out)_\w+): TypeAlias = (.+)$/gm)) {
    aliasesUsed.delete(name);
    check(expected.get(name)?.join(' | ') === value, name);
    expected.delete(name);
    const signatures = value.split(' | ').map(branch => {
      if (!branch.startsWith('types.')) return branch;
      const ref = name.startsWith('_In_') && references.has(branch.slice(6));
      return `raw.${branch}${ref ? '（仅限本次事件返回的原对象）' : ''}`;
    });
    entries.push({ name, group: '参数／返回别名', signatures, detail: notes[name] });
  }
  check(!expected.size, `missing aliases: ${[...expected.keys()].join(', ')}`);
  check(!aliasesUsed.size, `undefined aliases: ${[...aliasesUsed].join(', ')}`);
  check(/^    Updates: TypeAlias = _Out_Updates$/m.test(source), 'raw.base.Updates');
  return entries;
}

function constructorEntry(rule: RawRule, request: boolean, output?: RawRule): Entry {
  const params = rule.fields.map(([key, kind, vector, optional]) =>
    field(key, hint(kind, vector, true), optional) + (optional ? ' = None' : ''));
  const signatures = [`${rule.name}(${params.length ? '*, ' + params.join(', ') : ''})`];
  if (request) signatures.push(`await client.invoke(...) → ${hint(rule.result, rule.vector, false)}`);
  const details = (rule.groups ?? []).map(keys => `${keys.map(snake).join('、')} 要一起传或一起省略。`);
  if (notes[rule.name]) details.unshift(notes[rule.name]);
  if (output) {
    const required = rule.fields.filter(([key, , , optional]) => !optional && !output.fields.some(f => f[0] === key));
    if (required.length) details.push(`发送时必须填 ${required.map(f => snake(f[0])).join('、')}，即使创建对象时它们默认为 None。`);
  }
  return {
    name: `raw.${request ? 'functions' : 'types'}.${rule.name}`,
    group: request ? (rule.name.includes('.') ? rule.name.split('.')[0] : '无命名空间') : '输入构造器',
    family: request ? undefined : alias(rule.result, true), signatures, detail: details.join('\n') || undefined,
  };
}

export default {
  watch: ['../telebox/_raw.pyi', '../telebox/_schema.py', '../host/generated.ts'],
  load(files: string[]) {
    function read(name: string) {
      const file = files.find(path => basename(path) === name);
      if (!file) throw new Error(`Raw API: missing ${name}`);
      return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    }
    // Read generated data as text: importing the host would require teleproto at docs build time.
    const maps = read('_schema.py').matchAll(/^(RAW_(?:REQUESTS|INPUTS|OUTPUTS|REFS|REDACTED)) = json\.loads\((.+)\)$/gm);
    const schema = Object.fromEntries([...maps].map(([, name, encoded]) =>
      [name, JSON.parse(JSON.parse(encoded))])) as Schema;
    check(Object.keys(schema).length === 5, '_schema.py');
    const { RAW_REQUESTS, RAW_INPUTS, RAW_OUTPUTS } = schema;
    const host = /^export const RAW_REQUESTS: .+ = \{\n([\s\S]*?)\n\};/m.exec(read('generated.ts'))?.[1];
    check(!!host, 'host RAW_REQUESTS');
    const rows = host.split('\n');
    check(rows.length === Object.keys(RAW_REQUESTS).length, 'host request count');
    const tags = new Set(Object.keys(RAW_REQUESTS));
    for (const row of rows) {
      const match = /^  "([\w.]+)": \{"name":"([\w.]+)"/.exec(row);
      check(!!match && tags.delete(match[1]) && RAW_REQUESTS[match[1]].name === match[2], `host request ${row.slice(0, 80)}`);
    }
    const source = read('_raw.pyi');
    const references = new Map<string, string>();
    const aliases = readAliases(source, references, schema);
    checkClasses(source, true, references, schema);
    checkClasses(source, false, references, schema);
    const entries = Object.values(RAW_REQUESTS).map(rule => constructorEntry(rule, true));
    const count = entries.length;
    for (const [tag, rule] of Object.entries(RAW_INPUTS)) entries.push(constructorEntry(rule, false, RAW_OUTPUTS[tag]));
    for (const rule of Object.values(RAW_OUTPUTS)) {
      const ref = references.get(rule.name);
      entries.push({
        name: `raw.types.${rule.name}`, group: '输出字段', family: alias(rule.result, false),
        signatures: rule.fields.map(([key, kind, vector, optional]) => field(key, hint(kind, vector, false), optional)),
        detail: ref ? `要把这个结果传给 ${ref}，请直接传本次事件返回的原对象，不能用字段重新构造。` : undefined,
      });
    }
    entries.push(...aliases);
    return { count, inputCount: Object.keys(RAW_INPUTS).length, outputCount: Object.keys(RAW_OUTPUTS).length, entries };
  },
};
