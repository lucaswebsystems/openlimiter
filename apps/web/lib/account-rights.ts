import type { SupabaseClient } from "@/lib/account-sdk";
import { clearPrivateStorage } from "./account-client";
import { callProFunction } from "./pro";
import { forgetPhonePush } from "./pro-notifications";

/** The two rights the privacy page promises: a copy of everything, and a deletion. */

export const EXPORT_SECTIONS = [
  "account", "plan", "billing", "devices", "current", "history", "spend", "activity", "alerts", "consents",
] as const;
export type ExportSection = (typeof EXPORT_SECTIONS)[number];
export type ExportRow = Record<string, unknown>;
export type AccountCopy = Record<ExportSection, ExportRow[]>;

export type CopyRefusal = "failed" | "off" | "signedOut";
type Refused = { ok: false; reason: CopyRefusal };

const TIMEOUT_MS = 60_000;
/** A page that fails is asked for twice more. A rate limit pauses the copy instead. */
const RETRY_WAITS_MS = [1_000, 4_000];

/**
 * One question to a function, with the token of the person on screen and nobody
 * else's: another tab may have changed the account this client would speak for.
 */
async function askAs(client: SupabaseClient, userId: string, fn: string, body: Record<string, string>) {
  const { data: { session } } = await client.auth.getSession();
  if (session?.user.id !== userId) return null;
  return callProFunction<Record<string, unknown>>(client, fn, body,
    { headers: { Authorization: `Bearer ${session.access_token}` }, timeout: TIMEOUT_MS });
}

async function exportPage(client: SupabaseClient, userId: string, section: ExportSection, after: string | null) {
  for (let attempt = 0; ; attempt += 1) {
    const result = await askAs(client, userId, "pro-service",
      { action: "export_account", section, ...(after === null ? {} : { after }) });
    if (result === null) return { ok: false, reason: "signedOut" } satisfies Refused;
    if (result.ok) {
      const { rows, next } = result.value;
      /* A page that is not the one asked for would leave a hole nobody sees. */
      if (result.value.section === section && Array.isArray(rows) && rows.every((row) => row && typeof row === "object") &&
          (next === null || (typeof next === "string" && next !== after))) {
        return { ok: true as const, rows: rows as ExportRow[], next };
      }
    } else if (result.status === 401) return { ok: false, reason: "signedOut" } satisfies Refused;
    else if (result.status === 429) {
      return { ok: false, reason: "limited", retryAfter: result.retryAfter ?? 900 } as const;
    } else if (result.code === "export disabled") return { ok: false, reason: "off" } satisfies Refused;
    if (attempt === RETRY_WAITS_MS.length) return { ok: false, reason: "failed" } satisfies Refused;
    await new Promise((resolve) => setTimeout(resolve, RETRY_WAITS_MS[attempt]));
  }
}

/** Every section, whole, or a reason. `onPage` answers whether anybody still waits for it. */
export async function exportAccount(
  client: SupabaseClient,
  userId: string,
  onPage: (step: number, rows: number, until?: Date) => boolean,
): Promise<{ ok: true; sections: AccountCopy } | Refused | null> {
  const sections = {} as AccountCopy;
  for (const [index, section] of EXPORT_SECTIONS.entries()) {
    const rows: ExportRow[] = sections[section] = [];
    let after: string | null = null;
    for (;;) {
      if (!onPage(index, rows.length)) return null;
      const page = await exportPage(client, userId, section, after);
      if (!page.ok) {
        if (page.reason !== "limited") return page;
        const wait = page.retryAfter * 1000;
        if (!onPage(index, rows.length, new Date(Date.now() + wait))) return null;
        await new Promise(resolve => setTimeout(resolve, wait));
        continue;
      }
      for (const row of page.rows) rows.push(row);
      after = page.next;
      if (after === null) break;
    }
  }
  // The last page has no next request to notice a change of account.
  if ((await client.auth.getSession()).data.session?.user.id !== userId) return { ok: false, reason: "signedOut" };
  return { ok: true, sections };
}

/** Whether this server knows the export at all. An older one names the action unknown. */
export async function canExport(client: SupabaseClient): Promise<boolean> {
  const result = await callProFunction(client, "pro-service", { action: "export_account" }, { timeout: TIMEOUT_MS });
  return result.ok || result.code !== "unknown action";
}

export interface DeletionStatus { fresh: boolean; subscription: boolean; pending: boolean }

export async function readDeletionStatus(
  client: SupabaseClient, userId: string,
): Promise<DeletionStatus | "missing" | "unavailable"> {
  const result = await askAs(client, userId, "account-deletion", { action: "status" });
  if (!result?.ok) return result?.status === 404 ? "missing" : "unavailable";
  const { fresh, subscription, pending } = result.value;
  return { fresh: fresh === true, subscription: subscription === true, pending: pending === true };
}

type Removal = "deleted" | "in_progress";
export type Removed = Removal | { state: Removal; clearBrowser: true };

export async function deleteAccount(
  client: SupabaseClient, userId: string,
): Promise<Removal | "again" | "hold" | "failed" | "unconfirmed"> {
  /* The sentence is the server's, in every language. */
  const result = await askAs(client, userId, "account-deletion", { action: "delete", confirm: "delete my account" });
  if (result === null) return "failed";
  if (result.ok) {
    if (result.value.state === "deleted" || result.value.state === "in_progress") return result.value.state;
  } else if (result.code === "sign_in_again") return "again";
  else if (result.code === "account_hold") return "hold";
  /* A lost answer is not a refusal, so the service is asked before anything is said. It is never told twice. */
  const now = await readDeletionStatus(client, userId);
  if (typeof now === "string") return "unconfirmed";
  return now.pending ? "in_progress" : "failed";
}

/** Deletion can finish after another login. Check before each browser change. */
export async function forgetAccount(client: SupabaseClient, userId: string) {
  const stillOwner = async () => {
    const { data: { session }, error } = await client.auth.getSession();
    return !error && (!session || session.user.id === userId);
  };
  if (!await stillOwner()) return "changed";
  /* A push service that does not answer must not hold up the rest. */
  let cleared = await Promise.race([
    forgetPhonePush(userId, stillOwner).catch(() => false),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2_000)),
  ]);
  if (!await stillOwner()) return "changed";
  try {
    const worker = await navigator.serviceWorker?.getRegistration("/app");
    if (!await stillOwner()) return "changed";
    if (worker && !await worker.unregister()) cleared = false;
  } catch { cleared = false; }
  if (!await stillOwner()) return "changed";
  try {
    for (const name of await globalThis.caches?.keys() ?? []) {
      if (!name.startsWith("openlimiter-app-")) continue;
      if (!await stillOwner()) return "changed";
      if (!await caches.delete(name)) cleared = false;
    }
  } catch { cleared = false; }
  if (!await stillOwner()) return "changed";
  return clearPrivateStorage(null, userId) && cleared ? "cleared" : "remaining";
}
