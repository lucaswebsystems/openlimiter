import type { AuthChangeEvent, Session, SupabaseClient } from "@/lib/account-sdk";
import { applyKeepSignedIn, createAccountClient, pendingAccountCleanup, resumeAccountClient, stopAccountClient } from "./account-client";
import { createSessionRuntime, type SessionRuntime } from "./session-poll";
import { listCloudKeys, type CloudMeterKey } from "./cloud-meter";
import { clearIntent, pendingIntent } from "./pending-intent";
import { finishPhonePush } from "./pro-notifications";
import { readProAccount, type ProEntitlement } from "./pro";
import { readSyncedApiSpend, readSyncedUsage, type SyncedApiSpend, type SyncedUsageResult } from "./synced-usage";
import type { Snapshot } from "../app/app/engine";
import { clearAccountBars, openingAccountState, readLiveSnapshots, saveAccountBars, WEB_SYNC_KEY } from "./account-bars";
import { storedAccountId } from "./account-storage";
import { hubPollIntervalMilliseconds, mostRecentObservedAt, HUB_POLL_ACTIVE_MILLISECONDS } from "./hub-polling";

export { createPhoneSessionRuntime, createSessionRuntime, SESSION_POLL_MS, type SessionRuntime } from "./session-poll";

/** Discovery and auth events share one generation so late discovery cannot undo logout. */
export function observeAccountSession(
  client: SupabaseClient,
  listener: (event: AuthChangeEvent, session: Session | null) => void,
): { unsubscribe(): void } {
  let active = true;
  let revision = 0;
  const accept = (event: AuthChangeEvent, session: Session | null) => {
    if (!active) return;
    listener(event, session);
  };
  const { data } = client.auth.onAuthStateChange((event, session) => {
    revision += 1;
    accept(event, session);
  });
  const initialRevision = revision;
  void client.auth.getSession().then(({ data }) => {
    if (revision === initialRevision) accept("INITIAL_SESSION", data.session);
  }).catch(() => {
    if (revision === initialRevision) accept("INITIAL_SESSION", null);
  });
  return { unsubscribe() { active = false; data.subscription.unsubscribe(); } };
}

export interface AccountSessionState {
  client: SupabaseClient | null;
  session: Session | null | undefined;
  keepSignedIn: boolean;
  syncEnabled: boolean;
  live: readonly Snapshot[];
  liveOwner: string | null;
  syncedUsage: SyncedUsageResult | null;
  /** The newest usage read failed. `syncedUsage` still holds the last good rows, if any. */
  usageFailed: boolean;
  signInRequired: boolean;
  syncedSpend: SyncedApiSpend[];
  cloudRows: CloudMeterKey[];
  spendFailed: boolean;
  cloudFailed: boolean;
  entitlement: ProEntitlement | null | undefined;
}

export interface AccountSessionRuntime extends SessionRuntime<AccountSessionState> {
  current(): AccountSessionState;
  refreshEntitlement(): Promise<void>;
  acceptEntitlement(userId: string | undefined, entitlement: ProEntitlement | null): void;
  changeKeepSignedIn(next: boolean): Promise<boolean>;
  setSyncEnabled(next: boolean): void;
  logout(): Promise<void>;
}

// Include time waiting on auth and response bodies, even if the transport ignores cancellation.
function bounded<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Read timed out")), 30_000);
  });
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}

/** The freeze boundary: identity, clients, private results and storage move together. */
export function createAccountSessionRuntime(): AccountSessionRuntime {
  let state = openingAccountState();
  let active = false;
  let generation = 0;
  let authRevision = 0;
  let entitlementRevision = 0;
  let readRevision = 0;
  let askingPlanOf: string | null = null;
  let subscription: { unsubscribe(): void } | undefined;
  let poll: SessionRuntime<void> | undefined;
  let flight: Promise<void> | undefined;
  let handover: Promise<boolean> | undefined;
  let locallySignedOut = false;
  const listeners = new Set<(value: AccountSessionState) => void>();
  const publish = (patch: Partial<AccountSessionState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  };
  const current = (turn: number) => active && turn === generation && storedAccountId() === state.liveOwner;
  const invalidate = () => {
    generation += 1;
    entitlementRevision += 1;
    askingPlanOf = null;
    flight = undefined;
    poll?.stop();
    poll = undefined;
  };
  const clearResults = () => publish({
    syncedUsage: null, usageFailed: false, signInRequired: false, syncedSpend: [], cloudRows: [], spendFailed: false,
    cloudFailed: false, entitlement: undefined,
  });
  const read = (): Promise<void> => {
    if (!active || locallySignedOut || pendingAccountCleanup(state.client)) return Promise.resolve();
    if (!state.syncEnabled) {
      publish({ syncedUsage: { ok: false, reason: "signed_out" }, usageFailed: false });
      return Promise.resolve();
    }
    if (flight) return flight;
    const turn = generation;
    const client = state.client;
    const revision = ++readRevision;
    // Slow spend sources must never delay fresh bars or a session refusal.
    const quota = bounded(readSyncedUsage(client)).catch((): SyncedUsageResult => ({
      ok: false, reason: "unavailable",
    })).then(answer => {
      if (!current(turn) || revision !== readRevision) return;
      /* A failed read is not an empty account. The last rows that arrived stay,
         aging under their own freshness rules, the failure is flagged for the
         hub to say, and the poll asks again. Only a definite answer replaces
         them. */
      const signInRequired = !answer.ok && answer.reason === "unauthorized";
      const failed = signInRequired || (!answer.ok && answer.reason === "unavailable");
      const refused = !answer.ok && answer.reason === "signed_out";
      if (state.session && answer.ok) saveAccountBars(state.session.user.id, answer.providers);
      if (refused) clearAccountBars();
      publish({
        ...((answer.ok || refused) && { live: [] }),
        syncedUsage: failed && state.syncedUsage?.ok === true ? state.syncedUsage : answer,
        usageFailed: failed, signInRequired,
      });
    }).finally(() => { if (flight === quota) flight = undefined; });
    void Promise.allSettled([
      bounded(readSyncedApiSpend(client)),
      client === null || !state.session ? Promise.resolve(null) : bounded(listCloudKeys(client)),
    ]).then(([spend, cloud]) => {
      if (!current(turn) || revision !== readRevision) return;
      publish({
        ...(spend.status === "fulfilled" && spend.value.ok
          ? { syncedSpend: spend.value.sources, spendFailed: false } : { spendFailed: true }),
        ...(cloud.status === "fulfilled" && cloud.value?.ok
          ? { cloudRows: cloud.value.value, cloudFailed: false } : { cloudFailed: true }),
      });
    });
    flight = quota;
    return quota;
  };
  const refreshEntitlement = async () => {
    const turn = generation;
    const revision = ++entitlementRevision;
    const client = state.client;
    if (!active || locallySignedOut || pendingAccountCleanup(state.client)) return;
    if (client === null) { publish({ entitlement: null }); return; }
    askingPlanOf = state.session?.user.id ?? null;
    try {
      const result = await bounded(readProAccount(client));
      if (current(turn) && revision === entitlementRevision) {
        publish({ entitlement: result.ok ? result.value.entitlement : undefined });
      }
    } catch {
      if (current(turn) && revision === entitlementRevision) publish({ entitlement: undefined });
    } finally {
      if (revision === entitlementRevision) askingPlanOf = null;
    }
  };
  const startPoll = () => {
    if (!active || !state.syncEnabled || !state.session || poll || pendingAccountCleanup(state.client)) return;
    poll = createSessionRuntime({
      read, wakeOnStorage: false,
      interval: () => state.syncedUsage?.ok && !state.usageFailed
        ? hubPollIntervalMilliseconds(mostRecentObservedAt(state.syncedUsage.providers))
        : HUB_POLL_ACTIVE_MILLISECONDS,
    });
    poll.start();
  };
  const applySync = (next: boolean) => {
    invalidate();
    clearResults();
    if (!next) publish({ live: [] });
    publish({ syncEnabled: next });
    startPoll();
    if (!next) void read();
    void refreshEntitlement();
  };
  const syncChanged = (event: StorageEvent) => {
    // A tab from before 3.0 clears the choice when it signs out. That switches nothing on here.
    if (event.key !== WEB_SYNC_KEY || event.newValue === null) return;
    const next = event.newValue !== "false";
    if (next !== state.syncEnabled) applySync(next);
  };
  const attach = () => {
    const revision = ++authRevision;
    const client = state.client;
    if (!client) { publish({ session: null }); void read(); return; }
    subscription = observeAccountSession(client, (event, next) => {
      if (!active || revision !== authRevision) return;
      if (locallySignedOut && event !== "SIGNED_IN") return;
      if (event === "SIGNED_IN") locallySignedOut = false;
      const previous = state.session?.user.id ?? null;
      const identity = next?.user.id ?? null;
      const liveOwner = storedAccountId() === identity ? identity : null;
      const changed = (previous ?? state.liveOwner) !== null && (previous ?? state.liveOwner) !== identity;
      if (changed || event === "SIGNED_OUT" || !next) {
        clearAccountBars();
        publish({ live: [], liveOwner });
      } else if (state.syncEnabled && state.session === undefined && !pendingAccountCleanup(client)) {
        publish({ liveOwner, live: readLiveSnapshots(liveOwner, true) });
      }
      if (previous !== identity || event === "SIGNED_OUT") {
        invalidate();
        clearResults();
      }
      if (event === "SIGNED_OUT" || (previous !== null && previous !== identity)) {
        clearIntent();
      } else if (next) pendingIntent(next.user.id);
      publish({ session: next, liveOwner });
      const cleanup = pendingAccountCleanup(client);
      if (cleanup) {
        // The sync choice may have changed meanwhile, so this looks at the state as it is then.
        void cleanup.then(() => {
          if (!active || revision !== authRevision) return;
          startPoll();
          if (state.session) void refreshEntitlement();
        });
        return;
      }
      startPoll();
      if (event === "SIGNED_IN" && state.signInRequired) void poll?.refresh();
      // No request leaves for nobody. This only says that no account is here.
      if (!next) void read();
      // Supabase awaits auth callbacks under its lock. Reads must start afterwards.
      const turn = generation;
      window.setTimeout(() => {
        if (!active || revision !== authRevision || turn !== generation) return;
        // One opening brings two events for the same person. A renewed token changes
        // no plan, and asking could itself be what renewed it.
        if (next && askingPlanOf !== next.user.id && (event !== "TOKEN_REFRESHED" || previous !== identity)) void refreshEntitlement();
        void finishPhonePush(next);
      }, 0);
    });
  };
  const changeKeepSignedIn = (next: boolean): Promise<boolean> => {
    if (handover) return handover;
    if (pendingAccountCleanup(state.client)) return Promise.resolve(false);
    if (next === state.keepSignedIn) return Promise.resolve(true);
    const request = (async () => {
      invalidate();
      const client = state.client;
      const turn = generation;
      await stopAccountClient(client);
      if (!active || turn !== generation) {
        if (active && client === state.client) await resumeAccountClient(client);
        return false;
      }
      subscription?.unsubscribe();
      subscription = undefined;
      authRevision += 1;
      if (!applyKeepSignedIn(next)) {
        await resumeAccountClient(client);
        if (active && turn === generation) { attach(); startPoll(); }
        return false;
      }
      void client?.auth.dispose();
      clearResults();
      publish({ keepSignedIn: next, client: createAccountClient(next) });
      attach();
      startPoll();
      return true;
    })().finally(() => { if (handover === request) handover = undefined; });
    handover = request;
    return request;
  };
  return {
    start() {
      if (active) return;
      active = true;
      window.addEventListener("storage", syncChanged);
      try {
        const store = window.localStorage;
        // These older snapshots had no account identity.
        store.removeItem("openlimiter-app-snapshots");
        store.removeItem("openlimiter-app-sample");
        state = { ...state, syncEnabled: store.getItem(WEB_SYNC_KEY) !== "false" };
      } catch { /* Storage is optional. */ }
      publish({ client: createAccountClient(state.keepSignedIn) });
      attach();
    },
    stop() {
      active = false;
      window.removeEventListener("storage", syncChanged);
      invalidate();
      authRevision += 1;
      subscription?.unsubscribe();
      subscription = undefined;
      if (state.client?.auth.dispose) void state.client.auth.dispose();
      else void stopAccountClient(state.client);
    },
    current: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh() {
      if (state.syncEnabled && !locallySignedOut && state.session && !pendingAccountCleanup(state.client)) {
        publish({ live: readLiveSnapshots(state.session.user.id, true) });
      }
      return poll?.refresh() ?? read();
    },
    refreshEntitlement,
    acceptEntitlement(userId, entitlement) {
      if (active && userId && userId === state.session?.user.id) publish({ entitlement });
    },
    changeKeepSignedIn,
    setSyncEnabled(next) {
      try { window.localStorage.setItem(WEB_SYNC_KEY, String(next)); } catch { /* Keep the choice in memory. */ }
      if (!next) clearAccountBars();
      applySync(next);
    },
    async logout() {
      locallySignedOut = true;
      invalidate();
      clearIntent();
      clearResults();
      clearAccountBars();
      publish({ session: null, live: [], liveOwner: null });
      try {
        await state.client?.auth.signOut({ scope: "local" });
      } catch {
        // The account client also clears local state on network failure.
      }
    },
  };
}
