/**
 * Building, sending and resuming one sync upload.
 *
 * The envelope shape is the version 2 contract the hub reads, the same one
 * `packages/core/fixtures/sync-envelope-v2.json` shows and the desktop's own
 * Rust implementation (`apps/desktop/src-tauri/src/account.rs`) already
 * speaks. That file is read only reference here: this module is its own
 * implementation of the same cursor rules, in this package's own vocabulary,
 * because the CLI has no keyring and no long lived process to carry a
 * resumable upload in memory between runs. The cursor lives on disk instead,
 * exactly like the config and the session do.
 *
 * Three rules carry the whole contract. The sequence is a compare and swap
 * against the hub's own cursor: `previous_sequence` is what this device
 * believes the hub holds, and `sequence` is one past it. An upload whose
 * reply never arrived is retried as the SAME upload, same event id and same
 * bytes, because the hub deduplicates on the event id and a retry carrying
 * different bytes under it would be refused rather than deduplicated. And a
 * conflict that names the hub's own current sequence is adopted once and
 * retried, never fought.
 */
import { randomUUID, createHash } from "node:crypto";
import { lstat, unlink } from "node:fs/promises";
import path from "node:path";
import {
  PROVIDER_CODES,
  canonicalJson,
  collectionIdentity,
  freshness,
  readPolicyFile,
  readSavedAccounts,
  prepareStateDirectory,
  projectSnapshots,
  readJsonFileSafely,
  resolveStateDirectory,
  withStateLock,
  writeFileAtomically,
  LOGIN_TOOL_NAMES,
  loginMeterUnit,
  isLoginMoneyBalance,
  isSnapshotDisplayEligible,
  type Snapshot
} from "@openlimiter/core";
import { parseHubJson, syncSnapshotsRequest, type HubTransport } from "./hub.js";
import { removeLegacySession, withSessionLock } from "./session.js";

export const SYNC_CURSOR_FILE_NAME = "openlimiter-sync-cursor.json";
export const OPENROUTER_BASELINE_FILE_NAME = "openlimiter-openrouter-baseline.json";
const SYNC_ATTEMPT_FILE_NAME = "openlimiter-sync-attempt.json";
const SYNC_CONSENT_FILE_NAME = "sync-consent.json";
const DESKTOP_SCAN_FILE_NAME = "detection-policy.json";
const SWITCH_FILES = ["provider-switches.json", "provider-switches-extra.json"];

async function syncChoice(directory: string): Promise<{ enabled: boolean; resetDesktop: boolean } | null | undefined> {
  const value = await readPolicyFile(directory, SYNC_CONSENT_FILE_NAME, 1024);
  if (value === undefined) {
    // Only the desktop writes these files. Its choice may still be in the
    // keyring, including on installations that predate the saved scan.
    for (const marker of [DESKTOP_SCAN_FILE_NAME, "connections.json", "autostart.json", "notifications-v2.json",
      "notifications-v2-extra.json", "request-policy-extra.json", ...SWITCH_FILES]) {
      try {
        await lstat(path.join(directory, marker));
        return undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      }
    }
    return { enabled: true, resetDesktop: false };
  }
  if (!isRecord(value) || value["version"] !== 1 || typeof value["enabled"] !== "boolean" ||
      (value["resetDesktop"] !== undefined && typeof value["resetDesktop"] !== "boolean") ||
      Object.keys(value).some((key) => !["version", "enabled", "resetDesktop"].includes(key))) return null;
  return { enabled: value["enabled"], resetDesktop: value["resetDesktop"] === true };
}

export async function readSyncConsent(directory: string): Promise<boolean | null | undefined> {
  const choice = await syncChoice(directory);
  return choice && choice.enabled;
}

async function cursorFile(directory: string): Promise<unknown> {
  const file = path.join(directory, SYNC_CURSOR_FILE_NAME);
  try {
    if (!(await lstat(file)).isFile()) throw new Error("Unsafe sync cursor");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const result = await readJsonFileSafely(file);
  if (result.ok) return result.value;
  if (result.reason === "corrupt") return null;
  throw new Error("Unreadable sync cursor");
}

async function checkCursor(directory: string, owned: () => Promise<boolean>, discardPending: boolean): Promise<void> {
  const raw = await cursorFile(directory);
  if (raw === undefined) return;
  if (!isRecord(raw) || raw["version"] !== 1 || typeof raw["deviceId"] !== "string" ||
      !isSafeSequence(raw["sequence"])) {
    // A missing cursor restarts at zero and reconciles with the hub.
    if (!await owned()) throw new Error("Lost settings lock");
    await unlink(path.join(directory, SYNC_CURSOR_FILE_NAME));
    return;
  }
  if (!discardPending) return;
  const cursor = normalizeCursor(raw, raw["deviceId"]);
  await saveCursor(directory, cursorSettled(cursor, cursor.sequence), owned);
}

export async function setSyncConsent(directory: string, enabled: boolean): Promise<void> {
  const cleared = await withStateLock(directory, async (owned) => {
    const before = await syncChoice(directory);
    // The terminal cannot clear the desktop keyring itself. Keep the reset
    // until the desktop acknowledges it, even across an immediate off and on.
    const resetDesktop = !enabled || !before?.enabled || before.resetDesktop;
    if (enabled) await checkCursor(directory, owned, !before?.enabled);
    await writeFileAtomically(path.join(directory, SYNC_CONSENT_FILE_NAME),
      canonicalJson({ version: 1, enabled, resetDesktop }), owned);
    return enabled || await checkCursor(directory, owned, true).then(() => true, () => false);
  });
  // Sync takes the session lock first. Never wait for it under the settings lock.
  if (!enabled) await removeLegacySession(directory);
  if (!cleared) throw new Error("Could not clear the sync cursor");
}

export async function syncIsDue(directory: string, now: string): Promise<boolean> {
  if (await readSyncConsent(directory) !== true) return false;
  const result = await readJsonFileSafely(path.join(directory, SYNC_ATTEMPT_FILE_NAME));
  const at = result.ok && isRecord(result.value) ? result.value["at"] : undefined;
  const age = typeof at === "string" ? Date.parse(now) - Date.parse(at) : NaN;
  return !Number.isFinite(age) || age < 0 || age >= 60_000;
}

export async function recordSyncAttempt(directory: string, now: string): Promise<void> {
  await writeFileAtomically(path.join(directory, SYNC_ATTEMPT_FILE_NAME), canonicalJson({ at: now }));
}

/** The contract version this build speaks, and nothing else. */
export const SYNC_SCHEMA_VERSION = 2;

/**
 * What this build calls itself on the wire.
 *
 * A constant, not a read of `package.json`: this module ships inside a
 * published package, and a runtime file read is one more thing that can fail
 * inside a command a status line depends on. See `acquire/identity.ts` in the
 * core package for the same choice, made for the same reason.
 */
export const SYNC_CLIENT_VERSION = "2.1.15";

/** Most rows one envelope may carry, usage and spend counted together. */
export const SYNC_MAX_ROWS = 128;

/** How long an unresolved upload may still be retried as itself. */
export const SYNC_RESUME_WINDOW_HOURS = 23;

export interface UsageSample {
  readonly account_id: string;
  readonly provider: string;
  readonly meter: string;
  readonly window_id: string;
  readonly usage_percent: number | null;
  readonly reset_at: string | null;
  readonly observed_at: string;
  readonly stale: boolean;
  readonly amount?: number;
  readonly currency?: "USD" | "CNY";
}

export interface ForecastInput {
  readonly first_observed_at: string;
  readonly last_observed_at: string;
  readonly sample_count: number;
  readonly burn_usd_per_day: number;
}

export interface ApiSpendSample {
  readonly source_id: string;
  readonly account_id: string;
  readonly provider: string;
  readonly key_label: string;
  readonly month: string;
  readonly spend_usd: number;
  readonly budget_usd: number | null;
  readonly source_period: readonly [string, string];
  readonly currency_source: string;
  readonly raw_unit_scale: number;
  readonly forecast_date: string | null;
  readonly forecast_input: ForecastInput | null;
  readonly period_complete: boolean;
}

export interface SyncEnvelope {
  readonly event_id: string;
  readonly device_id: string;
  readonly previous_sequence: number;
  readonly sequence: number;
  readonly observed_at: string;
  readonly client_version: string;
  readonly schema_version: number;
  readonly usage_samples: readonly UsageSample[];
  readonly api_spend_samples: readonly ApiSpendSample[];
}

const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/** Percent shaped records that describe status or money, never quota windows. */
const EXCLUDED_USAGE_METERS = new Set(["ACQUISITION", "API_BUDGET_PERCENT"]);

/**
 * A row's account id, exactly as the desktop's own cache reader decides it.
 *
 * Absent is "default", the ordinary single account case (the web app hides
 * it once the same provider has an identified account); present and not
 * shaped like an account id is dropped, never quietly defaulted.
 */
function accountIdOf(snapshot: Snapshot): string | null {
  if (snapshot.accountId === undefined) return "default";
  return ACCOUNT_ID_PATTERN.test(snapshot.accountId) ? snapshot.accountId : null;
}

/**
 * Every usage row this device would upload, from the cache it already writes
 * for the terminal and the tray.
 *
 * Only `PERCENT` rows are usage: a credit or token count is not a usage
 * fraction and does not belong beside one. `API_BUDGET_PERCENT` is excluded
 * too, porting the same rule `usage_samples_from_cache` in account.rs reads
 * its own cache by: it is a budget reading at PERCENT unit, not a usage
 * window, and sending it is exactly what gets a whole envelope rejected
 * rather than the one row dropped, since the hub does not recognise it as
 * usage at all. The Rust reader excludes the Moonshot provider by name too,
 * as a second, belt and suspenders check; nothing here reproduces that one,
 * because it cannot fire on this side of the boundary. Moonshot's own budget
 * reading already carries provider `KIMI` in this build's own vocabulary
 * (`PROVIDER_CODES` in types.ts has no `MOONSHOT` at all, and
 * `normalizeMeter` refuses the whole reading for any provider string outside
 * that set before a `Snapshot` is ever built), so the meter check above is
 * this side's whole answer, not half of one. A row that fails a bound,
 * including an unreadable account id, is dropped rather than repaired,
 * matching the same rule the desktop reads its own cache by.
 */
export function usageSamplesFromSnapshots(
  snapshots: readonly Snapshot[],
  now: string
): UsageSample[] {
  const rows: UsageSample[] = [];
  for (const snapshot of snapshots) {
    if (!isSnapshotDisplayEligible(snapshot)) continue;
    if (snapshot.provider === "OPENROUTER" && snapshot.meter === "CREDITS") continue;
    const login = Object.hasOwn(LOGIN_TOOL_NAMES, snapshot.provider);
    if (login && Date.parse(snapshot.observedAt) > Date.parse(now)) continue;
    if (isLoginMoneyBalance(snapshot.provider, snapshot.meter) && snapshot.kind === "money_balance" && snapshot.unit === "CREDITS" &&
        snapshot.usedAmount === undefined && snapshot.limitAmount === undefined) {
      if (snapshot.availability !== undefined || snapshot.currency === undefined) continue;
      if (!Number.isFinite(snapshot.value) || snapshot.value < 0 || snapshot.value > 1_000_000) continue;
      const accountId = accountIdOf(snapshot);
      if (accountId === null) continue;
      rows.push({
        account_id: accountId,
        provider: snapshot.provider,
        meter: snapshot.meter,
        window_id: snapshot.meter,
        usage_percent: null,
        reset_at: snapshot.resetAt,
        observed_at: snapshot.observedAt,
        stale: freshness(snapshot.observedAt, snapshot.expiresAt, now) !== "fresh",
        amount: snapshot.value,
        currency: snapshot.currency,
      });
      continue;
    }
    if (snapshot.provider === "OPENROUTER" && snapshot.meter === "ACCOUNT_BALANCE") {
      if (snapshot.availability !== undefined || snapshot.usedAmount === undefined ||
          snapshot.limitAmount === undefined || snapshot.currency === undefined) continue;
      const amount = Math.round(Math.max(0, snapshot.limitAmount - snapshot.usedAmount) * 1_000_000_000_000) /
        1_000_000_000_000;
      if (!Number.isFinite(amount) || amount > 1_000_000 ||
          (snapshot.currency !== "USD" && snapshot.currency !== "CNY")) continue;
      const accountId = accountIdOf(snapshot);
      if (accountId === null) continue;
      rows.push({
        account_id: accountId,
        provider: snapshot.provider,
        meter: snapshot.meter,
        window_id: snapshot.meter,
        usage_percent: null,
        reset_at: snapshot.resetAt,
        observed_at: snapshot.observedAt,
        stale: freshness(snapshot.observedAt, snapshot.expiresAt, now) !== "fresh",
        amount,
        currency: snapshot.currency,
      });
      continue;
    }
    if (login && loginMeterUnit(snapshot.provider, snapshot.meter) !== "percent_used") continue;
    if (snapshot.unit !== "PERCENT") continue;
    if (EXCLUDED_USAGE_METERS.has(snapshot.meter)) continue;
    if (snapshot.kind === "runtime_info") continue;
    // A row carrying availability could not be read: never a number (types.ts).
    if (snapshot.availability !== undefined) continue;
    if (!Number.isFinite(snapshot.value) || snapshot.value < 0 || snapshot.value > 100) continue;
    const accountId = accountIdOf(snapshot);
    if (accountId === null) continue;
    rows.push({
      account_id: accountId,
      provider: snapshot.provider,
      meter: snapshot.meter,
      window_id: snapshot.meter,
      usage_percent: snapshot.value,
      reset_at: snapshot.resetAt,
      observed_at: snapshot.observedAt,
      stale: freshness(snapshot.observedAt, snapshot.expiresAt, now) !== "fresh"
    });
  }
  // The service rejects an entire batch containing a repeated account window.
  const newest = new Map<string, UsageSample>();
  for (const row of rows) {
    const key = [row.provider, row.account_id, row.window_id].join(":");
    const previous = newest.get(key);
    if (!previous || Date.parse(row.observed_at) > Date.parse(previous.observed_at)) newest.set(key, row);
  }
  return [...newest.values()].slice(0, SYNC_MAX_ROWS);
}

/** A deterministic, opaque row identifier, stable across resends. */
function stableSourceId(seed: string): string {
  const hash = createHash("sha256").update(seed).digest("hex");
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)]
    .join("-");
}

function monthStartDate(observedAt: string): string {
  const parsed = new Date(observedAt);
  if (Number.isNaN(parsed.getTime())) return observedAt.slice(0, 10);
  return new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), 1))
    .toISOString()
    .slice(0, 10);
}

function utcMonth(observedAt: string): string | null {
  const parsed = new Date(observedAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 7);
}

interface OpenrouterBaseline {
  readonly totalUsage: number;
  readonly month: string;
  readonly observedAt: string;
}

interface OpenrouterBaselineDocument {
  readonly version: 2;
  readonly accounts: Readonly<Record<string, OpenrouterBaseline>>;
}

function isSafeUsage(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1_000_000_000_000;
}

function readOpenrouterBaselines(value: unknown): Map<string, OpenrouterBaseline> {
  // Version 1 used one total for both the key and the account. Neither can inherit it.
  if (!isRecord(value) || value["version"] !== 2 || !isRecord(value["accounts"])) {
    return new Map();
  }
  const result = new Map<string, OpenrouterBaseline>();
  for (const [sourceId, raw] of Object.entries(value["accounts"])) {
    if (!ACCOUNT_ID_PATTERN.test(sourceId) || !isRecord(raw)) continue;
    const totalUsage = raw["totalUsage"];
    const month = raw["month"];
    const observedAt = raw["observedAt"];
    if (!isSafeUsage(totalUsage) || typeof month !== "string" || !/^\d{4}-\d{2}$/u.test(month) ||
        typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) continue;
    result.set(sourceId, { totalUsage, month, observedAt });
  }
  return result;
}

async function loadOpenrouterBaselines(directory: string): Promise<Map<string, OpenrouterBaseline>> {
  const result = await readJsonFileSafely(path.join(directory, OPENROUTER_BASELINE_FILE_NAME));
  return readOpenrouterBaselines(result.ok ? result.value : null);
}

async function saveOpenrouterBaselines(
  directory: string,
  baselines: ReadonlyMap<string, OpenrouterBaseline>
): Promise<void> {
  const accounts: Record<string, OpenrouterBaseline> = {};
  for (const [sourceId, baseline] of baselines) accounts[sourceId] = baseline;
  await prepareStateDirectory(directory);
  await writeFileAtomically(
    path.join(directory, OPENROUTER_BASELINE_FILE_NAME),
    canonicalJson({ version: 2, accounts } satisfies OpenrouterBaselineDocument)
  );
}

/**
 * Every spend row the cache has enough to build.
 *
 * Fixed windows spanning the observation's complete calendar month establish
 * monthly spending directly. OpenRouter lifetime readings use a local per
 * source baseline and contribute only the delta since that reading. Other
 * lifetime credits and rolling windows stay local. The source period ends at
 * the observation, never at the upload.
 * `usedAmount`, `limitAmount` and `currency` travel together or not at all
 * (see `Snapshot` in the core package), which is what this reads as "the
 * cache has one".
 */
/** The providers the hub accepts an API spend sample for (mirrors API_PROVIDERS in the server contract); every other provider's spend stays local, otherwise one row would void the whole envelope. */
export const SYNC_API_SPEND_PROVIDERS: ReadonlySet<string> = new Set(["OPENAI", "ANTHROPIC", "XAI", "OPENROUTER"]);

export async function apiSpendSamplesFromSnapshots(
  snapshots: readonly Snapshot[],
  _envelopeObservedAt: string,
  directory = resolveStateDirectory()
): Promise<ApiSpendSample[]> {
  const rows: ApiSpendSample[] = [];
  let baselines: Map<string, OpenrouterBaseline> | null = null;
  let baselinesChanged = false;
  for (const snapshot of snapshots) {
    if (!SYNC_API_SPEND_PROVIDERS.has(snapshot.provider)) continue;
    const accountId = accountIdOf(snapshot);
    if (accountId === null) continue;
    const openrouter = snapshot.provider === "OPENROUTER";
    const sourceId = stableSourceId(snapshot.provider + ":" + accountId + (openrouter ? ":" + snapshot.meter : ""));
    // The site groups spend by provider, account and period, without the source id.
    const balance = openrouter && snapshot.meter === "ACCOUNT_BALANCE";
    const source = {
      source_id: sourceId,
      account_id: balance ? "account-" + sourceId : accountId,
      provider: snapshot.provider,
      key_label: balance ? (snapshot.accountLabel ? snapshot.accountLabel + " (account)" : "Account")
        : snapshot.accountLabel ?? (openrouter && snapshot.meter === "KEY_LIMIT" ? "Key" : accountId)
    };
    if (openrouter && snapshot.window.kind === "lifetime") {
      if (
        snapshot.usedAmount === undefined ||
        snapshot.limitAmount === undefined ||
        snapshot.currency === undefined ||
        !isSafeUsage(snapshot.usedAmount) ||
        !isSafeUsage(snapshot.limitAmount) ||
        snapshot.currency !== "USD"
      ) continue;
      const month = utcMonth(snapshot.observedAt);
      if (month === null) continue;
      baselines ??= await loadOpenrouterBaselines(directory);
      const previous = baselines.get(sourceId);
      if (previous && Date.parse(snapshot.observedAt) <= Date.parse(previous.observedAt)) continue;
      if (previous === undefined || previous.month !== month || snapshot.usedAmount < previous.totalUsage) {
        baselines.set(sourceId, {
          totalUsage: snapshot.usedAmount,
          month,
          observedAt: snapshot.observedAt
        });
        baselinesChanged = true;
        /* The server contract has no note field. The first observation is
           stored locally and the first upload starts its source period at that
           reading, with period_complete false to mean since first reading. */
        continue;
      }
      rows.push({
        ...source,
        month: monthStartDate(snapshot.observedAt),
        spend_usd: snapshot.usedAmount - previous.totalUsage,
        budget_usd: snapshot.limitAmount,
        source_period: [previous.observedAt, snapshot.observedAt],
        currency_source: "PROVIDER_USD",
        raw_unit_scale: 1,
        forecast_date: null,
        forecast_input: null,
        period_complete: false
      });
      continue;
    }
    if (snapshot.window.kind !== "fixed" || snapshot.resetAt === null) continue;
    const monthStart = monthStartDate(snapshot.observedAt) + "T00:00:00.000Z";
    const nextMonth = new Date(monthStart);
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    if (snapshot.resetAt !== nextMonth.toISOString() ||
        snapshot.window.durationSeconds !== (nextMonth.getTime() - Date.parse(monthStart)) / 1000) continue;
    if (
      snapshot.usedAmount === undefined ||
      snapshot.limitAmount === undefined ||
      snapshot.currency === undefined
    ) {
      continue;
    }
    if (!Number.isFinite(snapshot.usedAmount) || snapshot.usedAmount < 0) continue;
    if (!Number.isFinite(snapshot.limitAmount) || snapshot.limitAmount < 0) continue;
    rows.push({
      ...source,
      month: monthStartDate(snapshot.observedAt),
      spend_usd: snapshot.usedAmount,
      budget_usd: snapshot.limitAmount,
      source_period: [monthStart, snapshot.observedAt],
      currency_source: "PROVIDER_USD",
      raw_unit_scale: 1,
      forecast_date: null,
      forecast_input: null,
      period_complete: false
    });
  }
  if (baselines !== null && baselinesChanged) await saveOpenrouterBaselines(directory, baselines);
  return rows.slice(0, SYNC_MAX_ROWS);
}

export interface EnvelopeIdentity {
  readonly deviceId: string;
  readonly eventId: string;
  readonly previousSequence: number;
  readonly observedAt: string;
}

/**
 * One envelope from one set of readings.
 *
 * A reading observed after the envelope itself, which a clock stepping
 * backwards between the cache write and this call would produce, is pulled
 * back to the envelope's own timestamp rather than dropped. See
 * `build_envelope` in `account.rs` for the same rule.
 */
export function buildSyncEnvelope(
  identity: EnvelopeIdentity,
  usageSamples: readonly UsageSample[],
  apiSpendSamples: readonly ApiSpendSample[]
): SyncEnvelope {
  const ceiling = Date.parse(identity.observedAt);
  const usage = usageSamples.map((row) => {
    const observed = Date.parse(row.observed_at);
    const later = !Number.isFinite(observed) || (Number.isFinite(ceiling) && observed > ceiling);
    return later ? { ...row, observed_at: identity.observedAt } : row;
  });
  return {
    event_id: identity.eventId,
    device_id: identity.deviceId,
    previous_sequence: identity.previousSequence,
    sequence: identity.previousSequence + 1,
    observed_at: identity.observedAt,
    client_version: SYNC_CLIENT_VERSION,
    schema_version: SYNC_SCHEMA_VERSION,
    usage_samples: usage,
    api_spend_samples: apiSpendSamples
  };
}

function envelopeDigest(envelope: SyncEnvelope): string {
  return createHash("sha256").update(canonicalJson(envelope)).digest("hex");
}

interface SyncCursor {
  readonly version: 1;
  readonly deviceId: string;
  readonly sequence: number;
  readonly pendingEventId?: string;
  readonly pendingSequence?: number;
  readonly pendingObservedAt?: string;
  readonly pendingDigest?: string;
}

function isSafeSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCursor(value: unknown, deviceId: string): SyncCursor {
  const empty: SyncCursor = { version: 1, deviceId, sequence: 0 };
  if (!isRecord(value)) return empty;
  if (value["version"] !== 1 || value["deviceId"] !== deviceId) return empty;
  const sequence = value["sequence"];
  if (!isSafeSequence(sequence)) return empty;
  const pendingEventId = value["pendingEventId"];
  const pendingSequence = value["pendingSequence"];
  const pendingObservedAt = value["pendingObservedAt"];
  const pendingDigest = value["pendingDigest"];
  const pendingComplete =
    typeof pendingEventId === "string" &&
    isSafeSequence(pendingSequence) &&
    typeof pendingObservedAt === "string" &&
    typeof pendingDigest === "string";
  if (!pendingComplete) return { version: 1, deviceId, sequence };
  return {
    version: 1,
    deviceId,
    sequence,
    pendingEventId,
    pendingSequence,
    pendingObservedAt,
    pendingDigest
  };
}

async function loadCursor(directory: string, deviceId: string): Promise<SyncCursor> {
  return normalizeCursor(await cursorFile(directory), deviceId);
}

async function saveCursor(directory: string, cursor: SyncCursor, owned: () => Promise<boolean>): Promise<void> {
  await writeFileAtomically(path.join(directory, SYNC_CURSOR_FILE_NAME), canonicalJson(cursor), owned);
}

function cursorAwaiting(cursor: SyncCursor, envelope: SyncEnvelope): SyncCursor {
  return {
    version: 1,
    deviceId: cursor.deviceId,
    sequence: cursor.sequence,
    pendingEventId: envelope.event_id,
    pendingSequence: envelope.sequence,
    pendingObservedAt: envelope.observed_at,
    pendingDigest: envelopeDigest(envelope)
  };
}

function cursorSettled(cursor: SyncCursor, sequence: number): SyncCursor {
  return { version: 1, deviceId: cursor.deviceId, sequence };
}

/**
 * The upload still in flight, when nothing about the readings has changed.
 *
 * See `resumable_upload` in `account.rs`: the same event id, the same
 * sequence and the same bytes are what the hub deduplicates on, so a retry
 * has to rebuild the identical envelope or mint a fresh event id instead of
 * reusing this one under different bytes.
 */
function resumableEnvelope(
  cursor: SyncCursor,
  usageSamples: readonly UsageSample[],
  apiSpendSamples: readonly ApiSpendSample[],
  now: string
): SyncEnvelope | null {
  if (
    cursor.pendingEventId === undefined ||
    cursor.pendingSequence === undefined ||
    cursor.pendingObservedAt === undefined ||
    cursor.pendingDigest === undefined
  ) {
    return null;
  }
  if (cursor.pendingSequence !== cursor.sequence + 1) return null;
  const observedAtMs = Date.parse(cursor.pendingObservedAt);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(observedAtMs) || !Number.isFinite(nowMs)) return null;
  if (nowMs - observedAtMs >= SYNC_RESUME_WINDOW_HOURS * 3_600_000) return null;
  const candidate = buildSyncEnvelope(
    {
      deviceId: cursor.deviceId,
      eventId: cursor.pendingEventId,
      previousSequence: cursor.sequence,
      observedAt: cursor.pendingObservedAt
    },
    usageSamples,
    apiSpendSamples
  );
  return envelopeDigest(candidate) === cursor.pendingDigest ? candidate : null;
}

type SyncReplyOutcome =
  | { readonly kind: "accepted"; readonly sequence: number; readonly tier: string | null }
  | { readonly kind: "reconcile"; readonly sequence: number }
  | { readonly kind: "sequence_mismatch" }
  | { readonly kind: "rejected" }
  | { readonly kind: "unavailable" };

/** What the server says it kept. An older one counts nothing: then every row sent is taken as kept. */
function storedRows(body: Record<string, unknown>, sent: number): Pick<SyncAccepted, "rows" | "skipped"> {
  const skipped: Record<string, number> = {};
  for (const [reason, count] of Object.entries(isRecord(body["skipped"]) ? body["skipped"] : {})) {
    // These names are printed in a terminal, so only plain ones pass.
    if (/^[a-z_]{1,40}$/u.test(reason) && isSafeSequence(count) && count > 0) skipped[reason] = count;
  }
  const usage = body["usage_rows"];
  const spend = body["api_spend_rows"];
  const left = Object.values(skipped).reduce((sum, count) => sum + count, 0);
  const rows = isSafeSequence(usage) && isSafeSequence(spend) ? usage + spend : Math.max(0, sent - left);
  return left === 0 ? { rows } : { rows, skipped };
}

function classifySyncReply(
  status: number,
  body: Record<string, unknown>,
  sentSequence: number,
  storedSequence: number
): SyncReplyOutcome {
  if (status === 200 && body["accepted"] === true) {
    const rawSequence = body["sequence"];
    const sequence = rawSequence === undefined ? sentSequence : rawSequence;
    if (!isSafeSequence(sequence) || sequence !== sentSequence) return { kind: "sequence_mismatch" };
    const tier = typeof body["tier"] === "string" ? body["tier"] : null;
    return { kind: "accepted", sequence, tier };
  }
  if (status === 409) {
    const currentSequence = body["current_sequence"];
    return isSafeSequence(currentSequence) && currentSequence >= storedSequence
      ? { kind: "reconcile", sequence: currentSequence }
      : { kind: "sequence_mismatch" };
  }
  if (status >= 400 && status < 500) return { kind: "rejected" };
  return { kind: "unavailable" };
}

export interface RunSyncOptions {
  readonly directory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly transport: HubTransport;
  readonly now: string;
  readonly clock?: () => string;
  readonly token: string;
  readonly deviceId: string;
  readonly snapshots: readonly Snapshot[];
  /** Set only when the caller already owns the session lock. */
  readonly sessionOwned?: () => Promise<boolean>;
}

interface SyncAccepted {
  readonly kind: "accepted";
  readonly sent: number;
  /** Rows the server kept, and why it left the others out. */
  readonly rows: number;
  readonly skipped?: Readonly<Record<string, number>>;
  readonly tier: string | null;
}

export type SyncResult =
  | { readonly kind: "off" | "unreadable" | "providers_unreadable" }
  | { readonly kind: "nothing_to_sync"; readonly localCredits?: true }
  | (SyncAccepted & { readonly localCredits?: true })
  | { readonly kind: "revoked" }
  | { readonly kind: "rejected" }
  | { readonly kind: "sequence_mismatch" }
  | { readonly kind: "unavailable" };

export async function disabledProviders(directory: string): Promise<Set<string> | null> {
  const result = new Set<string>();
  for (const file of SWITCH_FILES) {
    const disabled = await readPolicyFile(directory, file);
    if (disabled === undefined) continue;
    if (!Array.isArray(disabled)) return null;
    for (const id of disabled) {
      if (typeof id !== "string" || !/^[a-z0-9_]+$/u.test(id)) return null;
      result.add(id.toUpperCase());
    }
  }
  return result;
}

// Only a complete, recent scan can vouch for detected accounts. Switches
// and pauses are explicit choices and do not expire with the scan.
async function syncSnapshots({ directory, snapshots, now }: RunSyncOptions): Promise<Snapshot[] | null> {
  const [disabled, saved, policy] = await Promise.all([
    disabledProviders(directory),
    readSavedAccounts(directory),
    readPolicyFile(directory, DESKTOP_SCAN_FILE_NAME, 65_536)
  ]);
  if (!disabled || !saved?.policy) return null;
  const { connected, paused } = saved.policy;
  const codes: readonly string[] = PROVIDER_CODES.filter((code) => code !== "MANUAL");
  const allowed = new Set(codes.filter((code) => !disabled.has(code)));
  const active = new Map<string, Set<string>>();
  let scannedAt = Infinity;
  if (policy !== undefined) {
    if (!isRecord(policy) || !isRecord(policy["accounts"]) || !isSafeSequence(policy["scanned_at"]) ||
        Object.keys(policy).length !== 2) return null;
    for (const [code, ids] of Object.entries(policy["accounts"])) {
      if (!Array.isArray(ids) || ids.length > 128 || !ids.every((id) =>
        typeof id === "string" && id.length > 0 && Buffer.byteLength(id) <= 512 && !/\p{Cc}/u.test(id))) return null;
      if (codes.includes(code)) active.set(code, new Set(ids));
    }
    const age = Date.parse(now) - policy["scanned_at"];
    if (active.size !== codes.length || !(age >= 0 && age < 7 * 86_400_000)) active.clear();
    else scannedAt = policy["scanned_at"];
  }
  const localRead = (row: Snapshot) => row.writer === "cli" && row.provenance?.sourceKind === "remote_api" &&
    row.provenance.observedVia === "remote_http" && Date.parse(row.observedAt) > scannedAt &&
    Date.parse(row.observedAt) <= Date.parse(now);
  for (const [code, ids] of connected) {
    const accounts = active.get(code) ?? new Set<string>();
    for (const id of ids) accounts.add(id);
    active.set(code, accounts);
  }
  for (const row of snapshots) {
    if (row.provider === "ANTIGRAVITY" && row.accountId && row.provenance?.sourceKind === "statusline_payload" &&
        row.provenance.observedVia === "antigravity_cli_statusline") active.get(row.provider)?.add(row.accountId);
  }
  return saved.readings(snapshots).flatMap(row => {
    if (!allowed.has(row.provider) || row.availability !== undefined) return [];
    // Vouch for this reading only, never other cached meters on the same login.
    const local = row.accountId && localRead(row);
    if (!local && row.accountId && paused.has(collectionIdentity(row.provider, row.accountId)) &&
        !active.get(row.provider)?.has(row.accountId)) return [];
    return projectSnapshots([row], now, local ? undefined : active).snapshots;
  });
}

/**
 * One upload, on the version 2 contract, with the same three way ending the
 * hub's cursor rule requires: accepted advances the cursor, a reply that
 * never arrived leaves the same upload pending for the next run, and a
 * conflict names the hub's own sequence and is retried once.
 */
async function runSyncLocked(options: RunSyncOptions, sessionOwned: () => Promise<boolean>): Promise<SyncResult> {
  const consent = await readSyncConsent(options.directory);
  if (consent !== true) return { kind: consent === false ? "off" : "unreadable" };
  const snapshots = await syncSnapshots(options);
  if (snapshots === null) return { kind: "providers_unreadable" };
  const local = snapshots.some(row => Object.hasOwn(LOGIN_TOOL_NAMES, row.provider) &&
    row.unit === "CREDITS" && row.currency === undefined) ? { localCredits: true as const } : {};
  const usageSamples = usageSamplesFromSnapshots(snapshots, options.now);
  const room = Math.max(0, SYNC_MAX_ROWS - usageSamples.length);
  const apiSpendSamples = (await apiSpendSamplesFromSnapshots(
    snapshots,
    options.now,
    options.directory
  )).slice(0, room);
  if (usageSamples.length === 0 && apiSpendSamples.length === 0) {
    return { kind: "nothing_to_sync", ...local };
  }
  let cursor = await loadCursor(options.directory, options.deviceId);
  let resumed = resumableEnvelope(cursor, usageSamples, apiSpendSamples, options.now);
  for (let round = 0; round < 2; round += 1) {
    const envelope = resumed ?? buildSyncEnvelope(
      {
        deviceId: options.deviceId,
        eventId: randomUUID(),
        previousSequence: cursor.sequence,
        observedAt: options.now
      },
      usageSamples,
      apiSpendSamples
    );
    const request = syncSnapshotsRequest(options.environment, options.token, envelope);
    if (request === null) return { kind: "rejected" };
    let reply;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // Start the request under the settings lock, but never wait for the
      // network there. Off can clear either cursor while a reply is missing.
      const started = await withStateLock(options.directory, async (owned) => {
        // Recheck the latest scan after the lock or a lost reply. Retries
        // still use the original event and observation time.
        const current = await syncSnapshots({ ...options, now: options.clock?.() ?? options.now });
        if (current === null) return { kind: "providers_unreadable" } as const;
        if (canonicalJson(current) !== canonicalJson(snapshots)) return { kind: "nothing_to_sync" } as const;
        if (resumed || attempt > 0) {
          const saved = await loadCursor(options.directory, options.deviceId);
          if (saved.pendingEventId !== envelope.event_id) return { kind: "nothing_to_sync" } as const;
        }
        if (!resumed && attempt === 0) {
          const canWrite = async () => await sessionOwned() && await owned();
          try {
            await saveCursor(options.directory, cursorAwaiting(cursor, envelope), canWrite);
          } catch (error) {
            if (!await canWrite()) return { kind: "unavailable" } as const;
            throw error;
          }
        }
        if (!await sessionOwned()) return { kind: "unavailable" } as const;
        const choice = await readSyncConsent(options.directory);
        if (choice !== true) return { kind: choice === false ? "off" : "unreadable" } as const;
        if (!await owned()) return { kind: "unavailable" } as const;
        return { kind: "sent", reply: options.transport(request).catch(() => null) } as const;
      });
      if (started.kind !== "sent") {
        // Reacquire after a lost lock. Another writer may already have moved on.
        await withStateLock(options.directory, async (owned) => {
          const saved = await loadCursor(options.directory, options.deviceId);
          if (saved.pendingEventId === envelope.event_id) {
            await saveCursor(options.directory, cursorSettled(saved, saved.sequence), owned);
          }
        });
        return started;
      }
      reply = await started.reply;
      if (reply) break;
    }
    if (!reply) return { kind: "unavailable" };
    resumed = null;
    if (reply.status === 401) return { kind: "revoked" };
    if (!await sessionOwned()) return { kind: "unavailable" };
    const body = parseHubJson(reply.body) ?? {};
    const outcome = classifySyncReply(
      reply.status,
      body,
      envelope.sequence,
      cursor.sequence
    );
    if (outcome.kind === "sequence_mismatch") {
      await saveCursor(options.directory, cursorSettled(cursor, cursor.sequence), sessionOwned);
      return { kind: "sequence_mismatch" };
    }
    if (outcome.kind === "accepted") {
      cursor = cursorSettled(cursor, outcome.sequence);
      await saveCursor(options.directory, cursor, sessionOwned);
      const sent = usageSamples.length + apiSpendSamples.length;
      return { kind: "accepted", ...local, sent, ...storedRows(body, sent), tier: outcome.tier };
    }
    if (outcome.kind === "reconcile") {
      cursor = cursorSettled(cursor, outcome.sequence);
      await saveCursor(options.directory, cursor, sessionOwned);
      if (round === 0) continue;
      return { kind: "rejected" };
    }
    if (outcome.kind === "rejected") {
      cursor = cursorSettled(cursor, cursor.sequence);
      await saveCursor(options.directory, cursor, sessionOwned);
      return { kind: "rejected" };
    }
    /* Unavailable: the cursor stays exactly as awaiting left it, so the next
       run resumes this same upload. */
    return { kind: "unavailable" };
  }
  return { kind: "unavailable" };
}

export async function runSync(options: RunSyncOptions): Promise<SyncResult> {
  if (options.sessionOwned) return runSyncLocked(options, options.sessionOwned);
  return withSessionLock(options.directory, owned => runSyncLocked(options, owned));
}

/** The state directory's default, exported so a caller need not repeat it. */
export function defaultSyncDirectory(): string {
  return resolveStateDirectory();
}
