/**
 * Generated file. Do not edit.
 *
 * Mirrored verbatim from the package source by app/app/engine/sync.mjs.
 * Only import specifiers were rewritten. Edit the package instead, then run
 * the script again.
 */
import { isLoginMoneyBalance } from "./provider-presentation";
import {
  ACCOUNT_ID_PATTERN,
  CONNECTOR_VERIFICATIONS,
  MAX_SNAPSHOT_AMOUNT,
  PROVIDER_CODES,
  SNAPSHOT_KINDS,
  SNAPSHOT_OBSERVED_VIA,
  SNAPSHOT_SOURCE_KINDS,
  SNAPSHOT_WRITERS,
  UNKNOWN_PROVENANCE,
  type ConnectorLabels,
  type ProviderCode,
  type RawMeter,
  type Snapshot,
  type SnapshotAmounts,
  type SnapshotAvailability,
  type SnapshotCurrency,
  type SnapshotKind,
  type SnapshotObservedVia,
  type SnapshotPrecision,
  type SnapshotProvenance,
  type SnapshotSource,
  type SnapshotSourceKind,
  type SnapshotUnit,
  type SnapshotWindow,
  type SnapshotWriter
} from "./types";
import { SNAPSHOT_AVAILABILITIES } from "./connection-state";

const units = new Set<SnapshotUnit>(["PERCENT", "CREDITS", "TOKENS", "REQUESTS"]);
const sources = new Set<SnapshotSource>([
  "native_payload",
  "documented_api",
  "internal_payload",
  "authenticated_page",
  "manual_entry"
]);
const precisions = new Set<SnapshotPrecision>(["exact", "estimated", "manual"]);
const currencies = new Set<SnapshotCurrency>(["USD", "CNY"]);
const verifications = new Set<string>(CONNECTOR_VERIFICATIONS);
const kinds = new Set<string>(SNAPSHOT_KINDS);
const availabilities = new Set<string>(SNAPSHOT_AVAILABILITIES);
const providerCodes = new Set<string>(PROVIDER_CODES);
const sourceKinds = new Set<string>(SNAPSHOT_SOURCE_KINDS);
const observedVia = new Set<string>(SNAPSHOT_OBSERVED_VIA);
const writers = new Set<string>(SNAPSHOT_WRITERS);
const safeMeter = /^[A-Z][A-Z0-9_]{0,31}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function normalizeWindow(value: unknown): SnapshotWindow | null {
  if (!isRecord(value)) return null;
  const kind = value["kind"];
  if (
    kind !== "rolling" &&
    kind !== "fixed" &&
    kind !== "lifetime" &&
    kind !== "unknown"
  ) return null;
  const duration = value["durationSeconds"];
  if (duration === undefined) return { kind };
  if (
    typeof duration !== "number" ||
    !Number.isInteger(duration) ||
    duration <= 0 ||
    duration > 31_536_000
  ) return null;
  return { kind, durationSeconds: duration };
}

function normalizeLabels(value: unknown): ConnectorLabels | null {
  if (!isRecord(value)) return null;
  const verification = value["verification"];
  if (typeof verification !== "string" || !verifications.has(verification)) return null;
  const evidence = value["verificationEvidence"];
  if (evidence !== undefined && (
    verification !== "VERIFIED_LIVE" || !isRecord(evidence) ||
    typeof evidence["providerVersion"] !== "string" || !evidence["providerVersion"].trim() ||
    typeof evidence["accountShape"] !== "string" || !evidence["accountShape"].trim() ||
    typeof evidence["os"] !== "string" || !evidence["os"].trim() ||
    !isIsoInstant(evidence["date"])
  )) return null;
  const credentialOrigin = value["credentialOrigin"];
  const dataInterfaceStatus = value["dataInterfaceStatus"];
  const automationRisk = value["automationRisk"];
  if (
    credentialOrigin !== "official-local-tool" &&
    credentialOrigin !== "user-key" &&
    credentialOrigin !== "browser-session" &&
    credentialOrigin !== "user-entered"
  ) return null;
  if (
    dataInterfaceStatus !== "native-statusline-payload" &&
    dataInterfaceStatus !== "documented-api" &&
    dataInterfaceStatus !== "internal-endpoint" &&
    dataInterfaceStatus !== "authenticated-scrape" &&
    dataInterfaceStatus !== "manual"
  ) return null;
  if (automationRisk !== "low" && automationRisk !== "high") return null;
  const base = {
    credentialOrigin,
    dataInterfaceStatus,
    automationRisk
  };
  if (verification === "UNVERIFIED" || verification === "VERIFIED_FIXTURES") {
    return { ...base, verification } as ConnectorLabels;
  }
  return {
    ...base,
    verification,
    ...(evidence === undefined ? {} : { verificationEvidence: {
      providerVersion: evidence["providerVersion"],
      accountShape: evidence["accountShape"],
      os: evidence["os"],
      date: evidence["date"]
    } })
  } as ConnectorLabels;
}

/**
 * Validate the money amounts, as one unit or not at all.
 *
 * They arrive together or they do not arrive, and they leave together or they
 * do not leave. Any one of them being absent, out of range, the wrong type, or
 * inconsistent with the other drops all three, which is what keeps a card from
 * ever printing a spend with no plan size beside it. The percentage on the same
 * reading is untouched by this: a provider that misreports its money has not
 * misreported how full the meter is.
 */
function normalizeAmounts(raw: RawMeter): SnapshotAmounts | null {
  const used = raw.usedAmount;
  const limit = raw.limitAmount;
  const currency = raw.currency;
  if (used === undefined && limit === undefined && currency === undefined) return null;
  if (typeof used !== "number" || typeof limit !== "number") return null;
  if (typeof currency !== "string" || !currencies.has(currency as SnapshotCurrency)) {
    return null;
  }
  if (!Number.isFinite(used) || !Number.isFinite(limit)) return null;
  if (used < 0 || limit < 0) return null;
  if (used > MAX_SNAPSHOT_AMOUNT || limit > MAX_SNAPSHOT_AMOUNT) return null;
  return { usedAmount: used, limitAmount: limit, currency: currency as SnapshotCurrency };
}

/**
 * The currency of a money balance a tool states with no total beside it.
 *
 * Such a row carries its currency alone, because its value is the amount:
 * there is no used figure and no limit to pair it with. Only a money balance
 * in CREDITS may do this; on any other row a lone currency is dropped, as it
 * always was. Rust twin: `normalize_snapshot` in native_snapshot.rs.
 */
function statedBalanceCurrency(raw: RawMeter): SnapshotCurrency | null {
  if (raw.usedAmount !== undefined || raw.limitAmount !== undefined) return null;
  if (typeof raw.provider !== "string" || typeof raw.meter !== "string" || !isLoginMoneyBalance(raw.provider, raw.meter)) return null;
  if (raw.kind !== "money_balance" || raw.unit !== "CREDITS") return null;
  return typeof raw.currency === "string" && currencies.has(raw.currency as SnapshotCurrency)
    ? raw.currency as SnapshotCurrency
    : null;
}

/**
 * Read the account this reading belongs to.
 *
 * Absent is the ordinary case and means one unnamed account. Present but
 * malformed is the dangerous case, because an identity we cannot trust would
 * quietly split or merge a user's meters in the cache, so that row is refused
 * outright rather than stripped back to the unnamed account.
 */
function readAccountId(value: unknown): { ok: true; accountId: string | null } |
  { ok: false } {
  if (value === undefined) return { ok: true, accountId: null };
  if (typeof value !== "string" || !ACCOUNT_ID_PATTERN.test(value)) return { ok: false };
  return { ok: true, accountId: value };
}

/** Longest human account name a row may carry. */
export const MAX_ACCOUNT_LABEL_CHARS = 64;

/**
 * Read the human name for an account.
 *
 * A label is text on a screen, so it is held to printable ASCII and a length,
 * and a label that fails is dropped rather than taking the row with it: the
 * reading is still true, and the surface falls back to the identifier.
 */
function readAccountLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > MAX_ACCOUNT_LABEL_CHARS) return null;
  return /^[\x20-\x7E]+$/u.test(value) ? value : null;
}

/**
 * Read how the observation arrived.
 *
 * The opposite call to the one above, and deliberately so. Provenance is a
 * label on a reading, not part of its identity, so a provenance we cannot read
 * costs the reading nothing: it becomes unknown and the number survives. Either
 * field failing makes the whole thing unknown, because half a provenance would
 * invite a surface to describe a source it cannot actually vouch for.
 */
function readProvenance(value: unknown): SnapshotProvenance | null {
  if (value === undefined) return null;
  if (!isRecord(value)) return UNKNOWN_PROVENANCE;
  const kind = value["sourceKind"];
  const via = value["observedVia"];
  if (typeof kind !== "string" || !sourceKinds.has(kind)) return UNKNOWN_PROVENANCE;
  if (typeof via !== "string" || !observedVia.has(via)) return UNKNOWN_PROVENANCE;
  return {
    sourceKind: kind as SnapshotSourceKind,
    observedVia: via as SnapshotObservedVia
  };
}

/**
 * Read which process wrote this row.
 *
 * Fails towards ABSENT rather than towards a value, and absent is read as
 * unknown by every caller. A marker this build cannot believe must never let a
 * reader conclude that some other process is keeping a provider fresh, because
 * the consequence of that mistake is a bar that silently stops updating. The
 * opposite mistake costs one extra request.
 */
function readWriter(value: unknown): SnapshotWriter | null {
  if (typeof value !== "string" || !writers.has(value)) return null;
  return value as SnapshotWriter;
}

export function normalizeMeter(input: unknown): Snapshot | null {
  if (!isRecord(input)) return null;
  const raw = input as unknown as RawMeter;
  if (raw.kind !== undefined && (typeof raw.kind !== "string" || !kinds.has(raw.kind))) return null;
  if (raw.availability !== undefined && (
    typeof raw.availability !== "string" || !availabilities.has(raw.availability)
  )) return null;
  if (raw.retryAt !== undefined && (
    raw.availability !== "rate_limited" || !isIsoInstant(raw.retryAt)
  )) return null;
  if (typeof raw.provider !== "string" || !providerCodes.has(raw.provider)) return null;
  if (typeof raw.meter !== "string" || !safeMeter.test(raw.meter)) return null;
  if (typeof raw.value !== "number" || !Number.isFinite(raw.value) || raw.value < 0) {
    return null;
  }
  if (typeof raw.unit !== "string" || !units.has(raw.unit as SnapshotUnit)) return null;
  if (raw.unit === "PERCENT" && raw.value > 100) return null;
  if (raw.value > 1_000_000_000_000) return null;
  const window = normalizeWindow(raw.window);
  const labels = normalizeLabels(raw.labels);
  if (window === null || labels === null) return null;
  if (raw.resetAt !== null && !isIsoInstant(raw.resetAt)) return null;
  if (typeof raw.source !== "string" || !sources.has(raw.source as SnapshotSource)) {
    return null;
  }
  if (
    typeof raw.precision !== "string" ||
    !precisions.has(raw.precision as SnapshotPrecision)
  ) return null;
  if (!isIsoInstant(raw.observedAt) || !isIsoInstant(raw.expiresAt)) return null;
  if (Date.parse(raw.expiresAt) < Date.parse(raw.observedAt)) return null;
  const account = readAccountId(raw.accountId);
  if (!account.ok) return null;
  const provenance = readProvenance(raw.provenance);
  const writer = readWriter(raw.writer);
  const accountLabel = readAccountLabel(raw.accountLabel);
  const amounts = normalizeAmounts(raw);
  const balanceCurrency = amounts === null ? statedBalanceCurrency(raw) : null;
  return {
    provider: raw.provider as Snapshot["provider"],
    meter: raw.meter,
    value: raw.value,
    unit: raw.unit as SnapshotUnit,
    window,
    resetAt: raw.resetAt,
    source: raw.source as SnapshotSource,
    precision: raw.precision as SnapshotPrecision,
    observedAt: raw.observedAt,
    expiresAt: raw.expiresAt,
    labels,
    ...(amounts === null ? {} : amounts),
    ...(balanceCurrency === null ? {} : { currency: balanceCurrency }),
    ...(account.accountId === null ? {} : { accountId: account.accountId }),
    ...(accountLabel === null || account.accountId === null
      ? {}
      : { accountLabel }),
    ...(provenance === null ? {} : { provenance }),
    ...(writer === null ? {} : { writer }),
    ...(raw.kind === undefined ? {} : { kind: raw.kind as SnapshotKind }),
    ...(raw.availability === undefined ? {} : { availability: raw.availability as SnapshotAvailability }),
    ...(raw.retryAt === undefined ? {} : { retryAt: raw.retryAt as string })
  };
}

export function normalizeMeters(rawMeters: readonly unknown[]): Snapshot[] {
  return rawMeters.flatMap((raw) => {
    const normalized = normalizeMeter(raw);
    return normalized === null ? [] : [normalized];
  });
}

/**
 * What survived validation, and who lost a reading to it.
 *
 * `normalizeMeters` above answers the only question the engine ever asks: what
 * may be believed. A human surface has a second question, which is why a card
 * is empty when a document clearly mentioned that provider, and this is the
 * seam that answers it without changing the first.
 *
 * A rejected reading is only attributed when its provider code was itself
 * valid. Anything else is counted and left anonymous rather than blamed on a
 * provider that a hostile document happened to name.
 */
export interface NormalizeReport {
  snapshots: Snapshot[];
  /** Providers that had at least one reading refused. Never a guess. */
  rejected: readonly ProviderCode[];
  /** How many readings were dropped in total, attributable or not. */
  dropped: number;
}

export function normalizeMetersReport(
  rawMeters: readonly unknown[]
): NormalizeReport {
  const snapshots: Snapshot[] = [];
  const rejected = new Set<ProviderCode>();
  let dropped = 0;
  for (const raw of rawMeters) {
    const normalized = normalizeMeter(raw);
    if (normalized !== null) {
      snapshots.push(normalized);
      continue;
    }
    dropped += 1;
    const provider = isRecord(raw) ? raw["provider"] : undefined;
    if (typeof provider === "string" && providerCodes.has(provider)) {
      rejected.add(provider as ProviderCode);
    }
  }
  return { snapshots, rejected: [...rejected], dropped };
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, sortDeep(value[key])])
  );
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}
