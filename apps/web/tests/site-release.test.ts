// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { downloadAssetHref, primaryDownloadHref } from "../lib/downloads";
import { CURRENT_VERSION } from "../lib/site";

vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => en.meta[key as keyof typeof en.meta],
}));

describe("2.0 site release", () => {
  it("drops the retired home sections from the catalog", () => {
    for (const key of ["agentContext", "runsWhere", "webApp", "cliTranscript"]) {
      expect(en).not.toHaveProperty(key);
    }
  });

  it("uses the six aliases published by L8.2, with no version in their names", () => {
    expect(CURRENT_VERSION).toBe("2.1.15");
    const links = [primaryDownloadHref("windows"), downloadAssetHref("windows", "msi"),
      primaryDownloadHref("macos"), primaryDownloadHref("linux"),
      downloadAssetHref("linux", "deb"), downloadAssetHref("linux", "rpm")];
    expect(links.map(href => new URL(href).pathname)).toEqual([
      "/lucaswebsystems/openlimiter/releases/latest/download/OpenLimiter-windows-x64-setup.exe",
      "/lucaswebsystems/openlimiter/releases/latest/download/OpenLimiter-windows-x64.msi",
      "/lucaswebsystems/openlimiter/releases/latest/download/OpenLimiter-macos-universal.dmg",
      /* The Linux button downloads the deb, as the README leads with it. */
      "/lucaswebsystems/openlimiter/releases/latest/download/OpenLimiter-linux-amd64.deb",
      "/lucaswebsystems/openlimiter/releases/latest/download/OpenLimiter-linux-amd64.deb",
      "/lucaswebsystems/openlimiter/releases/latest/download/OpenLimiter-linux-x86_64.rpm",
    ]);
  });

  it("publishes the release version and the free, monthly and annual offers", async () => {
    const { softwareApplicationSchema, jsonLdText } = await import("../lib/jsonld");
    const schema = JSON.parse(jsonLdText(await softwareApplicationSchema("en")));
    expect(schema.softwareVersion).toBe("2.1.15");
    expect(schema.dateModified).toBe("2026-12-24");
    expect(schema.offers.map((offer: { price: string }) => offer.price)).toEqual(["0", "5", "50"]);
  });

  it("keeps the hero call and puts release sections after it", () => {
    const page = readFileSync(new URL("../app/[locale]/page.tsx", import.meta.url), "utf8");
    expect(page.match(/<Hero\s*\/>/g)).toHaveLength(1);
    expect(page.indexOf("<ReleaseOverview />")).toBeGreaterThan(page.indexOf("<Hero />"));
  });

  it("distinguishes free local alerts from remote Pro alerts without prose dashes", () => {
    expect(en.pricing.pro.cta).toBe("Start your free 30 day Pro trial");
    expect(en.proFeatures.alerts).toContain("Desktop alerts stay free");
    expect(en.announce.message).toContain("Desktop alerts");
    expect(en.announce.message).not.toContain("$100");
    /* The card reads the one Pro list, so its lead never counts the lines. */
    expect(en.pricing.pro).not.toHaveProperty("lines");
    expect(en.pricing.pro.lead).not.toMatch(/four|five/iu);
    expect(en.integrations.connectors.claude.detail).not.toMatch(/asks nothing/u);
    expect(en.proFeatures.apiSpend).not.toContain("$100");
    /* Signing in on the phone is free, pairing it by code is Pro. No page may say otherwise. */
    expect(en.faq.items.phoneAccess.answer).toMatch(/for free.*sign in.*Pairing.*Pro/u);
    const { sections } = en.docs.pages.roadmap;
    for (const text of [sections.mobile.intro, sections.mobile.bullets.status, en.docs.pages.index.sections.phone.body,
      readFileSync(new URL("../public/llms.txt", import.meta.url), "utf8")]) {
      expect(text).toMatch(/pairing[^.]*part of Pro/iu);
      expect(text).not.toMatch(/(?:pairing|phone access)[^.]*free (?:account|for)/iu);
    }
    /* The account page makes the copy in the browser and deletes the account. Email stays the second way. */
    const { rights, retention } = en.privacy;
    expect(rights.body).toMatch(/<account>.*by email/u);
    expect(rights.bullets.export).toContain("we keep no copy");
    expect(rights.bullets.delete).toMatch(/not refunded by itself.*signed out.*twenty four hours.*your own computer stays/u);
    expect(rights.deletion).toMatch(/fifteen minutes.*By email/u);
    expect(retention.rows.exports.howLong).toContain("We keep none");
    expect(en.docs.pages.providers.description).toContain("eight");
    expect(en.docs.pages.security.sections.reporting.address).toContain("lucas@lucaswebsystems.com");
    for (const value of JSON.stringify(en.home.release).matchAll(/:"([^"]+)"/g)) {
      expect(value[1]).not.toMatch(/[-\u2010-\u2015]/u);
    }
  });
});
