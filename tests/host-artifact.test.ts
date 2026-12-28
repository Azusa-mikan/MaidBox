import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Files } from "../host/artifact";

const payload = "verified-runtime";
const release = { version: "0.1.0", url: "https://127.0.0.1/runtime.pyz", sha256: createHash("sha256").update(payload).digest("hex") };

test("install leaves the previous runtime on digest failure and avoids re-downloading a match", async t => {
  const root = await mkdtemp(join(tmpdir(), "maidbox-artifact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new Files(root, release);
  const signal = new AbortController().signal;
  files.prepareSync();
  await writeFile(files.artifact, "previous-runtime");
  await writeFile(join(files.plugins, "hello.py"), "# keep plugin");
  await mkdir(join(files.runtimeDir, ".venv"));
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
