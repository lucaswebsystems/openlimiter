import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  SETTLED_COPY,
  WAITING_COPY,
  claimHeadline,
  countdownText,
  decidingHeadline,
  isSettled,
  pairingFailureSentence,
} from "./pairing-states.js";

const panelSource = () =>
  readFileSync(new URL("./pairing.js", import.meta.url), "utf8");
const html = () => readFileSync(new URL("./index.html", import.meta.url), "utf8");

test("the phone panel is in the header, beside refresh and the menu", () => {
  const markup = html();
  assert.match(markup, /id="phone-button"[\s\S]*aria-controls="phone-popover"/u);
  assert.match(markup, /id="phone-popover"[\s\S]*id="phone-panel-body"/u);
  assert.match(markup, /id="phone-button"[\s\S]*data-copy-aria="pairPhone"/u);
});

test("a signed out person is told to sign in rather than shown a dead button", () => {
  const source = panelSource();
  assert.match(source, /"Sign in to pair your phone"/u);
  /* The signed out branch is the FIRST thing render checks, so no other state
     can be drawn for somebody with no account. */
  assert.match(
    source,
    /panel\.textContent = "";\s*if \(!state\.signedIn\) \{\s*signedOutState\(panel\);/u,
  );
});

test("every phase a pairing can reach has a drawn state", () => {
  const source = panelSource();
  for (const phase of ["pending", "claimed", "deciding", "approved", "delivered", "denied", "expired"]) {
    if (phase === "pending") {
      assert.match(source, /pendingState\(panel, session\)/u);
      continue;
    }
    if (phase === "claimed") {
      assert.match(source, /claimedState\(panel, session\)/u);
      continue;
    }
    if (phase === "deciding") {
      assert.match(source, /decidingState\(panel, session\)/u);
      continue;
    }
    if (phase === "approved") {
      assert.match(source, /approvedState\(panel, session\)/u);
      continue;
    }
    assert.ok(
      Object.prototype.hasOwnProperty.call(SETTLED_COPY, phase),
      phase + " has no settled copy",
    );
  }
  /* And the two that are not phases at all: nothing yet, and a failure. */
  assert.match(source, /idleState\(panel\)/u);
  assert.match(source, /failureState\(panel, state\.message\)/u);
});

test("a decision in flight has its own state and offers no second press", () => {
  const source = panelSource();
  const deciding = source.slice(
    source.indexOf("function decidingState("),
    source.indexOf("function settledState("),
  );
  assert.match(deciding, /decidingHeadline\(session\.deviceName\)/u);
  assert.match(deciding, /does not need pressing again/u);
  /* Neither button is drawn while the answer is on its way. Pressing Approve
     twice is exactly what the transition in Rust exists to refuse. */
  assert.equal(/phone-approve|phone-deny/u.test(deciding), false);
  assert.equal(decidingHeadline("Lucas iPhone"), "Deciding about Lucas iPhone");
  assert.equal(decidingHeadline(""), "Deciding about the phone");
});

test("the countdown counts down and never goes negative", () => {
  assert.equal(countdownText(120), "120 seconds left");
  assert.equal(countdownText(1), "1 second left");
  assert.equal(countdownText(0), "This code has run out");
  assert.equal(countdownText(-40), "This code has run out");
  assert.equal(countdownText(undefined), "This code has run out");
  assert.equal(countdownText(11.8), "11 seconds left");
});

test("the approval prompt names the phone, or says it has no name", () => {
  assert.equal(claimHeadline("Lucas iPhone"), "Phone wants to pair: Lucas iPhone");
  assert.equal(claimHeadline(""), "Phone wants to pair: an unnamed phone");
  assert.equal(claimHeadline(null), "Phone wants to pair: an unnamed phone");
});

test("denied and expired are told apart, because they are different facts", () => {
  assert.notEqual(SETTLED_COPY.denied.sentence, SETTLED_COPY.expired.sentence);
  assert.equal(SETTLED_COPY.denied.title, "Not paired");
  assert.equal(SETTLED_COPY.expired.title, "That code ran out");
  // Only the phone picking up its access is Paired (audit finding 21).
  assert.equal(SETTLED_COPY.approved, undefined);
  assert.equal(SETTLED_COPY.delivered.title, "Paired");
});

test("a settled pairing stops the poll instead of asking about a spent code", () => {
  assert.equal(isSettled("approved"), false);
  assert.equal(isSettled("delivered"), true);
  assert.equal(isSettled("denied"), true);
  assert.equal(isSettled("expired"), true);
  assert.equal(isSettled("pending"), false);
  assert.equal(isSettled("claimed"), false);
  assert.match(panelSource(), /if \(isSettled\(session\.phase\)\) stopPolling\(\);/u);
});

test("no failure ever reaches a person as a raw code", () => {
  assert.equal(
    pairingFailureSentence({ reason: "backend_absent" }),
    "This build has no pairing backend, so nothing was started.",
  );
  assert.equal(
    pairingFailureSentence({ kind: "device_cap_reached" }),
    "This account already has five devices. Revoke one below, then pair again.",
  );
  assert.equal(
    pairingFailureSentence({ kind: "entitlement_required" }),
    "Pairing needs an active Pro entitlement on this device.",
  );
  assert.equal(
    pairingFailureSentence({ kind: "no_session" }),
    "Sign in again to pair a phone. Nothing was sent.",
  );
  assert.equal(
    pairingFailureSentence({ kind: "network", message: "The service could not be reached." }),
    "The service could not be reached.",
  );
  assert.equal(
    pairingFailureSentence(null),
    "The pairing service could not be reached.",
  );
});

test("closing the panel stops the poll and opening it resumes one", () => {
  const source = panelSource();
  assert.match(source, /export function pairingPanelClosed\(\) \{\s*stopPolling\(\);/u);
  assert.match(source, /export function pairingPanelOpened\(\)/u);
  /* A finished pairing is never polled again on reopen. */
  assert.match(source, /!isSettled\(state\.session\.phase\) &&\s*state\.timer === null/u);
});

test("the device list offers a revoke on every device but this one", () => {
  const source = panelSource();
  assert.match(source, /device\.current === true[\s\S]*"This device"/u);
  assert.match(source, /data-device-revoke/u);
  assert.match(source, /await deviceRevoke\(String\(device\.id \?\? ""\)\)/u);
});

test("no copy in the pairing surface carries a dash of any kind", () => {
  const strings = [
    ...[...Object.values(SETTLED_COPY), WAITING_COPY].flatMap((entry) => [entry.title, entry.sentence]),
    countdownText(90),
    countdownText(0),
    claimHeadline("Lucas iPhone"),
    decidingHeadline("Lucas iPhone"),
    decidingHeadline(null),
    pairingFailureSentence({ reason: "backend_absent" }),
    pairingFailureSentence({ kind: "device_cap_reached" }),
    pairingFailureSentence({ kind: "entitlement_required" }),
    pairingFailureSentence({ kind: "no_session" }),
    pairingFailureSentence(null),
  ];
  for (const sentence of strings) {
    assert.equal(
      /[-‐-―]/u.test(sentence),
      false,
      "a dash reached product copy: " + sentence,
    );
  }
});

const pending = {
  phase: "pending",
  code: "ABCD2345",
  url: "https://openlimiter.com/app/pair#code=ABCD2345",
  secondsRemaining: 120,
};
const core = {};
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function phonePanel(invoke, signedIn = true, ids = []) {
  const { fakeDocument } = await import("./test-dom.mjs");
  const doc = fakeDocument(["phone-panel-body", "phone-button", "phone-popover", "sign-in", ...ids]);
  doc.createElementNS = (_namespace, tag) => doc.createElement(tag);
  const panel = doc.byId["phone-panel-body"];
  const dialog = doc.byId["sign-in"];
  const popover = doc.byId["phone-popover"];
  let poll;
  core.invoke = invoke;
  globalThis.document = doc;
  globalThis.window = {
    __TAURI__: { core },
    setInterval: (callback) => { poll = callback; return 1; },
    clearInterval: () => { poll = undefined; },
  };
  const ui = await import("./dist/pairing.js");
  ui.setPairingAccountState(false);
  doc.byId["phone-button"].click = () => {
    popover.hidden = !popover.hidden;
    if (!popover.hidden) ui.pairingPanelOpened();
  };
  ui.initPairing({ onSignIn() {
    popover.hidden = true;
    ui.pairingPanelClosed();
    dialog.open = true;
  } });
  ui.setPairingAccountState(signedIn);
  return {
    panel, popover, account: ui.setPairingAccountState, devices: doc.byId["devices-mount"], close: ui.pairingPanelClosed,
    open: ui.pairingPanelOpened, renderDevices: ui.renderDevices,
    async closeDialog() { dialog.open = false; await dialog.fire("close"); await flush(); },
    async press(id) { await panel.querySelector("#" + id).fire("click"); await flush(); },
    async tick() { poll?.(); await flush(); },
  };
}

test("Show a code stays inside Phone when its button is replaced during the click", async () => {
  const { headerPopovers } = await import("./dist/header-popovers.js");
  const request = Promise.withResolvers();
  const view = await phonePanel(() => request.promise);
  const button = document.byId["phone-button"];
  document.body = document.documentElement = document.createElement("body");
  document.body.append(button);
  view.popover.hidden = true;
  view.popover.append(view.panel);
  headerPopovers([{ panel: view.popover, button, onOpen: view.open, onClose: view.close }],
    document, { innerHeight: 600, addEventListener() {} });
  let timers = 0;
  window.setInterval = () => ++timers;
  window.clearInterval = () => timers--;
  await button.bubble("click");
  const start = view.panel.querySelector("#phone-start");
  await start.bubble("click");
  assert.ok(!view.popover.contains(start));
  request.resolve(pending);
  await flush();
  assert.equal(view.popover.hidden, false, "Show a code closed Phone");
  assert.ok(view.panel.querySelector("svg"));
  assert.equal(view.panel.querySelector(".pair-code").textContent, pending.code);
  assert.equal(timers, 1);
  await document.body.bubble("click");
  assert.equal(view.popover.hidden, true);
  assert.equal(timers, 0);
});

test("the phone sign in reopens the panel and starts just one code", async () => {
  const calls = [];
  const view = await phonePanel(async (command) => { calls.push(command); return pending; }, false);
  await view.press("phone-sign-in");
  view.account(true);
  view.account(true);
  await view.closeDialog();
  view.account(true);
  assert.deepEqual(calls, ["pairing_start"]);
  assert.equal(view.popover.hidden, false);
  assert.equal(view.panel.querySelector(".pair-code")?.textContent, pending.code);
});

test("a normal sign in or a dismissed phone sign in never starts a code", async () => {
  const calls = [];
  const view = await phonePanel(async (command) => { calls.push(command); return pending; }, false);
  view.account(true);
  view.account(false);
  await view.press("phone-sign-in");
  await view.closeDialog();
  view.account(true);
  await flush();
  assert.deepEqual(calls, []);
  assert.equal(view.popover.hidden, true);
});

test("a late start cannot show the last account's code to the next account", async () => {
  let finish;
  const view = await phonePanel(() => new Promise((resolve) => { finish = resolve; }));
  await view.press("phone-start");
  view.account(false);
  view.account(true);
  finish(pending);
  await flush();
  assert.equal(view.panel.querySelector(".pair-code"), null, "the old code was shown");
  assert.ok(!view.panel.querySelector("#phone-start").disabled);
});

test("a claim keeps the same eight characters beside Approve", async () => {
  const view = await phonePanel(async (command) => command === "pairing_start"
    ? pending : { phase: "claimed", deviceName: "Phone", secondsRemaining: 60 });
  await view.press("phone-start");
  await view.tick();
  assert.ok(view.panel.querySelector("#phone-approve"));
  assert.equal(view.panel.querySelector(".pair-code")?.textContent, pending.code);
});

test("Free gets a scannable sign in for the same account", async (t) => {
  t.mock.getter(navigator, "language", () => "en");
  const view = await phonePanel(async () => { throw { kind: "entitlement_required" }; });
  assert.ok(view.panel.querySelector("svg"), "sign in should not require asking for a Pro code");
  await view.press("phone-start");
  const { qrElement } = await import("./dist/qr.js");
  const qr = view.panel.querySelector("svg");
  assert.ok(qr, "missing phone sign in QR");
  assert.equal(qr.querySelector("path").getAttribute("d"),
    qrElement("https://openlimiter.com/app").querySelector("path").getAttribute("d"));
  assert.match(view.panel.textContent, /sign in.*same account/iu);
  assert.match(view.panel.textContent, /code.*Pro/iu);
});

test("a lost poll keeps asking and a later claim can still be approved", async () => {
  let polls = 0;
  const view = await phonePanel(async (command) => {
    if (command === "pairing_start") return pending;
    if (++polls === 1) throw { kind: "network" };
    return { ...pending, phase: "claimed" };
  });
  await view.press("phone-start");
  await view.tick();
  assert.equal(view.panel.querySelector(".pair-code")?.textContent, pending.code);
  await view.tick();
  assert.equal(polls, 2);
  assert.ok(view.panel.querySelector("#phone-approve"));
});

test("lost polls cannot keep the code alive past its deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let polls = 0;
  const view = await phonePanel(async (command) => {
    if (command === "pairing_start") return { ...pending, secondsRemaining: 4 };
    polls++;
    throw { kind: "network" };
  });
  await view.press("phone-start");
  t.mock.timers.tick(2000);
  await view.tick();
  t.mock.timers.tick(2000);
  await view.tick();
  assert.ok(view.panel.textContent.includes(SETTLED_COPY.expired.title));
  assert.equal(polls, 1, "the expired code must not be polled");
  const count = polls;
  await view.tick();
  assert.equal(polls, count);
});

test("an approved phone is paired only once it has picked up its access", async () => {
  let phase = "claimed";
  let polls = 0;
  const view = await phonePanel(async (command) => {
    if (command === "pairing_status") polls += 1;
    if (command === "pairing_approve") phase = "approved";
    return command === "pairing_start" ? pending : { ...pending, phase, deviceName: "Pixel" };
  });
  await view.press("phone-start");
  await view.tick();
  await view.press("phone-approve");
  assert.match(view.panel.textContent, /Waiting for your phone/u);
  assert.doesNotMatch(view.panel.textContent, /Paired/u);
  assert.match(view.panel.textContent, /120 seconds left/u);
  await view.tick();
  assert.equal(polls, 2, "the approved code is still asked about");
  phase = "delivered";
  await view.tick();
  assert.match(view.panel.textContent, /Paired/u);
  await view.tick();
  assert.equal(polls, 3, "a delivered one is not");
});

test("an approval nobody picked up ends with the code, and one picked up behind a closed panel does not", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  for (const [end, title] of [["expired", SETTLED_COPY.expired.title], ["delivered", "Paired"]]) {
    let phase = "claimed";
    const view = await phonePanel(async (command) => {
      if (command === "pairing_approve") phase = "approved";
      return command === "pairing_start" ? pending : { ...pending, phase };
    });
    await view.press("phone-start");
    await view.tick();
    await view.press("phone-approve");
    view.close();
    phase = end;
    t.mock.timers.tick(121_000);
    view.open();
    await view.tick();
    assert.ok(view.panel.textContent.includes(title), view.panel.textContent);
  }
});

test("an unreachable service cannot keep an approved code waiting past its end", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let offline = false;
  const view = await phonePanel(async (command) => {
    if (offline) throw { kind: "network" };
    return command === "pairing_start" ? pending : { ...pending, phase: command === "pairing_status" ? "claimed" : "approved" };
  });
  await view.press("phone-start");
  await view.tick();
  await view.press("phone-approve");
  offline = true;
  t.mock.timers.tick(121_000);
  await view.tick();
  assert.ok(view.panel.textContent.includes(SETTLED_COPY.expired.title), view.panel.textContent);
});

test("Cancel is heard at once, whatever the service takes to answer", async () => {
  const calls = [];
  const view = await phonePanel((command) => {
    calls.push(command);
    return command === "pairing_cancel" ? new Promise(() => {}) : Promise.resolve(pending);
  });
  await view.press("phone-start");
  await view.press("phone-cancel");
  assert.deepEqual(calls, ["pairing_start", "pairing_cancel"]);
  assert.equal(view.panel.querySelector(".pair-code"), null);
  assert.ok(view.panel.querySelector("#phone-start"));
});

test("a device list or a revoke that failed says so and keeps the last known list", async () => {
  const replies = { devices_list: () => ({ devices: [{ id: "a", name: "Desk", current: true }, { id: "b", name: "Pixel" }] }) };
  const view = await phonePanel(async (command) => replies[command](), true, ["devices-mount"]);
  await flush();
  assert.match(view.devices.textContent, /Pixel/u);
  const revoke = () => view.devices.all((node) => node.localName === "button")[0];
  replies.device_revoke = () => { throw { kind: "network" }; };
  await revoke().fire("click");
  await flush();
  assert.match(view.devices.textContent, /Pixel/u);
  assert.match(view.devices.textContent, /That device was not revoked\. Try again\./u);
  assert.equal(Boolean(revoke().disabled), false);
  replies.devices_list = () => { throw { kind: "network" }; };
  await view.renderDevices();
  assert.match(view.devices.textContent, /Pixel/u);
  assert.match(view.devices.textContent, /could not be reached/u);
  // The next account starts without the last one's devices.
  view.account(false);
  await flush();
  view.account(true);
  await flush();
  assert.doesNotMatch(view.devices.textContent, /Pixel/u);
});

test("the code is printed as text under the QR, for typing into the installed phone app", async () => {
  const view = await phonePanel(async () => pending);
  const { panel } = view;
  await view.press("phone-start");

  const symbol = panel.children.findIndex((node) => node.className === "pair-symbol");
  assert.notEqual(symbol, -1, "the QR is drawn");
  const under = panel.children[symbol + 1];
  assert.equal(under.textContent, "ABCD2345");
  assert.match(under.className, /\bpair-code\b/u);
  /* The phone page now lets any phone type the code, so the note offers both paths. */
  const said = panel.all().map((node) => node.text).filter(Boolean);
  assert.ok(
    said.includes("Open the camera and point it at the code, or type the eight characters at openlimiter.com/app/pair."),
    said.join(" | "),
  );
});
