import { createElement, Profiler } from "react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import { Dashboard } from "@/app/app/dashboard";
import { snapshotsFromSyncedUsage } from "@/app/app/live-usage";
import { authStorageKey, KEEP_SIGNED_IN_KEY } from "@/lib/account-storage";
import { messages, render, type Mounted } from "./render";

vi.mock("@/i18n/navigation", () => ({ Link: "a" }));
vi.mock("@/lib/pro", async (original) => ({
  ...await original<typeof import("@/lib/pro")>(), SUPABASE_URL: "https://app.test", proConfigurationReady: true,
}));
const loadAccount = vi.hoisted(() => vi.fn());
vi.mock("@/lib/session-runtime", () => {
  loadAccount();
  return new Promise(() => {});
});

let mounted: Mounted;
afterEach(() => {
  mounted?.unmount();
  window.history.replaceState(null, "", "/app");
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
});

function open(owner: string, keep = true) {
  const now = Date.now();
  const snapshots = snapshotsFromSyncedUsage([{
    provider: "CODEX", accountId: "codex", accountLabel: null,
    windows: [{ windowName: "FIVE_HOUR", percentage: 42, resetAt: null,
      observedAt: new Date(now - 60_000).toISOString(), stale: false }],
  }], new Date(now).toISOString());
  localStorage.setItem(KEEP_SIGNED_IN_KEY, String(keep));
  (keep ? localStorage : sessionStorage).setItem(authStorageKey()!, JSON.stringify({
    user: { id: "current" }, access_token: "access", refresh_token: "refresh",
  }));
  localStorage.setItem("openlimiter-app-live", JSON.stringify({ owner, snapshots: [
    ...snapshots,
    { ...snapshots[0], accountId: "reset", resetAt: new Date(now - 1).toISOString() },
    { ...snapshots[0], accountId: "old", observedAt: new Date(now - 8 * 86_400_000).toISOString() },
  ] }));
  const frames: string[] = [];
  mounted = render(createElement(NextIntlClientProvider, { locale: "en", messages, children:
    createElement(Profiler, { id: "first", onRender: () => {
      const rows = document.querySelectorAll("openlimiter-provider-row");
      const root = rows[0]?.shadowRoot;
      frames.push([rows.length, root?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"),
        root?.querySelector(".window-updated")?.textContent, loadAccount.mock.calls.length].join("/"));
    } }, createElement(Dashboard, { lockup: null })),
  }));
  return frames;
}

it.each([true, false])("shows aged bars before account discovery, keep=%s", (keep) => {
  const frames = open("current", keep);
  expect(frames[0]).toBe(`1/42/${messages.hub.pairPage.oneMinute}/0`);
  const storage = keep ? localStorage : sessionStorage;
  const auth = storage.getItem(authStorageKey()!)!;
  mounted.run(() => {
    storage.removeItem(authStorageKey()!);
    window.dispatchEvent(new StorageEvent("storage", { key: authStorageKey() }));
  });
  expect(document.querySelector("openlimiter-provider-row")).toBeNull();
  expect(localStorage.getItem("openlimiter-app-live")).toBeNull();
  mounted.run(() => {
    storage.setItem(authStorageKey()!, auth);
    window.dispatchEvent(new StorageEvent("storage", { key: authStorageKey() }));
  });
  expect(document.querySelector("openlimiter-provider-row")).toBeNull();
});

it("never paints another account's readings, even before session discovery", () => {
  expect(open("previous").every(frame => frame.startsWith("0/"))).toBe(true);
});

it.each(["?code=return", "#access_token=return"])("waits for the incoming identity on a provider return %s", (suffix) => {
  window.history.replaceState(null, "", "/app" + suffix);
  expect(open("current").every(frame => frame.startsWith("0/"))).toBe(true);
});

it("opens the signed out controls without waiting for the account module", () => {
  mounted = render(createElement(NextIntlClientProvider, { locale: "en", messages,
    children: createElement(Dashboard, { lockup: null }),
  }));
  const toggle = mounted.container.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.textContent).toBe(messages.signIn.keepSignedIn);
  mounted.run(() => toggle.click());
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.disabled).toBe(true);
});
