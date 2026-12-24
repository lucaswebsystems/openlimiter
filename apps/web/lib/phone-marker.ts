export const PHONE_LAST_BARS_KEY = "openlimiter-phone-last-bars";

/** The one local storage key for the non-secret pairing marker. */
export const PHONE_PAIR_META_KEY = "openlimiter-phone-pair-meta";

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
