/* A press that can fail says so where it was pressed, and the control goes
   back to what is really saved. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
// First: backend.js takes its bridge from this window when it loads.
import { desktop, settled } from "./test-window.mjs";
import { keyRows, renderKeys, renderPro } from "./pro.js";
import { DOWNLOAD_URL, renderSettings, wireUpdates } from "./settings.js";

const read = (name) => readFileSync(new URL("./" + name, import.meta.url), "utf8");
const refuse = (kind) => () => { throw { kind }; };

/* -------------------------------------------------------- the Pro devices */

const DEVICES = [
  { id: "one", name: "Desk", current: true, last_seen_at: null },
  { id: "two", name: "Pixel", current: false, last_seen_at: null },
];
const paid = () => ({ state: "active", features: ["history"], device_cap: 5 });

async function proCard(service = {}) {
  const desk = desktop();
  const card = desk.mount("pro-mount");
  desk.service = { device_status: () => ({ devices: DEVICES }), account_status: () => ({ entitlement: null }), ...service };
  desk.replies.pro_status = paid;
  desk.replies.pro_service = ({ input }) => (desk.service[input.action] ?? refuse("network"))();
  await renderPro(card);
  return { ...desk, desk, card };
}

test("the button ends device grants, so it says disconnect and what stays signed in", async () => {
  const { byId, card } = await proCard();
  assert.equal(byId("pro-revoke-others").textContent, "Disconnect every other device");
  assert.match(card.innerHTML, /Browsers stay signed in\. Sign out there to end them\./u);
});

test("a refused disconnect says so and keeps the devices on screen", async () => {
  const { desk, doc, press, byId, card } = await proCard();
  for (const control of ["pro-revoke-others", "revoke"]) {
    desk.service.device_status = refuse("network");
    await press(control === "revoke" ? doc.querySelectorAll("[data-revoke]")[0] : byId(control));
    assert.match(byId("pro-devices-note").textContent, /was not disconnected|were not disconnected/u, control);
    assert.match(card.innerHTML, /Pixel/u, "the last known list stays");
    assert.equal(byId("pro-revoke-others").disabled, false);
  }
  desk.service.device_status = () => ({ devices: DEVICES.slice(0, 1) });
  desk.service.revoke_device = () => ({});
  await press(doc.querySelectorAll("[data-revoke]")[0]);
  assert.equal(byId("pro-devices-note").textContent, "");
  assert.doesNotMatch(card.innerHTML, /Pixel/u);
});

test("a device list that could not be read says so, and a signed out one is gone", async () => {
  const { desk, card, byId } = await proCard();
  desk.service.device_status = refuse("network");
  await renderPro(card);
  assert.match(byId("pro-devices-note").textContent, /Could not refresh/u);
  assert.match(card.innerHTML, /Pixel/u);
  desk.service.device_status = refuse("no_session");
  await renderPro(card);
  assert.doesNotMatch(card.innerHTML, /Pixel/u);
});

/* -------------------------------------------------- alerts and appearance */

const SAVED = {
  enabled: true, threshold60: true, threshold80: true, threshold90: true, reset: true,
  quietStart: "22:00", quietEnd: "07:00", followSystemTimeZone: true, timeZone: "UTC", snoozedUntil: null,
};

async function settingsPage() {
  const desk = desktop();
  const mount = desk.mount("settings-appearance");
  desk.mount("settings-alerts");
  let saved = { ...SAVED };
  desk.sent = [];
  desk.replies.notification_settings = () => ({ ...saved });
  desk.replies.set_notification_settings = ({ settings }) => { desk.sent.push(settings); return saved = { ...settings }; };
  desk.replies.terminal_captions = () => ({ captions: "short" });
  await renderSettings(mount);
  const change = async (id, value) => {
    const node = desk.byId(id);
    Object.assign(node, value);
    await node.bubble("change");
    for (let turn = 0; turn < 6; turn += 1) await settled();
  };
  return { ...desk, desk, change };
}

test("an alert setting that was not saved goes back and says so, for every control", async () => {
  const { desk, byId, change } = await settingsPage();
  const answer = desk.replies.set_notification_settings;
  desk.replies.set_notification_settings = refuse("storage");
  for (const [id, value, check] of [
    ["alerts-enabled", { checked: false }, () => byId("alerts-enabled").checked === true],
    ["alerts-threshold80", { checked: false }, () => byId("alerts-threshold80").checked === true],
    ["alerts-reset", { checked: false }, () => byId("alerts-reset").checked === true],
    ["quiet-on", { checked: false }, () => byId("quiet-on").checked === true],
    ["quiet-start", { value: "20:00" }, () => byId("quiet-start").value === "22:00"],
    ["quiet-zone", { value: "UTC" }, () => true],
    ["snooze", { value: "30" }, () => true],
  ]) {
    await change(id, value);
    assert.equal(byId("alerts-status").textContent, "Could not save. Try again.", id);
    assert.ok(check(), id + " still shows what was not saved");
  }
  // What was refused is not carried into the next save.
  desk.replies.set_notification_settings = answer;
  await change("alerts-threshold60", { checked: false });
  assert.deepEqual(desk.sent, [{ ...SAVED, threshold60: false }]);
  assert.equal(byId("alerts-status").textContent, "");
});

test("a change waiting behind a refused one is drawn as it was saved", async () => {
  const { desk, byId, change } = await settingsPage();
  const answer = desk.replies.set_notification_settings;
  let first = true;
  desk.replies.set_notification_settings = (args) => {
    if (!first) return answer(args);
    first = false;
    throw { kind: "storage" };
  };
  await Promise.all([change("alerts-threshold60", { checked: false }), change("alerts-threshold90", { checked: false })]);
  assert.deepEqual(desk.sent, [{ ...SAVED, threshold90: false }]);
  assert.equal(byId("alerts-threshold60").checked, true);
  assert.equal(byId("alerts-threshold90").checked, false);
});

test("two quick alert changes both land", async () => {
  const { desk, change } = await settingsPage();
  const first = change("alerts-threshold60", { checked: false });
  await Promise.all([first, change("alerts-threshold90", { checked: false })]);
  assert.deepEqual(desk.sent.at(-1), { ...SAVED, threshold60: false, threshold90: false });
});

test("a refused caption choice says so", async () => {
  const { desk, doc, press, byId } = await settingsPage();
  desk.replies.set_terminal_captions = refuse("storage");
  await press(doc.querySelectorAll("[data-caption]")[1]);
  assert.equal(byId("captions-status").textContent, "Could not save the caption setting. Try again.");
  assert.equal(doc.querySelectorAll("[data-caption]")[0].getAttribute("aria-pressed"), "true");
});

/* ------------------------------------------------------- the update offer */

function offer(update, answers = {}) {
  const control = () => {
    const node = { textContent: "", title: "", hidden: true, disabled: false,
      addEventListener: (type, handler) => { node[type] = handler; } };
    return node;
  };
  const menu = control();
  const banner = control();
  const current = { update };
  const run = wireUpdates({ menu, banner }, {
    checkForUpdate: async () => ({ ok: true, value: current.update }),
    installUpdate: async () => answers.install ?? { ok: true },
    openDownloadPage: async () => answers.page ?? { ok: true },
  });
  return { menu, banner, current, run };
}

test("a failed install stays on screen with Retry until it is pressed or a newer release is out", async () => {
  const answers = { install: { ok: false } };
  const { banner, current, run } = offer({ version: "3.0.1", manual: false }, answers);
  await run(true);
  banner.click();
  await settled();
  assert.equal(banner.textContent, "Update failed. Retry");
  assert.equal(banner.disabled, false);
  // The app announces it as failed, now and at every later check or start.
  current.update = { version: "3.0.1", manual: false, failed: true };
  await run(true);
  assert.equal(banner.textContent, "Update failed. Retry");
  const second = Promise.withResolvers();
  answers.install = second.promise;
  banner.click();
  // Nor over an install under way.
  await run(true);
  assert.equal(banner.textContent, "Installing");
  second.resolve({ ok: false });
  await settled();
  assert.equal(banner.textContent, "Update failed. Retry");
  current.update = { version: "3.0.2", manual: false };
  await run(true);
  assert.equal(banner.textContent, "Update to 3.0.2");
  // A window opened after the failure says it too.
  const next = offer({ version: "3.0.1", manual: false, failed: true }, answers);
  await next.run(true);
  assert.equal(next.banner.textContent, "Update failed. Retry");
  // The window repaints nothing itself after a refusal.
  assert.doesNotMatch(read("app.js"), /lastOffer/u);
});

test("a download page that did not open says so beside the button, with the address", async () => {
  const answers = { page: { ok: false } };
  const { menu, banner, run } = offer({ version: "3.0.1", manual: true }, answers);
  await run(true);
  for (const control of [menu, banner]) {
    control.click();
    await settled();
    assert.match(menu.textContent, /did not open/u);
    assert.ok(menu.textContent.includes(DOWNLOAD_URL.replace("https://", "")));
    assert.equal(banner.textContent, "Did not open. Retry");
  }
  delete answers.page;
  banner.click();
  await settled();
  assert.equal(banner.textContent, "Get 3.0.1");
});

/* -------------------------------------------------- removing a spending key */

const spending = {
  sources: [{ id: "spend-one", provider: "openai", keyLabel: "Work", status: "eligible" }],
  samples: [],
};

test("removing a spending key asks whether its saved readings stay", async () => {
  for (const [action, deleted] of [["keep", false], ["delete", true]]) {
    const { doc, mount, press } = desktop();
    const rows = mount("key-rows");
    const removed = [];
    renderKeys(doc, rows, keyRows({ status: spending }, "2026-12-24T12:00:00Z"), {
      markFor: () => "", remove: async (row, readings) => { removed.push([row.sourceId, readings]); return { ok: true }; },
    });
    const button = (name) => rows.all((node) => node.dataset.keyAction === name)[0];
    await press(button("remove"));
    assert.deepEqual(removed, [], "the first press only asks");
    assert.equal(button("keep").textContent, "Keep readings");
    assert.equal(button("delete").textContent, "Delete readings");
    // The same button takes the question back.
    await press(button("remove"));
    assert.equal(button("keep"), undefined);
    await press(button("remove"));
    await press(button(action));
    assert.deepEqual(removed, [["spend-one", deleted]]);
  }
  assert.match(read("app.js"), /apiSpendRemoveSource\(row\.sourceId, deleteReadings\)/u);
});

test("a spending key that was not removed says so", async () => {
  const { doc, mount, press } = desktop();
  const rows = mount("key-rows");
  renderKeys(doc, rows, keyRows({ status: spending }, "2026-12-24T12:00:00Z"), {
    markFor: () => "", remove: async () => ({ ok: false, kind: "storage" }),
  });
  const button = (name) => rows.all((node) => node.dataset.keyAction === name)[0];
  await press(button("remove"));
  await press(button("keep"));
  assert.match(rows.textContent, /Could not save, try again/u);
  assert.equal(button("remove").disabled, false);
});

/* ------------------------------------------- wiring only app.js can hold */

test("signing out leaves the whole sign out to the native command", () => {
  const app = read("app.js");
  const press = app.slice(app.indexOf("elements.menuLogout?.addEventListener"), app.indexOf("A purchase happens in a browser"));
  assert.match(press, /accountLogout\(\)/u);
  // It would forget the device id the server needs to free this device's place.
  assert.doesNotMatch(press, /proDisconnect/u);
  assert.match(press, /Could not sign out\. Try again\./u);
});

test("the tray's phone item opens this window's phone panel, and a refused trial page is said here", () => {
  const app = read("app.js");
  assert.match(app, /listen\("open-phone-panel"/u);
  assert.match(app, /listen\("trial-page-refused"/u);
  assert.match(app, /onAutostartFailed/u);
});

test("a connection that was not removed says so in its row", () => {
  const app = read("app.js");
  const remove = app.slice(app.indexOf('confirmButton(say("removeTool")'), app.indexOf("the key rows */"));
  assert.match(remove, /result\.ok/u);
  assert.match(app, /Could not remove it\. Try again\./u);
});
