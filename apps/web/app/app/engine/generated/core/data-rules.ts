/**
 * Generated file. Do not edit.
 *
 * Mirrored verbatim from the package source by app/app/engine/sync.mjs.
 * Only import specifiers were rewritten. Edit the package instead, then run
 * the script again.
 */
import schedules from "./contracts/meter-schedules.json" with { type: "json" };
import type { Snapshot } from "./types";
import { loginMeterUnit, providerMeterPresentation } from "./provider-presentation";

export const RETENTION_MILLISECONDS = 7 * 86_400_000;
const CLAUDE_WEEK_SECONDS = 604_800;

/** One eligibility rule for every Claude consumer, including synced rows. */
export function isSnapshotDisplayEligible(row: Snapshot): boolean {
  if (row.provider !== "CLAUDE") return true;
  if (row.meter === "ACQUISITION") return true;
  if (providerMeterPresentation(row.provider, row.meter) === null) return false;
  if (!row.meter.startsWith("SEVEN_DAY")) return true;
  const weeklyMeter = row.meter === "SEVEN_DAY" || row.meter === "SEVEN_DAY_OAUTH_APPS" ||
    /^SEVEN_DAY_(FABLE|OPUS|SONNET|HAIKU)(?:_|$)/u.test(row.meter);
  if (!weeklyMeter || row.provenance?.sourceKind === "statusline_payload") return false;
  return (row.window.durationSeconds ?? CLAUDE_WEEK_SECONDS) === CLAUDE_WEEK_SECONDS;
}

const providers: Readonly<Record<string, {
  desktop: number; cli: number; meters: Readonly<Record<string, number>>
}>> = schedules.providers;
const freshness: Readonly<Record<number, number>> = schedules.freshness;
export const CLAUDE_FRESHNESS_SECONDS = freshness[schedules.providers.CLAUDE.desktop] ?? schedules.fallback;

/** Rust twin: reader_registry::freshness_seconds. */
export function freshnessPolicy(input: { sourceClass: string; observedAt: string; now: string; provider?: string; meter?: string; writer?: string }) {
  const schedule = providers[input.provider ?? ""];
  const seconds = input.writer === "desktop"
    ? schedule?.meters?.[input.meter ?? ""] ?? schedule?.desktop : schedule?.cli;
  const ttlSeconds = input.sourceClass === "native_payload" ? schedules.native
    : seconds === undefined ? schedules.fallback : freshness[seconds] ?? schedules.fallback;
  const observed = Date.parse(input.observedAt);
  const now = Date.parse(input.now);
  const deadline = observed + ttlSeconds * 1000;
  const expiresAt = Number.isFinite(deadline) ? new Date(deadline).toISOString() : input.observedAt;
  return { ttlSeconds, expiresAt, availability: !Number.isFinite(now) || !Number.isFinite(observed) || now < observed
    ? "unavailable" : now < deadline ? "fresh" : "stale" };
}

/**
 * Whether the window a reading measured has already turned over.
 * Rust twin: data_rules::reset_passed.
 */
export function resetPassed(row: Pick<Snapshot, "resetAt">, now: string): boolean {
  const reset = Date.parse(row.resetAt ?? "");
  return Number.isFinite(reset) && Date.parse(now) >= reset;
}

// A person can leave a number in place for the whole window. It still ages.
export function currentManualWindow(row: Snapshot, now: number): boolean {
  return row.provider === "MANUAL" && row.source === "manual_entry" &&
    row.resetAt !== null && now < Date.parse(row.resetAt);
}

export function retainSnapshots(rows: readonly Snapshot[], now: number): Snapshot[] {
  return rows.filter(row => Date.parse(row.observedAt) >= now - RETENTION_MILLISECONDS || currentManualWindow(row, now));
}

export type FixKind = "reconnect" | "open_app" | "sign_in" | "switch_on" | "unsupported";
export interface ConnectionFlag {
  provider: Snapshot["provider"];
  accountId?: string;
  reason: string;
  fixKind: FixKind;
}

export function fixKind(reason: string): FixKind {
  if (reason === "disabled") return "switch_on";
  if (reason === "missing_credentials" || reason === "account_unresolved") return "sign_in";
  if (["expired_credentials", "stale", "rate_limited", "network_failure", "not_measured", "awaiting_statusline"].includes(reason)) return "open_app";
  if (["quota_unavailable", "unlimited", "placeholder", "schema_drift"].includes(reason)) return "unsupported";
  return "reconnect";
}

// A tool can state the quota it measured without saying when the period turns over.
export function hasUsageWindow(row: Snapshot): boolean {
  return row.window.kind !== "unknown" || (row.kind === "quota_percent" && row.unit === "PERCENT" &&
    loginMeterUnit(row.provider, row.meter) === "percent_used");
}

export function displayReason(row: Snapshot, now: string): string | null {
  if (row.availability !== undefined) return row.availability;
  const boundedSpend = row.usedAmount !== undefined && Number.isFinite(row.usedAmount) && row.usedAmount >= 0 &&
    row.limitAmount !== undefined && Number.isFinite(row.limitAmount) && row.limitAmount > 0 &&
    row.currency === "USD"; // spend past its cap is still a real reading
  if (!hasUsageWindow(row) && !boundedSpend || row.kind === "runtime_info" || row.meter === "ACQUISITION") return "placeholder";
  if (!Number.isFinite(row.value) || row.value < 0 || (row.unit === "PERCENT" && row.value > 100)) return "quota_unavailable";
  if (freshnessPolicy({ ...row, sourceClass: row.source, now }).availability !== "fresh") return "stale";
  return null;
}

/** A reading Claude Code handed its status line. Rust twin: data_rules::claude_statusline. */
function claudeStatusline(row: Snapshot): boolean {
  return row.provider === "CLAUDE" && row.provenance?.sourceKind === "statusline_payload" &&
    row.provenance.observedVia === "claude_code_statusline";
}

/**
 * Freshness is not visibility. Rust twin: data_rules::held_reason.
 *
 * A source that went quiet (Antigravity with its CLI closed, a Claude poll
 * that is waiting) keeps its last reading on screen, stale: flat grey, no band,
 * its age shown, for as long as the cache retains it (seven days after it was
 * observed). Claude status line rows keep their own rule: held until their
 * window resets, then the honest answer is waiting for Claude Code, never a
 * number nobody measured.
 */
function heldReason(row: Snapshot, reason: string | null, now: string): string | null {
  const current = Date.parse(now);
  const observed = Date.parse(row.observedAt);
  if (reason !== "stale" || !(observed <= current)) return reason;
  if (claudeStatusline(row)) return current < Date.parse(row.resetAt ?? "") ? null : "awaiting_statusline";
  return current - observed <= RETENTION_MILLISECONDS || currentManualWindow(row, current) ? null : reason;
}

/** Active identities come from credentials or connections, never observation age. */
export function projectSnapshots(rows: readonly Snapshot[], now: string, active?: ReadonlyMap<string, ReadonlySet<string>>): { snapshots: Snapshot[]; flags: ConnectionFlag[] } {
  const snapshots: Snapshot[] = [];
  const flags = new Map<string, ConnectionFlag>();
  for (const row of rows) {
    if (!isSnapshotDisplayEligible(row)) continue;
    const presentation = providerMeterPresentation(row.provider, row.meter);
    if (presentation?.visible === false &&
      !(row.provider === "CURSOR" && row.labels.verification !== "UNVERIFIED")) continue;
    const accounts = active?.get(row.provider);
    /* An anonymous status line row cannot be attributed, so it is never shown;
       its fix is a fresh Claude sign in that writes the account down. */
    const reason = row.availability !== undefined && presentation?.displayAvailability !== true
      ? row.availability
      : (accounts !== undefined && (!row.accountId || !accounts.has(row.accountId))
      ? (!row.accountId && claudeStatusline(row) ? "account_unresolved" : "account_not_connected")
      : heldReason(
        row,
        row.availability !== undefined && presentation?.displayAvailability === true
          ? null
          : displayReason(row, now),
        now,
      ));
    /* A reading from before its window reset describes no window on screen,
       fresh or stale, even when the next read failed. Nothing replaces it. */
    const shown = reason === null && resetPassed(row, now)
      ? (claudeStatusline(row) ? "awaiting_statusline" : "stale")
      : reason;
    if (shown === null) snapshots.push({ ...row, expiresAt: freshnessPolicy({ ...row, sourceClass: row.source, now }).expiresAt });
    else flags.set([row.provider, row.accountId, shown].join(":"), {
      provider: row.provider, ...(row.accountId ? { accountId: row.accountId } : {}), reason: shown, fixKind: fixKind(shown)
    });
  }
  return { snapshots, flags: [...flags.values()] };
}
