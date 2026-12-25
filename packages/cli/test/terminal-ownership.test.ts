import "./fixtures/launcher.js";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareStateDirectory, writeFileAtomically } from "@openlimiter/core";
import { installHost, repairWindowsCommand, uninstallHost, type TerminalHostContext } from "../src/terminal.js";
import { driftedOriginal } from "../src/terminal-backup.js";
import { editToml, tomlValue } from "../src/terminal-toml.js";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, chmod: vi.fn(fs.chmod) };
});
vi.mock("@openlimiter/core", async importOriginal => {
  const core = await importOriginal<typeof import("@openlimiter/core")>();
  return { ...core, writeFileAtomically: vi.fn(core.writeFileAtomically) };
});
vi.mock("../src/terminal-toml.js", async importOriginal => {
  const toml = await importOriginal<typeof import("../src/terminal-toml.js")>();
  return { ...toml, editToml: vi.fn(toml.editToml) };
});

let home: string, ctx: TerminalHostContext;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "terminal-"));
  ctx = { homeDirectory: home, environment: { SHELL: "zsh" }, platform: "win32" };
});
afterEach(async () => {
  vi.clearAllMocks();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
});

it.each([null, "export BEFORE=1\r\n\n"])("keeps every byte around the 2.1.14 zsh block, original %s", async original => {
  const file = path.join(home, ".zshrc");
  const hook = "__openlimiter_statusline";
  const installed = (original ?? "") + [
    "", "", "# openlimiter managed", `if (( ! $+functions[${hook}] )); then`,
    `  ${hook}() { /bin/sh '/old/openlimiter.sh' statusline --host shell; }`, "fi", "autoload -Uz add-zsh-hook",
    `if (( \${precmd_functions[(I)${hook}]} == 0 )); then add-zsh-hook precmd ${hook}; fi`,
    "# end openlimiter managed", ""
  ].join("\n");
  const extra = "export KEEP_ME=yes\r\n\n# last";
  await writeFile(file, installed + extra);
  await writeFile(file + ".openlimiter-backup.json", JSON.stringify({ version: 1, original, installed }));
  expect((await installHost("shell", ctx)).ok).toBe(true);
  expect(await readFile(file, "utf8")).not.toContain("precmd_functions");
  expect((await uninstallHost("shell", ctx)).ok).toBe(true);
  expect(await readFile(file, "utf8")).toBe((original ?? "") + extra);
});

it("keeps later profile edits and removes only an otherwise absent profile", async () => {
  const file = path.join(home, ".zshrc");
  for (const extra of ["", "\n"]) {
    expect((await installHost("shell", ctx)).ok).toBe(true);
    await writeFile(file, extra, { flag: "a" });
    expect((await uninstallHost("shell", ctx)).ok).toBe(true);
    if (extra) expect(await readFile(file, "utf8")).toBe(extra);
    else await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  }
});

it("prevents a 2.1.14 reinstall from authorizing a stale profile restore", async () => {
  const file = path.join(home, ".zshrc");
  expect((await installHost("shell", ctx)).ok).toBe(true);
  const saved = JSON.parse(await readFile(file + ".openlimiter-backup.json", "utf8"));
  // Both older installers replace installed and keep the other fields.
  const edited = saved.installed + "export KEEP_ME=yes\n";
  await writeFile(file, edited);
  await writeFile(file + ".openlimiter-backup.json", JSON.stringify({ ...saved, installed: edited }));
  expect(await driftedOriginal(file, edited)).toBeNull();
  expect((await uninstallHost("shell", ctx)).ok).toBe(true);
  expect(await readFile(file, "utf8")).toBe("export KEEP_ME=yes\n");
});

it("restores the Claude command with the current options after reinstall", async () => {
  const file = path.join(home, ".claude", "settings.json");
  await mkdir(path.dirname(file));
  const line = { type: "command", command: "echo mine", padding: 3, removed: true };
  await writeFile(file, JSON.stringify({ statusLine: line }));
  expect((await installHost("claude", ctx)).ok).toBe(true);
  const data = JSON.parse(await readFile(file, "utf8"));
  const edits = { padding: 8, custom: { colors: ["blue"] } };
  delete data.statusLine.removed;
  Object.assign(data.statusLine, edits);
  await writeFile(file, JSON.stringify(data));
  expect((await installHost("claude", ctx)).ok).toBe(true);
  expect((await uninstallHost("claude", ctx)).ok).toBe(true);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ statusLine: { type: "command", command: "echo mine", ...edits } });
});

it("leaves no status line without a command where there was none before", async () => {
  const file = path.join(home, ".claude", "settings.json");
  await mkdir(path.dirname(file));
  await writeFile(file, JSON.stringify({ model: "opus" }));
  expect((await installHost("claude", ctx)).ok).toBe(true);
  const data = JSON.parse(await readFile(file, "utf8"));
  data.statusLine.padding = 2;
  data.language = "english";
  delete data.statusLine.type;
  await writeFile(file, JSON.stringify(data));
  expect((await installHost("claude", ctx)).ok).toBe(true);
  expect(JSON.parse(await readFile(file, "utf8")).statusLine).toMatchObject({ type: "command", padding: 2 });
  expect((await uninstallHost("claude", ctx)).ok).toBe(true);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ model: "opus", language: "english" });
});

it("keeps a last line apart from what was added after our block", async () => {
  const file = path.join(home, ".zshrc");
  await writeFile(file, "alias a=1");
  expect((await installHost("shell", ctx)).ok).toBe(true);
  await writeFile(file, "alias b=2\n", { flag: "a" });
  expect((await uninstallHost("shell", ctx)).ok).toBe(true);
  expect(await readFile(file, "utf8")).toBe("alias a=1\nalias b=2\n");
});

it("removes the block from a profile an editor saved with Windows line ends", async () => {
  const file = path.join(home, ".zshrc");
  await writeFile(file, "alias a=1\n");
  expect((await installHost("shell", ctx)).ok).toBe(true);
  await writeFile(file, (await readFile(file, "utf8")).replaceAll("\n", "\r\n") + "alias b=2\r\n");
  expect((await installHost("shell", ctx)).ok).toBe(true);
  expect((await uninstallHost("shell", ctx)).ok).toBe(true);
  expect(await readFile(file, "utf8")).toBe("alias a=1\r\nalias b=2\r\n");
});

it("leaves a profile alone when our lines in it were edited, and says where", async () => {
  const file = path.join(home, ".zshrc");
  expect((await installHost("shell", ctx)).ok).toBe(true);
  const edited = (await readFile(file, "utf8")).replace("# end openlimiter managed", "export MINE=1\n# end openlimiter managed");
  await writeFile(file, edited);
  for (const change of [installHost, uninstallHost]) {
    expect(await change("shell", ctx)).toMatchObject({ ok: false, message: expect.stringContaining(file) });
    expect(await readFile(file, "utf8")).toBe(edited);
  }
});

it("does not reencode a profile with bytes outside UTF8", async () => {
  const file = path.join(home, ".zshrc");
  const original = Buffer.from([35, 32, 0xe9, 10]);
  await writeFile(file, original);
  const install = await installHost("shell", ctx);
  if (install.ok) expect((await uninstallHost("shell", ctx)).ok).toBe(true);
  expect(await readFile(file)).toEqual(original);
});

it("keeps a shared profile directory at 0750 and state at 0700", async () => {
  const state = path.join(home, "state");
  await chmod(home, 0o750);
  vi.mocked(chmod).mockClear();
  const platform = process.platform;
  try {
    // Exercise the Unix chmod branch on Windows too.
    Object.defineProperty(process, "platform", { value: "linux" });
    await prepareStateDirectory(state);
    expect((await installHost("codex", { ...ctx, environment: { CODEX_HOME: home } })).ok).toBe(true);
    expect((await uninstallHost("codex", { ...ctx, environment: { CODEX_HOME: home } })).ok).toBe(true);
    expect(chmod).toHaveBeenCalledWith(state, 0o700);
    expect(chmod).not.toHaveBeenCalledWith(home, expect.anything());
    if (platform !== "win32") expect((await stat(home)).mode & 0o777).toBe(0o750);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
});

it("retries after ENOSPC between backup and settings writes", async () => {
  const file = path.join(home, ".codex", "config.toml");
  await mkdir(path.dirname(file));
  const original = "notify = []\n";
  await writeFile(file, original);
  vi.mocked(writeFileAtomically).mockRejectedValueOnce(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
  expect((await installHost("codex", ctx)).message).toContain("ENOSPC");
  expect(await readFile(file, "utf8")).toBe(original);
  expect(await installHost("codex", ctx)).toMatchObject({ ok: true });
  expect((await uninstallHost("codex", ctx)).ok).toBe(true);
  expect(await readFile(file, "utf8")).toBe(original);
});

it("a full disk during an upgrade leaves the backup true to the file", async () => {
  const file = path.join(home, ".claude", "settings.json");
  await mkdir(path.dirname(file));
  const original = "{}\n";
  await writeFile(file, original);
  expect((await installHost("claude", ctx)).ok).toBe(true);
  const before = await readFile(file, "utf8");
  const saved = await readFile(file + ".openlimiter-backup.json", "utf8");
  const real = vi.mocked(writeFileAtomically).getMockImplementation()!;
  vi.mocked(writeFileAtomically).mockImplementation(async (...args) => {
    if (args[0] === file) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    await real(...args);
  });
  const moved = { ...ctx, stateDirectory: path.join(home, "moved") };
  try {
    expect((await installHost("claude", moved)).message).toContain("ENOSPC");
  } finally {
    vi.mocked(writeFileAtomically).mockImplementation(real);
  }
  expect(await readFile(file, "utf8")).toBe(before);
  expect(await readFile(file + ".openlimiter-backup.json", "utf8")).toBe(saved);
  expect((await installHost("claude", moved)).ok).toBe(true);
  expect((await uninstallHost("claude", moved)).ok).toBe(true);
  expect(await readFile(file, "utf8")).toBe(original);
});

it.each([null, "C:\\SHORT~1"])("asks for a short name before touching a percent path, answer %s", async short => {
  const root = path.join(home, "100%");
  await mkdir(root);
  const windowsShortPath = vi.fn(async () => short);
  const result = await installHost("claude", { ...ctx, homeDirectory: root, windowsShortPath });
  expect(windowsShortPath).toHaveBeenCalledWith(root);
  if (short === null) {
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/percent sign/) });
    expect(await readdir(root)).toEqual([]);
  } else {
    expect(result.ok).toBe(true);
    expect(JSON.parse(await readFile(path.join(root, ".claude", "settings.json"), "utf8")).statusLine.command).toContain("C:/SHORT~1/");
  }
});

it.runIf(process.platform === "win32").each([false, true])("installs Claude fallback in the same shell with Git Bash %s", async bash => {
  const file = path.join(home, ".claude", "settings.json");
  const shell = path.join(home, "custom", "bash.exe");
  await mkdir(path.dirname(file));
  if (bash) {
    await mkdir(path.dirname(shell));
    await writeFile(shell, "fixture");
  }
  const command = bash ? "[[ -n $BASH_VERSION ]] && cat" : "Write-Output hello";
  await writeFile(file, JSON.stringify({ statusLine: { type: "command", command } }));
  const environment = { ProgramFiles: home, CLAUDE_CODE_GIT_BASH_PATH: shell };
  expect((await installHost("claude", { ...ctx, environment, wrap: true })).ok).toBe(true);
  const saved = JSON.parse(await readFile(file, "utf8")).statusLine.command;
  const script = await readFile(saved.split(" statusline ")[0].replace(/\.cmd$/, ".ps1"), "utf8");
  expect(script).toContain(bash ? shell : "powershell.exe");
  expect(script).toContain(bash ? '-c "[[ -n $BASH_VERSION ]] && cat"' :
    "-NoProfile -NonInteractive -EncodedCommand " + Buffer.from(command, "utf16le").toString("base64"));
});

it("renews the earlier bare Windows batch command and keeps wrapping", async () => {
  const file = path.join(home, ".claude", "settings.json");
  await mkdir(path.dirname(file));
  const original = JSON.stringify({ statusLine: "Write-Output hello" });
  const wrap = Buffer.from("Write-Output hello").toString("base64url");
  const command = `C:/old/openlimiter.cmd statusline --host claude --wrap ${wrap}`;
  const installed = JSON.stringify({ "openlimiter managed": true, statusLine: { type: "command", command } });
  await writeFile(file, installed);
  await writeFile(file + ".openlimiter-backup.json", JSON.stringify({ version: 1, original, installed }));
  expect(await repairWindowsCommand("claude", ctx)).toMatchObject({ ok: true });
  const updated = JSON.parse(await readFile(file, "utf8")).statusLine.command;
  expect(updated).not.toBe(command);
  expect(updated).toContain(`openlimiter.cmd statusline --host claude --wrap ${wrap}`);
  expect(await repairWindowsCommand("claude", ctx)).toBeNull();
});

it("installs dotted Codex settings at the root before features", async () => {
  const file = path.join(home, ".codex", "config.toml");
  await mkdir(path.dirname(file));
  const original = "tui.notifications = true\n[features]\nshell_tool = true\n";
  await writeFile(file, original);
  expect((await installHost("codex", ctx)).ok).toBe(true);
  const installed = await readFile(file, "utf8");
  expect(tomlValue(installed, ["tui", "status_line"])).toContain("weekly-limit");
  expect(tomlValue(installed, ["features", "tui", "status_line"])).toBeUndefined();
  expect((await uninstallHost("codex", ctx)).ok).toBe(true);
  expect(await readFile(file, "utf8")).toBe(original);
});

it("rolls back the written Codex file when its status line is misplaced", async () => {
  const file = path.join(home, ".codex", "config.toml");
  await mkdir(path.dirname(file));
  const original = "[features]\nshell_tool = true\n";
  await writeFile(file, original);
  vi.mocked(editToml).mockReturnValueOnce(original + "# openlimiter managed\ntui.status_line = []\n");
  expect((await installHost("codex", ctx)).ok).toBe(false);
  expect(await readFile(file, "utf8")).toBe(original);
  expect((await installHost("codex", ctx)).ok).toBe(true);
});
