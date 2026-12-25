"use client";

import type { Session, SupabaseClient } from "@/lib/account-sdk";
import { useTranslations } from "next-intl";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Locale } from "@/i18n/locales";
import type { Removed } from "@/lib/account-rights";
import {
  applyKeepSignedIn,
  createAccountClient,
  readKeepSignedIn,
  resumeAccountClient,
  stopAccountClient,
  writeKeepSignedIn,
} from "@/lib/account-client";
import { clearIntent } from "@/lib/pending-intent";
import {
  proAccessState,
  proCanManageBilling,
  proCanUpgrade,
  proCheckoutOutcome,
  proChosenPlan,
  proConfigurationReady,
  proTrialDaysLeft,
  readProAccount,
  revokeProDevice,
  type ProAccount,
  type ProBillingInterval,
  type ProCheckoutOutcome,
  type ProDevice,
} from "@/lib/pro";
import { locksPro, offersTrial, openProPayment } from "@/lib/pro-trial";
import { PRO_MONTHLY_PRICE, PRO_YEARLY_PRICE } from "@/lib/site";
import { SignInCard } from "./sign-in-card";
import { Button, Chip, SectionPanel } from "./ui";
import { ExpiredProSummary } from "./pro-expired-summary";

/* A section that cannot be fetched leaves the rest of the account standing. */
const accountData = (): Promise<typeof import("./account-data")> =>
  import("./account-data").catch(() => ({ AccountData: () => null, AccountRemoved: () => null }));
const AccountData = lazy(() => accountData().then((m) => ({ default: m.AccountData })));
const AccountRemoved = lazy(() => accountData().then((m) => ({ default: m.AccountRemoved })));

/**
 * The Pro portal.
 *
 * One surface, and every state on it is drawn rather than printed: signing in,
 * a trial with days left, a paid plan, a plan that is behind, a plan that has
 * ended, a device list, and the two ways a Stripe checkout can come back. No
 * state here is a bare sentence dropped on the canvas, because a bare sentence
 * is what a reader meets on the worst day of using a paid product.
 *
 * The sign in itself is not drawn here. It is the site's one sign in card,
 * the same component the dashboard gate renders, so the two cannot drift.
 * Every button and panel below is the site's own primitive for the same
 * reason: a second hand rolled button is the one that stops matching.
 *
 * WHAT THE CLIENT DOES NOT DECIDE
 * -------------------------------
 * It never starts a trial. The server writes the trial row at first sign in and
 * this page reads it back, so a browser with a wrong clock, an old bundle or a
 * replayed request cannot grant itself anything. The same rule covers the plan
 * state, the features and the device cap: all of them are read, none computed.
 */

type AccountState = "loading" | "ready" | "error";

/** How often, and how many times, a success return reads the account again. */
const CHECKOUT_POLL_MS = 10_000;
const CHECKOUT_POLLS = 30;
type Action = "none" | "month" | "year" | "billing";

/**
 * Where the trial actually happens.
 *
 * This page offers it and the hub runs it. That is deliberate: there is one
 * wizard, on the surface that has the bars it is about, and a second copy of it
 * here would be a second place for the one call that starts a trial to be made
 * from. The address carries the parameter the desktop tray uses, so the button
 * on this page and the entry in the tray menu are the same door.
 */
const TRIAL_DEEP_LINK = "/app?trial=1";

function formatDate(value: string | null, locale: string): string | null {
  if (value === null) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(parsed);
}

/* The one chip on this page: a plan state, spelled out in capitals. */
const STATE_CHIP = "uppercase tracking-wider";

export function ProPortal({
  locale,
  features,
}: {
  locale: Locale;
  /** What Pro adds, as a phrase from the one list (lib/pro-feature-list.ts). */
  features: string;
}) {
  const t = useTranslations("proPortal");
  /* Read once, on the first render that has a browser to read from. The panel
     on screen at that moment is the loading one, which says nothing about this
     value, so there is no server rendered answer for it to disagree with. */
  const [keepSignedIn, setKeepSignedIn] = useState(() => readKeepSignedIn());
  /* Rebuilt when the switch moves, because the store a session lands in is
     fixed at construction. See lib/account-client.ts. */
  const supabase = useMemo(
    () => (proConfigurationReady ? createAccountClient(keepSignedIn) : null),
    [keepSignedIn],
  );
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [account, setAccount] = useState<ProAccount | null>(null);
  const [accountState, setAccountState] = useState<AccountState>("loading");
  const [action, setAction] = useState<Action>("none");
  const [actionFailed, setActionFailed] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [revokeFailed, setRevokeFailed] = useState<{ key: "revokeKept" | "revokeUnknown"; device: string } | null>(null);
  const [checkout, setCheckout] = useState<ProCheckoutOutcome>(null);
  /* Chosen by the address or by a press, and carried through a sign in that leaves this page. */
  const [plan, setPlan] = useState(() => (typeof window === "undefined" ? null : proChosenPlan(window.location.search)));
  const [removed, setRemoved] = useState<Removed | null>(null);
  const accountRequest = useRef(0);
  const payment = useRef<Session | null>(null);
  /** The live auth listener, so a client being replaced takes its own with it. */
  const authListener = useRef<{ unsubscribe: () => void } | null>(null);

  /* The checkout return, read once and then cleaned out of the address bar so a
     refresh does not replay a state that has already been acknowledged. */
  useEffect(() => {
    const outcome = proCheckoutOutcome(window.location.search);
    if (outcome === null) return;
    /* A return parameter is not proof of payment: anyone can open this
       address. A cancel charged nothing; a success says Pro turns on within a
       few minutes once Stripe confirms the payment, and only an account read
       that shows Pro on turns it into the confirmed notice (see `proOn`). Even
       then it claims no payment: a complimentary account reads as on too, and
       nothing here has verified a checkout. */
    setCheckout(outcome);
    const url = new URL(window.location.href);
    url.searchParams.delete("checkout");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, []);

  /** Listen to one client, and be able to attach again after a failed move. */
  const attachAuthListener = useCallback((client: SupabaseClient) => {
    const { data } = client.auth.onAuthStateChange((event, next) => {
      /* The same person with a newer token. Reading the account again here could renew it again, without end. */
      if (event === "TOKEN_REFRESHED") return;
      if (payment.current && payment.current.user.id !== next?.user.id) {
        payment.current = null;
        setAction("none");
        setActionFailed(false);
      }
      accountRequest.current += 1;
      setAccount(null);
      setAccountState("loading");
      setSession(next);
      /* Opening this page signed out ends nothing: a link asked for here may still be on its way. */
      if (event === "SIGNED_OUT") clearIntent();
    });
    authListener.current = data.subscription;
  }, []);

  useEffect(() => {
    accountRequest.current += 1;
    setAccount(null);
    setAccountState("loading");
    if (supabase === null) {
      setSession(null);
      return;
    }
    let live = true;
    void supabase.auth.getSession().then(({ data }) => {
      if (live) setSession(data.session);
    });
    attachAuthListener(supabase);
    return () => {
      live = false;
      payment.current = null;
      accountRequest.current += 1;
      /* The switch may already have dropped it; unsubscribing twice is safe. */
      authListener.current?.unsubscribe();
      authListener.current = null;
    };
  }, [attachAuthListener, supabase]);

  /**
   * The same handover the dashboard makes, and for the same reason: two clients
   * refreshing one refresh token is a race whose loser signs the reader out.
   * See lib/account-client.ts.
   */
  const changeKeepSignedIn = useCallback(
    async (next: boolean): Promise<boolean> => {
      if (next === keepSignedIn) return true;
      await stopAccountClient(supabase);
      authListener.current?.unsubscribe();
      authListener.current = null;
      if (!applyKeepSignedIn(next)) {
        await resumeAccountClient(supabase);
        if (supabase !== null) attachAuthListener(supabase);
        return false;
      }
      writeKeepSignedIn(next);
      setKeepSignedIn(next);
      return true;
    },
    [attachAuthListener, keepSignedIn, supabase],
  );

  /** Read the account. A quiet read keeps what is on screen until it lands. */
  const loadAccount = useCallback(async (quiet = false): Promise<ProAccount | null> => {
    if (supabase === null || session === null || session === undefined) return null;
    const requestId = ++accountRequest.current;
    const userId = session.user.id;
    if (!quiet) setAccountState("loading");
    const result = await readProAccount(supabase);
    if (requestId !== accountRequest.current || session?.user.id !== userId) return null;
    if (result.ok) {
      setAccount(result.value);
      setAccountState("ready");
      return result.value;
    }
    if (!quiet) setAccountState("error");
    return null;
  }, [session, supabase]);

  useEffect(() => { void loadAccount(); }, [loadAccount]);

  /* After a success return the account is read again, quietly, until it shows
     Pro on or a few minutes pass: the service turns Pro on once Stripe's
     confirmation reaches it, and the notice says so only then. */
  const proOn = proAccessState(account?.entitlement ?? null) === "active";
  useEffect(() => {
    if (checkout !== "success" || proOn || session === null || session === undefined) return;
    let polls = 0;
    const timer = window.setInterval(() => {
      polls += 1;
      if (polls > CHECKOUT_POLLS) {
        window.clearInterval(timer);
        return;
      }
      void loadAccount(true);
    }, CHECKOUT_POLL_MS);
    return () => window.clearInterval(timer);
  }, [checkout, proOn, session, loadAccount]);
  const notice = checkout === "cancel" ? "cancel" : proOn ? "confirmed" : "pending";

  async function pay(choice: ProBillingInterval | "billing") {
    if (!supabase || !session) return;
    payment.current = session;
    if (choice !== "billing") setPlan(choice);
    setAction(choice);
    setActionFailed(false);
    const result = await openProPayment(supabase, choice, id => payment.current === session && session.user.id === id);
    if (payment.current !== session || result === "opened") return;
    setAction("none");
    setActionFailed(result === "failed");
  }

  async function revoke(device: ProDevice) {
    if (supabase === null) return;
    setRevoking(device.deviceId);
    setRevokeFailed(null);
    const result = await revokeProDevice(supabase, device.deviceId);
    if (result.ok && result.value) {
      setRevoking(null);
      void loadAccount();
      return;
    }
    /* A lost answer is not a refusal, so the device list decides what is said. */
    const current = await loadAccount(true);
    setRevoking(null);
    if (current?.devices.every((row) => row.revoked || row.deviceId !== device.deviceId)) return;
    setRevokeFailed({ key: current === null ? "revokeUnknown" : "revokeKept", device: device.label });
  }

  if (supabase === null) {
    return (
      <SectionPanel className="mx-auto w-full max-w-md">
        <h2 className="text-lg font-medium text-heading">{t("configMissing.title")}</h2>
        <p className="mt-2 text-sm leading-relaxed text-muted">{t("configMissing.body")}</p>
      </SectionPanel>
    );
  }

  if (removed !== null) return <Suspense><AccountRemoved state={removed} locale={locale} /></Suspense>;

  if (session === undefined) {
    return (
      <SectionPanel className="mx-auto w-full max-w-md">
        <p className="text-sm text-muted" role="status">
          {t("loading")}
        </p>
      </SectionPanel>
    );
  }

  if (session === null) {
    return (
      <div className="mx-auto max-w-md space-y-4">
        {checkout !== null && <CheckoutNotice notice={notice} onDismiss={() => setCheckout(null)} />}
        <SignInCard
          client={supabase}
          heading="h2"
          keepSignedIn={keepSignedIn}
          onKeepSignedInChange={changeKeepSignedIn}
          returnTo={{ kind: "return", path: plan === null ? "/pro" : `/pro?plan=${plan}`, locale }}
        />
      </div>
    );
  }

  const entitlement = account?.entitlement ?? null;
  const state = proAccessState(entitlement);
  const daysLeft = proTrialDaysLeft(entitlement);
  const devices = (account?.devices ?? []).filter((device) => !device.revoked);
  const renews = formatDate(entitlement?.currentPeriodEnd ?? null, locale);
  const trialEnds = formatDate(entitlement?.trialEndsAt ?? null, locale);
  /* Nothing here starts a trial. The button below is a link to the wizard, and
     the wizard is the only caller of start_trial in this application. */
  const canStartTrial = accountState === "ready" && offersTrial(state);
  const locked = accountState === "ready" && locksPro(state);

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      {checkout !== null && <CheckoutNotice notice={notice} onDismiss={() => setCheckout(null)} />}

      <SectionPanel>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm text-muted">{t("account.signedInAs")}</p>
            <p className="truncate text-base font-medium text-heading">
              {session.user.email ?? t("account.noEmail")}
            </p>
          </div>
          <Chip
            tone={state === "active" || state === "trial" ? "accent" : "neutral"}
            dot
            className={STATE_CHIP}
          >
            {t(`plan.${state}.chip`)}
          </Chip>
        </div>

        {accountState === "loading" && (
          <p className="mt-6 text-sm text-muted" role="status">
            {t("loading")}
          </p>
        )}

        {accountState === "error" && (
          <div className="mt-6 rounded-xl border border-hairline bg-raised p-5">
            <p className="text-sm font-medium text-heading">{t("accountError.title")}</p>
            <p className="mt-1 text-sm leading-relaxed text-muted">{t("accountError.body")}</p>
            <Button tone="ghost" onClick={() => void loadAccount()} className="mt-4">
              {t("accountError.retry")}
            </Button>
          </div>
        )}

        {accountState === "ready" && (
          <div className="mt-6 space-y-3">
            <h2 className="text-lg font-medium text-heading">{t(`plan.${state}.title`)}</h2>
            <p className="text-sm leading-relaxed text-muted">{t(`plan.${state}.body`, { features })}</p>
            {state === "trial" && daysLeft !== null && (
              <p className="text-sm leading-relaxed text-body">
                {t("plan.trial.daysLeft", { count: daysLeft })}
                {trialEnds === null ? "" : ` ${t("plan.trial.ends", { date: trialEnds })}`}
              </p>
            )}
            {state === "active" && renews !== null && (
              <p className="text-sm leading-relaxed text-body">
                {entitlement?.cancelAtPeriodEnd === true
                  ? t("plan.active.endsOn", { date: renews })
                  : t("plan.active.renewsOn", { date: renews })}
              </p>
            )}
          </div>
        )}
      </SectionPanel>

      {canStartTrial && (
        <SectionPanel className="border-accent-subtle">
          <h2 className="text-lg font-medium text-heading">{t("trial.title")}</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted">{t("trial.body")}</p>
          <Button
            tone="accent"
            className="mt-5"
            title={t("trial.free")}
            onClick={() => window.location.assign(TRIAL_DEEP_LINK)}
          >
            {t("trial.start")}
          </Button>
          <p className="mt-3 text-sm font-medium text-body">{t("trial.free")}</p>
        </SectionPanel>
      )}

      {/* What stopped, read from the server. The two locked prices follow in
          the upgrade panel; there is no discounted first year. */}
      {locked && (
        <SectionPanel className="border-accent-subtle">
          <ExpiredProSummary client={supabase} namespace="proPortal" />
        </SectionPanel>
      )}

      {accountState === "ready" && proCanUpgrade(state, entitlement?.hasSubscription) && !canStartTrial && (
        <SectionPanel>
          <h2 className="text-lg font-medium text-heading">{t("upgrade.title")}</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted">{t("upgrade.body")}</p>
          <div className="mt-5 flex flex-wrap gap-3">
            <Button tone={plan === "year" ? "ghost" : "primary"} aria-current={plan === "month" || undefined}
              disabled={action !== "none"} onClick={() => void pay("month")}>
              {action === "month"
                ? t("working")
                : t("upgrade.monthly", { price: PRO_MONTHLY_PRICE })}
            </Button>
            <Button tone={plan === "year" ? "primary" : "ghost"} aria-current={plan === "year" || undefined}
              disabled={action !== "none"} onClick={() => void pay("year")}>
              {action === "year" ? t("working") : t("upgrade.yearly", { price: PRO_YEARLY_PRICE })}
            </Button>
          </div>
          <p className="mt-4 text-sm leading-relaxed text-muted">{t("upgrade.note")}</p>
        </SectionPanel>
      )}

      {/* A complimentary plan reads as active but has no card, no invoices
          and no paid period, so it gets no billing panel. */}
      {accountState === "ready" && proCanManageBilling(state, entitlement?.hasSubscription) && entitlement?.planState !== "comped" && (
        <SectionPanel>
          <h2 className="text-lg font-medium text-heading">{t("billing.title")}</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted">{t("billing.body")}</p>
          <Button
            tone="primary"
            disabled={action !== "none"}
            onClick={() => void pay("billing")}
            className="mt-5"
          >
            {action === "billing" ? t("working") : t("billing.manage")}
          </Button>
        </SectionPanel>
      )}

      {accountState === "ready" && (
        <SectionPanel>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-lg font-medium text-heading">{t("devices.title")}</h2>
            <p className="text-sm text-muted">
              {t("devices.count", {
                count: devices.length,
                cap: entitlement?.deviceCap ?? 5,
              })}
            </p>
          </div>
          <p className="mt-2 text-sm leading-relaxed text-muted">{t("devices.body")}</p>
          {revokeFailed !== null && (
            <p role="alert" className="mt-3 text-sm font-medium leading-relaxed text-heading">
              {t(`devices.${revokeFailed.key}`, { device: revokeFailed.device })}
            </p>
          )}

          {devices.length === 0 ? (
            <p className="mt-5 rounded-xl border border-hairline bg-raised p-5 text-sm text-muted">
              {t("devices.empty")}
            </p>
          ) : (
            <ul className="mt-5 space-y-2">
              {devices.map((device) => (
                <li
                  key={device.deviceId}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-hairline bg-raised px-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 truncate text-sm font-medium text-heading">
                      {device.label}
                      {device.isCurrent && (
                        <Chip tone="strong" dot className={STATE_CHIP}>
                          {t("devices.current")}
                        </Chip>
                      )}
                    </p>
                    <p className="mt-0.5 text-xs text-muted">
                      {device.lastSeenAt === null
                        ? t("devices.neverSeen")
                        : t("devices.lastSeen", {
                            date: formatDate(device.lastSeenAt, locale) ?? "",
                          })}
                    </p>
                  </div>
                  <Button tone="ghost" disabled={revoking !== null} onClick={() => void revoke(device)}>
                    {revoking === device.deviceId ? t("working") : t("devices.revoke")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </SectionPanel>
      )}

      {actionFailed && (
        <SectionPanel>
          <p className="text-sm font-medium text-heading">{t("actionError.title")}</p>
          <p className="mt-1 text-sm leading-relaxed text-muted">{t("actionError.body")}</p>
        </SectionPanel>
      )}

      {/* Not tied to the read above: a copy and a deletion are for every account, in any state. */}
      <Suspense>
        <AccountData
          key={session.user.id}
          client={supabase}
          session={session}
          locale={locale}
          keepSignedIn={keepSignedIn}
          onKeepSignedInChange={changeKeepSignedIn}
          onRemoved={setRemoved}
        />
      </Suspense>

      <div className="flex justify-end">
        <Button tone="quiet" onClick={() => { clearIntent(); void supabase.auth.signOut({ scope: "local" }); }}>
          {t("signOut")}
        </Button>
      </div>
    </div>
  );
}

function CheckoutNotice({
  notice,
  onDismiss,
}: {
  /** A cancel, a success not yet confirmed by the account read, or a confirmed one. */
  notice: "cancel" | "pending" | "confirmed";
  onDismiss: () => void;
}) {
  const t = useTranslations("proPortal.checkout");
  return (
    <SectionPanel className="border-accent-subtle">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-medium text-heading">{t(`${notice}.title`)}</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted">{t(`${notice}.body`)}</p>
        </div>
        <Button tone="quiet" onClick={onDismiss}>
          {t("dismiss")}
        </Button>
      </div>
    </SectionPanel>
  );
}
