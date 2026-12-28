import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Files } from "../host/artifact";

const version = "0.2.0";

async function writeExecutable(path: string, script: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, script, { mode: 0o755 });
  await chmod(path, 0o755);
}

const pythonScript = `#!/bin/sh
if [ "$1" = "-IB" ] && [ "$2" = "-c" ]; then
  printf '3.13.9 '
  if [ -f "$0.version" ]; then cat "$0.version"; fi
elif [ "$*" = "-I -m pip install --disable-pip-version-check --only-binary :all: maidbox==${version}" ]; then
  echo ${version} > "$0.version"
else
  exit 1
fi
`;
const uvScript = `#!/bin/sh
case "$*" in
  --version) echo "uv 0.11.0" ;;
  "venv --seed --python 3.13 "*)
    mkdir -p "$5/bin"
    cat > "$5/bin/python" <<'EOF'
${pythonScript}
EOF
    chmod 755 "$5/bin/python" ;;
  "pip install --python $4 --only-binary :all: maidbox==${version}") echo ${version} > "$4.version" ;;
  "pip uninstall --python $4 maidbox") rm "$4.version" ;;
  *) echo "unexpected uv args: $*" >&2; exit 1 ;;
esac
`;

function uvTarget(): string {
  return process.arch === "arm64" ? "uv-aarch64-unknown-linux-musl" : "uv-x86_64-unknown-linux-musl";
}

test("reject mismatched versions before scanning and update only the selected environment", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-custom-"));
  const oldPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
  });
  const files = new Files(root, version, join(root, "custom/bin/python"));
  const signal = new AbortController().signal;
  files.prepareSync();
  await writeExecutable(files.python, pythonScript);
  await writeFile(`${files.python}.version`, "0.1.2");
  await writeFile(join(files.plugins, "hello.py"), "# keep plugin");
  process.env.PATH = `${root}:${oldPath}`;
  assert.throws(() => files.scanSync(), /需要 maidbox==0\.2\.0/);
  await assert.rejects(files.scan(signal), /当前为 0\.1\.2/);
  await writeExecutable(join(root, "uv"), "#!/bin/sh\necho offline >&2; exit 1\n");
  await assert.rejects(files.install(signal), /offline/);
  assert.equal(await files.installedVersion(), "0.1.2");
  await writeExecutable(join(root, "uv"), uvScript);
  assert.equal(await files.install(signal), "updated");
  assert.equal(await files.installedVersion(), version);
  assert.equal(await files.uninstall(signal), true);
  assert.equal(await files.uninstall(signal), false);
  assert.deepEqual(await readdir(files.runtimeDir), [".gitignore"]);
  assert.equal(await readFile(join(files.plugins, "hello.py"), "utf8"), "# keep plugin");
  for (const dir of [files.runtimeDir, files.plugins]) assert.equal(await readFile(join(dir, ".gitignore"), "utf8"), "*\n");
});

test("install creates maidbox/.venv using uv from PATH and reuses a matching package", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-uv-path-"));
  const binDir = await mkdtemp(join(tmpdir(), "maidbox-uv-bin-"));
  const oldPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });
  await writeExecutable(join(binDir, "uv"), uvScript);
  process.env.PATH = `${binDir}:${oldPath ?? ""}`;
  const files = new Files(root, version);
  files.prepareSync();
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); });
  assert.equal(await files.install(new AbortController().signal), "installed");
  assert.equal(await files.install(new AbortController().signal), "unchanged");
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual((await readdir(files.runtimeDir)).sort(), [".gitignore", ".venv"]);
});

test("install temporarily downloads, verifies, uses, and cleans up uv when absent from PATH", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-uv-dl-"));
  const binDir = await mkdtemp(join(tmpdir(), "maidbox-no-uv-"));
  const stageDir = await mkdtemp(join(tmpdir(), "maidbox-uv-stage-"));
  const oldPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
    await rm(stageDir, { recursive: true, force: true });
  });
  const tarBin = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
  for (const name of ["tar", "gzip", "sh", "mkdir", "cat", "chmod"]) {
    await symlink(execFileSync("which", [name], { encoding: "utf8" }).trim(), join(binDir, name));
  }
  process.env.PATH = binDir;

  const target = uvTarget();
  await writeExecutable(join(stageDir, target, "uv"), uvScript);
  const archivePath = join(stageDir, `${target}.tar.gz`);
  execFileSync(tarBin, ["-czf", archivePath, "-C", stageDir, target]);
  const archive = await readFile(archivePath);
  const digest = createHash("sha256").update(archive).digest("hex");

  const files = new Files(root, version);
  files.prepareSync();
  const fetch = t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    const href = String(url);
    if (href.endsWith(".sha256")) return new Response(`${digest}  ${target}.tar.gz\n`);
    if (href.endsWith(".tar.gz")) return new Response(archive);
    throw new Error(`unexpected url: ${href}`);
  });
  assert.equal(await files.install(new AbortController().signal), "installed");
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual((await readdir(files.runtimeDir)).sort(), [".gitignore", ".venv"]);

  await rm(files.venvDir, { recursive: true, force: true });
  fetch.mock.mockImplementation(async (url: string | URL) => {
    const href = String(url);
    if (href.endsWith(".sha256")) return new Response(`${"0".repeat(64)}  ${target}.tar.gz\n`);
    if (href.endsWith(".tar.gz")) return new Response(archive);
    throw new Error(`unexpected url: ${href}`);
  });
  await assert.rejects(files.install(new AbortController().signal), /摘要不匹配/);
  assert.deepEqual(await readdir(files.runtimeDir), [".gitignore"]);
  fetch.mock.mockImplementation(async () =>
    new Response(null, { status: 302, headers: { location: "http://127.0.0.1/uv.tar.gz" } }));
  await assert.rejects(files.install(new AbortController().signal), /HTTPS/);
});

test("install rejects an existing maidbox/.venv below Python 3.13 without replacing it", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-old-py-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new Files(root, version);
  files.prepareSync();
  await writeExecutable(files.python, "#!/bin/sh\necho 3.12.7\n");
  await assert.rejects(files.install(new AbortController().signal), /当前为 3\.12\.7/);
  await rm(files.python);
  await assert.rejects(files.install(new AbortController().signal), /请修复环境/);
});
