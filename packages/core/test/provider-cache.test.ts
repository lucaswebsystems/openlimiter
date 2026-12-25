import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  applyCollectionReportToCache, AUTHORITATIVE_CACHE_FILE_NAME, CACHE_FILE_NAME, LEGACY_PROVIDER_CODES, PROVIDER_CODES,
  MAX_CACHE_ENTRIES, mergeAcquiredSnapshots, mergeAuthoritativeSnapshotCache, mergeSnapshotCache, mergeSnapshots,
  normalizeMeter, persistAcquiredReport, pruneSnapshotCache, readCacheState, readSnapshotCache, recordAcquisitionAvailability,
  writeSnapshotCache
} from "../src/index.js";
import { opaqueAccountId } from "../src/acquire/identity.js";
import { snapshot } from "./helpers.js";

const fixture = JSON.parse(readFileSync("packages/core/fixtures/cache-providers.json", "utf8"));
const row = normalizeMeter(fixture.row)!;
const now = Date.parse(snapshot().observedAt);
let directory: string;
let main: string;
let extra: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "provider-cache-"));
  main = path.join(directory, CACHE_FILE_NAME);
  extra = path.join(directory, fixture.extra);
});
afterEach(async () => rm(directory, { recursive: true, force: true }));

async function read(file: string) {
  return JSON.parse(await readFile(file, "utf8"));
}

it("keeps the 2.1.14 provider set frozen", () => {
  expect(LEGACY_PROVIDER_CODES).toEqual(fixture.legacy);
});

it.each(["read", "prune"])("applies seven days to all three cache files on %s", async mode => {
  const authoritative = path.join(directory, AUTHORITATIVE_CACHE_FILE_NAME);
  const weekly = { ...row, provider: "CLAUDE", meter: "SEVEN_DAY", window: { kind: "rolling", durationSeconds: 604800 },
    provenance: { sourceKind: "remote_api", observedVia: "remote_http" } };
  for (const [file, item] of [[main, { ...row, provider: "CODEX" }], [extra, row], [authoritative, weekly]] as const) {
    await writeFile(file, JSON.stringify({ version: 3, snapshots: [
      item, { ...item, accountId: "expired", observedAt: new Date(now - 1).toISOString() }
    ] }));
  }
  const at = now + 7 * 86_400_000;
  if (mode === "prune") {
    expect(await pruneSnapshotCache(directory, at)).toBe(3);
    for (const file of [main, extra, authoritative]) expect((await read(file)).snapshots).toMatchObject([{ accountId: "a" }]);
  } else {
    const clock = vi.spyOn(Date, "now").mockReturnValue(at);
    try {
      const result = await readSnapshotCache(directory, true);
      expect(result.ok && result.snapshots.map(item => item.accountId)).toEqual(["a", "a", "a"]);
    } finally { clock.mockRestore(); }
  }
});

it("survives a real 2.1.14 Claude merge", async ({ skip }) => {
  const release = path.join(directory, "release");
  await mkdir(path.join(release, "contracts"), { recursive: true });
  // A runner that forbids child processes can stage the same git show output first.
  const staged = existsSync(".test-dist/v2.1.14");
  if (!staged && execFileSync("git", ["rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).trim() === "true" &&
      !execFileSync("git", ["tag", "--list", "v2.1.14"], { encoding: "utf8" }).trim()) {
    skip("This shallow checkout lacks the v2.1.14 tag");
  }
  const source = (file: string) => staged
    ? readFileSync(path.join(".test-dist/v2.1.14", file), "utf8")
    : execFileSync("git", ["show", "v2.1.14:packages/core/src/" + file], { encoding: "utf8" });
  await writeFile(path.join(release, "package.json"), '{"type":"module"}');
  for (const name of ["cache", "normalizer", "collection", "types", "connection-state", "merge", "data-rules", "provider-presentation"]) {
    await writeFile(path.join(release, name + ".js"), stripTypeScriptTypes(source(name + ".ts")));
  }
  const contract = "contracts/claude-presentation.json";
  await writeFile(path.join(release, contract), source(contract));
  const load = createRequire(path.join(release, "cache.js"));
  expect(load("./types.js").PROVIDER_CODES).toEqual(fixture.legacy);
  expect(load("./normalizer.js").normalizeMeter(fixture.row)).toBeNull();
  expect(row).toEqual(fixture.row);
  const extraRows = PROVIDER_CODES.filter(code => !LEGACY_PROVIDER_CODES.includes(code))
    .map(provider => ({ ...row, provider }));
  expect(extraRows.map(item => item.provider)).toEqual(["HERMES","COMMANDCODE","COPILOT","AMP","KIRO","CRUSH"]);
  for (const item of extraRows) expect(load("./normalizer.js").normalizeMeter(item)).toBeNull();
  await mergeSnapshotCache(extraRows, directory, now);
  await load("./cache.js").mergeSnapshotCache([snapshot()], directory, now);
  const merged = await readSnapshotCache(directory, undefined, [], now);
  expect(merged).toMatchObject({ ok: true, snapshots: expect.arrayContaining([snapshot(), ...extraRows]) });
  expect(merged.ok && merged.snapshots).toHaveLength(extraRows.length + 1);
  expect((await read(main)).snapshots).toEqual([snapshot()]);
  expect((await read(extra)).snapshots).toHaveLength(extraRows.length);
  expect((await read(extra)).snapshots).toEqual(expect.arrayContaining(extraRows));
}, 15000);

it("resolves saved ids, pauses and removes just the matching tool login", async () => {
  const file = path.join(directory, "connections.json");
  const removals = path.join(directory, "removed-accounts.json");
  for (const provider of PROVIDER_CODES.filter(code => !LEGACY_PROVIDER_CODES.includes(code))) {
    const work = opaqueAccountId(provider, "work");
    const home = opaqueAccountId(provider, "home");
    const saved = { id: "saved", provider_id: provider.toLowerCase(), resolved_account_id: work };
    const accounts = (record: typeof saved & { pause_reason?: string }) =>
      writeFile(file, JSON.stringify({ version: 4, connections: [record] }));
    const current = { ...row, provider, accountId: work };
    const other = { ...current, accountId: home };
    const previous = { ...current, accountId: saved.id, value: 18, observedAt: new Date(now - 1000).toISOString() };
    await writeSnapshotCache([previous, current, other], directory);
    await accounts(saved);
    const visible = await readSnapshotCache(directory, undefined, [], now);
    expect(visible).toMatchObject({ ok: true, snapshots: expect.arrayContaining([current, other]) });
    expect(visible.ok && visible.snapshots).toHaveLength(2);
    await accounts({ ...saved, pause_reason: "paused_by_user" });
    expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ ok: true, snapshots: [other] });
    await accounts(saved);
    await writeFile(removals, JSON.stringify({ [provider]: { [work]: now } }));
    expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ ok: true, snapshots: [other] });
  }
});

it("keeps opaque data private and intact through drift, recovery and retention", async () => {
  const { opaque, hidden } = fixture;
  const malformed = [null, { ...opaque, meter: "../" }, { ...opaque, observedAt: "never" },
    { ...opaque, future: "x".repeat(20_000) }];
  await writeFile(extra, JSON.stringify({ version: 3, snapshots: [row, opaque, ...malformed], suppressions: [hidden] }));
  expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ ok: true, snapshots: [row], suppressions: [] });
  const identity = { provider: row.provider, accountId: "a", observedAt: row.observedAt };
  await applyCollectionReportToCache({ ok: false, ...identity, reason: "drift" }, directory);
  expect((await read(extra)).snapshots).toEqual([opaque]);
  expect((await read(extra)).suppressions).toContainEqual(hidden);
  await mergeSnapshotCache([snapshot(), row], directory, now);
  expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ snapshots: [snapshot()], suppressed: 1 });
  const later = { ...row, observedAt: new Date(now + 1).toISOString() };
  await mergeAcquiredSnapshots({ ok: true, ...identity, observedAt: later.observedAt, snapshots: [later] }, directory);
  expect((await read(extra)).suppressions).toEqual([hidden]);
  expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ snapshots: [snapshot(), later] });
  expect(await pruneSnapshotCache(directory, now + 8 * 86400000)).toBe(3);
  expect((await read(extra)).snapshots).toEqual([]);
  expect((await read(extra)).suppressions).toEqual([hidden]);
});

it.each([true, false])("isolates missing, corrupt and unreadable files, extra failed %s", async (badExtra) => {
  const good = badExtra ? main : extra;
  const bad = badExtra ? extra : main;
  const kept = badExtra ? snapshot() : row;
  await writeFile(good, JSON.stringify({ version: 3, snapshots: [kept] }));
  for (const failure of ["missing", "invalid", "unsafe"]) {
    if (failure === "invalid") await writeFile(bad, "{");
    if (failure === "unsafe") {
      await rm(bad);
      await mkdir(bad);
    }
    expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ snapshots: [kept] });
    expect(await readCacheState(directory)).toMatchObject({ state: { snapshots: [kept] } });
  }
  await mergeSnapshotCache([{ ...kept, value: 32 }], directory, now);
  await expect(mergeSnapshotCache([badExtra ? row : snapshot()], directory, now)).rejects.toThrow();
  expect((await read(good)).snapshots).toEqual([{ ...kept, value: 32 }]);
});

it.each(["", "{", '{"version":9,"snapshots":[]}', '{"version":3,"snapshots":[],"suppressions":7}'])(
  "replaces a torn document with the next reading: %s", async (torn) => {
    const codex = snapshot({ provider: "CODEX", accountId: "a" });
    const report = { ok: true, provider: "CODEX", accountId: "a", observedAt: codex.observedAt, snapshots: [codex] } as const;
    const poll = path.join(directory, AUTHORITATIVE_CACHE_FILE_NAME);
    for (const [file, write] of [
      [main, () => mergeSnapshotCache([codex], directory, now)],
      [main, () => mergeAcquiredSnapshots(report, directory)],
      [main, () => applyCollectionReportToCache(report, directory)],
      [extra, () => mergeSnapshotCache([row], directory, now)],
      [poll, () => mergeAuthoritativeSnapshotCache([codex], directory, codex.observedAt)]
    ] as const) {
      await writeFile(file, torn);
      await write();
      expect((await read(file)).snapshots).toHaveLength(1);
    }
  }
);

it("repairs an empty main cache after an authoritative Claude poll", async () => {
  await writeFile(main, "{");
  await writeFile(path.join(directory, "claude-poll.json"), '{"version":1,"enabled":true}');
  const session = snapshot({ accountId: "a", provenance: { sourceKind: "remote_api", observedVia: "remote_http" } });
  await persistAcquiredReport({ ok: true, provider: "CLAUDE", accountId: "a",
    observedAt: session.observedAt, snapshots: [session] }, directory);
  expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ ok: true, snapshots: [session] });
  expect((await read(main)).snapshots).toEqual([]);
});

it("skips each unchanged file and never creates an unused extra file", async () => {
  await writeSnapshotCache([snapshot()], directory);
  await expect(stat(extra)).rejects.toMatchObject({ code: "ENOENT" });
  await utimes(main, 1000, 1000);
  await mergeSnapshotCache([row], directory, now);
  expect((await stat(main)).mtimeMs).toBe(1000000);
  await utimes(extra, 1000, 1000);
  expect((await mergeSnapshotCache([row], directory, now)).written).toBe(false);
  await writeSnapshotCache([snapshot(), row], directory);
  expect((await stat(extra)).mtimeMs).toBe(1000000);
  await writeSnapshotCache([], directory);
  expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ snapshots: [] });
  await expect(stat(extra)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps poll and availability updates with their provider", async () => {
  await mergeAuthoritativeSnapshotCache([row], directory, row.observedAt);
  expect((await read(extra)).snapshots).toEqual([row]);
  await recordAcquisitionAvailability(row.provider, "access_denied", row.observedAt, undefined, directory, "a");
  expect((await read(extra)).snapshots).toMatchObject([{ ...row, availability: "access_denied" }]);
  await mergeAuthoritativeSnapshotCache([snapshot()], directory, row.observedAt);
  const poll = path.join(directory, AUTHORITATIVE_CACHE_FILE_NAME);
  expect((await read(poll)).snapshots).toEqual([snapshot()]);
  await utimes(poll, 1000, 1000);
  await mergeAuthoritativeSnapshotCache([snapshot()], directory, row.observedAt);
  expect((await stat(poll)).mtimeMs).toBe(1000000);
});

it("holds a full file beside another, and distrusts only the damaged suppressions", async () => {
  const full = Array.from({ length: MAX_CACHE_ENTRIES }, (_, i) => snapshot({ accountId: "a" + i }));
  await mergeSnapshotCache([...full, row], directory, now);
  expect((await read(main)).snapshots).toHaveLength(MAX_CACHE_ENTRIES);
  expect((await read(extra)).snapshots).toEqual([row]);
  const cached = await readSnapshotCache(directory, undefined, [], now);
  const visible = cached.ok ? cached.snapshots : [];
  expect(mergeSnapshots(visible, [snapshot({ accountId: "a0" })])).toHaveLength(MAX_CACHE_ENTRIES + 1);
  expect(mergeSnapshots(visible, [], 3)).toHaveLength(3);
  await writeFile(main, JSON.stringify({ snapshots: full, suppressions: [{ provider: "CODEX" }] }));
  expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ snapshots: [row], suppressed: full.length });
  await writeFile(main, JSON.stringify({ snapshots: full }));
  await writeFile(extra, JSON.stringify({ snapshots: [row], suppressions: "invalid" }));
  expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ snapshots: full, suppressed: 1 });
});

it("moves opaque entries from main without losing them when another row expires", async () => {
  const { opaque, hidden } = fixture;
  const old = { ...opaque, accountId: "expired", observedAt: "2025-12-01T00:00:00.000Z" };
  await writeFile(main, JSON.stringify({ version: 3, snapshots: [opaque], suppressions: [hidden] }));
  await writeFile(extra, JSON.stringify({ version: 3, snapshots: [old] }));
  await mergeSnapshotCache([snapshot()], directory, now);
  expect(await read(extra)).toEqual({ version: 3, snapshots: [opaque], suppressions: [hidden] });
  expect(await read(main)).toEqual({ version: 3, snapshots: [snapshot()] });
  await writeSnapshotCache([], directory);
  await expect(stat(extra)).rejects.toMatchObject({ code: "ENOENT" });
});

it("recognizes the desktop copy after it has applied the spec expiry during migration", async () => {
  const before = { ...row, writer: "desktop" as const };
  const after = { ...before, expiresAt: "2026-01-01T00:07:45.000Z" };
  await writeFile(main, JSON.stringify({ version: 3, snapshots: [before] }));
  await writeFile(extra, JSON.stringify({ version: 3, snapshots: [after] }));
  expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ snapshots: [after] });
  await mergeSnapshotCache([snapshot()], directory, now);
  expect((await read(extra)).snapshots).toEqual([after]);
});

it("finishes an interrupted migration without repeating rows or suppressions", async () => {
  const copy = { version: 3, snapshots: [row, fixture.opaque], suppressions: [fixture.hidden] };
  await writeFile(main, JSON.stringify(copy));
  await writeFile(extra, JSON.stringify(copy));
  expect(await readSnapshotCache(directory, undefined, [], now)).toMatchObject({ snapshots: [row] });
  await mergeSnapshotCache([snapshot()], directory, now);
  expect(await read(extra)).toEqual(copy);
  expect((await read(main)).snapshots).toEqual([snapshot()]);
});
