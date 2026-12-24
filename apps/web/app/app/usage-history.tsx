"use client";

import type { SupabaseClient } from "@supabase/supabase-js";
import Link from "next/link";
import { NextIntlClientProvider, useLocale, useMessages, useTranslations } from "next-intl";
import { useEffect, useId, useMemo, useState, type PointerEvent } from "react";
import { isLocale } from "@/i18n/locales";
import { localePath } from "@/i18n/routing";
import { browserTimeZone } from "@/lib/pro-notifications";
import { groupLatestSyncedUsage } from "@/lib/synced-usage";
import {
  historyDays,
  historyForecast,
  readUsageHistory,
  type HistoryAnswer,
  type HistoryData,
} from "@/lib/usage-history";
import de from "@/messages/de.json";
import en from "@/messages/en.json";
import es from "@/messages/es.json";
import ja from "@/messages/ja.json";
import ptBr from "@/messages/pt-BR.json";
import type { Snapshot } from "./engine/generated/core";
import { bandForPercent, providerMarkMarkup } from "./engine/generated/ui/provider-row";
import { snapshotsFromSyncedUsage } from "./live-usage";
import { Button, Panel, SkeletonRows } from "./pieces";
import { StartTrialButton } from "./trial";
import { useClaudeMeterCopy } from "./use-claude-meter-copy";
import { useProviderRows } from "./use-provider-rows";

/* These words travel with this screen and not with the page, which is near its
   size limit. The build keeps this one namespace of each catalog. */
const copies = {
  en: en.usageHistory, de: de.usageHistory, es: es.usageHistory, ja: ja.usageHistory, "pt-BR": ptBr.usageHistory,
};

const RANGES = [7, 30, 90] as const;

interface Props {
  client: SupabaseClient;
  now: string;
  /** The readings behind the bars, whose account names the charts repeat. */
  shown: readonly Snapshot[];
  /** Changes with every read of the bars, and asks for the history again. */
  revision: unknown;
  trialOffered: boolean;
  onStartTrial: () => void;
  onUnsupported: () => void;
}

export function UsageHistory(props: Props) {
  const locale = useLocale();
  const page = useMessages();
  const messages = useMemo(
    () => ({ ...page, usageHistory: copies[isLocale(locale) ? locale : "en"] }), [page, locale]);
  return (
    <NextIntlClientProvider locale={locale} messages={messages}>
      <HistoryScreen {...props} />
    </NextIntlClientProvider>
  );
}

/**
 * The series as readings of the bars' own kind, so the shared code picks the
 * names, the order and the meters, and a chart always matches its bar.
 *
 * An account that is on the bars keeps the name it has there. One that has
 * left takes the next free number.
 */
function asReadings(
  { series }: HistoryData, shown: readonly Snapshot[], now: string, fallbackLabel: (count: number) => string,
): Snapshot[] {
  const labels: Record<string, Map<string, string>> = {};
  for (const { provider, accountId, accountLabel } of shown) {
    if (accountId && accountLabel) (labels[provider] ??= new Map()).set(accountId, accountLabel);
  }
  const rows = series.map(({ provider, accountId, meter }) => {
    const names = labels[provider] ??= new Map<string, string>();
    if (!names.has(accountId)) {
      const taken = new Set(names.values());
      let count = 1;
      while (taken.has(fallbackLabel(count))) count += 1;
      names.set(accountId, fallbackLabel(count));
    }
    return {
      provider, account_id: accountId, window_id: meter, used_percent: 0,
      resets_at: null, observed_at: now, account_label: names.get(accountId),
    };
  });
  return snapshotsFromSyncedUsage(groupLatestSyncedUsage(rows), now, fallbackLabel);
}

function HistoryScreen({ client, now, shown, revision, trialOffered, onStartTrial, onUnsupported }: Props) {
  const t = useTranslations("usageHistory");
  const hub = useTranslations("hub");
  const locale = useLocale();
  const [answer, setAnswer] = useState<HistoryAnswer | null>(null);
  const [busy, setBusy] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [range, setRange] = useState<number>(30);

  /* The hub mounts one screen per account, so an answer that arrives after its
     account has left finds the flag down and is dropped. */
  useEffect(() => {
    let active = true;
    setBusy(true);
    void readUsageHistory(client).then((next) => {
      if (!active) return;
      setBusy(false);
      if (!next.ok && next.reason === "unsupported") onUnsupported();
      else setAnswer((held) => held?.ok && !next.ok && next.reason === "unavailable" ? held : next);
    });
    return () => { active = false; };
  }, [client, revision, attempt, onUnsupported]);

  const failure = answer === null || answer.ok ? null : answer.reason;
  // Nothing was ever collected, so there is no range to choose from yet.
  const empty = answer?.ok && answer.value.since === null && answer.value.series.length === 0;
  return (
    <Panel title={t("title")} description={answer?.ok && !empty ? t("lead") : undefined}>
      {answer === null && <>
        <p role="status" className="sr-only">{t("loading")}</p>
        <SkeletonRows count={2} />
      </>}
      {empty && <p role="status" className="ol-history-note">{t("firstReadings")}</p>}
      {answer?.ok && !empty && <>
        <div className="ol-theme-choice ol-history-range" role="group" aria-label={t("range")}>
          {RANGES.map((count) => (
            <button
              key={count}
              type="button"
              className="focus-ring"
              data-selected={range === count ? "" : undefined}
              aria-pressed={range === count}
              onClick={() => setRange(count)}
            >
              {t("days", { count })}
            </button>
          ))}
        </div>
        <Charts data={answer.value} range={range} now={now} shown={shown} />
      </>}
      {failure === "notOnPlan" && (
        <div className="ol-history-note">
          <p>{t("plan")}</p>
          {trialOffered ? <StartTrialButton onStart={onStartTrial} /> : (
            <Link className="ol-menu-link focus-ring" href={localePath(isLocale(locale) ? locale : "en", "/pro")}>
              {hub("alerts.pro")}
            </Link>
          )}
        </div>
      )}
      {failure === "switchedOff" && <p role="status" className="ol-history-note">{hub("cloud.disabled")}</p>}
      {failure === "signedOut" && <p role="status" className="ol-history-note">{t("signIn")}</p>}
      {failure === "unavailable" && (
        <div role="status" className="ol-sync-failed">
          <p>{t("unavailable")}</p>
          <Button tone="ghost" onClick={() => setAttempt((count) => count + 1)} disabled={busy} className="flex-none">
            {hub("syncFailed.retry")}
          </Button>
        </div>
      )}
    </Panel>
  );
}

function Charts({ data, range, now, shown }: { data: HistoryData; range: number; now: string; shown: readonly Snapshot[] }) {
  const t = useTranslations("usageHistory");
  const hub = useTranslations("hub");
  const locale = useLocale();
  const readings = useMemo(
    () => asReadings(data, shown, now, (count) => hub("accountFallback", { count })), [data, shown, now, hub]);
  const rows = useProviderRows(readings, now, useClaudeMeterCopy(), {});
  const days = historyDays(data, range, now);

  const forecastLine = (full: number | "lasts" | null) => {
    if (full === null) return null;
    if (full === "lasts") return t("lasts");
    // A weekday alone names one day only inside the coming week.
    const near = full - Date.parse(now) < 6 * 86_400_000;
    const at = (options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(locale, { ...options, timeZone: browserTimeZone() }).format(full);
    return t("full", {
      // Portuguese writes "sexta-feira" and says "sexta". Copy here has no dashes.
      day: at({ weekday: "long", ...(near ? {} : { month: "long", day: "numeric" }) }).replace("-feira", ""),
      time: at({ timeStyle: "short" }),
    });
  };

  const accounts = rows.flatMap((row) => {
    const meters = row.windows.flatMap(({ key, label }) => {
      const series = data.series.find((one) =>
        one.provider === row.provider && one.accountId === row.accountId && one.meter === key);
      return series && days.some((day) => series.points.has(day)) ? [{ key, label, series }] : [];
    });
    return meters.length === 0 ? [] : [{ row, meters }];
  });

  const since = data.since === null ? null : new Date(data.since);
  // Said where it explains an empty stretch: nothing drawn, or a start inside these days.
  const explains = since !== null && (accounts.length === 0 ||
    since.toLocaleDateString("sv-SE", { timeZone: data.timeZone }) > days[0]);

  return (
    <div className="ol-history">
      {accounts.length === 0 && <p role="status">{t("empty")}</p>}
      {explains && <p>{t("since", { date: since.toLocaleDateString(locale, { dateStyle: "long", timeZone: data.timeZone }) })}</p>}
      {data.timeZone !== browserTimeZone() && <p>{t("utc")}</p>}
      {accounts.map(({ row, meters }) => {
        // Two accounts on the bars need names here too, even when only one has history.
        const several = row.showAccountLabel ||
          new Set(shown.filter((one) => one.provider === row.provider).map((one) => one.accountId)).size > 1;
        const name = several ? `${row.providerLabel} ${row.accountLabel}` : row.providerLabel;
        return (
          <section key={row.key}>
            <h3>
              <span
                aria-hidden="true"
                className="ol-provider-mark"
                data-provider={row.provider}
                dangerouslySetInnerHTML={{ __html: providerMarkMarkup(row.provider) }}
              />
              {row.providerLabel}
              {several && <span className="ol-history-account">{row.accountLabel}</span>}
            </h3>
            <div className="ol-history-grid">
              {meters.map(({ key, label, series }) => (
                <MeterChart
                  key={key}
                  title={label}
                  name={`${name} ${label}`}
                  days={days}
                  points={series.points}
                  forecast={forecastLine(historyForecast(series, now))}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** One meter: a column for each day that has a reading, and nothing for a day that has none. */
function MeterChart({ title, name, days, points, forecast }: {
  title: string;
  name: string;
  days: readonly string[];
  points: ReadonlyMap<string, number>;
  forecast: string | null;
}) {
  const t = useTranslations("usageHistory");
  const labels = useTranslations("desktopReadings");
  const locale = useLocale();
  const heading = useId();
  const [picked, setPicked] = useState<string | null>(null);

  // The bars never write more than one hundred percent, so nothing here does.
  const bars = days.flatMap((day, index) => {
    const value = points.get(day);
    return value === undefined ? [] : [{ day, index, value: Math.min(100, value) }];
  });
  const percent = (value: number) => new Intl.NumberFormat(locale, { style: "percent" }).format(value / 100);
  // These are calendar dates and not moments, so they are read back in UTC.
  const date = (day: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(new Date(day));
  const short = (day: string) => date(day, { month: "short", day: "numeric" });

  const highest = bars.reduce((best, bar) => bar.value >= best.value ? bar : best);
  const day = picked !== null && days.includes(picked) ? picked : bars[bars.length - 1].day;
  const read = bars.find((bar) => bar.day === day);
  const slot = 100 / days.length;
  const width = Math.min(slot * 0.72, 3.6);

  const pick = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const index = Math.floor((event.clientX - box.left) / box.width * days.length);
    setPicked(days[Math.min(days.length - 1, Math.max(0, index))]);
  };

  return (
    <figure aria-labelledby={heading}>
      <div className="ol-history-head">
        <h4 id={heading}>{title}</h4>
        <p><span>{short(day)}</span> <strong>{read ? percent(read.value) : labels("noReading")}</strong></p>
      </div>
      <div className="ol-history-plot">
        <div aria-hidden="true" className="ol-history-scale"><span>{percent(100)}</span><span>{percent(0)}</span></div>
        <svg
          role="img"
          aria-label={t("chart", { meter: name, count: days.length })}
          onPointerMove={pick}
          onPointerDown={pick}
          // A finger leaves when it lifts, and the day it chose should stay.
          onPointerLeave={(event) => { if (event.pointerType === "mouse") setPicked(null); }}
        >
          {picked === day && <rect className="ol-history-slot" x={`${days.indexOf(day) * slot}%`} width={`${slot}%`} height="100%" />}
          <line x1="0" x2="100%" y1="50%" y2="50%" />
          {bars.map((bar) => (
            /* Taller than its value on purpose: the edge of the drawing cuts the
               foot square. Two percent is the least a day at zero is drawn, or
               it would look like a day with no reading. */
            <rect
              key={bar.day}
              data-day={bar.day}
              data-band={bandForPercent(bar.value)}
              x={`${(bar.index + 0.5) * slot - width / 2}%`}
              y={`${100 - Math.max(2, bar.value)}%`}
              width={`${width}%`}
              height="110%"
              rx="2"
            />
          ))}
        </svg>
        <div aria-hidden="true" className="ol-history-ends"><span>{short(days[0])}</span><span>{short(days[days.length - 1])}</span></div>
      </div>
      <figcaption>{t("highest", { value: percent(highest.value), day: date(highest.day, { month: "long", day: "numeric" }) })}</figcaption>
      {forecast !== null && <p className="ol-history-forecast">{forecast}</p>}
      <details>
        <summary className="focus-ring">{t("table")}<span className="sr-only">{`: ${name}`}</span></summary>
        <div role="region" aria-label={name} tabIndex={0} className="focus-ring">
          <table>
            <thead><tr><th scope="col">{t("day")}</th><th scope="col">{t("value")}</th></tr></thead>
            <tbody>
              {bars.map((bar) => (
                <tr key={bar.day}>
                  <th scope="row">{date(bar.day, { weekday: "short", month: "short", day: "numeric" })}</th>
                  <td>{percent(bar.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
