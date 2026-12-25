import assert from "node:assert/strict";
import test from "node:test";
import { FakeElement } from "./test-dom.mjs";
import { desktop } from "./test-window.mjs";
import { providerMarkMarkup } from "./dist/engine/ui/provider-row.js";

const login = (id, pause_reason = null) => ({ id, provider_id: "codex", reader_id: "codex_usage", pause_reason });

async function settings(t, rows, multi = false) {
  const desk = desktop();
  const mount = desk.mount("plan-cap-mount");
  globalThis.Element = FakeElement;
  const ui = await import("./dist/plan-cap.js?" + encodeURIComponent(t.name));
  desk.replies.list_connections = () => rows;
  desk.replies.pro_status = () => ({ multi_account: multi });
  // One Codex group, with the same pause and keeper rules as connections.rs.
  const eligible = (row) => !row.legacy_grandfathered && [null, "paused_by_plan"].includes(row.pause_reason);
  desk.replies.set_connection_paused = ({ input: { connectionId, paused } }) => {
    const row = rows.find((item) => item.id === connectionId);
    if (!paused) {
      if (!["paused_by_user", "paused_by_plan"].includes(row.pause_reason)) throw "invalid_input";
      const active = rows.filter((item) => !item.pause_reason);
      if (!multi && active.length) {
        if (row.legacy_grandfathered || active.some((item) => item.legacy_grandfathered) ||
            row.pause_reason !== "paused_by_user") throw "plan_cap";
        row.pause_reason = "paused_by_plan";
        return row;
      }
    }
    row.pause_reason = paused ? "paused_by_user" : null;
    return row;
  };
  desk.replies.reconcile_connection_plan = ({ input: { keeperIds } }) => {
    const keeper = rows.find((row) => row.id === keeperIds[0]);
    if (!multi && (!keeper || !eligible(keeper) || keeperIds.length !== 1)) throw "invalid_input";
    const legacy = rows.some((row) => row.legacy_grandfathered && !row.pause_reason);
    for (const row of rows) {
      if (multi && row.pause_reason === "paused_by_plan") row.pause_reason = null;
      if (!multi && eligible(row)) row.pause_reason = !legacy && keeper === row ? null : "paused_by_plan";
    }
    return rows;
  };
  await ui.renderPlanCap(mount);
  const action = (id) => mount.querySelectorAll("button").find((button) => button.getAttribute("data-connection") === id);
  return { ...desk, mount, action, ui };
}

for (const multi of [false, true]) {
  test("Pause and Resume remove the manual pause on " + (multi ? "Pro" : "Free"), async (t) => {
    const rows = [login("first"), login("second", multi ? null : "paused_by_plan")];
    const { action, press } = await settings(t, rows, multi);
    await press(action("first"));
    assert.equal(rows[0].pause_reason, "paused_by_user");
    assert.equal(action("first").textContent, "Resume");
    await press(action("first"));
    assert.equal(rows[0].pause_reason, null, "Resume left the manual pause in place");
    assert.equal(rows[1].pause_reason, multi ? null : "paused_by_plan");
  });
}

test("one Resume on Free selects the login without manually pausing its sibling", async (t) => {
  const rows = [login("first", "paused_by_user"), login("second")];
  const { action, press, calls } = await settings(t, rows);
  await press(action("first"));
  assert.deepEqual(rows.map((row) => row.pause_reason), [null, "paused_by_plan"], "Resume did not swap the keeper");
  assert.deepEqual(calls.filter(([name]) => name === "reconcile_connection_plan" || name === "set_connection_paused"), [
    ["set_connection_paused", { input: { connectionId: "first", paused: false } }],
    ["reconcile_connection_plan", { input: { keeperIds: ["first"] } }],
  ]);
});

test("a refused resume is visible and only eligible accounts can be keepers", async (t) => {
  const rows = [login("first", "paused_by_user"), login("second", "credential_invalid"), login("third", "paused_by_plan")];
  const { action, press, replies, mount, ui } = await settings(t, rows);
  replies.set_connection_paused = () => { throw "storage"; };
  await press(action("first"));
  assert.match(mount.textContent, /failed|could not/iu, "the refused resume was silent");
  const [group] = ui.groupByProvider((await import("./dist/backend.js")).normalizeConnectionList(rows)).values();
  assert.equal(ui.defaultKeeper(group).id, "third");
  assert.equal(action("second"), undefined);
});

test("a refused Free swap leaves the other login active and the choice available", async (t) => {
  const rows = [login("first", "paused_by_user"), login("second")];
  const { action, press, replies, mount } = await settings(t, rows);
  replies.reconcile_connection_plan = () => { throw "storage"; };
  await press(action("first"));
  assert.match(mount.textContent, /could not save/iu);
  assert.deepEqual(rows.map((row) => row.pause_reason), ["paused_by_plan", null]);
  assert.equal(action("first").textContent, "Make this the active account");
});

test("Settings uses native provider marks and names both OpenRouter readers", async (t) => {
  const rows = [login("first", "paused_by_user"),
    ...["openrouter_key", "openrouter_credits"].map((reader_id) => ({ id: reader_id, provider_id: "openrouter", reader_id }))];
  const { mount } = await settings(t, rows);
  const marks = [...mount.innerHTML.matchAll(/class="account-mark"[^>]*>(.*?)<\/span>/gu)].map((match) => match[1]);
  assert.deepEqual(marks, ["CODEX", "OPENROUTER", "OPENROUTER"].map((code) => providerMarkMarkup(code)), "wrong provider marks");
  assert.match(mount.innerHTML, /<span>Codex<\/span>/u);
  assert.match(mount.innerHTML, /<span>OpenRouter Key allowance<\/span>/u);
  assert.match(mount.innerHTML, /<span>OpenRouter Account balance<\/span>/u);
});
