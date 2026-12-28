import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { parseScan, pythonSupported, type ScanReport } from "./manifest";

const run = promisify(execFile);
const LIMIT = 64 * 1024 * 1024;
const options = { encoding: "utf8", timeout: 10_000, maxBuffer: 2 * 1024 * 1024, killSignal: "SIGKILL" } as const;
const versionArgs = ["-B", "-c", "import platform; print(platform.python_version())"];
export type Release = Readonly<{ version: string; url: string; sha256: string }>;
export type DiskStatus = "missing" | "invalid" | "matched";
export class SetupError extends Error {
  constructor(readonly stage: string, message: string, readonly terminal = true) { super(message); }
}
export const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

export class Files {
  readonly runtimeDir: string;
  readonly artifact: string;
  readonly plugins: string;
  readonly python: string;
  readonly tmp: string;

  constructor(readonly root: string, readonly release: Release, python = process.env.MAIDBOX_PYTHON) {
    this.runtimeDir = join(root, "maidbox");
    this.artifact = join(this.runtimeDir, "runtime.pyz");
    this.tmp = join(this.runtimeDir, "tmp");
    this.plugins = join(root, "maidbox_plugins");
    this.python = python ?? join(this.runtimeDir, ".venv", "bin", "python");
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

  async install(signal: AbortSignal): Promise<"unchanged" | "installed" | "updated"> {
    await this.prepare();
    const disk = await this.disk(signal);
    if (disk === "matched") return "unchanged";
    if (!/^https:\/\//i.test(this.release.url) || !/^[0-9a-f]{64}$/i.test(this.release.sha256)) {
      throw new SetupError("安装", "没有配置配套的 HTTPS 发布制品及 SHA-256 摘要");
    }
    const temporary = join(this.runtimeDir, `.runtime-${randomUUID()}.part`);
    const hash = createHash("sha256");
    const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    let moved = false;
    try {
      let url = new URL(this.release.url);
      let response: Response;
      for (let redirects = 0; ; redirects++) {
        if (url.protocol !== "https:" || url.username || url.password) throw new SetupError("安装", "发布地址必须为 HTTPS");
        response = await fetch(url, { signal: downloadSignal, redirect: "manual" });
        const location = response.headers.get("location");
        if (![301, 302, 303, 307, 308].includes(response.status) || location === null || redirects >= 5) break;
        await response.body?.cancel();
        url = new URL(location, url);
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new SetupError("安装", `无法下载运行时 (HTTP ${response.status})`);
      }
      let size = 0;
      await pipeline(response.body, async function* (source: AsyncIterable<Uint8Array>) {
        for await (const chunk of source) {
          size += chunk.byteLength;
          if (size > LIMIT) throw new SetupError("安装", "发布文件超过下载大小上限");
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(temporary, { flags: "wx", mode: 0o600 }), { signal: downloadSignal });
      this.requireMatch(this.validDigest(hash.digest("hex")));
      signal.throwIfAborted();
      await rename(temporary, this.artifact);
      moved = true;
      return disk === "missing" ? "installed" : "updated";
    } finally {
      if (!moved) await rm(temporary, { force: true });
    }
  }

  async uninstall(): Promise<boolean> {
    try { await unlink(this.artifact); return true; }
    catch (error) { if (missing(error)) return false; throw error; }
  }
}
