import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  commandInvocation,
  quoteWindowsCommandArgument,
  runCommandWithWindowsShim,
  spawnWithWindowsCommandShim,
  trustedHelperWorkingDirectory
} from "../src/command-runner.js";

describe("Windows command shim runner", () => {
  it("quotes a spaced path and an embedded quote as one command argument", () => {
    expect(quoteWindowsCommandArgument('value with a "quote"')).toBe('"value with a ""quote"""');
    const invocation = commandInvocation(
      "C:\\Program Files\\Codex\\codex.cmd",
      ['value with a "quote"', "one & two"],
      "win32",
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" }
    );
    expect(invocation.executable).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(invocation.arguments).toEqual(["/d", "/e:on", "/v:off", "/s", "/c",
      '""C:\\Program Files\\Codex\\codex.cmd" "value with a ""quote""" "one & two""']);
    expect(invocation.windowsVerbatimArguments).toBe(true);
  });

  it("keeps direct executable invocation unchanged off Windows", () => {
    expect(commandInvocation("codex", ["--version"], "linux")).toEqual({
      executable: "codex",
      arguments: ["--version"]
    });
  });

  it("ignores an untrusted command processor override", () => {
    const invocation = commandInvocation(
      "C:\\tools\\agent.cmd",
      ["run"],
      "win32",
      { SystemRoot: "C:\\Windows", ComSpec: "C:\\fixture\\cmd.exe" }
    );
    expect(invocation.executable).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(path.win32.isAbsolute(invocation.executable)).toBe(true);
  });

  it("uses an operating system directory when a helper call omits cwd", () => {
    expect(trustedHelperWorkingDirectory("win32", {
      SystemRoot: "C:\\Windows"
    })).toBe("C:\\Windows\\System32");
    expect(trustedHelperWorkingDirectory("linux", {})).toBe("/");
    expect(trustedHelperWorkingDirectory("darwin", {})).toBe("/");
  });
});

/* The real cmd.exe and a real .cmd: what the program receives is the only proof of the quoting. */
describe.skipIf(process.platform !== "win32")("a real Windows command shim", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  async function shim(program: string): Promise<{ directory: string; file: string }> {
    const root = await mkdtemp(path.join(tmpdir(), "openlimiter shim "));
    roots.push(root);
    const directory = path.join(root, "a b & c %PATH% 100% ^d !e! (f) é 日本 'g'");
    await mkdir(directory);
    await writeFile(path.join(directory, "program.cjs"), program);
    const file = path.join(directory, "agent & co.cmd");
    await writeFile(file, `@"${process.execPath}" "%~dp0program.cjs" %*\r\n`);
    return { directory, file };
  }

  const ECHO = "process.stdout.write(JSON.stringify(process.argv.slice(2)));";
  const values = (marker: string): string[] => [
    "--version", "", " ", "two words", "a&b", "a & b", "%PATH%", "%%PATH%%", "100%", "^", "^^&", "!PATH!", "wow!",
    '"', '""', 'say "hi" & more', 'odd"quote', "back\\slash\\", 'slash\\"quote', "(x)", "a|b", "a<b>c", "a,b;c=d", "tab\there",
    "é ü 日本 🙂", `& echo owned> "${marker}"`, `" & echo owned> "${marker}" & "`, `x" | echo owned> "${marker}`
  ];

  it("receives exactly what was sent and runs nothing else", async () => {
    const { directory, file } = await shim(ECHO);
    const marker = path.join(path.dirname(directory), "owned.txt");
    const sent = values(marker);
    const result = await runCommandWithWindowsShim(file, sent, { windowsHide: true, timeout: 20_000 });
    expect(result).toMatchObject({ ok: true, stderr: "" });
    expect(JSON.parse(result.ok ? result.stdout : "null")).toEqual(sent);
    // Alone too, so one wrongly quoted value cannot be balanced by its neighbour.
    await Promise.all(sent.map(async (value) => {
      const one = await runCommandWithWindowsShim(file, [value], { windowsHide: true, timeout: 60_000 });
      expect(one.ok ? JSON.parse(one.stdout) : one).toEqual([value]);
    }));
    expect(existsSync(marker)).toBe(false);
  }, 120_000);

  it("receives exactly what was sent through the streaming spawn", async () => {
    const { directory, file } = await shim(ECHO);
    const marker = path.join(path.dirname(directory), "owned.txt");
    const sent = values(marker);
    const child = spawnWithWindowsCommandShim(file, sent, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout!.setEncoding("utf8").on("data", (text: string) => { output += text; });
    expect(await new Promise((resolve) => child.once("close", resolve))).toBe(0);
    expect(JSON.parse(output)).toEqual(sent);
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it("reports a failing shim, and stops waiting for one that never ends", async () => {
    const failing = await shim("process.exit(3);");
    expect(await runCommandWithWindowsShim(failing.file, [], { windowsHide: true, timeout: 20_000 })).toEqual({ ok: false });
    // It reads its input to the end first, so it also proves that input is closed.
    const reading = await shim("process.stdin.resume().on('end', () => console.log('read'));");
    expect(await runCommandWithWindowsShim(reading.file, [], { windowsHide: true, timeout: 20_000 }))
      .toMatchObject({ ok: true, stdout: "read\n" });
    const hanging = await shim("setTimeout(() => {}, 8_000);");
    const started = Date.now();
    expect(await runCommandWithWindowsShim(hanging.file, [], { windowsHide: true, timeout: 500 })).toEqual({ ok: false });
    expect(Date.now() - started).toBeLessThan(6_000);
  }, 60_000);
});
