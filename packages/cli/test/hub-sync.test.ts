import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAmpPayload, parseOpenrouterPayload } from "@openlimiter/connectors";
import {
  AUTHORITATIVE_CACHE_FILE_NAME, CACHE_FILE_NAME, CACHE_LOCK_NAME, PROVIDER_CODES,
  mergeSnapshotCache, normalizeMeters, opaqueAccountId, pruneSnapshotCache, readSnapshotCache, withStateLock, writeSnapshotCache, type Snapshot
} from "@openlimiter/core";
import { runCli } from "../src/cli.js";
import { readSession, SESSION_LOCK_WAIT_MILLISECONDS, withSessionLock, writeSession } from "../src/session.js";
import type { HubReply, HubRequest, HubTransport } from "../src/hub.js";
import { SYNTHETIC_TOKEN } from "./fixtures/acquisition.js";
import {
  OPENROUTER_BASELINE_FILE_NAME,
  SYNC_CURSOR_FILE_NAME,
  apiSpendSamplesFromSnapshots,
  runSync,
  syncIsDue,
  usageSamplesFromSnapshots
} from "../src/hub-sync.js";

/* Tests run from the repository root, exactly like every other cross package
   fixture read in this suite (see packages/connectors/test for the same
   pattern), so the path is built from the working directory rather than
   `import.meta.url`, which would resolve inside the compiled test output. */
const FIXTURE_PATH = path.resolve(process.cwd(), "packages/core/fixtures/sync-envelope-v2.json");

const CONFIGURED = { OPENLIMITER_SUPABASE_ANON_KEY: "sb_publishable_test_key" };
const TOKEN = "t".repeat(32);
const DEVICE_ID = "device-1234";
const NOW = "2026-09-07T12:00:00.000Z";

// Suspend a writer after the temporary file is durable, before replacement.
const flushed = vi.hoisted(() => vi.fn(async (_file: string) => {}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args);
    const file = String(args[0]);
    if (file.endsWith(".tmp")) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); await flushed(file); };
    }
    return handle;
  } };
});

let canonicalTemp: string | undefined;
async function scratchRoot(): Promise<string> {
  canonicalTemp ??= await realpath(tmpdir());
  return canonicalTemp;
}

const created: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(await scratchRoot(), prefix));
  created.push(directory);
  return directory;
}

afterEach(async () => {
  flushed.mockReset();
  for (const directory of created.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

function usageSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    provider: "CLAUDE",
    meter: "FIVE_HOUR",
    value: 27.5,
    unit: "PERCENT",
    window: { kind: "rolling", durationSeconds: 18_000 },
    resetAt: "2026-09-07T14:00:00.000Z",
    source: "native_payload",
    precision: "exact",
    observedAt: "2026-09-07T11:59:30.000Z",
    expiresAt: "2026-09-07T12:05:00.000Z",
    labels: {
      credentialOrigin: "official-local-tool",
      dataInterfaceStatus: "native-statusline-payload",
      automationRisk: "low",
      verification: "UNVERIFIED"
    },
    accountId: "claude-personal",
    ...overrides
  };
}

function spendSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return usageSnapshot({
    provider: "OPENROUTER",
    meter: "API_BUDGET_PERCENT",
    unit: "CREDITS",
    value: 40.9,
    usedAmount: 40.9,
    limitAmount: 100,
    currency: "USD",
    accountId: "openrouter-key",
    accountLabel: "OpenRouter key",
    window: { kind: "fixed", durationSeconds: 30 * 86400 },
    resetAt: "2026-10-01T00:00:00.000Z",
    ...overrides
  });
}

function lifetimeSpendSnapshot(usedAmount: number, observedAt = NOW): Snapshot {
  return spendSnapshot({
    usedAmount,
    observedAt,
    window: { kind: "lifetime" },
    resetAt: null
  });
}

async function readCursor(directory: string): Promise<Record<string, unknown>> {
  const raw = await readFile(path.join(directory, SYNC_CURSOR_FILE_NAME), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

function accepted(sequence: number, tier = "free"): HubReply {
  return { status: 200, body: JSON.stringify({ accepted: true, sequence, tier }) };
}

function recordingTransport(reply: (request: HubRequest, call: number) => HubReply | Promise<HubReply>): {
  transport: HubTransport;
  sent: HubRequest[];
} {
  const sent: HubRequest[] = [];
  let call = 0;
  return {
    sent,
    transport: async (request) => {
      sent.push(request);
      call += 1;
      return reply(request, call);
    }
  };
}

describe("envelope shape against the version 2 fixture", () => {
  it("carries exactly the same top level keys as the fixture", async () => {
    const fixture = JSON.parse(await readFile(FIXTURE_PATH, "utf8")) as Record<string, unknown>;
    const { transport, sent } = recordingTransport(() => accepted(1));
    await runSync({
      directory: await temporaryDirectory("openlimiter-sync-"),
      environment: CONFIGURED,
      transport,
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot(), spendSnapshot()]
    });
    const envelope = JSON.parse(sent[0]?.body ?? "{}") as Record<string, unknown>;
    expect(Object.keys(envelope).sort()).toEqual(Object.keys(fixture).sort());
  });

  it("carries exactly the same usage and spend row keys as the fixture", async () => {
    const fixture = JSON.parse(await readFile(FIXTURE_PATH, "utf8")) as {
      usage_samples: Array<Record<string, unknown>>;
      api_spend_samples: Array<Record<string, unknown>>;
    };
    const usage = usageSamplesFromSnapshots([usageSnapshot()], NOW);
    const spend = await apiSpendSamplesFromSnapshots([spendSnapshot()], NOW);
    expect(Object.keys(usage[0] ?? {}).sort()).toEqual(Object.keys(fixture.usage_samples[0] ?? {}).sort());
    expect(Object.keys(spend[0] ?? {}).sort()).toEqual(
      Object.keys(fixture.api_spend_samples[0] ?? {}).sort()
    );
  });
});

describe("usageSamplesFromSnapshots", () => {
  it("carries only PERCENT rows, and marks a stale one honestly", () => {
    const fresh = usageSnapshot();
    const stale = usageSnapshot({
      meter: "SEVEN_DAY",
      window: { kind: "rolling", durationSeconds: 604_800 },
      observedAt: "2026-09-07T00:00:00.000Z",
      expiresAt: "2026-09-07T00:05:00.000Z"
    });
    const notPercent = usageSnapshot({ meter: "TOKENS_LEFT", unit: "TOKENS", value: 900 });
    const rows = usageSamplesFromSnapshots([fresh, stale, notPercent], NOW);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.meter === "FIVE_HOUR")?.stale).toBe(false);
    expect(rows.find((row) => row.meter === "SEVEN_DAY")?.stale).toBe(true);
  });

  it("drops a row outside the 0 to 100 bound rather than repairing it", () => {
    const rows = usageSamplesFromSnapshots([usageSnapshot({ value: 142 })], NOW);
    expect(rows).toHaveLength(0);
  });

  it("never treats API_BUDGET_PERCENT as a usage window, even at PERCENT unit, whichever provider carries it", () => {
    const openrouterBudget = usageSnapshot({ provider: "OPENROUTER", meter: "API_BUDGET_PERCENT", value: 40 });
    /* Moonshot's own budget reading carries provider KIMI in this build's own
       vocabulary (PROVIDER_CODES has no MOONSHOT at all), distinguished from
       an ordinary Kimi Code usage window by this same meter name alone. */
    const kimiBudget = usageSnapshot({ provider: "KIMI", meter: "API_BUDGET_PERCENT", value: 12 });
    const kimiUsage = usageSnapshot({ provider: "KIMI", meter: "FIVE_HOUR", value: 30 });
    const ordinary = usageSnapshot();
    const rows = usageSamplesFromSnapshots([openrouterBudget, kimiBudget, kimiUsage, ordinary], NOW);
    expect(rows.map((row) => row.provider).sort()).toEqual(["CLAUDE", "KIMI"]);
  });

  it("drops a row whose account id is present but not shaped like one, and keeps the single account case", () => {
    const malformed = usageSnapshot({ accountId: "Not Valid!" });
    const missing = usageSnapshot({
      meter: "SEVEN_DAY",
      window: { kind: "rolling", durationSeconds: 604_800 }
    });
    delete missing.accountId;
    const rows = usageSamplesFromSnapshots([malformed, missing], NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.account_id).toBe("default");
  });

  it("never uploads a reading that carries availability, whatever its value", () => {
    const rows = usageSamplesFromSnapshots([
      usageSnapshot({ provider: "OPENROUTER", meter: "ACCOUNT_BALANCE", value: 62.35, availability: "expired_credentials" }),
      usageSnapshot(),
    ], NOW);
    expect(rows.map((row) => row.meter)).toEqual(["FIVE_HOUR"]);
  });

  it("never uploads acquisition status as a quota meter", () => {
    const rows = usageSamplesFromSnapshots([
      usageSnapshot({ meter: "ACQUISITION", value: 0 }),
      usageSnapshot(),
    ], NOW);
    expect(rows.map((row) => row.meter)).toEqual(["FIVE_HOUR"]);
  });

  it("syncs an OpenRouter account balance as money and retires ambiguous credits", () => {
    const balance = usageSnapshot({
      provider: "OPENROUTER",
      meter: "ACCOUNT_BALANCE",
      value: 38.3,
      usedAmount: 7.66,
      limitAmount: 20,
      currency: "USD",
      window: { kind: "lifetime" },
      resetAt: null,
    });
    const legacy = usageSnapshot({ provider: "OPENROUTER", meter: "CREDITS" });
    expect(usageSamplesFromSnapshots([legacy, balance], NOW)).toEqual([{
      account_id: "claude-personal",
      provider: "OPENROUTER",
      meter: "ACCOUNT_BALANCE",
      window_id: "ACCOUNT_BALANCE",
      usage_percent: null,
      reset_at: null,
      observed_at: "2026-09-07T11:59:30.000Z",
      stale: false,
      amount: 12.34,
      currency: "USD",
    }]);
  });
});

describe("stated money balances", () => {
  it("keeps only the newest window per tool login and refuses mismatched units", () => {
    const row = usageSnapshot({ provider: "COPILOT", meter: "CHAT", accountId: "work" });
    const rows = usageSamplesFromSnapshots([
      row, { ...row, accountId: "home" }, { ...row, observedAt: NOW, value: 12 },
      { ...row, meter: "BALANCE", kind: "money_balance", unit: "CREDITS", currency: "USD" },
      { ...row, meter: "OTHER" }, { ...row, meter: "FREE", observedAt: "2026-09-07T12:01:00.000Z" },
    ], NOW);
    expect(rows.map(item => [item.account_id, item.usage_percent])).toEqual([["work", 12], ["home", 27.5]]);
  });

  it("syncs the balance a tool states in money with its amount and currency, zero included", () => {
    const balance = (provider: "HERMES" | "COMMANDCODE" | "CRUSH", value: number) => usageSnapshot({
      provider,
      meter: "BALANCE",
      value,
      unit: "CREDITS",
      kind: "money_balance",
      currency: "USD",
      window: { kind: "lifetime" },
      resetAt: null,
    });
    const rows = usageSamplesFromSnapshots([
      balance("HERMES", 0),
      balance("COMMANDCODE", 15),
      balance("CRUSH", 18.25),
      (({ currency: _currency, ...rest }) => ({ ...rest, meter: "NO_CURRENCY" }))(balance("CRUSH", 3)),
      usageSnapshot({ provider: "CODEX", meter: "CREDITS", unit: "CREDITS", value: 40 }),
    ], NOW);
    expect(rows.map((row) => [row.provider, row.meter, row.usage_percent, row.amount, row.currency])).toEqual([
      ["HERMES", "BALANCE", null, 0, "USD"],
      ["COMMANDCODE", "BALANCE", null, 15, "USD"],
      ["CRUSH", "BALANCE", null, 18.25, "USD"],
    ]);
  });
});

describe("apiSpendSamplesFromSnapshots", () => {
  it.each([false, true])("separates lifetime key and account spending, balance first %s", async reverse => {
    const directory = await temporaryDirectory("spend-");
    const read = (used: number, total: number, at: string) => {
      const key = { data: { limit: 20, limit_remaining: 20 - used, usage: used } };
      const credits = { data: { total_credits: 100, total_usage: total } };
      const rows = normalizeMeters(parseOpenrouterPayload(credits, at, [key, credits])!)
        .map(row => ({ ...row, accountId: "key" }));
      return reverse ? rows.reverse() : rows;
    };
    const later = "2026-09-07T13:00:00.000Z";
    expect(await apiSpendSamplesFromSnapshots(read(5, 60, NOW), NOW, directory)).toEqual([]);
    const next = read(7, 64, later);
    const rows = await apiSpendSamplesFromSnapshots(next, later, directory);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ account_id: "key", key_label: "Key", spend_usd: 2, budget_usd: 20 }),
      expect.objectContaining({ key_label: "Account", spend_usd: 4, budget_usd: 100 })
    ]));
    expect(new Set(rows.map(row => row.source_id)).size).toBe(2);
    // The site keys spend by account and period. The same period must still show both.
    expect(new Set(rows.map(row => row.account_id)).size).toBe(2);
    expect(new Set(rows.map(row => row.key_label)).size).toBe(2);
    expect(usageSamplesFromSnapshots(next, later)).toEqual(expect.arrayContaining([
      expect.objectContaining({ window_id: "KEY_LIMIT", usage_percent: 35 }),
      expect.objectContaining({ window_id: "ACCOUNT_BALANCE", amount: 36, currency: "USD" })
    ]));
  });

  it("drops an ambiguous lifetime baseline once", async () => {
    const directory = await temporaryDirectory("spend-");
    await writeFile(path.join(directory, OPENROUTER_BASELINE_FILE_NAME), JSON.stringify({
      version: 1, accounts: { "openrouter-key": { month: "2026-09", totalUsage: 5, observedAt: "2026-09-01T00:00:00.000Z" } }
    }));
    const balance = { ...lifetimeSpendSnapshot(60), meter: "ACCOUNT_BALANCE" };
    expect(await apiSpendSamplesFromSnapshots([balance], NOW, directory)).toEqual([]);
    const later = "2026-09-07T13:00:00.000Z";
    expect(await apiSpendSamplesFromSnapshots([{ ...balance, usedAmount: 64, observedAt: later }], later, directory))
      .toMatchObject([{ spend_usd: 4, source_period: [NOW, later] }]);
  });

  it("syncs a monthly key midway through December without a credit report", async () => {
    const at = "2026-12-04T12:34:56.789Z";
    const key = { data: { limit: 20, limit_remaining: 16, usage: 74, limit_reset: "monthly" } };
    const snapshots = normalizeMeters(parseOpenrouterPayload(key, at)!).map(row => ({ ...row, accountId: "key" }));
    expect(await apiSpendSamplesFromSnapshots(snapshots, at)).toMatchObject([
      { key_label: "Key", spend_usd: 4, source_period: ["2026-12-01T00:00:00.000Z", at] }
    ]);
    expect(snapshots[0]).toMatchObject({ resetAt: "2027-01-01T00:00:00.000Z", window: { durationSeconds: 31 * 86400 } });
  });

  it("builds a row only when the amount, limit and currency all travel together", async () => {
    const complete = spendSnapshot();
    const partial = usageSnapshot({ provider: "CLAUDE", usedAmount: 5 });
    const rows = await apiSpendSamplesFromSnapshots([complete, partial], NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.spend_usd).toBe(40.9);
    expect(rows[0]?.budget_usd).toBe(100);
    expect(rows[0]?.currency_source).toBe("PROVIDER_USD");
  });

  it("derives a stable source id across two builds of the same row", async () => {
    const first = await apiSpendSamplesFromSnapshots([spendSnapshot()], NOW);
    const second = await apiSpendSamplesFromSnapshots([spendSnapshot()], NOW);
    expect(first[0]?.source_id).toBe(second[0]?.source_id);
  });

  it("keeps a spend row only for the providers the hub accepts, so one extra pool never voids the envelope", async () => {
    const claudePool = spendSnapshot({ provider: "CLAUDE", accountId: "claude-max", accountLabel: "Claude Max" });
    const rows = await apiSpendSamplesFromSnapshots([spendSnapshot(), claudePool], NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.provider).toBe("OPENROUTER");
  });

  it("drops a spend row whose account id is present but not shaped like one", async () => {
    const rows = await apiSpendSamplesFromSnapshots([spendSnapshot({ accountId: "Not Valid!" })], NOW);
    expect(rows).toHaveLength(0);
  });

  it("stores the first OpenRouter lifetime reading and uploads no row", async () => {
    const directory = await temporaryDirectory("openlimiter-openrouter-");
    expect(await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(5)], NOW, directory)).toEqual([]);
    const baseline: unknown = JSON.parse(await readFile(path.join(directory, OPENROUTER_BASELINE_FILE_NAME), "utf8"));
    const later = "2026-09-07T13:00:00.000Z";
    const [row] = await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(8, later)], later, directory);
    expect(baseline).toEqual({
      version: 2, accounts: { [row!.source_id]: { totalUsage: 5, month: "2026-09", observedAt: NOW } }
    });
  });

  it("uploads only the lifetime delta since the account baseline", async () => {
    const directory = await temporaryDirectory("openlimiter-openrouter-");
    await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(5)], NOW, directory);
    const observedAt = "2026-09-07T13:00:00.000Z";
    const rows = await apiSpendSamplesFromSnapshots(
      [lifetimeSpendSnapshot(8, observedAt)],
      observedAt,
      directory
    );
    expect(rows[0]?.spend_usd).toBe(3);
    expect(rows[0]?.source_period).toEqual([NOW, observedAt]);
    expect(rows[0]?.period_complete).toBe(false);
  });

  it("skips the observation the baseline was taken from, and any older one", async () => {
    const directory = await temporaryDirectory("openlimiter-openrouter-");
    await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(5)], NOW, directory);
    // The next sync still finds the same reading in the cache: its period would have no length.
    expect(await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(5)], NOW, directory)).toEqual([]);
    const older = new Date(Date.parse(NOW) - 60_000).toISOString();
    expect(await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(5, older)], NOW, directory)).toEqual([]);
  });

  it("resets the baseline at a UTC month rollover and after a lifetime reset", async () => {
    const directory = await temporaryDirectory("openlimiter-openrouter-");
    await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(5)], NOW, directory);
    const nextMonth = "2026-10-01T00:00:00.000Z";
    expect(await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(2, nextMonth)], nextMonth, directory)).toEqual([]);
    expect((await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(4, "2026-10-02T00:00:00.000Z")], nextMonth, directory))[0]?.spend_usd).toBe(2);
    expect(await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(1, "2026-10-03T00:00:00.000Z")], nextMonth, directory)).toEqual([]);
    expect((await apiSpendSamplesFromSnapshots([lifetimeSpendSnapshot(3, "2026-10-04T00:00:00.000Z")], nextMonth, directory))[0]?.spend_usd).toBe(2);
  });
});

describe("a cache holding both a budget reading and a Kimi usage reading", () => {
  it("uploads the usage window but never the budget reading, so the hub never sees a row it would reject", () => {
    const cache = [
      usageSnapshot({ provider: "OPENROUTER", meter: "API_BUDGET_PERCENT", value: 40 }),
      usageSnapshot({ provider: "KIMI", meter: "API_BUDGET_PERCENT", value: 12 }),
      usageSnapshot({ provider: "KIMI", meter: "FIVE_HOUR", value: 30 }),
      usageSnapshot()
    ];
    const usage = usageSamplesFromSnapshots(cache, NOW);
    expect(usage.map((row) => row.provider).sort()).toEqual(["CLAUDE", "KIMI"]);
    expect(usage.some((row) => row.meter === "API_BUDGET_PERCENT")).toBe(false);
  });
});

describe("sync consent", () => {
  const detected = Object.fromEntries(PROVIDER_CODES.filter((code) => code !== "MANUAL")
    .map((code) => [code, code === "OPENROUTER" ? [] : ["claude-personal"]]));

  async function signedIn(expiresAt = NOW) {
    const directory = await temporaryDirectory("openlimiter-sync-");
    const homeDirectory = await temporaryDirectory("openlimiter-home-");
    await writeSession({
      version: 1, token: TOKEN, deviceId: DEVICE_ID, accountLabel: "Test",
      expiresAt, refreshCredential: "r".repeat(32), refreshExpiresAt: "2026-10-07T12:00:00.000Z"
    }, { directory, platform: "linux" });
    await writeSnapshotCache([usageSnapshot()], directory);
    const { transport, sent } = recordingTransport(() => ({ status: 503, body: "" }));
    const cli = {
      stateDirectory: directory, homeDirectory, environment: { ...CONFIGURED, PATH: "" },
      platform: "linux" as const, now: () => NOW, hubTransport: transport
    };
    const options = { directory, environment: CONFIGURED, transport, now: NOW,
      token: TOKEN, deviceId: DEVICE_ID, snapshots: [usageSnapshot()] };
    return { directory, cli, sent, options, file: path.join(directory, "sync-consent.json") };
  }

  it("dates an upload after a slow session renewal", async () => {
    const { cli } = await signedIn();
    const later = "2026-09-07T12:01:00.000Z";
    let clock = NOW;
    const { sent, transport } = recordingTransport(() => {
      if (clock === later) return accepted(1);
      clock = later;
      return { status: 200, body: JSON.stringify({
        token: TOKEN, expires_at: "2026-09-07T13:00:00.000Z",
        refresh_credential: "r".repeat(32), refresh_expires_at: "2026-10-07T12:00:00.000Z"
      }) };
    });
    const result = await runCli(["sync"], { ...cli, hubTransport: transport, now: () => clock });
    expect(result.exitCode).toBe(0);
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1]!.body).observed_at).toBe(later);
  });

  it.each([
    [{}, "Synced: accepted, tier pro, rows 1."],
    [{ usage_rows: 1, api_spend_rows: 0, skipped: {} }, "Synced: accepted, tier pro, rows 1."],
    [{ usage_rows: 0, api_spend_rows: 0, skipped: { consent_required: 1 } },
      "Synced: 0 of 1 rows stored, tier pro. Not stored: consent required (1)."],
    [{ usage_rows: 0, api_spend_rows: 0 }, "Synced: 0 of 1 rows stored, tier pro. Not stored: already up to date (1)."]
  ])("sync says what the server really stored: %j", async (counts, sentence) => {
    const { cli } = await signedIn("2026-09-07T15:00:00.000Z");
    const { transport } = recordingTransport(() => ({
      status: 200, body: JSON.stringify({ accepted: true, sequence: 1, tier: "pro", ...counts })
    }));
    expect(await runCli(["sync"], { ...cli, hubTransport: transport })).toMatchObject({ exitCode: 0, stdout: sentence });
  });

  it.each(["detection-policy.json", "connections.json", "autostart.json", "provider-switches-extra.json",
    "notifications-v2-extra.json", "request-policy-extra.json"])("waits for a desktop choice before refresh or renewal with %s", async (marker) => {
    const { directory, cli, sent } = await signedIn();
    await writeFile(path.join(directory, marker), "{}");
    await runCli(["refresh"], cli);
    expect(sent).toHaveLength(0);
    expect(await syncIsDue(directory, NOW)).toBe(false);
  });

  it("saves off before waiting for a legacy renewal and retires its last write", async () => {
    const { directory, cli, file } = await signedIn();
    const old = path.join(directory, "openlimiter-session.json");
    const session = await readSession(directory);
    await writeFile(old, JSON.stringify(session));
    let off: ReturnType<typeof runCli>;
    await withSessionLock(directory, async () => {
      off = runCli(["sync", "off"], cli);
      await vi.waitFor(async () => expect(JSON.parse(await readFile(file, "utf8")).enabled).toBe(false));
      await withStateLock(directory, async () => {
        await writeFile(old, JSON.stringify({ ...session, expiresAt: "2026-09-07T20:00:00.000Z" }));
      });
    });
    expect((await off!).exitCode).toBe(0);
    // A legacy refresh reads only the old name.
    await withSessionLock(directory, async () => {
      await expect(readFile(old)).rejects.toMatchObject({ code: "ENOENT" });
    });
    expect(await readSession(directory)).toEqual(session);
  });

  it("keeps the choice off and warns when a legacy renewal outlasts the lock wait", async () => {
    const { directory, cli, file } = await signedIn();
    const old = path.join(directory, "openlimiter-session.json");
    await writeFile(old, JSON.stringify(await readSession(directory)));
    await withSessionLock(directory, async () => {
      let at = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => at += SESSION_LOCK_WAIT_MILLISECONDS);
      const result = await runCli(["sync", "off"], cli).finally(() => clock.mockRestore());
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("an older terminal may still sync");
      expect(JSON.parse(await readFile(file, "utf8")).enabled).toBe(false);
      expect(await readFile(old, "utf8")).toBeTruthy();
    });
    expect((await runCli(["sync", "off"], cli)).exitCode).toBe(0);
    await expect(readFile(old)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retires both login files on revocation", async () => {
    const { directory, cli } = await signedIn("2026-09-07T20:00:00.000Z");
    await writeFile(path.join(directory, "openlimiter-session.json"), JSON.stringify(await readSession(directory)));
    expect((await runCli(["sync"], { ...cli, hubTransport: async () => ({ status: 401, body: "" }) })).exitCode).toBe(1);
    expect(await readSession(directory)).toBeNull();
  });

  it("disables a legacy terminal even with a corrupt file and warns on removal failure", async () => {
    const { directory, cli } = await signedIn();
    const old = path.join(directory, "openlimiter-session.json");
    await expect(readFile(old)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(old, "{");
    expect((await runCli(["sync", "off"], cli)).exitCode).toBe(0);
    await expect(readFile(old)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readSession(directory))?.deviceId).toBe(DEVICE_ID);
    const target = await temporaryDirectory("legacy-target-");
    const keep = path.join(target, "keep");
    await writeFile(keep, "untouched");
    await symlink(target, old, "junction");
    expect((await runCli(["sync", "off"], cli)).exitCode).toBe(0);
    expect(await readFile(keep, "utf8")).toBe("untouched");
    await mkdir(old);
    const failed = await runCli(["sync", "off"], cli);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain("an older terminal may still sync");
    expect(await syncIsDue(directory, NOW)).toBe(false);
  });

  it("checks consent and ownership after the cursor flush and cancels the unsent event", async () => {
    const { options, directory, file, sent } = await signedIn();
    const before = { version: 1, deviceId: DEVICE_ID, sequence: 2 };
    await writeFile(path.join(directory, SYNC_CURSOR_FILE_NAME), JSON.stringify(before));
    flushed.mockImplementation(async (name) => {
      if (!name.includes(SYNC_CURSOR_FILE_NAME)) return;
      flushed.mockReset();
      await rm(path.join(directory, CACHE_LOCK_NAME), { recursive: true });
      await writeFile(file, '{"version":1,"enabled":false}');
    });
    await runSync(options);
    expect(sent).toHaveLength(0);
    expect(await readCursor(directory)).toEqual(before);
  });

  it("checks consent even when its own lock survives the cursor flush", async () => {
    const { options, directory, file, sent } = await signedIn();
    flushed.mockImplementation(async (name) => {
      if (name.includes(SYNC_CURSOR_FILE_NAME)) await writeFile(file, '{"version":1,"enabled":false}');
    });
    expect((await runSync(options)).kind).toBe("off");
    expect(sent).toHaveLength(0);
    expect((await readCursor(directory))["pendingEventId"]).toBeUndefined();
  });

  it("restarts a cache merge if another provider takes the lock during flush", async () => {
    const { directory } = await signedIn();
    const other = usageSnapshot({ provider: "CODEX" });
    flushed.mockImplementation(async (name) => {
      if (!name.includes(CACHE_FILE_NAME)) return;
      flushed.mockReset();
      await rm(path.join(directory, CACHE_LOCK_NAME), { recursive: true });
      await writeFile(path.join(directory, CACHE_FILE_NAME), JSON.stringify({ version: 3, snapshots: [other] }));
    });
    const next = usageSnapshot({ value: 51 });
    await mergeSnapshotCache([next], directory, Date.parse(NOW));
    const saved = JSON.parse(await readFile(path.join(directory, CACHE_FILE_NAME), "utf8"));
    expect(saved.snapshots).toEqual([next, other]);
  });

  it("resets torn cursors on either choice and reconciles from zero", async () => {
    const { directory, cli, options } = await signedIn();
    const cursor = path.join(directory, SYNC_CURSOR_FILE_NAME);
    for (const choice of ["off", "on"]) {
      await writeFile(cursor, "{");
      expect((await runCli(["sync", choice], cli)).exitCode).toBe(0);
    }
    const { transport, sent } = recordingTransport((_, call) => call === 1
      ? { status: 409, body: '{"current_sequence":8}' } : accepted(9));
    expect((await runSync({ ...options, transport })).kind).toBe("accepted");
    expect(sent.map(request => JSON.parse(request.body).previous_sequence)).toEqual([0, 8]);
    await rm(cursor);
    await mkdir(cursor);
    expect((await runCli(["sync", "on"], cli)).exitCode).toBe(1);
    expect((await runCli(["sync", "off"], cli)).exitCode).toBe(1);
    await rm(cursor, { recursive: true });
    await symlink(await temporaryDirectory("cursor-"), cursor, "junction");
    expect((await runCli(["sync", "on"], cli)).exitCode).toBe(1);
  });

  it("honours desktop off before renewal, explicit sync and automatic refresh", async () => {
    const { cli, directory, file, sent } = await signedIn();
    await writeFile(file, JSON.stringify({ version: 1, enabled: false }));
    const manual = await runCli(["sync"], cli);
    const refresh = await runCli(["refresh"], cli);
    expect(sent).toHaveLength(0);
    expect(refresh.exitCode).toBe(0);
    expect(manual.exitCode).toBe(0);
    expect(manual.stdout).toMatch(/sync is off.*openlimiter sync on/iu);
    await expect(readFile(path.join(directory, "openlimiter-sync-attempt.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lets a terminal alone choose before login and never treats a typo as a request to upload", async () => {
    const { directory, cli, sent } = await signedIn();
    const settings = { ...cli, stateDirectory: await temporaryDirectory("openlimiter-choice-") };
    expect((await runCli(["sync", "off"], settings)).exitCode).toBe(0);
    expect((await runCli(["sync"], settings)).stdout).toContain("openlimiter sync on");
    expect((await runCli(["sync", "on"], settings)).exitCode).toBe(0);
    expect((await runCli(["sync"], settings)).stderr).toContain("not signed in");
    expect((await runCli(["sync", "of"], cli)).exitCode).toBe(2);
    expect((await runCli(["help"], cli)).stdout).toContain("openlimiter sync [on|off]");
    expect(sent).toHaveLength(0);
    await expect(readFile(path.join(directory, "sync-consent.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps sync messages in English regardless of the shell locale", async () => {
    const { cli } = await signedIn();
    const localized = { ...cli, environment: { ...cli.environment, LC_ALL: "ja_JP.UTF-8" } };
    expect((await runCli(["sync", "off"], localized)).stdout).toBe("Sync is off. To turn it on, run openlimiter sync on.");
    expect((await runCli(["sync", "on"], localized)).stdout).toBe("Sync is on.");
  });

  it.each(["{", '{"version":1,"enabled":null}', '{"version":2,"enabled":true}', '{"version":1,"enabled":"false"}'])(
    "explains unreadable consent and accepts either repair for %s", async (raw) => {
      const { cli, directory, file, sent } = await signedIn();
      await writeFile(file, raw);
      const blocked = await runCli(["sync"], cli);
      expect(blocked.exitCode).toBe(1);
      expect(blocked.stderr).toMatch(/could not read.*sync/iu);
      expect((await runCli(["refresh"], cli)).stdout).toMatch(/could not read.*sync/iu);
      await expect(readFile(path.join(directory, "openlimiter-sync-attempt.json"))).rejects.toMatchObject({ code: "ENOENT" });
      for (const enabled of [false, true]) {
        await writeFile(file, raw);
        expect((await runCli(["sync", enabled ? "on" : "off"], cli)).exitCode).toBe(0);
        expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ version: 1, enabled });
      }
      expect(sent).toHaveLength(0);
    }
  );

  it("reports a lost cache write and retries after one minute", async () => {
    const { cli, directory } = await signedIn();
    flushed.mockImplementation(async file => {
      if (file.includes(CACHE_FILE_NAME)) throw Object.assign(new Error("private"), { code: "EBUSY" });
    });
    const options = {
      ...cli, environment: { PATH: "", OPENLIMITER_OPENROUTER_KEY: SYNTHETIC_TOKEN },
      acquisitionTransport: async () => ({ status: 200, retryAfterSeconds: null,
        body: JSON.stringify({ data: { limit: 20, limit_remaining: 16, usage: 4 } }) })
    };
    const result = await runCli(["refresh"], options);
    expect(result.stdout).not.toContain("openrouter yes read");
    expect(result.stdout.split("\n").filter(line => line.startsWith("openrouter "))).toEqual([
      expect.stringMatching(/stale .*could not save/i)
    ]);
    const retry = "2026-09-07T12:01:00.000Z";
    const schedule = JSON.parse(await readFile(path.join(directory, "openlimiter-acquisition.json"), "utf8"));
    expect(schedule.providers.OPENROUTER).toMatchObject({ nextAttemptAt: retry, phase: "persist", errorClass: "EBUSY" });
    flushed.mockReset();
    expect((await runCli(["refresh"], { ...options, now: () => retry })).stdout).toContain("openrouter yes read");
  });

  it("honours off while a refresh is still acquiring readings", async () => {
    const { cli, sent, directory } = await signedIn();
    let stopped = false;
    const result = await runCli(["refresh"], {
      ...cli,
      environment: { ...cli.environment, OPENLIMITER_OPENROUTER_KEY: SYNTHETIC_TOKEN },
      acquisitionTransport: async () => {
        stopped = (await runCli(["sync", "off"], cli)).exitCode === 0;
        return { status: 503, body: "", retryAfterSeconds: null };
      }
    });
    expect(result.exitCode).toBe(0);
    expect(sent).toHaveLength(0);
    expect(stopped).toBe(true);
    await expect(readFile(path.join(directory, "openlimiter-sync-attempt.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("defers the next automatic sync for a minute even when renewal fails", async () => {
    const { cli, directory, sent } = await signedIn();
    expect((await runCli(["sync"], cli)).stderr).toContain("could not renew");
    expect(sent).toHaveLength(1);
    expect(await syncIsDue(directory, "2026-09-07T12:00:59.999Z")).toBe(false);
    expect(await syncIsDue(directory, "2026-09-07T12:01:00.000Z")).toBe(true);
  });

  it("explains why credits without a currency stay on this device", async () => {
    const { cli, directory, sent, file } = await signedIn("2026-09-07T20:00:00.000Z");
    await writeFile(file, JSON.stringify({ version: 1, enabled: true }));
    await writeSnapshotCache([usageSnapshot({ provider: "CRUSH", meter: "BALANCE", unit: "CREDITS",
      accountId: "crush-work", source: "internal_payload", writer: "desktop", resetAt: null })], directory);
    await writeFile(path.join(directory, "detection-policy.json"), JSON.stringify({
      scanned_at: Date.parse(NOW), accounts: Object.fromEntries(PROVIDER_CODES.filter(code => code !== "MANUAL")
        .map(code => [code, code === "CRUSH" ? ["crush-work"] : []]))
    }));
    expect((await runCli(["sync"], cli)).stdout).toContain("Credits without a currency stay on this device.");
    expect(sent).toHaveLength(0);
  });

  it("records an attempt even when there is nothing to sync", async () => {
    const { cli, directory, sent } = await signedIn("2026-09-07T20:00:00.000Z");
    await writeSnapshotCache([], directory);
    expect((await runCli(["sync"], cli)).stdout).toContain("nothing to sync");
    expect(sent).toHaveLength(0);
    expect(await syncIsDue(directory, NOW)).toBe(false);
  });

  it("checks consent before dispatching renewal after recording the attempt", async () => {
    const { cli, file, sent } = await signedIn();
    flushed.mockImplementation(async target => {
      if (target.includes("openlimiter-sync-attempt.json")) await writeFile(file, '{"version":1,"enabled":false}');
    });
    const result = await runCli(["sync"], cli);
    expect(sent).toHaveLength(0);
    expect(result.stdout).toContain("Sync is off");
  });

  it("records the attempt but does not upload if consent changes during renewal", async () => {
    const { cli, directory, file } = await signedIn();
    const { transport, sent } = recordingTransport(async () => {
      await writeFile(file, JSON.stringify({ version: 1, enabled: false }));
      return { status: 200, body: JSON.stringify({ token: "n".repeat(32), expires_at: "2026-09-07T20:00:00.000Z",
        refresh_credential: "z".repeat(32), refresh_expires_at: "2026-10-07T12:00:00.000Z" }) };
    });
    const result = await runCli(["sync"], { ...cli, hubTransport: transport });
    expect(sent).toHaveLength(1);
    expect(result.stdout).toMatch(/sync is off/iu);
    expect(JSON.parse(await readFile(path.join(directory, "openlimiter-sync-attempt.json"), "utf8"))).toEqual({ at: NOW });
  });

  it("drops the pending event on off and reconciles a lost acceptance after on", async () => {
    const { cli, options, directory } = await signedIn();
    const { transport: lost, sent: original } = recordingTransport(() => { throw new Error("lost"); });
    await runSync({ ...options, transport: lost });
    const pending = await readCursor(directory);
    expect(pending["pendingEventId"]).toBe(JSON.parse(original[0]!.body).event_id);
    expect((await runCli(["sync", "on"], cli)).exitCode).toBe(0);
    expect(await readCursor(directory)).toEqual(pending);
    await runCli(["sync", "off"], cli);
    expect(await readCursor(directory)).toEqual({ version: 1, deviceId: DEVICE_ID, sequence: 0 });
    await runCli(["sync", "on"], cli);
    const { transport, sent } = recordingTransport((_, call) => call === 1
      ? { status: 409, body: '{"current_sequence":1}' } : accepted(2));
    expect((await runSync({ ...options, transport })).kind).toBe("accepted");
    expect(sent.map((request) => JSON.parse(request.body).previous_sequence)).toEqual([0, 1]);
    expect(sent.map((request) => JSON.parse(request.body).event_id)).not.toContain(pending["pendingEventId"]);
    expect(await readCursor(directory)).toEqual({ version: 1, deviceId: DEVICE_ID, sequence: 2 });
  });

  it("checks consent again before retrying the same event", async () => {
    const { options, file, directory } = await signedIn();
    const { transport, sent } = recordingTransport(async () => {
      await writeFile(file, JSON.stringify({ version: 1, enabled: false }));
      throw new Error("lost");
    });
    await runSync({ ...options, transport });
    expect(sent).toHaveLength(1);
    expect((await readCursor(directory))["pendingEventId"]).toBeUndefined();
  });

  it("dates the policy check after waiting for the first upload", async () => {
    const { cli, directory } = await signedIn("2026-09-07T14:00:00.000Z");
    let clock = NOW;
    const { transport, sent } = recordingTransport(async () => {
      clock = "2026-09-07T12:01:00.000Z";
      await writeFile(path.join(directory, "detection-policy.json"), JSON.stringify({
        scanned_at: Date.parse(clock), accounts: { ...detected, CLAUDE: [] }
      }));
      throw new Error("lost");
    });
    await runCli(["sync"], { ...cli, hubTransport: transport, now: () => clock });
    expect(JSON.parse(sent[0]!.body).observed_at).toBe(NOW);
    expect(sent).toHaveLength(1);
  });

  it("saves off during a live sync and never replays its event after turning on", async () => {
    const { options, cli, directory, file } = await signedIn();
    let stopped: ReturnType<typeof runCli>;
    const { transport, sent } = recordingTransport(async () => {
      stopped = runCli(["sync", "off"], cli);
      await vi.waitFor(async () => expect(JSON.parse(await readFile(file, "utf8")).enabled).toBe(false));
      await runCli(["sync", "on"], cli);
      throw new Error("lost");
    });
    await runSync({ ...options, transport });
    expect((await stopped!).exitCode).toBe(0);
    expect(sent).toHaveLength(1);
    expect((await readCursor(directory))["pendingEventId"]).toBeUndefined();
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ enabled: true, resetDesktop: true });
  });

  async function desktopOn() {
    const machine = await signedIn();
    await writeFile(machine.file, '{"version":1,"enabled":true}');
    return machine;
  }

  it("syncs measured Amp paid use without inventing a reset", async () => {
    const { options } = await desktopOn();
    const fixture = JSON.parse(await readFile("packages/connectors/fixtures/cases/amp/paid-tier.json", "utf8"));
    const snapshots = normalizeMeters(parseAmpPayload(fixture.body, NOW)!)
      .map(row => ({ ...row, accountId: "amp", writer: "desktop" as const }));
    const { transport, sent } = recordingTransport(() => accepted(1));
    expect((await runSync({ ...options, snapshots, transport })).kind).toBe("accepted");
    expect(JSON.parse(sent[0]!.body).usage_samples).toMatchObject([
      { provider: "AMP", window_id: "TIER", usage_percent: 7.15, reset_at: null }
    ]);
  });

  it("accepts only terminal reads newer than the scan, subject to switches and user pauses", async () => {
    const { directory, options } = await desktopOn();
    await writeFile(path.join(directory, "detection-policy.json"), JSON.stringify({
      scanned_at: Date.parse(NOW) - 60_000, accounts: { ...detected, CODEX: [] }
    }));
    const login = opaqueAccountId("CODEX", "local");
    const row = usageSnapshot({ provider: "CODEX", accountId: login, writer: "cli",
      provenance: { sourceKind: "remote_api", observedVia: "remote_http" } });
    const snapshots = [row, { ...row, accountId: "old", observedAt: "2026-09-07T11:59:00.000Z" },
      { ...row, accountId: "other", writer: "desktop" as const }];
    const { transport, sent } = recordingTransport(() => accepted(1));
    const sync = () => runSync({ ...options, snapshots, transport });
    expect((await sync()).kind).toBe("accepted");
    expect(JSON.parse(sent[0]!.body).usage_samples).toEqual([expect.objectContaining({ account_id: login })]);
    await writeFile(path.join(directory, "provider-switches.json"), '["codex"]');
    expect((await sync()).kind).toBe("nothing_to_sync");
    await writeFile(path.join(directory, "provider-switches.json"), "[]");
    await writeFile(path.join(directory, "connections.json"), JSON.stringify({ version: 4, connections: [
      { id: "saved", provider_id: "codex", codex_account_id: "local", pause_reason: "paused_by_user" }
    ] }));
    expect((await sync()).kind).toBe("nothing_to_sync");
  });

  it("honours both switch files and stops sync if the second cannot be read", async () => {
    const { options, directory } = await desktopOn();
    const extra = path.join(directory, "provider-switches-extra.json");
    await writeFile(path.join(directory, "provider-switches.json"), '["claude"]');
    await writeFile(extra, '["copilot"]');
    const { transport, sent } = recordingTransport(() => accepted(1));
    const sync = () => runSync({ ...options, transport, snapshots: [usageSnapshot(), usageSnapshot({ provider: "COPILOT", meter: "CHAT" })] });
    expect((await sync()).kind).toBe("nothing_to_sync");
    await writeFile(extra, "[");
    expect((await sync()).kind).toBe("providers_unreadable");
    expect(sent).toHaveLength(0);
  });

  it("filters switched off providers, hidden meters and removed connections from usage and spend", async () => {
    const { options, directory } = await desktopOn();
    await writeFile(path.join(directory, "provider-switches.json"), '["claude","gemini_cli","codex"]');
    await writeFile(path.join(directory, "detection-policy.json"), JSON.stringify({
      scanned_at: Date.parse(NOW), accounts: detected
    }));
    await writeFile(path.join(directory, "connections.json"), JSON.stringify({ version: 4, connections: [
      { id: "paused", provider_id: "openrouter", pause_reason: "paused_by_user" },
      { id: "active", provider_id: "openrouter" }
    ] }));
    const { transport, sent } = recordingTransport(() => accepted(1));
    const snapshots = [usageSnapshot(), usageSnapshot({ provider: "CODEX" }), usageSnapshot({ provider: "GEMINI_CLI" }),
      usageSnapshot({ provider: "CURSOR", meter: "AUTO" }), usageSnapshot({ provider: "OPENROUTER", accountId: "removed" }),
      usageSnapshot({ provider: "GROK" }), usageSnapshot({ provider: "GROK", accountId: "former" }),
      spendSnapshot({ accountId: "paused" }), spendSnapshot({ accountId: "active" })];
    await runSync({ ...options, snapshots, transport });
    const envelope = JSON.parse(sent[0]!.body);
    expect(envelope.usage_samples).toEqual([expect.objectContaining({ provider: "GROK", account_id: "claude-personal" })]);
    expect(envelope.api_spend_samples).toEqual([expect.objectContaining({ account_id: "active" })]);
    await writeFile(path.join(directory, "provider-switches.json"), '["openrouter"]');
    await runSync({ ...options, snapshots: [spendSnapshot({ accountId: "active" })], transport });
    expect(sent).toHaveLength(1);
  });

  it.each(["absent", "expired", "future", "partial"])(
    "ignores %s detection evidence but still honours switches and pauses", async (state) => {
      const { options, directory } = await desktopOn();
      if (state !== "absent") {
        const scanned_at = Date.parse(NOW) + (state === "future" ? 1 : state === "expired" ? -7 * 86_400_000 : 0);
        const accounts = state === "partial" ? { CLAUDE: [] } : detected;
        await writeFile(path.join(directory, "detection-policy.json"), JSON.stringify({ scanned_at, accounts }));
      }
      await writeFile(path.join(directory, "provider-switches.json"), '["claude"]');
      await writeFile(path.join(directory, "connections.json"), JSON.stringify({ version: 4, connections: [
        { id: "paused", provider_id: "openrouter", pause_reason: "paused_by_user" }
      ] }));
      const { transport, sent } = recordingTransport(() => accepted(1));
      const snapshots = [usageSnapshot(), usageSnapshot({ provider: "GROK", accountId: "new" }),
        spendSnapshot({ accountId: "paused" }), spendSnapshot()];
      expect((await runSync({ ...options, snapshots, transport })).kind).toBe("accepted");
      const envelope = JSON.parse(sent[0]!.body);
      expect(envelope.usage_samples).toEqual([expect.objectContaining({ provider: "GROK", account_id: "new" })]);
      expect(envelope.api_spend_samples).toEqual([expect.objectContaining({ account_id: "openrouter-key" })]);
    }
  );

  it("honours the known entries of a current scan from a desktop with nine more providers", async () => {
    const { options, directory } = await desktopOn();
    const extra = Object.fromEntries(Array.from({ length: 9 }, (_, i) => ["NEW_" + i, []]));
    await writeFile(path.join(directory, "provider-switches.json"), '["new_0","grok"]');
    await writeFile(path.join(directory, "connections.json"), JSON.stringify({ version: 4, connections: [
      { id: "other", provider_id: "new_1" }, { id: "paused", provider_id: "openrouter", pause_reason: "paused_by_user" }
    ] }));
    await writeFile(path.join(directory, "detection-policy.json"), JSON.stringify({
      scanned_at: Date.parse(NOW) - 7 * 86_400_000 + 1, accounts: { ...detected, ...extra, OPENROUTER: ["paused"] }
    }));
    const { transport, sent } = recordingTransport(() => accepted(1));
    const snapshots = [usageSnapshot(), usageSnapshot({ accountId: "former" }),
      usageSnapshot({ provider: "GROK" }), spendSnapshot({ accountId: "paused" })];
    expect((await runSync({ ...options, snapshots, transport })).kind).toBe("accepted");
    const envelope = JSON.parse(sent[0]!.body);
    expect(envelope.usage_samples).toEqual([expect.objectContaining({ account_id: "claude-personal" })]);
    expect(envelope.api_spend_samples).toEqual([]);
  });

  it("an unresolved connection vouches only for its own record", async () => {
    const { options, directory } = await desktopOn();
    await writeFile(path.join(directory, "detection-policy.json"), JSON.stringify({
      scanned_at: Date.parse(NOW), accounts: { ...detected, GROK: [] }
    }));
    const row = usageSnapshot({ provider: "GROK", accountId: "grok-opaque" });
    const { transport, sent } = recordingTransport(() => accepted(1));
    expect((await runSync({ ...options, snapshots: [row], transport })).kind).toBe("nothing_to_sync");
    await writeFile(path.join(directory, "connections.json"), JSON.stringify({ version: 4, connections: [
      { id: "grok-connection", provider_id: "grok", pause_reason: null }
    ] }));
    expect((await runSync({ ...options, snapshots: [row], transport })).kind).toBe("nothing_to_sync");
    const snapshots = [row, { ...row, accountId: "grok-connection" }];
    expect((await runSync({ ...options, snapshots, transport })).kind).toBe("accepted");
    expect(JSON.parse(sent[0]!.body).usage_samples).toEqual([expect.objectContaining({ account_id: "grok-connection" })]);
  });

  it.each(["sibling", "scan", "local", "none"])("a plan pause needs a witness for upload, with %s", async witness => {
    const { directory, options } = await desktopOn();
    const login = opaqueAccountId("GROK", "fixture");
    const record = { provider_id: "grok", resolved_account_id: login };
    await writeFile(path.join(directory, "connections.json"), JSON.stringify({ version: 4, connections: [
      { ...record, id: "paused", pause_reason: "paused_by_plan" },
      ...(witness === "sibling" ? [{ ...record, id: "active" }] : [])
    ] }));
    if (witness === "scan" || witness === "local") {
      await writeFile(path.join(directory, "detection-policy.json"), JSON.stringify({
        scanned_at: Date.parse(NOW) - 60_000, accounts: { ...detected, GROK: witness === "scan" ? [login] : [] }
      }));
    }
    const row = usageSnapshot({ provider: "GROK", accountId: witness === "local" ? login : "paused" });
    const snapshots = [witness === "local" ? usageSnapshot({ ...row, writer: "cli",
      provenance: { sourceKind: "remote_api", observedVia: "remote_http" } }) : row];
    if (witness === "sibling") {
      await writeSnapshotCache(snapshots, directory);
      const cached = await readSnapshotCache(directory, undefined, [], Date.parse(NOW));
      expect(cached.ok && cached.snapshots.map(item => item.accountId)).toEqual([login]);
    }
    const { transport, sent } = recordingTransport(() => accepted(1));
    const result = await runSync({ ...options, snapshots, transport });
    expect(result.kind).toBe(witness === "none" ? "nothing_to_sync" : "accepted");
    if (witness === "none") expect(sent).toHaveLength(0);
    else expect(JSON.parse(sent[0]!.body).usage_samples).toEqual([expect.objectContaining({ account_id: login })]);
  });

  it("a Grok pause covers the record, detection and a later terminal read", async () => {
    const { options, directory, sent } = await desktopOn();
    const login = opaqueAccountId("GROK", "fixture");
    await writeFile(path.join(directory, "detection-policy.json"), JSON.stringify({
      scanned_at: Date.parse(NOW) - 60_000, accounts: { ...detected, GROK: [login] }
    }));
    const snapshots = [usageSnapshot({ provider: "GROK", accountId: "saved" }),
      usageSnapshot({ provider: "GROK", accountId: login, writer: "cli",
        provenance: { sourceKind: "remote_api", observedVia: "remote_http" } })];
    await writeFile(path.join(directory, "connections.json"), JSON.stringify({ version: 4, connections: [
      { id: "saved", provider_id: "grok", resolved_account_id: login, pause_reason: "paused_by_user" }
    ] }));
    expect((await runSync({ ...options, snapshots })).kind).toBe("nothing_to_sync");
    expect(sent).toHaveLength(0);
    await writeSnapshotCache(snapshots, directory);
    const cached = await readSnapshotCache(directory, undefined, [], Date.parse(NOW));
    expect(cached.ok && cached.snapshots).toEqual([]);
    await rm(path.join(directory, "connections.json"));
    await runSync({ ...options, snapshots: [usageSnapshot({ provider: "GROK", accountId: login })] });
    expect(JSON.parse(sent[0]!.body).usage_samples).toEqual([expect.objectContaining({ account_id: login })]);
  });

  it.each([null, "paused_by_user"])("never infers a login from a missing scan or another provider with pause %s", async pause_reason => {
    const { options, directory } = await desktopOn();
    await writeFile(path.join(directory, "connections.json"), JSON.stringify({ version: 3, connections: [
      { id: "saved", provider_id: "grok", pause_reason }
    ] }));
    const snapshots = [usageSnapshot({ provider: "GROK", accountId: "unrelated" }), usageSnapshot({ accountId: "saved" })];
    const { transport, sent } = recordingTransport(() => accepted(1));
    expect((await runSync({ ...options, snapshots, transport })).kind).toBe("accepted");
    expect(JSON.parse(sent[0]!.body).usage_samples).toEqual([expect.objectContaining({ provider: "CLAUDE", account_id: "saved" })]);
  });

  it("resolves both sides of a drift suppression before the terminal reads the cache", async () => {
    const { directory } = await desktopOn();
    const login = opaqueAccountId("CODEX", "workspace");
    await writeFile(path.join(directory, "connections.json"), JSON.stringify({ version: 4, connections: [
      { id: "saved", provider_id: "codex", codex_account_id: "workspace" }
    ] }));
    for (const [accountId, hidden] of [["saved", login], [login, "saved"]] as const) {
      await writeFile(path.join(directory, CACHE_FILE_NAME), JSON.stringify({ version: 3,
        snapshots: [usageSnapshot({ provider: "CODEX", accountId })],
        suppressions: [{ provider: "CODEX", accountId: hidden, reason: "drift", suppressedAt: NOW }]
      }));
      const result = await readSnapshotCache(directory, undefined, [], Date.parse(NOW));
      expect(result.ok && result.snapshots).toEqual([]);
    }
  });

  it("uploads the newest Codex reading per login and window under the resolved id", async () => {
    const { options, directory } = await desktopOn();
    const other = opaqueAccountId("CODEX", "workspace-2");
    await writeFile(path.join(directory, "detection-policy.json"), JSON.stringify({
      scanned_at: Date.parse(NOW), accounts: { ...detected, CODEX: [other] }
    }));
    const login = opaqueAccountId("CODEX", "workspace-1");
    const row = usageSnapshot({ provider: "CODEX", accountId: "codex-connection", value: 15 });
    const snapshots = [row, { ...row, accountId: login, value: 82, observedAt: "2026-09-07T11:59:00.000Z" },
      { ...row, accountId: login, meter: "SEVEN_DAY" }, { ...row, accountId: "former" }];
    const connect = (pause_reason: string | null) => writeFile(path.join(directory, "connections.json"), JSON.stringify({
      version: 4, connections: [{ id: "codex-connection", provider_id: "codex", codex_account_id: "workspace-1", pause_reason }]
    }));
    const { transport, sent } = recordingTransport(() => accepted(1));
    await connect(null);
    await runSync({ ...options, snapshots: [...snapshots, { ...row, accountId: other }], transport });
    const samples = JSON.parse(sent[0]!.body).usage_samples;
    expect(samples).toHaveLength(3);
    expect(samples).toEqual(expect.arrayContaining([
      expect.objectContaining({ account_id: login, meter: "FIVE_HOUR", usage_percent: 15 }),
      expect.objectContaining({ account_id: login, meter: "SEVEN_DAY" }),
      expect.objectContaining({ account_id: other, meter: "FIVE_HOUR" })
    ]));
    await connect("paused_by_user");
    expect((await runSync({ ...options, snapshots, transport })).kind).toBe("nothing_to_sync");
  });

  it("withdraws removed rows from reads and retries before the next cache write", async () => {
    const { directory, options, sent } = await desktopOn();
    const login = opaqueAccountId("GROK", "fixture");
    const snapshots = ["saved", login].map(accountId => usageSnapshot({ provider: "GROK", accountId }));
    await writeSnapshotCache([...snapshots, usageSnapshot()], directory);
    const at = Date.parse(snapshots[0]!.observedAt);
    await writeFile(path.join(directory, "removed-accounts.json"), JSON.stringify({ GROK: { saved: at, [login]: at } }));
    expect((await runSync({ ...options, snapshots })).kind).toBe("nothing_to_sync");
    expect(sent).toHaveLength(0);
    const visible = await readSnapshotCache(directory, undefined, [], Date.parse(NOW));
    expect(visible.ok && visible.snapshots.map(row => row.provider)).toEqual(["CLAUDE"]);
    await mergeSnapshotCache([usageSnapshot()], directory, Date.parse(NOW));
    expect(JSON.parse(await readFile(path.join(directory, CACHE_FILE_NAME), "utf8")).snapshots)
      .toEqual([expect.objectContaining({ provider: "CLAUDE" })]);
    const poll = path.join(directory, AUTHORITATIVE_CACHE_FILE_NAME);
    await writeFile(poll, JSON.stringify({ version: 3, snapshots }));
    await pruneSnapshotCache(directory, Date.parse(NOW));
    expect(JSON.parse(await readFile(poll, "utf8")).snapshots).toEqual([]);
    const fresh = { ...snapshots[1]!, observedAt: new Date(at + 1).toISOString() };
    const merged = await mergeSnapshotCache([...snapshots, fresh], directory, Date.parse(NOW));
    expect(merged.merged.filter(row => row.provider === "GROK")).toEqual([fresh]);
    const after = await readSnapshotCache(directory, undefined, [], Date.parse(NOW));
    expect(after.ok && after.snapshots.filter(row => row.provider === "GROK")).toEqual([fresh]);
    const { transport, sent: uploads } = recordingTransport(() => accepted(1));
    const invalid = { ...fresh, observedAt: "invalid" };
    expect((await runSync({ ...options, snapshots: [invalid], transport })).kind).toBe("nothing_to_sync");
    await runSync({ ...options, snapshots: [...snapshots, fresh], transport });
    expect(JSON.parse(uploads[0]!.body).usage_samples).toEqual([
      expect.objectContaining({ account_id: login, observed_at: fresh.observedAt })
    ]);
  });

  it.each(["broken", "future", "unreadable"])("draws cached rows but refuses uploads with %s connections", async kind => {
    const { options, directory, sent } = await desktopOn();
    const target = path.join(directory, "connections.json");
    if (kind === "unreadable") await mkdir(target);
    else await writeFile(target, kind === "future" ? '{"version":99,"connections":[]}' : "{");
    expect((await runSync(options)).kind).toBe("providers_unreadable");
    expect(sent).toHaveLength(0);
    const cached = await readSnapshotCache(directory, undefined, [], Date.parse(NOW));
    expect(cached.ok && cached.snapshots).toEqual(options.snapshots);
    const update = usageSnapshot({ value: 12, observedAt: NOW });
    expect((await mergeSnapshotCache([update], directory, Date.parse(NOW))).merged).toEqual([update]);
    await writeFile(path.join(directory, "removed-accounts.json"), JSON.stringify({CLAUDE: {"claude-personal": Date.parse(NOW)}}));
    expect(await readSnapshotCache(directory, undefined, [], Date.parse(NOW))).toMatchObject({ ok: true, snapshots: [] });
    expect((await mergeSnapshotCache([update], directory, Date.parse(NOW))).merged).toEqual([]);
  });

  it("keeps valid removals when a sibling timestamp or provider is malformed", async () => {
    const { directory, options, sent } = await desktopOn();
    await writeFile(path.join(directory, "removed-accounts.json"), JSON.stringify({
      CLAUDE: { "claude-personal": Date.parse(NOW), broken: -1 }, GROK: { login: -1 }, KIMI: []
    }));
    expect((await runSync(options)).kind).toBe("nothing_to_sync");
    expect(sent).toHaveLength(0);
    expect(await readSnapshotCache(directory, undefined, [], Date.parse(NOW))).toMatchObject({ ok: true, snapshots: [] });
    await writeSnapshotCache(options.snapshots, directory);
    expect(JSON.parse(await readFile(path.join(directory, CACHE_FILE_NAME), "utf8")).snapshots).toEqual([]);
  });

  it.each(["{", '{"GROK":[false]}', '{"GROK":{"login":-1}}'])("ignores malformed removals %s", async text => {
    const { directory, options } = await desktopOn();
    await writeFile(path.join(directory, "removed-accounts.json"), text);
    const { transport } = recordingTransport(() => accepted(1));
    expect((await runSync({ ...options, transport })).kind).toBe("accepted");
    expect(await readSnapshotCache(directory, undefined, [], Date.parse(NOW))).toMatchObject({ ok: true, snapshots: options.snapshots });
    await writeSnapshotCache([usageSnapshot({ value: 12 })], directory);
    expect(await readSnapshotCache(directory, undefined, [], Date.parse(NOW))).toMatchObject({ snapshots: [{ value: 12 }] });
  });

  it("refuses a write while removals cannot be opened and recovers on retry", async () => {
    const { directory, options } = await desktopOn();
    const file = path.join(directory, "removed-accounts.json");
    await mkdir(file);
    expect((await runSync(options)).kind).toBe("providers_unreadable");
    await expect(writeSnapshotCache([], directory)).rejects.toThrow("Unreadable account removals");
    await rm(file, { recursive: true });
    expect(await readSnapshotCache(directory, undefined, [], Date.parse(NOW))).toMatchObject({ snapshots: options.snapshots });
    await writeSnapshotCache([], directory);
  });

  it("skips the prune lock until a row or removal entry would go", async () => {
    const { directory } = await desktopOn();
    const file = path.join(directory, "removed-accounts.json");
    const now = Date.parse(NOW);
    const recent = { CLAUDE: { "claude-personal": now - 60_000 } };
    await writeFile(file, JSON.stringify(recent));
    flushed.mockClear();
    expect(await pruneSnapshotCache(directory, now)).toBe(0);
    expect(flushed).not.toHaveBeenCalled();
    await writeFile(file, JSON.stringify({ ...recent, GROK: { former: now - 7 * 86_400_000 - 1 } }));
    await pruneSnapshotCache(directory, now);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(recent);
    expect(await readSnapshotCache(directory, undefined, [], Date.parse(NOW))).toMatchObject({ snapshots: [{ provider: "CLAUDE" }] });
  });

  it("never treats a broken provider list as unrestricted", async () => {
    const { options, directory, sent } = await desktopOn();
    for (const file of ["detection-policy.json", "provider-switches.json", "connections.json"]) {
      const target = path.join(directory, file);
      await writeFile(target, "{");
      expect((await runSync(options)).kind).toBe("providers_unreadable");
      await rm(target);
    }
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["provider-switches.json", [false]],
    ["connections.json", { version: 4, connections: [{ provider_id: "other", id: 1 }] }],
    ["connections.json", { version: 4, connections: [{ provider_id: "grok", id: "saved", resolved_account_id: "wrong" }] }],
    ["detection-policy.json", { scanned_at: 0, accounts: { ...detected, CLAUDE: "wrong" } }]
  ] as const)("blocks malformed settings in %s", async (file, contents) => {
    const { options, directory, sent } = await desktopOn();
    await writeFile(path.join(directory, file), JSON.stringify(contents));
    expect((await runSync(options)).kind).toBe("providers_unreadable");
    expect(sent).toHaveLength(0);
  });
});

describe("runSync", () => {
  it("reports nothing to sync when the cache has no qualifying row", async () => {
    const { transport } = recordingTransport(() => accepted(1));
    const result = await runSync({
      directory: await temporaryDirectory("openlimiter-sync-"),
      environment: CONFIGURED,
      transport,
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: []
    });
    expect(result).toEqual({ kind: "nothing_to_sync" });
  });

  it("accepts a first upload at sequence one, and settles the cursor", async () => {
    const directory = await temporaryDirectory("openlimiter-sync-");
    const { transport, sent } = recordingTransport(() => accepted(1, "pro"));
    const result = await runSync({
      directory,
      environment: CONFIGURED,
      transport,
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot()]
    });
    expect(result).toEqual({ kind: "accepted", sent: 1, rows: 1, tier: "pro" });
    const envelope = JSON.parse(sent[0]?.body ?? "{}") as { previous_sequence: number; sequence: number };
    expect(envelope.previous_sequence).toBe(0);
    expect(envelope.sequence).toBe(1);
    expect((await readCursor(directory))["sequence"]).toBe(1);
  });

  it.each([
    ["an old server that counts nothing", {}, { rows: 1 }],
    ["everything kept", { usage_rows: 1, api_spend_rows: 0 }, { rows: 1 }],
    ["a spending row left out", { usage_rows: 1, api_spend_rows: 0, skipped: { source_not_enabled: 1 } },
      { rows: 1, skipped: { source_not_enabled: 1 } }],
    ["reasons without counts", { skipped: { api_spend_disabled: 1 } }, { rows: 0, skipped: { api_spend_disabled: 1 } }],
    ["counts and reasons it cannot read", { usage_rows: "1", api_spend_rows: -1, skipped: { "x\u001b[31m": 1, duplicate_spend: 0, late: "2" } }, { rows: 1 }]
  ] as const)("reports what the server stored: %s", async (_name, answer, expected) => {
    const { transport } = recordingTransport(() => ({
      status: 200, body: JSON.stringify({ accepted: true, sequence: 1, tier: "pro", ...answer })
    }));
    const result = await runSync({
      directory: await temporaryDirectory("openlimiter-sync-"), environment: CONFIGURED, transport,
      now: NOW, token: TOKEN, deviceId: DEVICE_ID, snapshots: [usageSnapshot()]
    });
    expect(result).toEqual({ kind: "accepted", tier: "pro", sent: 1, ...expected });
  });

  it.each([0, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"])(
    "rejects an accepted reply sequence that is not the safe envelope sequence: %s",
    async (replySequence) => {
      const directory = await temporaryDirectory("openlimiter-sync-");
      const { transport } = recordingTransport(() => ({
        status: 200,
        body: JSON.stringify({ accepted: true, sequence: replySequence })
      }));
      const result = await runSync({
        directory,
        environment: CONFIGURED,
        transport,
        now: NOW,
        token: TOKEN,
        deviceId: DEVICE_ID,
        snapshots: [usageSnapshot()]
      });
      expect(result).toEqual({ kind: "sequence_mismatch" });
      expect((await readCursor(directory))["sequence"]).toBe(0);
    }
  );

  it("rejects a conflict sequence below the stored cursor without regressing it", async () => {
    const directory = await temporaryDirectory("openlimiter-sync-");
    await runSync({
      directory,
      environment: CONFIGURED,
      transport: async () => accepted(1),
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot()]
    });
    const result = await runSync({
      directory,
      environment: CONFIGURED,
      transport: async () => ({ status: 409, body: JSON.stringify({ current_sequence: 0 }) }),
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot({ value: 55 })]
    });
    expect(result).toEqual({ kind: "sequence_mismatch" });
    expect((await readCursor(directory))["sequence"]).toBe(1);
  });

  it("resends the identical envelope, under the same event id, when the reply never arrives", async () => {
    const directory = await temporaryDirectory("openlimiter-sync-");
    const alwaysUnavailable: HubTransport = async () => {
      throw new Error("offline");
    };
    const firstRun = await runSync({
      directory,
      environment: CONFIGURED,
      transport: alwaysUnavailable,
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot()]
    });
    expect(firstRun).toEqual({ kind: "unavailable" });
    const pendingEventId = (await readCursor(directory))["pendingEventId"];
    expect(typeof pendingEventId).toBe("string");

    const { transport, sent } = recordingTransport(() => accepted(1));
    const secondRun = await runSync({
      directory,
      environment: CONFIGURED,
      transport,
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot()]
    });
    expect(secondRun.kind).toBe("accepted");
    const envelope = JSON.parse(sent[0]?.body ?? "{}") as { event_id: string; previous_sequence: number };
    expect(envelope.event_id).toBe(pendingEventId);
    expect(envelope.previous_sequence).toBe(0);
  });

  it("mints a fresh event id once the readings have moved on from the pending upload", async () => {
    const directory = await temporaryDirectory("openlimiter-sync-");
    const alwaysUnavailable: HubTransport = async () => {
      throw new Error("offline");
    };
    await runSync({
      directory,
      environment: CONFIGURED,
      transport: alwaysUnavailable,
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot({ value: 27.5 })]
    });
    const pendingEventId = (await readCursor(directory))["pendingEventId"];

    const { transport, sent } = recordingTransport(() => accepted(1));
    await runSync({
      directory,
      environment: CONFIGURED,
      transport,
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot({ value: 55 })]
    });
    const envelope = JSON.parse(sent[0]?.body ?? "{}") as { event_id: string };
    expect(envelope.event_id).not.toBe(pendingEventId);
  });

  it("adopts the hub's own sequence on a conflict, and retries once to land it", async () => {
    const directory = await temporaryDirectory("openlimiter-sync-");
    const { transport, sent } = recordingTransport((_request, call) =>
      call === 1
        ? { status: 409, body: JSON.stringify({ current_sequence: 5 }) }
        : accepted(6)
    );
    const result = await runSync({
      directory,
      environment: CONFIGURED,
      transport,
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot()]
    });
    expect(result).toEqual({ kind: "accepted", sent: 1, rows: 1, tier: "free" });
    expect(sent).toHaveLength(2);
    const retried = JSON.parse(sent[1]?.body ?? "{}") as { previous_sequence: number };
    expect(retried.previous_sequence).toBe(5);
    expect((await readCursor(directory))["sequence"]).toBe(6);
  });

  it("clears nothing itself on a 401, and hands the caller a revoked outcome", async () => {
    const { transport } = recordingTransport(() => ({ status: 401, body: "" }));
    const result = await runSync({
      directory: await temporaryDirectory("openlimiter-sync-"),
      environment: CONFIGURED,
      transport,
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot()]
    });
    expect(result).toEqual({ kind: "revoked" });
  });

  it("rejects and settles the cursor on an ordinary refusal", async () => {
    const directory = await temporaryDirectory("openlimiter-sync-");
    const { transport } = recordingTransport(() => ({ status: 400, body: "" }));
    const result = await runSync({
      directory,
      environment: CONFIGURED,
      transport,
      now: NOW,
      token: TOKEN,
      deviceId: DEVICE_ID,
      snapshots: [usageSnapshot()]
    });
    expect(result).toEqual({ kind: "rejected" });
    expect((await readCursor(directory))["sequence"]).toBe(0);
  });
});
