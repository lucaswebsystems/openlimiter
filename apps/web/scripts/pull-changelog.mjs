import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "next/dist/compiled/semver/index.js";

/**
 * The changelog page renders the repository root CHANGELOG.md, but the deploy
 * uploads only this directory, so the root file never reaches production and
 * the page rendered empty there since launch. This runs before every build and
 * pulls the file in; lib/changelog.ts prefers the root original when it exists
 * and falls back to this copy. The copy is gitignored: the root file stays the
 * single authored source.
 */
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..", "CHANGELOG.md");
const local = join(here, "..", "CHANGELOG.md");

/* The upload has no desktop app beside it, so the release number comes from the
   site's own CURRENT_VERSION, which is what the download buttons offer. */
const site = readFileSync(join(here, "..", "lib", "site.ts"), "utf8");
const version = /CURRENT_VERSION = "([^"]+)"/u.exec(site)?.[1];
const source = readFileSync(existsSync(root) ? root : local, "utf8");
const newest = source.split(/\r?\n/u)
  .map((line) => /^## +\[?([^\]\s]+)\]?/u.exec(line.trim())?.[1])
  .find((entry) => semver.valid(entry));
if (!semver.valid(version) || !newest || semver.lt(newest, version)) {
  throw new Error(`CHANGELOG.md has ${newest ?? "no release"}, expected ${version} or newer`);
}

if (existsSync(root)) {
  copyFileSync(root, local);
  console.log("pull-changelog: copied the root CHANGELOG.md in");
} else {
  console.log("pull-changelog: verified the local copy");
}
