/**
 * Generated file. Do not edit.
 *
 * Mirrored verbatim from the package source by app/app/engine/sync.mjs.
 * Only import specifiers were rewritten. Edit the package instead, then run
 * the script again.
 */
// These interfaces are UNOFFICIAL and may break.
import { freshnessPolicy, LOGIN_TOOL_NAMES } from "../core";
import type {
  ConnectorContract,
  ConnectorLabels,
  ConnectorMaturity,
  ConnectorResult,
  ProviderCode,
  RawMeter,
  SnapshotWindow
} from "../core";
import {
  connectorConnection,
  futureInstantFromEpochSeconds,
  futureInstantFromRfc3339,
  plausibleResetHorizon,
  rawMeter,
  record
} from "./shared";

/**
 * The readers for six tools whose saved sign in the desktop app reads on its
 * own: Hermes (Nous Portal), Command Code, GitHub Copilot,
 * Amp, Kiro and Crush (Charm Hyper). Each reply is one undocumented
 * endpoint's JSON; the field names come from each tool's own source, or the
 * meter that reads it, recorded beside every parser. The Rust twins live in
 * apps/desktop/src-tauri/src/native_readers.rs and both read the same shared
 * cases under packages/connectors/fixtures/cases.
 */

export const toolLoginLabels = {
  credentialOrigin: "official-local-tool",
  dataInterfaceStatus: "internal-endpoint",
  automationRisk: "high",
  verification: "UNVERIFIED"
} as const satisfies ConnectorLabels;

/** EXPERIMENTAL: every endpoint here is undocumented and nobody promised its shape. */
export const toolLoginMaturity = "experimental" as const satisfies ConnectorMaturity;

/** Largest money balance a reading may carry, the cache's own bound. */
const MAX_BALANCE = 1_000_000;
const MONTH_SECONDS = 2_592_000;

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function percentMeter(
  provider: ProviderCode,
  meter: string,
  value: number,
  window: SnapshotWindow,
  resetAt: string | null,
  now: string
): RawMeter {
  return rawMeter({
    provider,
    meter,
    value,
    window,
    resetAt,
    source: "internal_payload",
    precision: "exact",
    observedAt: now,
    expiresAt: freshnessPolicy({ provider, meter, sourceClass: "internal_payload", observedAt: now, now, writer: "desktop" }).expiresAt,
    labels: toolLoginLabels
  });
}

/** Credits left in the tool's own unit, not money: no kind, no currency. */
function creditsMeter(
  provider: ProviderCode,
  value: number,
  now: string
): RawMeter | null {
  const meter = balanceMeter(provider, value, now);
  if (meter === null) return null;
  const { kind: _money, currency: _currency, ...credits } = meter;
  return credits;
}

/**
 * Money left, stated in US dollars by the tool itself, with no total beside it.
 * The currency travels on the row, so every surface and the account sync print
 * it as money without guessing.
 */
function balanceMeter(
  provider: ProviderCode,
  value: number,
  now: string
): RawMeter | null {
  if (!Number.isFinite(value) || value < 0 || value > MAX_BALANCE) return null;
  return {
    provider,
    meter: "BALANCE",
    value,
    unit: "CREDITS",
    kind: "money_balance",
    currency: "USD",
    window: { kind: "lifetime" },
    resetAt: null,
    source: "internal_payload",
    precision: "exact",
    observedAt: now,
    expiresAt: freshnessPolicy({ provider, meter: "BALANCE", sourceClass: "internal_payload", observedAt: now, now, writer: "desktop" }).expiresAt,
    labels: toolLoginLabels
  };
}

/**
 * Hermes's Nous Portal account (`hermes_cli/nous_account.py`, the gauge in
 * `agent/account_usage.py`): the month's subscription credits used, from
 * `subscription.monthly_credits` and `subscription.credits_remaining`, reset at
 * `subscription.current_period_end`; and the purchased credits left,
 * `paid_service_access.purchased_credits_remaining`, zero included. A
 * remainder above the allowance (rollover) draws no percentage, as in Hermes.
 */
export function parseHermesPayload(payload: unknown, now: string): RawMeter[] | null {
  const root = record(payload);
  if (root === null || !Number.isFinite(Date.parse(now))) return null;
  const meters: RawMeter[] = [];
  const subscription = record(root["subscription"]);
  const gauges = record(root["usage_window"])?.["gauges"];
  if (Array.isArray(gauges)) {
    for (const entry of gauges) {
      const gauge = record(entry);
      if (!gauge || (gauge["scope"] !== "all" && gauge["scope"] !== "top_tier")) continue;
      const id = gauge["id"];
      const [meter, seconds] = id === "day" ? ["DAILY", 86_400] as const
        : id === "week" ? ["SEVEN_DAY", 604_800] as const
        : id === "month" ? ["MONTHLY", MONTH_SECONDS] as const
        : id === "top_tier" ? ["TOP_TIER", undefined] as const : [];
      const bp = finite(gauge["used_bp"]);
      const reset = finite(gauge["resets_at_ms"]);
      if (!meter || bp === null || !Number.isInteger(bp) || bp < 0 || bp > 10_000 ||
          reset === null || !Number.isInteger(reset) || reset <= 0 || reset > 8_640_000_000_000_000 ||
          meters.some(row => row.meter === meter)) continue;
      meters.push(percentMeter("HERMES", meter, bp / 100,
        seconds === undefined ? { kind: "fixed" } : { kind: "fixed", durationSeconds: seconds },
        futureInstantFromEpochSeconds(reset / 1000, now, plausibleResetHorizon(seconds ?? MONTH_SECONDS)), now));
    }
  } else if (subscription !== null) {
    const cap = finite(subscription["monthly_credits"]);
    const remaining = finite(subscription["credits_remaining"]);
    if (cap !== null && cap > 0 && remaining !== null && remaining <= cap) {
      const percent = Math.min(100, Math.max(0, (cap - remaining) / cap * 100));
      meters.push(percentMeter(
        "HERMES",
        "MONTHLY",
        percent,
        { kind: "fixed", durationSeconds: MONTH_SECONDS },
        futureInstantFromRfc3339(subscription["current_period_end"], now, plausibleResetHorizon(MONTH_SECONDS)),
        now
      ));
    }
  }
  const purchased = finite(record(root["paid_service_access"])?.["purchased_credits_remaining"]);
  if (purchased !== null) {
    const balance = balanceMeter("HERMES", purchased, now);
    if (balance !== null) meters.push(balance);
  }
  return meters.length === 0 ? null : meters;
}

/** A window reset stated as epoch milliseconds, as the CLI compares it, or seconds. */
function epochReset(value: unknown, now: string, windowSeconds: number): string | null {
  const stated = finite(value);
  if (stated === null) return null;
  const seconds = stated >= 1_000_000_000_000 ? stated / 1_000 : stated;
  return futureInstantFromEpochSeconds(seconds, now, plausibleResetHorizon(windowSeconds));
}

/**
 * Command Code's credits (`projectUsageView` and `WindowLimitMeter` in the
 * command-code bundle): `windowLimits.fiveHour` and `windowLimits.weekly` as
 * `used` of `cap` with `resetAt`, and the credits left, monthly plus purchased
 * plus free, as one balance. A reply wrapped in `data` is read inside it.
 */
export function parseCommandcodePayload(payload: unknown, now: string): RawMeter[] | null {
  const outer = record(payload);
  const root = record(outer?.["data"]) ?? outer;
  const credits = record(root?.["credits"]);
  if (root === null || credits === null || !Number.isFinite(Date.parse(now))) return null;
  const parts: number[] = [];
  for (const name of ["monthlyCredits", "purchasedCredits", "freeCredits"]) {
    if (!Object.hasOwn(credits, name)) continue;
    const value = finite(credits[name]);
    if (value === null || value < 0) return null;
    parts.push(value);
  }
  if (parts.length === 0) return null;
  const meters: RawMeter[] = [];
  const windows = record(root["windowLimits"]);
  for (const [name, meter, seconds] of [
    ["fiveHour", "FIVE_HOUR", 18_000],
    ["weekly", "SEVEN_DAY", 604_800]
  ] as const) {
    const window = record(windows?.[name]);
    if (window === null) continue;
    const cap = finite(window["cap"]);
    const used = finite(window["used"]);
    if (cap === null || cap <= 0 || used === null || used < 0) continue;
    meters.push(percentMeter(
      "COMMANDCODE",
      meter,
      Math.min(100, used / cap * 100),
      { kind: "rolling", durationSeconds: seconds },
      epochReset(window["resetAt"], now, seconds),
      now
    ));
  }
  const total = parts.reduce((sum, part) => sum + part, 0);
  const balance = balanceMeter("COMMANDCODE", total, now);
  if (balance === null) return null;
  meters.push(balance);
  return meters;
}

/**
 * One Copilot quota snapshot as a percentage used, or null when it draws no
 * bar: unlimited, a zero entitlement placeholder, or no usable percentage.
 * `percent_remaining` is preferred; without it, `remaining` of `entitlement`
 * (CodexBar `CopilotUsageModels.swift`).
 */
function copilotUsedPercent(snapshot: Record<string, unknown>): number | null {
  const entitlement = finite(snapshot["entitlement"]);
  const remaining = finite(snapshot["remaining"]);
  const stated = finite(snapshot["percent_remaining"]);
  const percentRemaining = stated ?? (
    entitlement !== null && remaining !== null && entitlement > 0 ? remaining / entitlement * 100 : null
  );
  if (percentRemaining === null) return null;
  return Math.min(100, Math.max(0, 100 - percentRemaining));
}

/** A reset stated as a calendar date (`2026-09-01`) or an RFC3339 instant. */
function dateOrInstant(value: unknown, now: string, maxAheadSeconds: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const stated = /^\d{4}-\d{2}-\d{2}$/u.test(text) ? text + "T00:00:00Z" : text;
  return futureInstantFromRfc3339(stated, now, maxAheadSeconds);
}

/**
 * GitHub Copilot's own quota report (CodexBar `CopilotUsageFetcher.swift` and
 * `CopilotUsageModels.swift`): `quota_snapshots.premium_interactions` and
 * `quota_snapshots.chat`, each used percent = 100 minus `percent_remaining`,
 * reset at `quota_reset_date`. An unlimited snapshot draws no bar; an ended
 * subscription is not read. Free accounts may state two remaining counts.
 */
export function parseCopilotPayload(payload: unknown, now: string): RawMeter[] | null {
  const root = record(payload);
  if (root === null || !Number.isFinite(Date.parse(now))) return null;
  if (root["access_type_sku"] === "subscription_ended") return null;
  const free = root["access_type_sku"] === "free_limited_copilot" && !Object.hasOwn(root, "quota_snapshots");
  const resetAt = dateOrInstant(root[free ? "limited_user_reset_date" : "quota_reset_date"], now,
    plausibleResetHorizon(MONTH_SECONDS));
  const meters: RawMeter[] = [];
  let noLimit = false;
  const add = (meter: string, percent: number) => meters.push(percentMeter(
    "COPILOT", meter, percent, { kind: "fixed", durationSeconds: MONTH_SECONDS }, resetAt, now));
  if (free) {
    const limits = record(root["monthly_quotas"]);
    const remaining = record(root["limited_user_quotas"]);
    for (const [name, meter] of [["chat", "CHAT"], ["completions", "COMPLETIONS"]] as const) {
      const limit = finite(limits?.[name]);
      const left = finite(remaining?.[name]);
      if (limit === null || left === null) continue;
      if (limit > 0) add(meter, Math.min(100, Math.max(0, 100 - left / limit * 100)));
      else if (limit === 0 && left === 0) noLimit = true;
    }
  } else {
    const snapshots = record(root["quota_snapshots"]);
    if (snapshots === null) return null;
    for (const [name, meter] of [["premium_interactions", "PREMIUM"], ["chat", "CHAT"]] as const) {
      const snapshot = record(snapshots[name]);
      if (snapshot === null) continue;
      if (snapshot["unlimited"] === true || snapshot["entitlement"] === 0) {
        noLimit = true;
        continue;
      }
      const percent = copilotUsedPercent(snapshot);
      if (percent !== null) add(meter, percent);
    }
  }
  return noLimit || meters.length > 0 ? meters : null;
}

/** A dollar amount as the Amp CLI prints it: digits, thousands commas, decimals. */
function ampAmount(text: string | undefined): number | null {
  if (text === undefined) return null;
  /* Thousands commas must group the whole number in threes after one to three
     leading digits: `1,234.50` is read, `1,2` and `1,,000` are not. */
  if (!/^(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?$/u.test(text)) return null;
  const value = Number(text.replace(/,/gu, ""));
  return Number.isFinite(value) ? value : null;
}

const AMP_AMOUNT = "([0-9][0-9,]*(?:\\.[0-9]+)?)";
const AMP_ANSI = /\x1b\[[0-9;]*[A-Za-z]/gu;
const AMP_FREE = new RegExp(
  "^[ \\t]*Amp Free:[ \\t]*\\$?" + AMP_AMOUNT + "[ \\t]*/[ \\t]*\\$?" + AMP_AMOUNT + "[ \\t]+remaining",
  "imu"
);
const AMP_FREE_PERCENT = new RegExp("^[ \\t]*Amp Free:[ \\t]*" + AMP_AMOUNT + "[ \\t]*%[ \\t]+remaining", "imu");
const AMP_CREDITS = new RegExp("^[ \\t]*Individual credits:[ \\t]*[$]" + AMP_AMOUNT + "[ \\t]+remaining", "imu");
const AMP_PAID = new RegExp(
  "^[ \\t]*Amp [^:\\r\\n]+ Tier:[ \\t]*agent usage[ \\t]+[$]" + AMP_AMOUNT + "[ \\t]+of[ \\t]+[$]" + AMP_AMOUNT + "[ \\t]+remaining",
  "imu"
);
const AMP_WORKSPACE = /^[ \t]*Workspace(?:[ \t]+[^:\r\n]+)?:/imu;

/**
 * Amp's balance procedure (`amp usage` in the Amp CLI bundle, the patterns
 * CodexBar's `AmpUsageParser.swift` reads): `{"ok": true, "result":
 * {"displayText"}}`, a text whose lines state "Amp Free: $R / $Q remaining"
 * (or "Amp Free: N% remaining") and "Individual credits: $N remaining". The
 * free allowance is drawn as a percentage used, the credits as dollars left.
 * A paid tier states usage separately. Workspace credits are not personal.
 */
export function parseAmpPayload(payload: unknown, now: string): RawMeter[] | null {
  const root = record(payload);
  if (root === null || !Number.isFinite(Date.parse(now)) || root["ok"] !== true) return null;
  const shown = record(root["result"])?.["displayText"];
  if (typeof shown !== "string") return null;
  const text = shown.replace(AMP_ANSI, "").split("**").join("");
  const meters: RawMeter[] = [];
  const free = AMP_FREE.exec(text);
  let used: number | null = null;
  if (free !== null) {
    const remaining = ampAmount(free[1]);
    const quota = ampAmount(free[2]);
    if (remaining !== null && quota !== null && quota > 0) used = (quota - remaining) / quota * 100;
  }
  if (used === null) {
    const percent = AMP_FREE_PERCENT.exec(text);
    const remaining = percent === null ? null : ampAmount(percent[1]);
    if (remaining !== null) used = 100 - remaining;
  }
  if (used !== null) {
    meters.push(percentMeter(
      "AMP",
      "FREE",
      Math.min(100, Math.max(0, used)),
      /* The allowance replenishes by the hour up to a day's worth. */
      { kind: "rolling", durationSeconds: 86_400 },
      null,
      now
    ));
  }
  const paid = AMP_PAID.exec(text);
  if (paid) {
    const left = ampAmount(paid[1]);
    const total = ampAmount(paid[2]);
    if (left === null || total === null || total <= 0) return null;
    const percent = Math.min(100, Math.max(0, (total - left) / total * 100));
    meters.push({
      ...percentMeter("AMP", "TIER", Math.round(percent * 1e12) / 1e12, { kind: "unknown" }, null, now),
      kind: "quota_percent"
    });
  }
  const credits = AMP_CREDITS.exec(text);
  const dollars = credits === null ? null : ampAmount(credits[1]);
  const balance = dollars === null ? null : balanceMeter("AMP", dollars, now);
  if (balance !== null) meters.push(balance);
  return meters.length > 0 || AMP_WORKSPACE.test(text) ? meters : null;
}

/**
 * Kiro's usage limits (CodexBar `KiroUsageLimitsAPI.swift`): the one
 * `usageBreakdownList` entry whose `resourceType` is `CREDIT`, plan credits used
 * (`currentUsageWithPrecision` less `currentOveragesWithPrecision`) of
 * `usageLimitWithPrecision`, reset at `nextDateReset` in epoch seconds. Two
 * credit entries, a negative part or an overage above the total is not read.
 */
export function parseKiroPayload(payload: unknown, now: string): RawMeter[] | null {
  const root = record(payload);
  const list = root?.["usageBreakdownList"];
  if (root === null || !Number.isFinite(Date.parse(now)) || !Array.isArray(list)) return null;
  const credits = list
    .map((entry) => record(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null && entry["resourceType"] === "CREDIT");
  if (credits.length !== 1) return null;
  const credit = credits[0]!;
  const limit = finite(credit["usageLimitWithPrecision"]);
  const total = finite(credit["currentUsageWithPrecision"]);
  if (limit === null || limit <= 0 || total === null || total < 0) return null;
  const statedOverage = credit["currentOveragesWithPrecision"];
  const overage = statedOverage === undefined || statedOverage === null ? 0 : finite(statedOverage);
  if (overage === null || overage < 0 || overage > total) return null;
  const reset = finite(credit["nextDateReset"]) ?? finite(root["nextDateReset"]);
  return [percentMeter(
    "KIRO",
    "MONTHLY",
    Math.min(100, Math.max(0, (total - overage) / limit * 100)),
    { kind: "fixed", durationSeconds: MONTH_SECONDS },
    reset === null ? null : futureInstantFromEpochSeconds(reset, now, plausibleResetHorizon(MONTH_SECONDS)),
    now
  )];
}

/**
 * Charm Hyper's credits (`FetchCredits` in Crush): `{"balance"}` in Hyper
 * credits, drawn as credits left; a team that shows dollars instead states
 * `balance_usd`, drawn as money left. Neither is read as zero when absent.
 */
export function parseCrushPayload(payload: unknown, now: string): RawMeter[] | null {
  const root = record(payload);
  if (root === null || !Number.isFinite(Date.parse(now))) return null;
  const credits = finite(root["balance"]);
  if (credits !== null) {
    const meter = creditsMeter("CRUSH", credits, now);
    return meter === null ? null : [meter];
  }
  const dollars = finite(root["balance_usd"]);
  const meter = dollars === null ? null : balanceMeter("CRUSH", dollars, now);
  return meter === null ? null : [meter];
}

function toolConnector(
  id: ConnectorContract["id"],
  code: keyof typeof LOGIN_TOOL_NAMES,
  parse: (payload: unknown, now: string) => RawMeter[] | null
): ConnectorContract {
  const displayName = LOGIN_TOOL_NAMES[code];
  return {
    id,
    displayName,
    encoding: "json",
    maturity: toolLoginMaturity,
    labels: toolLoginLabels,
    /* Read by the desktop app from the tool's own saved sign in; a terminal
       has no reader of its own for these yet. */
    detect: () => false,
    async read(context): Promise<ConnectorResult> {
      const meters = parse(context.payload, context.now);
      const connection = connectorConnection(meters !== null, context.payload, displayName);
      return meters === null
        ? { ok: false, reason: "unknown", connection }
        : { ok: true, meters, connection };
    }
  };
}

export const hermesConnector = toolConnector("hermes", "HERMES", parseHermesPayload);
export const commandcodeConnector = toolConnector("commandcode", "COMMANDCODE", parseCommandcodePayload);
export const copilotConnector = toolConnector("copilot", "COPILOT", parseCopilotPayload);
export const ampConnector = toolConnector("amp", "AMP", parseAmpPayload);
export const kiroConnector = toolConnector("kiro", "KIRO", parseKiroPayload);
export const crushConnector = toolConnector("crush", "CRUSH", parseCrushPayload);
