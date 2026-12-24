import { adoptDetectedProviders, readRemovedProviders, unconfigureProvider } from "./configured-providers.js";
/**
 * The one boundary between this window and the Rust process.
 *
 * Every Tauri invoke in the interface goes through this module, and no other
 * file names a command. The Rust side's shapes are the contract and this
 * adapter adapts to them, not the reverse:
 *
 *   connect_provider, replace_connection_secret, test_provider,
 *   refresh_provider, disconnect_provider and update_connection take ONE
 *   argument named `input`, so the payload is { input: {...} } with
 *   snake_case fields inside;
 *
 *   ConnectProviderInput is flat:
 *     { provider_id, credential_kind, account_alias, secret }, where the
 *     first two are closed snake_case identifiers and NEITHER an endpoint nor
 *     a starting status may be named;
 *
 *   ProbeInput is { connection_id } and nothing else. The endpoint is derived
 *   in Rust from the stored connection's provider and credential kind, so
 *   this window cannot pair a secret with an address;
 *
 *   test_provider and refresh_provider answer with a body free tagged union:
 *   tested, cache_committed, or failed. Parsing, cache mutation and backoff
 *   have already happened in Rust when that result arrives;
 *
 *   UpdateConnectionInput is { connection_id, account_alias? }. There is no
 *   status input: connection state is written by Rust from what a read
 *   achieved, never by this window;
 *
 *   list_connections, detect_local_tools, list_detected_providers and
 *   collector_status take no
 *   arguments;
 *
 *   a failing command REJECTS with a string or { kind }, out of a closed set of
 *   kinds, and this module is the one place those codes become sentences;
 *
 *   ConnectionRecord timestamps are epoch milliseconds or null.
 *
 * A command that is not registered at all reports BACKEND_ABSENT, the
 * interface renders an honest "this build has no connection backend yet"
 * state, and nothing is simulated in its place. No fake data, no demo
 * fallback, ever.
 *
 * Every call returns a result object rather than throwing:
 *
 *   { ok: true, value }
 *   { ok: false, reason: "backend_absent", command }
 *   { ok: false, reason: "command_failed", command, kind, message }
 *
 * `kind` is the backend's own failure code when it sent one, so a caller can
 * branch on stale_generation or busy, and `message` is the human sentence
 * with the raw kind kept visible inside it.
 *
 * SECRETS. connectProvider and replaceConnectionSecret carry a provider
 * credential, and apiSpendSaveSource carries one management key. Each value
 * crosses this module once on its way to a dedicated operating system
 * credential store. Neither value is logged, retained here, or returned.
 * Supabase session tokens are owned entirely by the Rust account broker and
 * never cross this module.
 * A Codex connection may carry its nonsecret account identifier beside the
 * masked label. There is no console call anywhere in this file.
 */

/**
 * The Tauri surface, or null when this page is running outside the shell,
 * which is what a static serve of these files is. Outside the shell there is
 * no backend at all, so every command reports BACKEND_ABSENT and the window
 * renders exactly what it can prove, which is nothing.
 */
const runtime = (() => {
  if (typeof window === "undefined") return null;
  const tauri = window.__TAURI__;
  if (
    tauri === undefined ||
    tauri === null ||
    typeof tauri.core?.invoke !== "function"
  ) {
    return null;
  }
  return tauri;
})();

/** The reason code every caller checks for. */
export const BACKEND_ABSENT = "backend_absent";

/**
 * The backend's closed failure vocabulary, one human sentence per kind.
 *
 * The two kinds a caller can act on by simply trying again say so. The
 * credential kind names the operating system store, because "storage" would
 * leave a person checking the wrong thing. The network kinds name the step
 * that failed plainly. A kind outside this table still renders as itself
 * rather than as a shrug: a typed failure never becomes "failed without a
 * message".
 */
export const FAILURE_SENTENCES = {
  invalid_input: "The backend refused this input as invalid.",
  not_found: "No such record exists in this build.",
  full: "The connection store is full, so nothing more can be added.",
  corrupt: "A stored record could not be read.",
  storage: "Writing to this machine's storage failed.",
  credential_store: "The operating system credential store refused the operation.",
  timeout: "The provider did not answer before the time limit.",
  connect: "The network connection to the provider could not be opened.",
  protocol: "The provider answered in a shape this build does not understand.",
  too_large: "The answer was too large to accept.",
  busy: "Another write held the cache. Trying again may succeed.",
  stale_generation: "The cache moved underneath this write. Trying again may succeed.",
  codex_cli_not_found: "Codex CLI not found. Put it on PATH, then check again.",
  codex_other_account: "This Codex login belongs to another account.",
  no_delivered_body:
    "That read never received an answer from the provider, so there is nothing " +
    "to record from it.",
  too_soon: "That was too soon after the last one. Trying again shortly may succeed.",
  not_json: "The text was not valid JSON.",
  codex_login_required: "Codex needs a current login. Run codex login.",
  untrusted_url: "Open the link Codex printed in the terminal.",
  too_old: "Update Codex to sign in.",
  version_unreadable: "Could not read the Codex version. Update Codex and try again.",
  unconfigured: "The Pro service is not configured in this build.",
  no_session: "No Pro session is stored on this machine.",
  invalid_entitlement: "The stored Pro entitlement could not be verified.",
  clock_invalid: "The local clock needs a Pro service refresh.",
  network: "The Pro service could not be reached.",
  service: "The Pro service returned an unusable response.",
  stale_grant: "Pro needs to reconnect.",
  entitlement_required: "This hosted service needs an active Pro entitlement.",
  plan_cap: "Pro unlocks more accounts. Free reads one account per provider reader pair.",
  paused: "This connection is paused and cannot perform work.",
  device_cap_reached: "Device limit reached, remove one under Devices or in the hub.",
  updater_unconfigured: "Updates are not configured in this build.",
  update_check_failed: "The update check could not be completed.",
  no_pending_update: "No downloaded update is waiting to be installed.",
  update_install_failed: "The update could not be installed.",
  update_state_unavailable: "The pending update state could not be read.",
  authentication: "The account details were not accepted.",
  oauth_busy: "Another sign in is already in progress.",
  oauth_timeout: "The sign in window timed out.",
  oauth_rejected: "The sign in response could not be verified.",
  provider_disabled: "That sign in provider is not switched on yet.",
  email_confirmation_required: "Check your email to confirm your account, then sign in.",
  keyring_unavailable: "The operating system keyring is unavailable.",
  rate_limited: "The provider asked OpenLimiter to wait before trying again.",
  provider_unavailable: "The provider management API is temporarily unavailable.",
  invalid_response: "The provider management API returned an unsupported response.",
  unsafe_destination: "The provider destination failed the fixed host policy.",
};

function absent(command) {
  return { ok: false, reason: BACKEND_ABSENT, command };
}

function failed(command, kind, message, errorCode = null) {
  const failure = { ok: false, reason: "command_failed", command, kind, message };
  if (errorCode !== null) failure.errorCode = errorCode;
  return failure;
}

/**
 * Whether an invoke rejection means the command does not exist in this build.
 *
 * Tauri rejects an unknown command with a sentence naming it as not found,
 * and a command outside the capability allowlist as not allowed. Both mean
 * the same thing to this window: the backend it is talking to does not carry
 * the connection subsystem, so the honest rendering is the absent state, not
 * an error card that implies the subsystem exists and broke. A typed { kind }
 * rejection is never absence: it is the subsystem answering.
 */
function isMissingCommand(error) {
  const text =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : "";
  return /not found|unknown command|not allowed/iu.test(text);
}

/** The backend's failure kind out of a rejection, or null. */
function kindOf(error) {
  if (typeof error === "string" && Object.hasOwn(FAILURE_SENTENCES, error)) return error;
  if (error !== null && typeof error === "object" && typeof error.kind === "string") {
    return error.kind;
  }
  return null;
}

/** A rejection as one result, typed kinds mapped to their sentences. */
function failureOf(command, error) {
  const kind = kindOf(error);
  if (kind !== null) {
    const sentence =
      FAILURE_SENTENCES[kind] ?? "The backend reported " + kind + ".";
    const errorCode =
      typeof error.error_code === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(error.error_code)
        ? error.error_code
        : null;
    return failed(command, kind, sentence + " (" + kind + ")", errorCode);
  }
  if (typeof error === "string" && error !== "") {
    return failed(command, null, error);
  }
  if (error instanceof Error && error.message !== "") {
    return failed(command, null, error.message);
  }
  return failed(command, null, "The command failed without a message.");
}

async function call(command, args) {
  if (runtime === null) return absent(command);
  try {
    const value = await runtime.core.invoke(command, args);
    return { ok: true, value };
  } catch (error) {
    if (isMissingCommand(error)) return absent(command);
    return failureOf(command, error);
  }
}

/* --------------------------------------------------------- reading commands */

/* The four commands the first desktop release shipped with. They exist in
   every build this window can be running inside, but they go through the same
   result shape anyway, so a static serve of these files degrades to the empty
   state instead of a module level crash. */

/** The snapshot cache as text, or null when there is nothing to read. */
export async function readCache() {
  return call("read_cache");
}

/** The manual quota document as text, or null. */
export async function readManual() {
  return call("read_manual");
}

/** Where the cache is looked for, so the window can say so plainly. */
export async function stateDirectory() {
  return call("state_directory");
}

/** Put one normalized percentage per provider on the native tray. */
export async function setTrayStatus(status) {
  return call("set_tray_status", status);
}

/** The provider order, { mode, providers, revision } (provider_order.rs). */
export async function providerOrder() {
  return call("provider_order");
}

/** Write the provider order from the revision it was read at; a stale one is refused. */
export async function setProviderOrder(input) {
  return call("set_provider_order", { input });
}

/**
 * Listen for a backend event.
 *
 * Outside the shell there is no event system, so this resolves to a no op
 * unlisten function and the handler simply never fires, which is the truth:
 * no backend, no ticks.
 */
export async function listen(event, handler) {
  if (runtime === null || typeof runtime.event?.listen !== "function") {
    return () => {};
  }
  return runtime.event.listen(event, handler);
}

/* ------------------------------------------------------ connection commands */

/**
 * The closed provider vocabulary the wire speaks, lowercase.
 *
 * Shorter than the engine's PROVIDER_CODES: CLAUDE is a local statusline
 * payload and MANUAL is a document a person maintains, so neither holds a
 * credential and neither can be connected through this path.
 */
export const WIRE_PROVIDER_IDS = Object.freeze([
  "openrouter",
  "codex",
  "opencode",
]);

/** The closed credential vocabulary the wire speaks. */
export const WIRE_CREDENTIAL_KINDS = Object.freeze([
  "openrouter_inference_key",
  "openrouter_management_key",
  "codex_session",
  "opencode_api_key",
]);

function refusedInput(command) {
  return failed(
    command,
    "invalid_input",
    FAILURE_SENTENCES.invalid_input + " (invalid_input)",
  );
}

/**
 * Store a credential and create a connection record.
 *
 * One of the two calls that carries a provider secret. See the header: it
 * crosses here once, inside the payload, and nothing about it is kept or
 * logged on this side.
 *
 * Both identifiers cross as the exact closed words the registry, the Rust and
 * this file all spell one way. An identifier outside its vocabulary is refused
 * here rather than coerced into a neighbouring one: guessing which provider
 * somebody meant is how a secret ends up at the wrong address.
 */
export async function connectProvider({
  providerId,
  credentialKind,
  accountAlias,
  secret,
}) {
  const provider = String(providerId ?? "").toLowerCase();
  const credential = String(credentialKind ?? "").toLowerCase();
  if (!WIRE_PROVIDER_IDS.includes(provider)) return refusedInput("connect_provider");
  if (!WIRE_CREDENTIAL_KINDS.includes(credential)) {
    return refusedInput("connect_provider");
  }
  return call("connect_provider", {
    input: {
      provider_id: provider,
      credential_kind: credential,
      account_alias: accountAlias,
      secret,
    },
  });
}

/** Validate and replace the secret behind one existing connection record. */
export async function replaceConnectionSecret(connectionId, secret) {
  return call("replace_connection_secret", {
    input: { connection_id: connectionId, secret },
  });
}

/** Repair a refused Codex connection in place from the live login, then read it once. */
export async function repairCodexConnection(connectionId) {
  return call("repair_codex_connection", {
    input: { connection_id: connectionId },
  });
}

/**
 * Ask the provider a question that proves the stored credential works.
 *
 * No endpoint crosses. Rust derives the address from the stored connection,
 * which is the whole point of the version 2 contract: this window can name a
 * connection and can name nothing about where that connection reads from.
 */
export async function testProvider({ connectionId }) {
  return call("test_provider", {
    input: { connection_id: connectionId },
  });
}

/** Perform one collection read for this connection, now. */
export async function refreshProvider({ connectionId }) {
  return call("refresh_provider", {
    input: { connection_id: connectionId },
  });
}

export async function refreshHome(providers) {
  return call("refresh_home", { providers: providers.map((provider) => provider.toLowerCase()) });
}

/** The native collector heartbeat and its last closed failure, if any. */
export async function collectorStatus() {
  return call("collector_status");
}

/** Remove the connection and its stored credential. */
export async function disconnectProvider(connectionId) {
  return call("disconnect_provider", {
    input: { connection_id: connectionId },
  });
}

/** Every connection record the backend holds. */
export async function listConnections() {
  return call("list_connections");
}

/** Apply the locally verified plan and optional downgrade keeper choices. */
export async function reconcileConnectionPlan(keeperIds = []) {
  return call("reconcile_connection_plan", {
    input: { keeperIds: Array.isArray(keeperIds) ? keeperIds : [] },
  });
}

/** Pause or resume one preserved local connection. */
export async function setConnectionPaused(connectionId, paused) {
  return call("set_connection_paused", {
    input: { connectionId, paused: paused === true },
  });
}

/** What supported local tools exist on this machine, without reading secrets. */
export async function detectLocalTools() {
  return call("detect_local_tools");
}

let switchMigration;
async function syncProviderSwitches() {
  if (!switchMigration) {
    switchMigration = (async () => {
      const result = await call("disabled_providers");
      if (!result.ok || !Array.isArray(result.value)) return result;
      const disabled = result.value.map((provider) => provider.toUpperCase());
      for (const provider of readRemovedProviders()) {
        if (!disabled.includes(provider)) {
          const saved = await call("set_provider_enabled", { provider: provider.toLowerCase(), enabled: false });
          if (!saved.ok) return saved;
        }
      }
      for (const provider of disabled) {
        if (!readRemovedProviders().includes(provider)) unconfigureProvider(provider);
      }
      return { ok: true };
    })();
  }
  const result = await switchMigration;
  if (!result.ok) switchMigration = null;
  return result;
}

export async function setProviderEnabled(provider, enabled) {
  const ready = await syncProviderSwitches();
  if (!ready.ok) return ready;
  return call("set_provider_enabled", { provider: provider.toLowerCase().replaceAll("-", "_"), enabled });
}

export async function terminalCaptions() {
  return call("terminal_captions");
}

export async function setTerminalCaptions(captions) {
  if (captions !== "short" && captions !== "tagged") return refusedInput("set_terminal_captions");
  return call("set_terminal_captions", { captions });
}

export async function terminalRuntimeStatus() {
  return call("terminal_runtime_status");
}

/** Run this build's pinned terminal installer for one host: "claude" or "antigravity". */
export async function runTerminalSetup(host) {
  return call("run_terminal_setup", { host });
}

/** The provider and account presence report owned by the native detector. */
export async function listDetectedProviders() {
  const ready = await syncProviderSwitches();
  if (!ready.ok) return ready;
  const result = await call("list_detected_providers");
  if (result.ok) adoptDetectedProviders(result.value);
  return result;
}

/** Scan for provider logins again, after a person opened a tool so it refreshed its own sign in. */
export async function rescanDetectedProviders() {
  return call("rescan_detected_providers");
}

/** Check the real CLI and Claude Code settings without changing either. */
export async function claudeConnectPreflight({ configuredCliPath } = {}) {
  return call("claude_connect_preflight", {
    input: {
      ...(configuredCliPath === undefined
        ? {}
        : { configured_cli_path: configuredCliPath }),
    },
  });
}

/* The actions the Pro service dispatches, under the names it uses. */
const PRO_ACTIONS = new Set([
  "account_status",
  "save_notification_preference",
  "list_notification_preferences",
  "history",
  "hosted_context",
  "device_status",
  "rename_device",
  "revoke_device",
  "revoke_other_devices",
]);

/** Read the locally verified Pro state without contacting the service. */
let proStatusPromise = null;
export async function proStatus() {
  if (!proStatusPromise) {
    proStatusPromise = call("pro_status").finally(() => {
      proStatusPromise = null;
    });
  }
  return proStatusPromise;
}

/** Refresh the signed device entitlement now. */
export async function proRefresh() {
  return call("pro_refresh");
}

/** Call one closed hosted service action. */
export async function proService(action, payload = {}) {
  if (!PRO_ACTIONS.has(action) || payload === null || typeof payload !== "object") {
    return refusedInput("pro_service");
  }
  return call("pro_service", { input: { action, payload } });
}

/** Send the current bounded snapshot and update coding agent context. */
export async function proSyncHosted() {
  return call("pro_sync_hosted");
}

/** Remove the Pro session, trust anchor, token, and hosted context. */
export async function proDisconnect() {
  return call("pro_disconnect");
}

/* The two billing plans, spelled the way the Rust side reads them. Anything
   else is refused here rather than sent and answered with a bare 400. */
const PRO_PLANS = new Set(["monthly", "yearly"]);
const PORTAL_INTENTS = new Set(["manage", "cancel"]);

/**
 * The hosted Checkout address for one plan.
 *
 * The server assembles the session and answers with a URL. Nothing about a
 * price, a customer or a tax rule is decided in this window, which is why the
 * only thing crossing here is the word monthly or the word yearly.
 */
export async function proCheckoutUrl(plan) {
  if (!PRO_PLANS.has(plan)) return refusedInput("pro_checkout_url");
  return call("pro_checkout_url", { plan });
}

/** The hosted billing portal address, to manage or to cancel. */
export async function proPortalUrl(intent = "manage") {
  if (!PORTAL_INTENTS.has(intent)) return refusedInput("pro_portal_url");
  return call("pro_portal_url", { intent });
}

/* --------------------------------------------------------- phone pairing */

/** Ask the service for a fresh pairing code and its two minute life. */
export async function pairingStart() {
  return call("pairing_start");
}

/** Where the pairing in flight has got to. */
export async function pairingStatus() {
  return call("pairing_status");
}

/** Let the claimed phone in. */
export async function pairingApprove() {
  return call("pairing_approve");
}

/** Turn the claimed phone away and spend the code. */
export async function pairingDeny() {
  return call("pairing_deny");
}

/** Forget the pairing in flight. The code lapses on the server on its own. */
export async function pairingCancel() {
  return call("pairing_cancel");
}

/** Every device grant on the account, with the current one marked. */
export async function devicesList() {
  return call("devices_list");
}

/** Revoke one device grant, so its next read is refused. */
export async function deviceRevoke(deviceId) {
  if (typeof deviceId !== "string" || deviceId === "") {
    return refusedInput("device_revoke");
  }
  return call("device_revoke", { input: { device_id: deviceId } });
}

/** Read the cached account and refresh it when the backend is reachable. */
export async function accountStatus() {
  return call("account_status");
}

/** Create or open an email account without retaining either field here. */
export async function accountEmail({ email, password, create }) {
  return call("account_email", { input: { email, password, create } });
}

/**
 * The sign in providers the service has switched on.
 *
 * Wire values, not labels. `azure` is what the authentication service calls
 * the Microsoft identity platform, and it is the string that has to travel
 * while every surface a person reads says Microsoft. Renaming it would ask the
 * service for a provider it does not have.
 */
export const OAUTH_PROVIDERS = Object.freeze(["google", "github", "azure"]);

/** Open a provider OAuth flow whose callback is verified by the native shell. */
export async function accountOauth(provider) {
  if (!OAUTH_PROVIDERS.includes(provider)) {
    return refusedInput("account_oauth");
  }
  return call("account_oauth", { input: { provider } });
}

/**
 * Whether OpenLimiter may ask Anthropic for usage on its own, plus whether a
 * durable choice exists at all.
 *
 * Missing is distinct from invalid so only a genuinely new choice can open the
 * consent surface. Both remain off until a valid answer is durably recorded.
 */
export async function claudePollEnabled() {
  return call("claude_poll_enabled");
}

/** Set that switch, and remember it past this run. */
export async function setClaudePollEnabled(enabled) {
  return call("set_claude_poll_enabled", { enabled: enabled === true });
}

/** Whether OpenLimiter starts when the person signs in, as the OS shows it. */
export async function autostartStatus() {
  return call("autostart_status");
}

/** Set that switch; the answer is the OS state afterwards. */
export async function setAutostart(enabled) {
  return call("set_autostart", { enabled: enabled === true });
}

/** Tell Rust the first run is complete, at its end and on every launch after it. */
export async function autostartFirstRunComplete() {
  return call("autostart_first_run_complete");
}

/**
 * Start the Codex device login.
 *
 * The client prints a short code and an address and waits. Both are drawn
 * inside our own window, never in a console, and the login ends on its own
 * after three minutes if nobody finishes it.
 */
export async function codexDeviceLoginStart() {
  return call("codex_device_login_start");
}

/** How the open Codex login is going. */
export async function codexDeviceLoginStatus(sessionId) {
  if (typeof sessionId !== "string" || sessionId === "") {
    return refusedInput("codex_device_login_status");
  }
  return call("codex_device_login_status", { sessionId });
}

/** Stop the open Codex login. */
export async function codexDeviceLoginCancel(sessionId) {
  if (typeof sessionId !== "string" || sessionId === "") {
    return refusedInput("codex_device_login_cancel");
  }
  return call("codex_device_login_cancel", { sessionId });
}

/** Open the browser to the provider sign in already in flight, once more. */
export async function accountOauthReopen() {
  return call("account_oauth_reopen");
}

/** Change the clear sync switch. The native upload path enforces this value. */
export async function accountSetSync(enabled) {
  return call("account_set_sync", { enabled: enabled === true });
}

/** Remove the cached account session. */
export async function accountLogout() {
  return call("account_logout");
}

/** Upload the current bounded percentages when the free sync switch is on. */
export async function accountSyncSnapshot() {
  return call("account_sync_snapshot");
}

/** Persist explicit provider consent before uploading the filtered snapshot set. */
export async function accountSyncConfiguredSnapshot(providers) {
  return call("account_sync_configured_snapshot", {
    configuredProviders: Array.isArray(providers) ? providers : [],
  });
}

/** Local API spend and balance observations. Management keys never return. */
export async function apiSpendStatus() {
  return call("api_spend_status");
}

/** Store one management key after the eligibility disclosure is confirmed. */
export async function apiSpendSaveSource(input) {
  return call("api_spend_save_source", { input });
}

/** Observe the selected provider through its fixed native adapter. */
export async function apiSpendRefresh(sourceId, manual = true) {
  return call("api_spend_refresh", { input: { sourceId, manual } });
}

/** Revoke the local key and remove its source, optionally deleting samples. */
export async function apiSpendRemoveSource(sourceId, deleteSamples = false) {
  return call("api_spend_remove_source", {
    input: { sourceId, deleteSamples },
  });
}

/** Set or clear the exact decimal local budget used for display. */
export async function apiSpendSetBudget(sourceId, budgetUsd) {
  return call("api_spend_set_budget", {
    input: { sourceId, budgetUsd },
  });
}

/** Feed only bounded percentages into the free native notification rules. */
export async function evaluateNotifications(samples) {
  const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return call("evaluate_notifications", { samples, systemTimeZone });
}

/** Read the persisted local threshold, quiet hours, and snooze preferences. */
export async function notificationSettings() {
  return call("notification_settings");
}

/** Replace local notification preferences through the versioned Rust state. */
export async function setNotificationSettings(settings) {
  return call("set_notification_settings", { settings });
}

/** Recent local transition events for the bell. */
export async function notificationEvents() {
  return call("notification_events");
}

/**
 * Whether this machine may raise an alert at all.
 *
 * Every notification is a Pro capability, so the bell asks this before it
 * draws anything. A Free window says so plainly rather than offering switches
 * that would change nothing.
 */
export async function notificationGate() {
  return call("notification_gate");
}

/** Check the signed release channel without installing anything. */
export async function checkForUpdate() {
  return call("check_for_update");
}

/** Install only the update returned by the most recent successful check. */
export async function installUpdate() {
  return call("install_update");
}

/** Open a page in the person's browser. src-tauri/capabilities/links.json lists
    the addresses the window may open; every other one is refused. */
export async function openLink(url) {
  return call("plugin:opener|open_url", { url });
}

/** Open https://openlimiter.com/download natively: the one address this action has. */
export async function openDownloadPage() {
  return call("open_download_page");
}

/* ------------------------------------------------------------ record shapes */

/** The first defined value under any of several key spellings. */
function pick(record, names) {
  for (const name of names) {
    const value = record[name];
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

/**
 * A timestamp as an ISO string. The contract says epoch milliseconds or
 * null; a string is taken as already formatted. Anything unreadable is null,
 * and null is rendered as unknown, never as an invented instant.
 */
function instantOf(value) {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return null;
}

function numberOf(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * One connection record in one canonical shape.
 *
 * The record's own fields are snake_case per the contract; the camelCase
 * spellings are read as a harmless tolerance, never required. A field the
 * record does not carry is null, and the interface renders null as an honest
 * absence. Nothing is defaulted into looking configured.
 */
export function normalizeConnection(record) {
  if (record === null || typeof record !== "object") return null;
  const id = pick(record, ["id", "connection_id", "connectionId"]);
  if (id === null) return null;
  const provider = pick(record, ["provider_id", "provider", "providerId"]);
  const rawPauseReason = pick(record, ["pause_reason", "pauseReason"]);
  const pauseReason = typeof rawPauseReason === "string" ? rawPauseReason : null;
  return {
    id: String(id),
    provider: provider === null ? null : String(provider).toUpperCase(),
    product: pick(record, ["product", "product_name", "productName"]),
    accountAlias: pick(record, ["account_alias", "accountAlias", "alias"]),
    /* Left exactly as sent. The view checks it against the core's own state
       list and shows an unrecognised code as the code, claiming nothing. */
    state: pick(record, ["status", "state", "connection_state", "connectionState"]),
    sourceType: pick(record, ["source_type", "sourceType", "reader_kind", "readerKind"]),
    credentialKind: pick(record, ["credential_kind", "credentialKind"]),
    /* Which reader this connection uses, and therefore which parser its body
       may be handed to. Read from the record, never chosen here. */
    readerId: pick(record, ["reader_id", "readerId"]),
    attemptGeneration: numberOf(
      pick(record, ["attempt_generation", "attemptGeneration"]),
    ),
    maskedLabel: pick(record, [
      "masked_label",
      "maskedLabel",
      "credential_label",
      "credentialLabel",
    ]),
    /* Contract 3.3 names the oldest created_at as the deterministic keeper
       when a person does not choose one, so the view needs the instant and
       not only the order a list command happened to send. */
    createdAt: instantOf(pick(record, ["created_at", "createdAt"])),
    lastSuccessAt: instantOf(pick(record, ["last_success_at", "lastSuccessAt"])),
    lastAttemptAt: instantOf(pick(record, ["last_attempt_at", "lastAttemptAt"])),
    nextRefreshAt: instantOf(
      pick(record, ["next_refresh_at", "nextRefreshAt", "next_attempt_at", "nextAttemptAt"]),
    ),
    baseSeconds: numberOf(
      pick(record, [
        "base_seconds",
        "baseSeconds",
        "refresh_interval_seconds",
        "refreshIntervalSeconds",
      ]),
    ),
    consecutiveFailures: numberOf(
      pick(record, ["consecutive_failures", "consecutiveFailures"]),
    ),
    legacyGrandfathered:
      pick(record, ["legacy_grandfathered", "legacyGrandfathered"]) === true,
    pauseReason,
    active: pauseReason === null,
    everConnected:
      pick(record, ["ever_connected", "everConnected"]) === true,
  };
}

/** A list command result as canonical records, dropping nothing silently. */
export function normalizeConnectionList(value) {
  const list = Array.isArray(value)
    ? value
    : value !== null && typeof value === "object" && Array.isArray(value.connections)
      ? value.connections
      : [];
  const records = [];
  for (const entry of list) {
    const record = normalizeConnection(entry);
    if (record !== null) records.push(record);
  }
  return records;
}

export const COLLECTOR_FAILURE_SENTENCES = Object.freeze({
  timeout: "The provider did not answer before the time limit.",
  connect: "The network connection to the provider could not be opened.",
  tls: "TLS negotiation with the provider failed.",
  oversize: "The provider answer was too large to accept.",
  invalid_utf8: "The provider answer was not valid UTF-8.",
  provider_response: "The provider refused the quota read.",
  empty_body: "The provider returned no quota document.",
  drift: "The provider answered, but its quota document no longer matched the reader.",
  cache: "The quota was read, but the local cache could not be updated.",
  busy: "That connection already has a collection in progress.",
  internal: "The native collector could not complete its local transaction.",
});

/** A native collection result, with no response body anywhere on the wire. */
export function normalizeCollectionOutcome(value) {
  const unreadable = {
    kind: "unreadable",
    succeeded: false,
    reason: "internal",
    status: null,
    message: "The backend's collection result could not be read.",
  };
  if (value === null || typeof value !== "object") return unreadable;
  const connectionId = value.connection_id ?? value.connectionId;
  if (typeof connectionId !== "string" || connectionId === "") return unreadable;
  if (value.kind === "tested" || value.kind === "cache_committed") {
    return {
      kind: value.kind,
      connectionId,
      succeeded: true,
      reason: null,
      status: null,
      message: null,
    };
  }
  if (value.kind !== "failed") return unreadable;
  const reason = typeof value.reason === "string" ? value.reason : "internal";
  const status = numberOf(value.status);
  const base = COLLECTOR_FAILURE_SENTENCES[reason] ??
    "The native collector reported " + reason + ".";
  return {
    kind: "failed",
    connectionId,
    succeeded: false,
    reason,
    status,
    message: status === null ? base : base + " Provider status: " + String(status) + ".",
  };
}

/** Collector status survives a renderer reload because Rust owns it. */
export function normalizeCollectorStatus(value) {
  if (value === null || typeof value !== "object") {
    return { ticks: 0, lastPassAt: null, lastFailure: "internal" };
  }
  const ticks = numberOf(value.ticks);
  const lastFailure = value.last_failure ?? value.lastFailure ?? null;
  return {
    ticks: ticks === null ? 0 : ticks,
    lastPassAt: instantOf(value.last_pass_at ?? value.lastPassAt),
    lastFailure: typeof lastFailure === "string" ? lastFailure : null,
  };
}
