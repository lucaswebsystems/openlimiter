const RELOAD_MARK = "ol-sw-reload-at";
const RELOAD_GUARD_MS = 30_000;

export function reloadedRecently(): boolean {
  try {
    const last = Number(window.sessionStorage.getItem(RELOAD_MARK) ?? "0");
    if (Date.now() - last < RELOAD_GUARD_MS) return true;
    window.sessionStorage.setItem(RELOAD_MARK, String(Date.now()));
  } catch {
    /* Storage can be unavailable; a missing guard is not worth a crash. */
  }
  return false;
}
