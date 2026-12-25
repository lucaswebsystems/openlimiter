import assert from "node:assert/strict";
import test from "node:test";
import { fakeDocument } from "./test-dom.mjs";

/*
 * A row's step through the real routing: the real connections module and the
 * real backend adapter, with only the native bridge and the document faked.
 * The adapter binds the bridge when it loads, so the fake exists before the
 * modules are imported.
 */
const calls = [];
const opened = [];
const copied = [];
// This build's version, the one Settings shows and every pinned command names.
const { version: BUILD } = await import("./dist/whats-new-data.js");
const OLDER = "1.0.0";
const NEWER = "99.0.0";
const CLAUDE_COMMANDS = [`npx.cmd -y openlimiter@${BUILD} terminal install claude`, `npx.cmd -y openlimiter@${BUILD} hooks install claude`];
const storage = new Map();
globalThis.window = {
  navigator: { platform: "Win32", clipboard: { writeText: async (value) => { copied.push(value); } } },
  __TAURI__: { core: { invoke: async (command, args) => {
    calls.push([command, args]);
    if (command === "refresh_provider") return { kind: "cache_committed", connection_id: args.input.connection_id };
    return null;
  } } },
  open: (...args) => opened.push(args),
  dispatchEvent: () => true,
  localStorage: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
  },
  setTimeout: (callback) => callback(),
};
globalThis.CustomEvent = class { constructor(type) { this.type = type; } };
const { claudeRuntimeNotice, initConnections, refreshConnection } = await import("./dist/connections.js");
const settle = () => new Promise((resolve) => setImmediate(resolve));
// Press every Copy in a panel; each must copy exactly the command beside it.
async function copiedCommands(node) {
  copied.length = 0;
  for (const box of node.all((child) => child.classList?.contains("q-command-box"))) {
    await box.all((child) => child.localName === "button")[0].fire("click");
    assert.equal(copied.at(-1), box.all((child) => child.localName === "pre")[0].textContent);
  }
  return [...copied];
}

test("Usage asks for the pinned runtime update only when it is older", async () => {
  globalThis.document = fakeDocument();
  const notice = claudeRuntimeNotice({ version: OLDER });
  assert.match(notice.textContent, /^Claude weekly limits need your terminal status line updated\./u);
  assert.deepEqual(await copiedCommands(notice), [CLAUDE_COMMANDS[0]]);
  for (const version of [NEWER, BUILD, null]) assert.equal(claudeRuntimeNotice({ version }), null);
});

test("an OpenRouter key row's refresh reads its own connection and no other account", async () => {
  calls.length = 0;
  assert.deepEqual(await refreshConnection("or-b"), { ok: true });
  assert.deepEqual(calls.filter(([command]) => command === "refresh_provider").map(([, args]) => args.input.connection_id), ["or-b"]);
});

const { messyFixtures, ACCOUNTS } = await import("./messy-fixtures.mjs");
const { inventoryModel, splitInventory } = await import("./dist/readings.js");
const NOW = Date.parse("2026-12-24T15:00:00.525Z");
const rowAt = (provider, offset = 1, accountId = ACCOUNTS.codex) => ({
  ...messyFixtures(NOW).projected.snapshots.find((row) => row.provider === "CODEX"),
  provider, accountId, observedAt: new Date(NOW + offset).toISOString(),
});
const btn = (node, label) => node.querySelectorAll("button").find((button) => button.textContent === label);
const click = async (node, label) => {
  const control = btn(node, label);
  assert.ok(control, label + " missing from " + node.textContent);
  void control.fire("click");
  await settle();
};
const deferred = () => Promise.withResolvers();

function windowWith(providers, overrides = {}) {
  const doc = fakeDocument(["add-tool", "add-key"]);
  globalThis.document = doc;
  doc.body = doc.createElement("body");
  const make = doc.createElement;
  doc.createElement = (tag) => {
    const node = make(tag);
    if (tag === "dialog") {
      node.showModal = () => { node.open = true; };
      node.close = () => { node.open = false; void node.fire("close"); };
    }
    return node;
  };
  const opener = doc.getElementById("add-tool");
  doc.body.append(opener, doc.getElementById("add-key"));
  const view = { detections: { providers }, connections: [], flags: [], snapshots: [], status: null, removed: [] };
  const events = [];
  const api = new Proxy({}, { get: (_, key) => async (...args) => {
    events.push([key, ...args]);
    if (overrides[key]) return overrides[key](...args);
    if (key === "rescanDetectedProviders") return { ok: true, value: view.detections };
    if (key === "detectLocalTools") return { ok: true, value: { claude_settings_present: false } };
    if (key === "terminalRuntimeStatus") return { ok: true, value: { version: OLDER } };
    if (key === "claudeConnectPreflight") return { ok: true, value: { kind: "ready", foreign_status_line: true } };
    if (key === "proStatus") return { ok: true, value: { multi_account: false } };
    return { ok: true };
  } });
  let clock = NOW;
  const flow = initConnections({ api, now: () => clock, onMetersChanged: async () => publish(), repaint: () => {} });
  function publish(patch = {}) {
    if (patch.snapshots) clock += 10;
    Object.assign(view, patch);
    flow?.update(view);
  }
  publish();
  const open = async (code = null, key = "add-tool") => {
    await settle();
    const trigger = doc.getElementById(key);
    trigger.focus();
    if (code) flow?.open({ code, trigger });
    else void trigger.fire("click");
    const dialog = doc.body.querySelector("dialog");
    assert.ok(dialog?.open, "no modal dialog after the press");
    await settle();
    return dialog;
  };
  const callsFor = (name) => events.filter(([method]) => method === name);
  return { flow, doc, opener, publish, view, callsFor, open, advance: (ms) => { clock += ms; } };
}

test("Add a tool finds a login, reads once and finishes only on its new published bar", async () => {
  const held = deferred();
  const h = windowWith([{ provider_id: "kimi", state: "present" }], { refreshHome: () => held.promise });
  const panel = await h.open();
  assert.equal(h.doc.activeElement.type, "search");
  assert.match(panel.textContent, /Found on this computer.*Other tools.*API spend and balances/su);
  const search = panel.querySelector("input");
  search.value = "KiMi";
  await search.fire("input");
  assert.doesNotMatch(panel.textContent, /Other tools|OpenAI/u);
  const read = panel.querySelector(".q-flow-choice");
  assert.equal(h.callsFor("refreshHome").length, 0);
  void read.fire("click");
  void read.fire("click");
  assert.equal(btn(panel, "Read now"), undefined, "choosing a login asked for a second press");
  assert.match(panel.textContent, /Reading/u);
  await settle();
  assert.deepEqual(h.callsFor("refreshHome"), [["refreshHome", ["KIMI"]]]);
  held.resolve({ ok: true, value: { succeeded: true } });
  await settle();
  h.publish({ snapshots: [rowAt("KIMI", -1), rowAt("CODEX")] });
  assert.equal(btn(panel, "Done"), undefined);
  h.publish({ snapshots: [rowAt("KIMI")] });
  assert.match(panel.querySelector(".q-row").textContent, /70%/u);
  assert.ok(btn(panel, "Add another"));
  await click(panel, "Done");
  assert.equal(h.doc.activeElement, h.opener);
  assert.equal(panel.open, false);
});

const device = { sessionId: "one", userCode: "ABCD-1234", verificationUrl: "https://auth.openai.com/codex/device", expiresInSeconds: 150 };
const signedOut = [{ provider_id: "codex", state: "installed_logged_out" }];
test("device login counts down quietly and waits for publication without a second read", async () => {
  const poll = deferred();
  const h = windowWith(signedOut, {
    codexDeviceLoginStart: () => ({ ok: true, value: device }),
    codexDeviceLoginStatus: () => poll.promise,
  });
  const panel = await h.open("CODEX");
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1, "choosing Codex must start sign in");
  const countdown = panel.querySelector(".first-run-countdown");
  assert.equal(countdown.textContent, "Code expires in 2:30");
  assert.equal(panel.querySelector(".q-fstatus").contains(countdown), false);
  poll.resolve({ ok: true, value: { kind: "complete", quota: { kind: "ready" } } });
  await settle();
  assert.equal(btn(panel, "Done"), undefined);
  assert.equal(h.callsFor("refreshHome").length, 0);
  h.publish({ snapshots: [rowAt("CODEX")] });
  assert.ok(btn(panel, "Done"));
});

test("closing keeps Codex running and its late result cannot reach another tool", async () => {
  const poll = deferred();
  const h = windowWith(signedOut, {
    codexDeviceLoginStart: () => ({ ok: true, value: device }),
    codexDeviceLoginStatus: () => poll.promise,
  });
  const panel = await h.open("CODEX");
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1, "choosing Codex must start sign in");
  panel.close();
  assert.equal(h.doc.activeElement, h.opener);
  const other = await h.open("KIMI");
  poll.resolve({ ok: true, value: { kind: "complete" } });
  await settle();
  assert.equal(h.callsFor("codexDeviceLoginCancel").length, 0);
  assert.doesNotMatch(other.textContent, /Codex|ABCD|Done/u);
});

test("even a successful device start cannot display a foreign address", async () => {
  const h = windowWith(signedOut, { codexDeviceLoginStart: () => ({ ok: true, value: { ...device, verificationUrl: "https://example.invalid/device" } }) });
  const panel = await h.open("CODEX");
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1, "choosing Codex must start sign in");
  assert.doesNotMatch(panel.textContent, /example|ABCD/u);
  assert.equal(h.callsFor("codexDeviceLoginStatus").length, 0);
  assert.equal(h.callsFor("codexDeviceLoginCancel").length, 1);
});

test("setup failure opens both pinned commands, then setup waits for a bar without Verify", async () => {
  let attempt = 0;
  const h = windowWith([{ provider_id: "claude", state: "present" }], {
    runTerminalSetup: () => attempt++ ? { ok: true } : { ok: false, message: "setup_unavailable" },
  });
  const panel = await h.open("CLAUDE");
  assert.match(panel.textContent, /Your own status line.*backup/su);
  assert.match(panel.textContent, /older than this app/u);
  assert.equal(panel.querySelector("details").open, false);
  assert.equal(h.callsFor("runTerminalSetup").length, 0);
  await click(panel, "Set up");
  assert.match(panel.textContent, /Node.js/u);
  assert.equal(panel.querySelector("details").open, true);
  assert.deepEqual(await copiedCommands(panel), CLAUDE_COMMANDS);
  await click(panel, "Set up");
  assert.doesNotMatch(panel.textContent, /Verify|Done/u);
  assert.match(panel.textContent, /Send .*message in Claude Code/u);
  h.publish({ snapshots: [rowAt("CLAUDE")] });
  assert.ok(btn(panel, "Done"));
});

test("setup survives close, and a waiting row clears only on publication", async () => {
  const setup = deferred();
  const h = windowWith([{ provider_id: "antigravity", state: "present" }], { runTerminalSetup: () => setup.promise });
  const panel = await h.open("ANTIGRAVITY");
  await click(panel, "Set up");
  panel.close();
  const other = await h.open("KIMI");
  setup.resolve({ ok: true });
  await settle();
  const row = () => inventoryModel({ ...h.view, progress: h.flow.progress }, new Date(NOW + 10).toISOString()).find((r) => r.code === "ANTIGRAVITY");
  assert.match(row().note, /\/usage/u);
  assert.doesNotMatch(other.textContent, /\/usage/u);
  h.publish({ snapshots: [rowAt("ANTIGRAVITY")], detections: { providers: [{ provider_id: "antigravity", state: "present", statusline_configured: true }] } });
  assert.equal(row().state, "connected");
});

test("a signed out OpenCode offers its own command and key, then notices a working login", async () => {
  const h = windowWith([{ provider_id: "opencode", state: "present", accounts: [{ auth_state: "stale" }] }]);
  const panel = await h.open("OPENCODE");
  assert.deepEqual(await copiedCommands(panel), ["opencode auth login opencode"]);
  assert.ok(btn(panel, "Use an API key"));
  h.publish({ detections: { providers: [{ provider_id: "opencode", state: "present", accounts: [{ auth_state: "ready" }] }] } });
  await settle();
  assert.deepEqual(h.callsFor("refreshHome"), [["refreshHome", ["OPENCODE"]]]);
  h.publish({ snapshots: [rowAt("OPENCODE")] });
  assert.ok(btn(panel, "Done"));
});

test("saved login tools move from absent to signed out to reading in Add a tool", async () => {
  for (const code of ["HERMES", "COMMANDCODE", "COPILOT", "AMP", "KIRO", "CRUSH"]) {
    const h = windowWith([]);
    const panel = await h.open(code);
    assert.match(panel.textContent, /not on this computer/u, code);
    const provider_id = code.toLowerCase();
    h.view.detections = { providers: [{ provider_id, state: "installed_logged_out" }] };
    await click(panel, "Check again");
    assert.match(panel.textContent, /Found/u);
    assert.doesNotMatch(panel.textContent, /undefined/u);
    if (code === "COPILOT") {
      assert.deepEqual(await copiedCommands(panel), []);
      assert.match(panel.textContent, /Sign in to GitHub Copilot/u);
    }
    assert.equal(h.callsFor("refreshHome").length, 0);
    h.view.detections = { providers: [{ provider_id, state: "present" }] };
    await click(panel, "Check again");
    assert.deepEqual(h.callsFor("refreshHome"), [["refreshHome", [code]]]);
    panel.close();
  }
});

test("the connection result keeps the cents on direct balances", async () => {
  for (const [value, expected] of [[19.99, "$19.99"], [0.29, "$0.29"], [18.256, "$18.25"]]) {
    const h = windowWith([{ provider_id: "hermes", state: "present" }]);
    const panel = await h.open("HERMES");
    h.publish({ snapshots: [{ ...rowAt("HERMES"), meter: "BALANCE", unit: "CREDITS", kind: "money_balance",
      currency: "USD", value, window: { kind: "lifetime" }, resetAt: null }] });
    assert.equal(panel.querySelector(".q-val").textContent, expected);
    panel.close();
  }
});

test("Amp asks for one renewal when the short lived login is refused", async () => {
  const h = windowWith([{ provider_id: "amp", state: "present" }], {
    refreshHome: () => ({ ok: false, kind: "expired_credentials" }),
  });
  const panel = await h.open("AMP");
  assert.equal(panel.textContent.match(/Open Amp once/gu)?.length, 1);
  panel.close();
  const row = inventoryModel({ ...h.view, progress: h.flow.progress }, NOW)[0];
  assert.match(row.note, /Open Amp once/u);
  const choice = (await h.open()).querySelectorAll(".q-flow-choice").find(node => node.dataset.provider === "AMP");
  assert.match(choice.textContent, /Open Amp once/u);
  assert.equal(h.callsFor("refreshHome").length, 1);
});

test("an empty plan reported while reading settles the waiting dialog", async () => {
  const h = windowWith([{ provider_id: "copilot", state: "present" }]);
  const panel = await h.open("COPILOT");
  assert.match(panel.textContent, /Reading/u);
  h.publish({ detections: { providers: [{ provider_id: "copilot", state: "present",
    accounts: [{ collection_state: "fallback", message: "There is no limit to show." }] }] } });
  assert.match(panel.textContent, /There is no limit to show/u);
  assert.equal(h.callsFor("refreshHome").length, 1);
});

test("saved login messages reach the dialog without a repeat read", async () => {
  for (const [code, message] of [
    ["COPILOT", "There is no limit to show."],
    ["AMP", "The tool changed. Trying again at the next update."],
    ["KIRO", "Open Kiro once to update its profile."],
  ]) {
    const h = windowWith([{ provider_id: code, state: "present", accounts: [
      { auth_state: "ready", collection_state: "fallback", message },
    ] }]);
    const panel = await h.open(code);
    assert.ok(panel.textContent.includes(message), panel.textContent);
    assert.equal(h.callsFor("refreshHome").length, 0);
    panel.close();
  }
});

test("missing tool says what a repeated scan found, including no change", async () => {
  const h = windowWith([]);
  const panel = await h.open("KIMI");
  assert.equal(h.callsFor("rescanDetectedProviders").length, 1, "checking a missing tool required a second press");
  assert.match(panel.textContent, /not on this computer/u);
  await click(panel, "Check again");
  assert.match(panel.textContent, /still|Still/u);
  h.view.detections = { providers: [{ provider_id: "kimi", state: "installed_logged_out" }] };
  await click(panel, "Check again");
  assert.match(panel.textContent, /Found Kimi/u);
  assert.equal(h.callsFor("refreshHome").length, 0);
});

const keyChoice = async (panel, name) => {
  const item = panel.querySelectorAll(".q-flow-choice").find((n) => n.textContent.includes(name));
  assert.ok(item, name);
  await item.fire("click");
  await settle();
  return panel.querySelectorAll("input").find((n) => n.type === "password");
};

for (const [kind, message] of [["ineligible_or_revoked", /refused/iu], ["provider_unavailable", /saved.*reach/iu]]) {
  test("saved spend key " + kind + " keeps the right retry and never shows the secret", async () => {
    let input, cleared;
    const h = windowWith([], {
      apiSpendSaveSource: () => {
        cleared = input.value === "";
        return { ok: true, value: { sources: [{ provider: "openai", id: "source" }] } };
      },
      apiSpendRefresh: () => ({ ok: false, kind, message: "private value" }),
    });
    const panel = await h.open(null, "add-key");
    assert.doesNotMatch(panel.textContent, /Other tools/u);
    input = await keyChoice(panel, "OpenAI");
    assert.match(panel.textContent, /operating system/u);
    input.value = "private";
    await click(panel, "Save");
    assert.ok(cleared);
    assert.match(panel.textContent, message);
    assert.doesNotMatch(panel.textContent, /private|Done/u);
    if (kind === "provider_unavailable") {
      assert.doesNotMatch(panel.textContent, /refused/iu);
      await click(panel, "Try again");
      assert.equal(h.callsFor("apiSpendSaveSource").length, 1);
      assert.equal(h.callsFor("apiSpendRefresh").length, 2);
    } else {
      panel.querySelector("input").value = "another";
      await click(panel, "Save");
      assert.equal(h.callsFor("apiSpendSaveSource")[1][1].sourceId, "source");
    }
  });
}

test("spend success needs that source in the same view as Usage, including a first sample in the press second", async () => {
  const source = { provider: "xai", id: "saved", status: "eligible" };
  const h = windowWith([], { apiSpendSaveSource: () => ({ ok: true, value: { sources: [source] } }) });
  const panel = await h.open(null, "add-key");
  const input = await keyChoice(panel, "xAI");
  input.value = "private";
  panel.querySelector(".q-kteam").value = "team";
  await click(panel, "Save");
  const save = h.callsFor("apiSpendSaveSource")[0][1];
  assert.deepEqual([save.confirmed, save.consentVersion, save.teamId], [true, 2, "team"]);
  const sample = { observedAt: new Date(NOW - 525).toISOString(), displayState: { amountUsd: "25" }, metricKind: "spend" };
  const publish = (sourceId) => h.publish({ status: { sources: [source], samples: [{ ...sample, sourceId }] } });
  publish("other");
  assert.equal(btn(panel, "Done"), undefined);
  publish(source.id);
  assert.equal(panel.querySelector(".q-kamount").textContent, "$25.00");
  assert.equal(panel.all((node) => node.getAttribute("role") === "status").length, 1, "the saved amount added another live region");
  assert.ok(btn(panel, "Done"));
});

test("OpenRouter creation binds to the right reader and account, and distinguishes transport from refusal", async () => {
  const h = windowWith([], {
    connectProvider: () => ({ ok: true, value: { id: "own" } }),
    testProvider: () => ({ ok: true, value: { kind: "failed", connection_id: "own", reason: "connect" } }),
    refreshProvider: () => ({ ok: true, value: { kind: "cache_committed", connection_id: "own" } }),
  });
  const panel = await h.open(null, "add-key");
  const input = await keyChoice(panel, "account balance");
  input.value = "private";
  await click(panel, "Save");
  assert.match(panel.textContent, /saved.*reach/iu);
  assert.equal(h.callsFor("connectProvider")[0][1].credentialKind, "openrouter_management_key");
  assert.deepEqual(h.callsFor("apiSpendSaveSource"), []);
  await click(panel, "Try again");
  const reading = messyFixtures(NOW).projected.snapshots.find((row) => row.provider === "OPENROUTER");
  const publish = (accountId, meter) => h.publish({ snapshots: [{ ...reading, observedAt: new Date(NOW + 1).toISOString(), accountId, meter }] });
  publish("other", "ACCOUNT_BALANCE");
  publish("own", "KEY_LIMIT");
  assert.equal(btn(panel, "Done"), undefined);
  publish("own", "ACCOUNT_BALANCE");
  assert.ok(btn(panel, "Done"));
});

test("native focus and background scans report new logins before the next collection", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src-tauri/src/provider_detection.rs", import.meta.url), "utf8");
  const scans = source.slice(source.indexOf("pub struct DetectionStore"), source.indexOf("impl DetectionStore"));
  const collector = await readFile(new URL("../src-tauri/src/collector_runtime.rs", import.meta.url), "utf8");
  assert.match(collector, /pub use crate::provider_detection::COLLECTOR_UPDATED_EVENT;/u);
  assert.match(scans, /pub const COLLECTOR_UPDATED_EVENT: &str = "collector-updated";/u);
  assert.match(scans, /emit\(COLLECTOR_UPDATED_EVENT, \(\)\)/u, "a completed scan cannot wake the dialog");
  assert.match(scans, /spawn_rescans[\s\S]*rescan_and_notify[\s\S]*request_focus_scan[\s\S]*rescan_and_notify/u);
});

test("an API spend key and a local login never share a pending operation or progress", async () => {
  const held = deferred();
  const h = windowWith([{ provider_id: "codex", state: "present" }], { apiSpendSaveSource: () => held.promise });
  const keys = await h.open(null, "add-key");
  const input = await keyChoice(keys, "OpenAI");
  input.value = "private";
  await click(keys, "Save");
  keys.close();
  const panel = await h.open("CODEX");
  assert.equal(h.callsFor("connectProvider").length, 1, "a pending API key took over the Codex login panel");
  held.resolve({ ok: false, kind: "invalid_input", message: "private" });
  await settle();
  assert.doesNotMatch(panel.textContent, /private|key|API/u);
});

test("refused Codex with a working local login repairs the original record without taking a slot", async () => {
  const h = windowWith([{ provider_id: "codex", state: "present" }], {
    repairCodexConnection: () => ({ ok: false, kind: "codex_other_account", message: "private" }),
  });
  h.publish({ connections: [{ provider: "CODEX", state: "NEEDS_AUTH", id: "one" }] });
  const panel = await h.open("CODEX");
  assert.deepEqual(h.callsFor("repairCodexConnection"), [["repairCodexConnection", "one"]]);
  assert.equal(h.callsFor("connectProvider").length, 0);
  assert.match(panel.textContent, /another account/u);
  assert.doesNotMatch(panel.textContent, /private/u);
});

test("a second Codex login requires the plan and cannot finish on the first account", async () => {
  for (const multi_account of [false, true]) {
    const h = windowWith([{ provider_id: "codex", state: "present", accounts: [{ account_id: "old" }] }], {
      proStatus: () => ({ ok: true, value: { multi_account } }),
      codexDeviceLoginStart: () => ({ ok: true, value: device }),
      codexDeviceLoginStatus: () => ({ ok: true, value: { kind: "complete", quota: { kind: "ready" } } }),
    });
    h.publish({ snapshots: [rowAt("CODEX", -1000, "old")] });
    const panel = await h.open();
    const second = panel.querySelectorAll(".q-flow-choice").find((node) => node.textContent.includes("another Codex"));
    assert.equal(Boolean(second), multi_account);
    if (!second) continue;
    await second.fire("click");
    await settle();
    assert.equal(h.callsFor("codexDeviceLoginStart").length, 1, "choosing Codex must start sign in");
    h.publish({ snapshots: [rowAt("CODEX", 15, "old")] });
    assert.equal(btn(panel, "Done"), undefined);
    h.publish({ snapshots: [rowAt("CODEX", 25, "new")] });
    assert.ok(btn(panel, "Done"));
  }
});

test("OpenRouter and OpenCode replacements stay on the selected connection and never expose a masked label", async () => {
  for (const [provider, credentialKind] of [["openrouter", "openrouter_inference_key"], ["opencode", "opencode_api_key"]]) {
    const h = windowWith([], {
      replaceConnectionSecret: () => ({ ok: false, kind: "authentication", message: "private" }),
    });
    const { keyRows } = await import("./dist/pro.js");
    const records = ["good", "refused"].map((id) => ({
      id, provider, credentialKind, state: id === "good" ? "CONNECTED" : "NEEDS_AUTH", maskedLabel: "private", active: true,
    }));
    h.publish({ connections: records });
    const key = keyRows({ openrouter: { records: provider === "openrouter" ? records : [] }, opencode: provider === "opencode" ? records : [] }, new Date(NOW).toISOString())
      .find((row) => row.recordId === "refused");
    assert.ok(key, "missing saved key row for " + provider);
    assert.doesNotMatch(key.label ?? "", /private/u);
    h.flow.open({ key, trigger: h.opener });
    const panel = h.doc.body.querySelector("dialog");
    const field = panel.querySelector("input");
    field.value = "private";
    await click(panel, "Save");
    assert.equal(field.value, "");
    assert.deepEqual(h.callsFor("replaceConnectionSecret"), [["replaceConnectionSecret", "refused", "private"]]);
    assert.equal(h.callsFor("connectProvider").length + h.callsFor("disconnectProvider").length, 0);
    assert.match(panel.textContent, /refused/iu);
    assert.doesNotMatch(panel.textContent, /private/u);
  }
});

test("the native device failure kind is explained without copying backend text", async () => {
  const h = windowWith(signedOut, { codexDeviceLoginStart: () => ({ ok: false, message: "too_old" }) });
  const panel = await h.open("CODEX");
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1, "choosing Codex must start sign in");
  assert.match(panel.textContent, /Update Codex/u);
  assert.doesNotMatch(panel.textContent, /too_old/u);
});

test("manual setup can complete on a published reading without clicking Set up", async () => {
  const h = windowWith([{ provider_id: "antigravity", state: "present" }]);
  const panel = await h.open("ANTIGRAVITY");
  panel.querySelector("details").open = true;
  await panel.querySelector("details").fire("toggle");
  h.publish({ snapshots: [rowAt("ANTIGRAVITY")] });
  assert.ok(btn(panel, "Done"), "manual setup never finishes");
});

test("a key kept in the field survives updates but is cleared on close", async () => {
  const h = windowWith([]);
  const panel = await h.open(null, "add-key");
  const field = await keyChoice(panel, "xAI");
  field.value = "private";
  h.publish({ snapshots: [rowAt("CODEX")] });
  assert.equal(field.value, "private");
  panel.close();
  assert.equal(field.value, "", "closing left a secret in the detached field");
});

test("a press to read a found Codex login imports it once and tests only the new record", async () => {
  const h = windowWith([{ provider_id: "codex", state: "present" }], {
    connectProvider: () => ({ ok: true, value: { id: "own", resolved_account_id: "new" } }),
    testProvider: () => ({ ok: true, value: { kind: "cache_committed", connection_id: "own" } }),
  });
  const panel = await h.open("CODEX");
  assert.equal(h.callsFor("connectProvider")[0]?.[1].credentialKind, "codex_session");
  assert.deepEqual(h.callsFor("testProvider"), [["testProvider", { connectionId: "own" }]]);
  assert.equal(h.callsFor("refreshHome").length, 0);
  h.publish({ snapshots: [rowAt("CODEX", 1, "other")] });
  assert.equal(btn(panel, "Done"), undefined);
  h.publish({ snapshots: [rowAt("CODEX", 2, "new")] });
  assert.ok(btn(panel, "Done"));
});

test("first run and a missing login found by a scan both read immediately without creating records", async () => {
  const h = windowWith([{ provider_id: "codex", state: "present" }]);
  h.flow.read("CODEX");
  h.flow.read("CODEX");
  await settle();
  assert.equal(h.callsFor("connectProvider").length, 0);
  const panel = await h.open("KIMI");
  h.view.detections = { providers: [{ provider_id: "kimi", state: "present" }] };
  await click(panel, "Check again");
  assert.match(panel.textContent, /Found Kimi.*Reading/su);
  assert.deepEqual(h.callsFor("refreshHome").map((call) => call[1]), [["CODEX"], ["KIMI"]]);
});

test("Check now cannot discard a reading taken after setup while the view was publishing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = windowWith([{ provider_id: "antigravity", state: "present" }]);
  const panel = await h.open("ANTIGRAVITY");
  await click(panel, "Set up");
  h.publish({ snapshots: [rowAt("KIMI")] });
  t.mock.timers.tick(5000);
  await click(panel, "Check now");
  h.publish({ snapshots: [rowAt("ANTIGRAVITY")] });
  assert.ok(btn(panel, "Done"));
});

test("a scan finding Claude still checks the existing status line before setup", async () => {
  const h = windowWith([], { terminalRuntimeStatus: () => ({ ok: false, message: "private" }) });
  const panel = await h.open("CLAUDE");
  h.view.detections = { providers: [{ provider_id: "claude", state: "present" }] };
  await click(panel, "Check again");
  assert.match(panel.textContent, /Your own status line will be replaced/u);
  assert.doesNotMatch(panel.textContent, /private|older than this app/u);
  assert.deepEqual(await copiedCommands(panel), CLAUDE_COMMANDS);
});

test("empty Save keeps the field, and refusing an OpenCode key allows replacement in place", async () => {
  const h = windowWith([], {
    connectProvider: () => ({ ok: true, value: { id: "new", resolved_account_id: "opencode-account" } }),
    testProvider: () => ({ ok: true, value: { kind: "failed", connection_id: "new", status: 401, reason: "provider_response" } }),
    replaceConnectionSecret: () => ({ ok: true, value: { id: "new", resolved_account_id: "opencode-account" } }),
  });
  const panel = await h.open("OPENCODE");
  await click(panel, "Use an API key");
  const field = panel.querySelector("input");
  assert.equal(field.type, "password");
  for (const attribute of ["autocomplete", "autocapitalize"]) assert.equal(field.getAttribute(attribute), "off");
  assert.equal(field.getAttribute("spellcheck"), "false");
  assert.equal(panel.querySelector("a").getAttribute("href"), "https://opencode.ai/auth");
  field.value = " ";
  await click(panel, "Save");
  assert.equal(h.callsFor("connectProvider").length, 0);
  assert.equal(h.doc.activeElement, field);
  field.value = "private";
  await click(panel, "Save");
  assert.equal(field.value, "");
  assert.equal(h.callsFor("connectProvider")[0][1].credentialKind, "opencode_api_key");
  assert.match(panel.textContent, /Key refused/u);
  assert.doesNotMatch(panel.textContent, /private|401|provider_response/u);
  panel.querySelector("input").value = "second";
  await click(panel, "Save");
  assert.deepEqual(h.callsFor("replaceConnectionSecret"), [["replaceConnectionSecret", "new", "second"]]);
  assert.equal(h.callsFor("testProvider").length, 1);
  h.publish({ snapshots: [rowAt("OPENCODE", 1, "other")] });
  assert.equal(btn(panel, "Done"), undefined);
  h.publish({ snapshots: [rowAt("OPENCODE", 2, "opencode-account")] });
  assert.ok(btn(panel, "Done"));
});

for (const [code, readers, trigger] of [
  ["OPENROUTER", ["openrouter_key", "openrouter_credits"], "add-key"],
  ["OPENROUTER", ["openrouter_credits"], "add-tool"],
  ["OPENCODE", ["opencode"], "add-key"],
  ["CODEX", ["codex"], "add-tool"],
]) {
  test(trigger + " restores " + code + " with saved connections and no new key", async () => {
    const h = windowWith([]);
    const connections = readers.map((readerId) => ({ provider: code, readerId, id: readerId, active: true, state: "CONNECTED" }));
    h.publish({ connections, removed: [code], flags: [{ provider: code, fixKind: "switch_on" }] });
    const panel = await h.open(null, trigger);
    const restore = panel.querySelectorAll(".q-flow-choice").filter((node) =>
      node.dataset.provider === code && node.textContent.includes("Turn back on"));
    assert.equal(restore.length, 1, "missing Turn back on");
    assert.equal(h.callsFor("setProviderEnabled").length, 0);
    await restore[0].fire("click");
    await settle();
    assert.deepEqual(h.callsFor("setProviderEnabled"), [["setProviderEnabled", code, true]]);
    assert.deepEqual(h.callsFor("refreshHome"), [["refreshHome", [code]]]);
    for (const method of ["connectProvider", "replaceConnectionSecret", "disconnectProvider", "codexDeviceLoginStart"]) {
      assert.equal(h.callsFor(method).length, 0, method);
    }
    assert.equal(panel.open, false);
    assert.deepEqual(h.view.connections, connections);
  });
}

test("a refused restore keeps the saved key in the chooser and permits retry", async () => {
  const h = windowWith([], { setProviderEnabled: () => ({ ok: false, kind: "storage" }) });
  h.publish({ connections: [{ provider: "OPENROUTER", readerId: "openrouter_credits", id: "one" }],
    flags: [{ provider: "OPENROUTER", fixKind: "switch_on" }] });
  const panel = await h.open(null, "add-key");
  const restore = panel.querySelectorAll(".q-flow-choice").find((node) => node.textContent.includes("Turn back on"));
  await restore.fire("click");
  assert.equal(panel.open, true);
  assert.equal(restore.disabled, false);
  assert.match(panel.textContent, /Could not save/u);
  assert.equal(h.callsFor("refreshHome").length, 0);
});

test("Free permits the other OpenRouter reader and ignores paused keys without altering them", async () => {
  const h = windowWith([], { connectProvider: () => ({ ok: false, kind: "plan_cap" }) });
  h.publish({ connections: [
    { provider: "OPENROUTER", id: "one", active: true, readerId: "openrouter_credits" },
    { provider: "OPENROUTER", id: "two", active: false, readerId: "openrouter_key" },
  ] });
  const panel = await h.open(null, "add-key");
  assert.doesNotMatch(panel.textContent, /account balance/u);
  const input = await keyChoice(panel, "key allowance");
  input.value = "private";
  await click(panel, "Save");
  assert.equal(h.callsFor("connectProvider")[0][1].credentialKind, "openrouter_inference_key");
  assert.equal(h.callsFor("replaceConnectionSecret").length + h.callsFor("disconnectProvider").length, 0);
  assert.match(panel.textContent, /plan.*Pause/u);
});

test("a device start landing after Cancel is stopped before any poll", async () => {
  const held = deferred();
  const h = windowWith(signedOut, { codexDeviceLoginStart: () => held.promise });
  const panel = await h.open("CODEX");
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1, "choosing Codex must start sign in");
  await click(panel, "Cancel");
  held.resolve({ ok: true, value: device });
  await settle();
  assert.equal(h.callsFor("codexDeviceLoginStatus").length, 0);
  assert.deepEqual(h.callsFor("codexDeviceLoginCancel"), [["codexDeviceLoginCancel", "one"]]);
});

test("the pending quota reason is bounded and a later bar still wins", async () => {
  const h = windowWith(signedOut, {
    codexDeviceLoginStart: () => ({ ok: true, value: device }),
    codexDeviceLoginStatus: () => ({ ok: true, value: { kind: "complete", quota: {
      kind: "pending", reason: "Quota collection is pending because Codex asked OpenLimiter to wait.",
    } } }),
  });
  const panel = await h.open("CODEX");
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1, "choosing Codex must start sign in");
  assert.match(panel.textContent, /asked us to wait/u);
  assert.doesNotMatch(panel.textContent, /OpenLimiter to wait|Done/u);
  h.publish({ snapshots: [rowAt("CODEX")] });
  assert.ok(btn(panel, "Done"));
});

test("a closed installer reports failure on its row and retry opens the commands", async () => {
  const setup = deferred();
  const h = windowWith([{ provider_id: "antigravity", state: "present" }], { runTerminalSetup: () => setup.promise });
  const panel = await h.open("ANTIGRAVITY");
  const press = btn(panel, "Set up");
  void press.fire("click");
  void press.fire("click");
  panel.close();
  assert.equal(h.callsFor("runTerminalSetup").length, 1);
  setup.resolve({ ok: false, message: "private" });
  await settle();
  const [row] = inventoryModel({ ...h.view, progress: h.flow.progress }, new Date(NOW).toISOString());
  assert.equal(row.action.label, "Try again");
  assert.doesNotMatch(row.note, /private/u);
  const reopened = await h.open("ANTIGRAVITY");
  assert.equal(reopened.querySelector("details").open, true);
  assert.deepEqual(await copiedCommands(reopened), ["npx.cmd -y openlimiter@" + BUILD + " terminal install antigravity"]);
});

test("returning to a waiting setup still finishes without a press", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = windowWith([{ provider_id: "antigravity", state: "present", statusline_configured: true }]);
  const panel = await h.open("ANTIGRAVITY");
  assert.match(panel.textContent, /Run \/usage/u);
  assert.equal(btn(panel, "Check now"), undefined);
  t.mock.timers.tick(5000);
  assert.ok(btn(panel, "Check now"));
  h.publish({ snapshots: [rowAt("ANTIGRAVITY")] });
  assert.ok(btn(panel, "Done"));
});

test("a stored login cannot be collected twice when an automatic read is pending", async () => {
  const held = deferred();
  const h = windowWith([{ provider_id: "kimi", state: "present" }], { refreshHome: () => held.promise });
  h.flow.read("KIMI");
  const panel = await h.open("KIMI");
  assert.match(panel.textContent, /Reading/u);
  assert.equal(h.callsFor("refreshHome").length, 1);
  h.publish({ snapshots: [rowAt("KIMI")] });
  held.resolve({ ok: true });
  await settle();
  assert.ok(btn(panel, "Done"));
});

test("a saved key with no publication never leaves its provider stuck after removal", async () => {
  const h = windowWith([], {
    connectProvider: () => ({ ok: true, value: { id: "one" } }),
    testProvider: () => ({ ok: true, value: { kind: "cache_committed", connection_id: "one" } }),
  });
  const panel = await h.open(null, "add-key");
  const field = await keyChoice(panel, "key allowance");
  field.value = "private";
  await click(panel, "Save");
  panel.close();
  h.publish({ connections: [{ id: "one", provider: "OPENROUTER", active: true }] });
  assert.equal(h.flow.progress.get("OPENROUTER")?.state, "waiting");
  h.publish({ connections: [] });
  assert.equal(h.flow.progress.has("OPENROUTER"), false, "forgotten key is still reading");
});

test("a key with an older sample in the same second can be replaced and read in that second", async () => {
  const h = windowWith([]);
  const source = { provider: "openai", id: "saved", status: "eligible" };
  const sample = { id: "first", sourceId: source.id, observedAt: new Date(NOW - 525).toISOString(), displayState: { amountUsd: "25" }, metricKind: "spend" };
  const status = { sources: [source], samples: [sample] };
  h.publish({ status });
  const { keyRows } = await import("./dist/pro.js");
  h.flow.open({ key: keyRows({ status }, new Date(NOW).toISOString()).find((row) => row.sourceId), trigger: h.opener });
  const panel = h.doc.body.querySelector("dialog");
  panel.querySelector("input").value = "private";
  await click(panel, "Save");
  h.publish({ status });
  assert.equal(btn(panel, "Done"), undefined);
  h.publish({ status: { ...status, samples: [{ ...sample, id: "second", displayState: { amountUsd: "30" } }] } });
  assert.equal(panel.querySelector(".q-kamount")?.textContent, "$30.00");
});

test("a refused credential on a local tool can recover via a new sign in", async () => {
  const h = windowWith([{ provider_id: "kimi", state: "present" }], { refreshHome: () => ({ ok: false, kind: "expired_credentials" }) });
  const panel = await h.open("KIMI");
  assert.match(panel.textContent, /sign in/iu);
  assert.deepEqual(await copiedCommands(panel), ["kimi login"]);
  h.publish({ snapshots: [] });
  assert.equal(h.callsFor("refreshHome").length, 1, "old login triggered an automatic retry loop");
});

test("a network retry that reaches a refused key offers replacement without another save first", async () => {
  let reads = 0;
  const h = windowWith([], {
    apiSpendSaveSource: () => ({ ok: true, value: { sources: [{ provider: "xai", id: "one" }] } }),
    apiSpendRefresh: () => ({ ok: false, kind: reads++ ? "unauthorized" : "network" }),
  });
  const panel = await h.open(null, "add-key");
  const field = await keyChoice(panel, "xAI");
  field.value = "private";
  panel.querySelector(".q-kteam").value = "team";
  await click(panel, "Save");
  await click(panel, "Try again");
  assert.match(panel.textContent, /refused/iu);
  assert.equal(panel.querySelector("input")?.type, "password", "refused key left no way to replace it");
  assert.equal(panel.querySelector(".q-kteam").value, "team");
  assert.equal(h.callsFor("apiSpendSaveSource").length, 1);
});

test("a disabled tool is only enabled on request, then scanned and read once", async () => {
  const h = windowWith([], {
    setProviderEnabled: () => {
      h.view.removed = [];
      h.view.detections = { providers: [{ provider_id: "grok", state: "present" }] };
      return { ok: true };
    },
  });
  h.publish({ removed: ["GROK"] });
  const panel = await h.open();
  assert.equal(h.callsFor("setProviderEnabled").length, 0);
  await panel.querySelectorAll(".q-flow-choice").find((n) => n.dataset.provider === "GROK").fire("click");
  await settle();
  assert.deepEqual(h.callsFor("setProviderEnabled"), [["setProviderEnabled", "GROK", true]]);
  assert.equal(h.callsFor("rescanDetectedProviders").length, 1);
  assert.deepEqual(h.callsFor("refreshHome"), [["refreshHome", ["GROK"]]]);
  assert.equal(opened.length, 0);
});

test("a scan can distinguish a failure from an absent tool and overlapping scans share one result", async () => {
  const held = deferred();
  const h = windowWith([], { rescanDetectedProviders: () => held.promise });
  const panel = await h.open("KIMI");
  assert.equal(h.callsFor("rescanDetectedProviders").length, 1);
  const concurrent = h.flow.scan();
  held.resolve({ ok: false, message: "private" });
  assert.equal(await concurrent, false);
  assert.equal(h.callsFor("rescanDetectedProviders").length, 1);
  assert.match(panel.textContent, /could not scan/u);
  assert.doesNotMatch(panel.textContent, /not on this computer|private/u);
});

test("the chooser groups and marks stay in place when an unrelated meter changes", async () => {
  const h = windowWith([{ provider_id: "grok", state: "present" }]);
  const panel = await h.open();
  const choice = panel.querySelector(".q-flow-choice");
  choice.focus();
  h.publish({ snapshots: [rowAt("OPENROUTER")] });
  assert.equal(choice, panel.querySelector(".q-flow-choice"));
  assert.equal(h.doc.activeElement, choice);
  for (const tool of panel.querySelectorAll(".q-flow-choice")) assert.ok(tool.querySelector(".q-mark"));
});

test("a slow operation on one OpenRouter reader never replaces the other reader's panel", async () => {
  const held = deferred();
  const h = windowWith([], { connectProvider: () => held.promise });
  const first = await h.open(null, "add-key");
  const key = await keyChoice(first, "key allowance");
  key.value = "private";
  await click(first, "Save");
  first.close();
  const second = await h.open(null, "add-key");
  const next = await keyChoice(second, "account balance");
  assert.ok(next, "pending key took over a different reader");
  next.value = "replacement";
  held.resolve({ ok: false, kind: "authentication" });
  await settle();
  assert.equal(next.value, "replacement");
  assert.match(second.textContent, /account balance/u);
  assert.doesNotMatch(second.textContent, /key allowance|refused/u);
});

test("a first run that sees a login change while device sign in is open waits for its outcome", async () => {
  const held = deferred();
  const h = windowWith(signedOut, {
    codexDeviceLoginStart: () => ({ ok: true, value: device }),
    codexDeviceLoginStatus: () => held.promise,
  });
  const panel = await h.open("CODEX");
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1, "choosing Codex must start sign in");
  h.publish({ detections: { providers: [{ provider_id: "codex", state: "present" }] }, snapshots: [rowAt("CODEX")] });
  h.flow.read("CODEX");
  assert.ok(panel.querySelector(".first-run-countdown"));
  assert.equal(h.callsFor("refreshHome").length, 0);
  held.resolve({ ok: true, value: { kind: "complete", quota: { kind: "ready" } } });
  await settle();
  assert.ok(btn(panel, "Done"));
});

test("a bad terminal result cannot put backend detail into the dialog", async () => {
  const h = windowWith([{ provider_id: "claude", state: "present" }], {
    runTerminalSetup: () => ({ ok: false, message: "private" }),
  });
  const panel = await h.open("CLAUDE");
  await click(panel, "Set up");
  assert.match(panel.textContent, /did not finish/u);
  assert.doesNotMatch(panel.textContent, /private/u);
  assert.equal(panel.querySelector("details").open, true);
});

const copyAndOpen = "Copy code and open the page";
function pendingLogin(overrides = {}) {
  const poll = deferred();
  const h = windowWith(signedOut, {
    codexDeviceLoginStart: () => ({ ok: true, value: { ...device, expiresInSeconds: 900 } }),
    codexDeviceLoginStatus: () => poll.promise,
    ...overrides,
  });
  return { ...h, poll };
}

test("cancel after registration shows Codex connected while the first reading waits", async () => {
  const h = pendingLogin({ codexDeviceLoginCancel: () => ({ ok: true, value: { kind: "complete" } }) });
  const panel = await h.open("CODEX");
  await click(panel, "Cancel");
  assert.equal(panel.querySelector(".q-fstatus").textContent, "Connected");
  assert.ok(btn(panel, "Read now"));
  assert.equal(btn(panel, "Try again"), undefined);
  h.poll.resolve({ ok: true, value: { kind: "complete" } });
  await settle();
  assert.doesNotMatch(panel.textContent, /cancelled/u);
  assert.equal(h.callsFor("codexDeviceLoginCancel").length, 1);
});

test("the chooser starts Codex once, and the code button copies before opening only the trusted page", async () => {
  const held = deferred();
  const h = pendingLogin({ openLink: () => held.promise });
  const panel = await h.open();
  const pick = panel.querySelectorAll(".q-flow-choice").find((row) => row.textContent.includes("Sign in to Codex"));
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 0);
  void pick.fire("click");
  void pick.fire("click");
  await settle();
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1);
  assert.equal(h.callsFor("openLink").length, 0);
  assert.ok(!panel.textContent.includes(device.verificationUrl));
  const submit = btn(panel, copyAndOpen);
  assert.ok(submit?.classList.contains("q-btn-primary"), "missing primary code button");
  assert.equal(h.doc.activeElement, submit);
  const body = panel.querySelector(".q-setup-body");
  const order = [body.querySelector(".first-run-code"), submit, body.querySelector(".first-run-countdown"), btn(body, "Cancel")];
  assert.deepEqual(body.children.slice(-4).map((node) => node.textContent), [device.userCode, copyAndOpen, "Code expires in 15:00", "Cancel"]);
  assert.ok(order.every((node, i) => node === body.children.at(i - 4)));
  copied.length = 0;
  void submit.fire("click");
  void submit.fire("click");
  await settle();
  assert.deepEqual(copied, [device.userCode]);
  assert.deepEqual(h.callsFor("openLink"), [["openLink", device.verificationUrl]]);
  held.resolve({ ok: true });
  await settle();
  assert.equal(panel.querySelector(".q-fstatus").textContent, "Code copied. Paste it on the page.");
  assert.ok(!panel.textContent.includes(device.verificationUrl));
  await click(panel, "Cancel");
  assert.deepEqual(h.callsFor("codexDeviceLoginCancel"), [["codexDeviceLoginCancel", "one"]]);
  assert.equal(panel.querySelector(".first-run-countdown"), null);
  assert.ok(btn(panel, "Try again"));
});

test("a blocked clipboard selects the code and still opens the page", async (t) => {
  const h = pendingLogin();
  let selected;
  t.mock.method(window.navigator.clipboard, "writeText", async () => { throw new Error("private"); });
  window.getSelection = () => ({ removeAllRanges() {}, addRange(range) { selected = range.target; } });
  t.after(() => { delete window.getSelection; });
  h.doc.createRange = () => ({ selectNodeContents(node) { this.target = node; } });
  const panel = await h.open("CODEX");
  await click(panel, copyAndOpen);
  assert.equal(selected, panel.querySelector(".first-run-code"));
  assert.equal(selected.textContent, device.userCode);
  assert.deepEqual(h.callsFor("openLink"), [["openLink", device.verificationUrl]]);
  assert.doesNotMatch(panel.textContent, /private|Code copied|https:/u);
  await click(panel, "Cancel");
});

test("a blocked opener shows the one selectable address and keeps the code available", async () => {
  const h = pendingLogin({ openLink: () => ({ ok: false, message: "private" }) });
  const panel = await h.open("CODEX");
  await click(panel, copyAndOpen);
  assert.equal(panel.querySelector(".q-device-address")?.textContent, device.verificationUrl);
  assert.equal(panel.querySelector(".first-run-code").textContent, device.userCode);
  assert.doesNotMatch(panel.textContent, /private|Paste it on the page/u);
  await click(panel, "Cancel");
});

test("close while starting, then return from the waiting row to the same countdown and poll", async () => {
  const start = deferred();
  const h = pendingLogin({ codexDeviceLoginStart: () => start.promise });
  const first = await h.open("CODEX");
  first.close();
  start.resolve({ ok: true, value: device });
  await settle();
  assert.equal(h.callsFor("codexDeviceLoginCancel").length, 0);
  const rows = () => splitInventory(inventoryModel({ ...h.view, progress: h.flow.progress }, new Date(NOW).toISOString()));
  for (const row of [rows().usage[0], rows().tools[0]]) {
    assert.equal(row.note, "Waiting for sign in.");
    assert.equal(row.action?.label, "Show code");
  }
  assert.equal(h.callsFor("codexDeviceLoginStatus").length, 1);
  h.advance(10_000);
  const resumed = await h.open("CODEX");
  assert.equal(resumed.querySelector(".first-run-countdown")?.textContent, "Code expires in 2:20");
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1);
  assert.equal(h.callsFor("codexDeviceLoginStatus").length, 1);
  await click(resumed, "Cancel");
  assert.equal(h.callsFor("codexDeviceLoginCancel").length, 1);
  assert.equal(h.flow.progress.has("CODEX"), false);
});

test("a check that discovers signed out Codex cannot start a login until the person asks", async () => {
  const h = windowWith([], { codexDeviceLoginStart: () => ({ ok: false, message: "too_old" }) });
  const panel = await h.open();
  h.view.detections = { providers: signedOut };
  await panel.querySelectorAll(".q-flow-choice").find((row) => row.textContent.includes("Check for Codex")).fire("click");
  await settle();
  assert.equal(h.callsFor("rescanDetectedProviders").length, 1);
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 0);
  await click(panel, "Sign in");
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1);
});

test("a check stays quiet for five seconds and cannot appear after a bar or on another tool", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = windowWith([{ provider_id: "kimi", state: "present" }]);
  const panel = await h.open("KIMI");
  assert.equal(h.callsFor("refreshHome").length, 1);
  t.mock.timers.tick(4999);
  assert.equal(btn(panel, "Check now"), undefined, "Check now appeared before five seconds");
  t.mock.timers.tick(1);
  assert.ok(btn(panel, "Check now"));
  await click(panel, "Check now");
  assert.equal(btn(panel, "Check now"), undefined);
  h.publish({ snapshots: [rowAt("KIMI")] });
  t.mock.timers.tick(5000);
  assert.ok(btn(panel, "Done"));
  assert.equal(btn(panel, "Check now"), undefined);
  panel.close();
  const next = windowWith([{ provider_id: "kimi", state: "present" }]);
  (await next.open("KIMI")).close();
  const other = await next.open("ANTIGRAVITY");
  t.mock.timers.tick(5000);
  assert.equal(btn(other, "Check now"), undefined);
});

test("the chooser names the two OpenRouter readers and never submits a key on selection", async () => {
  const h = windowWith([]);
  const panel = await h.open(null, "add-key");
  const names = panel.querySelectorAll(".q-pname").map((item) => item.textContent).filter((name) => name.startsWith("OpenRouter"));
  assert.deepEqual(names, ["OpenRouter", "OpenRouter balance"]);
  await keyChoice(panel, "OpenRouter balance");
  assert.equal(h.callsFor("connectProvider").length, 0);
  assert.equal(h.callsFor("apiSpendSaveSource").length, 0);
});

test("the one polite status is under the tool description and before any controls", async () => {
  const h = windowWith([{ provider_id: "antigravity", state: "present" }]);
  const panel = await h.open("ANTIGRAVITY");
  for (const action of [null, "Set up"]) {
    if (action) await click(panel, action);
    const nodes = panel.all(() => true);
    const live = nodes.filter((n) => n.getAttribute("aria-live") === "polite");
    assert.equal(live.length, 1);
    assert.ok(nodes.indexOf(panel.querySelector(".q-flow-choice")) < nodes.indexOf(live[0]));
    assert.ok(nodes.indexOf(live[0]) < nodes.indexOf(panel.querySelector(".q-setup-body")), "status follows the controls");
  }
});

test("an unresolved account offers a check and never starts device login on a check or its retry", async () => {
  const h = windowWith(signedOut, {
    rescanDetectedProviders: () => ({ ok: false }),
    codexDeviceLoginStart: () => ({ ok: false, message: "too_old" }),
  });
  h.publish({ flags: [{ provider: "CODEX", reason: "account_unresolved", fixKind: "sign_in" }] });
  assert.equal(inventoryModel(h.view, NOW)[0].action.label, "Check again");
  const panel = await h.open("CODEX");
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 0, "Check again started device login");
  assert.match(panel.textContent, /could not scan/u);
  await click(panel, "Check again");
  assert.equal(h.callsFor("rescanDetectedProviders").length, 2);
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 0);
  panel.close();
  const choice = (await h.open()).querySelectorAll(".q-flow-choice").find((node) => node.dataset.provider === "CODEX");
  assert.match(choice.textContent, /Check for Codex/u);
});

test("the five seconds include time already spent reading and reopening does not restart the clock", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const request = deferred();
  const h = windowWith([{ provider_id: "kimi", state: "present" }], { refreshHome: () => request.promise });
  const panel = await h.open("KIMI");
  h.advance(4000);
  request.resolve({ ok: true });
  await settle();
  panel.close();
  h.advance(500);
  const resumed = await h.open("KIMI");
  assert.equal(h.callsFor("refreshHome").length, 1);
  t.mock.timers.tick(499);
  assert.equal(btn(resumed, "Check now"), undefined);
  t.mock.timers.tick(1);
  assert.ok(btn(resumed, "Check now"), "reading restarted the five second wait");
});

test("a refused Codex login offers sign in on the row and in the chooser without another prompt", async () => {
  const h = windowWith([{ provider_id: "codex", state: "present" }], {
    connectProvider: () => ({ ok: false, kind: "expired_credentials" }),
    codexDeviceLoginStart: () => ({ ok: false, message: "too_old" }),
  });
  const panel = await h.open("CODEX");
  assert.match(panel.textContent, /Sign in again/u);
  panel.close();
  const row = inventoryModel({ ...h.view, progress: h.flow.progress }, NOW)[0];
  assert.equal(row.action.label, "Sign in again");
  const chooser = await h.open();
  const choice = chooser.querySelectorAll(".q-flow-choice").find((node) => node.dataset.provider === "CODEX");
  assert.match(choice.textContent, /Sign in to Codex/u);
  await choice.fire("click");
  await settle();
  assert.equal(h.callsFor("codexDeviceLoginStart").length, 1);
  assert.equal(h.callsFor("connectProvider").length, 1);
});

test("checking an empty first run row does not turn a removed tool back on", async () => {
  const h = windowWith([]);
  h.publish({ removed: ["KIMI"] });
  h.flow.open({ code: "KIMI", check: true, trigger: h.opener });
  await settle();
  assert.equal(h.callsFor("rescanDetectedProviders").length, 1);
  assert.equal(h.callsFor("setProviderEnabled").length, 0, "a check switched on the tool");
  assert.ok(btn(h.doc.body.querySelector("dialog"), "Turn on"));
});
