import type { SupabaseClient } from "@/lib/account-sdk";
import { callProFunction, currentProSession } from "./pro";

/**
 * The cloud metering contract, as the hub calls it.
 *
 * `cloud-meter` is a Pro server function, built alongside this client: a
 * signed in reader's own JWT is the only credential this module ever sends,
 * the key being metered travels once in the body of a `store` call and never
 * again, and every answer after that names the key by its id and its label
 * rather than repeating it. Four actions, one function, the same shape
 * `pro-service` already uses elsewhere in this codebase.
 *
 * A 403 means the account is not entitled (`{ error: "feature", feature:
 * "api_spend" }`, the same "buy the feature" shape every other Pro gate in
 * this app answers with); a 400 from `store` means the key itself was
 * rejected, never an outage. A surface switched off and a provider that did
 * not answer are told apart by the word in the body, because servers before
 * 3.0 sent both, and their own faults too, as a bare 503. Each is a different
 * sentence to a reader: a trial offer, "check the key", "try again later",
 * "the provider did not answer", and a plain retry for anything else.
 */

/** Every provider the cloud can hold a key for and poll on its own. */
export const CLOUD_METER_PROVIDERS = [
  "anthropic_admin",
  "openai_admin",
  "xai",
  "moonshot",
  "openrouter",
] as const;

export type CloudMeterProvider = (typeof CLOUD_METER_PROVIDERS)[number];

/** Every state a stored key's last poll can report, per the hub contract. */
export type CloudMeterStatus = "ok" | "error" | "rate_limited" | "unauthorized" | "needs_attention" | "unknown";

export interface CloudMeterKey {
  id: string;
  provider: CloudMeterProvider;
  label: string;
  lastStatus: CloudMeterStatus;
  /** The most recent spend the cloud poll observed, when it has polled at least once. */
  amount: number | null;
  currency: string | null;
  observedAt: string | null;
}

export type CloudMeterFailure =
  | "needsPro"
  | "disabled"
  | "providerUnavailable"
  | "invalidKey"
  | "rateLimited"
  /** A store whose answer was lost, and whose outcome the key list could not show. */
  | "unconfirmed"
  | "unavailable";

export type CloudMeterResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: CloudMeterFailure };

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function providerOf(value: unknown): CloudMeterProvider | null {
  return typeof value === "string" && (CLOUD_METER_PROVIDERS as readonly string[]).includes(value)
    ? (value as CloudMeterProvider)
    : null;
}

function statusOf(value: unknown): CloudMeterStatus {
  return value === "ok" ||
    value === "error" ||
    value === "rate_limited" ||
    value === "unauthorized" ||
    value === "needs_attention"
    ? value
    : "unknown";
}

function amount(value: unknown): number | null {
  if ((typeof value !== "number" && typeof value !== "string") || (typeof value === "string" && value.trim() === "")) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** One stored key row, or null when it does not satisfy the contract. */
export function cloudMeterKeyOf(value: unknown): CloudMeterKey | null {
  const row = record(value);
  if (row === null) return null;
  const id = typeof row.id === "string" ? row.id : "";
  const provider = providerOf(row.provider);
  const label = typeof row.label === "string" ? row.label : "";
  if (id === "" || provider === null || label === "") return null;
  const currency = typeof row.currency === "string" ? row.currency : null;
  const parsedAmount = amount(row.amount);
  const observed = row.last_polled_at ?? row.observed_at;
  const observedAt = typeof observed === "string" && Number.isFinite(Date.parse(observed))
    ? new Date(observed).toISOString()
    : null;
  return {
    id,
    provider,
    label,
    lastStatus: statusOf(row.last_status),
    amount: currency === null ? null : parsedAmount,
    currency: parsedAmount === null ? null : currency,
    observedAt,
  };
}

/** Every row a `list` answer carries that survives validation. */
export function cloudMeterKeysOf(value: unknown): CloudMeterKey[] {
  const row = record(value);
  const rows = Array.isArray(row?.rows)
    ? row.rows
    : Array.isArray(value)
      ? value
      : [];
  const parsed: CloudMeterKey[] = [];
  for (const entry of rows) {
    const key = cloudMeterKeyOf(entry);
    if (key !== null) parsed.push(key);
  }
  return parsed;
}

function failureOf(status: number | null, code: string | null): CloudMeterFailure {
  // Only a server that names the reason is believed. The one before it answered
  // every failure with the same 503, and gets the general sentence.
  if (status === 503 && code === "disabled") return "disabled";
  if (status === 502 && code === "provider_unavailable") return "providerUnavailable";
  if (status === 403) return "needsPro";
  if (status === 400) return "invalidKey";
  if (status === 429) return "rateLimited";
  return "unavailable";
}

async function callCloudMeter<T>(
  client: SupabaseClient,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<CloudMeterResult<T>> {
  const result = await callProFunction<T>(client, "cloud-meter", body, headers && { headers });
  return result.ok ? result : { ok: false, reason: failureOf(result.status, result.code) };
}

export interface StoreCloudKeyInput {
  provider: CloudMeterProvider;
  label: string;
  /** Sent once, in this body, and never read back from any later answer. */
  key: string;
}

/**
 * Send a key to be metered from the cloud.
 *
 * The key lives in this one request body and nowhere else in this module: the
 * row this resolves to never carries it, and no caller of this function is
 * allowed to keep the input around after it returns. See CloudKeyForm, which
 * clears its own field on every outcome, success included.
 *
 * `known` is the list as it was before, or null when nobody could read it. A
 * lost answer is not a refusal, so the list is asked again, and "unavailable"
 * comes back only when it shows that nothing was stored.
 */
export async function storeCloudKey(
  client: SupabaseClient,
  input: StoreCloudKeyInput,
  known: readonly CloudMeterKey[] | null = null,
  userId?: string,
): Promise<CloudMeterResult<CloudMeterKey>> {
  let headers: Record<string, string> | undefined;
  if (input.provider === "openrouter") {
    const session = await currentProSession(client);
    if (!session || session.user.id !== userId) return { ok: false, reason: "unavailable" };
    // The SDK can read a different session while sending. Keep this request with its owner.
    headers = { Authorization: `Bearer ${session.access_token}` };
  }
  const result = await callCloudMeter<unknown>(client, {
    action: "store",
    provider: input.provider,
    label: input.label,
    key: input.key,
  }, headers);
  if (!result.ok && result.reason !== "unavailable") return result;
  const row = result.ok ? cloudMeterKeyOf(result.value) : null;
  if (row !== null) return { ok: true, value: row };

  const listed = await listCloudKeys(client);
  if (!listed.ok) return { ok: false, reason: "unconfirmed" };
  const same = (key: CloudMeterKey) => key.provider === input.provider && key.label === input.label.normalize("NFC");
  const after = listed.value.find(same);
  if (after === undefined) return { ok: false, reason: "unavailable" };
  if (known === null) return { ok: false, reason: "unconfirmed" };
  const before = known.find(same);
  if (before === undefined) return { ok: true, value: after };
  /* A store under a name that exists replaces the key in its row and forgets
     when it was last polled, so that time is the only trace it leaves. */
  if (before.observedAt === null) return { ok: false, reason: "unconfirmed" };
  if (after.observedAt === null) return { ok: true, value: after };
  return { ok: false, reason: after.observedAt === before.observedAt ? "unavailable" : "unconfirmed" };
}

export async function listCloudKeys(client: SupabaseClient): Promise<CloudMeterResult<CloudMeterKey[]>> {
  const result = await callCloudMeter<unknown>(client, { action: "list" });
  return result.ok ? { ok: true, value: cloudMeterKeysOf(result.value) } : result;
}

export async function deleteCloudKey(
  client: SupabaseClient,
  id: string,
): Promise<CloudMeterResult<null>> {
  const result = await callCloudMeter<unknown>(client, { action: "delete", id });
  return result.ok ? { ok: true, value: null } : result;
}

export async function pollCloudKeyNow(
  client: SupabaseClient,
  id: string,
): Promise<CloudMeterResult<CloudMeterKey>> {
  const result = await callCloudMeter<unknown>(client, { action: "poll_now", id });
  if (!result.ok) return result;
  const row = cloudMeterKeyOf(result.value);
  return row === null ? { ok: false, reason: "unavailable" } : { ok: true, value: row };
}
