import { execFile, spawn, type ExecFileOptions, type SpawnOptions } from "node:child_process";
import path from "node:path";
import { windowsSystemTool } from "./windows-system-tool.js";

export interface CommandInvocation {
  readonly executable: string;
  readonly arguments: readonly string[];
  /** Set for cmd.exe: its command string is already quoted, and Node must not escape it again. */
  readonly windowsVerbatimArguments?: true;
}

export type CommandRunResult =
  | { readonly ok: true; readonly stdout: string; readonly stderr: string }
  | { readonly ok: false };

/** A stable operating system directory for internal helper processes. */
export function trustedHelperWorkingDirectory(
  platform: NodeJS.Platform = process.platform,
  environment: Readonly<Record<string, string | undefined>> = process.env
): string {
  return platform === "win32"
    ? path.win32.dirname(windowsSystemTool("cmd.exe", environment))
    : "/";
}

/** Windows command shims are scripts, not native executables. */
export function isWindowsCommandShim(
  executable: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== "win32") return false;
  const extension = path.win32.extname(executable).toLowerCase();
  return extension === ".cmd" || extension === ".bat";
}

/**
 * Quote one value for the command string consumed by cmd.exe, and by the
 * program a batch file then hands it to with `%*`.
 *
 * Everything stays inside double quotes, where cmd reads `& | < > ^ ( ) !`
 * as plain text, so an embedded quote is doubled: that keeps the quoting
 * balanced for cmd and is one literal quote for the program. A percent sign is
 * the one character quotes do not protect; the empty substring `%cd:~,%`
 * after it leaves cmd no variable name to expand.
 */
export function quoteWindowsCommandArgument(value: string): string {
  if (/[\0\r\n]/u.test(value)) throw new Error("Invalid command argument");
  const escaped = value
    .replace(/(\\*)("|$)/gu, (_match, slashes: string, quote: string) => slashes + slashes + quote + quote)
    .replaceAll("%", "%%cd:~,%");
  return `"${escaped}"`;
}

/** Build the direct or cmd.exe invocation for one executable and its args. */
export function commandInvocation(
  executable: string,
  argumentsList: readonly string[],
  platform: NodeJS.Platform = process.platform,
  environment: Readonly<Record<string, string | undefined>> = process.env
): CommandInvocation {
  if (!isWindowsCommandShim(executable, platform)) {
    return { executable, arguments: [...argumentsList] };
  }
  const command = [executable, ...argumentsList]
    .map(quoteWindowsCommandArgument)
    .join(" ");
  return {
    executable: windowsSystemTool("cmd.exe", environment),
    // Extensions on for the percent rule above, delayed expansion off so `!` stays text.
    arguments: ["/d", "/e:on", "/v:off", "/s", "/c", `"${command}"`],
    windowsVerbatimArguments: true
  };
}

/** Run a command while handling Windows .cmd and .bat shims. */
export function runCommandWithWindowsShim(
  executable: string,
  argumentsList: readonly string[],
  options: ExecFileOptions = {},
  platform: NodeJS.Platform = process.platform,
  environment: Readonly<Record<string, string | undefined>> = options.env ?? process.env
): Promise<CommandRunResult> {
  const commandOptions: ExecFileOptions = {
    ...options,
    cwd: options.cwd ?? trustedHelperWorkingDirectory(platform, environment)
  };
  const invocation = commandInvocation(
    executable,
    argumentsList,
    platform,
    environment
  );
  return new Promise((resolve) => {
    try {
      const child = execFile(invocation.executable, [...invocation.arguments], {
        ...commandOptions,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments
      }, (error, stdout, stderr) => {
        resolve(error === null
          ? { ok: true, stdout: stdout.toString(), stderr: stderr.toString() }
          : { ok: false });
      });
      // The program behind a shim gets no input: an open pipe could keep it waiting.
      if (invocation.windowsVerbatimArguments) child.stdin?.destroy();
    } catch {
      resolve({ ok: false });
    }
  });
}

/** Spawn a command while handling Windows .cmd and .bat shims. */
export function spawnWithWindowsCommandShim(
  executable: string,
  argumentsList: readonly string[],
  options: SpawnOptions = {},
  platform: NodeJS.Platform = process.platform,
  environment: Readonly<Record<string, string | undefined>> = options.env ?? process.env
): ReturnType<typeof spawn> {
  const invocation = commandInvocation(
    executable,
    argumentsList,
    platform,
    environment
  );
  return spawn(invocation.executable, [...invocation.arguments], {
    ...options,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    cwd: options.cwd ?? trustedHelperWorkingDirectory(platform, environment)
  });
}
