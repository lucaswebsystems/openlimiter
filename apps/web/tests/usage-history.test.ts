import type { SupabaseClient } from "@/lib/account-sdk";
import { createElement, useState } from "react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appMessagesFor } from "@/app/app/app-messages";
import { UsageHistory } from "@/app/app/usage-history";
import type { Snapshot } from "@/app/app/engine/generated/core/types";
import { historyDays, historyForecast, readUsageHistory, type HistorySeries } from "@/lib/usage-history";
import { ONBOARDED_METADATA_KEY } from "@/lib/onboarding";
import en from "../messages/en.json";
import de from "../messages/de.json";
import es from "../messages/es.json";
import ja from "../messages/ja.json";
import ptBr from "../messages/pt-BR.json";
import { all, byText, findByText, flush, render, type Mounted } from "./render";

vi.mock("next/font/google", () => ({ Inter: () => ({ variable: "" }) }));
vi.mock("@/i18n/navigation", () => ({ Link: "a" }));
vi.mock("@/app/app/language-choice", () => ({ LanguageChoice: () => null }));
vi.mock("@/app/app/notification-bell", () => ({ NotificationBell: () => null }));
vi.mock("@/app/app/install", () => ({ InstallControl: () => null }));
vi.mock("@/lib/pro", async (original) => ({
  ...await original<typeof import("@/lib/pro")>(), SUPABASE_URL: "https://app.test",
}));
vi.mock("@/lib/account-client", async (original) => ({
  ...await original<typeof import("@/lib/account-client")>(), createAccountClient: () => account,
}));

const copy = en.usageHistory;
const NOW = "2026-12-24T18:00:00.000Z";
const WEEK = "SEVEN_DAY";
type Body = Record<string, unknown>;
type Answer = { data: unknown; error: unknown };

const ok = (data: unknown): Answer => ({ data, error: null });
const refused = (status: number, error: string): Answer => ({
  data: null, error: { context: new Response(JSON.stringify({ error }), { status }) },
});
const line = (points: [string, number][], more: Body = {}) => ({
  account_id: "claude-one", provider: "CLAUDE", meter: WEEK, points, pace: null, ...more,
});
const history = (...series: Body[]) => ok({ since: "2026-12-01T09:00:00Z", series });
const pace = (value: number, reset_at: string, observed_at = "2026-12-24T17:58:00Z") => ({
  from: { value: 40, observed_at: "2026-12-24T07:58:00Z" }, to: { value, observed_at }, reset_at,
});

/** A service that answers with whatever `reply` says, and remembers what it was asked. */
function service(reply: (body: Body) => Answer | Promise<Answer>) {
  const asked: Body[] = [];
  const client = { functions: { invoke: async (_name: string, { body }: { body: Body }) => {
    asked.push(body);
    return reply(body);
  } } } as unknown as SupabaseClient;
  return { client, asked };
}

let account: unknown = null;
let mounted: Mounted | null = null;

beforeEach(() => {
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
    .mockReturnValue({ timeZone: "America/New_York" } as Intl.ResolvedDateTimeFormatOptions);
});
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  window.localStorage.clear();
  vi.restoreAllMocks();
});

let readBarsAgain = () => {};
const ignore = () => {};
const catalogs = { en, de, es, ja, "pt-BR": ptBr };
type Locale = keyof typeof catalogs;

/* The provider carries only what /app sends, so a word the screen needs and
   the page does not load fails here and not in front of a reader. */
async function open(client: SupabaseClient, props: Partial<Parameters<typeof UsageHistory>[0]> = {}, locale: Locale = "en") {
  mounted = render(createElement(NextIntlClientProvider, {
    locale, messages: appMessagesFor(catalogs[locale], "/app"),
    children: createElement(function Hub() {
      const [revision, setRevision] = useState(0);
      readBarsAgain = () => setRevision(value => value + 1);
      return createElement(UsageHistory, {
        client, now: NOW, shown: [], revision, trialOffered: false, onStartTrial: ignore, onUnsupported: ignore, ...props,
      });
    }),
  }));
  await flush(3);
  return mounted.container;
}
const press = (node: Element | null | undefined) => {
  expect(node).toBeTruthy();
  mounted?.run(() => { node!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
};
const bars = (root: Element) => all<SVGRectElement>(root as HTMLElement, "rect[data-day]");

describe("the request", () => {
  it("asks for the browser's own zone and carries no device", async () => {
    const { client, asked } = service(() => history());
    expect(await readUsageHistory(client)).toMatchObject({ ok: true });
    expect(asked).toEqual([{ action: "history_daily", days: 90, time_zone: "America/New_York" }]);
  });

  it("falls back to UTC once when the server refuses the zone, and says so", async () => {
    const { client, asked } = service(body =>
      body.time_zone === "UTC" ? history(line([["2026-12-24", 63]])) : refused(400, "invalid time zone"));
    const root = await open(client);
    expect(asked.map(body => body.time_zone)).toEqual(["America/New_York", "UTC"]);
    expect(root.textContent).toContain(copy.utc);

    const never = service(() => refused(400, "invalid time zone"));
    expect(await readUsageHistory(never.client)).toEqual({ ok: false, reason: "unavailable" });
    expect(never.asked).toHaveLength(2);
  });

  it("drops what it cannot read and keeps the rest", async () => {
    const { client } = service(() => ok({ since: null, series: [
      null, { provider: "CLAUDE" }, line([["yesterday", 5], ["2026-12-24", -1], ["2026-12-23", 7]] as [string, number][]),
    ] }));
    const answer = await readUsageHistory(client);
    expect(answer.ok && answer.value.series.map(row => [...row.points])).toEqual([[["2026-12-23", 7]]]);
    expect(await readUsageHistory(service(() => ok({ rows: [] })).client)).toEqual({ ok: false, reason: "unavailable" });
  });
});

describe("the days", () => {
  it("counts a daylight saving week as seven days, each once", () => {
    // New York leaves daylight saving on 1 November and enters it on 8 March.
    const zone = { timeZone: "America/New_York", since: null, series: [] };
    expect(historyDays(zone, 7, "2026-11-04T04:30:00Z")).toEqual([
      "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03",
    ]);
    expect(historyDays(zone, 3, "2026-03-09T04:30:00Z")).toEqual(["2026-03-07", "2026-03-08", "2026-03-09"]);
  });
});

describe("the forecast", () => {
  const rule = (value: number, reset: string, seen?: string) => {
    const { from, to, reset_at } = pace(value, reset, seen);
    return historyForecast({ provider: "CLAUDE", meter: WEEK, accountId: "a", points: new Map(), pace: {
      from: { value: from.value, observedAt: from.observed_at }, to: { value: to.value, observedAt: to.observed_at }, resetAt: reset_at,
    } } satisfies HistorySeries, NOW);
  };
  it("names the moment before the reset, and only then", () => {
    // 40 to 60 in ten hours leaves 40, which is twenty hours more.
    expect(rule(60, "2026-12-26T00:00:00Z")).toBe(Date.parse("2026-12-25T13:58:00Z"));
    expect(rule(60, "2026-12-25T06:00:00Z")).toBe("lasts");
  });
  it("says nothing without a pace, after the reset or from a stale reading", () => {
    expect(rule(40, "2026-12-26T00:00:00Z")).toBeNull();
    expect(rule(120, "2026-12-26T00:00:00Z")).toBeNull();
    expect(rule(60, "2026-12-24T17:59:00Z")).toBeNull();
    expect(rule(60, "2026-12-26T00:00:00Z", "2026-12-24T16:00:00Z")).toBeNull();
  });
  it.each(["from", "to"] as const)("keeps the chart but refuses a pace marked stale at %s", async (end) => {
    const pair = pace(60, "2026-12-26T00:00:00Z");
    const { client } = service(() => history(line([["2026-12-24", 60]], {
      pace: { ...pair, [end]: { ...pair[end], stale: true } },
    })));
    const root = await open(client);
    expect(bars(root)).toHaveLength(1);
    expect(root.textContent).not.toContain("At this pace");
  });
  it("is one sentence on the screen for each answer", async () => {
    const { client } = service(() => history(
      line([["2026-12-24", 60]], { pace: pace(60, "2026-12-26T00:00:00Z") }),
      line([["2026-12-24", 60]], { meter: "FIVE_HOUR", pace: pace(60, "2026-12-25T06:00:00Z") }),
      line([["2026-12-24", 60]], { meter: "SEVEN_DAY_OPUS" }),
    ));
    const root = await open(client);
    // 13:58 UTC on the 25th is 08:58 in New York.
    expect(root.textContent!.match(/At this pace[^.]*\./gu)).toEqual([
      "At this pace it lasts until it resets.",
      "At this pace it is full on Friday at 8:58 AM, before it resets.",
    ]);
  });
  it("writes the weekday without a dash in Portuguese", async () => {
    const { client } = service(() => history(line([["2026-12-24", 60]], { pace: pace(60, "2026-12-26T00:00:00Z") })));
    const root = await open(client, {}, "pt-BR");
    expect(root.textContent).toContain("Neste ritmo, enche antes de reiniciar: sexta, 08:58.");
  });
});

describe("the chart and its table", () => {
  it("leaves a missing day empty and says the same numbers in the table", async () => {
    const { client } = service(() => history(line([["2026-12-20", 12], ["2026-12-22", 71], ["2026-12-23", 130], ["2026-12-24", 0]])));
    const root = await open(client);
    press(byText(root, "button", "7 days"));
    // Seven slots, 18 to 24. The 21st has no reading, so nothing stands there.
    expect(bars(root).map(bar => bar.dataset.day)).toEqual(["2026-12-20", "2026-12-22", "2026-12-23", "2026-12-24"]);
    expect(bars(root).map(bar => Math.floor(parseFloat(bar.getAttribute("x")!) / (100 / 7)))).toEqual([2, 4, 5, 6]);
    expect(bars(root).map(bar => bar.dataset.band)).toEqual(["green", "yellow", "red", "green"]);
    expect(root.querySelectorAll("path[d], polyline")).toHaveLength(root.querySelectorAll(".ol-provider-mark path[d]").length);
    expect(all(root, "tbody tr").map(row => row.textContent)).toEqual([
      "Sun, Dec 2012%", "Tue, Dec 2271%", "Wed, Dec 23100%", "Thu, Dec 240%",
    ]);
    // Nothing is drawn above the top, and a day at zero is not a gap.
    for (const bar of bars(root)) expect(parseFloat(bar.getAttribute("y")!)).toBeGreaterThanOrEqual(0);
    expect(parseFloat(bars(root).at(-1)!.getAttribute("y")!)).toBeLessThan(100);
    expect(root.querySelector("figcaption")!.textContent).toBe("Highest: 100% on December 23.");
  });

  it("names the day that really was the highest, also above one hundred percent", async () => {
    const { client } = service(() => history(line([["2026-12-23", 125], ["2026-12-24", 103]])));
    const root = await open(client);
    expect(root.querySelector("figcaption")!.textContent).toBe("Highest: 100% on December 23.");
  });

  it("shows the bars' own names, marks and accounts, and slices the ranges without asking again", async () => {
    const { client, asked } = service(() => history(
      line([["2026-10-01", 20], ["2026-12-24", 30]]),
      line([["2026-10-01", 50]], { account_id: "claude-old" }),
      line([["2026-12-24", 5]], { provider: "CODEX", account_id: "codex-one", meter: "PRIMARY" }),
    ));
    const shown = [{ provider: "CLAUDE", accountId: "claude-one", accountLabel: "Account 1" }] as Snapshot[];
    const root = await open(client, { shown });
    expect(all(root, "h3").map(node => node.textContent)).toEqual(["Codex", "ClaudeAccount 1"]);
    expect(all(root, "h4").map(node => node.textContent)).toContain(en.hub.claudeWeeklyAllModels);
    expect(all(root, "h3 .ol-provider-mark svg")).toHaveLength(2);
    press(byText(root, "button", "90 days"));
    // The account that left keeps a number of its own, never the name of the one still here.
    expect(all(root, "h3").map(node => node.textContent)).toEqual(["Codex", "ClaudeAccount 2", "ClaudeAccount 1"]);
    expect(byText(root, "button", "90 days")!.getAttribute("aria-pressed")).toBe("true");
    expect(asked).toHaveLength(1);
  });

  it("draws in every language with no word missing", async () => {
    for (const locale of Object.keys(catalogs) as Locale[]) {
      const root = await open(service(() => history(line([["2026-12-24", 63]]))).client, {}, locale);
      expect(root.textContent).toContain(catalogs[locale].usageHistory.lead);
      expect(root.querySelector("details summary")!.textContent).toContain(catalogs[locale].usageHistory.table);
      mounted!.unmount();
    }
  });
});

describe("the states", () => {
  const says = async (reply: Answer, props = {}) => (await open(service(() => reply).client, props)).textContent;

  it("says it is loading", async () => {
    const root = await open(service(() => new Promise<Answer>(() => {})).client);
    expect(root.querySelector('[role="status"]')!.textContent).toBe(copy.loading);
  });
  it("tells an account with nothing collected when the first reading comes", async () => {
    expect(await says(ok({ since: null, series: [] }))).toContain(copy.firstReadings);
  });
  it("tells an account with nothing in these days since when it collects", async () => {
    const text = await says(ok({ since: "2026-12-01T03:00:00Z", series: [line([["2026-11-30", 4]])] }), { now: "2027-01-20T18:00:00Z" });
    expect(text).toContain(copy.empty);
    // Three in the morning in UTC is still the evening before in New York.
    expect(text).toContain("Collecting since November 30, 2026.");
  });
  it("offers the plan the way the other Pro places do", async () => {
    const onStartTrial = vi.fn();
    const root = await open(service(() => refused(403, "feature required")).client, { trialOffered: true, onStartTrial });
    expect(root.textContent).toContain(copy.plan);
    press(all(root, "button").find(node => node.textContent!.includes(en.hub.trial.start)));
    expect(onStartTrial).toHaveBeenCalledOnce();
    mounted!.unmount();
    const paid = await open(service(() => refused(403, "feature required")).client);
    expect(byText(paid, "a", en.hub.alerts.pro)!.getAttribute("href")).toBe("/pro");
  });
  it("says it is switched off, and that a lost session needs a sign in", async () => {
    expect(await says(refused(503, "feature temporarily unavailable"))).toContain(en.hub.cloud.disabled);
    expect(await says(refused(401, "unauthorized"))).toContain(copy.signIn);
  });
  it("asks again after a lost connection, and keeps what it had when a later read fails", async () => {
    let online = false;
    const { client, asked } = service(() => {
      if (!online) throw new TypeError("offline");
      return history(line([["2026-12-24", 63]]));
    });
    const root = await open(client);
    expect(root.textContent).toContain(copy.unavailable);
    online = true;
    press(byText(root, "button", en.hub.syncFailed.retry));
    await flush(3);
    expect(bars(root)).toHaveLength(1);

    online = false;
    mounted!.run(() => readBarsAgain());
    await flush(3);
    expect(asked).toHaveLength(3);
    expect(bars(root)).toHaveLength(1);
    expect(root.textContent).not.toContain(copy.unavailable);
  });
  it("drops an answer that a newer question has overtaken", async () => {
    const late: ((answer: Answer) => void)[] = [];
    const root = await open(service(() => new Promise(resolve => { late.push(resolve); })).client);
    mounted!.run(() => readBarsAgain());
    await mounted!.run(async () => { late[1](history(line([["2026-12-24", 63]]))); });
    await mounted!.run(async () => { late[0](history(line([["2026-12-23", 10], ["2026-12-24", 10]]))); });
    await flush(2);
    expect(bars(root).map(bar => bar.dataset.day)).toEqual(["2026-12-24"]);
  });
  it("hands an older server back to the hub", async () => {
    const onUnsupported = vi.fn();
    await open(service(() => refused(400, "unknown action")).client, { onUnsupported });
    expect(onUnsupported).toHaveBeenCalledOnce();
  });
});

describe("the place in the hub", () => {
  let auth: (event: string, session: unknown) => void;
  const person = (id: string) => ({ user: { id, email: `${id}@example.com`, user_metadata: { [ONBOARDED_METADATA_KEY]: true } } });
  const hub = async (reply: (body: Body) => Answer | Promise<Answer>) => {
    let entitlement: Body | null = null;
    account = {
      ...service((body = {}) => {
        if (body.action === "history_daily") return reply(body);
        if (body.action === "start_trial") {
          entitlement = { plan_state: "trialing", trial_ends_at: new Date(Date.now() + 30 * 86_400_000).toISOString() };
        }
        return ok({ rows: [], devices: [], entitlement });
      }).client,
      auth: {
        getSession: async () => ({ data: { session: person("one") }, error: null }),
        onAuthStateChange: (callback: typeof auth) => {
          auth = callback;
          return { data: { subscription: { unsubscribe() {} } } };
        },
        stopAutoRefresh: async () => {}, startAutoRefresh: async () => {}, updateUser: async () => ({ error: null }),
      },
    };
    const { Dashboard } = await import("@/app/app/dashboard");
    mounted = render(createElement(NextIntlClientProvider, {
      locale: "en", messages: appMessagesFor(en, "/app"), children: createElement(Dashboard, { lockup: null }),
    }));
    await flush(6);
    return mounted.container;
  };
  const entry = (root: HTMLElement) => {
    press(root.querySelector(`[aria-label="${en.hub.menu.open}"]`));
    return byText(root, ".ol-menu button", en.hub.menu.history);
  };

  it("is not there at all for an older server", async () => {
    const root = await hub(() => refused(400, "unknown action"));
    expect(entry(root)).toBeNull();
    expect(byText(root, ".ol-menu button", en.hub.menu.settings)).not.toBeNull();
  });

  it("opens from the menu and goes back to the bars", async () => {
    const root = await hub(() => history(line([["2026-12-24", 63]])));
    press(entry(root));
    await findByText(root, copy.lead);
    press(byText(root, "button", en.hub.backToBars));
    expect(root.textContent).not.toContain(copy.lead);
  });

  it("opens by itself when Pro starts from the header", async () => {
    let paid = false;
    const root = await hub(() => paid ? history(line([["2026-12-24", 63]])) : refused(403, "feature required"));
    press(entry(root));
    await findByText(root, copy.plan);
    paid = true;
    press(byText(root, "button", en.hub.trial.header.start));
    await findByText(root, copy.lead);
  });

  it("never shows the answer of the account that just left", async () => {
    const late: ((answer: Answer) => void)[] = [];
    const root = await hub(body => body.days === 1 ? history() : new Promise(resolve => { late.push(resolve); }));
    press(entry(root));
    await flush(3);
    expect(late).toHaveLength(1);
    await mounted!.run(async () => { auth("SIGNED_IN", person("two")); });
    await flush(3);
    press(entry(root));
    await flush(3);
    expect(late.length).toBeGreaterThan(1);
    await mounted!.run(async () => { late[0](history(line([["2026-12-24", 63]]))); });
    await flush(3);
    expect(bars(root)).toHaveLength(0);
    expect(root.textContent).toContain(copy.loading);
    await mounted!.run(async () => { late.at(-1)!(ok({ since: null, series: [] })); });
    await findByText(root, copy.firstReadings);
  });
});
