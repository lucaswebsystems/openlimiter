import type { AuthChangeEvent, Session, SupabaseClient } from "@/lib/account-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAccountSessionRuntime, type AccountSessionRuntime } from "@/lib/session-runtime";
import { saveAccountBars, WEB_SYNC_KEY } from "@/lib/account-bars";

const fixture = vi.hoisted(() => ({
  create: vi.fn(), usage: vi.fn(), spend: vi.fn(), cloud: vi.fn(), plan: vi.fn(),
  move: vi.fn(), stop: vi.fn(), resume: vi.fn(), cleanup: vi.fn(),
}));
vi.mock("@/lib/account-client", async (original) => ({
  ...await original<typeof import("@/lib/account-client")>(),
  createAccountClient: fixture.create, applyKeepSignedIn: fixture.move,
  stopAccountClient: fixture.stop, resumeAccountClient: fixture.resume, pendingAccountCleanup: fixture.cleanup,
}));
vi.mock("@/lib/synced-usage", () => ({ readSyncedUsage: fixture.usage, readSyncedApiSpend: fixture.spend }));
vi.mock("@/lib/cloud-meter", () => ({ listCloudKeys: fixture.cloud }));
vi.mock("@/lib/pro", async (original) => ({ ...await original<typeof import("@/lib/pro")>(), SUPABASE_URL: "https://app.test", readProAccount: fixture.plan }));

const account = (id: string) => ({ user: { id } }) as Session;
const drain = async () => { for (let n = 0; n < 40; n++) await Promise.resolve(); };
let runtime: AccountSessionRuntime;
let auth: (event: AuthChangeEvent, session: Session | null) => void;
let initial: Session | null;
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  initial = account("first");
  fixture.create.mockImplementation(() => ({ auth: {
    getSession: async () => ({ data: { session: initial } }),
    onAuthStateChange: (listener: typeof auth) => { auth = listener; return { data: { subscription: { unsubscribe: vi.fn() } } }; },
    signOut: async () => ({ error: null }),
  } }) as unknown as SupabaseClient);
  fixture.usage.mockResolvedValue({ ok: true, providers: [] });
  fixture.spend.mockResolvedValue({ ok: true, sources: [] });
  fixture.cloud.mockResolvedValue({ ok: true, value: [] });
  fixture.plan.mockResolvedValue({ ok: true, value: { entitlement: null } });
  fixture.stop.mockResolvedValue(undefined);
  fixture.resume.mockResolvedValue(undefined);
  fixture.move.mockReturnValue(true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
  runtime = createAccountSessionRuntime();
});
afterEach(() => { runtime.stop(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each(["logout", "switch", "refusal", "signed out"])("erases the last dashboard readings on %s", async (action) => {
  localStorage.setItem("sb-app-auth-token", JSON.stringify({ user: { id: "first" }, access_token: "access", refresh_token: "refresh" }));
  fixture.usage.mockResolvedValue({ ok: true, providers: [{
    provider: "CODEX", accountId: "codex", accountLabel: null, windows: [{
      windowName: "FIVE_HOUR", percentage: 42, resetAt: null, observedAt: new Date().toISOString(), stale: false,
    }],
  }] });
  runtime.start();
  await drain();
  const key = "openlimiter-app-live";
  expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({
    owner: "first", snapshots: [expect.objectContaining({ value: 42 })],
  });
  fixture.usage.mockResolvedValue({ ok: false, reason: "signed_out" });
  if (action === "logout") await runtime.logout();
  if (action === "switch") auth("SIGNED_IN", account("second"));
  if (action === "refusal") await runtime.refresh();
  if (action === "signed out") auth("SIGNED_OUT", null);
  expect(localStorage.getItem(key)).toBeNull();
  expect(runtime.current().live).toEqual([]);
});

it("leaves no readings behind on a computer that is not kept signed in", async () => {
  localStorage.setItem("openlimiter-keep-signed-in", "false");
  sessionStorage.setItem("sb-app-auth-token", JSON.stringify({ user: { id: "first" }, access_token: "access", refresh_token: "refresh" }));
  fixture.usage.mockResolvedValue({ ok: true, providers: [{
    provider: "CODEX", accountId: "codex", accountLabel: null, windows: [{
      windowName: "FIVE_HOUR", percentage: 42, resetAt: null, observedAt: new Date().toISOString(), stale: false,
    }],
  }] });
  runtime.start();
  await drain();
  expect(runtime.current().syncedUsage?.ok).toBe(true);
  expect(localStorage.getItem("openlimiter-app-live")).toBeNull();
});

it.each([{ document: { owner: "previous", snapshots: [] } }, { document: [] }])(
  "discards a mismatched or unowned cache on discovery, even offline %j", async ({ document }) => {
    localStorage.setItem("sb-app-auth-token", JSON.stringify({ user: { id: "first" }, access_token: "access", refresh_token: "refresh" }));
    localStorage.setItem("openlimiter-app-live", JSON.stringify(document));
    fixture.usage.mockResolvedValue({ ok: false, reason: "unavailable" });
    runtime.start();
    await drain();
    expect(localStorage.getItem("openlimiter-app-live")).toBeNull();
  },
);

it.each([{ ok: true, providers: [] }, { ok: false, reason: "signed_out" }])(
  "applies the quota answer %j without waiting for spend or cloud", async answer => {
    localStorage.setItem("sb-app-auth-token", JSON.stringify({ user: { id: "first" }, access_token: "access", refresh_token: "refresh" }));
    localStorage.setItem("openlimiter-app-live", JSON.stringify({ owner: "first", snapshots: [] }));
    fixture.spend.mockReturnValue(new Promise(() => {}));
    fixture.cloud.mockReturnValue(new Promise(() => {}));
    fixture.usage.mockResolvedValue(answer);
    runtime.start();
    await drain();
    expect(runtime.current().syncedUsage).toEqual(answer);
    expect(localStorage.getItem("openlimiter-app-live")).toBeNull();
  },
);

it("asks once for each thing when a signed in person opens the app", async () => {
  fixture.plan.mockImplementation(() => new Promise((resolve) => { setTimeout(() => resolve({ ok: true, value: { entitlement: null } }), 5); }));
  runtime.start();
  await drain();
  // The auth client says it a second time once it has looked at the stored session.
  auth("SIGNED_IN", account("first"));
  await vi.advanceTimersByTimeAsync(10);
  expect([fixture.usage, fixture.spend, fixture.cloud, fixture.plan].map((ask) => ask.mock.calls.length)).toEqual([1, 1, 1, 1]);
  // Coming back to the tab later may ask for the plan again.
  auth("SIGNED_IN", account("first"));
  await vi.advanceTimersByTimeAsync(10);
  expect(fixture.plan).toHaveBeenCalledTimes(2);
});

it("asks for no cloud meters before somebody is signed in", async () => {
  initial = null;
  runtime.start();
  await drain();
  expect(fixture.cloud).not.toHaveBeenCalled();
  auth("SIGNED_IN", account("first"));
  await drain();
  expect(fixture.cloud).toHaveBeenCalledTimes(1);
});

it("reads immediately after signing in, including after a token refusal", async () => {
  initial = null;
  runtime.start();
  await drain();
  localStorage.setItem("sb-app-auth-token", JSON.stringify({ user: { id: "first" }, access_token: "access", refresh_token: "refresh" }));
  fixture.usage.mockResolvedValueOnce({ ok: false, reason: "unauthorized" });
  auth("SIGNED_IN", account("first"));
  await drain();
  expect(runtime.current().signInRequired).toBe(true);
  auth("SIGNED_IN", account("first"));
  await drain();
  expect(runtime.current().syncedUsage?.ok).toBe(true);
  expect(runtime.current().signInRequired).toBe(false);
});

it("drops answers if another account arrives before its auth event", async () => {
  const signIn = (id: string) => localStorage.setItem("sb-app-auth-token",
    JSON.stringify({ user: { id }, access_token: "access", refresh_token: "refresh" }));
  signIn("first");
  runtime.start();
  await drain();
  const plan = runtime.refreshEntitlement();
  const read = runtime.refresh();
  signIn("other");
  await Promise.all([plan, read]);
  expect(runtime.current().entitlement).toBeUndefined();
});

it("coalesces account reads and rejects every old result synchronously on account switch", async () => {
  let finish!: (result: unknown) => void;
  fixture.usage.mockResolvedValueOnce({ ok: false, reason: "signed_out" })
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  runtime.start();
  await drain();
  const pending = runtime.refresh();
  expect(runtime.refresh()).toBe(pending);
  expect(fixture.usage).toHaveBeenCalledTimes(2);
  auth("SIGNED_IN", account("second"));
  expect(runtime.current().syncedUsage).toBeNull();
  finish({ ok: true, providers: [{ secret: "first account" }] });
  await pending;
  await drain();
  expect(runtime.current().session?.user.id).toBe("second");
  expect(runtime.current().syncedUsage).toEqual({ ok: true, providers: [] });
});

it("logout clears published results before the network answers and ignores old discovery", async () => {
  let discover!: (value: unknown) => void;
  fixture.create.mockImplementationOnce(() => ({ auth: {
    getSession: () => new Promise((resolve) => { discover = resolve; }),
    onAuthStateChange: (listener: typeof auth) => { auth = listener; return { data: { subscription: { unsubscribe: vi.fn() } } }; },
    signOut: async () => ({ error: null }),
  } }) as unknown as SupabaseClient);
  runtime.start();
  await runtime.logout();
  discover({ data: { session: account("first") } });
  await drain();
  expect(runtime.current().session).toBeNull();
  expect(runtime.current().syncedUsage).toBeNull();
  auth("TOKEN_REFRESHED", account("first"));
  expect(runtime.current().session).toBeNull();
  auth("SIGNED_IN", account("second"));
  expect(runtime.current().session?.user.id).toBe("second");
});

it("serializes storage handovers and does not replace a client after stop", async () => {
  let stopped!: () => void;
  runtime.start();
  await drain();
  fixture.stop.mockImplementationOnce(() => new Promise<void>((resolve) => { stopped = resolve; }));
  const pending = runtime.changeKeepSignedIn(false);
  expect(runtime.changeKeepSignedIn(false)).toBe(pending);
  runtime.stop();
  stopped();
  expect(await pending).toBe(false);
  expect(fixture.move).not.toHaveBeenCalled();
  expect(fixture.create).toHaveBeenCalledTimes(1);
});

it("invalidates quota reads when sync is disabled", async () => {
  let finish!: (result: unknown) => void;
  fixture.usage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  runtime.start();
  await drain();
  runtime.setSyncEnabled(false);
  finish({ ok: true, providers: [{ secret: "old" }] });
  await drain();
  expect(runtime.current().syncedUsage).toEqual({ ok: false, reason: "signed_out" });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fixture.usage).toHaveBeenCalledTimes(1);
});

it("drops pending reads when another tab stops sync and resumes only when enabled", async () => {
  let finish!: (result: unknown) => void;
  fixture.usage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  runtime.start();
  await drain();
  const change = (next: string) => {
    localStorage.setItem(WEB_SYNC_KEY, next);
    window.dispatchEvent(new StorageEvent("storage", { key: WEB_SYNC_KEY, newValue: next }));
  };
  change("false");
  finish({ ok: true, providers: [] });
  await vi.advanceTimersByTimeAsync(300_000);
  expect(runtime.current().syncEnabled).toBe(false);
  expect(runtime.current().syncedUsage?.ok).toBe(false);
  expect(fixture.usage).toHaveBeenCalledTimes(1);
  // A sign out in another tab removes the choice, and that is no yes.
  window.dispatchEvent(new StorageEvent("storage", { key: WEB_SYNC_KEY, newValue: null }));
  await drain();
  expect(fixture.usage).toHaveBeenCalledTimes(1);
  change("true");
  await drain();
  expect(fixture.usage).toHaveBeenCalledTimes(2);
});

it("reads for the new person although sync was switched while the old one was signed out", async () => {
  runtime.start();
  await drain();
  let finish!: () => void;
  fixture.cleanup.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
  auth("SIGNED_IN", account("second"));
  runtime.setSyncEnabled(false);
  runtime.setSyncEnabled(true);
  fixture.usage.mockClear();
  fixture.plan.mockClear();
  fixture.cleanup.mockReturnValue(undefined);
  finish();
  await drain();
  expect(fixture.usage).toHaveBeenCalledTimes(1);
  expect(fixture.plan).toHaveBeenCalledTimes(1);
});

it("does not ask for the plan again because a token was renewed", async () => {
  runtime.start();
  await drain();
  await vi.advanceTimersByTimeAsync(0);
  fixture.plan.mockClear();
  auth("TOKEN_REFRESHED", account("first"));
  await vi.advanceTimersByTimeAsync(0);
  expect(fixture.plan).not.toHaveBeenCalled();
  auth("TOKEN_REFRESHED", account("second"));
  await vi.advanceTimersByTimeAsync(0);
  expect(fixture.plan).toHaveBeenCalledTimes(1);
});

it("cannot save bars between the other tab disabling sync and the storage event", () => {
  localStorage.setItem("sb-app-auth-token", JSON.stringify({ user: { id: "first" }, access_token: "access", refresh_token: "refresh" }));
  localStorage.setItem(WEB_SYNC_KEY, "false");
  saveAccountBars("first", [{ provider: "CODEX", accountId: "codex", accountLabel: null, windows: [
    { windowName: "FIVE_HOUR", percentage: 42, resetAt: null, observedAt: new Date().toISOString(), stale: false },
  ] }]);
  expect(localStorage.getItem("openlimiter-app-live")).toBeNull();
});

it("finishes quota refresh independently and times out stalled spend and cloud", async () => {
  fixture.spend.mockReturnValue(new Promise(() => {}));
  fixture.cloud.mockReturnValue(new Promise(() => {}));
  runtime.start();
  await drain();
  let done = false;
  void runtime.refresh().then(() => { done = true; });
  await drain();
  expect(done).toBe(true);
  expect(fixture.usage).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(runtime.current()).toMatchObject({ spendFailed: true, cloudFailed: true });
});

it("retires a stalled quota read and ignores its late answer", async () => {
  let finish!: (result: unknown) => void;
  fixture.usage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  runtime.start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(runtime.current().usageFailed).toBe(true);
  await runtime.refresh();
  finish({ ok: false, reason: "signed_out" });
  await drain();
  expect(runtime.current().syncedUsage?.ok).toBe(true);
});

it("waits five minutes between idle polls and one minute after a recent write", async () => {
  runtime.start();
  await vi.advanceTimersByTimeAsync(299_999);
  expect(fixture.usage).toHaveBeenCalledTimes(1);
  fixture.usage.mockResolvedValue({ ok: true, providers: [{ windows: [{ observedAt: new Date().toISOString() }] }] });
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.usage).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fixture.usage).toHaveBeenCalledTimes(3);
});

/*
 * A failed read is not an empty account. The hub keeps drawing the last rows
 * that did arrive, under their own freshness rules, says the read failed, and
 * the poll keeps asking on its own; only a definite answer replaces the rows.
 */
it("keeps the last good rows through a failed or thrown read, flags it, and reads again", async () => {
  const rows = { ok: true, providers: [{ provider: "CODEX", accountId: "codex", accountLabel: null, windows: [] }] };
  fixture.usage.mockResolvedValue(rows);
  runtime.start();
  await drain();
  expect(runtime.current().syncedUsage).toEqual(rows);
  expect(runtime.current().usageFailed).toBe(false);

  fixture.usage.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
  await runtime.refresh();
  expect(runtime.current().syncedUsage).toEqual(rows);
  expect(runtime.current().usageFailed).toBe(true);

  fixture.usage.mockRejectedValueOnce(new Error("offline"));
  await runtime.refresh();
  expect(runtime.current().syncedUsage).toEqual(rows);
  expect(runtime.current().usageFailed).toBe(true);

  const asked = fixture.usage.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fixture.usage.mock.calls.length).toBeGreaterThan(asked);
  expect(runtime.current().usageFailed).toBe(false);
});

it("flags a first read that fails, so the hub never reads it as an empty account", async () => {
  fixture.usage.mockResolvedValue({ ok: false, reason: "unavailable" });
  runtime.start();
  await drain();
  expect(runtime.current().syncedUsage).toEqual({ ok: false, reason: "unavailable" });
  expect(runtime.current().usageFailed).toBe(true);
});

it("lets a definite signed out answer replace the rows, with nothing to retry", async () => {
  fixture.usage.mockResolvedValue({ ok: true, providers: [{ provider: "CODEX", windows: [] }] });
  runtime.start();
  await drain();
  fixture.usage.mockResolvedValue({ ok: false, reason: "signed_out" });
  await runtime.refresh();
  expect(runtime.current().syncedUsage).toEqual({ ok: false, reason: "signed_out" });
  expect(runtime.current().usageFailed).toBe(false);
});

it("rejects a previous account entitlement even when its response arrives last", async () => {
  let finish!: (result: unknown) => void;
  runtime.start();
  await drain();
  fixture.plan.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const pending = runtime.refreshEntitlement();
  auth("SIGNED_IN", account("second"));
  await runtime.refreshEntitlement();
  finish({ ok: true, value: { entitlement: { plan_state: "active" } } });
  await pending;
  expect(runtime.current().entitlement).toBeNull();
});

it("keeps the new account refreshing if it changes during storage handover", async () => {
  let stopped!: () => void;
  runtime.start();
  await drain();
  fixture.stop.mockImplementationOnce(() => new Promise<void>((resolve) => { stopped = resolve; }));
  const pending = runtime.changeKeepSignedIn(false);
  auth("SIGNED_IN", account("second"));
  stopped();
  expect(await pending).toBe(false);
  expect(fixture.resume).toHaveBeenCalledTimes(1);
  expect(runtime.current().session?.user.id).toBe("second");
  expect(fixture.move).not.toHaveBeenCalled();
});
