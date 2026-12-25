import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import AppError from "@/app/app/[locale]/error";
import { flush, messages, render } from "./render";

vi.mock("next-intl", async () => {
  const catalog = (await import("../messages/en.json")).default;
  return { useTranslations: () => (key: string) =>
    key === "syncFailed.retry" ? catalog.hub.syncFailed.retry : catalog.hub.loadAgain };
});

afterEach(() => { vi.unstubAllGlobals(); window.sessionStorage.clear(); });

it.each(["throw", "ignore"])("leaves reload to the person when writes %s", (mode) => {
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    if (mode === "throw") throw new Error("refused");
  });
  const view = render(createElement(AppError));
  expect(reload).not.toHaveBeenCalled();
  view.container.querySelector("button")!.click();
  expect(reload).toHaveBeenCalledOnce();
  view.unmount();
});

it("loads again by itself once, then leaves it to the person", async () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  render(createElement(AppError)).unmount();
  expect(reload).toHaveBeenCalledTimes(1);
  const second = render(createElement(AppError));
  await flush();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(second.container.textContent).toContain(messages.hub.loadAgain);
  second.container.querySelector("button")!.click();
  expect(reload).toHaveBeenCalledTimes(2);
  second.unmount();
});
