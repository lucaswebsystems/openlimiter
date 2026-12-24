import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { detectAgentInstallation, type AgentId } from "@openlimiter/adapters";
import { FIXTURE_NOW } from "@openlimiter/connectors";
import { acquireRefreshLock, readAcquisitionCredential } from "@openlimiter/core";
import { runCli, type CliDependencies } from "../src/cli.js";
import { readSession, writeSession } from "../src/session.js";
import { credentialDocuments, recordedResponses } from "./fixtures/acquisition.js";

vi.mock("@openlimiter/adapters", async (original) => ({
  ...await original<typeof import("@openlimiter/adapters")>(),
  detectAgentInstallation: vi.fn()
}));
vi.mock("@openlimiter/core", async (original) => {
  const core = await original<typeof import("@openlimiter/core")>();
  return { ...core, readAcquisitionCredential: vi.fn(core.readAcquisitionCredential) };
});
vi.mock("../src/terminal-launcher.js", async (original) => ({
  ...await original<typeof import("../src/terminal-launcher.js")>(),
  installLauncher: async (directory: string) => ({ node: process.execPath, entry: path.join(directory, "openlimiter.cjs") })
}));
vi.mock("../src/terminal-fallback.js", () => ({ fallbackLauncherCommand: async () => "openlimiter" }));

let home: string;
let state: string;
const installation = { version: "0.153.3", executable: "fixture", fileSize: 1, mtimeMilliseconds: 1 };
const environment = { PATH: "", SHELL: "bash", OPENLIMITER_SUPABASE_ANON_KEY: "off" };
const service = { ...environment, OPENLIMITER_SUPABASE_ANON_KEY: "sb_publishable_test_key" };

beforeEach(async () => {
  vi.clearAllMocks();
  home = await realpath(await mkdtemp(path.join(tmpdir(), "openlimiter-setup-")));
  state = path.join(home, "state");
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

async function put(file: string, data: unknown) {
  const target = path.join(home, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, typeof data === "string" ? data : JSON.stringify(data));
}

function machine(agents: AgentId[], ...answers: string[]) {
  vi.mocked(detectAgentInstallation).mockImplementation(async agent => agents.includes(agent) ? installation : null);
  const events: string[] = [];
  const questions: string[] = [];
  const requests: string[] = [];
  const get = vi.fn(async () => null);
  const start = vi.fn(async () => { throw new Error("Unexpected Codex login"); });
  const hub = vi.fn(async () => ({ status: 503, body: "" }));
  const options = {
    homeDirectory: home, stateDirectory: state, environment, platform: "linux",
    now: () => FIXTURE_NOW, colorOutput: false,
    credentialStore: { get, set: async () => undefined },
    emit: (line: string) => { events.push(line); },
    promptChoice: async (question: string) => {
      events.push(question);
      questions.push(question);
      return answers.shift() ?? "n";
    },
    acquisitionTransport: async request => {
      requests.push(request.endpoint);
      const body = recordedResponses(FIXTURE_NOW)[request.endpoint];
      return { status: body ? 200 : 404, body: JSON.stringify(body), retryAfterSeconds: null };
    },
    codexDeviceLoginRunnerFactory: () => ({ start }),
    hubTransport: hub
  } satisfies Partial<CliDependencies>;
  return { options, events, questions, requests, get, start, hub, output: () => events.join("\n") };
}

it.each(["n", "no", "q", "s", "skip", "unknown", "closed", "failed", "missing"])(
  "never signs in or installs on %s input", async answer => {
    const m = machine(["codex", "claude"], ...Array<string>(10).fill(answer));
    const options: Partial<CliDependencies> = { ...m.options, environment: service, interactive: true };
    if (answer === "closed") options.promptChoice = async () => null;
    if (answer === "failed") options.promptChoice = () => { throw new Error("input failed"); };
    if (answer === "missing") delete options.promptChoice;
    expect(await runCli([], options)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(m.start).not.toHaveBeenCalled();
    expect(m.hub).not.toHaveBeenCalled();
    expect(await readSession(state)).toBeNull();
    for (const file of [".codex/config.toml", ".claude/settings.json", ".bashrc"]) {
      await expect(readFile(path.join(home, file))).rejects.toMatchObject({ code: "ENOENT" });
    }
  }
);

it("looks first, reports progress during acquisition and prints bars before any question", async () => {
  await put(".codex/auth.json", credentialDocuments.codex);
  const m = machine(["codex", "claude"], "n", "n");
  const during: string[] = [];
  await runCli(["setup"], { ...m.options, environment: service, acquisitionTransport: async request => {
    during.push(...m.events);
    return m.options.acquisitionTransport(request);
  } });
  expect(during[0]).toBe("Looking for your AI tools");
  expect(during.join("\n")).toContain("Claude Code");
  expect(m.questions).toHaveLength(2);
  const order = [/^Looking/, /^Read usage from Codex/, /^PROVIDER/, /^Claude Code.*next message/, /^1\. Claude Code/,
    /Enter.*recommended/, /upload.*phone.*computers.*free/i, /Sign in.*OpenLimiter/, /run openlimiter/i];
  let previous = -1;
  for (const pattern of order) {
    const index = m.events.findIndex(line => pattern.test(line));
    expect(index, pattern.source).toBeGreaterThan(previous);
    previous = index;
  }
  expect(m.events.indexOf(m.questions[0]!)).toBeGreaterThan(m.events.findIndex(line => line.startsWith("PROVIDER")));
  expect(m.output()).not.toMatch(/\bhub\b|wir(ed|e)|hosts|bounded quota|verified on install|Shown:|Enter to accept/i);
});

it("uses one probe and one credential lookup per tool even when the provider refuses", async () => {
  await put(".codex/auth.json", credentialDocuments.codex);
  const m = machine(["codex", "claude", "gemini", "antigravity", "grok", "kimi", "opencode"]);
  const refused = vi.fn(async () => ({ status: 401, body: "", retryAfterSeconds: null }));
  await runCli([], { ...m.options, acquisitionTransport: refused });
  expect(refused).toHaveBeenCalledTimes(1);
  expect(vi.mocked(detectAgentInstallation).mock.calls.map(([id]) => id).sort()).toEqual(
    ["antigravity", "claude", "codex", "gemini", "grok", "kimi", "opencode"]);
  expect(vi.mocked(readAcquisitionCredential).mock.calls.map(([id]) => id).sort()).toEqual(
    ["CLAUDE", "CODEX", "CURSOR", "GEMINI_CLI", "GROK", "KIMI"]);
  expect(m.get).toHaveBeenCalledTimes(1);
  expect(m.output()).toContain("codex login");
  expect(m.output()).not.toMatch(/PROVIDER|ACQUISITION/);
  const retry = machine(["codex"]);
  await runCli([], { ...retry.options, acquisitionTransport: refused });
  expect(refused).toHaveBeenCalledTimes(1);
  expect(retry.output()).toContain("codex login");
});

it("distinguishes a login it could not read from a signed out tool", async () => {
  const m = machine(["codex"]);
  vi.mocked(readAcquisitionCredential).mockImplementationOnce(async () => ({ ok: false, reason: "absent" }))
    .mockImplementationOnce(async () => ({ ok: false, reason: "unreadable" }));
  await runCli([], m.options);
  expect(m.output()).toContain("openlimiter doctor");
  expect(m.questions).toHaveLength(1);
  expect(m.output()).not.toContain("codex login");
});

it("does not present an old cached bar as an installed tool", async () => {
  await put(".codex/auth.json", credentialDocuments.codex);
  const first = machine(["codex"]);
  await runCli([], first.options);
  expect(first.output()).toContain("CODEX");
  await rm(path.join(home, ".codex/auth.json"));
  const m = machine([]);
  await runCli([], m.options);
  expect(m.questions).toEqual([]);
  expect(m.output()).not.toMatch(/PROVIDER|codex login/);
  expect(m.output()).toContain("No AI tools found");
});

it("gives one next step on an empty computer without asking anything", async () => {
  const m = machine([], "");
  expect((await runCli([], { ...m.options, environment: service })).exitCode).toBe(0);
  expect(m.questions).toEqual([]);
  expect(m.output()).toMatch(/No .*tools.*Claude Code.*Codex.*Gemini CLI.*Antigravity.*Grok.*Kimi.*OpenCode/);
  expect(m.output()).toMatch(/Install or sign in.*run openlimiter/);
  expect(m.output()).toContain("API balances");
  expect(m.output()).not.toMatch(/PROVIDER|bounded|terminal install|shell prompt|\d\. /i);
  expect((await readdir(state)).filter(name => name.startsWith("acquisition-"))).toEqual([]);
});

it("still explains Claude Code when a refresh already owns the lock", async () => {
  const lock = await acquireRefreshLock(state);
  if (!lock.ok) throw new Error("Expected a fresh lock");
  try {
    const m = machine(["claude"]);
    await runCli([], m.options);
    expect(m.output()).toMatch(/Claude Code.*status line.*next message/);
    expect(m.output()).not.toContain("Open Claude Code and sign in");
  } finally { await lock.release(); }
});

it("offers no new lines when the only line is a managed shell prompt", async () => {
  const first = machine(["kimi"], "1");
  await runCli([], first.options);
  const m = machine([]);
  await runCli([], m.options);
  expect(m.questions).toHaveLength(0);
  expect(m.output()).toContain("No AI tools found");
});

it("explains a Claude Code status line before offering it and installing it", async () => {
  const m = machine(["claude"], "");
  await runCli([], m.options);
  expect(m.output()).toMatch(/Claude Code.*status line.*install.*next message.*\/usage/i);
  expect(m.output()).not.toMatch(/PROVIDER|bounded|codex login|\d\. Codex/);
  expect(m.questions).toHaveLength(1);
  expect(await readFile(path.join(home, ".claude/settings.json"), "utf8")).toContain("statusline --host claude");
  await expect(readFile(path.join(home, ".bashrc"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  { answers: [""], installed: [true, true, false] },
  { answers: ["1 3"], installed: [true, false, true] },
  { answers: ["n"], installed: [false, false, false] },
  { answers: ["1 junk", "2"], installed: [false, true, false] },
  { answers: ["1 4", "anything"], installed: [false, false, false] }
])("takes only the chosen lines for $answers", async ({ answers, installed }) => {
  const m = machine(["claude", "antigravity"], ...answers);
  await runCli([], m.options);
  expect(m.questions).toHaveLength(answers.length);
  expect(m.output()).toMatch(/1\. Claude Code.*\n2\. Antigravity.*\n3\. Shell prompt.*every terminal/);
  const files = [".claude/settings.json", ".gemini/antigravity-cli/settings.json", ".bashrc"];
  expect(await Promise.all(files.map(file => readFile(path.join(home, file), "utf8")
    .then(text => text.includes("openlimiter"), () => false)))).toEqual(installed);
});

it("describes what replacing a personal line does and keeps its backup", async () => {
  await put(".claude/settings.json", { statusLine: { command: "original" } });
  await put(".codex/config.toml", '[tui]\nstatus_line = ["model"]\n');
  const m = machine(["claude", "codex"], "n", "");
  await runCli([], m.options);
  expect(m.output()).toMatch(/1\. Claude Code.*save.*replace.*openlimiter terminal uninstall claude/i);
  expect(m.output()).toMatch(/2\. Codex.*built in.*save.*replace.*openlimiter terminal uninstall codex/i);
  const file = path.join(home, ".claude/settings.json");
  expect(await readFile(file, "utf8")).not.toMatch(/--wrap|original/);
  expect(JSON.parse(await readFile(file + ".openlimiter-backup.json", "utf8")).original).toContain("original");
});

it.each([false, true])("only prints instructions without a terminal or in CI (%s)", async ci => {
  const m = machine(["codex", "gemini", "grok", "kimi", "claude"], "");
  await put(".kimi/credentials/kimi-code.json", credentialDocuments.kimi);
  await runCli([], { ...m.options, interactive: ci, environment: ci ? { ...service, CI: "true" } : service });
  expect(m.questions).toEqual([]);
  expect(m.hub).not.toHaveBeenCalled();
  expect(m.start).not.toHaveBeenCalled();
  expect(m.output()).toContain("KIMI");
  for (const command of ["codex login", "Open Gemini CLI and sign in", "grok login", "openlimiter login",
    "openlimiter terminal install claude", "openlimiter terminal install codex", "openlimiter terminal install shell"]) {
    expect(m.output()).toContain(command);
  }
  expect(m.output()).not.toContain("kimi login");
  await expect(readFile(path.join(home, ".claude/settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps the other bars when one provider fails and reports the result before the next read", async () => {
  await put(".codex/auth.json", credentialDocuments.codex);
  await put(".kimi/credentials/kimi-code.json", credentialDocuments.kimi);
  const m = machine(["codex", "kimi"]);
  let progress = "";
  await runCli([], { ...m.options, acquisitionTransport: async request => {
    if (request.endpoint === "codex_usage") throw new Error("private failure");
    progress = m.output();
    return m.options.acquisitionTransport(request);
  } });
  expect(progress).toMatch(/Codex.*could not/i);
  expect(m.output()).toContain("KIMI");
  expect(m.output()).not.toMatch(/private failure|codex login/);
  expect(m.requests).toEqual(["kimi_usage"]);
});

it("stops on Ctrl+C before acting on the interrupted answer", async () => {
  const m = machine(["claude"]);
  const controller = new AbortController();
  const ask = vi.fn(async () => { controller.abort(); return ""; });
  const result = await runCli([], { ...m.options, environment: service, interruptSignal: controller.signal, promptChoice: ask });
  expect(ask).toHaveBeenCalledTimes(1);
  expect(m.hub).not.toHaveBeenCalled();
  expect(result.stderr).toBe("");
  await expect(readFile(path.join(home, ".claude/settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("stops a Codex child on Ctrl+C even while waiting for its first line", async () => {
  const m = machine(["codex"], "");
  const controller = new AbortController();
  const stop = vi.fn();
  let interrupted = false;
  const result = await runCli([], { ...m.options, interruptSignal: controller.signal,
    codexDeviceLoginRunnerFactory: () => ({ start: async () => ({
      nextLine: async () => {
        controller.abort();
        interrupted = stop.mock.calls.length === 1;
        return null;
      },
      finished: () => false, stop
    }) })
  });
  expect(interrupted).toBe(true);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(result.stderr).toBe("");
  expect(m.questions).toHaveLength(1);
});

it("shows just the new Codex bars after login and before the install question", async () => {
  await put(".kimi/credentials/kimi-code.json", credentialDocuments.kimi);
  const m = machine(["codex", "kimi"], "yes", "n");
  let now = FIXTURE_NOW;
  await runCli([], {
    ...m.options, now: () => now,
    codexDeviceLoginRunnerFactory: () => ({ start: async directory => {
      now = "2026-01-01T00:01:00.000Z";
      await writeFile(path.join(directory, "auth.json"), JSON.stringify(credentialDocuments.codex));
      return { nextLine: async () => "ABCD1234 https://auth.openai.com/device", finished: () => true, stop: () => undefined };
    } })
  });
  expect(m.requests).toEqual(["kimi_usage", "codex_usage"]);
  expect(m.questions).toHaveLength(2);
  const tables = m.events.filter(line => line.startsWith("PROVIDER"));
  expect(tables).toHaveLength(2);
  expect(tables[0]).toContain("KIMI");
  expect(m.events.indexOf(tables[0]!)).toBeLessThan(m.events.indexOf(m.questions[0]!));
  expect(tables[1]).toContain("CODEX");
  expect(tables[1]).not.toContain("KIMI");
  expect(tables[1]).toContain("4h59m");
  expect(m.events.indexOf(tables[1]!)).toBeLessThan(m.events.indexOf(m.questions[1]!));
  const reads = vi.mocked(readAcquisitionCredential).mock.calls.map(([id]) => id);
  expect(reads.filter(id => id === "CODEX")).toHaveLength(2);
  expect(reads.filter(id => id === "KIMI")).toHaveLength(1);
  expect(m.get).toHaveBeenCalledTimes(1);
});

it("never includes the shell with Enter even when it is the only choice", async () => {
  const m = machine(["kimi"], "");
  await runCli([], m.options);
  expect(m.output()).toContain("kimi login");
  expect(m.questions).toHaveLength(1);
  expect(m.questions[0]).toContain("none");
  await expect(readFile(path.join(home, ".bashrc"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("reports a saved login before waiting for usage even if the tool is off PATH", async () => {
  await put(".kimi/credentials/kimi-code.json", credentialDocuments.kimi);
  const m = machine([]);
  let progress = "";
  await runCli([], { ...m.options, acquisitionTransport: async request => {
    progress = m.output();
    return m.options.acquisitionTransport(request);
  } });
  expect(progress).toContain("Kimi");
  expect(m.output()).toContain("KIMI");
  expect(m.output()).not.toMatch(/Could not find.*Kimi/);
});

it("has no questions when lines are already installed and the account is signed in", async () => {
  await put(".codex/auth.json", credentialDocuments.codex);
  const agents: AgentId[] = ["codex", "claude", "antigravity", "grok"];
  await put(".grok/auth.json", credentialDocuments.grok);
  const first = machine(agents, "1 2 3 4 5");
  await runCli([], first.options);
  await writeSession({
    version: 1, token: "t".repeat(32), refreshCredential: "r".repeat(32),
    expiresAt: "2026-01-01T12:00:00.000Z", refreshExpiresAt: "2026-01-31T12:00:00.000Z",
    deviceId: "test-device", accountLabel: "Test"
  }, { directory: state, platform: "linux" });
  const m = machine(agents);
  const sync = vi.fn(async () => ({ status: 200, body: '{"accepted":true,"sequence":1}' }));
  await runCli([], { ...m.options, environment: service, hubTransport: sync });
  expect(m.questions).toEqual([]);
  expect(m.output()).not.toMatch(/1\. Claude|Enter|wire/i);
  expect(m.output()).toContain("Already signed in");
  expect(m.output()).toContain("shell prompt");
  expect(m.requests).toHaveLength(0);
  expect(sync).toHaveBeenCalledTimes(1);
});
