"use client";

import type { Session, SupabaseClient } from "@/lib/account-sdk";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { localePath } from "@/i18n/routing";
import { isLocale } from "@/i18n/locales";
import { BandHorizon } from "./horizon";
import { Button } from "./pieces";
import { readProAlertPreferences, registerProPush, settlePushZone, subscribeBrowserPush, type PushOutcome } from "@/lib/pro-notifications";
import {
  proAccessState,
  proTrialDaysLeft,
  readProAccount,
  type ProAccessState,
  type ProBillingInterval,
  type ProEntitlement,
} from "@/lib/pro";
import proFeatures from "@/lib/pro-features.json";
import {
  openProPayment,
  locksPro,
  offersTrial,
  startProTrial,
  type TrialFailure,
} from "@/lib/pro-trial";
import { PRO_MONTHLY_PRICE, PRO_YEARLY_PRICE } from "@/lib/site";
import { ExpiredProSummary } from "@/components/pro-expired-summary";

/**
 * The trial, the wizard that starts it, and the lock that follows it.
 *
 * The trial starts with the server's recommended profile. The only question a
 * browser can answer is whether this browser may receive push notifications.
 * That permission is asked from the one start button, and a refusal still
 * starts the trial.
 */

/* --------------------------------------------------------------- the button */

function SparkGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
      <path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" />
    </svg>
  );
}

function LockGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="4" y="10" width="16" height="10" rx="2.5" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

/**
 * The one way in, drawn the same everywhere it appears.
 *
 * The promise is written beside the button at every size, including the
 * header, so the offer never becomes a title attribute that a person has to
 * discover.
 */
export function StartTrialButton({
  onStart,
  compact = false,
  className = "",
}: {
  onStart: () => void;
  compact?: boolean;
  className?: string;
}) {
  const t = useTranslations("hub.trial");
  const button = (
    <Button tone="primary" onClick={onStart} title={t("free")} className={className}>
      <SparkGlyph />
      {t("start")}
    </Button>
  );
  return (
    <div className={`ol-trial-cta${compact ? " ol-trial-cta-compact" : ""}`}>
      {button}
      <p>{t("free")}</p>
    </div>
  );
}

function ProPlanLink() {
  const locale = useLocale();
  const t = useTranslations("hub.alerts");
  return <Link className="ol-menu-link focus-ring" href={localePath(isLocale(locale) ? locale : "en", "/pro")}>
    {t("pro")}
  </Link>;
}

// Neither a trial link nor a refused feature tells us whether this account had Pro.
export function TrialOffer({ client, children }: { client: SupabaseClient; children: ReactNode }) {
  const t = useTranslations("hub.pro");
  const [plan, setPlan] = useState<ProAccessState | null>();
  useEffect(() => {
    let live = true;
    setPlan(undefined);
    void readProAccount(client).then(result => {
      if (live) setPlan(result.ok ? proAccessState(result.value.entitlement) : null);
    });
    return () => { live = false; };
  }, [client]);
  if (plan === undefined) return <div aria-busy="true" />;
  if (plan !== null && offersTrial(plan)) return children;
  return <>{plan === "expired" && <p>{t("expired.title")}</p>}<ProPlanLink /></>;
}

/** A deliberate header click starts the existing service trial without a wizard. */
export function HeaderTrial({ client, entitlement, onStarted }: {
  client: SupabaseClient;
  entitlement: ProEntitlement | null | undefined;
  onStarted: (entitlement: ProEntitlement | null) => void;
}) {
  const t = useTranslations("hub.trial");
  const locale = useLocale();
  const [now, setNow] = useState(Date.now);
  const [starting, setStarting] = useState(false);
  const [complete, setComplete] = useState(false);
  const [failure, setFailure] = useState<TrialFailure | null>(null);
  const inFlight = useRef(false);
  const descriptionId = useId();
  useEffect(() => {
    const update = () => setNow(Date.now());
    const timer = window.setInterval(update, 60_000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  const state = entitlement === undefined ? null : proAccessState(entitlement, now);
  const days = entitlement == null ? null : proTrialDaysLeft(entitlement, now);
  const offering = state === "none" && !complete && failure !== "alreadyUsed";
  const running = state === "trial" && days !== null;
  async function start() {
    if (inFlight.current || !offering) return;
    inFlight.current = true;
    setStarting(true);
    setFailure(null);
    try {
      const result = await startProTrial(client, locale);
      if (!result.ok) { setFailure(result.reason); return; }
      setComplete(true);
      onStarted(result.value);
    } catch {
      setFailure("unconfirmed");
    } finally {
      inFlight.current = false;
      setStarting(false);
    }
  }
  if (!offering && !running && !complete && failure === null) return null;
  // Paid and ended plans have no promotion, including an old success notice.
  if (state !== null && state !== "none" && state !== "trial") return null;
  return (
    <div className="ol-header-trial">
      {offering && <>
        <span id={descriptionId} className="sr-only">{t("free")}</span>
        <Button tone="primary" onClick={() => void start()} disabled={starting} describedBy={descriptionId}>
          {starting ? t("header.working") : t("header.start")}
        </Button>
      </>}
      {running && !complete && <Link
        className="ol-trial-chip"
        href={localePath(isLocale(locale) ? locale : "en", "/pro")}
        aria-label={days === 1 ? t("header.dayLeftLabel") : t("header.daysLeftLabel", { count: days })}
      >
        {days === 1 ? t("header.dayLeft") : t("header.daysLeft", { count: days })}
      </Link>}
      {complete && <span className="ol-trial-chip">{t("header.complete")}</span>}
      {complete && <p className="ol-header-trial-feedback" role="status">{t("done.title")}</p>}
      {failure !== null && <p className="ol-header-trial-feedback ol-trial-error" role="alert">{t(`error.${failure}`)}</p>}
      {failure === "alreadyUsed" && <ProPlanLink />}
    </div>
  );
}

/* --------------------------------------------------------------- the wizard */

export function TrialWizard({
  session,
  client,
  onStarted,
  onClose,
}: {
  session: Session;
  client: SupabaseClient;
  /** The refreshed entitlement, so the hub redraws without a reload. */
  onStarted: (entitlement: ProEntitlement | null) => void;
  onClose: () => void;
}) {
  const t = useTranslations("hub.trial");
  const locale = useLocale();
  /** What is on once the trial runs, one line per channel, as the server answered it. */
  const [complete, setComplete] = useState<{ push: string; email: string } | null>(null);
  const alerts = useTranslations("hub.alerts");
  const [push, setPush] = useState<PushOutcome | null>(null);
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<TrialFailure | null>(null);
  /**
   * The in flight guard.
   *
   * State alone cannot hold this: two presses inside one React batch both read
   * the old value and both send a request. A ref is written the instant the
   * first press is handled, so the second returns before it reaches the
   * network. The disabled attribute is the visible half of the same rule.
   */
  const inFlight = useRef(false);

  // The account can change while the system permission prompt is open.
  useEffect(() => () => { inFlight.current = false; }, []);

  const finish = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setStarting(true);
    setFailure(null);
    try {
      const outcome = push ?? await subscribeBrowserPush();
      if (!inFlight.current) return;
      setPush(outcome);
      const result = await startProTrial(client, locale);
      if (!inFlight.current) return;
      if (!result.ok) {
        setFailure(result.reason);
        return;
      }
      const failed = outcome.state === "granted" &&
        !(await registerProPush(client, outcome.subscription, session, outcome.created)).ok;
      const stored = await readProAlertPreferences(client);
      if (!inFlight.current) return;
      const row = stored.ok && stored.value.preferences.find(({ channel }) => channel === "push");
      if (row && outcome.state === "granted" && !failed) void settlePushZone(client, row);
      onStarted(result.value);
      setComplete({
        push: failed ? alerts("pushFailed") : t(`push.${outcome.state}`),
        email: t(!stored.ok ? "done.emailUnknown"
          : stored.value.preferences.some((row) => row.channel === "email" && row.enabled)
            ? "done.emailOn" : "done.emailOff"),
      });
    } catch {
      setFailure("unconfirmed");
    } finally {
      inFlight.current = false;
      setStarting(false);
    }
  }, [alerts, client, locale, onStarted, push, session, t]);

  return (
    <section className="ol-onboarding" aria-label={t("label")}>
      <BandHorizon />
      <div className="ol-onboarding-card ol-trial-card" data-step={complete ? "done" : "start"}>

        {failure === "alreadyUsed" ? (
          <>
            <p className="ol-trial-error" role="alert">{t("error.alreadyUsed")}</p>
            <ProPlanLink />
          </>
        ) : !complete && (
          <TrialOffer client={client}>
            <div className="ol-onboarding-head">
              <h2>{t("title")}</h2>
              <p>{t("lead")}</p>
            </div>
            <p className="ol-trial-note ol-trial-profile">{t("profile")}</p>
            <p className="ol-trial-note ol-trial-free">{t("free")}</p>
            <p className="ol-trial-note">{t("push.optional")}</p>
            {failure !== null && (
              <p className="ol-trial-error" role="alert">
                {t(`error.${failure}`)}
              </p>
            )}
            <div className="ol-onboarding-actions">
              <Button tone="primary" onClick={finish} disabled={starting}>
                {starting ? t("push.working") : failure === null ? t("start") : t("error.retry")}
              </Button>
            </div>
          </TrialOffer>
        )}

        {complete && (
          <>
            <div className="ol-onboarding-head">
              <h2>{t("done.title")}</h2>
            </div>
            <ul className="ol-lock-list" role="status">
              {[complete.push, complete.email].map((line) => (
                <li key={line}>
                  <span aria-hidden="true" className="ol-lock-dot" />
                  {line}
                </li>
              ))}
            </ul>
            <div className="ol-onboarding-actions">
              <Button tone="primary" onClick={onClose}>{alerts("done")}</Button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

/* ----------------------------------------------------------------- the lock */

/**
 * What a locked Pro surface looks like, before a trial and after one.
 *
 * The same card draws both, because they are the same services seen from two
 * sides: what somebody has not had yet, and what stopped. Only the verbs and
 * the action change, which is the honest difference between them. What Pro
 * adds is the one list in lib/pro-features.json, the list the pricing card,
 * the docs and the phone read too.
 *
 * The prices are the locked two, a month and a year, and nothing else: there
 * is no discounted first year. Before a trial they are written under the
 * trial button; after one, each is its own button into checkout.
 */
export function ProLockCard({
  client,
  entitlement,
  onStartTrial,
  now,
}: {
  client: SupabaseClient | null;
  entitlement: ProEntitlement | null;
  onStartTrial: () => void;
  /** A frozen clock, for a fixture. Live everywhere else. */
  now?: number;
}) {
  const locale = useLocale();
  const t = useTranslations("hub.pro");
  const portal = useTranslations("proPortal");
  const feature = useTranslations("proFeatures");
  const state: ProAccessState = proAccessState(entitlement, now);
  const [busy, setBusy] = useState<ProBillingInterval | null>(null);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => () => { inFlight.current = false; }, [client]);

  const locked = locksPro(state);
  const offering = offersTrial(state);

  const checkout = useCallback(
    (interval: ProBillingInterval) => {
      /* A paired phone has no account session to check out with, so its two
         plans open /pro with the choice preserved through sign in. */
      if (client === null) {
        window.location.assign(localePath(isLocale(locale) ? locale : "en", `/pro?plan=${interval}`));
        return;
      }
      if (inFlight.current) return;
      inFlight.current = true;
      setBusy(interval);
      setFailed(false);
      void openProPayment(client, interval, () => inFlight.current).then(result => {
        if (result === "opened") return;
        inFlight.current = false;
        setBusy(null);
        setFailed(result === "failed");
      });
    },
    [client, locale],
  );

  /* Nothing to lock and nothing to offer: a running trial and a paid plan both
     have every one of these, so the card is simply not on the screen. */
  if (!locked && !offering) return null;

  const group = locked ? "expired" : "locked";

  return (
    <section className="ol-lock" aria-label={t(`${group}.title`)}>
      <BandHorizon tone={locked ? "locked" : "bands"} />
      <div className="ol-lock-inner">
        <div className="ol-lock-head">
          <span className="ol-lock-chip">
            <LockGlyph />
            {t("label")}
          </span>
          <h2>{t(`${group}.title`)}</h2>
          <p>{t(`${group}.lead`)}</p>
        </div>

        {/* What stopped needs the account session the phone does not have;
            there the list of what Pro adds stands in for it. */}
        {locked && client !== null ? (
          <ExpiredProSummary client={client} namespace="hub.pro" />
        ) : (
          <ul className="ol-lock-list">
            {proFeatures.features.map(({ id }) => (
              <li key={id}>
                <span aria-hidden="true" className="ol-lock-dot" />
                {feature(id)}
              </li>
            ))}
          </ul>
        )}

        {offering && (
          <>
            <StartTrialButton onStart={onStartTrial} />
            <p className="ol-trial-note">
              {t("locked.price", { monthly: PRO_MONTHLY_PRICE, yearly: PRO_YEARLY_PRICE })}
            </p>
          </>
        )}

        {locked && (
          <div className="ol-lock-offer">
            <div className="ol-lock-plans">
              <Button tone="primary" onClick={() => checkout("month")} disabled={busy !== null}>
                {busy === "month" ? t("prices.working") : portal("upgrade.monthly", { price: PRO_MONTHLY_PRICE })}
              </Button>
              <Button tone="ghost" onClick={() => checkout("year")} disabled={busy !== null}>
                {busy === "year" ? t("prices.working") : portal("upgrade.yearly", { price: PRO_YEARLY_PRICE })}
              </Button>
            </div>
            <p className="ol-lock-price">{portal("upgrade.note")}</p>
          </div>
        )}

        {failed && (
          <p className="ol-trial-error" role="alert">
            {t("error")}
          </p>
        )}
      </div>
    </section>
  );
}
