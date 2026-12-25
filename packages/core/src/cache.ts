import { freshnessPolicy, RETENTION_MILLISECONDS, retainSnapshots } from "./data-rules.js";
import { opaqueAccountId } from "./acquire/identity.js";
export { freshnessPolicy } from "./data-rules.js";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  unlink,
  type FileHandle
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  applyCollectionReport,
  claudeRowCounts,
  collectionIdentity,
  readSuppressions,
  snapshotBelongsTo,
  visibleSnapshots,
  type CacheState,
  type CacheSuppression,
  type CollectionReport
} from "./collection.js";
import { LEGACY_PROVIDER_CODES, MAX_CACHE_ENTRIES, mergeSnapshots, snapshotIdentity } from "./merge.js";
import { canonicalJson, normalizeMeter } from "./normalizer.js";
import { ACCOUNT_ID_PATTERN, PROVIDER_CODES } from "./types.js";
import type { ProviderCode, RawMeter, Snapshot } from "./types.js";

export const CACHE_FILE_NAME = "openlimiter-cache.json";
const PROVIDER_CACHE_FILE_NAME = "openlimiter-providers.json";
export const AUTHORITATIVE_CACHE_FILE_NAME = "openlimiter-authoritative.json";
const REMOVED_ACCOUNTS_FILE_NAME = "removed-accounts.json";
/** The one store of truth for the direct Claude usage request. Rust twin: state.rs CLAUDE_POLL_FILE_NAME. */
export const CLAUDE_POLL_FILE_NAME = "claude-poll.json";
export const MAX_POLICY_TIMESTAMP = 253_402_300_799_999;

/**
 * Whether the direct Claude usage request is on, read fresh from its one
 * store of truth. On only when the document says version 1 and enabled true:
 * missing, disabled, unreadable and invalid are all off. Rust twin:
 * state.rs read_claude_poll.
 */
export async function readClaudePoll(directory = resolveStateDirectory()): Promise<boolean> {
  const document = await readJsonFileSafely(path.join(directory, CLAUDE_POLL_FILE_NAME));
  return document.ok && isRecord(document.value) &&
    document.value["version"] === 1 && document.value["enabled"] === true;
}

/** Pure policy shared with the desktop contract. All instants are UTC. */
export function retryPolicy(input: { attemptCount: number; retryAfter: string | null; now: string; jitterSeconds: number; layer: string }) {
  const now = Date.parse(input.now);
  const raw = input.retryAfter?.trim();
  const server = raw === undefined ? NaN : /^\d+$/u.test(raw)
    ? Math.min(MAX_POLICY_TIMESTAMP, now + Number(raw) * 1000)
    : /^[A-Za-z]{3}, /u.test(raw) ? Date.parse(raw) : NaN;
  const localDelaySeconds = Math.min(60 * 2 ** Math.min(input.attemptCount, 4), 900) + Math.max(0, input.jitterSeconds);
  const ceiling = now + (input.layer === "collector" ? 86400 : 604800) * 1000;
  const cappedServer = Math.min(server, ceiling);
  const serverDeadline = Number.isFinite(server) ? new Date(cappedServer).toISOString() : null;
  return {
    localDelaySeconds, serverDeadline,
    nextAllowedAt: new Date(Math.max(now + localDelaySeconds * 1000, Number.isFinite(server) ? cappedServer : 0)).toISOString(),
    blockedUntil: server > ceiling ? serverDeadline : null
  };
}

export function leasePolicy(input: { now: string; requester: string; owner: string | null; expiresAt: string | null; leaseSeconds: number }) {
  const acquired = input.owner === null || input.expiresAt === null || Date.parse(input.expiresAt) <= Date.parse(input.now);
  return {
    acquired, takeover: acquired && input.owner !== null && input.owner !== input.requester,
    owner: acquired ? input.requester : input.owner,
    expiresAt: acquired ? new Date(Date.parse(input.now) + input.leaseSeconds * 1000).toISOString() : input.expiresAt
  };
}

export function withPolicyFreshness(snapshot: Snapshot): Snapshot {
  if (!["native_payload", "documented_api", "internal_payload", "local_file"].includes(snapshot.source)) return snapshot;
  return { ...snapshot, expiresAt: freshnessPolicy({ ...snapshot, sourceClass: snapshot.source, now: snapshot.observedAt }).expiresAt };
}

export async function recordAcquisitionAvailability(provider: ProviderCode, availability: "expired_credentials" | "access_denied" | "quota_unavailable" | "rate_limited" | "schema_drift", now: string, retryAt: string | undefined, directory = resolveStateDirectory(), accountId?: string): Promise<void> {
  await withCacheLock(directory, async (owned) => {
    const cached = await readParts(directory);
    const rows = retainSnapshots(cached.state.snapshots, Date.parse(now));
    /* A failed Claude read is a flag on its ACQUISITION row alone: the
       request's readings stay and age, never withdrawn. Rust twin:
       cache_write.rs record_availability. */
    const matches = (row: Snapshot) => row.provider === provider && row.accountId === accountId &&
      (provider !== "CLAUDE" || row.meter === "ACQUISITION");
    const matching = rows.filter(matches);
    if (matching.some(row => row.observedAt > now)) return;
    const seed: Snapshot = {
      provider, ...(accountId ? { accountId } : {}), meter: "ACQUISITION", value: 0, unit: "PERCENT", kind: "runtime_info", window: { kind: "unknown" }, resetAt: null,
      source: "internal_payload", precision: "exact", observedAt: now, writer: "cli",
      expiresAt: freshnessPolicy({ sourceClass: "internal_payload", observedAt: now, now }).expiresAt,
      labels: { credentialOrigin: "official-local-tool", dataInterfaceStatus: "internal-endpoint", automationRisk: "high", verification: "UNVERIFIED" }
    };
    const snapshots = [...rows.filter((row) => !matches(row)), ...(matching.length ? matching : [seed]).map((row) => {
      const { retryAt: _oldRetry, ...rest } = row;
      return { ...rest, availability, ...(availability === "rate_limited" && retryAt ? { retryAt } : {}) };
    })];
    await replaceCache(owned, directory, cached, { snapshots, suppressions: cached.state.suppressions }, Date.parse(now));
  });
}

interface MachinePolicy {
  refusalRevision?: string | null;
  lastAccount?: string | null;
  owner: string | null;
  expiresAt: number;
  token: string;
  nextAllowedAt: number;
  attempts: number;
}

export interface MachineLease {
  readonly attempts: number;
  stillOwned(now?: number): Promise<boolean>;
  complete(nextAllowedAt: number, attempts: number, refusalRevision?: string): Promise<void>;
  release(): Promise<void>;
}

/** Provider scope deliberately also excludes aliases of the same account. */
export async function acquireMachineLease(provider: string, directory = resolveStateDirectory(), now = Date.now(), credentialRevision?: string): Promise<MachineLease | null> {
  const named = provider.toLowerCase().replaceAll("_", "-");
  const slug = named === "gemini-cli" || named === "antigravity" ? "code-assist" : named;
  if (!/^[a-z][a-z-]{0,31}$/u.test(slug)) throw new Error("Invalid provider");
  const file = path.join(directory, `acquisition-${slug}.json`);
  const read = async (): Promise<MachinePolicy> => {
    const result = await readJsonFileSafely(file);
    if (!result.ok) {
      if (result.reason !== "missing") throw new Error("Unreadable acquisition policy");
      return { owner: null, expiresAt: 0, token: "", nextAllowedAt: 0, attempts: 0 };
    }
    const value = result.value as MachinePolicy;
    if (!isRecord(value) || !Number.isSafeInteger(value.expiresAt) || !Number.isSafeInteger(value.nextAllowedAt) || !Number.isSafeInteger(value.attempts) || typeof value.token !== "string" || (value.owner !== null && value.owner !== "desktop" && value.owner !== "cli")) throw new Error("Invalid acquisition policy");
    return value;
  };
  const state = await withOwnedLock(directory, async (owned) => {
    const current = await read();
    const decision = leasePolicy({ now: new Date(now).toISOString(), requester: "cli", owner: current.owner, expiresAt: new Date(current.expiresAt).toISOString(), leaseSeconds: 60 });
    /* A refusal names the token it refused (identity.ts credentialRevision, the
       digest the desktop records too). Another token ends that refusal and its
       own deadline, and nothing else: a deadline with no refusal named is a
       rate limit and stays. Rust twin: request_policy.rs MachineLease. */
    const changedRefusal = typeof current.refusalRevision === "string" && credentialRevision !== undefined && current.refusalRevision !== credentialRevision;
    if (!decision.acquired || (now < current.nextAllowedAt && !changedRefusal)) return null;
    const released = changedRefusal ? { nextAllowedAt: 0, attempts: 0, refusalRevision: null } : {};
    const next = { ...current, ...released, lastAccount: null, owner: "cli", expiresAt: now + 60_000, token: randomUUID() };
    await writeFileAtomically(file, canonicalJson(next), owned);
    return next;
  });
  if (state === null) return null;
  const mutate = async (action: (current: MachinePolicy) => void) => withOwnedLock(directory, async (owned) => {
    const current = await read();
    if (current.token !== state.token) throw new Error("Acquisition lease lost");
    action(current);
    await writeFileAtomically(file, canonicalJson(current), owned);
  });
  const started = Date.now();
  const heartbeat = setInterval(() => {
    void mutate((current) => {
      const at = now + Date.now() - started;
      if (current.owner !== "cli" || at >= current.expiresAt) throw new Error("Acquisition lease expired");
      current.expiresAt = at + 60_000;
    }).catch(() => clearInterval(heartbeat));
  }, 20_000);
  heartbeat.unref();
  return {
    attempts: state.attempts,
    stillOwned: async (at = Date.now()) => { const current = await read(); return current.token === state.token && current.owner === "cli" && at < current.expiresAt; },
    complete: async (nextAllowedAt, attempts, refusalRevision) => mutate((current) => { current.nextAllowedAt = nextAllowedAt; current.attempts = attempts; current.refusalRevision = refusalRevision ?? null; }),
    release: async () => {
      clearInterval(heartbeat);
      await mutate((current) => { current.owner = null; current.expiresAt = 0; }).catch(() => undefined);
    }
  };
}
export const CACHE_LOCK_NAME = "openlimiter.lock";

/** Largest JSON document this package will read into memory. */
export const MAX_JSON_FILE_BYTES = 1_048_576;

/** A lock older than this is treated as abandoned and reclaimed. */
export const LOCK_STALE_MILLISECONDS = 60_000;
const LOCK_WAIT_MILLISECONDS = 2 * LOCK_STALE_MILLISECONDS;

/** The longest pause between lock acquisition attempts. It is not a deadline. */
const LOCK_BACKOFF_CEILING_MILLISECONDS = 25;

export interface StateDirectoryOptions {
  platform?: NodeJS.Platform;
  environment?: Readonly<Record<string, string | undefined>>;
  homeDirectory?: string;
}

export function resolveStateDirectory(options: StateDirectoryOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? process.env;
  const home = options.homeDirectory ?? homedir();
  if (platform === "win32") {
    const local = environment["LOCALAPPDATA"];
    return path.join(local === undefined || local === "" ? home : local, "openlimiter");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "openlimiter");
  }
  const xdg = environment["XDG_STATE_HOME"];
  return path.join(
    xdg === undefined || xdg === "" ? path.join(home, ".local", "state") : xdg,
    "openlimiter"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

async function rejectSymlink(target: string): Promise<void> {
  try {
    const stat = await lstat(target);
    if (stat.isSymbolicLink()) throw new Error("State path is a symbolic link");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

export async function prepareStateDirectory(directory: string): Promise<void> {
  await rejectSymlink(directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await rejectSymlink(directory);
  if (process.platform !== "win32") await chmod(directory, 0o700);
}

export type JsonFileResult =
  | { ok: true; value: unknown; mtimeMs: number }
  | { ok: false; reason: "missing" | "corrupt" | "unsafe" };

/*
 * O_NOFOLLOW makes the kernel refuse a final path component that is a symbolic
 * link. Windows does not define it, so the constant collapses to zero there and
 * the identity comparison below carries the check on its own.
 */
const openFlags = constants.O_RDONLY |
  (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

/**
 * Read and parse a JSON document without a window between the safety check and
 * the read.
 *
 * The descriptor is opened first and every check runs against that descriptor,
 * so a path swapped after the open cannot redirect the bytes that come back.
 * The path is compared with the open object by device and inode, which rejects
 * a symbolic link, a junction, and a file replaced mid read.
 */
export async function readJsonFileSafely(
  file: string,
  maximumBytes = MAX_JSON_FILE_BYTES
): Promise<JsonFileResult> {
  let handle: FileHandle;
  try {
    handle = await open(file, openFlags);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "missing" };
    return { ok: false, reason: "unsafe" };
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) return { ok: false, reason: "unsafe" };
    if (opened.size > maximumBytes) return { ok: false, reason: "corrupt" };
    const linked = await lstat(file);
    if (linked.isSymbolicLink()) return { ok: false, reason: "unsafe" };
    if (linked.dev !== opened.dev || linked.ino !== opened.ino) {
      return { ok: false, reason: "unsafe" };
    }
    const text = await handle.readFile("utf8");
    try {
      return { ok: true, value: JSON.parse(text) as unknown, mtimeMs: opened.mtimeMs };
    } catch {
      return { ok: false, reason: "corrupt" };
    }
  } catch {
    return { ok: false, reason: "unsafe" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// A dangling link can look missing to open on Windows. Only absence is a default.
async function readPolicyResult(directory: string, name: string, limit?: number): Promise<JsonFileResult> {
  const file = path.join(directory, name);
  try {
    if (!(await lstat(file)).isFile()) return { ok: false, reason: "unsafe" };
  } catch (error) {
    return { ok: false, reason: errorCode(error) === "ENOENT" ? "missing" : "unsafe" };
  }
  const result = await readJsonFileSafely(file, limit);
  return !result.ok && result.reason === "missing" ? { ok: false, reason: "unsafe" } : result;
}

export async function readPolicyFile(directory: string, name: string, limit?: number): Promise<unknown> {
  const result = await readPolicyResult(directory, name, limit);
  return result.ok ? result.value : result.reason === "missing" ? undefined : null;
}

type Removals = Record<string, Record<string, number>>;

async function removedAccounts(directory: string): Promise<Removals | null> {
  const result = await readPolicyResult(directory, REMOVED_ACCOUNTS_FILE_NAME);
  if (!result.ok) return result.reason === "unsafe" ? null : {};
  const document = result.value;
  if (!isRecord(document)) return {};
  const removed: Removals = {};
  for (const [code, ids] of Object.entries(document)) {
    if (!/^[A-Z][A-Z0-9_]{0,31}$/u.test(code) || !isRecord(ids)) continue;
    const entries: Record<string, number> = {};
    for (const [id, at] of Object.entries(ids)) {
      if (!ACCOUNT_ID_PATTERN.test(id) || typeof at !== "number" || !Number.isSafeInteger(at) ||
          at < 0 || at > MAX_POLICY_TIMESTAMP) continue;
      entries[id] = at;
    }
    if (Object.keys(entries).length) removed[code] = entries;
  }
  return removed;
}

function withdrawn(removed: Removals, row: Snapshot): boolean {
  const at = row.accountId && removed[row.provider]?.[row.accountId];
  return typeof at === "number" && !(Date.parse(row.observedAt) > at);
}

/** Mirror saved_policy. A record can name a login, never a whole provider. */
function savedPolicy(document: unknown) {
  const blocked = new Set<string>();
  const paused = new Set<string>();
  const aliases = new Map<string, string>();
  const connected = new Map<string, Set<string>>();
  if (document !== undefined) {
    if (!isRecord(document) || (document["version"] !== 4 && document["version"] !== 3) ||
        !Array.isArray(document["connections"]) || document["connections"].length > 100) return null;
    const seen = new Set<string>();
    for (const record of document["connections"]) {
      if (!isRecord(record)) return null;
      const { id, provider_id, resolved_account_id, codex_account_id, pause_reason } = record;
      if (typeof id !== "string" || !ACCOUNT_ID_PATTERN.test(id) || seen.has(id) || typeof provider_id !== "string" ||
          (pause_reason != null && typeof pause_reason !== "string") ||
          (codex_account_id != null && (typeof codex_account_id !== "string" || !codex_account_id ||
            Buffer.byteLength(codex_account_id) > 512 || /\p{Cc}/u.test(codex_account_id)))) return null;
      seen.add(id);
      const provider = PROVIDER_CODES.find(code => code === provider_id.toUpperCase());
      if (!provider || provider === "MANUAL") continue;
      const codex = provider === "CODEX" && typeof codex_account_id === "string"
        ? opaqueAccountId(provider, codex_account_id) : undefined;
      if (resolved_account_id != null && (typeof resolved_account_id !== "string" ||
          provider === "OPENROUTER" || resolved_account_id.slice(0, -24) !== provider.toLowerCase().replaceAll("_", "-") + "-" ||
          !/^[a-f0-9]{24}$/u.test(resolved_account_id.slice(-24)) ||
          (codex !== undefined && resolved_account_id !== codex))) return null;
      const login = resolved_account_id ?? codex ?? id;
      const key = collectionIdentity(provider, id);
      if (login !== id) aliases.set(key, login);
      const ids = connected.get(provider) ?? new Set<string>();
      if (pause_reason == null) {
        ids.add(login);
      } else if (pause_reason === "paused_by_user") {
        blocked.add(key);
        blocked.add(collectionIdentity(provider, login));
      } else {
        paused.add(collectionIdentity(provider, login));
      }
      // An unresolved record still needs evidence for other logins while paused.
      if (ids.size || (login === id && provider !== "OPENROUTER")) connected.set(provider, ids);
    }
  }
  return { aliases, connected, paused, blocked };
}

export async function readSavedAccounts(directory: string, knownRemovals?: Removals) {
  const [document, removed] = await Promise.all([
    readPolicyFile(directory, "connections.json"), knownRemovals ?? removedAccounts(directory)
  ]);
  if (!removed) return null;
  // A bad connection list stops uploads. Local display still honours removals.
  const policy = savedPolicy(document);
  function resolve<T extends Snapshot | CacheSuppression>(row: T): T {
    const accountId = policy?.aliases.get(collectionIdentity(row.provider, row.accountId));
    return accountId ? { ...row, accountId } : row;
  }
  const readings = (rows: readonly Snapshot[], additions: readonly Snapshot[] = []): Snapshot[] => {
    const visible = (row: Snapshot) => !withdrawn(removed, row) && !policy?.blocked.has(collectionIdentity(row.provider, row.accountId));
    if (!policy?.aliases.size && !additions.length) return rows.filter(visible);
    return mergeSnapshots([], [...rows, ...additions].filter(visible).map(resolve).filter(visible));
  };
  return { policy, readings, resolve };
}

export type CacheReadResult =
  | {
      ok: true;
      /** The rows a surface may use: suppressed identities are already gone. */
      snapshots: Snapshot[];
      /** Rows that failed validation and were dropped. */
      dropped: number;
      /** Rows dropped because a drift suppression covers them. */
      suppressed: number;
      /** The standing suppressions, for a writer that has to preserve them. */
      suppressions: CacheSuppression[];
    }
  | { ok: false; reason: "missing" | "corrupt" | "unsafe" };

/**
 * Read the snapshot cache.
 *
 * A row that fails validation is dropped and counted. The surviving rows are
 * still returned, because one bad row is not a reason to forget every other
 * provider. No value is ever repaired or invented.
 *
 * The rows that come back have already had drift suppressions applied, so
 * there is no way for a caller to obtain the raw list and forget to filter it.
 * That matters more than it looks: `buildAdvice` and every surface downstream
 * of it read through here, which is what makes a drifted provider go unknown
 * on the statusline, in the agent context and on the dashboard at the same
 * instant rather than only on a connection card.
 *
 * A suppression list that cannot be believed empties the whole document. See
 * `readSuppressions`: the failure direction has to be unknown, because the
 * alternative is showing a number the cache itself was trying to withdraw.
 *
 * Claude rows pass `claudeRowCounts` for the switch read at this call, the
 * newest observation of an identity winning across the two files, and a
 * Claude drift suppression is ignored: a failed Claude read is a flag on its
 * ACQUISITION row, never a withdrawal.
 */
export async function readSnapshotCache(
  directory = resolveStateDirectory(),
  /* The switch as a caller already read it, so one render filters every
     input with one value; read here when not given. */
  selected?: boolean,
  // Host input is part of this read, even if the later cache write fails.
  incoming: readonly Snapshot[] = [],
  now = Date.now()
): Promise<CacheReadResult> {
  try {
    await rejectSymlink(directory);
  } catch {
    return { ok: false, reason: "unsafe" };
  }
  const [pollOn, { main, extra, state }, authoritative, saved] = await Promise.all([
    selected ?? readClaudePoll(directory),
    readParts(directory),
    readPart(directory, AUTHORITATIVE_CACHE_FILE_NAME),
    readSavedAccounts(directory)
  ]);
  if (!saved) return { ok: false, reason: "unsafe" };
  const failure = cacheFailure(main, extra);
  const unreadable = main.reason !== undefined && main.reason !== "missing";
  if (failure && !main.blocked && !extra.blocked && !incoming.length && (unreadable || authoritative.reason)) {
    if (failure.reason === "missing" && authoritative.reason) return { ok: false, reason: authoritative.reason };
    return failure;
  }
  const counts = (row: Snapshot) => claudeRowCounts(row, pollOn);
  const primary = state.snapshots.filter(counts);
  // A bad suppression list withdraws only its own document, including poll rows.
  // What the host sent in this very call is still drawn.
  const additions = [...(unreadable ? [] : authoritative.state.snapshots), ...incoming].filter(counts);
  // A desktop login follows the current spec even if an older build stamped the file.
  const rows = retainSnapshots(saved.readings(primary, additions), now).map(row =>
    row.writer === "desktop" && !legacy(row) ? withPolicyFreshness(row) : row);
  const suppressions = state.suppressions.map(saved.resolve);
  const snapshots = visibleSnapshots({
    snapshots: rows,
    suppressions: suppressions.filter((entry) => entry.provider !== "CLAUDE")
  });
  return {
    ok: true, snapshots, suppressions,
    dropped: main.dropped + extra.dropped + authoritative.dropped,
    suppressed: rows.length - snapshots.length + main.blocked + extra.blocked
  };
}

type OpaqueEntry = Record<string, unknown> & { provider: string };
interface CachePart {
  state: CacheState;
  opaqueRows: OpaqueEntry[];
  opaqueSuppressions: OpaqueEntry[];
  dropped: number;
  blocked: number;
  reason?: "missing" | "corrupt" | "unsafe";
}

function legacy(entry: { provider: string }): boolean {
  return LEGACY_PROVIDER_CODES.includes(entry.provider);
}

// Check the bounded envelope only. Fields from a later reader stay untouched.
function opaque(entry: unknown, stamp: "observedAt" | "suppressedAt"): entry is OpaqueEntry {
  if (!isRecord(entry)) return false;
  const provider = entry["provider"];
  const account = entry["accountId"];
  const at = entry[stamp];
  if (typeof provider !== "string" || !/^[A-Z][A-Z0-9_]{0,31}$/u.test(provider) ||
      PROVIDER_CODES.some(code => code === provider) ||
      (account !== undefined && (typeof account !== "string" || !ACCOUNT_ID_PATTERN.test(account))) ||
      typeof at !== "string" || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at) return false;
  const value = entry["value"];
  if (stamp === "observedAt" && (typeof entry["meter"] !== "string" ||
      !/^[A-Z][A-Z0-9_]{0,31}$/u.test(entry["meter"]) || typeof value !== "number" ||
      !Number.isFinite(value) || value < 0 || value > (entry["unit"] === "PERCENT" ? 100 : 1_000_000_000_000))) return false;
  if (stamp === "suppressedAt" && entry["reason"] !== "drift") return false;
  try {
    return Buffer.byteLength(canonicalJson(entry)) <= 16_384;
  } catch {
    return false;
  }
}

async function readPart(directory: string, name: string): Promise<CachePart> {
  const empty: CachePart = {
    state: { snapshots: [], suppressions: [] }, opaqueRows: [], opaqueSuppressions: [],
    dropped: 0, blocked: 0
  };
  const file = path.join(directory, name);
  if (name === PROVIDER_CACHE_FILE_NAME) {
    // Discover a file a different process may have just added, without opening an absent one.
    try {
      if (!(await lstat(file)).isFile()) return { ...empty, reason: "unsafe" };
    } catch (error) {
      return { ...empty, reason: errorCode(error) === "ENOENT" ? "missing" : "unsafe" };
    }
  }
  const document = await readJsonFileSafely(file);
  if (!document.ok) return { ...empty, reason: document.reason };
  const invalid = { ...empty, reason: "corrupt" } as const;
  if (!isRecord(document.value)) return invalid;
  const { snapshots: raw, version, suppressions } = document.value;
  if (!Array.isArray(raw) || raw.length > MAX_CACHE_ENTRIES ||
      (version !== undefined && version !== 1 && version !== 2 && version !== CACHE_DOCUMENT_VERSION)) return invalid;
  const rows = migrateLegacyMeterIdentities(raw, version);
  const snapshots: Snapshot[] = [];
  const opaqueRows: OpaqueEntry[] = [];
  for (const entry of rows) {
    const row = normalizeMeter(entry);
    if (row) snapshots.push(row);
    else if (opaque(entry, "observedAt")) opaqueRows.push(entry);
  }
  const opaqueSuppressions: OpaqueEntry[] = [];
  if (Array.isArray(suppressions) && suppressions.length > MAX_CACHE_ENTRIES) return invalid;
  const read = readSuppressions(Array.isArray(suppressions) ? suppressions.filter(entry => {
    if (!opaque(entry, "suppressedAt")) return true;
    opaqueSuppressions.push(entry);
    return false;
  }) : suppressions);
  if (!read.ok) return { ...invalid, blocked: snapshots.length };
  // Never let a misplaced row in the extra file shadow a legacy provider.
  if (name === PROVIDER_CACHE_FILE_NAME && (snapshots.some(legacy) || read.suppressions.some(legacy))) return invalid;
  return {
    state: { snapshots, suppressions: read.suppressions }, opaqueRows, opaqueSuppressions,
    dropped: raw.length - snapshots.length - opaqueRows.length, blocked: 0
  };
}

// An interrupted migration can leave the exact same entry in both files.
function combine<T extends { provider: string }>(main: readonly T[], extra: readonly T[]): T[] {
  if (!extra.length || main.every(legacy)) return [...main, ...extra];
  // The desktop may already have restamped the extra copy with its spec expiry.
  const key = (row: T) => canonicalJson("expiresAt" in row && PROVIDER_CODES.some(code => code === row.provider)
    ? { ...row, expiresAt: null } : row);
  const moved = new Set(extra.map(key));
  return [...main.filter(row => legacy(row) || !moved.has(key(row))), ...extra];
}

async function readParts(directory: string) {
  const [main, extra] = await Promise.all([
    readPart(directory, CACHE_FILE_NAME), readPart(directory, PROVIDER_CACHE_FILE_NAME)
  ]);
  const state = {
    snapshots: combine(main.state.snapshots, extra.state.snapshots),
    suppressions: combine(main.state.suppressions, extra.state.suppressions)
  };
  return {
    main, extra, state,
    opaqueRows: combine(main.opaqueRows, extra.opaqueRows),
    opaqueSuppressions: combine(main.opaqueSuppressions, extra.opaqueSuppressions)
  };
}

function cacheFailure(main: CachePart, extra: CachePart) {
  if (!main.reason || !extra.reason) return null;
  return { ok: false, reason: main.reason === "missing" ? extra.reason : main.reason } as const;
}

/** Writers see suppressed rows, but never entries this build cannot interpret. */
export async function readCacheState(
  directory = resolveStateDirectory(),
  fileName = CACHE_FILE_NAME
): Promise<{ ok: true; state: CacheState } | { ok: false; reason: "missing" | "corrupt" | "unsafe" }> {
  try {
    await rejectSymlink(directory);
  } catch {
    return { ok: false, reason: "unsafe" };
  }
  if (fileName !== CACHE_FILE_NAME) {
    const part = await readPart(directory, fileName);
    return part.reason ? { ok: false, reason: part.reason } : { ok: true, state: part.state };
  }
  const { main, extra, state } = await readParts(directory);
  return cacheFailure(main, extra) ?? { ok: true, state };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function backoffMilliseconds(attempt: number): number {
  const growth = Math.min(4 + attempt * 2, LOCK_BACKOFF_CEILING_MILLISECONDS);
  return growth + Math.floor(Math.random() * 5);
}

const RENAME_ATTEMPT_LIMIT = 12;
const transientRenameCodes = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Replace a file, retrying the transient failures Windows reports.
 *
 * Windows refuses to replace a destination that another process has open for a
 * moment, which a reader or a virus scanner can cause at any time. The failure
 * clears on its own, so a bounded retry is the difference between a durable
 * write and a lost one. Every other failure is raised immediately.
 */
async function renameWithRetry(from: string, to: string, owned?: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    if (owned && !await owned()) throw new LostLockError();
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (
        attempt >= RENAME_ATTEMPT_LIMIT ||
        code === undefined ||
        !transientRenameCodes.has(code)
      ) throw error;
      await delay(backoffMilliseconds(attempt));
    }
  }
}

/**
 * Write a file so that a reader sees either the previous content or the new
 * content, never a partial write.
 *
 * The payload is flushed to stable storage before the rename, so a crash right
 * after the rename cannot leave an empty file behind.
 */
export async function writeFileAtomically(
  target: string,
  contents: string,
  owned?: () => Promise<boolean>
): Promise<void> {
  const tempPath = target + "." + process.pid + "." + randomUUID() + ".tmp";
  try {
    const temporary = await open(tempPath, "wx", 0o600);
    try {
      await temporary.writeFile(contents, "utf8");
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    if (process.platform !== "win32") await chmod(tempPath, 0o600);
    await renameWithRetry(tempPath, target, owned);
    if (process.platform !== "win32") await chmod(target, 0o600);
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}

/**
 * Decide whether an existing lock has been abandoned and remove it if so.
 *
 * The owner stamp inside the lock is the primary signal. An empty or unreadable
 * lock falls back to the file modification time, which covers the short window
 * between creating the lock and writing the stamp into it.
 */
interface LockOwner {
  readonly pid: number;
  readonly startedAt: number;
  readonly token: string;
}

async function processIsAlive(pid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

/** The stamp inside a lock, or null while there is none to read. */
async function readLockOwner(lockPath: string): Promise<LockOwner | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(lockPath, "owner.json"), "utf8"));
    return isRecord(parsed) &&
        Number.isSafeInteger(parsed["pid"]) &&
        typeof parsed["startedAt"] === "number" &&
        Number.isFinite(parsed["startedAt"]) &&
        typeof parsed["token"] === "string"
      ? parsed as unknown as LockOwner
      : null;
  } catch {
    return null;
  }
}

async function reclaimStaleLock(lockPath: string): Promise<boolean> {
  let stat;
  try {
    stat = await lstat(lockPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe state lock");
  /* A process can die between mkdir and the owner write. The directory mtime
     is the only honest signal until the owner stamp exists. */
  const owner = await readLockOwner(lockPath);
  const now = Date.now();
  const stale = owner === null
    ? now - stat.mtimeMs >= LOCK_STALE_MILLISECONDS
    : now - owner.startedAt >= LOCK_STALE_MILLISECONDS ||
      !(await processIsAlive(owner.pid));
  return stale && await removeObservedLock(lockPath, owner?.token);
}

async function removeObservedLock(lockPath: string, token: string | undefined): Promise<boolean> {
  const displaced = lockPath + ".reclaim." + randomUUID();
  try {
    await renameWithRetry(lockPath, displaced);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    return false;
  }
  const same = token === undefined
    ? !await lockPathExists(path.join(displaced, "owner.json")).catch(() => true)
    : await lockOwned(displaced, token);
  if (same) {
    await rm(displaced, { recursive: true, force: true });
  } else if (!await lockPathExists(lockPath)) {
    // A live owner took the name between observation and rename.
    await rename(displaced, lockPath).catch(() => undefined);
  }
  return same;
}

const transientLockCodes = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

async function lockPathExists(lockPath: string): Promise<boolean> {
  try {
    await lstat(lockPath);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function acquireLock(
  lockPath: string,
  deadline: number,
  wait: boolean
): Promise<{ token: string }> {
  // Ordinary writers wait for a live owner. A prompt can skip its write.
  for (let attempt = 0; ; attempt += 1) {
    if (performance.now() >= deadline) throw new Error("Cache lock is busy");
    try {
      await mkdir(lockPath, { mode: 0o700 });
      const token = randomUUID();
      const owner: LockOwner = { pid: process.pid, startedAt: Date.now(), token };
      try {
        await writeFileAtomically(path.join(lockPath, "owner.json"), canonicalJson(owner));
        return { token };
      } catch (error) {
        await rmdir(lockPath).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      const code = errorCode(error);
      /* A lock that was there a moment ago and is gone now was let go of. Any
         other refusal with no lock in place is a folder that takes no writes. */
      if (
        code === undefined ||
        !transientLockCodes.has(code) ||
        (code !== "EEXIST" && !(await lockPathExists(lockPath)))
      ) throw error;
      if (!(await reclaimStaleLock(lockPath))) {
        if (!wait) throw error;
        await delay(backoffMilliseconds(attempt));
      }
    }
  }
}

/* Whether the lock still names this holder. One held past
   LOCK_STALE_MILLISECONDS is reclaimed even from a live owner. */
async function lockOwned(lockPath: string, token: string): Promise<boolean> {
  return (await readLockOwner(lockPath))?.token === token;
}

/* Nobody reclaims a young lock from a live owner, so it is deleted in place.
   Moving it aside first would fail on Windows for as long as a waiter or a
   virus scanner has the stamp open, and leave the lock behind. */
async function releaseLock(lockPath: string, token: string): Promise<void> {
  const owner = await readLockOwner(lockPath);
  if (owner?.token !== token) return;
  await (Date.now() - owner.startedAt < LOCK_STALE_MILLISECONDS / 2
    ? rm(lockPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 })
    : removeObservedLock(lockPath, token)
  ).catch(() => undefined);
}

function rejectOutOfBounds(snapshots: readonly Snapshot[]): void {
  if (snapshots.length > MAX_CACHE_ENTRIES) {
    const main = snapshots.filter(legacy).length;
    if (main > MAX_CACHE_ENTRIES || snapshots.length - main > MAX_CACHE_ENTRIES) throw new Error("Snapshot bounds rejected");
  }
  if (
    snapshots.some(
      (snapshot) => normalizeMeter(snapshot as unknown as RawMeter) === null
    )
  ) throw new Error("Snapshot bounds rejected");
}

/* Writers in this process take FIFO turns before competing for the filesystem
   lock. Other processes still use the same lock, while one busy provider can
   no longer make an earlier local waiter lose a bounded polling race. */
const processLockQueues = new Map<string, Promise<void>>();

/**
 * Run one cache mutation while holding the single cache lock.
 *
 * Readers never take this lock. They rely on the atomic replacement below, so
 * the lock exists only to keep two writers from interleaving. `owned` says
 * whether the lock still names this holder, for an action that must not write
 * once another writer reclaimed it.
 */
export async function withStateLock<Result>(
  directory: string,
  action: (owned: () => Promise<boolean>) => Promise<Result>,
  wait = true
): Promise<Result> {
  const absoluteDirectory = path.resolve(directory);
  const queueKey = process.platform === "win32"
    ? absoluteDirectory.toLowerCase()
    : absoluteDirectory;
  const previousTurn = processLockQueues.get(queueKey);
  if (!wait && previousTurn !== undefined) throw new Error("Busy state lock");
  let finishTurn: () => void = () => undefined;
  const currentTurn = new Promise<void>((resolve) => {
    finishTurn = resolve;
  });
  // A timed out waiter must not let the next one jump the queue.
  const tail = previousTurn?.then(() => currentTurn) ?? currentTurn;
  processLockQueues.set(queueKey, tail);
  void tail.then(() => {
    if (processLockQueues.get(queueKey) === tail) processLockQueues.delete(queueKey);
  });
  const deadline = performance.now() + LOCK_WAIT_MILLISECONDS;
  try {
    if (previousTurn !== undefined) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Cache lock is busy")), LOCK_WAIT_MILLISECONDS);
        void previousTurn.then(() => { clearTimeout(timer); resolve(); });
      });
    }
    await prepareStateDirectory(absoluteDirectory);
    const lockPath = path.join(absoluteDirectory, CACHE_LOCK_NAME);
    await rejectSymlink(lockPath);
    const { token } = await acquireLock(lockPath, deadline, wait);
    try {
      return await action(() => lockOwned(lockPath, token));
    } finally {
      await releaseLock(lockPath, token);
    }
  } finally {
    finishTurn();
  }
}

class LostLockError extends Error {
  constructor() { super("The state lock passed to another writer"); }
}

// A reclaimed writer must read the successor's files before writing again.
async function withOwnedLock<T>(directory: string, action: (owned: () => Promise<boolean>) => Promise<T>, wait = true): Promise<T> {
  try {
    return await withStateLock(directory, action, wait);
  } catch (error) {
    if (!(error instanceof LostLockError)) throw error;
    return await withStateLock(directory, action, wait);
  }
}

interface CacheWrite {
  owned: () => Promise<boolean>;
  removed: Removals;
  remaining: Set<string>;
}

async function withCacheLock<T>(directory: string, action: (write: CacheWrite) => Promise<T>, wait = true): Promise<T> {
  const write = async (owned: () => Promise<boolean>) => {
    const removed = await removedAccounts(directory);
    if (!removed) throw new Error("Unreadable account removals");
    const remaining = new Set(Object.keys(removed).length ? [CACHE_FILE_NAME, PROVIDER_CACHE_FILE_NAME, AUTHORITATIVE_CACHE_FILE_NAME] : []);
    const turn = { owned, removed, remaining };
    const result = await action(turn);
    // A disconnect can leave a locked file behind. Finish the other parts
    // on the next write, even when this provider wrote only one file.
    for (const name of remaining) {
      const part = await readPart(directory, name);
      if (!part.reason) await writePart(turn, path.join(directory, name), part, part.state, part.opaqueRows, part.opaqueSuppressions);
    }
    return result;
  };
  return withOwnedLock(directory, write, wait);
}

/**
 * Document version of the snapshot cache.
 *
 * It stayed at 1 through `accountId` and `provenance`, because both were
 * optional fields an old reader could ignore without being wrong.
 *
 * Version 2 is the first change that fails that test. A `suppressions` array is
 * an instruction to DISTRUST rows that are still present in the document, so a
 * reader that ignores it does not miss a nicety, it shows a number the writer
 * was withdrawing. That is a misread rather than an omission, which is exactly
 * what the version number is for.
 *
 * A version 1 document is still read, and read correctly: it has no
 * suppressions, which is true of it.
 *
 * Version 3 removes the ambiguous OpenRouter CREDITS identity. Old readers
 * wrote either a key allowance or an account balance under that one code, so
 * migration drops the row instead of guessing which scope it represented.
 */
export const CACHE_DOCUMENT_VERSION = 3;

function migrateLegacyMeterIdentities(
  snapshots: readonly unknown[],
  version: unknown,
): unknown[] {
  if (version === CACHE_DOCUMENT_VERSION) return [...snapshots];
  return snapshots.filter((value) => {
    if (!isRecord(value)) return true;
    const retiredAntigravity = version === 2 && value["provider"] === "ANTIGRAVITY";
    const ambiguousOpenRouter = value["provider"] === "OPENROUTER" && value["meter"] === "CREDITS";
    return !retiredAntigravity && !ambiguousOpenRouter;
  });
}

async function writePart(
  { owned, removed, remaining }: CacheWrite,
  file: string, before: CachePart, state: CacheState,
  opaqueRows: OpaqueEntry[], opaqueSuppressions: OpaqueEntry[], force = false
): Promise<boolean> {
  remaining.delete(path.basename(file));
  if (Object.keys(removed).length) {
    state = { ...state, snapshots: state.snapshots.filter(row => !withdrawn(removed, row)) };
  }
  const same = (a: OpaqueEntry[], b: OpaqueEntry[]) => a.length === b.length && a.every((row, i) => row === b[i]);
  if (!force && before.reason !== "corrupt" && canonicalJson(state) === canonicalJson(before.state) &&
      same(opaqueRows, before.opaqueRows) && same(opaqueSuppressions, before.opaqueSuppressions)) return false;
  // Readings come back on the next read, so a torn document is replaced. A link never is.
  if (before.reason === "unsafe") throw new Error("Unreadable snapshot cache");
  const snapshots = [...state.snapshots, ...opaqueRows];
  const suppressions = [...state.suppressions, ...opaqueSuppressions];
  if (snapshots.length > MAX_CACHE_ENTRIES || suppressions.length > MAX_CACHE_ENTRIES) {
    throw new Error("Snapshot bounds rejected");
  }
  await rejectSymlink(file);
  if (path.basename(file) === PROVIDER_CACHE_FILE_NAME && !snapshots.length && !suppressions.length) {
    if (!await owned()) throw new LostLockError();
    await unlink(file);
    return true;
  }
  const contents = canonicalJson({
    snapshots, ...(suppressions.length ? { suppressions } : {}), version: CACHE_DOCUMENT_VERSION
  });
  if (Buffer.byteLength(contents) > MAX_JSON_FILE_BYTES) throw new Error("Snapshot bounds rejected");
  await writeFileAtomically(file, contents, owned);
  return true;
}

type CacheParts = Awaited<ReturnType<typeof readParts>>;

function partition(state: CacheState, main: boolean): CacheState {
  return {
    snapshots: state.snapshots.filter(row => legacy(row) === main),
    suppressions: state.suppressions.filter(row => legacy(row) === main)
  };
}

function foldReport(state: CacheState, report: CollectionReport): CacheState {
  const now = Date.parse(report.observedAt);
  if (!Number.isFinite(now)) return state;
  const changed = applyCollectionReport(partition(state, legacy(report)), report);
  const other = partition(state, !legacy(report));
  return {
    snapshots: [...changed.snapshots, ...retainSnapshots(other.snapshots, now)],
    suppressions: [...changed.suppressions, ...other.suppressions]
  };
}

// Move misplaced rows to safety before rewriting the file an old writer opens.
// Each provider and its suppressions move in one atomic replacement.
async function replaceCache(
  owned: CacheWrite,
  directory: string, { main, extra, opaqueRows, opaqueSuppressions }: CacheParts, state: CacheState, now?: number, reset = false
): Promise<boolean> {
  const retained = reset ? [] : opaqueRows.filter(row =>
    now === undefined || !Number.isFinite(now) || Date.parse(String(row["observedAt"])) >= now - RETENTION_MILLISECONDS);
  const changed = await writePart(owned, path.join(directory, PROVIDER_CACHE_FILE_NAME), extra,
    partition(state, false), retained, reset ? [] : opaqueSuppressions);
  return await writePart(owned, path.join(directory, CACHE_FILE_NAME), main, partition(state, true),
    [], [], reset && main.reason === "missing") || changed;
}

/**
 * Replace the snapshot cache.
 *
 * Every snapshot is revalidated before anything touches the disk, the payload
 * is flushed to stable storage before the rename, and the lock carries an owner
 * stamp so a writer that died cannot freeze the cache forever.
 */
export async function writeSnapshotCache(
  snapshots: readonly Snapshot[],
  directory = resolveStateDirectory()
): Promise<void> {
  rejectOutOfBounds(snapshots);
  await withCacheLock(directory, async (owned) => {
    await replaceCache(owned, directory, await readParts(directory), { snapshots, suppressions: [] }, undefined, snapshots.length === 0);
  });
}

/** One account's weekly set a successful poll read in full, and when. */
export interface WeeklySet {
  readonly provider: ProviderCode;
  readonly accountId: string | undefined;
  readonly observedAt: string;
}

/** Poll owned rows live apart from the statusline cache so legacy runtimes can
 * never overwrite a weekly usage value.
 *
 * With a weekly set, the account's weeklies the poll did not report and
 * observed no later than it are removed first, so a bucket the endpoint stops
 * reporting leaves; another account and a newer observation stay. Rust twin:
 * cache_write.rs replace_authoritative_rows. */
export async function mergeAuthoritativeSnapshotCache(
  incoming: readonly Snapshot[],
  directory = resolveStateDirectory(),
  now?: string,
  weeklySet?: WeeklySet,
): Promise<Snapshot[]> {
  rejectOutOfBounds(incoming);
  return withCacheLock(directory, async (owned) => {
    const cached = await readPart(directory, AUTHORITATIVE_CACHE_FILE_NAME);
    // Older poll writers also normalise their own file against the frozen registry.
    const shared = [...incoming, ...cached.state.snapshots].some(row => !legacy(row)) || (weeklySet && !legacy(weeklySet))
      ? await readParts(directory) : undefined;
    const reported = new Set(incoming.map(snapshotIdentity));
    const previousRows = [...cached.state.snapshots, ...(shared?.extra.state.snapshots ?? [])];
    const existing = previousRows.filter((row) => weeklySet === undefined ||
      !(row.provider === weeklySet.provider && row.accountId === weeklySet.accountId &&
        row.meter.startsWith("SEVEN_DAY") && !reported.has(snapshotIdentity(row)) &&
        Date.parse(row.observedAt) <= Date.parse(weeklySet.observedAt)));
    const byIdentity = new Map(existing.map((row) => [snapshotIdentity(row), row]));
    for (const row of incoming) {
      const previous = byIdentity.get(snapshotIdentity(row));
      if (previous === undefined || Date.parse(row.observedAt) >= Date.parse(previous.observedAt)) {
        byIdentity.set(snapshotIdentity(row), row);
      }
    }
    const retentionNow = now === undefined
      ? incoming
        .map((row) => Date.parse(row.observedAt))
        .filter(Number.isFinite)
        .reduce((latest, observed) => Math.max(latest, observed), 0)
      : Date.parse(now);
    const rows = retainSnapshots([...byIdentity.values()], retentionNow);
    rejectOutOfBounds(rows);
    if (shared) {
      await replaceCache(owned, directory, shared, {
        snapshots: [...shared.main.state.snapshots, ...rows.filter(row => !legacy(row))],
        suppressions: shared.state.suppressions
      }, retentionNow);
    }
    await writePart(owned, path.join(directory, AUTHORITATIVE_CACHE_FILE_NAME), cached,
      { snapshots: rows.filter(legacy), suppressions: cached.state.suppressions }, cached.opaqueRows, cached.opaqueSuppressions);
    return rows;
  });
}

export interface CacheMergeResult {
  merged: Snapshot[];
  written: boolean;
}

/**
 * Write one acquired report the way the command line's refresh does. A
 * Claude poll's session and weeklies go to the authoritative file, where a
 * legacy status line payload cannot overwrite them, and a read that stated
 * the whole weekly set removes a weekly it no longer reports (a partial read
 * deletes nothing). Every other row folds into the main file beside the rows
 * other sources wrote. Rust twin: native_snapshot.rs write_report_with.
 */
export async function persistAcquiredReport(
  report: Extract<CollectionReport, { ok: true }>,
  directory = resolveStateDirectory(),
  now: string = report.observedAt
): Promise<void> {
  const pollRows = report.snapshots.filter((row) =>
    row.provider === "CLAUDE" && (row.meter === "FIVE_HOUR" || row.meter.startsWith("SEVEN_DAY")));
  if (report.provider === "CLAUDE") {
    await mergeAuthoritativeSnapshotCache(pollRows, directory, now,
      report.complete === true
        ? { provider: "CLAUDE", accountId: report.accountId, observedAt: report.observedAt }
        : undefined);
  }
  await mergeAcquiredSnapshots({
    ...report,
    snapshots: report.snapshots.filter((row) => !pollRows.includes(row))
  }, directory);
}

/**
 * Fold fresh snapshots into the cache under the lock.
 *
 * Reading, merging, and writing all happen inside one lock, so two writers that
 * observe different providers cannot silently drop each other's rows. An
 * unchanged result skips the write entirely, which keeps a statusline that
 * renders on every keystroke from churning the disk.
 */
export async function mergeSnapshotCache(
  incoming: readonly Snapshot[],
  directory = resolveStateDirectory(),
  now = Date.now(),
  mode: "normal" | "statusline" = "normal",
  manualStillCurrent?: () => Promise<boolean>
): Promise<CacheMergeResult> {
  rejectOutOfBounds(incoming);
  return await withCacheLock(directory, async (owned) => {
    const saved = await readSavedAccounts(directory, owned.removed);
    const visible = (state: CacheState) => saved ? visibleSnapshots({
      snapshots: saved.readings(state.snapshots),
      suppressions: state.suppressions.filter(s => s.provider !== "CLAUDE").map(saved.resolve)
    }) : [];
    // A prompt only updates the host's file. Leave retention and moving
    // misplaced rows to maintenance, and never queue behind another writer.
    if (mode === "statusline" && incoming.every(legacy)) {
      const main = await readPart(directory, CACHE_FILE_NAME);
      // A damaged file takes the ordinary path below, which repairs it.
      if (!main.reason || main.reason === "missing") {
        const state = { ...main.state, snapshots: mergeSnapshots(main.state.snapshots, incoming) };
        const written = await writePart(owned, path.join(directory, CACHE_FILE_NAME), main, state, main.opaqueRows, main.opaqueSuppressions);
        return { written, merged: visible(state) };
      }
    }
    const cached = await readParts(directory);
    const { snapshots, suppressions } = cached.state;
    // A legacy refresh stamp looks just like an edit. Only the current
    // document can correct it, and a superseded read must not win even a tie.
    const manual = (row: Snapshot) => row.provider === "MANUAL" && row.provenance?.sourceKind === "manual_document";
    let previous = snapshots;
    let next = incoming;
    if (manualStillCurrent && incoming.some(manual)) {
      if (await manualStillCurrent()) {
        const edited = new Set(incoming.filter(manual).map(snapshotIdentity));
        previous = snapshots.filter(row => !manual(row) || !edited.has(snapshotIdentity(row)));
      } else {
        next = incoming.filter(row => !manual(row));
      }
    }
    const merged = retainSnapshots(mergeSnapshots(previous, next), now);
    rejectOutOfBounds(merged);
    const written = await replaceCache(owned, directory, cached, { snapshots: merged, suppressions }, now);
    return { merged: visible({ snapshots: merged, suppressions }), written };
  }, mode !== "statusline");
}

/**
 * Fold rows this machine just acquired into the cache, without ever losing a
 * newer row somebody else wrote.
 *
 * The problem this exists for: two PROCESSES write this cache, the desktop tray
 * and this command line tool, and a lock held by one of them means nothing to
 * the other. A plain collection report replaces every row for its identity,
 * which is correct when the writer owns the provider and destructive when a
 * desktop wrote a fresher row for the same identity a moment ago.
 *
 * So the decision is made INSIDE the cache lock, which both processes do share,
 * and it is made per row: the newer `observedAt` wins, and on a tie the row
 * already in the cache wins. Ties go to the incumbent because the only way to
 * get one is two writers reading the same instant, and in that case the row
 * that is already visible should not flicker.
 *
 * When nothing was deferred this behaves exactly like a collection report, so a
 * provider that stops reporting a window still loses that row. When something
 * was deferred the write becomes a merge instead, because dropping the rows for
 * an identity we did not fully win would delete the very rows we deferred to.
 */
export async function mergeAcquiredSnapshots(
  report: Extract<CollectionReport, { ok: true }>,
  directory = resolveStateDirectory()
): Promise<{ written: boolean; taken: number; deferred: number }> {
  rejectOutOfBounds(report.snapshots);
  return await withCacheLock(directory, async (owned) => {
    const cached = await readParts(directory);
    const stored = cached.state;
    const now = Date.parse(report.observedAt);
    /* This read clears its own older failure flag, and clearing it is a
       change worth writing even when it is the only one. */
    const before: CacheState = { ...stored, snapshots: stored.snapshots.filter((row) => !(row.provider === report.provider && row.accountId === report.accountId && row.meter === "ACQUISITION" && row.availability !== undefined && row.observedAt <= report.observedAt)) };
    const held = new Map(
      before.snapshots.map((snapshot) => [snapshotIdentity(snapshot), snapshot])
    );
    const taken: Snapshot[] = [];
    let deferred = 0;
    for (const incoming of report.snapshots) {
      const existing = held.get(snapshotIdentity(incoming));
      const existingAt = existing === undefined
        ? null
        : Date.parse(existing.observedAt);
      const incomingAt = Date.parse(incoming.observedAt);
      const loses = existing !== undefined &&
        Number.isFinite(existingAt) &&
        Number.isFinite(incomingAt) &&
        (existingAt as number) >= incomingAt;
      if (loses) {
        deferred += 1;
        continue;
      }
      taken.push(incoming);
    }
    /*
     * The authoritative replace drops every row for this identity before it
     * merges, which is right when this process owns them all and destructive
     * when it does not. A round that reports FEWER windows than last time would
     * otherwise delete another writer's row for a window it simply did not
     * report, which is how the desktop's five hour Codex row disappeared the
     * first time this was written. So a row belonging to this identity that
     * nobody in this round reported and that this tool did not write is enough
     * on its own to make the write a merge.
     */
    const incomingIdentities = new Set(
      report.snapshots.map((snapshot) => snapshotIdentity(snapshot))
    );
    /* A Claude poll read replaces only the account's own remote_api rows and
       its ACQUISITION flag recorded no later than the read; a later flag or
       read and every other source's row stay, whatever writer stamped them.
       Its session and weeklies went to the authoritative file. Rust twin:
       native_snapshot.rs fold_read; both prove claude-poll-vectors.json `commit`. */
    if (report.provider === "CLAUDE") {
      const readAt = Date.parse(report.observedAt);
      const replaced = (row: Snapshot) => snapshotBelongsTo(row, "CLAUDE", report.accountId) &&
        (row.meter === "ACQUISITION" || row.provenance?.sourceKind === "remote_api") &&
        Date.parse(row.observedAt) <= readAt && !incomingIdentities.has(snapshotIdentity(row));
      const merged = retainSnapshots(mergeSnapshots(stored.snapshots.filter((row) => !replaced(row)), taken), readAt);
      const suppressions = stored.suppressions.filter((entry) =>
        !(entry.provider === "CLAUDE" && entry.accountId === report.accountId && Date.parse(entry.suppressedAt) < readAt));
      rejectOutOfBounds(merged);
      const written = await replaceCache(owned, directory, cached, { snapshots: merged, suppressions }, now);
      return { written, taken: taken.length, deferred };
    }
    const foreign = before.snapshots.filter(
      (snapshot) =>
        snapshotBelongsTo(snapshot, report.provider, report.accountId) &&
        snapshot.writer !== "cli" &&
        !incomingIdentities.has(snapshotIdentity(snapshot))
    ).length;
    if (deferred === 0 && foreign === 0) {
      const after = foldReport(before, report);
      rejectOutOfBounds(after.snapshots);
      const written = await replaceCache(owned, directory, cached, after, now);
      return { written, taken: taken.length, deferred };
    }
    const merged = retainSnapshots(mergeSnapshots(before.snapshots, taken), now);
    rejectOutOfBounds(merged);
    const written = await replaceCache(owned, directory, cached, { snapshots: merged, suppressions: before.suppressions }, now);
    return { written, taken: taken.length, deferred };
  });
}

/**
 * Fold one collection report into the cache under the lock.
 *
 * The verb the desktop and the command line tool should both reach for, because
 * it is the only one that can record a drift. `mergeSnapshotCache` above says
 * "here are some rows"; this says "here is what a run of one provider actually
 * achieved", and only the second can express that a provider stopped making
 * sense. Reading, folding and writing all happen inside one lock, so a drift
 * and a concurrent refresh cannot interleave into a document where a
 * suppression exists and the row it suppresses has already been replaced.
 */
export async function applyCollectionReportToCache(
  report: CollectionReport,
  directory = resolveStateDirectory()
): Promise<{ state: CacheState; written: boolean }> {
  if (report.ok) rejectOutOfBounds(report.snapshots);
  return await withCacheLock(directory, async (owned) => {
    const cached = await readParts(directory);
    const after = foldReport(cached.state, report);
    rejectOutOfBounds(after.snapshots);
    const written = await replaceCache(owned, directory, cached, after, Date.parse(report.observedAt));
    return { state: after, written };
  });
}

// Match both the target and the suffix from writeFileAtomically.
const temporaryTarget = /^([a-z-]+\.json)\.[1-9]\d*\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/u;
const stateFiles = new Set([
  CACHE_FILE_NAME, PROVIDER_CACHE_FILE_NAME, AUTHORITATIVE_CACHE_FILE_NAME, CLAUDE_POLL_FILE_NAME, REMOVED_ACCOUNTS_FILE_NAME,
  "openlimiter-agent-context.json", "openlimiter-agent-context-spill.json", "openlimiter-statusline-failure.json",
  "openlimiter-refresh-spawn.json", "openlimiter-config.json", "openlimiter-acquisition.json",
  "openlimiter-session.json", "openlimiter-sync-attempt.json", "openlimiter-sync-cursor.json",
  "openlimiter-openrouter-baseline.json", "sync-consent.json", "acquisition-code-assist.json",
  ...PROVIDER_CODES.map(code => `acquisition-${code.toLowerCase()}.json`)
]);

/** Startup maintenance uses the same lock as all writers and never repairs unreadable state. */
export async function pruneSnapshotCache(directory = resolveStateDirectory(), now = Date.now()): Promise<number> {
  const expired = ({ state, opaqueRows }: Pick<CachePart, "state" | "opaqueRows">) =>
    state.snapshots.length - retainSnapshots(state.snapshots, now).length +
    opaqueRows.filter(row =>
      Date.parse(String(row["observedAt"])) < now - RETENTION_MILLISECONDS).length;
  try {
    await rejectSymlink(directory);
  } catch {
    return 0;
  }
  for (const name of await readdir(directory).catch(() => [])) {
    const target = temporaryTarget.exec(name)?.[1];
    if (!target || !stateFiles.has(target)) continue;
    const file = path.join(directory, name);
    const info = await lstat(file).catch(() => null);
    if (info?.isFile() && !info.isSymbolicLink() && now - info.mtimeMs > 3_600_000) {
      await unlink(file).catch(() => undefined);
    }
  }
  const oldest = now - RETENTION_MILLISECONDS;
  const trimmed = (removed: Removals) => {
    let changed = false;
    const kept: Removals = {};
    for (const [provider, ids] of Object.entries(removed)) {
      for (const [id, at] of Object.entries(ids)) {
        if (at < oldest) changed = true;
        else (kept[provider] ??= {})[id] = at;
      }
    }
    return changed ? kept : null;
  };
  const [before, poll, removed] = await Promise.all([
    readParts(directory), readPart(directory, AUTHORITATIVE_CACHE_FILE_NAME), removedAccounts(directory)
  ]);
  if (!expired(before) && !expired(poll)) {
    if (!removed || !Object.keys(removed).length) return 0;
    const stale = (row: Snapshot) => withdrawn(removed, row);
    if (!trimmed(removed) && !before.state.snapshots.some(stale) && !poll.state.snapshots.some(stale)) return 0;
  }
  return withCacheLock(directory, async (turn) => {
    const [cached, authoritative] = await Promise.all([readParts(directory), readPart(directory, AUTHORITATIVE_CACHE_FILE_NAME)]);
    const count = expired(cached);
    if (count) await replaceCache(turn, directory, cached, {
      ...cached.state, snapshots: retainSnapshots(cached.state.snapshots, now)
    }, now);
    const pollCount = expired(authoritative);
    if (pollCount) await writePart(turn, path.join(directory, AUTHORITATIVE_CACHE_FILE_NAME), authoritative,
      { ...authoritative.state, snapshots: retainSnapshots(authoritative.state.snapshots, now) },
      authoritative.opaqueRows.filter(row => Date.parse(String(row["observedAt"])) >= oldest), authoritative.opaqueSuppressions);
    const kept = trimmed(turn.removed);
    if (kept) await writeFileAtomically(path.join(directory, REMOVED_ACCOUNTS_FILE_NAME), canonicalJson(kept), turn.owned);
    return count + pollCount;
  });
}
