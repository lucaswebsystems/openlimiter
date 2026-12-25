"use client";

import Link from "next/link";
import type { Session, SupabaseClient } from "@/lib/account-sdk";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useProviderRows } from "./use-provider-rows";
import type { ProviderDirectoryRow } from "./engine/generated/ui/provider-connect";
import type { Snapshot } from "./engine/generated/core/types";
import { normalizeReadings } from "./engine/readings";
import { InstallControl, type InstallControlHandle } from "./install";
import {
  BackGlyph,
  Button,
  DemoBanner,
  HeaderStrip,
  Panel,
  ProviderRows,
  useObservationLabel,
  SettingsMenu,
  SkeletonRows,
} from "./pieces";
import PhoneButton, { type PhoneButtonHandle } from "./phone-button";
import { SignInCard } from "@/components/sign-in-card";
import { ThemeToggle } from "@/components/theme-toggle";
import { SectionPanel } from "@/components/ui";
import { NotificationBell, type AlertScope } from "./notification-bell";
import {
  ALERTS_DEEP_LINK_PARAM,
  CONFIGURATION_DEEP_LINK_PARAM,
  ONBOARDED_METADATA_KEY,
  TRIAL_DEEP_LINK_PARAM,
  hasOnboarded,
  openingView,
  browserOnboarded,
  profileOnboarded,
  rememberOnboarded,
  wantsAlerts,
  wantsConfiguration,
  wantsTrial,
  type AccountProfile,
  type FlagStore,
  type HubView,
} from "@/lib/onboarding";
import { SyncedSpendRows } from "./synced-spend-rows";
import { clearIntent, pendingIntent, rememberIntent } from "@/lib/pending-intent";
import { callProFunction, proAccessState } from "@/lib/pro";
import { locksPro, offersTrial } from "@/lib/pro-trial";
import type { AccountSessionRuntime } from "@/lib/session-runtime";
import { clearAccountBars, openingAccountState } from "@/lib/account-bars";
import { returningToAccount } from "@/lib/account-storage";
import { localePath } from "@/i18n/routing";
import { useAccountStart } from "./use-account-start";
import { getDevPreviewSnapshots } from "./dev-preview";
import { useTranslations } from "next-intl";
import { snapshotsFromSyncedUsage, visibleQuotaSnapshots } from "./live-usage";
import { useClaudeMeterCopy } from "./use-claude-meter-copy";

const Onboarding = lazy(() => import("./onboarding").then(m => ({ default: m.Onboarding })));
const BarsEmpty = lazy(() => import("./connect").then(m => ({ default: m.BarsEmpty })));
const ProviderDirectory = lazy(() => import("./connect").then(m => ({ default: m.ProviderDirectory })));
const ConnectList = lazy(() => import("./connect").then(m => ({ default: m.ConnectList })));
const CloudMeterPanel = lazy(() => import("./cloud-meter-panel").then(m => ({ default: m.CloudMeterPanel })));
const CloudSpendRows = lazy(() => import("./cloud-meter-panel").then(m => ({ default: m.CloudSpendRows })));
const HeaderTrial = lazy(() => import("./trial").then(m => ({ default: m.HeaderTrial })));
const ProLockCard = lazy(() => import("./trial").then(m => ({ default: m.ProLockCard })));
const TrialWizard = lazy(() => import("./trial").then(m => ({ default: m.TrialWizard })));
const UsageHistory = lazy(() => import("./usage-history").then(m => ({ default: m.UsageHistory })));

const IS_DEV = process.env.NODE_ENV !== "production";

/**
 * The dashboard.
 *
 * It is the command line tool's own engine, running in a tab. You hand it a
 * document, it validates that document with the same normalizer the CLI uses,
 * and it renders what survives. A reading that fails validation is dropped
 * rather than repaired, and a provider with nothing readable stays unknown.
 *
 * The account document holds only display readings for its owner.
 *
 * LIVE AND DEMO ARE TWO STORES, NOT ONE STORE WITH A FLAG
 * ------------------------------------------------------
 * They used to share a key with a boolean beside it saying which kind the
 * contents were, and that arrangement had three separate ways of lying:
 *
 *   pasting a real document while sample data was loaded merged the two lists
 *   and then cleared the flag, so synthetic readings were relabelled as live;
 *
 *   loading sample data overwrote whatever real readings were stored, with no
 *   way back;
 *
 *   a browser that dropped the flag but kept the list, or the other way round,
 *   left synthetic numbers presented as an account.
 *
 * None of those are fixable with a better flag, because the flag is the bug. So
 * there are two keys now, they are written by two functions that each name
 * their own key, and nothing ever merges a snapshot from one into the other.
 * Which one is on screen is a mode, kept in a third key, and switching modes
 * reads a store rather than converting one. Entering demo mode cannot touch the
 * live store because it never names it.
 */

/** Where synthetic readings live. Never read as live, never merged into it. */
const DEMO_KEY = "openlimiter-app-demo";

/** Which of the two is on screen. */
const MODE_KEY = "openlimiter-app-mode";

/** How often the clock advances, which is what ages a reading to stale. */
const TICK_MILLISECONDS = 10_000;

/** Set on the document once this component has mounted. Clears the splash. */
const READY_ATTR = "data-ol-ready";

type Mode = "live" | "demo";

/**
 * This browser's own record of which accounts have been through the first run.
 *
 * A plain store rather than the local storage global, so every reader of it in
 * this file goes through the same guard and a browser with storage refused
 * simply answers no.
 */
function flagStore(): FlagStore | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * The gate a signed out browser meets.
 *
 * It is the product's one sign in card, the same component the Pro portal
 * draws, so the two cannot drift apart. A deployment with no hosted address
 * has nothing to sign in to, and says so in the same shape rather than
 * offering buttons that lead nowhere.
 */
function AccountGate({
  client,
  keepSignedIn,
  onKeepSignedInChange,
}: {
  client: SupabaseClient | (() => Promise<SupabaseClient>) | null;
  keepSignedIn: boolean;
  onKeepSignedInChange: (next: boolean) => Promise<boolean>;
}) {
  const signIn = useTranslations("signIn");
  const t = useTranslations("hub");
  return (
    <section className="ol-account-gate" aria-label={signIn("title")}>
      {client === null ? (
        <SectionPanel className="mx-auto w-full max-w-md">
          <h1 className="text-xl font-medium tracking-tight text-heading">{signIn("title")}</h1>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            {signIn("unavailable")} {signIn("noAccount")}
          </p>
        </SectionPanel>
      ) : (
        <div>
          <p className="ol-header-trial-note mb-4 text-center text-sm text-muted">{t("trial.header.signIn")}</p>
          <SignInCard
            client={client}
            heading="h1"
            keepSignedIn={keepSignedIn}
            onKeepSignedInChange={onKeepSignedInChange}
          >
            <Link href="/app/pair" className="focus-ring mt-3 flex min-h-11 items-center justify-center rounded-lg border border-hairline-strong px-4 text-center text-sm font-medium text-heading hover:border-heading">
              {t("phonePairHint")}
            </Link>
          </SignInCard>
        </div>
      )}
    </section>
  );
}

/**
 * Read one store back.
 *
 * Whatever comes out goes through the real validator again rather than being
 * trusted as it was written, so a store somebody edited by hand is worth
 * exactly as much as a document somebody pasted.
 */
function loadStore(key: string): Snapshot[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeReadings(parsed).snapshots;
  } catch {
    return [];
  }
}

function saveStore(key: string, snapshots: readonly Snapshot[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(snapshots));
  } catch {
    /* A browser with storage refused simply keeps the reading in memory. */
  }
}

function loadMode(): Mode {
  if (typeof window === "undefined") return "live";
  try {
    return window.localStorage.getItem(MODE_KEY) === "demo" ? "demo" : "live";
  } catch {
    return "live";
  }
}

function saveMode(mode: Mode): void {
  try {
    window.localStorage.setItem(MODE_KEY, mode);
  } catch {
    /* The mode still applies to this page. */
  }
}

/** Which place the address asks for, when it asks for one that needs an account. */
function linkedPlace(search: string): "trial" | "alerts" | null {
  return wantsTrial(search) ? "trial" : wantsAlerts(search) ? "alerts" : null;
}

function dropDeepLink(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete(TRIAL_DEEP_LINK_PARAM);
  url.searchParams.delete(ALERTS_DEEP_LINK_PARAM);
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}

/** The way back from a place, under the panel it belongs to. */
function BackToBars({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <div className="mt-4 flex justify-center">
      <Button tone="quiet" onClick={onClick}>
        <BackGlyph />
        {label}
      </Button>
    </div>
  );
}

export function Dashboard({ lockup }: { lockup: ReactNode }) {
  /**
   * The two stores, side by side in memory exactly as they are on disk.
   *
   * Nothing in this component ever combines them. `shown` below picks one.
   */
  const [accountState, setAccountState] = useState(openingAccountState);
  const sessionRuntime = useRef<AccountSessionRuntime | null>(null);
  const { owner, signedOut, deferred, request } = useAccountStart(
    accountState.session === undefined && !accountState.usageFailed ? undefined : accountState.client,
  );
  const { syncedUsage, usageFailed, syncedSpend, cloudRows, spendFailed, cloudFailed,
    entitlement, keepSignedIn, syncEnabled, client: syncClient } = accountState;
  // A storage event can arrive before the account client loads or reports the switch.
  const { liveOwner } = accountState;
  const replaced = owner !== undefined && liveOwner !== null && liveOwner !== owner;
  useEffect(() => {
    if (!replaced) return;
    clearAccountBars(liveOwner);
    setAccountState(previous => previous.liveOwner === liveOwner
      ? { ...previous, live: [], syncedUsage: null } : previous);
  }, [replaced, liveOwner]);
  const session = signedOut && accountState.session === undefined ? null : accountState.session;
  const live = owner && liveOwner === owner ? accountState.live : [];
  const [mode, setMode] = useState<Mode>(loadMode);
  const [demoSnapshots, setDemoSnapshots] = useState<readonly Snapshot[]>(() => mode === "demo" ? loadStore(DEMO_KEY) : []);
  const [now, setNow] = useState(() => new Date().toISOString());
  const [busy, setBusy] = useState(false);
  /**
   * Which of the hub's views is on screen.
   *
   * Bars, always, unless this account has never been here: the first visit
   * opens the three step flow instead, and every visit after it lands on the
   * meters. Configuration and the connect list are places somebody goes,
   * reached from the header, rather than tabs sitting above the product.
   */
  const [view, setView] = useState<HubView>("bars");
  const [selectedProvider, setSelectedProvider] = useState<ProviderDirectoryRow | null>(null);
  /** The deep link the desktop tray or an alert opens, consumed once and then forgotten. */
  const [deepLink, setDeepLink] = useState<"trial" | "alerts" | null>(null);
  const [alertsRequested, setAlertsRequested] = useState(false);
  const alertsOpened = useCallback(() => setAlertsRequested(false), []);
  /** The deep link the OpenRouter callback returns on, consumed the same way. */
  const [deepLinkConfiguration, setDeepLinkConfiguration] = useState(false);
  const [retry, setRetry] = useState(0);
  const t = useTranslations("hub");
  const updatedLabel = useObservationLabel(now);
  const claudeMeterCopy = useClaudeMeterCopy();
  /** The account the opening view was decided for, so a token refresh cannot
      throw somebody out of the screen they are reading. */
  const decidedFor = useRef<string | null>(null);
  const demo = mode === "demo";
  /** Whether a link or a provider opened this page, and whether it is going on to the page that asked. */
  const [returning] = useState(returningToAccount);
  const [leaving, setLeaving] = useState(false);

  const [isDevPreview, setIsDevPreview] = useState(false);

  useEffect(() => {
    if (IS_DEV && typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      if (params.get("preview") === "1" || window.location.search.includes("preview=1")) {
        setIsDevPreview(true);
      }
    }

    /* The tray opens /app?trial=1 and an alert opens /app?view=alerts. The
       parameter is read once and taken out of the address bar straight away, so
       a reload is a reload rather than a second wizard, and a shared link is
       just the hub. It stays there when only this page remembers the request,
       because the address is then what carries it through a sign in. */
    const linked = linkedPlace(window.location.search);
    if (linked !== null) {
      setDeepLink(linked);
      if (rememberIntent({ kind: linked })) dropDeepLink();
    }

    /* The OpenRouter callback opens /app?configuration=1 once the key is
       stored, so the reader lands back on Configuration rather than on
       whichever screen the opening view would otherwise have chosen. */
    if (wantsConfiguration(window.location.search)) {
      setDeepLinkConfiguration(true);
      const url = new URL(window.location.href);
      url.searchParams.delete(CONFIGURATION_DEEP_LINK_PARAM);
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }

    /* The launch splash waits on this and nothing else. */
    document.documentElement.setAttribute(READY_ATTR, "1");
    const timer = window.setInterval(() => {
      setNow(new Date().toISOString());
    }, TICK_MILLISECONDS);
    return () => window.clearInterval(timer);
  }, [isDevPreview]);

  /* A sign in begun on another page ends there. Opening the hub any other way forgets that page. */
  useEffect(() => {
    if (returning && !session) return;
    const intent = pendingIntent(session?.user.id);
    if (intent?.kind !== "return") return;
    clearIntent();
    if (!returning) return;
    setLeaving(true);
    window.location.replace(localePath(intent.locale, intent.path));
  }, [returning, session]);

  useEffect(() => {
    if (session === undefined || session === null || deepLink) return;
    const kind = pendingIntent(session.user.id)?.kind;
    if (kind === "trial" || kind === "alerts") setDeepLink(kind);
  }, [deepLink, session]);

  /* A pressed notification focuses this window instead of opening a second one. */
  useEffect(() => {
    const pressed = (event: MessageEvent) => {
      if (event.data?.type !== "notificationclick" || typeof event.data.url !== "string") return;
      if (!wantsAlerts(new URL(event.data.url, window.location.origin).search)) return;
      rememberIntent({ kind: "alerts" });
      setDeepLink("alerts");
    };
    navigator.serviceWorker?.addEventListener("message", pressed);
    return () => navigator.serviceWorker?.removeEventListener("message", pressed);
  }, []);

  /**
   * Where a signed in reader lands, decided once per account.
   *
   * The auth client reports a session again on every token refresh, and a
   * refresh is not a new visit, so the answer is remembered against the
   * account it was given for. Without that, somebody reading the connect list
   * would be moved back to the bars by a background refresh.
   */
  const decideOpeningView = useCallback((next: Session | null) => {
    const user = next?.user ?? null;
    if (user === null) {
      decidedFor.current = null;
      return;
    }
    if (decidedFor.current === user.id) return;
    decidedFor.current = user.id;
    setView(openingView(hasOnboarded(user as AccountProfile, flagStore())));
  }, []);

  useEffect(() => {
    if (deferred) return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void import("@/lib/session-runtime").then(({ createAccountSessionRuntime }) => {
      if (!active) return;
      const runtime = createAccountSessionRuntime();
      sessionRuntime.current = runtime;
      unsubscribe = runtime.subscribe(setAccountState);
      runtime.start();
      setAccountState(runtime.current());
    }).catch(() => {
      if (active) setAccountState(previous => ({ ...previous, usageFailed: true }));
    });
    return () => {
      active = false;
      unsubscribe?.();
      sessionRuntime.current?.stop();
      sessionRuntime.current = null;
    };
  }, [deferred, retry]);

  useEffect(() => { decideOpeningView(session ?? null); }, [decideOpeningView, session]);

  /**
   * The deep link, honoured once the reader is actually signed in.
   *
   * It waits for a session because the wizard has nothing to call without one,
   * and it waits behind the opening view rather than racing it, so somebody
   * arriving on this address lands in the wizard rather than in the wizard and
   * then somewhere else a moment later. The alerts panel waits the same way.
   */
  useEffect(() => {
    if (!deepLink || session === null || session === undefined) return;
    setDeepLink(null);
    if (pendingIntent(session.user.id)?.kind !== deepLink) return;
    clearIntent();
    dropDeepLink();
    if (deepLink === "trial") setView("trial");
    else setAlertsRequested(true);
  }, [deepLink, session]);

  useEffect(() => {
    if (!deepLinkConfiguration || session === null || session === undefined) return;
    setDeepLinkConfiguration(false);
    setView("configuration");
  }, [deepLinkConfiguration, session]);

  const leaveDemo = useCallback(() => {
    setMode("live");
    saveMode("live");
  }, []);

  const enterDemo = useCallback(async () => {
    const { sampleSnapshots } = await import("./engine");
    const samples = sampleSnapshots(new Date().toISOString());
    setDemoSnapshots(samples);
    saveStore(DEMO_KEY, samples);
    setMode("demo");
    saveMode("demo");
    setView("bars");
  }, []);

  const refresh = useCallback(async () => {
    setNow(new Date().toISOString());
    if (mode === "demo") {
      setDemoSnapshots(loadStore(DEMO_KEY));
      return;
    }
    if (!sessionRuntime.current) {
      setRetry(value => value + 1);
      return;
    }
    setBusy(true);
    try { await sessionRuntime.current.refresh(); }
    finally { setBusy(false); }
  }, [mode]);

  /** Write to the account's profile. True only when the auth service took it. */
  const saveProfile = useCallback(async (data: Record<string, unknown>): Promise<boolean> => {
    const answer = await syncClient?.auth.updateUser({ data }).catch(() => null);
    return !!answer && !answer.error;
  }, [syncClient]);

  /**
   * Finish the first run, from any of its three exits.
   *
   * Two writes, and the order is the point: this browser is told first, so the
   * flow cannot reappear while the profile write is still in flight, and the
   * account is told second, so a second machine never repeats it. Nothing waits
   * on the second write, but one that fails is said on the bars and made again
   * on the next opening.
   */
  const [unsavedRun, setUnsavedRun] = useState<string | null>(null);
  const markedRun = useRef<string | null>(null);
  const markRun = useCallback((userId: string) => {
    markedRun.current = userId;
    return saveProfile({ [ONBOARDED_METADATA_KEY]: true });
  }, [saveProfile]);
  const finishOnboarding = useCallback(() => {
    const user = session?.user;
    setView("bars");
    if (!user) return;
    rememberOnboarded(user.id, flagStore());
    void markRun(user.id).then((saved) => setUnsavedRun(saved ? null : user.id));
  }, [markRun, session]);

  useEffect(() => {
    const user = session?.user;
    if (!syncClient || !user || markedRun.current === user.id || profileOnboarded(user) ||
      !browserOnboarded(user.id, flagStore())) return;
    void markRun(user.id);
  }, [markRun, session, syncClient]);

  /**
   * The account whose server can answer for its history.
   *
   * A server from before 3.0 does not know the action, and then the menu never
   * offers the place. So the smallest question is asked once per account, and
   * any other answer, a refusal included, is for the screen itself to explain.
   */
  const [historyOwner, setHistoryOwner] = useState<string | null>(null);
  const accountId = session?.user.id;
  useEffect(() => {
    if (!syncClient || !accountId) return;
    let active = true;
    void callProFunction(syncClient, "pro-service", { action: "history_daily", days: 1, time_zone: "UTC" })
      .then((answer) => { if (active && (answer.ok || answer.code !== "unknown action")) setHistoryOwner(accountId); });
    return () => { active = false; };
  }, [syncClient, accountId]);
  const historyUnsupported = useCallback(() => {
    setHistoryOwner(null);
    setView("bars");
  }, []);

  const syncedSnapshots = useMemo(
    () => (syncedUsage?.ok === true
      ? snapshotsFromSyncedUsage(
        syncedUsage.providers,
        now,
        (count) => t("accountFallback", { count }),
      )
      : []),
    [syncedUsage, now, t],
  );
  const showingSync = syncEnabled && !demo && session && syncedUsage?.ok === true;

  const devSnapshots = useMemo(
    () => (IS_DEV && isDevPreview ? getDevPreviewSnapshots(now) : []),
    [isDevPreview, now],
  );

  /* One trusted source is on screen at a time, and this is where that is decided. */
  const selected = isDevPreview
    ? devSnapshots
    : demo
      ? demoSnapshots
      : showingSync
        ? syncedSnapshots
        : live;
  const shown = useMemo(
    () => visibleQuotaSnapshots(selected, now, (count) => t("accountFallback", { count })),
    [selected, now, t],
  );
  const hasReadings = shown.length > 0;
  const providerRows = useProviderRows(shown, now, claudeMeterCopy, {
    demo: demo || isDevPreview,
    updatedLabel,
  });

  const phoneControl = useRef<PhoneButtonHandle | null>(null);
  const installControl = useRef<InstallControlHandle | null>(null);
  const menuTrigger = useRef<HTMLButtonElement | null>(null);
  const [installInstalled, setInstallInstalled] = useState(true);

  const alertScopes = useMemo(() => {
    const scopes = new Map<string, AlertScope>();
    for (const snapshot of shown) {
      if (snapshot.unit !== "PERCENT") continue;
      const key = `${snapshot.provider}\u001f${snapshot.meter}`;
      scopes.set(key, {
        provider: snapshot.provider,
        meter: snapshot.meter,
        label: `${snapshot.provider} ${snapshot.meter}`,
      });
    }
    return [...scopes.values()];
  }, [shown]);

  /**
   * The plan, once, for every surface that gates on it.
   *
   * Null while the answer has not arrived, which is not the same as "no plan":
   * a surface that offered a trial in that gap would flash a button at
   * somebody who is already paying for one.
   */
  const planState = entitlement === undefined ? null : proAccessState(entitlement);
  const canStartTrial = planState !== null && offersTrial(planState);

  const effectiveSession =
    isDevPreview && IS_DEV
      ? ({ user: { id: "preview", email: "preview@openlimiter.com" } } as unknown as Session)
      : session;
  const cardOrderScope = useMemo(
    () => demo || isDevPreview
      ? ({ kind: "demo" } as const)
      : ({ kind: "user", id: effectiveSession?.user.id ?? owner ?? "pending" } as const),
    [demo, effectiveSession?.user.id, isDevPreview, owner],
  );

  /**
   * The bars themselves, drawn once and shown in two places.
   *
   * The last onboarding screen and the hub's own bars view are the same thing,
   * so they are the same markup: what somebody is shown at the end of the flow
   * is exactly what they land on afterwards, rather than a picture of it.
   */
  /* A read that has not answered yet is not an empty account. Until the first
     one comes back the panel holds the skeleton, so nobody is told to run a
     command a second before their own bars arrive. */
  const awaitingFirstRead =
    syncEnabled && !demo && !isDevPreview && syncedUsage === null;
  /* The newest read failed. The rows already on screen stay as they are, and
     an account with none is told the read failed rather than to install what
     it already runs. The poll keeps asking; the button asks now. */
  const syncFailed = syncEnabled && !demo && !isDevPreview && usageFailed;
  const syncFailedLine = syncFailed && accountState.signInRequired && syncClient ? (
    <div className="ol-sync-failed">
      <p role="status">{t("syncFailed.signIn")}</p>
      <SignInCard client={syncClient} heading="h2" keepSignedIn={keepSignedIn}
        onKeepSignedInChange={async next => sessionRuntime.current?.changeKeepSignedIn(next) ?? false} />
    </div>
  ) : syncFailed ? (
    <div role="status" className="ol-sync-failed">
      <p>{t("syncFailed.line")}</p>
      <Button tone="ghost" onClick={refresh} disabled={busy} className="flex-none">
        {t("syncFailed.retry")}
      </Button>
    </div>
  ) : null;

  const barsPanel = (interactive: boolean) => {
    const addAccount = interactive && effectiveSession ? () => setView("connect") : undefined;
    if (awaitingFirstRead && !hasReadings) {
      return (
        <div className="ol-home-stack">
          <SkeletonRows />
          {addAccount !== undefined && (
            <ProviderRows
              rows={[]}
              onAddAccount={addAccount}
            />
          )}
        </div>
      );
    }
    if (hasReadings) {
      const rows = (
        <ProviderRows
          rows={providerRows}
          orderScope={interactive ? cardOrderScope : undefined}
          reorderable={interactive}
          onAddAccount={addAccount}
        />
      );
      return syncFailedLine === null ? rows : <div className="ol-home-stack">{syncFailedLine}{rows}</div>;
    }
    return (
      <div className="ol-home-stack">
        {syncFailedLine ?? <Suspense fallback={<SkeletonRows />}><BarsEmpty /></Suspense>}
        {addAccount !== undefined && (
          <ProviderRows
            rows={[]}
            onAddAccount={addAccount}
          />
        )}
      </div>
    );
  };

  if (leaving || (replaced && session) || (effectiveSession === undefined && (!hasReadings || demo) && !usageFailed)) {
    return <div className="ol-dashboard"><SkeletonRows /></div>;
  }

  if (effectiveSession === undefined && usageFailed && !hasReadings) {
    return <div className="ol-dashboard">{syncFailedLine}</div>;
  }

  if (effectiveSession === null) {
    return (
      <div className="ol-dashboard">
        <HeaderStrip
          lockup={lockup}
          busy={false}
          onRefresh={() => {}}
          showRefresh={false}
          actions={<ThemeToggle className="h-9 w-9" />}
        />
        <AccountGate
          client={syncClient ?? (signedOut && !usageFailed ? request : null)}
          keepSignedIn={keepSignedIn}
          onKeepSignedInChange={async (next) => {
            if (deferred) await request();
            return sessionRuntime.current?.changeKeepSignedIn(next) ?? false;
          }}
        />
      </div>
    );
  }

  return (
    <div className="ol-dashboard">
      {demo && <DemoBanner onLeave={leaveDemo} />}

      <HeaderStrip
        lockup={lockup}
        busy={busy || (!effectiveSession && !usageFailed)}
        onRefresh={refresh}
        accent={
          syncClient !== null && effectiveSession && (canStartTrial || planState === "trial") ? (
            <Suspense fallback={null}>
              <HeaderTrial
                key={effectiveSession.user.id}
                client={syncClient}
                entitlement={entitlement}
                onStarted={(next) => {
                  sessionRuntime.current?.acceptEntitlement(session?.user.id, next);
                  void sessionRuntime.current?.refreshEntitlement();
                }}
              />
            </Suspense>
          ) : null
        }
        actions={!effectiveSession ? (
          <>
            <span aria-hidden="true" className="invisible w-11" />
            <span aria-hidden="true" className="invisible w-11" />
          </>
        ) : (
          <>
            {syncClient !== null && (
              <NotificationBell
                key={effectiveSession.user.id}
                session={effectiveSession}
                client={syncClient}
                onInstall={(returnFocus) => installControl.current?.activate(returnFocus)}
                scopes={alertScopes}
                trialOffered={canStartTrial}
                onStartTrial={() => setView("trial")}
                requested={alertsRequested}
                onRequested={alertsOpened}
              />
            )}
            <SettingsMenu
              accountEmail={effectiveSession.user.email ?? t("controls.signedIn")}
              syncEnabled={syncEnabled}
              onSyncChange={(enabled) => {
                sessionRuntime.current?.setSyncEnabled(enabled);
              }}
              showSettings={view !== "onboarding"}
              settingsSelected={view === "configuration"}
              onSettings={() => setView(view === "configuration" ? "bars" : "configuration")}
              historySelected={view === "history"}
              onHistory={accountId && historyOwner === accountId && view !== "onboarding" && !demo && !isDevPreview
                ? () => setView(view === "history" ? "bars" : "history") : undefined}
              onPhone={(returnFocus) => phoneControl.current?.open(returnFocus)}
              onInstall={(returnFocus) => installControl.current?.activate(returnFocus)}
              onLogout={() => {
                void sessionRuntime.current?.logout();
              }}
              onOpen={() => phoneControl.current?.close()}
              installed={installInstalled}
              triggerRef={menuTrigger}
            />
          </>
        )}
      />

      <PhoneButton ref={phoneControl} showButton={false} />
      <InstallControl
        ref={installControl}
        showButton={false}
        onInstalledChange={setInstallInstalled}
      />

      <p role="status" aria-live="polite" className="sr-only">
        {t(busy ? "controls.reading" : "controls.ready")}
      </p>

      {view === "onboarding" && effectiveSession && (
        <div className="ol-panel">
          <Suspense fallback={<SkeletonRows />}>
            <Onboarding
              profile={effectiveSession.user as AccountProfile}
              bars={barsPanel(false)}
              onSaveName={(name) => saveProfile({ full_name: name })}
              onFinish={finishOnboarding}
            />
          </Suspense>
        </div>
      )}

      {view === "bars" && (
        <div className="ol-panel ol-home-stack">
          {unsavedRun !== null && unsavedRun === session?.user.id && (
            <p role="status" className="ol-sync-failed">{t("onboarding.notSaved")}</p>
          )}
          {barsPanel(true)}
          {!demo && syncEnabled && <>
            {cloudRows.length > 0 && <Suspense fallback={null}>
              <CloudSpendRows rows={cloudRows} now={now} failed={cloudFailed} />
            </Suspense>}
            <SyncedSpendRows sources={syncedSpend} now={now} failed={spendFailed} />
          </>}
          {/* Every locked Pro surface in one card: what is not here yet, or
              what stopped. It draws nothing at all for a running trial or a
              paid plan, and nothing while the plan is still being read. */}
          {entitlement !== undefined && planState && (canStartTrial || locksPro(planState)) && (
            <Suspense fallback={null}>
              <ProLockCard
                client={syncClient}
                entitlement={entitlement}
                onStartTrial={() => setView("trial")}
              />
            </Suspense>
          )}
        </div>
      )}

      {view === "trial" && syncClient !== null && effectiveSession && (
        <div className="ol-panel">
          <Suspense fallback={<SkeletonRows />}>
            <TrialWizard
              key={effectiveSession.user.id}
              session={effectiveSession}
              client={syncClient}
              onStarted={(next) => {
                /* The hub redraws from what the call returned rather than from a
                   reload, and asks again anyway so the device list and the
                   features come from the server rather than from this branch. */
                sessionRuntime.current?.acceptEntitlement(session?.user.id, next);
                void sessionRuntime.current?.refreshEntitlement();
              }}
              onClose={() => setView("bars")}
            />
          </Suspense>
        </div>
      )}

      {view === "history" && syncClient !== null && accountId && (
        <div className="ol-panel">
          <Suspense fallback={<SkeletonRows />}>
            {/* One screen for each account and plan: neither keeps the other's answer. */}
            <UsageHistory
              key={`${accountId} ${planState}`}
              client={syncClient}
              now={now}
              shown={shown}
              revision={syncedUsage}
              trialOffered={canStartTrial}
              onStartTrial={() => setView("trial")}
              onUnsupported={historyUnsupported}
            />
          </Suspense>
          <BackToBars label={t("backToBars")} onClick={() => setView("bars")} />
        </div>
      )}

      {view === "connect" && (
        <div className="ol-panel">
          <Panel title={t("connect.title")} description={t("connect.lead")} demo={demo}>
            <Suspense fallback={<SkeletonRows />}><ConnectList /></Suspense>
          </Panel>
          <BackToBars label={t("backToBars")} onClick={() => setView("bars")} />
        </div>
      )}

      {view === "configuration" && (
        <div className="ol-panel space-y-4">
          <Panel title={t("cli.terminalTitle")} demo={demo}>
            <ul className="ol-directory-list">
              <li className="ol-directory-row">
                <div className="ol-directory-identity">
                  <span className="ol-directory-name">
                    <Link
                      href="/app/cli"
                      className="focus-ring font-medium text-heading hover:underline"
                    >
                      <strong>{t("cli.signInTerminal")}</strong>
                    </Link>
                    <span>{t("cli.terminalLead")}</span>
                  </span>
                </div>
                <div />
                <div />
                <Link
                  href="/app/cli"
                  className="ol-tap focus-ring inline-flex items-center justify-center rounded-lg border border-control-border bg-transparent px-4 py-2 text-sm font-medium text-heading hover:border-heading hover:bg-surface"
                >
                  {t("cli.signInTerminal")}
                </Link>
              </li>
            </ul>
          </Panel>
          <Suspense fallback={<SkeletonRows />}>
            <CloudMeterPanel client={syncClient} onStartTrial={() => setView("trial")} />
          </Suspense>
          <Panel title={t("providers.title")} demo={demo}>
            <Suspense fallback={<SkeletonRows />}>
              <ProviderDirectory
                onConnect={setSelectedProvider}
                onManual={setSelectedProvider}
                onEnterDemo={enterDemo}
              />
            </Suspense>
            {selectedProvider !== null && (
              <section className="ol-connect-prompt" aria-live="polite">
                <div>
                  <span className="ol-directory-access" data-access={selectedProvider.access}>
                    {t(`directory.${selectedProvider.access}`)}
                  </span>
                  <strong>{selectedProvider.displayName}</strong>
                </div>
                <p>
                  {selectedProvider.access === "automatic"
                    ? t("providers.automaticPrompt")
                    : t("providers.manualPrompt")}
                </p>
                <div className="ol-connect-prompt-actions">
                  <LocaleLink
                    href="/download"
                    className="ol-tap focus-ring inline-flex items-center justify-center rounded-lg border border-control-border bg-transparent px-4 py-2 text-sm font-medium text-heading hover:border-heading hover:bg-surface"
                  >
                    {t("providers.getDesktop")}
                  </LocaleLink>
                  <Button tone="ghost" onClick={() => setSelectedProvider(null)}>
                    {t("providers.close")}
                  </Button>
                </div>
              </section>
            )}
          </Panel>
          <BackToBars label={t("backToBars")} onClick={() => setView("bars")} />
        </div>
      )}
    </div>
  );
}

import { Link as LocaleLink } from "../../i18n/navigation";
