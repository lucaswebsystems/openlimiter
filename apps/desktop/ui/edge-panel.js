/*
 * The edge panel's content. Native code owns hover, placement, focus and the
 * delayed close; this file reads the same projection Home reads and draws it
 * with the same functions, so the two can never tell a different story.
 *
 * Native code also sizes the window. Whenever its content changes size the
 * panel reports the height it needs, and native gives it that height up to
 * the whole work area, so the panel scrolls only on a screen too short for
 * it. It is told when it is shown or hidden, and ticks only while it is seen.
 *
 * Its blocks follow the provider order every surface shares, and move by
 * their grips (reorder.js). The panel never takes focus, so it gets the
 * pointer drag and the grip's menu; while either is under way it holds itself
 * open, and a native Escape ends the drag or the menu before the panel.
 *
 * Its refresh button is the window's: the same pass over the providers Home
 * has in play, the same busy state and the same sentences (home-refresh.js).
 */
import { holdReadings, limitsKey, limitsModel, officialMark, patchLimits, projectReadings, renderLimits, updatedLabel } from "./readings.js";
import { createOrderStore, ORDER_CHANGED_EVENT, reorderList } from "./reorder.js";
import { agentsModel, locateSentence, renderAgents, runningLabel } from "./agents.js";
import { bindHomeRefresh, freshestObservation } from "./home-refresh.js";
import { homeProviders } from "./home-state.js";
import { readConfiguredProviders, readRemovedProviders } from "./configured-providers.js";
import { normalizeConnectionList, VIEW_CHANGED_EVENT } from "./backend.js";
import { say } from "./names.js";
import { followTheme } from "./edge-tab.js";

/** Bring the main window forward; resolves false when it does not exist. */
export async function openMainWindow(tauri) {
  const main = await tauri?.window?.Window?.getByLabel("main");
  if (!main) return false;
  await main.show();
  await main.unminimize();
  await main.setFocus();
  return true;
}

/** Sent by native code whenever the panel is shown (true) or hidden (false). */
export const PANEL_SHOWN_EVENT = "edge-panel-shown";
/** Sent by native code when it ends the panel's hold: an Escape while held,
    or the pointer away from an open menu. */
export const PANEL_RELEASE_EVENT = "edge-panel-release";

/**
 * The height the panel's content needs, in CSS pixels: the card's own head and
 * foot (the card as drawn minus the scroller's visible part), plus the content
 * the scroller holds, plus the inset around the card (none where the card
 * fills the window). The content is measured on its own wrapper, never on the
 * scroller: where the card is stretched to the window (macOS) the scroller is
 * as tall as the window whatever it holds, and the panel could never shrink.
 * Boxes are measured unrounded and the sum rounded up once: rounded heights
 * can come out a fraction short, and a fraction short is a scrollbar.
 */
export function naturalHeight(card, scroll, content) {
  const height = (element) => element.getBoundingClientRect().height;
  return Math.ceil(2 * card.offsetTop + height(card) - height(scroll) + height(content));
}

/**
 * The first draw sizes the panel. Subsequent changes arrive by event.
 * Only visible countdowns and ages need a clock.
 */
export function startPanel(doc, tauri, { schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout,
  now = () => new Date().toISOString(), interval = 60_000 } = {}) {
  const invoke = tauri.core.invoke;
  const $ = (id) => doc.getElementById(id);
  const view = {
    card: $("panel-card"), scroll: $("panel-scroll"), content: $("panel-content"),
    updated: $("panel-updated"), agents: $("panel-agents"), agentRows: $("panel-agent-rows"), note: $("panel-note"),
    limits: $("panel-limits"), state: $("panel-state"), stateTitle: $("panel-state-title"), stateDetail: $("panel-state-detail"),
    running: $("panel-running"), runningText: $("panel-running-text"), open: $("panel-open"),
    refresh: $("panel-refresh"), refreshStatus: $("panel-refresh-status"),
  };
  let stopped = false;
  let pending = false;
  // Asked again while a read was under way: one more read when it ends.
  let again = false;
  // Waiting for the next read to land, and told whether it read the cache.
  let waiting = [];
  let timer;
  let drawnLimits = "";
  let drawnAgents = "";
  let reported = 0;
  // The rows last drawn, so a failed read keeps what is still fresh of them.
  let held = [];
  let sessions = null;
  let sampledAt = 0;
  const listen = tauri.event?.listen;
  let shown = typeof listen !== "function";
  let unlisten = null;

  const reportHeight = () => {
    const height = naturalHeight(view.card, view.scroll, view.content);
    if (!Number.isFinite(height) || height <= 0 || height === reported) return;
    reported = height;
    void Promise.resolve(invoke("plugin:rail|rail_card_height", { height })).catch(() => {});
  };
  // Rows that change size after a draw (a font arriving, a line wrapping) report too, as does the refresh sentence.
  const resized = typeof ResizeObserver === "function" ? new ResizeObserver(() => reportHeight()) : null;
  resized?.observe(view.content);
  resized?.observe(view.refreshStatus);

  /* The order, through the same two commands and event as the window. */
  const settled = (promise) => Promise.resolve(promise).then((value) => ({ ok: true, value }), () => ({ ok: false }));
  const order = createOrderStore({
    read: () => settled(invoke("provider_order")),
    write: (input) => settled(invoke("set_provider_order", { input })),
    listen: typeof listen === "function" ? (handler) => listen(ORDER_CHANGED_EVENT, handler) : null,
  });
  const list = reorderList(doc, view.limits, {
    store: order,
    render: (model) => renderLimits(doc, view.limits, model, { compact: true, grips: true }),
    hold: (held, kind) => void Promise.resolve(invoke("plugin:rail|rail_card_hold", { held, menu: kind === "menu" })).catch(() => {}),
    scroller: view.scroll,
  });

  const state = (title, detail = "") => {
    view.state.hidden = title === null;
    view.stateTitle.textContent = title ?? "";
    view.stateDetail.textContent = detail;
  };
  const locate = async (sessionId) => {
    let result;
    try { result = await invoke("plugin:activity|activity_locate", { sessionId }); } catch { result = "unavailable"; }
    if (!stopped) view.note.textContent = locateSentence(result);
  };

  function paintAgents(at) {
    const elapsed = Math.max(0, Math.floor((Date.parse(at) - sampledAt) / 1000));
    const agents = agentsModel(sessions?.map(session => Number.isSafeInteger(session.elapsedSeconds)
      ? { ...session, elapsedSeconds: session.elapsedSeconds + elapsed } : session), Date.parse(at));
    const agentKey = JSON.stringify(agents);
    if (agentKey !== drawnAgents) {
      drawnAgents = agentKey;
      renderAgents(doc, view.agentRows, agents ?? [], { locate, markFor: officialMark });
    }
    view.agents.hidden = !agents?.length;
    view.runningText.textContent = runningLabel(agents);
    view.running.toggleAttribute("data-live", Boolean(agents?.some(agent => agent.state === "waiting" || agent.state === "busy")));
  }

  function tick() {
    if (stopped || !shown) return;
    const at = now();
    patchLimits(view.limits, limitsModel(held, at, order.state), { compact: true });
    view.updated.textContent = held.length ? updatedLabel(freshestObservation(held), at) : "";
    paintAgents(at);
    timer = schedule(tick, interval);
  }

  async function refresh() {
    if (stopped) return;
    if (pending) {
      again = true;
      return;
    }
    cancel(timer);
    pending = true;
    again = false;
    const served = waiting;
    waiting = [];
    let read = false;
    const at = now();
    try {
      const [cache, rail, poll] = await Promise.allSettled([
        invoke("read_cache"), invoke("plugin:rail|rail_snapshot", {}), invoke("claude_poll_enabled"),
      ]);
      const projected = cache.status === "fulfilled" ? projectReadings(cache.value, at) : null;
      read = projected !== null && !projected.cacheError;
      if (stopped) return;
      held = projected?.snapshots ?? holdReadings(held, at, poll.status === "fulfilled" && poll.value?.enabled === true);
      const model = limitsModel(held, at, order.state);
      // With the order's generation: a save that did not land redraws from the order on disk.
      const key = limitsKey(model) + "@" + order.generation;
      if (key !== drawnLimits) {
        drawnLimits = key;
        list.draw(model);
      } else {
        patchLimits(view.limits, model, { compact: true });
      }
      view.limits.hidden = model.length === 0;
      view.updated.textContent = model.length ? updatedLabel(freshestObservation(held), at) : "";
      if (model.length) state(null);
      else if (!read) state(say("unavailable"));
      else state(say("emptyTitle"), say("emptyPanel"));
      sessions = rail.status === "fulfilled" && Array.isArray(rail.value?.sessions) ? rail.value.sessions : null;
      sampledAt = Date.parse(at);
      paintAgents(at);
      reportHeight();
    } finally {
      pending = false;
      served.forEach((resolve) => resolve(read));
      if (!stopped && again) void refresh();
      else if (!stopped && shown) timer = schedule(tick, interval);
    }
  }
  /* A read that starts no earlier than this, and whether it read the cache:
     one under way when asked is already too old. */
  const reread = () => stopped ? Promise.resolve(false) : new Promise((resolve) => {
    waiting.push(resolve);
    void refresh();
  });

  /* Refresh asks for the window's pass, over the providers Home has in play
     (set up, found, connected or showing, never one a person removed), then
     reads again so the time says when it landed. */
  bindHomeRefresh({
    button: view.refresh,
    status: view.refreshStatus,
    readNow: async () => {
      await reread();
      const [detected, connected] = await Promise.all([settled(invoke("list_detected_providers")), settled(invoke("list_connections"))]);
      const providers = homeProviders(readConfiguredProviders(), detected.ok ? detected.value : null,
        connected.ok ? normalizeConnectionList(connected.value) : [], held, readRemovedProviders());
      return settled(invoke("refresh_home", { providers: providers.map((provider) => provider.toLowerCase()) }));
    },
    repaint: reread,
  });

  const close = () => void invoke("plugin:rail|rail_card_close", {}).catch(() => {});
  const openApp = async () => {
    const opened = await openMainWindow(tauri).catch(() => false);
    view.note.textContent = opened ? "" : "OpenLimiter did not open. Use its tray icon.";
    if (opened) close();
  };
  // A drag or the reorder menu takes Escape first; only then is it the panel's.
  const escape = (event) => { if (event.key === "Escape" && !list.escape()) close(); };
  // Opening also catches up after a suspended webview.
  let heard = false;
  const onShown = (event) => {
    heard = true;
    shown = event?.payload === true;
    cancel(timer);
    if (shown) void refresh();
    else list.cancel();
  };
  view.open.addEventListener("click", openApp);
  doc.addEventListener("keydown", escape);
  const unlisteners = [];
  const hear = (name, handler) => {
    if (typeof listen !== "function") return;
    Promise.resolve(listen(name, handler)).then((stop) => {
      if (stopped) return stop?.();
      unlisteners.push(stop);
    }).catch(() => {});
  };
  hear(VIEW_CHANGED_EVENT, refresh);
  hear("activity-changed", () => { if (shown) void refresh(); });
  hear(PANEL_RELEASE_EVENT, () => list.cancel());
  // An order written here, in the window or in Settings: draw it.
  const unsubscribe = order.subscribe(() => void refresh());
  void order.load();

  if (!shown) {
    Promise.resolve(listen(PANEL_SHOWN_EVENT, onShown)).then(async (stop) => {
      if (stopped) return stop?.();
      unlisten = stop;
      /* A panel already open when the listener arrived missed its shown
         event: the snapshot says whether it is open. An event heard since is
         newer than the snapshot, so it wins. */
      const rail = await Promise.resolve(invoke("plugin:rail|rail_snapshot", {})).catch(() => null);
      if (!stopped && !heard && rail?.window?.cardOpen === true) onShown({ payload: true });
    }).catch(() => { shown = true; void refresh(); });
  }
  void refresh();
  return () => {
    stopped = true;
    cancel(timer);
    unlisten?.();
    unlisteners.forEach((stop) => stop?.());
    unsubscribe();
    list.dispose();
    order.dispose();
    resized?.disconnect();
    view.open.removeEventListener("click", openApp);
    doc.removeEventListener("keydown", escape);
  };
}

if (typeof document !== "undefined" && document.body?.dataset.surface === "panel" && globalThis.window?.__TAURI__?.core?.invoke) {
  // macOS draws this window opaque, so the card fills it there.
  if (/Mac/u.test(navigator.platform)) document.documentElement.classList.add("opaque");
  const stopTheme = followTheme(document, window);
  const stop = startPanel(document, window.__TAURI__);
  window.addEventListener("pagehide", () => { stop(); stopTheme(); }, { once: true });
}
