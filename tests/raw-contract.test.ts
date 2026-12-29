import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Api, helpers } from 'teleproto';
import { RPCMessageToError, rpcErrorsDict, rpcErrorsRe } from 'teleproto/errors';
import { handleCall, rawResult, type CallScope, type Fields } from '../host/api';
import { RAW_INPUTS, RAW_OUTPUTS, RAW_REQUESTS, type RawRule } from '../host/generated';

type Reviewed = Omit<RawRule, 'ctor'> & {status: 'allowed' | 'excluded'; omitted?: Fields};
type Node = {name: string; args: Record<string, Sample>};
type Sample = string | number | boolean | Sample[] | Node | {kind: string; value: string};
type Native = Fields & {className: string; CONSTRUCTOR_ID: number; getBytes(): Buffer};
type Edge = {rule: Reviewed; field: RawRule['fields'][number]};
type Expected = null | string | number | boolean | Expected[] | {int: string} | {bytes: string} | {rich: string} |
  {type: string; attrs: Record<string, Expected>; raw?: {absent: string[]}; ref?: boolean};
type ResultSample = {native: unknown; expected: Expected};

const review = JSON.parse(readFileSync('tools/raw.coverage.json', 'utf8')) as {
  requests: Record<string, Reviewed>; inputs: Record<string, Reviewed>; outputs: Record<string, Reviewed>;
};
const policy = JSON.parse(readFileSync('tools/sdk.schema.json', 'utf8')) as {requests: string[]; opaqueInputs: Record<string, string[]>};
const approved = (rules: Record<string, Reviewed>) => Object.entries(rules).filter(([, row]) => row.status === 'allowed');
const requests = approved(review.requests), inputs = approved(review.inputs), outputs = approved(review.outputs);
const denied = Object.entries(review.requests).filter(([, row]) => row.status === 'excluded');
const python = process.env.MAIDBOX_RAW_PYTHON;
const skip = python ? false : 'set MAIDBOX_RAW_PYTHON to the Python with the MaidBox wheel installed';
const long = '9223372036854775807';
const big = helpers.returnBigInt(long);

function wheel<T>(action: string, data: unknown): T {
  assert(python);
  return JSON.parse(execFileSync(python, ['-IB', resolve('tests/raw_contract.py'), action], {
    input: JSON.stringify(data), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], maxBuffer: 16 << 20, timeout: 60_000,
  })) as T;
}

// Read the installed TL definition, not the bridge's generated factory or Python schema.
const requireHere = createRequire(resolve('package.json'));
const nativePath = (path: string) => resolve(requireHere.resolve('teleproto'), '..', path);
const schema = requireHere(nativePath('tl/generated/schema.js')) as {definitions: unknown[]};
const {decodeDefinition} = requireHere(nativePath('tl/runtime/schema.js')) as {
  decodeDefinition(schema: unknown, index: number): {
    fullName: string; constructorId: number; isFunction: boolean; result: string;
    fields: {name: string; type: string; isVector: boolean; isFlag: boolean; isFlagsIndicator: boolean}[];
  };
};
const nativeRules = new Map(schema.definitions.map((_, index) => {
  const rule = decodeDefinition(schema, index);
  return [rule.fullName, rule];
}));
const tag = (name: string) => name.replace(/(^|\.)([A-Z])/, (_, prefix, first: string) => prefix + first.toLowerCase());

function construct(name: string, args: Fields): Native {
  const Ctor = name.split('.').reduce<unknown>((parent, key) => (parent as Fields)[key], Api) as new (a: Fields) => Native;
  return new Ctor(args);
}

const peerUser = new Api.InputPeerUser({userId: big, accessHash: big});
const peerChannel = new Api.InputPeerChannel({channelId: big, accessHash: big});
const opaque = {
  InputFile: new Api.InputFile({id: big, parts: 2, name: 'raw.bin', md5Checksum: ''}),
  InputBotInlineMessageID: new Api.InputBotInlineMessageID({dcId: 2, id: big, accessHash: big}),
};
const peers = {
  InputPeer: peerUser,
  InputUser: new Api.InputUser({userId: big, accessHash: big}),
  InputChannel: new Api.InputChannel({channelId: big, accessHash: big}),
};
function boundary(run: (request: Api.AnyRequest) => unknown) {
  const refs = new Map<string, unknown>(Object.entries(opaque));
  const calls: Api.AnyRequest[] = [], resolutions: unknown[] = [];
  const client: object = {
    _entityCache: new Map(),
    async getInputEntity(value: unknown) {
      resolutions.push(value);
      if (value === 'InputChannel') return peerChannel;
      if (value === 'InputPeer' || value === 'InputUser') return peerUser;
      throw new Error('unexpected peer lookup');
    },
    async invoke(request: Api.AnyRequest) {
      calls.push(request);
      return run(request);
    },
  };
  const scope: CallScope = {client: client as CallScope['client'], refs, tmpDir: '/unused', active: () => true,
    register(value) { const key = `raw-${refs.size}`; refs.set(key, value); return key; }};
  return {calls, resolutions, scope, invoke: (request: Fields) => handleCall('invoke', 'client', {request}, scope)};
}

function rejected() {
  return boundary(() => { throw new Error('intercepted offline'); });
}

function nativeValue(value: Sample): unknown {
  if (Array.isArray(value)) return value.map(nativeValue);
  if (typeof value !== 'object') return value;
  if ('name' in value) return construct(value.name, Object.fromEntries(
    Object.entries(value.args).map(([key, item]) => [key, nativeValue(item)])));
  if (value.kind === 'bytes') return Buffer.from(value.value, 'base64');
  if (value.kind === 'ref') return opaque[value.value as keyof typeof opaque];
  if (value.kind === 'peer') return peers[value.value as keyof typeof peers];
  return helpers.returnBigInt(value.value);
}

function sameNative(actual: unknown, expected: unknown, label: string) {
  if (Array.isArray(expected)) {
    assert(Array.isArray(actual), label);
    assert.equal(actual.length, expected.length, label);
    expected.forEach((value, index) => sameNative(actual[index], value, `${label}[${index}]`));
  } else if (expected && typeof expected === 'object' && 'className' in expected) {
    const native = expected as Native;
    const rule = nativeRules.get(native.className);
    assert(rule && actual && typeof actual === 'object', label);
    assert.equal(Object.getPrototypeOf(actual), Object.getPrototypeOf(native), label);
    assert.equal((actual as Native).CONSTRUCTOR_ID, rule.constructorId, label);
    for (const field of rule.fields) if (!field.isFlagsIndicator)
      sameNative((actual as Native)[field.name], native[field.name], `${label}.${field.name}`);
  } else {
    assert.deepEqual(actual, expected, label);
  }
}

const scalars: Record<string, (i: number) => number | string | boolean | {kind: string; value: string}> = {
  int: i => i, double: i => i + 0.25, string: i => `raw-雪-${i}`, Bool: i => i % 2 === 0, true: () => true,
  bytes: i => ({kind: 'bytes', value: Buffer.from([0, i & 255, 255]).toString('base64')}),
  ...Object.fromEntries(['long', 'int128', 'int256'].map(kind => [kind,
    (i: number) => ({kind, value: ((1n << BigInt(kind === 'long' ? 62 : Number(kind.slice(3)) - 2)) + BigInt(i)).toString()})])),
};

function finiteDefaults<Row extends {result: string; fields: RawRule['fields']}>(rules: Row[], isLeaf: (kind: string) => boolean) {
  const defaults = new Map<string, Row>();
  const hasValue = (kind: string) => isLeaf(kind) || defaults.has(kind);
  // Only depend on already finite defaults. At a recursive vector leaf, [] is a valid terminator.
  for (let changed = true; changed;) {
    changed = false;
    for (const rule of rules) if (!hasValue(rule.result) &&
      rule.fields.every(([, kind, vector, optional]) => optional || vector || hasValue(kind))) {
      defaults.set(rule.result, rule);
      changed = true;
    }
  }
  return defaults;
}

function witnesses() {
  let seed = 0;
  const leaves: Record<string, (i: number) => Sample> = {
    ...scalars,
    ...Object.fromEntries(Object.keys(peers).map(kind => [kind, () => ({kind: 'peer', value: kind})])),
    ...Object.fromEntries(Object.keys(opaque).map(kind => [kind, () => ({kind: 'ref', value: kind})])),
  };
  const defaults = finiteDefaults(inputs.map(([, rule]) => rule), kind => Object.hasOwn(leaves, kind));
  function value(kind: string): Sample {
    if (Object.hasOwn(leaves, kind)) return leaves[kind](++seed);
    const rule = defaults.get(kind);
    assert(rule, `no finite input witness for ${kind}`);
    return build(rule, false);
  }
  function build(rule: Reviewed, dense: boolean, child?: {field: Edge['field']; node: Node}): Node {
    const force = rule.groups?.find(group => child && group.includes(child.field[0]));
    const args: Node['args'] = {};
    for (const [key, kind, vector, optional] of rule.fields) {
      // Supply Teleproto's auto-random scalar explicitly so byte comparison is deterministic.
      if (optional && !dense && key !== 'randomId' && key !== child?.field[0] && !force?.includes(key)) continue;
      if (key === child?.field[0]) args[key] = vector ? [child.node, value(kind)] : child.node;
      else if (vector) args[key] = dense ? [value(kind), value(kind)] : force?.includes(key) ? [value(kind)] : [];
      else args[key] = value(kind);
    }
    return {name: rule.name, args};
  }

  // One shortest path into each TL family is enough to put every variant on the invoke boundary.
  const paths = new Map<string, Edge[]>();
  const queue: {rule: Reviewed; path: Edge[]}[] = requests.map(([, rule]) => ({rule, path: []}));
  for (const {rule, path} of queue) for (const field of rule.fields) {
    const kind = field[1];
    if (paths.has(kind)) continue;
    const next = [...path, {rule, field}];
    paths.set(kind, next);
    for (const [, variant] of inputs) if (variant.result === kind) queue.push({rule: variant, path: next});
  }
  return [...requests.map(([, rule]) => ({rule, path: [] as Edge[]})), ...inputs.map(([, rule]) => {
    const path = paths.get(rule.result);
    assert(path, `no approved request reaches ${rule.name}`);
    return {rule, path};
  })].flatMap(({rule, path}) => {
    const wrap = (node: Node) => path.reduceRight((child, link) => build(link.rule, false, {node: child, field: link.field}), node);
    const cases = [{label: rule.name, node: wrap(build(rule, true))}];
    if (rule.fields.some(([key, , , opt]) => opt && key !== 'randomId'))
      cases.push({label: `${rule.name} (flags omitted)`, node: wrap(build(rule, false))});
    return cases;
  });
}

test('reviewed Raw rows agree with native TL and deny unapproved requests', async () => {
  assert.deepEqual(requests.map(([key]) => key).sort(), [...policy.requests].sort());
  assert.deepEqual(Object.keys(RAW_REQUESTS).sort(), requests.map(([key]) => key).sort());
  assert.deepEqual(Object.keys(RAW_INPUTS).sort(), inputs.map(([key]) => key).sort());
  assert.deepEqual(Object.keys(RAW_OUTPUTS).sort(), outputs.map(([key]) => key).sort());
  assert.deepEqual([...nativeRules.values()].filter(row => row.isFunction).map(row => tag(row.fullName)).sort(),
    Object.keys(review.requests).sort());
  for (const [rows, isFunction] of [[requests, true], [inputs, false], [outputs, false]] as const) for (const [key, rule] of rows) {
    const native = nativeRules.get(rule.name);
    assert(native, rule.name);
    assert.equal(tag(rule.name), key);
    assert.equal(native.isFunction, isFunction, rule.name);
    assert.equal(native.result, rule.vector ? `Vector<${rule.result}>` : rule.result, rule.name);
    assert.deepEqual(rule.fields, native.fields.filter(field => !field.isFlagsIndicator && !Object.hasOwn(rule.omitted ?? {}, field.name))
      .map(field => [field.name, field.type, field.isVector, field.isFlag || (isFunction && field.name === 'randomId' &&
        field.type === 'long' && !field.isVector)]), rule.name);
  }
  const host = rejected();
  for (const [key] of denied)
    await assert.rejects(host.invoke({_: key}), {code: 'INVALID_ARGUMENT', message: 'Unsupported Raw request'}, key);
  assert.deepEqual(host.calls, []);
  assert.deepEqual(host.resolutions, []);
});

test('every approved Raw request and input constructor reaches native TL from the installed wheel', {skip}, async () => {
  const cases = witnesses();
  const payloads = wheel<Fields[]>('encode', {cases, denied: denied.map(([, rule]) => rule.name)});
  assert.equal(payloads.length, cases.length);
  for (const [i, {label, node}] of cases.entries()) {
    const host = rejected();
    await assert.rejects(host.invoke(payloads[i]), {code: 'TELEGRAM_ERROR'}, label);
    assert.equal(host.calls.length, 1, label);
    const actual = host.calls[0], expected = nativeValue(node) as Native;
    sameNative(actual, expected, label);
    assert.deepEqual(actual.getBytes(), expected.getBytes(), label);
  }
});

test('Raw rejects extra fields and native-but-sensitive input before transport', async () => {
  const host = rejected();
  const request = {_: 'messages.getStickerSet', stickerset: {_: 'inputStickerSetShortName', shortName: 'synthetic'}, hash: 0};
  for (const invalid of [
    {...request, extra: 1},
    {...request, stickerset: {...request.stickerset, extra: 1}},
    {_: 'messages.sendMedia', peer: 'InputPeer', media: {_: 'inputMediaEmpty'}, message: 'synthetic', randomId: long,
      allowPaidStars: long},
  ]) await assert.rejects(host.invoke(invalid), {code: 'INVALID_ARGUMENT', message: 'Missing or unexpected fields'});
  await assert.rejects(host.invoke({...request, stickerset: {_: tag(new Api.InputStickerSetTonGifts().className)}}),
    {code: 'INVALID_ARGUMENT', message: 'Expected InputStickerSet'});
  assert.deepEqual(host.calls, []);
  assert.deepEqual(host.resolutions, []);
});

const node = (name: string, args: Node['args'] = {}): Node => ({name, args});
const votes = new Api.messages.VotesList({count: 1, nextOffset: '', chats: [], users: [new Api.UserEmpty({id: big})],
  votes: [new Api.MessagePeerVote({peer: new Api.PeerUser({userId: big}), option: Buffer.from([0, 255]), date: 1})]});

test('safe native results decode to Python types, including empty proxies and redacted variants', {skip}, async () => {
  const cases = [
    {node: node('account.GetContactSignUpNotification'), result: false, expected: false},
    {node: node('photos.DeletePhotos', {id: [node('InputPhotoEmpty')]}), result: [big], expected: [{int: long}]},
    {node: node('users.GetUsers', {id: [node('InputUserSelf')]}),
      result: [new Api.User({id: big, firstName: 'Raw', accessHash: big}), new Api.UserEmpty({id: big})],
      expected: [{type: 'User', attrs: {id: {int: long}, first_name: 'Raw'}}, null]},
    {node: node('messages.GetPollVotes', {peer: {kind: 'peer', value: 'InputPeer'}, id: 1, limit: 1}), result: votes,
      expected: {type: 'raw.messages.VotesList', attrs: {count: 1, next_offset: '', users: [null], chats: [], votes: [
        {type: 'raw.MessagePeerVote', attrs: {peer: {type: 'raw.PeerUser', attrs: {user_id: {int: long}}}, option: {bytes: 'AP8='}, date: 1}},
      ]}}},
    {node: node('messages.UploadMedia', {peer: {kind: 'peer', value: 'InputPeer'}, media: node('InputMediaEmpty')}),
      result: new Api.MessageMediaPaidMedia({starsAmount: big, extendedMedia: []}), expected: null},
  ];
  const requests = wheel<Fields[]>('encode', {cases: cases.map(({node}) => ({node}))});
  const outcomes = await Promise.all(cases.map(async ({node, result, expected}, i) => {
    const host = boundary(() => result);
    const value = await host.invoke(requests[i]);
    assert.equal(host.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(value), /access_?hash|stars_?amount/i);
    return {node, value, expected};
  }));
  wheel('decode', outcomes);
});

// These families intentionally use public SDK snapshots instead of generated Raw records.
const proxyVariants = {
  User: ['User', 'UserEmpty'],
  Chat: ['Chat', 'ChatEmpty', 'ChatForbidden', 'Channel', 'ChannelForbidden', 'Community', 'CommunityForbidden'],
  Message: ['Message', 'MessageEmpty', 'MessageService'],
};
function proxySample(kind: keyof typeof proxyVariants, name: string, seed: number): ResultSample {
  const id = (9007199254740992n + BigInt(seed)).toString();
  const args: Fields = {id: helpers.returnBigInt(id)};
  const attrs: Record<string, Expected> = {id: {int: id}};
  const expected = {type: kind, attrs, ref: true};
  const title = `raw-snapshot-${seed}`;
  if (kind === 'Message') {
    args.id = seed;
    attrs.id = seed;
    if (name !== 'MessageEmpty') {
      args.peerId = new Api.PeerUser({userId: helpers.returnBigInt(id)});
      args.date = 1700000000;
      attrs.chat_id = {int: id};
      attrs.caption = null;
      if (name === 'MessageService') {
        args.action = new Api.MessageActionChatEditTitle({title});
        attrs.new_chat_title = title;
        attrs.text = null;
      } else {
        args.message = title;
        attrs.text = {rich: title};
      }
    }
  } else if (name === 'User') {
    Object.assign(args, {firstName: title, phone: '000000', accessHash: big});
    Object.assign(attrs, {first_name: title, phone_number: null});
  } else if (kind === 'Chat' && name !== 'ChatEmpty') {
    Object.assign(args, {title, accessHash: big});
    if (!name.endsWith('Forbidden')) Object.assign(args, {photo: new Api.ChatPhotoEmpty(), date: 1700000000});
    if (name === 'Chat') Object.assign(args, {participantsCount: 2, version: 1});
    attrs.id = {int: name.startsWith('Chat') ? `-${id}` : `-100${id}`};
    attrs.title = title;
  }
  return {native: construct(name, args), expected: name.endsWith('Empty') ? null : expected};
}

function resultSamples() {
  let seed = 0;
  const referenceTypes = new Set(Object.values(policy.opaqueInputs).flat());
  const defaults = finiteDefaults(outputs.map(([, rule]) => rule), kind =>
    Object.hasOwn(scalars, kind) || Object.hasOwn(proxyVariants, kind));
  // Required host-only members get a genuine, finite TL value too. These values never go to Python.
  const hiddenDefaults = finiteDefaults([...nativeRules.values()].filter(row => !row.isFunction).map(row => ({
    name: row.fullName, result: row.result, fields: row.fields.filter(field => !field.isFlagsIndicator)
      .map(field => [field.name, field.type, field.isVector, field.isFlag] as const),
  })), kind => Object.hasOwn(scalars, kind) || kind === 'date');
  function hidden(kind: string, where: string): unknown {
    if (kind === 'date') return 1700000000;
    if (Object.hasOwn(scalars, kind)) return nativeValue(scalars[kind](++seed));
    const rule = hiddenDefaults.get(kind);
    assert(rule, `${where}: host-only ${kind} has no finite native fixture`);
    return construct(rule.name, Object.fromEntries(rule.fields.filter(([, , , optional]) => !optional)
      .map(([key, kind, vector]) => [key, vector ? [] : hidden(kind, `${where}.${key}`)])));
  }
  function sample(kind: string): ResultSample {
    if (Object.hasOwn(scalars, kind)) {
      const value = scalars[kind](++seed);
      const expected = typeof value !== 'object' ? value : value.kind === 'bytes' ? {bytes: value.value} : {int: value.value};
      return {native: nativeValue(value), expected};
    }
    if (Object.hasOwn(proxyVariants, kind)) {
      const family = kind as keyof typeof proxyVariants;
      return proxySample(family, proxyVariants[family][0], ++seed);
    }
    const rule = defaults.get(kind);
    assert(rule, `no finite exposed result fixture for ${kind}`);
    return build(rule, 'leaf');
  }
  function build(rule: Reviewed, mode: 'dense' | 'sparse' | 'leaf'): ResultSample {
    const args: Fields = {}, attrs: Record<string, Expected> = {}, absent: string[] = [];
    for (const [key, kind, vector, optional] of rule.fields) {
      if (optional && mode !== 'dense') {
        absent.push(key);
        if (kind === 'true' && mode === 'sparse') args[key] = false;
        continue;
      }
      if (vector) {
        const items = mode === 'leaf' ? [] : [sample(kind), sample(kind)];
        args[key] = items.map(item => item.native);
        attrs[key] = items.map(item => item.expected);
      } else {
        const item = sample(kind);
        args[key] = item.native;
        attrs[key] = item.expected;
      }
    }
    for (const field of nativeRules.get(rule.name)!.fields) {
      if (!Object.hasOwn(rule.omitted ?? {}, field.name)) continue;
      if (field.isFlag && mode !== 'dense') continue;
      const value = hidden(field.type, `${rule.name}.${field.name}`);
      args[field.name] = field.isVector ? [value] : value;
    }
    return {native: construct(rule.name, args), expected: {type: `raw.${rule.name}`, attrs, raw: {absent},
      ref: referenceTypes.has(rule.name)}};
  }
  return {build, sample, proxy: (kind: keyof typeof proxyVariants, name: string) => proxySample(kind, name, ++seed)};
}

function checkProjection(value: unknown, fixture: ResultSample, refs: Map<string, unknown>, label: string) {
  const {native, expected} = fixture;
  if (Array.isArray(expected)) {
    assert(Array.isArray(value) && Array.isArray(native), label);
    assert.equal(value.length, expected.length, label);
    expected.forEach((item, i) => checkProjection(value[i], {native: native[i], expected: item}, refs, `${label}[${i}]`));
  } else if (expected !== null && typeof expected === 'object' && 'type' in expected) {
    assert(value !== null && typeof value === 'object', label);
    const view = value as Fields;
    if (expected.raw) {
      assert.equal(view._, tag(expected.type.slice(4)), label);
      assert.deepEqual(Object.keys(view).sort(), ['_', ...Object.keys(expected.attrs), ...(expected.ref ? ['ref'] : [])].sort(), label);
      for (const [key, item] of Object.entries(expected.attrs))
        checkProjection(view[key], {native: (native as Fields)[key], expected: item}, refs, `${label}.${key}`);
    } else {
      assert.equal(view._type, expected.type, label);
      for (const key of ['accessHash', 'access_hash', 'phone', 'phone_number']) assert(!Object.hasOwn(view, key), `${label}.${key}`);
    }
    if (expected.ref) {
      assert(typeof view.ref === 'string' && view.ref, label);
      assert.equal(refs.get(view.ref), native, label);
    }
  } else {
    const wire = expected !== null && typeof expected === 'object'
      ? 'int' in expected ? expected.int : 'bytes' in expected ? expected.bytes : expected.rich : expected;
    assert.equal(value, wire, label);
  }
}

test('every open Raw return family and output variant projects to the installed Python types', {skip}, () => {
  const make = resultSamples();
  const cases: {kind: string; vector: boolean; label: string; value: unknown; expected: Expected}[] = [];
  function project(label: string, kind: string, vector: boolean, fixture: ResultSample) {
    const {scope} = rejected();
    let value: unknown;
    try { value = rawResult(fixture.native, kind, scope, vector); }
    catch (cause) { throw new Error(`${label}: native Raw result projection failed`, {cause}); }
    checkProjection(value, fixture, scope.refs, label);
    cases.push({label, kind, vector, value, expected: fixture.expected});
  }
  const families = new Map(requests.map(([, {result, vector}]) => [`${result}/${vector}`, {result, vector}]));
  for (const {result, vector} of families.values()) {
    const fixture = make.sample(result);
    const second = vector ? make.sample(result) : undefined;
    project(vector ? `Vector<${result}>` : result, result, vector, second
      ? {native: [fixture.native, second.native], expected: [fixture.expected, second.expected]} : fixture);
  }
  for (const [, rule] of outputs) {
    project(rule.name, rule.result, false, make.build(rule, 'dense'));
    if (rule.fields.some(([, , , optional]) => optional))
      project(`${rule.name} (flags omitted)`, rule.result, false, make.build(rule, 'sparse'));
  }
  for (const [kind, variants] of Object.entries(proxyVariants)) {
    const native = [...nativeRules.values()].filter(rule => !rule.isFunction && rule.result === kind).map(rule => rule.fullName);
    assert.deepEqual([...variants].sort(), native.sort(), `${kind}: classify new native snapshot variants before testing them`);
    for (const name of variants) project(name, kind, false, make.proxy(kind as keyof typeof proxyVariants, name));
  }
  wheel('decode-outputs', cases);
});

test('native RPC reason inventory survives structured TS faults and Python error classification', async t => {
  const exact = Array.from(rpcErrorsDict.keys(), reason => ({reason, capture: null}));
  const patterns = Array.from(rpcErrorsRe.keys(), pattern => {
    const capture = 37;
    const reason = pattern.source.slice(1, -1).replace('(\\d+)', String(capture));
    assert.match(reason, pattern);
    return {reason, capture};
  });
  const outcomes = [];
  const diagnostic = 'raw synthetic diagnostic: not public';
  const request = new Api.account.GetContactSignUpNotification();
  for (const {reason, capture} of [...exact, ...patterns, {reason: diagnostic, capture: null}]) {
    const native = RPCMessageToError(new Api.RpcError({errorCode: 400, errorMessage: reason}), request);
    const host = boundary(() => { throw native; });
    const error = await host.invoke({_: tag(request.className)}).then(
      () => assert.fail(`Expected RPC error: ${reason}`), (error: Error & Fields) => error);
    assert.equal(host.calls.length, 1, reason);
    const message = reason === diagnostic ? 'Telegram operation failed' : reason;
    assert.equal(error.code, String(native.code), reason);
    assert.equal(error.message, message, reason);
    if (/^(FLOOD_WAIT|FLOOD_PREMIUM_WAIT|SLOWMODE_WAIT)_/.test(reason)) assert.equal(error.value, capture, reason);
    outcomes.push({frame: {type: 'result', id: 'raw-error', ok: false,
      error: {code: error.code, message: error.message, value: error.value}},
      expected: {type: native.constructor.name, code: native.code, message,
        value: capture ?? (native as Error & {value?: unknown}).value ?? null}});
  }
  await t.test('wheel decodes the structured errors', {skip}, () => { wheel('errors', outcomes); });
});
