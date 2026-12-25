import {
  spawn,
  type ChildProcessWithoutNullStreams
} from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { windowsPathTool, windowsSystemTool } from "@openlimiter/core";

/** A foreign status line may not hold Claude's prompt open indefinitely. */
export const STATUSLINE_WRAPPER_TIMEOUT_MILLISECONDS = 2_000;

/** Quota capture is best effort and never gets a longer budget than the prompt. */
export const STATUSLINE_WRAPPER_INGEST_TIMEOUT_MILLISECONDS = 1_000;

export interface StatuslineWrapperResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
}

export interface StatuslineWrapperOptions {
  host?: string;
  ingest: (payload: Buffer) => Promise<unknown>;
  print?: (bytes: Buffer) => Promise<void>;
  timeoutMilliseconds?: number;
  ingestTimeoutMilliseconds?: number;
  spawnCommand?: StatuslineWrapperSpawn;
}

export type StatuslineWrapperSpawn = (
  command: string
) => ChildProcessWithoutNullStreams;

/** Claude uses Git Bash when available. The other Windows hosts use cmd. */
export async function windowsStatuslineCommand(
  host: string, command: string, env: Readonly<Record<string, string | undefined>> = process.env
) {
  if (host !== "claude") {
    return { file: windowsSystemTool("cmd.exe", env), args: ["/d", "/s", "/c", `"${command}"`], verbatim: true };
  }
  const git = await windowsPathTool("git.exe", env);
  const candidates = [
    env["CLAUDE_CODE_GIT_BASH_PATH"],
    git && path.win32.resolve(path.win32.dirname(git), "..", "bin", "bash.exe"),
    ...[env["ProgramFiles"], env["ProgramFiles(x86)"], env["LOCALAPPDATA"] && path.win32.join(env["LOCALAPPDATA"], "Programs")]
      .map(root => root && path.win32.join(root, "Git", "bin", "bash.exe"))
  ];
  for (const file of candidates) {
    if (file && path.win32.isAbsolute(file) && await stat(file).then(info => info.isFile(), () => false)) {
      return { file, args: ["-c", command], verbatim: false };
    }
  }
  return {
    file: windowsSystemTool("WindowsPowerShell", "v1.0", "powershell.exe", env),
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
    verbatim: false
  };
}

/**
 * The settings writer uses this alphabet because every character is inert in
 * both POSIX shells and cmd.exe. The decoded text is still passed to the shell
 * as one untouched command string, so this transport does not reinterpret it.
 */
export function encodeWrappedStatuslineCommand(command: string): string {
  return Buffer.from(command, "utf8").toString("base64url");
}

/** Decode only canonical, unpadded base64url carrying valid UTF-8. */
export function decodeWrappedStatuslineCommand(encoded: string): string | null {
  if (encoded === "" || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) return null;
    const command = bytes.toString("utf8");
    if (command === "" || !Buffer.from(command, "utf8").equals(bytes)) return null;
    return command;
  } catch {
    return null;
  }
}

function quietDeadline(promise: Promise<unknown>, milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    void promise.then(finish, finish);
  });
}

function runOriginalCommand(
  command: string,
  payload: Buffer,
  timeoutMilliseconds: number,
  spawnCommand: StatuslineWrapperSpawn
): Promise<StatuslineWrapperResult> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let child: ChildProcessWithoutNullStreams;
    let timer: NodeJS.Timeout;

    const finish = (exitCode: number, timedOut: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        timedOut
      });
    };

    try {
      child = spawnCommand(command);
    } catch {
      resolve({
        exitCode: 0,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        timedOut: false
      });
      return;
    }

    child.stdout.on("data", (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.stdin.on("error", () => {
      /* An original command that closes standard input early is still allowed. */
    });
    child.on("error", () => finish(0, false));
    child.on("close", (code) => finish(code ?? 0, false));

    timer = setTimeout(() => {
      /* Stop waiting before attempting cleanup. Destroying the inherited pipes
         prevents a grandchild from keeping this wrapper alive after its shell
         has been terminated. */
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.kill();
      child.unref();
      finish(0, true);
    }, timeoutMilliseconds);

    child.stdin.end(payload);
  });
}

/**
 * Capture Claude's payload and preserve the foreign status line as the primary
 * operation. OpenLimiter ingestion runs beside it, is bounded, is silent, and
 * the host's output never waits for it.
 */
export async function runStatuslineWrapper(
  payload: Buffer,
  originalCommand: string,
  options: StatuslineWrapperOptions
): Promise<StatuslineWrapperResult> {
  const ingestion = Promise.resolve().then(() => options.ingest(payload)).catch(() => undefined);
  const windows = !options.spawnCommand && process.platform === "win32"
    ? await windowsStatuslineCommand(options.host ?? "claude", originalCommand) : null;
  const result = await runOriginalCommand(
    originalCommand,
    payload,
    options.timeoutMilliseconds ?? STATUSLINE_WRAPPER_TIMEOUT_MILLISECONDS,
    // The command comes from the person's own status line setting.
    // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true, javascript.lang.security.detect-child-process.detect-child-process
    options.spawnCommand ?? ((command) => spawn(windows?.file ?? "/bin/sh", windows?.args ?? ["-c", command], {
      windowsVerbatimArguments: windows?.verbatim ?? false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    }))
  );
  if (result.stdout.length) await options.print?.(result.stdout);
  await quietDeadline(
    ingestion,
    options.ingestTimeoutMilliseconds ??
      STATUSLINE_WRAPPER_INGEST_TIMEOUT_MILLISECONDS
  );
  return result;
}
