import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { desktop, settled } from "./test-window.mjs";
import { CODE_LIFE_MILLISECONDS, initEmailCode } from "./email-code.js";
import { signInFailureSentence } from "./sign-in-states.js";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const sheet = html.slice(html.indexOf('<dialog id="sign-in"'), html.indexOf("</dialog>"));

test("a person who joined with an emailed code can sign in here: an address, then six digits, no password", () => {
  assert.doesNotMatch(sheet, /type="password"/u, "the sheet asks for a password the site never lets anybody set");
  assert.match(sheet, /autocomplete="one-time-code"/u, "there is no field for the emailed code");
  assert.match(sheet, /id="account-code"[^>]*inputmode="numeric"/u);
  assert.doesNotMatch(sheet, /Create account/u);
});

/* The email part of the sheet, with the tag each control has in index.html, and
   the sheet's own share of an attempt: one at a time, drawn and answered. */
function sheetWith(replies) {
  const desk = desktop();
  Object.assign(desk.replies, replies);
  for (const [, tag, id] of sheet.matchAll(/<(\w+)\b[^>]*\bid="(account-(?:email|code)[\w-]*)"/gu)) {
    const node = desk.doc.createElement(tag);
    node.id = id;
    node.value = "";
    desk.doc.documentElement.append(node);
  }
  const said = [];
  let running = false;
  const way = initEmailCode({
    say: (tone, text) => said.push([tone, text]),
    async run(action, provider, working, pressed) {
      if (running) return { ok: false, kind: "oauth_busy", displayed: false };
      assert.equal(provider, null);
      assert.ok(pressed, "the pressed control carries the spinner");
      running = true;
      way.busy(true);
      said.push(["working", working]);
      const result = await action();
      running = false;
      way.busy(false);
      if (!result.ok) said.push(["error", signInFailureSentence(result, provider)]);
      return result;
    },
  });
  way.rest();
  const at = desk.byId;
  return {
    desk, way, said, at,
    reopen() {
      running = false;
      way.busy(false);
      way.rest();
    },
    asked: (command) => desk.calls.filter(([name]) => name === command).map(([, args]) => args.input),
    step: () => ["account-email-toggle", "account-email-form", "account-code-form"].filter((id) => !at(id).hidden).join(),
    focused: () => desk.doc.activeElement?.id,
    async sendAddress(address) {
      if (!at("account-email-toggle").hidden) await at("account-email-toggle").fire("click");
      at("account-email").value = address;
      at("account-email-form").fire("submit", { preventDefault() {} });
      await settled();
    },
    async type(text) {
      at("account-code").value = text;
      at("account-code").fire("input");
      await settled();
    },
    async press(id) {
      if (!at(id).disabled) at(id).fire("click");
      await settled();
    },
    async enter() {
      at("account-code-form").fire("submit", { preventDefault() {} });
      await settled();
    },
  };
}

const EMAIL = "person@example.com";
const sent = { account_email_code: () => null };
const refuse = (kind, more = {}) => () => { throw { kind, ...more }; };

test("reopening while the email is in flight waits for the same address", async () => {
  const pending = Promise.withResolvers();
  const body = sheetWith({ account_email_code: () => pending.promise });
  await body.sendAddress(EMAIL);
  body.reopen();
  await body.sendAddress(" " + EMAIL.toUpperCase() + " ");
  assert.equal(body.asked("account_email_code").length, 1, "duplicate request after reset");
  assert.equal(body.step(), "account-email-form");
  pending.resolve(null);
  await settled();
  assert.equal(body.step(), "account-code-form");
  await body.press("account-code-again");
  assert.equal(body.asked("account_email_code").length, 2);
});

test("an address leads to the code field, which takes the focus and names the address", async () => {
  const body = sheetWith(sent);
  assert.equal(body.step(), "account-email-toggle");
  await body.sendAddress(" " + EMAIL + " ");
  assert.deepEqual(body.asked("account_email_code"), [{ email: EMAIL }]);
  assert.equal(body.step(), "account-code-form");
  assert.equal(body.at("account-code-choices").hidden, false);
  assert.equal(body.focused(), "account-code");
  assert.equal(body.at("account-code-sent").textContent, "Type the code we sent to person@example.com.");
  assert.deepEqual(body.said, [["working", "Sending the email."]]);
});

test("the sixth digit sends the code by itself, and one code is never sent twice", async () => {
  let answer;
  const body = sheetWith({ ...sent, account_email_verify: () => new Promise((resolve, reject) => { answer = reject; }) });
  await body.sendAddress(EMAIL);
  await body.type("01234");
  assert.deepEqual(body.asked("account_email_verify"), []);
  await body.type("012345");
  assert.deepEqual(body.asked("account_email_verify"), [{ email: EMAIL, code: "012345" }]);
  /* Read only while it is checked: the focus stays, and nothing else is sent. */
  assert.equal(body.at("account-code").readOnly, true);
  await body.enter();
  await body.press("account-code-submit");
  assert.equal(body.asked("account_email_verify").length, 1);
  answer({ kind: "code_refused" });
  await settled();
  assert.equal(body.at("account-code").value, "");
  assert.equal(body.at("account-code").getAttribute("aria-invalid"), "true");
  assert.equal(body.focused(), "account-code");
  assert.deepEqual(body.said.at(-1), ["error", "This code is wrong or has expired. Check the newest email or send a new code."]);
  await body.type("012345");
  await body.enter();
  assert.equal(body.asked("account_email_verify").length, 1, "a code the service judged was sent again");
  await body.type("543210");
  assert.equal(body.asked("account_email_verify").length, 2);
});

test("an empty submit asks for all six digits", async () => {
  const body = sheetWith(sent);
  await body.sendAddress(EMAIL);
  await body.enter();
  assert.deepEqual(body.said.at(-1), ["error", "Type all six digits from the email."]);
  assert.deepEqual(body.asked("account_email_verify"), []);
});

test("a code still being checked is never sent twice, and its answer lands in the reopened sheet", async () => {
  const pending = Promise.withResolvers();
  const body = sheetWith({ ...sent, account_email_verify: () => pending.promise });
  await body.sendAddress(EMAIL);
  await body.type("012345");
  body.reopen();
  await body.type("012345");
  assert.equal(body.asked("account_email_verify").length, 1, "a code in flight was sent again");
  assert.deepEqual(body.said.at(-1), ["working", "Checking the code."]);
  pending.reject({ kind: "code_refused" });
  await settled();
  assert.equal(body.said.at(-1)[0], "error");
  assert.equal(body.at("account-code").getAttribute("aria-invalid"), "true");
});

test("reopening and repeating a refused code repeats the answer without a request", async () => {
  const body = sheetWith({ ...sent, account_email_verify: refuse("code_refused") });
  await body.sendAddress(EMAIL);
  await body.type("012345");
  const refused = body.said.at(-1);
  body.reopen();
  body.said.length = 0;
  await body.type("012345");
  assert.deepEqual(body.said.at(-1), refused, "missing refusal after reopening");
  assert.equal(body.at("account-code").getAttribute("aria-invalid"), "true");
  await body.enter();
  assert.deepEqual(body.said.at(-1), refused);
  assert.equal(body.asked("account_email_verify").length, 1);
  await body.type("123456");
  await body.type("012345");
  assert.equal(body.asked("account_email_verify").length, 2, "a different refusal lost the first answer");
});

test("a pasted code works with spaces and full width digits, and Enter and the button say what is missing", async () => {
  for (const typed of [" 012 345 ", "０１２３４５", "012-345", "Code: 012345"]) {
    const body = sheetWith({ ...sent, account_email_verify: refuse("code_refused") });
    await body.sendAddress(EMAIL);
    await body.type(typed);
    assert.deepEqual(body.asked("account_email_verify"), [{ email: EMAIL, code: "012345" }], typed);
  }
  const body = sheetWith(sent);
  await body.sendAddress(EMAIL);
  await body.type("0123");
  await body.enter();
  assert.deepEqual(body.said.at(-1), ["error", "Type all six digits from the email."]);
  assert.deepEqual(body.asked("account_email_verify"), []);
});

test("a code the service never judged can be sent again: no connection, too many tries, a fault", async () => {
  for (const kind of ["network", "too_many_tries", "authentication"]) {
    const body = sheetWith({ ...sent, account_email_verify: refuse(kind) });
    await body.sendAddress(EMAIL);
    await body.type("012345");
    assert.equal(body.at("account-code").value, "012345", kind);
    await body.enter();
    assert.equal(body.asked("account_email_verify").length, 2, kind);
  }
});

test("a new code: said when it went out, and asked too soon the field stays with the seconds left", async () => {
  const body = sheetWith({ ...sent, account_email_verify: refuse("code_refused") });
  await body.sendAddress(EMAIL);
  await body.type("012345");
  await body.press("account-code-again");
  assert.deepEqual(body.asked("account_email_code"), [{ email: EMAIL }, { email: EMAIL }]);
  assert.deepEqual(body.said.at(-1), ["sent", "A new code is on its way. Only the newest one works."]);
  assert.equal(body.at("account-code").getAttribute("aria-invalid"), null);
  body.desk.replies.account_email_code = refuse("email_too_soon", { seconds: 42 });
  await body.type("5432");
  await body.press("account-code-again");
  assert.deepEqual(body.said.at(-1), ["error", "You can send a new code in 42 seconds."]);
  assert.equal(body.step(), "account-code-form");
  assert.equal(body.at("account-code").value, "5432", "the last email is still good, so is what was typed from it");
  assert.equal(body.focused(), "account-code");
});

test("too soon on the first step opens the code field, any other refusal stays on the address", async () => {
  const body = sheetWith({ account_email_code: refuse("email_too_soon", { seconds: 1 }) });
  await body.sendAddress(EMAIL);
  assert.equal(body.step(), "account-code-form");
  assert.deepEqual(body.said.at(-1), ["error", "You can send a new code in 1 second."]);
  for (const kind of ["email_not_sent", "email_disabled", "signup_disabled", "invalid_input", "network", "too_many_tries"]) {
    const refused = sheetWith({ account_email_code: refuse(kind) });
    await refused.sendAddress(EMAIL);
    assert.equal(refused.step(), "account-email-form", kind);
    assert.equal(refused.focused(), "account-email", kind);
  }
});

test("closing and opening again within the hour comes back to the code, and keeps nothing typed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const body = sheetWith(sent);
  assert.equal(body.way.focus(), false);
  await body.sendAddress(EMAIL);
  await body.type("012");
  body.way.rest();
  assert.equal(body.at("account-code").value, "");
  body.at("account-email-toggle").focus();
  body.way.rest();
  assert.equal(body.way.focus(), true);
  assert.equal(body.focused(), "account-code");
  assert.equal(body.at("account-code-sent").textContent, "Type the code we sent to person@example.com.");
  t.mock.timers.tick(CODE_LIFE_MILLISECONDS - 1);
  body.way.rest();
  assert.equal(body.step(), "account-code-form");
  t.mock.timers.tick(1);
  body.way.rest();
  assert.equal(body.step(), "account-email-toggle");
  assert.equal(body.way.focus(), false);
});

test("another address and signing in both end the wait", async () => {
  const body = sheetWith(sent);
  await body.sendAddress(EMAIL);
  await body.press("account-code-other");
  assert.equal(body.step(), "account-email-form");
  assert.equal(body.at("account-email").value, EMAIL, "a typing mistake is corrected, not typed again");
  assert.equal(body.focused(), "account-email");
  body.way.rest();
  assert.equal(body.step(), "account-email-toggle");
  await body.sendAddress(EMAIL);
  body.way.forget();
  body.way.rest();
  assert.equal(body.step(), "account-email-toggle");
});

test("an email that went out after the sheet was closed still has its field, unless the person moved on", async () => {
  let land;
  const body = sheetWith({ account_email_code: () => new Promise((resolve) => { land = () => resolve(null); }) });
  await body.sendAddress(EMAIL);
  body.way.rest();
  assert.equal(body.step(), "account-email-toggle");
  land();
  await settled();
  body.way.rest();
  assert.equal(body.step(), "account-code-form");
  /* A new code asked for, then the person signed in another way. */
  await body.press("account-code-again");
  body.way.forget();
  body.way.rest();
  land();
  await settled();
  assert.equal(body.step(), "account-email-toggle");
});

test("nothing about the email steps is written down", () => {
  const source = readFileSync(new URL("./email-code.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /localStorage|sessionStorage|console\.|document\.cookie/u);
});
