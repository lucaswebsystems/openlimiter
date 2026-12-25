import {
  canonicalJson,
  runCommandWithWindowsShim,
  writeFileAtomically,
  type CommandRunResult
} from "@openlimiter/core";
import { lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  AGENT_COMPATIBILITY,
  agentVersionCompatibility,
  type AgentId
} from "./stubs.js";

const CONFIG_MAX_BYTES = 1_048_576;
const MANAGED_MARKER_FLAG = "--managed-hook";
const MANAGED_MARKER_VALUE = "openlimiter-v1";
/* One managed handler renders exactly nine arguments, or fifteen when the
   agent executable stamp is pinned. Both counts are part of the shape a
   removal has to recognise, because that shape is the only thing that tells a
   handler this product wrote from a handler that merely quotes its marker. */
const MANAGED_ARGUMENT_COUNT = 9;
const MANAGED_STAMPED_ARGUMENT_COUNT = 15;
const ANTIGRAVITY_KEY = "openlimiter-managed-v1";
const KIMI_BEGIN = "# openlimiter hook begin v1";
const KIMI_END = "# openlimiter hook end v1";
const OPENCODE_MARKER = "// openlimiter experimental hook v1";

export interface HookInstallOptions {
  homeDirectory: string;
  /** Explicit project scope for Muse; otherwise use the user's settings file. */
  projectDirectory?: string;
  openLimiterScript: string;
  nodeExecutable?: string;
  /** Automatic repairs never opt a user into another event. */
  existingOnly?: boolean;
  detectedVersion?: string | null;
  agentExecutable?: string;
  agentFileSize?: number;
  agentMtimeMilliseconds?: number;
  environment?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
}

export interface HookMutationResult {
  agent: AgentId;
  action: "install" | "uninstall";
  changed: boolean;
  supported: boolean;
  configPath: string | null;
  backupPath: string | null;
  /** The default folder's file, when an uninstall also removed an earlier install there. */
  earlierPath?: string;
  version: string | null;
  message: string;
}

const PROFILES = {
  claude: { variable: "CLAUDE_CONFIG_DIR", folder: ".claude" },
  codex: { variable: "CODEX_HOME", folder: ".codex" }
} as const;

async function canonicalOverrideRoot(
  value: string | undefined,
  fallback: string,
  variable: string
): Promise<string> {
  const root = value === undefined || value === "" ? fallback : value;
  if (!path.isAbsolute(root)) throw new Error(`${variable} must be an absolute path.`);
  let existing: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    existing = await lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing?.isSymbolicLink()) return await realpath(root);
  try { return await realpath(root); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Default roots need the same canonical identity as overrides. Resolve the
    // nearest existing ancestor when a first install has not created them yet.
    const parentPath = path.dirname(root);
    if (parentPath === root) throw error;
    const parent = await canonicalOverrideRoot(parentPath, parentPath, variable);
    return path.join(parent, path.basename(root));
  }
}

/** The folder an agent keeps its settings in: the one its own variable names, else the default. */
export async function agentProfileRoot(
  agent: keyof typeof PROFILES, home: string, environment: HookInstallOptions["environment"]
): Promise<string> {
  const { variable, folder } = PROFILES[agent];
  return await canonicalOverrideRoot(environment?.[variable], path.join(home, folder), variable);
}

interface AgentTarget {
  format: "antigravity" | "json" | "kimi" | "opencode";
  path: string;
  /** No link is followed between this trusted folder and the file. */
  scope: string;
  event?: string;
  timeout?: number;
}

type TargetOptions = Pick<HookInstallOptions, "homeDirectory" | "projectDirectory" | "environment">;

function targetFor(agent: AgentId, home: string, project?: string): AgentTarget | null {
  const scope = agent === "muse" ? project ?? home : home;
  if (agent === "muse") {
    return { format: "json", scope, path: project === undefined ? path.join(home, ".config", "muse", "settings.json") : path.join(project, ".muse", "hooks.json"), event: "SessionStart", timeout: 1 };
  }
  if (agent === "cursor") {
    return { format: "json", scope, path: path.join(home, ".cursor", "hooks.json"), event: "sessionStart", timeout: 1 };
  }
  if (agent === "claude") {
    return { format: "json", scope, path: path.join(home, ".claude", "settings.json"), event: "UserPromptSubmit", timeout: 1 };
  }
  if (agent === "codex") {
    return { format: "json", scope, path: path.join(home, ".codex", "hooks.json"), event: "UserPromptSubmit", timeout: 1 };
  }
  if (agent === "gemini") {
    return { format: "json", scope, path: path.join(home, ".gemini", "settings.json"), event: "BeforeAgent", timeout: 500 };
  }
  if (agent === "antigravity") {
    return { format: "antigravity", scope, path: path.join(home, ".gemini", "config", "hooks.json"), timeout: 1 };
  }
  if (agent === "kimi") {
    return { format: "kimi", scope, path: path.join(home, ".kimi", "config.toml"), timeout: 1 };
  }
  if (agent === "opencode") {
    return {
      format: "opencode",
      scope,
      path: path.join(home, ".config", "opencode", "plugins", "openlimiter.js")
    };
  }
  return null;
}

/** The file of the profile in use, for install, repair, check and uninstall alike. */
async function activeTarget(agent: AgentId, options: TargetOptions): Promise<AgentTarget | null> {
  const target = targetFor(agent, options.homeDirectory, options.projectDirectory);
  if (target === null || (agent !== "claude" && agent !== "codex") ||
      !options.environment?.[PROFILES[agent].variable]) return target;
  const root = await agentProfileRoot(agent, options.homeDirectory, options.environment);
  // The person named this folder, so its links are resolved once. None may appear after that.
  return { ...target, path: path.join(root, path.basename(target.path)), scope: path.parse(root).root };
}

/** Where a release that ignored the profile left its hooks, if they are still there. */
async function earlierTarget(agent: AgentId, options: TargetOptions, active: AgentTarget): Promise<AgentTarget | null> {
  const target = targetFor(agent, options.homeDirectory, options.projectDirectory);
  if (target === null || target.path === active.path ||
      await sameDirectory(path.dirname(target.path), path.dirname(active.path))) return null;
  return (await hookStatusAt(agent, target, options)).installed ? target : null;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function within(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function pathContainsLink(target: string, root = path.parse(path.resolve(target)).root): Promise<boolean> {
  const resolved = path.resolve(target);
  if (!within(root, resolved)) return true;
  // Resolve the trusted home, project or PATH root, not the owned descendants.
  let current = await realpath(root);
  for (const segment of path.relative(root, resolved).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      return true;
    }
  }
  return false;
}

async function rejectReparsePath(target: string, home: string): Promise<void> {
  if (!path.isAbsolute(target) || !within(home, target)) throw new Error("unsafe path");
  const relative = path.relative(path.resolve(home), path.resolve(target));
  let current = await realpath(home);
  try {
    if ((await lstat(current)).isSymbolicLink()) throw new Error("unsafe path");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) throw new Error("unsafe path");
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
  }
}

async function rejectExecutable(target: string, roots: readonly string[]): Promise<void> {
  const root = roots.find((candidate) => within(candidate, target));
  if (!path.isAbsolute(target) || await pathContainsLink(target, root)) {
    throw new Error("unsafe executable");
  }
  const stat = await lstat(target);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("unsafe executable");
}

async function readAtMost(handle: FileHandle, maximumBytes: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(maximumBytes + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      buffer.length - offset,
      offset
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

async function readBounded(file: string): Promise<string | null> {
  let handle: FileHandle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  try {
    const opened = await handle.stat();
    const linked = await lstat(file);
    if (
      !opened.isFile() ||
      linked.isSymbolicLink() ||
      opened.dev !== linked.dev ||
      opened.ino !== linked.ino ||
      opened.size > CONFIG_MAX_BYTES
    ) throw new Error("unsafe config");
    const bytes = await readAtMost(handle, CONFIG_MAX_BYTES);
    if (bytes.byteLength > CONFIG_MAX_BYTES) throw new Error("unsafe config");
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("invalid config encoding");
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseRoot(text: string | null): Record<string, unknown> {
  if (text === null || text.trim() === "") return {};
  const parsed = JSON.parse(text) as unknown;
  const root = record(parsed);
  if (root === null) throw new Error("invalid config");
  return root;
}

function quoteWindows(argument: string): string {
  if (argument !== "" && !/[\s"]/u.test(argument)) return argument;
  let result = "\"";
  let slashes = 0;
  for (const character of argument) {
    if (character === "\\") {
      slashes += 1;
      continue;
    }
    if (character === "\"") {
      result += "\\".repeat(slashes * 2 + 1) + "\"";
      slashes = 0;
      continue;
    }
    result += "\\".repeat(slashes) + character;
    slashes = 0;
  }
  return result + "\\".repeat(slashes * 2) + "\"";
}

function quotePosix(argument: string): string {
  return "'" + argument.replaceAll("'", "'\\''") + "'";
}

export function quoteHookArgument(argument: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? quoteWindows(argument) : quotePosix(argument);
}

function hookCommand(
  agent: AgentId,
  version: string,
  options: HookInstallOptions
): { command: string; argv: string[] } {
  const node = options.nodeExecutable ?? process.execPath;
  const argv = [
    node,
    options.openLimiterScript,
    "hook",
    "--agent",
    agent,
    "--host-version",
    version,
    ...(options.agentExecutable === undefined ||
      options.agentFileSize === undefined ||
      options.agentMtimeMilliseconds === undefined
      ? []
      : [
          "--agent-executable",
          options.agentExecutable,
          "--agent-file-size",
          String(options.agentFileSize),
          "--agent-mtime-ms",
          String(options.agentMtimeMilliseconds)
        ]),
    "--managed-hook",
    "openlimiter-v1"
  ];
  const platform = options.platform ?? process.platform;
  return { command: argv.map((argument) => quoteHookArgument(argument, platform)).join(" "), argv };
}

/**
 * Read a rendered Windows command back into the arguments it was built from.
 *
 * The renderer above joins arguments with exactly one space and quotes only
 * what has to be quoted, so this accepts that grammar and nothing else. A
 * string it cannot account for is not a string this product wrote, and the
 * caller treats that as "not managed" rather than guessing.
 */
function splitWindowsCommand(command: string): string[] | null {
  const argv: string[] = [];
  let index = 0;
  while (index < command.length) {
    if (command[index] === " ") return null;
    let token = "";
    if (command[index] === "\"") {
      index += 1;
      let slashes = 0;
      let closed = false;
      while (index < command.length) {
        const character = command[index]!;
        if (character === "\\") {
          slashes += 1;
          index += 1;
          continue;
        }
        if (character === "\"") {
          index += 1;
          if (slashes % 2 === 1) {
            token += "\\".repeat((slashes - 1) / 2) + "\"";
            slashes = 0;
            continue;
          }
          token += "\\".repeat(slashes / 2);
          closed = true;
          break;
        }
        token += "\\".repeat(slashes) + character;
        slashes = 0;
        index += 1;
      }
      if (!closed) return null;
    } else {
      while (index < command.length && command[index] !== " ") {
        if (command[index] === "\"") return null;
        token += command[index];
        index += 1;
      }
    }
    argv.push(token);
    if (index < command.length) {
      if (command[index] !== " ") return null;
      index += 1;
      if (index >= command.length) return null;
    }
  }
  return argv.length === 0 ? null : argv;
}

/** The same reverse reading for the POSIX single quote grammar. */
function splitPosixCommand(command: string): string[] | null {
  const argv: string[] = [];
  let index = 0;
  while (index < command.length) {
    if (command[index] !== "'") return null;
    index += 1;
    let token = "";
    let closed = false;
    while (index < command.length) {
      if (command[index] === "'") {
        if (command.slice(index, index + 4) === "'\\''") {
          token += "'";
          index += 4;
          continue;
        }
        index += 1;
        closed = true;
        break;
      }
      token += command[index];
      index += 1;
    }
    if (!closed) return null;
    argv.push(token);
    if (index < command.length) {
      if (command[index] !== " ") return null;
      index += 1;
      if (index >= command.length) return null;
    }
  }
  return argv.length === 0 ? null : argv;
}

function absoluteArgument(value: string | undefined): boolean {
  return value !== undefined && value !== "" &&
    (path.win32.isAbsolute(value) || path.posix.isAbsolute(value));
}

/**
 * Decide whether one argument list is exactly the handler this product installs.
 *
 * Every position is checked: the two absolute executables, the verb, the agent
 * this configuration file belongs to, the host version, the optional pinned
 * stamp, and the marker pair in the final two places. A user command that
 * merely contains the marker text fails at the first position that disagrees,
 * which is what keeps an unrelated hook out of the removal set.
 */
function managedArgv(argv: readonly string[], agent: AgentId): boolean {
  if (
    argv.length !== MANAGED_ARGUMENT_COUNT &&
    argv.length !== MANAGED_STAMPED_ARGUMENT_COUNT
  ) return false;
  if (
    argv[argv.length - 2] !== MANAGED_MARKER_FLAG ||
    argv[argv.length - 1] !== MANAGED_MARKER_VALUE
  ) return false;
  if (!absoluteArgument(argv[0]) || !absoluteArgument(argv[1])) return false;
  if (argv[2] !== "hook" || argv[3] !== "--agent" || argv[4] !== agent) return false;
  const version = argv[6];
  if (
    argv[5] !== "--host-version" ||
    version === undefined ||
    version === "" ||
    /\s/u.test(version)
  ) return false;
  if (argv.length === MANAGED_ARGUMENT_COUNT) return true;
  return argv[7] === "--agent-executable" &&
    absoluteArgument(argv[8]) &&
    argv[9] === "--agent-file-size" &&
    /^\d{1,16}$/u.test(argv[10] ?? "") &&
    argv[11] === "--agent-mtime-ms" &&
    /^\d{1,16}(?:\.\d{1,6})?$/u.test(argv[12] ?? "");
}

/**
 * Recognise one installed handler, by shape rather than by substring.
 *
 * A handler carrying an argument array is compared position by position. A
 * handler carrying a rendered command string is read back through both quoting
 * grammars, because the string on disk was written by whichever platform ran
 * the installation and a removal cannot assume it is the same one.
 */
function handlerArgv(value: unknown, matches: (argv: string[]) => boolean): string[] | null {
  const handler = record(value);
  if (handler === null) return null;
  const command = handler["command"];
  if (typeof command !== "string" || command === "") return null;
  if (handler["commandWindows"] !== undefined && handler["commandWindows"] !== command) return null;
  const args = handler["args"];
  const candidates = args === undefined ? [splitWindowsCommand(command), splitPosixCommand(command)] :
    Array.isArray(args) && args.every((entry) => typeof entry === "string") ? [[command, ...args]] : [];
  return candidates.find(argv => argv !== null && matches(argv)) ?? null;
}

function managedHandler(value: unknown, agent: AgentId): string[] | null {
  return handlerArgv(value, argv => managedArgv(argv, agent));
}

export const ACTIVITY_HOOK_EVENTS: Readonly<Partial<Record<AgentId, readonly string[]>>> = {
  claude: ["SessionStart", "UserPromptSubmit", "Notification", "Stop", "SessionEnd"],
  codex: ["SessionStart", "UserPromptSubmit", "PermissionRequest", "Stop", "SessionEnd"],
  muse: ["SessionStart", "UserPromptSubmit", "PermissionRequest", "Notification", "Stop", "SessionEnd"],
  gemini: ["SessionStart", "BeforeAgent", "Notification", "AfterAgent", "SessionEnd"],
  cursor: ["sessionStart", "beforeSubmitPrompt", "stop", "sessionEnd"]
};

function activityHandler(agent: AgentId, event: string, options: HookInstallOptions): Record<string, unknown> {
  const argv = [options.nodeExecutable ?? process.execPath, options.openLimiterScript, "event", "--agent", agent,
    "--event", event, "--managed-hook", "openlimiter-activity-v1"];
  const command = argv.map((argument) => quoteHookArgument(argument, options.platform ?? process.platform)).join(" ");
  if (agent === "claude") return { type: "command", command: argv[0], args: argv.slice(1), timeout: 1 };
  if (agent === "cursor") return { command, timeout: 1 };
  return { type: "command", command, timeout: agent === "gemini" ? 500 : 1,
    ...(agent === "gemini" ? { name: "openlimiter-activity-" + event } : {}) };
}

/** Exact command grammar; a quoted marker or a changed Windows command is not owned. */
function managedActivityHandler(value: unknown, agent: AgentId, event: string): string[] | null {
  return handlerArgv(value, argv => argv.length === 9 && absoluteArgument(argv[0]) && absoluteArgument(argv[1]) &&
    argv[2] === "event" && argv[3] === "--agent" && argv[4] === agent && argv[5] === "--event" && argv[6] === event &&
    argv[7] === "--managed-hook" && argv[8] === "openlimiter-activity-v1");
}

/** What stays when our hooks were the only ones: nothing in a settings file, an empty object in a file that holds hooks alone. */
function emptyHooks(agent: AgentId): Record<string, unknown> | undefined {
  return agent === "claude" || agent === "gemini" ? undefined : {};
}

function activityJson(original: string | null, agent: AgentId, action: "install" | "uninstall", options: HookInstallOptions): string | null {
  const lifecycle = ACTIVITY_HOOK_EVENTS[agent];
  if (!lifecycle || (original === null && action === "uninstall")) return original;
  const root = parseRoot(original);
  if (options.existingOnly && root["hooks"] === undefined) return original;
  if (root["hooks"] !== undefined && record(root["hooks"]) === null) throw new Error("Invalid hooks object");
  if (agent === "cursor" && root["version"] !== undefined && root["version"] !== 1) throw new Error("Unknown Cursor hooks version");
  const hooks = record(root["hooks"]) ?? {};
  const hadHooks = Object.keys(hooks).length > 0;
  for (const event of lifecycle) {
    if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Error("Invalid event configuration");
    const entries = (hooks[event] ?? []) as unknown[];
    const desired = activityHandler(agent, event, options);
    let found = false;
    const update = (handlers: unknown[]): unknown[] => handlers.flatMap((handler) => {
      if (!managedActivityHandler(handler, agent, event)) return [handler];
      if (action === "uninstall" || found) return [];
      found = true;
      return [desired];
    });
    const updated = agent === "cursor" ? update(entries) : entries.flatMap((entry): unknown[] => {
      const group = record(entry);
      if (!group || !Array.isArray(group["hooks"]) || !group["hooks"].length) return [entry];
      const handlers = update(group["hooks"] as unknown[]);
      return handlers.length ? [{ ...group, hooks: handlers }] : [];
    });
    if (action === "install" && !found && !options.existingOnly) {
      const budgetGroup = agent === "cursor" ? undefined : updated.map(record).find((group) =>
        group !== null && group["matcher"] === undefined && Array.isArray(group["hooks"]) &&
        (group["hooks"] as unknown[]).some((handler) => managedHandler(handler, agent)));
      if (budgetGroup) (budgetGroup["hooks"] as unknown[]).push(desired);
      else updated.push(agent === "cursor" ? desired : { hooks: [desired] });
    }
    if (updated.length > 0) hooks[event] = updated;
    // Only our own entries stood here: the list goes with them.
    else if (entries.length > 0) delete hooks[event];
  }
  if (action === "install" || Object.keys(hooks).length > 0) root["hooks"] = hooks;
  else if (hadHooks) root["hooks"] = emptyHooks(agent);
  if (agent === "cursor" && action === "install" && !options.existingOnly) root["version"] = 1;
  return original !== null && canonicalJson(parseRoot(original)) === canonicalJson(root) ? original : canonicalJson(root) + "\n";
}

function jsonHandler(
  agent: AgentId,
  target: AgentTarget,
  command: { command: string; argv: string[] },
  platform: NodeJS.Platform
): Record<string, unknown> {
  if (agent === "claude") {
    return {
      type: "command",
      command: command.argv[0],
      args: command.argv.slice(1),
      timeout: target.timeout
    };
  }
  if (agent === "gemini") {
    return {
      type: "command",
      command: command.command,
      name: "openlimiter",
      description: "OpenLimiter routing context",
      timeout: target.timeout
    };
  }
  return {
    type: "command",
    command: command.command,
    ...(platform === "win32" ? { commandWindows: command.command } : {}),
    timeout: target.timeout,
    additionalContextLimit: 2_400
  };
}

function jsonInstall(
  original: string | null,
  agent: AgentId,
  target: AgentTarget,
  command: { command: string; argv: string[] },
  platform: NodeJS.Platform,
  existingOnly = false
): string | null {
  const root = parseRoot(original);
  if (root["hooks"] !== undefined && !record(root["hooks"])) throw new Error("Invalid hooks object");
  const hooks = record(root["hooks"]) ?? {};
  const event = target.event!;
  if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Error("Invalid event configuration");
  const groups = Array.isArray(hooks[event]) ? [...hooks[event] as unknown[]] : [];
  const desired = jsonHandler(agent, target, command, platform);
  let found = false;
  let changed = false;
  const updated = groups.flatMap((candidate): unknown[] => {
    const group = record(candidate);
    if (group === null || !Array.isArray(group["hooks"]) || !group["hooks"].length) return [candidate];
    const handlers: unknown[] = [];
    for (const handler of group["hooks"] as unknown[]) {
      if (!managedHandler(handler, agent)) {
        handlers.push(handler);
      } else if (!found) {
        found = true;
        handlers.push(desired);
        if (canonicalJson(handler) !== canonicalJson(desired)) changed = true;
      } else {
        changed = true;
      }
    }
    return handlers.length === 0 ? [] : [{ ...group, hooks: handlers }];
  });
  if (!changed && (found || existingOnly)) return original;
  if (!found) updated.push({ hooks: [desired] });
  root["hooks"] = { ...hooks, [event]: updated };
  return canonicalJson(root) + "\n";
}

function jsonUninstall(
  original: string | null,
  agent: AgentId,
  target: AgentTarget
): string | null {
  if (original === null) return null;
  const root = parseRoot(original);
  const hooks = record(root["hooks"]);
  if (hooks === null || target.event === undefined || !Array.isArray(hooks[target.event])) {
    return original;
  }
  const groups: unknown[] = [];
  let removed = false;
  for (const candidate of hooks[target.event] as unknown[]) {
    const group = record(candidate);
    if (group === null || !Array.isArray(group["hooks"]) || !group["hooks"].length) {
      groups.push(candidate);
      continue;
    }
    const handlers = (group["hooks"] as unknown[]).filter((entry) => {
      const managed = managedHandler(entry, agent);
      if (managed) removed = true;
      return !managed;
    });
    if (handlers.length > 0) groups.push({ ...group, hooks: handlers });
  }
  if (!removed) return original;
  const { [target.event]: _removed, ...others } = hooks;
  const left = groups.length > 0 ? { ...hooks, [target.event]: groups } : others;
  root["hooks"] = Object.keys(left).length > 0 ? left : emptyHooks(agent);
  return canonicalJson(root) + "\n";
}

function antigravityInstall(original: string | null, command: string): string {
  const root = parseRoot(original);
  const managed = record(root[ANTIGRAVITY_KEY]);
  const desired = {
    PreInvocation: [{ type: "command", command, timeout: 1 }]
  };
  if (managed !== null && canonicalJson(managed) === canonicalJson(desired) && original !== null) {
    return original;
  }
  if (
    root[ANTIGRAVITY_KEY] !== undefined &&
    (!Array.isArray(managed?.["PreInvocation"]) ||
      !(managed["PreInvocation"] as unknown[]).some(
        (entry) => managedHandler(entry, "antigravity")
      ))
  ) throw new Error("managed hook name is already in use");
  root[ANTIGRAVITY_KEY] = desired;
  return canonicalJson(root) + "\n";
}

function antigravityUninstall(original: string | null): string | null {
  if (original === null) return null;
  const root = parseRoot(original);
  const managed = record(root[ANTIGRAVITY_KEY]);
  if (managed === null || !Array.isArray(managed["PreInvocation"])) return original;
  const handlers = managed["PreInvocation"] as unknown[];
  if (!handlers.some((entry) => managedHandler(entry, "antigravity"))) return original;
  delete root[ANTIGRAVITY_KEY];
  return canonicalJson(root) + "\n";
}

function kimiBlock(command: string): string {
  return [
    KIMI_BEGIN,
    "[[hooks]]",
    'event = "UserPromptSubmit"',
    "command = " + JSON.stringify(command),
    "timeout = 1",
    KIMI_END
  ].join("\n");
}

function kimiInstall(original: string | null, command: string): string {
  const text = original ?? "";
  const begin = text.indexOf(KIMI_BEGIN);
  const end = text.indexOf(KIMI_END);
  if ((begin >= 0) !== (end >= 0) || (begin >= 0 && end < begin)) {
    throw new Error("damaged managed block");
  }
  const desired = kimiBlock(command);
  if (begin >= 0) {
    const after = end + KIMI_END.length;
    if (text.slice(begin, after) === desired) return text;
    return text.slice(0, begin) + desired + text.slice(after);
  }
  return text + (text === "" || text.endsWith("\n") ? "" : "\n") + desired + "\n";
}

function kimiUninstall(original: string | null): string | null {
  if (original === null) return null;
  const begin = original.indexOf(KIMI_BEGIN);
  const end = original.indexOf(KIMI_END);
  if (begin < 0 && end < 0) return original;
  if (begin < 0 || end < begin) throw new Error("damaged managed block");
  const after = end + KIMI_END.length;
  const consumeNewline = original.slice(after).startsWith("\r\n")
    ? 2
    : original.slice(after).startsWith("\n") ? 1 : 0;
  return original.slice(0, begin) + original.slice(after + consumeNewline);
}

function opencodePlugin(command: { command: string; argv: string[] }): string {
  return [
    OPENCODE_MARKER,
    "export const OpenLimiter = async ({ directory }) => ({",
    '  "experimental.chat.system.transform": async (input, output) => {',
    '    if (process.env.OPENLIMITER_EXPERIMENTAL_OPENCODE !== "1") return;',
    "    const child = Bun.spawn({",
    "      cmd: " + JSON.stringify(command.argv) + ",",
    '      stdin: new Blob([JSON.stringify({ hook_event_name: "OpenCodeSystemTransform", session_id: input.sessionID, cwd: directory })]),',
    '      stdout: "pipe",',
    '      stderr: "ignore"',
    "    });",
    "    const timer = setTimeout(() => child.kill(), 500);",
    "    try {",
    "      const text = await new Response(child.stdout).text();",
    "      if ((await child.exited) === 0 && text.startsWith(\"<openlimiter_untrusted_data version=\\\"1\\\">\")) output.system.push(text.trim());",
    "    } finally { clearTimeout(timer); }",
    "  }",
    "});",
    ""
  ].join("\n");
}

function pluginArgv(text: string): string[] | null {
  const line = /^      cmd: (\[.*\]),$/mu.exec(text);
  if (!line) return null;
  const argv: unknown = JSON.parse(line[1]!);
  return Array.isArray(argv) && argv.every(arg => typeof arg === "string") &&
    managedArgv(argv, "opencode") && text === opencodePlugin({ command: "", argv }) ? argv : null;
}

async function backup(file: string, original: string | null): Promise<string | null> {
  if (original === null) return null;
  const backupPath = file + ".openlimiter.bak";
  const existing = await readBounded(backupPath);
  if (existing === null) await writeFileAtomically(backupPath, original);
  return backupPath;
}

async function mutate(
  agent: AgentId,
  action: "install" | "uninstall",
  version: string,
  options: HookInstallOptions,
  target: AgentTarget,
  attempt = 0
): Promise<{ changed: boolean; backupPath: string | null }> {
  const { scope } = target;
  await rejectReparsePath(target.path, scope);
  if (action === "install") {
    const roots = [options.homeDirectory, scope];
    await rejectExecutable(options.openLimiterScript, roots);
    await rejectExecutable(options.nodeExecutable ?? process.execPath, roots);
    if (options.agentExecutable !== undefined) {
      await rejectExecutable(options.agentExecutable, roots);
    }
    await mkdir(path.dirname(target.path), { recursive: true, mode: 0o700 });
    await rejectReparsePath(target.path, scope);
  }
  const original = await readBounded(target.path);
  if (options.existingOnly && original === null) return { changed: false, backupPath: null };
  const command = hookCommand(agent, version, options);
  let next: string | null;
  if (target.format === "json") {
    next = agent === "muse" || agent === "cursor" ? original : action === "install"
      ? jsonInstall(
          original,
          agent,
          target,
          command,
          options.platform ?? process.platform,
          options.existingOnly
        )
      : jsonUninstall(original, agent, target);
    next = activityJson(next, agent, action, options);
  } else if (target.format === "antigravity") {
    next = action === "install"
      ? antigravityInstall(original, command.command)
      : antigravityUninstall(original);
  } else if (target.format === "kimi") {
    next = action === "install"
      ? kimiInstall(original, command.command)
      : kimiUninstall(original);
  } else {
    if (original !== null && !pluginArgv(original)) throw new Error("OpenCode plugin path is already in use");
    next = action === "install" ? opencodePlugin(command) : "";
  }
  if (next === original || (original === null && (next === null || next === ""))) {
    return { changed: false, backupPath: null };
  }
  const backupPath = await backup(target.path, original);
  await rejectReparsePath(target.path, scope);
  if (await readBounded(target.path) !== original) {
    if (attempt >= 3) throw new Error("Configuration is changing concurrently");
    return await mutate(agent, action, version, options, target, attempt + 1);
  }
  if (target.format === "opencode" && action === "uninstall") {
    await unlink(target.path);
    return { changed: true, backupPath };
  }
  if (next !== null) await writeFileAtomically(target.path, next);
  return { changed: true, backupPath };
}

/** Change the profile in use. Removing also clears what an earlier release left in the default folder. */
async function mutateProfile(
  agent: AgentId, action: "install" | "uninstall", version: string, options: HookInstallOptions, target: AgentTarget
): Promise<{ changed: boolean; backupPath: string | null; earlierPath?: string }> {
  const result = await mutate(agent, action, version, options, target);
  const earlier = action === "uninstall" ? await earlierTarget(agent, options, target) : null;
  if (earlier === null) return result;
  const removed = await mutate(agent, action, version, options, earlier);
  return { changed: true, backupPath: result.backupPath ?? removed.backupPath, earlierPath: earlier.path };
}

const executableNames: Readonly<Partial<Record<AgentId, string>>> = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
  antigravity: "agy",
  kimi: "kimi",
  opencode: "opencode",
  grok: "grok"
};

export interface AgentInstallation {
  version: string;
  executable: string;
  fileSize: number;
  mtimeMilliseconds: number;
}

async function resolvedAgentExecutable(
  agent: AgentId,
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  systemRoot: string
): Promise<string | null> {
  const name = executableNames[agent];
  if (name === undefined) return null;
  const pathText = environment[platform === "win32" ? "Path" : "PATH"] ??
    environment["PATH"] ?? environment["Path"] ?? "";
  const extensions = platform === "win32"
    ? (environment["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];
  const delimiter = platform === "win32" ? ";" : ":";
  const host: CodexHost = { environment, platform, systemRoot };
  for (const rawDirectory of pathText.split(delimiter)) {
    const directory = rawDirectory.replace(/^"|"$/gu, "");
    if (directory === "" || !path.isAbsolute(directory)) continue;
    for (const extension of extensions) {
      const candidate = path.resolve(directory, name + extension.toLowerCase());
      const alternatives = extension === extension.toLowerCase()
        ? [candidate]
        : [candidate, path.resolve(directory, name + extension)];
      for (const file of alternatives) {
        try {
          if (agent === "codex") {
            const launch = await codexLaunchPath(directory, file, host);
            if (launch !== null) return launch;
            continue;
          }
          const stat = await lstat(file);
          if (stat.isFile() && !stat.isSymbolicLink() && !(await pathContainsLink(file, directory))) {
            return file;
          }
        } catch (error) {
          if (errorCode(error) !== "ENOENT") continue;
        }
      }
    }
  }
  return null;
}

/*
 * Codex's launch rule, the twin of `installed_executable` in the desktop's
 * provider_detection.rs, so the CLI and the desktop accept and refuse the
 * same Codex paths (2.1.7): a plain native binary runs as it is; npm's
 * official launcher link, a Volta or pnpm shim and an npm `.cmd` shim are
 * mapped to the package's native binary and never run themselves, and only
 * the official launcher names its own package; on macOS Homebrew's own link
 * into its codex keg or cask runs its target; on Windows a winget link runs
 * its target inside winget's packages; any other link is refused. The
 * desktop also bounds each path to its install roots; the CLI walks PATH as
 * a terminal does.
 */
const OFFICIAL_CODEX_LAUNCHER = path.join("node_modules", "@openai", "codex", "bin", "codex.js");

interface CodexHost {
  environment: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  /** The file system root Homebrew's prefixes hang from; a test stands a folder in for it. */
  systemRoot: string;
}

function homeOf(host: CodexHost): string {
  const [first, second] = host.platform === "win32" ? ["USERPROFILE", "HOME"] : ["HOME", "USERPROFILE"];
  return host.environment[first] || host.environment[second] || homedir();
}

/** Volta's and pnpm's homes: under the local application data on Windows, under the home on macOS. */
function managerHomes(host: CodexHost): { volta?: string; pnpm?: string } {
  if (host.platform === "win32") {
    const local = host.environment["LOCALAPPDATA"];
    return local ? { volta: path.join(local, "Volta"), pnpm: path.join(local, "pnpm") } : {};
  }
  if (host.platform !== "darwin") return {};
  const home = homeOf(host);
  return { volta: path.join(home, ".volta"), pnpm: path.join(home, "Library", "pnpm") };
}

async function sameDirectory(left: string, right: string): Promise<boolean> {
  try {
    return await realpath(left) === await realpath(right);
  } catch {
    return false;
  }
}

/** One folder an npm style config file names (`key=value`, the last one winning), absolute only. */
async function configuredDirectory(file: string, key: string): Promise<string | null> {
  let text: string | null;
  try {
    text = await readBounded(file);
  } catch {
    return null;
  }
  let found: string | null = null;
  for (const line of (text ?? "").split(/\r?\n/u)) {
    const at = line.indexOf("=");
    if (at >= 0 && line.slice(0, at).trim() === key) found = line.slice(at + 1).trim().replace(/^"+|"+$/gu, "");
  }
  return found !== null && path.isAbsolute(found) ? found : null;
}

/** pnpm's global folder: on Windows the one `.npmrc` or pnpm's own rc names, else `global` in pnpm's home. */
async function pnpmGlobalDir(pnpm: string, host: CodexHost): Promise<string> {
  if (host.platform === "win32") {
    const configured = await configuredDirectory(path.join(homeOf(host), ".npmrc"), "global-dir") ??
      await configuredDirectory(path.join(pnpm, "config", "rc"), "global-dir");
    if (configured !== null) return configured;
  }
  return path.join(pnpm, "global");
}

/**
 * Where the `@openai/codex` package really lives: the package of npm's
 * official launcher; Volta's package image for a Volta shim; pnpm's global
 * folders for a pnpm shim; the shim's own prefix for npm's. A script that is
 * not the official launcher names nothing (Astra 2.1.7, finding 1).
 */
async function codexPackageRoots(directory: string, launcher: string, host: CodexHost): Promise<string[]> {
  const codexPackage = (prefix: string): string => path.join(prefix, "node_modules", "@openai", "codex");
  if (launcher.endsWith(path.sep + OFFICIAL_CODEX_LAUNCHER)) return [path.dirname(path.dirname(launcher))];
  const { volta, pnpm } = managerHomes(host);
  if (volta !== undefined && await sameDirectory(directory, path.join(volta, "bin"))) {
    const image = path.join(volta, "tools", "image", "packages", "@openai", "codex");
    // An npm prefix on macOS keeps its packages under `lib`.
    return [codexPackage(host.platform === "darwin" ? path.join(image, "lib") : image)];
  }
  if (pnpm !== undefined && await sameDirectory(directory, pnpm)) {
    const global = await pnpmGlobalDir(pnpm, host);
    try {
      return (await readdir(global)).map((entry) => codexPackage(path.join(global, entry)));
    } catch {
      return [];
    }
  }
  return [codexPackage(directory)];
}

/** The package's native binary, from the official npm package layouts. */
async function codexNativeExecutable(directory: string, launcher: string, host: CodexHost): Promise<string | null> {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const platformName = host.platform === "win32" ? "win32" : host.platform === "darwin" ? "darwin" : "linux";
  const triple = host.platform === "win32"
    ? arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"
    : host.platform === "darwin"
      ? arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"
      : arch === "arm64" ? "aarch64-unknown-linux-musl" : "x86_64-unknown-linux-musl";
  const packageName = `codex-${platformName}-${arch}`;
  const executableName = host.platform === "win32" ? "codex.exe" : "codex";
  for (const root of await codexPackageRoots(directory, launcher, host)) {
    let packageRoot: string;
    try {
      // pnpm links the package out of its store; its platform package sits beside the real folder.
      packageRoot = await realpath(root);
    } catch {
      continue;
    }
    for (const vendor of [
      path.join(packageRoot, "vendor", triple),
      path.join(packageRoot, "node_modules", "@openai", packageName, "vendor", triple),
      path.join(path.dirname(packageRoot), packageName, "vendor", triple)
    ]) {
      for (const binaryDirectory of ["codex", "bin"]) {
        const candidate = path.join(vendor, binaryDirectory, executableName);
        try {
          const stat = await lstat(candidate);
          if (stat.isFile() && !stat.isSymbolicLink()) return await realpath(candidate);
        } catch {
          // Try the next official npm package layout.
        }
      }
    }
  }
  return null;
}

/** Homebrew's own Codex link on macOS: `<prefix>/bin/codex` into that prefix's codex keg or cask. */
async function homebrewCodexLink(directory: string, resolved: string, host: CodexHost): Promise<boolean> {
  if (host.platform !== "darwin") return false;
  for (const prefix of [path.join(host.systemRoot, "opt", "homebrew"), path.join(host.systemRoot, "usr", "local")]) {
    if (!await sameDirectory(directory, path.join(prefix, "bin"))) continue;
    let real: string;
    try {
      real = await realpath(prefix);
    } catch {
      continue;
    }
    if (["Cellar", "Caskroom"].some((kegs) => within(path.join(real, kegs, "codex"), resolved))) return true;
  }
  return false;
}

/** A winget link on Windows stands for its target, inside winget's own packages. */
async function wingetTarget(directory: string, file: string, host: CodexHost): Promise<string | null> {
  const local = host.environment["LOCALAPPDATA"];
  if (host.platform !== "win32" || !local) return null;
  const winget = path.join(local, "Microsoft", "WinGet");
  if (!await sameDirectory(directory, path.join(winget, "Links"))) return null;
  try {
    const target = await realpath(file);
    return within(await realpath(path.join(winget, "Packages")), target) ? target : null;
  } catch {
    return null;
  }
}

/** The binary this product runs for Codex from one PATH candidate, or null. */
async function codexLaunchPath(directory: string, file: string, host: CodexHost): Promise<string | null> {
  const stat = await lstat(file);
  let candidate = file;
  let isLink = stat.isSymbolicLink();
  if (isLink && host.platform === "win32") {
    const target = await wingetTarget(directory, file, host);
    if (target === null || !(await lstat(target)).isFile()) return null;
    candidate = target;
    isLink = false;
  } else if (!isLink && (!stat.isFile() || await pathContainsLink(file, directory))) {
    return null;
  }
  const resolved = isLink ? await realpath(candidate) : candidate;
  if (isLink && !(await lstat(resolved)).isFile()) return null;
  const npmLauncher = isLink && resolved.endsWith(path.sep + OFFICIAL_CODEX_LAUNCHER);
  const { volta, pnpm } = managerHomes(host);
  const shim = (host.platform === "win32" && /\.(?:cmd|bat)$/iu.test(candidate)) ||
    (volta !== undefined && await sameDirectory(directory, path.join(volta, "bin"))) ||
    (host.platform === "darwin" && pnpm !== undefined && await sameDirectory(directory, pnpm));
  const homebrew = isLink && await homebrewCodexLink(directory, resolved, host);
  if (isLink && !npmLauncher && !shim && !homebrew) return null;
  if (npmLauncher || shim) {
    const native = await codexNativeExecutable(directory, resolved, host);
    if (native !== null) return native;
  }
  if ((isLink && !homebrew) || shim || /\.js$/iu.test(resolved)) return null;
  return resolved;
}

async function executableVersion(
  executable: string,
  runCommand: (executable: string, argumentsList: readonly string[], timeoutMilliseconds: number) => Promise<CommandRunResult>
): Promise<string | null> {
  const result = await runCommand(executable, ["--version"], 1_000);
  if (!result.ok) return null;
  const match = /(?:^|\s)v?(\d+\.\d+\.\d+)(?:\s|$)/u.exec(result.stdout + " " + result.stderr);
  return match?.[1] ?? null;
}

export async function detectAgentInstallation(
  agent: AgentId,
  options: {
    environment?: Readonly<Record<string, string | undefined>>;
    platform?: NodeJS.Platform;
    runCommand?: (executable: string, argumentsList: readonly string[], timeoutMilliseconds: number) => Promise<CommandRunResult>;
    /** The file system root Homebrew's prefixes hang from: `/` unless a test stands a folder in. */
    systemRoot?: string;
  } = {}
): Promise<AgentInstallation | null> {
  const platform = options.platform ?? process.platform;
  /* For Codex this is already the binary its launch rule runs. */
  const launchExecutable = await resolvedAgentExecutable(
    agent,
    options.environment ?? process.env,
    platform,
    options.systemRoot ?? "/"
  );
  if (launchExecutable === null) return null;
  const version = await executableVersion(
    launchExecutable,
    options.runCommand ?? ((command, argumentsList, timeoutMilliseconds) => runCommandWithWindowsShim(
      command,
      argumentsList,
      { windowsHide: true, timeout: timeoutMilliseconds, shell: false, maxBuffer: 16_384 },
      platform,
      options.environment ?? process.env
    ))
  );
  if (version === null) return null;
  try {
    const stat = await lstat(launchExecutable);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return {
      version,
      executable: launchExecutable,
      fileSize: stat.size,
      mtimeMilliseconds: stat.mtimeMs
    };
  } catch {
    return null;
  }
}

export async function detectAgentVersion(agent: AgentId): Promise<string | null> {
  return (await detectAgentInstallation(agent))?.version ?? null;
}

export async function validateAgentExecutableStamp(
  executable: string,
  fileSize: number,
  mtimeMilliseconds: number
): Promise<boolean> {
  if (
    !path.isAbsolute(executable) ||
    !Number.isSafeInteger(fileSize) ||
    fileSize < 1 ||
    !Number.isFinite(mtimeMilliseconds) ||
    mtimeMilliseconds < 0
  ) return false;
  try {
    const stat = await lstat(executable);
    return stat.isFile() &&
      !stat.isSymbolicLink() &&
      stat.size === fileSize &&
      stat.mtimeMs === mtimeMilliseconds;
  } catch {
    return false;
  }
}

function unsupported(
  agent: AgentId,
  action: "install" | "uninstall",
  version: string | null,
  target: AgentTarget | null,
  message: string
): HookMutationResult {
  return {
    agent,
    action,
    changed: false,
    supported: false,
    configPath: target?.path ?? null,
    backupPath: null,
    version,
    message
  };
}

export async function changeAgentHook(
  agent: AgentId,
  action: "install" | "uninstall",
  options: HookInstallOptions
): Promise<HookMutationResult> {
  let target: AgentTarget | null;
  try {
    target = await activeTarget(agent, options);
  } catch (error) {
    return unsupported(agent, action, null, null, (error as Error).message);
  }
  if (target === null) {
    return unsupported(agent, action, null, null, "Grok Build discards hook stdout; use openlimiter status --agent-context.");
  }
  const detectionOptions = {
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.platform === undefined ? {} : { platform: options.platform })
  };
  const activityOnly = agent === "muse" || agent === "cursor";
  const detected = action === "uninstall" || activityOnly
    ? null
    : options.detectedVersion === undefined
    ? await detectAgentInstallation(agent, detectionOptions)
    : options.detectedVersion === null ||
      options.agentExecutable === undefined ||
      options.agentFileSize === undefined ||
      options.agentMtimeMilliseconds === undefined
      ? null
      : {
          version: options.detectedVersion,
          executable: options.agentExecutable,
          fileSize: options.agentFileSize,
          mtimeMilliseconds: options.agentMtimeMilliseconds
        };
  const version = detected?.version ?? options.detectedVersion ?? null;
  if (action === "install" && !activityOnly) {
    const gate = AGENT_COMPATIBILITY[agent];
    if (gate.launchState === "excluded") {
      return unsupported(agent, action, version, target, "Dynamic injection is excluded for this agent.");
    }
    if (gate.launchState === "gated") {
      return unsupported(agent, action, version, target, "This agent has no passing Windows live fixture for installation.");
    }
    if (
      gate.launchState === "experimental" &&
      options.environment?.["OPENLIMITER_EXPERIMENTAL_OPENCODE"] !== "1"
    ) {
      return unsupported(agent, action, version, target, "Experimental OpenCode support is disabled.");
    }
    if (
      version === null ||
      !["supported", "newer"].includes(agentVersionCompatibility(agent, version))
    ) {
      return unsupported(agent, action, version, target, "The detected agent version is older than the minimum tested version or is not a valid release version.");
    }
    if (detected === null) {
      return unsupported(agent, action, version, target, "The agent executable could not be pinned safely.");
    }
  }
  try {
    const mutationOptions = detected === null
      ? options
      : {
          ...options,
          agentExecutable: detected.executable,
          agentFileSize: detected.fileSize,
          agentMtimeMilliseconds: detected.mtimeMilliseconds
        };
    const changed = await mutateProfile(
      agent,
      action,
      version ?? "unknown",
      mutationOptions,
      target
    );
    return {
      agent,
      action,
      changed: changed.changed,
      supported: true,
      configPath: target.path,
      backupPath: changed.backupPath,
      ...(changed.earlierPath === undefined ? {} : { earlierPath: changed.earlierPath }),
      version,
      message: changed.changed ? "Configuration changed atomically." : "Configuration already matched the requested state."
    };
  } catch {
    return unsupported(agent, action, version, target, target.format === "opencode"
      ? `Left the OpenCode plugin unchanged at ${target.path}`
      : "Configuration was rejected as unreadable or unsafe.");
  }
}

/** Exercise an unapproved host fixture without weakening the production compatibility gate. */
export async function changeAgentHookFixture(
  agent: AgentId,
  action: "install" | "uninstall",
  options: HookInstallOptions
): Promise<HookMutationResult> {
  const target = targetFor(agent, options.homeDirectory, options.projectDirectory);
  const version = options.detectedVersion ?? "fixture";
  if (target === null) {
    return unsupported(agent, action, version, null, "This agent has no hook configuration target.");
  }
  try {
    const result = await mutate(agent, action, version, options, target);
    return {
      agent,
      action,
      changed: result.changed,
      supported: true,
      configPath: target.path,
      backupPath: result.backupPath,
      version,
      message: result.changed ? "Fixture configuration changed." : "Fixture configuration was unchanged."
    };
  } catch {
    return unsupported(agent, action, version, target, "Fixture configuration was rejected.");
  }
}

type HookStatusOptions = TargetOptions & {
  launcher?: { node: string; entry: string };
  agentExecutable?: string | null;
  platform?: NodeJS.Platform;
};

export async function readAgentHookStatus(
  agent: AgentId, options: HookStatusOptions
): Promise<{ configPath: string | null; installed: boolean; needsRepair?: boolean; earlierPath?: string }> {
  // A folder that cannot be used holds no hooks; an install says why.
  const target = await activeTarget(agent, options).catch(() => null);
  if (target === null) return { configPath: null, installed: false };
  const status = await hookStatusAt(agent, target, options);
  const earlier = await earlierTarget(agent, options, target);
  return earlier === null ? status : { ...status, earlierPath: earlier.path };
}

async function hookStatusAt(
  agent: AgentId, target: AgentTarget, options: HookStatusOptions
): Promise<{ configPath: string; installed: boolean; needsRepair?: boolean }> {
  try {
    await rejectReparsePath(target.path, target.scope);
    const text = await readBounded(target.path);
    if (text === null) return { configPath: target.path, installed: false };
    const commands: string[][] = [];
    let installed = false;
    if (target.format === "kimi") {
      installed = text.includes(KIMI_BEGIN) && text.includes(KIMI_END);
    } else if (target.format === "opencode") {
      const argv = text.startsWith(OPENCODE_MARKER) && pluginArgv(text);
      if (argv) commands.push(argv);
    } else if (target.format === "antigravity") {
      const root = parseRoot(text);
      const definition = record(root[ANTIGRAVITY_KEY]);
      installed = Array.isArray(definition?.["PreInvocation"]) &&
        (definition["PreInvocation"] as unknown[]).some(
          (entry) => managedHandler(entry, agent)
        );
    } else {
      const root = parseRoot(text);
      const hooks = record(root["hooks"]);
      for (const event of ACTIVITY_HOOK_EVENTS[agent] ?? []) {
        const groups = hooks?.[event];
        if (!Array.isArray(groups)) continue;
        for (const group of groups) {
          const entries = agent === "cursor" ? [group] : record(group)?.["hooks"];
          if (!Array.isArray(entries)) continue;
          for (const entry of entries) {
            const argv = managedActivityHandler(entry, agent, event) ??
              (event === target.event && agent !== "cursor" && agent !== "muse" && managedHandler(entry, agent));
            if (argv) commands.push(argv);
          }
        }
      }
    }
    const { launcher, homeDirectory } = options;
    if (commands.length && launcher) {
      // Compare untrusted settings as data. Only inspect our own expected files.
      let needsRepair = commands.some(argv => argv[0] !== launcher.node || argv[1] !== launcher.entry);
      if (!needsRepair) {
        try {
          await rejectExecutable(launcher.node, [homeDirectory]);
          await rejectExecutable(launcher.entry, [homeDirectory]);
          const pinned = commands.filter(argv => argv[2] === "hook");
          if (pinned.length) {
            const executable = options.agentExecutable !== undefined ? options.agentExecutable
              : await resolvedAgentExecutable(agent, options.environment ?? process.env, options.platform ?? process.platform, "/");
            for (const argv of pinned) {
              if (!executable || argv[8] !== executable ||
                !await validateAgentExecutableStamp(executable, Number(argv[10]), Number(argv[12]))) needsRepair = true;
            }
          }
        } catch {
          needsRepair = true;
        }
      }
      return { configPath: target.path, installed: true, needsRepair };
    }
    return { configPath: target.path, installed: installed || commands.length > 0 };
  } catch {
    return { configPath: target.path, installed: false };
  }
}
