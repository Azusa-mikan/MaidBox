import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Files } from "../host/artifact";

const payload = "verified-runtime";
const release = { version: "0.1.0", url: "https://127.0.0.1/runtime.pyz", sha256: createHash("sha256").update(payload).digest("hex") };

async function writeExecutable(path: string, script: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, script, { mode: 0o755 });
  await chmod(path, 0o755);
}

async function fakeUvScript(venvTargetVersion = "3.13.9"): Promise<string> {
  return `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "uv 0.11.0"
  exit 0
fi
if [ "$1" = "venv" ] && [ "$2" = "--seed" ] && [ "$3" = "--python" ] && [ "$4" = ">=3.13" ]; then
  mkdir -p "$5/bin"
  cat > "$5/bin/python" <<'EOF'
#!/bin/sh
echo "${venvTargetVersion}"
EOF
  chmod 755 "$5/bin/python"
  exit 0
fi
echo "unexpected uv args: $*" >&2
exit 1
`;
}

function uvTarget(): string {
  return process.arch === "arm64" ? "uv-aarch64-unknown-linux-musl" : "uv-x86_64-unknown-linux-musl";
}

test("install leaves the previous runtime on digest failure and avoids re-downloading a match", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-artifact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new Files(root, release);
  const signal = new AbortController().signal;
  files.prepareSync();
  await writeFile(files.artifact, "previous-runtime");
  await writeFile(join(files.plugins, "hello.py"), "# keep plugin");
  await writeExecutable(files.python, "#!/bin/sh\necho 3.13.9\n");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("incorrect-runtime"));
  await assert.rejects(files.install(signal), /摘要/);
  assert.equal(await readFile(files.artifact, "utf8"), "previous-runtime");
  assert.deepEqual((await readdir(files.runtimeDir)).sort(), [".gitignore", ".venv", "runtime.pyz"]);
  fetch.mock.mockImplementation(async () => new Response(payload));
  assert.equal(await files.install(signal), "updated");
  assert.equal(await readFile(files.artifact, "utf8"), payload);
  assert.equal(await files.install(signal), "unchanged");
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(await files.uninstall(), true);
  assert.equal(await files.uninstall(), false);
  assert.deepEqual((await readdir(files.runtimeDir)).sort(), [".gitignore", ".venv"]);
  assert.equal(await readFile(join(files.plugins, "hello.py"), "utf8"), "# keep plugin");
  for (const dir of [files.runtimeDir, files.plugins]) assert.equal(await readFile(join(dir, ".gitignore"), "utf8"), "*\n");
});

test("install does not follow an HTTPS redirect onto plaintext HTTP", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-redirect-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new Files(root, release);
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response(null, { status: 302, headers: { location: "http://127.0.0.1/runtime.pyz" } }));
  await assert.rejects(files.install(new AbortController().signal), /HTTPS/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(await files.disk(), "missing");
});

test("install skips venv creation when MAIDBOX_PYTHON is set", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-custom-py-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new Files(root, release, "/opt/custom/bin/python");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(payload));
  assert.equal(await files.install(new AbortController().signal), "installed");
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual((await readdir(files.runtimeDir)).sort(), [".gitignore", "runtime.pyz"]);
});

test("install creates maidbox/.venv using uv from PATH when runtime already matches", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-uv-path-"));
  const binDir = await mkdtemp(join(tmpdir(), "maidbox-uv-bin-"));
  const oldPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });
  await writeExecutable(join(binDir, "uv"), await fakeUvScript());
  process.env.PATH = `${binDir}:${oldPath ?? ""}`;
  const files = new Files(root, release);
  files.prepareSync();
  await writeFile(files.artifact, payload);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); });
  assert.equal(await files.install(new AbortController().signal), "venv");
  assert.equal(await files.install(new AbortController().signal), "unchanged");
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual((await readdir(files.runtimeDir)).sort(), [".gitignore", ".venv", "runtime.pyz"]);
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
  await writeExecutable(join(stageDir, target, "uv"), await fakeUvScript());
  const archivePath = join(stageDir, `${target}.tar.gz`);
  execFileSync(tarBin, ["-czf", archivePath, "-C", stageDir, target]);
  const archive = await readFile(archivePath);
  const digest = createHash("sha256").update(archive).digest("hex");

  const files = new Files(root, release);
  files.prepareSync();
  await writeFile(files.artifact, payload);
  const fetch = t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    const href = String(url);
    if (href.endsWith(".sha256")) return new Response(`${digest}  ${target}.tar.gz\n`);
    if (href.endsWith(".tar.gz")) return new Response(archive);
    throw new Error(`unexpected url: ${href}`);
  });
  assert.equal(await files.install(new AbortController().signal), "venv");
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual((await readdir(files.runtimeDir)).sort(), [".gitignore", ".venv", "runtime.pyz"]);

  await rm(files.venvDir, { recursive: true, force: true });
  fetch.mock.mockImplementation(async (url: string | URL) => {
    const href = String(url);
    if (href.endsWith(".sha256")) return new Response(`${"0".repeat(64)}  ${target}.tar.gz\n`);
    if (href.endsWith(".tar.gz")) return new Response(archive);
    throw new Error(`unexpected url: ${href}`);
  });
  await assert.rejects(files.install(new AbortController().signal), /摘要不匹配/);
  assert.deepEqual((await readdir(files.runtimeDir)).sort(), [".gitignore", "runtime.pyz"]);
});

test("install rejects an existing maidbox/.venv below Python 3.13 without replacing it", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-old-py-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new Files(root, release);
  files.prepareSync();
  await writeFile(files.artifact, payload);
  await writeExecutable(files.python, "#!/bin/sh\necho 3.12.7\n");
  await assert.rejects(files.install(new AbortController().signal), /低于 3\.13/);
});
