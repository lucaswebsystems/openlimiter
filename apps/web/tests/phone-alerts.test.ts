import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  preferenceOf, readProAlertHistory, readProAlertPreferences, registerProPush,
  saveProAlertPreference, unregisterProPush,
} from "@/lib/pro-notifications";
import wire from "./fixtures/phone-alerts.json";

const session = { user: { id: "first" }, access_token: "first" } as Session;
const { endpoint, p256dh, auth } = wire.register.body;
const subscription = { endpoint, keys: { p256dh, auth } };
const invoke = vi.fn();
const client = { functions: { invoke } } as unknown as SupabaseClient;

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (_fn, { body }) => {
    const match = Object.values(wire).find((row) => row.body.action === body.action);
    return { data: match?.response, error: null };
  });
});
afterEach(() => localStorage.clear());

it("exchanges the same account requests and answers as the Pro handler", async () => {
  const list = await readProAlertPreferences(client, endpoint);
  expect(list).toMatchObject({ ok: true, value: {
    pushRegistered: true, preferences: [{ quietStart: "21:15", quietEnd: "06:30", detailConsentVersion: null }],
  } });
  expect(await saveProAlertPreference(client, {
    channel: "email", enabled: true, timeZone: "UTC", quietStart: "21:15", quietEnd: "06:30",
    snoozedUntil: null, digestEnabled: false, detailConsent: false,
  })).toMatchObject({ ok: true, value: { enabled: true, channel: "email" } });
  expect(await readProAlertHistory(client)).toMatchObject({ ok: true, value: [{ windowId: "FIVE_HOUR", threshold: 80 }] });
  expect(await registerProPush(client, subscription, session)).toEqual({ ok: true, value: true });
  expect(await unregisterProPush(client, endpoint)).toEqual({ ok: true, value: true });
  expect(invoke.mock.calls.map(([name, options]) => {
    expect(name).toBe("pro-service");
    expect(options.headers ?? {}).not.toHaveProperty("x-openlimiter-entitlement");
    return options.body;
  })).toEqual([wire.list.body, wire.save.body, wire.history.body, wire.register.body, wire.remove.body]);
});

it.each([["old", "unavailable"], ["expired", "featureRequired"]] as const)(
  "distinguishes the %s server refusal", async (name, reason) => {
    invoke.mockResolvedValue({ data: null, error: { context: Response.json(wire[name].response, { status: 403 }) } });
    expect(await readProAlertPreferences(client)).toEqual({ ok: false, reason });
    expect(invoke.mock.calls[0][1].body).toEqual(wire[name].body);
  },
);

it("preserves only actual email detail consent across quiet hour edits", () => {
  expect(preferenceOf(wire.save.response.preference)?.detailConsentVersion).toBeNull();
  expect(preferenceOf({ ...wire.save.response.preference, detail_consent_version: "alert_email_detail_v1" })?.detailConsentVersion)
    .toBe("alert_email_detail_v1");
});

function worker() {
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();
  const other = { url: "https://app.test/app/pair", focus: vi.fn(), postMessage: vi.fn() };
  const openWindow = vi.fn();
  const showNotification = vi.fn();
  runInNewContext(readFileSync("public/sw.js", "utf8"), {
    URL, self: {
      location: { href: "https://app.test/sw.js" }, navigator: { language: "en" },
      addEventListener: (key: string, handler: (event: Record<string, unknown>) => void) => handlers.set(key, handler),
      clients: { matchAll: async () => [other], openWindow }, registration: { showNotification },
    },
  });
  async function send(name: string, event = {}) {
    expect(handlers.has(name)).toBe(true);
    let pending: Promise<void> | undefined;
    handlers.get(name)!({ ...event, waitUntil: (job: Promise<void>) => { pending = job; } });
    await pending;
  }
  return { send, other, openWindow, showNotification };
}

it("always opens the hub and leaves pairing alone", async () => {
  const { send, openWindow, other } = worker();
  await send("notificationclick", { notification: { close: vi.fn(), data: { url: "/app/pair" } } });
  expect(openWindow).toHaveBeenCalledWith("/app");
  expect(other.focus).not.toHaveBeenCalled();
});

it("shows the tool and the level the server names", async () => {
  const { send, showNotification } = worker();
  await send("push", { data: { json: () => ({ title: "Codex, 5 hour limit, 80%", body: "Codex reached 80%.", tag: "a" }) } });
  expect(showNotification).toHaveBeenCalledWith("Codex, 5 hour limit, 80%", expect.objectContaining({ body: "Codex reached 80%.", tag: "a" }));
});

it("says a full device list is full", async () => {
  invoke.mockResolvedValue({ data: null, error: { context: Response.json({ error: "device cap reached" }, { status: 409 }) } });
  expect(await registerProPush(client, subscription, session)).toEqual({ ok: false, reason: "deviceLimit" });
});

it("signals subscription rotation without forwarding credentials", async () => {
  const { send, other } = worker();
  await send("pushsubscriptionchange", { newSubscription: subscription });
  expect(other.postMessage).toHaveBeenCalledWith({ type: "pushsubscriptionchange" });
});
