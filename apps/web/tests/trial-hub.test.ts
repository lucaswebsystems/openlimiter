import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/app/app/dashboard";
import { ONBOARDED_METADATA_KEY } from "@/lib/onboarding";
import proList from "@/lib/pro-features.json";
import { all, byText, flush, messages, render, type Mounted } from "./render";

/**
 * Where the Start free trial button appears, and where it does not.
 *
 * The button is the product's one aggressive control, so the thing worth
 * holding is that it is drawn exactly when the account can actually have a
 * trial. A button that is on screen for somebody who is already paying is not
 * a design detail; it is a request the server can only refuse.
 *
 * Everything here is mounted whole, because placement is a decision the hub
 * makes and no leaf component can be asked about it. Nothing reaches a
 * network: the account client is a fake and every hosted call answers from a
 * table this file sets.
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

vi.mock("@/app/app/install", () => ({ InstallControl: () => null }));
vi.mock("@/lib/synced-usage", () => ({
  readSyncedApiSpend: async () => ({ ok: true, sources: [] }),
  readSyncedUsage: async () => ({ ok: false, reason: "signed_out" }),
}));
vi.mock("@/lib/account-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/account-client")>();
  return { ...actual, createAccountClient: () => fakeClient() };
});

const hub = messages.hub;
const trial = hub.trial;
const pro = hub.pro;
const portal = messages.proPortal;
const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_test_plan";
let checkouts: unknown[] = [];

const NOW = Date.now();
const IN_TEN_DAYS = new Date(NOW + 10 * 86_400_000).toISOString();
const YESTERDAY = new Date(NOW - 86_400_000).toISOString();
const OFFER_OPEN = new Date(NOW + 3 * 86_400_000).toISOString();

let entitlementRow: Record<string, unknown> | null = null;
let entitlementFails = false;
let trialCalls = 0;
let signedOut = false;
let trialRefused = false;
let expiredSummary: unknown = {
  data: {
    alert_count: 4,
    phone_paired: true,
    additional_account_count: 2,
    hosted_context_enabled: true,
  },
  error: null,
};
let authCallback: ((event: string, session: unknown) => void) | null = null;
let mounted: Mounted | null = null;

/** The signed in account every test here opens with, first run already done. */
const SESSION = {
  user: {
    id: "user-1",
    email: "person@example.com",
    user_metadata: { full_name: "Ada Lovelace", [ONBOARDED_METADATA_KEY]: true },
    app_metadata: { provider: "github" },
  },
};

function fakeClient(): unknown {
  return {
    auth: {
      getSession: async () => ({ data: { session: signedOut ? null : SESSION } }),
      onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: () => undefined } } };
      },
      stopAutoRefresh: async () => undefined,
      startAutoRefresh: async () => undefined,
      updateUser: async () => ({ data: {}, error: null }),
      signOut: async () => ({ error: null }),
    },
    functions: {
      invoke: async (fn: string, options?: { body?: Record<string, unknown> }) => {
        if (options?.body?.action === "list_notification_preferences") {
          return { data: null, error: { context: Response.json({ error: "feature required" }, { status: 403 }) } };
        }
        if (options?.body?.action === "start_trial") {
          trialCalls += 1;
          expect(fn).toBe("pro-service");
          expect(options.body).toEqual({ action: "start_trial", locale: "en" });
          if (trialRefused) return { data: null, error: { context: { status: 409 } } };
          entitlementRow = { plan_state: "trialing", trial_ends_at: IN_TEN_DAYS };
          return { data: { entitlement: entitlementRow }, error: null };
        }
        if (fn === "create-checkout") {
          checkouts.push(options?.body);
          return { data: { url: CHECKOUT_URL }, error: null };
        }
        if (fn === "entitlement") {
          if (entitlementFails) {
            return { data: null, error: { context: { status: 500 } } };
          }
          return { data: { entitlement: entitlementRow, devices: [] }, error: null };
        }
        if (options?.body?.action === "read_expired_pro_summary") return expiredSummary;
        return { data: null, error: { context: { status: 401 } } };
      },
    },
  };
}

beforeEach(() => {
  entitlementRow = null;
  entitlementFails = false;
  trialCalls = 0;
  signedOut = false;
  trialRefused = false;
  checkouts = [];
  expiredSummary = {
    data: {
      alert_count: 4,
      phone_paired: true,
      additional_account_count: 2,
      hosted_context_enabled: true,
    },
    error: null,
  };
  authCallback = null;
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/app");
});

afterEach(() => {
  vi.restoreAllMocks();
  mounted?.unmount();
  mounted = null;
});

async function open(): Promise<Mounted> {
  const view = render(createElement(Dashboard, { lockup: null }));
  mounted = view;
  await flush(4);
  return view;
}

function press(node: Element | null): void {
  expect(node).not.toBeNull();
  mounted?.run(() => {
    node?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

/** Every Start free trial control on the screen, wherever it is drawn. */
function starters(view: Mounted): Element[] {
  return all(view.container, "button").filter(
    (node) => node.textContent?.trim() === trial.start,
  );
}

describe("the header", () => {
  it("does not offer a trial while the account entitlement cannot be read", async () => {
    entitlementFails = true;
    const view = await open();
    expect(view.container.querySelector(".ol-header-trial")).toBeNull();
    expect(trialCalls).toBe(0);
  });

  it("shows a refusal without a success notice or another start button", async () => {
    trialRefused = true;
    const view = await open();
    press(view.container.querySelector(".ol-header-trial button"));
    await flush(3);
    expect(view.container.querySelector(".ol-header-trial [role=alert]")?.textContent).toBe(trial.error.alreadyUsed);
    expect(view.container.querySelector(".ol-header-trial a")?.getAttribute("href")).toBe("/pro");
    expect(view.container.querySelector(".ol-header-trial button")).toBeNull();
    expect(view.container.querySelector(".ol-header-trial [role=status]")).toBeNull();
  });

  it("starts once from a single header click and replaces the button with success", async () => {
    const view = await open();
    const start = view.container.querySelector(".ol-header-trial button");
    press(start);
    press(start);
    await flush(4);
    expect(trialCalls).toBe(1);
    expect(view.container.querySelector(".ol-header-trial button")).toBeNull();
    const chip = view.container.querySelector<HTMLElement>(".ol-trial-chip");
    expect(chip?.textContent).toBe(trial.header.complete);
    expect(chip?.tagName).toBe("SPAN");
    expect(view.container.querySelector(".ol-header-trial [role=status]")?.textContent).toBe(trial.done.title);
  });

  it("offers signed out visitors the trial only at the existing sign in card", async () => {
    signedOut = true;
    const view = await open();
    expect(view.container.querySelector(".ol-account-gate")?.textContent).toContain(trial.header.signIn);
    expect(view.container.querySelector(".ol-header-trial")).toBeNull();
    expect(trialCalls).toBe(0);
  });

  it("carries the button for an account that has never had a plan", async () => {
    const view = await open();
    expect(starters(view).length).toBeGreaterThan(0);
    expect(view.container.querySelector(".ol-commandbar-actions")?.textContent).toContain(
      trial.header.start,
    );
  });

  it("drops it the moment a trial exists", async () => {
    entitlementRow = { plan_state: "trialing", trial_ends_at: IN_TEN_DAYS };
    const view = await open();
    expect(view.container.querySelector(".ol-commandbar-actions")?.textContent).not.toContain(
      trial.start,
    );
    expect(view.container.querySelector(".ol-trial-chip")?.textContent)
      .toBe(trial.header.daysLeft.replace("{count}", "10"));
    expect(view.container.querySelector(".ol-trial-chip")?.getAttribute("aria-label"))
      .toBe(trial.header.daysLeftLabel.replace("{count}", "10"));
  });

  it("counts a partial final day as one and removes the chip when the trial ends", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    entitlementRow = { plan_state: "trialing", trial_ends_at: new Date(NOW + 1000).toISOString() };
    const view = await open();
    expect(view.container.querySelector(".ol-trial-chip")?.textContent).toBe(trial.header.dayLeft);
    expect(view.container.querySelector(".ol-trial-chip")?.getAttribute("aria-label"))
      .toBe(trial.header.dayLeftLabel);
    clock.mockReturnValue(NOW + 1000);
    view.run(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush(2);
    expect(view.container.querySelector(".ol-trial-chip")).toBeNull();
    expect(view.container.querySelector(".ol-header-trial button")).toBeNull();
    clock.mockRestore();
  });

  it("drops it for a paid plan and for one that has ended", async () => {
    entitlementRow = { plan_state: "active", current_period_end: IN_TEN_DAYS };
    let view = await open();
    expect(starters(view).length).toBe(0);
    expect(view.container.querySelector(".ol-header-trial")).toBeNull();
    view.unmount();

    entitlementRow = { plan_state: "expired", trial_ends_at: YESTERDAY };
    view = await open();
    expect(starters(view).length).toBe(0);
    expect(view.container.querySelector(".ol-header-trial")).toBeNull();
  });

  it("keeps the trialing entitlement and does not show the button if a refresh fails", async () => {
    entitlementRow = { plan_state: "trialing", trial_ends_at: IN_TEN_DAYS };
    const view = await open();
    expect(view.container.querySelector(".ol-commandbar-actions")?.textContent).not.toContain(
      trial.start,
    );

    /* A subsequent background refresh fails */
    entitlementFails = true;
    await view.run(async () => {
      authCallback?.("TOKEN_REFRESHED", SESSION);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await flush(3);

    /* The previous entitlement is kept on failure, so the button is still not shown */
    expect(view.container.querySelector(".ol-commandbar-actions")?.textContent).not.toContain(
      trial.start,
    );
    expect(starters(view).length).toBe(0);
  });
});

describe("the locked Pro surfaces under the bars", () => {
  it("names all four and offers the trial when there is no plan", async () => {
    const view = await open();
    const lines = all(view.container, ".ol-lock-list li").map((node) => node.textContent?.trim());
    expect(lines).toEqual(
      proList.features.map((feature) => messages.proFeatures[feature.id as keyof typeof messages.proFeatures]),
    );
    expect(view.container.textContent).toContain(
      pro.locked.price.replace("{monthly}", "$5").replace("{yearly}", "$50"),
    );
  });

  it("says what stopped and offers both plans, never a first year offer, even inside the old offer window", async () => {
    entitlementRow = {
      plan_state: "expired",
      trial_ends_at: YESTERDAY,
      offer_ends_at: OFFER_OPEN,
    };
    const view = await open();
    expect(view.container.textContent).toContain(pro.lost.alerts.replace("{count}", "4"));
    /* The phone is free, so it is never listed as something that stopped. */
    expect(view.container.textContent).not.toContain("Phone paired");
    expect(view.container.querySelector(".ol-lock-countdown")).toBeNull();
    expect(view.container.textContent).not.toContain("USD 40");
    expect(byText(view.container, "button", portal.upgrade.monthly.replace("{price}", "$5"))).not.toBeNull();
    expect(byText(view.container, "button", portal.upgrade.yearly.replace("{price}", "$50"))).not.toBeNull();
    expect(view.container.textContent).toContain(portal.upgrade.note);
  });

  it("checks out the plan that was pressed, monthly or yearly", async () => {
    entitlementRow = { plan_state: "expired", trial_ends_at: YESTERDAY };
    const assign = vi.fn();
    const real = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { assign, href: "https://openlimiter.com/app", pathname: "/app", search: "", hash: "" },
    });
    try {
      const view = await open();
      press(byText(view.container, "button", portal.upgrade.monthly.replace("{price}", "$5")));
      await flush(3);
      expect(checkouts).toEqual([{ interval: "month" }]);
      expect(assign).toHaveBeenCalledWith(CHECKOUT_URL);
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: real });
    }
  });

  it("is not on the screen at all for a running trial", async () => {
    entitlementRow = { plan_state: "trialing", trial_ends_at: IN_TEN_DAYS };
    const view = await open();
    expect(view.container.querySelector(".ol-lock")).toBeNull();
  });
});

describe("the alerts gate", () => {
  it("carries the same button, because alerts are where people meet the gate", async () => {
    const view = await open();
    const trigger = view.container.querySelector('button[aria-label="Open alerts"]');
    press(trigger);
    await flush();
    expect(view.container.querySelector(".ol-notification-popover")?.textContent).toContain(
      trial.start,
    );
    /* Desktop alerts are free; only phone push and email alerts are Pro. */
    expect(view.container.querySelector(".ol-notification-popover")?.textContent).toContain(hub.alertsGate.pro);
    expect(view.container.querySelector(".ol-notification-popover")?.textContent).not.toContain(
      "Alerts are part of Pro.",
    );
    expect(document.activeElement).toBe(view.container.querySelector('[role="dialog"]'));
    press(byText(view.container, "button", hub.providers.close));
    expect(view.container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    press(trigger);
    view.run(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(view.container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("the deep link the tray opens", () => {
  it.each(["expired", "canceled"])("takes a returning %s account to the plan from a trial link", async plan_state => {
    entitlementRow = { plan_state };
    window.history.replaceState(null, "", "/app?trial=1");
    const view = await open();
    expect(starters(view)).toHaveLength(0);
    expect(view.container.querySelector(".ol-trial-card a")?.getAttribute("href")).toBe("/pro");
    expect(trialCalls).toBe(0);
  });

  it("lands straight in the wizard and takes the parameter out of the address", async () => {
    window.history.replaceState(null, "", "/app?trial=1");
    const view = await open();
    expect(view.container.textContent).toContain(trial.title);
    expect(window.location.search).toBe("");
  });

  it("24: still opens the wizard when the browser refuses to store the request", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("refused"); });
    window.history.replaceState(null, "", "/app?trial=1");
    const view = await open();
    expect(view.container.querySelector(".ol-trial-card")).not.toBeNull();
    expect(window.location.search).toBe("");
  });

  it("opens the ordinary hub with its trial entry point", async () => {
    const view = await open();
    expect(view.container.textContent).toContain(hub.empty.desktop.title);
    expect(view.container.textContent).toContain(trial.start);
    expect(view.container.textContent).toContain(trial.free);
    expect(starters(view).length).toBeGreaterThan(0);
    expect(view.container.querySelector(".ol-trial-card")).toBeNull();
  });

  it("starts directly from the header without opening the deep link wizard", async () => {
    const view = await open();
    press(view.container.querySelector(".ol-header-trial button"));
    await flush();
    expect(view.container.querySelector(".ol-trial-card")).toBeNull();
    expect(trialCalls).toBe(1);
  });
});

describe("16: the address an alert carries", () => {
  const panel = (view: Mounted) => view.container.querySelector(".ol-notification-popover");

  it("opens the alerts panel once and takes the parameter out of the address", async () => {
    window.history.replaceState(null, "", "/app?view=alerts");
    const view = await open();
    expect(panel(view)).not.toBeNull();
    expect(window.location.search).toBe("");
    press(byText(view.container, "button", hub.providers.close));
    await view.run(async () => { authCallback?.("TOKEN_REFRESHED", SESSION); await flush(3); });
    expect(panel(view)).toBeNull();
    view.unmount();
    expect(panel(await open())).toBeNull();
  });

  it("waits through sign in and opens then", async () => {
    window.history.replaceState(null, "", "/app?view=alerts");
    signedOut = true;
    const view = await open();
    expect(panel(view)).toBeNull();
    view.unmount();
    signedOut = false;
    window.history.replaceState(null, "", "/app");
    expect(panel(await open())).not.toBeNull();
  });

  it("opens in the window that is already there when a notification is pressed", async () => {
    const worker = new EventTarget();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    try {
      const view = await open();
      await view.run(async () => {
        worker.dispatchEvent(new MessageEvent("message", { data: { type: "notificationclick", url: "/app?view=alerts" } }));
        await flush(3);
      });
      expect(panel(view)).not.toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
  });
});
