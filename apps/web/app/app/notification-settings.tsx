"use client";

import type { Session, SupabaseClient } from "@supabase/supabase-js";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { StartTrialButton } from "./trial";
import { Switch } from "@/components/ui";
import { isLocale } from "@/i18n/locales";
import { localePath } from "@/i18n/routing";
import { detectInstallPath } from "./install";
import { runningInstalled } from "@/lib/installed";
import {
  PRO_ALERT_THRESHOLDS,
  browserTimeZone,
  disablePhonePush,
  phonePreferences,
  pushCapability,
  pushPublicKey,
  registerProPush,
  repairPhonePush,
  subscribeBrowserPush,
  saveProAlertPreference,
  settlePushZone,
  type ProAlertChannel,
  type ProAlertFailure,
  type ProAlertPreference,
} from "@/lib/pro-notifications";

import type { AlertScope } from "./notification-bell";

type LoadState = "loading" | "ready" | ProAlertFailure;

function emptyPreference(channel: ProAlertChannel): ProAlertPreference {
  return {
    channel,
    enabled: false,
    // Unknown until the server stores one, and then never guessed at on screen.
    timeZone: "",
    quietStart: "22:00",
    quietEnd: "07:00",
    snoozedUntil: null,
    digestEnabled: false,
    detailConsentVersion: null,
    channelEpoch: 0,
  };
}

export function NotificationSettings({
  client, session, scopes, onInstall, trialOffered, onStartTrial, onClose, refreshKeys, revision, retry,
}: {
  client: SupabaseClient;
  session: Session;
  onInstall: (returnFocus?: HTMLElement) => void;
  scopes: readonly AlertScope[];
  /** Whether this account has never had a trial, decided by the hub. */
  trialOffered?: boolean;
  onStartTrial?: () => void;
  onClose: () => void;
  refreshKeys: { current: boolean };
  revision: number;
  retry: () => void;
}) {
  const t = useTranslations("hub");
  const locale = useLocale();
  const [endpoint, setEndpoint] = useState<string>();
  const [denied, setDenied] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [preferences, setPreferences] = useState<ProAlertPreference[]>([]);
  const confirmedPreferences = useRef<ProAlertPreference[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const watched = useMemo(() => {
    const unique = new Set<string>();
    for (const scope of scopes) unique.add(`${scope.provider}${scope.meter}`);
    return unique.size;
  }, [scopes]);

  useEffect(() => {
    let active = true;
    setLoadState("loading");
    setMessage("");
    setDenied(false);
    const rotated = refreshKeys.current;
    refreshKeys.current = false;
    void repairPhonePush(client, session, rotated).then(async () => {
      if (!active) return;
      const { result, endpoint } = await phonePreferences(client, session);
      if (!active) return;
      if (!result.ok) {
        setLoadState(result.reason);
        return;
      }
      const byChannel = new Map(result.value.preferences.map((row) => [row.channel, row]));
      const pushRow = byChannel.get("push") ?? emptyPreference("push");
      const rows = [
        await settlePushZone(client, { ...pushRow, enabled: pushRow.enabled && result.value.pushRegistered }),
        byChannel.get("email") ?? emptyPreference("email"),
      ];
      if (!active) return;
      setEndpoint(endpoint);
      confirmedPreferences.current = rows;
      setPreferences(rows);
      setLoadState("ready");
    }).catch(() => { if (active) setLoadState("unavailable"); });
    return () => { active = false; };
  }, [client, session, revision, refreshKeys]);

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
      timeZone: browserTimeZone(),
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
      onClose();
      onInstall();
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
      const stored = await phonePreferences(client, session);
      const row = stored.result.ok && stored.result.value.preferences.find(({ channel }) => channel === "push");
      confirm(row ? await settlePushZone(client, row) : { ...preference, enabled: true });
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
    <>
      {loadState === "loading" && <p role="status">{t("alerts.loading")}</p>}
      {loadState === "featureRequired" && (
        <>
          <p>{t("alertsGate.pro")}</p>
          {trialOffered && onStartTrial !== undefined ? (
            <StartTrialButton onStart={() => { onClose(); onStartTrial(); }} />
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
          <button type="button" className="focus-ring mt-2" onClick={retry}>
            {t("trial.error.retry")}
          </button>
        </div>
      )}

      {loadState === "ready" && (
        <div className="ol-notification-settings" aria-busy={busy}>
          <p>{t("alerts.thresholds", { levels: PRO_ALERT_THRESHOLDS.map(n => (n / 100).toLocaleString(locale, { style: "percent" })).join(", ") })}</p>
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
                  {preference.timeZone !== "" && <p>{t("alerts.zone", { zone: preference.timeZone.replaceAll("_", " ") })}</p>}
                </div>
              )}
              {preference.channel === "email" && (
                <>
                  <Switch
                    label={t("alerts.detail")}
                    checked={preference.detailConsentVersion !== null}
                    disabled={busy}
                    onChange={(on) => void save({ ...preference, detailConsentVersion: on ? "alert_email_detail_v1" : null })}
                  />
                  <p>{t("alerts.detailNote")}</p>
                </>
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
    </>
  );
}
