// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const dist = process.env.OL_DIST_DIR ?? ".next";
const manifest = join(dist, "react-loadable-manifest.json");

it.skipIf(!existsSync(manifest) && !process.env.CI)("installs both real app views without a visit to the dashboard", async () => {
  const build = JSON.parse(readFileSync(manifest, "utf8"));
  const cached = new Set<string>();
  let install!: (event: { waitUntil: (work: Promise<void>) => void }) => void;
  runInNewContext(readFileSync("public/sw.js", "utf8"), {
    self: {
      location: new URL("https://app.test/sw.js?build=current"),
      addEventListener: (name: string, handler: typeof install) => { if (name === "install") install = handler; },
      skipWaiting: () => {},
    },
    caches: { open: async () => ({ put: (url: string) => cached.add(url) }) },
    URL,
    fetch: async (url: string) => {
      if (url === "/app-assets.json") return new Response(readFileSync("public/app-assets.json", "utf8"));
      if (url.startsWith("/_next/")) expect(existsSync(join(dist, url.slice(7)))).toBe(true);
      return new Response("");
    },
  });
  let installed!: Promise<void>;
  install({ waitUntil: work => { installed = work; } });
  await installed;
  for (const view of ["dashboard", "device-view"]) {
    const key = Object.keys(build).find(name => name.endsWith(" -> ./" + view))!;
    expect(build[key].files.length).toBeGreaterThan(0);
    for (const file of build[key].files) expect(cached.has("/_next/" + file), file).toBe(true);
  }
});
