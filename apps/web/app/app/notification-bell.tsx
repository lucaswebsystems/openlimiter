"use client";

import type { Session, SupabaseClient } from "@supabase/supabase-js";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { StartTrialButton } from "./trial";
import { Switch } from "@/components/ui";
import { isLocale } from "@/i18n/locales";
import { localePath } from "@/i18n/routing";
import { detectInstallPath, runningInstalled } from "./install";
import {
  PRO_ALERT_THRESHOLDS,
  disablePhonePush,
  phonePreferences,
  pushCapability,
  pushPublicKey,
  registerProPush,
  repairPhonePush,
  subscribeBrowserPush,
  saveProAlertPreference,
  type ProAlertChannel,
  type ProAlertFailure,
  type ProAlertPreference,
} from "@/lib/pro-notifications";

export interface AlertScope {
  provider: string;
  meter: string;
  label: string;
}

type LoadState = "idle" | "loading" | "ready" | ProAlertFailure;

function BellGlyph() {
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
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
      <path d="M10 21h4" />
    </svg>
  );
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function emptyPreference(channel: ProAlertChannel): ProAlertPreference {
  return {
    channel,
    enabled: false,
    timeZone: "UTC",
    quietStart: "22:00",
    quietEnd: "07:00",
    snoozedUntil: null,
    digestEnabled: false,
    detailConsentVersion: null,
    channelEpoch: 0,
  };
}

export function NotificationBell({
  client,
  session,
  onInstall,
  scopes,
  trialOffered = false,
  onStartTrial,
}: {
  client: SupabaseClient;
  session: Session;
  onInstall: (returnFocus?: HTMLElement) => void;
  scopes: readonly AlertScope[];
  /** Whether this account has never had a trial, decided by the hub. */
  trialOffered?: boolean;
  onStartTrial?: () => void;
}) {
  const t = useTranslations("hub");
  const locale = useLocale();
  const [revision, setRevision] = useState(0);
  const rotated = useRef(false);
  const [endpoint, setEndpoint] = useState<string>();
  const [denied, setDenied] = useState(false);
  const [open, setOpen] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>("idle");
  const [preferences, setPreferences] = useState<ProAlertPreference[]>([]);
  const confirmedPreferences = useRef<ProAlertPreference[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const wrap = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLElement | null>(null);

  const watched = useMemo(() => {
    const unique = new Set<string>();
    for (const scope of scopes) unique.add(`${scope.provider}${scope.meter}`);
    return unique.size;
  }, [scopes]);

  useEffect(() => {
    if (!open) return undefined;
    const node = panel.current;
    const triggerNode = trigger.current;
    node?.focus();
    const closeOnKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        return;
      }
      if (event.key !== "Tab" || node === null) return;
      const focusable = [...node.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === node)) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    const closeOnPointer = (event: MouseEvent) => {
      if (wrap.current !== null && !wrap.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", closeOnKey);
    document.addEventListener("mousedown", closeOnPointer);
    return () => {
      document.removeEventListener("keydown", closeOnKey);
      document.removeEventListener("mousedown", closeOnPointer);
      triggerNode?.focus();
    };
  }, [open]);

  useEffect(() => {
    const changed = (event: MessageEvent) => {
      if (event.data?.type !== "pushsubscriptionchange") return;
      rotated.current = true;
      setRevision((n) => n + 1);
    };
    navigator.serviceWorker?.addEventListener("message", changed);
    return () => navigator.serviceWorker?.removeEventListener("message", changed);
  }, []);

  useEffect(() => {
    let active = true;
    if (open) {
      setLoadState("loading");
      setMessage("");
      setDenied(false);
    }
    const refreshKeys = rotated.current;
    rotated.current = false;
    void repairPhonePush(client, session, refreshKeys).then(async () => {
      if (!active || !open) return;
      const { result, endpoint } = await phonePreferences(client, session);
      if (!active) return;
      if (!result.ok) {
        setLoadState(result.reason);
        return;
      }
      const byChannel = new Map(result.value.preferences.map((row) => [row.channel, row]));
      const pushRow = byChannel.get("push") ?? emptyPreference("push");
      const rows = [
        { ...pushRow, enabled: pushRow.enabled && result.value.pushRegistered },
        byChannel.get("email") ?? emptyPreference("email"),
      ];
      setEndpoint(endpoint);
      confirmedPreferences.current = rows;
      setPreferences(rows);
      setLoadState("ready");
    }).catch(() => { if (active && open) setLoadState("unavailable"); });
    return () => { active = false; };
  }, [client, session, open, revision]);

  function confirm(next: ProAlertPreference) {
    const rows = confirmedPreferences.current.map((row) => row.channel === next.channel ? next : row);
    confirmedPreferences.current = rows;
    setPreferences(rows);
    setMessage(t("alerts.saved"));
  }

  function failed(reason: ProAlertFailure) {
    setPreferences(confirmedPreferences.current);
    if (reason === "featureRequired" || reason === "unauthenticated") setLoadState(reason);
    else setMessage(t(reason === "deviceLimit" ? "alerts.deviceLimit" : "alerts.saveFailed"));
  }

  async function save(next: ProAlertPreference) {
    setBusy(true);
    setMessage("");
    const result = await saveProAlertPreference(client, {
      channel: next.channel,
      enabled: next.enabled,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      quietStart: next.quietStart,
      quietEnd: next.quietEnd,
      snoozedUntil: next.snoozedUntil,
      digestEnabled: next.channel === "email" && next.digestEnabled,
      detailConsent: next.channel === "email" && next.detailConsentVersion !== null,
    });
    if (result.ok) confirm(result.value);
    else failed(result.reason);
    setBusy(false);
  }

  const path = loadState === "ready" && detectInstallPath(navigator.userAgent, false, runningInstalled());
  const install = path === "ios" || path === "inAppBrowser";
  const blocked = denied || pushCapability() === "permission_denied";
  const unsupported = pushCapability() === "unsupported" || !pushPublicKey();

  async function togglePhone(preference: ProAlertPreference) {
    if (install) {
      setOpen(false);
      onInstall(trigger.current ?? undefined);
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      if (preference.enabled && endpoint) {
        const result = await disablePhonePush(client, session, endpoint);
        if (!result.ok) return failed(result.reason);
        setEndpoint(undefined);
        confirm({ ...preference, enabled: false });
        return;
      }
      const push = await subscribeBrowserPush();
      if (push.state === "denied") return setDenied(true);
      if (push.state !== "granted") return failed("unavailable");
      const result = await registerProPush(client, push.subscription, session, push.created);
      if (!result.ok) return failed(result.reason);
      setEndpoint(push.subscription.endpoint);
      confirm({ ...preference, enabled: true });
    } finally {
      setBusy(false);
    }
  }

  function update(channel: ProAlertChannel, patch: Partial<ProAlertPreference>) {
    setPreferences((current) =>
      current.map((row) => (row.channel === channel ? { ...row, ...patch } : row)),
    );
  }

  return (
    <div ref={wrap} className="ol-notification-wrap">
      <button
        type="button"
        ref={trigger}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t("alerts.open")}
        title={t("alerts.open")}
        onClick={() => setOpen((current) => !current)}
        className="ol-icon-control ol-tap focus-ring"
      >
        <BellGlyph />
      </button>

      {open && (
        <section
          ref={panel}
          className="ol-menu ol-notification-popover"
          role="dialog"
          aria-modal="true"
          aria-label={t("alerts.title")}
          tabIndex={-1}
        >
          <div className="ol-notification-heading">
            <strong>{t("alerts.title")}</strong>
            <button type="button" className="focus-ring" onClick={() => setOpen(false)}>
              {t("providers.close")}
            </button>
          </div>
          {loadState === "loading" && <p role="status">{t("alerts.loading")}</p>}
          {loadState === "featureRequired" && (
            <>
              <p>{t("alertsGate.pro")}</p>
              {trialOffered && onStartTrial !== undefined ? (
                <StartTrialButton onStart={() => { setOpen(false); onStartTrial(); }} />
              ) : (
                <Link className="ol-menu-link focus-ring" href={localePath(isLocale(locale) ? locale : "en", "/pro")}>
                  {t("alerts.pro")}
                </Link>
              )}
            </>
          )}
          {loadState === "unauthenticated" && <p role="alert">{t("alerts.signIn")}</p>}
          {(loadState === "unavailable" || loadState === "rateLimited" || loadState === "alreadySubscribed" || loadState === "deviceLimit") && (
            <div>
              <p role="alert">{t("alerts.unavailable")}</p>
              <button type="button" className="focus-ring mt-2" onClick={() => setRevision((n) => n + 1)}>
                {t("trial.error.retry")}
              </button>
            </div>
          )}

          {loadState === "ready" && (
            <div className="ol-notification-settings" aria-busy={busy}>
              <p>{t("alerts.thresholds", { levels: PRO_ALERT_THRESHOLDS.map((n) => n + "%").join(", ") })}</p>
              {watched > 0 && <p>{t("alerts.watched", { count: watched })}</p>}
              {preferences.map((preference) => (
                <div key={preference.channel}>
                  {preference.channel === "push" ? (
                    <>
                      <Switch
                        label={t("alerts.phone")}
                        checked={preference.enabled}
                        disabled={busy || (!preference.enabled && !install && (blocked || unsupported))}
                        onChange={() => void togglePhone(preference)}
                      />
                      <p role="status">{install ? t("alerts.install") : blocked ? t("alerts.denied")
                        : unsupported ? t("alerts.unsupported") : t("alerts.private")}</p>
                    </>
                  ) : (
                    <Switch
                      label={t("alerts.email")}
                      checked={preference.enabled}
                      disabled={busy}
                      onChange={(enabled) => void save({ ...preference, enabled })}
                    />
                  )}
                  {preference.enabled && (
                    <div className="ol-notification-times">
                      {(["quietStart", "quietEnd"] as const).map((field) => (
                        <label key={field}>
                          {field === "quietStart" ? t("alerts.from") : t("alerts.until")}
                          <input
                            type="time"
                            value={preference[field]}
                            disabled={busy}
                            onChange={(event) => update(preference.channel, { [field]: event.target.value })}
                            onBlur={() => {
                              if (confirmedPreferences.current.find((row) => row.channel === preference.channel)?.[field] !== preference[field]) {
                                void save(preference);
                              }
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  )}
                  {preference.channel === "email" && preference.enabled && (
                    <Switch
                      label={t("alerts.digest")}
                      checked={preference.digestEnabled}
                      disabled={busy}
                      onChange={(digestEnabled) => void save({ ...preference, digestEnabled })}
                    />
                  )}
                </div>
              ))}
              <p role="status">{busy ? t("alerts.saving") : message}</p>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
