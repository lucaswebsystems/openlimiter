export const FIRST_RUN_STORAGE_KEY = "openlimiter-first-run-complete-v1";
/* "pending" once a fresh first run ends: the window offers the account under
   the first bar, and "dismissed" or "done" settles it for good. */
export const ACCOUNT_OFFER_STORAGE_KEY = "openlimiter-account-offer-v1";

import { FAILURE_SENTENCES } from "./backend.js";
import { say } from "./names.js";
import { PROVIDER_SPECS } from "./provider-specs.generated.js";
import {
  readConfiguredProviders,
  homeSelectionControl,
} from "./configured-providers.js";

/* The detector supplies presence, never a command, URL or display name. */
export const CONNECT_PROVIDERS = Object.freeze([
  { code: "CODEX", name: "Codex", line: "Reads your limits with the Codex login on this computer." },
  { code: "CLAUDE", name: "Claude Code", line: "Reads limits from the Claude Code status line.", url: "https://code.claude.com/docs/en/statusline" },
  { code: "GEMINI_CLI", name: "Gemini CLI", line: "Reads limits with the login Gemini CLI saved on this computer.", command: "gemini", url: "https://github.com/google-gemini/gemini-cli" },
  { code: "ANTIGRAVITY", name: "Antigravity", line: "Reads limits from the Antigravity CLI status line.", url: "https://antigravity.google/docs/cli/statusline/" },
  { code: "GROK", name: "Grok (xAI)", line: "Reads limits with the Grok Build login on this computer.", command: "grok" },
  { code: "KIMI", name: "Kimi", line: "Reads limits with the Kimi CLI login on this computer.", command: "kimi login" },
  { code: "OPENCODE", name: "OpenCode", line: "Reads limits with the login OpenCode saved on this computer.", command: "opencode auth login opencode", url: "https://opencode.ai" },
  { code: "CURSOR", name: "Cursor", line: "Reads limits with the Cursor login on this computer.", command: "cursor" },
  ...PROVIDER_SPECS.providers
    .filter(spec => spec.pollSeconds !== undefined && spec.directory)
    .map(spec => spec.directory)
    .sort((a, b) => a.order - b.order)
    .map(({ connectorId, label, loginCommand }) => ({
      code: connectorId.toUpperCase(),
      name: label,
      line: say("toolLoginLine", { name: label }),
      ...(loginCommand ? { command: loginCommand } : {}),
    })),
]);

const KNOWN_CODES_BY_COMPACT = new Map(
  CONNECT_PROVIDERS.map((provider) => [provider.code.replaceAll("_", ""), provider.code]),
);

function providerCode(value) {
  if (typeof value !== "string") return null;
  const code = value.toUpperCase().replaceAll("_", "").replaceAll("-", "");
  const alias = {
    XAI: "GROK",
    MOONSHOT: "KIMI",
    MOONSHOTAI: "KIMI",
  }[code] ?? code;
  return KNOWN_CODES_BY_COMPACT.get(alias) ?? null;
}

function detectionState(value) {
  if (value === "present" || value === "installed") return "present";
  if (
    value === "logged_out" ||
    value === "installed_logged_out" ||
    value === "installed_but_logged_out"
  ) {
    return "logged_out";
  }
  return "absent";
}

export function loginState(entry, accounts = entry?.accounts ?? []) {
  const accountStates = accounts.map((account) => detectionState(account?.state));
  if (accountStates.includes("present")) return "present";
  if (accountStates.includes("logged_out")) return "logged_out";
  const declared = detectionState(entry?.state);
  if (
    declared === "present" &&
    accounts.length > 0 &&
    accounts.every((account) => account.auth_state === "stale" || (providerCode(entry.provider_id) === "OPENCODE" && account.collection_state === "fallback"))
  ) {
    return "logged_out";
  }
  return declared;
}

function recoveryFor(entry, accounts, state) {
  if (state !== "logged_out") return null;
  if (
    entry?.recovery === "reopen_cli" ||
    accounts.some(
      (account) => account.auth_state === "stale" || account.recovery === "reopen_cli",
    )
  ) {
    return "reopen_cli";
  }
  return "sign_in_to_cli";
}

/* Keep account identifiers out of the first run. */
export function normalizeDetections(value) {
  const normalized = new Map(
    CONNECT_PROVIDERS.map((provider) => [
      provider.code,
      { code: provider.code, state: "absent", accountCount: 0, recovery: null },
    ]),
  );

  /* The native inventory before its first scan has no scan time and nothing
     in it. That proves no tool is absent, so it is pending, not a scan. */
  if (value !== null && typeof value === "object" && value.scanned_at === "") {
    return {
      available: false,
      pending: true,
      providers: [...normalized.values()].map((provider) => ({
        ...provider,
        state: "unavailable",
        recovery: null,
      })),
    };
  }

  const entries = Array.isArray(value?.providers) ? value.providers : null;
  if (entries !== null) {
    for (const entry of entries) {
      const code = providerCode(entry?.provider_id ?? entry?.provider);
      if (code === null) continue;
      const accounts = Array.isArray(entry?.accounts)
        ? entry.accounts.filter((account) => account !== null && typeof account === "object")
        : [];
      const state = loginState(entry, accounts);
      normalized.set(code, {
        code,
        state,
        accountCount: accounts.length,
        recovery: recoveryFor(entry, accounts, state),
      });
    }
    return { available: true, providers: [...normalized.values()] };
  }

  const legacy =
    value !== null &&
    typeof value === "object" &&
    ["claude_settings_present", "statusline_wired", "hook_wired"].some(
      (key) => typeof value[key] === "boolean",
    );
  if (legacy) {
    const present =
      value.claude_settings_present === true ||
      value.statusline_wired === true ||
      value.hook_wired === true;
    normalized.set("CLAUDE", {
      code: "CLAUDE",
      state: present ? "present" : "absent",
      accountCount: 0,
      recovery: null,
    });
    return { available: true, providers: [...normalized.values()] };
  }

  return {
    available: false,
    providers: [...normalized.values()].map((provider) => ({
      ...provider,
      state: "unavailable",
      recovery: null,
    })),
  };
}

/**
 * The two steps, and the one rule about them.
 *
 * A step is marked done only once it has actually happened. Marking a step
 * complete because it was displayed is how a setup ends up claiming to have
 * done something it never did.
 *
 * Connect is where the machine is read, and it is the whole first run: the
 * first bar comes before any account, which the window offers under that bar
 * once it lands. Bars is not a screen, it is the window itself.
 */
export const FIRST_RUN_STEPS = ["connect", "bars"];

export function markStep(root, current) {
  const list = root?.querySelector("#first-run-steps");
  if (list === null || list === undefined) return;
  list.hidden = false;
  const at = FIRST_RUN_STEPS.indexOf(current);
  for (const item of list.querySelectorAll("li")) {
    const index = FIRST_RUN_STEPS.indexOf(item.getAttribute("data-step"));
    item.removeAttribute("aria-current");
    if (index < at) item.setAttribute("data-state", "done");
    else if (index === at) {
      item.setAttribute("data-state", "current");
      item.setAttribute("aria-current", "step");
    } else item.setAttribute("data-state", "todo");
  }
}

/**
 * The Codex device sign in, as a state machine with no window in it.
 *
 * The command line tool prints a code and waits. This window does the same
 * thing without ever raising a console: the backend starts the flow, hands
 * back a code and a page, and this loop asks the backend what happened until
 * it has a terminal answer, the person cancels, or the code expires.
 * A flow that is abandoned is cancelled on the backend as well, so nothing
 * is left waiting on a device code that no one is going to type.
 *
 * Every dependency is passed in. That is what lets the happy path, the
 * cancel and the timeout be checked without a webview, a clock, or the
 * compiled engine anywhere near it.
 */
export const CODEX_SIGN_IN_TIMEOUT_MILLISECONDS = 15 * 60_000;
export const CODEX_SIGN_IN_POLL_MILLISECONDS = 2_000;
export const CODEX_DEVICE_LINK_FALLBACK =
  "Open the link Codex printed in the terminal";

export function codexSentence(kind) {
  if (kind === "not_installed") return "Codex is missing. Install Codex and try again.";
  if (kind === "too_old") return "Update Codex to use device sign in.";
  if (kind === "storage") return "Codex could not save the login. Check your disk space.";
  if (kind === "no_code") return "Codex did not provide a code. Try again.";
  if (kind === "spawn") return "Codex could not start. Open it once and try again.";
  if (kind === "complete") return "Reading Codex usage.";
  if (kind === "untrusted_url") return CODEX_DEVICE_LINK_FALLBACK;
  if (kind === "version_unreadable") return FAILURE_SENTENCES[kind];
  if (kind === "cancelled") return "Sign in cancelled, and nothing changed.";
  if (kind === "timed_out") return "The sign in ran out of time, and nothing changed.";
  return "The sign in did not complete, and nothing changed.";
}

/** "Code expires in 2:59": the time the shown code has left, never below zero. */
export function codexCountdown(milliseconds) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  return "Code expires in " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

/* The one page Codex sends a person to, the same as in codex_device_login.rs. */
const CODEX_DEVICE_URL = "https://auth.openai.com/codex/device";

async function cancelQuietly(cancel, sessionId) {
  try {
    await cancel(sessionId);
  } catch (error) {
    /* A backend that cannot be told is still a flow this window has left. */
  }
}

export async function runCodexSignIn(deps) {
  const wait =
    deps.wait ??
    ((milliseconds) =>
      new Promise((resolve) => {
        window.setTimeout(resolve, milliseconds);
      }));
  const now = deps.now ?? (() => Date.now());
  const onStarted = deps.onStarted ?? (() => {});
  const cancelled = deps.cancelled ?? (() => false);

  const started = await deps.start();
  if (started?.ok !== true) {
    const kind = started?.kind ?? started?.message;
    return { kind: "failed", sentence: codexSentence(kind) };
  }

  const value = started.value ?? {};
  const sessionId = value.sessionId;
  if (!sessionId || !value.userCode || value.verificationUrl !== CODEX_DEVICE_URL) {
    if (sessionId) await cancelQuietly(deps.cancel, sessionId);
    return { kind: "failed", sentence: codexSentence("untrusted_url") };
  }
  /* Rust started the deadline before the client printed its code, so it says
     how much is left; a start that says nothing uses the full lifetime. */
  const lifetime = Number.isFinite(value.expiresInSeconds) && value.expiresInSeconds > 0
    ? Math.min(value.expiresInSeconds * 1000, CODEX_SIGN_IN_TIMEOUT_MILLISECONDS)
    : CODEX_SIGN_IN_TIMEOUT_MILLISECONDS;
  const endsAt = now() + lifetime;
  onStarted({
    sessionId,
    userCode: value.userCode ?? "",
    verificationUrl: value.verificationUrl ?? "",
    endsAt,
  });

  for (;;) {
    if (cancelled()) {
      await cancelQuietly(deps.cancel, sessionId);
      return { kind: "cancelled", sentence: codexSentence("cancelled") };
    }
    if (now() >= endsAt) {
      await cancelQuietly(deps.cancel, sessionId);
      return { kind: "timed_out", sentence: codexSentence("timed_out") };
    }
    const answer = await deps.poll(sessionId);
    if (cancelled()) continue;
    if (answer?.ok !== true) {
      await cancelQuietly(deps.cancel, sessionId);
      return { kind: "failed", sentence: codexSentence("failed") };
    }
    const kind = answer.value?.kind;
    if (kind === "complete") {
      return {
        kind,
        quota: answer.value?.quota ?? null,
        sentence: codexSentence(kind),
      };
    }
    if (kind === "cancelled" || kind === "timed_out" || kind === "failed") {
      return { kind, sentence: codexSentence(kind === "failed" ? answer.value.reason : kind) };
    }
    if (kind !== "pending") {
      return { kind: "failed", sentence: codexSentence("failed") };
    }
    await wait(CODEX_SIGN_IN_POLL_MILLISECONDS);
  }
}

export const AUTOSTART_FAILED = "OpenLimiter could not be set to start when you sign in. Turn it on in Settings.";

function completeFirstRun(screen, options, finishing = false) {
  try {
    window.localStorage.setItem(FIRST_RUN_STORAGE_KEY, "complete");
  } catch {
    /* The current session can still continue when storage is unavailable. */
  }
  /* Rust starts the app at sign in once a first run is complete, so it
     hears about it here: at the end of one, and on every launch after. Only
     the end of one says a refusal: a later launch asks again by itself. */
  void Promise.resolve().then(() => options.autostartFirstRun?.()).catch(() => ({ ok: false })).then((result) => {
    if (finishing && result?.ok === false) options.onAutostartFailed?.(AUTOSTART_FAILED);
  });
  /* Bars is not a screen. It is the window a person lands in, already
     reading, which is why the last step is marked and then immediately gone
     rather than dwelt on with a congratulation nobody needs. */
  markStep(screen, "bars");
  document.documentElement.dataset.firstRun = "complete";
  screen.hidden = true;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (typeof className === "string") node.className = className;
  if (typeof text === "string") node.textContent = text;
  return node;
}

function quietButton(label) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "first-run-quiet-button";
  button.textContent = label;
  return button;
}

function storedFirstRunComplete() {
  try {
    return window.localStorage.getItem(FIRST_RUN_STORAGE_KEY) === "complete";
  } catch {
    return false;
  }
}

/* Offer the account under the first bar, unless the offer was settled. */
function markAccountOffer() {
  try {
    if (window.localStorage.getItem(ACCOUNT_OFFER_STORAGE_KEY) === null) {
      window.localStorage.setItem(ACCOUNT_OFFER_STORAGE_KEY, "pending");
    }
  } catch {
    /* Without storage the offer simply does not appear. */
  }
}

/* The first run consumes the very same inventory as the two tabs. A scan
   can arrive before the first cache publish, or the other way around. */
export function initFirstRun(input = {}) {
  const options = { onContinue() {}, ...input };
  const screen = document.getElementById("first-run");
  if (!screen) return;
  const finishedBefore = storedFirstRunComplete();
  // Null is a spending list that could not be read, which is not an empty one.
  if (finishedBefore && (readConfiguredProviders().length > 0 || input.status === null || input.status?.sources?.length > 0)) {
    completeFirstRun(screen, options);
    return;
  }
  const setup = screen.querySelector("#first-run-setup");
  const list = screen.querySelector("#first-run-providers");
  const note = screen.querySelector("#first-run-status");
  const exit = screen.querySelector("#first-run-continue");
  const actions = element("div", "first-run-empty-actions");
  const reads = new Set();
  const rows = new Map();
  let scanning = false;
  let prior = "";
  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    if (!finishedBefore) markAccountOffer();
    completeFirstRun(screen, options, true);
    options.onContinue();
  }
  document.documentElement.dataset.firstRun = "pending";
  markStep(screen, "connect");
  setup.hidden = false;
  setup.querySelector("#first-run-title")?.focus({ preventScroll: true });
  exit.addEventListener("click", finish);
  note.textContent = "Checking local tools.";
  const retry = quietButton("Check again");
  retry.addEventListener("click", async () => {
    if (scanning) return;
    scanning = retry.disabled = true;
    note.textContent = "Checking local tools.";
    prior = "";
    try {
      if (!await options.scan()) note.textContent = SCAN_FAILED;
    } finally {
      scanning = retry.disabled = false;
    }
  });
  const key = quietButton("Add a key");
  key.addEventListener("click", () => options.open({ keysOnly: true, trigger: key }));
  actions.append(retry, key);
  actions.hidden = true;
  setup.insertBefore(actions, list);

  function drawRow(provider, tool, empty) {
    const { code, name } = provider;
    const row = element("div", "first-run-row");
    row.dataset.provider = code;
    const identity = element("div", "first-run-identity");
    const mark = element("span", "first-run-mark");
    mark.setAttribute("aria-hidden", "true");
    mark.innerHTML = options.markFor(code);
    const words = element("span", "first-run-identity-copy");
    words.append(element("strong", "first-run-name", name));
    identity.append(mark, words);
    const action = element("div", "first-run-action");
    row.append(identity, action);
    const reading = tool?.state === "found" || tool?.state === "reading";
    const label = empty ? "Check again" : reading ? null : tool?.action?.label;
    const line = empty ? provider.line : reading ? "Reading" : tool?.note;
    if (line) words.append(element("span", "first-run-subtitle", line));
    if (label) {
      const button = element("button", "first-run-install", label);
      button.type = "button";
      button.setAttribute("aria-label", label + ", " + name);
      button.addEventListener("click", () => options.open({ code, trigger: button, check: empty }));
      action.append(button);
    } else if (tool && tool.state !== "paused") {
      action.append(homeSelectionControl(code, options.changed, document, options.setProviderEnabled, name));
    }
    if (tool?.windows.length) {
      const bars = element("div", "q-limits");
      bars.classList.add("first-run-bars");
      bars.append(...tool.windows.map((item) => options.limitRow(document, item)));
      row.append(bars);
    }
    return row;
  }

  function update({ detections, model }) {
    if (finished) return;
    const result = normalizeDetections(detections);
    if (result.pending) return;
    const found = result.providers.filter((row) => row.state === "present" || row.state === "logged_out");
    const tools = new Map(model.map((tool) => [tool.code, tool]));
    const empty = found.length === 0;
    const shown = CONNECT_PROVIDERS.filter(({ code }) => empty || found.some((row) => row.code === code));
    const message = !result.available ? SCAN_FAILED : empty ? EMPTY : "Scan complete.";
    actions.hidden = !empty;
    exit.classList[empty ? "add" : "remove"]("first-run-quiet-button");
    const arrived = [];
    const start = [];
    const next = shown.map((provider) => {
      const { code, name } = provider;
      const tool = empty ? null : tools.get(code);
      const previous = rows.get(code);
      const signature = JSON.stringify([empty, tool]);
      if (previous?.signature === signature) return previous.node;
      if (tool?.windows.length && !previous?.hasBars) arrived.push(name);
      if (tool?.state === "found" && !reads.has(code)) {
        reads.add(code);
        start.push(code);
      }
      const node = drawRow(provider, tool, empty);
      rows.set(code, { node, signature, hasBars: Boolean(tool?.windows.length) });
      return node;
    });
    for (const old of [...list.children]) if (!next.includes(old)) old.remove();
    next.forEach((node, index) => {
      if (list.children[index] !== node) list.insertBefore(node, list.children[index] ?? null);
    });
    list.hidden = false;
    if (prior !== message) note.textContent = prior = message;
    if (arrived.length && prior === "Scan complete." && !document.querySelector?.("#tool-flow[open]")) {
      const names = new Intl.ListFormat("en", { type: "conjunction" }).format(arrived);
      note.textContent = names + (arrived.length === 1 ? " is ready." : " are ready.");
    }
    for (const code of start) options.read(code);
  }
  return { update };
}

const EMPTY = "We did not find any tools yet, but you can choose one below.";
export const SCAN_FAILED = "We could not scan this computer. Try again.";
