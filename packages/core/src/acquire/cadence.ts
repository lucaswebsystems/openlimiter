/**
 * How often a terminal may ask a provider anything, and how long it stays away
 * after being told to.
 *
 * The terminal and desktop read one generated schedule. Each writer follows
 * its own interval and respects the other writer's lease.
 *
 * The arithmetic here is pure. The caller supplies the clock, so a whole
 * backoff history replays to the same instants on every machine.
 */
import path from "node:path";
import schedules from "../contracts/meter-schedules.json" with { type: "json" };
import {
  MAX_JSON_FILE_BYTES,
  MAX_POLICY_TIMESTAMP,
  readJsonFileSafely,
  resolveStateDirectory,
  retryPolicy,
  writeFileAtomically
} from "../cache.js";
import { canonicalJson } from "../normalizer.js";
import type { ProviderCode } from "../types.js";
import type { AcquisitionOutcome } from "./transport.js";

/** The ordinary interval between two reads of one provider. */
export const ACQUISITION_INTERVAL_SECONDS = schedules.cliSeconds;

/**
 * How often Claude is read after a success, and Claude alone: its weeklies
 * move fast enough that fifteen minutes hid several points of a cap. Mirrors
 * `claude_oauth.rs` refresh_seconds.
 */
export const CLAUDE_ACQUISITION_INTERVAL_SECONDS = schedules.providers.CLAUDE.cli;

/** How long a rate limited provider is left alone. */
export const ACQUISITION_RATE_LIMIT_BACKOFF_SECONDS = 60;

/** How long a provider that refused this client outright is left alone. */
export const ACQUISITION_BLOCKED_BACKOFF_SECONDS = 86_400;

/**
 * How long a desktop write keeps the command line tool from polling.
 *
 * The same fifteen minutes as one poll interval, because that is exactly the
 * claim being made: a desktop that wrote inside the last interval is the
 * refresher on this machine, and a second poll would only duplicate its work.
 */
export const DESKTOP_OWNERSHIP_SECONDS = ACQUISITION_INTERVAL_SECONDS;

/** File the per provider schedule is kept in, beside the cache. */
export const ACQUISITION_STATE_FILE_NAME = "openlimiter-acquisition.json";

/** Document version of the schedule file. */
export const ACQUISITION_STATE_VERSION = 1;

/** Where in a read the last failed attempt stopped. */
export const ACQUISITION_PHASES = ["lease", "credential", "probe", "request", "parse", "persist"] as const;

export type AcquisitionPhase = (typeof ACQUISITION_PHASES)[number];

/** A failure class is a code (an outcome, a system error code), never a message. */
const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,31}$/u;

export interface AcquisitionProviderSchedule {
  readonly refusalRevision?: string;
  readonly attempts?: number;
  /** When the last attempt was made. */
  readonly lastAttemptAt: string;
  /** The earliest instant the next attempt may be made. */
  readonly nextAttemptAt: string;
  /** What the last attempt achieved. */
  readonly outcome: AcquisitionOutcome;
  /** For a failure: the phase it happened in. */
  readonly phase?: AcquisitionPhase;
  /** For a failure: its sanitized class. A message could carry a path or a secret. */
  readonly errorClass?: string;
}

export type AcquisitionSchedule = Readonly<
  Record<string, AcquisitionProviderSchedule>
>;

/**
 * How long to wait after an attempt with this outcome.
 *
 * A provider that told us to go away is obeyed and then some: its Retry-After
 * is a floor under our own backoff, never a replacement for it, so a header
 * asking for less than our interval cannot talk us into polling sooner.
 */
export function backoffSecondsFor(
  outcome: AcquisitionOutcome,
  retryAfterSeconds: number | null = null,
  attemptCount = 0
): number {
  /* A provider that serves a field only to its own tools will answer the same
     way in fifteen minutes, so that outcome waits a day like a refusal does.
     Retrying it on the ordinary interval would be ninety six pointless requests
     a day against an answer that cannot change until we change. */
  const base = outcome === "rate_limited" || outcome === "remote_error" || outcome === "transport"
    ? retryPolicy({ attemptCount, retryAfter: null, now: "1970-01-01T00:00:00.000Z", jitterSeconds: 0, layer: "policy" }).localDelaySeconds
    : outcome === "unauthorized" || outcome === "blocked" || outcome === "identity_refused" || outcome === "quota_unavailable"
      ? ACQUISITION_BLOCKED_BACKOFF_SECONDS
      : ACQUISITION_INTERVAL_SECONDS;
  if (
    retryAfterSeconds === null ||
    !Number.isFinite(retryAfterSeconds) ||
    retryAfterSeconds <= 0
  ) return base;
  // Refusals wait one day regardless of a server retry header.
  if (outcome === "unauthorized" || outcome === "blocked" || outcome === "identity_refused" || outcome === "quota_unavailable") return base;
  return Math.max(base, Math.min(7 * 86_400, retryAfterSeconds));
}

/** The instant an attempt with this outcome earns, or null on an unread clock. */
export function nextAttemptInstant(
  outcome: AcquisitionOutcome,
  now: string,
  retryAfterSeconds: number | null = null,
  attemptCount = 0
): string | null {
  const current = Date.parse(now);
  if (!Number.isFinite(current)) return null;
  const instant = new Date(
    Math.min(MAX_POLICY_TIMESTAMP, current + backoffSecondsFor(outcome, retryAfterSeconds, attemptCount) * 1_000)
  );
  return Number.isFinite(instant.getTime()) ? instant.toISOString() : null;
}

/**
 * When a successful read is next due.
 *
 * Claude is read again five minutes later, or at the next reset still ahead
 * of this read when that comes first, so a window that turns over is read as
 * it turns over. Every other provider keeps the ordinary interval. Failures
 * never come through here, so their backoff is untouched. The desktop applies
 * the same rule (`claude-poll-vectors.json`).
 */
export function nextSuccessInstant(
  provider: ProviderCode,
  now: string,
  resetAts: readonly (string | null)[]
): string | null {
  const current = Date.parse(now);
  if (!Number.isFinite(current)) return null;
  if (provider !== "CLAUDE") {
    const providers: Readonly<Record<string, { cli: number }>> = schedules.providers;
    const seconds = providers[provider]?.cli ?? ACQUISITION_INTERVAL_SECONDS;
    return new Date(Math.min(MAX_POLICY_TIMESTAMP, current + seconds * 1_000)).toISOString();
  }
  const ahead = resetAts.map((resetAt) => Date.parse(resetAt ?? "")).filter((at) => at > current);
  return new Date(Math.min(current + CLAUDE_ACQUISITION_INTERVAL_SECONDS * 1_000, ...ahead)).toISOString();
}

/**
 * Whether a provider may be read now.
 *
 * No schedule at all is due, which is what makes a first run work. A schedule
 * this build cannot read is also due, because the alternative is a provider
 * that never refreshes again on the strength of one unreadable value, and the
 * first successful attempt replaces it with a readable one.
 */
export function isProviderDue(
  schedule: AcquisitionProviderSchedule | undefined,
  now: string
): boolean {
  const current = Date.parse(now);
  if (!Number.isFinite(current)) return false;
  if (schedule === undefined) return true;
  const next = Date.parse(schedule.nextAttemptAt);
  if (!Number.isFinite(next)) return true;
  return current >= next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

const outcomeNames = new Set<string>([
  "ok",
  "unauthorized",
  "rate_limited",
  "blocked",
  "remote_error",
  "transport",
  "too_large",
  "drift",
  "identity_refused",
  "not_running"
]);

/** Providers a schedule document may name, bounded so a file cannot grow forever. */
export const MAX_SCHEDULE_ENTRIES = 32;

/**
 * Read the schedule file.
 *
 * Every failure is an empty schedule rather than an exception: a schedule this
 * build cannot read means every provider is due, which is the same place a
 * fresh machine starts from and is never worse than not refreshing at all.
 */
export async function readAcquisitionSchedule(
  directory = resolveStateDirectory()
): Promise<AcquisitionSchedule> {
  const document = await readJsonFileSafely(
    path.join(directory, ACQUISITION_STATE_FILE_NAME),
    MAX_JSON_FILE_BYTES
  );
  if (!document.ok || !isRecord(document.value)) return {};
  const version = document.value["version"];
  if (version !== undefined && version !== ACQUISITION_STATE_VERSION) return {};
  const providers = document.value["providers"];
  if (!isRecord(providers)) return {};
  const schedule: Record<string, AcquisitionProviderSchedule> = {};
  for (const key of Object.keys(providers).slice(0, MAX_SCHEDULE_ENTRIES)) {
    const entry = providers[key];
    if (!isRecord(entry)) continue;
    const lastAttemptAt = entry["lastAttemptAt"];
    const nextAttemptAt = entry["nextAttemptAt"];
    const outcome = entry["outcome"];
    if (!isIsoInstant(lastAttemptAt) || !isIsoInstant(nextAttemptAt)) continue;
    if (typeof outcome !== "string" || !outcomeNames.has(outcome)) continue;
    schedule[key] = {
      ...(typeof entry["refusalRevision"] === "string" && /^[a-f0-9]{64}$/u.test(entry["refusalRevision"]) ? { refusalRevision: entry["refusalRevision"] } : {}),
      ...(typeof entry["attempts"] === "number" && Number.isSafeInteger(entry["attempts"]) ? { attempts: Math.max(0, entry["attempts"]) } : {}),
      lastAttemptAt,
      nextAttemptAt,
      outcome: outcome as AcquisitionOutcome,
      ...((ACQUISITION_PHASES as readonly unknown[]).includes(entry["phase"]) ? { phase: entry["phase"] as AcquisitionPhase } : {}),
      ...(typeof entry["errorClass"] === "string" && ERROR_CLASS.test(entry["errorClass"]) ? { errorClass: entry["errorClass"] } : {})
    };
  }
  return schedule;
}

/**
 * Replace the schedule file.
 *
 * Written atomically like every other state document, so a status line reading
 * it while a refresh writes it sees one version or the other and never half of
 * one. It carries no credential, no address and no response, only three fields
 * per provider.
 */
export async function writeAcquisitionSchedule(
  schedule: AcquisitionSchedule,
  directory = resolveStateDirectory()
): Promise<void> {
  await writeFileAtomically(
    path.join(directory, ACQUISITION_STATE_FILE_NAME),
    canonicalJson({ providers: schedule, version: ACQUISITION_STATE_VERSION })
  );
}

/**
 * One sentence per outcome, for the row a person reads.
 *
 * The backoff instant is rendered beside it by the caller; these sentences say
 * what happened, in words that do not need the reader to know HTTP.
 */
export const ACQUISITION_OUTCOME_SENTENCE:
  Readonly<Record<AcquisitionOutcome, string>> = {
  ok: "read",
  unauthorized: "the provider refused this login, open its own tool once to refresh it",
  rate_limited: "the provider asked for fewer requests, so this one is waiting",
  blocked: "the provider refused this client, so this one is waiting a day",
  remote_error: "the provider could not answer this time",
  transport: "this machine could not reach the provider",
  too_large: "the provider's answer was larger than this build accepts",
  drift: "the provider answered in a shape this build does not understand",
  identity_refused: "the provider serves this reading only to its own tools",
  quota_unavailable: "Google ended Gemini CLI sign in for this plan on June 18, 2026.",
  not_running: "the provider's app is not running on this machine, so nothing was read"
};
