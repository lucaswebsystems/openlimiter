"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { lazy, Suspense, type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  amountRows,
  DEVICE_FRESH_MILLISECONDS,
  formatAmount,
  meterRowsOf,
  snapshotFromMeterRow,
  type MeterRow,
} from "@/lib/device-snapshots";
import {
  initialPairState,
  newPairProof,
  pairCodeFromFragment,
  pairDeviceMeta,
  pairHash,
  PAIRING_POLL_MILLISECONDS,
  PAIRING_TTL_SECONDS,
  pairShouldPoll,
  pairStateAfterClaim,
  pairStateAfterPoll,
  pairStateAfterRefusal,
  pairStateAfterTimeout,
  type PairState,
} from "@/lib/pairing";
import {
  establishPhoneSession,
  PHONE_READ_STARTED,
  phoneDisplayGeneration,
  phoneRequestGuard,
  readPhoneLastBars,
  readPhonePairMeta,
  phoneEntitlementOf,
  phonePairOf,
  subscribePhonePairing,
} from "@/lib/phone-session";
import type { ProEntitlement } from "@/lib/pro";
import { createPhoneSessionRuntime } from "@/lib/session-poll";
import { serialPoll } from "@/lib/serial-poll";
import { claimPairingCode, pollPairingClaim, type ClaimDevice } from "@/lib/pro-device";
import { PROVIDER_CODES } from "../engine/generated/core/types";
import { meterTitle, providerTitle, useProviderRows } from "../use-provider-rows";
import { normalizeReadings } from "../engine/readings";
import { visibleQuotaSnapshots } from "../live-usage";
import { DollarRow, ProviderRows, SkeletonRows, observationAgeMinutes } from "../pieces";
import type { ClaudeMeterCopy } from "../language";
import { useClaudeMeterCopy } from "../use-claude-meter-copy";
import { InstallControl } from "../install";
import { runningInstalled } from "@/lib/installed";
import { PhoneSettings } from "./phone-settings";
import { PhoneTabs, type PhoneTab } from "./phone-tabs";
import { storedAccountId } from "@/lib/account-storage";

/**
 * The pairing flow, at 375 wide first, and the phone's own dashboard after.
 *
 * A phone reaches this page from a QR code. The code is lifted out of the
 * address bar before anything else renders: it never reached a server through
 * the URL, and after that first read it is not in the history entry either,
 * so a shared screenshot of the address bar carries nothing. The install step
 * is mounted only after that, because iOS drops the fragment when an
 * installed copy is launched from its icon, and the code must already be out
 * of the address bar by then.
 *
 * Approval hands the page a read token and a refresh credential, stored
 * in HttpOnly cookies. Every later open renews through phone_renew when
 * the token is within twelve hours of its end or past it, and the bars render here
 * through the same read path the paired device view uses. A revoked epoch is
 * the one answer that ends the pairing; every other failure keeps the last
 * good bars on screen with the stale mark.
 */

const ProTab = lazy(() => import("./pro-tab").then(m => ({ default: m.ProTab })));

interface BrowserMeta {
  platform: string;
  brand: string;
  mobile: boolean;
}

interface UserAgentData {
  platform?: string;
  mobile?: boolean;
  brands?: { brand: string }[];
}

function browserMeta(): BrowserMeta {
  const data = (navigator as Navigator & { userAgentData?: UserAgentData }).userAgentData;
  const brands = data?.brands ?? [];
  const brand =
    brands.map((entry) => entry.brand).find((name) => !/not.?a.?brand/iu.test(name)) ?? "";
  return {
    platform: data?.platform ?? navigator.platform ?? "",
    brand,
    mobile: data?.mobile ?? /Mobi|Android|iPhone|iPad/u.test(navigator.userAgent),
  };
}

const CARD = "rounded-lg border border-hairline bg-surface p-5";
const BUTTON =
  "lift-sm focus-ring inline-flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-3 text-sm font-medium";
const BUTTON_GHOST = `${BUTTON} border-hairline-strong bg-transparent text-heading hover:border-heading`;
const BUTTON_SOLID = `${BUTTON} border-transparent bg-primary text-on-primary hover:bg-primary-hover disabled:opacity-50`;

function Card({
  title,
  pairing = false,
  children,
}: {
  title: string;
  pairing?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={CARD} aria-live="polite" data-ol-defer-reload={pairing ? "" : undefined}>
      <h1 className="flex items-center justify-center gap-2 text-lg font-medium text-heading">
        <span
          aria-hidden="true"
          className={`h-2 w-2 flex-none rounded-full ${pairing ? "bg-accent-solid" : "bg-muted"}`}
        />
        {title}
      </h1>
      <div className="mt-3 space-y-3 text-center text-sm leading-relaxed text-muted">{children}</div>
    </section>
  );
}

function CodeReadout({ code }: { code: string }) {
  const t = useTranslations("hub");
  return (
    <p className="rounded-xl border border-hairline bg-code px-4 py-3 text-center font-mono text-xl tracking-widest text-heading">
      <span className="sr-only">{t("pairPage.codeEntry.label")} </span>
      {code}
    </p>
  );
}

/**
 * The eight characters typed by hand, inside the installed app.
 *
 * The backup for an icon that opened without the browser's pairing: older
 * iOS, an icon added before pairing, or a cookie copy that did not happen.
 * The field has no name, so even a form submitted without script puts
 * nothing in the address; the code leaves only in the claim's request body.
 */
function CodeEntry({
  phase,
  slotKept,
  onCode,
}: {
  phase: "noCode" | "denied" | "expired" | "error";
  /** This phone was just unpaired and the server did not confirm its place is free. */
  slotKept: boolean;
  onCode: (code: string) => void;
}) {
  const t = useTranslations("hub");
  const [value, setValue] = useState("");
  const code = pairCodeFromFragment(`code=${value}`);
  return (
    <form
      data-ol-defer-reload={value ? "" : undefined}
      className={`${CARD} space-y-3 text-center`}
      onSubmit={(event) => {
        event.preventDefault();
        if (code !== null) onCode(code);
      }}
    >
      {slotKept && <p role="status" className="text-sm leading-relaxed text-heading">{t("phoneSettings.slotKept")}</p>}
      <h1 className="text-lg font-medium text-heading">{t(`pairPage.setup.${phase}.title`)}</h1>
      <p className="text-sm leading-relaxed text-muted">{t(`pairPage.setup.${phase}.body`)}</p>
      <label htmlFor="pair-code-entry" className="block text-sm text-muted">
        {t("pairPage.codeEntry.label")}
      </label>
      <input
        id="pair-code-entry"
        placeholder="ABCD2345"
        value={value}
        onChange={(event) => {
          setValue(event.target.value.toUpperCase().replace(/[^A-Z0-9]/gu, "").slice(0, 8));
        }}
        autoComplete="one-time-code"
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        className="focus-ring w-full rounded-xl border border-hairline bg-code px-4 py-3 text-center font-mono text-xl tracking-widest text-heading"
      />
      <button type="submit" disabled={code === null} className={BUTTON_SOLID}>
        {t("pairPage.codeEntry.pair")}
      </button>
      <Link href="/app" className={BUTTON_GHOST}>{t("pairPage.openDashboard")}</Link>
    </form>
  );
}

/* -------------------------------------------------------------- the bars */

interface PhoneBarsProps {
  body: unknown;
  /** True when these are the last good readings and the service did not answer. */
  stale: boolean;
  locale: string;
  staleLabel: string;
  now: string;
  freshLabel: string;
  staleStateLabel: string;
  unknownAgeLabel: string;
  ageLabel: (minutes: number) => string;
  stateAnnouncement: (state: string) => string;
  accountLabel: (count: number) => string;
  claudeMeterCopy?: ClaudeMeterCopy;
  /** What a finished read with no rows says, instead of loading forever. */
  emptyLabel: string;
}

/**
 * The account's meters, drawn by the same row elements the desktop and the
 * browser dashboard draw, so one reading cannot look like two different
 * readings on two screens.
 */
export function PhoneBars({ body, stale, locale, staleLabel, now, freshLabel, staleStateLabel, unknownAgeLabel, ageLabel, stateAnnouncement, accountLabel, claudeMeterCopy = {}, emptyLabel }: PhoneBarsProps) {
  const rows = useMemo(
    () => meterRowsOf(body).map((row) => stale ? { ...row, stale: true } : row),
    [body, stale],
  );
  const snapshots = useMemo(() => {
    const raw = rows.map(snapshotFromMeterRow).filter((row) => row !== null);
    return normalizeReadings(raw).snapshots;
  }, [rows]);
  /* The filter the dashboard and the device view apply, at this phone's own
     clock, so a reading leaves at its window's reset even when no new read
     arrives. A reading the phone already holds as stale (the last good one,
     when the service did not answer) stays stale. */
  const shown = useMemo(() => {
    const held = new Map(snapshots.map((row) => [`${row.provider} ${row.meter} ${row.accountId ?? ""}`, row.expiresAt]));
    return visibleQuotaSnapshots(snapshots, now, accountLabel).map((row) => {
      const expiresAt = held.get(`${row.provider} ${row.meter} ${row.accountId ?? ""}`);
      return expiresAt !== undefined && Date.parse(expiresAt) < Date.parse(row.expiresAt) ? { ...row, expiresAt } : row;
    });
  }, [snapshots, now, accountLabel]);
  const money = useMemo(() => amountRows(rows, PROVIDER_CODES), [rows]);
  const providerRows = useProviderRows(shown, now, claudeMeterCopy, {
    updatedLabel: observedAt => {
      const age = observationAgeMinutes(observedAt, now);
      return age === null ? unknownAgeLabel : ageLabel(age);
    },
  });

  return (
    <section className="space-y-3" data-stale={stale ? "" : undefined} aria-label={stale ? staleLabel : undefined}>
      <div className="space-y-3">
        {shown.length > 0 && (
          <ProviderRows
            rows={providerRows}
            orderScope={{ kind: "paired", id: "current-device" }}
            reorderable
            layout="stacked"
          />
        )}
        {money.length > 0 && (
          <div className={`${CARD} ol-device-money`}>
            {money.map((row) => (
              <MoneyRow key={`${row.provider}:${row.accountId}:${row.code}`} row={row} locale={locale} now={now} offline={stale} freshLabel={freshLabel} staleStateLabel={staleStateLabel} unknownAgeLabel={unknownAgeLabel} ageLabel={ageLabel} stateAnnouncement={stateAnnouncement} claudeMeterCopy={claudeMeterCopy} />
            ))}
          </div>
        )}
        {/* Only a finished read reaches here, so no rows means none were
            synced yet: say so and say where they come from. */}
        {snapshots.length === 0 && money.length === 0 && (
          <p className={`${CARD} text-sm text-muted`}>{emptyLabel}</p>
        )}
      </div>
    </section>
  );
}

function MoneyRow({ row, locale, now, offline, freshLabel, staleStateLabel, unknownAgeLabel, ageLabel, stateAnnouncement, claudeMeterCopy }: { row: MeterRow; locale: string; now: string; offline: boolean; freshLabel: string; staleStateLabel: string; unknownAgeLabel: string; ageLabel: (minutes: number) => string; stateAnnouncement: (state: string) => string; claudeMeterCopy: ClaudeMeterCopy }) {
  const t = useTranslations("hub");
  const age = observationAgeMinutes(row.observedAt, now);
  const stale = offline || row.stale || age === null || age * 60_000 >= DEVICE_FRESH_MILLISECONDS;
  return (
    <DollarRow
      name={`${providerTitle(row.provider, t)} ${meterTitle(row.code, row.provider, claudeMeterCopy, t)}`}
      amountText={formatAmount(row, locale) ?? t("cloud.status.unknown")}
      stale={stale}
      freshLabel={freshLabel}
      staleLabel={staleStateLabel}
      observationLabel={age === null ? unknownAgeLabel : ageLabel(age)}
      stateAnnouncement={stateAnnouncement(stale ? staleStateLabel : freshLabel)}
    />
  );
}

/* --------------------------------------------------------- the paired page */

type PairedPhase = "reading" | "ready" | "offline" | "revoked";

interface PairedState {
  phase: PairedPhase;
  /** The body of the last good read, which an offline page keeps drawing. */
  bars: unknown;
}

/**
 * The page after pairing: renew if the local marker says the token is due,
 * then read. Neither step ever touches a token or a refresh credential
 * directly; both are same-origin calls to the routes under
 * app/app/pair/api, which hold the only copies that exist.
 *
 * Renewal happens on every open rather than on a failed read, because the
 * server answers phone_renew even for an expired token and waiting for a
 * refusal would cost the reader a broken screen first. `requestPhoneRenewal`
 * itself is what serialises this across tabs (a Web Lock, reread after
 * acquiring it), so this effect does not have to know anything about other
 * tabs to be safe from the race that used to overwrite a newer pair.
 *
 * The one answer that ends the pairing is the server's explicit revoked
 * epoch signal, surfaced by a renewal or, defensively, by a read; a
 * `no_pair` answer from a fresh mount instead calls `onUnpaired`, because
 * the browser was never paired to begin with rather than having been kicked
 * off one.
 */
function PairedPhone({
  label,
  t,
  onUnpaired,
  lockup,
}: {
  label: string;
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  /** Called with `false` when the person unpaired and the place may still be taken. */
  onUnpaired: (freed?: boolean) => void;
  lockup: ReactNode;
}) {
  const [state, setState] = useState<PairedState>(() => ({
    phase: "reading",
    bars: readPhoneLastBars(),
  }));
  const [runtime] = useState(createPhoneSessionRuntime);
  const [askedAt, setAskedAt] = useState<Date | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const locale = useLocale();
  const claudeMeterCopy = useClaudeMeterCopy();
  const [now, setNow] = useState(() => new Date().toISOString());
  const [tab, setTab] = useState<PhoneTab>("usage");
  /* The plan the newest fresh read reports, and whether any read has answered
     yet: until one has, the Pro tab says it is reading. A failed read keeps
     the plan from the last good one, the way the rows are kept. */
  const [entitlement, setEntitlement] = useState<ProEntitlement | null | undefined>(undefined);
  const [answered, setAnswered] = useState(false);
  const unpairedRef = useRef(onUnpaired);
  unpairedRef.current = onUnpaired;

  useEffect(() => {
    document.documentElement.setAttribute("data-ol-ready", "1");
    const onRead = () => {
      setAskedAt(new Date());
      setRefreshing(true);
    };
    window.addEventListener(PHONE_READ_STARTED, onRead);
    const unsubscribe = runtime.subscribe((answer) => {
      setRefreshing(false);
      setNow(new Date().toISOString());
      if (answer.kind === "revoked") {
        setState({ bars: null, phase: "revoked" });
        setEntitlement(undefined);
      } else if (answer.kind === "unpaired") {
        unpairedRef.current();
      } else if (answer.kind === "superseded") {
        setState({ bars: null, phase: "reading" });
        setEntitlement(undefined);
        setAnswered(false);
      } else if (answer.kind === "fresh") {
        setState({ bars: answer.body, phase: "ready" });
        setEntitlement(phoneEntitlementOf(answer.body, answer.plan));
        setAnswered(true);
      } else if (answer.kind === "empty") {
        setState((previous) => ({ ...previous, phase: "offline" }));
        setAnswered(true);
      }
    });
    runtime.start();
    const refreshClock = () => {
      if (document.visibilityState !== "hidden") setNow(new Date().toISOString());
    };
    const onVisibilityChange = () => refreshClock();
    const clock = window.setInterval(refreshClock, 10_000);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      unsubscribe();
      runtime.stop();
      window.removeEventListener(PHONE_READ_STARTED, onRead);
      window.clearInterval(clock);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [runtime]);

  return (
    <div className="ol-phone-app">
      <header className="ol-phone-header">
        {lockup}
        <div className="ol-phone-header-actions">
          {state.phase !== "ready" && state.bars !== null && <span data-stale-mark="" className="ol-stale-pill">{t("pairPage.offline.staleMark")}</span>}
          <PhoneSettings label={label} onUnpaired={onUnpaired} />
        </div>
      </header>
      <main className="ol-phone-content">
        <section
          id="ol-phone-panel-usage"
          role="tabpanel"
          aria-labelledby="ol-phone-tab-usage"
          tabIndex={0}
          hidden={tab !== "usage"}
        >
        {state.phase === "revoked" ? (
          <Card title={t("pairPage.revoked.title")}>
            <p>{t("pairPage.revoked.body")}</p>
            <p>
              <Link href="/app" className={BUTTON_GHOST}>
                {t("pairPage.openDashboard")}
              </Link>
            </p>
          </Card>
        ) : state.bars === null && state.phase === "reading" ? (
          <SkeletonRows />
        ) : state.phase === "offline" && state.bars === null ? (
          <Card title={t("pairPage.offline.title")}>
            <p>{t("pairPage.offline.body")}</p>
          </Card>
        ) : (
          <div className="space-y-4">
            <InstallControl compact />
            <PhoneBars
              body={state.bars}
              stale={state.phase !== "ready"}
              locale={locale}
              staleLabel={t("pairPage.offline.staleMark")}
              emptyLabel={t("pairPage.bars.empty")}
              now={now}
              freshLabel={t("cloud.fresh")}
              staleStateLabel={t("cloud.stale")}
              unknownAgeLabel={t("cloud.observationUnknown")}
              ageLabel={(minutes) => minutes === 0 ? t("pairPage.justNow")
                : minutes === 1 ? t("pairPage.oneMinute") : t("cloud.observationAge", { minutes })}
              stateAnnouncement={(value) => t("cloud.stateAnnouncement", { state: value })}
              accountLabel={(count) => t("grid.account", { count })}
              claudeMeterCopy={claudeMeterCopy}
            />
          </div>
        )}
        {askedAt !== null && state.phase !== "revoked" && (
          <div className="ol-phone-refresh">
            <div role="status">
              {state.phase === "offline" && state.bars !== null && <p>{t("pairPage.offline.title")}</p>}
              <time dateTime={askedAt.toISOString()}>
                {t("pairPage.lastAsked", { time: askedAt.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) })}
              </time>
            </div>
            <button
              type="button"
              className="ol-control ol-control-primary focus-ring"
              disabled={refreshing}
              onClick={() => {
                setRefreshing(true);
                void runtime.refresh().finally(() => setRefreshing(false));
              }}
            >
              {t(refreshing ? "pairPage.refreshing" : "pairPage.retry")}
            </button>
          </div>
        )}
        </section>
        <section
          id="ol-phone-panel-pro"
          role="tabpanel"
          aria-labelledby="ol-phone-tab-pro"
          tabIndex={0}
          hidden={tab !== "pro"}
        >
          {tab === "pro" && (
            <Suspense fallback={<SkeletonRows />}>
              <ProTab entitlement={entitlement} reading={!answered} />
            </Suspense>
          )}
        </section>
      </main>
      <PhoneTabs active={tab} onSelect={setTab} />
    </div>
  );
}

/* ----------------------------------------------------------- the flow */

/**
 * The very first state this page is in, computed before the first paint.
 *
 * `useState`'s lazy initializer runs synchronously during render, ahead of
 * anything reaching the screen, which is what "render nothing until the
 * fragment is read and replaced" actually requires: an effect runs after the
 * first commit, which is one paint too late for a code sitting in the address
 * bar. The fragment is stripped here whether it held a valid code, an invalid
 * one, or nothing at all, so a stray `#code=` that failed to parse never
 * lingers in the history entry either.
 */
function initialFragmentState(): PairState {
  const empty: PairState = {
    phase: "reading",
    code: null,
    claimId: null,
    expiresAt: null,
    pollInterval: PAIRING_POLL_MILLISECONDS,
    session: null,
  };
  if (typeof window === "undefined") return empty;
  const next = initialPairState(window.location.hash);
  if (window.location.hash !== "") {
    window.history.replaceState(null, "", window.location.pathname);
  }
  return next;
}

export function PairFlow({ lockup = null }: { lockup?: ReactNode }) {
  const t = useTranslations("hub");
  const defaultLabel = t("pairPage.defaultLabel");
  const [state, setState] = useState<PairState>(initialFragmentState);
  const [remaining, setRemaining] = useState<number | null>(null);
  /* Non-null means: show the paired screen under this label. Set either by a
     fresh approval or by finding a still valid pairing on a returning visit;
     never carries a token or a refresh credential, both of which live only
     as HttpOnly cookies from the moment either path succeeds. */
  const [pairedLabel, setPairedLabel] = useState<string | null>(null);
  const [slotKept, setSlotKept] = useState(false);
  const displayGeneration = useSyncExternalStore(subscribePhonePairing, phoneDisplayGeneration, () => null);
  const [checkingExisting, setCheckingExisting] = useState(() => state.phase !== "claiming");
  const attempt = useRef<{ proof: string; device: ClaimDevice; current: () => boolean } | null>(null);

  /* A retry waits on the same proof and deadline. Only a new scan or typed
     code enters claiming again. */
  useEffect(() => {
    if (state.phase !== "waiting") attempt.current = null;
    if (state.code === null || state.claimId !== null ||
      (state.phase !== "claiming" && state.phase !== "waiting")) return;
    const code = state.code;
    const deadline = state.expiresAt ?? Math.floor(Date.now() / 1_000) + PAIRING_TTL_SECONDS;
    let live = true;
    const claim = async () => {
      if (!attempt.current) {
        const current = phoneRequestGuard();
        const hash = await pairHash(navigator.userAgent);
        if (!live) return;
        attempt.current = {
          current,
          proof: newPairProof(),
          device: { ...pairDeviceMeta(browserMeta()), user_agent_hash: hash },
        };
      }
      if (!attempt.current.current() || Date.now() >= deadline * 1_000) {
        setState(pairStateAfterTimeout);
        return;
      }
      const response = await claimPairingCode(code, attempt.current.device, attempt.current.proof);
      if (!live) return;
      const next = pairStateAfterClaim(state, response.body, response.status);
      setState(next.phase === "waiting"
        ? { ...next, expiresAt: Math.min(next.expiresAt ?? deadline, deadline) }
        : next);
    };
    let timer: number | undefined;
    if (state.phase === "claiming") void claim();
    else timer = window.setTimeout(claim, state.pollInterval);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [state]);

  // A scan can navigate within the current document without remounting the page.
  useEffect(() => {
    const scan = () => {
      const next = initialFragmentState();
      if (next.phase !== "claiming") return;
      setPairedLabel(null);
      setCheckingExisting(false);
      setState(next);
    };
    window.addEventListener("hashchange", scan);
    return () => window.removeEventListener("hashchange", scan);
  }, []);

  // The installed icon also launches here for a signed in account. A browser
  // following the code link must still be able to enter a code.
  useEffect(() => {
    if (!checkingExisting || state.phase !== "noCode") return;
    const meta = readPhonePairMeta();
    if (!meta && runningInstalled() && storedAccountId()) {
      window.location.replace("/app");
      return;
    }
    // One read loop handles cookie recovery, retries and the explicit no_pair.
    setPairedLabel(meta?.label ?? defaultLabel);
    setCheckingExisting(false);
  }, [checkingExisting, state.phase, defaultLabel]);

  /* A lost confirmation retries the receipt alone. The credentials stay in cookies. */
  useEffect(() => {
    if (state.phase !== "waiting" || state.claimId === null || state.expiresAt === null) return;
    const claimId = state.claimId;
    const deadline = state.expiresAt * 1_000;
    let waiting = state;
    let live = true;
    const controller = new AbortController();
    const expire = window.setTimeout(() => {
      controller.abort();
      setState(pairStateAfterTimeout);
    }, Math.max(0, deadline - Date.now()));
    const wait = (signal: AbortSignal, delay: number) => new Promise<void>((resolve) => {
      const resume = () => {
        window.clearTimeout(timer);
        window.removeEventListener("online", resume);
        signal.removeEventListener("abort", resume);
        resolve();
      };
      const timer = window.setTimeout(resume, Math.min(delay, deadline - Date.now()));
      window.addEventListener("online", resume);
      signal.addEventListener("abort", resume);
    });
    // Keep refusals in the same serial request. Restarting serialPoll would poll immediately.
    const ask = async (receipt?: string, current = attempt.current?.current) => {
      while (live && pairShouldPoll(waiting) && (!current || current())) {
        if (!navigator.onLine) {
          await wait(controller.signal, deadline - Date.now());
          continue;
        }
        const { body, status } = await pollPairingClaim(claimId, attempt.current?.proof, receipt);
        if (!live || !pairShouldPoll(waiting) || (current && !current())) return null;
        const next = pairStateAfterPoll(waiting, body, status);
        if (next.phase !== "waiting" || next.pollInterval === PAIRING_POLL_MILLISECONDS) {
          return { next, body, status };
        }
        waiting = next;
        await wait(controller.signal, next.pollInterval);
      }
      return null;
    };
    const poll = serialPoll(async () => {
      const answer = await ask();
      if (!live) return;
      if (!answer) {
        setState(pairStateAfterTimeout);
        return;
      }
      const { next, body } = answer;
      if (next.phase !== "approved") {
        if (next.phase !== "waiting") setState(next);
        return;
      }
      const pair = phonePairOf(body);
      const label = pairDeviceMeta(browserMeta()).name;
      try {
        if (!pair) throw new Error("Invalid delivery");
        const confirm = body && typeof body === "object" &&
          "confirmation_required" in body && body.confirmation_required === true;
        // Keep only the copy owned by the session handoff.
        if (body && typeof body === "object") {
          if ("token" in body) body.token = "";
          if ("refresh_credential" in body) body.refresh_credential = "";
        }
        const saved = await establishPhoneSession(pair, label, {
          deadline,
          signal: controller.signal,
          wait(signal, offline) {
            if (offline) return wait(signal, deadline - Date.now());
            waiting = pairStateAfterRefusal(waiting);
            return wait(signal, waiting.pollInterval);
          },
          confirm: confirm ? async (current) => {
            const receipt = await pairHash(pair.token);
            pair.token = "";
            pair.refreshCredential = "";
            const result = await ask(receipt, current);
            return result?.status === 200 && result.body !== null && typeof result.body === "object" &&
              "status" in result.body && result.body.status === "delivered";
          } : undefined,
        });
        if (!live) return;
        if (Date.now() >= deadline) {
          setState(pairStateAfterTimeout);
          return;
        }
        if (!saved) throw new Error("Session unavailable");
        setState(next);
        setPairedLabel(label);
      } catch {
        if (live) setState((current) => ({ ...current, phase: "error" }));
      }
    }, PAIRING_POLL_MILLISECONDS);
    return () => {
      live = false;
      window.clearTimeout(expire);
      controller.abort();
      poll.stop();
    };
  }, [state]);

  /* The countdown under the code, so waiting has a visible end. */
  useEffect(() => {
    if (state.phase !== "waiting" || state.expiresAt === null) {
      setRemaining(null);
      return;
    }
    const expires = state.expiresAt;
    const tick = () => {
      const seconds = Math.max(0, Math.ceil(expires - Date.now() / 1_000));
      if (seconds === 0) setState(pairStateAfterTimeout);
      setRemaining(seconds);
    };
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [state.phase, state.expiresAt]);

  const storedLabel = state.phase === "noCode" && checkingExisting && displayGeneration != null
    ? readPhonePairMeta()?.label : undefined;
  if (pairedLabel !== null || storedLabel !== undefined) {
    return (
      <PairedPhone
        key={displayGeneration === null ? "replacing" : displayGeneration}
        label={readPhonePairMeta()?.label ?? pairedLabel ?? defaultLabel}
        t={t}
        lockup={lockup}
        onUnpaired={(freed) => {
          setSlotKept(freed === false);
          setPairedLabel(null);
          setRemaining(null);
          setCheckingExisting(false);
          setState(initialPairState(""));
        }}
      />
    );
  }

  /* Approved but the phone session is still being established: keep the
     reading card up rather than falling through to the error card. */
  if (checkingExisting || state.phase === "reading" || state.phase === "claiming" || state.phase === "approved") {
    return (
      <Card title={t("pairPage.setup.reading.title")} pairing>
        <p>{t("pairPage.setup.reading.body")}</p>
      </Card>
    );
  }

  if (state.phase !== "waiting") {
    return (
      <CodeEntry
        phase={state.phase}
        slotKept={slotKept}
        onCode={(code) => {
          setSlotKept(false);
          setState(initialPairState(`code=${code}`));
        }}
      />
    );
  }

  return (
    <div className="space-y-4">
      <Card title={t("pairPage.setup.waiting.title")} pairing>
        <p>{t("pairPage.setup.waiting.computer")}</p>
        {state.code !== null && <CodeReadout code={state.code} />}
        <p>
          {t("pairPage.setup.waiting.check")}
          {remaining !== null && remaining > 0 && (
            <> {t("pairPage.setup.waiting.expires", { seconds: remaining })}</>
          )}
        </p>
      </Card>
      <p className="text-center text-xs text-muted">{t("pairPage.setup.waiting.access")}</p>
    </div>
  );
}
