/* Every link in the window goes through the opener plugin, and the plugin asks
   the window's own capability. Until 2.1.15 there was none, so each press of
   Get key, Docs, the trial, Checkout and billing did nothing at all. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { openHosted } from "./pro.js";

const here = new URL("./", import.meta.url);
const capability = JSON.parse(readFileSync(new URL("../src-tauri/capabilities/links.json", here), "utf8"));
const patterns = capability.permissions[0].allow.map(({ url }) =>
  new RegExp("^" + url.replace(/[.?+()[\]{}|\\^$]/gu, "\\$&").replaceAll("*", ".*") + "$", "u"));
const allowed = (url) => patterns.some((pattern) => pattern.test(url));

test("every address the window can link to is one it may open", () => {
  const addresses = new Set();
  /* provider-specs.generated.js names where each rule was read, never a link. */
  for (const name of readdirSync(here).filter((file) => /\.(?:js|html)$/u.test(file) && !file.includes(".generated."))) {
    for (const [, url] of readFileSync(new URL(name, here), "utf8").matchAll(/["'`](https:\/\/[^"'`\s]+)["'`]/gu)) addresses.add(new URL(url).href);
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

test("Checkout and billing are open only once the address was really opened", async () => {
  const opened = [];
  const say = (answer, ok) => openHosted(answer, "open", "not open", async (url) => { opened.push(url); return { ok }; });
  assert.equal(await say({ ok: true, value: "https://checkout.stripe.com/c/pay/one" }, true), "open");
  assert.equal(await say({ ok: true, value: "https://checkout.stripe.com/c/pay/two" }, false), "not open");
  assert.equal(await say({ ok: false, message: "No Pro session is stored on this machine." }, true), "No Pro session is stored on this machine.");
  assert.equal(await say({ ok: false }, true), "not open");
  assert.deepEqual(opened, ["https://checkout.stripe.com/c/pay/one", "https://checkout.stripe.com/c/pay/two"]);
});
