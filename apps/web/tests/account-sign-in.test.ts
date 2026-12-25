import { webcrypto } from "node:crypto";
import { createElement } from "react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CliPageView } from "@/app/app/cli/cli-page-view";
import { Dashboard } from "@/app/app/dashboard";
import { applyKeepSignedIn, authStorageKey, createAccountClient, KEEP_SIGNED_IN_KEY, readKeepSignedIn, writeKeepSignedIn } from "@/lib/account-client";
import { rejectedSignInLinks, returningToAccount } from "@/lib/account-storage";
import { WEB_SYNC_KEY } from "@/lib/account-bars";
import { createAccountSessionRuntime } from "@/lib/session-runtime";
import { flush, messages, render, type Mounted } from "./render";

vi.mock("@/i18n/navigation", () => ({ Link: "a" }));
vi.mock("@/lib/pro", async (original) => ({
  ...await original<typeof import("@/lib/pro")>(),
  SUPABASE_URL: "https://signin.test", SUPABASE_ANON_KEY: "synthetic", proConfigurationReady: true,
}));

const verifierKey = authStorageKey() + "-code-verifier";
const oldLink = "#access_token=other&refresh_token=other&expires_in=3600&token_type=bearer&type=magiclink";
const requests: { path: string; body: Record<string, unknown> }[] = [];
const visit = (path: string) => window.history.replaceState(null, "", path);
let mounted: Mounted | undefined;

beforeEach(() => {
  visit("/app");
  requests.length = 0;
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, search } = new URL(String(input));
    requests.push({ path: pathname + search, body: JSON.parse(String(init?.body ?? "{}")) });
    if (pathname === "/auth/v1/user") return Response.json({ id: "other" });
    if (pathname === "/auth/v1/token") return Response.json({
      user: { id: "current" }, access_token: "access", refresh_token: "refresh", expires_in: 3600, token_type: "bearer",
    });
    if (pathname === "/auth/v1/otp") return Response.json({});
    if (pathname === "/functions/v1/cli-login") return Response.json({ device_label: "CLI", created_at: new Date(Date.now() - 125_000).toISOString() });
    throw new Error("Unexpected request");
  });
});

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  localStorage.clear();
  sessionStorage.clear();
  visit("/app");
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).scrollIntoView;
});

async function discover() {
  const client = createAccountClient(readKeepSignedIn())!;
  const { data } = await client.auth.getSession();
  await client.auth.stopAutoRefresh();
  return { client, session: data.session };
}

it("keeps the old session when the preference cannot be saved", () => {
  const key = authStorageKey()!;
  localStorage.setItem(key, "first");
  sessionStorage.setItem(key, "original");
  const set = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name, value) {
    if (name !== KEEP_SIGNED_IN_KEY) set.call(this, name, value);
  });
  expect(applyKeepSignedIn(false)).toBe(false);
  expect(localStorage.getItem(key)).toBe("first");
  expect(sessionStorage.getItem(key)).toBe("original");
});

it("isolates tab channels while preserving the session and verifier keys", async () => {
  const names: string[] = [];
  vi.stubGlobal("BroadcastChannel", class {
    constructor(name: string) { names.push(name); }
    addEventListener() {}
    postMessage() {}
    close() {}
  });
  const clients = [false, false, true, true].map(keep => createAccountClient(keep)!);
  await Promise.all(clients.map(client => client.auth.getSession()));
  await Promise.all(clients.map(client => client.auth.dispose()));
  expect(names.filter(name => name === authStorageKey())).toHaveLength(2);
  const isolated = names.filter(name => name !== authStorageKey());
  expect(new Set(isolated).size).toBe(isolated.length);
});

it("closes the channel when the dashboard discards its client", async () => {
  const runtime = createAccountSessionRuntime();
  runtime.start();
  const auth = runtime.current().client!.auth;
  await auth.getSession();
  const dispose = vi.spyOn(auth, "dispose");
  runtime.stop();
  expect(dispose).toHaveBeenCalledOnce();
  runtime.start();
  expect(runtime.current().client!.auth).not.toBe(auth);
  runtime.stop();
});

it("never accepts another account from a fragment", async () => {
  visit("/app" + oldLink);
  expect((await discover()).session).toBeNull();
  expect(requests).toEqual([]);
  expect(localStorage.getItem(authStorageKey()!)).toBeNull();
  expect(window.location.hash).toBe("");
});

it.each([true, false])("exchanges a browser initiated PKCE return after moving storage, keep=%s", async keep => {
  writeKeepSignedIn(!keep);
  const { client } = await discover();
  const { data } = await client.auth.signInWithOAuth({ provider: "github", options: { skipBrowserRedirect: true } });
  const provider = new URL(data.url!);
  expect(provider.searchParams.get("code_challenge_method")).toBe("s256");
  expect(applyKeepSignedIn(keep)).toBe(true);
  writeKeepSignedIn(keep);
  const storage = keep ? localStorage : sessionStorage;
  const verifier = JSON.parse(storage.getItem(verifierKey) ?? "null");
  expect(verifier).toBeTruthy();
  expect((keep ? sessionStorage : localStorage).getItem(verifierKey)).toBeNull();
  visit(provider.searchParams.get("redirect_to") + "?code=provider-return");
  expect((await discover()).session?.user.id).toBe("current");
  expect(requests).toEqual([{ path: "/auth/v1/token?grant_type=pkce", body: { auth_code: "provider-return", code_verifier: verifier } }]);
  expect(storage.getItem(verifierKey)).toBeNull();
  expect(window.location.search).toBe("");
});

it("keeps a released terminal code and a pending verifier apart", async () => {
  localStorage.setItem(verifierKey, JSON.stringify("pending"));
  visit("/app/cli?code=ABCDEFGH");
  expect(returningToAccount()).toBe(false);
  const { client, session } = await discover();
  expect(session).toBeNull();
  expect(requests).toEqual([]);
  expect(localStorage.getItem(verifierKey)).toBe(JSON.stringify("pending"));
  expect(window.location.search).toBe("?code=ABCDEFGH");

  const { data } = await client.auth.signInWithOAuth({ provider: "google", options: { skipBrowserRedirect: true } });
  const callback = new URL(new URL(data.url!).searchParams.get("redirect_to")!);
  expect(callback.searchParams.has("code")).toBe(false);
  callback.searchParams.append("code", "provider-return");
  visit(callback.href);
  expect(returningToAccount()).toBe(true);
  mounted = render(createElement(NextIntlClientProvider, { locale: "en", messages, now: new Date(0), children: createElement(CliPageView) }));
  await flush(5);
  expect(requests.filter(r => r.path.startsWith("/auth/v1/token")).map(r => r.body.auth_code)).toEqual(["provider-return"]);
  expect(mounted.container.querySelector<HTMLInputElement>("#cli-user-code")?.value).toBe("ABCDEFGH");
  expect(mounted.container.textContent).toContain("2 minutes ago");
  expect(window.location.search).toBe("");
});

it("says nothing about a broken link after Cancel at the provider", async () => {
  visit("/app?error=access_denied&error_description=The+user+denied+the+request");
  const { client } = await discover();
  expect(rejectedSignInLinks.has(client)).toBe(false);
  expect(window.location.search).toBe("");
});

it.each([
  { suffix: oldLink, keep: true },
  { suffix: "?code=from-another-browser", keep: false },
  { suffix: "#error=access_denied&error_code=otp_expired", keep: true },
  { suffix: "?error=access_denied&error_code=otp_expired", keep: false },
])(
  "recovers an unusable email link ($suffix) in the selected store", async ({ suffix, keep }) => {
    visit("/app" + suffix);
    writeKeepSignedIn(keep);
    localStorage.setItem(WEB_SYNC_KEY, "false");
    Element.prototype.scrollIntoView = vi.fn();
    mounted = render(createElement(NextIntlClientProvider, { locale: "en", messages, children:
      createElement(Dashboard, { lockup: null }),
    }));
    await flush(5);
    expect(mounted.container.textContent).toContain("Get a new email and type its code where you want to sign in");
    expect(window.location.href).toBe(window.location.origin + "/app");
    expect(requests).toEqual([]);
    const input = mounted.container.querySelector<HTMLInputElement>('input[type="email"]')!;
    const send = mounted.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(send.textContent).toBe(messages.signIn.send);
    mounted.run(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, messages.signIn.emailPlaceholder);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await mounted.run(async () => {
      send.click();
      await vi.waitFor(() => expect(requests).toHaveLength(1));
    });
    await flush();
    expect(requests[0].path).toMatch(/^\/auth\/v1\/otp\?/u);
    expect(requests[0].body).toMatchObject({ email: messages.signIn.emailPlaceholder, code_challenge_method: "s256" });
    expect(mounted.container.querySelector('input[autocomplete="one-time-code"]')).not.toBeNull();
  },
);
