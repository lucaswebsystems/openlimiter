import { createElement, createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstallControl } from "@/app/app/install";
import { RegisterServiceWorker } from "@/app/app/register-service-worker";
import { SettingsMenu } from "@/app/app/pieces";
import { byText, flush, messages, render, type Mounted } from "./render";

vi.mock("next-intl", async () => {
  const catalog = (await import("../messages/en.json")).default as Record<string, unknown>;
  return { useTranslations: (namespace: string) => (key: string) => {
    const path = `${namespace}.${key}`.split(".");
    let node: unknown = catalog;
    for (const step of path) node = (node as Record<string, unknown>)[step];
    if (typeof node !== "string") throw new Error(`missing message: ${path.join(".")}`);
    return node;
  } };
});

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: unknown }) =>
    createElement("a", { href, ...rest }, children as never),
}));

let mounted: Mounted | null = null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  vi.unstubAllEnvs();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("application menu controls", () => {
  it("waits until focus leaves the form before reloading a new worker", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    const worker = Object.assign(new EventTarget(), {
      controller: {}, register: async () => ({ update: vi.fn() }),
    });
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    try {
      mounted = render(createElement("form", null, createElement(RegisterServiceWorker),
        createElement("input"), createElement("textarea")));
      mounted.container.querySelector("input")!.focus();
      worker.dispatchEvent(new Event("controllerchange"));
      mounted.container.querySelector("textarea")!.focus();
      await flush();
      expect(reload).not.toHaveBeenCalled();
      mounted.container.querySelector("textarea")!.blur();
      await flush();
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      sessionStorage.removeItem("ol-sw-reload-at");
    }
  });

  it("leaves view caching to the installer on first control", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    const worker = Object.assign(new EventTarget(), {
      controller: null, register: async () => ({ update: vi.fn() }),
    });
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    const fetch = vi.fn().mockResolvedValue(new Response());
    const resources = vi.fn(() => []);
    const previous = location.href;
    try {
      history.replaceState(null, "", "/app");
      vi.stubGlobal("fetch", fetch);
      vi.stubGlobal("performance", Object.assign(Object.create(performance), { getEntriesByType: resources }));
      mounted = render(createElement(RegisterServiceWorker));
      worker.dispatchEvent(new Event("controllerchange"));
      await flush();
      expect(resources).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      history.replaceState(null, "", previous);
    }
  });

  it("registers the scoped worker and checks for a deployed update", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    const update = vi.fn(async () => undefined);
    const register = vi.fn(async () => ({ update }));
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: null, register, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });
    mounted = render(createElement(RegisterServiceWorker));
    await flush(4);
    expect(register).toHaveBeenCalledWith(expect.stringMatching(/^\/sw\.js\?build=6-/u), {
      scope: "/app",
      updateViaCache: "none",
    });
    expect(update).toHaveBeenCalledOnce();
  });

  it("reports installation state and disables the completed menu action", async () => {
    const states: boolean[] = [];
    mounted = render(createElement(InstallControl, {
      showButton: false,
      onInstalledChange: (installed: boolean) => states.push(installed),
    }));
    await flush();
    expect(states.at(-1)).toBe(false);
    mounted.run(() => { window.dispatchEvent(new Event("appinstalled")); });
    expect(states.at(-1)).toBe(true);
    mounted.unmount();

    mounted = render(createElement(SettingsMenu, {
      accountEmail: "person@example.test",
      syncEnabled: true,
      onSyncChange: () => undefined,
      showSettings: true,
      settingsSelected: false,
      onSettings: () => undefined,
      onPhone: () => undefined,
      onInstall: () => undefined,
      onCheckUpdate: () => undefined,
      onLogout: () => undefined,
      onOpen: () => undefined,
      installed: true,
      triggerRef: createRef<HTMLButtonElement>(),
    }));
    mounted.run(() => mounted?.container.querySelector<HTMLButtonElement>('[aria-label="Open menu"]')?.click());
    const installed = byText(mounted.container, "button", messages.hub.menu.installed) as HTMLButtonElement | null;
    expect(installed?.disabled).toBe(true);
    expect(mounted.container.textContent).not.toContain(messages.hub.menu.install);
  });
});
