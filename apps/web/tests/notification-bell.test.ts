import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NotificationBell } from "@/app/app/notification-bell";
import { createAccountClient } from "@/lib/account-client";
import { finishPhonePush } from "@/lib/pro-notifications";
import { byText, flush, messages, render, type Mounted } from "./render";
import wire from "./fixtures/phone-alerts.json";

vi.mock("@/i18n/navigation", () => ({ Link: "a" }));
vi.mock("next-intl", async () => {
  const { createTranslator } = await vi.importActual<typeof import("next-intl")>("next-intl");
  return { useLocale: () => "en", useTranslations: (namespace: "hub" | "hub.trial") =>
    createTranslator({ locale: "en", messages, namespace }) };
});
vi.mock("@/lib/pro", async (original) => ({
  ...await original<typeof import("@/lib/pro")>(),
  SUPABASE_URL: "https://service.test", SUPABASE_ANON_KEY: "test",
}));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => client }));

const session = { user: { id: "first" }, access_token: "first" } as Session;
const { endpoint, p256dh, auth } = wire.register.body;
const registration = { ...wire.register.body, time_zone: "UTC" };
const unsubscribe = vi.fn();
function subscription(address = endpoint) {
  return { endpoint: address, unsubscribe, toJSON: () => ({ endpoint: address, keys: { p256dh, auth } }) };
}
let current: ReturnType<typeof subscription> | null;
let authChanged: (event: string, next: Session | null) => void;
const invoke = vi.fn();
const client = { functions: { invoke }, auth: {
  signInWithOAuth: vi.fn(), signInWithOtp: vi.fn(), signOut: vi.fn(async () => ({ error: null })),
  admin: { signOut: vi.fn() },
  onAuthStateChange: (cb: typeof authChanged) => { authChanged = cb; },
} } as unknown as SupabaseClient;
const permission = vi.fn();
const install = vi.fn();
const subscribe = vi.fn();
const getSubscription = vi.fn();
let mounted: Mounted;
let registered = false;
let pushZone: string;
const options = Intl.DateTimeFormat.prototype.resolvedOptions;
const zone = (timeZone: string) => vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
  .mockImplementation(function (this: Intl.DateTimeFormat) { return { ...options.call(this), timeZone }; });

beforeEach(() => {
  localStorage.clear();
  zone("UTC");
  pushZone = "UTC";
  registered = false;
  current = null;
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { permission: "granted", requestPermission: permission });
  vi.stubEnv("NEXT_PUBLIC_VAPID_PUBLIC_KEY", "YQ");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(wire.remove.response)));
  unsubscribe.mockImplementation(async () => { current = null; return true; });
  getSubscription.mockImplementation(async () => current);
  subscribe.mockImplementation(async () => current = subscription());
  const worker = { pushManager: { getSubscription, subscribe } };
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: Object.assign(new EventTarget(), {
    ready: Promise.resolve(worker), getRegistration: async () => worker,
  }) });
  invoke.mockImplementation(async (_fn, { body }) => {
    if (body.action === "list_notification_preferences") return {
      data: { preferences: [{ channel: "push", enabled: true, time_zone: pushZone }], push_registered: registered && body.push_endpoint === endpoint }, error: null,
    };
    if (body.action === "save_notification_preference") {
      if (body.channel === "push") pushZone = body.time_zone;
      return { data: { preference: {
        ...body, detail_consent_version: body.detail_consent ? "alert_email_detail_v1" : null,
      } }, error: null };
    }
    registered = body.action === "register_push";
    return { data: registered ? wire.register.response : wire.remove.response, error: null };
  });
});
afterEach(() => {
  mounted?.unmount();
  localStorage.clear();
  Reflect.deleteProperty(navigator, "serviceWorker");
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function mount() {
  mounted = render(createElement(NotificationBell, { client, session, scopes: [], onInstall: install }));
}
async function press(label: string) {
  const button = byText(mounted.container, "button", label);
  expect(button, label).not.toBeNull();
  mounted.run(() => (button as HTMLButtonElement).click());
  await flush();
}
async function open() {
  mount();
  await flush();
  mounted.run(() => mounted.container.querySelector("button")!.click());
  await flush();
}
const phone = "Alerts on this phone";
const requests = () => invoke.mock.calls.map(([, options]) => options.body);

it("a paid account can switch this phone on and off without disabling any other phone", async () => {
  await open();
  expect(mounted.container.textContent).not.toContain(messages.hub.alertsGate.pro);
  await press(phone);
  expect(requests()).toContainEqual(registration);
  expect(byText(mounted.container, "button", phone)?.getAttribute("aria-checked")).toBe("true");
  await press(phone);
  expect(requests().at(-1)).toEqual(wire.remove.body);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(byText(mounted.container, "button", phone)?.getAttribute("aria-checked")).toBe("false");
});

it("saves email and quiet hours with no implicit detail consent", async () => {
  await open();
  await press("Email alerts");
  const start = mounted.container.querySelector<HTMLInputElement>('input[type="time"]')!;
  mounted.run(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(start, "19:15");
    start.dispatchEvent(new Event("change", { bubbles: true }));
  });
  mounted.run(() => { start.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  await flush();
  expect(requests().at(-1)).toMatchObject({
    action: "save_notification_preference", channel: "email", enabled: true, quiet_start: "19:15", detail_consent: false,
  });
});

it("hands an iPhone browser to the existing install sheet before requesting permission", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone Version/18 Safari/605");
  await open();
  expect(mounted.container.textContent).toContain("Home Screen");
  await press(phone);
  expect(install).toHaveBeenCalledOnce();
  expect(subscribe).not.toHaveBeenCalled();
});

it("explains where to restore permission", async () => {
  vi.stubGlobal("Notification", { permission: "denied", requestPermission: permission });
  await open();
  expect(mounted.container.textContent).toContain("settings");
  expect(permission).not.toHaveBeenCalled();
});

it("never claims a different account's subscription on open", async () => {
  current = subscription();
  await open();
  expect(byText(mounted.container, "button", phone)?.getAttribute("aria-checked")).toBe("false");
  expect(requests()).toContainEqual(wire.list.body);
  expect(requests()).not.toContainEqual(registration);
});

it("repairs a changed endpoint on the next app open without a permission prompt", async () => {
  await open();
  await press(phone);
  mounted.unmount();
  invoke.mockClear();
  const next = endpoint + "2";
  current = subscription(next);
  mount();
  await flush();
  expect(requests()).toContainEqual(wire.remove.body);
  expect(requests()).toContainEqual({ ...registration, endpoint: next });
  expect(permission).not.toHaveBeenCalled();
});

it.each(["sign out", "switch"])("drops the previous subscription on %s without waiting on the network", async (action) => {
  vi.useFakeTimers();
  const account = createAccountClient(true)!;
  authChanged("INITIAL_SESSION", session);
  current = subscription();
  const pending = vi.fn(() => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", pending);
  if (action === "switch") authChanged("SIGNED_IN", { user: { id: "second" }, access_token: "second" } as Session);
  else await account.auth.signOut();
  await vi.advanceTimersByTimeAsync(0);
  expect(unsubscribe).toHaveBeenCalledOnce();
  const request = vi.mocked(fetch).mock.calls.find(([, options]) => options?.method === "POST");
  expect(request?.[0]).not.toContain(endpoint);
  expect(new Headers(request?.[1]?.headers).get("authorization")).toBe("Bearer first");
  expect(JSON.parse(String(request?.[1]?.body))).toEqual(wire.remove.body);
  await vi.advanceTimersByTimeAsync(2000);
  expect(request?.[1]?.signal?.aborted).toBe(true);
});

it("unsubscribes a previous account after returning from sign in without its session", async () => {
  await open();
  await press(phone);
  mounted.unmount();
  createAccountClient(true);
  authChanged("INITIAL_SESSION", { user: { id: "second" }, access_token: "second" } as Session);
  await flush();
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it("does not subscribe for an account that left while permission was open", async () => {
  const account = createAccountClient(true)!;
  authChanged("INITIAL_SESSION", session);
  const prompt = Promise.withResolvers<NotificationPermission>();
  permission.mockReturnValueOnce(prompt.promise);
  vi.stubGlobal("Notification", { permission: "default", requestPermission: permission });
  await open();
  await press(phone);
  expect(permission).toHaveBeenCalledOnce();
  await account.auth.signOut();
  prompt.resolve("granted");
  await flush();
  expect(subscribe).not.toHaveBeenCalled();
  expect(requests()).not.toContainEqual(registration);
});

it("does not leave an orphan subscription when the server refuses a new registration", async () => {
  await open();
  invoke.mockResolvedValueOnce({ data: null, error: { context: Response.json(wire.old.response, { status: 403 }) } });
  await press(phone);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(byText(mounted.container, "button", phone)?.getAttribute("aria-checked")).toBe("false");
  expect(mounted.container.textContent).toContain(messages.hub.alerts.saveFailed);
});

it("retries a registration that failed after freeing the old slot", async () => {
  await open();
  await press(phone);
  mounted.unmount();
  const next = endpoint + "2";
  current = subscription(next);
  invoke.mockResolvedValueOnce({ data: wire.list.response, error: null })
    .mockResolvedValueOnce({ data: wire.remove.response, error: null })
    .mockResolvedValueOnce({ data: null, error: { context: { status: 503 } } });
  registered = false;
  mount();
  await flush();
  mounted.unmount();
  invoke.mockClear();
  mount();
  await flush();
  expect(requests()).toContainEqual({ ...registration, endpoint: next });
  expect(permission).not.toHaveBeenCalled();
});

it("offers Pro once for a closed account and a retry for an old server", async () => {
  invoke.mockResolvedValueOnce({ data: null, error: { context: Response.json(wire.expired.response, { status: 403 }) } });
  await open();
  expect(mounted.container.querySelectorAll('a[href="/pro"]')).toHaveLength(1);
  expect(mounted.container.textContent?.split(messages.hub.alertsGate.pro)).toHaveLength(2);
  mounted.unmount();
  invoke.mockResolvedValueOnce({ data: null, error: { context: Response.json(wire.old.response, { status: 403 }) } });
  await open();
  expect(mounted.container.textContent).not.toContain(messages.hub.alertsGate.pro);
  expect(mounted.container.textContent).toContain(messages.hub.alerts.unavailable);
  await press(messages.hub.trial.error.retry);
  expect(byText(mounted.container, "button", phone)).not.toBeNull();
});

it("refreshes the keys on a worker change even if the endpoint is unchanged", async () => {
  await open();
  await press(phone);
  invoke.mockClear();
  mounted.run(() => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "pushsubscriptionchange" } }));
  });
  await flush();
  expect(requests()).toContainEqual(registration);
  expect(requests()).not.toContainEqual(wire.remove.body);
  expect(permission).not.toHaveBeenCalled();
});

it("retries failed key rotation even after the panel sees the old registration", async () => {
  await open();
  await press(phone);
  invoke.mockResolvedValueOnce({ data: wire.list.response, error: null })
    .mockResolvedValueOnce({ data: null, error: { context: { status: 503 } } });
  mounted.run(() => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "pushsubscriptionchange" } }));
  });
  await flush();
  mounted.unmount();
  invoke.mockClear();
  mount();
  await flush();
  expect(requests()).toContainEqual(registration);
  expect(requests()).not.toContainEqual(wire.remove.body);
  expect(permission).not.toHaveBeenCalled();
});

it("asks once from the switch and shows how to restore a refusal", async () => {
  permission.mockResolvedValueOnce("denied");
  vi.stubGlobal("Notification", { permission: "default", requestPermission: permission });
  await open();
  expect(permission).not.toHaveBeenCalled();
  await press(phone);
  expect(permission).toHaveBeenCalledOnce();
  expect(mounted.container.textContent).toContain(messages.hub.alerts.denied);
  expect(subscribe).not.toHaveBeenCalled();
  expect(requests()).not.toContainEqual(registration);
});

it("offers the real switch inside the installed iPhone app", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone Version/18 Safari/605");
  vi.mocked(window.matchMedia).mockReturnValue({ matches: true } as MediaQueryList);
  await open();
  await press(phone);
  expect(install).not.toHaveBeenCalled();
  expect(requests()).toContainEqual(registration);
});

it("accepts and withdraws detailed emails apart from the email channel", async () => {
  await open();
  const detail = messages.hub.alerts.detail;
  expect(byText(mounted.container, "button", detail)?.getAttribute("aria-checked")).toBe("false");
  await press(detail);
  expect(requests().at(-1)).toMatchObject({
    action: "save_notification_preference", channel: "email", enabled: false, detail_consent: true,
  });
  expect(byText(mounted.container, "button", detail)?.getAttribute("aria-checked")).toBe("true");
  await press("Email alerts");
  expect(requests().at(-1)).toMatchObject({ channel: "email", enabled: true, detail_consent: true });
  await press(detail);
  expect(requests().at(-1)).toMatchObject({ channel: "email", enabled: true, detail_consent: false });
});

it("shows quiet hours in the time zone the server keeps, and gives a new phone its own", async () => {
  zone("Europe/Berlin");
  await open();
  expect(mounted.container.textContent).not.toContain("Europe/Berlin");
  await press(phone);
  expect(requests()).toContainEqual({ ...registration, time_zone: "Europe/Berlin" });
  // A server that ignores the zone starts the row in UTC, so it is told once more.
  expect(requests().at(-1)).toMatchObject({
    action: "save_notification_preference", channel: "push", enabled: true, time_zone: "Europe/Berlin",
    quiet_start: "22:00", quiet_end: "07:00",
  });
  expect(mounted.container.textContent).toContain("Europe/Berlin");
});

it("leaves a time zone the person already had alone", async () => {
  zone("Europe/Berlin");
  pushZone = "America/Sao_Paulo";
  await open();
  await press(phone);
  expect(requests().map((body) => body.action)).not.toContain("save_notification_preference");
  expect(mounted.container.textContent).toContain("America/Sao Paulo");
});

const asked = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/pro-service"));

it("finishes a sign out that happened offline once the browser is online again", async () => {
  await open();
  await press(phone);
  mounted.unmount();
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  unsubscribe.mockImplementation(async () => { throw new DOMException("offline", "NetworkError"); });
  const account = createAccountClient(true)!;
  authChanged("INITIAL_SESSION", session);
  await account.auth.signOut();
  await flush();
  expect(unsubscribe).toHaveBeenCalledTimes(1);

  online.mockReturnValue(true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(wire.remove.response)));
  unsubscribe.mockImplementation(async () => { current = null; return true; });
  window.dispatchEvent(new Event("online"));
  await flush();
  expect(current).toBeNull();
  expect(asked()).toHaveLength(1);
  expect(new Headers(asked()[0]![1]?.headers).get("authorization")).toBe("Bearer first");
  // Nothing is left to do on the next opening.
  await finishPhonePush(session);
  expect(asked()).toHaveLength(1);
});

it("finishes an interrupted sign out on the next opening, whoever opens it", async () => {
  await open();
  await press(phone);
  mounted.unmount();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
  unsubscribe.mockImplementation(async () => false);
  const account = createAccountClient(true)!;
  authChanged("INITIAL_SESSION", session);
  await account.auth.signOut();
  authChanged("SIGNED_OUT", null);
  await flush();
  expect(current).not.toBeNull();

  unsubscribe.mockImplementation(async () => { current = null; return true; });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(wire.remove.response)));
  await finishPhonePush({ user: { id: "second" }, access_token: "second" } as Session);
  expect(current).toBeNull();
  // Only the account that registered it can ask the server to remove it.
  expect(asked()).toHaveLength(0);
  await finishPhonePush(session);
  expect(asked().map(([, init]) => JSON.parse(String(init?.body)))).toEqual([wire.remove.body]);
  await finishPhonePush(session);
  expect(asked()).toHaveLength(1);
});

it("never hands the previous person's subscription to the next one", async () => {
  await open();
  await press(phone);
  mounted.unmount();
  unsubscribe.mockImplementation(async () => false);
  createAccountClient(true);
  authChanged("INITIAL_SESSION", session);
  authChanged("SIGNED_OUT", null);
  await flush();
  expect(current?.endpoint).toBe(endpoint);

  unsubscribe.mockImplementation(async () => { current = null; return true; });
  subscribe.mockImplementation(async () => current = subscription(endpoint + "2"));
  invoke.mockClear();
  registered = false;
  mounted = render(createElement(NotificationBell, {
    client, session: { user: { id: "second" }, access_token: "second" } as Session, scopes: [], onInstall: install,
  }));
  await flush();
  mounted.run(() => mounted.container.querySelector("button")!.click());
  await flush();
  await press(phone);
  expect(requests().filter((body) => body.action === "register_push").map((body) => body.endpoint)).toEqual([endpoint + "2"]);
});
