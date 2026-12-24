import { useMemo } from "react";
import { useLocale, useTranslations } from "next-intl";
import { floorFixed, PROVIDER_CODES, providerMeterLabel, type Snapshot } from "./engine/generated/core";
import { buildProviderAccountRows, providerMeterLabel as engineMeterName, type ProviderRowOptions } from "./engine/generated/ui/provider-row";
import { providerName, type ProviderMeterCopy } from "./language";

type Translate = ReturnType<typeof useTranslations>;

const windows: Record<string, string> = {
  FIVE_HOUR: "meters.FIVE_HOUR", SESSION: "meters.SESSION", PRIMARY: "meters.PRIMARY",
  SECONDARY: "meters.SECONDARY", HOURLY: "meters.HOURLY", FIVE_MINUTE: "meters.FIVE_MINUTE",
  DAILY: "meters.DAILY", ONE_DAY: "meters.DAILY", SEVEN_DAY: "meters.WEEKLY", WEEKLY: "meters.WEEKLY",
  MONTHLY: "meters.MONTHLY", THIRTY_DAY: "meters.MONTHLY", ON_DEMAND_MONTHLY: "meters.ON_DEMAND_MONTHLY",
  CREDITS: "codexCredits", BALANCE: "codexCredits", EXTRA_USAGE: "claudeExtraUsage",
  BALANCE_AVAILABLE: "meters.available", BALANCE_CASH: "meters.cash", BALANCE_VOUCHER: "meters.voucher",
  HARD_LIMIT: "meters.HARD_LIMIT", LIMIT: "meters.HARD_LIMIT",
};

export function meterTitle(code: string, provider: string, copy: ProviderMeterCopy, t: Translate) {
  const shared = providerMeterLabel(provider, code, copy);
  if (shared) return shared;
  const base = code.replace(/_[2-9]\d*$/u, "");
  if (Object.hasOwn(windows, base)) return t(windows[base]) + code.slice(base.length).replace("_", " ");
  const known = PROVIDER_CODES.find(value => value === provider);
  return known ? engineMeterName(code, known) : code.replaceAll("_", " ");
}

export function providerTitle(code: string, t: Translate) {
  if (code === "MOONSHOT") return "Moonshot";
  if (code === "GROK") return t("meters.grok");
  if (code === "MANUAL") return t("directory.manual");
  return providerName(code);
}

function remaining(ms: number, locale: string, t: Translate) {
  if (!(ms > 0)) return null;
  if (ms < 60_000) return t("meters.soon");
  const unit = (n: number, unit: string) => Math.floor(n).toLocaleString(locale, { style: "unit", unit });
  const minutes = ms / 60_000;
  if (minutes < 60) return unit(minutes, "minute");
  const hours = minutes / 60;
  return hours < 24 ? unit(hours, "hour") + " " + unit(minutes % 60, "minute")
    : unit(hours / 24, "day") + " " + unit(hours % 24, "hour");
}

// The shared engine owns ordering, eligibility and precision. Format the raw
// values here so we never have to parse an English readout to translate it.
export function useProviderRows(shown: readonly Snapshot[], now: string, copy: ProviderMeterCopy, options: Pick<ProviderRowOptions, "demo" | "updatedLabel">) {
  const t = useTranslations("hub");
  const labels = useTranslations("desktopReadings");
  const locale = useLocale();
  const { updatedLabel, demo } = options;
  return useMemo(() => {
    const rows = buildProviderAccountRows(shown, now, [], {
      updatedLabel, demo,
      accountLabel: (_id, count) => t("accountFallback", { count }),
      meterLabel: (code, provider) => meterTitle(code, provider, copy, t),
      presentationText: (key, values) => t(key, values),
    });
    const key = (provider: string, account: string | null | undefined, meter: string) =>
      JSON.stringify([provider, account, meter]);
    const readings = new Map(shown.map(s => [key(s.provider, s.accountId, s.meter), s]));
    const percent = new Intl.NumberFormat(locale, { style: "percent" });
    const amount = (value: number, currency?: string) => Number(floorFixed(value, 2)).toLocaleString(locale, {
      style: currency ? "currency" : "decimal", currency, minimumFractionDigits: 2, maximumFractionDigits: 2,
    });
    for (const row of rows) {
      row.providerLabel = providerTitle(row.provider, t);
      for (const item of row.windows) {
        const s = readings.get(key(row.provider, row.accountId, item.key));
        if (!s || item.metricKind === "availability") continue;
        const reset = s.resetAt && item.resetLabel ? remaining(Date.parse(s.resetAt) - Date.parse(now), locale, t) : null;
        item.resetLabel = reset;
        if (item.usedPercent !== null) {
          const value = percent.format(item.usedPercent / 100);
          item.readout = s.usedAmount !== undefined && item.metricKind === "bounded_spend"
            ? amount(s.usedAmount, s.currency) : row.provider === "KIMI" ? labels("usedValue", { value }) : value;
          item.detail = t("meters.free", { value: percent.format((100 - item.usedPercent) / 100) });
          if (item.metricKind === "bounded_spend" && s.limitAmount !== undefined) {
            item.detail = labels("moneyOf", { amount: amount(s.limitAmount, s.currency) }) + ", " + item.detail;
          }
        } else if (item.metricKind === "balance") {
          const { limitAmount, usedAmount } = s;
          const bounded = limitAmount !== undefined && usedAmount !== undefined;
          const balance = bounded ? Math.max(0, limitAmount - usedAmount) : s.value;
          item.readout = s.currency ? amount(balance, s.currency) : t("creditsBalance", { value: amount(balance) });
          item.detail = bounded ? t("accountBalanceDetail", {
            purchased: amount(limitAmount, s.currency), used: amount(usedAmount, s.currency),
          }) : t("balance");
        } else if (item.metricKind === "unbounded_spend") {
          item.readout = t("meters.spent", { value: amount(s.value) });
          item.detail = t("meters.noCeiling");
        } else {
          item.readout = t("cloud.status.unknown");
          item.detail = labels("noReading");
        }
        item.accessibleLabel = [item.label, item.readout, item.detail, reset && labels("resetsInValue", { time: reset })]
          .filter(Boolean).join(", ");
      }
    }
    return rows;
  }, [shown, now, copy, demo, updatedLabel, t, labels, locale]);
}
