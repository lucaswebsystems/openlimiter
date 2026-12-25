import { isLocale, type Locale } from "@/i18n/locales";
import { cleanCliCode, validateCliCode } from "./cli-login";

const KEY = "openlimiter-pending-intent";
// A provider return belongs to this tab. Other links can still open in another tab.
export const INTENT_TTL_MS = 10 * 60_000;
/** Every address outside the app that a sign in may come back to. Nothing else is ever followed. */
const RETURN_PATHS = ["/pro", "/pro?plan=month", "/pro?plan=year", "/pro?data=delete"] as const;
export type ReturnIntent = { kind: "return"; path: (typeof RETURN_PATHS)[number]; locale: Locale };
type Intent = { kind: "cli"; code: string } | { kind: "trial" } | { kind: "alerts" } | ReturnIntent;
type StoredIntent = Intent & { expiresAt: number; userId: string | null };
// A full or refused storage still lets this page finish what its own link asked for.
let memory: string | null = null;

function write(value: StoredIntent): boolean {
  const text = JSON.stringify(value);
  try {
    if (value.kind === "return") window.sessionStorage.setItem(KEY, text);
    else {
      try { window.sessionStorage.removeItem(KEY); } catch { /* Shared storage can still work. */ }
      window.localStorage.setItem(KEY, text);
    }
    memory = null;
    return true;
  } catch {
    memory = text;
    return false;
  }
}

/** False when the intent lives only in this page and a sign in elsewhere would lose it. */
export function rememberIntent(intent: Intent, userId: string | null = null): boolean {
  return write({ ...intent, expiresAt: Date.now() + INTENT_TTL_MS, userId });
}

export function pendingIntent(userId?: string | null): Intent | null {
  let tab = memory;
  try { tab ??= window.sessionStorage.getItem(KEY); } catch { /* Only shared links can remain. */ }
  try {
    const value = JSON.parse(tab ?? window.localStorage.getItem(KEY) ?? "null");
    if (tab === null && value?.kind === "return") return null;
    if (!value || !Number.isFinite(value.expiresAt) || value.expiresAt <= Date.now() ||
        value.expiresAt > Date.now() + INTENT_TTL_MS) {
      clearIntent();
      return null;
    }
    if (userId !== undefined) {
      const storedUserId = typeof value.userId === "string" ? value.userId : null;
      if (storedUserId !== null && storedUserId !== userId) {
        clearIntent();
        return null;
      }
      if (userId === null && storedUserId !== null) {
        clearIntent();
        return null;
      }
      if (storedUserId === null && userId !== null) {
        write({ ...value, userId });
      }
    }
    if (value.kind === "trial" || value.kind === "alerts") return { kind: value.kind };
    if (value.kind === "return" && RETURN_PATHS.includes(value.path) && isLocale(value.locale)) {
      return { kind: "return", path: value.path, locale: value.locale };
    }
    if (value.kind === "cli" && typeof value.code === "string" && validateCliCode(value.code).valid) {
      return { kind: "cli", code: cleanCliCode(value.code) };
    }
  } catch { /* Storage can be unavailable. */ }
  return null;
}

export function clearIntent(): void {
  memory = null;
  try { window.sessionStorage.removeItem(KEY); } catch { /* Nothing persisted. */ }
  try { window.localStorage.removeItem(KEY); } catch { /* Nothing persisted. */ }
}
