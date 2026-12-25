import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { acquireRefreshLock, writeFileAtomically } from "@openlimiter/core";

/**
 * `drifted` rules out a whole file restore. Set it after absorbing edits and
 * always for profiles, since older installers can absorb edits silently.
 */
interface Backup { version: 1; original: string | null; installed: string; drifted?: true }
const backupPath = (file: string): string => `${file}.openlimiter-backup.json`;

export async function readOptional(file: string): Promise<string | null> {
  // Refuse a lossy round trip, including in a profile that uses a local code page.
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(file)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

export async function backup(file: string): Promise<Backup | null> {
  const raw = await readOptional(backupPath(file));
  if (raw === null) return null;
  const value = JSON.parse(raw) as Backup;
  if (value.version !== 1 || !(value.original === null || typeof value.original === "string") || typeof value.installed !== "string" ||
    !(value.drifted === undefined || value.drifted === true)) throw new Error("Invalid backup");
  return value;
}

async function withFileLock<Result>(file: string, action: () => Promise<Result>): Promise<Result> {
  const directory = path.dirname(file);
  const lockName = `.${path.basename(file)}.openlimiter.lock`;
  for (;;) {
    const lock = await acquireRefreshLock(directory, Date.now(), lockName, "settings");
    if (lock.ok) {
      try { return await action(); }
      finally { await lock.release(); }
    }
    if (lock.reason === "unavailable") throw new Error("Configuration lock unavailable");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/**
 * Whether uninstall must patch OpenLimiter's keys instead of restoring the
 * original bytes: the file changed since the last write, or an earlier
 * reinstall absorbed such a change.
 */
const drifted = (saved: Backup, current: string | null): boolean => saved.installed !== current || saved.drifted === true;

/** The first configuration when uninstall has to patch rather than restore it, otherwise `undefined`. */
export async function driftedOriginal(file: string, current: string | null): Promise<string | null | undefined> {
  const saved = await backup(file);
  return saved !== null && drifted(saved, current) ? saved.original : undefined;
}

/** Result of an ownership check used during install. */
export type InstallOwnershipResult =
  | { kind: "unowned" }
  | { kind: "owned"; original: string | null }
  | { kind: "drifted"; original: string | null }
  | { kind: "replaced_by_other" };

/**
 * Classify the current ownership state for an install operation on a JSON/TOML
 * config host.
 *
 * - "unowned": no backup and no marker, the file was never touched by us.
 * - "owned": backup present and installed bytes still match, clean reinstall.
 * - "drifted": backup present but host has edited the file since we last wrote
 *   it. The caller should update from current content and refresh installed.
 * - "replaced_by_other": marker present but backup is missing or stale, and
 *   the current statusLine is not an OpenLimiter command. This is the case
 *   where the person replaced our line with their own.
 */
export async function classifyInstallOwnership(
  file: string,
  current: string | null,
  marker: boolean,
  legacyOpenLimiter: boolean
): Promise<InstallOwnershipResult> {
  const saved = await backup(file);
  if (saved === null || saved.original === current) {
    // A full disk can leave the backup in place before the first settings write.
    return { kind: "unowned" };
  }
  if (saved.installed === current) {
    // Backup matches exactly — clean owned state.
    return { kind: "owned", original: saved.original };
  }
  // Backup exists but differs from current. The host has edited the file.
  if (!marker && !legacyOpenLimiter) {
    // The marker is gone too and the current statusLine is not ours: the
    // person replaced our content entirely with their own.
    return { kind: "replaced_by_other" };
  }
  // Our marker (or a legacy OpenLimiter command) is still present, but the
  // host also added keys around it. Tolerate the drift.
  return { kind: "drifted", original: saved.original };
}

/** Keep the first backup and record edits even if a reinstall leaves the same bytes. */
export async function writeOwned(
  file: string, original: string | null, installed: string,
  options: { patchOnly?: boolean; verify?: (text: string) => boolean } = {}
): Promise<void> {
  await withFileLock(file, async () => {
    const current = await readOptional(file);
    if (current !== original) throw new Error("File changed during the operation, try again");
    const saved = await backup(file);
    if (saved === null && current === installed) return;
    const next: Backup = saved === null ? { version: 1, original, installed } : { ...saved, installed };
    if (options.patchOnly || (saved !== null && current !== saved.installed && current !== saved.original)) next.drifted = true;
    if (saved === null) {
      await writeFile(backupPath(file), JSON.stringify(next), { flag: "wx", mode: 0o600 });
    } else if (saved.installed !== installed || saved.drifted !== next.drifted) {
      await writeFileAtomically(backupPath(file), JSON.stringify(next));
    }
    try {
      if (current !== installed) await writeFileAtomically(file, installed);
    } catch (error) {
      // The backup must keep describing the file as it is, or the next try calls our own lines edited.
      if (saved !== null) await writeFileAtomically(backupPath(file), JSON.stringify(saved)).catch(() => undefined);
      throw error;
    }
    const written = await readFile(file, "utf8");
    if (written !== installed) throw new Error("File changed during the operation, try again");
    if (options.verify && !options.verify(written)) {
      if (current === null) await rm(file);
      else await writeFileAtomically(file, current);
      if (saved === null) await rm(backupPath(file));
      else await writeFileAtomically(backupPath(file), JSON.stringify(saved));
      throw new Error("Could not verify the status line, restored the previous settings.");
    }
  });
}

/**
 * Uninstall result for restoreOwned.
 *
 * - "restored_exact": backup.installed matched current; original bytes restored.
 * - "restored_drifted": host edited the file; statusLine key patched on
 *   current content, backup removed.
 * - "not_owned": the file is not ours (no backup, or marker absent).
 * - "concurrent_change": the file changed between the read and the write.
 */
export type RestoreResult =
  | { kind: "restored_exact" }
  | { kind: "restored_drifted" }
  | { kind: "not_owned" }
  | { kind: "concurrent_change"; path: string };

/**
 * Restore a file to its pre-installation state.
 *
 * A patch from the current file takes precedence. Shell profiles always use
 * one, since older installers could absorb edits without recording drift.
 *
 * `current` is the content read before the lock. The guard re-reads under the
 * lock and refuses if the file changed in the meantime.
 */
export async function restoreOwned(
  file: string,
  current: string,
  marker: boolean,
  driftedContent?: string
): Promise<RestoreResult> {
  return await withFileLock(file, async () => {
    const latest = await readOptional(file);
    if (latest !== current) return { kind: "concurrent_change", path: file };
    const saved = await backup(file);
    if (!(marker && saved !== null)) return { kind: "not_owned" };

    if (driftedContent === undefined && drifted(saved, latest)) return { kind: "concurrent_change", path: file };
    const restored = driftedContent === "" && saved.original === null ? null : driftedContent ?? saved.original;
    if (restored === null) await rm(file);
    else await writeFileAtomically(file, restored);
    if (await readOptional(file) !== restored) return { kind: "concurrent_change", path: file };
    await rm(backupPath(file));
    return { kind: driftedContent === undefined ? "restored_exact" : "restored_drifted" };
  });
}
