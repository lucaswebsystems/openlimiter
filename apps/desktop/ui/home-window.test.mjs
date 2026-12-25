import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { fakeDocument } from "./test-dom.mjs";
import { messyFixtures } from "./messy-fixtures.mjs";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const bridge = { core: {}, event: {} };
const settle = () => new Promise((resolve) => setImmediate(resolve));
const spending = (amount) => ({
  sources: [{ id: "one", provider: "openai", status: "eligible" }],
  samples: [{ sourceId: "one", metricKind: "spend", displayState: { amountUsd: amount }, observedAt: new Date().toISOString() }],
});
let instance = 0;

/* Use the built window, with only the native replies and the document replaced. */
async function launch(t, { delay, custom = false, empty = false, fresh = false, found = [], legacy = false } = {}) {
  const doc = globalThis.document = fakeDocument();
  const nodes = doc.byId;
  for (const [, tag, id, attrs] of html.matchAll(/<(\w+)\s+[^<>]*?\bid="([^"]+)"([^>]*)>/gu)) {
    const node = nodes[id] = doc.createElement(tag);
    node.id = id;
    node.hidden = /\bhidden\b/u.test(attrs);
  }
  for (const id of ["pro-mount", "settings-appearance", "plan-cap-mount", "devices-mount", "phone-panel-body"]) delete nodes[id];
  doc.documentElement = doc.createElement("html");
  doc.body = doc.createElement("body");
  doc.querySelector = () => doc.createElement("span");
  doc.querySelectorAll = (selector) => selector === '[role="tab"]' ? [nodes["tab-usage"]] : [];
  nodes["first-run-setup"].append(nodes["first-run-providers"], nodes["first-run-title"], nodes["first-run-status"]);
  nodes["first-run"].append(nodes["first-run-setup"], nodes["first-run-continue"]);
  const values = new Map([["openlimiter-removed-providers-v1", '["OPENROUTER"]']]);
  if (!fresh) values.set("openlimiter-first-run-complete-v1", "complete");
  if (!empty) values.set("openlimiter-configured-providers-v1", '["CODEX"]');
  const win = globalThis.window = Object.assign(new EventTarget(), {
    __TAURI__: bridge, setTimeout: () => 1, clearTimeout, clearInterval,
    localStorage: { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) },
  });
  runInNewContext(html.split("<script>")[1].split("</script>")[0], { window: win, document: doc });
  doc.documentElement.dataset.firstRun = doc.documentElement.getAttribute("data-first-run");
  t.after(() => win.dispatchEvent(new Event("beforeunload")));
  const gate = Promise.withResolvers();
  const calls = [], events = {};
  const order = { mode: custom ? "custom" : "usage", providers: custom ? ["OPENROUTER", "KIMI", "GROK", "CODEX"] : [], revision: 3 };
  const view = { version: 2, revision: 5, order, flags: [],
    snapshots: empty ? [] : messyFixtures().projected.snapshots.filter((row) => row.provider !== "CLAUDE") };
  if (!empty) view.snapshots.push({ ...view.snapshots[0], provider: "GROK", value: 40 });
  if (legacy) { delete view.order; delete view.revision; }
  const replies = {
    read_cache: () => JSON.stringify(view), provider_order: () => order,
    account_status: () => ({ signedIn: false }), disabled_providers: () => ["openrouter"],
    list_detected_providers: () => ({ providers: [
      ...found.map((provider_id) => ({ provider_id, state: "present" })),
      ...(custom ? [{ provider_id: "kimi", state: "installed_logged_out" }] : []),
    ] }),
    list_connections: () => [], claude_poll_enabled: () => ({ enabled: false }),
    api_spend_status: () => empty && !fresh ? spending("19.99") : { sources: [], samples: [] },
  };
  bridge.event.listen = async (name, handler) => { events[name] = handler; return () => {}; };
  bridge.core.invoke = async (command, args) => {
    calls.push([command, args]);
    if (command === delay) await gate.promise;
    return replies[command]?.() ?? null;
  };
  await import("./dist/app.js?window=" + ++instance);
  await settle();
  const rows = () => nodes["usage-rows"].querySelectorAll(".q-group");
  const update = async () => { await events["desktop-view-changed"](); await settle(); };
  return { nodes, replies, calls, rows, view, update, release: async () => { gate.resolve(); await settle(); } };
}

for (const delay of ["read_cache", "api_spend_status", "list_detected_providers", "list_connections", "claude_poll_enabled"]) {
  for (const custom of [false, true]) {
    test((custom ? "custom" : "default") + " first bars with a delayed " + delay, async (t) => {
      const h = await launch(t, { delay, custom });
      const order = () => h.rows().map((row) => row.dataset.provider);
      const expected = custom ? ["KIMI", "GROK", "CODEX"] : ["CODEX", "GROK"];
      assert.equal(h.nodes["usage-empty"].hidden, true);
      assert.equal(h.nodes["tool-rows"].children.length, 0);
      assert.equal(h.nodes["usage-rows"].querySelector(".q-tact"), null);
      const first = h.rows();
      if (delay === "read_cache") assert.deepEqual(order(), []);
      else {
        assert.deepEqual(order(), expected, "first bar positions");
        assert.match(first[expected.indexOf("CODEX")].textContent, /70%/u);
        assert.match(first[expected.indexOf("GROK")].textContent, /40%/u);
        assert.equal(h.nodes.loading.hidden, true);
      }
      await h.release();
      assert.deepEqual(order(), expected, "final bar positions");
      first.forEach((row, index) => assert.equal(h.rows()[index], row));
      if (custom) assert.ok(h.rows()[0].querySelector(".q-tact"));
      assert.equal(h.calls.some(([name]) => name === "provider_order"), false, "read the order twice");
    });
  }
}

test("setup and empty states wait for spending before deciding", async (t) => {
  const h = await launch(t, { delay: "api_spend_status", empty: true });
  assert.equal(h.nodes["first-run-setup"].hidden, true, "setup flashed before spending");
  assert.equal(h.nodes["usage-empty"].hidden, true);
  await h.release();
  assert.equal(h.nodes["first-run"].hidden, true);
  assert.equal(h.nodes["spend-section"].hidden, false);
});

test("an older published view waits for its separate order and reads it only once", async (t) => {
  const h = await launch(t, { custom: true, legacy: true, delay: "provider_order" });
  assert.equal(h.rows().length, 0, "painted before the order");
  assert.equal(h.nodes["usage-empty"].hidden, true);
  await h.release();
  assert.deepEqual(h.rows().map((node) => node.dataset.provider), ["KIMI", "GROK", "CODEX"]);
  await h.update();
  assert.equal(h.calls.filter(([name]) => name === "provider_order").length, 1);
});

test("a new install offers setup at once, before the first answers", async (t) => {
  const h = await launch(t, { delay: "list_connections", empty: true, fresh: true });
  assert.equal(h.nodes["first-run-setup"].hidden, false, "Home flashed before setup");
  assert.equal(h.calls.some(([name]) => name === "account_sync_configured_snapshot"), false, "synced an unread tool list");
  await h.release();
  assert.equal(h.nodes["first-run-setup"].hidden, false);
});

test("a stale publication cannot replace newer bars", async (t) => {
  const h = await launch(t);
  h.view.revision--;
  h.view.snapshots = [];
  await h.update();
  assert.match(h.nodes["usage-rows"].textContent, /70%/u);
});

test("spending survives a failed read until recovery or account change", async (t) => {
  const h = await launch(t, { empty: true });
  const spend = h.nodes["spend-rows"];
  assert.match(spend.textContent, /\$19\.99/u);
  const providers = ["openai", "anthropic", "xai", "moonshot", "deepseek"];
  h.replies.api_spend_status = () => ({
    sources: providers.map((provider) => ({ id: provider, provider, status: "eligible" })),
    samples: providers.map((sourceId) => ({ ...spending("19.99").samples[0], sourceId })),
  });
  await h.update();
  const failure = () => { throw { kind: "storage" }; };
  h.replies.api_spend_status = failure;
  await h.update();
  assert.equal(h.nodes["usage-empty"].hidden, true, "No bars yet after a failed spending read");
  for (const node of [spend, h.nodes["key-rows"]]) {
    assert.equal(node.children.length, 5);
    for (const row of node.children) assert.match(row.textContent, /\$19\.99.*Unavailable/u);
  }
  h.replies.api_spend_status = () => spending("12.34");
  await h.update();
  assert.equal(spend.children.length, 1);
  assert.match(spend.textContent, /\$12\.34/u);
  assert.doesNotMatch(spend.textContent, /Unavailable/u);
  h.replies.api_spend_status = failure;
  h.replies.account_set_sync = () => ({ signedIn: true });
  await h.nodes["menu-sync"].fire("change");
  await h.update();
  assert.equal(spend.children.length, 0, "kept a different account's spending");
});

test("a delayed spending success cannot restore the previous account", async (t) => {
  const h = await launch(t, { empty: true });
  const pending = Promise.withResolvers();
  h.replies.api_spend_status = () => pending.promise;
  const refresh = h.update();
  await settle();
  h.replies.account_set_sync = () => ({ signedIn: true });
  await h.nodes["menu-sync"].fire("change");
  await settle();
  assert.equal(h.nodes["spend-rows"].children.length, 0);
  pending.resolve(spending("12.34"));
  await refresh;
  assert.equal(h.nodes["spend-rows"].children.length, 0);
  assert.equal(h.nodes["key-rows"].children.length, 0);
});

test("one native discovery sync carries the complete set", async (t) => {
  const found = ["CLAUDE", "GROK", "KIMI", "OPENCODE", "GEMINI_CLI", "CURSOR"];
  const h = await launch(t, { found });
  assert.deepEqual(h.calls.filter(([name]) => name === "account_sync_configured_snapshot").map(([, args]) =>
    args.configuredProviders), [["CODEX", ...found]]);
  assert.equal(h.calls.filter(([name]) => name === "list_detected_providers").length, 1, "a scan requested another scan");
});
