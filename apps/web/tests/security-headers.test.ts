import { readFileSync } from "node:fs";
import path from "node:path";
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { describe, expect, it, vi } from "vitest";
import nextConfig from "../next.config";

vi.mock("next-intl/plugin", () => ({ default: () => (config: unknown) => config }));

/* Vitest runs this suite from the app root, so the file sits one join away:
   no URL parsing, and nothing jsdom's own URL class could disagree with node
   about. */
function configSource(): string {
  return readFileSync(path.join(process.cwd(), "next.config.ts"), "utf8");
}

/** The `source` string of the header rule block that follows this route. */
function headerRuleFor(route: string): string | null {
  const escaped = route.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(
    `source:\\s*"${escaped}"[\\s\\S]{0,200}?headers:\\s*\\[([\\s\\S]{0,200}?)\\]`,
    "u",
  ).exec(configSource());
  return match?.[1] ?? null;
}

describe("terminal verification redirects", () => {
  it.each(["", "/en", "/pt-BR", "/es", "/de", "/ja"])("temporarily redirects %s/device to the protected page", async (locale) => {
    const response = await unstable_getResponseFromNextConfig({
      url: `https://openlimiter.com${locale}/device`, nextConfig,
    });
    expect(response.status).toBe(307);
    const url = response.headers.get("location");
    expect(url).toBe("https://openlimiter.com/app/cli");
    const page = await unstable_getResponseFromNextConfig({ url: url!, nextConfig });
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  });
});

describe("no-referrer on every route that carries a one time code", () => {
  it.each([
    "/app/pair",
    "/app/pair/api/:path*",
    "/app/cli",
    "/app/openrouter/callback",
  ])("says no-referrer for %s", (route) => {
    const rule = headerRuleFor(route);
    expect(rule, `no header rule found for ${route}`).not.toBeNull();
    expect(rule).toContain("Referrer-Policy");
    expect(rule).toContain("no-referrer");
  });
});
