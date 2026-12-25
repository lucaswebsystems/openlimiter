import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { resolve } from "node:path";
import { createElement } from "react";
import { NextIntlClientProvider, useTranslations, type AbstractIntlMessages } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appMessagesFor } from "@/app/app/app-messages";
import { useClaudeMeterCopy } from "@/app/app/use-claude-meter-copy";
import catalog from "../messages/en.json";
import de from "../messages/de.json";
import es from "../messages/es.json";
import ja from "../messages/ja.json";
import ptBr from "../messages/pt-BR.json";
import proFeatures from "@/lib/pro-features.json";
import { render, type Mounted } from "./render";
import { untranslatedProse } from "../scripts/i18n-prose.mjs";
import { HeaderStrip } from "@/app/app/pieces";
import { ProviderDirectory } from "@/app/app/connect";
import { SyncedSpendRows } from "@/app/app/synced-spend-rows";
import { PhoneBars } from "@/app/app/pair/pair-flow";

vi.mock("@/i18n/navigation", () => ({ Link: "a" }));
vi.mock("next/font/google", () => ({ Inter: () => ({ variable: "" }) }));

const appMessages = appMessagesFor(catalog, "/app");

function MessageProbe() {
  const t = useTranslations("hub");
  const claude = useClaudeMeterCopy();
  return createElement("output", null, [
    t("accountFallback", { count: 1 }),
    t("updatedMinutes", { count: 5 }),
    t("updatedHours", { count: 2 }),
    t("updatedDays", { count: 3 }),
    claude.claudeCurrentSession,
    claude.claudeWeeklyAllModels,
    claude.claudeWeeklyFable,
    claude.claudeWeeklyModel,
    claude.claudeExtraUsage,
  ].join(" | "));
}

/* What the hub's Pro card and the paired phone's Pro tab read (U57, U61). */
function ProProbe({ phone }: { phone: boolean }) {
  const portal = useTranslations("proPortal");
  const feature = useTranslations("proFeatures");
  const pro = useTranslations("hub.pro");
  return createElement("output", null, [
    portal("upgrade.monthly", { price: "$5" }),
    portal("upgrade.yearly", { price: "$50" }),
    portal("upgrade.note"),
    ...(phone ? [portal("plan.active.title"), portal("plan.trial.title"), portal("plan.pastDue.title")] : []),
    pro("locked.price", { monthly: "$5", yearly: "$50" }),
    pro("phonePush"),
    ...proFeatures.features.map(({ id }) => feature(id)),
  ].join(" | "));
}

let mounted: Mounted | null = null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

describe("app message loading", () => {
  it("gives the terminal page every sentence it asks for", () => {
    const { hub } = appMessagesFor(catalog, "/app/cli");
    const source = readFileSync("app/app/cli/cli-page-view.tsx", "utf8");
    const keys = [...source.matchAll(/\bt\("([\w.]+)"/gu)].map(([, key]) => key!);
    expect(keys.length).toBeGreaterThan(20);
    for (const key of keys) {
      const sentence = key.split(".").reduce<unknown>((copy, part) => (copy as Record<string, unknown> | undefined)?.[part], hub);
      expect(typeof sentence, key).toBe("string");
    }
  });

  it("keeps visible sentences and control labels in the catalogs", () => {
    const literals: string[] = [];
    const files = readdirSync("app/app", { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".tsx")).map(file => "app/app/" + file);
    for (const path of [...files, "components/sign-in-card.tsx", "components/theme-choice.tsx", "components/theme-toggle.tsx", "components/pro-expired-summary.tsx"]) {
      const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
      function visit(node: ts.Node) {
        if (ts.isJsxText(node) && /[a-z]/iu.test(node.text)) literals.push(path + ": " + node.text.trim());
        if (ts.isJsxAttribute(node) && /^(?:aria-label|title|label|description)$/u.test(node.name.getText()) &&
          node.initializer && ts.isStringLiteral(node.initializer)) literals.push(path + ": " + node.initializer.text);
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
    expect(literals).toEqual([]);
  });
  it.each(Object.entries({ de, es, ja, "pt-BR": ptBr }))("translates app prose in %s without legacy exceptions", (locale, messages) => {
    const missing: string[] = [];
    // Product names and words with identical spelling in the target language.
    const shared = new Set(["Windows", "macOS", "Linux", "OpenRouter", "Pro", "ABCDEFGH",
      ...(locale === "de" ? ["Demo", "Name", "System", "Version"] : []),
      ...(locale === "pt-BR" ? ["Email"] : []),
      ...(locale === "es" || locale === "pt-BR" ? ["Manual"] : []),
      ...(locale !== "ja" ? ["Terminal"] : []),
    ]);
    function walk(source: AbstractIntlMessages, translated: AbstractIntlMessages, prefix = "") {
      for (const [key, value] of Object.entries(source)) {
        const path = prefix + key;
        const target = translated?.[key];
        if (typeof value !== "string") {
          if (!target || typeof target === "string") missing.push(path);
          else walk(value, target, path + ".");
        } else if (!target || typeof target !== "string" || untranslatedProse(locale, path, value, target, {}) ||
          (value === target && /^[a-z]+$/iu.test(value) && !shared.has(value)) ||
          /Pair your phone|Show a code/u.test(target)) missing.push(path);
      }
    }
    for (const page of ["/app", "/app/pair", "/app/cli", "/app/openrouter/callback"] as const) {
      walk(appMessagesFor(catalog, page), appMessagesFor(messages, page));
    }
    walk({ hub: catalog.hub }, { hub: messages.hub });
    for (const key of ["skipToContent", "backToTop"] as const) {
      expect(messages.common[key]).not.toBe(catalog.common[key]);
    }
    expect(missing).toEqual([]);
  });

  it("localizes controls and provider actions before interaction", () => {
    mounted = render(createElement(NextIntlClientProvider, { locale: "de", messages: de, children: [
      createElement(HeaderStrip, { key: "header", lockup: null, busy: false, onRefresh: vi.fn() }),
      createElement(ProviderDirectory, { key: "directory", onConnect: vi.fn(), onManual: vi.fn(), onEnterDemo: vi.fn() }),
    ] }));
    expect(mounted.container.innerHTML).not.toMatch(/Application controls|>Sync<|Available now|Desktop only|Local detection|Preview every meter|>Connect</u);
    expect(mounted.container.textContent).toContain("Verbinden");
  });

  it("formats spend and the inclusive UTC period in the chosen language", () => {
    const now = "2026-10-06T12:00:00Z";
    mounted = render(createElement(NextIntlClientProvider, { locale: "de", messages: de, children:
      createElement(SyncedSpendRows, { now, sources: [{
        provider: "OPENROUTER", accountId: "work", accountLabel: null, currency: "USD", amountMinor: 123456,
        periodStart: "2026-09-01T00:00:00Z", periodEnd: "2026-10-01T00:00:00Z", observedAt: now,
      }] }),
    }));
    const text = mounted.container.textContent;
    expect(text).toContain("1.234,56");
    expect(text).toContain("30.09.2026");
    expect(text).toContain("OpenRouter");
  });

  it("translates the shared meter headings, countdown and accessible values", () => {
    const now = "2026-10-06T12:00:00Z";
    mounted = render(createElement(NextIntlClientProvider, { locale: "de", messages: de, children:
      createElement(PhoneBars, {
        body: { rows: [{ provider: "CODEX", code: "FIVE_HOUR", account_id: "work", percent: 42,
          observed_at: now, resets_at: "2026-10-06T14:05:00Z", stale: false, amount: null, currency: null },
          { provider: "MOONSHOT", code: "BALANCE_AVAILABLE", account_id: "work", percent: null,
            observed_at: now, resets_at: null, stale: false, amount: 15.4, currency: "CNY" }] },
        now, locale: "de", stale: false, freshLabel: "", staleStateLabel: "", staleLabel: "",
        ageLabel: () => "", unknownAgeLabel: "", stateAnnouncement: () => "", accountLabel: () => "", emptyLabel: "",
      }),
    }));
    const card = mounted.container.querySelector("openlimiter-provider-row")?.shadowRoot;
    expect(mounted.container.textContent).toContain("Moonshot Verfügbares Guthaben");
    expect(mounted.container.textContent).toContain("15,40");
    expect(card?.querySelector(".column-label")?.textContent).toBe(de.desktopReadings.used);
    expect(card?.querySelector(".window-reset")?.textContent).toContain("Std");
    expect(card?.querySelector("article")?.innerHTML).not.toMatch(/5 hour session| used| free|Resets in/u);
  });

  it("leaves portal billing and device management out of product HTML", () => {
    expect(Object.keys(appMessages.proPortal)).toEqual(["upgrade"]);
    expect(Object.keys(appMessagesFor(catalog, "/app/pair").proPortal).sort()).toEqual(["plan", "upgrade"]);
  });

  /* 2.1.7, plan item 8: the direct Claude request is opt in, and every page
     that mentions it says so: off until you turn it on, what it sends, to
     whom, how often, and that it becomes the source of every Claude bar. The
     retired switch name and the 2.1.5 behaviour are gone in every locale. */
  it("describes the Claude request as off until it is turned on, in every locale", () => {
    const en = catalog as unknown as Record<string, Record<string, unknown>>;
    const at = (path: string) => path.split(".").reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], en) as string;
    for (const path of [
      "integrations.connectors.claude.detail",
      "download.disclosure.claude",
      "docs.pages.providers.sections.the-nine.rows.claude.reads",
      "docs.pages.providers.sections.how-data-arrives.bullets.claude",
      "docs.pages.zero-setup.sections.providers.rows.claude.source",
      "docs.pages.cli.sections.commands.claudePoll",
    ]) expect(at(path), path).toMatch(/off until you turn it on/iu);
    for (const path of ["download.disclosure.claude", "docs.pages.cli.sections.commands.claudePoll"]) {
      for (const fact of ["your own Claude Code login", "only to Anthropic", "about every five minutes", "every Claude bar", "Anthropic's policy for tools like this is unresolved"]) {
        expect(at(path), path).toContain(fact);
      }
    }
    /* The first run's consent keys leave with the DESK lane's first run work. */
    const consent = new Set(["claudePollConsentTitle", "claudePollNotNow", "claudePollSaveFailed", "claudePollContinueOff"]);
    const leaves = (node: unknown, key = ""): string[] => typeof node === "string"
      ? (consent.has(key) ? [] : [node])
      : node !== null && typeof node === "object"
        ? Object.entries(node).flatMap(([child, value]) => leaves(value, child))
        : [];
    for (const messages of [catalog, ptBr, es, de, ja]) {
      for (const copy of leaves(messages)) {
        expect(copy).not.toMatch(/Show Fable limit|Fable Limit anzeigen|Mostrar límite de Fable|Fable の上限を表示|Mostrar limite do Fable/u);
        expect(copy).not.toMatch(/starts on|after a disclosure|after showing you a disclosure|records its own choice|are asked first/u);
      }
    }
    const llms = readFileSync(resolve(process.cwd(), "public/llms.txt"), "utf8");
    expect(llms).toMatch(/off until you turn it on/u);
    expect(llms).not.toMatch(/starts on|records its own choice|show the disclosure before recording on/u);
  });

  it("resolves every reading key through the exact namespaces AppLayout provides", () => {
    const errors: unknown[] = [];
    mounted = render(createElement(
      NextIntlClientProvider,
      {
        locale: "en",
        messages: appMessages,
        onError: (error) => errors.push(error),
        children: createElement(MessageProbe),
      },
    ));

    expect(errors).toEqual([]);
    expect(mounted.container.textContent).not.toContain("desktopReadings");
    expect(mounted.container.textContent).not.toContain("hub.");
    expect(mounted.container.textContent).toContain("Current session");
    expect(mounted.container.textContent).toContain("Account 1");
  });

  it.each(["/app", "/app/pair"] as const)("resolves the Pro messages for %s", (path) => {
    const errors: unknown[] = [];
    mounted = render(createElement(
      NextIntlClientProvider,
      {
        locale: "en",
        messages: appMessagesFor(catalog, path),
        onError: (error) => errors.push(error),
        children: createElement(ProProbe, { phone: path === "/app/pair" }),
      },
    ));
    expect(errors).toEqual([]);
    expect(mounted.container.textContent).not.toMatch(/proPortal\.|proFeatures\./u);
    expect(mounted.container.textContent).toContain(catalog.proFeatures.ember);
  });
});
