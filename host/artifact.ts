import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { parseScan, pythonSupported, type ScanReport } from "./manifest";

const run = promisify(execFile);
const LIMIT = 64 * 1024 * 1024;
const UV_RELEASE_BASE = "https://github.com/astral-sh/uv/releases/latest/download";
const options = { encoding: "utf8", timeout: 10_000, maxBuffer: 2 * 1024 * 1024, killSignal: "SIGKILL" } as const;
const versionArgs = ["-B", "-c", "import platform; print(platform.python_version())"];
export type Release = Readonly<{ version: string; url: string; sha256: string }>;
export type DiskStatus = "missing" | "invalid" | "matched";
export type InstallResult = "unchanged" | "installed" | "updated" | "venv";
export class SetupError extends Error {
  constructor(readonly stage: string, message: string, readonly terminal = true) { super(message); }
}
export const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

function uvTarget(): string {
  if (process.platform === "linux" && process.arch === "x64") return "uv-x86_64-unknown-linux-musl";
  if (process.platform === "linux" && process.arch === "arm64") return "uv-aarch64-unknown-linux-musl";
  throw new SetupError("虚拟环境", `不支持自动下载 uv (${process.platform}/${process.arch})，请手动安装 uv 或创建 maidbox/.venv`);
}

function commandError(error: unknown, fallback: string): string {
  const err = error as { stderr?: string; message?: string } | null;
  const line = err?.stderr?.trim().split(/\r?\n/).filter(Boolean).pop();
  return line || err?.message || fallback;
}

export class Files {
  readonly runtimeDir: string;
  readonly artifact: string;
  readonly plugins: string;
  readonly venvDir: string;
  readonly python: string;
  readonly customPython: boolean;
  readonly tmp: string;

  constructor(readonly root: string, readonly release: Release, python = process.env.MAIDBOX_PYTHON) {
    this.runtimeDir = join(root, "maidbox");
    this.artifact = join(this.runtimeDir, "runtime.pyz");
    this.tmp = join(this.runtimeDir, "tmp");
    this.plugins = join(root, "maidbox_plugins");
    this.venvDir = join(this.runtimeDir, ".venv");
    this.customPython = python !== undefined;
    this.python = python ?? join(this.venvDir, "bin", "python");
  }

  prepareSync(): void {
    for (const dir of [this.runtimeDir, this.plugins]) {
      mkdirSync(dir, { recursive: true });
      try { writeFileSync(join(dir, ".gitignore"), "*\n", { flag: "wx" }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
  }

  private async prepare(): Promise<void> {
    for (const dir of [this.runtimeDir, this.plugins]) {
      await mkdir(dir, { recursive: true });
      try { await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
  }

  private validDigest(digest: string): boolean {
    return /^[0-9a-f]{64}$/i.test(this.release.sha256) && this.release.sha256.toLowerCase() === digest;
  }

  private requireMatch(matches: boolean): void {
    if (!matches) throw new SetupError("运行时校验", "runtime.pyz 摘要与此版本原生插件不匹配");
  }

  async disk(signal?: AbortSignal): Promise<DiskStatus> {
    try {
      const info = await stat(this.artifact);
      if (!info.isFile() || info.size > LIMIT) return "invalid";
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of createReadStream(this.artifact, { signal })) {
        size += (chunk as Buffer).byteLength;
        if (size > LIMIT) return "invalid";
        hash.update(chunk);
      }
      return this.validDigest(hash.digest("hex")) ? "matched" : "invalid";
    } catch (error) {
      if (missing(error)) return "missing";
      throw error;
    }
  }

  private checkPython(version: string): string {
    if (!pythonSupported(version)) throw new SetupError("解释器", "需要 Python 3.13 或更高版本");
    return version;
  }

  scanSync(): { report: ScanReport; pythonVersion: string } {
    let info;
    try { info = statSync(this.artifact); }
    catch (error) { if (missing(error)) throw new SetupError("未安装", "缺少 runtime.pyz"); throw error; }
    this.requireMatch(info.isFile() && info.size <= LIMIT && this.validDigest(createHash("sha256").update(readFileSync(this.artifact)).digest("hex")));
    if (!isAbsolute(this.python)) throw new SetupError("解释器", "MAIDBOX_PYTHON 必须是绝对路径");
    let pythonVersion;
    const config = { ...options, cwd: this.root, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
    try { pythonVersion = this.checkPython(execFileSync(this.python, versionArgs, config).trim()); }
    catch (error) { throw new SetupError("解释器", error instanceof SetupError ? error.message : "解释器不可执行或版本检查失败"); }
    try {
      const output = execFileSync(this.python, ["-B", this.artifact, "--scan", this.plugins], config);
      return { pythonVersion, report: parseScan(JSON.parse(output)) };
    } catch (error) {
      throw new SetupError("扫描", error instanceof Error ? `插件声明扫描失败 (${(error as NodeJS.ErrnoException).code ?? error.name})` : "插件声明扫描失败", false);
    }
  }

  async scan(signal: AbortSignal): Promise<{ report: ScanReport; pythonVersion: string }> {
    try { await this.prepare(); }
    catch (error) { throw new SetupError("目录", error instanceof Error ? (error as NodeJS.ErrnoException).code ?? error.name : "无法准备桥接目录"); }
    const disk = await this.disk(signal);
    if (disk === "missing") throw new SetupError("未安装", "缺少 runtime.pyz");
    this.requireMatch(disk === "matched");
    if (!isAbsolute(this.python)) throw new SetupError("解释器", "MAIDBOX_PYTHON 必须是绝对路径");
    let pythonVersion: string;
    const config = { ...options, cwd: this.root, signal };
    try { pythonVersion = this.checkPython((await run(this.python, versionArgs, config)).stdout.trim()); }
    catch (error) { throw new SetupError("解释器", error instanceof SetupError ? error.message : "解释器不可执行或版本检查失败"); }
    try {
      const { stdout } = await run(this.python, ["-B", this.artifact, "--scan", this.plugins], config);
      return { pythonVersion, report: parseScan(JSON.parse(stdout)) };
    } catch (error) {
      throw new SetupError("扫描", error instanceof Error ? `插件声明扫描失败 (${(error as NodeJS.ErrnoException).code ?? error.name})` : "插件声明扫描失败", false);
    }
  }

  private async fetchHttps(urlString: string, signal: AbortSignal, stage: string): Promise<Response> {
    let url = new URL(urlString);
    for (let redirects = 0; ; redirects++) {
      if (url.protocol !== "https:" || url.username || url.password) throw new SetupError(stage, "发布地址必须为 HTTPS");
      const response = await fetch(url, { signal, redirect: "manual" });
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || location === null || redirects >= 5) return response;
      await response.body?.cancel();
      url = new URL(location, url);
    }
  }

  private async downloadVerified(url: string, destination: string, signal: AbortSignal, stage: string): Promise<string> {
    const response = await this.fetchHttps(url, signal, stage);
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new SetupError(stage, `下载失败 (HTTP ${response.status})`);
    }
    const hash = createHash("sha256");
    let size = 0;
    await pipeline(response.body, async function* (source: AsyncIterable<Uint8Array>) {
      for await (const chunk of source) {
        size += chunk.byteLength;
        if (size > LIMIT) throw new SetupError(stage, "发布文件超过下载大小上限");
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal });
    return hash.digest("hex");
  }

  private async runUvVenv(uv: string, signal: AbortSignal): Promise<void> {
    try {
      await run(uv, ["venv", "--seed", "--python", ">=3.13", this.venvDir],
        { ...options, cwd: this.root, timeout: 300_000, signal });
    } catch (error) {
      signal.throwIfAborted();
      throw new SetupError("虚拟环境", `创建 maidbox/.venv 失败：${commandError(error, "uv venv 执行失败")}`);
    }
  }

  private async ensureVenv(signal: AbortSignal): Promise<boolean> {
    if (this.customPython) return false;
    try {
      const version = (await run(this.python, versionArgs, { ...options, cwd: this.root, signal })).stdout.trim();
      if (pythonSupported(version)) return false;
      throw new SetupError("虚拟环境", `maidbox/.venv 的 Python 版本 (${version}) 低于 3.13，请删除后重试或设置 MAIDBOX_PYTHON`);
    } catch (error) {
      if (error instanceof SetupError) throw error;
      signal.throwIfAborted();
      let exists = false;
      try { await lstat(this.python); exists = true; }
      catch (statError) { if (!missing(statError)) throw statError; }
      if (exists) throw new SetupError("虚拟环境", "maidbox/.venv/bin/python 不可执行，请删除 maidbox/.venv 后重试或设置 MAIDBOX_PYTHON");
    }

    let hasUv = false;
    try {
      await run("uv", ["--version"], { ...options, signal });
      hasUv = true;
    } catch (error) {
      signal.throwIfAborted();
      if (!missing(error)) throw new SetupError("虚拟环境", `无法执行 uv：${commandError(error, "未知错误")}`);
    }

    if (hasUv) {
      await this.runUvVenv("uv", signal);
    } else {
      const target = uvTarget();
      const base = `${UV_RELEASE_BASE}/${target}.tar.gz`;
      const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      const tempDir = await mkdtemp(join(this.runtimeDir, ".uv-"));
      try {
        const sumRes = await this.fetchHttps(`${base}.sha256`, downloadSignal, "虚拟环境");
        if (!sumRes.ok) {
          await sumRes.body?.cancel();
          throw new SetupError("虚拟环境", `无法获取 uv 校验和 (HTTP ${sumRes.status})`);
        }
        const sumText = await sumRes.text();
        if (sumText.length > 4096) throw new SetupError("虚拟环境", "uv 校验和文件异常");
        const expected = /^([0-9a-f]{64})(?:\s|$)/im.exec(sumText.trim())?.[1]?.toLowerCase();
        if (!expected) throw new SetupError("虚拟环境", "uv 校验和格式无效");
        const archive = join(tempDir, "uv.tar.gz");
        const actual = await this.downloadVerified(base, archive, downloadSignal, "虚拟环境");
        if (actual !== expected) throw new SetupError("虚拟环境", "下载的 uv 摘要不匹配");
        try {
          await run("tar", ["-xzf", archive, "-C", tempDir, `${target}/uv`], { ...options, timeout: 60_000, signal });
        } catch (error) {
          signal.throwIfAborted();
          throw new SetupError("虚拟环境", `解压 uv 失败：${commandError(error, "tar 执行失败")}`);
        }
        await this.runUvVenv(join(tempDir, target, "uv"), signal);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }

    try {
      this.checkPython((await run(this.python, versionArgs, { ...options, cwd: this.root, signal })).stdout.trim());
    } catch (error) {
      throw new SetupError("虚拟环境", error instanceof SetupError ? error.message : "新创建的 maidbox/.venv 无法运行 Python 3.13+");
    }
    return true;
  }

  async install(signal: AbortSignal): Promise<InstallResult> {
    await this.prepare();
    const disk = await this.disk(signal);
    if (disk !== "matched") {
      if (!/^https:\/\//i.test(this.release.url) || !/^[0-9a-f]{64}$/i.test(this.release.sha256)) {
        throw new SetupError("安装", "没有配置配套的 HTTPS 发布制品及 SHA-256 摘要");
      }
      const temporary = join(this.runtimeDir, `.runtime-${randomUUID()}.part`);
      const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      let moved = false;
      try {
        const digest = await this.downloadVerified(this.release.url, temporary, downloadSignal, "安装");
        this.requireMatch(this.validDigest(digest));
        signal.throwIfAborted();
        await rename(temporary, this.artifact);
        moved = true;
      } finally {
        if (!moved) await rm(temporary, { force: true });
      }
    }
    const venvCreated = await this.ensureVenv(signal);
    if (disk === "matched") return venvCreated ? "venv" : "unchanged";
    return disk === "missing" ? "installed" : "updated";
  }

  async uninstall(): Promise<boolean> {
    try { await unlink(this.artifact); return true; }
    catch (error) { if (missing(error)) return false; throw error; }
  }
}
