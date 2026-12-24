import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/* Raw HTML and first load JS bytes. Each locale and slug must fit separately. */
const budgets = {
  "/_not-found": [72000, 450000],
  "/[locale]": [350000, 460000],
  "/[locale]/pricing": [115000, 455000],
  "/[locale]/download": [130000, 460000],
  "/[locale]/download/started/[platform]": [96000, 455000],
  "/[locale]/changelog": [320000, 455000],
  "/[locale]/privacy": [180000, 455000],
  "/[locale]/terms": [112000, 455000],
  "/[locale]/pro": [93000, 750000],
  "/[locale]/docs": [190000, 465000],
  "/blog": [78000, 455000],
  "/blog/[slug]": [100000, 455000],
  "/app": [50000, 445000],
  "/app/pair": [45500, 595000],
  "/app/desktop": [48000, 415000],
  "/app/cli": [48000, 720000],
  "/app/openrouter/callback": [48000, 710000],
};

const dist = process.env.OL_DIST_DIR ?? ".next";
const manifest = (name) => JSON.parse(readFileSync(join(dist, name + ".json"), "utf8"));
const { routes } = manifest("prerender-manifest");
const pages = Object.entries(manifest("app-path-routes-manifest"))
  .filter(([entry]) => entry.endsWith("/page")).map(([, route]) => route);

for (const page of pages.sort()) {
  const budget = budgets[page] ?? (page.startsWith("/[locale]/docs/") && budgets["/[locale]/docs"]);
  if (!budget) throw new Error("Missing page budget for " + page);
  const built = Object.keys(routes).filter((path) => routes[path].srcRoute === page);
  if (!built.length) throw new Error("No static HTML for " + page);
  for (const path of built.sort()) {
    const html = readFileSync(join(dist, "server/app", path + ".html"), "utf8");
    const fonts = html.match(/<link\b(?=[^>]*rel="preload")(?=[^>]*as="font")[^>]*>/giu) ?? [];
    /* Next 15 leaves the preload out of builds made on Windows. The site is built on Linux. */
    if (process.platform !== "win32" && fonts.length !== 1) throw new Error(path + " has " + fonts.length + " font preloads, expected one");
    if (page.startsWith("/app") && /site-header|announce-bar|site-footer/u.test(html)) {
      throw new Error("Marketing chrome in product payload for " + path);
    }
    /* Count the actual modern script tags, including shared layout chunks, once. */
    const scripts = new Set();
    for (const [tag] of html.matchAll(/<script\b[^>]*>/giu)) {
      if (/\bnomodule\b/iu.test(tag)) continue;
      const src = /\bsrc="\/_next\/(static\/[^"?]+\.js)(?:\?[^"]*)?"/u.exec(tag)?.[1];
      if (src) scripts.add(decodeURIComponent(src));
    }
    if (!scripts.size) throw new Error("No initial scripts found for " + path);
    const bytes = Buffer.byteLength(html);
    const js = [...scripts].reduce((total, file) => total + statSync(join(dist, file)).size, 0);
    console.log(path, bytes, "HTML", js, "JS");
    if (bytes > budget[0] || js > budget[1] || routes[path].initialRevalidateSeconds !== false) {
      console.error(path, "must be static and fit", budget[0], "HTML and", budget[1], "JS bytes");
      process.exitCode = 1;
    }
  }
}
