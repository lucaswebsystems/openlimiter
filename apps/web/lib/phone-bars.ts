import { meterRowsOf } from "./device-snapshots";
import { PHONE_LAST_BARS_KEY } from "./phone-marker";

export const PHONE_LAST_BARS_VERSION = 1;
const PHONE_LAST_BARS_LIMIT = 128;

interface PhoneLastBarsRecord {
  version: 1;
  pairingGeneration: string;
  rows: Array<{
    account_id: string;
    provider: string;
    code: string;
    percent: number;
    resets_at: string | null;
    observed_at: string;
    stale: true;
  }>;
}

export function writeStoredBars(pairingGeneration: string, body: unknown): void {
  const rows = meterRowsOf(body)
    .filter((row) => row.percent !== null)
    .slice(0, PHONE_LAST_BARS_LIMIT)
    .map((row) => ({
      account_id: row.accountId,
      provider: row.provider,
      code: row.code,
      percent: row.percent as number,
      resets_at: row.resetsAt,
      observed_at: row.observedAt,
      stale: true as const,
    }));
  const record: PhoneLastBarsRecord = {
    version: PHONE_LAST_BARS_VERSION,
    pairingGeneration,
    rows,
  };
  try { window.localStorage.setItem(PHONE_LAST_BARS_KEY, JSON.stringify(record)); }
  catch { /* An offline convenience must never block a fresh reading. */ }
}

export function readStoredBars(revision: string | null | undefined): { rows: PhoneLastBarsRecord["rows"] } | null {
  if (!revision) return null;
  try {
    const raw = window.localStorage.getItem(PHONE_LAST_BARS_KEY);
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || !("version" in value) ||
        !("pairingGeneration" in value) || !("rows" in value)) return null;
    if (value.version !== PHONE_LAST_BARS_VERSION ||
        typeof value.pairingGeneration !== "string" ||
        value.pairingGeneration !== revision ||
        !Array.isArray(value.rows) || value.rows.length > PHONE_LAST_BARS_LIMIT) return null;
    const body = { rows: value.rows };
    const parsed = meterRowsOf(body).filter((row) => row.percent !== null);
    if (parsed.length !== value.rows.length) return null;
    return { rows: value.rows as PhoneLastBarsRecord["rows"] };
  } catch { return null; }
}
