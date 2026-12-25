import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProviderMark } from "../app/app/marks";
import { providerMarkMarkup } from "../app/app/engine/generated/ui/provider-row";
import { LOGIN_TOOL_NAMES } from "../app/app/engine/generated/core";
import { meterName, providerMeterOverride, providerName } from "../app/app/language";
import { buildProviderAccountRows, type Snapshot } from "../app/app/engine";

it("draws the shared official mark for every saved tool login", () => {
  for (const [code, name] of Object.entries(LOGIN_TOOL_NAMES)) {
    expect(providerName(code)).toBe(name);
    const drawn = renderToStaticMarkup(createElement(ProviderMark, { provider: code, label: name }));
    expect(drawn, code).toContain(providerMarkMarkup(code as keyof typeof LOGIN_TOOL_NAMES).slice(-80));
  }
  expect(renderToStaticMarkup(createElement(ProviderMark, { provider: "NEW_TOOL", label: "New Tool" }))).toContain(">NT<");
});

it("gives each copy of a mark its own gradient", () => {
  for (const code of ["AMP", "ANTIGRAVITY", "GEMINI_CLI"] as const) {
    expect(providerMarkMarkup(code, "-7")).toMatch(/id="ol-[a-z]+-gradient-7"[^]*url\(#ol-[a-z]+-gradient-7\)/u);
  }
});

describe("provider labels", () => {
  it("describes Grok's shared weekly pool", () => {
    expect(providerName("GROK")).toBe("Grok weekly usage across Grok products");
  });

  it("uses the shared Claude labels for both Fable versions", () => {
    expect(meterName("FIVE_HOUR", "CLAUDE")).toBe("Current session");
    expect(meterName("SEVEN_DAY", "CLAUDE")).toBe("Weekly, all models");
    expect(meterName("SEVEN_DAY_FABLE_5", "CLAUDE")).toBe("Weekly, Fable");
    expect(meterName("SEVEN_DAY_FABLE_5_1", "CLAUDE")).toBe("Weekly, Fable");
    expect(meterName("SEVEN_DAY_OPUS", "CLAUDE")).toBe("Weekly, Opus");
    expect(meterName("EXTRA_USAGE", "CLAUDE")).toBe("Extra usage");
  });

  it("overrides only Claude and leaves every other provider on shared labels", () => {
    const base: Snapshot = {
      provider: "CODEX",
      meter: "FIVE_HOUR",
      value: 42,
      unit: "PERCENT",
      window: { kind: "rolling", durationSeconds: 18_000 },
      resetAt: null,
      source: "internal_payload",
      precision: "exact",
      observedAt: "2026-10-02T12:00:00.000Z",
      expiresAt: "2026-10-02T12:20:00.000Z",
      labels: {
        credentialOrigin: "official-local-tool",
        dataInterfaceStatus: "internal-endpoint",
        automationRisk: "high",
        verification: "UNVERIFIED",
      },
    };
    const snapshots: Snapshot[] = [
      base,
      { ...base, provider: "OPENROUTER", meter: "ACCOUNT_BALANCE", window: { kind: "lifetime" } },
      { ...base, provider: "GEMINI_CLI", meter: "GEMINI_3_1_PRO_PREVIEW" },
      { ...base, provider: "CLAUDE" },
    ];
    const rows = buildProviderAccountRows(snapshots, "2026-10-02T12:01:00.000Z", [], {
      meterLabel: providerMeterOverride,
    });
    const labels = Object.fromEntries(rows.map((row) => [row.provider, row.windows[0]?.label]));

    expect(labels).toEqual({
      CLAUDE: "Current session",
      OPENROUTER: "Account balance",
      CODEX: "5 hour session",
      GEMINI_CLI: "Gemini 3.1 Pro Preview",
    });
  });

  /* 2.1.7, plan item 7: the direct Claude request is opt in, and nothing on
     the hub or the phone pushes toward it, in any locale. */
  it("offers no Claude enablement hint on the hub or the phone", () => {
    const read = (file: string) => readFileSync(resolve(process.cwd(), file), "utf8");
    for (const file of ["app/app/pieces.tsx", "app/app/dashboard.tsx", "app/app/device-view.tsx", "app/app/pair/pair-flow.tsx"]) {
      expect(read(file), file).not.toMatch(/claudeFableHint|claudeFableDesktopHint|claudeWeeklyPollHint/u);
    }
    for (const locale of ["en", "de", "es", "ja", "pt-BR"]) {
      expect(read("messages/" + locale + ".json"), locale).not.toMatch(/"claudeFableDesktopHint"|"claudeWeeklyPollHint"/u);
    }
  });
});
