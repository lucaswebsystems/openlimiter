import { execFile, type ExecFileOptionsWithBufferEncoding } from "node:child_process";
import { lstat, readFile, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { connectors } from "@openlimiter/connectors";
import {
  type CredentialCommandRunner,
  trustedHelperWorkingDirectory,
  windowsPathTool,
  windowsSystemTool,
  writeFileAtomically
} from "@openlimiter/core";
import {
  DEFAULT_PROVIDERS,
  DEFAULT_STATUSLINE,
  TERMINAL_METER_SEGMENTS,
  TERMINAL_SEGMENTS,
  readConfig,
  updateConfig,
  writeConfig,
  type OpenLimiterConfig
} from "./config.js";
import {
  decodeWrappedStatuslineCommand,
  encodeWrappedStatuslineCommand
} from "./statusline-wrapper.js";

import { PROVIDER_SHORT_TAGS } from "./statusline.js";
import { MONEY_TAGS } from "./api-spend.js";

import { parseToml, editToml, restoreToml, tomlValue } from "./terminal-toml.js";
import { installLauncher, launcherCommand } from "./terminal-launcher.js";
import { fallbackLauncherCommand, type FallbackLauncherOptions } from "./terminal-fallback.js";
import { backup, classifyInstallOwnership, driftedOriginal, readOptional, restoreOwned, writeOwned } from "./terminal-backup.js";

export const TERMINAL_HOST_NAMES: readonly string[] = [
  "claude",
  "antigravity",
  "grok",
  "codex",
  "shell"
];

export const UNSUPPORTED_HOST_ALTERNATIVE =
  "No status line support, use the shell prompt";

export const STATUS_WIRED = "Wired";
/**
 * The host already draws a status line, and it is not ours.
 *
 * Told apart from `STATUS_NOT_WIRED` on purpose: a host with somebody else's
 * command already in the slot is not a host with nothing there, and install
 * behaves differently in each case, saving the first and writing the second
 * fresh. Saying "Not installed" for both, as this used to, told a person
 * nothing about which one they were looking at.
 */
export const STATUS_OWN_LINE_FOUND = "Your own status line found, install saves it";
export const STATUS_NOT_WIRED = "Not wired";
export const CONNECT_FIRST_SENTENCE = "Connect it first";

export interface TerminalHostContext {
  homeDirectory: string;
  environment?: Readonly<Record<string, string | undefined>>;
  stateDirectory?: string;
  platform: NodeJS.Platform;
  detectedProviders?: readonly string[];
  launcherTimeoutMilliseconds?: number;
  /** Required to identify the Windows shell and resolve its active profile. */
  shellRunner?: CredentialCommandRunner;
  /** Keep the saved command alongside OpenLimiter only when explicitly chosen. */
  wrap?: boolean;
  /** The 8.3 short form of a Windows path, injectable so tests never run cmd. */
  windowsShortPath?: (longPath: string) => Promise<string | null>;
}

export interface TerminalOperationResult {
  ok: boolean;
  message: string;
}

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

function isWithinDirectory(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function canonicalConfigFile(root: string, name: string, variable: string): Promise<string> {
  const candidate = path.join(root, name);
  try {
    const target = await realpath(candidate);
    if (!isWithinDirectory(root, target)) throw new Error(`${variable} must point to a file under its root.`);
    return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return candidate;
  }
}

async function claudeSettingsPath(context: TerminalHostContext): Promise<string> {
  const root = await canonicalOverrideRoot(
    context.environment?.["CLAUDE_CONFIG_DIR"],
    path.join(context.homeDirectory, ".claude"),
    "CLAUDE_CONFIG_DIR"
  );
  return await canonicalConfigFile(root, "settings.json", "CLAUDE_CONFIG_DIR");
}
function antigravitySettingsPath(context: TerminalHostContext): string {
  return path.join(context.homeDirectory, ".gemini", "antigravity-cli", "settings.json");
}
function grokConfigPath(context: TerminalHostContext): string {
  return path.join(context.homeDirectory, ".grok", "config.toml");
}
async function codexConfigPath(context: TerminalHostContext): Promise<string> {
  const root = await canonicalOverrideRoot(
    context.environment?.["CODEX_HOME"],
    path.join(context.homeDirectory, ".codex"),
    "CODEX_HOME"
  );
  return await canonicalConfigFile(root, "config.toml", "CODEX_HOME");
}

const POWERSHELL_PROFILE_TIMEOUT_MILLISECONDS = 5_000;

/** Ask the selected PowerShell, including redirected Documents and PS 7 layouts.
 * A shell that cannot identify its active profile is not a verified target.
 * `blocked`: it refuses unsigned profiles, as Windows PowerShell does until its
 * owner says otherwise, and would greet every new window with a red error. */
async function resolvePowerShellProfile(
  executable: string,
  runner: CredentialCommandRunner | undefined
): Promise<{ file: string; blocked: boolean }> {
  if (!runner) throw new Error("Unsupported shell");
  const result = await runner(executable, ["-NoProfile", "-NonInteractive", "-Command", "$PROFILE; try { Get-ExecutionPolicy } catch { }; exit 0"], POWERSHELL_PROFILE_TIMEOUT_MILLISECONDS);
  const [file, policy] = result.ok ? result.stdout.trim().split(/\r?\n/) : [];
  if (file === undefined || !path.isAbsolute(file)) throw new Error("Unsupported shell");
  return { file, blocked: policy === "Restricted" || policy === "AllSigned" };
}

export type TerminalConfigReadResult<T> =
  | { kind: "missing" }
  | { kind: "parse_error"; error: unknown }
  | { kind: "ok"; data: T };

export async function readJsonConfig(filePath: string): Promise<TerminalConfigReadResult<Record<string, unknown>>> {
  try {
    const text = await readFile(filePath, "utf8");
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return { kind: "ok", data: parsed as Record<string, unknown> };
      }
      return { kind: "parse_error", error: new Error("Not a JSON object") };
    } catch (err) {
      return { kind: "parse_error", error: err };
    }
  } catch (err: unknown) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code: unknown }).code === "ENOENT"
    ) {
      return { kind: "missing" };
    }
    return { kind: "parse_error", error: err };
  }
}

export function validateToml(text: string): boolean {
  try { parseToml(text); return true; } catch { return false; }
}

export async function readTomlConfig(filePath: string): Promise<TerminalConfigReadResult<string>> {
  try {
    const text = await readFile(filePath, "utf8");
    if (!validateToml(text)) {
      return { kind: "parse_error", error: new Error("Invalid TOML") };
    }
    return { kind: "ok", data: text };
  } catch (err: unknown) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code: unknown }).code === "ENOENT"
    ) {
      return { kind: "missing" };
    }
    return { kind: "parse_error", error: err };
  }
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  const res = await readJsonConfig(filePath);
  return res.kind === "ok" ? res.data : null;
}

async function readTextFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

type ConfigHost = "claude" | "antigravity" | "grok" | "codex";
const HOST_CONFIG = {
  claude: { path: claudeSettingsPath, label: "Claude Code", file: "Claude Code settings", json: true, wired: "Wired Claude Code status line." },
  antigravity: { path: antigravitySettingsPath, label: "Antigravity", file: "Antigravity settings", json: true, wired: "Wired Antigravity CLI status line." },
  grok: { path: grokConfigPath, label: "Grok", file: "Grok config", json: false, wired: "Wired Grok Build status line." },
  codex: { path: codexConfigPath, label: "Codex", file: "Codex config", json: false, wired: "Wired Codex status line." }
};
const CODEX_ITEMS = ["five-hour-limit", "weekly-limit", "context-used", "model-with-reasoning", "current-dir"];

function fallbackLauncherOptions(context: TerminalHostContext): FallbackLauncherOptions {
  return context.launcherTimeoutMilliseconds === undefined
    ? {}
    : { timeoutMilliseconds: context.launcherTimeoutMilliseconds };
}

/** From the start of a path through its last part holding a character cmd, PowerShell or Git Bash could read as its own. */
const UNSAFE_PREFIX = /^.*[^\p{L}\p{M}\p{N}:\\/._~+-][^\\/]*/u;

/** cmd's own 8.3 name for a path. Verbatim arguments, because Node's default
 * quoting turns the quotes into \" and cmd cannot read that; delayed expansion
 * off, so a ! in the path stays a ! whatever the registry says; /u, so the
 * answer comes back as utf16le instead of the console code page, which would
 * turn an accented folder cmd leaves long into a replacement character. */
export async function windowsShortPath(
  longPath: string,
  run: (file: string, args: string[], options: ExecFileOptionsWithBufferEncoding) => Promise<{ stdout: Buffer }> = promisify(execFile)
): Promise<string | null> {
  try {
    const { stdout } = await run(
      windowsSystemTool("cmd.exe"),
      ["/u", "/d", "/v:off", "/s", "/c", `"for %I in ("${longPath}") do @echo %~sI"`],
      { cwd: trustedHelperWorkingDirectory(), encoding: "buffer", timeout: 5_000, windowsHide: true, windowsVerbatimArguments: true }
    );
    return stdout.toString("utf16le").trim() || null;
  } catch { return null; }
}

/**
 * The same command without quotes, which every Windows shell runs as written.
 * Antigravity goes through cmd /c with Go's argument escaping, which turns
 * every quote into \" so cmd cannot find the program. Claude Code goes through
 * Git Bash, which eats bare backslashes, or without it through PowerShell,
 * which reads a leading quoted path as text. So each path the launcher quoted
 * is written bare with forward slashes, the part a shell would misread
 * replaced by its 8.3 short name and the rest, ending in openlimiter.cjs or
 * openlimiter.cmd, kept so every reader still knows the line as ours.
 * `null` when no short name makes a path safe.
 */
async function bareCommand(
  command: string,
  shortPath: (longPath: string) => Promise<string | null>
): Promise<string | null> {
  const parts = command.split('"');
  for (let index = 1; index < parts.length; index += 2) {
    const part = parts[index]!;
    // cmd takes the leading slashes of a network path for a switch.
    if (/^[\\/]{2}/.test(part)) return null;
    const unsafe = UNSAFE_PREFIX.exec(part)?.[0];
    if (unsafe === undefined) continue;
    const short = (await shortPath(unsafe)) || unsafe;
    if (UNSAFE_PREFIX.test(short)) return null;
    parts[index] = short + part.slice(unsafe.length);
  }
  return parts.join("").replaceAll("\\", "/");
}

/**
 * The command that draws the line, without its arguments. On Windows it runs
 * our Node directly: PowerShell alone takes half a second to start, and the
 * host waits for it on every redraw. A person who had a line of their own gets
 * the launcher that draws it when ours is missing or fails, behind a batch file
 * that starts PowerShell only then.
 */
async function drawCommand(context: TerminalHostContext, saved: string | null): Promise<string> {
  // A table that names no command, as Grok's can, has no line to fall back to.
  const original = saved?.trim() ? saved : null;
  const runtime = await installLauncher(context.stateDirectory ?? path.join(context.homeDirectory, ".openlimiter"));
  const options = fallbackLauncherOptions(context);
  if (context.platform !== "win32") return await fallbackLauncherCommand(runtime, "posix", original, options);
  const quick = original === null ? launcherCommand(runtime, "cmd") : await fallbackLauncherCommand(runtime, "batch", original, options);
  return await bareCommand(quick, context.windowsShortPath ?? windowsShortPath) ??
    await fallbackLauncherCommand(runtime, "cmd", original, options);
}

function ownedMarker(text: string, json: boolean): boolean {
  return json ? JSON.parse(text)["openlimiter managed"] === true
    : text.split(/\r?\n/).some(line => line.trim() === "# openlimiter managed");
}

/** Whether the status line currently in the file is one OpenLimiter wrote (any launcher generation). */
function statusLineIsOurs(host: ConfigHost, json: boolean, text: string): boolean {
  try {
    if (json) {
      const command = claudeLikeStatusLineCommand((JSON.parse(text) as Record<string, unknown>)["statusLine"]);
      return command !== null && isOpenLimiterStatuslineCommand(command);
    }
    if (host === "codex") {
      return tomlValue(text, ["tui", "status_line_use_colors"]) === true &&
        JSON.stringify(tomlValue(text, ["tui", "status_line"])) === JSON.stringify(CODEX_ITEMS);
    }
    const command = tomlValue(text, ["ui", "status_line", "command"]);
    return tomlValue(text, ["ui", "status_line", "type"]) === "command" && typeof command === "string" && isOpenLimiterStatuslineCommand(command);
  } catch { return false; }
}

async function changeConfigHost(host: ConfigHost, context: TerminalHostContext, install: boolean): Promise<TerminalOperationResult> {
  const spec = HOST_CONFIG[host];
  let file: string;
  try {
    file = await spec.path(context);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : `Could not resolve ${spec.file}.`
    };
  }
  const read = spec.json ? await readJsonConfig(file) : await readTomlConfig(file);
  if (read.kind === "parse_error") return { ok: false, message: `Could not read ${file}, fix it or move it aside` };
  try {
    const original = await readOptional(file);
    const text = original ?? (spec.json ? "{}" : "");
    const marker = ownedMarker(text, spec.json);

    // ── Uninstall path ────────────────────────────────────────────────────
    if (!install) {
      if (original === null) {
        return { ok: true, message: `${spec.label} status line is not installed.` };
      }

      // Check whether the host has edited the file since we installed, now or
      // before a reinstall. Either way the original bytes predate those edits.
      const firstConfiguration = await driftedOriginal(file, original);

      if (firstConfiguration !== undefined) {
        // If drift exists but our marker is gone, the file was replaced
        // entirely by someone else. Refuse — same contract as the P2 test
        // "refuses changed settings even when the marker was removed".
        if (!marker || !statusLineIsOurs(host, spec.json, original)) {
          return { ok: false, message: `The status line in ${file} was replaced by something that is not OpenLimiter` };
        }
        // Only the command is ours. Keep the options as the person left them.
        let driftedContent: string;
        if (spec.json) {
          const data = JSON.parse(original) as Record<string, unknown>;
          const before = JSON.parse(firstConfiguration ?? "{}") as Record<string, unknown>;
          const previous = before["statusLine"];
          const line = data["statusLine"];
          const options = typeof line === "object" && line !== null ? { ...line } as Record<string, unknown> : {};
          delete options["command"];
          const wasObject = typeof previous === "object" && previous !== null && !Array.isArray(previous);
          if (options["type"] === "command" && !(wasObject && "type" in previous)) delete options["type"];
          if (wasObject) {
            if ("command" in previous) options["command"] = previous.command;
            data["statusLine"] = options;
          } else if (typeof previous === "string" && Object.keys(options).length) {
            data["statusLine"] = { type: "command", command: previous, ...options };
          } else if ("statusLine" in before) data["statusLine"] = previous;
          // Options that name no command would make the agent refuse the whole file.
          else delete data["statusLine"];
          delete data["openlimiter managed"];
          driftedContent = JSON.stringify(data, null, 2) + "\n";
        } else if (host === "grok") {
          driftedContent = restoreToml(original, firstConfiguration ?? "", ["ui", "status_line"], ["type", "command"]);
        } else {
          driftedContent = restoreToml(original, firstConfiguration ?? "", ["tui"], ["status_line", "status_line_use_colors"]);
        }

        const restoreResult = await restoreOwned(file, original, marker, driftedContent);
        if (restoreResult.kind === "not_owned") {
          return { ok: true, message: `${spec.label} status line is not installed.` };
        }
        if (restoreResult.kind === "concurrent_change") {
          return { ok: false, message: `The file ${restoreResult.path} changed during the operation, try again` };
        }
        return { ok: true, message: `Uninstalled ${spec.label} status line.` };
      }

      // No drift: standard restore of exact bytes.
      const restoreResult = await restoreOwned(file, original, marker);
      if (restoreResult.kind === "not_owned") {
        if (marker) {
          return { ok: false, message: `The status line in ${file} was replaced by something that is not OpenLimiter` };
        }
        return { ok: true, message: `${spec.label} status line is not installed.` };
      }
      if (restoreResult.kind === "concurrent_change") {
        return { ok: false, message: `The file ${restoreResult.path} changed during the operation, try again` };
      }
      return { ok: true, message: `Uninstalled ${spec.label} status line.` };
    }

    // ── Install path ──────────────────────────────────────────────────────
    const legacyOpenLimiter = statusLineIsOurs(host, spec.json, text);
    if (marker && !legacyOpenLimiter) return { ok: false, message: `The status line in ${file} was replaced by something that is not OpenLimiter` };

    const ownership = await classifyInstallOwnership(file, original, marker, legacyOpenLimiter);

    if (ownership.kind === "replaced_by_other") {
      return { ok: false, message: `The status line in ${file} was replaced by something that is not OpenLimiter` };
    }

    // Use backup.original (the pre-install snapshot) to recover the user's
    // original command so wrap logic works correctly on reinstall. In the
    // "unowned" case there is no backup yet, so current content is the original.
    const firstConfigurationText: string = (() => {
      if (ownership.kind === "owned" || ownership.kind === "drifted") {
        return ownership.original ?? (spec.json ? "{}" : "");
      }
      return original ?? (spec.json ? "{}" : "");
    })();

    const savedCommand = spec.json
      ? claudeLikeStatusLineCommand((JSON.parse(firstConfigurationText) as Record<string, unknown>)["statusLine"])
      : host === "grok" ? grokStatusLineCommand(firstConfigurationText) : null;
    const userCommand = savedCommand === null ? null : unwrapOpenLimiterStatuslineCommand(savedCommand);
    const replaced = ownership.kind === "unowned" && (
      userCommand !== null ||
      (host === "codex" && tomlValue(firstConfigurationText, ["tui", "status_line"]) !== undefined)
    );
    const message = replaced
      ? `Your previous ${spec.label} status line is stored, and openlimiter terminal uninstall ${host} restores it.`
      : spec.wired;

    // Build updated content from current text so the host's edits are preserved.
    let updated: string;
    let warning = "";
    if (spec.json) {
      const data = JSON.parse(text) as Record<string, unknown>;
      const base = await drawCommand(context, userCommand);
      if (host === "antigravity" && base.includes('"')) warning = "\nAntigravity cannot run a status line from a path with spaces on this volume.";
      const command = `${base} statusline --host ${host}` +
        (!context.wrap || userCommand === null ? "" : ` --wrap ${encodeWrappedStatuslineCommand(userCommand)}`);
      data["openlimiter managed"] = true;
      const previousLine = data["statusLine"];
      data["statusLine"] = {
        ...(previousLine !== null && typeof previousLine === "object" && !Array.isArray(previousLine) ? previousLine : {}),
        type: "command", command
      };
      updated = JSON.stringify(data, null, 2) + "\n";
      JSON.parse(updated);
    } else if (host === "codex") {
      updated = editToml(text, ["tui"], { status_line: CODEX_ITEMS, status_line_use_colors: true });
    } else {
      const base = await drawCommand(context, userCommand);
      const command = `${base} statusline --host grok` +
        (context.wrap && typeof userCommand === "string" ? ` --wrap ${encodeWrappedStatuslineCommand(userCommand)}` : "");
      updated = editToml(text, ["ui", "status_line"], { type: "command", command });
    }

    await mkdir(path.dirname(file), { recursive: true });
    await writeOwned(file, original, updated, host === "codex" ? { verify: written => statusLineIsOurs(host, false, written) } : {});
    return { ok: true, message: message + warning };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `Could not ${install ? "write" : "update"} ${file}: ${msg}` };
  }
}

export const installClaude = (context: TerminalHostContext): Promise<TerminalOperationResult> => changeConfigHost("claude", context, true);
export const uninstallClaude = (context: TerminalHostContext): Promise<TerminalOperationResult> => changeConfigHost("claude", context, false);
export const installAntigravity = (context: TerminalHostContext): Promise<TerminalOperationResult> => changeConfigHost("antigravity", context, true);
export const uninstallAntigravity = (context: TerminalHostContext): Promise<TerminalOperationResult> => changeConfigHost("antigravity", context, false);
export const installGrok = (context: TerminalHostContext): Promise<TerminalOperationResult> => changeConfigHost("grok", context, true);
export const uninstallGrok = (context: TerminalHostContext): Promise<TerminalOperationResult> => changeConfigHost("grok", context, false);
export const installCodex = (context: TerminalHostContext): Promise<TerminalOperationResult> => changeConfigHost("codex", context, true);
export const uninstallCodex = (context: TerminalHostContext): Promise<TerminalOperationResult> => changeConfigHost("codex", context, false);

/**
 * Setup's repair for the Windows commands earlier releases wrote: quoted, which
 * neither Antigravity nor PowerShell could run, and through PowerShell, which
 * was slow. Installed again with the same wrap state. `null` when there is
 * nothing to repair.
 */
export async function repairWindowsCommand(
  host: "claude" | "antigravity" | "grok",
  context: TerminalHostContext
): Promise<TerminalOperationResult | null> {
  if (context.platform !== "win32") return null;
  const file = await HOST_CONFIG[host].path(context);
  const before = await readOptional(file);
  const command = host === "grok" ? grokStatusLineCommand(before)
    : claudeLikeStatusLineCommand((await readJsonFile(file))?.["statusLine"]);
  if (command === null || !/"|\.ps1\b/i.test(command) || !isOpenLimiterStatuslineCommand(command)) return null;
  const result = await changeConfigHost(host, { ...context, wrap: TRAILING_WRAP.test(command) }, true);
  // The warning that Antigravity cannot run this path is said every time.
  return result.ok && !result.message.includes("\n") && await readOptional(file) === before ? null : result;
}

function shellSnippets(posixCommand: string, powerShellCommand: string): { starship: string; tmux: string; ohMyPosh: string } {
  const command = posixCommand + " statusline --host shell";
  return {
    starship: [
      "[custom.openlimiter]", "command = " + JSON.stringify(command),
      'when = "true"', 'shell = ["bash", "--noprofile", "--norc"]',
      'format = "[$output]($style) "'
    ].join("\n"),
    tmux: "set -g status-right " + JSON.stringify("#(" + command + ")") + "\nset -g status-interval 60",
    ohMyPosh: JSON.stringify({ type: "command", properties: {
      command: powerShellCommand + " statusline --host shell", shell: "powershell", cache: { duration: "60s" }
    } }, null, 2)
  };
}

type ShellKind = "bash" | "zsh" | "powershell";
class UnsupportedShellError extends Error {
  constructor(readonly shell: string) { super("Unsupported shell"); }
}

async function shellTarget(context: TerminalHostContext): Promise<{ kind: ShellKind; file: string; blocked?: boolean }> {
  const env = context.environment ?? process.env;
  let executable = env["SHELL"] || "";
  if (!executable && context.platform === "win32" && context.shellRunner) {
    // npm can sit between Node and the interactive shell. Walk ancestors until
    // the actual PowerShell or Unix shell is found, rather than trusting COMSPEC
    // (which remains cmd.exe even inside PowerShell).
    const query = "$ancestorId = " + process.ppid + "; for ($n = 0; $n -lt 12 -and $ancestorId; $n++) { " +
      "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $ancestorId); " +
      "if ($p.Name -match '^(pwsh|powershell|bash|zsh)(\\.exe)?$') { $p.ExecutablePath; break }; " +
      "$ancestorId = $p.ParentProcessId }";
    const found = await context.shellRunner(
      windowsSystemTool("WindowsPowerShell", "v1.0", "powershell.exe", env),
      ["-NoProfile", "-NonInteractive", "-Command", query],
      POWERSHELL_PROFILE_TIMEOUT_MILLISECONDS
    );
    if (found.ok) executable = found.stdout.trim();
  }
  const name = path.basename(executable).toLowerCase();
  if (name === "bash" || name === "bash.exe") {
    return { kind: "bash", file: path.join(context.homeDirectory, ".bashrc") };
  }
  if (name === "zsh") {
    return { kind: "zsh", file: path.join(env["ZDOTDIR"] || context.homeDirectory, ".zshrc") };
  }
  if (name === "pwsh" || name === "pwsh.exe" || name === "powershell" || name === "powershell.exe") {
    if (context.platform === "win32" && !path.win32.isAbsolute(executable)) {
      const program = name.endsWith(".exe") ? name : `${name}.exe`;
      executable = await windowsPathTool(program, env) ?? windowsSystemTool(
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
        env
      );
    }
    return { kind: "powershell", ...await resolvePowerShellProfile(executable, context.shellRunner) };
  }
  if (name !== "") throw new UnsupportedShellError(name);
  throw new Error("Unsupported shell");
}

function escapedRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function userFunctionExists(text: string, name: string, powershell: boolean): boolean {
  const escaped = escapedRegExp(name);
  return powershell
    ? new RegExp(`(?:^|\\r?\\n)\\s*function\\s+(?:global:)?${escaped}\\b`, "i").test(text)
    : new RegExp(`(?:^|\\r?\\n)\\s*(?:function\\s+)?${escaped}\\s*(?:\\(\\s*\\))?\\s*\\{`).test(text);
}

function uniqueShellName(text: string, base: string, powershell: boolean): string {
  for (let suffix = 0; ; suffix += 1) {
    const candidate = suffix === 0 ? base : `${base}_${suffix + 1}`;
    if (!userFunctionExists(text, candidate, powershell)) return candidate;
  }
}

/** Our separator and final newline belong to the block, including in older releases. */
const SHELL_BLOCK = /(?:\r?\n\r?\n)?^# openlimiter managed\r?\n[\s\S]*?\r?\n# end openlimiter managed(?:\r?\n|$(?![\s\S]))/mu;
class ShellBlockChangedError extends Error {}

/** Our block as it stands in the profile, "" without one. An editor may have changed its line ends, never its lines. */
async function managedShellBlock(file: string, text: string): Promise<string> {
  if (!ownedMarker(text, false)) return "";
  const lines = (part: string | undefined): string | undefined => part && SHELL_BLOCK.exec(part)?.[0].replaceAll("\r\n", "\n").trim();
  const block = SHELL_BLOCK.exec(text)?.[0];
  if (!block || lines(block) !== lines((await backup(file))?.installed)) throw new ShellBlockChangedError();
  return block;
}

/** The profile without our block. A last line that had no end before us gets one when something follows it now. */
function withoutShellBlock(text: string, block: string): string {
  if (!block) return text;
  const at = text.indexOf(block);
  const before = text.slice(0, at);
  const after = text.slice(at + block.length);
  return before + (before && after && !before.endsWith("\n") ? "\n" : "") + after;
}

function shellFailure(error: unknown, file: string | undefined): TerminalOperationResult {
  return { ok: false, message: error instanceof ShellBlockChangedError
    ? `Left ${file} unchanged, because the lines in it from "# openlimiter managed" to "# end openlimiter managed" were edited. Remove them there, then try again.`
    : "Could not write configuration." };
}

function shellSnippet(kind: ShellKind, command: string, source = ""): string {
  const begin = "# openlimiter managed";
  const end = "# end openlimiter managed";
  const hook = uniqueShellName(source, kind === "powershell" ? "__openlimiter_prompt_hook" : "__openlimiter_statusline", kind === "powershell");
  if (kind === "bash") return [
    begin,
    `if ! declare -F ${hook} >/dev/null 2>&1; then`,
    `  ${hook}() { ${command} statusline --host shell; }`,
    "fi",
    'if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then',
    `  [[ " \${PROMPT_COMMAND[*]} " == *" ${hook} "* ]] || PROMPT_COMMAND+=(${hook})`,
    `elif [[ ";\${PROMPT_COMMAND};" != *";${hook};"* ]]; then`,
    `  PROMPT_COMMAND="\${PROMPT_COMMAND:+\${PROMPT_COMMAND};}${hook}"`,
    "fi", end
  ].join("\n");
  if (kind === "zsh") return [
    begin,
    `if (( ! $+functions[${hook}] )); then`,
    `  ${hook}() { ${command} statusline --host shell; }`,
    "fi",
    // It adds a function only once, and also when no other tool has set precmd_functions yet.
    "autoload -Uz add-zsh-hook",
    `add-zsh-hook precmd ${hook}`, end
  ].join("\n");
  const originalPrompt = uniqueShellName(source, "__openlimiter_original_prompt", true);
  const guard = uniqueShellName(source, "__openlimiter_prompt_guard", true);
  return [
    begin,
    `if (-not (Test-Path Function:global:${originalPrompt})) {`,
    `  $function:global:${originalPrompt} = $function:prompt`,
    "}",
    `if (-not (Test-Path Function:global:${hook})) {`,
    `  function global:${hook} {`,
    // Windows PowerShell decodes captured output with the console code page
    // (850, 437...), which turns the UTF-8 bars into mojibake; read it as UTF-8.
    "    $encoding = [Console]::OutputEncoding",
    "    try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }",
    `    try { $bar = ${command} statusline --host shell } catch { }`,
    "    finally { try { [Console]::OutputEncoding = $encoding } catch { } }",
    "    if ($bar) { $bar | ForEach-Object { Write-Host $_ } }",
    `    & $function:global:${originalPrompt}`,
    "  }",
    "}",
    `if (-not (Test-Path Function:global:${guard})) {`,
    `  function global:${guard} { & $function:global:${hook} }`,
    "}",
    "function global:prompt {",
    `  & $function:global:${guard}`,
    "}", end
  ].join("\n");
}

async function manualShellSnippetPath(context: TerminalHostContext): Promise<string> {
  const directory = context.stateDirectory ?? path.join(context.homeDirectory, ".openlimiter");
  const file = path.join(directory, "shell-snippet.txt");
  await mkdir(directory, { recursive: true }).then(
    () => writeFileAtomically(file, "openlimiter statusline --host shell\n")
  ).catch(() => undefined);
  return file;
}

export async function installShell(context: TerminalHostContext): Promise<TerminalOperationResult> {
  let file: string | undefined;
  try {
    const target = await shellTarget(context);
    file = target.file;
    if (target.blocked) {
      await uninstallShell(context); // An earlier version may have written it there.
      return { ok: true, message: "Skipped the shell prompt. PowerShell on this computer does not run profile files. To allow yours, run Set-ExecutionPolicy -Scope CurrentUser RemoteSigned, then openlimiter terminal install shell." };
    }
    const original = await readOptional(target.file);
    const runtime = await installLauncher(context.stateDirectory ?? path.join(context.homeDirectory, ".openlimiter"));
    const options = fallbackLauncherOptions(context);
    const posixCommand = await fallbackLauncherCommand(runtime, "posix", null, options);
    const powerShellCommand = launcherCommand(runtime, "powershell");
    const command = target.kind === "powershell" ? powerShellCommand : posixCommand;
    const snippets = shellSnippets(posixCommand, powerShellCommand);
    const text = original ?? "";
    const block = await managedShellBlock(target.file, text);
    const snippet = shellSnippet(target.kind, command, withoutShellBlock(text, block));
    const replacement = "\n\n" + snippet + "\n";
    const updated = block ? text.replace(block, () => replacement) : text + replacement;
    await mkdir(path.dirname(target.file), { recursive: true });
    await writeOwned(target.file, original, updated, { patchOnly: true });
    const message = [
      "Wired shell prompt integration.", "",
      "Starship snippet (~/.config/starship.toml):", snippets.starship, "",
      "tmux snippet (~/.tmux.conf):", snippets.tmux, "",
      "Oh My Posh segment:", snippets.ohMyPosh
    ].join("\n");
    return { ok: true, message };
  } catch (error) {
    if (error instanceof UnsupportedShellError) {
      const file = await manualShellSnippetPath(context);
      return { ok: true, message: `Skipped ${error.shell} shell. See ${file} for the manual snippet.` };
    }
    return shellFailure(error, file);
  }
}

export async function uninstallShell(context: TerminalHostContext): Promise<TerminalOperationResult> {
  let file: string | undefined;
  try {
    const target = await shellTarget(context);
    file = target.file;
    const original = await readOptional(target.file);
    if (original !== null) {
      const block = await managedShellBlock(target.file, original);
      const marker = block !== "";
      const result = await restoreOwned(target.file, original, marker, withoutShellBlock(original, block));
      if (result.kind === "concurrent_change") return { ok: false, message: `The file ${result.path} changed during the operation, try again` };
      if (marker && result.kind === "not_owned") return { ok: false, message: `Could not update ${target.file}.` };
    }
    return { ok: true, message: "Uninstalled shell prompt integration." };
  } catch (error) {
    return shellFailure(error, file);
  }
}

/**
 * The command a Claude Code or Antigravity style status line field carries,
 * whichever of the two shapes it was written in.
 *
 * `null` means the field is absent, which is the only case that counts as
 * nothing being wired at all.
 */
function claudeLikeStatusLineCommand(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    const command = (value as Record<string, unknown>)["command"];
    if (typeof command === "string") return command;
  }
  return null;
}

function isOpenLimiterStatuslineCommand(command: string): boolean {
  return /(?:^|[\\/"'\s])openlimiter(?:\.cjs|\.cmd|\.exe|\.sh|\.ps1)?(?=$|[\\/"'\s])/i.test(command) &&
    /\bstatusline\s+--host\s+[A-Za-z0-9_-]+\b/i.test(command);
}

/** Our `--wrap <encoded>`, which install always appends last, after
 * `statusline --host <host>`; a folder in the launcher path can hold the same words. */
const TRAILING_WRAP = /\sstatusline\s+--host\s+[A-Za-z0-9_-]+\s+--wrap\s+([A-Za-z0-9_-]+)\s*$/i;

function unwrapOpenLimiterStatuslineCommand(command: string): string | null {
  if (!isOpenLimiterStatuslineCommand(command)) return command;
  const encoded = TRAILING_WRAP.exec(command)?.[1];
  return encoded === undefined ? null : decodeWrappedStatuslineCommand(encoded);
}

/** Wired, somebody else's, or nothing there, from the command alone. */
function classifyCommand(command: string | null): string {
  if (command === null) return STATUS_NOT_WIRED;
  return isOpenLimiterStatuslineCommand(command) ? STATUS_WIRED : STATUS_OWN_LINE_FOUND;
}

/** The command inside Grok's `[ui.status_line]` table, or nothing found. */
function grokStatusLineCommand(text: string | null): string | null {
  if (text === null) return null;
  try {
    const parsed = parseToml(text);
    const command = tomlValue(text, ["ui", "status_line", "command"]);
    return typeof command === "string" ? command
      : parsed.tables.some(t => JSON.stringify(t.keys) === '["ui","status_line"]') ? "" : null;
  } catch { return null; }
}

/**
 * Wired, somebody else's, or nothing there, for Codex's `[tui]` table.
 *
 * Codex has no free form command to inspect: the table names a fixed list of
 * built in items instead. So this reads the comment install leaves behind
 * rather than a command string, and falls back to the presence of the
 * `status_line` key itself for a table this build did not write.
 */
function classifyCodexSection(text: string | null): string {
  if (text === null) return STATUS_NOT_WIRED;
  try {
    if (tomlValue(text, ["tui", "status_line"]) === undefined) return STATUS_NOT_WIRED;
    return ownedMarker(text, false) ? STATUS_WIRED : STATUS_OWN_LINE_FOUND;
  } catch { return STATUS_NOT_WIRED; }
}

/**
 * Check wiring status for a host.
 *
 * Three states for every host that can carry somebody else's status line:
 * ours is wired, somebody else's is already there and install would save it
 * rather than overwrite it, or nothing is there at all. The shell host has no
 * wrap to offer, install only ever appends our own snippet, so it stays a
 * plain wired or not.
 */
export async function hostStatus(
  host: string,
  context: TerminalHostContext
): Promise<string> {
  const h = host.toLowerCase();
  if (h === "gemini" || h === "opencode" || h === "kimi") {
    return UNSUPPORTED_HOST_ALTERNATIVE;
  }

  if (h === "claude") {
    let settingsPath: string;
    try { settingsPath = await claudeSettingsPath(context); }
    catch { return STATUS_NOT_WIRED; }
    const settings = await readJsonFile(settingsPath);
    return classifyCommand(
      settings ? claudeLikeStatusLineCommand(settings["statusLine"]) : null
    );
  }

  if (h === "antigravity") {
    const settings = await readJsonFile(antigravitySettingsPath(context));
    return classifyCommand(
      settings ? claudeLikeStatusLineCommand(settings["statusLine"]) : null
    );
  }

  if (h === "grok") {
    const text = await readTextFile(grokConfigPath(context));
    return classifyCommand(grokStatusLineCommand(text));
  }

  if (h === "codex") {
    let configPath: string;
    try { configPath = await codexConfigPath(context); }
    catch { return STATUS_NOT_WIRED; }
    const text = await readTextFile(configPath);
    return classifyCodexSection(text);
  }

  if (h === "shell") {
    try {
      const target = await shellTarget(context);
      const text = await readOptional(target.file);
      return text !== null && await managedShellBlock(target.file, text) ? STATUS_WIRED : STATUS_NOT_WIRED;
    } catch { return STATUS_NOT_WIRED; }
  }

  return STATUS_NOT_WIRED;
}

/**
 * Dispatch installer for a host
 */
export async function installHost(
  host: string,
  context: TerminalHostContext
): Promise<TerminalOperationResult> {
  const h = host.toLowerCase();
  if (h === "claude") return await installClaude(context);
  if (h === "antigravity") return await installAntigravity(context);
  if (h === "grok") return await installGrok(context);
  if (h === "codex") return await installCodex(context);
  if (h === "shell") return await installShell(context);
  return {
    ok: false,
    message: "Unknown host. Supported hosts: " + TERMINAL_HOST_NAMES.join(", ") + "."
  };
}

/**
 * Dispatch uninstaller for a host
 */
export async function uninstallHost(
  host: string,
  context: TerminalHostContext
): Promise<TerminalOperationResult> {
  const h = host.toLowerCase();
  if (h === "claude") return await uninstallClaude(context);
  if (h === "antigravity") return await uninstallAntigravity(context);
  if (h === "grok") return await uninstallGrok(context);
  if (h === "codex") return await uninstallCodex(context);
  if (h === "shell") return await uninstallShell(context);
  return {
    ok: false,
    message: "Unknown host. Supported hosts: " + TERMINAL_HOST_NAMES.join(", ") + "."
  };
}

/**
 * Terminal status table
 */
export const TERMINAL_VISIBILITY_TEXT = {
  shown: "Shown: ",
  hidden: "Hidden: ",
  automatic: "Providers without a selection appear when a reading is available.",
  invalid: "Unknown terminal segment or provider. Choose: ",
  showing: "Showing in terminal: ",
  hiding: "Hidden in terminal: "
} as const;

export async function terminalStatusTable(
  context: TerminalHostContext
): Promise<string> {
  const displayHosts = [
    "Claude",
    "Antigravity",
    "Grok",
    "Codex",
    "Gemini",
    "OpenCode",
    "Kimi",
    "Shell"
  ];

  const rows: string[] = [];
  for (const name of displayHosts) {
    const status = await hostStatus(name, context);
    rows.push(`${name}: ${status}`);
  }
  const { statusline } = await loadTerminalConfig(context);
  // "dir" is opt-in since 2.0.2: only shown when visibility.dir === true.
  const visible = (id: string): boolean => {
    const explicit = statusline.visibility?.[id];
    if (explicit !== undefined) return explicit;
    if (id === "dir") return false;
    return (
      TERMINAL_SEGMENTS.includes(id as typeof TERMINAL_SEGMENTS[number]) ||
      statusline.show.length === 0 && statusline.showMode !== "explicit" ||
      statusline.show.includes(id) ||
      statusline.show.includes(PROVIDER_SHORT_TAGS[id.toUpperCase() as keyof typeof PROVIDER_SHORT_TAGS]) ||
      statusline.show.includes(MONEY_TAGS[id] ?? "")
    );
  };
  const ids = [...TERMINAL_SEGMENTS, ...TERMINAL_METER_SEGMENTS, ...Object.keys(PROVIDER_SHORT_TAGS).map((id) => id.toLowerCase()), ...Object.keys(MONEY_TAGS)];
  rows.push(TERMINAL_VISIBILITY_TEXT.shown + (ids.filter(visible).join(", ") || "none"));
  rows.push(TERMINAL_VISIBILITY_TEXT.hidden + (ids.filter((id) => !visible(id)).join(", ") || "none"));
  rows.push(TERMINAL_VISIBILITY_TEXT.automatic);
  return rows.join("\n");
}

/**
 * The stored configuration, or the defaults, and never a refusal.
 *
 * No configuration file yet is the ordinary state of a machine that has
 * never run `init` or `config set`, not a failure: `terminal show` and
 * `terminal hide` have to work on it the same way every other command in
 * this file reads its configuration (config.ts, `readStatuslineConfig`).
 * `detectedProviders` on the context is what the CLI dispatcher always
 * supplies from a fresh environment scan, so an empty connector list here
 * costs nothing in the one path that matters.
 */
async function loadTerminalConfig(
  context: TerminalHostContext
): Promise<OpenLimiterConfig> {
  const readRes = await readConfig(context.stateDirectory);
  if (readRes.ok) return readRes.config;
  return {
    version: 1,
    connectors: [],
    statusline: DEFAULT_STATUSLINE,
    providers: DEFAULT_PROVIDERS
  };
}

/** Segment and provider overrides preserve automatic discovery for other providers. */
async function terminalVisibility(
  ids: readonly string[],
  context: TerminalHostContext,
  enabled: boolean
): Promise<TerminalOperationResult> {
  const aliases = new Map(Object.entries(PROVIDER_SHORT_TAGS).flatMap(([provider, tag]) =>
    [[provider.toLowerCase(), provider.toLowerCase()], [tag, provider.toLowerCase()]]));
  for (const [name, tag] of Object.entries(MONEY_TAGS)) aliases.set(name, name).set(tag, name);
  const resolved = ids.map((id) => aliases.get(id.toLowerCase()) ?? id.toLowerCase());
  const known = new Set<string>([...TERMINAL_SEGMENTS, ...TERMINAL_METER_SEGMENTS, ...aliases.values()]);
  if (resolved.length === 0 || resolved.some((id) => !known.has(id))) {
    return { ok: false, message: TERMINAL_VISIBILITY_TEXT.invalid + [...known].join(", ") + "." };
  }
  try {
    await updateConfig(
      (latest) => {
        const visibility = { ...latest.statusline.visibility };
        for (const id of resolved) visibility[id] = enabled;
        return { ...latest, statusline: { ...latest.statusline, visibility } };
      },
      context.environment ?? process.env,
      context.stateDirectory
    );
    return { ok: true, message: (enabled ? TERMINAL_VISIBILITY_TEXT.showing : TERMINAL_VISIBILITY_TEXT.hiding) + [...new Set(resolved)].join(", ") + "." };
  } catch {
    return { ok: false, message: "Could not write configuration." };
  }
}

export const terminalShow = (ids: readonly string[], context: TerminalHostContext): Promise<TerminalOperationResult> =>
  terminalVisibility(ids, context, true);

export const terminalHide = (ids: readonly string[], context: TerminalHostContext): Promise<TerminalOperationResult> =>
  terminalVisibility(ids, context, false);
