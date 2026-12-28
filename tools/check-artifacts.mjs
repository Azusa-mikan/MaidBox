import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  'telebox-root': { type: 'string' },
  python: { type: 'string', default: 'python3' },
  install: { type: 'boolean', default: false },
} });
if (!values['telebox-root']) {
  throw new Error('Usage: npm run check:artifacts -- --telebox-root PATH [--python PYTHON] [--install]');
}
const telebox = resolve(values['telebox-root']);
const dist = join(root, 'dist');
assert.deepEqual(readdirSync(dist).filter(name => /\.[cm]?[jt]s$/u.test(name)).sort(), ['maidbox.ts']);
const instance = mkdtempSync(join(tmpdir(), 'maidbox-artifacts-'));
try {
  const python = execFileSync(values.python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
  execFileSync(python, ['-I', join(root, 'tools/check-artifacts.py'), root, instance], {
    stdio: 'inherit', timeout: 15_000,
  });
  for (const dir of ['node_modules', 'src']) symlinkSync(join(telebox, dir), join(instance, dir), 'dir');
  cpSync(join(telebox, 'tsconfig.json'), join(instance, 'tsconfig.json'));
  cpSync(join(telebox, 'package.json'), join(instance, 'package.json'));
  mkdirSync(join(instance, 'plugins'));
  mkdirSync(join(instance, 'maidbox'));
  cpSync(join(dist, 'maidbox.ts'), join(instance, 'plugins', 'maidbox.ts'));
  execFileSync(process.execPath, [
    `--localstorage-file=${join(instance, 'localstorage')}`,
    '-r', join(telebox, 'node_modules/tsconfig-paths/register'),
    '-r', join(telebox, 'scripts/esbuild-register.cjs'),
    join(root, 'tools/check-plugin.cjs'), join(dist, 'runtime.pyz'),
  ], {
    cwd: instance, stdio: 'inherit', timeout: 60_000,
    env: { ...process.env, MAIDBOX_PYTHON: python, TS_NODE_PROJECT: join(instance, 'tsconfig.json'),
      MAIDBOX_ARTIFACT_INSTALL: values.install ? '1' : '0' },
  });
  console.log('Verified runtime scan manifests, stub-only wheel and standalone TeleBox plugin.');
} finally {
  rmSync(instance, { recursive: true, force: true });
}
