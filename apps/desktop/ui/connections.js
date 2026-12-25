/* The one tool dialog. Native code owns collection. Completion comes only
   from the view that Usage has just read, never from an installer or save. */
import * as backend from "./backend.js";
import { configureProvider, isProviderConfigured, readRemovedProviders } from "./configured-providers.js";
import { CONNECT_PROVIDERS, SCAN_FAILED, codexCountdown, loginState, runCodexSignIn } from "./first-run.js";
import { providerCode, providerName, say } from "./names.js";
import { connectionView, limitsModel, markNode, officialMark, renderLimits, usageTrigger } from "./readings.js";
import { KEY_CONSENT, KEYS_EN, OPENCODE_KEY, keyError, keyRows, renderKeys } from "./pro.js";
import { version as APP_VERSION } from "./whats-new-data.js";

const CHECK_DELAY_MS = 5000;
const TERMINAL = new Set(["CLAUDE", "ANTIGRAVITY"]);
const SETUP_EN = {
  copied: "Copied",
  copy: "Copy",
  copyRefused: "Copy refused, select it by hand",
  manualHead: "Run it in a terminal instead",
  runtimeOutdatedVersion: "Your terminal runtime is {version}, older than this app. Set up updates it.",
  runtimeMissing: "The terminal runtime is not installed yet. Set up installs it.",
};
const REFUSED = new Set(["authentication", "unauthorized", "ineligible_or_revoked", "access_denied", "expired_credentials"]);
const SAVED_OFFLINE = "Key saved. We could not reach the provider. Check your connection and try again.";

function failure(result, key = null, saved = false) {
  const reason = result?.kind ?? result?.reason;
  if (reason === "plan_cap") return "Your plan has no room for another account. Pause one in Settings.";
  if (reason === "paused") return "This account is paused. Resume it in Settings.";
  if (!key && REFUSED.has(reason)) return "The login has expired or was refused. Sign in again.";
  if (reason === "busy") return "A reading is in progress. Try again when it finishes.";
  if (reason === "unsafe_destination") return "The provider address was blocked. Check for an app update.";
  if (reason === "not_found") return "The saved key is missing. Add it again.";
  if (reason === "codex_cli_not_found") return say("cliNotFound", { name: "Codex" });
  if (reason === "codex_other_account") return "Codex is using another account. Sign in to the original account.";
  if (reason === "codex_login_required") return "Codex needs a new login. Sign in again.";
  if (reason === "rate_limited") return "The provider asked us to wait. Try again later.";
  if (reason === "too_soon") return "Try again in a few minutes.";
  if (["keyring_unavailable", "credential_store"].includes(reason)) return "Unlock the operating system key store and try again.";
  if (["storage", "cache"].includes(reason)) return "Could not save on this computer. Check your disk space.";
  if (["drift", "protocol", "invalid_response", "schema_drift", "empty_body", "invalid_utf8", "oversize"].includes(reason)) return "The provider changed its reply. Check for an app update.";
  if (["network", "connect", "tls", "timeout", "network_failure", "provider_unavailable", "temporarily_unavailable"].includes(reason)) {
    return saved ? SAVED_OFFLINE : "Could not reach the provider. Check your connection and try again.";
  }
  if (key && REFUSED.has(reason)) {
    return "Key refused. " + keyError(key.provider, "ineligible_or_revoked") + ".";
  }
  if (key && reason === "invalid_input") return keyError(key.provider, reason) + ".";
  if (reason === backend.BACKEND_ABSENT) return "This build cannot connect tools. Install the desktop app.";
  return say("fixFailed");
}

function outcome(result, id) {
  if (!result.ok) return result;
  const read = backend.normalizeCollectionOutcome(result.value);
  if (read.connectionId !== id) return { ok: false };
  if (read.succeeded) return { ok: true };
  const kind = [401, 403].includes(read.status) ? "authentication" : read.status === 429 ? "rate_limited" : read.reason;
  return { ok: false, kind };
}

function keyPurpose(key) {
  if (key.provider === "opencode") return "Reads your OpenCode limits with your API key.";
  if (key.kind === "quota") return key.credentialKind === "openrouter_management_key"
    ? "Reads your OpenRouter account balance with a management key."
    : "Reads your OpenRouter key allowance with an API key.";
  const what = ["moonshot", "deepseek"].includes(key.provider) ? "balance" : "API spend";
  return "Reads your " + key.name + " " + what + " with your " + key.placeholder + ".";
}

function link(label, url) {
  const anchor = element("a", "q-klink", label);
  anchor.setAttribute("href", url);
  anchor.setAttribute("target", "_blank");
  anchor.setAttribute("rel", "noopener noreferrer");
  return anchor;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, onClick, className = "q-btn q-btn-ghost") {
  const control = element("button", className, text);
  control.type = "button";
  control.addEventListener("click", onClick);
  return control;
}

function setNote(node, text, tone) {
  if (!node) return;
  node.textContent = text;
  node.dataset.tone = tone ?? "plain";
}

function compareRuntimeVersions(left, right) {
  const parse = (value) => {
    const parts = String(value ?? "").match(/^\d+(?:\.\d+){0,3}/u);
    return parts === null ? null : parts[0].split(".").map(Number);
  };
  const a = parse(left);
  const b = parse(right);
  if (a === null || b === null) return null;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

function runtimeState(runtime) {
  if (runtime === null) return null;
  if (!runtime.version) return "missing";
  const comparison = compareRuntimeVersions(runtime.version, APP_VERSION);
  return comparison === null || comparison === 0 ? "current" : comparison < 0 ? "older" : "newer";
}

/* On Windows npx is a script, and PowerShell on a new computer refuses scripts. npx.cmd runs in every shell there. */
const NPX = `${/Win/u.test(window.navigator?.platform) ? "npx.cmd" : "npx"} -y openlimiter@${APP_VERSION}`;

function runtimeInstallCommand(host) {
  return `${NPX} terminal install ${host}`;
}

/* The terminal installer wires Claude Code's status line only. The prompt hook
   has its own installer, so the setup shows both commands, in this order. */
const CLAUDE_HOOK_INSTALL_COMMAND = `${NPX} hooks install claude`;

function selectText(block) {
  const selection = window.getSelection?.();
  if (!selection || !block) return;
  const range = document.createRange();
  range.selectNodeContents(block);
  selection.removeAllRanges();
  selection.addRange(range);
}

async function copyCommand(command, note, block) {
  try {
    await window.navigator.clipboard.writeText(command);
    setNote(note, SETUP_EN.copied, "ok");
  } catch {
    selectText(block);
    setNote(note, SETUP_EN.copyRefused, "bad");
  }
}

function commandBox(command, note) {
  const box = element("div", "q-command-box");
  const block = element("pre", "q-snippet mono", command);
  box.append(block, button(SETUP_EN.copy, () => void copyCommand(command, note, block)));
  return box;
}

/* One line, only when the terminal runtime needs Set up to install or update it. */
function appendRuntimeGuidance(body, runtime) {
  const state = runtimeState(runtime);
  if (state === "older") body.append(element("p", "q-setup-line", SETUP_EN.runtimeOutdatedVersion.replace("{version}", runtime.version)));
  else if (state === "missing") body.append(element("p", "q-setup-line", SETUP_EN.runtimeMissing));
}

/**
 * The line and update command the Usage tab's Claude card carries while the
 * terminal runtime is older than this app, whose shared request schedule keeps
 * the weekly limits from being read. Null when the runtime is current, newer
 * or not installed.
 */
export function claudeRuntimeNotice(runtime = null) {
  const command = runtimeState(runtime) === "older" ? runtimeInstallCommand("claude") : null;
  if (command === null) return null;
  const notice = element("div", "q-runtime-notice");
  const note = element("p", "q-fstatus");
  note.setAttribute("role", "status");
  notice.append(element("p", "q-setup-line", say("claudeRuntimeUpdate")), commandBox(command, note), note);
  return notice;
}

export function initConnections({ api = backend, onMetersChanged, repaint, now = Date.now }) {
  let view = { snapshots: [], connections: [], flags: [], detections: null };
  let claude = null;
  let runtime = null;
  let current = null;
  let dialog, body, lead, live, title;
  let countdownTimer, checkTimer;
  let multi = false;
  let scanning = null;
  let installer = null;
  const progress = new Map();
  const attempts = new Map();
  const records = (code) => view.connections.filter((record) => providerCode(record.provider) === code);
  const detect = (code) => view.detections?.providers?.find((entry) => providerCode(entry.provider_id ?? entry.provider) === code);
  const decision = (code) => connectionView(code, { ...view, claude, progress }, view.snapshots.some((row) => row.provider === code));
  const checksForTool = (step) => step.action?.kind === "check" && step.usage !== "signin";
  const active = (task) => current === task && dialog?.open;
  const primary = (label, press) => button(label, press, "q-btn q-btn-primary");
  const line = (text) => element("p", "q-setup-line", text);
  const stamp = () => new Date(now()).toISOString();

  function announce(text = "") {
    if (live.textContent !== text) live.textContent = text;
  }

  /* Only the visible panel owns timers. Native login and collection continue. */
  function clearPanelTimers() {
    clearInterval(countdownTimer);
    clearTimeout(checkTimer);
  }

  function open({ code, key, trigger = document.activeElement, keysOnly = false, check = false } = {}) {
    if (dialog?.open) return;
    clearPanelTimers();
    const fromFirstRun = trigger?.closest?.(".first-run");
    const fromUsage = trigger?.closest?.("#tab-panel-usage");
    const fallback = fromFirstRun ? "first-run-continue"
      : fromUsage ? "tab-usage" : key ? "add-key" : "add-tool";
    dialog = element("dialog", "whats-new q-flow");
    dialog.id = "tool-flow";
    dialog.setAttribute("aria-labelledby", "tool-flow-title");
    const header = element("div", "q-setup-header");
    title = element("h2", "q-setup-title");
    title.id = "tool-flow-title";
    title.tabIndex = -1;
    header.append(title, button("Close", () => dialog.close()));
    lead = element("div");
    body = element("div", "q-setup-body");
    live = element("p", "q-fstatus");
    live.setAttribute("role", "status");
    live.setAttribute("aria-live", "polite");
    live.setAttribute("aria-atomic", "true");
    dialog.append(header, lead, live, body);
    const root = dialog;
    root.addEventListener("close", () => {
      for (const field of root.querySelectorAll("input")) field.value = "";
      root.remove();
      if (root !== dialog) return;
      clearPanelTimers();
      current = null;
      dialog = null;
      let target = trigger;
      if (trigger?.isConnected === false || trigger?.closest?.("[hidden]")) {
        /* A new bar may have replaced the action that opened the dialog. */
        const list = fromFirstRun ?? fromUsage ?? document.getElementById("tool-rows");
        const row = code && list?.querySelector('[data-provider="' + code + '"]');
        target = row?.querySelector?.("[data-action], input, .q-more, .q-grip, button") ?? document.getElementById(fallback);
      }
      target?.focus?.({ preventScroll: true });
    });
    root.addEventListener("keydown", (event) => {
      if (event.key !== "Tab") return;
      const items = [...root.querySelectorAll("button:enabled, a[href], input:enabled, summary")].filter((node) => node.getClientRects().length);
      const first = items[0], last = items.at(-1);
      if (event.shiftKey && [first, title].includes(document.activeElement) || !event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    });
    document.body.append(root);
    root.showModal();
    if (code || key) choose(code ?? key.mark, key, { check });
    else chooser(keysOnly);
  }

  function chooser(keysOnly = false) {
    const task = current = {};
    multi = false;
    let choices;
    title.textContent = keysOnly ? "Add a key" : "Add a tool";
    live.hidden = lead.hidden = true;
    lead.className = "";
    announce();
    const search = element("input", "q-kfield");
    search.type = "search";
    search.placeholder = "Search tools";
    search.setAttribute("aria-label", search.placeholder);
    const list = element("div", "q-flow-list");
    body.replaceChildren(search, list);
    const draw = () => {
      const groups = [[], [], []];
      const query = (search.value ?? "").trim().toLowerCase();
      const add = (index, code, name, hint, key, options) => {
        if (!(name + " " + hint).toLowerCase().includes(query)) return;
        const pick = button("", async () => {
          if (!active(task) || task.busy) return;
          if (!options?.restore) return choose(code, key, options);
          task.busy = pick.disabled = true;
          const result = await api.setProviderEnabled(code, true);
          task.busy = pick.disabled = false;
          if (!result.ok) {
            if (active(task)) { live.hidden = false; announce(failure(result)); }
            return;
          }
          configureProvider(code);
          if (active(task)) dialog.close();
          await api.refreshHome([code]);
          await onMetersChanged();
        }, "q-flow-choice");
        pick.dataset.provider = code;
        const words = element("span", "first-run-identity-copy");
        words.append(element("strong", "q-pname", name), element("span", "q-setup-line", hint));
        pick.append(markNode(document, code), words);
        groups[index].push(pick);
      };
      /* One switch restores every saved reader of a tool, even on Free. */
      const saved = new Set(view.connections.map((record) => providerCode(record.provider))
        .filter((code) => decision(code).state === "off"));
      for (const code of saved) add(1, code, providerName(code), say("turnBackOn"), null, { restore: true });
      if (!keysOnly) for (const tool of CONNECT_PROVIDERS) {
        const { code, name } = tool;
        if (saved.has(code)) continue;
        const step = decision(code);
        const { state } = step;
        if (state === "signingIn") {
          add(0, code, name, "Show your sign in code.");
          continue;
        }
        if (state === "connected" && code === "CODEX" && multi) add(0, code, name, "Sign in to another Codex account.", null, { another: true });
        if (state === "connected" || state === "paused") continue;
        const other = state === "missing" || state === "off";
        const check = checksForTool(step);
        const hint = state === "off" ? "Turn this tool back on." : check ? "Check for " + name + " on this computer."
          : state === "signedOut" && code === "AMP" && step.note ? step.note
          : state === "setup" || attempts.get(code)?.setupFailed ? "Set up the status line." : state === "signedOut" ? "Sign in to " + name + "."
          : state === "waiting" ? usageTrigger(code) : "Read limits with your current login.";
        add(other ? 1 : 0, code, name, hint, null, { check });
      }
      for (const key of [...keyRows(), OPENCODE_KEY]) {
        const existing = key.kind === "spend" ? view.status?.sources?.some((source) => source.provider === key.provider)
          : records(key.mark).some((r) => r.active !== false && (r.credentialKind === key.credentialKind ||
            (key.mark === "OPENROUTER" && (r.readerId === "openrouter_credits") === (key.credentialKind === "openrouter_management_key"))));
        if (existing && !multi) continue;
        const name = key.credentialKind === "openrouter_management_key" ? "OpenRouter balance" : key.name;
        add(2, key.mark, name, keyPurpose(key), key);
      }
      const next = JSON.stringify(groups.map((group) => group.map((item) => item.textContent)));
      if (choices === next) return;
      choices = next;
      const focused = list.contains?.(document.activeElement) ? document.activeElement.textContent : null;
      list.replaceChildren();
      const labels = ["Found on this computer", "Other tools", "API spend and balances (needs a key)"];
      groups.forEach((rows, index) => {
        if (rows.length) list.append(element("h3", "q-morelabel", labels[index]), ...rows);
      });
      if (!list.children.length) list.append(line("No matching tools."));
      if (focused) (groups.flat().find((choice) => choice.textContent === focused) ?? search).focus();
    };
    task.draw = draw;
    search.addEventListener("input", draw);
    draw();
    search.focus();
    void api.proStatus().then((result) => {
      if (!active(task)) return;
      const allowed = result.ok && result.value?.multi_account === true;
      if (allowed !== multi) { multi = allowed; draw(); }
    });
  }

  function choose(code, key = null, { another = false, check = false } = {}) {
    if (!key && code === "OPENROUTER") {
      const saved = keyRows({ openrouter: { records: records(code) } }, stamp());
      key = saved.find((row) => row.state === "error") ?? saved.find((row) => row.recordId) ?? saved[0];
    }
    /* Spend sources can share a mark with an independent local login. */
    if (key?.kind === "spend") code = key.provider;
    const tool = CONNECT_PROVIDERS.find((entry) => entry.code === code);
    const previous = attempts.get(code);
    const step = key ? { state: "key" } : decision(code);
    const task = current = { code, tool, key, since: now(), state: step.state };
    if (another) {
      task.state = "signedOut";
      task.excluded = new Set([
        ...(detect(code)?.accounts ?? []).map((account) => account.account_id),
        ...view.snapshots.filter((row) => row.provider === code).map((row) => row.accountId),
        ...records(code).map((record) => record.resolvedAccountId),
      ].filter(Boolean));
    }
    /* A provider can have several keys. Only resume the one requested. */
    const sameKey = previous?.key?.provider === key?.provider &&
      previous?.key?.credentialKind === key?.credentialKind &&
      previous?.key?.sourceId === key?.sourceId && previous?.key?.recordId === key?.recordId;
    if (previous && sameKey && (previous.busy || !key && !another &&
        (previous.waiting || previous.setupFailed || previous.retryRead || previous.rejected && code !== "CODEX"))) {
      current = previous;
      if (previous.retryRead) void run(previous, "read");
      else paint(previous);
      return;
    }
    task.importLogin = code === "CODEX" && task.state === "found" && !records(code).length;
    /* Only a press on a named action starts it. A scan can discover a
       different next step, which present() shows without starting it. */
    if (!key) {
      if (check || checksForTool(step)) return void run(task, "scan");
      if (task.state === "off") return void run(task, "enable");
      if (task.state === "signedOut" && code === "CODEX") return void run(task, "device");
      if (task.state === "found" || task.state === "failed" && step.action) return void run(task, "read");
    }
    present(task);
  }

  function present(task) {
    const { code, key } = task;
    if (code === "CLAUDE" && !key && task.state === "setup") {
      task.preflight = true;
      void api.claudeConnectPreflight().then((result) => {
        if (!active(task)) return;
        task.foreign = result.ok && (result.value?.foreign_status_line || result.value?.foreignStatusLine || result.value?.kind === "wrappable_status_line");
        task.preflight = false;
        paint(task);
      });
    }
    if (!key && task.state === "signedOut" && code !== "CODEX") task.watching = true;
    if (!key && task.state === "waiting") {
      task.waiting = true;
      task.checkAt = now() + CHECK_DELAY_MS;
      task.note = (task.found ?? "") + usageTrigger(code);
      attempts.set(code, task);
    }
    paint(task);
  }

  function keyForm(task) {
    const { key } = task;
    const field = (name, label) => {
      const node = element("input", "q-kfield" + (name === "team" ? " q-kteam" : ""));
      node.type = name === "secret" ? "password" : "text";
      node.dataset.field = name;
      node.setAttribute("placeholder", label);
      node.setAttribute("aria-label", key.name + " " + label);
      node.setAttribute("autocomplete", "off");
      node.setAttribute("autocapitalize", "off");
      node.setAttribute("spellcheck", "false");
      return node;
    };
    const input = field("secret", key.placeholder);
    const team = key.team ? field("team", KEYS_EN.team) : null;
    if (team) team.value = task.teamId ?? "";
    const submit = () => {
      if (!active(task) || task.busy) return;
      if (attempts.get(task.code)?.busy) { announce(failure({ kind: "busy" })); return; }
      const secret = String(input.value ?? "").trim();
      input.value = "";
      if (!secret) { input.focus(); announce("Paste a key first."); return; }
      task.teamId = team?.value?.trim();
      void run(task, "save", secret, task.teamId);
    };
    const save = primary(KEYS_EN.save, submit);
    for (const node of [input, team]) node?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); if (!event.repeat) submit(); }
    });
    body.append(line("Your key stays in the operating system key store."));
    if (key.kind === "spend") body.append(line(KEY_CONSENT.text));
    body.append(input);
    if (team) body.append(team);
    body.append(link(KEYS_EN.getKey, key.url), save);
  }

  function showDevice(task) {
    const device = task.device;
    const { verificationUrl, userCode, endsAt } = device;
    const code = element("p", "first-run-code mono", userCode);
    const address = element("p", "q-device-address mono", verificationUrl);
    for (const text of [code, address]) {
      text.tabIndex = 0;
      text.addEventListener("focus", () => selectText(text));
    }
    const countdown = element("p", "first-run-countdown");
    const tick = () => { countdown.textContent = codexCountdown(endsAt - now()); };
    tick();
    countdownTimer = setInterval(tick, 1000);
    countdownTimer.unref?.();

    const submit = primary("Copy code and open the page", async () => {
      if (device.opening || !active(task) || task.device !== device) return;
      device.opening = true;
      submit.setAttribute("aria-busy", "true");
      let copied = false;
      try {
        try {
          await window.navigator.clipboard.writeText(userCode);
          copied = true;
        } catch {
          if (active(task) && body.contains(code)) selectText(code);
        }
        if (task.device !== device) return;
        const result = await api.openLink(verificationUrl);
        if (!active(task) || task.device !== device || !body.contains(submit)) return;
        device.showAddress = !result.ok;
        if (result.ok) {
          address.remove();
          task.note = copied ? "Code copied. Paste it on the page." : "Code selected. Copy it and paste it on the page.";
        } else {
          body.insertBefore(address, countdown);
          task.note = copied ? "Code copied. Open this address in your browser." : "Copy the code and open this address.";
        }
        announce(task.note);
      } finally {
        device.opening = false;
        submit.removeAttribute("aria-busy");
      }
    });
    body.append(code, submit);
    if (device.showAddress) body.append(address);
    body.append(countdown, button("Cancel", () => task.cancel()));
  }

  function paint(task) {
    if (!active(task)) return;
    const { code, tool, state, key } = task;
    const name = key?.name ?? tool.name;
    clearPanelTimers();
    title.textContent = name;
    live.hidden = false;
    lead.hidden = Boolean(task.done);
    body.replaceChildren();
    const add = (label, kind) => body.append(primary(label, () => void run(task, kind)));
    const host = code.toLowerCase();
    const manual = () => {
      const fold = element("details", "q-manual");
      fold.open = Boolean(task.setupFailed);
      fold.append(element("summary", "q-step-text", SETUP_EN.manualHead));
      if (code === "CLAUDE") fold.append(line("Run both commands in order."));
      fold.append(commandBox(runtimeInstallCommand(host), live));
      if (code === "CLAUDE") fold.append(commandBox(CLAUDE_HOOK_INSTALL_COMMAND, live));
      fold.append(line(usageTrigger(code)));
      fold.addEventListener("toggle", () => {
        if (!fold.open || !active(task) || task.busy || task.done) return;
        task.manual = true;
        attempts.set(code, task);
      });
      body.append(fold);
    };
    if (task.done) {
      const bars = element("div", task.sample ? "q-keys" : "q-limits");
      if (task.sample) renderKeys(document, bars, [task.sample], { markFor: officialMark }, { readOnly: true });
      else renderLimits(document, bars, task.done);
      body.append(bars, primary("Done", () => dialog.close()), button("Add another", () => chooser()));
    } else {
      lead.className = "q-flow-choice";
      lead.replaceChildren(markNode(document, key?.mark ?? code), line(key ? keyPurpose(key) : tool.line));
      if (task.device) {
        showDevice(task);
      } else if (task.busy || task.preflight) {
        if (task.cancel) body.append(button("Cancel", () => task.cancel()));
      } else if (task.retryRead) {
        add("Try again", "read");
      } else if (task.waiting) {
        const reveal = () => {
          if (active(task) && task.waiting && !task.done) body.append(button("Check now", () => void run(task, "read")));
        };
        const remaining = task.checkAt - now();
        if (remaining <= 0) reveal();
        else {
          checkTimer = setTimeout(reveal, remaining);
          checkTimer.unref?.();
        }
      } else if (key) {
        keyForm(task);
      } else if (task.scanFailed && state !== "missing" && state !== "disabled") {
        add("Check again", "scan");
      } else if (state === "off") {
        add("Turn on", "enable");
      } else if (state === "missing" || state === "disabled") {
        const unknown = !view.detections?.providers || view.detections.scanned_at === "";
        if (state === "disabled") body.append(line(say("antigravityStatusLineDisabled")));
        else {
          if (!task.note) body.append(line(unknown ? SCAN_FAILED : decision(code).note ?? name + " is not on this computer."));
          if (tool.url) body.append(link(TERMINAL.has(code) ? name + " guide" : "Get " + name, tool.url));
        }
        add("Check again", "scan");
      } else if (state === "setup") {
        body.append(line(code === "CLAUDE" ? "Set up adds a status line and a prompt hook." : "Set up adds a status line."));
        body.append(line(task.foreign ? "Your own status line will be replaced. Set up keeps a backup of it."
          : "If you have a status line, Set up replaces it and keeps a backup."));
        appendRuntimeGuidance(body, runtime);
        add("Set up", "setup");
        manual();
      } else if (state === "signedOut") {
        if (code === "CODEX") add(task.note && !task.found ? "Try again" : "Sign in", "device");
        else {
          const renewal = code === "AMP" && decision(code).note;
          if (renewal) body.append(line(renewal));
          else if (tool.command) {
            body.append(line("Run this command and sign in. We will check for your login."), commandBox(tool.command, live));
          } else {
            body.append(line(say("fixToolDetail", { name })));
          }
          add("Check again", "scan");
        }
      } else if (state === "unsupported" || state === "paused") {
        body.append(line(decision(code).note));
      } else {
        add("Read now", "read");
      }
      if (!task.busy && !key && code === "OPENCODE" && !task.waiting && state !== "off" && state !== "paused") {
        const stored = records(code).find((r) => r.active !== false && r.credentialKind === "opencode_api_key");
        if (!stored || multi || ["NEEDS_AUTH", "AUTH_EXPIRED", "ERROR"].includes(stored.state)) {
          body.append(button("Use an API key", () => choose(code, stored && !multi ? { ...OPENCODE_KEY, recordId: stored.id } : OPENCODE_KEY)));
        }
      }
    }
    announce(task.note ?? (task.preflight ? "Checking your status line." : ""));
    const focus = body.querySelector("input") ?? body.querySelector(".q-btn-primary") ?? body.querySelector("button") ?? title;
    dialog.scrollTop = 0;
    focus.focus();
  }

  /* Ignore stale rows, including a previous key's sample at the same time.
     Spend stamps whole seconds. Saving removes the old samples at the source. */
  function finish(task) {
    if (task.busy || task.done || !task.waiting && !task.retryRead && !task.setupFailed && !task.manual && !task.rejected) return;
    const { code, key, since } = task;
    if (key?.kind === "spend") {
      const fresh = view.status?.samples?.some((sample) => sample.sourceId === key.sourceId &&
        Date.parse(sample.observedAt) >= Math.floor(since / 1000) * 1000 && !task.before.has(sample.id ?? sample.observedAt));
      if (!fresh) return;
      const sample = keyRows({ status: view.status }, stamp()).find((row) => row.sourceId === key.sourceId && (row.amount || row.cny));
      if (!sample) return;
      task.sample = sample;
      task.done = true;
    } else {
      const meter = code !== "OPENROUTER" ? null : key?.credentialKind === "openrouter_management_key" ? "ACCOUNT_BALANCE" : "KEY_LIMIT";
      const fresh = view.snapshots.filter((row) => row.provider === code && Date.parse(row.observedAt) > since &&
        (!task.excluded || row.accountId && !task.excluded.has(row.accountId)) &&
        (!task.accountId || row.accountId === task.accountId) && (!meter || row.meter === meter));
      if (!fresh.length) {
        if (!key && task.waiting && connectionView(code, view).state === "unsupported") {
          attempts.delete(code);
          progress.delete(code);
          task.waiting = false;
          task.state = "unsupported";
          task.note = "";
          if (active(task)) paint(task);
        }
        return;
      }
      const bars = limitsModel(fresh, stamp());
      if (!bars[0]?.windows.length) return;
      task.done = bars;
    }
    attempts.delete(code);
    progress.delete(code);
    task.note = "Your reading is ready.";
    paint(task);
  }

  function disappeared(id, previous, next) {
    return next && previous?.some((item) => item.id === id) && !next.some((item) => item.id === id);
  }

  function update(next) {
    const previous = view;
    view = { ...next };
    for (const task of attempts.values()) {
      const { key, code } = task;
      const removed = key?.recordId ? disappeared(key.recordId, previous.connections, view.connections)
        : key?.sourceId && disappeared(key.sourceId, previous.status?.sources, view.status?.sources);
      if (!task.busy && (removed || view.removed?.includes(code))) {
        attempts.delete(code);
        progress.delete(code);
      } else finish(task);
    }
    if (!current || !active(current) || current.busy || current.done) return;
    if (current.watching && loginState(detect(current.code)) === "present" &&
        (!current.rejected || current.rejected.scanned_at !== view.detections.scanned_at)) void run(current, "read");
    if (current.draw) current.draw();
  }

  async function refreshFacts() {
    const [local, installed] = await Promise.all([api.detectLocalTools(), api.terminalRuntimeStatus()]);
    const detected = local.ok ? local.value : null;
    claude = detected?.statusline_wired ? "READY_TO_ENABLE" : detected?.claude_settings_present ? "DETECTED" : null;
    const version = installed.value?.version;
    runtime = installed.ok && installed.value ? { version: /^\d+(?:\.\d+){1,3}$/u.test(version) ? version : null } : null;
  }

  function scan() {
    if (scanning) return scanning;
    scanning = (async () => {
      const [result] = await Promise.all([api.rescanDetectedProviders(), refreshFacts()]);
      if (!result.ok || !Array.isArray(result.value?.providers) || result.value.scanned_at === "") return false;
      view = { ...view, detections: result.value };
      await onMetersChanged();
      return true;
    })().finally(() => { scanning = null; });
    return scanning;
  }

  function signIn(task) {
    let stopped = false;
    let cancelled = false;
    const cancel = (id) => {
      if (cancelled) return;
      cancelled = true;
      return api.codexDeviceLoginCancel(id);
    };
    const clear = () => {
      if (active(task)) clearPanelTimers();
      task.device = null;
      task.cancel = null;
    };
    task.cancel = async () => {
      if (stopped) return;
      stopped = true;
      attempts.delete(task.code);
      progress.delete(task.code);
      const answer = task.device ? await cancel(task.device.sessionId) : null;
      clear();
      task.busy = false;
      if (answer?.value?.kind === "complete") {
        task.state = "found";
        task.note = say("connected");
        if (!isProviderConfigured(task.code)) configureProvider(task.code);
        void onMetersChanged();
      } else {
        task.note = answer?.ok === false ? failure(answer) : "Sign in cancelled, and nothing changed.";
      }
      if (active(task)) {
        current = { ...task };
        paint(current);
      }
      repaint();
    };
    paint(task);
    return runCodexSignIn({
      start: () => api.codexDeviceLoginStart(),
      poll: (id) => api.codexDeviceLoginStatus(id),
      cancel, cancelled: () => stopped, now,
      onStarted: (device) => {
        if (stopped) return;
        task.device = device;
        task.note = "Enter this code on the Codex sign in page.";
        progress.set(task.code, { state: "signingIn", note: "Waiting for sign in." });
        paint(task);
        repaint();
      },
    }).finally(clear);
  }

  async function collect(task) {
    const { code, key } = task;
    if (key?.sourceId) return api.apiSpendRefresh(key.sourceId, true);
    if (key?.recordId) return outcome(await api.refreshProvider({ connectionId: key.recordId }), key.recordId);
    const refused = code === "CODEX" && records(code).find((r) => r.active !== false && ["NEEDS_AUTH", "AUTH_EXPIRED", "ERROR"].includes(r.state));
    if (refused) {
      task.accountId = refused.resolvedAccountId;
      return outcome(await api.repairCodexConnection(refused.id), refused.id);
    }
    if (task.importLogin) {
      /* A deliberate import is native. A managed login has no CLI home to
         import, so read it through automatic collection like first run. */
      const added = await api.connectProvider({
        providerId: "codex", credentialKind: "codex_session", accountAlias: "default", secret: "",
      });
      if (added.ok) {
        const record = backend.normalizeConnection(added.value);
        if (!record) return { ok: false, kind: "storage" };
        task.accountId = record.resolvedAccountId;
        task.importLogin = false;
        return outcome(await api.testProvider({ connectionId: record.id }), record.id);
      }
      if (added.kind !== "codex_login_required") return added;
      task.importLogin = false;
    }
    const result = await api.refreshHome([code]);
    if (result.ok && result.value?.succeeded === false) {
      await onMetersChanged();
      return { ok: false, kind: view.flags.find((flag) => flag.provider === code)?.reason };
    }
    return result;
  }

  async function save(task, secret, teamId) {
    const { code, key } = task;
    if (key.kind === "spend") {
      const known = new Set(view.status?.sources?.map((source) => source.id));
      const result = await api.apiSpendSaveSource({
        provider: key.provider, keyLabel: key.keyLabel ?? key.name, secret,
        ...(key.team ? { teamId } : {}), ...(key.sourceId ? { sourceId: key.sourceId } : {}),
        consentVersion: KEY_CONSENT.version, confirmed: true,
      });
      if (!result.ok) return result;
      const sourceId = key.sourceId ?? result.value?.sources?.find((source) => source.provider === key.provider && !known.has(source.id))?.id;
      if (!sourceId) return { ok: false, kind: "storage" };
      task.key = { ...key, sourceId };
      task.saved = true;
      return api.apiSpendRefresh(sourceId, false);
    }
    const count = records(code).length;
    const result = key.recordId ? await api.replaceConnectionSecret(key.recordId, secret) : await api.connectProvider({
      providerId: key.provider, credentialKind: key.credentialKind, secret,
      accountAlias: count ? "account " + (count + 1) : "default",
    });
    if (!result.ok) return result;
    const record = backend.normalizeConnection(result.value);
    const id = key.recordId ?? record?.id ?? (typeof result.value === "string" ? result.value : null);
    if (!id) return { ok: false, kind: "storage" };
    task.key = { ...key, recordId: id };
    task.accountId = code === "OPENROUTER" ? id : record?.resolvedAccountId;
    task.saved = true;
    /* Replacement already validated the key and committed a reading. */
    return key.recordId ? result : outcome(await api.testProvider({ connectionId: id }), id);
  }

  /* Publish progress before the first await. Each outstanding operation owns
     its result even if the dialog closes or another tool takes its place. */
  async function run(task, kind, secret, teamId) {
    const { code, key } = task;
    if (task.busy || task.done) return;
    if (attempts.get(code)?.busy) {
      if (active(task)) announce(failure({ kind: "busy" }));
      return;
    }
    if (kind === "setup" && installer) {
      task.note = "Set up is already running. Try again when it finishes.";
      paint(task);
      return;
    }
    if (kind === "setup") installer = task;
    const enable = kind === "enable";
    if (enable) kind = "scan";
    const started = now();
    let waitingNote = (task.found ?? "") + "Reading";
    if (!task.waiting) task.since = started;
    if (key?.kind === "spend" && kind === "save") {
      task.before = new Set(view.status?.samples?.filter((row) => row.sourceId === key.sourceId)
        .map((row) => row.id ?? row.observedAt));
    }
    task.rejected = null;
    task.watching = task.waiting = task.retryRead = task.setupFailed = false;
    if (kind === "save") task.saved = false;
    task.busy = true;
    task.note = ({ setup: "Setting up", device: "Starting sign in", scan: "Checking", save: "Checking key" })[kind] ?? waitingNote;
    attempts.set(code, task);
    const track = (state) => {
      if (key?.kind !== "spend") progress.set(code, { state, note: task.note });
      paint(task);
      repaint();
    };
    track("reading");
    try {
      const local = key?.kind !== "spend";
      if (local && (enable || kind !== "scan" && readRemovedProviders().includes(code))) {
        const enabled = await api.setProviderEnabled(code, true);
        if (!enabled.ok) throw enabled;
        configureProvider(code);
      }
      if (kind === "scan") {
        const ok = await scan();
        task.busy = false;
        progress.delete(code);
        attempts.delete(code);
        task.scanFailed = !ok;
        if (!ok) task.note = SCAN_FAILED;
        else {
          const found = decision(code);
          task.state = found.state;
          const name = task.tool.name;
          task.found = found.state === "missing" ? "" : "Found " + name + ". ";
          task.note = task.found.trim() || name + (task.checked ? " is still missing." : " is not on this computer.") +
            " Install it and check again.";
          if (found.state === "off") task.note = found.note;
          task.checked = true;
          if (["found", "connected"].includes(found.state)) {
            if (active(task)) return run(task, "read");
          }
        }
        if (active(task)) present(task);
        repaint();
        return;
      }
      if (local && !key && kind !== "device" && !isProviderConfigured(code)) configureProvider(code);
      if (kind === "device") {
        const answer = await signIn(task);
        if (attempts.get(code) !== task) return;
        if (answer.kind !== "complete") {
          task.note = answer.sentence;
          task.busy = false;
          progress.delete(code);
          attempts.delete(code);
          paint(task);
          repaint();
          return;
        }
        if (!isProviderConfigured(code)) configureProvider(code);
        task.state = "found";
        if (answer.quota?.kind === "failed") {
          const reason = answer.quota.reason;
          throw { kind: reason === backend.FAILURE_SENTENCES.codex_cli_not_found ? "codex_cli_not_found"
            : reason === "Reopen Codex before quota can be collected." ? "codex_login_required" : "quota_failed" };
        }
        if (answer.quota?.kind === "pending" &&
            answer.quota.reason === "Quota collection is pending because Codex asked OpenLimiter to wait.") {
          waitingNote = failure({ kind: "rate_limited" });
        }
        if (!answer.quota) {
          const read = await collect(task);
          if (!read.ok) throw read;
        }
      } else if (kind === "setup") {
        const result = await api.runTerminalSetup(code.toLowerCase());
        if (!result.ok) throw result;
        void scan();
      } else {
        const result = kind === "save" ? await save(task, secret, teamId) : await collect(task);
        if (!result.ok) throw result;
        if (local && !isProviderConfigured(code)) configureProvider(code);
      }
      task.busy = false;
      task.waiting = true;
      task.checkAt = (kind === "read" ? started : now()) + CHECK_DELAY_MS;
      task.note = kind === "setup" || TERMINAL.has(code) && !key ? usageTrigger(code) : waitingNote;
      finish(task);
      if (task.waiting && !task.done) track("waiting");
    } catch (error) {
      if (attempts.get(code) !== task) return;
      task.busy = false;
      task.setupFailed = kind === "setup";
      task.retryRead = key ? task.saved && !REFUSED.has(error?.kind)
        : kind === "read" || kind === "device" && task.state === "found";
      if (!key && !TERMINAL.has(code) && REFUSED.has(error?.kind)) {
        task.state = "signedOut";
        task.rejected = view.detections ?? {};
        task.watching = code !== "CODEX";
        task.retryRead = false;
      }
      task.note = task.setupFailed
        ? error?.message === "setup_unavailable" ? "Set up needs Node.js. Install it from nodejs.org and try again."
          : error?.message === "setup_busy" ? "Set up is already running. Try again when it finishes."
          : "Set up did not finish. Run the commands below in a terminal."
        : task.rejected && code === "AMP" ? "" : failure(error, key, task.saved);
      track(task.rejected && (code === "CODEX" || code === "AMP") ? "signedOut" : "failed");
    } finally {
      if (installer === task) installer = null;
      if (kind !== "scan") void onMetersChanged();
    }
  }

  function read(code) {
    if (attempts.has(code) || current?.code === code && current.watching) return;
    void run({ code, tool: CONNECT_PROVIDERS.find((tool) => tool.code === code), state: "found" }, "read");
  }

  document.getElementById("add-tool")?.addEventListener("click", (event) => open({ trigger: event.currentTarget }));
  document.getElementById("add-key")?.addEventListener("click", (event) => open({ keysOnly: true, trigger: event.currentTarget }));
  window.addEventListener?.("focus", () => {
    if (current?.watching && !current.busy) void scan();
  });
  void api.listen("collector-updated", () => {
    void onMetersChanged();
    void refreshFacts().then(repaint);
  });
  void refreshFacts().then(repaint);
  return { open, update, read, scan, progress, get claude() { return claude; }, get runtime() { return runtime; } };
}

export async function refreshConnection(id) {
  return outcome(await backend.refreshProvider({ connectionId: id }), id);
}
