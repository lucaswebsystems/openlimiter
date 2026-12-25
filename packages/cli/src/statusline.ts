import { closeSync, openSync } from "node:fs";
import path from "node:path";
import { WriteStream } from "node:tty";
import {
  PROVIDER_CODES,
  RETENTION_MILLISECONDS,
  claudeMeterPresentation,
  currentManualWindow,
  floorFixed,
  freshness,
  LOGIN_TOOL_NAMES,
  providerMeterPresentation,
  providerMeterRank,
  providerMeterVisible,
  isSnapshotDisplayEligible,
  readAcquisitionSchedule,
  readClaudePoll,
  resetPassed,
  readJsonFileSafely,
  type Advice,
  type ProviderCode,
  type Snapshot,
  type SnapshotAvailability
} from "@openlimiter/core";
import { STATUSLINE_BAR_SEGMENTS, bandCode, manualAge, meterBar, pressureOf, supports256Color } from "./render.js";
import { DEFAULT_STATUSLINE, type StatuslineColor, type StatuslineConfig, type StatuslineCaptions } from "./config.js";
import type { StatuslineSession } from "./statusline-ingest.js";
import { MONEY_TAGS, moneyCells } from "./api-spend.js";

/**
 * Reference terminal layout with host session details and labelled quota bars.
 * Both styles keep to the width budget (2.1.7, UX audit U44). The bar style
 * wraps whole cells onto up to three lines of ten block bars (one row with
 * `wrap` false); the optional legacy cells style stacks onto the rows allowed.
 * Past the budget each keeps the readings closest to their caps and says how
 * many it left out.
 */

/**
 * Which half of the row a provider belongs in.
 *
 * A subscription is a window that refills on a clock, so its percentage is
 * about how much of today is left. A credit or API balance is money, so its
 * percentage is about how much of the plan is left forever. Reading the two
 * kinds in one undifferentiated row invites treating a spent balance like a
 * window that will come back, so the subscriptions come first and the priced
 * meters sit at the end where they read as a different kind of fact.
 *
 * The table is exhaustive over the provider codes on purpose: a provider added
 * to the engine will not compile until somebody says which half it is in.
 */
const PROVIDER_CLASS: Record<ProviderCode, "subscription" | "api"> = {
  CLAUDE: "subscription",
  CODEX: "subscription",
  ANTIGRAVITY: "subscription",
  GEMINI_CLI: "subscription",
  OPENCODE: "subscription",
  GROK: "subscription",
  KIMI: "subscription",
  CURSOR: "subscription",
  HERMES: "subscription",
  COMMANDCODE: "subscription",
  COPILOT: "subscription",
  AMP: "subscription",
  KIRO: "subscription",
  CRUSH: "api",
  MANUAL: "subscription",
  OPENROUTER: "api"
};

export const DEFAULT_PROVIDER_ORDER: readonly ProviderCode[] = [
  ...PROVIDER_CODES.filter((code) => PROVIDER_CLASS[code] === "subscription"),
  ...PROVIDER_CODES.filter((code) => PROVIDER_CLASS[code] === "api")
];

const providerCodes = new Set<string>(PROVIDER_CODES);

/**
 * The order the configured ids ask for, completed by the built in order.
 *
 * An id this version does not know, and an id named twice, are both dropped
 * rather than rejected. This runs on every redraw of somebody else's status
 * row; a stale provider id left in a configuration file is not a reason to
 * stop drawing the providers that are still there.
 */
export function resolveProviderOrder(
  configured: readonly string[]
): readonly ProviderCode[] {
  const listed: ProviderCode[] = [];
  for (const id of configured) {
    const code = id.toUpperCase();
    if (!providerCodes.has(code)) continue;
    const provider = code as ProviderCode;
    if (listed.includes(provider)) continue;
    listed.push(provider);
  }
  return [
    ...listed,
    ...DEFAULT_PROVIDER_ORDER.filter((code) => !listed.includes(code))
  ];
}

/* ------------------------------------------------------------------ meters */

export type MeterClass =
  | "session"
  | "daily"
  | "weekly"
  | "monthly"
  | "credits"
  | "other";

/** Shortest window first, then money, then anything unrecognised. */
const METER_CLASS_RANK: Record<MeterClass, number> = {
  session: 0,
  daily: 1,
  weekly: 2,
  monthly: 3,
  credits: 4,
  other: 5
};

const SIX_HOURS = 21_600;
const ONE_DAY = 86_400;
const SEVEN_DAYS = 604_800;
const THIRTY_ONE_DAYS = 2_678_400;

const AVAILABILITY_WORDS: Readonly<Record<SnapshotAvailability, string>> = {
  missing_credentials: "signed out",
  expired_credentials: "credential expired",
  access_denied: "access denied",
  missing_subscription: "subscription missing",
  unlimited: "unlimited",
  quota_unavailable: "quota unavailable",
  rate_limited: "rate limited",
  network_failure: "network failure",
  schema_drift: "schema changed"
};

function isAvailabilitySnapshot(snapshot: Snapshot): boolean {
  return snapshot.availability !== undefined || snapshot.meter.toUpperCase() === "ACQUISITION";
}

function isOpenRouterAccountBalance(snapshot: Snapshot): boolean {
  return snapshot.provider === "OPENROUTER" &&
    (snapshot.meter === "ACCOUNT_BALANCE" || snapshot.meter === "CREDITS");
}

export function isBalanceSnapshot(snapshot: Snapshot): boolean {
  return isOpenRouterAccountBalance(snapshot) ||
    providerMeterPresentation(snapshot.provider, snapshot.meter)?.valueSemantics === "balance";
}

export function availabilityText(snapshot: Snapshot, now: string): string {
  if (snapshot.availability === undefined) return "not measured";
  if (snapshot.provider === "OPENROUTER" && snapshot.meter === "KEY_LIMIT" &&
      snapshot.availability === "unlimited") return "No key cap";
  if (snapshot.provider === "OPENROUTER" && snapshot.meter === "ACCOUNT_BALANCE" &&
      snapshot.availability === "missing_credentials") return "unavailable";
  if (snapshot.provider === "CODEX" && snapshot.meter === "CREDITS" &&
      snapshot.availability === "unlimited") return "unlimited credits";
  if (snapshot.availability === "rate_limited" && snapshot.retryAt !== undefined) {
    const retryAt = Date.parse(snapshot.retryAt);
    const nowAt = Date.parse(now);
    if (Number.isFinite(retryAt) && Number.isFinite(nowAt) && retryAt > nowAt) {
      return "rate limited until " + new Date(retryAt).toISOString().slice(11, 16);
    }
  }
  return AVAILABILITY_WORDS[snapshot.availability];
}

function availabilityCell(label: string, snapshot: Snapshot, now: string): StatuslineCell {
  const text = label + " " + availabilityText(snapshot, now);
  return { plain: text, painted: text, percent: Number.NEGATIVE_INFINITY };
}

/**
 * The classes a meter name maps to when its window states no duration.
 *
 * Only names this project already emits, plus the obvious synonyms a hand
 * written manual document reaches for. Anything else is `other` and sorts
 * last, which is the honest answer: an unrecognised name is not evidence of a
 * short window.
 */
const METER_NAME_CLASS: Readonly<Record<string, MeterClass>> = {
  SESSION: "session",
  PRIMARY: "session",
  FIVE_HOUR: "session",
  HOURLY: "session",
  DAILY: "daily",
  DAY: "daily",
  WEEKLY: "weekly",
  WEEK: "weekly",
  SEVEN_DAY: "weekly",
  MONTHLY: "monthly",
  MONTH: "monthly",
  CREDITS: "credits",
  BALANCE: "credits"
};

/**
 * Which kind of window a reading measures.
 *
 * The window's own duration decides it wherever a connector states one,
 * because a duration is a fact and a name is a label. The name table is the
 * fallback for the connectors that state a window kind and no length.
 */
export function meterClass(snapshot: Snapshot): MeterClass {
  if (snapshot.unit === "CREDITS" || snapshot.window.kind === "lifetime") {
    return "credits";
  }
  const duration = snapshot.window.durationSeconds;
  if (duration !== undefined) {
    if (duration <= SIX_HOURS) return "session";
    if (duration <= ONE_DAY) return "daily";
    if (duration <= SEVEN_DAYS) return "weekly";
    if (duration <= THIRTY_ONE_DAYS) return "monthly";
    return "other";
  }
  return METER_NAME_CLASS[snapshot.meter] ?? "other";
}

/* ------------------------------------------------------------------- cells */

export interface StatuslineCell {
  /** The cell with no escape codes, which is what the width budget measures. */
  readonly plain: string;
  /** The cell as printed, painted when colour is allowed. */
  readonly painted: string;
  /** The reading behind it, which decides what survives when cells are shed. */
  readonly percent: number;
}

/** Two spaces between cells, so a reader can tell one cell from the next. */
export const CELL_GAP = "  ";

/* East Asian wide and fullwidth blocks, which terminals draw two columns
   wide. ponytail: the common wcwidth blocks, not the whole East Asian Width
   table; an ambiguous width character counts one. */
const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff],
  [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff],
  [0x20000, 0x2fffd], [0x30000, 0x3fffd]
];
const ZERO_WIDTH = /^[\p{Mn}\p{Me}​-‏⁠﻿]$/u;
const EMOJI = /^\p{Emoji_Presentation}$/u;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/* One grapheme cluster: its widest character, and two for a base drawn as
   emoji by the presentation selector U+FE0F (Astra 2.1.7, round 2). */
function clusterColumns(cluster: string): number {
  let columns = 0;
  for (const char of cluster) {
    if (ZERO_WIDTH.test(char)) continue;
    const point = char.codePointAt(0) ?? 0;
    columns = Math.max(columns, EMOJI.test(char) || WIDE_RANGES.some(([low, high]) => point >= low && point <= high) ? 2 : 1);
  }
  return columns === 1 && cluster.includes("️") ? 2 : columns;
}

/**
 * The terminal columns `text` takes (Astra 2.1.7, finding 5): escape codes,
 * combining marks and zero width characters take none, wide characters and
 * emoji two, everything else one, measured per grapheme cluster.
 */
export function displayColumns(text: string): number {
  let columns = 0;
  for (const { segment } of GRAPHEMES.segment(text.replace(/\x1b\[[0-9;]*m/gu, ""))) columns += clusterColumns(segment);
  return columns;
}

/** Plain `text` cut to at most `columns` display columns, ending in an ellipsis when cut. */
function truncateColumns(text: string, columns: number): string {
  if (displayColumns(text) <= columns) return text;
  let kept = "";
  let used = 0;
  for (const { segment } of GRAPHEMES.segment(text)) {
    const width = clusterColumns(segment);
    if (used + width > columns - 1) break;
    kept += segment;
    used += width;
  }
  return kept + "…";
}

/**
 * The tilde in front of a value. An estimate always carries it. A reading
 * that could not be refreshed carries it only where the line draws without
 * colour, exactly as 2.1.4 drew it, because grey cannot say it there; with
 * colour it is grey instead (hotfix 2.1.5 fix 6).
 */
function staleTilde(estimated: boolean, stale: boolean, color: boolean): string {
  return estimated || (stale && !color) ? "~" : "";
}

/**
 * The band in characters, after the percent, so crossing 80 or 90 never rests
 * on colour alone: `!` from 80, `!!` from 90 (2.1.7, U47). A reading that could
 * not be refreshed is drawn in no band, so it carries no mark either.
 */
function bandMark(value: number, state: "fresh" | "stale"): string {
  const band = state === "fresh" ? pressureOf(value) : "none";
  return band === "critical" ? "!!" : band === "urgent" ? "!" : "";
}

function buildCell(
  label: string,
  snapshot: Snapshot,
  state: "fresh" | "stale",
  now: string,
  color: boolean,
  wide?: boolean,
  bars = true
): StatuslineCell {
  // The legacy styles mark no estimate. A reading that could not be refreshed
  // is grey here as in the bars, or keeps its tilde where nothing is painted.
  const percent = staleTilde(false, state === "stale", color && bars) + Math.round(snapshot.value) + "%" + manualAge(snapshot, state, now);
  if (!bars) {
    const text = label + " " + percent;
    return { plain: text, painted: text, percent: snapshot.value };
  }
  const bar = meterBar(snapshot.value, state, false, STATUSLINE_BAR_SEGMENTS, wide);
  const marked = percent + bandMark(snapshot.value, state);
  return {
    plain: label + " " + bar + " " + marked,
    painted: label + " " + (color
      ? paintBand(bar, snapshot.value, state, wide === true) + " " + paintBand(marked, snapshot.value, state, wide === true)
      : bar + " " + marked),
    percent: snapshot.value
  };
}

function balanceCell(label: string, snapshot: Snapshot, mark: string, stale: boolean, color: boolean): StatuslineCell {
  let value: string;
  if (
    snapshot.currency === "USD" &&
    snapshot.usedAmount !== undefined &&
    snapshot.limitAmount !== undefined
  ) {
    value = "$" + Math.max(0, snapshot.limitAmount - snapshot.usedAmount).toFixed(2);
  } else if (
    snapshot.kind === "money_balance" && snapshot.unit === "CREDITS" && snapshot.currency !== undefined
  ) {
    // A balance a tool states with no total: the value is the amount.
    value = (snapshot.currency === "CNY" ? "CN¥" : "$") + floorFixed(snapshot.value, 2);
  } else if (isOpenRouterAccountBalance(snapshot) && snapshot.unit === "CREDITS") {
    // The current balance identity can carry a direct credit amount, as the
    // capture fixture does. Version 3 also retires the ambiguous legacy name,
    // but an already loaded balance keeps the same terminal meaning.
    value = "$" + snapshot.value.toFixed(2);
  } else {
    value = floorFixed(snapshot.value, 2) + " credits";
  }
  const amount = mark + value;
  const text = label + " " + amount;
  return { plain: text, painted: color && stale ? label + " " + paintBand(amount, 0, "stale") : text, percent: Number.NEGATIVE_INFINITY };
}

interface Reading {
  snapshot: Snapshot;
  state: "fresh" | "stale";
}

function readingsFor(
  snapshots: readonly Snapshot[],
  provider: ProviderCode,
  now: string
): Reading[] {
  const providerRows = snapshots.filter((snapshot) =>
    snapshot.provider === provider && providerMeterVisible(snapshot.provider, snapshot.meter) &&
    isSnapshotDisplayEligible(snapshot));
  const latestAccount = new Map<string | undefined, number>();
  for (const snapshot of providerRows) {
    const observed = Date.parse(snapshot.observedAt);
    if (Number.isFinite(observed) && observed <= Date.parse(now)) {
      latestAccount.set(snapshot.accountId, Math.max(latestAccount.get(snapshot.accountId) ?? 0, observed));
    }
  }
  // Dormant accounts remain in the cache, but cannot displace an active account.
  // A provider whose every account went quiet keeps its newest one, marked
  // stale, for as long as the data rules hold a stale reading.
  const newest = Math.max(0, ...latestAccount.values());
  const shownAccount = (accountId: string | undefined): boolean => {
    const age = Date.parse(now) - (latestAccount.get(accountId) ?? 0);
    return age <= ONE_DAY * 1000 ||
      (latestAccount.get(accountId) === newest && age <= RETENTION_MILLISECONDS);
  };
  // The manual document can still describe its window after seven days.
  const readings = providerRows
    .filter((snapshot) => (snapshot.unit === "PERCENT" ||
      isBalanceSnapshot(snapshot) ||
      isAvailabilitySnapshot(snapshot)) &&
      (currentManualWindow(snapshot, Date.parse(now)) || (shownAccount(snapshot.accountId) &&
        Date.parse(now) - Date.parse(snapshot.observedAt) <= RETENTION_MILLISECONDS)) &&
      !resetPassed(snapshot, now))
    .map((snapshot) => ({
      snapshot,
      state: freshness(snapshot.observedAt, snapshot.expiresAt, now)
    }))
    .filter((reading): reading is Reading => reading.state !== "unknown")
    .sort((left, right) => {
      const presentationRank = (providerMeterRank(provider, left.snapshot.meter) ?? 90) -
        (providerMeterRank(provider, right.snapshot.meter) ?? 90);
      if (presentationRank !== 0) return presentationRank;
      const rank = METER_CLASS_RANK[meterClass(left.snapshot)] -
        METER_CLASS_RANK[meterClass(right.snapshot)];
      if (rank !== 0) return rank;
      return left.snapshot.meter < right.snapshot.meter ? -1 : 1;
    });
  const balanceRows = provider === "OPENROUTER"
    ? readings.filter(({ snapshot }) => isOpenRouterAccountBalance(snapshot))
    : [];
  const measuredBalances = balanceRows.filter(({ snapshot }) => !isAvailabilitySnapshot(snapshot));
  const newestBalance = provider === "OPENROUTER"
    ? (measuredBalances.length > 0 ? measuredBalances : balanceRows).reduce<Reading | undefined>(
      (newest, reading) => newest === undefined ||
        Date.parse(reading.snapshot.observedAt) > Date.parse(newest.snapshot.observedAt) ? reading : newest,
      undefined,
    )
    : undefined;
  const selectedReadings = newestBalance === undefined
    ? readings
    : readings.filter(({ snapshot }) => !isOpenRouterAccountBalance(snapshot) || snapshot === newestBalance.snapshot);
  const measuredAccounts = new Set(
    selectedReadings
      .filter((reading) => !isAvailabilitySnapshot(reading.snapshot))
      .map((reading) => reading.snapshot.accountId)
  );
  // Only measured readings are drawn: a provider that cannot be measured right
  // now is left out of the line entirely, exactly as it is left off Home.
  // Unlimited is an answer, not a failure, so it stays.
  return selectedReadings.filter((reading) =>
    !isAvailabilitySnapshot(reading.snapshot) ||
    providerMeterPresentation(reading.snapshot.provider, reading.snapshot.meter)?.displayAvailability === true ||
    reading.snapshot.availability === "unlimited" && !measuredAccounts.has(reading.snapshot.accountId)
  );
}

function claudeFamilyCodesFor(
  snapshot: Snapshot,
  snapshots: readonly Snapshot[]
): readonly string[] {
  return snapshots
    .filter((candidate) => candidate.provider === "CLAUDE" && candidate.accountId === snapshot.accountId)
    .map((candidate) => candidate.meter);
}

function tightest(all: readonly Reading[]): Reading | undefined {
  // A fresh reading leads; a stale one stands in only when nothing is fresh.
  const fresh = all.filter((reading) => reading.state === "fresh");
  const readings = fresh.length > 0 ? fresh : all;
  let worst = readings[0];
  for (const reading of readings.slice(1)) {
    if (worst === undefined || reading.snapshot.value > worst.snapshot.value) worst = reading;
  }
  return worst;
}

function worstReadings(provider: ProviderCode, readings: readonly Reading[]): Reading[] {
  if (provider === "OPENROUTER") {
    const keyRows = readings.filter(({ snapshot }) => snapshot.meter === "KEY_LIMIT");
    const balanceRows = readings.filter(({ snapshot }) => snapshot.meter === "ACCOUNT_BALANCE");
    return [tightest(keyRows), tightest(balanceRows)].filter((row): row is Reading => row !== undefined);
  }
  const percentages = readings.filter(({ snapshot }) =>
    !isAvailabilitySnapshot(snapshot) && !isBalanceSnapshot(snapshot));
  return [tightest(percentages.length > 0 ? percentages : readings)]
    .filter((row): row is Reading => row !== undefined);
}

/**
 * One cell per provider, or one per meter.
 *
 * The filter is the same one the advice policy uses, so the cells and the
 * reason code leading them are always describing the same set of readings. A
 * provider with several meters shows its worst one, because a status row exists
 * to tell you what is about to stop you, and the meter closest to its cap is
 * that. The full set is one `openlimiter snapshot` away, and `meters all` puts
 * it back in the row for anyone who wants it there.
 *
 * `wide` is the terminal's 256 colour claim, handed straight to the shared bar
 * so a statusline cell and a table row draw the same reading in the same band
 * colour. Left off, the bar reads the environment for itself.
 */
export function statuslineCells(
  snapshots: readonly Snapshot[],
  now: string,
  order: readonly ProviderCode[],
  meters: StatuslineConfig["meters"],
  color: boolean,
  wide?: boolean,
  bars = true,
  hostProvider: ProviderCode | null = null,
  captions: StatuslineCaptions = "short"
): readonly StatuslineCell[] {
  const cells: StatuslineCell[] = [];
  // The plain line is an escape hatch for parsers, so it keeps its own captions.
  const caption = bars ? captionFor : plainCaptionFor;
  for (const provider of order) {
    const readings = readingsFor(snapshots, provider, now);
    if (readings.length === 0) continue;
    if (meters === "all") {
      for (const reading of readings) {
        if (isAvailabilitySnapshot(reading.snapshot)) {
          cells.push(availabilityCell(caption(reading.snapshot, hostProvider, captions, claudeFamilyCodesFor(reading.snapshot, snapshots)), reading.snapshot, now));
          continue;
        }
        const meterTag = caption(reading.snapshot, hostProvider, captions, claudeFamilyCodesFor(reading.snapshot, snapshots));
        if (providerMeterPresentation(provider, reading.snapshot.meter)?.valueSemantics === "balance") {
          cells.push(balanceCell(meterTag, reading.snapshot, staleTilde(false, reading.state === "stale", color), reading.state === "stale", color));
          continue;
        }
        cells.push(buildCell(
          meterTag,
          reading.snapshot,
          reading.state,
          now,
          color,
          wide,
          bars
        ));
      }
      continue;
    }
    for (const worst of worstReadings(provider, readings)) {
      const label = caption(worst.snapshot, hostProvider, captions, claudeFamilyCodesFor(worst.snapshot, snapshots));
      if (isAvailabilitySnapshot(worst.snapshot)) {
        cells.push(availabilityCell(label, worst.snapshot, now));
        continue;
      }
      if (providerMeterPresentation(provider, worst.snapshot.meter)?.valueSemantics === "balance") {
        cells.push(balanceCell(label, worst.snapshot, staleTilde(false, worst.state === "stale", color), worst.state === "stale", color));
        continue;
      }
      cells.push(buildCell(label, worst.snapshot, worst.state, now, color, wide, bars));
    }
  }
  return cells;
}

/** The compact one line style, with the same meter meanings as the bar style. */
export function renderPlainStatusline(
  advice: Advice,
  snapshots: readonly Snapshot[],
  now: string,
  order: readonly ProviderCode[],
  meters: StatuslineConfig["meters"],
  pollHint?: string,
  hostProvider: ProviderCode | null = null,
): string {
  // Readings decide whether there is a line; advice, fresh rows only, only heads it.
  const cells = statuslineCells(snapshots, now, order, meters, false, undefined, false, hostProvider);
  if (cells.length === 0) return "OpenLimiter UNKNOWN";
  const recommendation = advice.recommendation.code === "PREFER"
    ? " PREFER " + advice.recommendation.provider
    : " NONE";
  const unknown = advice.unknownProviders.length === 0
    ? ""
    : " UNKNOWN " + advice.unknownProviders.join(",");
  return "OpenLimiter " + advice.reason + " " + cells.map((cell) => cell.plain).join(" ") +
    recommendation + unknown + (pollHint === undefined ? "" : " " + pollHint);
}

/* -------------------------------------------------------- the weekly cell */

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Whether a poll refusal is recorded for a Claude login on this line: by the
 * desktop, per account, in `request-policy.json`, or by this tool's own poll
 * in its schedule. A refusal whose wait is over is no longer one.
 */
async function claudeRefused(snapshots: readonly Snapshot[], now: string, directory: string): Promise<boolean> {
  const at = Date.parse(now);
  const own = (await readAcquisitionSchedule(directory))["CLAUDE"];
  if (own?.refusalRevision !== undefined && Date.parse(own.nextAttemptAt) > at) return true;
  const policy = await readJsonFileSafely(path.join(directory, "request-policy.json"));
  const claude = policy.ok ? field(field(policy.value, "providers"), "claude") : undefined;
  return snapshots.some((snapshot) => {
    if (snapshot.provider !== "CLAUDE" || snapshot.accountId === undefined) return false;
    // Only a finite number is a deadline. Any other shape is no refusal, never a broken line.
    const until = field(field(claude, "accounts"), snapshot.accountId);
    return typeof field(field(claude, "refusal_revisions"), snapshot.accountId) === "string" &&
      typeof until === "number" && Number.isFinite(until) && until > at;
  });
}

/**
 * The cell that says why the Claude weekly bar is missing, or nothing.
 *
 * It appears while Claude has a reading on this line and no weekly, fresh or
 * stale. The switch is read from its one store of truth, as the cache reader
 * reads it (`readClaudePoll`): off says so, a recorded refusal says refused,
 * and otherwise the weekly is waiting for its next poll.
 */
export async function claudeWeeklyHint(
  snapshots: readonly Snapshot[],
  now: string,
  directory: string,
  pollOn?: boolean
): Promise<string | undefined> {
  if (!snapshots.some((snapshot) => snapshot.provider === "CLAUDE") ||
      readingsFor(snapshots, "CLAUDE", now).some(({ snapshot }) =>
        snapshot.meter.startsWith("SEVEN_DAY") && !isAvailabilitySnapshot(snapshot))) {
    return undefined;
  }
  if (!(pollOn ?? await readClaudePoll(directory))) return "7d off";
  return await claudeRefused(snapshots, now, directory) ? "7d refused" : "7d waiting";
}

/* ------------------------------------------------------------------ layout */

/**
 * Everything that is not a cell.
 *
 * The reason code, the recommendation and the unknown list are the same three
 * fields the 0.1.0 line carried and they carry the same words, moved to the
 * front so that the row can end wherever the cells end. They are never wrapped
 * and never dropped: a row of bars with no verdict in front of it is a picture,
 * not a status.
 */
export function statuslineHead(advice: Advice): string {
  const recommendation = advice.recommendation.code === "PREFER"
    ? " PREFER " + advice.recommendation.provider
    : " NONE";
  const unknown = advice.unknownProviders.length === 0
    ? ""
    : " UNKNOWN " + advice.unknownProviders.join(",");
  return "OpenLimiter " + advice.reason + recommendation + unknown;
}

function moreCell(dropped: number): StatuslineCell {
  const text = "+" + String(dropped) + " more";
  return { plain: text, painted: text, percent: Number.NEGATIVE_INFINITY };
}

/**
 * Fill the rows left to right and report where it got to.
 *
 * A cell is placed whole or not at all, so the break always lands between two
 * cells. Nothing is ever cut in half, because half a bar reads as a reading and
 * is not one.
 */
function packed(
  head: string,
  cells: readonly StatuslineCell[],
  width: number,
  rows: number,
  gap: string
): StatuslineCell[][] {
  const laid: StatuslineCell[][] = [];
  let index = 0;
  for (let row = 0; row < rows; row += 1) {
    const current: StatuslineCell[] = [];
    let used = row === 0 ? displayColumns(head) : 0;
    while (index < cells.length) {
      const cell = cells[index]!;
      const needed = used === 0
        ? displayColumns(cell.plain)
        : used + gap.length + displayColumns(cell.plain);
      if (needed > width) break;
      used = needed;
      current.push(cell);
      index += 1;
    }
    laid.push(current);
  }
  return laid;
}

function fittedCount(rows: readonly StatuslineCell[][]): number {
  return rows.reduce((total, row) => total + row.length, 0);
}

/**
 * The worst cells, restored to display order.
 *
 * When the row cannot hold everything, what it drops has to be the readings
 * that matter least, and the reading that matters least is the one furthest
 * from its cap. Ties keep display order, so the choice is stable between
 * redraws of the same data.
 */
function worstCells(
  cells: readonly StatuslineCell[],
  keep: number
): StatuslineCell[] {
  return cells
    .map((cell, index) => ({ cell, index }))
    .sort((left, right) =>
      right.cell.percent - left.cell.percent || left.index - right.index)
    .slice(0, keep)
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.cell);
}

function paintRows(head: string, rows: readonly StatuslineCell[][], gap: string): string {
  const lines: string[] = [];
  rows.forEach((row, index) => {
    const body = row.map((cell) => cell.painted).join(gap);
    if (index === 0) {
      lines.push([head, body].filter((part) => part !== "").join(gap));
      return;
    }
    if (body !== "") lines.push(body);
  });
  return lines.join("\n");
}

/** Every cell inside the budget, or null when they do not all fit. */
function stacked(
  head: string,
  cells: readonly StatuslineCell[],
  width: number,
  rows: number,
  gap: string
): string | null {
  const laid = packed(head, cells, width, rows, gap);
  return fittedCount(laid) === cells.length ? paintRows(head, laid, gap) : null;
}

/**
 * The worst cells that fit beside a `+N more` cell counting the rest. The
 * head is never dropped: when not even one cell fits, the head is the line.
 */
function shed(
  head: string,
  cells: readonly StatuslineCell[],
  width: number,
  rows: number,
  gap: string
): string {
  for (let keep = fittedCount(packed(head, cells, width, rows, gap)); keep >= 0; keep -= 1) {
    const line = stacked(head, [...worstCells(cells, keep), moreCell(cells.length - keep)], width, rows, gap);
    if (line !== null) return line;
  }
  return head;
}

export type StatuslineHost =
  | "claude"
  | "antigravity"
  | "grok"
  | "codex"
  | "shell";

export const STATUSLINE_HOSTS: readonly StatuslineHost[] = [
  "claude",
  "antigravity",
  "grok",
  "codex",
  "shell"
];

export function isStatuslineHost(value: string): value is StatuslineHost {
  return (STATUSLINE_HOSTS as readonly string[]).includes(value.toLowerCase());
}

export const PROVIDER_SHORT_TAGS: Readonly<Record<ProviderCode, string>> = {
  CLAUDE: "cl",
  CODEX: "cx",
  ANTIGRAVITY: "ag",
  GEMINI_CLI: "gm",
  GROK: "gk",
  KIMI: "km",
  CURSOR: "cu",
  HERMES: "hm",
  COMMANDCODE: "cm",
  COPILOT: "cp",
  AMP: "am",
  KIRO: "kr",
  CRUSH: "cr",
  OPENCODE: "oc",
  OPENROUTER: "or",
  MANUAL: "mn"
};

export const HOST_PROVIDER: Readonly<Record<StatuslineHost, ProviderCode | null>> = {
  claude: "CLAUDE",
  antigravity: "ANTIGRAVITY",
  grok: "GROK",
  codex: "CODEX",
  shell: null
};

export const BAR_CELL_SEPARATOR = " | ";
export const TEN_BLOCK_FULL = "█";
export const TEN_BLOCK_EMPTY = "░";

export function windowCode(snapshot: Snapshot): string {
  const presentation = providerMeterPresentation(snapshot.provider, snapshot.meter);
  const claude = snapshot.provider === "CLAUDE" ? claudeMeterPresentation(snapshot.meter) : null;
  if (claude !== null && (claude.model !== null || claude.labelKey === "claudeExtraUsage" || claude.labelKey === "claudeWeeklyOAuthApps")) {
    return claude.compactLabel.toLowerCase();
  }
  if (snapshot.unit === "CREDITS" || snapshot.window.kind === "lifetime") {
    return "";
  }
  const duration = snapshot.window.durationSeconds;
  const meterName = snapshot.meter.toUpperCase();
  if (meterName.includes("MONTH") || meterName === "ON_DEMAND_MONTHLY") return "mo";
  if (Object.hasOwn(LOGIN_TOOL_NAMES, snapshot.provider) && presentation) return presentation.compactLabel.toLowerCase();
  if (duration !== undefined && Number.isFinite(duration) && duration > 0) {
    if (duration % ONE_DAY === 0) return String(duration / ONE_DAY) + "d";
    if (duration % 3600 === 0) return String(duration / 3600) + "h";
    if (duration % 60 === 0) return String(duration / 60) + "m";
    return String(duration) + "s";
  }
  if (meterName === "FIVE_HOUR" || meterName === "SESSION") return "5h";
  if (meterName === "DAILY" || meterName === "DAY") return "1d";
  if (meterName === "WEEKLY" || meterName === "SEVEN_DAY") return "7d";
  if (meterName === "MONTHLY" || meterName === "MONTH") return "mo";
  return "";
}

/**
 * What a cell says about its meter before any tool tag: a window (`5h`), a
 * Claude model or extra (`fable7d`, `extra`), Antigravity's third party
 * windows, OpenRouter's `key`, `bal` for a balance, or nothing.
 */
function meterCaption(snapshot: Snapshot, familyCodes: readonly string[]): string {
  const provider = snapshot.provider;
  const presentation = providerMeterPresentation(provider, snapshot.meter, familyCodes);
  const claude = provider === "CLAUDE" ? claudeMeterPresentation(snapshot.meter, familyCodes) : null;
  if (claude !== null && (claude.model !== null || claude.labelKey === "claudeExtraUsage")) {
    return claude.compactLabel.toLowerCase();
  }
  if (provider === "ANTIGRAVITY" &&
      (snapshot.meter === "THIRD_PARTY_SESSION" || snapshot.meter === "THIRD_PARTY_WEEKLY")) {
    return presentation?.compactLabel.toLowerCase() ?? windowCode(snapshot);
  }
  if (provider === "OPENROUTER" && snapshot.meter === "KEY_LIMIT" && snapshot.availability === undefined) {
    return presentation?.compactLabel.toLowerCase() ?? "key";
  }
  const code = windowCode(snapshot);
  return code === "" && isBalanceSnapshot(snapshot) ? "bal" : code;
}

/**
 * The one caption rule used by bar cells, cells and availability (2.1.7, U46
 * and U48). Tagged puts the tool's tag on every cell; Short leaves only the
 * host tool's own cells untagged. A tag is always its own word: `cx 5h`,
 * `gk mo`, `or bal`, `cl fable7d`.
 */
export function captionFor(
  snapshot: Snapshot,
  hostProvider: ProviderCode | null,
  captions: StatuslineCaptions = "short",
  familyCodes: readonly string[] = []
): string {
  const tag = PROVIDER_SHORT_TAGS[snapshot.provider];
  const meter = meterCaption(snapshot, familyCodes);
  if (meter === "") return tag;
  return captions === "tagged" || hostProvider !== snapshot.provider ? tag + " " + meter : meter;
}

/** The captions of the plain `statusline.bars false` line, which never change. */
function plainCaptionFor(
  snapshot: Snapshot,
  hostProvider: ProviderCode | null,
  captions: StatuslineCaptions = "short",
  familyCodes: readonly string[] = []
): string {
  const provider = snapshot.provider;
  const presentation = providerMeterPresentation(provider, snapshot.meter, familyCodes);
  const claude = provider === "CLAUDE" ? claudeMeterPresentation(snapshot.meter, familyCodes) : null;
  if (claude !== null && (claude.model !== null || claude.labelKey === "claudeExtraUsage")) {
    return claude.compactLabel.toLowerCase();
  }
  if (provider === "ANTIGRAVITY" &&
      (snapshot.meter === "THIRD_PARTY_SESSION" || snapshot.meter === "THIRD_PARTY_WEEKLY")) {
    const scoped = presentation?.compactLabel.toLowerCase() ?? windowCode(snapshot);
    return captions === "tagged" || hostProvider !== provider
      ? PROVIDER_SHORT_TAGS[provider] + scoped
      : scoped;
  }
  if (provider === "OPENROUTER" && snapshot.meter === "KEY_LIMIT" && snapshot.availability === undefined) {
    const key = presentation?.compactLabel.toLowerCase() ?? "key";
    return captions === "tagged" || hostProvider !== provider
      ? PROVIDER_SHORT_TAGS[provider] + " " + key
      : key;
  }
  const code = windowCode(snapshot);
  if (code === "") return PROVIDER_SHORT_TAGS[provider];
  if (captions === "tagged" || hostProvider !== provider) {
    return PROVIDER_SHORT_TAGS[provider] + code;
  }
  return code;
}

function visibilityKey(snapshot: Snapshot): string {
  if (snapshot.provider === "CLAUDE") {
    const presentation = claudeMeterPresentation(snapshot.meter);
    if (presentation?.labelKey === "claudeWeeklyFable") return "fable";
    if (presentation?.labelKey === "claudeWeeklyOAuthApps") return "oauth-apps";
    if (presentation?.model !== null && presentation?.model !== undefined) {
      return presentation.model.split(/[\s-]+/u)[0]!.toLowerCase();
    }
    if (presentation?.labelKey === "claudeExtraUsage") return "extra";
  }
  return windowCode(snapshot).toLowerCase();
}

export function windowVisible(snapshot: Snapshot, visibility: Readonly<Record<string, boolean>>): boolean {
  const specific = visibility[visibilityKey(snapshot)];
  if (specific !== undefined) return specific;
  if (snapshot.provider === "CLAUDE" && claudeMeterPresentation(snapshot.meter)?.modelScoped) {
    return visibility["7d"] !== false;
  }
  return true;
}

export function tenBlockBar(value: number, unicode = true): string {
  const clamped = Math.min(100, Math.max(0, value));
  const filled = clamped > 0 ? Math.max(1, Math.floor(clamped / 10)) : 0;
  const empty = 10 - filled;
  return "[" + (unicode ? TEN_BLOCK_FULL : "#").repeat(filled) + (unicode ? TEN_BLOCK_EMPTY : ".").repeat(empty) + "]";
}

export function compactResetDuration(diffSec: number): string {
  if (diffSec >= 86_400) {
    const days = Math.floor(diffSec / 86_400);
    const hours = Math.floor((diffSec % 86_400) / 3600);
    return String(days) + "d" + (hours > 0 ? String(hours) + "h" : "");
  }
  if (diffSec >= 3600) {
    const hours = Math.floor(diffSec / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    return String(hours) + "h" + (mins > 0 ? String(mins) + "m" : "");
  }
  return diffSec >= 60 ? String(Math.floor(diffSec / 60)) + "m" : String(diffSec) + "s";
}

export function formatResetTime(resetAt: string | null | undefined, now: string): string {
  if (!resetAt) return "";
  const diffMs = new Date(resetAt).getTime() - new Date(now).getTime();
  const diffSec = Math.floor(diffMs / 1000);
  if (!Number.isFinite(diffSec) || diffSec <= 0) return "";
  // A reset arrow, so the time left never reads as a second window (2.1.7, U45).
  return "↻" + compactResetDuration(diffSec);
}

/**
 * One band, one colour, through the shared rule in `render.ts`: orange from
 * the 256 colour palette only where the terminal claims one (`wide`), and the
 * 16 colour yellow otherwise, which the `!` mark tells apart (2.1.7, U47).
 */
export function paintBand(
  text: string,
  value: number,
  state: "fresh" | "stale",
  wide = false
): string {
  /* A reading that could not be refreshed never paints as live: it is grey,
     whatever band its old value sat in. */
  if (state === "stale") return "\x1b[90m" + text + "\x1b[0m";
  return "\x1b[" + bandCode(pressureOf(value), wide) + "m" + text + "\x1b[0m";
}

// Undefined means automatic. Only an explicit choice asks for an unavailable meter.
function providerSelection(
  provider: ProviderCode, show: readonly string[], explicit: boolean,
  visibility: Readonly<Record<string, boolean>> = {}
): boolean | undefined {
  const id = provider.toLowerCase();
  return visibility[id] ?? (show.length === 0 && !explicit ? undefined :
    show.some(key => key.toLowerCase() === id || key.toLowerCase() === PROVIDER_SHORT_TAGS[provider]));
}

export function statuslineProviders(config: StatuslineConfig): readonly ProviderCode[] {
  return resolveProviderOrder(config.order).filter(provider =>
    providerSelection(provider, config.show, config.showMode === "explicit", config.visibility) !== false);
}

export function barStyleCells(
  snapshots: readonly Snapshot[],
  now: string,
  order: readonly ProviderCode[],
  host: StatuslineHost,
  show: readonly string[],
  metersSetting: StatuslineConfig["meters"],
  color: boolean,
  wide?: boolean,
  explicitSelection = false,
  visibility: Readonly<Record<string, boolean>> = {},
  unicode = true,
  inputCaptions: StatuslineCaptions = "short"
): readonly StatuslineCell[] {
  const cells: StatuslineCell[] = [];
  const hostProvider = HOST_PROVIDER[host];
  for (const provider of order) {
    const chosen = providerSelection(provider, show, explicitSelection, visibility);
    if (chosen === false) continue;

    const readings = readingsFor(snapshots, provider, now).filter(({ snapshot }) =>
      windowVisible(snapshot, visibility));
    // Nothing measured means nothing drawn, even for a provider someone chose.
    if (readings.length === 0) continue;

    let selectedReadings: Reading[] = [];
    if (provider === hostProvider) {
      selectedReadings = readings;
    } else if (metersSetting === "all") {
      selectedReadings = readings;
    } else {
      selectedReadings = worstReadings(provider, readings);
    }

    for (const reading of selectedReadings) {
      const { snapshot, state } = reading;
      /* Age alone marks nothing. A reading that could not be refreshed is grey
         with colour and keeps its tilde without; an estimate keeps its tilde. */
      const mark = staleTilde(snapshot.precision === "estimated", state === "stale", color);
      const grey = (text: string): string => color && state === "stale" ? paintBand(text, snapshot.value, "stale") : text;

      if (isAvailabilitySnapshot(snapshot)) {
        // A key with no cap has nothing to warn about; the balance cell says what is left.
        if (provider === "OPENROUTER" && snapshot.availability === "unlimited") continue;
        const tag = captionFor(snapshot, hostProvider, inputCaptions, claudeFamilyCodesFor(snapshot, snapshots));
        const plain = tag + " " + availabilityText(snapshot, now);
        const unknown = chosen && snapshot.availability !== "unlimited";
        cells.push({ plain: plain + (unknown ? " [?]" : ""), painted: plain +
          (unknown ? (color ? " \x1b[31m[?]\x1b[0m" : " [?]") : ""), percent: Number.NEGATIVE_INFINITY });
        continue;
      }

      if (isBalanceSnapshot(snapshot)) {
        cells.push(balanceCell(captionFor(snapshot, hostProvider, inputCaptions, claudeFamilyCodesFor(snapshot, snapshots)), snapshot, mark, state === "stale", color));
        continue;
      }

      if (provider === "OPENROUTER" && snapshot.meter === "KEY_LIMIT" &&
          snapshot.usedAmount !== undefined && snapshot.limitAmount !== undefined &&
          snapshot.currency === "USD") {
        const amount = mark + "$" + snapshot.usedAmount.toFixed(2) +
          "/$" + snapshot.limitAmount.toFixed(2);
        const caption = captionFor(snapshot, hostProvider, inputCaptions, claudeFamilyCodesFor(snapshot, snapshots));
        cells.push({ plain: caption + " " + amount, painted: caption + " " + grey(amount), percent: snapshot.value });
        continue;
      }

      if (snapshot.provider === "CLAUDE" && snapshot.meter === "EXTRA_USAGE" &&
          snapshot.usedAmount !== undefined && snapshot.limitAmount !== undefined &&
          snapshot.currency === "USD") {
        const amount = mark + "$" + snapshot.usedAmount.toFixed(2) +
          "/$" + snapshot.limitAmount.toFixed(2);
        const tag = captionFor(snapshot, hostProvider, inputCaptions, claudeFamilyCodesFor(snapshot, snapshots));
        cells.push({ plain: tag + " " + amount, painted: tag + " " + grey(amount), percent: snapshot.value });
        continue;
      }

      if (snapshot.usedAmount !== undefined && snapshot.currency === "USD") {
        const tag = captionFor(snapshot, hostProvider, inputCaptions, claudeFamilyCodesFor(snapshot, snapshots));
        const amount = mark + "$" + snapshot.usedAmount.toFixed(2);
        cells.push({ plain: tag + " spend " + amount, painted: tag + " spend " + grey(amount), percent: snapshot.value });
        continue;
      }

      const tag = captionFor(snapshot, hostProvider, inputCaptions, claudeFamilyCodesFor(snapshot, snapshots));

      const bar = tenBlockBar(snapshot.value, unicode);
      const percentStr = mark + Math.round(snapshot.value) + "%" + bandMark(snapshot.value, state) + manualAge(snapshot, state, now);
      const resetStr = formatResetTime(snapshot.resetAt, now).replace("↻", unicode ? "· " : "resets ");

      const label = tag;
      const plain = resetStr !== ""
        ? label + " " + bar + " " + percentStr + " " + resetStr
        : label + " " + bar + " " + percentStr;

      let painted = plain;
      if (color) {
        const paintedBar = paintBand(bar, snapshot.value, state, wide);
        const paintedPct = paintBand(percentStr, snapshot.value, state, wide);
        painted = resetStr !== ""
          ? label + " " + paintedBar + " " + paintedPct + " " + resetStr
          : label + " " + paintedBar + " " + paintedPct;
      }

      cells.push({
        plain,
        painted,
        percent: snapshot.value
      });
    }
  }

  return cells;
}

/** Words with no reading behind them, which go before any reading does. */
function noteCell(text: string): StatuslineCell {
  return { plain: text, painted: text, percent: Number.NEGATIVE_INFINITY };
}

/**
 * The bar line on the one row the owner's layout locks (2.1.7 fix round,
 * decision A): every reading when they fit, and the notes too when there is
 * room. Otherwise the readings closest to their caps by actual pressure, API
 * budget pressure included, back in display order, and a last cell counting
 * exactly the readings left out (Astra finding 6). The session head is
 * bounded first, so it never pushes out the tightest reading or the count
 * (finding 5).
 */
function oneRow(
  head: string,
  readings: readonly StatuslineCell[],
  notes: readonly StatuslineCell[],
  width: number
): string {
  const line = (lead: string, cells: readonly StatuslineCell[], key: "plain" | "painted"): string =>
    [lead, ...cells.map((cell) => cell[key])].filter((part) => part !== "").join(BAR_CELL_SEPARATOR);
  const fits = (lead: string, cells: readonly StatuslineCell[]): boolean =>
    displayColumns(line(lead, cells, "plain")) <= width;
  for (const cells of [[...readings, ...notes], readings]) {
    if (fits(head, cells)) return line(head, cells, "painted");
  }
  if (readings.length === 0) return truncateColumns(head, width);
  const ranked = readings
    .map((cell, index) => ({ cell, index }))
    .sort((left, right) => right.cell.percent - left.cell.percent || left.index - right.index);
  const shown = (keep: number): StatuslineCell[] => [
    ...ranked.slice(0, keep).sort((left, right) => left.index - right.index).map((entry) => entry.cell),
    ...(keep < readings.length ? [moreCell(readings.length - keep)] : [])
  ];
  const room = width - BAR_CELL_SEPARATOR.length - displayColumns(line("", shown(1), "plain"));
  const lead = room > 1 ? truncateColumns(head, room) : "";
  for (let keep = readings.length; keep >= 0; keep -= 1) {
    if (fits(lead, shown(keep))) return line(lead, shown(keep), "painted");
  }
  return "";
}

function renderBarStatusline(input: StatuslineLayoutInput): string {
  const { config } = input;
  const host = input.host ?? "claude";
  const quotas = barStyleCells(
    input.snapshots,
    input.now,
    resolveProviderOrder(config.order),
    host,
    config.show,
    config.meters,
    input.color,
    input.wide,
    config.showMode === "explicit",
    config.visibility,
    input.unicode,
    config.captions
  );
  const listed = new Set(config.show.map((entry) => entry.toLowerCase()));
  const apiMoney = moneyCells(input.apiSpend, {
    now: input.now,
    allowed: (name) => {
      const tag = name === "openrouter" ? "or" : MONEY_TAGS[name];
      return config.visibility?.[name] ??
        (config.show.length === 0 && config.showMode !== "explicit" || listed.has(name) || tag !== undefined && listed.has(tag));
    }
  }).map((cell): StatuslineCell => ({
    plain: cell.plain,
    painted: input.color && (cell.stale || cell.band !== null)
      ? cell.prefix + paintBand(cell.amount, cell.band ?? 0, cell.stale ? "stale" : "fresh", input.wide)
      : cell.plain,
    // Budget pressure where the source has a budget or a low balance band (finding 6).
    percent: cell.band ?? Number.NEGATIVE_INFINITY
  }));
  const session = input.session ?? {};
  const shown = (key: string): boolean => config.visibility?.[key] !== false;
  const parts: string[] = [];
  const identity = [shown("model") ? session.model : undefined, shown("effort") ? session.effort : undefined].filter(Boolean).join(" ");
  if (identity) parts.push(identity);
  // The folder is opt in: the line goes from model and effort straight to the
  // context window unless someone runs `openlimiter terminal show dir`.
  if (config.visibility?.["dir"] === true && session.dir) parts.push(session.dir);
  if (shown("ctx") && session.ctx !== undefined) parts.push("ctx " + Math.round(session.ctx) + "%");
  const head = parts.join(BAR_CELL_SEPARATOR);
  const notes = [shown("style") ? session.style : undefined, shown("7d") ? input.pollHint : undefined]
    .filter((note): note is string => Boolean(note))
    .map(noteCell);
  if (config.wrap !== false) {
    // The default: whole cells wrap onto up to three lines before any is dropped.
    const laid = (cells: readonly StatuslineCell[]): string =>
      stacked(head, [...cells, ...notes], config.width, 3, BAR_CELL_SEPARATOR) ??
      stacked(head, cells, config.width, 3, BAR_CELL_SEPARATOR) ??
      shed(head, cells, config.width, 3, BAR_CELL_SEPARATOR);
    // A terminal has no line spacing, so wrapped rows get a blank line between
    // them (owner, 2026-11-03); a space, so a host that drops empty lines keeps it.
    return laid([...quotas, ...apiMoney]).replaceAll("\n", "\n \n") || STATUSLINE_UNKNOWN;
  }
  return oneRow(head, [...quotas, ...apiMoney], notes, config.width) || STATUSLINE_UNKNOWN;
}

export interface StatuslineLayoutInput {
  advice: Advice;
  snapshots: readonly Snapshot[];
  now: string;
  config: StatuslineConfig;
  color: boolean;
  /** The terminal's 256 colour claim (`statuslineWide`): orange where true, the 16 colour yellow otherwise. */
  wide?: boolean;
  host?: StatuslineHost;
  session?: StatuslineSession;
  unicode?: boolean;
  /** The parsed `api-spend-v1.json`, when the desktop app has saved one. */
  apiSpend?: unknown;
  pollHint?: string;
}

/* ---------------------------------------------------------- terminal width */

function usableColumns(columns: number | undefined): number | null {
  return columns !== undefined && Number.isInteger(columns) && columns > 0 ? columns : null;
}

/** The columns of a terminal device opened by name, or undefined when it is not one. */
function deviceColumns(device: string): number | undefined {
  let fd = -1;
  try {
    fd = openSync(device, "r+");
    const stream = new WriteStream(fd);
    fd = -1; // the stream owns it from here and closes it on destroy
    const { columns } = stream;
    stream.destroy();
    return columns;
  } catch {
    return undefined;
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

export interface TerminalProbes {
  readonly stdout?: { readonly columns?: number };
  readonly stderr?: { readonly columns?: number };
  readonly platform?: NodeJS.Platform;
  /** Reads the columns of the controlling terminal device (`/dev/tty`); never asked on Windows. */
  readonly device?: (path: string) => number | undefined;
}

/**
 * The real width of the terminal this process belongs to, or null.
 *
 * A statusline host runs the command with its output piped, so the standard
 * streams usually say nothing; the controlling terminal is then opened by name
 * as a last resort. Any failure is null, never an exception.
 */
export function detectTerminalColumns(probes: TerminalProbes = {}): number | null {
  const { stdout = process.stdout, stderr = process.stderr, platform = process.platform, device = deviceColumns } = probes;
  const direct = usableColumns(stdout.columns) ?? usableColumns(stderr.columns);
  if (direct !== null) return direct;
  // A Windows host runs the status line in a hidden console that always reports
  // its default 120 columns, never the window the person sees: not a reading.
  if (platform === "win32") return null;
  try {
    return usableColumns(device("/dev/tty"));
  } catch {
    return null;
  }
}

/**
 * The column budget of one render: a column short of the detected terminal, so
 * the last column stays free, else the configured width. A width the person
 * set that is narrower than the terminal still wins; the default is unset.
 */
export function statuslineWidth(configured: number, detected: number | null): number {
  if (detected === null) return configured;
  return Math.min(detected - 1, configured === DEFAULT_STATUSLINE.width ? Infinity : configured);
}

/** What the statusline says when it has nothing bounded to say. */
export const STATUSLINE_UNKNOWN = "OpenLimiter UNKNOWN";

/**
 * Draw the whole line, stacking it rather than truncating it.
 *
 * The budget is `config.width`, which the statusline command sets from the
 * real terminal when it can find one (`statuslineWidth`); this function only
 * honours the number it is given.
 */
export function renderStatuslineLayout(input: StatuslineLayoutInput): string {
  const { advice, config } = input;
  if (config.style === "cells") {
    const cells = statuslineCells(
      input.snapshots.filter((snapshot) => windowVisible(snapshot, config.visibility ?? {})),
      input.now,
      statuslineProviders(config),
      config.meters,
      input.color,
      input.wide,
      true,
      HOST_PROVIDER[input.host ?? "claude"],
      config.captions
    );
    if (cells.length === 0) return STATUSLINE_UNKNOWN;
    const head = statuslineHead(advice);
    return stacked(head, cells, config.width, config.rows, CELL_GAP) ??
      shed(head, cells, config.width, config.rows, CELL_GAP);
  }

  return renderBarStatusline(input);
}

/**
 * Whether this render may paint.
 *
 * `NO_COLOR` wins over every setting, including `always`. It is the one
 * convention a person can set once, for every tool on the machine, and a
 * configuration file inside one tool is not the place to overrule it.
 */
export function statuslineColor(
  setting: StatuslineColor,
  environment: Readonly<Record<string, string | undefined>>,
  automatic: boolean,
  host?: StatuslineHost
): boolean {
  if (environment["NO_COLOR"] !== undefined) return false;
  if (setting === "never") return false;
  if (setting === "always") return true;
  // FORCE_COLOR decides where the setting leaves it to the environment (U47).
  const level = forceColorLevel(environment);
  if (level !== undefined) return level > 0;
  return automatic || host === "claude";
}

/**
 * FORCE_COLOR as the explicit level it names, read before any terminal hint
 * (Astra 2.1.7, finding 8): empty and `true` are 1, `false` is 0, a whole
 * number counts up to 3, and anything else names no level.
 */
function forceColorLevel(environment: Readonly<Record<string, string | undefined>>): number | undefined {
  const force = environment["FORCE_COLOR"];
  if (force === undefined) return undefined;
  if (force === "" || force.toLowerCase() === "true") return 1;
  if (force.toLowerCase() === "false") return 0;
  return /^\d+$/u.test(force) ? Math.min(3, Number(force)) : undefined;
}

/**
 * The 256 colour claim: FORCE_COLOR's level when it names one (2 or 3),
 * else the terminal's own, Windows Terminal among them (it sets
 * `WT_SESSION` and neither `TERM` nor `COLORTERM`).
 */
export function statuslineWide(environment: Readonly<Record<string, string | undefined>>): boolean {
  const level = forceColorLevel(environment);
  if (level !== undefined) return level >= 2;
  return supports256Color(environment) || environment["WT_SESSION"] !== undefined;
}

/** Node writes UTF8 on every OS; fall back only for an explicit encoding limitation. */
export function statuslineUnicode(environment: Readonly<Record<string, string | undefined>>): boolean {
  const locale = environment["LC_ALL"] || environment["LC_CTYPE"] || environment["LANG"];
  return environment["TERM"] !== "dumb" && !/^(C|POSIX)$/i.test(locale ?? "");
}
