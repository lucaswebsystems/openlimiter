import { createClient, type Session, type SupabaseClient } from "@/lib/account-sdk";
import { SUPABASE_ANON_KEY, SUPABASE_URL } from "@/lib/pro";
import { releasePhonePush } from "./pro-notifications";
import { endPhoneSession, PHONE_DISABLED_KEY, PHONE_REVISION_KEY } from "./phone-marker";
import { accountCallback, authStorageKey, KEEP_SIGNED_IN_KEY, localStore, rejectedSignInLinks, rememberSentAddress, sessionStore, WEB_SYNC_KEY, writeKeepSignedIn, type SessionStore } from "./account-storage";
import { cliReturnPath } from "./cli-login";
import { CODE_EMAIL } from "./sign-in";
import { THEME_STORAGE_KEY } from "./theme";

export {
  authStorageKey, KEEP_SIGNED_IN_KEY, KEEP_SIGNED_IN_DEFAULT, readKeepSignedIn, writeKeepSignedIn, type SessionStore,
} from "./account-storage";

/**
 * The account client, and the one choice a reader makes about how long it
 * lasts.
 *
 * WHY THIS IS NOT A FLAG ON A LIVE CLIENT
 * ---------------------------------------
 * "Keep me signed in" is not a feature of the auth service. A session lives
 * wherever the client was told to put it, and the client is told once, when it
 * is constructed: the storage it writes the refresh token into cannot be
 * changed afterwards. So the switch is read before the client exists, the
 * client is built around the answer, and flipping the switch builds a new one.
 * On means this browser's local storage, which survives the window closing.
 * Off means session storage, which does not: close the tab and the session is
 * gone, which is exactly what somebody on a shared machine is asking for.
 *
 * The preference itself is a boolean, and it lives in local storage in both
 * states, because a reader who turned the switch off still expects it to be
 * off next time. It is not a credential and it names no account.
 *
 * REPLACING A CLIENT IS A HANDOVER, NOT A CONSTRUCTION
 * ----------------------------------------------------
 * Two clients built against the same project both refresh the same refresh
 * token on a timer, and a refresh token is single use: the second one to fire
 * presents a token the first already spent, the service rejects it, and the
 * reader is signed out by a switch that promised the opposite. So the old
 * client's refresh ticker is stopped before anything moves, and the caller
 * drops its auth listener at the same time. `stopAccountClient` and
 * `resumeAccountClient` are that pair, and the second exists because a move
 * that fails has to leave the old client exactly as it was found.
 *
 * WHY THE ADAPTER RESOLVES LATE
 * -----------------------------
 * Every method below asks for its store at the moment it is called rather than
 * holding one. The dashboard builds its client while rendering, which happens
 * on the server as well as in the browser, and a module that reaches for
 * `window` at construction would take the whole route down. Reaching for it
 * inside a call cannot: on a server there is no call.
 */

const accountCleanup = new WeakMap<SupabaseClient, Promise<void>>();

/** New account reads wait until the departing account's private storage is gone. */
export function pendingAccountCleanup(client: SupabaseClient | null): Promise<void> | undefined {
  return client ? accountCleanup.get(client) : undefined;
}

/** A store the move can walk, which the browser's two both are. */
export interface EnumerableStore extends SessionStore {
  readonly length: number;
  key: (index: number) => string | null;
}

/**
 * Everything one session occupies, named by the one prefix it all hangs off.
 *
 * The session itself sits under the key above, and the auth library parks
 * whatever else a flow needs beside it under that same key plus a suffix: the
 * code verifier during an exchange, and the flow state a provider round trip
 * leaves behind. Naming two of those and moving only those would strand the
 * third, so the rule is the prefix and nothing but the prefix.
 *
 * The prefix ends in the project reference, which is what keeps this honest in
 * the other direction: another Supabase project on the same origin has a
 * different reference, so none of its keys can begin with ours and none of
 * them is ever carried away. Signing another product's reader out is exactly
 * what a looser match on `sb-` would do.
 */
export function authStoragePrefix(url: string = SUPABASE_URL): string | null {
  return authStorageKey(url);
}

/** Every key in a store that belongs to this project's session. */
function sessionKeysIn(store: EnumerableStore, prefix: string): string[] | null {
  const keys: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key === null) return null;
      if (key.startsWith(prefix)) keys.push(key);
    }
  } catch {
    return null;
  }
  return keys;
}

/** Whether the move happened. A refusal is a state the card has a sentence for. */
export type MoveOutcome = { ok: true; moved: number } | { ok: false };

/**
 * Carry a live session across when the switch moves, or carry nothing.
 *
 * Four phases, and the order is the whole safety of it: find every key of ours
 * in the source and remember what the target already held under those names,
 * write them across and read each one back to prove it landed, then remove
 * them from the source. Any refusal, or a write that reads back as something
 * else, undoes everything: the target is put back to exactly what it held,
 * including values that were already there, and the source is left whole. The
 * worst case is a switch that did not move rather than a session that exists
 * in neither place, and the caller keeps its old client and its old answer
 * when this says no.
 */
export function moveAuthSession(
  from: EnumerableStore | null,
  to: SessionStore | null,
  prefix: string | null,
): MoveOutcome {
  if (from === null || to === null || from === to || !prefix) return { ok: false };

  const keys = sessionKeysIn(from, prefix);
  if (keys === null) return { ok: false };
  if (keys.length === 0) return { ok: true, moved: 0 };

  const carried: [string, string][] = [];
  /* What the target already held under these names. A store is allowed to be
     holding an older session of ours, and losing it on a failed move would be
     this function destroying the very thing it exists to protect. */
  const displaced = new Map<string, string | null>();

  const restoreTarget = (): void => {
    for (const [key, value] of displaced) {
      try {
        if (value === null) to.removeItem(key);
        else to.setItem(key, value);
      } catch {
        /* Both stores are refusing; the caller keeps its old client. */
      }
    }
  };

  try {
    for (const key of keys) {
      const value = from.getItem(key);
      if (value === null) return { ok: false };
      carried.push([key, value]);
      displaced.set(key, to.getItem(key));
    }
    for (const [key, value] of carried) {
      to.setItem(key, value);
      if (to.getItem(key) !== value) throw new Error("write not readable");
    }
  } catch {
    restoreTarget();
    return { ok: false };
  }

  try {
    for (const [key] of carried) {
      from.removeItem(key);
      if (from.getItem(key) !== null) throw new Error("removal refused");
    }
  } catch {
    /* A source that will not let go would leave the session readable in a
       store the reader asked to be free of it, so the move is undone whole. */
    for (const [key, value] of carried) {
      try {
        from.setItem(key, value);
      } catch {
        /* Nothing more can be done for a store refusing in both directions. */
      }
    }
    restoreTarget();
    return { ok: false };
  }

  return { ok: true, moved: carried.length };
}

/** Move a session between the two stores this browser has, either direction. */
export function applyKeepSignedIn(keep: boolean): boolean {
  const local = localStore();
  const session = sessionStore();
  const prefix = authStoragePrefix();
  if (!local || !session) return false;
  try {
    const previous = local.getItem(KEEP_SIGNED_IN_KEY);
    // The next visit must find the session where this visit left it.
    if (writeKeepSignedIn(keep, local) &&
        moveAuthSession(keep ? session : local, keep ? local : session, prefix).ok) return true;
    if (previous === null) local.removeItem(KEEP_SIGNED_IN_KEY);
    else local.setItem(KEEP_SIGNED_IN_KEY, previous);
  } catch { /* Keep the original client on a refused store. */ }
  return false;
}

/**
 * Stop a client from refreshing before another one is built around the same
 * session. Its own errors are its own: a client that will not stop is still a
 * client the caller is about to abandon, and throwing here would leave the
 * switch stuck.
 */
export async function stopAccountClient(client: SupabaseClient | null): Promise<void> {
  if (client === null) return;
  try {
    await client.auth.stopAutoRefresh();
  } catch {
    /* Nothing further to do; the caller decides what happens next. */
  }
}

/** Put a client back the way it was, for a move that did not happen. */
export async function resumeAccountClient(client: SupabaseClient | null): Promise<void> {
  if (client === null) return;
  try {
    await client.auth.startAutoRefresh();
  } catch {
    /* The session still refreshes on its own next visit. */
  }
}

/**
 * The store the client writes into, resolved at the moment it is asked.
 *
 * A store that is missing answers as an empty one rather than throwing, so a
 * browser with storage switched off signs in for as long as the tab lives and
 * never crashes the route on the way.
 */
export function sessionStorageAdapter(keep: boolean, channel?: string): SessionStore {
  const pick = (): Storage | null => (keep ? localStore() : sessionStore());
  // The SDK also names its broadcast channel with this key. Only the stored keys survive a reload.
  const prefix = channel && authStorageKey();
  const stored = (key: string) => channel && prefix ? key.replace(channel, prefix) : key;
  return {
    getItem: (key) => {
      try {
        return pick()?.getItem(stored(key)) ?? null;
      } catch {
        return null;
      }
    },
    setItem: (key, value) => {
      try {
        pick()?.setItem(stored(key), value);
      } catch {
        /* The session stays in memory for this page. */
      }
    },
    removeItem: (key) => {
      try {
        pick()?.removeItem(stored(key));
      } catch {
        /* Nothing to remove from a store that will not answer. */
      }
    },
  };
}

/** Remove the departing identity from both stores, keeping a newly accepted session and what names no account. */
export function clearPrivateSessionState(next: Session | null = null, departing?: string): boolean {
  void endPhoneSession();
  return clearPrivateStorage(next, departing);
}

export function clearPrivateStorage(next: Session | null, departing?: string): boolean {
  const prefix = authStoragePrefix();
  let cleared = true;
  for (const store of [localStore(), sessionStore()]) {
    if (!store) { cleared = false; continue; }
    try {
      // The other store can belong to a separate login.
      const saved = (key: string) => {
        const value = store.getItem(key);
        try { return value && JSON.parse(value); }
        catch { return null; }
      };
      const owner = prefix && saved(prefix)?.user?.id;
      const otherLogin = owner && owner !== departing && owner !== next?.user.id;
      const keys = Array.from({ length: store.length }, (_, index) => store.key(index));
      for (const key of keys) {
        if (!key) { cleared = false; continue; }
        if (key === KEEP_SIGNED_IN_KEY || key === WEB_SYNC_KEY || key === THEME_STORAGE_KEY || key === PHONE_DISABLED_KEY ||
            key === PHONE_REVISION_KEY || key.startsWith("openlimiter-phone-renew:")) continue;
        if (next && key === prefix && owner === next.user.id) continue;
        if (!(prefix && key.startsWith(prefix)) && !key.startsWith("openlimiter-")) continue;
        try {
          if (departing) {
            const id = /^openlimiter-(?:onboarded-|card-order-v1:user:)(.+)$/u.exec(key)?.[1] ??
              (key.startsWith("openlimiter-") && saved(key)?.owner);
            if (id ? id !== departing : otherLogin) continue;
          }
          store.removeItem(key);
          if (store.getItem(key) !== null) cleared = false;
        } catch { cleared = false; }
      }
    } catch { cleared = false; }
  }
  return cleared;
}

/**
 * The one rule for where a provider comes back to. Only the paths the auth
 * service already allows; any other page is remembered as an intent (lib/pending-intent.ts).
 * Pairing fragments never travel to an auth server.
 */
export function accountReturnDestination(href: string): string {
  const url = new URL(href);
  if (url.pathname === "/app/cli") return cliReturnPath(url.searchParams);
  if (url.pathname === "/app/pair") return "/app/pair";
  return url.pathname === "/app" && url.searchParams.get("trial") === "1" ? "/app?trial=1" : "/app";
}

function accountRedirect(): string {
  return window.location.origin + accountReturnDestination(window.location.href);
}

/**
 * One account client, built around the answer to the switch.
 *
 * It is the same client the hub reads synced usage with, so there is one
 * session on this surface rather than one per concern. The adapter keeps the
 * original keys even when each tab has its own channel, so existing sessions
 * and pending sign ins survive. A deployment with no hosted address builds
 * nothing and says so by returning null, which is the state the sign in card
 * already draws.
 */
export function createAccountClient(keep: boolean): SupabaseClient | null {
  if (SUPABASE_URL === "" || SUPABASE_ANON_KEY === "") return null;
  const storageKey = authStorageKey();
  const callback = accountCallback();
  const channel = !keep && storageKey ? crypto.randomUUID() : undefined;
  const storage = sessionStorageAdapter(keep, channel);
  const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }),
    persistSession: true,
    autoRefreshToken: true,
    flowType: "pkce",
    // A function here only gates implicit callbacks. The SDK checks PKCE separately.
    detectSessionInUrl: callback === "pkce",
    storage,
    ...(storageKey === null ? {} : { storageKey: channel ?? storageKey }),
  });
  if (callback) {
    // A missing verifier is silently skipped. Only a successful exchange removes the code.
    void client.auth.initialize().then(() => {
      if (!accountCallback()) return;
      const url = new URL(window.location.href);
      const answer = (key: string) => url.searchParams.get(key) ?? new URLSearchParams(url.hash.slice(1)).get(key);
      // Pressing Cancel at the provider is no broken link and needs no explanation.
      if (answer("error") !== "access_denied" || answer("error_code") === "otp_expired") rejectedSignInLinks.add(client);
      url.hash = "";
      for (const key of ["code", "sb_flow_id", "error", "error_code", "error_description"]) url.searchParams.delete(key);
      try { window.history.replaceState(window.history.state, "", url); }
      catch { /* Still offer another link if history is unavailable. */ }
    });
  }
  // No caller chooses where a sign in comes back to.
  const oauth = client.auth.signInWithOAuth.bind(client.auth);
  client.auth.signInWithOAuth = (credentials) => {
    return oauth({ ...credentials, options: { ...credentials.options, redirectTo: accountRedirect() } });
  };
  const otp = client.auth.signInWithOtp.bind(client.auth);
  client.auth.signInWithOtp = (credentials) => "email" in credentials
    ? otp({ ...credentials, options: { ...credentials.options, emailRedirectTo: CODE_EMAIL } }) : otp(credentials);
  let current: Session | null = null;
  const signOut = client.auth.signOut.bind(client.auth);
  let signingOut: ReturnType<typeof signOut> | undefined;
  client.auth.signOut = (options) => {
    if (options?.scope === "others") return signOut(options);
    if (signingOut) return signingOut;
    const departing = current;
    if (departing) releasePhonePush(departing);
    current = null;
    // Fence phone reads now, but leave the account token for revocation.
    void endPhoneSession();
    signingOut = signOut(options).finally(() => {
      clearPrivateStorage(current, departing?.user.id);
      signingOut = undefined;
    });
    return signingOut;
  };
  client.auth.onAuthStateChange((event, session) => {
    if (session) {
      rejectedSignInLinks.delete(client);
      rememberSentAddress(null);
    }
    const departing = current;
    current = session;
    if (departing?.user.id !== session?.user.id) releasePhonePush(departing, session);
    if (event === "SIGNED_OUT") {
      if (!signingOut && departing) clearPrivateSessionState(null, departing.user.id);
    } else if (departing && departing.user.id !== session?.user.id) {
      void endPhoneSession();
      // SIGNED_IN has already replaced storage. Use the same revocation primitive
      // as auth.signOut with the retained departing token, leaving the new login intact.
      // Defer until all auth listeners have invalidated their displayed results.
      const cleanup = Promise.resolve().then(() => client.auth.admin.signOut(departing.access_token, "local"))
        .catch(() => { /* Local cleanup is required even when revocation fails. */ })
        .then(() => {
          clearPrivateStorage(current, departing.user.id);
          if (accountCleanup.get(client) === cleanup) accountCleanup.delete(client);
        });
      accountCleanup.set(client, cleanup);
    }
  });
  return client;
}
