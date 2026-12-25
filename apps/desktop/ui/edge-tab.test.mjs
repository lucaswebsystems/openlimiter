import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EDGE_EVENTS, edgeSummary, followTheme, renderEdge, startEdge } from "./edge-tab.js";
import { VIEW_CHANGED_EVENT } from "./dist/backend.js";
import { PANEL_SHOWN_EVENT } from "./dist/edge-panel.js";
import { renderSettings, wireRailVisibility, RAIL_SETTINGS_COPY } from "./settings.js";

const read = file => readFileSync(new URL(file, import.meta.url), "utf8");

/* Enough of an element for the Settings page to wire its edge tab switch into. */
class Element {
  dataset = {};
  children = [];
  handlers = {};
  attributes = {};
  styles = {};
  classes = new Set();
  ownText = "";
  className = "";
  disabled = false;
  checked = false;
  classList = { toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name),
    add: name => this.classes.add(name), remove: name => this.classes.delete(name) };
  style = { setProperty: (name, value) => { this.styles[name] = value; } };
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(""); }
  set textContent(value) { this.ownText = String(value); this.children = []; }
  addEventListener(name, handler) { this.handlers[name] = handler; }
  setAttribute(name, value) { this.attributes[name] = value; }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
}
const flush = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const classes = new Set();
  const tab = { attributes: {}, setAttribute(name, value) { this.attributes[name] = value; },
    classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } } };
  const nodes = { attention: {}, ".edge-tab": tab };
  const handlers = {};
  return { nodes, handlers, classes, tab, doc: { querySelector: id => nodes[id.startsWith("#") ? id.slice(1) : id],
    addEventListener: (event, handler) => { handlers[event] = handler; },
    removeEventListener: event => { delete handlers[event]; } } };
}

test("the pill shows for a limit at 80 percent or an agent waiting, and never an identifier", () => {
  assert.deepEqual(edgeSummary({ accounts: [], sessions: null }), { accounts: 0, sessions: 0, attention: 0 });
  const snapshot = { accounts: [
    { provider: "CODEX", account: "private fixture", availability: "available", value: 40, band: "green" },
    { availability: "missing_credentials", value: null },
    { availability: "available", band: "red", value: 95 },
    { availability: "unlimited", value: null },
  ], sessions: [{ state: "waiting" }, { state: "done", outcome: "failed" }, { state: "busy" }],
  window: { cardOpen: true } };
  assert.deepEqual(edgeSummary(snapshot), { accounts: 2, sessions: 3, attention: 4 });
  const { doc, nodes, classes, tab } = fixture();
  renderEdge(doc, snapshot);
  assert.equal(nodes.attention.hidden, false);
  assert.ok(classes.has("open"), "an open panel lifts the tab");
  assert.equal(tab.attributes["aria-label"], "OpenLimiter, Needs attention");
  assert.ok(!JSON.stringify(tab).includes("private fixture"));
  renderEdge(doc, {});
  assert.equal(nodes.attention.hidden, true);
  assert.ok(!classes.has("open"));
  assert.equal(tab.attributes["aria-label"], "OpenLimiter");
});

const bridge = (invoke) => ({ core: { invoke }, event: { listen: async () => () => {} } });

test("snapshot requests serialize and teardown prevents late rendering", async () => {
  const { doc, nodes, handlers } = fixture();
  const calls = [];
  let resolve;
  const scheduled = [];
  const invoke = (command, args) => {
    calls.push([command, args]);
    return new Promise(done => { resolve = done; });
  };
  const stop = startEdge(doc, bridge(invoke), callback => { scheduled.push(callback); return scheduled.length; }, () => {});
  handlers.visibilitychange();
  handlers.visibilitychange();
  assert.equal(calls.length, 1);
  resolve({ accounts: [], sessions: [] });
  await flush();
  assert.equal(calls.length, 2, "a change during a read is read once more");
  resolve({ accounts: [], sessions: [{ state: "busy" }] });
  await flush();
  assert.equal(scheduled.length, 1);
  scheduled[0]();
  stop();
  resolve({ accounts: [], sessions: [{ state: "waiting" }] });
  await flush();
  assert.equal(nodes.attention.hidden, true);
  assert.equal(scheduled.length, 1);
  assert.deepEqual(handlers, {});
});

test("empty and hidden rail snapshots stop polling until shown or changed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { doc, handlers } = fixture();
  let changed, reads = 0;
  const tauri = bridge(async () => ++reads === 1 ? { accounts: [], sessions: [] } : { accounts: [{}] });
  tauri.event.listen = async (_, fn) => { changed = fn; return () => {}; };
  const stop = startEdge(doc, tauri);
  t.after(stop);
  await flush();
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(reads, 1, "empty rail polled");
  await changed();
  doc.visibilityState = "hidden";
  handlers.visibilitychange();
  await changed();
  t.mock.timers.tick(120_000);
  assert.equal(reads, 2, "hidden rail polled");
  doc.visibilityState = "visible";
  handlers.visibilitychange();
  await flush();
  assert.equal(reads, 3);
});

test("a rail hidden by native preferences or suppression has no slow timer", async () => {
  for (const window of [{ visible: false }, { suppressed: true }]) {
    const { doc } = fixture();
    const waits = [];
    const stop = startEdge(doc, bridge(async () => ({ window, accounts: [{}] })), (_, wait) => waits.push(wait));
    await flush();
    stop();
    assert.deepEqual(waits, []);
  }
});

test("rail failures back off to a minute and a good read resets the delay", async () => {
  const { doc } = fixture();
  let retry, reads = 0;
  const waits = [];
  const stop = startEdge(doc, bridge(async () => {
    if (++reads === 9) return { sessions: [{ state: "waiting" }] };
    throw Error();
  }), (next, wait) => { retry = next; waits.push(wait / 1000); }, () => {});
  await flush();
  for (let i = 0; i < 9; i++) await retry();
  stop();
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 60, 60, 30, 1]);
});

test("snapshot failure keeps the last state and recovers", async () => {
  const { doc, nodes } = fixture();
  let retry;
  let calls = 0;
  const waits = [];
  const stop = startEdge(doc, bridge(async () => {
    if (++calls === 1) throw Error("fixture failure");
    return { sessions: [{ state: "waiting" }] };
  }), (next, wait) => { retry = next; waits.push(wait); }, () => {});
  await flush();
  assert.equal(nodes.attention.hidden, undefined);
  await retry();
  assert.equal(nodes.attention.hidden, false);
  assert.deepEqual(waits, [1_000, 30_000], "soon after a failure, otherwise twice a minute");
  stop();
});

test("the tab reads when something changed and lets go of every event", async () => {
  const { doc, nodes } = fixture();
  const heard = {};
  const gone = [];
  let sessions = [];
  let reads = 0;
  const stop = startEdge(doc, {
    core: { invoke: async () => { reads += 1; return { sessions }; } },
    event: { listen: async (name, handler) => { heard[name] = handler; return () => gone.push(name); } },
  }, () => 1, () => {});
  await flush();
  assert.equal(reads, 1);
  sessions = [{ state: "waiting" }];
  await heard["activity-changed"]();
  assert.equal(nodes.attention.hidden, false);
  assert.equal(reads, 2);
  stop();
  assert.deepEqual(gone, EDGE_EVENTS);
  assert.ok(EDGE_EVENTS.includes(VIEW_CHANGED_EVENT) && EDGE_EVENTS.includes(PANEL_SHOWN_EVENT));
  const { permissions, windows } = JSON.parse(readFileSync(new URL("../src-tauri/capabilities/rail.json", import.meta.url), "utf8"));
  assert.ok(windows.includes("rail") && permissions.includes("core:event:allow-listen"), "the tab may listen");
});

test("a saved theme wins, otherwise the system scheme", () => {
  const listeners = {};
  const store = new Map();
  const media = { matches: true, addEventListener: (name, fn) => { listeners[name] = fn; }, removeEventListener: () => {} };
  const win = { matchMedia: () => media, localStorage: { getItem: key => store.get(key) ?? null },
    addEventListener: () => {}, removeEventListener: () => {} };
  const doc = { documentElement: { dataset: {} } };
  const stop = followTheme(doc, win);
  assert.equal(doc.documentElement.dataset.theme, "light");
  store.set("openlimiter-theme", "dark");
  listeners.change();
  assert.equal(doc.documentElement.dataset.theme, "dark");
  stop();
});

test("the tab and panel follow the desktop theme, then system light and dark, including storage denial", () => {
  const doc = { documentElement: { dataset: {} } };
  let saved = "light";
  const handlers = {};
  const media = { matches: false, addEventListener: (_, fn) => { handlers.media = fn; }, removeEventListener() {} };
  const win = { matchMedia: () => media, localStorage: { getItem: () => saved },
    addEventListener: (_, fn) => { handlers.storage = fn; }, removeEventListener() {} };
  const stop = followTheme(doc, win);
  assert.equal(doc.documentElement.dataset.theme, "light");
  saved = "dark";
  handlers.storage();
  assert.equal(doc.documentElement.dataset.theme, "dark");
  saved = null;
  media.matches = true;
  handlers.media();
  assert.equal(doc.documentElement.dataset.theme, "light");
  win.localStorage.getItem = () => { throw new Error("denied"); };
  media.matches = false;
  handlers.media();
  assert.equal(doc.documentElement.dataset.theme, "dark");
  stop();
});

test("Settings reads the persisted edge tab visibility and invokes rail_set_visible in both directions", async () => {
  const control = new Element();
  const status = new Element();
  const calls = [];
  let visible = false;
  await wireRailVisibility(control, status, async (command, args) => {
    calls.push([command, args]);
    if (command.endsWith("rail_set_visible")) visible = args.visible;
    else return { window: { visible, suppressed: true } };
  });
  assert.equal(control.checked, false);
  assert.equal(control.disabled, false);
  for (const next of [true, false]) {
    control.checked = next;
    await control.handlers.change();
    assert.equal(control.checked, next);
    assert.equal(visible, next);
  }
  assert.deepEqual(calls.filter(([command]) => command.endsWith("rail_set_visible")), [
    ["plugin:rail|rail_set_visible", { visible: true }], ["plugin:rail|rail_set_visible", { visible: false }],
  ]);
});

test("Settings restores the persisted edge tab state on failure and disables a missing backend", async () => {
  const control = new Element();
  const status = new Element();
  await wireRailVisibility(control, status, async command => {
    if (command.endsWith("rail_set_visible")) throw new Error("write failed");
    return { window: { visible: true } };
  });
  control.checked = false;
  await control.handlers.change();
  assert.equal(control.checked, true);
  assert.equal(status.textContent, RAIL_SETTINGS_COPY.saveFailed);
  const absent = new Element();
  await wireRailVisibility(absent, status, async () => { throw new Error("absent"); });
  assert.equal(absent.disabled, true);
  assert.equal(status.textContent, RAIL_SETTINGS_COPY.unavailable);
});

test("Settings retains the successful edge tab write if the following snapshot read fails", async () => {
  const control = new Element();
  const status = new Element();
  let saved = false;
  await wireRailVisibility(control, status, async command => {
    if (command.endsWith("rail_set_visible")) { saved = true; return; }
    if (saved) throw new Error("snapshot unavailable");
    return { window: { visible: false } };
  });
  control.checked = true;
  await control.handlers.change();
  assert.equal(control.checked, true);
  assert.equal(control.disabled, false);
});

test("the Settings edge tab switch still mounts when the notification backend is absent", async () => {
  const control = new Element();
  const status = new Element();
  const mount = { innerHTML: "", querySelector: selector => selector === "#rail-visible" ? control : status };
  await renderSettings(mount);
  assert.match(mount.innerHTML, /for="rail-visible"/);
  assert.match(mount.innerHTML, /Show the edge tab/);
  assert.equal(control.disabled, true);
});

test("the edge tab switch copy has its catalog keys, no prose dashes and no raw colours", () => {
  const catalog = JSON.parse(read("../../web/messages/en.json"));
  assert.deepEqual(catalog.desktopRailSettings, RAIL_SETTINGS_COPY);
  for (const text of Object.values(RAIL_SETTINGS_COPY)) assert.doesNotMatch(text, /[–—-]/u);
  assert.doesNotMatch(read("./settings.js"), /#[\da-f]{3,8}\b|rgba?\(|hsla?\(|oklch\(/iu);
});

test("the tab's mark is 17 pixels, five more than 2.0.2, inside its 22 pixel tab", () => {
  const tab = read("./edge-tab.html");
  assert.match(tab, /<img src="brand\/openlimiter-mark.svg" width="17" height="17" alt="">/u);
  const css = read("./edge-tab.css");
  assert.match(css, /\.edge-tab img \{\s*width: 1\.0625rem;\s*height: 1\.0625rem;/u);
  assert.match(css, /\.edge-tab \{[^}]*width: 1\.375rem;/u, "the tab itself keeps its size");
});

test("the tab and the panel are local, CSP compatible documents drawn from tokens", () => {
  const tab = read("./edge-tab.html");
  const panel = read("./edge-panel.html");
  assert.match(tab, /brand\/openlimiter-mark.svg/);
  assert.doesNotMatch(tab, /<button|<h1|id="accounts"/);
  assert.match(tab, /type="module" src="edge-tab.js"/);
  assert.match(panel, /type="module" src="edge-panel.js"/);
  for (const html of [tab, panel]) {
    assert.match(html, /href="\.\/engine\/ui\/tokens\.css"/);
    assert.doesNotMatch(html, /https?:\/\/|<script>/);
  }
  for (const css of [read("./edge-tab.css"), read("./edge-panel.css"), read("./quiet.css")]) {
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/iu, "colours come from tokens");
  }
  assert.match(read("./edge-panel.css"), /\.p-scroll\s*\{[^}]*overflow-y: auto/s);
  for (const file of ["edge-tab.html", "edge-panel.html", "edge-tab.css", "edge-tab.js", "edge-panel.css", "edge-panel.js", "readings.js", "names.js", "quiet.css"]) {
    assert.ok(read("../scripts/build-ui.mjs").includes(`"${file}"`), file);
  }
});
