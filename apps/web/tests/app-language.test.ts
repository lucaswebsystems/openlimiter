// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getRewrittenUrl, unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { describe, expect, it, vi } from "vitest";
import { LOCALES, negotiateLocale } from "@/i18n/locales";
import { LOCALE_COOKIE } from "@/i18n/routing";
import { pairCodeFromFragment } from "@/lib/pairing";
import nextConfig from "../next.config";

vi.mock("next-intl/plugin", () => ({ default: () => (config: unknown) => config }));

const pages = ["", "/pair", "/cli", "/desktop", "/openrouter/callback"];
const route = (path: string, language: string, cookie?: string) =>
  unstable_getResponseFromNextConfig({
    nextConfig, url: "https://app.test" + path,
    headers: { "accept-language": language },
    cookies: cookie ? { [LOCALE_COOKIE]: cookie } : {},
  });

describe("the public app addresses", () => {
  it.each([
    "pt-BR,pt;q=0.9,en;q=0.8", "pt-PT,en-US;q=0.8", "de-AT,en;q=0.9",
    "fr-CA, fr;q=0.9, es-419;q=0.8, en;q=0.7", "JA-jp,pt;q=0.7",
    "en-US,en;q=0.9,de;q=0.8", "fr, de;q=0,ja;q=0.7", "fr,it", "*", "", "en;q=0, es-MX;q=0.8, de;q=0.5", "fr, ja-JP;Q=0.9,en;Q=0.8",
  ])("uses the first supported browser choice in %s", async (language) => {
    const response = await route("/app", language, "invalid");
    expect(getRewrittenUrl(response)).toBe("https://app.test/app/" + (negotiateLocale(language) ?? "en"));
  });

  it.each(LOCALES)("prefers an explicit %s on every page and varies the public response", async (locale) => {
    for (const page of pages) {
      const response = await route("/app" + page, locale === "ja" ? "de" : "ja", locale);
      expect(getRewrittenUrl(response)).toBe("https://app.test/app/" + locale + page);
      expect(response.headers.get("vary")?.toLowerCase()).toContain("cookie");
      expect(response.headers.get("vary")?.toLowerCase()).toContain("accept-language");
    }
  });

  it.each(["/cli?code=ABCDEFGH", "/cli?user_code=ABCDEFGH", "?trial=1", "/pair#code=ABCD2345", "/openrouter/callback?code=ABCDEFGH"])(
    "keeps /app%s in the browser and forwards the original query", async (suffix) => {
      const address = new URL("https://app.test/app" + suffix);
      const response = await route(address.pathname + address.search, "de");
      if (address.hash) expect(pairCodeFromFragment(address.hash)).toBe("ABCD2345");
      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(getRewrittenUrl(response)).toBe("https://app.test/app/de" + suffix.split("#")[0]);
    });

  it.each(["/app/pair/api/session", "/app/pair/api/read", "/app/pair/api/renew", "/app/de", "/app/de/pair"])(
    "leaves %s alone", async path => {
      const response = await route(path, "ja");
      expect(getRewrittenUrl(response)).toBeNull();
      expect(response.headers.get("vary")).toBeNull();
    });
});

const dist = process.env.OL_DIST_DIR ?? ".next";
const file = join(dist, "prerender-manifest.json");

describe.skipIf(!existsSync(file) && !process.env.CI)("built app documents", () => {
  it.each(LOCALES)("serves all five static %s pages with their own title and canonical", locale => {
    const { routes } = JSON.parse(readFileSync(file, "utf8"));
    const messages = JSON.parse(readFileSync("messages/" + locale + ".json", "utf8"));
    const { middleware } = JSON.parse(readFileSync(join(dist, "server/middleware-manifest.json"), "utf8"));
    const { hub } = messages;
    const words = [hub.menu.open, hub.pairPage.setup.noCode.body, hub.cliPage.lead, hub.desktopSignedIn.body, hub.cloud.callback.body];
    const titles = [hub.meta.title, hub.pairPage.setup.noCode.title, hub.cliPage.title, hub.desktopSignedIn.title, hub.cloud.callback.title];
    for (const [index, page] of pages.entries()) {
      const path = "/app/" + locale + page;
      for (const { regexp } of middleware["/"].matchers) {
        expect("/app" + page).not.toMatch(new RegExp(regexp));
        expect(path).not.toMatch(new RegExp(regexp));
      }
      expect(routes[path]?.initialRevalidateSeconds, path).toBe(false);
      const html = readFileSync(join(dist, "server/app", path + ".html"), "utf8");
      expect(html).toContain('<html lang="' + locale + '"');
      expect(html).toContain(messages.common.skipToContent);
      expect(html).toContain(words[index]);
      expect(html).toContain("<title>" + titles[index]);
      expect(html).toMatch(/<meta name="robots" content="[^"]*noindex/u);
      expect(html).toContain('rel="canonical" href="https://openlimiter.com/app' + page + '"');
    }
  });
});
