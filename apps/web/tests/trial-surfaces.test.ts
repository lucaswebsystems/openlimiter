import type { Session, SupabaseClient } from "@/lib/account-sdk";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProLockCard, StartTrialButton, TrialWizard } from "@/app/app/trial";
import type { ProEntitlement, ProPlanState } from "@/lib/pro";
import { all, byText, flush, messages, render, type Mounted } from "./render";

/**
 * The trial wizard and the lock card, mounted for real.
 *
 * What is asserted is what a reader would check by looking: that one button
 * starts the trial, push refusal is soft, the server's expired summary is
 * rendered with its own numbers, and a trialing account never draws the lock.
 *
 * Every sentence is compared against the shipped English catalog rather than
 * against a copy written here, so a wording change moves the test with the
 * product and a missing key fails loudly instead of rendering a key path.
 */

let currentLocale = "en";

vi.mock("next-intl", async () => {
  const catalog = (await import("../messages/en.json")).default as Record<string, unknown>;
  return {
    useLocale: () => currentLocale,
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

/* The browser push interfaces jsdom does not have. Each test says what this
   browser answered; nothing here reaches a push service. */
let pushAnswer: unknown = { state: "unsupported" };
vi.mock("@/lib/pro-notifications", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pro-notifications")>();
  return { ...actual, subscribeBrowserPush: async () => pushAnswer };
});

const trial = messages.hub.trial;
const pro = messages.hub.pro;
const portal = messages.proPortal;
const MONTHLY = portal.upgrade.monthly.replace("{price}", "$5");
const YEARLY = portal.upgrade.yearly.replace("{price}", "$50");

const NOW = Date.parse("2026-09-07T12:00:00.000Z");
const IN_THIRTY_DAYS = new Date(NOW + 30 * 86_400_000).toISOString();
const YESTERDAY = new Date(NOW - 86_400_000).toISOString();

let mounted: Mounted | null = null;
let answers: unknown[] = [];
let invoke: ReturnType<typeof vi.fn>;
let expiredSummary: unknown = {
  data: {
    alert_count: 4,
    phone_paired: true,
    additional_account_count: 2,
    hosted_context_enabled: true,
  },
  error: null,
};

let currentUser = "first";
function client(): SupabaseClient {
  invoke = vi.fn(async (_fn: string, options: { body?: Record<string, unknown> }) => {
    if (options.body?.action === "read_expired_pro_summary") return expiredSummary;
    return answers.shift() ?? { data: {}, error: null };
  });
  return {
    auth: { getSession: async () => ({ data: { session: { user: { id: currentUser }, access_token: currentUser } } }) },
    functions: { invoke },
  } as unknown as SupabaseClient;
}

function entitlement(overrides: Partial<ProEntitlement> = {}): ProEntitlement {
  return {
    planState: "expired" as ProPlanState,
    features: [],
    trialEndsAt: YESTERDAY,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    hasSubscription: false,
    pastDueUntil: null,
    activeDeviceCount: 0,
    deviceCap: 5,
    ...overrides,
  };
}

function press(node: Element | null): void {
  expect(node).not.toBeNull();
  mounted?.run(() => {
    node?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function switches(view: Mounted): HTMLElement[] {
  return all<HTMLElement>(view.container, '[role="switch"]');
}

beforeEach(() => {
  currentUser = "first";
  answers = [];
  pushAnswer = { state: "unsupported" };
  expiredSummary = {
    data: {
      alert_count: 4,
      phone_paired: true,
      additional_account_count: 2,
      hosted_context_enabled: true,
    },
    error: null,
  };
  currentLocale = "en";
});

afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

async function openWizard(): Promise<Mounted> {
  answers.unshift({ data: { entitlement: null }, error: null });
  const started = vi.fn();
  const closed = vi.fn();
  const view = render(
    createElement(TrialWizard, { client: client(), session: { user: { id: "first" } } as Session, onStarted: started, onClose: closed }),
  );
  mounted = view;
  await flush();
  expect(invoke.mock.calls[0]).toEqual(["entitlement", { body: { action: "status" } }]);
  return view;
}

describe("the one button wizard", () => {
  it("shows one start control and one optional push permission", async () => {
    const view = await openWizard();
    expect(view.container.textContent).toContain(trial.title);
    expect(view.container.textContent).toContain(trial.profile);
    expect(view.container.textContent).toContain(trial.push.optional);
    expect(switches(view)).toHaveLength(0);
    expect(all(view.container, "button").filter((node) => node.textContent?.trim() === trial.start))
      .toHaveLength(1);
  });

  it("makes one call however many times the button is pressed", async () => {
    answers = [
      new Promise((resolve) =>
        setTimeout(() => resolve({ data: { entitlement: null }, error: null }), 0),
      ),
    ];
    const view = await openWizard();
    const start = byText(view.container, "button", trial.start);
    press(start);
    press(start);
    press(start);
    await flush(4);
    expect(invoke.mock.calls.filter(([, options]) => options.body.action === "start_trial")).toHaveLength(1);
  });

  it("starts when push is declined and returns the completed state", async () => {
    answers = [
      {
        data: { entitlement: { plan_state: "trialing", trial_ends_at: IN_THIRTY_DAYS } },
        error: null,
      },
    ];
    const view = await openWizard();
    pushAnswer = { state: "denied" };
    press(byText(view.container, "button", trial.start));
    await flush(3);
    expect(view.container.textContent).toContain(trial.done.title);
    expect(view.container.textContent).toContain(trial.push.denied);
    expect(invoke.mock.calls[1]?.[1]).toEqual({ body: { action: "start_trial", locale: "en" } });
  });

  const preferences = (email: boolean | null) => ({
    data: { preferences: email === null ? [] : [{ channel: "email", enabled: email }], push_registered: true }, error: null,
  });
  const lost = { data: null, error: new Error("lost") };
  it.each([
    ["on", preferences(true), trial.done.emailOn],
    ["off", preferences(false), trial.done.emailOff],
    ["never set", preferences(null), trial.done.emailOff],
    ["unread", lost, trial.done.emailUnknown],
  ])("8: says what each channel really is when email is %s", async (_case, listed, email) => {
    const endpoint = "https://web.push.apple.com/test";
    pushAnswer = { state: "granted", subscription: { endpoint, keys: { p256dh: "a".repeat(32), auth: "b".repeat(16) } } };
    answers = [
      { data: { entitlement: { plan_state: "trialing", trial_ends_at: IN_THIRTY_DAYS } }, error: null },
      { data: { registered: true }, error: null }, listed,
    ];
    const view = await openWizard();
    press(byText(view.container, "button", trial.start));
    await flush(5);
    expect(view.container.textContent).toContain(trial.done.title);
    expect(view.container.textContent).toContain(trial.push.granted);
    expect(view.container.textContent).toContain(email);
    expect(byText(view.container, "button", messages.hub.alerts.done)).not.toBeNull();
  });

  const running = { data: { entitlement: { plan_state: "trialing", trial_ends_at: new Date(Date.now() + 86_400_000).toISOString() }, devices: [] }, error: null };
  it("9: finds a trial that started although its answer was lost", async () => {
    answers = [lost, running];
    const view = await openWizard();
    press(byText(view.container, "button", trial.start));
    await flush(5);
    expect(view.container.textContent).toContain(trial.done.title);
    expect(view.container.querySelector("[role=alert]")).toBeNull();
  });

  it.each([
    ["the plan shows none", { data: { entitlement: null, devices: [] }, error: null }, trial.error.unavailable],
    ["the plan cannot be read", lost, trial.error.unconfirmed],
  ])("9: after a lost answer, when %s, says exactly that", async (_case, plan, message) => {
    answers = [lost, plan];
    const view = await openWizard();
    press(byText(view.container, "button", trial.start));
    await flush(5);
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe(message);
  });

  it("9: does not blame a switch for a server fault", async () => {
    answers = [{ data: null, error: { context: Response.json({ error: "hosted service unavailable" }, { status: 503 }) } }];
    const view = await openWizard();
    press(byText(view.container, "button", trial.start));
    await flush(5);
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe(trial.error.unavailable);
  });

  it("registers push only after the trial starts through the same phone action", async () => {
    const endpoint = "https://web.push.apple.com/test";
    const keys = { p256dh: "a".repeat(32), auth: "b".repeat(16) };
    pushAnswer = { state: "granted", subscription: { endpoint, keys } };
    answers = [{ data: { entitlement: null }, error: null }, { data: { registered: true }, error: null }];
    const view = await openWizard();
    press(byText(view.container, "button", trial.start));
    await flush(3);
    expect(invoke.mock.calls.map(([, options]) => options.body)).toMatchObject([
      { action: "status" },
      { action: "start_trial", locale: "en" }, { action: "register_push", endpoint, ...keys }, { action: "list_notification_preferences" },
    ]);
    expect(view.container.textContent).toContain(trial.done.title);
  });

  it("does not start a trial in the next account after a delayed prompt", async () => {
    const prompt = Promise.withResolvers<unknown>();
    pushAnswer = prompt.promise;
    const view = await openWizard();
    press(byText(view.container, "button", trial.start));
    view.unmount();
    mounted = null;
    prompt.resolve({ state: "denied" });
    await flush();
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith("entitlement", { body: { action: "status" } });
  });

  it("keeps a successful trial if the older server refuses registration", async () => {
    pushAnswer = { state: "granted", subscription: {
      endpoint: "https://web.push.apple.com/test", keys: { p256dh: "a".repeat(32), auth: "b".repeat(16) },
    } };
    answers = [{ data: { entitlement: null }, error: null },
      { data: null, error: { context: Response.json({ error: "hosted authorization required" }, { status: 403 }) } }];
    const view = await openWizard();
    press(byText(view.container, "button", trial.start));
    await flush(3);
    expect(view.container.textContent).toContain(trial.done.title);
    expect(view.container.textContent).toContain(messages.hub.alerts.pushFailed);
    expect(view.container.textContent).not.toContain(messages.hub.alertsGate.pro);
  });

  it("says the account has had its trial when the server refuses it", async () => {
    answers = [{ data: null, error: { context: { status: 409 } } }];
    const view = await openWizard();
    press(byText(view.container, "button", trial.start));
    await flush(3);
    expect(view.container.textContent).toContain(trial.error.alreadyUsed);
    expect(view.container.textContent).not.toContain(trial.done.title);
    expect(byText(view.container, "button", trial.error.retry)).toBeNull();
    expect(view.container.querySelector("a")?.getAttribute("href")).toBe("/pro");
  });

  it("says the same when the refusal arrives as a 200 body rather than a 409", async () => {
    answers = [
      {
        data: { error: "trial_already_used", entitlement: { plan_state: "trialing" } },
        error: null,
      },
    ];
    const view = await openWizard();
    press(byText(view.container, "button", trial.start));
    await flush(3);
    expect(view.container.textContent).toContain(trial.error.alreadyUsed);
    expect(view.container.textContent).not.toContain(trial.done.title);
    expect(view.container.querySelector("a")?.getAttribute("href")).toBe("/pro");
  });

  it("says the switch is off rather than blaming the service on a 503", async () => {
    answers = [{ data: null, error: { context: { status: 503 } } }];
    const view = await openWizard();
    press(byText(view.container, "button", trial.start));
    await flush(3);
    expect(view.container.textContent).toContain(trial.error.switchedOff);
    expect(byText(view.container, "button", trial.error.retry)).not.toBeNull();
  });
});

describe("the lock card", () => {
  function lock(row: ProEntitlement | null): Mounted {
    const view = render(
      createElement(ProLockCard, {
        client: client(),
        entitlement: row,
        onStartTrial: () => undefined,
        now: NOW,
      }),
    );
    mounted = view;
    return view;
  }

  it("offers the trial, with the prices after it written out, to an account with no plan", () => {
    const view = lock(null);
    expect(view.container.textContent).toContain(pro.locked.title);
    expect(view.container.textContent).toContain(messages.proFeatures.alerts);
    expect(byText(view.container, "button", trial.start)).not.toBeNull();
    expect(view.container.textContent).toContain(
      pro.locked.price.replace("{monthly}", "$5").replace("{yearly}", "$50"),
    );
    expect(byText(view.container, "button", MONTHLY)).toBeNull();
  });

  it("draws nothing at all while a trial is running and does not read the summary", async () => {
    const view = lock(entitlement({ planState: "trialing", trialEndsAt: IN_THIRTY_DAYS }));
    await flush(3);
    expect(view.container.textContent).toBe("");
    expect(invoke.mock.calls.some((call) => call[1]?.body?.action === "read_expired_pro_summary"))
      .toBe(false);
  });

  it("draws nothing at all for a paid plan", () => {
    const view = lock(
      entitlement({ planState: "active", currentPeriodEnd: IN_THIRTY_DAYS, trialEndsAt: null }),
    );
    expect(view.container.textContent).toBe("");
  });

  it("reads and names the exact services that stopped", async () => {
    const view = lock(entitlement());
    await flush(3);
    expect(view.container.textContent).toContain(pro.expired.title);
    const lines = all(view.container, ".ol-lock-list li").map((node) => node.textContent?.trim());
    /* A paired phone keeps working for free, so it is not on this list. */
    expect(lines).toEqual([
      pro.lost.alerts.replace("{count}", "4"),
      pro.lost.multiAccount.replace("{count}", "2"),
      pro.lost.hostedContext.replace("{status}", pro.lost.on),
    ]);
    expect(view.container.textContent).toContain(pro.restore);
    expect(invoke.mock.calls.some((call) => call[1]?.body?.action === "read_expired_pro_summary"))
      .toBe(true);
  });

  it("renders the empty expired profile without inventing features", async () => {
    expiredSummary = {
      data: {
        alert_count: 0,
        phone_paired: false,
        additional_account_count: 0,
        hosted_context_enabled: false,
      },
      error: null,
    };
    const view = lock(entitlement());
    await flush(3);
    expect(view.container.textContent).toContain(pro.lost.noAlerts);
    expect(view.container.textContent).not.toContain(pro.lost.alerts.replace("{count}", "0"));
    expect(view.container.textContent).toContain(pro.lost.multiAccount.replace("{count}", "0"));
    expect(view.container.textContent).toContain(
      pro.lost.hostedContext.replace("{status}", pro.lost.off),
    );
  });

  it("offers both locked plans and the refund line, never a discounted first year", () => {
    const view = lock(entitlement());
    expect(view.container.querySelector(".ol-lock-countdown")).toBeNull();
    expect(view.container.textContent).not.toContain("USD 40");
    expect(byText(view.container, "button", MONTHLY)).not.toBeNull();
    expect(byText(view.container, "button", YEARLY)).not.toBeNull();
    expect(view.container.textContent).toContain(portal.upgrade.note);
  });

  it("mutes the horizon behind a plan that has ended", () => {
    const view = lock(entitlement());
    expect(view.container.textContent).toContain(pro.expired.title);
    expect(view.container.textContent).toContain(pro.expired.lead);
    mounted?.unmount();
    const offering = lock(null);
    expect(offering.container.textContent).toContain(pro.locked.title);
    expect(offering.container.textContent).toContain(pro.locked.lead);
  });

  it("drops a hub checkout when another account takes over", async () => {
    let finish!: (answer: unknown) => void;
    answers = [new Promise(resolve => { finish = resolve; })];
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    try {
      const view = lock(entitlement());
      press(byText(view.container, "button", YEARLY));
      await flush();
      expect(invoke.mock.calls.some(([fn]) => fn === "create-checkout")).toBe(true);
      currentUser = "second";
      finish({ data: { url: "https://checkout.stripe.com/plan" }, error: null });
      await flush();
      expect(assign).not.toHaveBeenCalled();
      expect((byText(view.container, "button", YEARLY) as HTMLButtonElement)?.disabled).toBe(false);
      expect(view.container.textContent).not.toContain(pro.error);
    } finally { vi.unstubAllGlobals(); }
  });

  it("asks for the plan pressed and follows it to Stripe", async () => {
    answers = [{ data: { url: "https://checkout.stripe.com/plan" }, error: null }];
    const assign = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { assign, href: "https://openlimiter.com/app", search: "" },
    });
    const view = lock(entitlement());
    press(byText(view.container, "button", YEARLY));
    await flush(3);
    const checkoutCall = invoke.mock.calls.find(
      (call) => call[1]?.body?.interval === "year",
    );
    expect(checkoutCall?.[1]).toEqual({ body: { interval: "year" }, headers: { Authorization: "Bearer first" } });
    expect(assign).toHaveBeenCalledWith("https://checkout.stripe.com/plan");
  });

  it("refuses a checkout url that is not on checkout.stripe.com", async () => {
    answers = [{ data: { url: "https://attacker.example/session" }, error: null }];
    const assign = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { assign, href: "https://openlimiter.com/app", search: "" },
    });
    const view = lock(entitlement());
    press(byText(view.container, "button", MONTHLY));
    await flush(3);
    expect(assign).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain(pro.error);
  });

});

describe("the button itself", () => {
  it("writes the promise out in full, and folds it into the title when compact", () => {
    const full = render(createElement(StartTrialButton, { onStart: () => undefined }));
    mounted = full;
    expect(full.container.textContent).toContain(trial.free);
    full.unmount();

    const compact = render(
      createElement(StartTrialButton, { onStart: () => undefined, compact: true }),
    );
    mounted = compact;
    expect(compact.container.textContent).toContain(trial.free);
    expect(compact.container.querySelector("button")?.getAttribute("title")).toBe(trial.free);
  });
});
