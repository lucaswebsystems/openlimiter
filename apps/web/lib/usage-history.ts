import type { SupabaseClient } from "@/lib/account-sdk";
import { forecast, freshnessPolicy, type Snapshot } from "@/app/app/engine/generated/core";
import { callProFunction } from "./pro";
import { browserTimeZone } from "./pro-notifications";

/** The highest percentage of each day, as the Pro server keeps it for ninety days. */

const DAY_MILLISECONDS = 86_400_000;

interface HistoryReading {
  value: number;
  observedAt: string;
}

export interface HistorySeries {
  accountId: string;
  provider: string;
  meter: string;
  /** A day with no reading has no entry. Nothing here ever fills one in. */
  points: ReadonlyMap<string, number>;
  pace: { from: HistoryReading; to: HistoryReading; resetAt: string } | null;
}

export interface HistoryData {
  since: string | null;
  series: HistorySeries[];
  /** The zone the server cut the days in, UTC when it refused the browser's own. */
  timeZone: string;
}

export type HistoryAnswer =
  | { ok: true; value: HistoryData }
  | { ok: false; reason: "unsupported" | "notOnPlan" | "switchedOff" | "signedOut" | "unavailable" };

type Row = Record<string, unknown>;
const rowOf = (value: unknown): Row => value !== null && typeof value === "object" ? value as Row : {};
const isPercent = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const isInstant = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

function readingOf(value: unknown): HistoryReading | null {
  const row = rowOf(value);
  if (row.stale === true || row.availability != null) return null;
  return isPercent(row.value) && isInstant(row.observed_at)
    ? { value: row.value, observedAt: row.observed_at } : null;
}

function seriesOf(value: unknown): HistorySeries[] {
  const row = rowOf(value);
  const { account_id: accountId, provider, meter } = row;
  if (typeof accountId !== "string" || typeof provider !== "string" || typeof meter !== "string" ||
      !Array.isArray(row.points)) return [];
  const points = new Map<string, number>();
  for (const point of row.points) {
    if (!Array.isArray(point)) continue;
    const [day, percent] = point as unknown[];
    if (typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(day) && isInstant(day) && isPercent(percent)) {
      points.set(day, percent);
    }
  }
  const pace = rowOf(row.pace);
  const from = readingOf(pace.from);
  const to = readingOf(pace.to);
  return [{
    accountId, provider, meter, points,
    pace: from && to && isInstant(pace.reset_at) ? { from, to, resetAt: pace.reset_at } : null,
  }];
}

/**
 * All ninety days at once. The shorter ranges are the end of the same answer,
 * so changing the range asks nobody and two ranges can never answer out of order.
 */
export async function readUsageHistory(
  client: SupabaseClient, timeZone = browserTimeZone(),
): Promise<HistoryAnswer> {
  const answer = await callProFunction<unknown>(client, "pro-service", {
    action: "history_daily", days: 90, time_zone: timeZone,
  });
  if (answer.ok) {
    const { since, series } = rowOf(answer.value);
    return Array.isArray(series)
      ? { ok: true, value: { since: isInstant(since) ? since : null, series: series.flatMap(seriesOf), timeZone } }
      : { ok: false, reason: "unavailable" };
  }
  if (answer.code === "invalid time zone" && timeZone !== "UTC") return readUsageHistory(client, "UTC");
  if (answer.code === "unknown action") return { ok: false, reason: "unsupported" };
  if (answer.status === 401) return { ok: false, reason: "signedOut" };
  if (answer.status === 403) return { ok: false, reason: "notOnPlan" };
  // The one 503 that is a fault and not a switch, the rule lib/pro-trial.ts has.
  if (answer.status === 503 && answer.code !== "hosted service unavailable") return { ok: false, reason: "switchedOff" };
  return { ok: false, reason: "unavailable" };
}

/**
 * The last days as the calendar has them, today included.
 *
 * Only today depends on the zone. From there the count walks dates and not
 * hours, so a day of twenty three or twenty five hours is still one day.
 */
export function historyDays({ timeZone, series }: HistoryData, count: number, now: string): string[] {
  const today = new Date(now).toLocaleDateString("sv-SE", { timeZone });
  // A browser clock that runs behind must not hide the newest reading.
  const last = series.flatMap(row => [...row.points.keys()]).reduce((a, b) => a > b ? a : b, today);
  return Array.from({ length: count }, (_, index) =>
    new Date(Date.parse(last) - (count - 1 - index) * DAY_MILLISECONDS).toISOString().slice(0, 10));
}

/**
 * When the meter is full at the pace it has now: a moment before its reset,
 * "lasts" when the reset comes first, or null when nobody can say.
 */
export function historyForecast({ provider, meter, pace }: HistorySeries, now: string): number | "lasts" | null {
  if (pace === null) return null;
  const current = Date.parse(now);
  const reset = Date.parse(pace.resetAt);
  // The server keeps stale readings out of the pace. This one still ages here.
  if (reset <= current || freshnessPolicy({
    sourceClass: "internal_payload", observedAt: pace.to.observedAt, now, provider, meter, writer: "desktop",
  }).availability !== "fresh") return null;
  // The shared rule reads these five fields and nothing else.
  const reading = (value: HistoryReading) => ({ provider, meter, unit: "PERCENT", ...value }) as Snapshot;
  const hours = forecast(reading(pace.from), reading(pace.to))?.hoursToExhaustion ?? null;
  if (hours === null) return null;
  const full = Date.parse(pace.to.observedAt) + hours * 3_600_000;
  return full <= current ? null : full < reset ? full : "lasts";
}
