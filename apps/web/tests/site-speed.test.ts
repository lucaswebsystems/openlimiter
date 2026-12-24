import { createElement, StrictMode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import { GET as stars } from "@/app/api/stars/route";
import { BrandLockup, BrandMark } from "@/components/brand";
import { DownloadStart } from "@/components/download-start";
import { Faq } from "@/components/faq";
import { IntegrationStrip } from "@/components/integration-strip";
import { Nav } from "@/components/nav";
import { flush, messages, render, type Mounted } from "./render";

vi.mock("@/i18n/navigation", () => ({ Link: "a" }));
vi.mock("next-intl/server", () => ({
  getTranslations: async (namespace: "nav" | "common" | "common.routes" | "faq" | "home.release") =>
    createTranslator({ locale: "en", messages, namespace }),
}));

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
});

it("uses the public artwork for the square and both themes", () => {
  const element = document.createElement("div");
  element.innerHTML = renderToStaticMarkup(createElement(BrandLockup)) + renderToStaticMarkup(createElement(BrandMark));
  expect([...element.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual([
    "/brand/openlimiter-lockup-light.svg", "/brand/openlimiter-lockup-dark.svg", "/brand/openlimiter-mark.svg",
  ]);
});

it("sends one set of cards and loops a hidden copy with unique gradient targets", () => {
  const node = createElement(StrictMode, null, createElement(NextIntlClientProvider, {
    locale: "en", messages, children: createElement(IntegrationStrip),
  }));
  const server = document.createElement("div");
  server.innerHTML = renderToStaticMarkup(node);
  expect(server.querySelectorAll(".strip-track .lift")).toHaveLength(14);
  mounted = render(node);
  const { container } = mounted;
  const tracks = container.querySelectorAll(".strip-track");
  expect([...tracks].map((row) => row.querySelectorAll(".lift").length)).toEqual([16, 12]);
  for (const row of tracks) {
    const clone = row.querySelector('.strip-clone[aria-hidden="true"]');
    expect(clone?.textContent?.repeat(2)).toBe(row.textContent);
  }
  const ids = [...container.querySelectorAll("[id]")].map((el) => el.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const path of container.querySelectorAll('[fill^="url(#"]')) {
    expect(ids).toContain(path.getAttribute("fill")?.slice(5, -1));
  }
});

it("marks up the visible FAQ itself as structured questions and answers", async () => {
  const root = document.createElement("div");
  root.innerHTML = renderToStaticMarkup(createElement(NextIntlClientProvider, {
    locale: "en", messages, children: await Faq({ locale: "en" }),
  }));
  const questions = root.querySelectorAll(
    '[itemscope][itemtype="https://schema.org/FAQPage"] details[itemprop="mainEntity"][itemtype="https://schema.org/Question"]',
  );
  expect(questions).toHaveLength(13);
  expect([...questions].map((item) => ({
    question: item.querySelector('summary [itemprop="name"]')?.textContent,
    answer: item.querySelector('[itemprop="acceptedAnswer"][itemtype="https://schema.org/Answer"] [itemprop="text"]')?.textContent,
  }))).toEqual(Object.values(messages.faq.items));
});

it("never contacts GitHub to render navigation", async () => {
  const fetch = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", fetch);
  await Nav({});
  expect(fetch).not.toHaveBeenCalled();
});

it("returns no count on upstream failure and keeps a valid count", async () => {
  const fetch = vi.fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Response.json({ stargazers_count: 123 }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ stargazers_count: 1.5 }))
    .mockResolvedValueOnce(Response.json({ stargazers_count: 123 }));
  vi.stubGlobal("fetch", fetch);
  for (const expected of [null, null, null, 123]) {
    expect(await (await stars()).json()).toBe(expected);
  }
});

it.each([null, 99, 1200, -20, "180"])("shows only valid star counts above the threshold for %s", async (count) => {
  const { GitHubLink } = await import("@/components/github-link");
  const fetch = vi.fn(async () => Response.json(count));
  vi.stubGlobal("fetch", fetch);
  mounted = render(createElement(NextIntlClientProvider, {
    locale: "en", messages, children: createElement(GitHubLink, { className: "link" }),
  }));
  expect(mounted.container.textContent).toBe("GitHub");
  await flush();
  expect(fetch).toHaveBeenCalledWith("/api/stars", expect.objectContaining({ credentials: "omit" }));
  expect(mounted.container.textContent).toBe(count === 1200 ? "GitHub · 1.2k" : "GitHub");
});

it("starts the download on mount exactly once even with strict effects", () => {
  const assign = vi.fn();
  vi.stubGlobal("window", { ...window, location: { assign } });
  mounted = render(createElement(StrictMode, null, createElement(DownloadStart, { href: "/file" })));
  expect(assign).toHaveBeenCalledExactlyOnceWith("/file");
});
