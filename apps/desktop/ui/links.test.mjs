/* Every link in the window goes through the opener plugin, and the plugin asks
   the window's own capability. Until 2.1.15 there was none, so each press of
   Get key, Docs, the trial, Checkout and billing did nothing at all. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { allowed, capability, desktop, settled } from "./test-window.mjs";
import { openHosted, keyRows, renderKeys, renderPro } from "./pro.js";
import { initConnections } from "./dist/connections.js";
import { codexDeviceLoginStart, FAILURE_SENTENCES } from "./backend.js";
import { CODEX_DEVICE_LINK_FALLBACK, initFirstRun, runCodexSignIn } from "./first-run.js";

const here = new URL("./", import.meta.url);

test("every address the window can link to is one it may open", () => {
  const addresses = new Set();
  /* provider-specs.generated.js names where each rule was read, never a link. */
  for (const name of readdirSync(here).filter((file) => /\.(?:js|html)$/u.test(file) && !file.includes(".generated."))) {
    for (const [, url] of readFileSync(new URL(name, here), "utf8").matchAll(/["'`](https?:\/\/[^"'`\s]+)["'`]/gu)) {
      if (url !== "http://www.w3.org/2000/svg") addresses.add(new URL(url).href);
    }
  }
  assert.ok(addresses.size > 10, "the scan found the window's links");
  assert.deepEqual([...addresses].filter((url) => !allowed(url)), []);
  assert.ok(allowed("https://checkout.stripe.com/c/pay/cs_live_a1#fid"));
  assert.ok(allowed("https://billing.stripe.com/p/session/live_a1"));
  for (const url of ["https://example.com/", "http://openlimiter.com/", "https://openlimiter.com.example.com/", "file:///c:/windows"]) {
    assert.equal(allowed(url), false, url);
  }
});

test("only the main window may open a page, and only that", () => {
  assert.deepEqual(capability.windows, ["main"]);
  assert.deepEqual(capability.permissions.map(({ identifier }) => identifier), ["opener:allow-open-url"]);
});

/* The webview drops window.open, and with noopener it answers null even when it works. */
test("nothing in the window calls window.open", () => {
  for (const name of readdirSync(here).filter((file) => file.endsWith(".js"))) {
    assert.doesNotMatch(readFileSync(new URL(name, here), "utf8"), /window\.open\(/u, name);
  }
});

test("Checkout and billing report dispatch only after the opener accepts the address", async () => {
  const opened = [];
  const say = (answer, ok) => openHosted(answer, "open", "not open", async (url) => { opened.push(url); return { ok }; });
  assert.equal(await say({ ok: true, value: "https://checkout.stripe.com/c/pay/one" }, true), "open");
  assert.equal(await say({ ok: true, value: "https://checkout.stripe.com/c/pay/two" }, false), "not open");
  assert.equal(await say({ ok: false, message: "No Pro session is stored on this machine." }, true), "No Pro session is stored on this machine.");
  assert.equal(await say({ ok: false }, true), "not open");
  assert.deepEqual(opened, ["https://checkout.stripe.com/c/pay/one", "https://checkout.stripe.com/c/pay/two"]);
});

const checkout = "https://checkout.stripe.com/c/pay/cs_test_one#fid";
const portal = "https://billing.stripe.com/p/session/one";
const device = "https://auth.openai.com/codex/device";
const paid = () => ({ state: "active", features: ["history"] });

test("Docs, legal and every Get key link pass the opener after URL normalisation", async () => {
  const { mount, doc, press, opened } = desktop();
  const footer = mount("footer");
  footer.innerHTML = readFileSync(new URL("index.html", here), "utf8");
  const keys = mount("keys");
  renderKeys(doc, keys, keyRows(), { markFor: () => "" });
  const opencode = mount("opencode-body");
  initConnections({ onMetersChanged() {} });
  await settled();
  const links = [footer, keys, opencode].flatMap((root) => root.querySelectorAll("a"));
  assert.equal(links.length, 11);
  for (const link of links) {
    const url = new URL(link.getAttribute("href")).href;
    await press(link);
    assert.equal(opened.at(-1), url);
  }
  assert.ok(opened.includes("https://console.x.ai/"));
  assert.ok(opened.includes("https://openlimiter.com/en/docs"));
  assert.equal(allowed("https://CONSOLE.x.ai/"), false);
});

test("Codex sign in shows a selectable code and a working device link", async () => {
  const { mount, doc, replies, opened, press } = desktop();
  const screen = mount("first-run");
  const setup = doc.createElement("div");
  setup.id = "first-run-setup";
  const list = doc.createElement("div");
  list.id = "first-run-providers";
  setup.append(list);
  screen.append(setup);
  replies.codex_device_login_start = () => ({ sessionId: "one", verificationUrl: device, userCode: "BDXK-9QTZR" });
  const wait = Promise.withResolvers();
  initFirstRun({
    platform: "other",
    detectProviders: async () => ({ ok: true, value: { providers: [{ provider_id: "codex", state: "logged_out" }] } }),
    codexSignIn: codexDeviceLoginStart,
    codexSignInPoll: () => wait.promise,
  });
  await settled();
  await press(list.querySelector("button"));
  await settled();
  try {
    const link = list.querySelector(".first-run-command");
    assert.equal(link.localName, "a");
    assert.equal(link.textContent, device);
    assert.equal(link.getAttribute("draggable"), "false", "dragging selects the address");
    assert.equal(list.querySelector(".first-run-code").textContent, "BDXK-9QTZR");
    await press(link);
    assert.deepEqual(opened, [device]);
    assert.equal(allowed(device + "/other"), false);
    const css = readFileSync(new URL("app.css", here), "utf8");
    for (const name of ["first-run-command", "first-run-code"]) {
      assert.match(css, new RegExp("\\." + name + "[^{]*\\{[^}]*user-select: text", "u"));
    }
  } finally {
    wait.resolve({ ok: true, value: { kind: "cancelled" } });
    await settled();
  }
});

test("one billing request survives a redraw and a change of plan", async () => {
  const { mount, replies, opened, press, byId, calls } = desktop();
  const card = mount("pro-mount");
  const pending = Promise.withResolvers();
  replies.pro_checkout_url = ({ plan }) => plan === "monthly" ? pending.promise : checkout;
  replies.pro_portal_url = () => portal;
  await renderPro(card);
  const first = press(byId("pro-upgrade-monthly"));
  const yearly = byId("pro-upgrade-yearly");
  const disabled = yearly.disabled;
  await press(byId("pro-upgrade-yearly"));
  await renderPro(card);
  await press(byId("pro-upgrade-yearly"));
  replies.pro_status = paid;
  await renderPro(card);
  const portalDisabled = byId("pro-portal").disabled;
  // A queued click can still reach a control from the previous draw.
  await yearly.bubble("click");
  await press(byId("pro-portal"));
  pending.resolve(checkout);
  await first;
  assert.deepEqual(calls.filter(([name]) => name.endsWith("_url") && name.startsWith("pro_")),
    [["pro_checkout_url", { plan: "monthly" }]]);
  assert.ok(disabled && portalDisabled);
  assert.deepEqual(opened, [checkout]);
  assert.equal(byId("pro-portal").disabled, false);
  assert.equal(byId("pro-billing-note").textContent, "Continue in your browser.");
});

test("both intervals and Manage billing report dispatch and allow a retry after refusal or success", async () => {
  const desk = desktop();
  const { mount, replies, opened, press, byId } = desk;
  const card = mount("pro-mount");
  const asked = [];
  replies.pro_checkout_url = ({ plan }) => { asked.push(plan); return checkout; };
  replies.pro_portal_url = ({ intent }) => { asked.push(intent); return portal; };
  for (const [id, action, url] of [["pro-upgrade-monthly", "monthly", checkout],
    ["pro-upgrade-yearly", "yearly", checkout], ["pro-portal", "manage", portal]]) {
    if (action === "manage") replies.pro_status = paid;
    await renderPro(card);
    desk.open = () => { throw new Error("Refused"); };
    await press(byId(id));
    assert.match(byId("pro-billing-note").textContent, /could not be opened/u);
    assert.equal(byId(id).disabled, false);
    desk.open = null;
    for (let repeat = 0; repeat < 2; repeat++) {
      await press(byId(id));
      assert.equal(opened.at(-1), url);
      assert.equal(asked.at(-1), action);
      assert.equal(byId("pro-billing-note").textContent, "Continue in your browser.");
      assert.equal(byId(id).disabled, false);
    }
  }
  assert.equal(opened.length, 6);
});

test("string and object failures reach the same billing and sign in sentences", async () => {
  const { mount, replies, opened, press, byId } = desktop();
  await renderPro(mount("pro-mount"));
  for (const kind of ["no_session", "network"]) {
    const messages = [];
    for (const failure of [{ kind }, kind]) {
      replies.pro_checkout_url = () => { throw failure; };
      await press(byId("pro-upgrade-monthly"));
      messages.push(byId("pro-billing-note").textContent);
      assert.ok(messages.at(-1).includes(FAILURE_SENTENCES[kind]), kind);
      assert.equal(byId("pro-upgrade-yearly").disabled, false);
    }
    assert.equal(messages[0], messages[1]);
  }
  assert.deepEqual(opened, []);
  for (const failure of ["untrusted_url", { kind: "untrusted_url" }]) {
    replies.codex_device_login_start = () => { throw failure; };
    assert.equal((await runCodexSignIn({ start: codexDeviceLoginStart })).sentence, CODEX_DEVICE_LINK_FALLBACK);
  }
});

test("a version that could not be read is distinct from an old client", async () => {
  const { replies } = desktop();
  for (const kind of ["version_unreadable", "too_old"]) {
    replies.codex_device_login_start = () => { throw kind; };
    const { sentence } = await runCodexSignIn({ start: codexDeviceLoginStart });
    assert.match(sentence, kind === "too_old" ? /update Codex/iu : /could not read.*version.*update Codex/iu);
  }
});
