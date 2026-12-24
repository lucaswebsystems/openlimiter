import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { localStore } from "./account-storage";
import { failureForStatus, SUPABASE_ANON_KEY, SUPABASE_URL, type ProFailure } from "./pro";

/** The two remote channels the server stores a preference row for. */
export type ProAlertChannel = "email" | "push";

/** The thresholds every alert fires at. Fixed by the product, never edited. */
export const PRO_ALERT_THRESHOLDS = [60, 80, 90] as const;

export interface ProAlertPreference {
  channel: ProAlertChannel;
  enabled: boolean;
  timeZone: string;
  quietStart: string;
  quietEnd: string;
  snoozedUntil: string | null;
  digestEnabled: boolean;
  detailConsentVersion: "alert_email_detail_v1" | null;
  channelEpoch: number;
}

export interface ProAlertEvent {
  id: string;
  provider: string;
  meter: string;
  windowId: string;
  threshold: number | null;
  eventKind: string;
  observedAt: string | null;
  createdAt: string | null;
}

export type ProAlertFailure = ProFailure | "featureRequired" | "deviceLimit";

export type ProAlertResult<T> = { ok: true; value: T } | { ok: false; reason: ProAlertFailure };

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function invoke(
  client: SupabaseClient,
  body: Record<string, unknown>,
  session?: Session,
): Promise<ProAlertResult<Record<string, unknown>>> {
  try {
    const { data, error } = await client.functions.invoke("pro-service", {
      body,
      ...(session?.access_token ? { headers: { Authorization: `Bearer ${session.access_token}` } } : {}),
    });
    if (error) {
      const context = error.context;
      // Older servers require a desktop grant even for paying accounts.
      if (context?.status === 403) {
        const reason = (await context.json())?.error;
        return { ok: false, reason: reason === "feature required" ? "featureRequired" : "unavailable" };
      }
      if (context?.status === 409) return { ok: false, reason: "deviceLimit" };
      return { ok: false, reason: failureForStatus(context?.status) };
    }
    const value = record(data);
    if (value) return { ok: true, value };
  } catch {
    // A transport failure says nothing about the plan.
  }
  return { ok: false, reason: "unavailable" };
}

export function preferenceOf(value: unknown): ProAlertPreference | null {
  const row = record(value);
  const channel = row?.channel;
  if (row === null || (channel !== "email" && channel !== "push")) return null;
  const consent = row.detail_consent_version;
  const epoch = Number(row.channel_epoch);
  return {
    channel,
    enabled: row.enabled === true,
    timeZone: typeof row.time_zone === "string" ? row.time_zone : "UTC",
    quietStart: typeof row.quiet_start === "string" ? row.quiet_start.slice(0, 5) : "22:00",
    quietEnd: typeof row.quiet_end === "string" ? row.quiet_end.slice(0, 5) : "07:00",
    snoozedUntil: typeof row.snoozed_until === "string" ? row.snoozed_until : null,
    digestEnabled: row.digest_enabled === true,
    detailConsentVersion: consent === "alert_email_detail_v1" ? consent : null,
    channelEpoch: Number.isFinite(epoch) ? epoch : 0,
  };
}

/** Every stored channel preference, keyed by channel. */
export async function readProAlertPreferences(
  client: SupabaseClient,
  endpoint?: string,
): Promise<ProAlertResult<{ preferences: ProAlertPreference[]; pushRegistered: boolean }>> {
  const result = await invoke(client, {
    action: "list_notification_preferences",
    ...(endpoint ? { push_endpoint: endpoint } : {}),
  });
  if (!result.ok) return result;
  const rows = result.value.preferences;
  if (!Array.isArray(rows)) return { ok: false, reason: "unavailable" };
  const preferences: ProAlertPreference[] = [];
  for (const row of rows) {
    const parsed = preferenceOf(row);
    if (parsed !== null) preferences.push(parsed);
  }
  return { ok: true, value: { preferences, pushRegistered: !!endpoint && result.value.push_registered === true } };
}

export interface ProAlertPreferenceInput {
  channel: ProAlertChannel;
  enabled: boolean;
  timeZone: string;
  quietStart: string;
  quietEnd: string;
  snoozedUntil: string | null;
  digestEnabled: boolean;
  detailConsent: boolean;
}

/** Write one channel's preference. The server writes exactly one channel. */
export async function saveProAlertPreference(
  client: SupabaseClient,
  input: ProAlertPreferenceInput,
): Promise<ProAlertResult<ProAlertPreference>> {
  const result = await invoke(
    client,
    {
      action: "save_notification_preference",
      channel: input.channel,
      enabled: input.enabled,
      time_zone: input.timeZone,
      quiet_start: input.quietStart,
      quiet_end: input.quietEnd,
      snoozed_until: input.snoozedUntil,
      digest_enabled: input.digestEnabled,
      detail_consent: input.detailConsent,
    },
  );
  if (!result.ok) return result;
  const preference = preferenceOf(result.value.preference);
  return preference === null
    ? { ok: false, reason: "unavailable" }
    : { ok: true, value: preference };
}

export function alertEventOf(value: unknown): ProAlertEvent | null {
  const row = record(value);
  const id = row === null ? null : row.id;
  if (typeof id !== "string" || id === "") return null;
  const threshold = Number(row?.threshold);
  return {
    id,
    provider: typeof row?.provider === "string" ? row.provider : "",
    windowId: typeof row?.window_id === "string" ? row.window_id : "",
    meter: typeof row?.meter === "string" ? row.meter : "",
    threshold: Number.isFinite(threshold) ? threshold : null,
    eventKind: typeof row?.event_kind === "string" ? row.event_kind : "",
    observedAt: typeof row?.observed_at === "string" ? row.observed_at : null,
    createdAt: typeof row?.created_at === "string" ? row.created_at : null,
  };
}

/** What has already been sent, newest first. Read only. */
export async function readProAlertHistory(
  client: SupabaseClient,
): Promise<ProAlertResult<ProAlertEvent[]>> {
  const result = await invoke(
    client,
    { action: "alert_status" },
  );
  if (!result.ok) return result;
  const rows = Array.isArray(result.value.events) ? result.value.events : [];
  const events: ProAlertEvent[] = [];
  for (const row of rows) {
    const parsed = alertEventOf(row);
    if (parsed !== null) events.push(parsed);
  }
  return { ok: true, value: events };
}

/* ------------------------------------------------------------ browser push */

export function applicationServerKey(value: string): ArrayBuffer {
  const normalized = value.replace(/-/gu, "+").replace(/_/gu, "/");
  const padding = "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = window.atob(normalized + padding);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

export function pushCapability(): "ready" | "permission_denied" | "unsupported" {
  if (
    typeof window === "undefined" ||
    !window.isSecureContext ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in window) ||
    !("Notification" in window)
  ) {
    return "unsupported";
  }
  return Notification.permission === "denied" ? "permission_denied" : "ready";
}

export function pushPublicKey(): string {
  return process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? "";
}

export type PushOutcome =
  | { state: "granted"; subscription: PushSubscriptionJSON; created?: PushSubscription }
  | { state: "denied" }
  | { state: "unsupported" };

async function pushManager() {
  if (typeof navigator === "undefined" || !navigator.serviceWorker) return null;
  // The Pro portal can sign out outside the worker's scope.
  const worker = navigator.serviceWorker;
  const registration = worker.getRegistration ? await worker.getRegistration("/app") : await worker.ready;
  return registration?.pushManager ?? null;
}

async function browserSubscription(): Promise<PushSubscription | null> {
  try {
    const manager = await pushManager();
    return manager ? await manager.getSubscription() : null;
  } catch {
    return null;
  }
}

/** Permission must be requested during the press, including in the trial wizard. */
export async function subscribeBrowserPush(prompt = true): Promise<PushOutcome> {
  const turn = generation;
  const key = pushPublicKey();
  if (pushCapability() === "permission_denied") return { state: "denied" };
  if (pushCapability() !== "ready" || !key) return { state: "unsupported" };
  try {
    if (Notification.permission !== "granted" && (!prompt || await Notification.requestPermission() !== "granted")) {
      return { state: "denied" };
    }
    const manager = await pushManager();
    if (!manager) return { state: "unsupported" };
    const existing = await manager.getSubscription();
    if (turn !== generation) return { state: "unsupported" };
    if (existing) return { state: "granted", subscription: existing.toJSON() };
    const created = await manager.subscribe({
      userVisibleOnly: true, applicationServerKey: applicationServerKey(key),
    });
    if (turn !== generation) {
      await created.unsubscribe();
      return { state: "unsupported" };
    }
    return { state: "granted", subscription: created.toJSON(), created };
  } catch {
    return { state: "unsupported" };
  }
}

// Only an explicit opt in by this account can authorize a silent repair.
const PUSH_KEY = "openlimiter-browser-push";
function binding() {
  try {
    const value = record(JSON.parse(localStore()?.getItem(PUSH_KEY) ?? "null"));
    if (typeof value?.owner === "string" && typeof value.endpoint === "string") {
      return { owner: value.owner, endpoint: value.endpoint, publicKey: value.publicKey, pending: value.pending === true };
    }
  } catch { /* Storage is optional. */ }
  return null;
}

function remember(owner: string, subscription?: PushSubscriptionJSON, pending = false) {
  try {
    if (subscription) {
      localStore()?.setItem(PUSH_KEY, JSON.stringify({
        owner, endpoint: subscription.endpoint, publicKey: subscription.keys?.p256dh, pending,
      }));
    } else if (binding()?.owner === owner) localStore()?.removeItem(PUSH_KEY);
  } catch { /* The next open can still check the active subscription. */ }
}

let generation = 0;

export async function registerProPush(
  client: SupabaseClient,
  subscription: PushSubscriptionJSON,
  session: Session,
  created?: PushSubscription,
): Promise<ProAlertResult<boolean>> {
  const { endpoint, keys } = subscription;
  if (!endpoint || !keys?.p256dh || !keys.auth) return { ok: false, reason: "unavailable" };
  const turn = generation;
  const result = await invoke(client, {
    action: "register_push", endpoint, p256dh: keys.p256dh, auth: keys.auth,
  }, session);
  if (!result.ok || result.value.registered !== true || turn !== generation) {
    if (created && turn === generation) await created.unsubscribe().catch(() => false);
    return result.ok ? { ok: false, reason: "unavailable" } : result;
  }
  remember(session.user.id, subscription);
  return { ok: true, value: true };
}

export async function unregisterProPush(
  client: SupabaseClient,
  endpoint: string,
  session?: Session,
): Promise<ProAlertResult<boolean>> {
  const result = await invoke(client, { action: "unregister_push", endpoint }, session);
  if (!result.ok) return result;
  if (result.value.unregistered !== true) return { ok: false, reason: "unavailable" };
  return { ok: true, value: true };
}

export async function disablePhonePush(client: SupabaseClient, session: Session, endpoint: string) {
  const turn = ++generation;
  const current = await browserSubscription();
  const result = await unregisterProPush(client, endpoint, session);
  if (result.ok && turn === generation) {
    remember(session.user.id);
    if (current?.endpoint === endpoint) await current.unsubscribe().catch(() => false);
  }
  return result;
}

export async function repairPhonePush(client: SupabaseClient, session: Session, refreshKeys: boolean) {
  const prior = binding();
  if (!prior || prior.owner !== session.user.id || pushCapability() !== "ready" ||
      Notification.permission !== "granted") return;
  const turn = generation;
  const current = await browserSubscription();
  if (turn !== generation) return;
  const next = current?.toJSON();
  if (!refreshKeys && !prior.pending && next?.endpoint === prior.endpoint && next.keys?.p256dh === prior.publicKey) return;
  if (!prior.pending) {
    // A status read confirms the endpoint, but only registration confirms the keys.
    if (refreshKeys) remember(session.user.id, { endpoint: prior.endpoint });
    const previous = await readProAlertPreferences(client, prior.endpoint);
    if (!previous.ok || turn !== generation) return;
    if (!previous.value.pushRegistered) {
      remember(session.user.id);
      return;
    }
  }
  const replacement = next ? { state: "granted" as const, subscription: next } : await subscribeBrowserPush(false);
  if (replacement.state !== "granted" || turn !== generation) return;
  const { subscription } = replacement;
  // Free a slot first and remember an interrupted replacement for the next open.
  if (subscription.endpoint !== prior.endpoint) {
    const removed = await unregisterProPush(client, prior.endpoint, session);
    if (!removed.ok || turn !== generation) return;
    remember(session.user.id, subscription, true);
  }
  await registerProPush(client, subscription, session);
}

export async function phonePreferences(client: SupabaseClient, session: Session) {
  const turn = generation;
  const subscription = await browserSubscription();
  const result = await readProAlertPreferences(client, subscription?.endpoint);
  if (result.ok && subscription && turn === generation) {
    const prior = binding();
    if (result.value.pushRegistered) {
      if (!prior) remember(session.user.id, subscription.toJSON());
    } else if (!prior?.pending && prior?.endpoint === subscription.endpoint) remember(session.user.id);
  }
  return { result, endpoint: subscription?.endpoint };
}

/** Auth callbacks run under a lock. Use the departing session directly and never wait on it. */
export function releasePhonePush(session: Session | null, next?: Session | null) {
  const prior = binding();
  // After a redirect we may only have the new account. Never use it to remove the old row.
  if (!session && (!prior || prior.owner === next?.user.id)) return;
  if (session && prior && prior.owner !== session.user.id) return;
  generation++;
  remember(session?.user.id ?? prior!.owner);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  const remove = async (endpoint: string) => {
    if (!session?.access_token || controller.signal.aborted) return;
    await fetch(`${SUPABASE_URL}/functions/v1/pro-service`, {
      method: "POST", cache: "no-store", keepalive: true, signal: controller.signal,
      headers: { Authorization: `Bearer ${session.access_token}`, apikey: SUPABASE_ANON_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "unregister_push", endpoint }),
    });
  };
  void Promise.allSettled([
    prior && remove(prior.endpoint),
    browserSubscription().then(async (current) => {
      if (!current || controller.signal.aborted || binding()) return;
      await Promise.allSettled([
        current.endpoint !== prior?.endpoint && remove(current.endpoint),
        current.unsubscribe(),
      ]);
    }),
  ]).then(() => clearTimeout(timer));
}
