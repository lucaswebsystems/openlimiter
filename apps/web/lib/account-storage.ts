import type { SupabaseClient } from "@/lib/account-sdk";
import { terminalCode } from "./cli-login";
import { SUPABASE_URL } from "./pro";

/** Where the answer to the switch is kept. Not a credential, not an account. */
export const KEEP_SIGNED_IN_KEY = "openlimiter-keep-signed-in";
/** Off is a choice about this browser. It names no account and outlives a sign out. */
export const WEB_SYNC_KEY = "openlimiter-web-sync-enabled";

/** What the switch reads as before anybody has touched it. */
export const KEEP_SIGNED_IN_DEFAULT = true;

/** The shape the auth client asks of a place to keep a session. */
export interface SessionStore {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export function localStore(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    /* A browser with storage refused decides nothing here. */
    return null;
  }
}

export function sessionStore(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    /* Same answer, same reason. */
    return null;
  }
}

const SENT_KEY = "openlimiter-sign-in-sent";

/** How long the service accepts a code after sending it. */
const CODE_LIFE_MS = 60 * 60_000;

/**
 * Remember, for this tab only, where a sign in email just went, or forget it.
 *
 * iOS may drop the page while the person reads their mail, and the code field has to be
 * there when they come back. The code itself is never kept.
 */
export function rememberSentAddress(email: string | null): void {
  try {
    if (email === null) sessionStore()?.removeItem(SENT_KEY);
    else sessionStore()?.setItem(SENT_KEY, JSON.stringify({ email, sentAt: Date.now() }));
  } catch { /* The field stays for as long as the page does. */ }
}

export function sentAddress(): string | null {
  try {
    const sent = JSON.parse(sessionStore()?.getItem(SENT_KEY) ?? "null");
    if (sent === null) return null;
    const age = Date.now() - sent.sentAt;
    if (typeof sent.email === "string" && age >= 0 && age < CODE_LIFE_MS) return sent.email;
  } catch { /* An unreadable entry is no address. */ }
  rememberSentAddress(null);
  return null;
}

/**
 * The name this deployment's auth client keeps its session under.
 *
 * It is the formula the client itself uses, spelled out here rather than
 * guessed at, and then handed back to the client as its `storageKey` so the
 * two can never be different things.
 */
export function authStorageKey(url: string = SUPABASE_URL): string | null {
  if (url === "") return null;
  try {
    const host = new URL(url).hostname;
    const reference = host.split(".")[0] ?? "";
    return reference === "" ? null : `sb-${reference}-auth-token`;
  } catch {
    return null;
  }
}

// The card can explain a failed return without retaining anything from the link.
export const rejectedSignInLinks = new WeakSet<SupabaseClient>();

export function accountCallback(): "pkce" | "invalid" | null {
  if (typeof window === "undefined") return null;
  const { hash, search, pathname } = window.location;
  const query = new URLSearchParams(search);
  const fragment = new URLSearchParams(hash.slice(1));
  if (fragment.has("access_token") || fragment.has("refresh_token") ||
      ["error", "error_code", "error_description"].some(key => fragment.has(key) || query.has(key))) return "invalid";
  if (pathname !== "/app" && pathname !== "/app/cli") return null;
  const codes = query.getAll("code");
  if (!codes.length || (pathname === "/app/cli" && terminalCode(codes[0]))) return null;
  return codes.length === 1 && codes[0] ? "pkce" : "invalid";
}

export function returningToAccount(): boolean {
  return accountCallback() !== null;
}

// This identity can select a local display document, never authorize a request.
export function storedAccountId(): string | null {
  const key = authStorageKey();
  if (!key || typeof window === "undefined") return null;
  try {
    const storage = readKeepSignedIn() ? window.localStorage : window.sessionStorage;
    const session = JSON.parse(storage.getItem(key) ?? "null");
    const id = session?.user?.id;
    return typeof id === "string" && id && typeof session.access_token === "string" &&
      session.access_token && typeof session.refresh_token === "string" && session.refresh_token ? id : null;
  } catch { return null; }
}

/**
 * The reader's answer, or the default.
 *
 * Only the exact string a write produces counts as off. Anything else, an
 * absent key, a value left by an older build, a store that threw, reads as the
 * default, so the failure mode of this function is the friendly one.
 */
export function readKeepSignedIn(store: SessionStore | null = localStore()): boolean {
  if (store === null) return KEEP_SIGNED_IN_DEFAULT;
  try {
    const raw = store.getItem(KEEP_SIGNED_IN_KEY);
    if (raw === null) return KEEP_SIGNED_IN_DEFAULT;
    return raw !== "false";
  } catch {
    return KEEP_SIGNED_IN_DEFAULT;
  }
}

/** Record the answer, so the next visit opens the switch where it was left. */
export function writeKeepSignedIn(
  value: boolean,
  store: SessionStore | null = localStore(),
): boolean {
  if (store === null) return false;
  try {
    store.setItem(KEEP_SIGNED_IN_KEY, String(value));
    return store.getItem(KEEP_SIGNED_IN_KEY) === String(value);
  } catch {
    return false;
  }
}
