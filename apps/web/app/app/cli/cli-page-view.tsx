"use client";

import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import {
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { BrandLockup } from "@/components/brand";
import { SignInCard } from "@/components/sign-in-card";
import { readKeepSignedIn, writeKeepSignedIn } from "@/lib/account-storage";
import { useAccountStart } from "../use-account-start";
import { stripQueryParam, stripQueryParams } from "@/lib/browser-history";
import { clearIntent, pendingIntent, rememberIntent } from "@/lib/pending-intent";
import {
  callCliLogin,
  cleanCliCode,
  type CliLoginErrorCode,
  type CliLoginOutcome,
  terminalCode,
  validateCliCode,
} from "@/lib/cli-login";

/**
 * The CLI approve page's real component, kept out of page.tsx on purpose.
 *
 * Next's generated route type check refuses a page module that exports
 * anything beyond the framework's own whitelist (default, metadata,
 * generateStaticParams, and the rest of `next.mjs`'s own config fields), and
 * it separately refuses a default export whose props are anything but
 * `params`/`searchParams`. A component built to be driven by props in a test,
 * this one included, satisfies neither rule, so it lives in its own file and
 * page.tsx renders it with nothing.
 */

const CARD = "rounded-2xl border border-hairline bg-surface p-5";
const BUTTON =
  "lift-sm focus-ring inline-flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-3 text-sm font-medium";
const BUTTON_PRIMARY = `${BUTTON} border-transparent bg-primary text-on-primary hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50`;
const BUTTON_GHOST = `${BUTTON} border-hairline-strong bg-transparent text-heading hover:border-heading disabled:cursor-not-allowed disabled:opacity-50`;

function Card({
  title,
  tone = "neutral",
  children,
}: {
  title: string;
  tone?: "neutral" | "accent";
  children: ReactNode;
}) {
  return (
    <section className={CARD} aria-live="polite">
      <h1 className="flex items-center gap-2 text-lg font-medium text-heading">
        <span
          aria-hidden="true"
          className={`h-2 w-2 flex-none rounded-full ${tone === "accent" ? "bg-accent-solid" : "bg-muted"}`}
        />
        {title}
      </h1>
      <div className="mt-3 space-y-3 text-sm leading-relaxed text-muted">{children}</div>
    </section>
  );
}

export interface CliPageProps {
  client?: SupabaseClient | null;
  session?: Session | null;
  initialCode?: string;
}

export function CliPageView({
  client: propClient,
  session: propSession,
  initialCode,
}: CliPageProps) {
  const signIn = useTranslations("signIn");
  const t = useTranslations("hub");
  const [keepSignedIn, setKeepSignedIn] = useState(() => readKeepSignedIn());
  const [syncClient, setClient] = useState(propClient);
  const { deferred, signedOut, request } = useAccountStart(syncClient, propClient !== undefined);
  const [discovered, setSession] = useState<Session | null | undefined>(propSession);
  const session = signedOut && discovered === undefined ? null : discovered;
  const authListener = useRef<{ unsubscribe: () => void } | null>(null);

  useEffect(() => {
    if (deferred || propClient !== undefined) return;
    let active = true;
    void import("@/lib/account-client").then(({ createAccountClient }) => {
      if (active) setClient(createAccountClient(keepSignedIn));
    }).catch(() => { if (active) setClient(null); });
    return () => { active = false; };
  }, [deferred, propClient, keepSignedIn]);

  const [code, setCode] = useState(() => cleanCliCode(initialCode ?? ""));

  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [phase, setPhase] = useState<"idle" | "approved" | "denied">("idle");
  const [actionError, setError] = useState<CliLoginErrorCode | "unavailable" | null>(null);
  const pendingCode = useRef<string | null>(null);
  const authenticatedUserId = useRef<string | null>(null);

  useEffect(() => {
    if (propSession !== undefined) {
      setSession(propSession);
      return undefined;
    }
    if (syncClient === undefined) return;
    if (syncClient === null) {
      setSession(null);
      return undefined;
    }
    let live = true;
    void syncClient.auth
      .getSession()
      .then(({ data }) => {
        if (live) {
          setSession(data.session);
          authenticatedUserId.current = data.session?.user.id ?? null;
          if (data.session !== null) pendingIntent(data.session.user.id);
        }
      })
      .catch(() => {
        if (live) setSession(null);
      });

    const { data } = syncClient.auth.onAuthStateChange((event, nextSession) => {
      if (live) {
        const previousUserId = authenticatedUserId.current;
        const nextUserId = nextSession?.user.id ?? null;
        const authenticatedAccountChanged =
          previousUserId !== null && nextUserId !== null && previousUserId !== nextUserId;
        authenticatedUserId.current = nextUserId;
        setSession(nextSession);
        if (event === "SIGNED_OUT" || authenticatedAccountChanged) clearIntent();
        else if (nextSession !== null) pendingIntent(nextSession.user.id);
      }
    });
    authListener.current = data.subscription;

    return () => {
      live = false;
      authListener.current?.unsubscribe();
      authListener.current = null;
    };
  }, [propSession, syncClient]);

  useEffect(() => {
    stripQueryParams(["device_label", "label", "device"]);
    if (initialCode) {
      setCode(cleanCliCode(initialCode));
      return;
    }
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const param = params.has("user_code") ? "user_code" : "code";
      const incoming = terminalCode(params.get(param));
      if (incoming) {
        setCode(incoming);
        if (rememberIntent({ kind: "cli", code: incoming }, session?.user.id ?? null)) {
          stripQueryParam(param);
        }
      } else {
        if (session === undefined) return;
        const pending = pendingIntent(session?.user.id ?? null);
        if (pending?.kind === "cli") {
          pendingCode.current = pending.code;
          setCode(pending.code);
        } else if (pendingCode.current !== null) {
          pendingCode.current = null;
          setCode("");
        }
      }
    }
  }, [initialCode, session]);

  useEffect(() => {
    if (session && code) {
      if (pendingIntent(session.user.id)?.kind === "cli") {
        clearIntent();
        pendingCode.current = null;
      }
      stripQueryParams(["user_code", "code"]);
    }
  }, [session, code]);

  const changeKeepSignedIn = useCallback(
    async (next: boolean): Promise<boolean> => {
      if (next === keepSignedIn) return true;
      const client = syncClient === undefined ? await request() : syncClient;
      const { stopAccountClient, resumeAccountClient, applyKeepSignedIn } = await import("@/lib/account-client");
      await stopAccountClient(client);
      authListener.current?.unsubscribe();
      authListener.current = null;
      if (!applyKeepSignedIn(next)) {
        await resumeAccountClient(client);
        return false;
      }
      writeKeepSignedIn(next);
      setKeepSignedIn(next);
      return true;
    },
    [keepSignedIn, syncClient, request],
  );

  const handleCodeChange = (event: ChangeEvent<HTMLInputElement>) => {
    const cleaned = cleanCliCode(event.target.value);
    setCode(cleaned);
    setError(null);
  };

  const validation = useMemo(() => validateCliCode(code), [code]);
  const userId = session?.user.id;
  const [preview, setPreview] = useState<(CliLoginOutcome & { userId: string; code: string }) | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (phase !== "idle") return;
    setPreview(null);
    if (!syncClient || !userId || !validation.valid) return;
    let active = true;
    let timer: number | undefined;
    void callCliLogin(syncClient, "preview", code).then(outcome => {
      if (!active) return;
      setPreview({ ...outcome, code, userId });
      if (outcome.createdAt !== undefined) {
        // A static page's render time can predate this request.
        setNow(Date.now());
        timer = window.setInterval(() => setNow(Date.now()), 10_000);
      }
    });
    return () => { active = false; window.clearInterval(timer); };
  }, [attempt, code, phase, syncClient, userId, validation.valid]);

  // Never show or approve a previous request while the next one is being checked.
  const current = preview?.code === code && preview.userId === userId ? preview : null;
  const deviceLabel = current?.ok ? current.deviceLabel : null;
  // One lost request must not leave a page with no working button.
  const unanswered = current?.error === "unavailable";
  const error = actionError ?? current?.error;
  const format = useFormatter();

  const validationMessage = useMemo(() => {
    if (code.length === 0) return null;
    if (validation.hasInvalidChars) {
      return t("cliPage.validationInvalidChars");
    }
    if (!validation.isRightLength) {
      return t("cliPage.validationLength");
    }
    return null;
  }, [code, validation, t]);

  const errorSentence = useMemo(() => {
    if (!error) return null;
    switch (error) {
      case "unknown_code":
        return t("cliPage.errorUnknownCode");
      case "expired":
        return t("cliPage.errorExpired");
      case "already_used":
        return t("cliPage.errorAlreadyUsed");
      case "device_cap":
        return t("cliPage.errorDeviceCap");
      case "unavailable":
      default:
        return t("cliPage.errorGeneric");
    }
  }, [error, t]);

  const submitAction = async (action: "approve" | "deny") => {
    if (!syncClient || !validation.valid || !current?.ok || busy !== null) return;
    setBusy(action);
    setError(null);
    const outcome = await callCliLogin(syncClient, action, code);
    setBusy(null);

    if (outcome.ok) {
      setPhase(action === "approve" ? "approved" : "denied");
    } else {
      setError(outcome.error ?? "unavailable");
    }
  };

  const onSubmitApprove = (event: FormEvent) => {
    event.preventDefault();
    if (unanswered) setAttempt((count) => count + 1);
    else void submitAction("approve");
  };

  const handleDeny = () => {
    void submitAction("deny");
  };

  if (session === null) {
    return (
      <main id="main" data-ol-defer-reload={code ? "" : undefined} className="ol-shell mx-auto w-full max-w-md px-4 py-8">
        <div className="mb-8 flex items-center gap-3">
          <BrandLockup
            markClassName="h-7 w-7 flex-none text-brand"
            wordClassName="ol-product-wordmark text-lg"
          />
        </div>
        {syncClient === null ? (
          <section className="rounded-2xl border border-hairline bg-surface p-5" aria-label={signIn("title")}>
            <h1 className="text-xl font-medium tracking-tight text-heading">{signIn("title")}</h1>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              {signIn("unavailable")}
            </p>
          </section>
        ) : (
          <SignInCard
            client={syncClient ?? request}
            heading="h1"
            keepSignedIn={keepSignedIn}
            onKeepSignedInChange={changeKeepSignedIn}
          />
        )}
      </main>
    );
  }

  if (session === undefined) {
    return (
      <main id="main" data-ol-defer-reload="" className="ol-shell mx-auto w-full max-w-md px-4 py-8">
        <div className="mb-8 flex items-center gap-3">
          <BrandLockup
            markClassName="h-7 w-7 flex-none text-brand"
            wordClassName="ol-product-wordmark text-lg"
          />
        </div>
        <Card title={t("cliPage.loadingTitle")} tone="accent">
          <p>{t("cliPage.loadingBody")}</p>
        </Card>
      </main>
    );
  }

  if (phase === "approved") {
    return (
      <main id="main" className="ol-shell mx-auto w-full max-w-md px-4 py-8">
        <div className="mb-8 flex items-center gap-3">
          <BrandLockup
            markClassName="h-7 w-7 flex-none text-brand"
            wordClassName="ol-product-wordmark text-lg"
          />
        </div>
        <Card title={t("cliPage.successTitle")} tone="accent">
          <p>{t("cliPage.successBody")}</p>
          {deviceLabel && (
            <p className="font-medium text-heading">
              {t("cliPage.deviceLabel", { label: deviceLabel })}
            </p>
          )}
          <p>
            <Link href="/app" className={BUTTON_GHOST}>
              {t("cliPage.openDashboard")}
            </Link>
          </p>
        </Card>
      </main>
    );
  }

  if (phase === "denied") {
    return (
      <main id="main" className="ol-shell mx-auto w-full max-w-md px-4 py-8">
        <div className="mb-8 flex items-center gap-3">
          <BrandLockup
            markClassName="h-7 w-7 flex-none text-brand"
            wordClassName="ol-product-wordmark text-lg"
          />
        </div>
        <Card title={t("cliPage.deniedTitle")}>
          <p>{t("cliPage.deniedBody")}</p>
          <p>
            <Link href="/app" className={BUTTON_GHOST}>
              {t("cliPage.openDashboard")}
            </Link>
          </p>
        </Card>
      </main>
    );
  }

  return (
    <main id="main" data-ol-defer-reload={code ? "" : undefined} className="ol-shell mx-auto w-full max-w-md px-4 py-8">
      <div className="mb-8 flex items-center gap-3">
        <BrandLockup
          markClassName="h-7 w-7 flex-none text-brand"
          wordClassName="ol-product-wordmark text-lg"
        />
      </div>
      <Card title={t("cliPage.title")}>
        <p className="text-base font-medium text-heading">{t(validation.valid ? "cliPage.compare" : "cliPage.lead")}</p>
        {errorSentence && (
          <p role="alert" className="rounded-lg border border-hairline bg-raised p-3 text-sm text-heading">
            {errorSentence}
          </p>
        )}
        <form onSubmit={onSubmitApprove} className="space-y-4">
          <div>
            <label htmlFor="cli-user-code" className="sr-only">
              {t("cliPage.codeLabel")}
            </label>
            <input
              id="cli-user-code"
              type="text"
              value={code}
              onChange={handleCodeChange}
              placeholder={t("cliPage.codePlaceholder")}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck="false"
              disabled={busy !== null}
              className="focus-ring w-full rounded-xl border border-hairline bg-code px-4 py-3 text-center font-mono text-2xl tracking-widest text-heading uppercase placeholder:text-muted disabled:opacity-50 sm:text-3xl"
            />
            {validationMessage && (
              <p role="alert" className="mt-2 text-xs font-medium text-amber-500">
                {validationMessage}
              </p>
            )}
          </div>
          {deviceLabel && current?.createdAt !== undefined && (
            <div className="rounded-xl border border-hairline bg-raised px-4 py-2 text-center">
              <p className="break-words font-medium text-heading">{t("cliPage.deviceLabel", { label: deviceLabel })}</p>
              <time dateTime={new Date(current.createdAt).toISOString()}>
                {t("cliPage.requested", { age: format.relativeTime(Math.min(current.createdAt, now), now) })}
              </time>
            </div>
          )}
          <p>{t("cliPage.access")}</p>
          <div className="grid grid-cols-2 gap-3 pt-2">
            <button
              type="submit"
              disabled={!(current?.ok || unanswered) || busy !== null}
              className={BUTTON_PRIMARY}
            >
              {unanswered ? t("syncFailed.retry") : busy === "approve" ? t("cliPage.approving") : t("cliPage.approve")}
            </button>
            <button
              type="button"
              disabled={!current?.ok || busy !== null}
              onClick={handleDeny}
              className={BUTTON_GHOST}
            >
              {busy === "deny" ? t("cliPage.denying") : t("cliPage.deny")}
            </button>
          </div>
        </form>
      </Card>
    </main>
  );
}
