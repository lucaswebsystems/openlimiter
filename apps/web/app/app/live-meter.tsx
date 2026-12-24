"use client";

import { useEffect, useMemo, useState } from "react";
import {
  bandForPercent,
  headroomTone,
  type HeadroomTone,
  type QuotaBand,
  type Snapshot,
} from "./engine";
import { meterTitle, providerTitle } from "./use-provider-rows";
import { useClaudeMeterCopy } from "./use-claude-meter-copy";
import { ProviderMark } from "./marks";
import { useLocale, useTranslations } from "next-intl";

export interface LiveMeterProps {
  snapshots: readonly Snapshot[];
  now: string | null;
  demo?: boolean;
}

/** The tightest window leads: the one a person is closest to running out of. */
export function featuredSnapshotOf(snapshots: readonly Snapshot[]): Snapshot | null {
  const withPercent = snapshots.filter(
    (s) =>
      s.unit === "PERCENT" &&
      typeof s.value === "number" &&
      Number.isFinite(s.value) &&
      s.value >= 0 &&
      s.value <= 100,
  );
  if (withPercent.length === 0) return null;
  return withPercent.reduce((top, s) => ((s.value as number) > (top.value as number) ? s : top));
}

export function CheckmarkShieldIcon({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={className} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 1.5 2.5 3.8v4.5c0 3.6 2.4 5.9 5.5 6.7 3.1-.8 5.5-3.1 5.5-6.7V3.8L8 1.5Z" />
      <path d="m5.5 8 1.8 1.8 3.5-3.5" />
    </svg>
  );
}

export function WarningTriangleIcon({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={className} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2.2 1.5 13.5h13L8 2.2Z" />
      <path d="M8 6.5v3M8 11.5v.5" />
    </svg>
  );
}

export function AlertDiamondIcon({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={className} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 1.5 14.5 8 8 14.5 1.5 8 8 1.5Z" />
      <path d="M8 5.5v3.2M8 11v.5" />
    </svg>
  );
}

export function OctagonExclamationIcon({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={className} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 1.5h6l3.5 3.5v6L11 14.5H5L1.5 11V5L5 1.5Z" />
      <path d="M8 5v3.8M8 11.2v.5" />
    </svg>
  );
}

export function DisconnectedCircleIcon({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={className} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6" strokeDasharray="3 3" />
      <path d="m4.5 4.5 7 7" />
    </svg>
  );
}

function ClockGlyph({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={className} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.5v3.8l2.5 1.5" />
    </svg>
  );
}

/**
 * How one band is drawn, and nothing about where the band came from.
 *
 * The scale itself belongs to packages/ui, where bandForPercent and
 * headroomTone define it once for the tray, the command line and this page.
 * This table is only the presentation of a band that has already been decided
 * elsewhere, which is what keeps a hero and the rows beneath it from
 * disagreeing about which colour eighty percent is.
 */
const BAND_PRESENTATION: Record<
  QuotaBand,
  {
    fillVar: string;
    labelVar: string;
    subtleVar: string;
    Icon: (props: { className?: string }) => React.JSX.Element;
  }
> = {
  green: {
    fillVar: "var(--ol-band-green-fill)",
    labelVar: "var(--ol-band-green-label)",
    subtleVar: "var(--ol-band-green-subtle)",
    Icon: CheckmarkShieldIcon,
  },
  yellow: {
    fillVar: "var(--ol-band-yellow-fill)",
    labelVar: "var(--ol-band-yellow-label)",
    subtleVar: "var(--ol-band-yellow-subtle)",
    Icon: WarningTriangleIcon,
  },
  orange: {
    fillVar: "var(--ol-band-orange-fill)",
    labelVar: "var(--ol-band-orange-label)",
    subtleVar: "var(--ol-band-orange-subtle)",
    Icon: AlertDiamondIcon,
  },
  red: {
    fillVar: "var(--ol-band-red-fill)",
    labelVar: "var(--ol-band-red-label)",
    subtleVar: "var(--ol-band-red-subtle)",
    Icon: OctagonExclamationIcon,
  },
  stale: {
    fillVar: "var(--ol-band-stale-fill)",
    labelVar: "var(--ol-band-stale-label)",
    subtleVar: "var(--ol-band-stale-subtle)",
    Icon: DisconnectedCircleIcon,
  },
};

/**
 * The band and the tone for one reading, from the shared engine.
 *
 * `band` is the colour, in the five value vocabulary window lines carry as
 * data-band. `tone` is the headroom vocabulary the usage hero carries as
 * data-tone, and a reading nobody can trust has no headroom to claim, so it is
 * none rather than a fifth tone this page invented.
 */
export function getBandDetails(usedPercent: number | null, isStale: boolean) {
  const unknown = isStale || usedPercent === null;
  const band: QuotaBand = unknown ? "stale" : bandForPercent(usedPercent);
  const tone: HeadroomTone = unknown ? "none" : headroomTone(usedPercent);
  return {
    band,
    tone,
    ...BAND_PRESENTATION[band],
  };
}

function formatTickingCountdown(resetAt: string | null | undefined, currentMillis: number): string | null {
  if (!resetAt) return null;
  const target = Date.parse(resetAt);
  if (Number.isNaN(target)) return null;
  const diffSec = Math.max(0, Math.floor((target - currentMillis) / 1000));
  if (diffSec <= 0) return null;

  const hours = Math.floor(diffSec / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  const seconds = diffSec % 60;

  const pad = (n: number) => n.toString().padStart(2, "0");

  return (hours > 0 ? [hours, minutes, seconds] : [minutes, seconds]).map(pad).join(":");
}

export function LiveMeter({ snapshots, now }: LiveMeterProps) {
  const readingsT = useTranslations("hub");
  const labels = useTranslations("desktopReadings");
  const locale = useLocale();
  const claudeMeterCopy = useClaudeMeterCopy();
  const [tickerMillis, setTickerMillis] = useState<number>(() => {
    const supplied = now === null ? Number.NaN : Date.parse(now);
    return Number.isFinite(supplied) ? supplied : Date.now();
  });

  useEffect(() => {
    const interval = window.setInterval(() => {
      setTickerMillis(Date.now());
    }, 1000);
    return () => window.clearInterval(interval);
  }, []);

  const featuredSnapshot = useMemo(() => featuredSnapshotOf(snapshots), [snapshots]);

  if (featuredSnapshot === null) return null;

  const usedPercent = featuredSnapshot.value;
  const expiresAt = typeof featuredSnapshot.expiresAt === "string"
    ? Date.parse(featuredSnapshot.expiresAt)
    : Number.NaN;
  const isStale = !Number.isFinite(expiresAt) || expiresAt < tickerMillis;

  const bandInfo = getBandDetails(usedPercent, isStale);
  const headroomPercent = Math.max(0, Math.trunc(100 - usedPercent));
  const countdownText = formatTickingCountdown(featuredSnapshot.resetAt, tickerMillis);
  const ageMinutes = Math.floor((tickerMillis - Date.parse(featuredSnapshot.observedAt)) / 60_000);
  const updatedLabel = !Number.isFinite(ageMinutes) || ageMinutes < 5
    ? null
    : ageMinutes < 60
      ? readingsT("updatedMinutes", { count: ageMinutes })
      : ageMinutes < 1_440
        ? readingsT("updatedHours", { count: Math.floor(ageMinutes / 60) })
        : readingsT("updatedDays", { count: Math.floor(ageMinutes / 1_440) });

  const provider = providerTitle(featuredSnapshot.provider, readingsT);
  const percent = (n: number) => (Math.trunc(n) / 100).toLocaleString(locale, { style: "percent" });
  const status = isStale ? readingsT("cloud.stale") : labels("usedValue", { value: percent(usedPercent) });

  const windowTitle =
    featuredSnapshot.meter && featuredSnapshot.meter !== "default"
      ? meterTitle(featuredSnapshot.meter, featuredSnapshot.provider, claudeMeterCopy, readingsT)
      : readingsT("claudeCurrentSession");

  /* SVG Ring properties */
  const radius = 28;
  const circumference = 2 * Math.PI * radius; // ~175.93
  const strokeDashoffset = circumference -
    (Math.min(100, Math.max(0, usedPercent)) / 100) * circumference;

  return (
    <section
      aria-label={readingsT("grid.label")}
      className="ol-live-meter-card elev-1 relative overflow-hidden rounded-2xl border border-hairline bg-surface p-5 sm:p-6"
    >
      <span aria-hidden="true" className="hairline-sheen" />

      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-hairline">
        <div className="flex items-center gap-3 min-w-0">
          <span className="ol-provider-mark flex-none" data-provider={featuredSnapshot.provider}>
            <ProviderMark provider={featuredSnapshot.provider} label={provider} />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="ol-live-pulse-dot" aria-hidden="true" />
              <strong className="heading-face text-sm text-heading font-semibold">
                {provider}
              </strong>
            </div>
            <p className="text-xs text-muted mt-0.5">{windowTitle}</p>
          </div>
        </div>

        {/* Semantic Status Badge */}
        <div
          className="ol-band-badge inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold font-mono tracking-wider tabular-nums"
          style={{
            backgroundColor: bandInfo.subtleVar,
            color: bandInfo.labelVar,
            border: `1px solid ${bandInfo.fillVar}`,
          }}
        >
          <bandInfo.Icon className="h-3.5 w-3.5 flex-none" />
          <span>{status}</span>
        </div>
      </div>

      {/* Dual Meter Presentation: Animated Ring + Expansive Bar */}
      <div className="py-5 flex flex-col sm:flex-row items-center gap-5 sm:gap-6">
        {/* Animated Circular Ring Gauge */}
        <div className="relative flex-none flex items-center justify-center">
          <svg
            className="h-20 w-20 -rotate-90 transform"
            viewBox="0 0 72 72"
            aria-hidden="true"
          >
            {/* Background Track Circle */}
            <circle
              cx="36"
              cy="36"
              r={radius}
              stroke="var(--ol-track)"
              strokeWidth="5.5"
              fill="none"
            />
            {/* Animated Value Arc */}
            <circle
              cx="36"
              cy="36"
              r={radius}
              stroke={isStale ? "var(--ol-band-stale-fill)" : bandInfo.fillVar}
              strokeWidth="5.5"
              strokeDasharray={circumference}
              strokeDashoffset={strokeDashoffset}
              strokeLinecap="round"
              fill="none"
              className="ol-ring-progress"
              opacity={isStale ? "var(--ol-band-stale-opacity)" : 1}
            />
          </svg>
          {/* Centered Readout / Status Icon */}
          <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none">
            <span
              className="font-mono text-sm font-bold tracking-tight tabular-nums"
              style={{ color: bandInfo.labelVar, opacity: isStale ? "var(--ol-band-stale-opacity)" : 1 }}
            >
              {percent(usedPercent)}
            </span>
          </div>
        </div>

        {/* Expansive Progress Bar Track */}
        <div className="flex-1 w-full flex flex-col justify-center gap-2">
          <div
            className="ol-live-meter-bar-track relative w-full h-4 rounded-full bg-track overflow-hidden"
            data-tone={bandInfo.tone}
            data-state={isStale ? "stale" : "fresh"}
          >
            <div
              className="ol-live-meter-bar-fill h-full rounded-full"
              style={{
                width: `${Math.min(100, Math.max(0, usedPercent))}%`,
                background: isStale ? "var(--ol-band-stale-fill)" : bandInfo.fillVar,
                opacity: isStale ? "var(--ol-band-stale-opacity)" : 1,
              }}
            />
          </div>

          {/* Dual Sub-text telemetry */}
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted font-mono tabular-nums">
            <span>
              {status}{" "}
              {!isStale && readingsT("meters.free", { value: percent(headroomPercent) })}
            </span>
            {updatedLabel !== null && <span>{updatedLabel}</span>}
            {countdownText !== null && (
              <span className="flex items-center gap-1.5 font-medium text-heading">
                <ClockGlyph className="h-3.5 w-3.5 text-muted flex-none" />
                <span>{labels("resetsInValue", { time: countdownText })}</span>
              </span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
