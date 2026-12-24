/*
 * What a reading looks like on screen, once, for Home and the edge panel.
 *
 * Both surfaces run what the native side hands them through projectReadings
 * and draw it with renderLimits (and their agents with agents.js). The panel
 * can therefore never disagree with Home about which rows exist, what they are
 * called or which band they sit in. Home's one list adds a row for every tool
 * in play that has no reading yet, with the one step that gets it one.
 *
 * Nothing read off disk reaches innerHTML: the only markup set that way is
 * the constant artwork of a provider mark, a band shape or a state icon.
 */
import {
  LOGIN_TOOL_NAMES,
  claudeRowCounts,
  dedupeFailures,
  freshness,
  normalizeMetersReport,
  projectSnapshots,
  readSuppressions,
  visibleSnapshots,
} from "./engine/core/index.js";
import { bandForPercent, bandIconSvg, closestToLimit, providerMarkMarkup, windowRank } from "./engine/ui/provider-row.js";
import { balanceText, duration, meterLabel, money, meterPresentation, meterRank, providerCode, providerName, say, updatedLabel } from "./names.js";
import { loginState } from "./first-run.js";
import { arrange, byOrder } from "./reorder.js";

export { updatedLabel };

function parseJson(text) {
  if (typeof text !== "string" || text.trim() === "") return null;
  try { return JSON.parse(text); } catch { return null; }
}

/* The five fixes, in the order a person should take them. */
export const FIX_KINDS = Object.freeze(["switch_on", "sign_in", "reconnect", "open_app", "unsupported"]);

function readFlags(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((flag) => flag && typeof flag.provider === "string" && typeof flag.reason === "string" &&
    FIX_KINDS.includes(flag.fixKind) ? [{ provider: providerCode(flag.provider), reason: flag.reason, fixKind: flag.fixKind }] : []);
}

/**
 * Everything displayable right now, and everything that is not, as flags.
 *
 * Native code includes the manual meters. Validate the published rows
 * again at the boundary, including the time that passed during delivery.
 */
export function projectReadings(cacheText, now) {
  const failures = [];
  const cached = parseJson(cacheText);
  const cacheError = cached?.cacheError === "cache_unreadable" ? "cache_unreadable"
    : cached?.cacheError === "cache_invalid" || (cacheText != null && !Array.isArray(cached?.snapshots))
      ? "cache_invalid" : null;
  let rows = [];
  let flags = [];
  if (cached !== null && Array.isArray(cached.snapshots)) {
    const report = normalizeMetersReport(cached.snapshots);
    for (const provider of report.rejected) failures.push({ provider, category: "VALIDATION_REJECTED" });
    const suppressions = readSuppressions(cached.suppressions);
    if (suppressions.ok) {
      rows = visibleSnapshots({ snapshots: report.snapshots, suppressions: suppressions.suppressions });
      for (const suppression of suppressions.suppressions) failures.push({ provider: suppression.provider, category: "PROVIDER_DRIFT" });
    } else {
      // An unreadable suppression list cannot prove any cached row is still trustworthy.
      for (const provider of new Set(report.snapshots.map((row) => row.provider))) failures.push({ provider, category: "PROVIDER_DRIFT" });
    }
    flags = readFlags(cached.flags);
  }
  if (cached?.manualError === true) {
    failures.push({ provider: "MANUAL", category: "PAYLOAD_UNREADABLE" });
  }
  const projected = projectSnapshots(rows, now);
  return { snapshots: projected.snapshots, flags: [...flags, ...readFlags(projected.flags)], failures: dedupeFailures(failures), cacheError };
}

/** Providers a person switched off: native flags them, the window may remember more. */
export function switchedOff(flags, removed = []) {
  return new Set([...removed.map(providerCode), ...flags.filter((flag) => flag.fixKind === "switch_on").map((flag) => flag.provider)]);
}

/**
 * What is still displayable of rows already on screen, at `now`. When a read
 * fails the window keeps only these: fresh rows, and stale rows the data rules
 * still hold, drawn grey with their age rather than frozen as if current. A
 * Claude row counts only from the source the request switch selects as it
 * stands now (`pollOn`), so a number from the source it left never stays.
 */
export function holdReadings(snapshots, now, pollOn) {
  return projectSnapshots(snapshots.filter((row) => claudeRowCounts(row, pollOn === true)), now).snapshots;
}

/**
 * One Needs attention entry per provider that shows nothing, with its most
 * useful fix. A provider that still shows a measured row is not flagged: an old
 * account's leftovers are storage, not something a person has to act on. A
 * provider switched off is not flagged at all: that was the person's choice,
 * and the chooser can turn it back on.
 */
export function attentionFlags(flags, snapshots, removed = []) {
  const shown = new Set(snapshots.map((row) => providerCode(row.provider)));
  const off = switchedOff(flags, removed);
  const best = new Map();
  for (const flag of flags) {
    const held = best.get(flag.provider);
    if (shown.has(flag.provider) || off.has(flag.provider) ||
        (held && FIX_KINDS.indexOf(held.fixKind) <= FIX_KINDS.indexOf(flag.fixKind))) continue;
    best.set(flag.provider, flag);
  }
  return [...best.values()].sort((left, right) => FIX_KINDS.indexOf(left.fixKind) - FIX_KINDS.indexOf(right.fixKind) ||
    providerName(left.provider).localeCompare(providerName(right.provider)));
}

/* "4d 14h", "1h 55m", "12m": the time left, never below a minute. An empty
   string means the reset instant already passed; null means none was stated. */
export function timeLeft(resetAt, now) {
  if (!resetAt) return null;
  const left = Date.parse(resetAt) - Date.parse(now);
  if (!Number.isFinite(left)) return null;
  if (left <= 0) return "";
  return duration(Math.floor(left / 1000));
}

function windowView(row, now) {
  const presentation = meterPresentation(row.meter, row.provider);
  if (row.availability && presentation?.displayAvailability) {
    const noCap = row.availability === "unlimited" && row.meter === "KEY_LIMIT";
    const unlimitedCredits = row.provider === "CODEX" && row.meter === "CREDITS" && row.availability === "unlimited";
    return {
      key: row.meter,
      label: meterLabel(row.meter, row.provider),
      usedPercent: null,
      observedAt: row.observedAt,
      band: "none",
      value: say(noCap ? "noKeyCap" : unlimitedCredits ? "unlimitedCredits" : "unavailableScope"),
      limit: say(noCap ? "keyNoSpendingCap" : unlimitedCredits
        ? "creditBalanceLimitNotReported"
        : "managementKeyRequired"),
      unbounded: true,
      neutral: true,
      reset: null,
      moneyDetail: false,
    };
  }
  const hasMoney = Number.isFinite(row.usedAmount) && Number.isFinite(row.limitAmount) && typeof row.currency === "string";
  const balance = presentation?.valueSemantics === "balance";
  /* A tool that states only the money left, in its currency, with no total beside it. */
  const moneyLeft = balance && !hasMoney && row.kind === "money_balance" && typeof row.currency === "string";
  const unbounded = row.unit === "CREDITS" && !hasMoney && !balance;
  const usedPercent = unbounded ? null : Math.min(100, Math.max(0, row.value));
  const stale = freshness(row.observedAt, row.expiresAt, now) !== "fresh";
  return {
    key: row.meter,
    label: meterLabel(row.meter, row.provider),
    usedPercent: balance ? null : usedPercent,
    observedAt: row.observedAt,
    band: stale ? "stale" : balance || usedPercent === null ? "none" : bandForPercent(usedPercent),
    value: balance && hasMoney ? money(Math.max(0, row.limitAmount - row.usedAmount), row.currency)
      : balance ? balanceText(row)
      : hasMoney ? money(row.usedAmount, row.currency)
      : unbounded ? String(Math.floor(row.value * 100) / 100)
      : `${Math.floor(usedPercent)}%`,
    limit: balance && hasMoney ? say("accountBalanceDetail", {
      purchased: money(row.limitAmount, row.currency),
      used: money(row.usedAmount, row.currency),
    })
      : balance && !moneyLeft && Object.hasOwn(LOGIN_TOOL_NAMES, row.provider) ? say("localCredits")
      : hasMoney ? money(row.limitAmount, row.currency) : null,
    unbounded,
    neutral: balance,
    reset: timeLeft(row.resetAt, now),
    moneyDetail: Boolean(balance && hasMoney),
  };
}

/* Tightest first, by the one rule the Rail headline and the tray use. */
function tightestFirst(windows) {
  const rest = [...windows].sort((left, right) => windowRank(left.key) - windowRank(right.key) || left.key.localeCompare(right.key));
  const ordered = [];
  while (rest.length > 0) {
    const next = closestToLimit(rest);
    ordered.push(next);
    rest.splice(rest.indexOf(next), 1);
  }
  return ordered;
}

function orderedWindows(provider, windows) {
  if (provider !== "CLAUDE" && provider !== "KIMI") return tightestFirst(windows);
  return [...windows].sort((left, right) =>
    (meterRank(left.key, provider) ?? 90) - (meterRank(right.key, provider) ?? 90) ||
    left.key.localeCompare(right.key));
}

/**
 * One entry per provider, tightest window first and tightest provider first,
 * or in a person's own `order` (provider_order in Rust) when they chose one.
 *
 * The rows are already the active accounts only. If a provider still has two
 * (two accounts connected on purpose), they share its one card and the second
 * account's windows say so, by position, never by an id.
 */
export function limitsModel(snapshots, now, order = null) {
  const providers = new Map();
  /* The one projection decides what is still drawable at `now`: fresh rows,
     and stale rows it holds (a quiet source for seven days, a Claude status
     line row until its window resets). */
  for (const row of projectSnapshots(snapshots, now).snapshots) {
    const code = providerCode(row.provider);
    const accounts = providers.get(code) ?? new Map();
    providers.set(code, accounts);
    const meters = accounts.get(row.accountId ?? "") ?? new Map();
    accounts.set(row.accountId ?? "", meters);
    const held = meters.get(row.meter);
    // Repeated observations of one window: the latest is the reading.
    if (!held || Date.parse(row.observedAt) > Date.parse(held.observedAt)) meters.set(row.meter, row);
  }
  const model = [...providers].map(([code, accounts]) => {
    const windows = [...accounts.keys()].sort().flatMap((account, index) => [...accounts.get(account).values()].map((row) => {
      const view = windowView(row, now);
      if (index === 0) return view;
      // The count stays on the line of its word: "account 2" never breaks before the 2.
      return { ...view, label: say("accountOrdinal", { label: view.label, count: index + 1 }).replace(/ (?=\d+$)/u, "\u00a0") };
    }));
    /* A held reading says how old it is, by its oldest stale window. */
    const stale = windows.filter((window) => window.band === "stale").map((window) => window.observedAt).sort();
    return { code, name: providerName(code), windows: orderedWindows(code, windows), age: stale.length ? updatedLabel(stale[0], now) : null };
  });
  const headline = (provider) => Math.max(-1, ...provider.windows.map((window) => window.usedPercent ?? -1));
  return byOrder(model.sort((left, right) => headline(right) - headline(left) || left.name.localeCompare(right.name)), order);
}

function node(doc, tag, className, text) {
  const element = doc.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/* Constant artwork: the three dots a row's small menu opens from. */
const MORE_ICON = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>';

function art(doc, className, markup) {
  const element = node(doc, "span", className);
  element.setAttribute("aria-hidden", "true");
  element.innerHTML = markup;
  return element;
}

let gradients = 0;

/**
 * A provider's official mark, painted for any slot this window sizes: filled
 * in currentColor, or stroked for manual entry. Each copy gets its own
 * gradient ids, because a reference to a gradient inside a hidden tab draws
 * nothing at all.
 */
export function officialMark(provider) {
  const code = providerCode(provider);
  const markup = providerMarkMarkup(code) ?? "";
  if (!markup.startsWith("<svg")) return markup;
  const paint = code === "MANUAL"
    ? ' stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"'
    : ' fill="currentColor"';
  const copy = ++gradients;
  return markup.replace("<svg", `<svg focusable="false"${paint}`)
    .replace(/ol-(antigravity|gemini)-gradient/gu, `ol-$1-gradient-${copy}`);
}

export function markNode(doc, provider) {
  const code = providerCode(provider);
  const mark = art(doc, "q-mark", officialMark(code));
  mark.dataset.provider = code;
  return mark;
}

function resetText(window, compact) {
  return window.neutral ? window.limit ?? ""
    : window.limit !== null ? say("moneyOf", { amount: window.limit })
    : window.unbounded ? say("creditsSpent")
    : window.reset === null ? ""
    : window.reset === "" ? say(compact ? "now" : "resettingNow")
    : compact ? window.reset : say("resetsInValue", { time: window.reset });
}

export function limitRow(doc, window, compact = false) {
  const row = node(doc, "div", "q-row");
  row.dataset.band = window.band;
  row.dataset.detail = window.moneyDetail ? "money" : "plain";
  if (window.usedPercent === null) row.dataset.bar = "none";
  const value = node(doc, "span", "q-val");
  if (["yellow", "orange", "red"].includes(window.band)) value.append(art(doc, "q-shape", bandIconSvg(window.band)));
  value.append(node(doc, "span", "", compact || window.unbounded || window.neutral
    ? window.value
    : say("usedValue", { value: window.value })));
  const reset = resetText(window, compact);
  const children = [node(doc, "span", "q-lbl", window.label)];
  if (window.usedPercent !== null) {
    const bar = node(doc, "span", "q-bar");
    bar.setAttribute("role", window.neutral ? "status" : "progressbar");
    bar.setAttribute("aria-label", window.label);
    if (!window.neutral) bar.setAttribute("aria-valuemin", "0");
    if (!window.neutral) bar.setAttribute("aria-valuemax", "100");
    bar.setAttribute("aria-valuenow", String(Math.floor(window.usedPercent)));
    bar.setAttribute("aria-valuetext", window.neutral
      ? [window.value, window.limit].filter(Boolean).join(", ")
      : window.unbounded ? `${window.value} ${say("creditsSpent")}` : say("usedValue", { value: window.value }));
    const fill = node(doc, "i");
    fill.style?.setProperty("width", `${window.usedPercent}%`);
    bar.append(fill);
    children.push(bar);
  }
  children.push(value, node(doc, "span", "q-rst", reset));
  row.append(...children);
  return row;
}

export function limitsKey(model) {
  return JSON.stringify(model, (key, value) => {
    if (key === "age" || key === "reset") {
      return typeof value === "string" ? "string" : value;
    }
    return value;
  });
}

/* Rewrite only the ages and countdowns in place, block by provider code: a
   reorderable list may show its blocks in another order for a moment. */
export function patchLimits(mount, model, { compact = false } = {}) {
  const groups = new Map([...mount.querySelectorAll(".q-group")].map((group) => [group.dataset.provider, group]));
  for (const provider of model) {
    const group = groups.get(provider.code);
    if (!group) continue;
    const age = group.querySelector(".q-age");
    if (age) age.textContent = provider.age ?? "";
    const rows = group.querySelectorAll(".q-row");
    for (let j = 0; j < provider.windows.length; j++) {
      const window = provider.windows[j];
      const row = rows[j];
      if (!row) continue;
      const rst = row.querySelector(".q-rst");
      if (rst) rst.textContent = resetText(window, compact);
    }
  }
}

/* The panel's column headings, over the percentage and the countdown. The bars
   already speak their values, so these are for the eye only. */
function columnHeads(doc) {
  const head = node(doc, "div", "q-colhead");
  head.setAttribute("aria-hidden", "true");
  head.append(node(doc, "span"), node(doc, "span"), node(doc, "span", "", say("used")), node(doc, "span", "", say("resetsIn")));
  return head;
}

/* A row's one step: a button that calls its handler with the tool, and a
   short line beside it when that did not work. */
function stepButton(doc, provider, handlers) {
  const wrap = node(doc, "span", "q-tact");
  const status = node(doc, "span", "q-fstatus");
  status.setAttribute("role", "status");
  const { kind, label, title } = provider.action;
  const button = node(doc, "button", kind === "connect" ? "q-btn q-btn-primary" : "q-btn q-btn-ghost", label);
  button.type = "button";
  button.dataset.action = kind;
  if (title) button.setAttribute("title", title);
  button.addEventListener("click", async () => {
    if (button.disabled) return;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    status.textContent = "";
    try {
      const result = await handlers?.[kind]?.(provider.code, button);
      if (typeof result === "string") status.textContent = result;
      else if (result === false) status.textContent = say("fixFailed");
    } catch {
      status.textContent = say("fixFailed");
    } finally {
      button.disabled = false;
      button.setAttribute("aria-busy", "false");
    }
  });
  wrap.append(status, button);
  return wrap;
}

/* The small menu at the end of a row. Its owner fills it each time it opens,
   so it shows the switch and the fixes as they are now; `opened` keeps it
   open across a redraw. */
function moreMenu(doc, provider, more, opened) {
  const toggle = node(doc, "button", "q-more");
  toggle.type = "button";
  toggle.innerHTML = MORE_ICON;
  toggle.setAttribute("aria-label", say("moreFor", { name: provider.name }));
  const panel = node(doc, "div", "q-morepanel");
  const show = (open) => {
    toggle.setAttribute("aria-expanded", String(open));
    panel.hidden = !open;
    panel.replaceChildren();
    if (open) more(provider, panel);
    if (open) opened?.add(provider.code);
    else opened?.delete(provider.code);
  };
  toggle.addEventListener("click", () => show(panel.hidden));
  show(opened?.has(provider.code) === true);
  return { toggle, panel };
}

/* Constant artwork: the six dots a block is moved by. */
const GRIP_ICON = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false"><circle cx="5.75" cy="3.5" r="1.25"/><circle cx="10.25" cy="3.5" r="1.25"/><circle cx="5.75" cy="8" r="1.25"/><circle cx="10.25" cy="8" r="1.25"/><circle cx="5.75" cy="12.5" r="1.25"/><circle cx="10.25" cy="12.5" r="1.25"/></svg>';

/* The mark, with the grip a block is reordered by beside it, in the gutter
   left of it (the mark always shows): a real button, so a click, Enter or
   Space opens its menu (reorder.js). */
function handle(doc, provider) {
  const wrap = node(doc, "span", "q-handle");
  const grip = node(doc, "button", "q-grip");
  grip.type = "button";
  grip.innerHTML = GRIP_ICON;
  grip.setAttribute("aria-label", say("reorderFor", { name: provider.name }));
  grip.setAttribute("aria-haspopup", "menu");
  grip.setAttribute("aria-expanded", "false");
  wrap.append(grip, markNode(doc, provider.code));
  return wrap;
}

function drawGroup(doc, provider, { compact, handlers, more, opened, grips }) {
  const group = node(doc, "div", "q-group");
  group.dataset.providerCard = "";
  group.dataset.provider = provider.code;
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", provider.name);
  const head = node(doc, "div", "q-prov");
  head.append(grips ? handle(doc, provider) : markNode(doc, provider.code), node(doc, "span", "q-pname", provider.name));
  if (provider.age) head.append(node(doc, "span", "q-age", provider.age));
  if (provider.note) head.append(node(doc, "span", "q-tnote", provider.note));
  if (provider.action) head.append(stepButton(doc, provider, handlers));
  group.append(head);
  if (more) {
    const menu = moreMenu(doc, provider, more, opened);
    head.append(menu.toggle);
    group.append(menu.panel);
  }
  group.append(...provider.windows.map((window) => limitRow(doc, window, compact)));
  return group;
}

/* A block that is still listed takes its new content in place, keeping its
   grip and an open reorder menu: the grip may hold focus or the pointer. */
function refill(old, fresh) {
  const head = old.querySelector(".q-prov");
  const freshHead = fresh.querySelector(".q-prov");
  const kept = (child) => child.classList.contains("q-handle") || child.classList.contains("q-ordermenu");
  for (const child of [...head.children]) if (!kept(child)) child.remove();
  for (const child of [...freshHead.children]) if (!child.classList.contains("q-handle")) head.append(child);
  for (const child of [...old.children]) if (child !== head) child.remove();
  for (const child of [...fresh.children]) if (child !== freshHead) old.append(child);
}

/**
 * Draw a model: limitsModel rows, or inventoryModel rows on Home. `compact`
 * is the panel's column form. A row with no reading carries a muted note or
 * one step, a button that calls `handlers[kind](code)`; `more` adds the
 * small menu at the end of every row. `grips` makes the list reorderable
 * (reorder.js drives it): each block gets a grip, and blocks are kept by
 * provider code, so a redraw changes values in place.
 */
export function renderLimits(doc, mount, model, { compact = false, handlers = null, more = null, opened = null, grips = false } = {}) {
  const fresh = model.map((provider) => drawGroup(doc, provider, { compact, handlers, more, opened, grips }));
  if (!grips) {
    mount.replaceChildren(...(compact && model.length ? [columnHeads(doc)] : []), ...fresh);
    return;
  }
  const kept = new Map([...mount.querySelectorAll(".q-group")].map((group) => [group.dataset.provider, group]));
  const heads = mount.querySelector(".q-colhead");
  if (!compact || model.length === 0) heads?.remove();
  else if (heads === null) mount.insertBefore(columnHeads(doc), mount.children[0] ?? null);
  arrange(doc, mount, fresh.map((group) => {
    const old = kept.get(group.dataset.provider);
    if (!old) return group;
    refill(old, group);
    return old;
  }));
}

/**
 * Split the measured bars from the full connection inventory used by Tools.
 *
 * Usage keeps a row for a tool that is set up and waiting for its first
 * reading, and for one that needs its sign in, with the same step Connect
 * Tools offers: a connected tool never vanishes from Usage, and Usage never
 * says "No bars yet" over tools that are already connected.
 */
export function splitInventory(model = []) {
  const usage = [];
  const tools = [];
  for (const tool of model) {
    if (tool.windows.length > 0) {
      /* A failed read is said beside the readings it left, and on the tool. */
      usage.push(tool.state === "signingIn" ? { ...tool, extra: [] }
        : { ...tool, action: null, note: tool.failure ?? null, extra: [] });
      tools.push({ ...tool, windows: [], note: tool.failure ?? tool.note ?? (tool.state === "connected" ? say("connected") : null) });
    } else {
      tools.push(tool);
      if (tool.usage === "waiting") usage.push({ ...tool, extra: [] });
      if (tool.usage === "signin") usage.push({ ...tool, note: tool.note ?? say("fixSignInIssue"), extra: [] });
    }
  }
  return { usage, tools };
}

/* ------------------------------------------------------------ the inventory */

/* The ones among them that a new sign in fixes. */
const SIGNED_OUT = new Set(["NEEDS_AUTH", "AUTH_EXPIRED"]);

/* Fixes worth offering for another account of a tool that already reads. */
const ACCOUNT_FIXES = new Set(["sign_in", "reconnect", "open_app"]);

/* What a failed Claude usage request leaves on the account's ACQUISITION row
   (claude_oauth.rs), each said as a plain note: the readings it left keep
   their own aging look, and no step is offered for what only time or Claude
   Code can change. */
const CLAUDE_REQUEST_FAILURES = Object.freeze({
  expired_credentials: "claudeRequestRefused",
  access_denied: "claudeRequestRefused",
  rate_limited: "claudeRequestRateLimited",
  schema_drift: "claudeRequestDrift",
});
const requestFailure = (flag) => flag.provider === "CLAUDE" && Object.hasOwn(CLAUDE_REQUEST_FAILURES, flag.reason);

function claudeRequestNote(flags) {
  const flag = flags.find(requestFailure);
  return flag === undefined ? null : say(CLAUDE_REQUEST_FAILURES[flag.reason]);
}

/* A row and its dialog use the same decision, including when an older
   reading is still visible while the next one needs help. */
export function connectionView(code, view = {}, hasReading = false) {
  const { detections, connections = [], flags = [], claude, progress, removed = [] } = view;
  const detection = detections?.providers?.find((entry) => providerCode(entry.provider_id ?? entry.provider) === code);
  const own = flags.filter((flag) => flag.provider === code);
  const records = connections.filter((entry) => providerCode(entry.provider) === code);
  const active = records.filter((record) => record.active !== false);
  const name = providerName(code);
  const result = (state, note = null, action = null, usage) => ({ state, note, action, ...(usage ? { usage } : {}) });
  const connect = (label = say("connect")) => ({ kind: "connect", label, title: null });
  const check = (label = say("fixOpenAppAction"), title = null) => ({ kind: "check", label, title });
  const pending = progress?.get(code);
  if (removed.includes(code) || own.some((flag) => flag.fixKind === "switch_on")) return result("off", say("toolOff"));
  if (code === "AMP" && (pending?.state === "signedOut" ||
      !pending && detection?.accounts?.some(entry => entry.auth_state === "stale"))) {
    return result("signedOut", say("fixOpenAppDetail", { name }), check(), "signin");
  }
  if (pending?.state === "signedOut") return result("signedOut", pending.note, connect(say("fixSignInAgainIssue")), "waiting");
  if (pending?.state === "signingIn") return result("signingIn", pending.note, connect("Show code"), "waiting");
  if (pending) return result(pending.state, pending.note, pending.state === "failed" ? connect("Try again") : null, "waiting");
  if (records.length && !active.length && !hasReading && !detection?.accounts?.length) return result("paused", "Paused");
  const login = loginState(detection);
  const present = login === "present";
  const signedOut = login === "logged_out";
  const account = detection?.accounts ?? [];
  const flag = own.find((item) => item.fixKind === "sign_in") ?? own[0];
  const waiting = (note) => result("waiting", note, null, "waiting");
  const missing = account.some((entry) => entry.recovery === "install_cli");
  if (missing) return result("missing", say("cliNotFound", { name }), check());
  const failure = code === "CLAUDE" ? claudeRequestNote(own) : null;
  if (failure) return { ...result("failed", failure, null, "waiting"), failure };
  if (code === "ANTIGRAVITY") {
    if (detection?.statusline_state === "disabled") return result("disabled", say("antigravityStatusLineDisabled"), check());
    if (detection?.statusline_state === "legacy") return result("setup", say("antigravityStatusLineLegacy"), connect(say("setupAntigravityStatusLine")));
    if (detection?.statusline_configured === true) return hasReading ? result("connected") : waiting(usageTrigger(code));
    if (present || signedOut || hasReading || records.length || flag) return result("setup", null, connect(say("setupAntigravityStatusLine")));
  }
  if (code === "CLAUDE") {
    if (own.some((item) => item.reason === "awaiting_statusline")) return waiting(usageTrigger(code));
    if (claude === "DETECTED") return result("setup", null, connect("Set up"));
    if (claude === "READY_TO_ENABLE" || claude === "CONNECTED") return hasReading ? result("connected") : waiting(usageTrigger(code));
    if (present || signedOut) return result("setup", null, connect("Set up"));
  }
  if (hasReading && !signedOut) return result("connected");
  if (Object.hasOwn(LOGIN_TOOL_NAMES, code)) {
    // Only display the fixed responses the reader can publish.
    const note = ["toolNoLimit", "toolMoved", "kiroProfile", "kiroRegion"].map(key => say(key))
      .find(text => account.some(row => row.collection_state === "fallback" && row.message === text));
    if (note) return result("unsupported", note);
  }
  if (code === "GEMINI_CLI" && flag?.reason === "quota_unavailable") return result("unsupported", say("geminiCliConsumerRetired"));
  if (flag?.fixKind === "unsupported") return result("unsupported", say("fixUnsupportedIssue"));
  if (flag?.reason === "account_unresolved") return result("signedOut", null, check(undefined, say("fixToolDetail", { name })));
  if (code === "CODEX" && present && active.some((record) => SIGNED_OUT.has(record.state) || record.state === "ERROR")) return result("found", null, connect("Read now"), "waiting");
  if (active.some((record) => SIGNED_OUT.has(record.state))) return result("signedOut", null, connect(), "signin");
  if (active.some((record) => record.state === "ERROR") || flag?.fixKind === "reconnect") return result("failed", null, connect());
  if (signedOut || flag?.fixKind === "sign_in") return result("signedOut", null, check(say("fixSignInAgainIssue"), say("fixToolDetail", { name })), "signin");
  if (flag?.fixKind === "open_app") return result("failed", null, check(undefined, say("fixOpenAppDetail", { name })));
  if (present) return result("found", null, connect("Read now"), "waiting");
  if (active.length) return waiting(say("waitingFirstReading"));
  return result("missing", null, check());
}

export function usageTrigger(code) {
  if (code === "CLAUDE") return "Send a message in Claude Code to see your limits.";
  if (code === "ANTIGRAVITY") return "Run /usage in Antigravity CLI to see your limits.";
  return say("waitingFirstReading");
}

/** A missing tool belongs in the chooser. Only tools in play have a row. */
export function inventoryModel(view = {}, now) {
  const { snapshots = [], flags = [], detections, connections = [], configured = [], removed = [], claude, order, progress } = view;
  const measured = limitsModel(snapshots, now, order);
  const shown = new Set(measured.map((tool) => tool.code));
  const off = switchedOff(flags, removed);
  const detected = (detections?.providers ?? []).filter((entry) => loginState(entry) !== "absent");
  const inPlay = new Set([
    ...(["DETECTED", "READY_TO_ENABLE", "CONNECTED"].includes(claude) ? ["CLAUDE"] : []),
    ...detected.map((entry) => providerCode(entry.provider_id ?? entry.provider)),
    ...connections.map((entry) => providerCode(entry.provider)),
    ...flags.filter((flag) => flag.fixKind !== "switch_on").map((flag) => flag.provider),
    ...configured.map(providerCode),
    ...(progress?.keys() ?? []),
  ]);
  const waiting = [...inPlay]
    .filter((code) => code && !shown.has(code) && !off.has(code))
    .sort((left, right) => providerName(left).localeCompare(providerName(right)))
    .map((code) => ({ code, name: providerName(code), windows: [], age: null }));
  return [...measured, ...waiting].map((tool) => ({
    ...tool,
    ...connectionView(tool.code, view, shown.has(tool.code)),
    extra: shown.has(tool.code)
      ? flags.filter((flag) => flag.provider === tool.code && ACCOUNT_FIXES.has(flag.fixKind) && !requestFailure(flag)) : [],
  }));
}

/**
 * The words for one fix. `route` is "connect" when this window has its own
 * connect flow for the provider, "rescan" when the sign in lives in the tool
 * itself (the person signs in there, then checks again), or "none".
 */
export function fixWords(flag, route) {
  /* Two Claude states say what actually happened, not a generic refresh. */
  if (flag.reason === "account_unresolved") {
    return { issue: "fixSignInAgainIssue", detail: "fixToolDetail", action: route === "connect" ? "fixSignInAction" : "fixOpenAppAction" };
  }
  if (flag.reason === "awaiting_statusline") return { issue: "fixWaitingIssue", detail: "fixWaitingDetail", action: "fixOpenAppAction" };
  if (flag.fixKind === "unsupported" || route === "none") {
    return { issue: "fixUnsupportedIssue", detail: "fixUnsupportedDetail", action: null };
  }
  if (flag.fixKind === "open_app") return { issue: "fixOpenAppIssue", detail: "fixOpenAppDetail", action: "fixOpenAppAction" };
  const words = flag.fixKind === "sign_in" ? "SignIn" : "Reconnect";
  return route === "connect"
    ? { issue: `fix${words}Issue`, detail: `fix${words}Detail`, action: `fix${words}Action` }
    : { issue: `fix${words}Issue`, detail: "fixToolDetail", action: "fixOpenAppAction" };
}
