/**
 * Recapture the command line output the documentation pastes in.
 *
 * Seeds a scratch state directory from the project's own synthetic fixtures,
 * runs the commands, and prints each capture with a banner. Nothing here reads
 * a real account or a real credential: every value comes from
 * packages/connectors fixtures, and the scratch directory is thrown away by the
 * operating system.
 *
 * The commands run in this process through `runCli`, never through the
 * executable. The executable starts a detached refresh behind a status line,
 * and on Windows that refresh can ask the real Credential Manager for a saved
 * sign in. The library starts nothing and opens no socket.
 *
 * Usage, from the repository root, after `pnpm build`:
 *
 *   node scripts/capture-cli.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const load = (...parts) => import(pathToFileURL(path.join(root, "packages", ...parts)).href);
const { runCli } = await load("cli", "dist", "index.js");
const { parseClaudePayload } = await load("connectors", "dist", "claude.js");
const fixtures = await load("connectors", "dist", "fixtures.js");
const core = await load("core", "dist", "index.js");

const scratch = mkdtempSync(path.join(tmpdir(), "openlimiter-capture-"));
const now = new Date().toISOString();

async function run(...argumentsList) {
  const result = await runCli(argumentsList, {
    stateDirectory: scratch,
    homeDirectory: scratch,
    environment: { NO_COLOR: "1", LANG: "en_US.UTF-8" },
    colorOutput: false,
    now: () => now,
    // Only the state above is read. No tool on this computer is looked for.
    detectedAgentInstallations: {}
  });
  if (result.exitCode !== 0) throw new Error(argumentsList.join(" ") + ": " + result.stderr);
  return result.stdout.replace(/\r?\n$/u, "");
}

async function capture(title, ...argumentsList) {
  console.log("\n=== " + title + " ===\n$ openlimiter " + argumentsList.join(" "));
  console.log(await run(...argumentsList));
}

try {
  for (const [provider, payload] of [
    ["claude", fixtures.claudeFixture(now)],
    ["openrouter", fixtures.openrouterFixture()],
    ["codex", fixtures.codexFixture(now)],
    ["antigravity", fixtures.antigravityFixture(now)],
    ["opencode", fixtures.opencodeFixture(now)],
    ["manual", fixtures.manualFixture(now)]
  ]) {
    await run("ingest", "--provider", provider, "--payload", JSON.stringify(payload));
  }
  const pollRows = core.normalizeMeters(parseClaudePayload({
    five_hour: { utilization: 42, resets_at: new Date(Date.parse(now) + 18_000 * 1000).toISOString() },
    seven_day: { utilization: 64, resets_at: new Date(Date.parse(now) + 604_800 * 1000).toISOString() }
  }, now) ?? []);
  await core.mergeAuthoritativeSnapshotCache(pollRows, scratch, now);

  await capture("demo", "demo");
  await capture("config get", "config", "get", "statusline");
  await capture("hook", "hook");
  await capture("statusline, as it ships", "statusline");
  await run("config", "set", "statusline.style", "cells");
  await capture("statusline, style cells", "statusline");
  await run("config", "set", "statusline.rows", "1");
  await capture("statusline, style cells, rows 1", "statusline");
  await run("config", "set", "statusline.rows", "2");
  await run("config", "set", "statusline.bars", "false");
  await capture("statusline, style cells, bars false", "statusline");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
