import assert from "node:assert/strict";
import test from "node:test";
import { settled, startWindow } from "./test-window.mjs";

const first = { signedIn: true, email: "first", syncEnabled: false };
const second = { signedIn: true, email: "second", syncEnabled: true, backendReachable: false };
const free = { state: "expired", features: [] };
const trial = { state: "active", plan_state: "trialing", features: ["multi_account", "theme_preset"], multi_account: true, theme_preset: true };
const login = (id) => ({ id, provider_id: "codex", reader_id: "codex_usage", account_alias: id, status: "CONNECTED" });
const focus = async () => { window.dispatchEvent(new Event("focus")); await settled(); };

test("focus replaces the whole account, drops the previous devices and pairing, and notices sign out", async (t) => {
  let account = first;
  const old = { devices: [{ id: "old", name: "Old phone" }] };
  const late = Promise.withResolvers();
  const { byId, press, replies } = await startWindow(t, {
    account_status: () => account,
    devices_list: () => old,
    pro_status: () => account === first ? trial : free,
    pro_service: ({ input }) => input.action === "device_status" ? old :
      { entitlement: { plan_state: "trialing", trial_ends_at: new Date(Date.now() + 60_000).toISOString() } },
    pairing_start: () => ({ phase: "pending", code: "ABCD2345", url: "https://openlimiter.com/app/pair", secondsRemaining: 60 }),
  });
  assert.match(byId("pro-mount").innerHTML, /Old phone/u);
  assert.match(byId("trial").textContent, /day left/u);
  replies.devices_list = () => late.promise;
  await press(byId("phone-button"));
  await press(byId("phone-start"));
  await settled();
  assert.match(byId("phone-panel-body").textContent, /ABCD2345/u);
  account = second;
  replies.devices_list = () => ({ devices: [{ id: "new", name: "New phone" }] });
  replies.pro_service = () => { throw "network"; };
  await focus();
  assert.equal(byId("menu-account-email").textContent, "second", "focus kept the previous address");
  assert.equal(byId("menu-sync").checked, true);
  assert.equal(byId("offline-banner").hidden, false);
  assert.doesNotMatch(byId("phone-panel-body").textContent, /ABCD2345/u);
  assert.equal(byId("trial").hidden, true);
  assert.doesNotMatch(byId("pro-mount").innerHTML, /Old phone|Active/u);
  late.resolve(old);
  await settled();
  assert.match(byId("devices-mount").textContent, /New phone/u);
  assert.doesNotMatch(byId("devices-mount").textContent, /Old phone/u);
  account = { signedIn: false };
  await focus();
  assert.equal(byId("menu-logout").hidden, true);
  assert.equal(byId("menu-signin").hidden, false);
  assert.equal(byId("offline-banner").hidden, true);
  assert.doesNotMatch(byId("devices-mount").textContent, /New phone/u);
});

test("a signed out window reads the account on focus but skips a sign in or sync write", async (t) => {
  const { byId, calls, replies } = await startWindow(t, { account_status: () => ({ signedIn: false }) });
  replies.account_status = () => first;
  await focus();
  assert.equal(byId("menu-account-email").textContent, "first", "external sign in was missed");
  for (const [id, event, command] of [["menu-sync", "change", "account_set_sync"], ["account-google", "click", "account_oauth"]]) {
    const pending = Promise.withResolvers();
    replies[command] = () => pending.promise;
    await byId(id).fire(event);
    const reads = () => calls.filter(([name]) => name === "account_status").length;
    const count = reads();
    await focus();
    assert.equal(reads(), count, command);
    pending.resolve(first);
    await settled();
  }
});

test("a late focus answer cannot undo a newer sync choice", async (t) => {
  const { byId, replies } = await startWindow(t, { account_status: () => first });
  const stale = Promise.withResolvers();
  replies.account_status = () => stale.promise;
  await focus();
  replies.account_status = replies.account_set_sync = () => ({ ...first, syncEnabled: true });
  await byId("menu-sync").fire("change");
  await settled();
  stale.resolve(first);
  await settled();
  assert.equal(byId("menu-sync").checked, true, "late focus undid the sync change");
});

test("a late plan answer cannot restore the previous account's controls", async (t) => {
  const { byId, replies } = await startWindow(t, {
    account_status: () => first,
    notification_settings: () => ({}),
    list_connections: () => [login("one"), login("two")],
  });
  const old = Promise.withResolvers();
  replies.pro_status = () => old.promise;
  window.dispatchEvent(new Event("openlimiter:pro-changed"));
  await settled();
  replies.account_status = () => second;
  replies.pro_status = () => free;
  await focus();
  old.resolve(trial);
  await settled();
  assert.doesNotMatch(byId("pro-mount").innerHTML, /Active/u);
  assert.ok(byId("plan-cap-mount").innerHTML.includes("Free: one"), "the old plan restored multiple accounts");
  assert.match(byId("settings-appearance").innerHTML, /data-preset="ember"[^>]*aria-disabled="true"/u);
});

for (const sleep of [false, true]) {
  test("trial expiry refreshes every plan surface " + (sleep ? "on waking" : "while focused"), async (t) => {
    let end, reads = 0;
    const { byId, doc } = await startWindow(t, {
      account_status: () => first,
      notification_settings: () => ({}),
      list_connections: () => [login("one"), login("two")],
      pro_status: () => reads ? free : trial,
      pro_refresh: () => { reads++; return free; },
      pro_service: () => ({ entitlement: { plan_state: "trialing", trial_ends_at: new Date(end ??= Date.now() + 5000).toISOString() } }),
    });
    assert.match(byId("pro-mount").innerHTML, /1 day left.*Active/u);
    assert.match(byId("plan-cap-mount").innerHTML, /Pro: as many/u);
    if (sleep) {
      doc.visibilityState = "hidden";
      await doc.fire("visibilitychange");
      t.mock.timers.setTime(end + 1000);
      doc.visibilityState = "visible";
      await doc.fire("visibilitychange");
    } else {
      t.mock.timers.tick(4999);
      assert.equal(reads, 0);
      t.mock.timers.tick(1);
    }
    await settled();
    assert.equal(reads, 1, "no entitlement refresh at expiry");
    assert.equal(byId("trial").hidden, true);
    assert.doesNotMatch(byId("pro-mount").innerHTML, /day left|Active/u);
    assert.match(byId("plan-cap-mount").innerHTML, /Free: one/u);
    assert.match(byId("settings-appearance").innerHTML, /data-preset="ember"[^>]*aria-disabled="true"/u);
    t.mock.timers.tick(120_000);
    await settled();
    assert.equal(reads, 1, "an ended plan kept refreshing");
  });
}

test("a plan that ended while its answers were on their way asks once more", async (t) => {
  const answer = Promise.withResolvers();
  let reads = 0;
  const { byId } = await startWindow(t, {
    account_status: () => first,
    pro_status: () => reads ? free : trial,
    pro_refresh: () => { reads++; return free; },
    pro_service: () => answer.promise,
  });
  const end = new Date(Date.now() + 5000).toISOString();
  t.mock.timers.setTime(Date.now() + 6000);
  answer.resolve({ entitlement: { plan_state: "trialing", trial_ends_at: end } });
  await settled();
  assert.equal(reads, 1, "the ended plan was not asked about again");
  assert.doesNotMatch(byId("pro-mount").innerHTML, /day left|Active/u);
  t.mock.timers.tick(120_000);
  await settled();
  assert.equal(reads, 1, "an ended plan kept refreshing");
});

test("a plan change replaces the deadline and a plan without an end stops it", async (t) => {
  let end, reads = 0;
  const { replies, byId } = await startWindow(t, {
    account_status: () => first,
    pro_status: () => ({ ...trial, plan_state: "active", grace_until: end ??= Math.ceil(Date.now() / 1000) + 5 }),
    pro_refresh: () => { reads++; return free; },
  });
  end += 5;
  window.dispatchEvent(new Event("openlimiter:pro-changed"));
  await settled();
  t.mock.timers.tick(end * 1000 - Date.now() - 1);
  assert.equal(reads, 0);
  replies.pro_status = () => free;
  t.mock.timers.tick(1);
  await settled();
  assert.equal(reads, 1);
  assert.match(byId("pro-mount").innerHTML, /data-state="free"/u);
  t.mock.timers.tick(120_000);
  assert.equal(reads, 1);
});

test("More stays open and tracks removals, aliases and replacement ids", async (t) => {
  let rows = [login("one"), login("two")];
  const { byId, press } = await startWindow(t, {
    list_connections: () => rows,
    disconnect_provider: ({ input }) => { rows = rows.filter((row) => row.id !== input.connection_id); },
  });
  const tools = byId("tool-rows");
  const panel = () => tools.querySelector(".q-morepanel");
  const remove = async () => {
    const button = panel().querySelector("button");
    await press(button);
    await press(button);
  };
  await press(tools.querySelector(".q-more"));
  assert.equal(panel().querySelectorAll("button").length, 2);
  await remove();
  assert.equal(panel().hidden, false);
  assert.equal(panel().querySelectorAll("button").length, 1, "removed login still has a button");
  assert.match(panel().textContent, /two/u);
  rows[0].account_alias = "renamed";
  await focus();
  assert.match(panel().textContent, /renamed/u);
  rows[0].id = "replacement";
  await focus();
  await remove();
  assert.deepEqual(rows, []);
});
