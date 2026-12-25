import { createElement } from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/app/app/dashboard";
import { snapshotsFromSyncedUsage } from "@/app/app/live-usage";
import { ONBOARDED_METADATA_KEY, onboardedStorageKey } from "@/lib/onboarding";
import { pendingIntent, rememberIntent } from "@/lib/pending-intent";
import { all, byText, flush, messages, render, type Mounted } from "./render";
import * as cloudMeter from "@/lib/cloud-meter";

/**
 * The hub itself, mounted whole.
 *
 * The screens are tested one by one next door. What can only be seen from here
 * is what the hub decides: which view a session lands on, what a first run
 * writes when it ends, and what happens to the client underneath when the
 * session switch moves. Every one of those is a bug that no leaf component can
 * show, because no leaf component owns any of it.
 *
 * Nothing here reaches a network. The account client is a fake that counts
 * what was asked of it, and the synced read is a promise this file resolves by
 * hand, which is the only way to look at the screen while a read is still in
 * flight.
 */

vi.mock("@/i18n/navigation", async () => {
  const { createElement: element } = await import("react");
  return {
    Link: ({ href, children, ...rest }: { href: string; children?: unknown }) =>
      element("a", { href, ...rest }, children as never),
    redirect: () => undefined,
    usePathname: () => "/app",
    useRouter: () => ({ push: () => undefined, replace: () => undefined }),
    getPathname: ({ href }: { href: string }) => href,
  };
});

vi.mock("next-intl", async () => {
  const catalog = (await import("../messages/en.json")).default as Record<string, unknown>;
  return {
    useLocale: () => "en",
    useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
      const path = `${namespace}.${key}`.split(".");
      let node: unknown = catalog;
      for (const step of path) {
        node =
          node === null || typeof node !== "object"
            ? undefined
            : (node as Record<string, unknown>)[step];
      }
      if (typeof node !== "string") throw new Error(`missing message: ${path.join(".")}`);
      return node.replace(/\{(\w+)\}/gu, (whole, name: string) =>
        values?.[name] === undefined ? whole : String(values[name]),
      );
    },
  };
});

/* Two widgets that only talk to browser interfaces this document does not
   have. Neither decides anything the hub is tested on here. */
vi.mock("@/app/app/notification-bell", () => ({ NotificationBell: () => null }));
vi.mock("@/app/app/install", () => ({ InstallControl: () => null }));
vi.mock("@/lib/pro", async (original) => ({
  ...await original<typeof import("@/lib/pro")>(), SUPABASE_URL: "https://app.test",
}));

vi.mock("@/lib/synced-usage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/synced-usage")>();
  return {
    ...actual,
    readSyncedApiSpend: () => currentSpend(),
    readSyncedUsage: () => currentRead(),
  };
});

vi.mock("@/lib/account-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/account-client")>();
  return {
    ...actual,
    createAccountClient: (keep: boolean) => makeClient(keep),
    /* Wrapped rather than replaced, so the order of the handover is visible:
       the move has to be the last thing that happens, after the old client has
       been silenced in both directions. */
    applyKeepSignedIn: (keep: boolean) => {
      order.push("move");
      return moveSucceeds ? actual.applyKeepSignedIn(keep) : false;
    },
  };
});

interface FakeClient {
  keep: boolean;
  stops: number;
  starts: number;
  listens: number;
  unsubscribes: number;
  updates: Record<string, unknown>[];
  auth: Record<string, unknown>;
  functions: Record<string, unknown>;
}

let built: FakeClient[] = [];
let order: string[] = [];
let moveSucceeds = true;
let currentSession: unknown = null;
/** "throws" is no network. "answers" is the auth service returning an error, which does not throw. */
let updateUserFails: false | "throws" | "answers" = false;
let currentRead: () => Promise<unknown> = async () => ({ ok: false, reason: "signed_out" });
let currentSpend: () => Promise<unknown> = async () => ({ ok: true, sources: [] });
let currentEntitlement: unknown = null;
let entitlementFails = false;
let authCallback: ((event: string, session: unknown) => void) | null = null;

/** A declaration rather than an expression: the module mock above calls it. */
function makeClient(keep: boolean): unknown {
  const client: FakeClient = {
    keep,
    stops: 0,
    starts: 0,
    listens: 0,
    unsubscribes: 0,
    updates: [],
    auth: {},
    functions: {},
  };
  client.auth = {
    getSession: async () => ({ data: { session: currentSession } }),
    onAuthStateChange: (callback: (event: string, session: unknown) => void) => {
      authCallback = callback;
      client.listens += 1;
      return {
        data: {
          subscription: {
            unsubscribe: () => {
              client.unsubscribes += 1;
              order.push("unsubscribe");
            },
          },
        },
      };
    },
    stopAutoRefresh: async () => {
      client.stops += 1;
      order.push("stop");
    },
    startAutoRefresh: async () => {
      client.starts += 1;
      order.push("start");
    },
    dispose: async () => { order.push("dispose"); },
    updateUser: async (data: Record<string, unknown>) => {
      // The real client sends this as JSON, so what cannot be sent fails here too.
      client.updates.push(JSON.parse(JSON.stringify(data)));
      if (updateUserFails === "throws") throw new Error("offline");
      if (updateUserFails === "answers") return { data: { user: null }, error: { status: 503 } };
      return { data: {}, error: null };
    },
    signOut: async () => ({ error: null }),
    signInWithOAuth: async () => ({ data: { url: null }, error: null }),
    signInWithOtp: async () => ({ data: {}, error: null }),
  };
  client.functions = {
    invoke: async (name: string, options?: { body?: Record<string, unknown> }) => {
      if (name === "pro-service" && options?.body?.action === "start_trial") {
        currentEntitlement = {
          plan_state: "trialing",
          trial_ends_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        };
        return { data: { entitlement: currentEntitlement }, error: null };
      }
      if (name === "entitlement") {
        return entitlementFails
          ? { data: null, error: { context: { status: 500 } } }
          : { data: { entitlement: currentEntitlement, devices: [] }, error: null };
      }
      return { data: { rows: [] }, error: null };
    },
  };
  built.push(client);
  return client;
}

function signedIn(metadata: Record<string, unknown> = {}, id = "user-1"): unknown {
  return {
    user: {
      id,
      email: "person@example.com",
      user_metadata: { full_name: "Ada Lovelace", ...metadata },
      app_metadata: { provider: "github" },
    },
  };
}

const hub = messages.hub;
let mounted: Mounted | null = null;

beforeEach(() => {
  built = [];
  order = [];
  moveSucceeds = true;
  currentSession = null;
  updateUserFails = false;
  currentRead = async () => ({ ok: false, reason: "signed_out" });
  currentSpend = async () => ({ ok: true, sources: [] });
  currentEntitlement = null;
  entitlementFails = false;
  authCallback = null;
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  vi.useRealTimers();
});

async function open(): Promise<Mounted> {
  const view = render(createElement(Dashboard, { lockup: null }));
  mounted = view;
  await flush(3);
  return view;
}

const heading = (view: Mounted) => view.container.querySelector("h2")?.textContent ?? null;
const menu = (view: Mounted) =>
  all(view.container, "button").find(
    (node) => node.getAttribute("aria-label") === hub.menu.open,
  ) ?? null;

function press(node: Element | null): void {
  expect(node).not.toBeNull();
  mounted?.run(() => {
    node?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("which view a session lands on", () => {
  it("gives a finger full targets on the theme control and sign in switch", async () => {
    const style = document.createElement("style");
    // This document has no pointer, so the rule for a finger is read as if it had one.
    const css = readFileSync("app/app/theme.css", "utf8");
    expect(css).toContain("@media (pointer: coarse)");
    style.textContent = css.replaceAll("@media (pointer: coarse)", "@media screen");
    document.head.append(style);
    try {
      const view = await open();
      view.container.className = "ol-shell";
      for (const selector of [".ol-commandbar button", '[role="switch"]']) {
        const css = getComputedStyle(view.container.querySelector(selector)!);
        expect(css.minWidth, selector).toBe("var(--ol-control-height-touch)");
        expect(css.minHeight, selector).toBe("var(--ol-control-height-touch)");
      }
    } finally { style.remove(); }
  });

  it("keeps the trial note apart and offers Pro pairing inside the sign in card", async () => {
    currentSession = null;
    const view = await open();
    const gate = view.container.querySelector(".ol-account-gate")!;
    const card = gate.querySelector(".bg-surface")!;
    const link = card.querySelector('a[href="/app/pair"]')!;
    expect(link.textContent).toMatch(/code.*Pro/iu);
    expect(card.querySelector("button")!.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(gate.querySelector(".ol-header-trial-note")?.classList.contains("mb-4")).toBe(true);
    expect(gate.querySelector(".ol-header-trial-note")?.textContent).toMatch(/sign in for free/iu);
  });

  it("closes the phone dialog before reopening the account menu", async () => {
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    const view = await open();

    press(menu(view));
    press(byText(view.container, "button", hub.menu.phone));
    expect(view.container.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();

    press(menu(view));
    expect(view.container.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    expect(view.container.querySelector(".ol-menu")).not.toBeNull();
  });

  it("20: renders desktop spend with provider, account, currency and UTC reporting period", async () => {
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    currentRead = async () => ({ ok: true, providers: [] });
    const spend = vi.fn(async () => ({ ok: true, sources: [{ provider: "OPENROUTER", accountLabel: "personal", currency: "JPY", amountMinor: 1250, periodStart: "2026-09-01T00:00:00Z", periodEnd: "2026-10-01T00:00:00Z", observedAt: new Date().toISOString() }] }));
    currentSpend = spend;
    const view = await open();
    await flush(4);
    expect(spend).toHaveBeenCalled();
    // One desktop source: the row names the provider and period, never an account.
    expect(view.container.textContent).toContain("Desktop sync: OpenRouter, Sep 1, 2026");
    expect(view.container.textContent).not.toContain("personal");
    expect(view.container.textContent).toContain(new Intl.NumberFormat("en", { style: "currency", currency: "JPY" }).format(1250));
    expect(view.container.textContent).toContain("Sep 1, 2026");
    expect(view.container.textContent).toContain("Sep 30, 2026");
  });
  it("19 and 20: loads both spend sources with quota on initial read, polling, focus and manual sync", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-09-08T12:00:00Z") });
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    const quota = vi.fn(async () => ({ ok: true, providers: [] }));
    currentRead = quota;
    let minor = 1234;
    const spend = vi.fn(async () => ({ ok: true, sources: [{ provider: "OPENROUTER", accountLabel: "work", currency: "USD", amountMinor: minor, periodStart: "2026-09-01T00:00:00Z", periodEnd: "2026-10-01T00:00:00Z", observedAt: "2026-09-08T12:00:00Z" }] }));
    currentSpend = spend;
    const cloud = vi.spyOn(cloudMeter, "listCloudKeys").mockImplementation(async () => ({ ok: true, value: [{ id: "cloud", provider: "xai", label: "Cloud account", lastStatus: "ok", amount: minor / 100, currency: "USD", observedAt: "2026-09-08T12:00:00Z" }] }));
    const view = await open();
    await flush(6);
    expect(view.container.textContent).toContain("Desktop sync: OpenRouter, Sep 1, 2026");
    expect(view.container.textContent).toContain("Sep 1, 2026");
    expect(view.container.textContent).toContain("Sep 30, 2026");
    expect(view.container.textContent).toContain("Cloud account");
    const currency = (value: number) => new Intl.NumberFormat("en", { style: "currency", currency: "USD" }).format(value);
    expect(view.container.textContent).toContain(currency(12.34));
    const count = quota.mock.calls.length;
    minor = 4567;
    await view.run(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    await flush(4);
    expect(quota.mock.calls.length).toBeGreaterThan(count);
    expect(spend.mock.calls.length).toBe(quota.mock.calls.length);
    expect(cloud.mock.calls.length).toBe(quota.mock.calls.length);
    expect(view.container.textContent).toContain(currency(45.67));
    minor = 8901;
    await view.run(async () => { window.dispatchEvent(new Event("focus")); });
    await flush(4);
    expect(view.container.textContent).toContain(currency(89.01));
    minor = 2345;
    const before = quota.mock.calls.length;
    press(view.container.querySelector('button[aria-label="Sync"]'));
    expect(quota).toHaveBeenCalledTimes(before + 1);
    await view.run(async () => { await vi.advanceTimersByTimeAsync(250); });
    await flush(4);
    expect(view.container.textContent).toContain(currency(23.45));
  });
  it("opens the first run for an account that has never been here", async () => {
    currentSession = signedIn();
    const view = await open();
    expect(heading(view)).toBe(hub.onboarding.profile.title);
  });

  it("opens the bars for an account whose profile says the run is done", async () => {
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    const view = await open();
    expect(view.container.textContent).toContain(hub.empty.desktop.title);
    expect(heading(view)).not.toBe(hub.onboarding.profile.title);
  });

  it("opens the bars for an account this browser has already run through", async () => {
    window.localStorage.setItem(onboardedStorageKey("user-1"), "true");
    currentSession = signedIn();
    const view = await open();
    expect(view.container.textContent).toContain(hub.empty.desktop.title);
  });

  it("keeps onboarding out of settings and the interactive provider grid", async () => {
    currentSession = signedIn();
    const view = await open();
    expect(menu(view)).not.toBeNull();
    press(menu(view));
    expect(byText(view.container, "button", hub.menu.settings)).toBeNull();
    expect(view.container.querySelector(".ol-add-account-tile")).toBeNull();
    expect(view.container.querySelector(".ol-card-grip")).toBeNull();
    press(menu(view));

    press(byText(view.container, "button", hub.onboarding.profile.later));
    await flush();
    expect(view.container.querySelector(".ol-provider-row-list")).not.toBeNull();
    expect(view.container.querySelector(".ol-add-account-tile")).not.toBeNull();
    press(menu(view));
    expect(byText(view.container, "button", hub.menu.settings)).not.toBeNull();
  });
});

describe("what the first run writes when it ends", () => {
  it("records the run on this browser and on the account, from the Later link", async () => {
    currentSession = signedIn();
    const view = await open();

    press(byText(view.container, "button", hub.onboarding.profile.later));
    await flush();

    expect(window.localStorage.getItem(onboardedStorageKey("user-1"))).toBe("true");
    expect(built[0]?.updates).toEqual([{ data: { [ONBOARDED_METADATA_KEY]: true } }]);
    expect(view.container.textContent).toContain(hub.empty.desktop.title);
    expect(view.container.textContent).not.toContain(hub.onboarding.notSaved);
  });

  it.each(["throws", "answers"] as const)("does not move past a name that was not saved (%s)", async (failure) => {
    updateUserFails = failure;
    currentSession = signedIn();
    const view = await open();
    const next = () => byText(view.container, "button", hub.onboarding.profile.continue);
    press(next());
    await flush();
    expect(heading(view)).toBe(hub.onboarding.profile.title);
    expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(hub.onboarding.profile.failed);

    updateUserFails = false;
    press(next());
    await flush();
    expect(heading(view)).toBe(hub.connect.title);
    expect(built[0]?.updates.at(-1)).toEqual({ data: { full_name: "Ada Lovelace" } });
  });

  it.each(["throws", "answers"] as const)("says that the finished run was not saved, and saves it on the next opening (%s)", async (failure) => {
    updateUserFails = failure;
    currentSession = signedIn();
    const view = await open();

    press(byText(view.container, "button", hub.onboarding.profile.later));
    await flush();

    /* The account write is the durable half and it lost. The browser half is
       what stops the flow reappearing in front of the same person. */
    expect(window.localStorage.getItem(onboardedStorageKey("user-1"))).toBe("true");
    expect(view.container.textContent).toContain(hub.empty.desktop.title);
    expect(view.container.textContent).toContain(hub.onboarding.notSaved);

    view.unmount();
    updateUserFails = false;
    const again = await open();
    expect(built.at(-1)?.updates).toEqual([{ data: { [ONBOARDED_METADATA_KEY]: true } }]);
    expect(again.container.textContent).not.toContain(hub.onboarding.notSaved);
  });
});

describe("a read that never answers", () => {
  it("releases the working state when the first read fails", async () => {
    currentRead = () => Promise.reject(new Error("offline"));
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    const view = await open();

    /* A read that threw is still an answer. Without one the skeleton would be
       the last thing this account ever sees. It is a failed read, though, not
       an empty account: nobody is told to install what they already run. */
    expect(view.container.querySelector(".ol-row-skeleton")).toBeNull();
    expect(view.container.textContent).not.toContain(hub.empty.desktop.title);
    expect(view.container.textContent).toContain(hub.syncFailed.line);
  });
});

describe("a read that fails after a good one", () => {
  const rows = () => ({
    ok: true,
    providers: [{
      provider: "CODEX",
      accountId: "codex",
      accountLabel: null,
      windows: [{
        windowName: "FIVE_HOUR",
        percentage: 20,
        resetAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
        /* A minute old: the hub's clock is read at mount, before this answer. */
        observedAt: new Date(Date.now() - 60_000).toISOString(),
        stale: false,
      }],
    }],
  });
  const codexRow = (view: Mounted) => view.container.querySelector(".ol-provider-row-list .ol-provider-card");

  it("updates the same provider card after opening from a saved reading", async () => {
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    localStorage.setItem("sb-app-auth-token", JSON.stringify({ user: { id: "user-1" }, access_token: "access", refresh_token: "refresh" }));
    const snapshots = snapshotsFromSyncedUsage(rows().providers, new Date().toISOString());
    localStorage.setItem("openlimiter-app-live", JSON.stringify({ owner: "user-1", snapshots }));
    let finish!: (value: unknown) => void;
    currentRead = () => new Promise(resolve => { finish = resolve; });
    const view = await open();
    const card = view.container.querySelector("openlimiter-provider-row");
    const value = () => card?.shadowRoot?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow");
    expect(value()).toBe("20");
    const answer = rows();
    answer.providers[0]!.windows[0]!.percentage = 40;
    await view.run(async () => { finish(answer); });
    expect(view.container.querySelector("openlimiter-provider-row")).toBe(card);
    expect(value()).toBe("40");
    view.run(() => {
      localStorage.setItem("sb-app-auth-token", JSON.stringify({ user: { id: "other" }, access_token: "access", refresh_token: "refresh" }));
      window.dispatchEvent(new StorageEvent("storage", { key: "sb-app-auth-token" }));
    });
    expect(view.container.querySelector("openlimiter-provider-row")).toBeNull();
    expect(localStorage.getItem("openlimiter-app-live")).toBeNull();
  });

  it("keeps the last good rows, says the read failed, and the retry clears it", async () => {
    currentRead = async () => rows();
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    const view = await open();
    expect(codexRow(view)).not.toBeNull();
    expect(view.container.textContent).not.toContain(hub.syncFailed.line);

    currentRead = async () => ({ ok: false, reason: "unavailable" });
    await view.run(async () => {
      window.dispatchEvent(new Event("focus"));
      await flush(3);
    });
    expect(codexRow(view)).not.toBeNull();
    expect(view.container.textContent).not.toContain(hub.empty.desktop.title);
    expect(view.container.textContent).toContain(hub.syncFailed.line);

    currentRead = async () => rows();
    press(byText(view.container, "button", hub.syncFailed.retry));
    await flush(3);
    expect(codexRow(view)).not.toBeNull();
    expect(view.container.textContent).not.toContain(hub.syncFailed.line);
  });

  it("keeps the last bars and asks for a sign in after the renewed token was refused", async () => {
    currentRead = async () => rows();
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    const view = await open();
    currentRead = async () => ({ ok: false, reason: "unauthorized" });
    await view.run(async () => {
      window.dispatchEvent(new Event("focus"));
      await flush(3);
    });
    expect(codexRow(view)).not.toBeNull();
    expect(view.container.textContent).toContain("Sign in again");
    expect(view.container.textContent).not.toContain(hub.empty.desktop.title);
  });
});

describe("a read that has not answered yet", () => {
  it("holds the skeleton rather than flashing an empty account", async () => {
    let answer: (value: unknown) => void = () => undefined;
    currentRead = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    const view = await open();

    expect(view.container.textContent).not.toContain(hub.empty.desktop.title);
    expect(view.container.querySelector(".ol-row-skeleton")).not.toBeNull();

    view.run(() => {
      answer({ ok: false, reason: "signed_out" });
    });
    await flush();
    expect(view.container.textContent).toContain(hub.empty.desktop.title);
  });
});

describe("account bound reads", () => {
  it("keeps an intent through initial session discovery, then clears it on sign out or account change", async () => {
    window.history.replaceState(null, "", "/app?trial=1");
    currentSession = null;
    const view = await open();

    await view.run(async () => {
      authCallback?.("INITIAL_SESSION", null);
      await flush();
    });
    expect(pendingIntent()).toEqual({ kind: "trial" });

    await view.run(async () => {
      authCallback?.("SIGNED_OUT", null);
      await flush();
    });
    expect(pendingIntent()).toBeNull();

    rememberIntent({ kind: "trial" });
    await view.run(async () => {
      authCallback?.("INITIAL_SESSION", signedIn({}, "user-1"));
      authCallback?.("SIGNED_IN", signedIn({}, "user-2"));
      await flush();
    });
    expect(pendingIntent()).toBeNull();
    expect(view.container.textContent).not.toContain(hub.trial.title);
  });

  it("drops a late response from the previous account", async () => {
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true }, "user-1");
    let resolveA: ((value: unknown) => void) | null = null;
    let resolveB: ((value: unknown) => void) | null = null;
    let spendMinor = 100;
    currentRead = () => new Promise((resolve) => {
      if (resolveA === null) resolveA = resolve;
      else resolveB = resolve;
    });
    currentSpend = async () => ({
      ok: true,
      sources: [{
        provider: "OPENROUTER",
        accountLabel: "personal",
        currency: "USD",
        amountMinor: spendMinor,
        periodStart: "2026-09-01T00:00:00Z",
        periodEnd: "2026-10-01T00:00:00Z",
        observedAt: "2026-09-08T12:00:00Z",
      }],
    });
    const view = await open();
    expect(resolveA).not.toBeNull();

    spendMinor = 200;
    await view.run(async () => {
      authCallback?.("SIGNED_IN", signedIn({ [ONBOARDED_METADATA_KEY]: true }, "user-2"));
      await flush(3);
    });
    expect(resolveB).not.toBeNull();

    await view.run(async () => {
      resolveA?.({ ok: true, providers: [] });
      await flush(2);
    });
    expect(view.container.textContent).not.toContain(new Intl.NumberFormat("en", { style: "currency", currency: "USD" }).format(1));

    await view.run(async () => {
      resolveB?.({ ok: true, providers: [] });
      await flush(3);
    });
    expect(view.container.textContent).toContain("Desktop sync: OpenRouter, Sep 1, 2026");
    expect(view.container.textContent).toContain(new Intl.NumberFormat("en", { style: "currency", currency: "USD" }).format(2));
  });

  it("removes the previous plan when the new account plan read fails", async () => {
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true }, "user-1");
    currentEntitlement = null;
    const view = await open();
    expect(view.container.textContent).toContain(hub.trial.start);

    entitlementFails = true;
    await view.run(async () => {
      authCallback?.("SIGNED_IN", signedIn({ [ONBOARDED_METADATA_KEY]: true }, "user-2"));
      await flush(5);
    });

    expect(view.container.textContent).not.toContain(hub.trial.start);
  });
});

describe("the trial return path", () => {
  it("starts from the header and stays on the bars with Pro on", async () => {
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    currentRead = async () => ({ ok: true, providers: [] });
    const view = await open();
    const start = all(view.container, "button").find(
      (node) => node.textContent?.trim() === hub.trial.header.start,
    ) ?? null;
    press(start);
    await flush(3);
    expect(view.container.querySelector(".ol-trial-card")).toBeNull();
    expect(view.container.textContent).not.toContain("Step 1 of 2");
    expect(view.container.querySelector(".ol-header-trial [role=status]")?.textContent).toBe(hub.trial.done.title);
    expect(view.container.textContent).not.toContain(hub.trial.title);
    expect(
      all(view.container, "button").some((node) => node.textContent?.trim() === hub.trial.start),
    ).toBe(false);
  });
});

describe("moving the session switch", () => {
  it("stops the old client before building the one that replaces it", async () => {
    currentSession = null;
    const view = await open();

    const toggle = view.container.querySelector('[role="switch"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(built).toHaveLength(1);

    press(toggle);
    await flush(3);

    /* One client refreshing, never two: the first is stopped and its listener
       dropped before a single key is touched. */
    expect(order.slice(0, 3)).toEqual(["stop", "unsubscribe", "move"]);
    expect(order).toContain("dispose");
    expect(built[0]?.stops).toBe(1);
    expect(built[0]?.starts).toBe(0);
    expect(built[0]?.unsubscribes).toBeGreaterThanOrEqual(1);
    expect(built).toHaveLength(2);
    expect(built[1]?.keep).toBe(false);
    expect(window.localStorage.getItem("openlimiter-keep-signed-in")).toBe("false");
    expect(
      view.container.querySelector('[role="switch"]')?.getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("puts the old client back and says so when the move is refused", async () => {
    moveSucceeds = false;
    currentSession = null;
    const view = await open();
    const listensBefore = built[0]?.listens ?? 0;

    press(view.container.querySelector('[role="switch"]'));
    await flush(3);

    /* Nothing was replaced, so the client that is still in charge has to be
       refreshing and listening again, exactly as it was a moment earlier. */
    expect(built).toHaveLength(1);
    expect(built[0]?.starts).toBe(1);
    expect(order).not.toContain("dispose");
    expect(built[0]?.listens).toBe(listensBefore + 1);
    expect(window.localStorage.getItem("openlimiter-keep-signed-in")).toBeNull();
    expect(
      view.container.querySelector('[role="switch"]')?.getAttribute("aria-checked"),
    ).toBe("true");
    expect(view.container.textContent).toContain(messages.signIn.keepSignedInFailed);
  });
});

describe("the background poll", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls again after the idle interval, and not while the tab is hidden", async () => {
    vi.useFakeTimers();
    let calls = 0;
    currentRead = async () => {
      calls += 1;
      return { ok: true, providers: [] };
    };
    currentSession = signedIn({ [ONBOARDED_METADATA_KEY]: true });
    const view = render(createElement(Dashboard, { lockup: null }));
    mounted = view;
    await view.run(async () => {
      await flush(3);
    });
    const afterMount = calls;
    expect(afterMount).toBeGreaterThan(0);

    /* Hidden: the pending timer is cancelled outright, so five minutes of
       fake time pass with no second call. */
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    await view.run(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);
    });
    expect(calls).toBe(afterMount);

    /* Visible again: one immediate poll, which is what resumes the cadence. */
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    await view.run(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await view.run(async () => {
      await flush(3);
    });
    expect(calls).toBeGreaterThan(afterMount);
  });
});
