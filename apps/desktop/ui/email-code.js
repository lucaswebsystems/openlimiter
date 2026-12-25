/**
 * The email way in, in two steps: an address, then the six digits sent to it.
 *
 * The same two steps the site draws (apps/web/components/sign-in-card.tsx),
 * so an account made there opens here. Which step the body is on is kept in
 * this window's memory, because the code is in another program: somebody who
 * puts the sheet away to look for the email comes back to the same field.
 * Nothing about it reaches the disk, and the code itself is never kept.
 */
import { accountEmailCode, accountEmailVerify } from "./backend.js";
import {
  CHECKING_CODE,
  CODE_INCOMPLETE,
  CODE_LENGTH,
  NEW_CODE_SENT,
  SENDING_EMAIL,
  codeDigits,
  codeSentSentence,
  signInFailureSentence,
} from "./sign-in-states.js";

/** How long the service accepts a code after sending it. */
export const CODE_LIFE_MILLISECONDS = 60 * 60_000;

/**
 * `run` draws one attempt in the sheet and answers with the broker's result,
 * `say` writes the form's own status line. Both belong to the sheet, which
 * lets one sign in run at a time.
 */
export function initEmailCode({ run, say }) {
  const byId = (id) => document.getElementById(id);
  const link = byId("account-email-toggle");
  const addressForm = byId("account-email-form");
  const address = byId("account-email");
  const send = byId("account-email-send");
  const codeForm = byId("account-code-form");
  const sentence = byId("account-code-sent");
  const code = byId("account-code");
  const submit = byId("account-code-submit");
  const choices = byId("account-code-choices");
  const again = byId("account-code-again");
  const other = byId("account-code-other");

  /** Where the last code went and when, or null. */
  let sent = null;
  /** Refusals belong to this email and survive closing the sheet. */
  const refused = new Set();
  /** Counts what the person did, so a late answer to an earlier step changes nothing. */
  let turn = 0;

  const waiting = () => sent !== null && Date.now() - sent.at < CODE_LIFE_MILLISECONDS;

  /** One step on screen: the link, the address or the code. */
  function show(step) {
    link.hidden = step !== "link";
    link.setAttribute("aria-expanded", step === "link" ? "false" : "true");
    addressForm.hidden = step !== "address";
    codeForm.hidden = choices.hidden = step !== "code";
    if (step === "code") sentence.textContent = codeSentSentence(sent.email);
  }

  /** The field of the step on screen, with its button in view under it. */
  function focusField() {
    const [form, field] = codeForm.hidden ? [addressForm, address] : [codeForm, code];
    field.focus();
    form.scrollIntoView?.({ block: "nearest" });
  }

  async function sendEmail(email, pressed) {
    const mine = ++turn;
    const resent = pressed === again;
    const result = await run(() => accountEmailCode(email), null, SENDING_EMAIL, pressed);
    if (mine !== turn) return;
    /* Too soon for another email means the last one is out, so its code has a field as well. */
    if (result.ok || (result.kind === "email_too_soon" && !resent)) {
      sent = { email, at: Date.now() };
      refused.clear();
      code.value = "";
      code.removeAttribute("aria-invalid");
      show("code");
    }
    if (result.ok && resent) say("sent", NEW_CODE_SENT);
    /* The pressed button locked and dropped the focus. */
    focusField();
  }

  async function sendCode() {
    const token = codeDigits(code.value);
    /* The sixth digit sends the code, so Enter and the button may find it sent already. */
    if (code.readOnly) return;
    if (token.length !== CODE_LENGTH) {
      say("error", CODE_INCOMPLETE);
      focusField();
      return;
    }
    if (refused.has(token)) {
      code.setAttribute("aria-invalid", "true");
      say("error", signInFailureSentence({ kind: "code_refused" }));
      focusField();
      return;
    }
    const mine = ++turn;
    const result = await run(() => accountEmailVerify(sent.email, token), null, CHECKING_CODE, submit);
    if (mine !== turn) return;
    if (result.kind === "code_refused") {
      refused.add(token);
      code.value = "";
      code.setAttribute("aria-invalid", "true");
    }
    focusField();
  }

  function forget() {
    turn += 1;
    sent = null;
    refused.clear();
    code.value = "";
  }

  link.addEventListener("click", () => {
    show("address");
    focusField();
  });
  addressForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void sendEmail(address.value.trim(), send);
  });
  code.addEventListener("input", () => {
    code.removeAttribute("aria-invalid");
    if (codeDigits(code.value).length === CODE_LENGTH) void sendCode();
  });
  codeForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void sendCode();
  });
  again.addEventListener("click", () => void sendEmail(sent.email, again));
  other.addEventListener("click", () => {
    forget();
    say(null, "");
    show("address");
    focusField();
  });

  return {
    /** The step to be found on, with nothing typed in it. */
    rest() {
      code.value = "";
      code.removeAttribute("aria-invalid");
      show(waiting() ? "code" : "link");
    },
    /** Take the focus when a code is waited for. False leaves it to the sheet. */
    focus() {
      if (waiting()) focusField();
      return waiting();
    },
    /** Signing in, by whichever way, ends the wait. */
    forget,
    /* Read only rather than disabled, so the focus and a screen reader stay in
       the field while its code is checked. */
    busy(value) {
      for (const control of [link, address, send, submit, again, other]) control.disabled = value;
      code.readOnly = value;
    },
  };
}
