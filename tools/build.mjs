import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import pkg from '../package.json' with { type: 'json' };
import lock from '../package-lock.json' with { type: 'json' };

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  'telebox-root': { type: 'string' },
  python: { type: 'string', default: 'python3' },
} });
if (lock.version !== pkg.version || lock.packages[''].version !== pkg.version) {
  throw new Error('package.json and package-lock.json versions must match');
}
const python = execFileSync(values.python, ['-I', '-c', `
import sys, tomllib
if sys.version_info < (3, 13):
    sys.exit('The build requires Python 3.13 or newer')
with open('pyproject.toml', 'rb') as file:
    if tomllib.load(file)['project']['version'] != sys.argv[1]:
        sys.exit('pyproject.toml and package.json versions must match')
print(sys.executable)
`, pkg.version], { cwd: root, encoding: 'utf8' }).trim();

if (values['telebox-root'] !== undefined) {
  if (!values['telebox-root']) throw new Error('--telebox-root requires a path');
  const teleboxRoot = resolve(values['telebox-root']);
  const { generate } = await import('./generate.mjs');
  await generate(teleboxRoot, python);
  const { generateMethods } = await import('./generate-methods.mjs');
  await generateMethods(teleboxRoot, python);
  execFileSync(python, ['tools/generate-public.py'], { cwd: root, stdio: 'inherit' });
}
const buildDir = join(root, 'build');
mkdirSync(buildDir, { recursive: true });
const work = mkdtempSync(join(buildDir, 'release-'));
try {
  // Build against a fresh source tree so setuptools can't reuse removed files from build/lib.
  const source = join(work, 'source');
  mkdirSync(source);
  for (const name of ['pyproject.toml', 'README.md']) copyFileSync(join(root, name), join(source, name));
  cpSync(join(root, 'telebox'), join(source, 'telebox'), { recursive: true, filter: path => {
    const name = basename(path);
    if (name.startsWith('.') || name === '__pycache__') return false;
    const entry = lstatSync(path);
    return entry.isDirectory() || (entry.isFile() && /(?:\.pyi?$|^py\.typed$)/u.test(name));
  } });
  execFileSync('uv', ['build', source, '--wheel', '--python', python, '--no-python-downloads', '--out-dir', work], {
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
  const artifacts = [wheel, 'maidbox.ts'];
  if (readdirSync(work).filter(name => /\.whl$/iu.test(name)).join() !== wheel) {
    throw new Error(`Build did not produce exactly ${wheel}`);
  }
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  if (!lstatSync(dist).isDirectory()) throw new Error('dist must be a real directory');
  const previous = readdirSync(dist, { withFileTypes: true }).filter(entry =>
    entry.name === 'maidbox.ts' || /\.whl$/iu.test(entry.name));
  for (const entry of previous) {
    if (!entry.isFile() || (entry.name !== 'maidbox.ts' && !/^maidbox-[^-]+-py3-none-any\.whl$/u.test(entry.name))) {
      throw new Error(`Unexpected artifact dist/${entry.name}; move it out of dist before building`);
    }
  }
  if (previous.length) {
    const backup = mkdtempSync(join(buildDir, 'previous-'));
    for (const { name } of previous) renameSync(join(dist, name), join(backup, name));
    console.log(`Previous artifacts preserved in ${backup}`);
  }
  for (const name of artifacts) renameSync(join(work, name), join(dist, name));
  console.log(`Built maidbox.ts and ${wheel} in dist/`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
