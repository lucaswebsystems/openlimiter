import type { RenewSessionOutcome } from "./phone-session";

/*
 * What this browser knows about its pairing, and how it forgets it. Signing out
 * needs this on pages that never draw a bar, so nothing here may import the
 * reader in phone-session.ts, which brings the reading engine with it.
 */

export const PHONE_LAST_BARS_KEY = "openlimiter-phone-last-bars";

/** The one local storage key for the non-secret pairing marker. */
export const PHONE_PAIR_META_KEY = "openlimiter-phone-pair-meta";

export const PHONE_PAIRING_GENERATION_KEY = "openlimiter-phone-pairing-generation";
export const PHONE_PAIRING_PENDING_KEY = "openlimiter-phone-pairing-pending";
export const PHONE_DISABLED_KEY = "openlimiter-phone-disabled";
export const PHONE_REVISION_KEY = "openlimiter-phone-session-revision";

/** This tab's own fences around reads and renewals that are still running. */
export const phoneFlags: {
  generation: number;
  pendingReplacement: string | null;
  renewalFlight: Promise<RenewSessionOutcome> | null;
} = { generation: 0, pendingReplacement: null, renewalFlight: null };

/**
 * The non-secret marker this browser is allowed to keep: a label, and when
 * the current read token expires. Neither reads a meter or proves anything to
 * the server; both exist purely so this tab (and its siblings) know when to
 * ask for a renewal without a round trip on every render.
 */
export interface PhonePairMeta {
  label: string;
  expiresAt: number;
}

export function instantSeconds(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.floor(value);
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1_000);
  }
  return null;
}

function metaRecord(value: unknown): PhonePairMeta | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const label = typeof row.label === "string" ? row.label : "";
  const expiresAt = instantSeconds(row.expiresAt);
  if (label === "" || expiresAt === null) return null;
  return { label, expiresAt };
}

/** The stored marker, or null when there is none or it cannot be trusted. */
export function readPhonePairMeta(): PhonePairMeta | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(PHONE_PAIR_META_KEY);
    return raw === null ? null : metaRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function clearPhonePairMeta(): void {
  if (typeof window === "undefined") return;
  phoneFlags.pendingReplacement = null;
  try {
    window.localStorage.removeItem(PHONE_PAIR_META_KEY);
    window.localStorage.removeItem(PHONE_LAST_BARS_KEY);
    window.localStorage.removeItem(PHONE_PAIRING_GENERATION_KEY);
    window.localStorage.removeItem(PHONE_PAIRING_PENDING_KEY);
  } catch {
    /* Nothing to clear if storage was never available. */
  }
}

export function invalidatePhoneRequests(): void {
  phoneFlags.generation += 1;
  phoneFlags.renewalFlight = null;
  try { window.localStorage.removeItem(PHONE_LAST_BARS_KEY); } catch { /* Storage is optional. */ }
  try { window.localStorage.setItem(PHONE_REVISION_KEY, crypto.randomUUID()); } catch { /* Memory still fences this tab. */ }
}

function forgetPhone(): void {
  invalidatePhoneRequests();
  clearPhonePairMeta();
  // Block recovery from cookies if logout happens offline or a read is still running.
  try { window.localStorage.setItem(PHONE_DISABLED_KEY, "true"); } catch { /* Storage refused. */ }
}

/** Free this phone's place and clear both cookies. True only when the server said so. */
async function releasePhone(): Promise<boolean> {
  try {
    const response = await fetch("/app/pair/api/session", { method: "DELETE", credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(10_000) });
    return (await response.json() as { freed?: unknown } | null)?.freed === true;
  } catch {
    /* The marker is cleared either way; a phone that cannot reach the server
       cannot be un-paired remotely, but it can still forget locally. */
    return false;
  }
}

let ending: Promise<void> | undefined;

/** End the pairing at once, because the account or the grant behind it is gone. */
export function endPhoneSession(): Promise<void> {
  forgetPhone();
  return ending ??= releasePhone().then(() => { ending = undefined; });
}

/**
 * The person's own Unpair. The phone keeps its pairing until the server has
 * answered or could not be reached, then forgets it whatever the answer was.
 * False means the account may still count this phone.
 */
export async function unpairPhone(): Promise<boolean> {
  const freed = await releasePhone();
  forgetPhone();
  return freed;
}
