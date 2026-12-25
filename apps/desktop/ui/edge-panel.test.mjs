import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { messyFixtures } from "./messy-fixtures.mjs";
import { fakeDocument, leaks, spoken } from "./test-dom.mjs";
// The panel reaches the compiled engine, which only exists in the build.
import { naturalHeight, openMainWindow, PANEL_RELEASE_EVENT, PANEL_SHOWN_EVENT, startPanel } from "./dist/edge-panel.js";
import { ORDER_CHANGED_EVENT } from "./dist/reorder.js";

const NOW = Date.parse("2026-09-29T12:00:00.000Z");
const IDS = ["panel-card", "panel-scroll", "panel-content", "panel-updated", "panel-agents", "panel-agent-rows", "panel-note",
  "panel-limits", "panel-state", "panel-state-title", "panel-state-detail", "panel-running", "panel-running-text", "panel-open",
  "panel-refresh", "panel-refresh-status"];
// What native code hands the window when it cannot read or parse the cache.
const UNREADABLE = "The saved readings could not be read.";
const flush = () => new Promise((resolve) => setImmediate(resolve));

function panel({ cache, sessions = [], windows, event, content = 300, cardOpen = false, stall = null, order = null } = {}) {
  const fixtures = messyFixtures(NOW);
  const doc = fakeDocument(IDS);
  // The card sits 12 pixels in, is 400 tall, and shows 300 of the scroller.
  Object.assign(doc.getElementById("panel-card"), { offsetTop: 12, rect: { height: 400 } });
  Object.assign(doc.getElementById("panel-scroll"), { rect: { height: 300 } });
  Object.assign(doc.getElementById("panel-content"), { rect: { height: content } });
  const calls = [];
  const scheduled = [];
  // What the next reads answer, the clock, a read held back, the Claude request switch and the stored order, all changeable mid test.
  const source = { cache, at: NOW, stall, poll: true, order };
  const invoke = async (command, args) => {
    calls.push([command, args]);
    if (command === "read_cache") {
      if (source.stall) await source.stall;
      if (source.cache === "fail") throw UNREADABLE;
      return JSON.stringify(source.cache ?? fixtures.projected);
    }
    if (command === "claude_poll_enabled") return { state: source.poll ? "enabled" : "disabled", enabled: source.poll, mirrorFailed: false };
    if (command === "plugin:rail|rail_snapshot") return { accounts: [], flags: [], sessions, window: { cardOpen } };
    if (command === "plugin:activity|activity_locate") return "focused";
    if (command === "provider_order") return source.order;
    // What Home's refresh reads to choose its providers, and the pass itself.
    if (command === "list_detected_providers") return source.detected ?? { providers: [] };
    if (command === "list_connections") return source.connections ?? [];
    if (command === "refresh_home") {
      if (source.refresh === "refused") throw { kind: "busy" };
      return source.refresh ?? { succeeded: true, failed_providers: [] };
    }
    if (command === "set_provider_order") {
      if (source.failWrite) throw { kind: "storage" };
      if (args.input.revision !== (source.order?.revision ?? 0)) throw { kind: "stale_revision" };
      const { mode, providers } = args.input;
      source.order = { mode, providers, revision: (source.order?.revision ?? 0) + 1 };
      return source.order;
    }
    return null;
  };
  const stop = startPanel(doc, { core: { invoke }, window: windows, event }, {
    now: () => new Date(source.at).toISOString(), schedule: (callback) => { scheduled.push(callback); return scheduled.length; }, cancel: () => {},
  });
  return { doc, calls, scheduled, stop, fixtures, source, view: (id) => doc.getElementById(id) };
}

test("the panel draws Home's projection in its column form, tightest first", async () => {
  const { view, stop } = panel();
  await flush();
  const cards = view("panel-limits").all((node) => "providerCard" in node.dataset);
  assert.deepEqual(cards.map((card) => card.dataset.provider), ["CODEX", "CLAUDE", "OPENROUTER"]);
  assert.equal(view("panel-limits").hidden, false);
  assert.equal(view("panel-state").hidden, true);
  assert.equal(view("panel-updated").textContent, "Updated 2 min ago");
  assert.equal(view("panel-agents").hidden, true);
  assert.equal(view("panel-running-text").textContent, "No agents running");
  assert.deepEqual(leaks(spoken(view("panel-limits"))), []);
  assert.doesNotMatch(view("panel-limits").textContent, /Kimi|Antigravity/u);
  stop();
});

test("the panel keeps whole cents for direct balances", async () => {
  const snapshots = [19.99, 0.29, 18.256].map((value, index) => ({
    ...messyFixtures(NOW).projected.snapshots[0], provider: "HERMES", meter: "BALANCE", unit: "CREDITS",
    accountId: String(index), kind: "money_balance", currency: "USD", value, window: { kind: "lifetime" }, resetAt: null,
  }));
  const { view, stop } = panel({ cache: { version: 2, snapshots } });
  await flush();
  stop();
  assert.deepEqual(view("panel-limits").querySelectorAll(".q-val").map((node) => node.textContent), ["$19.99", "$0.29", "$18.25"]);
});

test("agents show needs you first with Show app, and the footer counts the running ones", async () => {
  const { view, calls, stop, fixtures } = panel({ sessions: messyFixtures(NOW).sessions });
  await flush();
  const rows = view("panel-agent-rows").all((node) => node.className === "q-agent");
  assert.deepEqual(rows.map((row) => row.dataset.state), ["waiting", "busy", "done"]);
  assert.equal(view("panel-agents").hidden, false);
  assert.equal(view("panel-running-text").textContent, "2 agents running");
  assert.equal(view("panel-running").getAttribute("data-live"), "");
  const show = view("panel-agent-rows").all((node) => node.localName === "button");
  assert.equal(show.length, 1);
  await show[0].fire("click");
  assert.deepEqual(calls.at(-1), ["plugin:activity|activity_locate", { sessionId: fixtures.sessions[0].sessionId }]);
  assert.equal(view("panel-note").textContent, "App brought forward");
  assert.deepEqual(leaks(spoken(view("panel-agents"))), []);
  stop();
});

test("honest states: loading, nothing measurable yet, and unavailable", async () => {
  const empty = panel({ cache: { version: 2, snapshots: [], flags: [] } });
  assert.equal(empty.view("panel-state").hidden, false, "loading shows until the first read answers");
  await flush();
  assert.equal(empty.view("panel-state-title").textContent, "Nothing measurable yet");
  assert.equal(empty.view("panel-state-detail").textContent, "Open the app to connect a tool.");
  assert.equal(empty.view("panel-limits").hidden, true);
  empty.stop();
  const broken = panel({ cache: "fail" });
  await flush();
  assert.equal(broken.view("panel-state-title").textContent, "Your limits are unavailable right now.");
  assert.equal(broken.view("panel-updated").textContent, "");
  broken.stop();
});

test("a failed read keeps the rows it drew, stale once they expire, and only an empty hand reads as unavailable", async () => {
  const cache = messyFixtures(NOW).projected;
  // Codex and Claude share a lifetime, so stagger their observations.
  cache.snapshots.find(row => row.provider === "CODEX").observedAt = new Date(NOW - 165_000).toISOString();
  const { listeners, event } = hearing();
  const { view, source, stop } = panel({ cache, event });
  await flush();
  const providers = () => view("panel-limits").all((node) => "providerCard" in node.dataset).map((card) => card.dataset.provider);
  const bands = () => view("panel-limits").all((node) => node.className === "q-row").map((row) => row.dataset.band);
  assert.deepEqual(providers(), ["CODEX", "CLAUDE", "OPENROUTER"]);
  // Native code rejects a cache it cannot read or parse (a sharing violation mid replace).
  source.cache = "fail";
  await listeners["desktop-view-changed"]();
  assert.deepEqual(providers(), ["CODEX", "CLAUDE", "OPENROUTER"], "nothing drawn is dropped while it is still fresh");
  assert.equal(view("panel-limits").hidden, false);
  assert.equal(view("panel-state").hidden, true);
  // The older Codex row stays grey beside the fresh rows.
  source.at = NOW + 5 * 60_000 + 1_000;
  await listeners["desktop-view-changed"]();
  assert.deepEqual(providers(), ["CODEX", "CLAUDE", "OPENROUTER"]);
  assert.equal(bands()[0], "stale");
  assert.ok(bands().slice(1).every((band) => band !== "stale"));
  // A week on the cache has let go of every row, and the panel says it cannot read.
  source.at = NOW + 7 * 86_400_000;
  await listeners["desktop-view-changed"]();
  assert.equal(view("panel-limits").hidden, true);
  assert.equal(view("panel-state-title").textContent, "Your limits are unavailable right now.");
  assert.equal(view("panel-updated").textContent, "");
  // A good read draws again.
  source.cache = undefined;
  source.at = NOW;
  await listeners["desktop-view-changed"]();
  assert.deepEqual(providers(), ["CODEX", "CLAUDE", "OPENROUTER"]);
  stop();
});

/* Astra fix round, finding 4: a failed read right after the Claude request
   switch changed keeps no number from the source it left. */
test("a failed read after the Claude switch changed draws nothing from the source it left", async () => {
  const { listeners, event } = hearing();
  const { view, source, stop } = panel({ event });
  await flush();
  const providers = () => view("panel-limits").all((node) => "providerCard" in node.dataset).map((card) => card.dataset.provider);
  assert.deepEqual(providers(), ["CODEX", "CLAUDE", "OPENROUTER"]);
  source.poll = false;
  source.cache = "fail";
  await listeners["desktop-view-changed"]();
  assert.deepEqual(providers(), ["CODEX", "OPENROUTER"]);
  source.poll = true;
  await listeners["desktop-view-changed"]();
  assert.deepEqual(providers(), ["CODEX", "OPENROUTER"], "nothing held comes back without a read");
  stop();
});

test("Open app brings the main window forward and closes the panel; Escape closes it", async () => {
  const steps = [];
  const main = { show: async () => steps.push("show"), unminimize: async () => steps.push("unminimize"), setFocus: async () => steps.push("focus") };
  const windows = { Window: { getByLabel: async (label) => (steps.push(label), main) } };
  const { view, doc, calls, stop } = panel({ windows });
  await flush();
  await view("panel-open").fire("click");
  assert.deepEqual(steps, ["main", "show", "unminimize", "focus"]);
  assert.equal(calls.at(-1)[0], "plugin:rail|rail_card_close");
  await doc.fire("keydown", { key: "Escape" });
  assert.equal(calls.filter(([command]) => command === "plugin:rail|rail_card_close").length, 2);
  assert.equal(await openMainWindow({}), false);
  stop();
  // A window that did not open leaves the panel up, with the reason in it.
  for (const getByLabel of [async () => null, async () => { throw new Error("refused"); }]) {
    const refused = panel({ windows: { Window: { getByLabel } } });
    await flush();
    await refused.view("panel-open").fire("click");
    assert.ok(!refused.calls.some(([command]) => command === "plugin:rail|rail_card_close"));
    assert.equal(refused.view("panel-note").textContent, "OpenLimiter did not open. Use its tray icon.");
    refused.stop();
  }
});

test("visual ticks keep their rows and rewrite only the countdowns in place", async () => {
  const { view, scheduled, calls, stop, source } = panel();
  await flush();
  const rows = () => view("panel-limits").all((node) => node.className === "q-row");
  const countdowns = () => view("panel-limits").all((node) => node.className === "q-rst").map((node) => node.textContent);
  const before = { rows: rows(), countdowns: countdowns() };
  source.at += 60_000;
  await scheduled[0]();
  assert.equal(calls.filter(([command]) => command === "read_cache").length, 1);
  assert.ok(rows().length === before.rows.length && rows().every((row, index) => row === before.rows[index]),
    "the same nodes, so focus survives a poll");
  assert.notDeepEqual(countdowns(), before.countdowns, "a minute later the countdowns moved");
  assert.ok(countdowns().includes("1h 54m"));
  stop();
  await flush();
  assert.equal(scheduled.length, 2);
});

test("without an event channel the panel still draws and ticks locally", async () => {
  const { calls, scheduled, stop } = panel();
  await flush();
  assert.equal(calls.filter(([command]) => command === "read_cache").length, 1);
  assert.equal(scheduled.length, 1, "the timer only paints ages");
  stop();
});

test("a view event during a read still under way gets one more read when it ends", async () => {
  const listeners = {};
  const event = { listen: async (name, handler) => { listeners[name] = handler; return () => {}; } };
  let release;
  const { calls, scheduled, source, stop } = panel({ event, stall: new Promise((resolve) => { release = resolve; }) });
  await flush();
  const reads = () => calls.filter(([command]) => command === "read_cache").length;
  assert.equal(reads(), 1, "the start read is still waiting");
  listeners["desktop-view-changed"]();
  listeners["desktop-view-changed"]();
  await flush();
  assert.equal(reads(), 1, "nothing reads beside a read under way");
  source.stall = null;
  release();
  await flush();
  await flush();
  assert.equal(reads(), 2, "one more read answers both events");
  assert.equal(scheduled.length, 0, "and the hidden panel still does not poll");
  stop();
});

test("the panel reports the height its content needs, and only when it changes", async () => {
  // Floating card: 12 pixels of inset, a 100 pixel head and foot, 520 of content.
  const box = (height, offsetTop = 0) => ({ offsetTop, getBoundingClientRect: () => ({ height }) });
  assert.equal(naturalHeight(box(400, 12), box(300), box(520)), 644);
  // Unrounded: content 0.391 px over a whole pixel asks for the next pixel, never a fraction short.
  assert.equal(naturalHeight(box(400.25, 12), box(300.25), box(520.391)), 645);
  // macOS: the card is the window, 480 tall, and its content needs only 200 of the 380 the scroller shows.
  assert.equal(naturalHeight(box(480), box(380), box(200)), 300);
  const { listeners, event } = hearing();
  const { calls, doc, stop } = panel({ content: 520, event });
  await flush();
  const reports = () => calls.filter(([command]) => command === "plugin:rail|rail_card_height").map(([, args]) => args.height);
  assert.deepEqual(reports(), [644]);
  await listeners["desktop-view-changed"]();
  assert.deepEqual(reports(), [644], "an unchanged height is not sent again");
  doc.getElementById("panel-content").rect = { height: 250 };
  await listeners["desktop-view-changed"]();
  assert.deepEqual(reports(), [644, 374]);
  stop();
});

test("the panel reads once at start, ticks only while shown, and stops when hidden", async () => {
  const listeners = {};
  let unlistened = 0;
  const event = { listen: async (name, handler) => { listeners[name] = handler; return () => { unlistened++; }; } };
  const { calls, scheduled, stop } = panel({ event });
  await flush();
  const reads = () => calls.filter(([command]) => command === "read_cache").length;
  assert.equal(reads(), 1, "the first draw sizes the panel before it is ever shown");
  assert.equal(scheduled.length, 0, "a hidden panel does not poll");
  listeners["desktop-view-changed"]();
  await flush();
  assert.equal(reads(), 2, "a view update triggers a read even when hidden");
  listeners[PANEL_SHOWN_EVENT]({ payload: true });
  await flush();
  assert.equal(reads(), 3, "opening reads at once");
  assert.equal(scheduled.length, 1, "and ticks while shown");
  await scheduled[0]();
  assert.equal(reads(), 3, "a visible countdown tick must not read native state");
  listeners[PANEL_SHOWN_EVENT]({ payload: false });
  await flush();
  const before = scheduled.length;
  await scheduled.at(-1)();
  assert.equal(scheduled.length, before, "hidden: the poll that was due does not schedule another");
  stop();
  assert.equal(unlistened, 5, "shown, view, activity, order and Escape");
});

const hearing = () => {
  const listeners = {};
  return { listeners, event: { listen: async (name, handler) => { listeners[name] = handler; return () => {}; } } };
};
const blocks = (view) => view("panel-limits").all((node) => "providerCard" in node.dataset).map((card) => card.dataset.provider);

test("the panel lists blocks in the stored order, appends a newcomer once and follows an order written elsewhere", async () => {
  const { listeners, event } = hearing();
  const { view, source, calls, stop } = panel({ event, order: { mode: "custom", providers: ["OPENROUTER", "CLAUDE"], revision: 2 } });
  await flush(); await flush(); await flush();
  assert.deepEqual(blocks(view), ["OPENROUTER", "CLAUDE", "CODEX"], "the list first, the newcomer after it");
  assert.deepEqual(source.order, { mode: "custom", providers: ["OPENROUTER", "CLAUDE", "CODEX"], revision: 3 });
  assert.equal(calls.filter(([command]) => command === "set_provider_order").length, 1);
  // Most used first, chosen in the window's Settings.
  listeners[ORDER_CHANGED_EVENT]({ payload: { mode: "usage", providers: ["OPENROUTER", "CLAUDE", "CODEX"], revision: 4 } });
  await flush(); await flush();
  assert.deepEqual(blocks(view), ["CODEX", "CLAUDE", "OPENROUTER"]);
  const grips = view("panel-limits").all((node) => node.className === "q-grip");
  assert.deepEqual(grips.map((grip) => grip.getAttribute("aria-label")), ["Reorder Codex", "Reorder Claude Code", "Reorder OpenRouter"]);
  stop();
});

test("the panel holds itself open through a drag or its menu; a native Escape or hiding ends either first", async () => {
  const { listeners, event } = hearing();
  const { view, doc, calls, stop } = panel({ event });
  await flush();
  const holds = () => calls.filter(([command]) => command === "plugin:rail|rail_card_hold").map(([, args]) => args.held);
  const closes = () => calls.filter(([command]) => command === "plugin:rail|rail_card_close").length;
  const grip = view("panel-limits").all((node) => node.className === "q-grip")[0];
  const pointer = (type, y) => grip.bubble(type, { button: 0, isPrimary: true, pointerId: 3, clientX: 0, clientY: y, preventDefault() {} });
  await pointer("pointerdown", 10);
  await pointer("pointermove", 30);
  assert.deepEqual(holds(), [true], "a drag holds the panel open");
  await listeners[PANEL_RELEASE_EVENT]();
  assert.deepEqual(holds(), [true, false], "native Escape cancels the drag first");
  assert.equal(closes(), 0, "and leaves the panel open");
  await pointer("pointerdown", 10);
  await pointer("pointerup", 10);
  await grip.bubble("click", { detail: 1 });
  assert.deepEqual(holds(), [true, false, true], "the menu holds it too");
  await listeners[PANEL_SHOWN_EVENT]({ payload: false });
  assert.deepEqual(holds(), [true, false, true, false], "hiding ends it");
  assert.equal(view("panel-limits").all((node) => node.className === "q-ordermenu").length, 0);
  await grip.bubble("click", { detail: 1 });
  await listeners[PANEL_RELEASE_EVENT]();
  assert.equal(view("panel-limits").all((node) => node.className === "q-ordermenu").length, 0, "native Escape closes the menu");
  assert.equal(closes(), 0);
  await doc.fire("keydown", { key: "Escape" });
  assert.equal(closes(), 1, "with nothing under way Escape is the panel's");
  stop();
});

test("a save that fails puts the list back from the order on disk, even while a redraw waits on its read", async () => {
  const { event } = hearing();
  const { view, source, stop } = panel({ event, order: { mode: "custom", providers: ["OPENROUTER", "CLAUDE", "CODEX"], revision: 3 } });
  await flush(); await flush(); await flush();
  assert.deepEqual(blocks(view), ["OPENROUTER", "CLAUDE", "CODEX"]);
  source.failWrite = true;
  // The redraw the move starts waits on its read until after the save failed.
  let release;
  source.stall = new Promise((resolve) => { release = resolve; });
  const grip = view("panel-limits").all((node) => node.className === "q-grip")[1];
  await grip.bubble("click", { detail: 1 });
  const moving = view("panel-limits").all((node) => node.className === "q-orderitem")[0].bubble("click", { detail: 1 });
  assert.deepEqual(blocks(view), ["CLAUDE", "OPENROUTER", "CODEX"], "the move shows at once");
  await moving;
  await flush(); await flush(); await flush();
  source.stall = null;
  release();
  await flush(); await flush(); await flush(); await flush();
  assert.deepEqual(blocks(view), ["OPENROUTER", "CLAUDE", "CODEX"], "and goes back to the order on disk");
  assert.equal(view("panel-limits").all((node) => node.className === "q-live")[0].textContent,
    "The order could not be saved, so nothing changed.");
  stop();
});

test("native code ending the hold of an open menu (the pointer away from it) closes the menu", async () => {
  const { listeners, event } = hearing();
  const { view, calls, stop } = panel({ event });
  await flush();
  const holds = () => calls.filter(([command]) => command === "plugin:rail|rail_card_hold").map(([, args]) => [args.held, args.menu === true]);
  const grips = view("panel-limits").all((node) => node.className === "q-grip");
  await grips[0].bubble("pointerdown", { button: 0, isPrimary: true, pointerId: 4, clientX: 0, clientY: 10, preventDefault() {} });
  await grips[0].bubble("pointermove", { button: 0, isPrimary: true, pointerId: 4, clientX: 0, clientY: 30, preventDefault() {} });
  await grips[0].bubble("pointerup", { button: 0, isPrimary: true, pointerId: 4, clientX: 0, clientY: 30, preventDefault() {} });
  await grips[1].bubble("pointerdown", { button: 0, isPrimary: true, pointerId: 4, clientX: 0, clientY: 90, preventDefault() {} });
  await grips[1].bubble("pointerup", { button: 0, isPrimary: true, pointerId: 4, clientX: 0, clientY: 90, preventDefault() {} });
  await grips[1].bubble("click", { detail: 1 });
  assert.deepEqual(holds(), [[true, false], [false, false], [true, true]], "a drag holds as a drag, the menu as a menu");
  await listeners["edge-panel-release"]();
  assert.equal(view("panel-limits").all((node) => node.className === "q-ordermenu").length, 0, "the menu closes");
  assert.deepEqual(holds().at(-1), [false, false]);
  stop();
});

test("the panel measures again when the order changes", async () => {
  const { listeners, event } = hearing();
  const { doc, calls, stop } = panel({ event, content: 300 });
  await flush();
  const reports = () => calls.filter(([command]) => command === "plugin:rail|rail_card_height").map(([, args]) => args.height);
  assert.deepEqual(reports(), [424]);
  doc.getElementById("panel-content").rect = { height: 420 };
  listeners[ORDER_CHANGED_EVENT]({ payload: { mode: "custom", providers: ["CLAUDE", "OPENROUTER", "CODEX"], revision: 9 } });
  await flush(); await flush();
  assert.deepEqual(reports(), [424, 544]);
  stop();
});

test("a panel already open when its listener arrives starts ticking from the snapshot", async () => {
  // The listener registers only after the first draw, so the shown event came and went.
  const late = (onRegister) => ({ listen: async (name, handler) => {
    await flush();
    onRegister?.(handler);
    return () => {};
  } });
  const open = panel({ event: late(), cardOpen: true });
  await flush(); await flush(); await flush();
  const reads = (calls) => calls.filter(([command]) => command === "read_cache").length;
  assert.equal(reads(open.calls), 2, "the start draw, then a read as soon as the snapshot says open");
  assert.equal(open.scheduled.length, 1, "and it keeps ticking");
  open.stop();
  const closed = panel({ event: late(), cardOpen: false });
  await flush(); await flush(); await flush();
  assert.equal(reads(closed.calls), 1);
  assert.equal(closed.scheduled.length, 0, "a closed panel still waits for its shown event");
  closed.stop();
  // An event heard after the listener registered is newer than any snapshot, so it wins.
  const hidden = panel({ event: late((handler) => handler({ payload: false })), cardOpen: true });
  await flush(); await flush(); await flush();
  assert.equal(hidden.scheduled.length, 0);
  hidden.stop();
});

test("the panel window may invoke only what its capability grants", () => {
  const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
  const granted = new Set();
  for (const file of ["rail.json", "activity.json", "edge-panel.json"]) {
    for (const capability of [read(`../src-tauri/capabilities/${file}`)].flat()) {
      if (capability.windows.includes("rail-card")) capability.permissions.forEach((permission) => granted.add(permission));
    }
  }
  for (const permission of ["rail:default", "activity:allow-activity-locate", "core:window:allow-get-all-windows",
    "core:window:allow-show", "core:window:allow-unminimize", "core:window:allow-set-focus",
    "rail:allow-rail-card-height", "rail:allow-rail-card-hold", "core:event:allow-listen", "core:event:allow-unlisten"]) {
    assert.ok(granted.has(permission), permission);
  }
  const edge = read("../src-tauri/capabilities/edge-panel.json");
  assert.deepEqual(edge.windows, ["rail-card"]);
  assert.equal(edge.permissions.length, 8, "Open app, its own height, its hold and its shown state; nothing else");
  // The height and hold commands are the panel's alone: not part of rail:default, which main and the tab also hold.
  const railDefault = readFileSync(new URL("../src-tauri/permissions/rail/default.toml", import.meta.url), "utf8");
  assert.doesNotMatch(railDefault, /rail-card-height|rail-card-hold/u);
  const commands = readFileSync(new URL("../src-tauri/build_support/rail.rs", import.meta.url), "utf8");
  assert.match(commands, /"rail_card_height"/u);
  assert.match(commands, /"rail_card_hold"/u);
});

/* The refresh button (2.1.8) is the window's own: the same refresh_home pass
   over the providers Home has in play (set up, found, connected or showing,
   never one a person removed), its icon turning while it runs, the time
   saying when it landed, and a plain sentence when it did not. A click
   neither closes the panel nor holds it open. */
test("the refresh button asks for the pass Home's refresh asks for, turns while it runs and says when it lands", async () => {
  const stored = {
    "openlimiter-configured-providers-v1": JSON.stringify(["CURSOR", "OPENROUTER"]),
    "openlimiter-removed-providers-v1": JSON.stringify(["OPENROUTER"]),
  };
  globalThis.window = { localStorage: { getItem: (key) => stored[key] ?? null } };
  try {
    const { view, calls, source, stop, fixtures } = panel();
    await flush();
    assert.equal(view("panel-updated").textContent, "Updated 2 min ago");
    source.detected = { providers: [{ provider_id: "gemini_cli", state: "present" }, { provider_id: "grok", state: "absent" }] };
    source.connections = [{ id: "kimi-1", provider_id: "kimi", credential_kind: "api_key" }];
    let land;
    source.refresh = new Promise((resolve) => { land = resolve; });
    const button = view("panel-refresh");
    const pressed = button.fire("click");
    for (let turn = 0; turn < 6; turn++) await flush();
    assert.equal(button.getAttribute("aria-busy"), "true");
    assert.equal(button.disabled, true);
    const asked = calls.filter(([command]) => command === "refresh_home");
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0][1].providers.toSorted(), ["claude", "codex", "cursor", "gemini_cli", "kimi"]);
    // The pass lands, and what it wrote is a moment old.
    source.cache = { ...fixtures.projected, snapshots: fixtures.projected.snapshots.map((snapshot) => ({ ...snapshot, observedAt: new Date(NOW).toISOString() })) };
    land({ succeeded: true, failed_providers: [] });
    await pressed;
    assert.equal(button.getAttribute("aria-busy"), "false");
    assert.equal(button.disabled, false);
    assert.equal(view("panel-updated").textContent, "Updated just now");
    assert.equal(view("panel-refresh-status").textContent, "");
    assert.equal(calls.some(([command]) => ["plugin:rail|rail_card_close", "plugin:rail|rail_card_hold"].includes(command)), false);
    stop();
  } finally {
    delete globalThis.window;
  }
});

test("a refresh that does not land says so in a plain sentence, and the button is ready again", async () => {
  const { view, source, stop } = panel();
  await flush();
  const button = view("panel-refresh");
  source.refresh = { succeeded: false, failed_providers: ["codex"] };
  await button.fire("click");
  assert.equal(view("panel-refresh-status").textContent, "Some readings could not refresh; try again shortly.");
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute("aria-busy"), "false");
  // Refused outright, which the window's command call reports the same way.
  source.refresh = "refused";
  await button.fire("click");
  assert.equal(view("panel-refresh-status").textContent, "Some readings could not refresh; try again shortly.");
  // The next pass that lands clears the sentence.
  source.refresh = null;
  await button.fire("click");
  assert.equal(view("panel-refresh-status").textContent, "");
  stop();
});

test("the panel's refresh button carries the window's icon, a name and a tooltip", () => {
  const icon = (html, id) => html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>([^]*?)</button>`, "u"))?.[1].match(/<path[^>]*>/gu)?.join("");
  const windowHtml = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const panelHtml = readFileSync(new URL("./edge-panel.html", import.meta.url), "utf8");
  assert.ok(icon(windowHtml, "home-refresh"));
  assert.equal(icon(panelHtml, "panel-refresh"), icon(windowHtml, "home-refresh"));
  assert.match(panelHtml, /<button type="button" id="panel-refresh"[^>]*aria-label="Refresh"[^>]*title="Refresh now"/u);
});
