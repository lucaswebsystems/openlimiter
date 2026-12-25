const RELOAD_MARK = "ol-sw-reload-at";
const RELOAD_GUARD_MS = 30_000;

export function reloadedRecently(): boolean {
  try {
    const last = Number(window.sessionStorage.getItem(RELOAD_MARK) ?? "0");
    if (Date.now() - last < RELOAD_GUARD_MS) return true;
    const mark = String(Date.now());
    window.sessionStorage.setItem(RELOAD_MARK, mark);
    return window.sessionStorage.getItem(RELOAD_MARK) !== mark;
  } catch {
    // Without a saved mark the next page would reload again.
    return true;
  }
}
