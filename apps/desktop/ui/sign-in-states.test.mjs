import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import {
  CHECKING_CODE,
  CODE_INCOMPLETE,
  NEW_CODE_SENT,
  REOPEN_AFTER_MILLISECONDS,
  REOPEN_FAILED,
  SENDING_EMAIL,
  SIGNED_IN_DWELL_MILLISECONDS,
  codeSentSentence,
  openingSentence,
  otherProvider,
  providerDisabledSentence,
  providerName,
  signInFailureSentence,
  signedInSentence,
} from "./sign-in-states.js";

const html = () => readFileSync(new URL("./index.html", import.meta.url), "utf8");
const css = () => readFileSync(new URL("./surfaces.css", import.meta.url), "utf8");
const app = () => readFileSync(new URL("./app.js", import.meta.url), "utf8");

/* The one body, from its opening tag to the sheet's foot. */
function signInBody() {
  const markup = html();
  const start = markup.indexOf('id="sign-in-body"');
  const end = markup.indexOf('class="sign-in-foot"', start);
  assert.ok(start > 0 && end > start, "the sign in body is in the document");
  return markup.slice(start, end);
}

test("names every provider the way it spells itself, and never Gmail", () => {
  /* The body draws all three now, Microsoft included, in this order. */
  assert.deepEqual([...app().matchAll(/continueWith\("(\w+)"\)/gu)].map((match) => match[1]), ["github", "google", "azure"]);
  assert.equal(providerName("github"), "GitHub");
  assert.equal(providerName("google"), "Google");
  assert.equal(providerName("azure"), "Microsoft");
  const body = signInBody();
  assert.deepEqual(
    [...body.matchAll(/<button type="button" id="account-(github|google|microsoft)"/gu)].map((match) => match[1]),
    ["github", "google", "microsoft"],
  );
  assert.equal(providerName("other"), "");
  assert.equal(otherProvider("github"), "google");
  assert.equal(otherProvider("google"), "github");
  assert.equal(html().includes("Gmail"), false);
});

test("the disabled provider sentence is the exact one the product promises", () => {
  assert.equal(
    providerDisabledSentence("google"),
    "Google sign in is not switched on yet. Use GitHub or email.",
  );
  assert.equal(
    providerDisabledSentence("github"),
    "GitHub sign in is not switched on yet. Use Google or email.",
  );
  assert.equal(
    signInFailureSentence({ ok: false, kind: "provider_disabled" }, "google"),
    "Google sign in is not switched on yet. Use GitHub or email.",
  );
});

test("every failure kind a sign in can produce has its own sentence", () => {
  const kinds = [
    "oauth_timeout",
    "oauth_busy",
    "oauth_rejected",
    "oauth_flow_expired",
    "user_banned",
    "signup_disabled",
    "authentication",
    "invalid_input",
    "email_disabled",
    "email_not_sent",
    "email_too_soon",
    "code_refused",
    "too_many_tries",
    "network",
    "unconfigured",
  ];
  const sentences = new Set(kinds.map((kind) => signInFailureSentence({ ok: false, kind, seconds: 42 })));
  assert.equal(sentences.size, kinds.length, "two kinds share a sentence");
  const progress = [SENDING_EMAIL, CHECKING_CODE, CODE_INCOMPLETE, NEW_CODE_SENT, codeSentSentence("person@example.com")];
  for (const sentence of [...sentences, ...progress, REOPEN_FAILED]) {
    assert.match(sentence, /\.$/u, "a sentence ends with a full stop: " + sentence);
    assert.equal(/\(\w+\)$/u.test(sentence), false, "a dialog never shows the kind in brackets");
    assert.equal(/[–—-]/u.test(sentence), false, "no dashes in copy: " + sentence);
  }
  /* A refused email sign in has nothing to name; a refused provider is named. */
  assert.equal(
    signInFailureSentence({ ok: false, kind: "authentication" }),
    "That sign in was not accepted. Try again.",
  );
  assert.match(signInFailureSentence({ ok: false, kind: "authentication" }, "github"), /GitHub/u);
});

test("actionable authentication refusals use their promised sentences", () => {
  assert.equal(
    signInFailureSentence({ ok: false, kind: "oauth_flow_expired" }, "google"),
    "The sign in took too long or was already used. Try again.",
  );
  assert.equal(
    signInFailureSentence({ ok: false, kind: "oauth_rejected" }, "google"),
    "The sign in answer could not be verified. Try again.",
  );
  assert.equal(
    signInFailureSentence({ ok: false, kind: "user_banned" }, "google"),
    "This account cannot sign in. Contact support.",
  );
  assert.equal(
    signInFailureSentence({ ok: false, kind: "signup_disabled" }, "google"),
    "New sign ups are closed right now.",
  );
  assert.equal(
    signInFailureSentence(
      { ok: false, kind: "authentication", errorCode: "unexpected_failure" },
      "google",
    ),
    "That Google sign in was not accepted. Try again. (code: unexpected_failure)",
  );
});

test("the account broker keeps a bounded Supabase error code for the sign in table", async () => {
  const previous = globalThis.window;
  globalThis.window = {
    localStorage: { getItem: () => null, setItem() {} },
    dispatchEvent() {},
    __TAURI__: {
      core: {
        async invoke() {
          throw { kind: "authentication", error_code: "unexpected_failure" };
        },
      },
    },
  };
  try {
    const backend = await import("./backend.js?auth-failure-contract");
    assert.deepEqual(await backend.accountOauth("google"), {
      ok: false,
      reason: "command_failed",
      command: "account_oauth",
      kind: "authentication",
      message: "The account details were not accepted. (authentication)",
      errorCode: "unexpected_failure",
    });
  } finally {
    globalThis.window = previous;
  }
});

test("the wait the service asked for crosses as one number, and a refusal without one gets none", async () => {
  const previous = globalThis.window;
  let refusal;
  globalThis.window = {
    localStorage: { getItem: () => null, setItem() {} },
    dispatchEvent() {},
    __TAURI__: { core: { async invoke(...sent) { refusal.sent = sent; throw refusal.answer; } } },
  };
  try {
    const backend = await import("./backend.js?email-code-contract");
    refusal = { answer: { kind: "email_too_soon", seconds: 42 } };
    const waited = await backend.accountEmailCode("person@example.com");
    assert.deepEqual(refusal.sent, ["account_email_code", { input: { email: "person@example.com" } }]);
    assert.equal(waited.kind, "email_too_soon");
    assert.equal(signInFailureSentence(waited, null), "You can send a new code in 42 seconds.");
    refusal = { answer: { kind: "code_refused", seconds: "42; drop" } };
    const refused = await backend.accountEmailVerify("person@example.com", "012345");
    assert.deepEqual(refusal.sent, ["account_email_verify", { input: { email: "person@example.com", code: "012345" } }]);
    assert.equal(Object.hasOwn(refused, "seconds"), false);
  } finally {
    globalThis.window = previous;
  }
});

test("an unknown kind falls back to the broker's words, then to one plain sentence", () => {
  assert.equal(
    signInFailureSentence({ ok: false, kind: "something_new", message: "The broker said so." }),
    "The broker said so.",
  );
  assert.equal(
    signInFailureSentence({ ok: false }),
    "Sign in could not be completed. Check your connection and try again.",
  );
  assert.equal(
    signInFailureSentence(null),
    "Sign in could not be completed. Check your connection and try again.",
  );
});

test("the working and success sentences say what is happening and to whom", () => {
  assert.equal(openingSentence("github"), "Opening GitHub in your browser.");
  assert.equal(openingSentence("google"), "Opening Google in your browser.");
  /* Microsoft travels as azure and is spoken of as Microsoft, so the sentence
     a person reads has to know both. Without this it read "Opening  in your
     browser." with the name missing entirely. */
  assert.equal(openingSentence("azure"), "Opening Microsoft in your browser.");
  assert.equal(signedInSentence("person@example.com"), "Signed in as person@example.com.");
  assert.equal(signedInSentence(""), "Signed in.");
  assert.equal(signedInSentence(undefined), "Signed in.");
  /* The check and the address stay for twelve hundred milliseconds. */
  assert.equal(SIGNED_IN_DWELL_MILLISECONDS, 1200);
  /* A browser tab gets ten seconds before the link is offered again. */
  assert.equal(REOPEN_AFTER_MILLISECONDS, 10_000);
  assert.match(signInBody(), /id="account-oauth-reopen"[^>]*>Open the link again<\/button>/u);
});

test("every tone has a drawn shape in the stylesheet", () => {
  const sheet = css();
  for (const tone of ["working", "error", "success", "sent"]) {
    const selector = ".sign-in-status[data-tone=\"" + tone + "\"]";
    assert.ok(sheet.includes(selector), "no shape for the " + tone + " tone");
  }
  /* The spinner is the one moving part and it stops under reduced motion. */
  assert.match(
    sheet,
    /prefers-reduced-motion: reduce[\s\S]*sign-in-status-mark[\s\S]*animation: none/u,
  );
});

test("the body leads with both provider marks, GitHub first, at twenty pixels", () => {
  const body = signInBody();
  const github = body.indexOf('id="account-github"');
  const google = body.indexOf('id="account-google"');
  assert.ok(github > 0 && google > github, "GitHub is offered first");
  /* The GitHub mark is the file's own path, inlined, on currentColor. */
  const file = readFileSync(new URL("./marks/github-mark.svg", import.meta.url), "utf8");
  const path = file.match(/ d="([^"]+)"/u)?.[1];
  assert.ok(path !== undefined, "the mark file carries a path");
  assert.ok(body.includes('d="' + path + '"'), "the inline GitHub mark matches marks/github-mark.svg");
  assert.match(body.slice(github, google), /fill="currentColor"/u);
  /* The Google G is the official four colour file, unmodified, as an image. */
  assert.match(body.slice(google), /<img[^>]*src="\.\/marks\/google-g\.svg"[^>]*alt=""/u);
  assert.match(body, />Continue with GitHub</u);
  assert.match(body, />Continue with Google</u);
  assert.match(css(), /\.sign-in-mark \{[^}]*width: 1\.25rem/u);
  /* The ghost's edge is the boundary token, which clears 3:1 where the strong
     hairline did not. */
  assert.match(css(), /button\.sign-in-provider \{[^}]*border-color: var\(--ol-control-border\)/u);
});

test("a provider's answer lands right under the provider buttons, the email steps' under both forms", () => {
  const body = signInBody();
  const google = body.indexOf('id="account-google"');
  const status = body.indexOf('id="sign-in-status"');
  const divider = body.indexOf('class="sign-in-divider"');
  const form = body.indexOf('id="account-email-form"');
  const emailStatus = body.indexOf('id="sign-in-email-status"');
  const formsEnd = body.lastIndexOf("</form>");
  const choices = body.indexOf('id="account-code-choices"');
  assert.ok(google < status && status < divider, "the provider row sits between the buttons and the rule");
  /* Outside both forms: a hidden form would take its row away from a screen
     reader just as the step changes. */
  assert.ok(form < formsEnd && formsEnd < emailStatus && emailStatus < choices, "one row serves both steps");
  const source = app();
  assert.match(source, /setSignInStatus\("working", working, slot\)/u);
  assert.match(source, /setSignInStatus\("error", signInFailureSentence\(result, provider\), slot\)/u);
  assert.match(source, /const slot = provider === null \? "email" : "provider"/u);
});

test("the email form waits behind a link and opens from that link alone", () => {
  const body = signInBody();
  assert.match(
    body,
    /id="account-email-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="account-email-form"/u,
  );
  assert.match(body, /<form id="account-email-form"[^>]*hidden/u);
  assert.equal((html().match(/autocomplete="one-time-code"/gu) ?? []).length, 1);
  assert.match(body, /id="account-email-send"[^>]*>Email me a code</u);
  assert.match(body, /<form id="account-code-form"[^>]*hidden/u);
  /* The desktop has no way to receive a browser link, so it does not offer one,
     and its email carries none (account.rs, CODE_EMAIL). */
  assert.equal(body.includes("Email me a link"), false);
  assert.match(body, /id="account-code"[^>]*aria-describedby="account-code-sent"/u);
  /* The link is underlined on the strong hairline. */
  assert.match(
    css(),
    /button\.sign-in-link \{[^}]*text-decoration: underline;[^}]*text-decoration-color: var\(--hairline-strong\)/u,
  );
});

test("in flight, the pressed control keeps its fill and carries the spinner", () => {
  const sheet = css();
  assert.match(sheet, /\.sign-in-body button\[data-working="true"\] \{[^}]*opacity: 1/u);
  assert.match(sheet, /\.sign-in-body button\[data-working="true"\]::after \{[^}]*animation: sign-in-spin/u);
  /* Everything else steps back to seventy percent rather than greying out. */
  assert.match(
    sheet,
    /\.sign-in-body\[aria-busy="true"\] button:disabled:not\(\[data-working="true"\]\)[^{]*\{[^}]*opacity: 0\.7/u,
  );
  const source = app();
  /* The pressed control is named `control` now, because it is no longer
     always one of the two buttons in this body: the first run step draws its
     own Microsoft button and hands it in, so the busy state lands on whatever
     was actually pressed. */
  assert.match(source, /accountOauth\(provider\), provider, openingSentence\(provider\), control\)/u);
  assert.match(source, /signInPressed\?\.setAttribute\("data-working", "true"\)/u);
  /* After ten seconds the link is offered again, only while the attempt waits. */
  assert.match(html(), /id="account-oauth-reopen"[^>]*hidden>Open the link again</u);
  assert.match(source, /if \(signInBusy\) offerReopen\(true\);[\s\S]*?\}, REOPEN_AFTER_MILLISECONDS\)/u);
  assert.match(source, /const result = await action\(\);\s*if \(attempt !== signInAttempt\) \{[\s\S]*?\n  \}\s*stopReopenTimer\(\);/u);
  assert.match(source, /accountOauthReopen\(\)/u);
});

test("a browser login finishing after a new email login cannot apply or sync", async () => {
  const source = app();
  const browser = Promise.withResolvers();
  const events = [];
  let close;
  const sheet = {
    elements: { signIn: { addEventListener: (_, fn) => { close = fn; } } },
    signInAttempt: 0, signInBusy: false, signInOpener: null, cancellingLogin: null,
    setSignInBusy: (value) => { sheet.signInBusy = value; },
    resetSignInBody: () => { sheet.signInBusy = false; },
    accountCancelLogin: async () => events.push("closed"),
    accountRead: 0,
    applyAccountState: (status) => { sheet.accountRead += 1; events.push(status.email); },
    accountStatus: async () => ({ ok: true, value: { signedIn: true, email: "kept" } }),
    syncConfigured: () => events.push("sync"),
    emailCode: { forget() {} }, window: { setTimeout() {} },
    REOPEN_AFTER_MILLISECONDS: 1, SIGNED_IN_DWELL_MILLISECONDS: 1,
    refresh() {}, refreshEntitlement() {}, setSignInStatus() {}, stopReopenTimer() {},
    restoreFocus() {}, showSignedIn() {}, signedInSentence() {}, closeSignIn() {},
  };
  runInNewContext(source.slice(source.indexOf('elements.signIn?.addEventListener("close"'),
    source.indexOf("function continueWith")), sheet);
  const old = sheet.runSignIn(() => browser.promise, "github");
  close();
  const success = (email) => ({ ok: true, value: { signedIn: true, email } });
  await sheet.runSignIn(() => success("new"), null);
  browser.resolve(success("old"));
  await old;
  await new Promise(setImmediate);
  // The window asks the broker who is signed in, and never applies the late answer.
  assert.deepEqual(events, ["closed", "new", "sync", "kept"]);

  // The broker's answer about the old attempt comes after the next person signed in.
  const status = Promise.withResolvers();
  sheet.accountStatus = () => status.promise;
  const closed = sheet.runSignIn(async () => success("first"), "github");
  close();
  await closed;
  await sheet.runSignIn(async () => success("second"), null);
  status.resolve(success("first"));
  await new Promise(setImmediate);
  assert.deepEqual(events.slice(4), ["closed", "second", "sync"]);
});

test("the arrival is one check and the address, with nothing live underneath", () => {
  const body = signInBody();
  assert.match(body, /class="sign-in-success"[^>]*aria-hidden="true"[^>]*hidden/u);
  assert.match(body, /class="sign-in-success-mark">✓</u);
  assert.match(body, /id="sign-in-success-text"/u);
  const sheet = css();
  assert.match(
    sheet,
    /\.sign-in-body\[data-state="signed-in"\] > :not\(\.sign-in-success\):not\(\.sign-in-status\) \{\s*display: none/u,
  );
  const source = app();
  assert.match(source, /showSignedIn\(signedInSentence\(result\.value\.email\)\)/u);
  assert.match(source, /dataset\.state = "signed-in"/u);
  /* The sentence is announced from the toneless row, which keeps its place. */
  assert.match(source, /function showSignedIn\(sentence\) \{[\s\S]*?setSignInStatus\(null, ""\);[\s\S]*?signInStatusText\.textContent = sentence/u);
  /* The check has its moment before the body is put away. */
  assert.match(source, /applyAccountState\(result\.value\);[\s\S]*?window\.setTimeout\(closeSignIn, SIGNED_IN_DWELL_MILLISECONDS\)/u);
  /* Nothing listens for an arrival any more, so nothing announces one. */
  assert.doesNotMatch(source, /openlimiter:signed-in/u);
});

test("the foot is a bordered Not now beside the honest sentence, at caption size", () => {
  const markup = html();
  assert.match(markup, /id="sign-in-status"[^>]*role="status"[^>]*aria-live="polite"/u);
  assert.match(markup, /id="sign-in-close" class="sign-in-ghost">Not now</u);
  /* The first run asks for no account, so it has no way past one either. */
  assert.doesNotMatch(markup, /id="first-run-later"|id="first-run-not-now"/u);
  assert.match(markup, /Every meter in this window keeps running without an account\./u);
  const sheet = css();
  assert.match(sheet, /button\.sign-in-ghost \{[^}]*border-color: var\(--ol-control-border\)/u);
  assert.match(sheet, /\.sign-in-foot-note \{[^}]*font-size: var\(--ol-text-caption\)/u);
  /* The backdrop puts the sheet away like Not now does; Escape is the native
     dialog's own cancel, so no key handler of ours stands in for it. */
  const source = app();
  assert.doesNotMatch(source, /event\.key !== "Escape"[\s\S]*?closeSignIn\(\)/u);
  assert.match(source, /event\.target === elements\.signIn\) closeSignIn\(\)/u);
});

test("the sheet is a native modal: focus stays in it, the window behind is inert, and closing returns focus", () => {
  const markup = html();
  /* showModal puts the sheet in the top layer and makes the rest of the
     document inert, which is what aria-modal only promised. */
  assert.match(markup, /<dialog id="sign-in" class="sheet" aria-labelledby="sign-in-title">/u);
  assert.doesNotMatch(markup, /id="sign-in"[^>]*\b(?:hidden|role="dialog"|aria-modal)/u);
  const source = app();
  assert.match(source, /function openSignIn\(\) \{[\s\S]*?signInOpener = document\.activeElement[\s\S]*?elements\.signIn\.showModal\(\);/u);
  assert.match(source, /function closeSignIn\(\) \{[\s\S]*?if \(elements\.signIn\.open\) elements\.signIn\.close\(\);/u);
  /* Escape, the backdrop, Not now and a finished sign in all end in close,
     and close puts focus back where the sheet was opened from. */
  assert.match(source, /elements\.signIn\?\.addEventListener\("close", \(\) => \{[\s\S]*?resetSignInBody\(\);[\s\S]*?restoreFocus\(signInOpener\)/u);
  assert.doesNotMatch(source, /elements\.signIn\.hidden/u);
  /* Tab wraps at both ends, so the keyboard never walks out of the sheet. */
  assert.match(source, /elements\.signIn\?\.addEventListener\("keydown", \(event\) => \{\s*if \(event\.key !== "Tab"\) return;[\s\S]*?last\.focus\(\);[\s\S]*?first\.focus\(\);/u);
  const sheet = css();
  assert.match(sheet, /dialog\.sheet\[open\] \{[^}]*display: grid;/u);
  assert.match(sheet, /dialog\.sheet::backdrop \{/u);
});

test("the one sign in body lives in the sheet alone, and the first run never borrows it", () => {
  const markup = html();
  const source = readFileSync(new URL("./first-run.js", import.meta.url), "utf8");
  assert.equal((markup.match(/id="sign-in-body"/gu) ?? []).length, 1);
  assert.ok(markup.indexOf('id="sign-in-slot"') < markup.indexOf('id="sign-in-body"'));
  assert.doesNotMatch(markup, /id="first-run-sign-in-mount"|id="first-run-account"/u);
  assert.doesNotMatch(source, /mountSignIn|unmountSignIn|signInWithProvider/u);
  assert.doesNotMatch(css(), /data-step="account"/u);
});
