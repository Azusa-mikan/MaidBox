import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { describeMethods, requireSameSignatures } from '../tools/methods-native.mjs';
import { renderHost } from '../tools/methods-render.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'maidbox-methods-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const install = join(root, 'node_modules/teleproto');
  const put = (path, value) => {
    const file = join(root, path);
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, value);
  };
  put('host/api.ts', `
export type Fields = Record<string, unknown>;
export type CallScope = {client: import('teleproto').TelegramClient};
export type Handler = (p: Fields, s: CallScope, id: string) => Promise<unknown>;
`);
  put('node_modules/teleproto/index.d.ts', `export { TelegramClient } from './client/TelegramClient';`);
  put('node_modules/teleproto/tl/generated/api.d.ts', 'export namespace Api { export class User {} }');
  const upstream = (option, overload = '') => put('node_modules/teleproto/client/TelegramClient.d.ts', `
export declare class TelegramClient {
  /** Tell a peer whether notifications are muted. */
  setMuted(peerName: string, visibleOnly${option}: boolean): Promise<boolean>;
  ${overload}
  ping(): Promise<boolean>;
}
`);
  return {root, install, put, upstream};
}

test('native optionality and overload drift alter the generated contract', t => {
  const {root, install, upstream} = fixture(t);
  upstream('?');
  const rules = {setMuted: {overload: 0}, ping: {}};
  const first = describeMethods(root, install, {}, rules);
  assert.deepEqual(first.inferred.set_muted.args, [['peer_name', 'str'], ['visible_only', 'bool | None', 'None']]);
  assert.equal(first.inferred.set_muted.doc, 'Tell a peer whether notifications are muted.');
  assert.deepEqual(first.inferred.ping.args, []);

  upstream('');
  const required = describeMethods(root, install, {}, rules);
  assert.deepEqual(required.inferred.set_muted.args[1], ['visible_only', 'bool']);
  assert.throws(() => requireSameSignatures(first.snapshot, required.snapshot), /changed Teleproto declaration.*setMuted.*\[set_muted\]/);

  upstream('?', 'setMuted(peerName: string): Promise<boolean>;');
  const overloaded = describeMethods(root, install, {}, rules);
  assert.throws(() => requireSameSignatures(first.snapshot, overloaded.snapshot), /changed Teleproto declaration.*setMuted/);
});

test('Raw constructors use TL field requiredness, not the Partial constructor', t => {
  const {root, install, put, upstream} = fixture(t);
  upstream('?');
  const rules = {'contacts.Block': {name: 'block_user', omit: ['myStoriesFrom'], rename: {id: 'user_id'}}};
  const shape = optional => put('node_modules/teleproto/tl/generated/api.d.ts', `
export namespace Api {
  export namespace contacts {
    export class Block {
      constructor(params: Partial<{id${optional}: string; myStoriesFrom?: boolean}>);
      id${optional}: string;
      myStoriesFrom?: boolean;
      __response: boolean;
    }
  }
}
`);
  shape('');
  const first = describeMethods(root, install, {}, rules);
  assert.deepEqual(first.inferred.block_user.args, [['user_id', 'str']]);
  shape('?');
  const optional = describeMethods(root, install, {}, rules);
  assert.deepEqual(optional.inferred.block_user.args, [['user_id', 'str | None', 'None']]);
  assert.throws(() => requireSameSignatures(first.snapshot, optional.snapshot), /changed Teleproto declaration.*Block.*\[block_user\]/);
});

test('re-exported compiled adapters are checked before generation', t => {
  const {root, install, put, upstream} = fixture(t);
  upstream('?');
  put('host/messages.ts', `export { custom } from './helpers';`);
  const methods = {custom: {domain: 'messages', args: [], returns: 'bool'}};
  put('host/helpers.ts', `export function custom() { return true; }`);
  assert.throws(() => describeMethods(root, install, methods), /messages\.custom: expected Handler/);
  put('host/helpers.ts', `import type {Fields, CallScope} from './api';
export async function custom(_: Fields, scope: CallScope) { return scope.client.ping(); }`);
  const first = describeMethods(root, install, methods);
  put('host/helpers.ts', `export async function custom() { return true; }`);
  const changed = describeMethods(root, install, methods);
  assert.throws(() => requireSameSignatures(first.snapshot, changed.snapshot), /removed Teleproto declaration.*ping.*\[custom\]/);
});

test('computed member signatures survive separate TypeScript programs but still detect drift', t => {
  const {root, install, put} = fixture(t);
  const write = itemType => put('node_modules/teleproto/client/TelegramClient.d.ts', `
export interface Options {
  [Symbol.iterator](): Iterator<${itemType}>;
  [Symbol.toStringTag]: string;
}
export declare class TelegramClient {
  configure(options: Options): Promise<boolean>;
}
`);
  const methods = {configure: {domain: 'messages', args: [], returns: 'bool'}};
  put('host/messages.ts', `import type {Fields, CallScope} from './api';
export async function configure(_: Fields, scope: CallScope) {
  return scope.client.configure({ *[Symbol.iterator]() { yield 'item'; }, [Symbol.toStringTag]: 'options' });
}`);
  write('string');
  const {snapshot} = describeMethods(root, install, methods);
  requireSameSignatures(snapshot, describeMethods(root, install, methods).snapshot);
  write('string | number');
  const changed = describeMethods(root, install, methods);
  assert.throws(() => requireSameSignatures(snapshot, changed.snapshot), /changed Teleproto declaration.*TelegramClient\.configure/);
});

test('generated dispatch validates fields before resolving cyclic re-exports or native methods', async t => {
  const {root, install, upstream} = fixture(t);
  upstream('?');
  const {inferred} = describeMethods(root, install, {}, {setMuted: {}, ping: {}});
  const methods = {...inferred, download_media: {domain: 'media', args: [['message', 'str']], returns: 'str'}};
  const {outputText} = ts.transpileModule(renderHost({methods}), {compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext,
  }});
  const fail = (code, message) => { throw new Error(message, {cause: code}); };
  const api = {
    fault: fail, invalid: message => fail('INVALID_ARGUMENT', message),
    isPlain: value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype,
    plain: value => value, text: value => value, bool: value => value,
    requireActive: scope => { if (!scope.active) fail('EVENT_CLOSED', 'Closed'); },
  };
  const exports = {};
  let transfer;
  const media = {__esModule: true, get download_media() { return transfer.download_media; }};
  new Function('require', 'exports', outputText)(name => {
    if (name === './media') return media;
    assert.equal(name, './api');
    return api;
  }, exports);
  const calls = [];
  const scope = {active: true, client: {ping: async () => true, setMuted: async (...args) => {
    calls.push(args);
    return false;
  }}};
  const dispatch = (name, fields) => exports.dispatchClient(name, fields, scope, 'call1');
  await assert.rejects(dispatch('constructor', {}), {cause: 'UNKNOWN_METHOD'});
  await assert.rejects(dispatch('set_muted', {peer_name: ['alice']}), {cause: 'INVALID_ARGUMENT'});
  await assert.rejects(dispatch('set_muted', {peer_name: 'alice', visible_only: 'yes'}), {cause: 'INVALID_ARGUMENT'});
  await assert.rejects(dispatch('ping', {cursor: 'nonpaged'}), {cause: 'INVALID_ARGUMENT'});
  await assert.rejects(dispatch('download_media', {message: 12}), {cause: 'INVALID_ARGUMENT'});
  assert.deepEqual(calls, []);
  assert.equal(await dispatch('set_muted', {peer_name: 'alice', visible_only: true}), false);
  assert.deepEqual(calls, [['alice', true]]);
  transfer = {download_media: async () => '/tmp/downloaded'};
  assert.equal(await dispatch('download_media', {message: 'test-file'}), '/tmp/downloaded');
});
