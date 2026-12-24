import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hashes, verifyHashes } from "./release-hashes.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "release-hashes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "installer.exe"), "abc");
  return dir;
}

test("SHA256 job outputs bind each matrix filename to the downloaded bytes", t => {
  const dir = fixture(t);
  const windows = hashes(dir);
  assert.deepEqual(windows, { "installer.exe": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" });
  writeFileSync(join(dir, "package.deb"), "linux");
  const linux = { "package.deb": hashes(dir)["package.deb"] };
  verifyHashes(dir, [windows, linux]);
  assert.throws(() => verifyHashes(dir, [windows]), /Unexpected/u);
  assert.throws(() => verifyHashes(dir, [windows, linux, {}]), /empty/iu);
  assert.throws(() => verifyHashes(dir, [windows, linux, linux]), /duplicate/iu);
  writeFileSync(join(dir, "package.deb"), "tampered");
  assert.throws(() => verifyHashes(dir, [windows, linux]), /SHA256 mismatch.*package.deb/u);
  rmSync(join(dir, "package.deb"));
  assert.throws(() => verifyHashes(dir, [windows, linux]), /Missing.*package.deb/u);
});

test("a directory, hidden file or empty artifact cannot pass as an archive", t => {
  const dir = fixture(t);
  rmSync(join(dir, "installer.exe"));
  assert.throws(() => hashes(dir), /empty/iu);
  writeFileSync(join(dir, ".hidden"), "hidden");
  assert.throws(() => hashes(dir), /Unexpected/u);
  rmSync(join(dir, ".hidden"));
  mkdirSync(join(dir, "nested"));
  assert.throws(() => hashes(dir), /Unexpected/u);
});
