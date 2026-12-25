import { webcrypto } from "node:crypto";
import { createElement } from "react";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/app/app/dashboard";
import { ProPortal } from "@/components/pro-portal";
import { LOCALES, type Locale } from "@/i18n/locales";
import { authStorageKey, writeKeepSignedIn } from "@/lib/account-client";
import { ONBOARDED_METADATA_KEY } from "@/lib/onboarding";
import { pendingIntent } from "@/lib/pending-intent";
import { AUTHOR_EMAIL } from "@/lib/site";
import de from "../messages/de.json";
import es from "../messages/es.json";
import ja from "../messages/ja.json";
import ptBr from "../messages/pt-BR.json";
import { all, byText, flush, messages, render, type Mounted } from "./render";

/**
 * The two promises of the privacy page, through the installed Supabase client
 * and a stubbed service: a copy that is whole or is not saved at all, and a
 * deletion that only ever names and touches the account on screen.
 */

vi.mock("@/i18n/navigation", () => ({ Link: "a" }));
vi.mock("@/lib/pro", async (original) => ({
  ...await original<typeof import("@/lib/pro")>(),
  SUPABASE_URL: "https://rights.test", SUPABASE_ANON_KEY: "synthetic", proConfigurationReady: true,
}));

const copy = messages.accountData;
const SECTIONS = ["account", "plan", "billing", "devices", "current", "history", "spend", "activity", "alerts", "consents"];
const catalogs = { en: messages, de, es, ja, "pt-BR": ptBr } as Record<Locale, typeof messages>;

let expires = 0;
const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;
const token = (id: string, turn = 1) =>
  `${btoa('{"alg":"HS256"}')}.${btoa(JSON.stringify({ sub: id, turn, exp: expires }))}.synthetic`;
const session = (id: string, turn = 1) => ({
  user: { id, email: id + "@account.test", user_metadata: { [ONBOARDED_METADATA_KEY]: true } },
  access_token: token(id, turn), refresh_token: `${id}-refresh-${turn}`, expires_in: 3600, token_type: "bearer",
  expires_at: expires,
});

type Body = Record<string, unknown>;
type Answer = Response | Promise<Response>;
const refuse = (status: number, error: string, more = {}) => Response.json({ error, ...more }, { status });
const offline = () => { throw new TypeError("Failed to fetch"); };
const page = (section: unknown, rows: unknown[] = [], next: string | null = null) => Response.json({ section, rows, next });

let pages: Body[] = [];
let removals: { body: Body; bearer: string | null }[] = [];
let exportAnswer: (body: Body) => Answer;
let statusAnswer: () => Answer;
let removeAnswer: () => Answer;
let signIn: () => Answer;
let older = false;
let saved: { name: string; blob: Blob }[] = [];
let blobs: Map<string, Blob>;
let leave: ReturnType<typeof vi.fn<(url: string) => void>>;
let mounted: Mounted | undefined;
const place = window.location;

const status = (fresh = true, more = {}) => () => Response.json({ fresh, subscription: false, pending: false, ...more });

beforeEach(() => {
  older = false;
  expires = inAnHour();
  pages = [];
  removals = [];
  saved = [];
  blobs = new Map();
  exportAnswer = ({ section }) => page(section, [{ table: section + "_rows", id: 1 }]);
  statusAnswer = status();
  removeAnswer = () => Response.json({ state: "deleted" });
  signIn = () => Response.json(session("person", 2));
  Element.prototype.scrollIntoView = vi.fn();
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event("close")); };
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("BroadcastChannel", undefined);
  URL.createObjectURL = (blob: Blob) => { const url = "blob:" + blobs.size; blobs.set(url, blob); return url; };
  URL.revokeObjectURL = () => undefined;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, blob: blobs.get(this.href)! });
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), window.location.origin);
    const body = JSON.parse(String(init?.body ?? "{}")) as Body;
    if (pathname === "/functions/v1/account-deletion") {
      if (body.action === "status") return statusAnswer();
      removals.push({ body, bearer: new Headers(init?.headers).get("authorization") });
      return removeAnswer();
    }
    if (pathname === "/functions/v1/pro-service" && body.action === "export_account") {
      /* Without a section it is only the question whether this server knows the export. */
      if (body.section === undefined) return older ? refuse(400, "unknown action") : refuse(400, "invalid export request");
      pages.push(body);
      return exportAnswer(body);
    }
    if (pathname === "/auth/v1/otp") return Response.json({});
    if (pathname === "/auth/v1/verify" || pathname === "/auth/v1/token") return signIn();
    if (pathname === "/auth/v1/authorize") return new Response(null, { status: 302 });
    if (pathname === "/auth/v1/logout") return refuse(403, "user_not_found");
    if (pathname === "/functions/v1/entitlement") return Response.json({ entitlement: { plan_state: "active" }, devices: [] });
    return Response.json({ rows: [], keys: [] });
  });
  leave = vi.fn();
  Object.defineProperty(window, "location", { configurable: true, value: new Proxy({}, {
    get: (_, key) => key === "replace" || key === "assign" ? leave : Reflect.get(place, key),
  }) });
  localStorage.setItem(authStorageKey()!, JSON.stringify(session("person")));
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
  delete (Element.prototype as Partial<Element>).scrollIntoView;
  Object.defineProperty(window, "location", { configurable: true, value: place });
  window.history.replaceState(null, "", "/");
});

const settle = (times = 12) => flush(times);
async function open(path = "/pro", locale: Locale = "en") {
  window.history.replaceState(null, "", path);
  mounted?.unmount();
  mounted = render(createElement(NextIntlClientProvider, { locale, messages: catalogs[locale], now: new Date(0),
    children: path.startsWith("/app") ? createElement(Dashboard, { lockup: null }) : createElement(ProPortal, { locale, features: "" }) }));
  await settle();
}
const text = (node: Element | null = mounted!.container) => node?.textContent ?? "";
const dialog = () => mounted!.container.querySelector("dialog");
const button = (label: string, inside: Element = mounted!.container) =>
  byText(inside as HTMLElement, "button", label) as HTMLButtonElement | null;
async function press(label: string, inside?: Element | null) {
  const found = button(label, inside ?? undefined);
  expect(found, label).not.toBeNull();
  await mounted!.run(async () => { found!.click(); });
  await settle();
}
async function type(field: HTMLInputElement, value: string) {
  await mounted!.run(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}
async function openDialog(path?: string) {
  await open(path);
  await press(copy.remove.start);
  expect(dialog()?.open).toBe(true);
}
const contents = (blob: Blob) => new Promise<{ exported_at: string; sections: Record<string, Body[]> }>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(JSON.parse(String(reader.result)));
  reader.readAsText(blob);
});
const rows = (count: number, from = 0) => Array.from({ length: count }, (_, id) => ({ table: "usage_samples", id: id + from, used_percent: 63 }));

describe("a copy of everything", () => {
  it("puts every page of every section into one file, in order", async () => {
    exportAnswer = ({ section, after }) => section !== "history" ? page(section, [{ table: "t", section }])
      : after === undefined ? page(section, rows(1000), "a") : after === "a" ? page(section, rows(1000, 1000), "b") : page(section, rows(3, 2000));
    await open();
    await press(copy.copy.start);
    expect(pages.filter(({ section }) => section === "history")).toEqual([
      { action: "export_account", section: "history" },
      { action: "export_account", section: "history", after: "a" },
      { action: "export_account", section: "history", after: "b" },
    ]);
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toMatch(/^openlimiter-data-\d{4}-\d{2}-\d{2}\.json$/u);
    const file = await contents(saved[0].blob);
    expect(Object.keys(file.sections)).toEqual(SECTIONS);
    expect(file.sections.history.map(({ id }) => id)).toEqual(Array.from({ length: 2003 }, (_, id) => id));
    expect(file.sections.plan).toEqual([{ table: "t", section: "plan" }]);
    expect(all<HTMLAnchorElement>(mounted!.container, "a[download]").map(({ download }) => download)).toEqual([saved[0].name]);
  });

  it("shows how far it is", async () => {
    let finish!: (answer: Response) => void;
    exportAnswer = ({ section, after }) => section !== "history" ? page(section)
      : after === undefined ? page(section, rows(1000), "a") : new Promise((resolve) => { finish = resolve; });
    await open();
    await press(copy.copy.start);
    expect(mounted!.container.querySelector("progress")).toMatchObject({ value: 5, max: 10 });
    expect(text()).toContain("Step 6 of 10: History");
    expect(text()).toContain("1,000 rows so far");
    /* It keeps the focus while it works, and a second press starts nothing. */
    expect(button(copy.copy.start)!.getAttribute("aria-disabled")).toBe("true");
    const asked = pages.length;
    await press(copy.copy.start);
    expect(pages).toHaveLength(asked);
    expect(saved).toEqual([]);
    await mounted!.run(async () => { finish(page("history")); });
    await settle();
    expect(saved).toHaveLength(1);
    expect(mounted!.container.querySelector("progress")).toBeNull();
  });

  it("asks for a failed page again and still saves the whole", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let lost = 2;
    exportAnswer = ({ section }) => section === "billing" && lost-- > 0 ? refuse(503, "hosted service unavailable") : page(section, [{ table: "t" }]);
    await open();
    await press(copy.copy.start);
    await mounted!.run(async () => { await vi.runAllTimersAsync(); });
    await settle();
    expect(pages.map(({ section }) => section)).toEqual(["account", "plan", "billing", "billing", "billing", ...SECTIONS.slice(3)]);
    expect(Object.keys((await contents(saved[0].blob)).sections)).toEqual(SECTIONS);
  });

  it.each<[string, (body: Body) => Answer, number]>([
    ["a page that never comes", () => offline(), 3],
    ["a service that keeps failing", () => refuse(503, "hosted service unavailable"), 3],
    ["an answer for another section", () => page("plan"), 3],
    ["an answer without rows", ({ section }) => Response.json({ section, next: null }), 3],
    ["a row that is none", ({ section }) => page(section, [null]), 3],
    ["a page that points at itself", ({ section, after }) => page(section, [], String(after ?? "a")), 4],
  ])("saves nothing after %s", async (_, answer, asked) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    exportAnswer = (body) => body.section === "alerts" ? answer(body) : page(body.section, [{ table: "t" }]);
    await open();
    await press(copy.copy.start);
    await mounted!.run(async () => { await vi.runAllTimersAsync(); });
    await settle();
    expect(pages.filter(({ section }) => section === "alerts")).toHaveLength(asked);
    expect(pages.some(({ section }) => section === "consents")).toBe(false);
    expect(saved).toEqual([]);
    expect(mounted!.container.querySelector("a[download], details")).toBeNull();
    expect(text(mounted!.container.querySelector('[role="alert"]'))).toBe(copy.copy.failed);
    expect(button(copy.copy.start)!.getAttribute("aria-disabled")).toBe("false");
  });

  it("waits as told and carries on from the same page without losing rows", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date(2026, 11, 24, 14, 20) });
    expires = inAnHour();
    localStorage.setItem(authStorageKey()!, JSON.stringify(session("person")));
    let limited = true;
    exportAnswer = ({ section, after }) => section !== "history" ? page(section)
      : !after ? page(section, rows(2), "a")
      : limited ? refuse(429, "rate_limited", { retry_after: 900 }) : page(section, rows(1, 2));
    await open();
    await press(copy.copy.start);
    expect(text()).toContain("2 rows so far");
    expect(text()).toMatch(/resume.*2:35/u);
    limited = false;
    await mounted!.run(async () => { await vi.advanceTimersByTimeAsync(899_999); });
    expect(pages.filter(({ section }) => section === "history")).toHaveLength(2);
    expect(saved).toEqual([]);
    await mounted!.run(async () => { await vi.advanceTimersByTimeAsync(1); });
    await settle();
    expect(pages.filter(({ section }) => section === "history").map(row => row.after)).toEqual([undefined, "a", "a"]);
    expect((await contents(saved[0].blob)).sections.history).toEqual(rows(3));
  });

  it.each([
    [refuse(503, "export disabled"), copy.copy.off], [refuse(401, "authentication required"), copy.copy.signedOut],
  ])("does not repeat a question that has its answer", async (answer, sentence) => {
    exportAnswer = () => answer.clone();
    await open();
    await press(copy.copy.start);
    expect(pages).toHaveLength(1);
    expect(text(mounted!.container.querySelector('[role="alert"]'))).toBe(sentence);
    expect(saved).toEqual([]);
  });

  it("shows the same data as closed tables, the long ones from the top", async () => {
    exportAnswer = ({ section }) => section === "history" ? page(section, rows(431))
      : section === "account" ? page(section, [{ table: "profiles", email: "person@account.test", tags: ["a"], left: null }, { table: "sign_in", via: "google" }])
        : page(section);
    await open();
    await press(copy.copy.start);
    const sections = all<HTMLDetailsElement>(mounted!.container, "details");
    expect(sections).toHaveLength(SECTIONS.length);
    expect(sections.every((node) => !node.open)).toBe(true);
    const account = sections[0];
    expect(all(account, "table")).toHaveLength(2);
    expect(all(account, "th").map(text)).toEqual(["email", "tags", "left", "via"]);
    expect(all(account, "td").map(text)).toEqual(["person@account.test", '["a"]', "", "google"]);
    const history = sections[SECTIONS.indexOf("history")];
    expect(all(history, "tbody tr")).toHaveLength(200);
    expect(text(history)).toContain("The first 200 of 431 rows. The file has all of them.");
    expect(text(sections[1])).toContain(copy.tables.empty);
  });

  it("drops the answer when somebody else has signed in meanwhile", async () => {
    let finish!: (answer: Response) => void;
    exportAnswer = ({ section }) => section === "consents" ? new Promise((resolve) => { finish = resolve; }) : page(section);
    statusAnswer = status(false);
    signIn = () => Response.json(session("other"));
    await open();
    await press(copy.copy.start);
    await press(copy.remove.start);
    await signInAgain();
    expect(text()).toContain("other@account.test");
    expect(dialog()).toBeNull();
    await mounted!.run(async () => { finish(page("consents")); });
    await settle();
    expect(saved).toEqual([]);
  });

  it("asks for nothing in the name of somebody who signed in from another tab", async () => {
    exportAnswer = ({ section }) => {
      if (section === "plan") localStorage.setItem(authStorageKey()!, JSON.stringify(session("other")));
      return page(section);
    };
    await open();
    await press(copy.copy.start);
    expect(pages.map(({ section }) => section)).toEqual(["account", "plan"]);
    expect(saved).toEqual([]);
    expect(text()).toContain(copy.copy.signedOut);
  });

  it("withholds the file and preview if storage changes during the last page", async () => {
    exportAnswer = ({ section }) => {
      if (section === "consents") localStorage.setItem(authStorageKey()!, JSON.stringify(session("other")));
      return page(section, rows(1));
    };
    await open();
    await press(copy.copy.start);
    expect(saved).toHaveLength(0);
    expect(mounted!.container.querySelector("a[download], details")).toBeNull();
    expect(text()).toContain(copy.copy.signedOut);
  });

  it("drops the preview and download link on an account change before the auth event", async () => {
    await open();
    await press(copy.copy.start);
    expect(mounted!.container.querySelector("a[download]")).not.toBeNull();
    await mounted!.run(async () => {
      localStorage.setItem(authStorageKey()!, JSON.stringify(session("other")));
      window.dispatchEvent(new StorageEvent("storage", { key: authStorageKey() }));
    });
    expect(mounted!.container.querySelector("a[download], details")).toBeNull();
  });
});

/** The code from the email, typed into the card inside the dialog. */
async function signInAgain() {
  await press(copy.remove.signIn, dialog());
  await press(messages.signIn.useEmail, dialog());
  await mounted!.run(async () => { dialog()!.querySelector<HTMLInputElement>('input[type="email"]')!.form!.requestSubmit(); });
  await settle();
  await type(dialog()!.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "482913");
}

describe("an older server", () => {
  it.each<[string, () => Answer]>([["404", () => refuse(404, "NOT_FOUND")], ["a refused preflight", offline]])(
    "leaves one line about email and no button, with %s for the deletion", async (_, answer) => {
      older = true;
      statusAnswer = answer;
      await open();
      expect(text()).toContain(copy.title);
      expect(mounted!.container.querySelector(`a[href="mailto:${AUTHOR_EMAIL}"]`)).not.toBeNull();
      expect(button(copy.copy.start)).toBeNull();
      expect(button(copy.remove.start)).toBeNull();
    });
});

describe("deleting the account", () => {
  const red = () => button(copy.remove.start, dialog()!);

  it("names the account, says what happens and starts on Cancel", async () => {
    statusAnswer = status(true, { subscription: true });
    await openDialog();
    expect(text(dialog())).toContain("person@account.test");
    for (const line of [copy.remove.devices, copy.remove.data, copy.remove.local]) expect(text(dialog())).toContain(line);
    expect(dialog()!.querySelector('a[href="/terms#refund"]')).not.toBeNull();
    expect(button(copy.copy.start, dialog()!)).not.toBeNull();
    expect(red()).not.toBeNull();
    expect(document.activeElement).toBe(button(copy.remove.cancel, dialog()!));
    await press(copy.remove.cancel, dialog());
    expect(dialog()).toBeNull();
    expect(removals).toEqual([]);
  });

  it("does not speak of a subscription there is none of", async () => {
    await openDialog();
    expect(dialog()!.querySelector('a[href="/terms#refund"]')).toBeNull();
  });

  it("offers only a new sign in when the last one is old, and carries on in the same dialog", async () => {
    statusAnswer = status(false);
    await openDialog();
    expect(text(dialog())).toContain("person@account.test");
    expect(red()).toBeNull();
    statusAnswer = status(true);
    await signInAgain();
    expect(dialog()?.open).toBe(true);
    expect(text(dialog())).toContain("person@account.test");
    expect(red()).not.toBeNull();
    expect(document.activeElement).toBe(button(copy.remove.cancel, dialog()!));
    expect(pendingIntent()).toBeNull();
    await press(copy.remove.start, dialog());
    expect(removals).toEqual([{ body: { action: "delete", confirm: "delete my account" }, bearer: "Bearer " + token("person", 2) }]);
  });

  it("fills in the address of this account for the new sign in", async () => {
    statusAnswer = status(false);
    await openDialog();
    await press(copy.remove.signIn, dialog());
    await press(messages.signIn.useEmail, dialog());
    expect(dialog()!.querySelector<HTMLInputElement>('input[type="email"]')!.value).toBe("person@account.test");
  });

  it.each(["person", "other"])("comes back from a provider to the dialog only as the same person: %s", async (who) => {
    statusAnswer = status(false);
    await openDialog();
    await press(copy.remove.signIn, dialog());
    await press(messages.signIn.github, dialog());
    expect(leave).toHaveBeenCalledTimes(1);
    leave.mockClear();
    signIn = () => Response.json(session(who, 2));
    statusAnswer = status(true);
    await open("/app?code=provider-return");
    if (who === "other") {
      expect(leave).not.toHaveBeenCalled();
      return;
    }
    expect(leave).toHaveBeenCalledWith("/pro?data=delete");
    await open("/pro?data=delete");
    expect(dialog()?.open).toBe(true);
    expect(text(dialog())).toContain("person@account.test");
    expect(red()).not.toBeNull();
    /* Read once. A reload or another account never opens it again. */
    expect(window.location.search).toBe("");
  });

  it("shows no delete button to somebody else who signs in there", async () => {
    statusAnswer = status(false);
    signIn = () => Response.json(session("other"));
    await openDialog();
    statusAnswer = status(true);
    await signInAgain();
    expect(text()).toContain("other@account.test");
    expect(dialog()).toBeNull();
  });

  it.each([["deleted", 200], ["in_progress", 202]] as const)("clears this browser and says it calmly: %s", async (state, code) => {
    const unsubscribe = vi.fn(async () => true);
    const unregister = vi.fn(async () => true);
    const dropped: string[] = [];
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      getRegistration: async () => ({ unregister, pushManager: {
        getSubscription: async () => unsubscribe.mock.calls.length ? null : { endpoint: "https://push.test/1", unsubscribe },
      } }),
    } });
    vi.stubGlobal("caches", {
      keys: async () => ["openlimiter-app-private-v1-x", "openlimiter-language"],
      delete: async (name: string) => { dropped.push(name); return true; },
    });
    localStorage.setItem("openlimiter-browser-push", JSON.stringify({ owner: "person", endpoint: "https://push.test/1" }));
    localStorage.setItem("openlimiter-app-live", JSON.stringify({ owner: "person", snapshots: [] }));
    localStorage.setItem("openlimiter-theme", "dark");
    writeKeepSignedIn(true);
    removeAnswer = () => Response.json({ state }, { status: code });
    await openDialog();
    await press(copy.remove.start, dialog());
    await settle();
    expect(dialog()).toBeNull();
    expect(text()).toContain(copy.removed[state].title);
    expect(text()).toContain(copy.removed[state].body);
    expect(document.activeElement).toBe(mounted!.container.querySelector("h1"));
    expect(text()).not.toContain(messages.signIn.title);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(dropped).toEqual(["openlimiter-app-private-v1-x"]);
    const left = Object.keys(localStorage).join();
    for (const gone of [authStorageKey()!, "openlimiter-browser-push", "openlimiter-app-live", "ol-push-debt"]) expect(left).not.toContain(gone);
    /* What a signed out visitor chose stays. */
    expect(localStorage.getItem("openlimiter-theme")).toBe("dark");
  });

  it("clears nothing once somebody else has signed in here from another tab", async () => {
    const other = JSON.stringify(session("other"));
    removeAnswer = () => {
      localStorage.setItem(authStorageKey()!, other);
      return Response.json({ state: "deleted" });
    };
    await openDialog();
    await press(copy.remove.start, dialog());
    expect(localStorage.getItem(authStorageKey()!)).toBe(other);
    expect(text()).not.toContain(copy.removed.deleted.title);
  });

  it("leaves a different login in the other store intact", async () => {
    const other = JSON.stringify(session("other"));
    sessionStorage.setItem(authStorageKey()!, other);
    await openDialog();
    await press(copy.remove.start, dialog());
    expect(sessionStorage.getItem(authStorageKey()!)).toBe(other);
    expect(localStorage.getItem(authStorageKey()!)).toBeNull();
  });

  it("does not remove another account's saved bars or push binding", async () => {
    await openDialog();
    const keys = ["openlimiter-app-live", "openlimiter-browser-push", "openlimiter-onboarded-other", "openlimiter-card-order-v1:user:other"];
    const other = JSON.stringify({ owner: "other", endpoint: "other" });
    for (const key of keys) localStorage.setItem(key, other);
    await press(copy.remove.start, dialog());
    for (const key of keys) expect(localStorage.getItem(key)).toBe(other);
  });

  it.each(["push", "worker", "cache"])("stops cleanup if a login arrives during %s", async step => {
    const other = JSON.stringify(session("other"));
    const change = (at: string) => {
      if (at === step) localStorage.setItem(authStorageKey()!, other);
    };
    const unsubscribe = vi.fn(async () => true);
    const unregister = vi.fn(async () => { change("worker"); return true; });
    const drop = vi.fn(async () => true);
    await openDialog();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {
      getRegistration: async () => ({ unregister, pushManager: {
        getSubscription: async () => { change("push"); return { unsubscribe }; },
      } }),
    } });
    vi.stubGlobal("caches", { keys: async () => { change("cache"); return ["openlimiter-app-private"]; }, delete: drop });
    await press(copy.remove.start, dialog());
    expect(localStorage.getItem(authStorageKey()!)).toBe(other);
    if (step === "push") expect(unsubscribe).not.toHaveBeenCalled();
    expect(drop).not.toHaveBeenCalled();
    expect(text()).not.toContain(copy.removed.deleted.title);
  });

  it.each(["storage", "cache", "worker", "push"])("says to clear browser data when %s cleanup fails", async step => {
    await openDialog();
    if (step === "storage") {
      localStorage.setItem("openlimiter-private", "left");
      const remove = Storage.prototype.removeItem;
      vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key) {
        if (key !== "openlimiter-private") remove.call(this, key);
      });
    }
    if (step === "cache") vi.stubGlobal("caches", { keys: async () => ["openlimiter-app-private"], delete: async () => false });
    if (step === "worker" || step === "push") Object.defineProperty(navigator, "serviceWorker", {
      configurable: true, value: { getRegistration: async () => ({
        unregister: async () => step !== "worker",
        pushManager: { getSubscription: async () => step === "push" ? { unsubscribe: async () => false } : null },
      }) },
    });
    await press(copy.remove.start, dialog());
    expect(text()).toContain(copy.removed.deleted.title);
    expect(text()).toContain("Clear this site");
    expect(text()).not.toContain(copy.removed.deleted.body);
    expect(localStorage.getItem(authStorageKey()!)).toBeNull();
  });

  it("sends an account on hold to a person", async () => {
    removeAnswer = () => refuse(409, "account_hold");
    await openDialog();
    await press(copy.remove.start, dialog());
    expect(text(dialog())).toContain("cannot be removed automatically");
    expect(dialog()!.querySelector(`a[href="mailto:${AUTHOR_EMAIL}"]`)).not.toBeNull();
    expect(red()).toBeNull();
    expect(localStorage.getItem(authStorageKey()!)).not.toBeNull();
  });

  it("asks for a new sign in when the fifteen minutes ran out in the dialog", async () => {
    removeAnswer = () => refuse(403, "sign_in_again");
    await openDialog();
    await press(copy.remove.start, dialog());
    expect(red()).toBeNull();
    expect(button(copy.remove.signIn, dialog()!)).not.toBeNull();
  });

  it.each<[string, () => Answer, string]>([
    ["nothing was deleted", status(true), copy.remove.failed],
    ["it cannot be known", () => refuse(401, "authentication required"), "may already be deleted"],
  ])("checks after a lost answer and says that %s", async (_, after, sentence) => {
    removeAnswer = offline;
    await openDialog();
    statusAnswer = after;
    await press(copy.remove.start, dialog());
    expect(removals).toHaveLength(1);
    expect(text(dialog())).toContain(sentence);
    expect(localStorage.getItem(authStorageKey()!)).not.toBeNull();
  });

  it("takes a lost answer for done once the service says it is under way", async () => {
    removeAnswer = offline;
    await openDialog();
    statusAnswer = status(true, { pending: true });
    await press(copy.remove.start, dialog());
    expect(text()).toContain(copy.removed.in_progress.title);
  });

  it("only says so when a deletion is already under way", async () => {
    statusAnswer = status(true, { pending: true });
    await open();
    expect(text()).toContain(copy.pending);
    expect(button(copy.copy.start)).toBeNull();
    expect(button(copy.remove.start)).toBeNull();
  });

  it("can ask again when the service did not answer", async () => {
    await open();
    statusAnswer = offline;
    await press(copy.remove.start);
    expect(red()).toBeNull();
    expect(text(dialog())).toContain(copy.remove.unreachable);
    statusAnswer = status();
    await press(messages.proPortal.accountError.retry, dialog());
    expect(red()).not.toBeNull();
  });
});

describe("in five languages", () => {
  it.each(LOCALES)("draws both rows and the dialog in %s", async (locale) => {
    const own = catalogs[locale].accountData;
    await open("/pro", locale);
    await press(own.copy.start);
    await press(own.remove.start);
    expect(text(dialog())).toContain(own.remove.data);
  });

  const leaves = (node: object, prefix = ""): [string, string][] => Object.entries(node).flatMap(([key, value]) =>
    typeof value === "string" ? [[prefix + key, value] as [string, string]] : leaves(value, prefix + key + "."));
  it.each(LOCALES)("has every sentence in %s, and each one can be drawn", (locale) => {
    const own = leaves(catalogs[locale].accountData);
    expect(own.map(([key]) => key)).toEqual(leaves(copy).map(([key]) => key));
    const t = createTranslator({ locale, messages: catalogs[locale], namespace: "accountData", onError: (error) => { throw error; } });
    const tag = (chunks: string) => chunks;
    for (const [key, value] of own) {
      const drawn = t.markup(key as never, { step: 1, total: 10, section: "x", count: 2, shown: 200, time: "14:35", name: "x", address: "x", mail: tag, file: tag, refund: tag } as never);
      expect(drawn, key).not.toMatch(/[{}<>]|\p{L}-\p{L}|[\u2010-\u2015]/u);
      if (locale !== "en" && /\s/u.test(leaves(copy).find(([name]) => name === key)![1])) {
        expect(value, key).not.toBe(leaves(copy).find(([name]) => name === key)![1]);
      }
    }
  });
});
