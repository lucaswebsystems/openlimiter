/**
 * What the sign in says, in each state it can be in.
 *
 * The sheet and the first run card draw one body, and that body has to have
 * a drawn shape and a sentence for every state a sign in can reach: the
 * moment a browser tab is opening, the answer that a provider is switched off
 * on the service, the emailed code on its way, wrong or run out, the session
 * arriving. A bare "error" where a sentence should be is how a person ends up
 * staring at a dialog wondering whether to press the button again.
 *
 * This module imports nothing. That is what lets the whole vocabulary be
 * checked without a window, a webview or the compiled engine anywhere near
 * it, the same way pairing-states.js is checked.
 */

/** The three providers the body offers, in the order it draws them. Microsoft
    travels as azure, the name the authentication service knows it by. */
export const SIGN_IN_PROVIDERS = Object.freeze(["github", "google", "azure"]);

/** The tones a status line can take. Each one has a shape in surfaces.css. */
export const SIGN_IN_TONES = Object.freeze(["working", "error", "success", "sent"]);

/** How long the success state stays on screen before the body is put away. */
export const SIGNED_IN_DWELL_MILLISECONDS = 1200;

/** How long a browser tab is given before the link is offered again. */
export const REOPEN_AFTER_MILLISECONDS = 10_000;

export const REOPEN_LABEL = "Open the link again";
export const REOPEN_FAILED =
  "The link could not be opened again. Finish in the tab that is already open.";

/**
 * The provider's own name, spelled the way the provider spells it.
 *
 * `azure` is the wire value the authentication service uses for the Microsoft
 * identity platform, and Microsoft is the only name a person knows it by. The
 * two disagreeing is deliberate: renaming the wire value would ask the service
 * for a provider it does not have.
 */
export function providerName(provider) {
  if (provider === "github") return "GitHub";
  if (provider === "google") return "Google";
  if (provider === "azure") return "Microsoft";
  return "";
}

/**
 * The provider that is not this one, for a sentence pointing elsewhere.
 *
 * There are three ways in now, so "the other one" is a choice rather than a
 * flip. GitHub is where this audience already is, so it is what a refusal
 * points at, and GitHub itself points at Google.
 */
export function otherProvider(provider) {
  return provider === "github" ? "google" : "github";
}

/** What the line says while a browser tab is being opened for a provider. */
export function openingSentence(provider) {
  return "Opening " + providerName(provider) + " in your browser.";
}

export const SENDING_EMAIL = "Sending the email.";
export const CHECKING_CODE = "Checking the code.";
export const CODE_INCOMPLETE = "Type all six digits from the email.";
export const NEW_CODE_SENT = "A new code is on its way. Only the newest one works.";

/** Names the address, so a typing mistake in it is seen before the wait. */
export function codeSentSentence(email) {
  return "Type the code we sent to " + email + ".";
}

export const CODE_LENGTH = 6;

/** The digits of a typed or pasted code, full width ones from a Japanese keyboard included. */
export function codeDigits(typed) {
  return typed.normalize("NFKC").replace(/\D/gu, "");
}

/** The session arrived. Names the address when the service returned one. */
export function signedInSentence(email) {
  const address = typeof email === "string" ? email.trim() : "";
  return address === "" ? "Signed in." : "Signed in as " + address + ".";
}

/**
 * The provider is not switched on, on the service side.
 *
 * The exact sentence the product promises for this: it names the provider
 * that refused and the two ways in that are still open, so nobody is left
 * with a dead button and a shrug.
 */
export function providerDisabledSentence(provider) {
  return (
    providerName(provider) +
    " sign in is not switched on yet. Use " +
    providerName(otherProvider(provider)) +
    " or email."
  );
}

const FALLBACK_SENTENCE =
  "Sign in could not be completed. Check your connection and try again.";

function kindOf(result) {
  if (result === null || typeof result !== "object") return null;
  return typeof result.kind === "string" ? result.kind : null;
}

/**
 * The sentence for a failed result, by the broker's own failure kind.
 *
 * The broker answers with a closed set of kinds and backend.js already turns
 * each into a generic sentence with the kind in brackets. That is right for a
 * log line and wrong for a dialog, so the kinds a sign in can actually produce
 * are given their own words here, and only an unknown kind falls through to
 * whatever the broker said.
 */
export function signInFailureSentence(result, provider) {
  switch (kindOf(result)) {
    case "provider_disabled":
      return providerDisabledSentence(provider);
    case "oauth_timeout":
      return "The browser did not come back in time. Try again and finish in the tab that opens.";
    case "oauth_busy":
      return "Another sign in is already open. Finish that one first.";
    case "oauth_rejected":
      return "The sign in answer could not be verified. Try again.";
    case "oauth_flow_expired":
      return "The sign in took too long or was already used. Try again.";
    case "user_banned":
      return "This account cannot sign in. Contact support.";
    case "signup_disabled":
      return "New sign ups are closed right now.";
    case "authentication": {
      const sentence = provider === undefined || provider === null
        ? "That sign in was not accepted. Try again."
        : "That " + providerName(provider) + " sign in was not accepted. Try again.";
      const errorCode = result?.errorCode;
      return typeof errorCode === "string" && errorCode !== ""
        ? sentence + " (code: " + errorCode + ")"
        : sentence;
    }
    case "invalid_input":
      return "Enter a valid email address.";
    case "email_disabled":
      return "Email sign in is not switched on yet. Use GitHub, Google or Microsoft.";
    case "email_not_sent":
      return "The sign in email could not be sent right now. Continue with GitHub or Google instead.";
    case "email_too_soon":
      return "You can send a new code in " + result.seconds + (result.seconds === 1 ? " second." : " seconds.");
    case "code_refused":
      return "This code is wrong or has expired. Check the newest email or send a new code.";
    case "too_many_tries":
      return "Too many tries. Wait a little, then try again.";
    case "network":
      return "The sign in service could not be reached. Check your connection and try again.";
    case "unconfigured":
      return "Sign in is not configured in this build.";
    default: {
      const message = result?.message;
      return typeof message === "string" && message !== "" ? message : FALLBACK_SENTENCE;
    }
  }
}
