/**
 * Generated file. Do not edit.
 *
 * Mirrored verbatim from the package source by app/app/engine/sync.mjs.
 * Only import specifiers were rewritten. Edit the package instead, then run
 * the script again.
 */
import type { Snapshot } from "./types";

/** Hard ceiling on how many snapshots one cache file may carry. */
export const MAX_CACHE_ENTRIES = 64;

// Frozen at 2.1.14. Its writers discard every other provider on each merge.
export const LEGACY_PROVIDER_CODES = Object.freeze([
  "CLAUDE", "OPENROUTER", "CODEX", "ANTIGRAVITY", "GEMINI_CLI",
  "OPENCODE", "GROK", "KIMI", "CURSOR", "MANUAL"
]);

/*
 * A provider code, a meter name and an account id are all closed identifiers
 * with no spaces, so joining them with one space cannot collide.
 *
 * The account id joins the key only when the row states one. A row without an
 * account therefore keys exactly as it always did, which is what lets a cache
 * written before accounts existed merge with one written after without any row
 * changing identity or duplicating itself. Two rows for the same meter under
 * different accounts are two rows, which is the whole point of the field.
 */
export function snapshotIdentity(snapshot: Snapshot): string {
  const base = snapshot.provider + " " + snapshot.meter;
  return snapshot.accountId === undefined ? base : base + " " + snapshot.accountId;
}

const identity = snapshotIdentity;

function compareIdentity(left: Snapshot, right: Snapshot): number {
  const leftKey = identity(left);
  const rightKey = identity(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function observedMilliseconds(snapshot: Snapshot): number {
  const parsed = Date.parse(snapshot.observedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isClaudeStatuslineFallback(snapshot: Snapshot): boolean {
  return snapshot.provider === "CLAUDE" &&
    snapshot.accountId === undefined &&
    snapshot.provenance?.sourceKind === "statusline_payload" &&
    snapshot.provenance.observedVia === "claude_code_statusline";
}

function isClaudePayloadWeekly(snapshot: Snapshot): boolean {
  return snapshot.provider === "CLAUDE" && snapshot.meter.startsWith("SEVEN_DAY") &&
    snapshot.provenance?.sourceKind === "statusline_payload";
}

function scopedClaudeCoversFallback(
  candidate: Snapshot,
  snapshots: readonly Snapshot[]
): boolean {
  if (!isClaudeStatuslineFallback(candidate)) return false;
  const fallbackObserved = observedMilliseconds(candidate);
  return snapshots.some((snapshot) =>
    snapshot.provider === "CLAUDE" &&
    snapshot.meter === candidate.meter &&
    snapshot.accountId !== undefined &&
    Date.parse(snapshot.expiresAt) > fallbackObserved
  );
}

/**
 * Combine cached snapshots with freshly observed ones.
 *
 * One provider and meter pair holds exactly one snapshot. An incoming snapshot
 * replaces the cached snapshot for that pair, every other cached row survives,
 * and the result stays bounded by dropping the least recently observed rows.
 */
export function mergeSnapshots(
  existing: readonly Snapshot[],
  incoming: readonly Snapshot[],
  limit?: number
): Snapshot[] {
  const byIdentity = new Map<string, Snapshot>();
  for (const snapshot of existing) {
    if (!isClaudePayloadWeekly(snapshot)) byIdentity.set(identity(snapshot), snapshot);
  }
  for (const snapshot of incoming) {
    if (isClaudePayloadWeekly(snapshot)) continue;
    const previous = byIdentity.get(identity(snapshot));
    // Older readers stamped the refresh. The document's actual edit can predate it.
    const document = snapshot.provider === "MANUAL" && snapshot.source === "manual_entry" &&
      previous?.provenance?.sourceKind === "manual_document" &&
      (snapshot.provenance === undefined || snapshot.provenance.sourceKind === "manual_document");
    if (previous === undefined || document || observedMilliseconds(snapshot) >= observedMilliseconds(previous)) {
      byIdentity.set(identity(snapshot), snapshot);
    }
  }
  const combined = [...byIdentity.values()];
  const merged = combined.filter(
    (snapshot) => !scopedClaudeCoversFallback(snapshot, combined)
  );
  if (merged.length <= (limit ?? MAX_CACHE_ENTRIES)) return merged.sort(compareIdentity);
  merged.sort((left, right) => observedMilliseconds(right) - observedMilliseconds(left));
  if (limit !== undefined) return merged.slice(0, limit).sort(compareIdentity);
  // Each file has its own bound, including when a surface folds in fresh input.
  let main = 0, extra = 0;
  return merged.filter(row =>
    (LEGACY_PROVIDER_CODES.includes(row.provider) ? ++main : ++extra) <= MAX_CACHE_ENTRIES
  ).sort(compareIdentity);
}
