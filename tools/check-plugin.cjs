const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');

const root = process.cwd();
const requireLocal = createRequire(join(root, 'package.json'));
const file = join(root, 'plugins', 'maidbox.ts');
const python = join(root, 'maidbox', '.venv', 'bin', 'python');
const { Plugin } = requireLocal('@utils/pluginBase');
const { registerRuntimeAccess } = requireLocal('@utils/runtimeAccess');
registerRuntimeAccess({ tryGetCurrentRuntime: () => ({ meId: '123' }) });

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
  assert.deepEqual((await runMaid()).match(/\.maid \w+/g),
    ['.maid install', '.maid status', '.maid reload', '.maid uninstall']);
  assert.match(await runMaid('uninstall'), /已卸载 Python 运行时/);
  assert(existsSync(python) && existsSync(join(root, 'maidbox_plugins', 'hello.py')));
  plugin = loadPlugin();
  assert.deepEqual(Object.keys(plugin.cmdHandlers), ['maid']);
  assert.match(await runMaid('status'), /状态：未安装[\s\S]*\.maid install/);
  assert.match(await runMaid('install'), /已安装 Python 运行时/);
  assert.match(await runMaid('install'), /配套 Python 运行时已安装/);
  assert.match(await runMaid('status'), /状态：已停止[\s\S]*运行时：maidbox==/);
  assert.equal(typeof loadPlugin().cmdHandlers.hello, 'function', 'Reinstall must register hello');
  for (const dir of ['maidbox', 'maidbox_plugins']) {
    const ignore = readFileSync(join(root, dir, '.gitignore'), 'utf8');
    assert(ignore === '*' || ignore === '*\n', `${dir}/.gitignore must contain just *`);
  }
}

check().catch(error => { console.error(error); process.exitCode = 1; });
