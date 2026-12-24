import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { config, verifyManifest } from "./verify-desktop-release-config.mjs";

export function buildManifest(options) {
  const { assetsDir, tag } = options;
  if (tag !== `v${options.config.version}`) throw new Error("Missing or incorrect release tag");
  const files = readdirSync(assetsDir);
  function entry(extension) {
    const matches = files.filter(name => name.endsWith(extension));
    if (matches.length !== 1) throw new Error(`Expected exactly one ${extension} installer`);
    const [name] = matches;
    return {
      url: `https://github.com/lucaswebsystems/openlimiter/releases/download/${tag}/${encodeURIComponent(name)}`,
      signature: readFileSync(join(assetsDir, `${name}.sig`), "utf8").trim(),
    };
  }

  // Older clients use the generic entries. Keep the tauri-action defaults.
  const appimage = entry(".AppImage");
  const msi = entry(".msi");
  const manifest = {
    version: options.config.version,
    notes: "",
    pub_date: new Date().toISOString(),
    platforms: {
      "linux-x86_64": appimage,
      "linux-x86_64-appimage": appimage,
      "linux-x86_64-deb": entry(".deb"),
      "linux-x86_64-rpm": entry(".rpm"),
      "windows-x86_64": msi,
      "windows-x86_64-nsis": entry(".exe"),
      "windows-x86_64-msi": msi,
    },
  };
  verifyManifest(manifest, options);
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const assetsDir = process.argv[2];
  const manifest = buildManifest({
    assetsDir, config, tag: process.env.RELEASE_TAG,
    workflow: readFileSync(new URL("../workflows/desktop-release.yml", import.meta.url), "utf8"),
  });
  writeFileSync(join(assetsDir, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
}
