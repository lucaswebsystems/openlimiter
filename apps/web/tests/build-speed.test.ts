// @vitest-environment node
import { readFileSync } from "node:fs";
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

it("uses one copy of the engine registry for the app and phone", () => {
  for (const file of ["pieces.tsx", "connect.tsx"]) {
    const source = readFileSync("app/app/" + file, "utf8");
    expect(source).toContain('from "./engine/generated/provider-specs.json"');
    expect(source).not.toContain("provider-specs.generated.json");
  }
  expect(JSON.parse(readFileSync("app/app/engine/generated/provider-specs.json", "utf8")))
    .toEqual(JSON.parse(readFileSync("lib/provider-specs.generated.json", "utf8")));
});

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const name = (path: string) => path.split(/[\\/]/u).pop()!;
  return {
    ...fs,
    existsSync: (path: string) => files.has(name(path)),
    readFileSync: (path: string) => files.get(name(path)) ?? fs.readFileSync(path, "utf8"),
    copyFileSync: vi.fn(),
  };
});

it("fails the build for an older or missing release and compares versions numerically", async () => {
  const pull = async (entry: string) => {
    vi.resetModules();
    files.set("site.ts", 'export const CURRENT_VERSION = "2.1.14";');
    files.set("CHANGELOG.md", entry);
    const script = "../scripts/pull-changelog.mjs";
    await import(script);
  };
  await expect(pull("## [2.1.9] (2026-10-09)")).rejects.toThrow(/2\.1\.14/u);
  await expect(pull("## [Unreleased]")).rejects.toThrow();
  await expect(pull("## [2.1.14-rc.1]")).rejects.toThrow(/2\.1\.14/u);
  await expect(pull("## [2.1.14] (2026-10-20)")).resolves.toBeUndefined();
  await expect(pull("## [Unreleased]\n## [2.1.14]")).resolves.toBeUndefined();
  await expect(pull("## [2.1.15]")).resolves.toBeUndefined();
});

it("checks release notes before Next can build even when invoked directly", () => {
  const script = readFileSync("scripts/next.mjs", "utf8");
  expect(script).toMatch(/"build"[\s\S]*import\("\.\/pull-changelog\.mjs"\)[\s\S]*import\("next\/dist\/bin\/next"\)/u);
});
