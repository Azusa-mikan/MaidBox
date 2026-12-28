import { basename, isAbsolute } from "node:path";
import { isRecord, WireError } from "./transport";

export const PROTOCOL_VERSION = 1;
export const HEALTH_COMMAND = "__maidbox_health";
export const MANAGEMENT_COMMAND = "maid";
const commandPattern = /^[a-z0-9_]+$/;
export const commandName = (name: unknown): name is string =>
  typeof name === "string" && commandPattern.test(name) && name !== HEALTH_COMMAND && name !== MANAGEMENT_COMMAND;
export const pluginFile = (file: unknown): file is string =>
  typeof file === "string" && file === basename(file) && !/[\\\x00-\x1f\x7f]/.test(file) && !file.startsWith("_") && file.endsWith(".py");
const handlerName = (name: unknown): name is string => typeof name === "string" && /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(name);

export interface Handler { file: string; handler: string }
export interface Command extends Handler { name: string; description: string }
export interface Cron { id: string; cron: string }
export interface Failure { file: string; reason: string; handler?: string }
export interface Scan {
  files: string[];
  commands: Command[];
  listeners: Handler[];
  cronTasks: Cron[];
}
export interface ScanReport { scan: Scan; failures: Failure[] }
export interface Ready {
  runtime_version: string;
  python_version: string;
  python_path: string;
  loadedFiles: string[];
  activeCommands: string[];
  listeners: Handler[];
  cronTasks: Cron[];
  failures: Failure[];
}

export function brief(value: unknown, max = 220): string {
  const message = typeof value === "string" ? value : isRecord(value) && typeof value.message === "string" ? value.message : "未知错误";
  return message.split(/[\r\n]/, 1)[0]
    .replace(/\b(?:https?|socks[45]?):\/\/\S+/gi, "[URL]")
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s'"<>`]+[\\/])*[^\s'"<>`]+/g, "[路径]")
    .replace(/\b(token|password|secret|api[_-]?hash)\s*[:=]\s*\S+/gi, "$1=[已隐藏]")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .slice(0, max);
}

function invalid(field: string): never { throw new WireError("BAD_MANIFEST", `清单字段 ${field} 无效`); }
function list<T>(value: unknown, field: string, check: (item: unknown) => item is T): T[] {
  if (!Array.isArray(value) || !value.every(check)) return invalid(field);
  return value;
}
function names<T>(value: T[], key: (item: T) => string, field: string): T[] {
  if (new Set(value.map(key)).size !== value.length) return invalid(field);
  return value;
}
const handler = (value: unknown): value is Handler =>
  isRecord(value) && pluginFile(value.file) && handlerName(value.handler);
const command = (value: unknown): value is Command =>
  isRecord(value) && handler(value) && commandName(value.name) && typeof value.description === "string";
function cron(value: unknown): value is Cron {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.cron !== "string") return false;
  const split = value.id.lastIndexOf(":");
  return split > 0 && pluginFile(value.id.slice(0, split)) && handlerName(value.id.slice(split + 1));
}
const failure = (value: unknown): value is Failure =>
  isRecord(value) && pluginFile(value.file) && typeof value.reason === "string" &&
  (value.handler === undefined || handlerName(value.handler));
const failureList = (value: unknown) => list(value, "failures", failure)
  .map(({ file, reason, handler }) => ({ file, reason: brief(reason), ...(handler === undefined ? {} : { handler }) }));

export const cronFile = (id: string): string => id.slice(0, id.lastIndexOf(":"));
export const cronHandler = (id: string): string => id.slice(id.lastIndexOf(":") + 1);
const handlerId = ({ file, handler }: Handler) => `${file}:${handler}`;

export function parseScan(value: unknown): ScanReport {
  if (!isRecord(value)) return invalid("scan");
  const files = names(list(value.files, "files", pluginFile), file => file, "files");
  const commands = names(list(value.commands, "commands", command), cmd => cmd.name, "commands");
  const listeners = names(list(value.listeners, "listeners", handler), handlerId, "listeners");
  const cronTasks = list(value.cronTasks, "cronTasks", cron);
  const scanned = new Set(files);
  if (!commands.every(row => scanned.has(row.file)) || !listeners.every(row => scanned.has(row.file)) ||
      !cronTasks.every(row => scanned.has(cronFile(row.id)))) return invalid("files");
  return { scan: { files, commands, listeners, cronTasks }, failures: failureList(value.failures) };
}

export const pythonSupported = (version: string): boolean => {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?(?:[a-z]+\d+)?$/.exec(version);
  return !!match && (+match[1] > 3 || (+match[1] === 3 && +match[2] >= 13));
};

export function parseReady(value: Record<string, unknown>, scan: Scan, version: string): Ready {
  if (typeof value.protocol_version !== "number" || !Number.isSafeInteger(value.protocol_version)) return invalid("protocol_version");
  if (value.protocol_version !== PROTOCOL_VERSION) throw new WireError("PROTOCOL_MISMATCH", "IPC 协议版本不匹配");
  const { runtime_version, python_version, python_path } = value;
  if (typeof runtime_version !== "string" || !runtime_version) return invalid("runtime_version");
  if (runtime_version !== version) {
    throw new WireError("RUNTIME_MISMATCH", "Python 上报的运行时版本与宿主不匹配");
  }
  if (typeof python_version !== "string" || !pythonSupported(python_version) ||
      typeof python_path !== "string" || !isAbsolute(python_path) || python_path.includes("\0")) return invalid("python");
  const loadedFiles = names(list(value.loadedFiles, "loadedFiles", pluginFile), file => file, "loadedFiles");
  const activeCommands = names(list(value.activeCommands, "activeCommands", commandName), name => name, "activeCommands");
  const listeners = names(list(value.listeners, "listeners", handler), handlerId, "listeners");
  const cronTasks = list(value.cronTasks, "cronTasks", cron);
  const scanned = new Set(scan.files);
  const loaded = new Set(loadedFiles);
  const commands = new Set(scan.commands.filter(cmd => loaded.has(cmd.file)).map(cmd => cmd.name));
  const listened = new Set(scan.listeners.map(handlerId));
  const tasks = new Set(scan.cronTasks.map(({ id, cron }) => JSON.stringify([id, cron])));
  if (!loadedFiles.every(file => scanned.has(file)) || !activeCommands.every(name => commands.has(name)) ||
      !listeners.every(row => loaded.has(row.file) && listened.has(handlerId(row))) ||
      !cronTasks.every(row => loaded.has(cronFile(row.id)) && tasks.has(JSON.stringify([row.id, row.cron])))) return invalid("ready");
  return { runtime_version, python_version, python_path, loadedFiles, activeCommands, listeners, cronTasks, failures: failureList(value.failures) };
}
