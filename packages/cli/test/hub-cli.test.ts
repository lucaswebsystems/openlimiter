import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { browserOpenInvocation, runCli } from "../src/cli.js";
import { REVOKED_SENTENCE } from "../src/hub-auth.js";
import type { HubReply, HubRequest, HubTransport } from "../src/hub.js";
import { SESSION_FILE_NAME, readSession, writeSession, type HubSession } from "../src/session.js";
import type { DeviceLoginRunner } from "../src/codex-device-login.js";
import { credentialDocuments, recordedResponses } from "./fixtures/acquisition.js";

const CONFIGURED = { OPENLIMITER_SUPABASE_ANON_KEY: "sb_publishable_test_key" };
const NOW = "2026-09-07T12:00:00.000Z";

let canonicalTemp: string | undefined;
async function scratchRoot(): Promise<string> {
  canonicalTemp ??= await realpath(tmpdir());
  return canonicalTemp;
}

const created: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(await scratchRoot(), prefix));
  created.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of created.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

function jwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [encode({ alg: "none" }), encode(claims), "signature"].join(".");
}

const START_BODY = JSON.stringify({
  user_code: "ABCD-1234",
  device_code: "device-code-0001",
  verification_url: "https://openlimiter.com/device",
  interval: 1,
  expires_in: 30
});

function approvedBody(): string {
  return JSON.stringify({
    status: "approved",
    token: jwt({ email: "person@example.com" }),
    expires_at: "2026-09-07T14:00:00.000Z",
    refresh_credential: "r".repeat(32),
    refresh_expires_at: "2026-10-07T12:00:00.000Z",
    device_id: "device-1234"
  });
}

function scriptedTransport(script: readonly HubReply[]): { transport: HubTransport; sent: HubRequest[] } {
  const sent: HubRequest[] = [];
  let index = 0;
  return {
    sent,
    transport: async (request) => {
      sent.push(request);
      const action = (JSON.parse(request.body) as { action?: string }).action;
      if (action === "ack") return { status: 200, body: JSON.stringify({ status: "consumed" }) };
      const reply = script[Math.min(index, script.length - 1)];
      index += 1;
      if (reply === undefined) throw new Error("no scripted reply");
      return reply;
    }
  };
}

function session(overrides: Partial<HubSession> = {}): HubSession {
  return {
    version: 1,
    token: "t".repeat(32),
    expiresAt: "2026-09-07T20:00:00.000Z",
    refreshCredential: "r".repeat(32),
    refreshExpiresAt: "2026-10-07T12:00:00.000Z",
    deviceId: "device-1234",
    accountLabel: "person@example.com",
    ...overrides
  };
}

const noSleep = async (): Promise<void> => undefined;

describe("openlimiter login", () => {
  it("leaves a missing desktop choice alone and explains it at login and sync", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    await writeFile(path.join(stateDirectory, "detection-policy.json"), '{"scanned_at":0,"accounts":{}}');
    const { transport, sent } = scriptedTransport([
      { status: 200, body: START_BODY }, { status: 200, body: approvedBody() }
    ]);
    const cli = { stateDirectory, environment: CONFIGURED, hubTransport: transport, sleep: noSleep,
      now: () => NOW, platform: "linux" as const };
    const login = await runCli(["login"], cli);
    expect(login.exitCode).toBe(0);
    const guidance = /open the desktop app once or run openlimiter sync on/iu;
    expect(login.stdout).toMatch(guidance);
    expect((await runCli(["sync"], cli)).stderr).toMatch(guidance);
    expect(sent).toHaveLength(3);
    await expect(readFile(path.join(stateDirectory, "sync-consent.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await runCli(["sync", "on"], cli)).exitCode).toBe(0);
    expect((await runCli(["sync"], cli)).stdout).toContain("nothing to sync");
  });

  it("moves an existing terminal login to private storage on first use and forgets both names", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const old = path.join(stateDirectory, "openlimiter-session.json");
    const cli = { stateDirectory, platform: "linux" as const };
    await writeFile(old, JSON.stringify(session()), { mode: 0o600 });
    expect((await runCli(["whoami"], cli)).stdout).toContain(session().deviceId);
    await expect(readFile(old)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readSession(stateDirectory)).toEqual(session());
    expect((await runCli(["doctor"], cli)).stdout).toContain(SESSION_FILE_NAME);
    await writeFile(old, JSON.stringify(session({ accountLabel: "Other" })));
    expect((await runCli(["logout"], cli)).exitCode).toBe(0);
    await expect(readFile(old)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readSession(stateDirectory)).toBeNull();
  });

  it("keeps a migrated login when the first command turns sync off", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const old = path.join(stateDirectory, "openlimiter-session.json");
    await writeFile(old, JSON.stringify(session()), { mode: 0o600 });
    const cli = { stateDirectory, platform: "linux" as const };
    expect((await runCli(["sync", "off"], cli)).exitCode).toBe(0);
    await expect(readFile(old)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readSession(stateDirectory)).toEqual(session());
  });

  it("passes a valid URL as one argument to the absolute Windows opener", () => {
    const url = "https://openlimiter.com/device";
    const invocation = browserOpenInvocation(url, "win32", {
      SystemRoot: "C:\\Windows",
      ComSpec: "C:\\fixture\\cmd.exe"
    });
    expect(invocation).toEqual({
      executable: "C:\\Windows\\System32\\rundll32.exe",
      arguments: ["url.dll,FileProtocolHandler", url],
      cwd: "C:\\Windows\\System32"
    });
    expect(path.win32.isAbsolute(invocation?.executable ?? "")).toBe(true);
    expect(invocation?.executable.toLowerCase()).not.toContain("cmd.exe");
    expect(invocation?.cwd).not.toBe(process.cwd());
  });

  it("signs in and writes a session file mode appropriate for the platform", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const { transport } = scriptedTransport([
      { status: 200, body: START_BODY },
      { status: 200, body: approvedBody() }
    ]);
    const emitted: string[] = [];
    const result = await runCli(["login"], {
      stateDirectory,
      environment: CONFIGURED,
      hubTransport: transport,
      sleep: noSleep,
      emit: (line) => emitted.push(line),
      now: () => NOW,
      platform: "linux"
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("person@example.com");
    expect(emitted.some((line) => line.includes("ABCD-1234"))).toBe(true);
    const stored = await readSession(stateDirectory);
    expect(stored?.accountLabel).toBe("person@example.com");
  });

  it("opens the browser only with --open", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const { transport } = scriptedTransport([
      { status: 200, body: START_BODY },
      { status: 200, body: approvedBody() }
    ]);
    let opened: string | null = null;
    await runCli(["login", "--open"], {
      stateDirectory,
      environment: CONFIGURED,
      hubTransport: transport,
      sleep: noSleep,
      openBrowser: (url) => {
        opened = url;
      },
      now: () => NOW,
      platform: "linux"
    });
    expect(opened).toBe("https://openlimiter.com/device");
  });

  it("fails with a usage exit code when denied", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const { transport } = scriptedTransport([
      { status: 200, body: START_BODY },
      { status: 200, body: JSON.stringify({ status: "denied" }) }
    ]);
    const result = await runCli(["login"], {
      stateDirectory,
      environment: CONFIGURED,
      hubTransport: transport,
      sleep: noSleep,
      now: () => NOW,
      platform: "linux"
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("denied");
    expect(await readSession(stateDirectory)).toBeNull();
  });
});

describe("openlimiter logout and whoami", () => {
  it("deletes the session before asking the hub to revoke only this terminal", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const saved = session();
    await writeSession(saved, { directory: stateDirectory, platform: "linux" });
    const sent: HubRequest[] = [];
    let deleted = false;
    const result = await runCli(["logout"], {
      stateDirectory, environment: CONFIGURED,
      hubTransport: async request => {
        deleted = await readSession(stateDirectory) === null;
        sent.push(request);
        return { status: 200, body: '{"status":"revoked"}' };
      }
    });
    expect(sent).toHaveLength(1);
    expect(deleted).toBe(true);
    expect(sent[0]?.endpoint).toBe("cli_login");
    expect(sent[0]?.headers["authorization"]).toBeUndefined();
    expect(JSON.parse(sent[0]!.body)).toEqual({
      action: "logout", device_id: saved.deviceId, refresh_credential: saved.refreshCredential
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: "Signed out.", stderr: "" });
  });

  it.each(["offline", "old server", "slow server", "unexpected reply"])(
    "signs out locally and gives removal instructions with %s", async ending => {
      const stateDirectory = await temporaryDirectory("openlimiter-hub-");
      await writeSession(session(), { directory: stateDirectory, platform: "linux" });
      let signal: AbortSignal | undefined;
      const result = await runCli(["logout"], {
        stateDirectory, environment: CONFIGURED,
        hubTransport: async (_, abort) => {
          signal = abort;
          if (ending === "offline") throw new Error(session().refreshCredential);
          if (ending === "slow server") return new Promise<HubReply>(() => {});
          if (ending === "old server") return { status: 400, body: '{"error":"invalid action"}' };
          return { status: 200, body: "{}" };
        }
      });
      expect(await readSession(stateDirectory)).toBeNull();
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("Signed out here. Remove this terminal under Devices: https://openlimiter.com/pro");
      expect(JSON.stringify(result)).not.toContain(session().refreshCredential);
      if (ending === "slow server") expect(signal?.aborted).toBe(true);
    }, 4500
  );

  it("does not call the hub when the session is missing", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const { transport, sent } = scriptedTransport([]);
    const result = await runCli(["logout"], { stateDirectory, environment: CONFIGURED, hubTransport: transport });
    expect(result).toMatchObject({ exitCode: 0, stdout: "Signed out." });
    expect(sent).toHaveLength(0);
  });

  it("says where to remove the terminal when the hub is switched off", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    await writeFile(path.join(stateDirectory, "openlimiter-session.json"), JSON.stringify(session()), { mode: 0o600 });
    const result = await runCli(["logout"], {
      stateDirectory, environment: { OPENLIMITER_SUPABASE_ANON_KEY: "off" }
    });
    expect(result.stdout).toBe("Signed out here. Remove this terminal under Devices: https://openlimiter.com/pro");
    expect(await readSession(stateDirectory)).toBeNull();
  });

  it("whoami fails plainly when nobody is signed in", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const result = await runCli(["whoami"], { stateDirectory });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("not signed in");
    expect(result.stdout).toBe("");
  });

  it.each(["person@example.com", "Personal account"])("whoami identifies account %s before the labelled device", async (accountLabel) => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    await writeSession(session({ accountLabel }), { directory: stateDirectory, platform: "linux" });
    const result = await runCli(["whoami"], { stateDirectory });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split(/\r?\n/)).toEqual([
      "Account: " + accountLabel,
      "Device: device-1234"
    ]);
    expect(result.stderr).toBe("");
  });

  it("logout deletes the session file", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    await writeSession(session(), { directory: stateDirectory, platform: "linux" });
    const result = await runCli(["logout"], { stateDirectory });
    expect(result.exitCode).toBe(0);
    expect(await readSession(stateDirectory)).toBeNull();
  });
});

describe("openlimiter sync", () => {
  it("refuses to sync when nobody is signed in", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const result = await runCli(["sync"], { stateDirectory, environment: CONFIGURED });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("not signed in");
  });

  it("prints nothing to sync yet when the cache is empty", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    await writeSession(session(), { directory: stateDirectory, platform: "linux" });
    const result = await runCli(["sync"], {
      stateDirectory,
      environment: CONFIGURED,
      hubTransport: async () => {
        throw new Error("must not be called with nothing to sync");
      },
      now: () => NOW
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("nothing to sync");
  });

  it("clears the session and prints the hub sentence on a revoked epoch", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    await writeSession(session({ expiresAt: "2020-01-01T00:00:00.000Z" }), {
      directory: stateDirectory,
      platform: "linux"
    });
    const result = await runCli(["sync"], {
      stateDirectory,
      environment: CONFIGURED,
      hubTransport: async () => ({ status: 401, body: "" }),
      now: () => NOW
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(REVOKED_SENTENCE);
    expect(await readSession(stateDirectory)).toBeNull();
  });
});

describe("openlimiter setup", () => {
  const claude = { version: "2.1.257", executable: "fixture", fileSize: 1, mtimeMilliseconds: 1 };
  function noAgentsInstalled(): Record<string, string> {
    /* An empty PATH means detectAgentInstallation finds nothing on this
       machine, whatever is really installed on the box running the suite. */
    return { PATH: "", Path: "" };
  }

  it("runs bare with no arguments, and setup is the same command", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const homeDirectory = await temporaryDirectory("openlimiter-hub-home-");
    const bare = await runCli([], {
      stateDirectory,
      homeDirectory,
      environment: noAgentsInstalled(),
      platform: "linux",
      now: () => NOW
    });
    const named = await runCli(["setup"], {
      stateDirectory: await temporaryDirectory("openlimiter-hub-"),
      homeDirectory,
      environment: noAgentsInstalled(),
      platform: "linux",
      now: () => NOW
    });
    expect(bare.exitCode).toBe(0);
    expect(named.exitCode).toBe(0);
    expect(named.stdout).toBe(bare.stdout);
    expect(bare.stdout).toMatch(/^Looking for your AI tools/);
    expect(bare.stdout).toContain("Install or sign in");
    expect(bare.stdout).toContain("run openlimiter");
    const once = await runCli([], {
      stateDirectory: await temporaryDirectory("openlimiter-hub-"),
      homeDirectory,
      environment: { ...noAgentsInstalled(), npm_command: "exec" },
      platform: "linux",
      now: () => NOW
    });
    expect(once.stdout).toContain("then run npx openlimiter@latest again.");
  });

  /* 2.1.7, plan item 7: the direct Claude request is off unless it was turned
     on, and nothing asks. Neither setup nor init puts the question or speaks of
     the request, attended or not, and neither records a choice. */
  it("never asks about the Claude request, in setup or in init, and records nothing", async () => {
    for (const interactive of [true, false]) {
      const stateDirectory = await temporaryDirectory("openlimiter-hub-");
      const homeDirectory = await temporaryDirectory("openlimiter-hub-home-");
      const asked: string[] = [];
      for (const command of ["setup", "init"]) {
        const result = await runCli([command], {
          stateDirectory,
          homeDirectory,
          environment: noAgentsInstalled(),
          platform: "linux",
          now: () => NOW,
          interactive,
          promptChoice: async (question) => {
            if (/fable|anthropic|usage/iu.test(question)) asked.push(question);
            return "s";
          }
        });
        expect(result.stdout + result.stderr).not.toMatch(/usage request|Anthropic's policy|Fable limit|Claude usage/iu);
      }
      expect(asked).toEqual([]);
      expect((await runCli(["config", "get", "providers.claude.poll"], { stateDirectory })).stdout)
        .toBe("providers.claude.poll=unset");
      await expect(readFile(path.join(stateDirectory, "claude-poll.json"), "utf8")).rejects.toThrow();
    }
  });

  it("offers the detected line without a sign in when the service is switched off", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const homeDirectory = await temporaryDirectory("openlimiter-hub-home-");
    const result = await runCli([], {
      stateDirectory,
      homeDirectory,
      environment: { ...noAgentsInstalled(), OPENLIMITER_SUPABASE_ANON_KEY: "off" },
      detectedAgentInstallations: { claude },
      promptChoice: async () => "n",
      platform: "linux",
      now: () => NOW
    });
    expect(result.stdout).toContain("1. Claude Code");
    expect(result.stdout).not.toMatch(/hub|OpenLimiter account|sign in to OpenLimiter/i);
    expect(await readSession(stateDirectory)).toBeNull();
  });

  it("says already signed in when a session already exists, and never opens a login", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const homeDirectory = await temporaryDirectory("openlimiter-hub-home-");
    await writeSession(session(), { directory: stateDirectory, platform: "linux" });
    const result = await runCli([], {
      stateDirectory,
      homeDirectory,
      environment: { ...CONFIGURED, ...noAgentsInstalled() },
      detectedAgentInstallations: { claude },
      platform: "linux",
      now: () => NOW,
      hubTransport: async () => {
        throw new Error("must not sign in again");
      }
    });
    expect(result.stdout).toContain("Already signed in as person@example.com.");
  });

  it.each(["", "y", "yes"])("signs in last on %j and says what synced", async answer => {
    const homeDirectory = await temporaryDirectory("openlimiter-hub-home-");
    await mkdir(path.join(homeDirectory, ".kimi", "credentials"), { recursive: true });
    await writeFile(path.join(homeDirectory, ".kimi", "credentials", "kimi-code.json"), JSON.stringify(credentialDocuments.kimi));

    const acceptedDirectory = await temporaryDirectory("openlimiter-hub-");
    const { transport, sent } = scriptedTransport([
      { status: 200, body: START_BODY },
      { status: 200, body: approvedBody() },
      { status: 200, body: '{"accepted":true,"sequence":1}' }
    ]);
    const accepted = await runCli([], {
      stateDirectory: acceptedDirectory,
      homeDirectory,
      environment: { ...CONFIGURED, ...noAgentsInstalled() },
      platform: "linux",
      now: () => NOW,
      hubTransport: transport,
      sleep: noSleep,
      acquisitionTransport: async request => ({
        status: 200, body: JSON.stringify(recordedResponses(NOW)[request.endpoint]), retryAfterSeconds: null
      }),
      promptChoice: async question => question.includes("OpenLimiter") ? answer : "n"
    });
    expect(accepted.stdout).toContain("Signed in as person@example.com.");
    expect(accepted.stdout).toContain("Synced");
    expect(sent.map(request => request.endpoint)).toEqual(["cli_login", "cli_login", "cli_login", "sync_snapshots"]);
    expect(await readSession(acceptedDirectory)).not.toBeNull();
  });

  it("does not start a login when told S", async () => {
    const homeDirectory = await temporaryDirectory("openlimiter-hub-home-");
    const skippedDirectory = await temporaryDirectory("openlimiter-hub-");
    const { transport, sent } = scriptedTransport([]);
    const skipped = await runCli([], {
      stateDirectory: skippedDirectory,
      homeDirectory,
      detectedAgentInstallations: { claude },
      environment: { ...CONFIGURED, ...noAgentsInstalled() },
      platform: "linux",
      now: () => NOW,
      hubTransport: transport,
      promptChoice: async question => question.includes("OpenLimiter") ? "s" : "n"
    });
    expect(skipped.stdout).toContain("on your phone");
    expect(sent).toHaveLength(0);
    expect(skipped.stdout).not.toContain("Signed in as");
    expect(await readSession(skippedDirectory)).toBeNull();
  });

  it("names missing tools together and never spawns Codex", async () => {
    const stateDirectory = await temporaryDirectory("openlimiter-hub-");
    const homeDirectory = await temporaryDirectory("openlimiter-hub-home-");
    let spawned = false;
    const runnerFactory = (): DeviceLoginRunner => ({
      start: async () => {
        spawned = true;
        throw new Error("must not spawn Codex with nothing installed");
      }
    });
    const result = await runCli([], {
      stateDirectory,
      homeDirectory,
      environment: noAgentsInstalled(),
      platform: "linux",
      now: () => NOW,
      sleep: noSleep,
      promptChoice: async () => "",
      codexDeviceLoginRunnerFactory: runnerFactory
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/Claude Code.*Codex.*Gemini CLI.*Antigravity.*Grok.*Kimi.*OpenCode/);
    expect(result.stdout).not.toMatch(/verified on install|bounded quota/);
    expect(spawned).toBe(false);
  });
});
