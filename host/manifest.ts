import { basename, isAbsolute } from "node:path";
import { isRecord, WireError } from "./transport";

export const PROTOCOL_VERSION = 2;
export const HEALTH_COMMAND = "__maidbox_health";
export const MANAGEMENT_COMMAND = "maid";
const updateNames = ["deleted_messages", "chat_member_updated", "chat_join_request", "user_status", "poll", "raw_update"] as const;
type UpdateName = typeof updateNames[number];
const updateName = (name: unknown): name is UpdateName => typeof name === "string" && updateNames.some(item => item === name);
const commandPattern = /^[a-z0-9_]+$/;
export const commandName = (name: unknown): name is string =>
  typeof name === "string" && commandPattern.test(name) && name !== HEALTH_COMMAND && name !== MANAGEMENT_COMMAND;
export const pluginId = (id: unknown): id is string => typeof id === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) && !/^(?:public|shared)$/i.test(id);
export const pluginFile = (file: unknown): file is string => {
  if (typeof file !== "string" || /[\\:\x00-\x1f\x7f\ud800-\udfff]/u.test(file)) return false;
  const parts = file.split("/");
  return !/^[_.]/.test(parts[0]) && /.+\.py$/u.test(parts.at(-1)!) && parts.every(part => part && part !== "." && part !== "..");
};
const entryFile = (file: unknown): file is string => pluginFile(file) &&
  (file === basename(file) || /^[^/]+\/__init__\.py$/.test(file));
const handlerName = (name: unknown): name is string => typeof name === "string" && /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(name);

export interface Handler { file: string; handler: string }
export interface Command extends Handler { name: string; description: string }
export interface Listener extends Handler { priority: number; outgoing: boolean; edited: boolean }
export interface Cron { id: string; cron: string }
export interface Failure { file: string; reason: string; handler?: string }
interface PluginSpec {
  id: string;
  file: string;
  name?: string;
  version?: string;
  author?: string;
  description?: string;
  dependencies?: Record<string, string>;
  requires?: string[];
}
export interface PluginInfo extends PluginSpec {
  enabled: boolean;
  status?: string;
  reason?: string | null;
}
export interface Scan {
  files: string[];
  commands: Command[];
  listeners: Listener[];
  cronTasks: Cron[];
  plugins?: PluginSpec[];
}
export interface ScanReport { scan: Scan; failures: Failure[] }
export interface Manifest {
  loadedFiles: string[];
  activeCommands: string[];
  listeners: Listener[];
  cronTasks: Cron[];
  failures: Failure[];
  plugins: PluginInfo[];
  updates?: UpdateName[];
}
export interface Ready extends Manifest {
  runtime_version: string;
  python_version: string;
  python_path: string;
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
const listener = (value: unknown): value is Listener =>
  isRecord(value) && handler(value) && typeof value.priority === "number" && Number.isInteger(value.priority) &&
  value.priority >= -0x80000000 && value.priority <= 0x7fffffff &&
  typeof value.outgoing === "boolean" && typeof value.edited === "boolean";
const pluginSpec = (value: unknown): value is PluginSpec => isRecord(value) && pluginId(value.id) && entryFile(value.file) &&
  ["name", "version", "author", "description"].every(key => value[key] === undefined || typeof value[key] === "string") &&
  (value.dependencies === undefined || isRecord(value.dependencies) &&
    Object.entries(value.dependencies).every(([id, constraint]) => pluginId(id) && typeof constraint === "string")) &&
  (value.requires === undefined || Array.isArray(value.requires) && value.requires.every(item => typeof item === "string"));
const plugin = (value: unknown): value is PluginInfo => isRecord(value) && pluginSpec(value) &&
  typeof value.enabled === "boolean" && (value.status === undefined || typeof value.status === "string") &&
  (value.reason == null || typeof value.reason === "string");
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
const listenerKey = (row: Listener) => JSON.stringify([row.file, row.handler, row.priority, row.outgoing, row.edited]);
const cronKey = ({ id, cron }: Cron) => JSON.stringify([id, cron]);
export const pluginEntry = (file: string) => file.includes("/") ? `${file.split("/", 1)[0]}/__init__.py` : file;

export function parseScan(value: unknown): ScanReport {
  if (!isRecord(value)) return invalid("scan");
  const files = names(list(value.files, "files", pluginFile), file => file, "files");
  const commands = names(list(value.commands, "commands", command), cmd => cmd.name, "commands");
  const listeners = names(list(value.listeners, "listeners", listener), handlerId, "listeners");
  const cronTasks = names(list(value.cronTasks, "cronTasks", cron), row => row.id, "cronTasks");
  const scanned = new Set(files);
  if (!files.every(file => scanned.has(pluginEntry(file))) || !commands.every(row => scanned.has(row.file)) ||
      !listeners.every(row => scanned.has(row.file)) || !cronTasks.every(row => scanned.has(cronFile(row.id)))) return invalid("files");
  const plugins = value.plugins === undefined ? undefined : names(names(list(value.plugins, "plugins", pluginSpec),
    row => row.id, "plugins.id"), row => row.file, "plugins.file");
  if (plugins?.some(row => !scanned.has(row.file))) return invalid("plugins");
  return { scan: { files, commands, listeners, cronTasks, ...(plugins === undefined ? {} : { plugins }) }, failures: failureList(value.failures) };
}

export const pythonSupported = (version: string): boolean => {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?(?:[a-z]+\d+)?$/.exec(version);
  return !!match && (+match[1] > 3 || (+match[1] === 3 && +match[2] >= 13));
};

export function parseReady(value: Record<string, unknown>, scan: Scan, version: string, failed: string[] = []): Ready {
  if (typeof value.protocol_version !== "number" || !Number.isSafeInteger(value.protocol_version)) return invalid("protocol_version");
  if (value.protocol_version !== PROTOCOL_VERSION) throw new WireError("PROTOCOL_MISMATCH", "IPC 协议版本不匹配");
  const { runtime_version, python_version, python_path } = value;
  if (typeof runtime_version !== "string" || !runtime_version) return invalid("runtime_version");
  if (runtime_version !== version) {
    throw new WireError("RUNTIME_MISMATCH", "Python 上报的运行时版本与宿主不匹配");
  }
  if (typeof python_version !== "string" || !pythonSupported(python_version) ||
      typeof python_path !== "string" || !isAbsolute(python_path) || python_path.includes("\0")) return invalid("python");
  return { runtime_version, python_version, python_path, ...parseManifest(value, scan, [...scan.files, ...failed]) };
}

export function parseManifest(value: unknown, scan: Scan, known = scan.files, previous: PluginInfo[] = []): Manifest {
  if (!isRecord(value)) return invalid("manifest");
  const loadedFiles = names(list(value.loadedFiles, "loadedFiles", entryFile), file => file, "loadedFiles");
  const activeCommands = names(list(value.activeCommands, "activeCommands", commandName), name => name, "activeCommands");
  const listeners = names(list(value.listeners, "listeners", listener), handlerId, "listeners");
  const cronTasks = list(value.cronTasks, "cronTasks", cron);
  const plugins = names(names(list(value.plugins, "plugins", plugin), row => row.id, "plugins.id"), row => row.file, "plugins.file");
  const scanned = new Set(scan.files);
  const knownFiles = new Set(known);
  const allowedPlugins = scan.plugins && new Set([...scan.plugins, ...previous].map(row => `${row.id}:${row.file}`));
  const loaded = new Set(loadedFiles);
  const enabled = new Set(plugins.filter(row => row.enabled).map(row => row.file));
  const commands = new Set(scan.commands.filter(cmd => loaded.has(pluginEntry(cmd.file))).map(cmd => cmd.name));
  const listened = new Set(scan.listeners.map(listenerKey));
  const tasks = new Set(scan.cronTasks.map(cronKey));
  const failures = failureList(value.failures);
  const updates = value.updates === undefined ? undefined : names(list(value.updates, "updates", updateName), name => name, "updates");
  if (!loadedFiles.every(file => scanned.has(file) && enabled.has(file)) ||
      (updates?.length && !loadedFiles.length) ||
      !plugins.every(row => knownFiles.has(row.file) && (!row.enabled || loaded.has(row.file)) &&
        (!allowedPlugins || allowedPlugins.has(`${row.id}:${row.file}`))) ||
      !activeCommands.every(name => commands.has(name)) ||
      !listeners.every(row => loaded.has(pluginEntry(row.file)) && listened.has(listenerKey(row))) ||
      !cronTasks.every(row => loaded.has(pluginEntry(cronFile(row.id))) && tasks.has(cronKey(row)))) return invalid("ready");
  return { loadedFiles, activeCommands, listeners, cronTasks, failures, plugins, updates };
}

export function mergeActiveScan(next: Scan, previous: Scan, current: Manifest): Scan {
  const loaded = new Set(current.loadedFiles);
  const names = new Set(current.activeCommands);
  const commands = new Map(next.commands.map(row => [JSON.stringify([row.name, row.file, row.handler]), row]));
  const listenersByKey = new Map(next.listeners.map(row => [listenerKey(row), row]));
  const tasksByKey = new Map(next.cronTasks.map(row => [cronKey(row), row]));
  for (const row of previous.commands) {
    if (!names.has(row.name) || !loaded.has(pluginEntry(row.file))) continue;
    const key = JSON.stringify([row.name, row.file, row.handler]);
    if (!commands.has(key)) commands.set(key, row);
  }
  for (const row of current.listeners) listenersByKey.set(listenerKey(row), row);
  for (const row of current.cronTasks) tasksByKey.set(cronKey(row), row);
  return { ...next, files: [...new Set([...next.files, ...current.loadedFiles])], commands: [...commands.values()],
    listeners: [...listenersByKey.values()], cronTasks: [...tasksByKey.values()] };
}
