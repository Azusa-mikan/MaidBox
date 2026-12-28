const assert = require('node:assert/strict');
const { copyFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');

const root = process.cwd();
const requireLocal = createRequire(join(root, 'package.json'));
const file = join(root, 'plugins', 'maidbox.ts');
const runtime = join(root, 'maidbox', 'runtime.pyz');
const artifact = process.argv[2];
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
  const uninstalled = loadPlugin();
  assert.deepEqual(Object.keys(uninstalled.cmdHandlers), ['maid']);
  assert(!existsSync(runtime), 'Loading alone must not download the runtime');
  async function runMaid(action = '') {
    let reply;
    await uninstalled.cmdHandlers.maid({
      out: true, senderId: 123n, message: `.maid ${action}`,
      edit: async ({ text }) => { reply = text; },
    });
    return reply;
  }
  assert.deepEqual((await runMaid()).match(/\.maid \w+/g),
    ['.maid install', '.maid status', '.maid reload', '.maid uninstall']);
  assert.match(await runMaid('status'), /状态：未安装[\s\S]*\.maid install/);
  if (process.env.MAIDBOX_ARTIFACT_INSTALL === '1') {
    const reply = await runMaid('install');
    assert(existsSync(runtime), `Local HTTPS install failed: ${reply}`);
    assert.deepEqual(readFileSync(runtime), readFileSync(artifact));
  } else {
    copyFileSync(artifact, runtime);
  }

  assert.equal(typeof loadPlugin().cmdHandlers.hello, 'function', 'Offline startup scan must register hello');
  for (const dir of ['maidbox', 'maidbox_plugins']) {
    const ignore = readFileSync(join(root, dir, '.gitignore'), 'utf8');
    assert(ignore === '*' || ignore === '*\n', `${dir}/.gitignore must contain just *`);
  }

  writeFileSync(runtime, Buffer.concat([readFileSync(artifact), Buffer.from([0])]));
  execFileSync(process.env.MAIDBOX_PYTHON, [runtime, '--scan', join(root, 'maidbox_plugins')], { timeout: 10_000 });
  assert.equal(loadPlugin().cmdHandlers.hello, undefined, 'A valid zipapp with different bytes must fail SHA-256 verification');
  assert.match(await runMaid('uninstall'), /已卸载 Python 运行时/);
  assert(!existsSync(runtime), '.maid uninstall must remove the runtime');
}

check().catch(error => { console.error(error); process.exitCode = 1; });
