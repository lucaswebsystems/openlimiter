/**
 * The decisions a sign in makes, kept away from the network.
 *
 * Two surfaces draw the sign in, the dashboard gate at /app and the Pro
 * portal, and both take the same four ways in: GitHub, Google, Microsoft, or
 * an email with a single use code. What this module owns is everything
 * about those three that can be decided from a status and a body rather than
 * from a live request, so it can be tested without a server and the card
 * itself stays a drawing.
 *
 * THE PROBE
 * ---------
 * A provider the service has not switched on does not fail when the button
 * is pressed. The client builds the authorize address and sends the browser
 * there, and the service answers that address with a 400 and a JSON body
 * saying the provider is not enabled. Left alone, that is the last thing the
 * person sees: a JSON page in place of the product, with no way back. So the
 * address is asked first, with redirects left unfollowed. A switched on
 * provider answers with a redirect, which the probe does not follow and the
 * browser is then sent to. A switched off one answers with the refusal, and
 * the card says so in the product's own words, naming the ways in that are
 * still open. A probe that cannot be made at all decides nothing: the browser
 * is sent on as before, so a network hiccup here can only ever fall back to
 * the old behaviour, never invent a refusal.
 */

import { SITE_URL } from "./site";

/**
 * What an email request names as its way back. Both email templates
 * (docs/email-templates) leave the link out for exactly this address: a link
 * signs in only the browser that asked for it, and a mail scanner that opens it
 * uses the code up. The desktop names the same one (`CODE_EMAIL` in account.rs).
 */
export const CODE_EMAIL = `${SITE_URL}/app?email=code`;

export type OAuthProvider = "github" | "google" | "azure";

/** The three providers the card offers, in the order it draws them. */
export const OAUTH_PROVIDERS: readonly OAuthProvider[] = ["github", "google", "azure"];

/**
 * The provider's own name, spelled the way the provider spells it.
 *
 * `azure` is the identifier the auth service knows Microsoft by, and it is the
 * only place that word appears: everything a reader sees says Microsoft, which
 * is the name on the sign in page they land on.
 */
export function providerName(provider: OAuthProvider): string {
  if (provider === "github") return "GitHub";
  if (provider === "google") return "Google";
  return "Microsoft";
}

/**
 * The extra scopes a provider needs asked for by name, or nothing.
 *
 * Only Microsoft has one. A tenant configured as `common` returns an identity
 * with no address unless `email` is requested, and an account with no address
 * is an account the product cannot write to, so the scope is not optional
 * decoration here.
 */
export const PROVIDER_SCOPES: Readonly<Record<OAuthProvider, string | undefined>> = {
  github: undefined,
  google: undefined,
  azure: "email",
};

/** The provider that is not this one, for a sentence pointing elsewhere. */
export function otherProvider(provider: OAuthProvider): OAuthProvider {
  return provider === "github" ? "google" : "github";
}

/** What the authorize probe saw: a status and whatever body it could parse. */
export interface ProbeAnswer {
  status: number;
  body: unknown;
}

function refusalText(body: unknown): string {
  if (body === null || typeof body !== "object") return "";
  const record = body as Record<string, unknown>;
  return ["msg", "message", "error_description", "error"]
    .map((key) => record[key])
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
}

/**
 * Whether an authorize answer says the provider is switched off.
 *
 * Supabase Auth answers 400 with `error_code: validation_failed` and a message
 * naming the provider as not enabled. Only that exact refusal counts: any
 * other 400, and every other status, is not a claim about the provider.
 */
export function providerSwitchedOff(answer: ProbeAnswer | null): boolean {
  if (answer === null || answer.status !== 400) return false;
  const text = refusalText(answer.body);
  return text.includes("not enabled") || text.includes("unsupported provider");
}

/**
 * Whether a refused email request means email sign in itself is switched off,
 * as opposed to a bad address or a rate limit. The service says so in words
 * rather than a code, so the words are what is read.
 */
export function emailSwitchedOff(message: string | null | undefined): boolean {
  const text = (message ?? "").toLowerCase();
  return (
    text.includes("not enabled") ||
    text.includes("logins are disabled") ||
    text.includes("signups not allowed") ||
    text.includes("signups are disabled")
  );
}

/** What the auth client says about a refused email or code. Status 0 never reached the service. */
export interface AuthRefusal {
  message: string;
  status?: number;
}

/**
 * Why an email did not go out: no connection, asked again too soon, email sign
 * in is switched off, or the mail could not be sent at all, for the mail
 * provider's daily cap or any other send error. The last is said plainly with
 * the ways in that need no mail. How long to wait stands only in the service's
 * sentence, so it is read there, and a sentence without it gets no number.
 */
export function emailRefusal(
  { message, status }: AuthRefusal,
): { reason: "failed" | "emailOff" | "emailFailed" } | { reason: "wait"; seconds: number } {
  if (status === 0) return { reason: "failed" };
  const seconds = / after (\d+) second/u.exec(message)?.[1];
  if (status === 429 && seconds !== undefined) return { reason: "wait", seconds: Math.max(1, Number(seconds)) };
  return { reason: emailSwitchedOff(message) ? "emailOff" : "emailFailed" };
}

/** Why a code did not sign anybody in. The service gives one answer for a wrong and an expired one. */
export function codeRefusal({ status }: AuthRefusal): "codeWrong" | "tooMany" | "failed" {
  if (status === 429) return "tooMany";
  return status !== undefined && status >= 400 && status < 500 ? "codeWrong" : "failed";
}

export const CODE_LENGTH = 6;

/** The digits of a typed or pasted code, full width ones from a Japanese keyboard included. */
export function codeDigits(typed: string): string {
  return typed.normalize("NFKC").replace(/\D/gu, "");
}

/** Every state the card draws. Each one has a shape and a sentence. */
export type SignInState =
  | { kind: "idle" }
  | { kind: "working"; via: OAuthProvider | "email" | "code" }
  | { kind: "resent" }
  | { kind: "error"; reason: "failed" | "emailOff" | "emailFailed" | "codeWrong" | "tooMany" }
  | { kind: "error"; reason: "providerOff"; provider: OAuthProvider }
  | { kind: "error"; reason: "wait"; seconds: number };

/** The two providers a failed email points at instead. */
export const EMAIL_FALLBACK_PROVIDERS: readonly OAuthProvider[] = ["github", "google"];

export type StartOutcome = { ok: true } | { ok: false; reason: "failed" | "providerOff" };

/** The three things a provider sign in needs from the outside world. */
export interface StartDependencies {
  /** The authorize address the auth client built, or null if it could not. */
  authorizeUrl: () => Promise<string | null>;
  /** One unfollowed request to that address, or null if none could be made. */
  probe: (url: string) => Promise<ProbeAnswer | null>;
  /** Sends the browser there. Called last, and only when nothing refused. */
  navigate: (url: string) => void;
}

/**
 * Start a provider sign in.
 *
 * The order is the whole point: the address is built, then asked, and the
 * browser leaves only if nothing answered with a refusal. A definite refusal
 * that the provider is off becomes the one sentence the card promises for it;
 * any other definite failure becomes the generic one; and no answer at all
 * lets the browser go, because the probe is advisory and the redirect is what
 * has always worked.
 */
export async function startOAuth(
  provider: OAuthProvider,
  deps: StartDependencies,
): Promise<StartOutcome> {
  void provider;
  const url = await deps.authorizeUrl().catch(() => null);
  if (url === null || url === "") return { ok: false, reason: "failed" };
  const answer = await deps.probe(url).catch(() => null);
  if (providerSwitchedOff(answer)) return { ok: false, reason: "providerOff" };
  if (answer !== null && answer.status >= 400) return { ok: false, reason: "failed" };
  deps.navigate(url);
  return { ok: true };
}

/** How long the probe waits for an answer before it stops deciding anything. */
export const PROBE_TIMEOUT_MILLISECONDS = 4000;

/**
 * The probe, the one function here that touches the network.
 *
 * Redirects are left manual on purpose. A switched on provider answers the
 * authorize address with a redirect to itself, and following it from here
 * would fetch a login page nobody asked for; left unfollowed, the browser
 * reports an opaque redirect, which is read as the go ahead it is.
 *
 * A stalled connection is not an answer either. The request gives up after
 * four seconds, the same way lib/github.ts does, and an abort counts as a
 * probe that could not be made: the browser goes on to the provider rather
 * than the card sitting on "Opening" with every control disabled.
 */
export async function probeAuthorize(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMilliseconds: number = PROBE_TIMEOUT_MILLISECONDS,
): Promise<ProbeAnswer | null> {
  try {
    const response = await fetchImpl(url, {
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(timeoutMilliseconds),
    });
    if (response.type === "opaqueredirect") return { status: 302, body: null };
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } catch {
    return null;
  }
}
