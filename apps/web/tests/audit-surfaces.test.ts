import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { hasForbiddenProseDash, isTechnicalKey, proseDigest, untranslatedProse } from "../scripts/i18n-prose.mjs";

const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");
const locales = ["de", "es", "ja", "pt-BR"];
function flatten(value: Record<string, unknown>, prefix = "", out: Record<string, string> = {}) {
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof child === "string") out[path] = child;
    else if (child && typeof child === "object") flatten(child as Record<string, unknown>, path, out);
  }
  return out;
}

describe("published audit surfaces", () => {
  /* These are drawn after a request whose answer is unknown, or while one is on
     its way, so none of them may say that nothing happened. */
  it("9: no waiting or failed state claims an outcome nobody has seen", () => {
    const { hub, proPortal } = JSON.parse(read("messages/en.json"));
    const claims = [
      hub.pairPage.setup.reading.body, hub.pairPage.setup.error.body, hub.pairPage.offline.body,
      hub.pro.error, proPortal.actionError.body, hub.trial.error.unconfirmed, hub.cloud.unconfirmed,
    ].filter((text: string) => /nothing (was|has been) (paired|changed|sent|stored)|nothing changed|nothing about/iu.test(text));
    expect(claims).toEqual([]);
  });

  it("17: the pairing page installs an app that launches the account independent paired route", () => {
    const page = read("app/app/[locale]/pair/page.tsx");
    const manifestPath = page.match(/manifest:\s*"([^"]+)"/u)?.[1];
    expect(manifestPath).toBeTruthy();
    const manifest = JSON.parse(read(`public${manifestPath}`));
    expect(manifest.start_url).toBe("/app/pair");
    expect(manifest.id).toBe("/app/pair");
    expect(manifest.scope).toBe("/app");
    expect(manifest.start_url.startsWith(manifest.scope)).toBe(true);
    const hub = JSON.parse(read("public/manifest.webmanifest"));
    expect(hub.icons).toEqual(manifest.icons);
    expect(read("app/app/[locale]/layout.tsx")).toContain('manifest: "/pair.webmanifest"');
    expect(manifest.icons.map((icon: { purpose: string }) => icon.purpose)).toEqual([
      "any", "any", "maskable", "monochrome",
    ]);
  });

  it("rejects prose dashes and only exempts catalog listed technical prose", () => {
    expect(hasForbiddenProseDash("alpha-beta is not a translated sentence")).toBe(true);
    expect(hasForbiddenProseDash("alpha–beta is not a translated sentence")).toBe(true);
    expect(hasForbiddenProseDash("alpha—beta is not a translated sentence")).toBe(true);
    expect(hasForbiddenProseDash("alpha beta is a translated sentence")).toBe(false);
    expect(isTechnicalKey("privacy.website.bullets.cookies")).toBe(true);
    expect(untranslatedProse("de", "privacy.website.bullets.cookies", "Technical detail here", "Technical detail here", {})).toBe(false);
    expect(isTechnicalKey("new.body")).toBe(false);
  });

  it("32: rejects new and edited untranslated prose while allowing explicit product terminology", () => {
    const prose = "Open your account to see the latest readings.";
    expect(untranslatedProse("de", "new.body", prose, prose, {})).toBe(true);
    expect(untranslatedProse("de", "new.brand", "Claude Code", "Claude Code", {})).toBe(false);
    const legacy = { "old.body": { digest: proseDigest(prose), locales: ["de"] } };
    expect(untranslatedProse("de", "old.body", prose, prose, legacy)).toBe(false);
    expect(untranslatedProse("es", "old.body", prose, prose, legacy)).toBe(true);
    expect(untranslatedProse("de", "old.body", `${prose} Updated.`, `${prose} Updated.`, legacy)).toBe(true);
  });

  it.each(locales)("32: %s translates new documentation instead of adding it to legacy debt", (locale) => {
    const en = flatten(JSON.parse(read("messages/en.json")));
    const translated = flatten(JSON.parse(read(`messages/${locale}.json`)));
    const legacy = JSON.parse(read("scripts/i18n-legacy-prose.json"));
    for (const [path, prose] of Object.entries(en)) {
      expect(untranslatedProse(locale, path, prose, translated[path], legacy), path).toBe(false);
    }
    for (const path of ["docs.pages.index.sections.terminal.steps", "docs.pages.cli.sections.commands.login.body", "docs.pages.agent-context.sections.terminal.intro"]) {
      expect(translated[path], path).not.toBe(en[path]);
      expect(legacy[path], path).toBeUndefined();
    }
  });

  it.each(["en", ...locales])("33: %s CLI instructions lead to CLI approval", (locale) => {
    const catalog = JSON.parse(read(`messages/${locale}.json`));
    expect(catalog.docs.pages.index.sections.terminal.steps).toContain("openlimiter.com/app/cli");
    expect(catalog.docs.pages.cli.sections.commands.login.body).toContain("openlimiter.com/app/cli");
    expect(read(`messages/${locale}.json`)).not.toContain("openlimiter.com/app/pair");
    expect(read("public/llms.txt")).not.toContain("openlimiter.com/app/pair");
    expect(read("public/llms.txt")).toContain("openlimiter.com/app/cli");
  });

  it.each(["en", ...locales])("Antigravity help describes statusline setup and usage refresh in %s", (locale) => {
    const catalog = JSON.parse(read(`messages/${locale}.json`));
    const providers = catalog.docs.pages.providers.sections;
    const zeroSetup = catalog.docs.pages["zero-setup"].sections.providers;
    expect(providers["the-nine"].rows.antigravity.connect).toMatch(/status|estado|Status|ステータス/u);
    expect(providers["the-nine"].rows.antigravity.reads).toContain("/usage");
    expect(providers["how-data-arrives"].bullets.live).not.toContain("<code>antigravity</code>");
    expect(providers["how-data-arrives"].bullets.antigravity).toContain("/usage");
    expect(zeroSetup.rows.antigravity.source).toContain("/usage");
    expect(zeroSetup.riskBody).not.toContain("Antigravity");
  });
});
