import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildManifest } from "./build-desktop-manifest.mjs";
import { updaterPlatforms, verifyMacSigning, verifyManifest } from "./verify-desktop-release-config.mjs";

const workflow = readFileSync(new URL("../workflows/desktop-release.yml", import.meta.url), "utf8");
const npmWorkflow = readFileSync(new URL("../workflows/npm-release.yml", import.meta.url), "utf8");

function job(source, name) {
  const body = source.split(`\n  ${name}:\n`)[1]?.split(/\n  [\w-]+:\n/u)[0];
  assert.ok(body, `Missing ${name} job`);
  return body;
}

test("only the signing step receives the updater key", () => {
  assert.doesNotMatch(npmWorkflow, /TAURI_SIGNING_PRIVATE_KEY/u);
  const sections = workflow.split(/\n  (?=[\w-]+:\n)/u);
  for (const section of sections) {
    if (!section.startsWith("sign:\n")) {
      assert.ok(!section.includes("TAURI_SIGNING_PRIVATE_KEY"), "Updater key outside sign");
    }
  }
  const sign = job(workflow, "sign");
  const keyed = sign.split(/^      - /mu).filter(step => step.includes("TAURI_SIGNING_PRIVATE_KEY"));
  assert.equal(keyed.length, 1);
  assert.match(keyed[0], /TAURI_SIGNING_PRIVATE_KEY: \$\{\{ secrets\.TAURI_SIGNING_PRIVATE_KEY \}\}/u);
  assert.match(keyed[0], /TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ""/u, "The CLI prompts without an explicit empty password");
  assert.match(keyed[0], /tauri signer sign "\$file"$/mu);
  assert.doesNotMatch(keyed[0], /--private-key| -k |--password| -p |(?:npm|pnpm) /u);
});

test("the desktop build cannot write or sign", () => {
  assert.doesNotMatch(workflow.split("\njobs:")[0], /write/u, "Workflow grants write by default");
  const build = job(workflow, "build");
  assert.match(build, /permissions:\s+contents: read/u);
  assert.doesNotMatch(build, /write|secrets\.|tauri-action/u);
  assert.match(build, /persist-credentials: false/u);
  const overlay = "tauri.release.conf.json";
  assert.equal(build.split(`--config src-tauri/${overlay}`).length - 1, 2);
  assert.match(build, /--config src-tauri\/tauri\.macos-unsigned\.conf\.json/u);
  const config = JSON.parse(readFileSync(new URL(`../../apps/desktop/src-tauri/${overlay}`, import.meta.url)));
  assert.deepEqual(config.bundle, { createUpdaterArtifacts: false });
  for (const os of ["Linux", "Windows", "macOS"]) {
    assert.ok(build.includes(`steps.hash.outputs.${os}`));
  }
});

test("sign is read only and installs only the locked CLI with scripts disabled before the key", () => {
  const sign = job(workflow, "sign");
  assert.match(sign, /needs: build/u);
  assert.match(sign, /environment: desktop-signing/u);
  assert.match(sign, /permissions:\s+contents: read/u);
  assert.doesNotMatch(sign, /write|pnpm (?:build|test)|npm (?:run|test)|npx |tauri build|tauri-action/u);
  assert.match(sign, /persist-credentials: false/u);
  assert.match(sign, /"@tauri-apps\/cli":"2\.11\.4"/u);
  assert.match(sign, /apps\/desktop\/pnpm-lock\.yaml/u);
  const installs = sign.split("\n").filter(line => /\b(?:npm|pnpm|yarn) (?:install|i|ci|add)\b/u.test(line));
  assert.equal(installs.length, 1);
  assert.match(installs[0], /pnpm install .*--frozen-lockfile\b/u);
  assert.match(installs[0], /--ignore-scripts(?:\s|$)/u);
  assert.doesNotMatch(installs[0], /--ignore-scripts=/u);
  for (const os of ["linux", "windows", "macos"]) {
    assert.ok(sign.includes(`needs.build.outputs.${os}`));
  }
  assert.ok(sign.includes('release-hashes.mjs "$dir" "$LINUX" "$WINDOWS" "$MACOS"'));
  const key = sign.indexOf("secrets.TAURI_SIGNING_PRIVATE_KEY");
  for (const check of [installs[0], "actions/download-artifact@", "release-hashes.mjs", "npm view"]) {
    assert.ok(sign.indexOf(check) >= 0 && sign.indexOf(check) < key, `${check} must precede signing`);
  }
  assert.ok(sign.indexOf("build-desktop-manifest.mjs") > key);
  assert.ok(sign.indexOf("actions/upload-artifact@") > sign.indexOf("build-desktop-manifest.mjs"));
});

test("even a beta needs the four exact npm versions before signing", () => {
  const source = job(workflow, "build").split("run: &verify_source |")[1].split("\n      - ")[0];
  assert.ok(source.includes("apps/desktop/src-tauri/Cargo.toml"), "Missing version used by npx");
  assert.match(source, /if \(cargoVersion !== version\)/u);
  const sign = job(workflow, "sign");
  assert.match(sign, /for name in @openlimiter\/core @openlimiter\/connectors @openlimiter\/adapters openlimiter/u);
  assert.ok(sign.includes('version="${RELEASE_TAG#v}"'));
  assert.ok(sign.includes('npm view "${name}@${version}" version'));
  assert.ok(sign.includes('[ "$actual" != "$version" ]'));
  assert.match(sign, /run the npm release first/iu);
});

test("only attach can write and it can only create or update a draft", () => {
  const attach = job(workflow, "attach");
  assert.match(attach, /needs: sign/u);
  assert.match(attach, /permissions:\s+contents: write/u);
  assert.equal((workflow.match(/contents: write/gu) ?? []).length, 1);
  assert.deepEqual([...attach.matchAll(/uses: (.+?)@/gu)].map(match => match[1]), ["actions/download-artifact"]);
  assert.match(attach, /artifact-ids: \$\{\{ needs\.sign\.outputs\.artifact_id \}\}/u);
  const changes = attach.split("\n").filter(line => line.includes("gh release "));
  assert.equal(changes.filter(line => line.includes("gh release create")).length, 1);
  assert.ok(changes.every(line => /gh release (?:view|upload)\b|gh release create .*--draft(?: |$)/u.test(line)));
  assert.doesNotMatch(attach, /--draft=|--latest|--publish|gh release edit|gh api .*?(?:PATCH|POST|DELETE)|tauri-action|actions\/checkout/iu);
  const guard = attach.indexOf('[ "$(gh release view "$TAG" --json isDraft --jq .isDraft)" = true ]');
  assert.ok(guard >= 0 && guard < attach.indexOf("gh release upload"));
  assert.match(job(workflow, "verify_updater_manifest"), /needs\.attach\.result == 'success' \|\| inputs\.verify_existing/u);
});

test("all six site downloads and the manual macOS app are among the 19 draft assets", () => {
  const attach = job(workflow, "attach");
  const downloads = readFileSync(new URL("../../apps/web/lib/downloads.ts", import.meta.url), "utf8");
  const aliases = [...downloads.matchAll(/"(OpenLimiter-[\w.-]+)"/gu)].map(match => match[1]);
  assert.equal(aliases.length, 6);
  for (const name of aliases) assert.ok(attach.includes(` ${name}\n`), name);
  assert.match(job(workflow, "build"), /tar -czf "installers\/OpenLimiter_\$\{version\}_universal\.app\.tar\.gz"/u);
  assert.match(attach, /-eq 19/u);
  assert.match(attach, /gh release view .*--json assets/u);
});

test("npm preparation has no publishing authority", () => {
  assert.doesNotMatch(npmWorkflow.split("\njobs:")[0], /id-token|: write/u, "npm grants write by default");
  const prepare = job(npmWorkflow, "prepare");
  assert.doesNotMatch(prepare, /id-token|secrets\.|npm publish\b|contents: write/u);
  assert.match(prepare, /persist-credentials: false/u);
  for (const command of ["PUBLISH", "pnpm install --frozen-lockfile", "pnpm test", "pnpm build", "pnpm typecheck", "release:inspect", "pack --pack-destination", "release-hashes.mjs", "actions/upload-artifact@"]) {
    assert.ok(prepare.includes(command), `Missing ${command} in prepare`);
  }
});

test("npm publish uses trusted publishing with verified archives and no install or repo scripts", () => {
  const publish = job(npmWorkflow, "publish");
  assert.doesNotMatch(npmWorkflow, /NODE_AUTH_TOKEN|NPM_TOKEN|registry-url|_authToken|secrets\./iu, "npm uses token authentication");
  assert.match(publish, /needs: prepare/u);
  assert.match(publish, /environment: npm/u);
  assert.match(publish, /id-token: write/u);
  assert.match(publish, /contents: read/u);
  assert.doesNotMatch(publish.replace("id-token: write", ""), /token/iu);
  assert.doesNotMatch(publish, /checkout@|pnpm|npx |npm (?:install|i|ci|run|test)\b|\.npmrc|\.m?js\b|--provenance/u);
  const commands = publish.split("\n").filter(line => line.includes("npm publish "));
  assert.equal(commands.length, 4);
  assert.ok(commands.every(line => line.includes('.tgz"') && line.includes("--ignore-scripts")));
  for (const check of ["actions/download-artifact@", "needs.prepare.outputs.hashes", "sha256sum", "semver.gt(", "versions.includes(version)", "11.5.1", "22.14.0"]) {
    assert.ok(publish.indexOf(check) >= 0 && publish.indexOf(check) < publish.indexOf("npm publish "), `Missing ${check} before publication`);
  }
  assert.match(publish, /SECONDS \+ 600/u);
  assert.match(publish, /sleep 15/u);
  assert.match(publish, /sha256sum --check --strict/u);
});

test("release actions use commit pins", () => {
  for (const [, action, ref] of (workflow + npmWorkflow).matchAll(/uses: ([\w/-]+)@(\S+)/gu)) {
    assert.match(ref, /^[a-f0-9]{40}$/u, action);
  }
});

test("every job that runs repo code checks out and verifies the selected tag", () => {
  const checkouts = workflow.match(/uses: actions\/checkout@/gu) ?? [];
  const selectedRefs = workflow.match(/ref: \$\{\{ inputs\.tag \|\| github\.ref \}\}/gu) ?? [];
  const sourceChecks = workflow.match(/name: Verify checked out release source/gu) ?? [];
  const sharedCheck = workflow.match(/run: &verify_source \|\n((?:          .*\n)+)/u)?.[1];
  assert.ok(sharedCheck);
  const expanded = workflow.replaceAll("run: *verify_source", () => sharedCheck);
  const commitChecks = expanded.match(/git rev-parse "\$RELEASE_TAG\^\{commit\}"/gu) ?? [];
  const versionChecks = expanded.match(/version !== tag\.replace\(\/\^v\/u, ""\)/gu) ?? [];
  assert.equal(checkouts.length, 4);
  assert.equal(selectedRefs.length, checkouts.length);
  assert.equal(sourceChecks.length, checkouts.length);
  assert.equal(commitChecks.length, checkouts.length);
  assert.equal(versionChecks.length, checkouts.length);
  for (const name of ["build", "sign", "verify_existing", "verify_updater_manifest"]) {
    const source = job(workflow, name);
    assert.match(source, /ref: \$\{\{ inputs\.tag \|\| github\.ref \}\}/u);
    assert.match(source, /persist-credentials: false/u);
    assert.match(source, /RELEASE_TAG: \$\{\{ inputs\.tag \|\| github\.ref_name \}\}\s+run: (?:&verify_source \||\*verify_source)/u);
  }
});

test("the build verifies its source and installers before artifact upload", () => {
  const build = job(workflow, "build");
  const sourceCheck = build.indexOf("name: Verify checked out release source");
  assert.ok(sourceCheck >= 0);
  const upload = build.indexOf("uses: actions/upload-artifact@");
  for (const step of ["tauri build", "verify-windows-installer.ps1", "verify-linux-package.sh", "codesign --verify", "release-hashes.mjs"]) {
    assert.ok(sourceCheck < build.indexOf(step) && build.indexOf(step) < upload, `Missing ${step} before upload`);
  }
});

test("the macOS app is signed ad hoc, never unsigned and never with a real identity", () => {
  const signed = (identity) => ({ bundle: { macOS: { signingIdentity: identity } } });
  assert.doesNotThrow(() => verifyMacSigning(signed("-"), signed("-")));
  for (const identity of [null, undefined, "", "Developer ID Application: Example (ABCDE12345)", "Apple Development"]) {
    assert.throws(() => verifyMacSigning(signed("-"), signed(identity)), /ad hoc/u);
    assert.throws(() => verifyMacSigning(signed(identity), signed("-")), /ad hoc/u);
  }
});

function fixture(t, algorithm = "ED") {
  const assetsDir = mkdtempSync(join(tmpdir(), "updater-gate-"));
  t.after(() => rmSync(assetsDir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const id = randomBytes(8);
  const keyPacket = Buffer.concat([
    Buffer.from("Ed"), id, publicKey.export({ format: "der", type: "spki" }).subarray(-32),
  ]);
  const pubkey = Buffer.from(`untrusted comment: synthetic test key\n${keyPacket.toString("base64")}\n`).toString("base64");
  const config = { version: "2.0.0", plugins: { updater: { pubkey } } };
  function signFile(filename, signedName = filename) {
    const bytes = Buffer.from(`synthetic installer for ${filename}`);
    writeFileSync(join(assetsDir, filename), bytes);
    const data = algorithm === "ED" ? createHash("blake2b512").update(bytes).digest() : bytes;
    const detached = sign(null, data, privateKey);
    const comment = `timestamp:1\tfile:${signedName}`;
    const packet = Buffer.concat([Buffer.from(algorithm), id, detached]);
    const globalSignature = sign(null, Buffer.concat([detached, Buffer.from(comment)]), privateKey);
    const signature = Buffer.from([
      "untrusted comment: synthetic signature",
      packet.toString("base64"),
      `trusted comment: ${comment}`,
      globalSignature.toString("base64"), "",
    ].join("\n")).toString("base64");
    writeFileSync(join(assetsDir, `${filename}.sig`), signature + "\n");
    return signature;
  }
  const platforms = {};
  for (const name of updaterPlatforms(workflow)) {
    const filename = `OpenLimiter_2.0.0_${name}.bin`;
    platforms[name] = {
      url: `https://github.com/lucaswebsystems/openlimiter/releases/download/v2.0.0/${filename}`,
      signature: signFile(filename),
    };
  }
  return {
    signFile,
    manifest: { version: "2.0.0", platforms },
    options: { config, workflow, assetsDir, tag: "v2.0.0" },
  };
}

const installers = {
  "linux-x86_64": "OpenLimiter_2.0.0_amd64.AppImage",
  "linux-x86_64-appimage": "OpenLimiter_2.0.0_amd64.AppImage",
  "linux-x86_64-deb": "OpenLimiter_2.0.0_amd64.deb",
  "linux-x86_64-rpm": "OpenLimiter-2.0.0-1.x86_64.rpm",
  "windows-x86_64": "OpenLimiter_2.0.0_x64_en-US.msi",
  "windows-x86_64-nsis": "OpenLimiter_2.0.0_x64-setup.exe",
  "windows-x86_64-msi": "OpenLimiter_2.0.0_x64_en-US.msi",
};

test("the manifest builder emits exactly the seven updater targets with detached signatures", (t) => {
  const { options, signFile } = fixture(t);
  const signatures = new Map([...new Set(Object.values(installers))].map(file => [file, signFile(file)]));
  writeFileSync(join(options.assetsDir, "OpenLimiter_2.0.0_universal.dmg"), "manual only");
  const manifest = buildManifest(options);
  assert.throws(() => buildManifest({ ...options, tag: undefined }), /release tag/u);
  assert.deepEqual(Object.keys(manifest).sort(), ["notes", "platforms", "pub_date", "version"]);
  assert.equal(manifest.version, "2.0.0");
  assert.equal(typeof manifest.notes, "string");
  assert.equal(new Date(manifest.pub_date).toISOString(), manifest.pub_date);
  assert.deepEqual(Object.keys(manifest.platforms).sort(), Object.keys(installers).sort());
  for (const [target, file] of Object.entries(installers)) {
    assert.deepEqual(manifest.platforms[target], {
      url: `https://github.com/lucaswebsystems/openlimiter/releases/download/v2.0.0/${file}`,
      signature: signatures.get(file),
    });
  }
  verifyManifest(manifest, options);
});

test("the builder refuses missing, ambiguous and incorrectly signed installers", (t) => {
  const { options, signFile } = fixture(t);
  for (const file of new Set(Object.values(installers))) signFile(file);
  const installer = join(options.assetsDir, installers["windows-x86_64-nsis"]);
  signFile("extra.exe");
  assert.throws(() => buildManifest(options), /exactly one .*exe/u);
  rmSync(join(options.assetsDir, "extra.exe"));
  writeFileSync(installer, "different bytes");
  assert.throws(() => buildManifest(options), /Invalid asset signature/u);
  rmSync(installer);
  assert.throws(() => buildManifest(options), /exactly one .*exe/u);
});

function changeSignature(entry, mutate) {
  const lines = Buffer.from(entry.signature, "base64").toString().trimEnd().split("\n");
  mutate(lines);
  entry.signature = Buffer.from(`${lines.join("\n")}\n`).toString("base64");
}

test("valid manifest verifies generated ED signatures over every asset", (t) => {
  const { manifest, options } = fixture(t);
  assert.deepEqual(updaterPlatforms(workflow), ["linux-x86_64", "windows-x86_64"]);
  assert.doesNotThrow(() => verifyManifest(manifest, options));
});

test("legacy Ed signatures verify without prehashing", (t) => {
  const { manifest, options } = fixture(t, "Ed");
  assert.doesNotThrow(() => verifyManifest(manifest, options));
});

test("rejects a manifest version different from the desktop configuration", (t) => {
  const { manifest, options } = fixture(t);
  manifest.version = "1.9.0";
  assert.throws(() => verifyManifest(manifest, options), /differs from the desktop version/u);
});

test("rejects a manifest version different from the release tag", (t) => {
  const { manifest, options } = fixture(t);
  options.tag = "v2.0.1";
  assert.throws(() => verifyManifest(manifest, options), /differs from the release tag/u);
});

for (const platform of ["linux-x86_64", "windows-x86_64"]) {
  test(`rejects a missing ${platform} platform`, (t) => {
    const { manifest, options } = fixture(t);
    delete manifest.platforms[platform];
    assert.throws(() => verifyManifest(manifest, options), /missing platform/u);
  });
}

test("rejects an unsigned macOS platform", (t) => {
  const { manifest, options } = fixture(t);
  manifest.platforms["darwin-aarch64"] = manifest.platforms["linux-x86_64"];
  assert.throws(() => verifyManifest(manifest, options), /Unsigned macOS/u);
});

test("requires an assets directory", (t) => {
  const { manifest, options } = fixture(t);
  delete options.assetsDir;
  assert.throws(() => verifyManifest(manifest, options), /--assets needs a directory/u);
});

test("rejects an asset filename that is not present", (t) => {
  const { manifest, options } = fixture(t);
  manifest.platforms["linux-x86_64"].url += ".missing";
  assert.throws(() => verifyManifest(manifest, options), /asset does not exist/u);
});

test("rejects a tampered asset", (t) => {
  const { manifest, options } = fixture(t);
  writeFileSync(join(options.assetsDir, "OpenLimiter_2.0.0_linux-x86_64.bin"), "changed installer bytes");
  assert.throws(() => verifyManifest(manifest, options), /Invalid asset signature/u);
});

test("rejects an invalid signature over unchanged bytes", (t) => {
  const { manifest, options } = fixture(t);
  changeSignature(manifest.platforms["linux-x86_64"], (lines) => {
    const packet = Buffer.from(lines[1], "base64");
    packet[10] ^= 1;
    lines[1] = packet.toString("base64");
  });
  assert.throws(() => verifyManifest(manifest, options), /Invalid asset signature/u);
});

test("rejects a mismatched key id even when the signature bytes are valid", (t) => {
  const { manifest, options } = fixture(t);
  changeSignature(manifest.platforms["linux-x86_64"], (lines) => {
    const packet = Buffer.from(lines[1], "base64");
    packet[2] ^= 1;
    lines[1] = packet.toString("base64");
  });
  assert.throws(() => verifyManifest(manifest, options), /key id mismatch/u);
});

test("rejects a tampered trusted comment", (t) => {
  const { manifest, options } = fixture(t);
  changeSignature(manifest.platforms["linux-x86_64"], (lines) => { lines[2] += " changed"; });
  assert.throws(() => verifyManifest(manifest, options), /Invalid trusted comment signature/u);
});

test("rejects a signature made for another file, and a file without the version in its name", (t) => {
  const { manifest, options, signFile } = fixture(t);
  const entry = manifest.platforms["linux-x86_64"];
  entry.signature = signFile("OpenLimiter_2.0.0_linux-x86_64.bin", "OpenLimiter_1.9.0_linux-x86_64.bin");
  assert.throws(() => verifyManifest(manifest, options), /made for another file/u);
  entry.signature = signFile("OpenLimiter.AppImage");
  entry.url = entry.url.replace(/[^/]+$/u, "OpenLimiter.AppImage");
  assert.throws(() => verifyManifest(manifest, options), /does not carry version 2\.0\.0/u);
});

test("derives additional updater targets from the build matrix", (t) => {
  const { manifest, options } = fixture(t);
  options.workflow = workflow.replace("rust_targets: x86_64-unknown-linux-gnu", "rust_targets: x86_64-unknown-linux-gnu,aarch64-unknown-linux-gnu");
  assert.throws(() => verifyManifest(manifest, options), /missing platform linux-aarch64/u);
});
