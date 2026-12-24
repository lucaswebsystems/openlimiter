"use client";

import Link from "next/link";
import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  buildProviderAccountRows,
  dashboardView,
  parseQuotaText,
  sampleSnapshots,
  type ProviderDirectoryRow,
  type ProviderFailure,
  type Snapshot,
} from "./engine";
import { InstallControl, type InstallControlHandle } from "./install";
import {
  BackGlyph,
  Button,
  DemoBanner,
  HeaderStrip,
  Panel,
  ProviderDirectory,
  ProviderRows,
  observationAgeMinutes,
  SettingsMenu,
  SkeletonRows,
} from "./pieces";
import { BarsEmpty, ConnectList } from "./connect";
import { Onboarding } from "./onboarding";
import { HeaderTrial, ProLockCard, TrialWizard } from "./trial";
import PhoneButton, { type PhoneButtonHandle } from "./phone-button";
import { SignInCard } from "@/components/sign-in-card";
import { ThemeToggle } from "@/components/theme-toggle";
import { SectionPanel } from "@/components/ui";
import { NotificationBell, type AlertScope } from "./notification-bell";
import {
  CONFIGURATION_DEEP_LINK_PARAM,
  ONBOARDED_METADATA_KEY,
  TRIAL_DEEP_LINK_PARAM,
  hasOnboarded,
  openingView,
  rememberOnboarded,
  wantsConfiguration,
  wantsTrial,
  type AccountProfile,
  type FlagStore,
  type HubView,
} from "@/lib/onboarding";
import { CloudMeterPanel, CloudSpendRows } from "./cloud-meter-panel";
import { SyncedSpendRows } from "./synced-spend-rows";
import { clearIntent, pendingIntent, rememberIntent } from "@/lib/pending-intent";
import { proAccessState } from "@/lib/pro";
import { offersTrial } from "@/lib/pro-trial";
import { createAccountSessionRuntime } from "@/lib/session-runtime";
import { getDevPreviewSnapshots } from "./dev-preview";
import { useTranslations } from "next-intl";
import { snapshotsFromSyncedUsage, visibleQuotaSnapshots } from "./live-usage";
import { providerMeterOverride } from "./language";
import { useClaudeMeterCopy } from "./use-claude-meter-copy";

const IS_DEV = process.env.NODE_ENV !== "production";

/**
 * The dashboard.
 *
 * It is the command line tool's own engine, running in a tab. You hand it a
 * document, it validates that document with the same normalizer the CLI uses,
 * and it renders what survives. A reading that fails validation is dropped
 * rather than repaired, and a provider with nothing readable stays unknown.
 *
 * Everything happens in this tab. There is no request to any server, no
 * account, no analytics, and nothing is uploaded. The only thing that leaves
 * memory is the last reading, kept in this browser's own storage so an
 * installed copy of this page still has something to show when it reopens.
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

/**
 * How long a working state stays on screen at the least.
 *
 * Validating a document is usually over inside a frame, and a placeholder that
 * appears and vanishes inside two frames is a flicker rather than feedback. So
 * the skeleton is held for this long, and no longer: a document that genuinely
 * takes more than this keeps the skeleton until it is actually finished.
 */
const BUSY_FLOOR_MILLISECONDS = 240;

/** Set on the document once this component has mounted. Clears the splash. */
const READY_ATTR = "data-ol-ready";

type Mode = "live" | "demo";

/** One frozen empty list, so demo mode does not rebuild the view every tick. */
const NO_FAILURES: readonly ProviderFailure[] = [];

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
  client: SupabaseClient | null;
  keepSignedIn: boolean;
  onKeepSignedInChange: (next: boolean) => Promise<boolean>;
}) {
  const t = useTranslations("hub");
  return (
    <section className="ol-account-gate" aria-label="Sign in">
      {client === null ? (
        <SectionPanel className="mx-auto w-full max-w-md">
          <h1 className="text-xl font-medium tracking-tight text-heading">Sign in to OpenLimiter</h1>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            Account sign in is not configured in this deployment. Every meter in the desktop
            app keeps working without one.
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
    const result = parseQuotaText(JSON.stringify(parsed), new Date().toISOString());
    return result.ok ? [...result.snapshots] : [];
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
  const [sessionRuntime] = useState(createAccountSessionRuntime);
  const [accountState, setAccountState] = useState(sessionRuntime.current);
  const { live, session, syncedUsage, usageFailed, syncedSpend, cloudRows, spendFailed, cloudFailed,
    entitlement, keepSignedIn, syncEnabled, client: syncClient } = accountState;
  const refreshSyncedUsage = sessionRuntime.refresh;
  const refreshEntitlement = sessionRuntime.refreshEntitlement;
  const changeKeepSignedIn = sessionRuntime.changeKeepSignedIn;
  const [demoSnapshots, setDemoSnapshots] = useState<readonly Snapshot[]>([]);
  const [mode, setMode] = useState<Mode>("live");
  /**
   * What the last document got wrong, per provider.
   *
   * Kept beside the readings rather than inside them, because a rejected
   * reading is not a reading: the provider's card still shows the last good
   * one and says that the newer document was refused. Cleared on the
   * next successful read of that provider, and never stored, since a failure
   * is about a document rather than about the state of a quota. It belongs to
   * the live store only: a fixture cannot fail to parse.
   */
  const [failures] = useState<readonly ProviderFailure[]>([]);
  const [now, setNow] = useState<string | null>(null);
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
  const [trialStartedNotice, setTrialStartedNotice] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState<ProviderDirectoryRow | null>(null);
  /**
   * The plan, as the server last reported it.
   *
   * Undefined is "not asked yet" and null is "asked, and there is no row",
   * which are two different screens: the first draws nothing, the second is a
   * brand new account and is exactly who the trial is for. Only an explicit
   * start action begins a trial. See lib/pro-trial.ts.
   */
  /** The deep link the desktop tray opens, consumed once and then forgotten. */
  const [deepLinkTrial, setDeepLinkTrial] = useState(false);
  /** The deep link the OpenRouter callback returns on, consumed the same way. */
  const [deepLinkConfiguration, setDeepLinkConfiguration] = useState(false);
  const busyTimer = useRef<number | null>(null);
  const t = useTranslations("hub");
  const readingsT = useTranslations("hub");
  const claudeMeterCopy = useClaudeMeterCopy();
  /** The account the opening view was decided for, so a token refresh cannot
      throw somebody out of the screen they are reading. */
  const decidedFor = useRef<string | null>(null);
  const demo = mode === "demo";

  const [mounted, setMounted] = useState(false);
  const [isDevPreview, setIsDevPreview] = useState(false);

  useEffect(() => {
    setMounted(true);
    if (IS_DEV && typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      if (params.get("preview") === "1" || window.location.search.includes("preview=1")) {
        setIsDevPreview(true);
      }
    }

    /* The tray opens /app?trial=1. The parameter is read once and taken out of
       the address bar straight away, so a reload is a reload rather than a
       second wizard, and a shared link is just the hub. */
    if (wantsTrial(window.location.search)) {
      setDeepLinkTrial(true);
      const remembered = rememberIntent({ kind: "trial" });
      const url = new URL(window.location.href);
      url.searchParams.delete(TRIAL_DEEP_LINK_PARAM);
      if (remembered) window.history.replaceState(null, "", url.pathname + url.search + url.hash);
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

    const storedDemo = loadStore(DEMO_KEY);
    const storedMode = loadMode();
    setDemoSnapshots(storedDemo);
    setMode(storedMode);
    setNow(new Date().toISOString());

    /* The launch splash waits on this and nothing else. */
    document.documentElement.setAttribute(READY_ATTR, "1");
    const timer = window.setInterval(() => {
      setNow(new Date().toISOString());
    }, TICK_MILLISECONDS);
    return () => {
      window.clearInterval(timer);
      if (busyTimer.current !== null) window.clearTimeout(busyTimer.current);
    };
  }, [isDevPreview]);

  useEffect(() => {
    if (!mounted || session === undefined || session === null || deepLinkTrial) return;
    if (pendingIntent(session.user.id)?.kind === "trial") setDeepLinkTrial(true);
  }, [deepLinkTrial, mounted, session]);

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
    const unsubscribe = sessionRuntime.subscribe(setAccountState);
    sessionRuntime.start();
    setAccountState(sessionRuntime.current());
    return () => { unsubscribe(); sessionRuntime.stop(); };
  }, [sessionRuntime]);

  useEffect(() => { decideOpeningView(session ?? null); }, [decideOpeningView, session]);

  /**
   * The deep link, honoured once the reader is actually signed in.
   *
   * It waits for a session because the wizard has nothing to call without one,
   * and it waits behind the opening view rather than racing it, so somebody
   * arriving on this address lands in the wizard rather than in the wizard and
   * then somewhere else a moment later.
   */
  useEffect(() => {
    if (!deepLinkTrial || session === null || session === undefined) return;
    if (pendingIntent(session.user.id)?.kind !== "trial") {
      setDeepLinkTrial(false);
      return;
    }
    setDeepLinkTrial(false);
    clearIntent();
    const url = new URL(window.location.href);
    url.searchParams.delete(TRIAL_DEEP_LINK_PARAM);
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    setView("trial");
  }, [deepLinkTrial, session]);

  useEffect(() => {
    if (!deepLinkConfiguration || session === null || session === undefined) return;
    setDeepLinkConfiguration(false);
    setView("configuration");
  }, [deepLinkConfiguration, session]);

  /** Show the working state, then clear it no sooner than the floor above. */
  const work = useCallback((run: () => void) => {
    setBusy(true);
    if (busyTimer.current !== null) window.clearTimeout(busyTimer.current);
    busyTimer.current = window.setTimeout(() => {
      run();
      setBusy(false);
      busyTimer.current = null;
    }, BUSY_FLOOR_MILLISECONDS);
  }, []);

  const leaveDemo = useCallback(() => {
    setMode("live");
    saveMode("live");
  }, []);

  const enterDemo = useCallback(() => {
    const samples = sampleSnapshots(new Date().toISOString());
    setDemoSnapshots(samples);
    saveStore(DEMO_KEY, samples);
    setMode("demo");
    saveMode("demo");
    setView("bars");
  }, []);

  /**
   * Read the device again.
   *
   * There is no server to ask, so this re reads what this browser stored,
   * validates it once more with the same normalizer, and advances the clock,
   * which is what ages a reading past its own expiry. It reads whichever store
   * the current mode is showing, and never the other one.
   */
  const refresh = useCallback(() => {
    work(() => {
      if (mode === "demo") {
        setDemoSnapshots(loadStore(DEMO_KEY));
      } else {
        refreshSyncedUsage();
      }
      setNow(new Date().toISOString());
    });
  }, [mode, refreshSyncedUsage, work]);

  /**
   * Finish the first run, from any of its three exits.
   *
   * Two writes, and the order is the point: this browser is told first, so the
   * flow cannot reappear while the profile write is still in flight, and the
   * account is told second, so a second machine never repeats it. A profile
   * write that fails changes nothing here, which is why nothing waits on it.
   */
  const finishOnboarding = useCallback(
    (name?: string) => {
      const user = session?.user ?? null;
      if (user !== null) rememberOnboarded(user.id, flagStore());
      const named = name === undefined || name === "" ? {} : { full_name: name };
      void syncClient?.auth
        .updateUser({ data: { ...named, [ONBOARDED_METADATA_KEY]: true } })
        .catch(() => null);
      setView("bars");
    },
    [session, syncClient],
  );

  /** The name from the first screen, saved on its own so Later loses nothing. */
  const saveProfileName = useCallback(
    (name: string) => {
      if (name === "") return;
      void syncClient?.auth.updateUser({ data: { full_name: name } }).catch(() => null);
    },
    [syncClient],
  );

  const syncedSnapshots = useMemo(
    () => (syncedUsage?.ok === true && now !== null
      ? snapshotsFromSyncedUsage(
        syncedUsage.providers,
        now,
        (count) => readingsT("accountFallback", { count }),
      )
      : []),
    [syncedUsage, now, readingsT],
  );
  const showingSync = syncEnabled && !demo && syncedUsage?.ok === true;

  const devSnapshots = useMemo(
    () => (isDevPreview && now !== null ? getDevPreviewSnapshots(now) : []),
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
    () => now === null
      ? []
      : visibleQuotaSnapshots(selected, now, (count) => readingsT("accountFallback", { count })),
    [selected, now, readingsT],
  );
  const shownFailures = isDevPreview || demo || showingSync ? NO_FAILURES : failures;

  /* The rendered shape of every reading. */
  const dash = useMemo(
    () => (now === null ? null : dashboardView(shown, now, shownFailures)),
    [shown, now, shownFailures],
  );

  const hasReadings = shown.length > 0 || shownFailures.length > 0;

  const providerRows = useMemo(
    () =>
      now === null
        ? []
        : buildProviderAccountRows(shown, now, shownFailures, {
          demo: demo || isDevPreview,
          accountLabel: (_accountId, count) => readingsT("accountFallback", { count }),
          meterLabel: (code, provider) => providerMeterOverride(code, provider, claudeMeterCopy),
          presentationText: (key, values) => readingsT(key, values),
          updatedLabel: (observedAt) => {
            const age = observationAgeMinutes(observedAt, now);
            if (age === null || age < 5) return null;
            if (age < 60) return readingsT("updatedMinutes", { count: age });
            if (age < 1_440) return readingsT("updatedHours", { count: Math.floor(age / 60) });
            return readingsT("updatedDays", { count: Math.floor(age / 1_440) });
          },
        }),
    [shown, now, shownFailures, demo, isDevPreview, readingsT, claudeMeterCopy],
  );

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
      : ({ kind: "user", id: effectiveSession?.user.id ?? "pending" } as const),
    [demo, effectiveSession?.user.id, isDevPreview],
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
  const syncFailedLine = syncFailed ? (
    <div role="status" className="ol-sync-failed">
      <p>{t("syncFailed.line")}</p>
      <Button tone="ghost" onClick={() => void refreshSyncedUsage()} className="flex-none">
        {t("syncFailed.retry")}
      </Button>
    </div>
  ) : null;

  const barsPanel = (interactive: boolean) => {
    const addAccount = interactive ? () => setView("connect") : undefined;
    if (busy || dash === null || awaitingFirstRead) {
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
        {syncFailedLine ?? <BarsEmpty />}
        {addAccount !== undefined && (
          <ProviderRows
            rows={[]}
            onAddAccount={addAccount}
          />
        )}
      </div>
    );
  };

  if (!mounted || effectiveSession === undefined) {
    return <div className="ol-dashboard"><SkeletonRows /></div>;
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
          client={syncClient}
          keepSignedIn={keepSignedIn}
          onKeepSignedInChange={changeKeepSignedIn}
        />
      </div>
    );
  }

  return (
    <div className="ol-dashboard">
      {demo && <DemoBanner onLeave={leaveDemo} />}

      <HeaderStrip
        lockup={lockup}
        busy={busy}
        onRefresh={refresh}
        accent={
          syncClient !== null ? (
            <HeaderTrial
              key={effectiveSession.user.id}
              client={syncClient}
              entitlement={entitlement}
              onStarted={(next) => {
                sessionRuntime.acceptEntitlement(session?.user.id, next);
                refreshEntitlement();
              }}
            />
          ) : null
        }
        actions={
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
              />
            )}
            <SettingsMenu
              accountEmail={effectiveSession.user.email ?? "Signed in"}
              syncEnabled={syncEnabled}
              onSyncChange={(enabled) => {
                sessionRuntime.setSyncEnabled(enabled);
              }}
              showSettings={view !== "onboarding"}
              settingsSelected={view === "configuration"}
              onSettings={() => setView(view === "configuration" ? "bars" : "configuration")}
              onPhone={(returnFocus) => phoneControl.current?.open(returnFocus)}
              onInstall={(returnFocus) => installControl.current?.activate(returnFocus)}
              onCheckUpdate={() => {
                if (navigator.serviceWorker === undefined) return;
                void navigator.serviceWorker.getRegistrations().then(async (registrations) => {
                  await Promise.all(registrations.map((registration) => registration.update()));
                  window.location.reload();
                });
              }}
              onLogout={() => {
                void sessionRuntime.logout();
              }}
              onOpen={() => phoneControl.current?.close()}
              installed={installInstalled}
              triggerRef={menuTrigger}
            />
          </>
        }
      />

      <PhoneButton ref={phoneControl} showButton={false} />
      <InstallControl
        ref={installControl}
        showButton={false}
        onInstalledChange={setInstallInstalled}
      />

      <p role="status" aria-live="polite" className="sr-only">
        {busy ? "Reading." : "Ready."}
      </p>

      {view === "onboarding" && (
        <div className="ol-panel">
          <Onboarding
            profile={effectiveSession.user as AccountProfile}
            bars={barsPanel(false)}
            onSaveName={saveProfileName}
            onFinish={finishOnboarding}
          />
        </div>
      )}

      {view === "bars" && (
        <div className="ol-panel ol-home-stack">
          {trialStartedNotice && <p className="ol-trial-success" role="status">{t("trial.done.lead")}</p>}
          {barsPanel(true)}
          {!demo && syncEnabled && <>
            <CloudSpendRows rows={cloudRows} now={now ?? new Date().toISOString()} failed={cloudFailed} />
            <SyncedSpendRows sources={syncedSpend} now={now ?? new Date().toISOString()} failed={spendFailed} />
          </>}
          {/* Every locked Pro surface in one card: what is not here yet, or
              what stopped. It draws nothing at all for a running trial or a
              paid plan, and nothing while the plan is still being read. */}
          {entitlement !== undefined && (
            <ProLockCard
              client={syncClient}
              entitlement={entitlement}
              onStartTrial={() => setView("trial")}
            />
          )}
        </div>
      )}

      {view === "trial" && syncClient !== null && (
        <div className="ol-panel">
          <TrialWizard
            key={effectiveSession.user.id}
            session={effectiveSession}
            client={syncClient}
            onStarted={(next) => {
              /* The hub redraws from what the call returned rather than from a
                 reload, and asks again anyway so the device list and the
                 features come from the server rather than from this branch. */
              setTrialStartedNotice(true);
              sessionRuntime.acceptEntitlement(session?.user.id, next);
              refreshEntitlement();
            }}
            onClose={() => setView("bars")}
          />
        </div>
      )}

      {view === "connect" && (
        <div className="ol-panel">
          <Panel title={t("connect.title")} description={t("connect.lead")} demo={demo}>
            <ConnectList />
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
          <CloudMeterPanel client={syncClient} onStartTrial={() => setView("trial")} />
          <Panel title={t("providers.title")} demo={demo}>
            <ProviderDirectory
              onConnect={setSelectedProvider}
              onManual={setSelectedProvider}
              onEnterDemo={enterDemo}
            />
            {selectedProvider !== null && (
              <section className="ol-connect-prompt" aria-live="polite">
                <div>
                  <span className="ol-directory-access" data-access={selectedProvider.access}>
                    {selectedProvider.accessLabel}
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
