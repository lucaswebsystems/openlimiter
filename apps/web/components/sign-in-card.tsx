"use client";

import type { SupabaseClient } from "@supabase/supabase-js";
import { useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { rejectedSignInLinks, rememberSentAddress, sentAddress } from "@/lib/account-storage";
import { runningInstalled } from "@/lib/installed";
import { clearIntent, rememberIntent, type ReturnIntent } from "@/lib/pending-intent";
import {
  CODE_LENGTH,
  EMAIL_FALLBACK_PROVIDERS,
  OAUTH_PROVIDERS,
  PROVIDER_SCOPES,
  codeDigits,
  codeRefusal,
  emailRefusal,
  probeAuthorize,
  providerName,
  startOAuth,
  type AuthRefusal,
  type OAuthProvider,
  type SignInState,
} from "@/lib/sign-in";
import { BrandLockup } from "./brand";
import { SiteLink } from "./site-link";
import {
  Button,
  FIELD,
  GitHubMark,
  GoogleMark,
  MicrosoftMark,
  SectionPanel,
  Switch,
} from "./ui";

/** Each provider's own mark, drawn at 20 pixels, never recoloured. */
const PROVIDER_MARKS: Record<OAuthProvider, (props: { className?: string }) => ReactNode> = {
  github: GitHubMark,
  google: GoogleMark,
  azure: MicrosoftMark,
};

/** The message key holding each provider's button label. */
const PROVIDER_LABEL_KEYS: Record<OAuthProvider, string> = {
  github: "github",
  google: "google",
  azure: "microsoft",
};

/**
 * The sign in, drawn once.
 *
 * The dashboard gate at /app and the Pro portal both render this and nothing
 * else, so the two cannot drift apart. It is the one composition the desktop
 * sheet and the desktop first run step draw as well: a centred head with the
 * lockup, the title and one lead sentence, the two provider buttons with
 * their marks leading, a rule reading "or", and the email kept behind a
 * link until somebody wants it. Only the title's size changes from host to
 * host. Every state the card can be in has a shape: opening a provider, an
 * email on its way, the code from that email, a provider the service has
 * switched off, and a plain failure.
 *
 * THE CODE COMES FIRST
 * --------------------
 * A link signs in only the browser that asked for it, and an installed app on
 * an iPhone shares nothing with the browser its mail opens. The code from the
 * same email works wherever it is typed, so once the email is out the card
 * holds nothing but its field. The two are one secret to the service: using
 * either ends both.
 *
 * THE SWITCH IS NOT THE CARD'S TO KEEP
 * ------------------------------------
 * "Keep me signed in" decides which store the session lands in, and that is
 * fixed when the auth client is constructed rather than when a button is
 * pressed. So the card draws the switch and reports the answer, and the host
 * holds it and rebuilds its client around it. A card that kept the state
 * itself would be a control that looks like it works and changes nothing.
 *
 * The host answers whether the move happened, and a no is drawn rather than
 * swallowed: a browser that refuses the write leaves the switch where it was
 * and says so, because a control that snaps back with no explanation is worse
 * than one that does not move.
 *
 * It is also locked while a sign in is in flight. Starting a provider sign in
 * writes a code verifier into whichever store the client was built around, and
 * the exchange after the redirect looks for it in that same store. Moving the
 * store in between strands the verifier and the sign in fails on return with
 * nothing on screen to explain it, so the switch is unavailable from the first
 * press until the browser has left, and it is gone from the card for as long
 * as the card waits for a code. A code needs no verifier, but its session
 * lands in that same store, so the answer has to be final by then too.
 *
 * The card never asks for a password. The web signs in with a provider or
 * with a single use code or link, and the privacy page says so.
 *
 * WHAT IT DOES NOT DO
 * -------------------
 * It carries no "not now" button, because on the web there is nothing behind
 * the gate to go to without an account: the readings a browser can show are
 * the ones a person's own devices synced. What it carries instead is the
 * honest sentence, that the desktop application needs no account at all, and
 * the way to it. A page that renders it keeps its chrome quiet, see
 * PageShell's quietChrome, so nothing lands on these controls at the phone
 * width.
 */
export function SignInCard({
  client,
  children,
  heading = "h1",
  keepSignedIn,
  onKeepSignedInChange,
  returnTo,
  account,
}: {
  client: SupabaseClient | (() => Promise<SupabaseClient>);
  children?: ReactNode;
  /** The dashboard has no other heading, the portal already carries one. */
  heading?: "h1" | "h2";
  /** On by default. The host owns it because the host builds the client. */
  keepSignedIn: boolean;
  /** Answers whether the move happened. A false leaves the switch where it was. */
  onKeepSignedInChange: (next: boolean) => Promise<boolean>;
  /** Where a link or a provider brings the person back to, for a page that is not a callback address. */
  returnTo?: ReturnIntent;
  /** Who has to come back, when only the same person may carry on there. */
  account?: { id: string; email?: string };
}) {
  const t = useTranslations("signIn");
  const formId = useId();
  const field = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [state, setState] = useState<SignInState>({ kind: "idle" });
  const [retryLink] = useState(() => typeof client !== "function" && rejectedSignInLinks.has(client));
  const [emailOpen, setEmailOpen] = useState(retryLink);
  const [email, setEmail] = useState(() => sentAddress() ?? account?.email ?? "");
  /* The address the card is waiting for a code from. */
  const [sentTo, setSentTo] = useState(() => (retryLink ? null : sentAddress()));
  const [code, setCode] = useState("");
  /* The last code the service was asked about. It is never asked twice about one it judged. */
  const asked = useRef("");
  const [switching, setSwitching] = useState<boolean | null>(null);
  const [switchFailed, setSwitchFailed] = useState(false);
  const busy = state.kind === "working" || switching !== null;
  const Heading = heading;

  /* The field takes focus when it appears, and only then: a field that grabs
     focus on mount would steal it from the provider buttons above it. The
     whole form is then brought into view, so the control that sends it is
     never left under the fold while the field it belongs to has focus. */
  useEffect(() => {
    if (!emailOpen && sentTo === null) return;
    field.current?.focus({ preventScroll: true });
    form.current?.scrollIntoView({ block: "nearest" });
  }, [emailOpen, sentTo]);

  /* A pressed button locks and drops the focus. Whatever the answer was, the code is typed next. */
  useEffect(() => {
    if (sentTo !== null && state.kind !== "working") field.current?.focus({ preventScroll: true });
  }, [sentTo, state]);

  async function continueWith(provider: OAuthProvider) {
    setState({ kind: "working", via: provider });
    if (returnTo) rememberIntent(returnTo, account?.id);
    const outcome = await startOAuth(provider, {
      authorizeUrl: async () => {
        const account = typeof client === "function" ? await client() : client;
        const { data, error } = await account.auth.signInWithOAuth({
          provider,
          options: {
            skipBrowserRedirect: true,
            scopes: PROVIDER_SCOPES[provider],
          },
        });
        return error === null ? data.url : null;
      },
      probe: probeAuthorize,
      navigate: (url) => window.location.assign(url),
    });
    /* On success the page is leaving, and the working state stays until it
       has gone. Only a refusal has something further to say. */
    if (!outcome.ok) setState({ kind: "error", reason: outcome.reason, provider });
  }

  /* A request that throws never reached the service, and is not a card left on Sending for good. */
  async function ask(request: (auth: SupabaseClient["auth"]) => Promise<{ error: AuthRefusal | null }>) {
    return (typeof client === "function" ? client() : Promise.resolve(client))
      .then(({ auth }) => request(auth))
      .then(({ error }) => error, (thrown: unknown): AuthRefusal => ({ message: String(thrown), status: 0 }));
  }

  async function sendEmail(address: string) {
    if (address === "") return;
    setState({ kind: "working", via: "email" });
    if (returnTo) rememberIntent(returnTo, account?.id);
    const error = await ask((auth) => auth.signInWithOtp({ email: address }));
    const refused = error === null ? null : emailRefusal(error);
    if (refused === null || (refused.reason === "wait" && sentTo === null)) {
      /* Too soon for another email means the last one is out, so its code has a field as well. */
      rememberSentAddress(address);
      setSentTo(address);
      setCode("");
      asked.current = "";
    }
    if (refused !== null) setState({ kind: "error", ...refused });
    else setState({ kind: sentTo === null ? "idle" : "resent" });
  }

  async function sendCode(typed: string) {
    const token = codeDigits(typed);
    /* The sixth digit sends the code, so Enter and the button may find it sent already. */
    if (sentTo === null || busy || token.length !== CODE_LENGTH || token === asked.current) return;
    asked.current = token;
    setState({ kind: "working", via: "code" });
    const error = await ask((auth) => auth.verifyOtp({ email: sentTo, token, type: "email" }));
    if (error === null) {
      /* The host draws the account from here. Nobody left, so there is no way back to follow. */
      if (returnTo) clearIntent();
      return;
    }
    const reason = codeRefusal(error);
    if (reason === "codeWrong") setCode("");
    else asked.current = "";
    setState({ kind: "error", reason });
  }

  function changeAddress() {
    rememberSentAddress(null);
    setSentTo(null);
    setEmailOpen(true);
    setState({ kind: "idle" });
  }

  function providerButton(provider: OAuthProvider, tone: "primary" | "ghost") {
    const Mark = PROVIDER_MARKS[provider];
    return (
      <Button
        key={provider}
        tone={tone}
        className="min-h-control-touch w-full"
        disabled={busy}
        onClick={() => void continueWith(provider)}
      >
        <Mark className="h-5 w-5" />
        {t(PROVIDER_LABEL_KEYS[provider])}
      </Button>
    );
  }

  function quietButton(key: "sendAgain" | "otherEmail", onClick: () => void) {
    return (
      <Button
        tone="quiet"
        className="min-h-control-touch underline decoration-hairline-strong underline-offset-4 hover:decoration-heading"
        disabled={busy}
        onClick={onClick}
      >
        {t(key)}
      </Button>
    );
  }

  return (
    <SectionPanel className="mx-auto w-full max-w-md scroll-mb-8">
      <div className="grid justify-items-center gap-3 text-center">
        <BrandLockup markClassName="h-7 w-7 flex-none text-brand" />
        <Heading className="text-xl font-medium tracking-tight text-heading">{t("title")}</Heading>
        <p className="max-w-xs text-sm leading-relaxed text-muted">{t("lead")}</p>
      </div>

      {sentTo === null && (
        <>
          <div className="mt-6 grid gap-2">
            {OAUTH_PROVIDERS.map((provider) => providerButton(provider, provider === "github" ? "primary" : "ghost"))}
          </div>

          <Switch
            className="mt-3"
            checked={switching ?? keepSignedIn}
            disabled={busy}
            onChange={(next) => {
              setSwitchFailed(false);
              setSwitching(next);
              void onKeepSignedInChange(next).then(
                (moved) => {
                  setSwitching(null);
                  setSwitchFailed(!moved);
                },
                () => {
                  setSwitching(null);
                  setSwitchFailed(true);
                },
              );
            }}
            label={t("keepSignedIn")}
          />
          {switchFailed && (
            <p
              role="status"
              aria-live="polite"
              className="mt-1 rounded-lg border border-transparent bg-band-red-subtle px-3 py-2 text-sm leading-relaxed text-band-red-label"
            >
              {t("keepSignedInFailed")}
            </p>
          )}

          <div
            aria-hidden="true"
            className="my-4 flex items-center gap-3 text-2xs font-medium uppercase tracking-wider text-muted"
          >
            <span className="h-px flex-1 bg-hairline" />
            {t("or")}
            <span className="h-px flex-1 bg-hairline" />
          </div>
        </>
      )}

      {sentTo !== null ? (
        <form
          ref={form}
          key="code"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void sendCode(code);
          }}
          className="mt-6 grid scroll-mb-8 gap-2 text-center"
          data-ol-defer-reload={code ? "" : undefined}
        >
          <p id={`${formId}-sent`} className="mb-2 text-sm leading-relaxed text-body [overflow-wrap:anywhere]">
            {t(runningInstalled() ? "sentCode" : keepSignedIn ? "sent" : "sentTab", { email: sentTo })}
          </p>
          <label htmlFor={`${formId}-code`} className="text-sm font-medium text-heading">
            {t("codeLabel")}
          </label>
          <input
            ref={field}
            id={`${formId}-code`}
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            readOnly={busy}
            aria-describedby={`${formId}-sent`}
            aria-invalid={state.kind === "error" && state.reason === "codeWrong"}
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              void sendCode(event.target.value);
            }}
            className="focus-ring min-h-control-touch w-full rounded-lg border border-control-border bg-canvas px-4 py-2 text-center font-mono text-2xl tracking-widest text-heading"
          />
          <Button type="submit" tone="primary" className="min-h-control-touch w-full" disabled={busy || codeDigits(code).length !== CODE_LENGTH}>
            {t("codeSubmit")}
          </Button>
        </form>
      ) : emailOpen ? (
        <form
          ref={form}
          key="email"
          id={formId}
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void sendEmail(email.trim());
          }}
          className="grid scroll-mb-8 gap-2"
          data-ol-defer-reload={email ? "" : undefined}
        >
          {retryLink && state.kind === "idle" && <p role="alert" className="text-center text-sm leading-relaxed text-heading">{t("linkFailed")}</p>}
          <label htmlFor={`${formId}-email`} className="text-sm font-medium text-heading">
            {t("emailLabel")}
          </label>
          <input
            ref={field}
            id={`${formId}-email`}
            type="email"
            required
            autoComplete="email"
            disabled={busy}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder={t("emailPlaceholder")}
            className={`${FIELD} min-h-control-touch`}
          />
          <Button type="submit" tone="ghost" className="min-h-control-touch w-full" disabled={busy}>
            {t("send")}
          </Button>
        </form>
      ) : (
        <div className="flex justify-center">
          <Button
            tone="quiet"
            className="min-h-control-touch underline decoration-hairline-strong underline-offset-4 hover:decoration-heading"
            aria-expanded={false}
            aria-controls={formId}
            onClick={() => setEmailOpen(true)}
          >
            {t("useEmail")}
          </Button>
        </div>
      )}

      <StatusLine state={state} />
      {/* An email that could not be sent offers the two ways in that need no
          mail, right where the failure is read rather than back at the top. */}
      {state.kind === "error" && state.reason === "emailFailed" && (
        <div className="mt-2 grid gap-2">
          {EMAIL_FALLBACK_PROVIDERS.map((provider) => providerButton(provider, "ghost"))}
        </div>
      )}
      {sentTo !== null && (
        <div className="mt-2 flex flex-wrap justify-center gap-x-2">
          {quietButton("sendAgain", () => void sendEmail(sentTo))}
          {quietButton("otherEmail", changeAddress)}
        </div>
      )}

      {/* The host's own way in is a pairing code, one code too many beside the one just sent. */}
      {sentTo === null && children}
      <p className="mt-5 text-center text-xs leading-relaxed text-muted">
        {t("noAccount")}{" "}
        <SiteLink
          href="/download"
          className="focus-ring rounded-sm font-medium text-heading underline decoration-hairline-strong underline-offset-4 hover:decoration-heading"
        >
          {t("getDesktop")}
        </SiteLink>
      </p>
    </SectionPanel>
  );
}

/**
 * The one line that says what is happening.
 *
 * A live region, present from the first render so a screen reader is already
 * listening when the first sentence lands, and drawn as a tinted row rather
 * than a bare sentence: neutral while working, the accent for a new code that
 * went out, red for a refusal.
 */
function StatusLine({ state }: { state: SignInState }) {
  const t = useTranslations("signIn");
  if (state.kind === "idle") {
    return <p role="status" aria-live="polite" className="sr-only" />;
  }

  const text =
    state.kind === "working"
      ? state.via === "email"
        ? t("sending")
        : state.via === "code"
          ? t("checking")
          : t("opening", { provider: providerName(state.via) })
      : state.kind === "resent"
        ? t("resent")
        : state.reason === "providerOff"
          ? t("providerOff", { provider: providerName(state.provider) })
          : state.reason === "wait"
            ? t("wait", { seconds: state.seconds })
            : t(state.reason);
  const tint =
    state.kind === "working"
      ? "border-hairline bg-raised text-soft"
      : state.kind === "resent"
        ? "border-transparent bg-accent-subtle text-accent"
        : "border-transparent bg-band-red-subtle text-band-red-label";

  return (
    <p
      role="status"
      aria-live="polite"
      className={`mt-4 flex items-start gap-2 rounded-lg border px-3 py-2 text-sm leading-relaxed ${tint}`}
    >
      {state.kind === "working" ? (
        <span
          aria-hidden="true"
          className="mt-0.5 h-4 w-4 flex-none animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
        />
      ) : (
        <span
          aria-hidden="true"
          className="mt-0.5 inline-flex h-4 w-4 flex-none items-center justify-center rounded-full border border-current text-2xs font-semibold leading-none"
        >
          {state.kind === "resent" ? "✓" : "!"}
        </span>
      )}
      <span>{text}</span>
    </p>
  );
}
