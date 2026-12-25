import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { detectAgentInstallation, type AgentId } from "@openlimiter/adapters";
import { FIXTURE_NOW, parseAmpPayload, parseCrushPayload } from "@openlimiter/connectors";
import { acquireRefreshLock, normalizeMeters, readAcquisitionCredential, readSnapshotCache, writeSnapshotCache } from "@openlimiter/core";
import { runCli, type CliDependencies } from "../src/cli.js";
import { readSession, writeSession } from "../src/session.js";
import { credentialDocuments, recordedResponses } from "./fixtures/acquisition.js";
import { GOLDEN_SNAPSHOTS } from "./fixtures/statusline-snapshots.js";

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

it.each([[undefined, "linux", "Run openlimiter to check again."],
  ["exec", "linux", "Run npx openlimiter@latest to check again. To use openlimiter as a command, run npm install -g openlimiter."],
  ["exec", "win32", "Run npx.cmd openlimiter@latest to check again. To use openlimiter as a command, run npm.cmd install -g openlimiter."]
] as const)("ends with a command this person has (npm_command %s on %s)", async (npm_command, platform, last) => {
  const m = machine(["claude"]);
  await runCli([], { ...m.options, platform, environment: { ...m.options.environment, npm_command } });
  expect(m.events.at(-1)).toContain(last);
});

it.each([false, true])("uses the Windows npx invocation for every instruction with an old global install %s", async global => {
  if (global) await put("bin/openlimiter.cmd", "@echo 2.1.14");
  const m = machine(["codex", "claude"]);
  await runCli(["setup"], {
    ...m.options, platform: "win32", interactive: false,
    environment: { ...service, npm_command: "exec", PATH: global ? path.join(home, "bin") : "" }
  });
  for (const step of ["terminal install claude", "terminal install codex", "terminal install shell", "login"]) {
    expect(m.output()).toContain("npx.cmd openlimiter@latest " + step);
  }
  expect(m.output()).not.toMatch(/\bopenlimiter (terminal|refresh|doctor|sync|hooks|login)\b/);
});

it.each([["hide", "7d"], ["uninstall", "claude"]])("terminal %s never reads a login", async (action, target) => {
  const m = machine([]);
  m.get.mockRejectedValue(new Error("Unexpected credential lookup"));
  expect((await runCli(["terminal", action, target], m.options)).exitCode).toBe(0);
  expect(m.get).not.toHaveBeenCalled();
  expect(readAcquisitionCredential).not.toHaveBeenCalled();
});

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
  const order = [/^Looking/, /^Codex\n  5 hour limit  ########\.\.  84%  resets in 5h$/, /^Claude Code.*next message/, /^1\. Claude Code/,
    /Enter.*recommended/, /upload.*phone.*computers.*free/i, /Sign in.*OpenLimiter/, /run openlimiter/i];
  let previous = -1;
  for (const pattern of order) {
    const index = m.events.findIndex(line => pattern.test(line));
    expect(index, pattern.source).toBeGreaterThan(previous);
    previous = index;
  }
  expect(m.events.indexOf(m.questions[0]!)).toBeGreaterThan(m.events.findIndex(line => line.startsWith("Codex\n")));
  expect(m.output()).not.toMatch(/\bhub\b|wir(ed|e)|hosts|bounded quota|verified on install|Shown:|Enter to accept|Read usage|PROVIDER|PERCENT|AMOUNT|2026-|\[connected\]|codex-/i);
  expect(m.output()).toContain("Not on this computer: Gemini CLI, Antigravity, Grok Build, Kimi, OpenCode, Cursor.");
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

it.each([
  ["unreadable", "the local login file could not be read"],
  ["invalid", "the local login file was not in a shape this build understands"]
] as const)("distinguishes an %s login from a signed out tool", async (reason, detail) => {
  const m = machine(["codex"]);
  const read = vi.mocked(readAcquisitionCredential);
  await read.withImplementation(async provider => ({ ok: false, reason: provider === "CODEX" ? reason : "absent" }), async () => {
    await runCli([], m.options);
    expect(m.output()).toContain("openlimiter doctor");
    expect(m.questions).toHaveLength(1);
    expect(m.output()).not.toContain("codex login");
    const doctor = await runCli(["doctor"], { ...m.options, emit: () => undefined });
    expect(doctor.stdout).toContain("codex yes stale NONE " + detail);
  });
});

it("does not present an old cached bar as an installed tool", async () => {
  await put(".codex/auth.json", credentialDocuments.codex);
  const first = machine(["codex"]);
  await runCli([], first.options);
  expect(first.output()).toContain("Codex\n  5 hour limit");
  await rm(path.join(home, ".codex/auth.json"));
  const m = machine([]);
  await runCli([], m.options);
  expect(m.questions).toEqual([]);
  expect(m.output()).not.toMatch(/PROVIDER|codex login|5 hour limit|Codex is waiting/);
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
  expect(m.output()).toContain("Kimi\n  Weekly limit");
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
  expect(progress).toMatch(/Codex did not answer\. Run openlimiter refresh in \d+[ms]/);
  expect(m.output()).toContain("Kimi\n  Weekly limit");
  expect(m.output()).not.toMatch(/private failure|codex login|openlimiter doctor/);
  expect(m.requests).toEqual(["kimi_usage"]);
  const doctor = await runCli(["doctor"], m.options);
  expect(doctor.stdout).toMatch(/codex yes waiting \S+ this machine could not reach the provider/);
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
      const lines = ["https://auth.openai.com/codex/device", "ABCD-1234"];
      return { nextLine: async () => lines.shift() ?? null, finished: () => true, stop: () => undefined };
    } })
  });
  expect(m.requests).toEqual(["kimi_usage", "codex_usage"]);
  expect(m.questions).toHaveLength(2);
  const blocks = m.events.filter(line => line.includes("\n  5 hour limit"));
  expect(blocks).toHaveLength(2);
  expect(blocks[0]).toMatch(/^Kimi\n/);
  expect(m.events.indexOf(blocks[0]!)).toBeLessThan(m.events.indexOf(m.questions[0]!));
  expect(blocks[1]).toMatch(/^Codex\n/);
  expect(blocks[1]).not.toContain("Kimi");
  expect(blocks[1]).toContain("resets in 4h 59m");
  expect(m.events.indexOf(blocks[1]!)).toBeLessThan(m.events.indexOf(m.questions[1]!));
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
  expect(m.output()).toContain("Kimi\n  Weekly limit");
  expect(m.output()).not.toMatch(/Not on this computer:.*Kimi/);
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

it("prints saved readings before the first request, each new block before the next request and no tool twice", async () => {
  const imported = GOLDEN_SNAPSHOTS.find(row => row.provider === "OPENCODE")!;
  const cached = GOLDEN_SNAPSHOTS.find(row => row.provider === "GEMINI_CLI")!;
  await writeSnapshotCache([imported, { ...cached, writer: "desktop" }], state);
  await put(".codex/auth.json", credentialDocuments.codex);
  await put(".kimi/credentials/kimi-code.json", credentialDocuments.kimi);
  await put(".gemini/oauth_creds.json", credentialDocuments.gemini);
  const m = machine(["opencode", "gemini", "codex", "kimi"]);
  const before: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const saved: string[] = [];
  await runCli([], { ...m.options, acquisitionTransport: async request => {
    peak = Math.max(peak, ++inFlight);
    before.push(m.output());
    const cache = await readSnapshotCache(state, undefined, [], Date.parse(FIXTURE_NOW));
    if (cache.ok) saved.push(...cache.snapshots.filter(row => row.writer === "cli").map(row => row.provider));
    const result = await m.options.acquisitionTransport(request);
    inFlight--;
    return result;
  } });
  expect(m.requests.slice().sort()).toEqual(["codex_usage", "kimi_usage"]);
  expect(peak).toBe(1);
  expect(before[0]).toContain("OpenCode\n  5 hour limit");
  expect(before[0]).toContain("Gemini CLI\n  Gemini 3");
  const first = m.requests[0] === "codex_usage" ? "Codex" : "Kimi";
  expect(saved).toEqual([first.toUpperCase()]);
  expect(before[1]).toContain(first + "\n  ");
  for (const name of ["OpenCode", "Gemini CLI", "Codex", "Kimi"]) {
    expect(m.events.filter(line => line.startsWith(name + "\n"))).toHaveLength(1);
  }
  expect(m.output()).not.toMatch(/^Found .*OpenCode|^Found .*Gemini CLI|ingest --provider|download/m);
});

it("shows Kimi before a stalled Codex version probe times out and waits for that probe to read Codex", async () => {
  await put(".kimi/credentials/kimi-code.json", credentialDocuments.kimi);
  const m = machine(["kimi"]);
  const stalled = Promise.withResolvers<void>();
  const timeout = setTimeout(stalled.resolve, 2500);
  let waiting = false;
  vi.mocked(detectAgentInstallation).mockImplementation(async id => {
    if (id === "codex") {
      waiting = true;
      await stalled.promise;
      waiting = false;
      return null;
    }
    return id === "kimi" ? installation : null;
  });
  let early = false;
  let earlyReads: string[] = [];
  try {
    await runCli([], { ...m.options, emit: line => {
      m.events.push(line);
      if (line.includes("Weekly limit") && waiting) {
        early = true;
        earlyReads = vi.mocked(readAcquisitionCredential).mock.calls.map(([id]) => id);
        stalled.resolve();
      }
    } });
  } finally {
    clearTimeout(timeout);
    stalled.resolve();
  }
  expect(early).toBe(true);
  expect(earlyReads).toContain("KIMI");
  expect(earlyReads).not.toContain("CODEX");
  expect(m.requests).toEqual(["kimi_usage"]);
  expect(m.output()).not.toMatch(/^Found .*Kimi/m);
});

it("groups tools without printed bars once and points OpenCode users to the desktop app", async () => {
  const m = machine(["claude", "codex", "opencode"]);
  await runCli([], m.options);
  expect(m.events.filter(line => line.startsWith("Found "))).toEqual(["Found Claude Code, Codex and OpenCode."]);
  expect(m.output()).toMatch(/OpenCode.*OpenLimiter desktop app.*on this computer.*openlimiter\.com\/download/);
  expect(m.output()).not.toMatch(/ingest|Pipe |Could not find|openlimiter doctor/);
});

it("starts a ready tool without waiting for a different login", async () => {
  await put(".kimi/credentials/kimi-code.json", credentialDocuments.kimi);
  const m = machine(["kimi"]);
  const read = vi.mocked(readAcquisitionCredential);
  const original = read.getMockImplementation()!;
  const held = Promise.withResolvers<void>();
  const timer = setTimeout(held.resolve, 2500);
  let finished = false;
  let early = false;
  try {
    await read.withImplementation(async (provider, options) => {
      if (provider === "GEMINI_CLI") {
        await held.promise;
        finished = true;
      }
      return original(provider, options);
    }, async () => {
      await runCli([], { ...m.options, emit: line => {
        if (line.startsWith("Kimi\n")) {
          early = !finished;
          held.resolve();
        }
      } });
    });
  } finally {
    clearTimeout(timer);
    held.resolve();
  }
  expect(early).toBe(true);
  expect(m.requests).toEqual(["kimi_usage"]);
});

it("names saved desktop readings when first run streams a tool block", async () => {
  const base = GOLDEN_SNAPSHOTS.find(row => row.provider === "CODEX")!;
  await writeSnapshotCache([{ ...base, writer: "desktop", provider: "COMMANDCODE" }], state);
  const m = machine([]);
  await runCli([], m.options);
  expect(m.events.some(line => line.startsWith("Command Code\n"))).toBe(true);
  expect(m.events.some(line => line.startsWith("OpenRouter\n"))).toBe(false);
});

it("lines up windows and shows safe account labels, stale age, unknown readings and past resets within 80 columns", async () => {
  const base = GOLDEN_SNAPSHOTS.find(row => row.provider === "CODEX")!;
  const work = { ...base, accountId: "internal-one", accountLabel: "Work" };
  const homeRow = { ...base, accountId: "internal-two", accountLabel: "internal-two" };
  await writeSnapshotCache([
    { ...work, value: 84, resetAt: "2026-01-01T05:00:00.000Z" },
    { ...work, meter: "SEVEN_DAY", value: 31, resetAt: "2026-01-05T02:00:00.000Z" },
    { ...homeRow, observedAt: "2025-12-31T22:00:00.000Z", expiresAt: "2025-12-31T22:02:00.000Z" },
    { ...homeRow, meter: "SEVEN_DAY", value: 0, observedAt: "2026-01-01T00:01:00.000Z" },
    { ...homeRow, meter: "MONTHLY_CREDIT_LIMIT", value: 0, resetAt: FIXTURE_NOW },
    { ...homeRow, meter: "CREDITS", value: 0, availability: "missing_credentials" },
    { ...homeRow, meter: "LIMIT_" + "A".repeat(26), observedAt: "2025-12-31T22:00:00.000Z", expiresAt: "2025-12-31T22:02:00.000Z" }
  ], state);
  const m = machine([]);
  await runCli([], m.options);
  const block = m.events.find(line => line.startsWith("Codex\n")) ?? "";
  expect(block).toContain("Work");
  expect(block).toContain("Account 2");
  expect(block).not.toMatch(/internal|0%|NONE|PERCENT|\[connected\]/);
  expect(block).toMatch(/5 hour limit +########\.\. +84% +resets in 5h/);
  expect(block).toMatch(/Weekly +###\.{7} +31% +resets in 4d 2h/);
  expect(block).toMatch(/51%.*stale.*2h ago/);
  expect(block).toMatch(/Weekly +unknown/);
  expect(block).toMatch(/Monthly credit limit +reset passed/);
  expect(block).toMatch(/Credits +(?:unknown|signed out|unavailable)/);
  const rows = block.split("\n");
  const bars = rows.filter(row => row.includes("#"));
  expect(bars).toHaveLength(4);
  expect(new Set(bars.map(row => row.indexOf("#"))).size).toBe(1);
  expect(new Set(bars.map(row => row.indexOf("%"))).size).toBe(1);
  expect(rows.every(row => row.length <= 80)).toBe(true);
});

it("shows the measured Amp paid tier without a reset", async () => {
  const fixture = JSON.parse(await readFile("packages/connectors/fixtures/cases/amp/paid-tier.json", "utf8"));
  await writeSnapshotCache(normalizeMeters(parseAmpPayload(fixture.body, FIXTURE_NOW)!), state);
  const m = machine([]);
  await runCli([], m.options);
  expect(m.output()).toMatch(/Paid tier +[.#]+ +7%/);
});

it("shows Amp dollars and unitless Crush credits together", async () => {
  const fixture = JSON.parse(await readFile("packages/connectors/fixtures/cases/amp/credits-only.json", "utf8"));
  await writeSnapshotCache(normalizeMeters([
    ...parseAmpPayload(fixture.body, FIXTURE_NOW)!, ...parseCrushPayload({ balance: 125 }, FIXTURE_NOW)!
  ]), state);
  const m = machine([]);
  await runCli([], m.options);
  expect(m.output()).toContain("$1234.50");
  expect(m.output()).toContain("125 credits");
});

it("shows money with its currency and distinguishes spend from remaining balances", async () => {
  const money = GOLDEN_SNAPSHOTS.filter(row => row.provider === "OPENROUTER");
  await writeSnapshotCache([...money, { ...money[0]!, meter: "MONTHLY", currency: "CNY" }], state);
  const m = machine([]);
  await runCli([], m.options);
  const block = m.events.find(line => line.startsWith("OpenRouter\n")) ?? "";
  expect(block).toMatch(/Key allowance +\$5\.00 of \$20\.00/);
  expect(block).toMatch(/Account balance +\$7\.53/);
  expect(block).toMatch(/Monthly +CNY 5\.00 of CNY 20\.00/);
  expect(block).not.toMatch(/%|#|PERCENT/);
});

it("uses status line blocks and band colours only on terminals that allow them", async () => {
  await writeSnapshotCache([{ ...GOLDEN_SNAPSHOTS[2]!, value: 1 }], state);
  const m = machine([]);
  await runCli([], { ...m.options, colorOutput: true, environment: { ...environment, TERM: "xterm-256color" } });
  expect(m.output()).toContain("\x1b[32m█░░░░░░░░░\x1b[0m");
  const plain = machine([]);
  await runCli([], { ...plain.options, colorOutput: true, environment: { ...environment, NO_COLOR: "" } });
  expect(plain.output()).toContain("#.........");
  expect(plain.output()).not.toMatch(/[\x1b█░]/);
});

it("uses the saved retry time for a busy provider without asking doctor to fix it", async () => {
  await put(".kimi/credentials/kimi-code.json", credentialDocuments.kimi);
  const m = machine(["kimi"]);
  const busy = vi.fn(async () => ({ status: 429, body: "", retryAfterSeconds: 180 }));
  await runCli([], { ...m.options, acquisitionTransport: busy });
  expect(m.output()).toContain("Kimi asked us to wait. Run openlimiter refresh in 3m.");
  expect(m.output()).not.toContain("openlimiter doctor");
  const doctor = await runCli(["doctor"], m.options);
  expect(doctor.stdout).toContain("kimi yes waiting 2026-01-01T00:03:00.000Z the provider asked for fewer requests");
  const again = machine(["kimi"]);
  await runCli([], { ...again.options, acquisitionTransport: busy });
  expect(again.output()).toContain("Kimi asked us to wait. Run openlimiter refresh in 3m.");
  expect(busy).toHaveBeenCalledTimes(1);
});

it("does not tell someone to retry before a vendor deadline", async () => {
  await put(".kimi/credentials/kimi-code.json", credentialDocuments.kimi);
  const m = machine(["kimi"]);
  const unavailable = vi.fn(async () => ({ status: 503, body: "", retryAfterSeconds: 91 }));
  await runCli([], { ...m.options, acquisitionTransport: unavailable });
  expect(m.output()).toContain("Kimi did not answer. Run openlimiter refresh in 2m.");
  expect(m.output()).not.toContain("openlimiter doctor");
  expect(unavailable).toHaveBeenCalledTimes(1);
  const doctor = await runCli(["doctor"], m.options);
  expect(doctor.stdout).toContain("kimi yes waiting 2026-01-01T00:01:31.000Z the provider could not answer this time");
});

it("waits for the new reading instead of leaving an old one on screen", async () => {
  await put(".kimi/credentials/kimi-code.json", credentialDocuments.kimi);
  await runCli([], machine(["kimi"]).options);
  const later = { now: () => "2026-01-01T03:00:00.000Z" };
  const down = machine(["kimi"]);
  await runCli([], { ...down.options, ...later, acquisitionTransport: async () => { throw new Error("down"); } });
  // With no answer the old reading is better than none, and says its age.
  expect(down.events.filter(line => line.startsWith("Kimi\n"))).toEqual([expect.stringContaining("stale, 3h ago")]);
  const m = machine(["kimi"]);
  await runCli([], { ...m.options, now: () => "2026-01-01T04:00:00.000Z" });
  expect(m.requests).toEqual(["kimi_usage"]);
  const blocks = m.events.filter(line => line.startsWith("Kimi\n"));
  expect(blocks).toHaveLength(1);
  expect(blocks[0]).not.toContain("stale");
});
