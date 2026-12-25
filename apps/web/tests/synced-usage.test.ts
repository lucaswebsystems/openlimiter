import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FunctionsFetchError, FunctionsHttpError } from "@supabase/functions-js";
import type { SupabaseClient } from "@/lib/account-sdk";
import {
  apiSpendOf,
  groupLatestSyncedUsage,
  readSyncedApiSpend,
  readSyncedUsage,
  syncedPeriodOf,
} from "@/lib/synced-usage";

/**
 * What the hub reads back after a device syncs.
 *
 * The rows here are not invented. They are the shared envelope the desktop
 * uploads, at packages/core/fixtures/sync-envelope-v2.json, turned into the
 * shape the owner scoped read function answers with. The same file is
 * asserted by a Rust test in the desktop and by a Deno test on the server, so
 * a field renamed anywhere fails a test in three places instead of quietly
 * emptying somebody's dashboard.
 */
const FIXTURE = JSON.parse(
  readFileSync(
    resolve(process.cwd(), "../../packages/core/fixtures/sync-envelope-v2.json"),
    "utf8",
  ),
) as {
  device_id: string;
  client_version: string;
  usage_samples: Array<{
    account_id: string;
    provider: string;
    window_id: string;
    usage_percent: number;
    reset_at: string | null;
    observed_at: string;
    stale: boolean;
  }>;
};

/** The fixture as pro-service's read_usage action answers it. */
function usageRows() {
  return FIXTURE.usage_samples.map((sample) => ({
    device_id: FIXTURE.device_id,
    device_label: "This machine",
    provider: sample.provider,
    account_id: sample.account_id,
    window_id: sample.window_id,
    used_percent: sample.usage_percent,
    resets_at: sample.reset_at,
    observed_at: sample.observed_at,
    stale: sample.stale,
    client_version: FIXTURE.client_version,
  }));
}

it("only a newer visible reading of the same meter can retire the weekly reading", () => {
  const now = Date.now();
  const old = { ...usageRows()[0], provider: "CODEX", window_id: "SEVEN_DAY", resets_at: null,
    account_id: "4689d36f-392f-4f27-9a6b-a54dc8c36565", observed_at: new Date(now - 60_000).toISOString() };
  const current = { ...old, account_id: "codex-0123456789abcdef12345678", client_version: "3.0.0",
    observed_at: new Date(now - 30_000).toISOString() };
  for (const change of [{ window_id: "FIVE_HOUR" }, { resets_at: new Date(now - 1).toISOString() },
    { observed_at: new Date(now + 60_000).toISOString() }, { observed_at: old.observed_at }]) {
    expect(groupLatestSyncedUsage([old, { ...current, ...change }]).map(row => row.accountId), JSON.stringify(change))
      .toContain(old.account_id);
  }
  expect(groupLatestSyncedUsage([old, current]).map(row => row.accountId)).toEqual([current.account_id]);
});

it("retires saved UUID rows only after the same device reports a resolved account", ({ onTestFinished }) => {
  vi.setSystemTime(new Date("2026-09-02T12:01:00Z"));
  onTestFinished(() => { vi.useRealTimers(); });
  const old = { ...usageRows()[0], provider: "GROK", window_id: "MONTHLY",
    account_id: "4689d36f-392f-4f27-9a6b-a54dc8c36565", observed_at: "2026-09-01T12:00:00Z" };
  const current = { ...old, account_id: "grok-0123456789abcdef12345678", client_version: "3.0.0", observed_at: "2026-09-02T12:00:00Z" };
  expect(groupLatestSyncedUsage([old, current]).map(row => row.accountId)).toEqual([current.account_id]);
  expect(groupLatestSyncedUsage([old])).toHaveLength(1);
  for (const [minor, last] of [[0, 4], [1, 14]]) {
    for (let patch = 0; patch <= last; patch++) {
      const client_version = `2.${minor}.${patch}`;
      expect(groupLatestSyncedUsage([old, { ...current, client_version }]), client_version).toHaveLength(2);
    }
  }
  expect(groupLatestSyncedUsage([old, { ...current, device_id: undefined }])).toHaveLength(2);
  expect(groupLatestSyncedUsage([old, { ...current, device_id: "another-device" }])).toHaveLength(2);
  expect(groupLatestSyncedUsage([old, { ...current, observed_at: "2026-08-01T12:00:00Z" }])).toHaveLength(2);
  expect(groupLatestSyncedUsage([current, { ...current, account_id: "grok-9876543210abcdef12345678" }])).toHaveLength(2);
  expect(groupLatestSyncedUsage([old, current].map(row => ({ ...row, provider: "OPENROUTER" })))).toHaveLength(2);
});

const SPEND_ROWS = [
  {
    device_id: "9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46",
    provider: "OPENROUTER",
    account_id: "openrouter-personal",
    currency: "PROVIDER_USD",
    amount_minor: 4090,
    period_start: "2026-09-01T00:00:00.000Z",
    period_end: "2026-09-07T12:00:00.000Z",
    observed_at: "2026-09-07T12:00:00.000Z",
  },
];

function clientWith(options: {
  usage?: unknown;
  spend?: unknown;
  usageError?: unknown;
  session?: unknown;
  sessionError?: unknown;
}): SupabaseClient {
  return {
    auth: {
      getSession: async () => ({
        data: { session: options.session === undefined ? { user: { id: "u" } } : options.session },
        error: options.sessionError ?? null,
      }),
    },
    functions: {
      invoke: vi.fn(async (name: string, request: { body: { action: string } }) => {
        if (name === "pro-service" && request.body.action === "read_usage") {
          return { data: { rows: options.usage ?? [] }, error: options.usageError ?? null };
        }
        if (name === "pro-service" && request.body.action === "read_api_spend") {
          return { data: { rows: options.spend ?? [] }, error: null };
        }
        throw new Error(`no such function or action: ${name}, ${request.body.action}`);
      }),
    },
  } as unknown as SupabaseClient;
}

describe.each([
  { action: "read_usage", read: readSyncedUsage, empty: { ok: true, providers: [] } },
  { action: "read_api_spend", read: readSyncedApiSpend, empty: { ok: true, sources: [] } },
])("$action transport", ({ action, read, empty }) => {
  it("invokes pro-service using the session client and the requested action", async () => {
    const client = clientWith({});
    expect(await read(client)).toEqual(empty);
    expect(client.functions.invoke).toHaveBeenCalledExactlyOnceWith("pro-service", {
      body: { action },
    });
  });

  it("does not invoke the service when signed out", async () => {
    const client = clientWith({ session: null });
    expect(await read(client)).toEqual({ ok: false, reason: "signed_out" });
    expect(client.functions.invoke).not.toHaveBeenCalled();
  });

  it("does not invoke the service when the session cannot be read", async () => {
    const client = clientWith({ sessionError: new Error("session unavailable") });
    expect(await read(client)).toEqual({ ok: false, reason: "unavailable" });
    expect(client.functions.invoke).not.toHaveBeenCalled();
  });

  it.each([
    [401, "unauthorized"],
    [403, "unavailable"],
    [503, "unavailable"],
    [500, "unavailable"],
    [429, "unavailable"],
  ])("maps HTTP %s to %s", async (status, reason) => {
    const client = clientWith({});
    vi.mocked(client.functions.invoke).mockResolvedValue({
      data: null,
      error: new FunctionsHttpError(new Response(null, { status: Number(status) })),
    });
    expect(await read(client)).toEqual({ ok: false, reason });
  });

  it("maps a returned network error to unavailable", async () => {
    const client = clientWith({});
    vi.mocked(client.functions.invoke).mockResolvedValue({
      data: null,
      error: new FunctionsFetchError(new TypeError("Failed to fetch")),
    });
    expect(await read(client)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("maps a rejected invocation to unavailable", async () => {
    const client = clientWith({});
    vi.mocked(client.functions.invoke).mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await read(client)).toEqual({ ok: false, reason: "unavailable" });
  });

  it.each([null, undefined, [], {}, { rows: null }, { rows: "invalid" }])(
    "rejects a malformed response %j",
    async (data) => {
      const client = clientWith({});
      vi.mocked(client.functions.invoke).mockResolvedValue({ data, error: null });
      expect(await read(client)).toEqual({ ok: false, reason: "unavailable" });
    },
  );
});

describe("the read path", () => {
  it("answers with the rows the account's own function returned", async () => {
    /* The client has no table or RPC reader, so reads must use the hosted
       service with the signed in session. */
    const result = await readSyncedUsage(clientWith({ usage: usageRows() }));
    expect(result).toEqual({
      ok: true,
      providers: [
        {
          provider: "CLAUDE",
          accountId: "claude-personal",
          accountLabel: null,
          windows: [
            {
              windowName: "FIVE_HOUR",
              percentage: 27.5,
              resetAt: "2026-09-07T14:00:00.000Z",
              observedAt: "2026-09-07T11:59:30.000Z",
              stale: false,
            },
            {
              windowName: "SEVEN_DAY_FABLE",
              percentage: 62.5,
              resetAt: "2026-09-11T09:00:00.000Z",
              observedAt: "2026-09-07T11:59:30.000Z",
              stale: false,
            },
          ],
        },
        {
          provider: "CODEX",
          accountId: "codex-personal",
          accountLabel: null,
          windows: [
            {
              windowName: "PRIMARY_WINDOW",
              percentage: 98,
              resetAt: "2026-09-12T03:00:00.000Z",
              observedAt: "2026-09-07T11:58:00.000Z",
              stale: true,
            },
          ],
        },
      ],
    });
  });

  it("says why it has nothing rather than showing an empty account", async () => {
    expect(await readSyncedUsage(null)).toEqual({ ok: false, reason: "unconfigured" });
    expect(await readSyncedUsage(clientWith({ session: null }))).toEqual({
      ok: false,
      reason: "signed_out",
    });
    expect(await readSyncedUsage(clientWith({ usageError: { message: "denied" } }))).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(await readSyncedUsage(clientWith({ sessionError: { message: "broken" } }))).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("gives a model scoped window a row of its own", async () => {
    /* The Claude weekly window and the model scoped weekly window are two
       readings of two different allowances. A hub that folded them into one
       row would show a person one bar where they have three, which is the
       whole reason the meter carries the window's own name. */
    const result = await readSyncedUsage(clientWith({ usage: usageRows() }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const claude = result.providers.find((provider) => provider.provider === "CLAUDE");
    expect(claude?.accountId).toBe("claude-personal");
    expect(claude?.accountLabel).toBeNull();
    expect(claude?.windows.map((window) => window.windowName)).toEqual([
      "FIVE_HOUR",
      "SEVEN_DAY_FABLE",
    ]);
    const fable = claude?.windows.find((window) => window.windowName === "SEVEN_DAY_FABLE");
    expect(fable?.percentage).toBe(62.5);
    expect(fable?.resetAt).toBe("2026-09-11T09:00:00.000Z");
    expect(fable?.stale).toBe(false);

    /* Two providers, each with its own account label. */
    expect(result.providers.map((provider) => provider.provider)).toEqual(["CLAUDE", "CODEX"]);
    const codex = result.providers.find((provider) => provider.provider === "CODEX");
    expect(codex?.windows).toHaveLength(1);
    expect(codex?.windows[0].stale).toBe(true);
  });

  it("drops a row it cannot trust instead of drawing it", () => {
    const rows = usageRows();
    const grouped = groupLatestSyncedUsage([
      ...rows,
      { ...rows[0], provider: "not a provider code" },
      { ...rows[0], account_id: "Not An Account" },
      { ...rows[0], window_id: "lower case" },
      { ...rows[0], used_percent: 140 },
      { ...rows[0], observed_at: "whenever" },
      { ...rows[0], resets_at: "whenever" },
      null,
      "a string",
    ]);
    expect(grouped.flatMap((provider) => provider.windows)).toHaveLength(3);
  });

  it.each([null, undefined])("drops an unavailable percentage %s instead of fabricating zero", (used_percent) => {
    expect(groupLatestSyncedUsage([
      { ...usageRows()[0], used_percent, availability: "rate_limited" },
    ])).toEqual([]);
  });

  it("keeps a genuine zero percentage", () => {
    const grouped = groupLatestSyncedUsage([{ ...usageRows()[0], used_percent: 0 }]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].windows).toHaveLength(1);
    expect(grouped[0].windows[0].percentage).toBe(0);
  });

  it("keeps a synced OpenRouter balance as money and rejects ambiguous percentage rows", () => {
    const base = usageRows()[0];
    const grouped = groupLatestSyncedUsage([
      { ...base, provider: "OPENROUTER", window_id: "CREDITS", used_percent: 38.3 },
      { ...base, provider: "OPENROUTER", window_id: "ACCOUNT_BALANCE", used_percent: 38.3 },
      {
        ...base,
        provider: "OPENROUTER",
        window_id: "ACCOUNT_BALANCE",
        used_percent: null,
        amount: 12.34,
        currency: "USD",
      },
    ]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].windows).toEqual([expect.objectContaining({
      windowName: "ACCOUNT_BALANCE",
      percentage: null,
      amount: 12.34,
      currency: "USD",
      kind: "money_balance",
    })]);
  });

  it("keeps every balance a tool states in money, zero included, and nothing without its currency", () => {
    const base = usageRows()[0];
    const money = (provider: string, amount: number) => ({
      ...base, provider, account_id: provider.toLowerCase() + "-personal", window_id: "BALANCE",
      used_percent: null, amount, currency: "USD",
    });
    const grouped = groupLatestSyncedUsage([
      money("COPILOT", 42),
      { ...money("CRUSH", 3), window_id: "OTHER" },
      money("HERMES", 0),
      money("COMMANDCODE", 15),
      money("CRUSH", 18.25),
      { ...money("CRUSH", 3), window_id: "OTHER", currency: undefined },
      { ...money("CRUSH", 3), window_id: "BIG", amount: 2_000_000 },
    ]);
    expect(grouped.flatMap((provider) => provider.windows.map((window) =>
      [provider.provider, window.windowName, window.amount, window.currency, window.kind])).sort())
      .toEqual([
        ["COMMANDCODE", "BALANCE", 15, "USD", "money_balance"],
        ["CRUSH", "BALANCE", 18.25, "USD", "money_balance"],
        ["HERMES", "BALANCE", 0, "USD", "money_balance"],
      ]);
  });

  it("keeps the newest reading of a window when a device sent two", () => {
    const [first] = usageRows();
    const older = { ...first, used_percent: 9, observed_at: "2026-09-07T10:00:00.000Z" };
    const grouped = groupLatestSyncedUsage([older, first]);
    expect(grouped[0].windows[0].percentage).toBe(first.used_percent);
  });
});

describe("the spend read path", () => {
  it.each([null, true, false, "", "   "])("28: rejects missing minor units %s", (amount_minor) => {
    expect(apiSpendOf({ ...SPEND_ROWS[0], amount_minor })).toBeNull();
  });
  it("keeps money in its minor unit and its own currency", async () => {
    const result = await readSyncedApiSpend(clientWith({ spend: SPEND_ROWS }));
    expect(result).toEqual({
      ok: true,
      sources: [
        {
          provider: "OPENROUTER",
          accountId: "openrouter-personal",
          accountLabel: null,
          currency: "USD",
          amountMinor: 4090,
          periodStart: "2026-09-01T00:00:00.000Z",
          periodEnd: "2026-09-07T12:00:00.000Z",
          observedAt: "2026-09-07T12:00:00.000Z",
        },
      ],
    });
  });

  it("canonicalises provider currency sources and keeps plain ISO currencies", () => {
    expect(apiSpendOf({ ...SPEND_ROWS[0], currency: "PROVIDER_USD" })?.currency).toBe("USD");
    expect(apiSpendOf({ ...SPEND_ROWS[0], currency: "USD" })?.currency).toBe("USD");
    expect(apiSpendOf({ ...SPEND_ROWS[0], currency: "PROVIDER_DOLLARS" })).toBeNull();
  });

  it("renders half open periods with an exclusive end", () => {
    expect(syncedPeriodOf("2026-09-01T00:00:00.000Z", "2026-09-08T00:00:00.000Z")).toEqual({
      start: "2026-09-01",
      end: "2026-09-07",
      mode: "through",
    });
    expect(syncedPeriodOf("2026-09-01T00:00:00.000Z", "2026-09-07T12:00:00.000Z")).toEqual({
      start: "2026-09-01",
      end: "2026-09-07",
      mode: "upTo",
    });
  });

  it("refuses a fractional amount, a bad currency and a period that runs backwards", () => {
    const [row] = SPEND_ROWS;
    expect(apiSpendOf({ ...row, amount_minor: 40.9 })).toBeNull();
    expect(apiSpendOf({ ...row, currency: "dollars" })).toBeNull();
    expect(apiSpendOf({ ...row, period_end: row.period_start })).toBeNull();
    expect(apiSpendOf(null)).toBeNull();
  });

  it("says why it has nothing rather than showing a zero", async () => {
    expect(await readSyncedApiSpend(null)).toEqual({ ok: false, reason: "unconfigured" });
    expect(await readSyncedApiSpend(clientWith({ session: null }))).toEqual({
      ok: false,
      reason: "signed_out",
    });
  });
});
