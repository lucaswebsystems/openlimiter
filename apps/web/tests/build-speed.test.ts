// @vitest-environment node
import { copyFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { expect, it, vi } from "vitest";
import { config } from "../middleware";

vi.mock("next-intl/middleware", () => ({ default: () => vi.fn() }));

it("bypasses locale middleware for the entire app and blog only at segment boundaries", () => {
  const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url });
  expect(["/app", "/app/pair/api/read", "/blog", "/blog/post", "/brand/logo.svg", "/api/stars"].filter(matches)).toEqual([]);
  expect(["/", "/apple", "/blogger", "/en/docs", "/pt-br/docs", "/ja"].every(matches)).toBe(true);
});

it("requests a preload only for Latin Inter and swaps other ranges", () => {
  const source = readFileSync("components/site-document.tsx", "utf8");
  expect(source.match(/subsets: (\[[^\]]+\])/u)?.[1]).toBe('["latin"]');
  expect(source).toContain('display: "swap"');
});

it("leaves the account and device views out of the initial surface", () => {
  const source = readFileSync("app/app/surface.tsx", "utf8");
  for (const view of ["dashboard", "device-view"]) {
    expect(source.includes('import("./' + view + '")'), view).toBe(true);
  }
  expect(source).not.toMatch(/from "(?:\.\/pieces|@\/lib\/account-client)"/u);
});

it("renders device readings without the pasted document parsers", () => {
  for (const file of ["device-view.tsx", "live-usage.ts", "pieces.tsx", "language.ts"]) {
    const source = readFileSync("app/app/" + file, "utf8");
    expect(source.replace(/^import type .*$/gmu, "").includes('} from "./engine";'), file).toBe(false);
  }
});

it("keeps the full engine and account SDK off the first bar path", () => {
  const dashboard = readFileSync("app/app/dashboard.tsx", "utf8");
  expect(dashboard.replace(/^import type .*$/gmu, "")).not.toMatch(/from "(?:\.\/engine|@\/lib\/session-runtime)"/u);
  const cli = readFileSync("app/app/cli/cli-page-view.tsx", "utf8");
  expect(cli.replace(/^import type .*$/gmu, "")).not.toContain('from "@/lib/account-client"');
});

it("preloads a chosen view from HTML and budgets each view in addition to the shell", () => {
  expect(readFileSync("app/app/[locale]/page.tsx", "utf8")).toContain("preload");
  const sizes = readFileSync("scripts/check-page-sizes.mjs", "utf8");
  expect(sizes).toContain("react-loadable-manifest");
  for (const view of ["dashboard", "device-view"]) expect(sizes).toContain(view);
});

it("uses one copy of the engine registry for the app and phone", () => {
  for (const file of ["pieces.tsx", "connect.tsx"]) {
    const source = readFileSync("app/app/" + file, "utf8");
    expect(source.includes('from "./engine/generated/provider-specs.json"')).toBe(file === "connect.tsx");
    expect(source).not.toContain("provider-specs.generated.json");
  }
  expect(readFileSync("app/app/dashboard.tsx", "utf8")).toMatch(/lazy\(.*import\("\.\/connect"\).*ProviderDirectory/u);
  // The copy the browser downloads has every tool, and only the fields the pages read.
  const providers = (file: string) => JSON.parse(readFileSync(file, "utf8")).providers as Record<string, unknown>[];
  const sent = providers("app/app/engine/generated/provider-specs.json");
  const full = providers("lib/provider-specs.generated.json");
  expect(sent.map(({ id, displayName, directory }) => [id, displayName, directory]))
    .toEqual(full.map(({ id, displayName, directory }) => [id, displayName, directory]));
  expect(JSON.stringify(sent).length).toBeLessThan(JSON.stringify(full).length / 4);
});

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    existsSync: (path: string) => files.has(path),
    readFileSync: (path: string) => files.get(path) ?? fs.readFileSync(path, "utf8"),
    copyFileSync: vi.fn(),
  };
});

async function pull(entry: string, path = resolve("../../CHANGELOG.md")) {
  vi.resetModules();
  files.set(resolve("lib/site.ts"), 'export const CURRENT_VERSION = "2.1.14";');
  files.set(path, entry);
  const script = "../scripts/pull-changelog.mjs";
  await import(script);
}

it("fails the build for an older or missing release and compares versions numerically", async () => {
  await expect(pull("## [2.1.9] (2026-10-09)")).rejects.toThrow(/2\.1\.14/u);
  await expect(pull("## [Unreleased]")).rejects.toThrow();
  await expect(pull("## [2.1.14-rc.1]")).rejects.toThrow(/2\.1\.14/u);
  await expect(pull("## [2.1.14] (2026-10-20)")).resolves.toBeUndefined();
  await expect(pull("## [Unreleased]\n## [2.1.14]")).resolves.toBeUndefined();
  await expect(pull("## [2.1.15]")).resolves.toBeUndefined();
  expect(copyFileSync).toHaveBeenCalledWith(resolve("../../CHANGELOG.md"), resolve("CHANGELOG.md"));
});

it("validates the local changelog without copying when only apps/web is present", async () => {
  files.delete(resolve("../../CHANGELOG.md"));
  vi.mocked(copyFileSync).mockClear();
  const local = resolve("CHANGELOG.md");
  await expect(pull("## [2.1.9]", local)).rejects.toThrow(/2\.1\.9.*2\.1\.14/u);
  await expect(pull("## [2.1.14]", local)).resolves.toBeUndefined();
  expect(copyFileSync).not.toHaveBeenCalled();
});

it("checks release notes before Next can build even when invoked directly", () => {
  const script = readFileSync("scripts/next.mjs", "utf8");
  expect(script).toMatch(/"build"[\s\S]*import\("\.\/pull-changelog\.mjs"\)[\s\S]*import\("next\/dist\/bin\/next"\)/u);
});
