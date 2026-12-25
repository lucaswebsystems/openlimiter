import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireRefreshLock, AUTHORITATIVE_CACHE_FILE_NAME, buildAdvice, CACHE_FILE_NAME, createFetchTransport, kimiUsageRequest,
  normalizeMeters, readAcquisitionCredential,
  readSnapshotCache, registerManagedCodexAccount, shouldStartRefresh,
  writeSnapshotCache, type Snapshot
} from "@openlimiter/core";
import { antigravityFixture, claudeFixture, parseOpenrouterPayload } from "@openlimiter/connectors";
import { runCli, runtimeDependencies, type CliDependencies } from "../src/cli.js";
import { DEFAULT_STATUSLINE, readStatuslineConfig } from "../src/config.js";
import { parseAntigravityStatuslinePayload, readStandardInputBuffer, readStandardInputText, STDIN_BYTE_LIMIT } from "../src/ingest.js";
import { readSession, writeSession, StorageDiagnosticError, SESSION_FILE_NAME, SESSION_LOCK_NAME, SESSION_LOCK_WAIT_MILLISECONDS, type HubSession } from "../src/session.js";
import { DELIVERY_UNCONFIRMED_SENTENCE, runDeviceLogin, CODE_CONSUMED_SENTENCE } from "../src/hub-auth.js";
import { cliLoginStartRequest, createFetchHubTransport } from "../src/hub.js";
import { apiSpendSamplesFromSnapshots, SYNC_CURSOR_FILE_NAME } from "../src/hub-sync.js";
import { barStyleCells, renderStatuslineLayout, STATUSLINE_HOSTS } from "../src/statusline.js";
import { credentialDocuments, recordedResponses } from "./fixtures/acquisition.js";

vi.mock("../src/terminal-launcher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/terminal-launcher.js")>();
  return { ...actual, installLauncher: async (directory: string) => ({ node: process.execPath, entry: path.join(directory, "test-launcher.cjs") }) };
});

const NOW = "2026-09-07T12:00:00.000Z";
const ENV = { PATH: "", Path: "", OPENLIMITER_SUPABASE_ANON_KEY: "sb_publishable_test_key" };
const roots: string[] = [];
async function scratch(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "openlimiter-p1-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
function row(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    provider: "CODEX", meter: "FIVE_HOUR", value: 25, unit: "PERCENT",
    window: { kind: "rolling", durationSeconds: 18000 }, resetAt: null,
    source: "internal_payload", precision: "estimated", observedAt: NOW,
    expiresAt: "2026-09-07T12:05:00.000Z",
    labels: { credentialOrigin: "official-local-tool", dataInterfaceStatus: "internal-endpoint", automationRisk: "high", verification: "UNVERIFIED" },
    ...overrides
  };
}
function session(): HubSession {
  return { version: 1, token: "t".repeat(32), refreshCredential: "r".repeat(32),
    expiresAt: NOW, refreshExpiresAt: "2026-10-07T12:00:00.000Z", deviceId: "test-device", accountLabel: "Test" };
}
async function deps(): Promise<CliDependencies> {
  const root = await scratch();
  return {
    stateDirectory: path.join(root, "state"), homeDirectory: path.join(root, "home"),
    platform: "linux", environment: ENV, now: () => NOW,
    promptChoice: async () => "s", promptForSecret: async () => "", payloads: {},
    colorOutput: false, readStandardInput: async () => null,
    nodeExecutable: process.execPath, openLimiterScript: "test-cli.js",
    spawnDetached: () => undefined, emit: () => undefined, sleep: async () => undefined,
    openBrowser: () => undefined,
    detectedAgentInstallations: {
      codex: {
        version: "0.153.3",
        executable: "synthetic-codex",
        fileSize: 1,
        mtimeMilliseconds: 1
      }
    },
    credentialStore: { get: async () => null, set: async () => undefined },
    acquisitionTransport: async (request) => {
      const body = recordedResponses(NOW)[request.endpoint];
      return { status: body === undefined ? 404 : 200, body: JSON.stringify(body ?? {}), retryAfterSeconds: null };
    },
    hubTransport: async () => ({ status: 503, body: "" }),
    codexDeviceLoginRunnerFactory: () => ({ start: async () => { throw new Error("Unexpected login"); } })
  };
}

describe("P1 audit regressions", () => {
  it("01 creates fresh state before session writes and refresh locks and distinguishes an unavailable lock", async () => {
    const root = await scratch();
    const state = path.join(root, "nested", "state");
    await writeSession(session(), { directory: state, platform: "linux" });
    expect(await readSession(state)).not.toBeNull();
    const lock = await acquireRefreshLock(path.join(root, "fresh"));
    expect(lock.ok).toBe(true);
    if (lock.ok) await lock.release();
    const blocked = path.join(root, "file");
    await writeFile(blocked, "x");
    expect(await acquireRefreshLock(blocked)).toEqual({ ok: false, reason: "unavailable" });
    const result = await runCli(["refresh"], { ...await deps(), stateDirectory: blocked });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.includes("already running")).toBe(false);
  });

  it("04 validates, registers and rescans a managed Codex login before success and collects quota", async () => {
    const d = await deps();
    let managed = "";
    const emitted: string[] = [];
    const result = await runCli(["setup"], {
      ...d, emit: (line) => emitted.push(line),
      detectedAgentInstallations: { codex: { version: "0.153.3", executable: "synthetic-codex", fileSize: 1, mtimeMilliseconds: 1 } },
      promptChoice: async (question) => question.includes("Codex") ? "" : "n",
      codexDeviceLoginRunnerFactory: () => ({ start: async (home) => {
        managed = home;
        await writeFile(path.join(home, "auth.json"), JSON.stringify(credentialDocuments.codex));
        const lines = ["https://auth.openai.com/codex/device", "ABCD-1234"];
        return { nextLine: async () => lines.shift() ?? null, finished: () => true, stop: () => undefined };
      } })
    });
    expect(emitted).toContain("Codex: signed in.");
    expect(managed).not.toBe("");
    const found = await readAcquisitionCredential("CODEX", { stateDirectory: d.stateDirectory!, homeDirectory: d.homeDirectory, environment: {}, platform: "linux", now: NOW });
    expect(found.ok).toBe(true);
    const cache = await readSnapshotCache(d.stateDirectory, undefined, [], Date.parse(NOW));
    expect(cache.ok && cache.snapshots.some((snapshot) => snapshot.provider === "CODEX")).toBe(true);
    const invalid = path.join(d.stateDirectory!, "accounts", "codex", "invalid");
    await mkdir(invalid, { recursive: true });
    await writeFile(path.join(invalid, "auth.json"), "{}");
    expect(await registerManagedCodexAccount(d.stateDirectory!, "invalid", NOW)).toBe(false);
    await writeFile(path.join(invalid, "auth.json"), JSON.stringify({ tokens: { access_token: "synthetic-access-token-0000" } }));
    expect(await registerManagedCodexAccount(d.stateDirectory!, "invalid", NOW)).toBe(false);
  });

  it("07 fresh Claude ingestion cannot suppress stale Codex acquisition or independently due sync", async () => {
    const snapshots = [row({ provider: "CLAUDE" }), row({ observedAt: "2026-09-07T11:00:00.000Z" })];
    expect(shouldStartRefresh(snapshots, NOW)).toEqual({ refresh: true });
    const d = await deps();
    await writeSession(session(), { directory: d.stateDirectory!, platform: "linux" });
    const calls: string[][] = [];
    await runCli(["statusline"], { ...d,
      spawnDetached: (_exe, args) => calls.push([...args]),
      readStandardInput: async () => JSON.stringify(claudeFixture(NOW))
    });
    const cache = await readSnapshotCache(d.stateDirectory, undefined, [], Date.parse(NOW));
    expect(cache.ok && cache.snapshots.some((snapshot) => snapshot.provider === "CLAUDE" && snapshot.observedAt === NOW)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("08 renders each setup section once and acquires before host prompts", async () => {
    const d = await deps();
    await mkdir(path.join(d.homeDirectory, ".codex"), { recursive: true });
    await writeFile(path.join(d.homeDirectory, ".codex", "auth.json"), JSON.stringify(credentialDocuments.codex));
    const emitted: string[] = [];
    const timeline: string[] = [];
    d.acquisitionTransport = async (request) => {
      timeline.push("acquire:" + request.endpoint);
      const body = recordedResponses(NOW)[request.endpoint];
      return { status: body === undefined ? 404 : 200, body: JSON.stringify(body ?? {}), retryAfterSeconds: null };
    };
    const result = await runCli(["setup"], { ...d,
      detectedAgentInstallations: { ...d.detectedAgentInstallations,
        claude: { version: "2.1.257", executable: "fixture", fileSize: 1, mtimeMilliseconds: 1 } },
      emit: (line) => { emitted.push(line); timeline.push(line); },
      promptChoice: async (question) => {
        timeline.push("prompt:" + question);
        return question.includes("recommended") ? "1" : "n";
      }
    });
    expect(await readFile(path.join(d.homeDirectory, ".claude", "settings.json"), "utf8")).toContain("openlimiter");
    const output = [...emitted, result.stdout].filter(Boolean).join("\n");
    expect(output.match(/^Looking for your AI tools$/gm)?.length).toBe(1);
    expect(output.match(/^1\. Claude Code/gm)?.length).toBe(1);
    expect(output.match(/on your phone/gm)?.length).toBe(1);
    expect(output.match(/^Codex$/gm)?.length).toBe(1);
    const acquired = timeline.indexOf("acquire:codex_usage");
    const block = timeline.findIndex(entry => entry.startsWith("Codex\n"));
    expect(acquired).toBeGreaterThan(0);
    expect(block).toBeGreaterThan(acquired);
    expect(timeline.findIndex(entry => entry.startsWith("prompt:"))).toBeGreaterThan(block);
    const cache = await readSnapshotCache(d.stateDirectory, undefined, [], Date.parse(NOW));
    expect(cache.ok && cache.snapshots.length > 0).toBe(true);
  }, 20_000);

  it("09 selects a provider from the same credential inventory as refresh without payload markers", async () => {
    const d = await deps();
    await mkdir(path.join(d.homeDirectory, ".codex"), { recursive: true });
    await writeFile(path.join(d.homeDirectory, ".codex", "auth.json"), JSON.stringify(credentialDocuments.codex));
    const result = await runCli(["terminal", "show", "codex"], d);
    expect(result.exitCode).toBe(0);
    expect((await readStatuslineConfig(d.stateDirectory)).visibility).toEqual({ codex: true });
  });

  it("13 shows actual OpenRouter remaining credits and freshness on every host", () => {
    const snapshots = normalizeMeters(parseOpenrouterPayload({ data: { total_credits: 20, total_usage: 6.4 } }, NOW) ?? []);
    for (const host of STATUSLINE_HOSTS) {
      const render = (now: string) => barStyleCells(snapshots, now, ["OPENROUTER"], host, [], "all", false).map((cell) => cell.plain).join(" ");
      expect(render(NOW)).toBe("or bal $13.60");
      // Hotfix 2.1.5: past its expiry a balance is grey with
      // colour and keeps the 2.1.4 tilde without (fix 6).
      expect(render("2026-09-07T12:03:01.000Z")).toBe("or bal ~$13.60");
      expect(render("2026-09-07T12:16:00.000Z")).toBe("or bal ~$13.60");
      expect(barStyleCells(snapshots, "2026-09-07T12:16:00.000Z", ["OPENROUTER"], host, [], "all", true).map((cell) => cell.painted).join(" "))
        .toBe("or bal \x1b[90m$13.60\x1b[0m");
    }
  });

  it("14 preserves the documented synthetic status line bucket identities", async () => {
    const ingest = parseAntigravityStatuslinePayload(antigravityFixture(NOW), NOW);
    const identities = ["FIVE_HOUR", "SEVEN_DAY"];
    expect(ingest?.map((meter) => meter.meter).sort()).toEqual(identities);
    expect(normalizeMeters(ingest ?? [])).toHaveLength(2);
  });

  it("21 establishes an OpenRouter lifetime baseline before monthly spend appears", async () => {
    const snapshots = normalizeMeters(parseOpenrouterPayload({ data: { total_credits: 20, total_usage: 6.4 } }, NOW) ?? []);
    expect(snapshots[0]?.usedAmount).toBe(6.4);
    expect(snapshots[0]?.window.kind).toBe("lifetime");
    expect(await apiSpendSamplesFromSnapshots(snapshots, NOW, (await deps()).stateDirectory)).toEqual([]);
  });

  it.each([403, 404, 409, 410])("22 stops on terminal poll status %i after one poll", async (status) => {
    let calls = 0;
    const result = await runDeviceLogin({ environment: ENV, sleep: async () => undefined, emit: () => undefined, open: false,
      transport: async () => ++calls === 1 ? { status: 200, body: JSON.stringify({ user_code: "ABCD1234", device_code: "device-code-0001", verification_url: "https://openlimiter.com/device", interval: 1, expires_in: 30 }) } : { status, body: status === 403 ? JSON.stringify({ message: "the server rejected this proof" }) : "{}" }
    });
    expect(calls).toBe(2);
    expect(result.kind).toBe(status === 403 ? "denied" : "expired");
    if (status === 409) expect(result).toEqual({ kind: "expired", message: CODE_CONSUMED_SENTENCE });
    if (status === 403) expect(result).toEqual({ kind: "denied", message: "the server rejected this proof" });
  });

  it("writes the session before the single successful acknowledgement", async () => {
    const d = await deps();
    const actions: string[] = [];
    d.hubTransport = async (request) => {
      const body = JSON.parse(request.body) as Record<string, string>;
      actions.push(body["action"] ?? "");
      if (body["action"] === "start") {
        return { status: 200, body: JSON.stringify({ user_code: "ABCD1234", device_code: "device-code-0001", verification_url: "https://openlimiter.com/device", interval: 1, expires_in: 30 }) };
      }
      if (body["action"] === "poll") {
        return { status: 200, body: JSON.stringify({ status: "approved", token: "n".repeat(32), expires_at: "2026-09-07T20:00:00.000Z", refresh_credential: "z".repeat(32), refresh_expires_at: "2026-10-07T12:00:00.000Z", device_id: "test-device" }) };
      }
      expect(await readSession(d.stateDirectory)).not.toBeNull();
      expect(body["device_code"]).toBe("device-code-0001");
      expect(body["token"]).toBe("n".repeat(32));
      expect(body["client_proof"]).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      return { status: 200, body: JSON.stringify({ status: "consumed" }) };
    };
    const result = await runCli(["login"], d);
    expect(result.exitCode).toBe(0);
    expect(actions).toEqual(["start", "poll", "ack"]);
  });

  it.each([[true, false], [false, false], [true, true]])("restores the prior login after a refused receipt, previous login %s, late response %s", async (existing, late) => {
    const d = await deps();
    if (existing) await writeSession(session(), { directory: d.stateDirectory!, platform: "linux" });
    const clock = vi.spyOn(Date, "now");
    d.hubTransport = async (request) => {
      const action = (JSON.parse(request.body) as { action: string }).action;
      if (action === "start") return { status: 200, body: JSON.stringify({ user_code: "ABCD1234", device_code: "device-code-0001", verification_url: "https://openlimiter.com/device", interval: 1, expires_in: 30 }) };
      if (action === "poll") return { status: 200, body: JSON.stringify({ status: "approved", token: "n".repeat(32), expires_at: "2026-09-07T20:00:00.000Z", refresh_credential: "z".repeat(32), refresh_expires_at: "2026-10-07T12:00:00.000Z", device_id: "test-device" }) };
      if (late) clock.mockReturnValue(Date.now() + 31_000);
      return { status: 410, body: "" };
    };
    const result = await runCli(["login"], d).finally(() => clock.mockRestore());
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(DELIVERY_UNCONFIRMED_SENTENCE);
    expect(result.stderr).not.toContain("usable");
    expect(await readSession(d.stateDirectory)).toEqual(existing ? session() : null);
  });

  it.each([[401, true], [401, false], [200, true], [200, false]] as const)(
    "does not settle a successor's session or cursor after a late %i, lock replaced %s", async (status, lostLock) => {
    const d = await deps();
    const directory = d.stateDirectory!;
    const replacement = { ...session(), token: "x".repeat(32) };
    await writeSession({ ...session(), expiresAt: "2026-09-07T20:00:00.000Z" }, { directory, platform: "linux" });
    await writeSnapshotCache([row()], directory);
    const cursor = { version: 1, deviceId: replacement.deviceId, sequence: 12 };
    d.hubTransport = async () => {
      if (lostLock) await rm(path.join(directory, SESSION_LOCK_NAME));
      await writeSession(replacement, { directory, platform: "linux" });
      await writeFile(path.join(directory, SYNC_CURSOR_FILE_NAME), JSON.stringify(cursor));
      return { status, body: '{"accepted":true,"sequence":1}' };
    };
    await runCli(["sync"], d);
    expect(await readSession(directory)).toEqual(replacement);
    expect(JSON.parse(await readFile(path.join(directory, SYNC_CURSOR_FILE_NAME), "utf8"))).toEqual(cursor);
  });

  it("23 serializes explicit and background renewal and preserves the replacement session and cursor", async () => {
    const d = await deps();
    await writeSession(session(), { directory: d.stateDirectory!, platform: "linux" });
    await writeSnapshotCache([row()], d.stateDirectory);
    let renewals = 0;
    let sequence = 0;
    d.hubTransport = async (request) => {
      if (request.body.includes("grant_renew")) {
        renewals++;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return renewals > 1 ? { status: 401, body: "{}" } : { status: 200, body: JSON.stringify({ token: "n".repeat(32), expires_at: "2026-09-07T20:00:00.000Z", refresh_credential: "z".repeat(32), refresh_expires_at: "2026-10-07T12:00:00.000Z" }) };
      }
      const envelope = JSON.parse(request.body) as { previous_sequence: number; sequence: number };
      expect(envelope.previous_sequence).toBe(sequence);
      sequence = envelope.sequence;
      return { status: 200, body: JSON.stringify({ accepted: true, sequence, tier: "free" }) };
    };
    const results = await Promise.all([runCli(["sync"], d), runCli(["refresh"], d)]);
    expect(results.every((result) => result.exitCode === 0)).toBe(true);
    expect(renewals).toBe(1);
    expect(await readSession(d.stateDirectory)).not.toBeNull();
    expect(sequence).toBe(2);
    expect(JSON.parse(await readFile(path.join(d.stateDirectory!, SYNC_CURSOR_FILE_NAME), "utf8")).sequence).toBe(2);
  });

  it("CLI sync retires v2 Antigravity rows and uploads current status line rows", async () => {
    const old = await deps();
    await mkdir(old.stateDirectory!, { recursive: true });
    await writeSession({ ...session(), expiresAt: "2026-09-07T20:00:00.000Z" }, {
      directory: old.stateDirectory!, platform: "linux"
    });
    await writeFile(path.join(old.stateDirectory!, CACHE_FILE_NAME), JSON.stringify({
      version: 2,
      snapshots: [row({ provider: "ANTIGRAVITY", accountId: "antigravity-personal" })]
    }));
    let oldUploads = 0;
    old.hubTransport = async () => {
      oldUploads++;
      return { status: 200, body: JSON.stringify({ accepted: true, sequence: 1, tier: "free" }) };
    };
    expect((await runCli(["sync"], old)).stdout).toContain("nothing to sync");
    expect(oldUploads).toBe(0);

    const current = await deps();
    current.readStandardInput = async () => JSON.stringify(antigravityFixture(NOW));
    expect((await runCli(["statusline", "--host", "antigravity"], current)).exitCode).toBe(0);
    await writeSession({ ...session(), expiresAt: "2026-09-07T20:00:00.000Z" }, {
      directory: current.stateDirectory!, platform: "linux"
    });
    const uploadedProviders: string[][] = [];
    current.hubTransport = async (request) => {
      const envelope = JSON.parse(request.body) as { usage_samples: { provider: string }[] };
      uploadedProviders.push(envelope.usage_samples.map((sample) => sample.provider));
      return { status: 200, body: JSON.stringify({ accepted: true, sequence: 1, tier: "free" }) };
    };
    expect((await runCli(["sync"], current)).exitCode).toBe(0);
    expect(uploadedProviders).toEqual([["ANTIGRAVITY", "ANTIGRAVITY"]]);
  });

  /* 2.1.7, plan item 6: sync reads through the guarded cache, so a device
     uploads only the Claude rows the switch selects, whichever file holds them. */
  it("CLI sync uploads only the Claude rows the switch selects", async () => {
    for (const enabled of [true, false]) {
      const d = await deps();
      await mkdir(d.stateDirectory!, { recursive: true });
      await writeSession({ ...session(), expiresAt: "2026-09-07T20:00:00.000Z" }, { directory: d.stateDirectory!, platform: "linux" });
      const claude = (value: number, sourceKind: "remote_api" | "statusline_payload") => row({
        provider: "CLAUDE", accountId: "claude-personal", value,
        provenance: { sourceKind, observedVia: sourceKind === "remote_api" ? "remote_http" : "claude_code_statusline" }
      });
      await writeFile(path.join(d.stateDirectory!, CACHE_FILE_NAME), JSON.stringify({ version: 3, snapshots: [claude(37, "statusline_payload")] }));
      await writeFile(path.join(d.stateDirectory!, AUTHORITATIVE_CACHE_FILE_NAME), JSON.stringify({ version: 3, snapshots: [claude(4, "remote_api")] }));
      await writeFile(path.join(d.stateDirectory!, "claude-poll.json"), JSON.stringify({ version: 1, enabled }));
      const uploaded: number[] = [];
      d.hubTransport = async (request) => {
        const envelope = JSON.parse(request.body) as { usage_samples: { provider: string; usage_percent: number }[] };
        uploaded.push(...envelope.usage_samples.filter((sample) => sample.provider === "CLAUDE").map((sample) => sample.usage_percent));
        return { status: 200, body: JSON.stringify({ accepted: true, sequence: 1, tier: "free" }) };
      };
      expect((await runCli(["sync"], d)).exitCode).toBe(0);
      expect(uploaded, String(enabled)).toEqual([enabled ? 4 : 37]);
    }
  });

  it("serializes login and logout mutations behind the session lock", async () => {
    const d = await deps();
    const held = await acquireRefreshLock(d.stateDirectory!, Date.now(), SESSION_LOCK_NAME);
    expect(held.ok).toBe(true);
    d.hubTransport = async (request) => request.body.includes('"action":"start"')
      ? { status: 200, body: JSON.stringify({ user_code: "ABCD1234", device_code: "device-code-0001", verification_url: "https://openlimiter.com/device", interval: 1, expires_in: 30 }) }
      : request.body.includes('"action":"ack"')
      ? { status: 200, body: JSON.stringify({ status: "consumed" }) }
      : { status: 200, body: JSON.stringify({ status: "approved", token: "n".repeat(32), expires_at: "2026-09-07T20:00:00.000Z", refresh_credential: "z".repeat(32), refresh_expires_at: "2026-10-07T12:00:00.000Z", device_id: "test-device" }) };
    const login = runCli(["login"], d);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await readSession(d.stateDirectory)).toBeNull();
    if (held.ok) await held.release();
    await expect(login).resolves.toMatchObject({ exitCode: 0 });
    expect(await readSession(d.stateDirectory)).not.toBeNull();

    await writeSession(session(), { directory: d.stateDirectory!, platform: "linux" });
    const second = await acquireRefreshLock(d.stateDirectory!, Date.now(), SESSION_LOCK_NAME);
    expect(second.ok).toBe(true);
    const logout = runCli(["logout"], d);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await readSession(d.stateDirectory)).not.toBeNull();
    if (second.ok) await second.release();
    await expect(logout).resolves.toMatchObject({ exitCode: 0 });
    expect(await readSession(d.stateDirectory)).toBeNull();
  });

  it("returns the session lock diagnostic through the logout command", async () => {
    const d = await deps();
    const held = await acquireRefreshLock(d.stateDirectory!, Date.now(), SESSION_LOCK_NAME);
    expect(held.ok).toBe(true);
    if (!held.ok) return;
    vi.useFakeTimers();
    try {
      const pending = runCli(["logout"], d);
      await vi.advanceTimersByTimeAsync(SESSION_LOCK_WAIT_MILLISECONDS + 25);
      const result = await pending;
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Private session storage at");
      expect(result.stderr).toContain("\"" + path.join(d.stateDirectory!, SESSION_LOCK_NAME) + "\"");
      expect(result.stderr).toContain("wait for the session lock");
    } finally {
      vi.useRealTimers();
      await held.release();
    }
  });

  it("returns the ACL repair diagnostic through the login command", async () => {
    const d = await deps();
    const result = await runCli(["login"], {
      ...d,
      platform: "win32",
      hubTransport: async (request) => {
        const action = (JSON.parse(request.body) as { action: string }).action;
        if (action === "start") return { status: 200, body: JSON.stringify({ user_code: "ABCD1234", device_code: "device-code-0001", verification_url: "https://openlimiter.com/device", interval: 1, expires_in: 30 }) };
        if (action === "poll") return { status: 200, body: JSON.stringify({ status: "approved", token: "n".repeat(32), expires_at: "2026-09-07T20:00:00.000Z", refresh_credential: "z".repeat(32), refresh_expires_at: "2026-10-07T12:00:00.000Z", device_id: "test-device" }) };
        return { status: 200, body: JSON.stringify({ status: "consumed" }) };
      },
      windowsAclRunner: async (executable) => executable.endsWith("whoami.exe")
        ? { ok: true as const, stdout: '"test","S-1-5-21-1-2-3-1001"' }
        : { ok: false as const, stdout: "" }
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Private session storage at");
    expect(result.stderr).toContain("icacls \"" + await realpath(d.stateDirectory!) + "\" /reset");
    expect(result.stderr).not.toContain("n".repeat(32));
  });

  it.each(["failed", "unverified", "missing"])("24 never writes credentials after %s Windows ACL protection", async (mode) => {
    const root = await scratch();
    const directory = path.join(root, "state");
    await expect(writeSession(session(), { directory, platform: "win32", ...(mode === "missing" ? {} : { windowsAclRunner: async (exe: string) => {
      expect(await readSession(directory)).toBeNull();
      if (exe.endsWith("whoami.exe")) return { ok: true as const, stdout: '"test","S-1-5-21-1-2-3-1001"' };
      return mode === "failed" ? { ok: false as const } : { ok: true as const, stdout: "" };
    } }) })).rejects.toThrow();
    await expect(readFile(path.join(directory, SESSION_FILE_NAME))).rejects.toThrow();
  });

  it("names the real state directory in ACL diagnostics through an ancestor alias", async () => {
    const root = await scratch();
    const real = path.join(root, "real");
    const alias = path.join(root, "alias");
    await mkdir(real);
    await symlink(real, alias, process.platform === "win32" ? "junction" : "dir");
    const directory = path.join(alias, "state");
    await mkdir(directory);
    await expect(writeSession(session(), {
      directory, platform: "win32", windowsAclRunner: async () => ({ ok: false as const })
    })).rejects.toThrow(await realpath(directory));
    await expect(readFile(path.join(directory, SESSION_FILE_NAME))).rejects.toThrow();
  });

  it.skipIf(process.platform !== "win32")("24 verifies the actual Windows ACL before both initial and replacement writes", async (context) => {
    const directory = path.join(await scratch(), "state");
    const runner = runtimeDependencies().windowsAclRunner;
    if (runner === undefined) throw new Error("Missing Windows runner");
    const tool = path.win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "whoami.exe");
    const capability = await runner(tool, ["/user", "/fo", "csv", "/nh"], 5000).catch(() => ({ ok: false as const }));
    if (!capability.ok) return context.skip();
    try {
      await writeSession(session(), {
        directory: path.join(await scratch(), "probe"), platform: "win32", windowsAclRunner: runner
      });
    } catch (error) {
      if (error instanceof StorageDiagnosticError && error.diagnostic.kind === "acl_failure") {
        return context.skip("The environment cannot establish and verify an owner only Windows ACL for private session storage");
      }
      throw error;
    }
    await mkdir(directory);
    const powershell = path.win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const shortPath = await runner(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop';$fs=New-Object -ComObject Scripting.FileSystemObject;" +
      "$fs.GetFolder('" + directory.replace(/'/gu, "''") + "').ShortPath"], 5000);
    if (!shortPath.ok) throw new Error("Could not resolve the Windows short path");
    const alias = shortPath.stdout.trim();
    expect(await realpath(alias)).toBe(await realpath(directory));
    await writeSession(session(), { directory: alias, platform: "win32", windowsAclRunner: runner });
    await writeSession(session(), { directory: alias, platform: "win32", windowsAclRunner: runner });
    expect(await readSession(directory)).not.toBeNull();
  }, 30_000);

  it.skipIf(process.platform !== "win32")("runs Windows PowerShell ACL commands without an inherited module path", async (context) => {
    const root = await scratch();
    const hostileModulePath = path.join(root, "empty-modules");
    await mkdir(hostileModulePath);
    const target = path.join(root, "acl-target.txt");
    await writeFile(target, "", "utf8");
    const runner = runtimeDependencies().windowsAclRunner;
    if (runner === undefined) throw new Error("Missing Windows runner");
    const powershell = path.win32.join(
      process.env["SystemRoot"] ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe"
    );
    const capability = await runner(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", "'POWERSHELL-CAPABLE'"],
      30_000
    ).catch(() => ({ ok: false as const }));
    if (!capability.ok) return context.skip("The test host cannot launch Windows PowerShell");
    const previous = process.env["PSModulePath"];
    process.env["PSModulePath"] = hostileModulePath;
    try {
      const result = await runner(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference='Stop'; Get-Acl -LiteralPath '" + target.replace(/'/gu, "''") + "' | Out-Null; 'GET-ACL-OK'"
        ],
        30_000
      );
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.stdout.trim()).toBe("GET-ACL-OK");
    } finally {
      if (previous === undefined) delete process.env["PSModulePath"];
      else process.env["PSModulePath"] = previous;
    }
  }, 70_000);

  it("27 keeps hiding the last provider empty in both renderers, while automatic selection still works", async () => {
    const d = await deps();
    d.environment = { ...ENV, CODEX_USAGE_PAYLOAD: "available" };
    await mkdir(path.join(d.homeDirectory, ".codex"), { recursive: true });
    await writeFile(path.join(d.homeDirectory, ".codex", "auth.json"), JSON.stringify(credentialDocuments.codex));
    await runCli(["terminal", "show", "codex"], d);
    await runCli(["terminal", "hide", "codex"], d);
    const config = await readStatuslineConfig(d.stateDirectory);
    for (const style of ["bar", "cells"] as const) {
      const input = { snapshots: [row()], advice: buildAdvice([row()], NOW), now: NOW, color: false };
      const rendered = renderStatuslineLayout({ ...input, config: { ...config, style } });
      expect(rendered.includes("25%")).toBe(false);
      expect(rendered.includes("25.0%")).toBe(false);
      expect(renderStatuslineLayout({ ...input, config: { ...DEFAULT_STATUSLINE, style } })).toContain("25");
    }
  });

  it("35 cancels overflowing HTTP producers without buffering their entire response", async () => {
    for (const kind of ["hub", "acquisition"] as const) {
      let cancellationStarted = false;
      let releaseCancellation: () => void = () => undefined;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new Uint8Array(65536)); },
        cancel() {
          cancellationStarted = true;
          return new Promise<void>((resolve) => { releaseCancellation = resolve; });
        }
      });
      const fakeFetch: typeof fetch = async () => new Response(body, { status: 200 });
      let returned = false;
      const pending = (kind === "hub" ? createFetchHubTransport(fakeFetch)(cliLoginStartRequest(ENV)!) :
        createFetchTransport(fakeFetch)(kimiUsageRequest("synthetic-access-token-0000")!)).then((reply) => {
        returned = true;
        return reply;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(cancellationStarted).toBe(true);
      expect(returned).toBe(false);
      releaseCancellation();
      const reply = await pending;
      expect(reply.body).toBe("");
      expect(returned).toBe(true);
    }
  });

  it("35 destroys oversized status line stdin for wrapped and text modes", async () => {
    for (const wrapped of [true, false]) {
      const stream = new Readable({ read() { this.push(Buffer.alloc(STDIN_BYTE_LIMIT + 1)); } });
      const result = wrapped ? await readStandardInputBuffer(stream as NodeJS.ReadStream) : await readStandardInputText(stream as NodeJS.ReadStream);
      expect(result === null || result.length === 0).toBe(true);
      expect(stream.destroyed).toBe(true);
    }
  });
});
