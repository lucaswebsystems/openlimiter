import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");

test("Home repaints on a published revision without running native jobs", async () => {
  const app = read("./app.js");
  for (const source of [app, read("./backend.js"), read("./readings.js")]) {
    assert.equal(/alertSamples|evaluateNotifications|evaluate_notifications|setTrayStatus|set_tray_status|REFRESH_INTERVAL/u.test(source),
      false, "the window still owns alert or tray work");
  }
  assert.ok(app.includes("followView(refresh)"));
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
