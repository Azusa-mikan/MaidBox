const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { fixedTelegram } = require('./check-telegram.cjs');

const root = process.cwd();
const requireLocal = createRequire(join(root, 'package.json'));
const file = join(root, 'plugins', 'maidbox.ts');
const python = join(root, 'maidbox', '.venv', 'bin', 'python');
const { Plugin } = requireLocal('@utils/pluginBase');
const { GenerationContext } = requireLocal('@utils/generationContext');
const { getPluginEntry, loadPluginsForRuntime, setPrefixes, unloadPluginsForRuntime } = requireLocal('@utils/pluginManager');
const { registerRuntimeAccess } = requireLocal('@utils/runtimeAccess');
const plugins = join(root, 'maidbox_plugins');
const packageEntry = join(plugins, 'hello', '__init__.py');
const lifecycleLog = join(plugins, 'lifecycle.log');
const runtime = { meId: '123' };
registerRuntimeAccess({
  getCurrentGeneration: () => runtime.generation,
  tryGetCurrentRuntime: () => runtime,
  getGlobalClient: async () => runtime.client,
});
setPrefixes(['.']);

function loadPlugin() {
  delete requireLocal.cache[requireLocal.resolve(file)];
  const { default: plugin } = requireLocal(file);
  assert(plugin instanceof Plugin, 'Bundle must use the native TeleBox Plugin class');
  assert.equal(typeof plugin.cmdHandlers.maid, 'function');
  return plugin;
}

async function check() {
  let plugin = loadPlugin();
  assert.equal(typeof plugin.cmdHandlers.hello, 'function', 'Offline wheel must register hello');
  async function runMaid(action = '') {
    let reply;
    await plugin.cmdHandlers.maid({
      out: true, senderId: 123n, message: `.maid ${action}`,
      edit: async ({ text }) => { reply = text; },
    });
    return reply;
  }
  const help = await runMaid();
  for (const action of ['install', 'status', 'reload', 'uninstall', 'list', 'info', 'enable', 'disable']) {
    assert(help.includes(`.maid ${action}`), help);
  }
  assert.match(await runMaid('uninstall'), /已卸载 Python 运行时/);
  assert(existsSync(python) && existsSync(packageEntry));
  execFileSync(python, ['-IB', '-c', `
from importlib.util import find_spec
from pathlib import Path
from sysconfig import get_path
site = Path(get_path('purelib'))
assert find_spec('telebox') is None
assert not (site / 'telebox').exists() and not list(site.glob('maidbox-*.dist-info'))
`]);
  plugin = loadPlugin();
  assert.deepEqual(Object.keys(plugin.cmdHandlers), ['maid']);
  assert.match(await runMaid('status'), /状态：未安装[\s\S]*\.maid install/);
  assert.match(await runMaid('install'), /已安装 Python 运行时/);
  assert.match(await runMaid('install'), /配套 Python 运行时已安装/);
  assert.match(await runMaid('status'), /状态：已停止[\s\S]*运行时：maidbox==/);
  const { client, handlers, message, requests, ada, grace } = fixedTelegram(requireLocal);
  runtime.generation = 1;
  runtime.context = new GenerationContext(runtime.generation);
  runtime.signal = runtime.context.signal;
  runtime.client = client;
  try {
    await loadPluginsForRuntime(runtime);
    plugin = getPluginEntry('maid')?.plugin;
    assert(plugin instanceof Plugin);
    assert.equal(getPluginEntry('hello')?.plugin, plugin, 'Reinstall must register hello via TeleBox');
    let status;
    const deadline = Date.now() + 20_000;
    do {
      status = await runMaid('status');
      if (status.includes('状态：运行中')) break;
      await delay(50);
    } while (Date.now() < deadline);
    assert.match(status, /状态：运行中/);
    assert.equal(readFileSync(lifecycleLog, 'utf8'), 'load\n');
    assert.match(await runMaid('list'), /artifact_smoke/);
    assert.match(await runMaid('info artifact_smoke'), /入口：hello\/__init__\.py[\s\S]*状态：已启用[\s\S]*版本：1\.2\.3/);
    assert.match(await runMaid('disable artifact_smoke'), /状态：未启用/);
    assert.equal(readFileSync(lifecycleLog, 'utf8'), 'load\nunload\n');
    assert.equal(getPluginEntry('hello')?.plugin, plugin, 'Single-plugin management must not rebuild the native index');
    assert.match(await runMaid('enable artifact_smoke'), /状态：已启用/);
    assert.equal(readFileSync(lifecycleLog, 'utf8'), 'load\nunload\nload\n');
    assert.match(await runMaid('reload artifact_smoke'), /状态：已启用/);
    assert.equal(readFileSync(lifecycleLog, 'utf8'), 'load\nunload\nload\nunload\nload\n');
    // Remove the only Python message listener; an active conversation must still receive early updates.
    assert.match(await runMaid('disable observe'), /状态：未启用/);
    await plugin.cmdHandlers.hello(message(50, '.hello'));
    writeFileSync(join(plugins, 'command-returned'), '');
    assert.deepEqual(JSON.parse(readFileSync(join(plugins, 'command.json'), 'utf8')), {
      edited: ['A😀B', 3, 'B'], single: ada, batch: [grace, ada], raw: grace,
      history: Array.from({ length: 35 }, (_, index) => 100 - index), reply: [52, 'early reply'],
    });
    assert(!existsSync(join(plugins, 'listener-ran')), 'A disabled listener received a conversation reply');
    const background = join(plugins, 'background.json');
    const backgroundDeadline = Date.now() + 8_000;
    while (!existsSync(background) && Date.now() < backgroundDeadline) await delay(25);
    assert.deepEqual(JSON.parse(readFileSync(background, 'utf8')), { stale: 'INVALID_REF', fresh: grace });
    assert.deepEqual(requests.edits, [[50, 3, 1]]);
    assert.deepEqual(requests.users, [[ada], [grace, ada], [grace], [grace]]);
    assert.deepEqual(requests.history, [[0, 35], [68, 2]]);
    assert.deepEqual(requests.sends, ['artifact prompt']);
  } finally {
    await unloadPluginsForRuntime(runtime);
    assert((await runtime.context.drain()).completed, 'TeleBox generation did not drain');
  }
  assert.equal(handlers.size, 0, 'TeleBox event handlers were not removed');
  assert.equal(readFileSync(lifecycleLog, 'utf8'), 'load\nunload\nload\nunload\nload\nunload\n');
  for (const dir of ['maidbox', 'maidbox_plugins']) {
    const ignore = readFileSync(join(root, dir, '.gitignore'), 'utf8');
    assert(ignore === '*' || ignore === '*\n', `${dir}/.gitignore must contain just *`);
  }
}

check().catch(error => { console.error(error); process.exitCode = 1; });
