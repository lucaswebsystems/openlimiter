/* Every link in the window goes through the opener plugin, and the plugin asks
   the window's own capability. Until 2.1.15 there was none, so each press of
   Get key, Docs, the trial, Checkout and billing did nothing at all. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { allowed, capability, desktop, settled, startWindow } from "./test-window.mjs";
import { openHosted, keyRows, OPENCODE_KEY, renderPro } from "./pro.js";
import { codexDeviceLoginStart, FAILURE_SENTENCES } from "./backend.js";
import { CODEX_DEVICE_LINK_FALLBACK, runCodexSignIn } from "./first-run.js";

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

test("Docs, legal and every Get key page pass the opener after URL normalisation", async (t) => {
  const { byId, opened, doc, press } = await startWindow(t);
  const links = byId("window").querySelectorAll("a");
  assert.equal(links.length, 3);
  const create = doc.createElement;
  doc.createElement = (tag) => Object.assign(create(tag), { showModal() { this.open = true; } });
  async function follow(link) {
    const count = opened.length;
    let prevented = false;
    await link.bubble("click", { preventDefault() { prevented = true; }, stopPropagation() {} });
    await settled();
    assert.deepEqual(opened.slice(count), [new URL(link.getAttribute("href")).href], "the window did not dispatch exactly once");
    assert.ok(prevented, "the webview would navigate too");
  }
  for (const link of links) await follow(link);
  const pages = [...keyRows(), OPENCODE_KEY].map(({ url }) => new URL(url).href);
  for (const index of pages.keys()) {
    await press(byId("add-key"));
    const dialog = byId("tool-flow");
    await press(dialog.querySelectorAll(".q-flow-choice")[index]);
    await follow(dialog.querySelector("a"));
    await dialog.fire("close");
  }
  assert.deepEqual(opened.slice(links.length), pages);
  assert.ok(pages.includes("https://console.x.ai/"));
  assert.deepEqual(pages.filter((url) => !allowed(url)), []);
  assert.equal(allowed("https://CONSOLE.x.ai/"), false);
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
