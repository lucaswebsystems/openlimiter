import { normalizeReadings } from "@/app/app/engine/readings";
import { snapshotsFromSyncedUsage } from "@/app/app/live-usage";
import { readKeepSignedIn, returningToAccount, storedAccountId } from "./account-storage";
import type { AccountSessionState } from "./session-runtime";
import type { SyncedProviderUsage } from "./synced-usage";

const LIVE_KEY = "openlimiter-app-live";
export const WEB_SYNC_KEY = "openlimiter-web-sync-enabled";

export function clearAccountBars(departing?: string) {
  try {
    if (departing && JSON.parse(window.localStorage.getItem(LIVE_KEY) ?? "null")?.owner !== departing) return;
    window.localStorage.removeItem(LIVE_KEY);
  } catch { /* Storage is optional. */ }
}

export function saveAccountBars(owner: string, providers: SyncedProviderUsage[]) {
  if (owner !== storedAccountId()) return;
  // Another tab can disable sync before its storage event reaches this one.
  try { if (window.localStorage.getItem(WEB_SYNC_KEY) === "false") return; }
  catch { return; }
  // A shared computer keeps nothing once its tab is closed.
  if (!readKeepSignedIn()) return clearAccountBars();
  const snapshots = snapshotsFromSyncedUsage(providers, new Date().toISOString())
    .filter(row => row.unit === "PERCENT").slice(0, 128);
  if (!snapshots.length) return clearAccountBars();
  try { window.localStorage.setItem(LIVE_KEY, JSON.stringify({ owner, snapshots })); }
  catch { clearAccountBars(); }
}

export function readLiveSnapshots(owner: string | null, verified = false) {
  if (!owner || owner !== storedAccountId()) return [];
  try {
    const value = JSON.parse(window.localStorage.getItem(LIVE_KEY) ?? "null");
    // Never assign an unowned document to the next account that signs in.
    if (value?.owner !== owner) {
      if (verified && value) clearAccountBars();
      return [];
    }
    if (!Array.isArray(value.snapshots) || value.snapshots.length > 128) return [];
    return normalizeReadings(value.snapshots).snapshots;
  } catch { return []; }
}

export function openingAccountState(): AccountSessionState {
  let syncEnabled = true;
  try { syncEnabled = window.localStorage.getItem(WEB_SYNC_KEY) !== "false"; }
  catch { /* Storage is optional. */ }
  const liveOwner = storedAccountId();
  return {
    client: null, session: undefined, keepSignedIn: readKeepSignedIn(), syncEnabled,
    liveOwner, live: syncEnabled && !returningToAccount() ? readLiveSnapshots(liveOwner) : [],
    syncedUsage: null, usageFailed: false, signInRequired: false, syncedSpend: [], cloudRows: [],
    spendFailed: false, cloudFailed: false, entitlement: undefined,
  };
}
