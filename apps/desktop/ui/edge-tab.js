/* Native code owns hover, Escape, placement and focus. The tab shows the mark
   and, when something needs a look now, one small pill; it never displays an
   account identifier. */
import { say } from "./names.js";

/** A saved theme wins; otherwise the tab and panel follow the system, as the desktop around them does. */
export function followTheme(doc, win) {
  const system = win.matchMedia("(prefers-color-scheme: light)");
  const apply = () => {
    let saved;
    try { saved = win.localStorage.getItem("openlimiter-theme"); } catch { /* Use the system preference. */ }
    doc.documentElement.dataset.theme = ["light", "dark"].includes(saved) ? saved : system.matches ? "light" : "dark";
  };
  apply();
  system.addEventListener("change", apply);
  win.addEventListener("storage", apply);
  return () => { system.removeEventListener("change", apply); win.removeEventListener("storage", apply); };
}

export function edgeSummary(snapshot) {
  const accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : [];
  const sessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
  // A limit at 80 percent or more, or an agent waiting or failed: something to
  // look at now. Connections flags wait for the Connections tab.
  const attention = accounts.filter(row => row && (
    (typeof row.availability === "string" && !["available", "unlimited"].includes(row.availability)) ||
    ["orange", "red"].includes(row.band) || row.sessions?.waiting > 0
  )).length + sessions.filter(row => row?.state === "waiting" || row?.outcome === "failed").length;
  return {
    accounts: accounts.filter(row => row?.availability === "available" && Number.isFinite(row.value)).length,
    sessions: sessions.length,
    attention,
  };
}

export function renderEdge(doc, snapshot) {
  const summary = edgeSummary(snapshot);
  const badge = doc.querySelector("#attention");
  if (badge) badge.hidden = summary.attention === 0;
  const tab = doc.querySelector(".edge-tab");
  tab?.classList.toggle("open", snapshot?.window?.cardOpen === true);
  tab?.setAttribute("aria-label", summary.attention ? `OpenLimiter, ${say("attentionTitle")}` : "OpenLimiter");
}

/* What can change the tab: the readings, an agent, the panel opening or closing.
   The names are backend.js's and edge-panel.js's, kept here so this window stays small. */
export const EDGE_EVENTS = ["desktop-view-changed", "activity-changed", "edge-panel-shown"];

/** Reads when native code says something changed. The slow check only covers an event that got lost. */
export function startEdge(doc, tauri, schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout) {
  let stopped = false;
  let pending = false;
  let again = false;
  let timer;
  let retry = 0;
  async function refresh() {
    cancel(timer);
    if (stopped || doc.visibilityState === "hidden") return;
    if (pending) { again = true; return; }
    pending = true;
    let wait;
    try {
      const snapshot = await tauri.core.invoke("plugin:rail|rail_snapshot", {});
      if (!stopped) renderEdge(doc, snapshot);
      retry = 0;
      const hidden = snapshot?.window?.visible === false || snapshot?.window?.suppressed;
      if (!hidden && (snapshot?.accounts?.length || snapshot?.sessions?.length)) wait = 30_000;
    } catch {
      wait = retry = Math.min(60_000, retry * 2 || 1_000);
    } finally {
      pending = false;
      const changed = again;
      again = false;
      if (!stopped && doc.visibilityState !== "hidden") {
        if (changed && !retry) void refresh();
        else if (wait) timer = schedule(refresh, wait);
      }
    }
  }
  const unlisteners = [];
  for (const name of EDGE_EVENTS) {
    Promise.resolve(tauri.event.listen(name, refresh)).then((stop) => {
      if (stopped) stop();
      else unlisteners.push(stop);
    }).catch(() => {});
  }
  doc.addEventListener("visibilitychange", refresh);
  void refresh();
  return () => {
    stopped = true;
    cancel(timer);
    unlisteners.forEach((stop) => stop());
    doc.removeEventListener("visibilitychange", refresh);
  };
}

if (typeof document !== "undefined" && document.body?.dataset.surface === "tab" && globalThis.window?.__TAURI__?.core?.invoke) {
  if (/Mac/u.test(navigator.platform)) document.documentElement.classList.add("opaque");
  const stopTheme = followTheme(document, window);
  const stop = startEdge(document, window.__TAURI__);
  window.addEventListener("pagehide", () => { stop(); stopTheme(); }, { once: true });
}
