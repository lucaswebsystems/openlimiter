// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import AppPage from "@/app/app/[locale]/page";
import { DEVICE_SESSION_KEY, deviceSessionUsable, storedSessionOf } from "@/lib/device-session";
import { appFiles } from "../scripts/app-assets";

vi.mock("next/font/google", () => ({ Inter: () => ({ variable: "" }) }));
vi.mock("@/app/app/surface", () => ({ AppSurface: () => null }));

const dist = process.env.OL_DIST_DIR ?? ".next";
const manifest = join(dist, "react-loadable-manifest.json");

it.skipIf(!existsSync(manifest) && !process.env.CI)("preloads exactly the scripts of the view React will mount", () => {
  const build = JSON.parse(readFileSync(manifest, "utf8"));
  vi.stubEnv("NODE_ENV", "production");
  try {
    const script = AppPage({ params: Promise.resolve({ locale: "en" }) }).props.children[0].props.dangerouslySetInnerHTML.__html;
    const session = { token: "device", refreshAfter: 1, expiresAt: 2, graceUntil: Date.now() / 1000 + 60 };
    for (const raw of [null, "{}", JSON.stringify(session), JSON.stringify({ ...session, graceUntil: 1 }), "blocked"]) {
      const links: unknown[] = [];
      runInNewContext(script, {
        localStorage: { getItem(key: string) {
          if (raw === "blocked") throw new Error("refused");
          return key === DEVICE_SESSION_KEY ? raw : null;
        } },
        document: { createElement: () => ({}), head: { append: (link: unknown) => links.push(link) } },
      });
      const device = raw && raw !== "blocked" && deviceSessionUsable(storedSessionOf(raw));
      const files = appFiles(build, "surface", device ? "./device-view" : "./dashboard");
      expect(links).toEqual(files.filter(file => file.endsWith(".js")).map(file => ({
        rel: "preload", as: "script", href: "/_next/" + file,
      })));
    }
  } finally { vi.unstubAllEnvs(); }
});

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
      if (url.startsWith("/app/")) return new Response(readFileSync(join(dist, "server/app", url + ".html"), "utf8"));
      if (url.startsWith("/_next/")) expect(existsSync(join(dist, decodeURIComponent(url.slice(7)))), url).toBe(true);
      return new Response("");
    },
  });
  let installed!: Promise<void>;
  install({ waitUntil: work => { installed = work; } });
  await installed;
  for (const view of ["./dashboard", "./device-view", "./connect", "./usage-history", "@/lib/session-runtime", "@/components/theme-choice", "./pro-tab"]) {
    const key = Object.keys(build).find(name => name.endsWith(" -> " + view))!;
    expect(build[key].files.length).toBeGreaterThan(0);
    for (const file of build[key].files) expect(cached.has("/_next/" + file), file).toBe(true);
  }
});
