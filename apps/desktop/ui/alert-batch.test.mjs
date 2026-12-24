import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { messyFixtures } from "./messy-fixtures.mjs";
import { fakeDocument } from "./test-dom.mjs";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");

test("Home and the tray repaint on a published revision without running native jobs", async () => {
  const app = read("./app.js");
  const tray = read("./tray.js");
  for (const source of [app, tray, read("./backend.js"), read("./readings.js")]) {
    assert.equal(/alertSamples|evaluateNotifications|evaluate_notifications|setTrayStatus|set_tray_status|REFRESH_INTERVAL/u.test(source),
      false, "the window still owns alert or tray work");
  }
  for (const source of [app, tray]) assert.ok(source.includes("followView(refresh)"));
  const { followView } = await import("./backend.js");
  const listeners = {};
  const subscribe = async (name, callback) => { listeners[name] = callback; };
  let draws = 0;
  await followView(() => { draws++; }, subscribe);
  assert.equal(draws, 1);
  await listeners["desktop-view-changed"]({ payload: 2 });
  assert.equal(draws, 2);
});

test("the updater has one schedule and announces its offer to the window", () => {
  const app = read("./app.js");
  assert.ok(!/UPDATE_CHECK_EVERY|UPDATE_RECHECK_AFTER|checkForUpdatesQuietly/u.test(app), "second update schedule");
  assert.ok(app.includes('listen("update-available"'));
});

test("the tray keeps the last reading on a rejected cache read and heals on an event", async (t) => {
  const doc = fakeDocument([...read("./tray.js").matchAll(/getElementById\("([^"]+)"\)/gu)].map((match) => match[1]));
  const list = doc.getElementById("tray-list");
  const listeners = {};
  const fixture = messyFixtures(Date.now()).projected;
  fixture.snapshots = fixture.snapshots.filter(row => row.provider === "CODEX");
  let failed = false;
  const calls = [];
  const { startTray } = await import("./dist/tray.js");
  const { followView } = await import("./backend.js");
  doc.visibilityState = "hidden";
  const timers = t.mock.method(globalThis, "setTimeout", () => 1);
  await startTray(doc, {
    followView: repaint => followView(repaint, async (name, handler) => { listeners[name] = handler; }),
    claudePollEnabled: async () => ({ ok: true, value: { enabled: true } }),
    readCache: async () => {
      calls.push("read_cache");
      return failed ? { ok: false, reason: "command_failed" } : { ok: true, value: JSON.stringify(fixture) };
    },
  });
  assert.ok(list.innerHTML.includes("Codex"), "a successful first draw");
  assert.equal(timers.mock.callCount(), 0, "a hidden tray does not run a clock");
  failed = true;
  await doc.getElementById("tray-refresh").fire("click");
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(list.innerHTML.includes("Codex"), "failed cache read blanked the tray");
  failed = false;
  fixture.snapshots = [];
  await listeners["desktop-view-changed"]({ payload: 2 });
  assert.equal(list.innerHTML, "");
  assert.equal(calls.filter(name => name === "read_cache").length, 3);
  assert.equal(doc.getElementById("tray-empty").hidden, false);
  failed = true;
  await listeners["desktop-view-changed"]({ payload: 3 });
  assert.equal(doc.getElementById("tray-empty").hidden, true, "an unreadable file is not an empty one");
});
