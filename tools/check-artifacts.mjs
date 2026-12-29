import { execFileSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  'telebox-root': { type: 'string' },
  python: { type: 'string', default: 'python3' },
} });
if (!values['telebox-root']) {
  throw new Error('Usage: npm run check:artifacts -- --telebox-root PATH [--python PYTHON]');
}
const telebox = resolve(values['telebox-root']);
const dist = join(root, 'dist');
assert(lstatSync(dist).isDirectory());
assert.deepEqual(readdirSync(dist).filter(name => /\.[cm]?[jt]s$/u.test(name)), ['maidbox.ts']);
assert(lstatSync(join(dist, 'maidbox.ts')).isFile());
const instance = mkdtempSync(join(tmpdir(), 'maidbox-artifacts-'));
try {
  const python = execFileSync(values.python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
  execFileSync(python, ['-IB', join(root, 'tools/check-artifacts.py'), root, instance], {
    stdio: 'inherit', timeout: 180_000,
  });
  symlinkSync(join(telebox, 'node_modules'), join(instance, 'node_modules'), 'dir');
  mkdirSync(join(instance, 'src', 'plugin'), { recursive: true });
  for (const name of readdirSync(join(telebox, 'src'))) {
    if (name !== 'plugin') symlinkSync(join(telebox, 'src', name), join(instance, 'src', name));
  }
  cpSync(join(telebox, 'tsconfig.json'), join(instance, 'tsconfig.json'));
  cpSync(join(telebox, 'package.json'), join(instance, 'package.json'));
  mkdirSync(join(instance, 'plugins'));
  cpSync(join(dist, 'maidbox.ts'), join(instance, 'plugins', 'maidbox.ts'));
  const uvConfig = join(instance, 'uv.toml');
  writeFileSync(uvConfig, '[pip]\nno-index = true\n');
  execFileSync(process.execPath, [
    `--localstorage-file=${join(instance, 'localstorage')}`,
    '-r', join(telebox, 'node_modules/tsconfig-paths/register'),
    '-r', join(telebox, 'scripts/esbuild-register.cjs'),
    join(root, 'tools/check-plugin.cjs'),
  ], {
    cwd: instance, stdio: 'inherit', timeout: 60_000,
    env: { ...process.env, MAIDBOX_PYTHON: undefined, TS_NODE_PROJECT: join(instance, 'tsconfig.json'),
      UV_NO_CONFIG: undefined, UV_CONFIG_FILE: uvConfig, UV_OFFLINE: '1', UV_FIND_LINKS: dist,
      UV_COMPILE_BYTECODE: undefined, PIP_NO_INDEX: '1', PIP_FIND_LINKS: dist },
  });
  console.log('Verified wheel installation, static scanning, TeleBox plugin management, and offline removal/reinstall.');
} finally {
  rmSync(instance, { recursive: true, force: true });
}
