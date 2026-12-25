import { createElement } from "react";
import type { Session, SupabaseClient } from "@/lib/account-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudMeterPanel, CloudSpendRows } from "@/app/app/cloud-meter-panel";
import { OpenRouterCallbackView as OpenRouterCallbackPage } from "@/app/app/openrouter/callback/openrouter-callback-view";
import {
  cloudMeterKeyOf,
  cloudMeterKeysOf,
  deleteCloudKey,
  listCloudKeys,
  pollCloudKeyNow,
  storeCloudKey,
} from "@/lib/cloud-meter";
import {
  buildOpenRouterAuthorization,
  codeChallengeOf,
  exchangeOpenRouterCode,
  generateCodeVerifier,
  openRouterCallbackParams,
  storeOpenRouterVerifier,
  takeOpenRouterVerifier,
} from "@/lib/openrouter-oauth";
import { all, byText, flush, messages, render, type Mounted } from "./render";
import * as accountClient from "@/lib/account-client";

/**
 * Cloud metering and OpenRouter sign in: the pure contract parsing, the
 * transport against a scripted Supabase client, the PKCE math against RFC
 * 7636's own published vector, and the three screens (the Configuration
 * panel, the bars row, the callback page) against a stubbed fetch. Nothing
 * here reaches openrouter.ai or a real Supabase project.
 */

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

vi.mock("next/link", async () => {
  const { createElement: element } = await import("react");
  return {
    default: ({ href, children, ...rest }: { href: string; children?: unknown }) =>
      element("a", { href, ...rest }, children as never),
  };
});

let mounted: Mounted | null = null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function press(node: Element | null): void {
  expect(node).not.toBeNull();
  mounted?.run(() => {
    node?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function typeInto(input: Element | null, value: string): void {
  expect(input).not.toBeNull();
  mounted?.run(() => {
    const element = input as HTMLInputElement;
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(
      element,
      value,
    );
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** A refusal as the functions client hands it over: the response, its body still unread. */
function refusal(status: number, error?: string) {
  return { data: null, error: { context: error === undefined ? { status } : Response.json({ error }, { status }) } };
}

/* ------------------------------------------------------------- the contract */

describe("the wire shape", () => {
  it.each([null, true, false, "", "   "])("28: does not turn missing money %s into zero", (amount) => {
    expect(cloudMeterKeyOf({ id: "k1", provider: "xai", label: "Usage", amount, currency: "USD" }))
      .toMatchObject({ amount: null, currency: null });
  });

  it("19: reads the real poll field and ages an old successful amount", () => {
    const row = cloudMeterKeyOf({ id: "k1", provider: "xai", label: "Usage", amount: 10, currency: "USD", last_status: "ok", last_polled_at: "2026-09-08T12:00:00Z" });
    expect(row?.observedAt).toBe("2026-09-08T12:00:00.000Z");
    mounted = render(createElement(CloudSpendRows, { rows: [row!], now: "2026-09-08T12:06:00Z" }));
    expect(mounted.container.querySelector("[data-state=stale]")).not.toBeNull();
    expect(mounted.container.textContent).toContain("Observed");
    expect(mounted.container.textContent).toContain("Stale");
  });

  it("treats a future poll as stale with an unknown age", () => {
    const row = cloudMeterKeyOf({ id: "k1", provider: "xai", label: "Usage", amount: 10, currency: "USD", last_status: "ok", last_polled_at: "2026-09-08T12:01:00Z" });
    expect(row?.observedAt).toBe("2026-09-08T12:01:00.000Z");
    mounted = render(createElement(CloudSpendRows, { rows: [row!], now: "2026-09-08T12:00:00Z" }));
    expect(mounted.container.querySelector("[data-state=stale]")).not.toBeNull();
    expect(mounted.container.textContent).toContain("Observation age unknown");
    expect(mounted.container.querySelector(".sr-only")?.textContent).toContain("Stale");
  });
  it("parses a stored row and rejects one missing a required field", () => {
    const row = cloudMeterKeyOf({
      id: "k1",
      provider: "anthropic_admin",
      label: "Prod org",
      last_status: "ok",
    });
    expect(row).toEqual({
      id: "k1",
      provider: "anthropic_admin",
      label: "Prod org",
      lastStatus: "ok",
      amount: null,
      currency: null,
      observedAt: null,
    });
    expect(cloudMeterKeyOf({ id: "k1", provider: "not_a_provider", label: "x" })).toBeNull();
    expect(cloudMeterKeyOf({ id: "", provider: "xai", label: "x" })).toBeNull();
  });

  it("carries an amount only when a currency comes with it", () => {
    expect(
      cloudMeterKeyOf({ id: "k1", provider: "xai", label: "x", amount: 12.5, currency: "USD" }),
    ).toMatchObject({ amount: 12.5, currency: "USD" });
    expect(
      cloudMeterKeyOf({ id: "k1", provider: "xai", label: "x", amount: 12.5 }),
    ).toMatchObject({ amount: null, currency: null });
  });

  it("reads every valid row out of a list answer and drops the rest", () => {
    const rows = cloudMeterKeysOf({
      rows: [
        { id: "k1", provider: "moonshot", label: "Kimi key", last_status: "needs_attention" },
        { id: "bad" },
        { id: "k2", provider: "openrouter", label: "OpenRouter", last_status: "ok" },
      ],
    });
    expect(rows.map((row) => row.id)).toEqual(["k1", "k2"]);
  });

  it("accepts every status the hub's own vocabulary carries, and nothing else", () => {
    for (const status of ["ok", "error", "rate_limited", "unauthorized", "needs_attention"]) {
      expect(cloudMeterKeyOf({ id: "k1", provider: "xai", label: "x", last_status: status })).toMatchObject({
        lastStatus: status,
      });
    }
    expect(
      cloudMeterKeyOf({ id: "k1", provider: "xai", label: "x", last_status: "pending" }),
    ).toMatchObject({ lastStatus: "unknown" });
    expect(
      cloudMeterKeyOf({ id: "k1", provider: "xai", label: "x", last_status: "made_up" }),
    ).toMatchObject({ lastStatus: "unknown" });
  });
});

function fakeClient(invokeHandler: (name: string, options: unknown) => Promise<unknown>): SupabaseClient {
  return {
    auth: {
      getSession: vi.fn(async () => ({ data: { session: fakeSession() }, error: null })),
    },
    functions: { invoke: vi.fn(invokeHandler) },
  } as unknown as SupabaseClient;
}

describe("the four actions, against a scripted client", () => {
  it("stores a key and answers the row, never the key itself", async () => {
    let sentBody: unknown = null;
    const client = fakeClient(async (_fn, options) => {
      sentBody = (options as { body: unknown }).body;
      return { data: { id: "k1", provider: "xai", label: "Prod", last_status: "needs_attention" }, error: null };
    });
    const result = await storeCloudKey(client, { provider: "xai", label: "Prod", key: "secret-value" });
    expect(sentBody).toEqual({ action: "store", provider: "xai", label: "Prod", key: "secret-value" });
    expect(result).toEqual({
      ok: true,
      value: { id: "k1", provider: "xai", label: "Prod", lastStatus: "needs_attention", amount: null, currency: null, observedAt: null },
    });
  });

  /* A 503 used to mean switched off whatever its body said, so a provider that
     did not answer read as a switch somebody had turned. The body decides now,
     and only a server that names the reason is believed. */
  it.each([
    [503, "disabled", "disabled"],
    [503, "cloud metering temporarily unavailable", "unavailable"],
    [502, "provider_unavailable", "providerUnavailable"],
    [503, "could not verify cloud meter key", "unavailable"],
    [500, "cloud meter unavailable", "unavailable"],
    [503, "cloud meter unavailable", "unavailable"],
    [429, "poll rate limited", "rateLimited"],
    [503, undefined, "unavailable"],
  ])("17: reads %s %s as %s", async (status, error, reason) => {
    expect(await listCloudKeys(fakeClient(async () => refusal(status, error)))).toEqual({ ok: false, reason });
  });

  it("answers needsPro on a 403 and invalidKey on a 400 from store", async () => {
    const forbidden = fakeClient(async () => ({
      data: null,
      error: { context: { status: 403 } },
    }));
    expect(await storeCloudKey(forbidden, { provider: "xai", label: "x", key: "k" })).toEqual({
      ok: false,
      reason: "needsPro",
    });

    const invalid = fakeClient(async () => ({ data: null, error: { context: { status: 400 } } }));
    expect(await storeCloudKey(invalid, { provider: "xai", label: "x", key: "k" })).toEqual({
      ok: false,
      reason: "invalidKey",
    });
  });

  it("lists, polls and deletes by id", async () => {
    const seen: unknown[] = [];
    const client = fakeClient(async (_fn, options) => {
      seen.push((options as { body: unknown }).body);
      const body = (options as { body: { action: string } }).body;
      if (body.action === "list") {
        return { data: { rows: [{ id: "k1", provider: "moonshot", label: "Kimi", last_status: "ok" }] }, error: null };
      }
      if (body.action === "poll_now") {
        return { data: { id: "k1", provider: "moonshot", label: "Kimi", last_status: "ok", amount: 4.2, currency: "USD" }, error: null };
      }
      return { data: { ok: true }, error: null };
    });
    expect((await listCloudKeys(client)).ok).toBe(true);
    const polled = await pollCloudKeyNow(client, "k1");
    expect(polled).toMatchObject({ ok: true, value: { amount: 4.2, currency: "USD" } });
    expect(await deleteCloudKey(client, "k1")).toEqual({ ok: true, value: null });
    expect(seen).toEqual([
      { action: "list" },
      { action: "poll_now", id: "k1" },
      { action: "delete", id: "k1" },
    ]);
  });
});

/* -------------------------------------------------------------------- PKCE */

describe("the OpenRouter PKCE math", () => {
  it("matches RFC 7636's own worked example", async () => {
    /* Appendix B: the published verifier and the S256 challenge it produces. */
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(await codeChallengeOf(verifier)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("generates a verifier inside RFC 7636's own length bounds", () => {
    const verifier = generateCodeVerifier();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(generateCodeVerifier()).not.toBe(verifier);
  });

  it("builds the documented authorize address with S256", async () => {
    const { url, nonce, verifier } = await buildOpenRouterAuthorization();
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe("https://openrouter.ai/auth");
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(parsed.searchParams.get("code_challenge")).toBe(await codeChallengeOf(verifier));
    const callback = new URL(parsed.searchParams.get("callback_url") ?? "");
    expect(callback.pathname).toBe("/app/openrouter/callback");
    expect(callback.searchParams.get("n")).toBe(nonce);
  });

  it("stores the verifier under its nonce and removes it on the one read", () => {
    storeOpenRouterVerifier("nonce-1", "verifier-1", "first");
    expect(takeOpenRouterVerifier("nonce-1")).toEqual({ verifier: "verifier-1", userId: "first" });
    expect(takeOpenRouterVerifier("nonce-1")).toBeNull();
  });

  it("exchanges a code for a key against the documented endpoint", async () => {
    let sentUrl: string | null = null;
    let sentBody: unknown = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        sentUrl = url;
        sentBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ key: "sk-or-v1-abc" }), { status: 200 });
      }),
    );
    const outcome = await exchangeOpenRouterCode("the-code", "the-verifier");
    expect(sentUrl).toBe("https://openrouter.ai/api/v1/auth/keys");
    expect(sentBody).toEqual({
      code: "the-code",
      code_verifier: "the-verifier",
      code_challenge_method: "S256",
    });
    expect(outcome).toEqual({ ok: true, key: "sk-or-v1-abc" });
  });

  it("answers not ok on a refused exchange", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 400 })));
    expect(await exchangeOpenRouterCode("code", "verifier")).toEqual({ ok: false });
  });

  it("reads the code and nonce back out of the callback query", () => {
    expect(openRouterCallbackParams("?code=abc&n=xyz")).toEqual({ code: "abc", nonce: "xyz" });
    expect(openRouterCallbackParams("")).toEqual({ code: null, nonce: null });
  });
});

/* ------------------------------------------------------------------ the panel */

describe("the Configuration panel", () => {
  it("offers a trial on needsPro only for an account without a plan", async () => {
    const client = fakeClient(async fn => fn === "entitlement" ? { data: { entitlement: null }, error: null } : refusal(403));
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: () => undefined }));
    await flush(3);
    expect(mounted.container.textContent).toContain("Start a free trial to meter spend from the cloud");
  });

  it.each(["expired", "canceled"])("offers the plan on needsPro after a plan is %s", async plan_state => {
    const client = fakeClient(async fn => fn === "entitlement" ? { data: { entitlement: { plan_state } }, error: null } : refusal(403));
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: vi.fn() }));
    await flush(3);
    expect(mounted.container.textContent).not.toContain(messages.hub.trial.start);
    expect(mounted.container.textContent).not.toContain(messages.hub.cloud.needsPro.body);
    expect(mounted.container.querySelector("a")?.getAttribute("href")).toBe("/pro");
  });

  it("offers no trial if the plan read fails", async () => {
    const client = fakeClient(async fn => refusal(fn === "entitlement" ? 500 : 403));
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: vi.fn() }));
    await flush(3);
    expect(mounted.container.textContent).not.toContain(messages.hub.trial.start);
    expect(mounted.container.querySelector("a")?.getAttribute("href")).toBe("/pro");
  });

  it("shows switched off when the server says so", async () => {
    const client = fakeClient(async () => refusal(503, "disabled"));
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: () => undefined }));
    await flush(3);
    expect(mounted.container.textContent).toContain("switched off");
  });

  it("lists stored keys with Poll now and Delete, and calls the right action", async () => {
    const calls: string[] = [];
    const client = fakeClient(async (_fn, options) => {
      const body = (options as { body: { action: string } }).body;
      calls.push(body.action);
      if (body.action === "list") {
        return { data: { rows: [{ id: "k1", provider: "xai", label: "My xAI key", last_status: "ok" }] }, error: null };
      }
      return { data: { id: "k1", provider: "xai", label: "My xAI key", last_status: "ok" }, error: null };
    });
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: () => undefined }));
    await flush(3);
    expect(mounted.container.textContent).toContain("My xAI key");

    press(byText(mounted.container, "button", "Poll now"));
    await flush(3);
    press(byText(mounted.container, "button", "Delete"));
    await flush(3);

    expect(calls).toEqual(["list", "poll_now", "list", "delete", "list"]);
  });

  it.each(["button", "form"])("never persists the typed key when submitted through %s", async (submission) => {
    let stores = 0;
    const client = fakeClient(async (_fn, options) => {
      const body = (options as { body: { action: string } }).body;
      if (body.action === "list") return { data: { rows: [] }, error: null };
      stores += 1;
      return { data: { id: "k1", provider: "xai", label: "New key", last_status: "needs_attention" }, error: null };
    });
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: () => undefined }));
    await flush(3);

    const labelInput = all(mounted.container, "input[type='text']")[0] ?? null;
    const keyInput = mounted.container.querySelector("input[type='password']");
    typeInto(labelInput, "New key");
    typeInto(keyInput, "sk-super-secret");
    await flush();

    const submit = mounted.container.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(submit).not.toBeNull();
    expect(submit?.disabled).toBe(false);

    /* Before submit: the field holds it in memory, storage holds nothing. */
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    if (submission === "button") {
      press(submit);
    } else {
      const form = mounted.container.querySelector("form");
      expect(form).not.toBeNull();
      mounted.run(() => { form?.requestSubmit(); });
    }
    await flush(4);

    /* After a successful submit: the field is cleared and nothing was ever
       written to a store this browser keeps between reloads. */
    expect(stores).toBe(1);
    expect((keyInput as HTMLInputElement).value).toBe("");
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(
      Object.keys(window.localStorage).some((entry) => entry.includes("sk-super-secret")),
    ).toBe(false);
  });

  it("shows the generic error and still clears the field on a refused store", async () => {
    const client = fakeClient(async (_fn, options) => {
      const body = (options as { body: { action: string } }).body;
      if (body.action === "list") return { data: { rows: [] }, error: null };
      return { data: null, error: { context: { status: 500 } } };
    });
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: () => undefined }));
    await flush(3);

    typeInto(all(mounted.container, "input[type='text']")[0] ?? null, "Label");
    typeInto(mounted.container.querySelector("input[type='password']"), "sk-secret");
    await flush();
    press(byText(mounted.container, "button", "Add"));
    await flush(4);

    expect(mounted.container.textContent).toContain("The service did not answer. Try again.");
    expect((mounted.container.querySelector("input[type='password']") as HTMLInputElement).value).toBe("");
  });

  /** The panel with a key sent, against a server whose list and store the test decides. */
  async function added(list: () => unknown, store: () => unknown) {
    const client = fakeClient(async (_fn, options) =>
      (options as { body: { action: string } }).body.action === "list" ? list() : store());
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: () => undefined }));
    await flush(3);
    typeInto(all(mounted.container, "input[type='text']")[0] ?? null, "Label");
    typeInto(mounted.container.querySelector("input[type='password']"), "sk-secret");
    await flush();
    press(byText(mounted.container, "button", "Add"));
    await flush(6);
    return mounted.container;
  }
  const rows = (...labels: string[]) => ({
    data: { rows: labels.map((label) => ({ id: label, provider: "anthropic_admin", label, last_status: "ok" })) }, error: null,
  });

  it("17: does not offer xAI while its spend cannot be read, and still shows a stored one", async () => {
    const view = await added(() => ({ data: { rows: [{ id: "x", provider: "xai", label: "Old", last_status: "ok" }] }, error: null }), () => refusal(400));
    expect([...view.querySelectorAll("option")].map((option) => option.value)).toEqual(["anthropic_admin", "openai_admin", "moonshot"]);
    expect(view.textContent).toContain("xAI (Management key)");
  });

  it("17: says the provider did not answer, which is not a switch and not a bad key", async () => {
    const view = await added(() => rows(), () => refusal(502, "provider_unavailable"));
    expect(view.querySelector("form [role=alert]")?.textContent).toBe(messages.hub.cloud.providerUnavailable);
  });

  it("9: finds a key that was stored although its answer was lost", async () => {
    let stored = false;
    const view = await added(() => stored ? rows("Other", "Label") : rows("Other"), () => { stored = true; return { data: null, error: new Error("lost") }; });
    expect(view.querySelector("form [role=alert]")).toBeNull();
    expect(view.querySelectorAll(".ol-directory-row")).toHaveLength(2);
  });

  it("9: says it cannot confirm when the list does not answer either", async () => {
    let lost = false;
    const view = await added(() => lost ? { data: null, error: new Error("lost") } : rows(), () => { lost = true; return refusal(500); });
    expect(view.querySelector("form [role=alert]")?.textContent).toBe(messages.hub.cloud.unconfirmed);
  });

  it("saves the account that pressed Connect with the private verifier", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    mounted = render(createElement(CloudMeterPanel, { client: fakeClient(async () => rows()), onStartTrial: vi.fn() }));
    await flush(3);
    press(byText(mounted.container, "button", messages.hub.cloud.openRouter.connect));
    await flush(6);
    const url = new URL(assign.mock.calls[0][0]);
    const nonce = new URL(url.searchParams.get("callback_url")!).searchParams.get("n")!;
    expect(url.href).not.toContain(fakeSession().user.id);
    expect(takeOpenRouterVerifier(nonce)).toMatchObject({ userId: fakeSession().user.id });
  });

  it("23: stays here and says so when the browser will not keep the verifier", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, origin: "https://app.test", assign });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    mounted = render(createElement(CloudMeterPanel, { client: fakeClient(async () => rows()), onStartTrial: () => undefined }));
    await flush(3);
    press(byText(mounted.container, "button", messages.hub.cloud.openRouter.connect));
    await flush(6);
    expect(assign).not.toHaveBeenCalled();
    expect(mounted.container.querySelector("[role=alert]")?.textContent).toBe(messages.hub.cloud.openRouter.storage);
  });

  it("shows the invalid key sentence, never the outage sentence, on a 400 from store", async () => {
    const client = fakeClient(async (_fn, options) => {
      const body = (options as { body: { action: string } }).body;
      if (body.action === "list") return { data: { rows: [] }, error: null };
      return { data: null, error: { context: { status: 400 } } };
    });
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: () => undefined }));
    await flush(3);

    typeInto(all(mounted.container, "input[type='text']")[0] ?? null, "Label");
    typeInto(mounted.container.querySelector("input[type='password']"), "sk-secret");
    await flush();
    press(byText(mounted.container, "button", "Add"));
    await flush(4);

    expect(mounted.container.textContent).toContain("That key could not be added. Check it and try again.");
    expect(mounted.container.textContent).not.toContain("The service did not answer. Try again.");
  });

  it("gives rate_limited and unauthorized rows their own sentence in the list", async () => {
    const client = fakeClient(async (_fn, options) => {
      const body = (options as { body: { action: string } }).body;
      if (body.action !== "list") return { data: { ok: true }, error: null };
      return {
        data: {
          rows: [
            { id: "k1", provider: "xai", label: "Rate limited key", last_status: "rate_limited" },
            { id: "k2", provider: "moonshot", label: "Unauthorized key", last_status: "unauthorized" },
          ],
        },
        error: null,
      };
    });
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: () => undefined }));
    await flush(3);
    expect(mounted.container.textContent).toContain("Too many attempts. Try again in a moment.");
    expect(mounted.container.textContent).toContain("That key could not be added. Check it and try again.");
  });
});

describe("the bars view's cloud spend rows", () => {
  it.each(["poll_now", "delete"])("29: awaits %s, reports failure and releases both buttons", async (action) => {
    let finish: (answer: unknown) => void = () => undefined;
    const client = fakeClient(async (_name, options) => {
      if ((options as { body: { action: string } }).body.action === "list") {
        return { data: { rows: [{ id: "k1", provider: "xai", label: "Usage", last_status: "ok" }] }, error: null };
      }
      return new Promise((resolve) => { finish = resolve; });
    });
    mounted = render(createElement(CloudMeterPanel, { client, onStartTrial: () => undefined }));
    await flush(4);
    const row = mounted.container.querySelector(".ol-directory-row")!;
    const buttons = [...row.querySelectorAll("button")];
    press(buttons[action === "poll_now" ? 0 : 1]);
    await flush();
    expect(buttons.every((button) => button.disabled)).toBe(true);
    await mounted.run(async () => { finish(refusal(503)); });
    await flush(3);
    expect(buttons.every((button) => !button.disabled)).toBe(true);
    expect(row.querySelector("[role=alert]")?.textContent).toContain("not");
  });
  it("draws a row per priced key, with the cloud glyph and its own label", async () => {
    const client = fakeClient(async () => ({
      data: {
        rows: [
          { id: "k1", provider: "xai", label: "My xAI key", last_status: "ok", amount: 9.5, currency: "USD", last_polled_at: "2026-09-08T12:00:00.000Z" },
          { id: "k2", provider: "moonshot", label: "Unpolled key", last_status: "needs_attention" },
        ],
      },
      error: null,
    }));
    const result = await listCloudKeys(client);
    mounted = render(createElement(CloudSpendRows, { rows: result.ok ? result.value : [], now: new Date().toISOString() }));
    await flush(3);
    expect(mounted.container.textContent).toContain("My xAI key");
    expect(mounted.container.querySelector("svg")).not.toBeNull();
  });

  it("never hides an unpolled key, and reads its unpolled sentence rather than nothing", async () => {
    const client = fakeClient(async () => ({
      data: {
        rows: [{ id: "k2", provider: "moonshot", label: "Unpolled key", last_status: "needs_attention" }],
      },
      error: null,
    }));
    const result = await listCloudKeys(client);
    mounted = render(createElement(CloudSpendRows, { rows: result.ok ? result.value : [], now: new Date().toISOString() }));
    await flush(3);
    expect(mounted.container.textContent).toContain("Unpolled key");
    expect(mounted.container.textContent).toContain("First poll pending");
    expect(
      mounted.container.querySelector("[data-state='stale']"),
    ).not.toBeNull();
  });

  it("draws nothing at all with no client or no rows", async () => {
    mounted = render(createElement(CloudSpendRows, { rows: [], now: new Date().toISOString() }));
    await flush();
    expect(mounted.container.textContent?.trim()).toBe("");

    const empty = fakeClient(async () => ({ data: { rows: [] }, error: null }));
    mounted.unmount();
    const result = await listCloudKeys(empty);
    mounted = render(createElement(CloudSpendRows, { rows: result.ok ? result.value : [], now: new Date().toISOString() }));
    await flush(3);
    expect(mounted.container.textContent?.trim()).toBe("");
  });
});

/* --------------------------------------------------------------- the callback */

function fakeSession(): Session {
  return {
    access_token: "t",
    token_type: "bearer",
    expires_in: 3600,
    refresh_token: "r",
    user: {
      id: "user-1",
      email: "user@example.com",
      app_metadata: {},
      user_metadata: {},
      aud: "authenticated",
      created_at: new Date().toISOString(),
    },
  };
}

describe("the OpenRouter callback page", () => {
  it.each(["before the callback", "during exchange"])("never stores a key after a switch %s", async when => {
    const first = fakeSession();
    const next = fakeSession();
    next.user.id = "next";
    const session = when === "before the callback" ? next : first;
    storeOpenRouterVerifier("attempt", "verifier", first.user.id);
    const client = fakeClient(async () => ({ data: { rows: [] }, error: null }));
    vi.mocked(client.auth.getSession).mockResolvedValue({ data: { session: next }, error: null });
    const exchange = vi.fn(async () => Response.json({ key: "test" }));
    vi.stubGlobal("fetch", exchange);
    mounted = render(createElement(OpenRouterCallbackPage, { client, session, search: "?code=code&n=attempt" }));
    await flush(6);
    expect(client.functions.invoke).not.toHaveBeenCalledWith("cloud-meter", expect.objectContaining({
      body: expect.objectContaining({ action: "store" }),
    }));
    expect(exchange).toHaveBeenCalledTimes(when === "during exchange" ? 1 : 0);
    expect(mounted.container.textContent).toContain(messages.hub.cloud.callback.errorBody);
    expect(takeOpenRouterVerifier("attempt")).toBeNull();
  });

  it("18: creates one owned client and recovers from a missing session", async () => {
    const client = fakeClient(async () => ({ data: null, error: null }));
    vi.mocked(client.auth.getSession).mockResolvedValue({ data: { session: null }, error: null });
    const make = vi.spyOn(accountClient, "createAccountClient").mockReturnValue(client);
    const stop = vi.spyOn(accountClient, "stopAccountClient").mockResolvedValue();
    mounted = render(createElement(OpenRouterCallbackPage));
    await flush(9);
    expect(make).toHaveBeenCalledTimes(1);
    expect(client.auth.getSession).toHaveBeenCalledTimes(1);
    expect(mounted.container.textContent).toContain("Sign in to continue");
    expect(mounted.container.querySelector("a")?.getAttribute("href")).toBe("/app?configuration=1");
    mounted.unmount();
    mounted = null;
    expect(stop).toHaveBeenCalledWith(client);
  });

  it("scrubs the callback and consumes the verifier when the session is lost", async () => {
    storeOpenRouterVerifier("lost-session", "verifier-lost", fakeSession().user.id);
    window.history.replaceState(null, "", "/app/openrouter/callback?code=abc123&n=lost-session");
    const client = fakeClient(async () => ({ data: null, error: null }));
    mounted = render(createElement(OpenRouterCallbackPage, {
      client,
      session: null,
      search: "?code=abc123&n=lost-session",
    }));
    await flush(5);
    expect(window.location.search).toBe("");
    expect(takeOpenRouterVerifier("lost-session")).toBeNull();
  });

  it("18: recovers when session lookup rejects", async () => {
    const client = fakeClient(async () => ({ data: null, error: null }));
    vi.mocked(client.auth.getSession).mockRejectedValue(new Error("offline"));
    mounted = render(createElement(OpenRouterCallbackPage, { client }));
    await flush(4);
    expect(mounted.container.textContent).toContain("Sign in to continue");
  });
  it("exchanges the code, stores the key, and removes the verifier", async () => {
    storeOpenRouterVerifier("nonce-1", "verifier-1", fakeSession().user.id);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ key: "sk-or-v1-xyz" }), { status: 200 })),
    );
    let storedBody: unknown = null;
    const client = fakeClient(async (_fn, options) => {
      storedBody = (options as { body: unknown }).body;
      return { data: { id: "k1", provider: "openrouter", label: "OpenRouter", last_status: "needs_attention" }, error: null };
    });

    mounted = render(
      createElement(OpenRouterCallbackPage, {
        client,
        session: fakeSession(),
        search: "?code=abc123&n=nonce-1",
      }),
    );
    await flush(4);

    expect(storedBody).toEqual({
      action: "store",
      provider: "openrouter",
      label: "OpenRouter",
      key: "sk-or-v1-xyz",
    });
    expect(client.functions.invoke).toHaveBeenCalledWith("cloud-meter", {
      body: storedBody, headers: { Authorization: `Bearer ${fakeSession().access_token}` },
    });
    expect(mounted.container.textContent).toContain("OpenRouter connected");
    expect(takeOpenRouterVerifier("nonce-1")).toBeNull();
  });

  it("shows the error card when the verifier is already gone", async () => {
    const client = fakeClient(async () => ({ data: { ok: true }, error: null }));
    mounted = render(
      createElement(OpenRouterCallbackPage, {
        client,
        session: fakeSession(),
        search: "?code=abc123&n=missing-nonce",
      }),
    );
    await flush(4);
    expect(mounted.container.textContent).toContain("OpenRouter could not connect");
  });

  /** The callback with a good exchange, against the lists and the store the test decides. */
  async function callback(before: unknown, store: unknown, after: unknown) {
    storeOpenRouterVerifier("nonce-3", "verifier-3", fakeSession().user.id);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ key: "sk-or-v1-xyz" }), { status: 200 })));
    let sent = false;
    const client = fakeClient(async (_fn, options) => {
      if ((options as { body: { action: string } }).body.action === "list") return sent ? after : before;
      sent = true;
      return store;
    });
    mounted = render(createElement(OpenRouterCallbackPage, { client, session: fakeSession(), search: "?code=abc123&n=nonce-3" }));
    await flush(8);
    return mounted.container.textContent;
  }
  /* A second store under the same name replaces the key in its row and forgets
     when it was last polled, which is all a list can show of it. */
  const openRouter = (polled: string | null) => ({
    data: { rows: [{ id: "a", provider: "openrouter", label: "OpenRouter", last_status: "ok", last_polled_at: polled }] }, error: null,
  });
  const none = { data: { rows: [] }, error: null };
  const noon = "2026-12-24T12:00:00Z";
  const lost = { data: null, error: new Error("lost") };
  const copy = messages.hub.cloud;

  it.each([
    ["is there", none, openRouter(null)],
    ["replaced the older one", openRouter(noon), openRouter(null)],
  ])("9: connects when the answer was lost but the key %s", async (_case, before, after) => {
    expect(await callback(before, lost, after)).toContain(copy.callback.successTitle);
  });

  it.each([
    ["holds no key", none, none],
    ["holds only the older key, untouched", openRouter(noon), openRouter(noon)],
  ])("9: says nothing was stored when the server's own list %s", async (_case, before, after) => {
    expect(await callback(before, refusal(500), after)).toContain(copy.callback.errorBody);
  });

  it.each([
    ["the list is gone too", none, lost],
    ["the older key could be this one", openRouter(null), openRouter(null)],
    ["nobody knows what was there before", lost, openRouter(noon)],
  ])("9: does not claim nothing was stored when %s", async (_case, before, after) => {
    const text = await callback(before, lost, after);
    expect(text).toContain(copy.unconfirmed);
    expect(text).not.toContain(copy.callback.errorBody);
  });

  it("shows the error card when the exchange itself fails", async () => {
    storeOpenRouterVerifier("nonce-2", "verifier-2", fakeSession().user.id);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 400 })));
    const client = fakeClient(async () => ({ data: { ok: true }, error: null }));
    mounted = render(
      createElement(OpenRouterCallbackPage, {
        client,
        session: fakeSession(),
        search: "?code=abc123&n=nonce-2",
      }),
    );
    await flush(4);
    expect(mounted.container.textContent).toContain("OpenRouter could not connect");
  });
});
