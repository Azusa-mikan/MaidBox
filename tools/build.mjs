import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import pkg from '../package.json' with { type: 'json' };
import { generate } from './generate.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  'telebox-root': { type: 'string' },
  python: { type: 'string', default: 'python3' },
} });
const python = execFileSync(values.python, ['-c', `
import sys, tomllib
if sys.version_info < (3, 13):
    sys.exit('The build requires Python 3.13 or newer')
with open('pyproject.toml', 'rb') as file:
    if tomllib.load(file)['project']['version'] != sys.argv[1]:
        sys.exit('pyproject.toml and package.json versions must match')
print(sys.executable)
`, pkg.version], { cwd: root, encoding: 'utf8' }).trim();

if (values['telebox-root']) await generate(resolve(values['telebox-root']), python);
mkdirSync(join(root, 'build'), { recursive: true });
const work = mkdtempSync(join(root, 'build', 'release-'));
try {
  execFileSync('uv', ['build', '--wheel', '--python', python, '--no-python-downloads', '--out-dir', work], {
    cwd: root, stdio: 'inherit', env: { ...process.env, SOURCE_DATE_EPOCH: '315532800', TZ: 'UTC' },
  });
  const entry = 'host/maidbox.ts';
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile: join(work, 'maidbox.ts'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['@utils/*', 'teleproto'],
    metafile: true,
  });
  const outputs = Object.values(metafile.outputs);
  const plugin = outputs[0];
  if (outputs.length !== 1 || plugin.entryPoint !== entry || !plugin.exports.includes('default') ||
      !plugin.inputs['package.json']?.bytesInOutput ||
      plugin.imports.some(({ external, path }) => !external ||
        !(path.startsWith('@utils/') || path === 'teleproto' || path.startsWith('teleproto/') || isBuiltin(path)))) {
    throw new Error('Expected one production plugin with built-in version and only host externals');
  }
  const wheel = `maidbox-${pkg.version}-py3-none-any.whl`;
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  for (const name of [wheel, 'maidbox.ts']) renameSync(join(work, name), join(dist, name));
  console.log(`Built maidbox.ts and ${wheel} in dist/`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
