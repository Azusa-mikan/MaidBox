import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { describeMethods, requireSameSignatures } from './methods-native.mjs';
import { renderHost, renderPython } from './methods-render.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const schema = JSON.parse(readFileSync(new URL('./methods.schema.json', import.meta.url), 'utf8'));
const snapshotPath = new URL('./methods.signatures.json', import.meta.url);

function installedLibrary(teleboxRoot) {
  if (ts.version !== '6.0.3') throw new Error(`Methods generation requires TypeScript 6.0.3; found ${ts.version}`);
  const local = createRequire(resolve(teleboxRoot, 'package.json'));
  const install = dirname(local.resolve('teleproto'));
  const {version} = JSON.parse(readFileSync(resolve(install, 'package.json'), 'utf8'));
  if (version !== schema.teleproto) throw new Error(`Methods generation requires Teleproto ${schema.teleproto}; found ${version}`);
  return install;
}

export async function generateMethods(teleboxRoot, python = 'python3', {updateSignatures = false} = {}) {
  const {snapshot, inferred} = describeMethods(root, installedLibrary(teleboxRoot), schema.methods, schema.native);
  if (!updateSignatures) requireSameSignatures(JSON.parse(readFileSync(snapshotPath, 'utf8')), snapshot);
  const methods = Object.fromEntries(Object.entries({...schema.methods, ...inferred}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const source = {...schema, methods};
  const py = renderPython(source), host = renderHost(source);
  execFileSync(python, ['-c', 'import ast, sys; ast.parse(sys.stdin.read(), "telebox/_methods.py")'], {input: py});
  if (updateSignatures) writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2) + '\n');
  writeFileSync(resolve(root, 'telebox/_methods.py'), py);
  writeFileSync(resolve(root, 'host/methods.ts'), host);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const update = args[0] === '--update-signatures';
  if (update) args.shift();
  if (args.length < 1 || args.length > 2) {
    console.error('Usage: node tools/generate-methods.mjs [--update-signatures] <telebox-root> [python]');
    process.exitCode = 2;
  } else await generateMethods(resolve(args[0]), args[1], {updateSignatures: update});
}
