/**
 * The Pro plan, and the API keys on the one screen.
 *
 * Both are where a person meets the paid layer, and both keep the same
 * promise: nothing functional and local is behind the plan. The plan card
 * sells hosted work and more than one account; it never sells a meter. The
 * key rows draw the local API money, which is Free, so nothing here checks an
 * entitlement before drawing an amount.
 *
 * Saved keys share the amount renderer with Usage. Only the tool dialog
 * takes input. Each source shows only its own samples.
 *
 * The UI never runs its own poll. Rust owns the cadence, so a manual refresh
 * reports a too soon answer rather than retrying behind it.
 */
import { forgetProStatus, openLink, proCheckoutUrl, proPortalUrl, proRefresh, proService, proStatus, BACKEND_ABSENT } from "./backend.js";
import { money, say, updatedLabel } from "./names.js";
import proList from "../../web/lib/pro-features.json" with { type: "json" };

/* The one list of what Pro adds, the file the site, the hub and the phone
   read too, keyed by the feature code a signed token carries (pro.rs). The
   build turns the file into a module beside the window's own. */
export const FEATURES = Object.freeze(proList.features.map((feature) =>
  Object.freeze({ key: feature.entitlement, label: feature.label })));

/* The service says trialing; this window has always said trial. Both are
   listed so a plan state never renders as its own raw code. */
const PLAN_NAMES = {
  free: "Free",
  active: "Pro",
  trial: "Pro trial",
  trialing: "Pro trial",
  past_due: "Pro, payment failed",
  canceled: "Pro, ending",
  comped: "Pro",
};

const TRIAL_STATES = new Set(["trial", "trialing"]);
/* The states pro_status reports while a verified token is inside its signed
   window. Rust empties the features outside it. */
const ENTITLED_STATES = new Set(["active", "refresh_due", "grace"]);

/**
 * Whether the validated status unlocks Pro on this machine.
 *
 * Read from the verified state and its features, never from the plan name:
 * a past due plan is Pro until its signed window closes, and an expired
 * token still names the plan it once had.
 */
export function proEntitled(pro) {
  return ENTITLED_STATES.has(pro?.state) && Array.isArray(pro?.features) && pro.features.length > 0;
}

export const PRO_CHANGED = "openlimiter:pro-changed";

/** Ask the service for a fresh entitlement, then let every gated control repaint. */
export async function refreshEntitlement(api = { proRefresh }, target = globalThis) {
  const owner = card;
  if (owner.refresh) return owner.refresh;
  owner.refresh = api.proRefresh();
  const result = await owner.refresh;
  if (owner !== card) return result;
  owner.refresh = null;
  forgetProStatus();
  /* The service moved this device's token chain past what it holds. Nothing
     here repairs that by itself, so the plan card offers Reconnect and
     keeps saying it until a refresh succeeds. */
  card.staleGrant = !result.ok && result.kind === "stale_grant";
  target.dispatchEvent(new CustomEvent(PRO_CHANGED));
  return result;
}

/**
 * Whole days left in a trial, from the instant the service reported.
 *
 * The server starts the trial and this window never starts one, so this is a
 * reading rather than a decision. A trial whose end is in the past reads as
 * zero rather than as a negative number nobody can act on.
 */
export function trialDaysRemaining(trialEndsAt, now = Date.now()) {
  const at = Date.parse(String(trialEndsAt ?? ""));
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 86_400_000));
}

/** "Pro trial, 12 days left", said the way a person counts days. */
export function trialSentence(days) {
  if (days === null) return "Pro trial running";
  if (days === 0) return "Pro trial, ending today";
  if (days === 1) return "Pro trial, 1 day left";
  return "Pro trial, " + String(days) + " days left";
}

const TICK =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.4 8.4 3 3 6.2-7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
export const LOCK =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.4" y="7" width="9.2" height="6.6" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';

function escapeText(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/* ---------------------------------------------------------------- the plan */

/**
 * The plan card the menu shows: its name, what it holds, and its one way on.
 * A stale grant (the service moved this device's token chain) leads with one
 * line and Reconnect; app.js handles the press without revoking anything.
 */
export function planMarkup(pro, trialDays, staleGrant = false) {
  const isPro = proEntitled(pro);
  const planState = isPro ? (pro.plan_state ?? "active") : "free";
  const name = TRIAL_STATES.has(planState) ? trialSentence(trialDays) : (PLAN_NAMES[planState] ?? planState);
  return (
    '<div class="plan-card" data-state="' + escapeText(planState) + '" id="pro-plan">' +
    (staleGrant
      ? '<div class="plan-stale"><strong>Pro needs to reconnect</strong>' +
        '<button type="button" class="primary" id="pro-reconnect">Reconnect</button></div>'
      : "") +
    '<div class="plan-headline"><span class="plan-name">' + escapeText(name) + "</span>" +
    (isPro ? '<span class="badge" data-tone="accent">Active</span>' : "") +
    "</div>" +
    '<ul class="feature-list">' +
    FEATURES.map((feature) => {
      const on = pro?.[feature.key] === true || (pro?.features ?? []).includes(feature.key);
      return '<li data-on="' + String(on) + '">' + (on ? TICK : LOCK) + "<span>" + escapeText(feature.label) + "</span></li>";
    }).join("") +
    "</ul>" +
    '<div class="button-row">' +
    (isPro
      ? '<button type="button" id="pro-portal">Manage billing</button>' +
        '<button type="button" id="pro-refresh-plan">Refresh</button>'
      /* The client never starts a trial or a price. Checkout is hosted, and
         two buttons keep the yearly price as findable as the monthly one. */
      : '<button type="button" class="primary" id="pro-upgrade-monthly">Pro, $5 a month</button>' +
        '<button type="button" id="pro-upgrade-yearly">$50 a year</button>') +
    "</div>" +
    '<p class="note tight" id="pro-billing-note" role="status"></p>' +
    "</div>"
  );
}

/* The service does not say which kind of device a grant is, so a row says
   when it was last seen instead of guessing. */
export function lastSeen(device) {
  return typeof device.last_seen_at === "number"
    ? "Last seen " + new Date(device.last_seen_at).toLocaleString()
    : "Not seen yet";
}

export function devicesMarkup(devices, cap, note = "") {
  if (devices.length === 0) {
    return '<p class="note">No device is registered yet.</p>';
  }
  return (
    '<p class="cap-line"><span>' +
    String(devices.length) +
    " of " +
    String(cap) +
    " devices in use</span>" +
    (devices.length > 1
      ? '<button type="button" class="small danger" id="pro-revoke-others">Disconnect every other device</button>'
      : "") +
    "</p>" +
    '<p class="note tight" id="pro-devices-note" role="status">' + escapeText(note) + "</p>" +
    devices
      .map(
        (device) =>
          '<div class="device-row"><span class="device-body"><strong>' +
          escapeText(device.name ?? device.id) +
          "</strong><span>" +
          escapeText(lastSeen(device)) +
          "</span></span>" +
          (device.current === true
            ? '<span class="badge" data-tone="ok">This device</span>'
            : '<button type="button" class="small danger" data-revoke="' +
              escapeText(device.id) +
              '">Revoke</button>') +
          "</div>"
      )
      .join("") +
    /* The service ends device grants here. A browser holds its own session. */
    (devices.length > 1 ? '<p class="note tight">Browsers stay signed in. Sign out there to end them.</p>' : "")
  );
}

const emptyCard = () => ({ mount: null, staleGrant: false, billing: false, note: "", devices: [], read: 0 });
let card = emptyCard();

export function resetProAccount() {
  window.clearTimeout(card.timer);
  if (card.mount) card.mount.innerHTML = "";
  card = emptyCard();
  forgetProStatus();
  window.dispatchEvent(new CustomEvent(PRO_CHANGED));
}

// Sleep can move the clock past the deadline without running the timer.
export function checkPlanEnd() {
  if (!Number.isFinite(card.end)) return;
  window.clearTimeout(card.timer);
  const left = card.end - Date.now();
  if (left > 0) {
    // A full trial can exceed the largest browser timeout.
    card.timer = window.setTimeout(checkPlanEnd, Math.min(left, 2_147_483_647));
    return;
  }
  card.end = null;
  void refreshEntitlement();
}

/**
 * The menu's plan block: the card, then the Pro devices when there are any.
 * `note` is why the press that asked for this redraw did not work.
 */
export async function renderPro(mount, note = "") {
  card.mount = mount;
  if (mount === null) return;

  const owner = card;
  const read = ++card.read;
  const asked = Date.now();
  const [proResult, devicesResult, accountResult] = await Promise.all([
    proStatus(),
    proService("device_status", {}),
    proService("account_status", {}),
  ]);
  if (owner !== card || read !== card.read) return;

  if (!proResult.ok && proResult.reason === BACKEND_ABSENT) {
    mount.innerHTML = '<p class="note">Plan unavailable in this build.</p>';
    return;
  }

  const pro = proResult.ok ? proResult.value : null;
  /* An unanswered read keeps the last known list and says so. A session that
     ended has no devices to show. */
  if (devicesResult.ok) card.devices = devicesResult.value?.devices ?? [];
  else if (devicesResult.kind === "no_session") card.devices = [];
  else note ||= "Could not refresh your devices.";
  const devices = card.devices;
  /* The trial's end is the service's fact, read here and never invented. A
     window with no answer says "Pro trial running" rather than a made up
     number of days. */
  const trialDays = accountResult.ok
    ? trialDaysRemaining(accountResult.value?.entitlement?.trial_ends_at)
    : null;
  const row = accountResult.value?.entitlement;
  const trial = TRIAL_STATES.has(row?.plan_state) || TRIAL_STATES.has(pro?.plan_state);
  const hostedEnd = Date.parse(trial ? row?.trial_ends_at
    : row?.plan_state === "past_due" ? row.past_due_until : row?.current_period_end);
  // Rust honours a signed grant through grace, even after its refresh is due.
  const localEnd = proEntitled(pro) ? (pro.grace_until ?? pro.expires_at) * 1000 : null;
  if (card.timer != null) window.clearTimeout(card.timer);
  // An end that passed while the answers were on their way asks once more.
  card.end = Math.min(...[hostedEnd, localEnd].filter((end) => end > asked));
  checkPlanEnd();

  mount.innerHTML =
    planMarkup(pro, trialDays, card.staleGrant) +
    (devices.length > 0 ? '<div class="plan-devices">' + devicesMarkup(devices, pro?.device_cap ?? 1, note) + "</div>"
      : note && proEntitled(pro) ? '<p class="note tight" id="pro-devices-note" role="status">' + escapeText(note) + "</p>" : "");

  wirePro();
}

const CHECKOUT_FAILED = "Checkout could not be opened.";
const billingActions = [
  ["pro-upgrade-monthly", "monthly", CHECKOUT_FAILED],
  ["pro-upgrade-yearly", "yearly", CHECKOUT_FAILED],
  ["pro-portal", null, "Billing could not be opened."],
];

function paintBilling() {
  for (const [id] of billingActions) {
    const button = document.getElementById(id);
    if (button) button.disabled = card.billing;
  }
  const note = document.getElementById("pro-billing-note");
  if (note) note.textContent = card.note;
}

/** The opener confirms dispatch only. A person may need to press again. */
export async function openHosted(answer, done, failed, open = openLink) {
  const opened = answer.ok && (await open(answer.value)).ok;
  return opened ? done : answer.message ?? failed;
}

function wirePro() {
  const owner = card;
  paintBilling();
  for (const [id, plan, failed] of billingActions) {
    document.getElementById(id)?.addEventListener("click", async () => {
      if (owner !== card || card.billing) return;
      card.billing = true;
      card.note = "Opening in your browser.";
      paintBilling();
      try {
        const answer = plan === null ? await proPortalUrl("manage") : await proCheckoutUrl(plan);
        if (owner === card) owner.note = await openHosted(answer, "Continue in your browser.", failed);
      } catch {
        owner.note = failed;
      } finally {
        owner.billing = false;
        if (owner === card) paintBilling();
      }
    });
  }
  document.getElementById("pro-refresh-plan")?.addEventListener("click", async () => {
    await refreshEntitlement();
  });
  document.getElementById("pro-revoke-others")?.addEventListener("click", async () => {
    const result = await proService("revoke_other_devices", {});
    if (owner !== card) return;
    await renderPro(card.mount, result.ok ? "" : "Your other devices were not disconnected. Try again.");
  });
  for (const control of document.querySelectorAll("[data-revoke]")) {
    control.addEventListener("click", async () => {
      const result = await proService("revoke_device", { device_id: control.getAttribute("data-revoke") });
      if (owner !== card) return;
      await renderPro(card.mount, result.ok ? "" : "That device was not disconnected. Try again.");
    });
  }
}

/* ---------------------------------------------------------------- API keys */

/**
 * The one line above the first Save, and the version Save sends with
 * `confirmed`. A change to the line is a new version (version 1 was contract
 * 4.2's disclosure).
 */
export const KEY_CONSENT = Object.freeze({
  version: 2,
  text: "Saving lets OpenLimiter check this provider's billing. Keys stay on this device.",
});

export const OPENCODE_KEY = Object.freeze({
  kind: "quota", name: "OpenCode", mark: "OPENCODE", provider: "opencode",
  placeholder: "API key", url: "https://opencode.ai/auth", credentialKind: "opencode_api_key",
});

/* One row each, in this order. `mark` is the provider code whose official
   mark the row wears. */
export const KEY_PROVIDERS = Object.freeze([
  { id: "openrouter", name: "OpenRouter", mark: "OPENROUTER", placeholder: "API key", url: "https://openrouter.ai/settings/keys" },
  { id: "openai", name: "OpenAI", mark: "CODEX", placeholder: "Admin key", url: "https://platform.openai.com/settings/organization/admin-keys" },
  { id: "anthropic", name: "Anthropic", mark: "CLAUDE", placeholder: "Admin key", url: "https://console.anthropic.com/settings/admin-keys" },
  { id: "xai", name: "xAI", mark: "GROK", placeholder: "Management key", team: true, url: "https://console.x.ai" },
  { id: "moonshot", name: "Moonshot", mark: "KIMI", placeholder: "API key", url: "https://platform.moonshot.ai/console/api-keys" },
  { id: "deepseek", name: "DeepSeek", mark: "DEEPSEEK", placeholder: "API key", url: "https://platform.deepseek.com/api_keys" },
]);

// English catalog for the key rows. L7 owns translations.
export const KEYS_EN = Object.freeze({
  save: "Save",
  getKey: "Get key",
  team: "Team ID",
  checking: "Checking key",
  saved: "Key saved",
  refresh: "Refresh {name}",
  remove: "Remove {name}",
  confirmRemove: "Press again to remove {name}",
  keepKey: "Do not remove {name}",
  readings: "Remove the key. Its saved readings on this computer:",
  keep: "Keep readings",
  delete: "Delete readings",
  incomplete: "Incomplete",
  unavailable: "Unavailable",
  tooLow: "Too low for API calls",
  cny: "Reported in CNY",
  thisMonth: "spent this month",
  lastMonth: "last month",
  inMonth: "spent in {month}",
  balance: "balance",
  inferenceKey: say("openrouterKeyAllowance"),
  managementKey: say("openrouterAccountBalance"),
  managementKeyRequired: say("managementKeyRequired"),
});

const fill = (text, values) => text.replace(/\{(\w+)\}/gu, (_, name) => String(values[name] ?? ""));

/* A key the provider refused, by what kind of key each one wants. */
const REFUSED_KEY = {
  openai: "Project key won't work, use an Admin key",
  anthropic: "Workspace key won't work, use an Admin key",
  xai: "Wrong key or team ID",
};

/**
 * One short line that says what to do, for a refusal on Save (the backend's
 * failure kind) or a source's stored status.
 */
export function keyError(provider, kind) {
  switch (kind) {
    case "ineligible_or_revoked":
    case "unauthorized":
    case "authentication":
      return REFUSED_KEY[provider] ?? "Key not accepted, paste a new one";
    case "invalid_input":
      return provider === "xai" ? "Wrong team ID" : "Check the key and save again";
    case "keyring_unavailable":
      return "Keyring unavailable, try again";
    case "rate_limited":
      return "Rate limited, try again later";
    case "too_soon":
      return "Try again in a few minutes";
    case "storage":
      return "Could not save, try again";
    default:
      return "Could not reach the provider, try again";
  }
}

/* Statuses that keep the key but could not read it this time. */
const UNAVAILABLE = new Set(["rate_limited", "temporarily_unavailable", "response_drift", "unsafe_destination"]);
/* Completeness words that are not a whole period (api_spend.rs). */
const PARTIAL = new Set(["period_incomplete", "since_connected"]);
/* Connection states in which OpenRouter's stored key cannot read. */
const KEY_REFUSED = new Set(["NEEDS_AUTH", "AUTH_EXPIRED"]);

/**
 * What period an amount covers, from the sample's own month (a UTC month,
 * as Rust stamps it): this month, last month, an older month by name, or a
 * balance, which has no period. Last month is never called this month.
 */
export function periodLabel(sample, now) {
  if (sample?.metricKind === "balance") return KEYS_EN.balance;
  const [year, month] = String(sample?.month ?? "").split("-").map(Number);
  if (!Number.isInteger(year) || !Number.isInteger(month)) return "";
  const at = new Date(now);
  const current = at.getUTCFullYear() * 12 + at.getUTCMonth();
  const observed = year * 12 + (month - 1);
  if (observed === current) return KEYS_EN.thisMonth;
  if (observed === current - 1) return KEYS_EN.lastMonth;
  const name = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(Date.UTC(year, month - 1, 1));
  return fill(KEYS_EN.inMonth, { month: name });
}

function spendRow(base, source, sample, many, now) {
  const row = { ...base, kind: "spend", sourceId: source.id, keyLabel: source.keyLabel, label: many ? source.keyLabel : null };
  if (source.status === "ineligible_or_revoked") {
    return { ...row, state: "error", error: keyError(base.provider, source.status) };
  }
  if (source.status === "keyring_unavailable") return { ...row, state: "error", error: keyError(base.provider, source.status) };
  /* A key saved or replaced has not read yet, so no amount here can be its own. */
  if (source.status === "pending_validation") return { ...row, state: "checking" };
  const badges = [
    ...(source.status === "observed_incomplete" || (sample?.metricKind === "spend" && PARTIAL.has(sample.completeness)) ? [KEYS_EN.incomplete] : []),
    ...(UNAVAILABLE.has(source.status) ? [KEYS_EN.unavailable] : []),
    ...(source.status === "too_low_for_api_calls" ? [KEYS_EN.tooLow] : []),
  ];
  if (sample === null) return badges.length ? { ...row, state: "reading", badges } : { ...row, state: "checking" };
  const age = updatedLabel(sample.observedAt, now);
  const shown = sample.displayState ?? {};
  /* Rust never converts a currency, so a yuan only balance has no amount. */
  if (shown.kind === "reportedInCny") return { ...row, state: "reading", cny: true, age, badges };
  if (typeof shown.amountUsd !== "string") return { ...row, state: "reading", age, badges };
  return { ...row, state: "reading", amount: money(Number(shown.amountUsd), "USD"), period: periodLabel(sample, now), currency: "USD", age, badges };
}

/* One row per active OpenRouter connection, showing only that connection's
   own newest reading (the collector files it under the connection id), so
   its amount, Refresh and Remove all name the same account. */
function quotaRow(base, record, readings, now) {
  const row = { ...base, recordId: record.id };
  /* A refused key is replaced right there after its replacement is accepted. */
  if (KEY_REFUSED.has(record.state)) return { ...row, state: "error", error: keyError("openrouter", "ineligible_or_revoked") };
  if (record.state === "ERROR") return { ...row, state: "error", error: keyError("openrouter", "network") };
  const meter = record.readerId === "openrouter_credits" ? "ACCOUNT_BALANCE" : "KEY_LIMIT";
  const reading = readings
    .filter((entry) => entry.accountId === record.id && entry.meter === meter)
    .reduce((held, entry) => (held === null || Date.parse(entry.observedAt) > Date.parse(held.observedAt) ? entry : held), null);
  if (reading !== null && Number.isFinite(reading.usedAmount) && Number.isFinite(reading.limitAmount)) {
    return {
      ...row, state: "reading", amount: money(Math.max(0, reading.limitAmount - reading.usedAmount), reading.currency ?? "USD"),
      period: say(meter === "ACCOUNT_BALANCE" ? "openrouterAccountBalance" : "openrouterKeyAllowance"),
      currency: reading.currency ?? "USD", age: updatedLabel(reading.observedAt, now),
    };
  }
  return { ...row, state: record.state === "CONNECTED" ? "saved" : "checking" };
}

/**
 * One row per key provider, from the spend status (`api_spend_status`) and
 * OpenRouter's quota connections: their records and their money readings.
 * A provider with two sources gets two rows, each with its own newest sample;
 * OpenRouter gets one row per active connection, and none for a paused one.
 */
export function keyRows({ status = null, openrouter = null, opencode = [] } = {}, now) {
  const sources = status?.sources ?? [];
  const samples = status?.samples ?? [];
  const newest = (id) => samples
    .filter((sample) => sample.sourceId === id)
    .reduce((held, sample) => (held === null || Date.parse(sample.observedAt) > Date.parse(held.observedAt) ? sample : held), null);
  const rows = KEY_PROVIDERS.flatMap((provider) => {
    const base = { ...provider, provider: provider.id, kind: "spend", badges: [] };
    const own = sources.filter((source) => source.provider === provider.id);
    if (provider.id === "openrouter") {
      const records = (openrouter?.records ?? []).filter((record) => record.active !== false);
      const inference = records.filter((record) => record.readerId !== "openrouter_credits");
      const management = records.filter((record) => record.readerId === "openrouter_credits");
      const quotaRows = (owned, credentialKind, placeholder, url, label) => owned.length === 0
        ? [{ ...base, kind: "quota", state: "empty", credentialKind, placeholder, url, label }]
        : owned.map((record, index) => quotaRow({ ...base, kind: "quota", credentialKind, placeholder, url, label: owned.length > 1 ? label + " " + (index + 1) : label }, record, openrouter?.readings ?? [], now));
      const quota = [
        ...quotaRows(inference, "openrouter_inference_key", say("apiKey"), "https://openrouter.ai/settings/keys", KEYS_EN.inferenceKey),
        ...quotaRows(management, "openrouter_management_key", say("managementKey"), "https://openrouter.ai/settings/provisioning-keys", KEYS_EN.managementKey),
      ];
      /* A 2.0.2 OpenRouter spend source keeps its own row under the key. */
      return [...quota, ...own.map((source) => spendRow(base, source, newest(source.id), true, now))];
    }
    if (own.length === 0) return [{ ...base, state: "empty" }];
    return own.map((source) => spendRow(base, source, newest(source.id), own.length > 1, now));
  });
  const keys = opencode.filter((record) => record.active !== false && record.credentialKind === OPENCODE_KEY.credentialKind);
  for (const [index, record] of keys.entries()) {
    const refused = KEY_REFUSED.has(record.state);
    rows.push({
      ...OPENCODE_KEY, recordId: record.id, badges: [],
      label: keys.length > 1 ? "Account " + (index + 1) : null,
      state: refused ? "error" : record.state === "CONNECTED" ? "saved" : "checking",
      error: refused ? keyError("opencode", "authentication") : null,
    });
  }
  return rows;
}

function element(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const REFRESH_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M13.2 8A5.2 5.2 0 1 1 11.7 4.3" /><path d="M13 2.2v3.1H9.9" /></svg>';
const REPLACE_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m3 10 8-8 3 3-8 8-4 1zM9 4l3 3"/></svg>';
const REMOVE_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7" /></svg>';

function iconButton(doc, action, label, icon) {
  const button = element(doc, "button", "q-iconbtn");
  button.type = "button";
  button.dataset.keyAction = action;
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
  button.innerHTML = icon;
  return button;
}

/* What a saved key shows: checking, saved, or two lines: the amount with its
   period, then its currency, its age and any badge that is true. */
function keyValue(doc, row) {
  const value = element(doc, "div", "q-kvalue");
  if (row.state === "checking" || row.state === "saved") {
    value.append(element(doc, "span", "q-tnote", row.state === "checking" ? KEYS_EN.checking : KEYS_EN.saved));
    return value;
  }
  const line = element(doc, "div", "q-kline");
  if (row.amount) line.append(element(doc, "b", "q-kamount", row.amount), element(doc, "span", "q-kperiod", row.period));
  if (row.cny) line.append(element(doc, "b", "q-kamount", KEYS_EN.cny));
  const meta = element(doc, "div", "q-kmeta");
  if (row.amount) meta.append(element(doc, "span", "q-kmetaitem", row.currency));
  if (row.age) meta.append(element(doc, "span", "q-kmetaitem", row.age));
  for (const badge of row.badges) meta.append(element(doc, "span", "q-kbadge", badge));
  value.append(...[line, meta].filter((part) => part.children.length > 0));
  return value;
}

/* Remove asks twice: the second press within four seconds is the yes. A
   spending key also has saved readings, so there the yes is one of two
   buttons in `ask`, and pressing Remove again takes the question back. */
function removeButton(doc, row, handlers, status, ask) {
  const label = fill(KEYS_EN.remove, { name: row.name });
  const button = iconButton(doc, "remove", label, REMOVE_ICON);
  let timer = null;
  const arm = (armed) => {
    globalThis.clearTimeout?.(timer);
    if (armed) button.dataset.confirm = "";
    else delete button.dataset.confirm;
    const question = row.kind === "spend" ? KEYS_EN.keepKey : KEYS_EN.confirmRemove;
    button.setAttribute("aria-label", armed ? fill(question, { name: row.name }) : label);
    if (row.kind !== "spend") {
      if (armed) timer = globalThis.setTimeout?.(() => arm(false), 4_000);
      return;
    }
    ask.replaceChildren(...(armed
      ? [element(doc, "span", "q-morelabel", KEYS_EN.readings), choice("keep"), choice("delete")] : []));
  };
  const remove = async (deleteReadings) => {
    arm(false);
    button.disabled = true;
    const result = await handlers.remove(row, deleteReadings);
    button.disabled = false;
    if (!result?.ok) status.textContent = keyError(row.provider, result?.kind);
  };
  const choice = (action) => {
    const node = element(doc, "button", "q-btn q-btn-ghost", KEYS_EN[action]);
    node.type = "button";
    node.dataset.keyAction = action;
    node.addEventListener("click", () => remove(action === "delete"));
    return node;
  };
  button.addEventListener("click", () => {
    const armed = button.dataset.confirm !== undefined;
    return armed && row.kind !== "spend" ? remove(false) : arm(!armed);
  });
  return button;
}

/** The key fields live in the dialog, including for replacements. */
export function renderKeys(doc, mount, rows, handlers, { readOnly = false } = {}) {
  const desired = rows.filter((row) => row.state !== "empty").map((row) => {
    const line = element(doc, "div", "q-key");
    line.dataset.keyRow = row.provider;
    line.dataset.state = row.state;
    const mark = element(doc, "span", "q-mark");
    mark.setAttribute("aria-hidden", "true");
    if (row.mark) {
      mark.dataset.provider = row.mark;
      mark.innerHTML = handlers.markFor(row.mark);
    } else {
      mark.textContent = row.initial;
    }
    const name = element(doc, "span", "q-kname", row.name);
    if (row.label) name.append(element(doc, "span", "q-klabel", row.label));
    const status = element(doc, "p", "q-kerror");
    if (row.error) status.textContent = row.error;
    const body = row.state === "error" ? element(doc, "div", "q-kvalue") : keyValue(doc, row);
    const tail = element(doc, "div", "q-kact");
    const ask = element(doc, "div", "q-moreline q-kask");
    if (!readOnly) {
      status.setAttribute("role", "status");
      const refresh = iconButton(doc, "refresh", fill(KEYS_EN.refresh, { name: row.name }), REFRESH_ICON);
      refresh.addEventListener("click", async () => {
        if (refresh.disabled) return;
        refresh.disabled = true;
        refresh.setAttribute("aria-busy", "true");
        const result = await handlers.refresh(row);
        refresh.disabled = false;
        refresh.setAttribute("aria-busy", "false");
        if (!result?.ok) status.textContent = keyError(row.provider, result?.kind);
      });
      const replace = iconButton(doc, "replace", "Replace " + row.name + " key", REPLACE_ICON);
      replace.addEventListener("click", () => handlers.replace(row, replace));
      tail.append(refresh, replace, removeButton(doc, row, handlers, status, ask));
    }
    line.append(mark, name, body, tail, ask, status);
    return line;
  });
  mount.replaceChildren(...desired);
}
