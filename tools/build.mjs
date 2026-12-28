import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { generate } from './generate.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values } = parseArgs({ options: {
  'telebox-root': { type: 'string' },
  'release-base': { type: 'string' },
  python: { type: 'string', default: 'python3' },
} });
if (!values['telebox-root'] || !values['release-base']) {
  throw new Error('Usage: npm run build -- --telebox-root PATH --release-base HTTPS_URL [--python PYTHON]');
}
const telebox = resolve(values['telebox-root']);
const releaseUrl = new URL(values['release-base']);
if (releaseUrl.protocol !== 'https:' || releaseUrl.username || releaseUrl.password ||
    /[?#]/u.test(releaseUrl.href)) {
  throw new Error('--release-base must be an HTTPS directory URL without credentials, query or fragment');
}
releaseUrl.pathname = `${releaseUrl.pathname.replace(/\/+$/, '')}/runtime.pyz`;

const python = execFileSync(values.python, ['-c', `
import sys
if sys.version_info < (3, 13):
    sys.exit('The build requires Python 3.13 or newer')
print(sys.executable)
`], { encoding: 'utf8' }).trim();
const { version, 'requires-python': requiresPython } = JSON.parse(execFileSync(python, ['-c', `
import json
import tomllib
with open('pyproject.toml', 'rb') as file:
    print(json.dumps(tomllib.load(file)['project']))
`], { cwd: root, encoding: 'utf8' }));

await generate(telebox, python);
mkdirSync(join(root, 'build'), { recursive: true });
const work = mkdtempSync(join(root, 'build', 'release-'));
try {
  const runtime = join(work, 'runtime.pyz');
  execFileSync(python, ['-I', 'tools/build-runtime.py', runtime, version], { cwd: root, stdio: 'inherit' });
  const release = {
    version,
    url: releaseUrl.href,
    sha256: createHash('sha256').update(readFileSync(runtime)).digest('hex'),
  };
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
    plugins: [{
      name: 'runtime-release',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/release$/ }, ({ resolveDir }) => {
          if (resolveDir === join(root, 'host')) return { path: 'release', namespace: 'runtime-release' };
        });
        builder.onLoad({ filter: /^release$/, namespace: 'runtime-release' }, () => ({
          contents: `export const RELEASE = ${JSON.stringify(release)}`,
          loader: 'js',
        }));
      },
    }],
  });
  const outputs = Object.values(metafile.outputs);
  const plugin = outputs[0];
  if (outputs.length !== 1 || plugin.entryPoint !== entry || !plugin.exports.includes('default') ||
      !plugin.inputs['runtime-release:release']?.bytesInOutput ||
      plugin.imports.some(({ external, path }) => !external ||
        !(path.startsWith('@utils/') || path === 'teleproto' || path.startsWith('teleproto/') || isBuiltin(path)))) {
    throw new Error('Expected one production plugin with built-in release metadata and only host externals');
  }

  const stubProject = join(work, 'wheel-source');
  mkdirSync(join(stubProject, 'stubs'), { recursive: true });
  for (const path of ['README.md', 'stubs/telebox-stubs']) {
    cpSync(join(root, path), join(stubProject, path), { recursive: true });
  }
  writeFileSync(join(stubProject, 'pyproject.toml'), `[build-system]
requires = ["setuptools==82.0.1"]
build-backend = "setuptools.build_meta"

[project]
name = "telebox-stubs"
version = ${JSON.stringify(version)}
description = "PEP 561 type stubs for MaidBox"
readme = "README.md"
requires-python = ${JSON.stringify(requiresPython)}

[tool.setuptools]
packages = ["telebox-stubs"]
package-dir = { "" = "stubs" }
include-package-data = false

[tool.setuptools.package-data]
telebox-stubs = ["*.pyi"]
`);
  execFileSync('uv', ['build', '--wheel', '--python', python, '--no-python-downloads', '--out-dir', work, stubProject], {
    cwd: root, stdio: 'inherit', env: { ...process.env, SOURCE_DATE_EPOCH: '315532800', TZ: 'UTC' },
  });
  const wheel = `telebox_stubs-${version}-py3-none-any.whl`;
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  for (const name of [wheel, 'runtime.pyz', 'maidbox.ts']) renameSync(join(work, name), join(dist, name));
  console.log(`Built ${entry} and the matching ${version} runtime and stub wheel in dist/`);
  console.log(`runtime.pyz SHA-256: ${release.sha256}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
