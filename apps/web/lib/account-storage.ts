import { SUPABASE_URL } from "./pro";

/** Where the answer to the switch is kept. Not a credential, not an account. */
export const KEEP_SIGNED_IN_KEY = "openlimiter-keep-signed-in";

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
): void {
  if (store === null) return;
  try {
    store.setItem(KEEP_SIGNED_IN_KEY, value ? "true" : "false");
  } catch {
    /* The choice still applies to this client, which was already built. */
  }
}
