import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { windowsPathTool, windowsSystemTool } from "@openlimiter/core";
import { quoteHookArgument } from "@openlimiter/adapters";
import { windowsStatuslineCommand } from "./statusline-wrapper.js";
import { STDIN_BYTE_LIMIT, STDIN_TIMEOUT_MILLISECONDS } from "./ingest.js";
import { type Launcher } from "./terminal-launcher.js";

export const LAUNCHER_TIMEOUT_MILLISECONDS = 5_000;
export interface FallbackLauncherOptions {
  windowsOriginal?: Awaited<ReturnType<typeof windowsStatuslineCommand>>;
  /** Each command gets this timeout; the stored original starts after the renderer attempt ends. */
  timeoutMilliseconds?: number;
  /** Omit to detect at build time; null selects the portable polling supervisor. */
  posixTimeoutCommand?: string | null;
}
const posixQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const psQuote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

async function detectPosixTimeout(): Promise<string | null> {
  try {
    const shell = process.platform === "win32"
      ? await windowsPathTool("bash.exe")
      : "/bin/sh";
    if (shell === null) return null;
    const { stdout } = await promisify(execFile)(shell, [
      "-c", 'if [ -x /usr/bin/timeout ]; then printf /usr/bin/timeout; else command -v timeout; fi'
    ], {
      windowsHide: true,
      timeout: 5_000,
      ...(process.platform === "win32" ? { cwd: path.win32.dirname(shell) } : {})
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Native supervisors deliberately live outside the replaceable Node runtime.
 * The original belongs to this immutable launcher, never to host settings.
 * Buffer stdout until success so a failing renderer cannot leak partial bars.
 */
function posixScript(runtime: Launcher, original: string | null, timeout: number, timeoutCommand: string | null): string {
  const readSeconds = STDIN_TIMEOUT_MILLISECONDS / 1000;
  // cat writes as it reads, so what arrived before either limit is already in the file.
  const capped = `trap '' XFSZ; ulimit -f ${STDIN_BYTE_LIMIT / 512}; exec`;
  return `#!/bin/sh
exec 2>/dev/null
umask 077
work=$(/usr/bin/mktemp -d "\${TMPDIR:-/tmp}/openlimiter.XXXXXXXX") || exit 0
trap '/bin/rm -rf "$work"' EXIT
trap 'exit 0' HUP INT TERM
: > "$work/input"
# A host may keep its input open: read for a bounded time and size, then go on.
if [ ! -t 0 ]; then
${timeoutCommand === null ? `  exec 3<&0
  (${capped} /bin/cat) <&3 > "$work/input" &
  reader=$!
  (/bin/sleep ${readSeconds}; kill -9 "$reader") </dev/null >/dev/null 2>&1 &
  timer=$!
  wait "$reader"
  kill "$timer" 2>/dev/null
  exec 3<&-` : `  (${capped} ${posixQuote(timeoutCommand)} ${readSeconds} /bin/cat) > "$work/input"`}
fi
emit() {
  prefix=$(LC_ALL=C /bin/dd if="$1" bs=1 count=3 2>/dev/null)
  if [ "$prefix" = "$(printf '\\357\\273\\277')" ]; then
    /bin/dd if="$1" bs=1 skip=3 2>/dev/null
  else
    /bin/cat "$1"
  fi
}
run_number=0
run() {
  run_number=$((run_number + 1))
  run_work="$work/$run_number"
  /bin/mkdir "$run_work" || return 1
  output="$run_work/output"
${timeoutCommand === null ? `  # Supervisor: polling
  (
    "$@"
    printf '%s\\n' "$?" > "$run_work/status"
  ) < "$work/input" > "$output" 2>/dev/null &
  child=$!
  (/bin/sleep ${timeout / 1000}; [ ! -d "$run_work" ] || : > "$run_work/timeout") </dev/null >/dev/null 2>&1 &
  timer=$!
  # A complete status line is authoritative even if Git Bash reaps the job.
  while ! IFS= read -r result < "$run_work/status" && [ ! -f "$run_work/timeout" ]; do
    /bin/sleep 0.02
  done
  kill "$timer" 2>/dev/null
  if [ -f "$run_work/timeout" ]; then
    kill -9 -- "-$child" 2>/dev/null
    kill -9 "$child" 2>/dev/null
    return 1
  fi
  # Never wait here: termination can fail and must not hold the prompt open.
  [ "$result" = 0 ]` : `  # Supervisor: timeout
  ${posixQuote(timeoutCommand)} ${timeout / 1000} "$@" < "$work/input" > "$output" 2>/dev/null`}
}
if run ${posixQuote(runtime.node)} ${posixQuote(runtime.entry)} "$@"; then
  emit "$output"
${original === null ? "" : `else
  run /bin/sh -c ${posixQuote(original)}
  emit "$output"`}
fi
exit 0
`;
}

function powershellScript(runtime: Launcher, original: FallbackLauncherOptions["windowsOriginal"], timeout: number): string {
  // PS 5 requires a BOM for Unicode literals. All pipe transfers use raw streams,
  // not PowerShell's line oriented pipeline or its console encoding conversion.
  return `\uFEFF$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $inputBytes = New-Object IO.MemoryStream
  if ([Console]::IsInputRedirected) {
    # A host may keep its input open: read for a bounded time and size, then use what came.
    try {
      $stdin = [Console]::OpenStandardInput()
      $buffer = New-Object byte[] 65536
      $reading = [Diagnostics.Stopwatch]::StartNew()
      while ($inputBytes.Length -lt ${STDIN_BYTE_LIMIT}) {
        $read = $stdin.ReadAsync($buffer, 0, $buffer.Length)
        if (!$read.Wait([int][Math]::Max(0, ${STDIN_TIMEOUT_MILLISECONDS} - $reading.ElapsedMilliseconds)) -or $read.Result -eq 0) { break }
        $inputBytes.Write($buffer, 0, $read.Result)
      }
    } catch { }
  }
  function Invoke-Bar([string]$executable, [string]$arguments) {
    $p = New-Object Diagnostics.Process
    $p.StartInfo.FileName = $executable
    $p.StartInfo.Arguments = $arguments
    $p.StartInfo.UseShellExecute = $false
    $p.StartInfo.CreateNoWindow = $true
    $p.StartInfo.RedirectStandardInput = $true
    $p.StartInfo.RedirectStandardOutput = $true
    $p.StartInfo.RedirectStandardError = $true
    $outputBytes = New-Object IO.MemoryStream
    $errorBytes = New-Object IO.MemoryStream
    $outTask = $null
    $errTask = $null
    $ok = $false
    $killed = $false
    try {
      [void]$p.Start()
      $outTask = $p.StandardOutput.BaseStream.CopyToAsync($outputBytes)
      $errTask = $p.StandardError.BaseStream.CopyToAsync($errorBytes)
      $inputBytes.Position = 0
      $inTask = $inputBytes.CopyToAsync($p.StandardInput.BaseStream)
      $inputClosed = $false
      # Each command gets ${timeout} ms; the stored original starts after the renderer attempt ends.
      $clock = [Diagnostics.Stopwatch]::StartNew()
      while (!$p.HasExited -and $clock.ElapsedMilliseconds -lt ${timeout}) {
        if ($inTask.IsCompleted -and !$inputClosed) { $p.StandardInput.Close(); $inputClosed = $true }
        [void]$p.WaitForExit(10)
      }
      if (!$p.HasExited) {
        $p.Kill()
        $killed = $true
        [void]$p.WaitForExit(1000)
      } else {
        $ok = $p.ExitCode -eq 0
      }
    } catch { } finally {
      try { if (!$p.HasExited) { $p.Kill(); $killed = $true; [void]$p.WaitForExit(1000) } } catch { }
      # Drain both streams after normal exit or termination before taking the
      # snapshot. The drain gets the same bound as the command: never unbounded,
      # because a grandchild that survives Kill can hold the pipe open forever
      # and a status line that never returns is worse than an empty one, and
      # never so short that a busy machine loses output a command did print.
      try { if ($null -ne $outTask) { [void]$outTask.Wait(${timeout}) } } catch { }
      try { if ($null -ne $errTask) { [void]$errTask.Wait(${timeout}) } } catch { }
      $p.Dispose()
    }
    return @{ ok = $ok; killed = $killed; bytes = $outputBytes.ToArray() }
  }
  $fallback = $args[0] -eq 'fallback'
  if (!$fallback) {
    $result = Invoke-Bar ${psQuote(runtime.node)} (${psQuote('"' + runtime.entry + '" ')} + ($args -join ' '))
    $fallback = !$result.ok
  }
  ${!original ? "if ($fallback) { exit 0 }" : `if ($fallback) {
    $result = Invoke-Bar ${psQuote(original.file)} ${psQuote(original.args.map(arg => original.verbatim ? arg : quoteHookArgument(arg, "win32")).join(" "))}
  }`}
  $offset = 0
  if ($result.bytes.Length -ge 3 -and $result.bytes[0] -eq 0xef -and $result.bytes[1] -eq 0xbb -and $result.bytes[2] -eq 0xbf) {
    $offset = 3
  }
  [Console]::OpenStandardOutput().Write($result.bytes, $offset, $result.bytes.Length - $offset)
} catch { }
exit 0
`;
}

/** Observe the renderer's bounded read. An earlier listener would start the
 * stream before the renderer is ready. Only a failure needs a second program. */
const REPLAY = `const input = process.stdin;
const chunks = [];
let size = 0;
input.on("newListener", function watch(event) {
  if (event !== "data") return;
  input.off("newListener", watch);
  input.on("data", chunk => {
    size += chunk.length;
    if (size <= ${STDIN_BYTE_LIMIT}) chunks.push(chunk);
    else chunks.length = 0;
  });
});
const [, powershell] = process.argv.splice(1, 2);
process.once("exit", code => {
  if (!code || !chunks.length) return;
  const result = require("node:child_process").spawnSync(powershell, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", __dirname + "/openlimiter.ps1", "fallback"
  ], { input: Buffer.concat(chunks), stdio: ["pipe", "inherit", "ignore"], windowsHide: true, timeout: ${3 * LAUNCHER_TIMEOUT_MILLISECONDS} });
  if (!result.error) process.exitCode = 0;
});
require(process.argv[1]);
`;

/** Paths follow the file, so no code page touches them. */
function batchScript(directory: string, runtime: Launcher, powershell: string): string {
  const [node, entry] = [runtime.node, runtime.entry].map(file => `"%~dp0${path.relative(directory, file)}"`);
  return ["@echo off", "setlocal DisableDelayedExpansion", `${node} "%~dp0replay.cjs" ${powershell} ${entry} %* 2>nul && exit /b 0`,
    `${powershell} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0openlimiter.ps1" fallback`, "exit /b 0", ""].join("\r\n");
}

/** `cmd` is the PowerShell launcher itself; `batch` is the quick file in front of it. */
export async function fallbackLauncherCommand(
  runtime: Launcher,
  shell: "posix" | "cmd" | "batch",
  original: string | null,
  options: FallbackLauncherOptions = {}
): Promise<string> {
  const timeout = options.timeoutMilliseconds ?? LAUNCHER_TIMEOUT_MILLISECONDS;
  const timeoutCommand = shell === "posix"
    ? options.posixTimeoutCommand === undefined ? await detectPosixTimeout() : options.posixTimeoutCommand
    : null;
  const saved = shell === "posix" || original === null ? undefined
    : options.windowsOriginal ?? await windowsStatuslineCommand("cmd", original);
  const script = shell === "posix" ? posixScript(runtime, original, timeout, timeoutCommand) : powershellScript(runtime, saved, timeout);
  const id = createHash("sha256").update(script).update(shell === "posix" ? "" : REPLAY).digest("hex");
  const directory = path.join(path.dirname(path.dirname(runtime.entry)), "terminal-launchers", id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const write = async (name: string, content: string): Promise<string> => {
    const target = path.join(directory, name);
    try {
      await writeFile(target, content, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink() || await readFile(target, "utf8") !== content) throw new Error("Invalid launcher");
    }
    return target;
  };
  const file = await write(shell === "posix" ? "openlimiter.sh" : "openlimiter.ps1", script);
  if (shell === "posix") return `/bin/sh ${posixQuote(file)}`;
  const executable = windowsSystemTool("WindowsPowerShell", "v1.0", "powershell.exe");
  if (/[\s"%]/.test(executable)) throw new Error("Invalid launcher");
  const powershell = `${executable} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File`;
  if (shell === "batch") {
    await write("replay.cjs", REPLAY);
    return `"${await write("openlimiter.cmd", batchScript(directory, runtime, executable))}"`;
  }
  if (/["%\r\n]/.test(file)) throw new Error("Invalid launcher");
  // The program bare: PowerShell, which Claude Code uses without Git Bash, reads a leading quoted path as text.
  return `${powershell} "${file}"`.replaceAll("\\", "/");
}
