import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { createElement, type ReactElement } from "react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CliPageView } from "@/app/app/cli/cli-page-view";
import { Dashboard } from "@/app/app/dashboard";
import { ProPortal } from "@/components/pro-portal";
import { authStorageKey, createAccountClient, writeKeepSignedIn } from "@/lib/account-client";
import { ONBOARDED_METADATA_KEY } from "@/lib/onboarding";
import { INTENT_TTL_MS, pendingIntent, rememberIntent } from "@/lib/pending-intent";
import { CODE_EMAIL } from "@/lib/sign-in";
import { all, byText, flush, messages, render, type Mounted } from "./render";

/**
 * Signing in with the code from the email, through the installed Supabase
 * client and a stubbed network. The code has to work where a link cannot: in
 * an installed app, which shares no storage with the browser that opens the
 * mail. And whoever does leave the page to sign in comes back to it.
 */

vi.mock("@/i18n/navigation", () => ({ Link: "a" }));
vi.mock("@/lib/pro", async (original) => ({
  ...await original<typeof import("@/lib/pro")>(),
  SUPABASE_URL: "https://code.test", SUPABASE_ANON_KEY: "synthetic", proConfigurationReady: true,
}));

const copy = messages.signIn;
const EMAIL = "person@example.com";
const CODE = "482913";
const verifierKey = authStorageKey() + "-code-verifier";
const session = (id: string) => ({
  user: { id, email: id + "@account.test", user_metadata: { [ONBOARDED_METADATA_KEY]: true } },
  access_token: id + "-access", refresh_token: id + "-refresh", expires_in: 3600, token_type: "bearer",
});
const refusal = (status: number, error_code: string, msg: string) => () =>
  Response.json({ code: status, error_code, msg }, { status });
const offline = () => { throw new TypeError("Failed to fetch"); };
const WRONG = refusal(403, "otp_expired", "Token has expired or is invalid");
const TOO_MANY = refusal(429, "over_request_rate_limit", "Request rate limit reached");
const TOO_SOON = refusal(429, "over_email_send_rate_limit",
  "For security purposes, you can only request this after 47 seconds.");

type Answer = () => Response | Promise<Response>;
let requests: { path: string; body: Record<string, unknown> }[] = [];
let sendAnswer: Answer;
let codeAnswer: Answer;
let entitlement: { plan_state: string } | null;
let mounted: Mounted | undefined;
let leave: ReturnType<typeof vi.fn<(url: string) => void>>;
let said: unknown[] = [];
const place = window.location;

const visit = (path: string) => window.history.replaceState(null, "", path);
const to = (path: string) => requests.filter(request => request.path.startsWith("/auth/v1/" + path));

beforeEach(() => {
  visit("/app");
  requests = [];
  said = [];
  sendAnswer = () => Response.json({});
  codeAnswer = () => Response.json(session("person"));
  entitlement = { plan_state: "expired" };
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, search } = new URL(String(input), window.location.origin);
    requests.push({ path: pathname + search, body: JSON.parse(String(init?.body ?? "{}")) });
    if (pathname === "/auth/v1/otp") return sendAnswer();
    if (pathname === "/auth/v1/verify") return codeAnswer();
    if (pathname === "/auth/v1/authorize") return new Response(null, { status: 302 });
    if (pathname === "/auth/v1/token") return Response.json(session("person"));
    if (pathname === "/auth/v1/logout") return new Response(null, { status: 204 });
    if (pathname === "/functions/v1/entitlement") {
      return Response.json({ entitlement, devices: [] });
    }
    return Response.json({ rows: [], keys: [] });
  });
  /* jsdom cannot leave a page, so this only writes down where it was sent. */
  leave = vi.fn();
  Object.defineProperty(window, "location", { configurable: true, value: new Proxy({}, {
    get: (_, key) => key === "replace" || key === "assign" ? leave : Reflect.get(place, key),
  }) });
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...words) => { said.push(...words.map(String)); });
  }
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).scrollIntoView;
  Object.defineProperty(window, "location", { configurable: true, value: place });
});

const HOSTS: Record<string, () => ReactElement> = {
  "/app": () => createElement(Dashboard, { lockup: null }),
  "/app/cli": () => createElement(CliPageView),
  "/pro": () => createElement(ProPortal, { locale: "en", features: "" }),
  "/pt-BR/pro": () => createElement(ProPortal, { locale: "pt-BR", features: "" }),
};

async function open(path = window.location.pathname + window.location.search) {
  visit(path);
  mounted?.unmount();
  mounted = render(createElement(NextIntlClientProvider, { locale: "en", messages, now: new Date(0),
    children: HOSTS[window.location.pathname]() }));
  await settle();
}
const settle = () => flush(8);
const text = () => mounted!.container.textContent ?? "";
const button = (label: string) => byText(mounted!.container, "button", label) as HTMLButtonElement;
const codeField = () => mounted!.container.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
const emailField = () => mounted!.container.querySelector<HTMLInputElement>('input[type="email"]')!;

async function press(label: string) {
  expect(button(label), label).not.toBeNull();
  await mounted!.run(async () => { button(label).click(); });
  await settle();
}

async function type(field: HTMLInputElement, value: string) {
  await mounted!.run(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}

async function submit(field: HTMLInputElement) {
  await mounted!.run(async () => { field.form!.requestSubmit(); });
  await settle();
}

async function askForCode(path?: string) {
  await open(path);
  await press(copy.useEmail);
  await type(emailField(), EMAIL);
  await submit(emailField());
}

/** What a tab holds is only ever an address, never the code. */
const stored = () => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]);

describe("the code from the email", () => {
  it("signs in where the person is, once, without a verifier", async () => {
    await askForCode();
    expect(to("otp")).toHaveLength(1);
    expect(text()).toContain(EMAIL);
    /* Asked for this way the email carries no link, so the card names none either. */
    expect(text()).not.toMatch(/\blink\b/iu);
    expect(new URL(to("otp")[0].path, window.location.origin).searchParams.get("redirect_to")).toBe(CODE_EMAIL);
    for (const name of ["magic-link", "confirm-signup"]) {
      expect(readFileSync(`../../docs/email-templates/${name}.html`, "utf8")).toContain(`{{ if ne .RedirectTo "${CODE_EMAIL}" }}`);
    }
    expect(codeField().type).toBe("text");
    expect(codeField().inputMode).toBe("numeric");
    expect(codeField().labels?.[0]?.textContent).toBe(copy.codeLabel);
    expect(document.activeElement).toBe(codeField());

    for (const key of Object.keys(localStorage)) if (key.endsWith("-code-verifier")) localStorage.removeItem(key);
    let answer!: (response: Response) => void;
    codeAnswer = () => new Promise(resolve => { answer = resolve; });
    await type(codeField(), "482 91");
    expect(to("verify")).toHaveLength(0);
    await type(codeField(), "482 913 ");
    await submit(codeField());
    await type(codeField(), "482913");
    expect(to("verify").map(({ path, body }) => ({ path, ...body }))).toEqual([
      expect.objectContaining({ path: "/auth/v1/verify", email: EMAIL, token: CODE, type: "email" }),
    ]);
    expect(stored()).not.toContain(CODE);

    await mounted!.run(async () => { answer(Response.json(session("person"))); });
    await settle();
    expect(codeField()).toBeNull();
    expect(JSON.parse(localStorage.getItem(authStorageKey()!)!).user.id).toBe("person");
    expect(stored()).not.toContain(EMAIL);
    expect(leave).not.toHaveBeenCalled();
  });

  it("reads digits typed with a Japanese keyboard and a code pasted with its sentence", async () => {
    codeAnswer = WRONG;
    await askForCode();
    await type(codeField(), "４８２９１３");
    await type(codeField(), "Your code is 555 666.");
    expect(to("verify").map(({ body }) => body.token)).toEqual([CODE, "555666"]);
  });

  it("puts the session where the switch said", async () => {
    writeKeepSignedIn(false);
    await askForCode();
    expect(mounted!.container.querySelector('[role="switch"]')).toBeNull();
    await type(codeField(), CODE);
    expect(sessionStorage.getItem(authStorageKey()!)).toContain("person-access");
    expect(localStorage.getItem(authStorageKey()!)).toBeNull();
  });

  it.each([
    { cause: "a wrong or expired code", answer: WRONG, sentence: copy.codeWrong, kept: "" },
    { cause: "too many tries", answer: TOO_MANY, sentence: copy.tooMany, kept: CODE },
    { cause: "no connection", answer: offline, sentence: copy.failed, kept: CODE },
    { cause: "a broken service", answer: () => new Response("", { status: 503 }), sentence: copy.failed, kept: CODE },
  ])("says what to do after $cause", async ({ answer, sentence, kept }) => {
    await askForCode();
    codeAnswer = answer;
    await type(codeField(), CODE);
    expect(byText(mounted!.container, '[role="status"] > span', sentence)).not.toBeNull();
    expect(text()).toContain(EMAIL);
    /* A code the service refused is spent. One it never judged can be sent again. */
    expect(codeField().value).toBe(kept);
    expect(document.activeElement).toBe(codeField());
    codeAnswer = () => Response.json(session("person"));
    if (kept) await press(copy.codeSubmit);
    else {
      await type(codeField(), CODE);
      expect(to("verify")).toHaveLength(1);
      await type(codeField(), "777888");
    }
    expect(to("verify")).toHaveLength(2);
    expect(codeField()).toBeNull();
  });

  it("sends a new code, and says how long to wait when the service says so", async () => {
    await askForCode();
    sendAnswer = TOO_SOON;
    await press(copy.sendAgain);
    expect(text()).toContain("47 seconds");
    expect(codeField()).not.toBeNull();

    sendAnswer = TOO_MANY;
    await press(copy.sendAgain);
    expect(text()).toContain(copy.emailFailed);
    expect(text()).not.toMatch(/\d+ seconds/u);

    sendAnswer = () => Response.json({});
    await type(codeField(), "12");
    await press(copy.sendAgain);
    expect(text()).toContain(copy.resent);
    expect(codeField().value).toBe("");
    expect(to("otp").map(({ body }) => body.email)).toEqual([EMAIL, EMAIL, EMAIL, EMAIL]);
  });

  it("lets the address be corrected without a reload, and keeps a code that is still good", async () => {
    await askForCode();
    await press(copy.otherEmail);
    expect(codeField()).toBeNull();
    expect(emailField().value).toBe(EMAIL);
    expect(document.activeElement).toBe(emailField());
    expect(sessionStorage.length).toBe(0);
    /* Too soon for this address means its code is on the way already. */
    sendAnswer = TOO_SOON;
    await submit(emailField());
    expect(text()).toContain("47 seconds");
    await type(codeField(), CODE);
    expect(codeField()).toBeNull();
  });

  it("reads an email that never left as no connection", async () => {
    sendAnswer = offline;
    await askForCode();
    expect(text()).toContain(copy.failed);
    expect(codeField()).toBeNull();
    expect(stored()).not.toContain(EMAIL);
  });

  it.each(["/app", "/app/cli", "/pro"])("comes back to the code field after a reload of %s", async (path) => {
    await askForCode(path);
    await open();
    expect(text()).toContain(EMAIL);
    expect(document.activeElement).toBe(codeField());
    await type(codeField(), CODE);
    expect(to("verify").map(({ body }) => body.email)).toEqual([EMAIL]);
    expect(codeField()).toBeNull();
    expect(stored()).not.toContain(EMAIL);
  });

  it("forgets the address after an hour, on sign out and after a sign in elsewhere", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await askForCode();
    vi.setSystemTime(Date.now() + 60 * 60_000 - 1);
    await open();
    expect(codeField()).not.toBeNull();
    vi.setSystemTime(Date.now() + 1);
    await open();
    expect(codeField()).toBeNull();
    expect(stored()).not.toContain(EMAIL);

    await askForCode();
    const client = createAccountClient(true)!;
    await client.auth.signOut();
    expect(stored()).not.toContain(EMAIL);

    await askForCode();
    visit("/app?code=link-return");
    await client.auth.exchangeCodeForSession("link-return");
    await client.auth.stopAutoRefresh();
    expect(stored()).not.toContain(EMAIL);
  });

  it("keeps the code and the address out of every address and every log", async () => {
    codeAnswer = WRONG;
    await askForCode("/pro");
    await type(codeField(), CODE);
    codeAnswer = offline;
    await type(codeField(), "555666");
    for (const secret of [EMAIL, encodeURIComponent(EMAIL), CODE, "555666"]) {
      expect(requests.map(({ path }) => path).join()).not.toContain(secret);
      expect(window.location.href).not.toContain(secret);
      expect(said.join()).not.toContain(secret);
    }
    expect(stored()).not.toContain(CODE);
  });
});

describe("coming back to the page a sign in began on", () => {
  const started = () => new URL(to("authorize")[0].path, window.location.origin).searchParams.get("redirect_to")!;
  const pages = ["/pro", "/pro?plan=year", "/pt-BR/pro", "/pt-BR/pro?plan=month"];

  it("keeps shared links working when only tab storage is refused", () => {
    const storage = vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => { throw new Error("refused"); });
    try {
      expect(rememberIntent({ kind: "trial" })).toBe(true);
      expect(pendingIntent()).toEqual({ kind: "trial" });
    } finally { storage.mockRestore(); }
  });

  it("keeps a provider return in its own tab when another tab opens the hub", async () => {
    const page = "/pt-BR/pro?plan=year";
    await open(page);
    await press(copy.github);
    const original = { ...sessionStorage };
    leave.mockClear();
    sessionStorage.clear();
    await open("/app");
    expect(leave).not.toHaveBeenCalled();
    Object.assign(sessionStorage, original);
    await open("/app?code=provider-return");
    expect(leave).toHaveBeenLastCalledWith(page);
    expect(pendingIntent()).toBeNull();
  });

  it.each(pages)("returns to %s from a provider", async (page) => {
    await open(page);
    await press(copy.github);
    /* Supabase only ever hears about the addresses its dashboard already lists. */
    expect(started()).toBe(window.location.origin + "/app");
    await open("/app?code=provider-return");
    expect(leave).toHaveBeenLastCalledWith(page);
    expect(localStorage.getItem(authStorageKey()!)).toContain("person-access");
    expect(pendingIntent()).toBeNull();
  });

  it.each(pages)("stays on %s with the code, the plan still chosen", async (page) => {
    await askForCode(page);
    await type(codeField(), CODE);
    expect(leave).not.toHaveBeenCalled();
    expect(window.location.pathname + window.location.search).toBe(page);
    const chosen = all(mounted!.container, '[aria-current="true"]').map(node => node.textContent);
    const plan = new URL(window.location.href).searchParams.get("plan");
    expect(chosen).toEqual(plan === null ? [] : [expect.stringContaining(plan === "year" ? "$50" : "$5")]);
    /* Nothing is left to send this person away from the hub later. */
    expect(pendingIntent()).toBeNull();
  });

  it.each(["a code", "a provider"])("ends on the hub it began on, and on its trial, with %s", async (way) => {
    entitlement = null;
    for (const page of ["/app", "/app?trial=1"]) {
      localStorage.clear();
      requests = [];
      if (way === "a code") {
        await askForCode(page);
        await type(codeField(), CODE);
      } else {
        await open(page);
        await press(copy.google);
        leave.mockClear();
        expect(started()).toBe(window.location.origin + "/app");
        await open("/app?code=provider-return");
      }
      expect(leave).not.toHaveBeenCalled();
      expect(mounted!.container.querySelector(".ol-dashboard")).not.toBeNull();
      expect(text().includes(messages.hub.trial.title), page).toBe(page.includes("trial"));
    }
  });

  it("keeps the terminal's code with the code from the email", async () => {
    await askForCode("/app/cli?code=ABCDEFGH");
    await type(codeField(), CODE);
    expect(mounted!.container.querySelector<HTMLInputElement>("#cli-user-code")?.value).toBe("ABCDEFGH");
    expect(leave).not.toHaveBeenCalled();
  });

  it.each([
    { path: "https://evil.example", locale: "en" }, { path: "//evil.example", locale: "en" },
    { path: "/pro?plan=year&next=//evil.example", locale: "en" }, { path: "/pro", locale: "//evil.example" },
  ])("never follows $locale $path", async (place) => {
    sessionStorage.setItem("openlimiter-pending-intent", JSON.stringify({
      kind: "return", ...place, userId: null, expiresAt: Date.now() + INTENT_TTL_MS,
    }));
    localStorage.setItem(verifierKey, JSON.stringify("verifier"));
    await open("/app?code=provider-return");
    expect(localStorage.getItem(authStorageKey()!)).toContain("person-access");
    expect(leave).not.toHaveBeenCalled();
  });

  it("sends nobody anywhere without a sign in, for another person, or after ten minutes", async () => {
    const place = { kind: "return", path: "/pro", locale: "en" } as const;
    rememberIntent(place, "somebody-else");
    localStorage.setItem(verifierKey, JSON.stringify("verifier"));
    await open("/app?code=provider-return");
    expect(leave).not.toHaveBeenCalled();
    rememberIntent(place);
    await open("/app");
    expect(leave).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ["Date"] });
    rememberIntent(place);
    vi.setSystemTime(Date.now() + INTENT_TTL_MS);
    expect(pendingIntent()).toBeNull();
  });
});
