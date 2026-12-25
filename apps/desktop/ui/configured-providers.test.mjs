import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const values = new Map();
globalThis.window = {
  localStorage: {
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
    removeItem(key) { values.delete(key); },
  },
  dispatchEvent() {},
};
globalThis.CustomEvent = class CustomEvent {
  constructor(type) {
    this.type = type;
  }
};

const {
  CONFIGURED_PROVIDERS_STORAGE_KEY,
  configureProvider,
  isProviderConfigured,
  readConfiguredProviders,
  unconfigureProvider,
  adoptDetectedProviders,
  readRemovedProviders,
  homeSelectionControl,
} = await import("./configured-providers.js");
const { homeProviders } = await import("./home-state.js");

test("stores only explicitly supported providers", () => {
  values.clear();
  configureProvider("codex");
  configureProvider("gemini-cli");
  configureProvider("manual");
  assert.deepEqual(readConfiguredProviders(), ["CODEX", "GEMINI_CLI"]);
  assert.equal(isProviderConfigured("CODEX"), true);
  assert.equal(isProviderConfigured("MANUAL"), false);
  assert.equal(values.has(CONFIGURED_PROVIDERS_STORAGE_KEY), true);
});

test("removes a configured provider without affecting the others", () => {
  values.clear();
  configureProvider("CLAUDE");
  configureProvider("CODEX");
  unconfigureProvider("claude");
  assert.deepEqual(readConfiguredProviders(), ["CODEX"]);
});

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.listeners = {}; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  async click() {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    this.listeners.click?.(event);
    if (event.prevented) return;
    this.checked = !this.checked;
    await this.listeners.change?.();
  }
  async key(key, repeat = false) {
    let prevented = false;
    this.listeners.keydown({ key, repeat, preventDefault() { prevented = true; } });
    await new Promise(setImmediate);
    return prevented;
  }
}
const doc = { createElement: (tag) => new Element(tag) };

for (const key of ["openlimiter-removed-providers-v1", CONFIGURED_PROVIDERS_STORAGE_KEY]) {
  test("a native switch survives a full " + key, async (t) => {
    values.clear();
    const settings = await import("./configured-providers.js?full=" + key);
    settings.configureProvider("CODEX");
    const write = window.localStorage.setItem;
    t.mock.method(window.localStorage, "setItem", (name, value) => {
      if (name === key) throw new Error("full");
      write(name, value);
    });
    const changes = [];
    const [input, , note] = settings.homeSelectionControl("CODEX", () => changes.push(input.checked), doc,
      async () => ({ ok: true })).children;
    await input.click();
    assert.equal(input.checked, false, "native disable was undone");
    assert.deepEqual(settings.readRemovedProviders(), ["CODEX"]);
    assert.deepEqual(settings.adoptDetectedProviders({ providers: [{ state: "present", provider_id: "codex" }] }), []);
    assert.equal(settings.homeSelectionControl("CODEX", () => {}, doc).children[0].checked, false);
    assert.match(note.textContent, /Saved on this device/u);
    if (key === CONFIGURED_PROVIDERS_STORAGE_KEY) {
      const restarted = await import("./configured-providers.js?disabled");
      assert.deepEqual(restarted.readConfiguredProviders(), [], "an older configured copy overrode removal on restart");
    }
    await input.click();
    assert.deepEqual(settings.readRemovedProviders(), []);
    assert.deepEqual(settings.readConfiguredProviders(), ["CODEX"]);
    assert.deepEqual(changes, [false, true]);
  });
}

test("a full mirror cannot replay an old removal after enabling a saved key", async (t) => {
  values.clear();
  const settings = await import("./configured-providers.js?before");
  settings.unconfigureProvider("OPENROUTER");
  t.mock.method(window.localStorage, "setItem", () => { throw new Error("full"); });
  const [input] = settings.homeSelectionControl("OPENROUTER", () => {}, doc).children;
  await input.click();
  assert.equal(input.checked, true);
  const restarted = await import("./configured-providers.js?after");
  assert.deepEqual(restarted.readRemovedProviders(), []);
  assert.equal(restarted.homeSelectionControl("OPENROUTER", () => {}, doc).children[0].checked, true);
});

test("one scan publishes all six providers together and an identical scan stays quiet", (t) => {
  values.clear();
  unconfigureProvider("CURSOR");
  const found = ["CODEX", "CLAUDE", "KIMI", "GROK", "GEMINI_CLI", "OPENCODE"];
  const providers = [...found, "CURSOR", "CODEX", "UNKNOWN"].map((provider_id) => ({ provider_id, state: "present" }));
  const events = [];
  t.mock.method(window, "dispatchEvent", (event) => events.push([event.type, readConfiguredProviders()]));
  const writes = t.mock.method(window.localStorage, "setItem");
  adoptDetectedProviders({ providers });
  adoptDetectedProviders({ providers });
  assert.deepEqual(events, [["openlimiter:providers-changed", found]]);
  assert.equal(writes.mock.callCount(), 1);
});

test("provider switch supports both keyboard keys, persists removal and excludes it from Home after repeated scans", async () => {
  values.clear();
  const detection = { providers: [{ provider_id: "codex", state: "present" }] };
  adoptDetectedProviders(detection);
  const writes = [];
  let changed = 0;
  const control = homeSelectionControl("CODEX", () => changed++, doc, async (...args) => { writes.push(args); return { ok: true }; }, "Codex");
  const [input, track] = control.children;
  assert.equal(input.tagName, "input");
  assert.equal(input.type, "checkbox");
  assert.equal(input.attributes.role, "switch");
  assert.equal(input.attributes["aria-label"], "Codex");
  assert.equal(input.attributes["aria-checked"], "true");
  assert.equal(track.attributes["aria-hidden"], "true");
  assert.equal(await input.key(" "), true);
  assert.equal(input.checked, false);
  assert.equal(input.attributes["aria-checked"], "false");
  for (let scan = 0; scan < 3; scan++) {
    adoptDetectedProviders(JSON.parse(JSON.stringify(detection)));
    assert.deepEqual(readConfiguredProviders(), []);
    assert.deepEqual(homeProviders([], detection, [{ provider: "CODEX" }], [{ provider: "CODEX" }], readRemovedProviders()), []);
  }
  const reopened = homeSelectionControl("CODEX", () => {}, doc).children[0];
  assert.equal(reopened.checked, false);
  assert.equal(await input.key("Enter"), true);
  assert.equal(input.attributes["aria-checked"], "true");
  await input.key("Enter", true);
  assert.equal(await input.key("Tab"), false);
  assert.deepEqual(writes, [["CODEX", false], ["CODEX", true]]);
  assert.equal(changed, 2);
  assert.deepEqual(readRemovedProviders(), []);
  assert.deepEqual(homeProviders(readConfiguredProviders(), detection, [], [], []), ["CODEX"]);
  /* The same switch, persisted natively, in the menu and in each row's small menu. */
  const menu = readFileSync(new URL("./settings.js", import.meta.url), "utf8");
  assert.doesNotMatch(menu, /homeSelectionControl\(/u);
  const row = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  assert.match(row, /homeSelectionControl\(tool\.code, \(\) => \{\}, document, setProviderEnabled, tool\.name\)/u);
});

test("saving a switch is serialized and a refused native write restores its state with feedback", async () => {
  values.clear();
  configureProvider("CODEX");
  let finish, saves = 0;
  const [input, , note] = homeSelectionControl("CODEX", () => assert.fail("a failed save changed Home"), doc,
    () => { saves++; return new Promise((resolve) => { finish = resolve; }); }).children;
  const running = input.click();
  await input.key("Enter");
  await input.click();
  assert.equal(saves, 1);
  assert.equal(input.attributes["aria-disabled"], "true");
  finish({ ok: false });
  await running;
  assert.equal(input.checked, true);
  assert.equal(input.attributes["aria-checked"], "true");
  assert.match(note.textContent, /could not be saved/u);
  assert.doesNotMatch(note.textContent, /[-\u2010-\u2015]/u);
  assert.equal(isProviderConfigured("CODEX"), true);
});
