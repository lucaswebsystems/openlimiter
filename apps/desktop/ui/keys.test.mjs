import assert from "node:assert/strict";
import test from "node:test";
import {
  KEY_CONSENT,
  KEY_PROVIDERS,
  keyError,
  keyRows,
  periodLabel,
  renderKeys,
} from "./pro.js";
import { fakeDocument } from "./test-dom.mjs";

const NOW = "2026-09-29T12:00:00.000Z";
const FIRST = "b28c9d51-7f0a-4c3e-9d64-5a1b8e2f7c03";
const SECOND = "c39dae62-8f1b-4d4f-8e75-6b2c9f3a8d14";

const source = (id, provider, overrides = {}) => ({
  id, provider, keyLabel: provider, lastFour: "ab12", enabled: true, consentVersion: KEY_CONSENT.version,
  teamId: null, budgetUsd: null, lastObservedAt: "2026-09-29T11:58:00Z", nextAllowedAt: 0, status: "eligible",
  metricKind: ["moonshot", "deepseek"].includes(provider) ? "balance" : "spend", ...overrides,
});

const sample = (sourceId, provider, amountUsd, overrides = {}) => ({
  id: sourceId.slice(0, 8) + (overrides.observedAt ?? "2026-09-29T11:58:00Z"), sourceId, provider, keyLabel: provider,
  metricKind: ["moonshot", "deepseek"].includes(provider) ? "balance" : "spend", month: "2026-09-01",
  displayState: ["moonshot", "deepseek"].includes(provider) ? { kind: "balance", amountUsd } : { kind: "tracked", amountUsd, percentOfBudget: null },
  observedAt: "2026-09-29T11:58:00Z", sourcePeriod: "[2026-09-01T00:00:00Z, 2026-09-29T11:58:00Z)", forecastDate: null,
  completeness: ["moonshot", "deepseek"].includes(provider) ? "current_balance" : "complete", ...overrides,
});

const status = (sources = [], samples = []) => ({ version: 1, localDisplayIsFree: true, sources, samples });

function draw(rows, overrides = {}) {
  const doc = fakeDocument();
  const mount = doc.createElement("div");
  const calls = [];
  const handlers = {
    markFor: () => "<svg></svg>",
    refresh: async (row) => { calls.push(["refresh", row.provider]); return { ok: true }; },
    remove: async (row) => { calls.push(["remove", row.provider]); return { ok: true }; },
    ...overrides,
  };
  renderKeys(doc, mount, rows, handlers);
  const row = (provider, index = 0) => mount.all((node) => node.dataset.keyRow === provider)[index];
  const field = (provider, name = "secret") => row(provider).all((node) => node.localName === "input" && node.dataset.field === name)[0];
  return { doc, mount, calls, handlers, row, field };
}

test("all seven key definitions remain available to the dialog, none creates an empty row", () => {
  const rows = keyRows({}, NOW);
  assert.deepEqual(rows.map(({ provider, placeholder }) => [provider, placeholder]), [
    ["openrouter", "API key"], ["openrouter", "Management key"], ["openai", "Admin key"],
    ["anthropic", "Admin key"], ["xai", "Management key"], ["moonshot", "API key"], ["deepseek", "API key"],
  ]);
  for (const provider of KEY_PROVIDERS) assert.match(provider.url, /^https:\/\//u);
  assert.ok(rows.every((row) => row.state === "empty"));
  assert.equal(draw(rows).mount.children.length, 0);
});

test("the period is the sample's real month: this month, last month, an older month, or a balance", () => {
  const spend = (month) => ({ metricKind: "spend", month });
  assert.equal(periodLabel(spend("2026-09-01"), NOW), "spent this month");
  assert.equal(periodLabel(spend("2026-08-01"), NOW), "last month");
  assert.equal(periodLabel(spend("2026-06-01"), NOW), "spent in June");
  assert.equal(periodLabel(spend("2025-12-01"), "2026-01-05T09:00:00.000Z"), "last month");
  assert.equal(periodLabel({ metricKind: "balance", month: "2026-01-01" }, NOW), "balance");
});

test("after Save a row checks the key, then shows the amount, its period, the currency and the age", async () => {
  const pending = keyRows({ status: status([source(FIRST, "openai", { status: "pending_validation", lastObservedAt: null })]) }, NOW);
  assert.equal(pending.find((row) => row.provider === "openai").state, "checking");
  const first = draw(pending);
  assert.equal(first.row("openai").textContent.includes("Checking key"), true);
  assert.equal(first.field("openai"), undefined, "no field while a key is being checked");

  const read = keyRows({ status: status([source(FIRST, "openai")], [sample(FIRST, "openai", "12.34")]) }, NOW);
  assert.equal(read.find((row) => row.provider === "openai").state, "reading");
  const { row, calls } = draw(read);
  const text = row("openai").textContent;
  for (const part of ["$12.34", "spent this month", "USD", "Updated 2 min ago"]) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /Incomplete|Unavailable/u);
  const buttons = row("openai").all((node) => node.localName === "button");
  assert.deepEqual(buttons.map((button) => button.dataset.keyAction), ["refresh", "replace", "remove"]);
  await buttons[0].fire("click");
  assert.deepEqual(calls, [["refresh", "openai"]]);
});

test("a replaced key checks the new key and never shows the amount from before the replace", () => {
  const rows = keyRows({ status: status(
    [source(FIRST, "openai", { status: "pending_validation", lastObservedAt: null })],
    [sample(FIRST, "openai", "12.34")],
  ) }, NOW);
  const replaced = rows.find((row) => row.provider === "openai");
  assert.deepEqual([replaced.state, replaced.amount], ["checking", undefined]);
  const text = draw(rows).row("openai").textContent;
  assert.ok(text.includes("Checking key"));
  assert.equal(text.includes("12.34"), false);
});

test("Incomplete and Unavailable show only when true, and last month is never this month", () => {
  const incomplete = keyRows({ status: status([source(FIRST, "openai")], [sample(FIRST, "openai", "3", { completeness: "period_incomplete" })]) }, NOW);
  assert.match(draw(incomplete).row("openai").textContent, /Incomplete/u);
  const since = keyRows({ status: status([source(FIRST, "openai")], [sample(FIRST, "openai", "3", { completeness: "since_connected" })]) }, NOW);
  assert.match(draw(since).row("openai").textContent, /Incomplete/u);
  const down = keyRows({ status: status([source(FIRST, "openai", { status: "temporarily_unavailable" })], [sample(FIRST, "openai", "3")]) }, NOW);
  assert.match(draw(down).row("openai").textContent, /Unavailable/u);
  const old = keyRows({ status: status([source(FIRST, "anthropic")], [sample(FIRST, "anthropic", "40", { month: "2026-08-01" })]) }, NOW);
  const text = draw(old).row("anthropic").textContent;
  assert.match(text, /\$40\.00last month/u);
  assert.doesNotMatch(text, /this month|Incomplete|Unavailable/u);
});

test("each source shows its own newest sample, matched by source and never by provider", () => {
  const rows = keyRows({ status: status(
    [source(FIRST, "openai", { keyLabel: "Personal" }), source(SECOND, "openai", { keyLabel: "Work", lastObservedAt: null })],
    [sample(FIRST, "openai", "1.11", { observedAt: "2026-09-29T09:00:00Z" }), sample(FIRST, "openai", "3.33", { observedAt: "2026-09-29T11:58:00Z" })],
  ) }, NOW);
  const openai = rows.filter((row) => row.provider === "openai");
  assert.deepEqual(openai.map((row) => [row.sourceId, row.state, row.amount]), [[FIRST, "reading", "$3.33"], [SECOND, "checking", undefined]]);
  const { row } = draw(rows);
  assert.match(row("openai", 0).textContent, /Personal/u);
  assert.match(row("openai", 1).textContent, /Work/u);
  assert.equal(row("openai", 1).textContent.includes("3.33"), false);
});

test("balances: DeepSeek in yuan shows no amount, a low balance says so", () => {
  const rows = keyRows({ status: status(
    [source(FIRST, "deepseek"), source(SECOND, "moonshot", { status: "too_low_for_api_calls" })],
    [sample(FIRST, "deepseek", null, { displayState: { kind: "reportedInCny" } }), sample(SECOND, "moonshot", "0.4")],
  ) }, NOW);
  const { row } = draw(rows);
  assert.match(row("deepseek").textContent, /Reported in CNY/u);
  assert.equal(row("deepseek").textContent.includes("$"), false);
  assert.match(row("moonshot").textContent, /\$0\.40balance/u);
  assert.match(row("moonshot").textContent, /Too low for API calls/u);
});

test("errors are one short line that says what to do", async () => {
  assert.equal(keyError("openai", "ineligible_or_revoked"), "Project key won't work, use an Admin key");
  assert.equal(keyError("anthropic", "ineligible_or_revoked"), "Workspace key won't work, use an Admin key");
  assert.equal(keyError("xai", "invalid_input"), "Wrong team ID");
  assert.equal(keyError("deepseek", "ineligible_or_revoked"), "Key not accepted, paste a new one");
  const refused = keyRows({ status: status([source(FIRST, "openai", { status: "ineligible_or_revoked" })]) }, NOW);
  const drawn = draw(refused);
  assert.match(drawn.row("openai").textContent, /Project key won't work, use an Admin key/u);
  assert.equal(drawn.field("openai"), undefined);
  assert.ok(drawn.row("openai").all((node) => node.dataset.keyAction === "replace").length);
  for (const provider of ["openai", "anthropic", "xai", "openrouter", "moonshot", "deepseek"]) {
    for (const kind of ["ineligible_or_revoked", "invalid_input", "keyring_unavailable", "rate_limited", "network", "storage"]) {
      const line = keyError(provider, kind);
      assert.ok(line.length <= 48, line);
      assert.doesNotMatch(line, /[-‐-―−]/u, line);
    }
  }
});

test("OpenRouter's row reads its credits connection: checking, then the account balance with its age", () => {
  const checking = keyRows({ openrouter: { records: [{ id: "c1", provider: "OPENROUTER", state: "READY_TO_ENABLE", readerId: "openrouter_credits" }], readings: [] } }, NOW).find((row) => row.credentialKind === "openrouter_management_key");
  assert.deepEqual([checking.kind, checking.state], ["quota", "checking"]);
  const reading = {
    provider: "OPENROUTER", meter: "ACCOUNT_BALANCE", value: 25, usedAmount: 12.5, limitAmount: 50, currency: "USD",
    observedAt: "2026-09-29T11:58:00.000Z", accountId: "c1",
  };
  const read = keyRows({ openrouter: { records: [{ id: "c1", provider: "OPENROUTER", state: "CONNECTED", readerId: "openrouter_credits" }], readings: [reading] } }, NOW);
  const management = read.find((row) => row.credentialKind === "openrouter_management_key");
  assert.deepEqual([management.state, management.amount, management.period], ["reading", "$37.50", "Account balance"]);
  const text = draw([management]).row("openrouter").textContent;
  for (const part of ["$37.50", "balance", "USD", "Updated 2 min ago"]) assert.ok(text.includes(part), part);
  const refused = keyRows({ openrouter: { records: [{ id: "c1", provider: "OPENROUTER", state: "NEEDS_AUTH", readerId: "openrouter_credits" }], readings: [] } }, NOW).find((row) => row.credentialKind === "openrouter_management_key");
  assert.deepEqual([refused.state, refused.error], ["error", "Key not accepted, paste a new one"]);
  const drawn = draw([refused]);
  assert.equal(drawn.field("openrouter"), undefined);
  assert.ok(drawn.row("openrouter").all((node) => node.dataset.keyAction === "replace").length);
});

test("OpenRouter key allowance never borrows the account balance identity", () => {
  const record = { id: "c1", provider: "OPENROUTER", state: "CONNECTED", readerId: "openrouter_key" };
  const rows = keyRows({ openrouter: { records: [record], readings: [{
    provider: "OPENROUTER", meter: "KEY_LIMIT", value: 10, usedAmount: 10, limitAmount: 100,
    currency: "USD", observedAt: "2026-09-29T11:57:00.000Z", accountId: "c1",
  }, {
    provider: "OPENROUTER", meter: "ACCOUNT_BALANCE", value: 38.3, usedAmount: 7.66, limitAmount: 20,
    currency: "USD", observedAt: "2026-09-29T11:59:00.000Z", accountId: "c1",
  }] } }, NOW);
  const inference = rows.find((row) => row.credentialKind === "openrouter_inference_key");
  assert.deepEqual([inference.amount, inference.period], ["$90.00", "Key allowance"]);
  assert.equal(draw([inference]).row("openrouter").textContent.includes("$12.34"), false);
});

test("two OpenRouter accounts each show, refresh and remove their own, and a paused one shows none", async () => {
  const record = (id, active = true) => ({ id, provider: "OPENROUTER", state: "CONNECTED", active, maskedLabel: "sk-or-v1-..." + id, readerId: "openrouter_credits" });
  const reading = (accountId, usedAmount, observedAt) => ({
    provider: "OPENROUTER", meter: "ACCOUNT_BALANCE", value: 0, usedAmount, limitAmount: 50, currency: "USD", observedAt, accountId,
  });
  const records = [record("acct-a"), record("acct-b"), record("acct-paused", false)];
  // The paused account's reading is the newest, so a pick across accounts would show it everywhere.
  const readings = [
    reading("acct-a", 40, "2026-09-29T11:50:00.000Z"),
    reading("acct-b", 30, "2026-09-29T11:55:00.000Z"),
    reading("acct-paused", 1, "2026-09-29T11:59:00.000Z"),
  ];
  const rows = keyRows({ openrouter: { records, readings } }, NOW).filter((row) => row.kind === "quota" && row.recordId !== undefined);
  assert.deepEqual(rows.map((row) => [row.recordId, row.amount]), [["acct-a", "$10.00"], ["acct-b", "$20.00"]]);

  const calls = [];
  const act = (kind) => async (row) => { calls.push([kind, row.recordId]); return { ok: true }; };
  const drawn = draw(rows, { refresh: act("refresh"), remove: act("remove") });
  for (const index of [0, 1]) {
    const [refresh, , remove] = drawn.row("openrouter", index).all((node) => node.localName === "button");
    await refresh.fire("click");
    await remove.fire("click");
    await remove.fire("click");
  }
  assert.deepEqual(calls, [["refresh", "acct-a"], ["remove", "acct-a"], ["refresh", "acct-b"], ["remove", "acct-b"]]);
  assert.match(drawn.row("openrouter", 0).textContent, /\$10\.00/u);
  assert.equal(drawn.row("openrouter", 0).textContent.includes("$20.00"), false);

  // An account with no reading of its own shows none of another's.
  const unread = keyRows({ openrouter: { records: [record("acct-c")], readings } }, NOW).find((row) => row.recordId === "acct-c");
  assert.deepEqual([unread.recordId, unread.state, unread.amount], ["acct-c", "saved", undefined]);
  // A paused connection alone has no row to read, refresh or remove.
  const paused = keyRows({ openrouter: { records: [record("acct-paused", false)], readings } }, NOW)[0];
  assert.deepEqual([paused.state, paused.recordId, paused.amount], ["empty", undefined, undefined]);
});

test("only saved keys have rows and replacement reopens the flow for the same source", async () => {
  const rows = keyRows({ status: status([source(FIRST, "xai")]) }, NOW);
  let target;
  const { mount, row } = draw(rows, { replace: (item) => { target = item; } });
  assert.equal(mount.querySelectorAll("input").length, 0, "a key field was left open on the page");
  assert.equal(mount.querySelectorAll(".q-key").length, 1);
  await row("xai").all((item) => item.dataset.keyAction === "replace")[0].fire("click");
  assert.equal(target.sourceId, FIRST);
});
