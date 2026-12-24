import {
  ACQUISITION_OUTCOME_SENTENCE,
  captureStatuslineAccount,
  pruneSnapshotCache,
  ACQUISITION_PROVIDERS,
  registerManagedCodexAccount,
  CREDENTIAL_FAILURE_SENTENCE,
  PROVIDER_CODES,
  acquireRefreshLock,
  clearRefreshSpawnFailure,
  persistAcquiredReport,
  createFetchTransport,
  readRefreshSpawnFailure,
  buildAdvice,
  canonicalJson,
  claudeSpec,
  codexSpec,
  cursorSpec,
  dedupeFailures,
  desktopHoldsCache,
  failureFromConnectorReason,
  freshness,
  geminiCliSpec,
  grokSpec,
  isProviderDue,
  kimiSpec,
  mergeSnapshotCache,
  normalizeMeters,
  normalizeMetersReport,
  openrouterSpec,
  readAcquisitionCredential,
  readAcquisitionSchedule,
  readClaudePoll,
  readSnapshotCache,
  readWindowsCredentialWith,
  resolveStateDirectory,
  runAcquisition,
  spawnDetachedRefresh,
  trustedHelperWorkingDirectory,
  writeAcquisitionSchedule,
  windowsSystemTool,
  type AcquisitionProvider,
  type AcquisitionRow,
  type AcquisitionSchedule,
  type AcquisitionSpec,
  type AcquisitionTransport,
  type AcquiredCredential,
  type CacheReadResult,
  type CollectionReport,
  type CredentialCommandRunner,
  type CredentialResult,
  type DetachedSpawn,
  type FailureCategory,
  type ProviderCode,
  type ProviderFailure,
  type RawMeter,
  type Snapshot
} from "@openlimiter/core";
import {
  antigravityFixture,
  claudeFixture,
  codexFixture,
  grokFixture,
  kimiFixture,
  connectors,
  manualFixture,
  opencodeFixture,
  openrouterFixture,
  parseAntigravityPayload,
  claudeWeeklySetComplete,
  parseClaudePayload,
  parseCodexPayload,
  parseCursorPayload,
  parseGeminiCliPayload,
  parseGrokPayload,
  parseKimiPayload,
  parseManualPayload,
  parseOpencodePayload,
  parseOpenrouterPayload
} from "@openlimiter/connectors";
import {
  AGENT_COMPATIBILITY,
  agentContextFromCache,
  agentContextSpillFromCache,
  agentVersionCompatibility,
  changeAgentHook,
  detectAgentInstallation,
  readAgentHookStatus,
  runAgentHook,
  validateAgentExecutableStamp,
  writeAgentContextSnapshot,
  type AgentId,
  type AgentInstallation,
  type HostedContextTrust,
  type HostedTrustLoadOptions,
  loadHostedContextTrust,
} from "@openlimiter/adapters";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import packageJson from "../package.json" with { type: "json" };
import { homedir } from "node:os";
import path from "node:path";
import {
  PROVIDER_KEYS,
  STATUSLINE_KEYS,
  claudePollText,
  defaultConfig,
  initialize,
  isProviderKey,
  isStatuslineKey,
  migrateLegacyClaudePoll,
  readConfig,
  readStatuslineConfig,
  setClaudePoll,
  setProviderValue,
  updateConfig,
  setStatuslineValue,
  statuslineValueText,
  writeConfig,
  type StatuslineConfig,
  type StatuslineKey
} from "./config.js";
import {
  ACQUISITION_PROVENANCE,
  ANTIGRAVITY_STATUSLINE_PROVENANCE,
  GROK_STATUSLINE_PROVENANCE,
  INGEST_PROVENANCE,
  MANUAL_PROVENANCE,
  STATUSLINE_PROVENANCE,
  environmentWithLocalMarkers,
  parseAntigravityStatuslinePayload,
  antigravityStatuslineAccount,
  parseGrokStatuslinePayload,
  parseJsonText,
  persistSnapshots,
  clearStatuslineFailure,
  readStatuslineFailure,
  recordStatuslineFailure,
  type StatuslineFailureStage,
  readManualDocument,
  withProvenance
} from "./ingest.js";
import {
  UnavailableCredentialStore,
  type CredentialStore
} from "./credentials.js";
import {
  failureLine,
  failureLines,
  renderTable,
  supportsColor
} from "./render.js";
import {
  claudeWeeklyHint,
  detectTerminalColumns,
  isStatuslineHost,
  HOST_PROVIDER,
  STATUSLINE_HOSTS,
  renderPlainStatusline,
  renderStatuslineLayout,
  statuslineProviders,
  windowVisible,
  statuslineColor,
  statuslineUnicode,
  statuslineWide,
  statuslineWidth,
  type StatuslineHost
} from "./statusline.js";
import { parseStatuslineSession } from "./statusline-ingest.js";
import { readApiSpend } from "./api-spend.js";
import type { TerminalHostContext } from "./terminal.js";
import type { Launcher } from "./terminal-launcher.js";
import {
  cliLogoutRequest,
  createFetchHubTransport,
  hubConfigured,
  parseHubJson,
  type HubTransport
} from "./hub.js";
import { disabledProviders, readSyncConsent, recordSyncAttempt, runSync, setSyncConsent, syncIsDue } from "./hub-sync.js";
import {
  deleteSession,
  readSession,
  removeLegacySession,
  sessionMatches,
  SESSION_FILE_NAME,
  StorageDiagnosticError,
  applyWindowsOwnerOnlyAcl,
  writeSession,
  withSessionLock,
  type HubSession
} from "./session.js";
import {
  DeviceLoginError,
  LOGIN_TIMEOUT_MILLISECONDS,
  SystemDeviceLoginRunner,
  managedCodexHome,
  startCodexDeviceLogin,
  versionIsSupported as codexVersionIsSupported,
  type DeviceLoginFailure,
  type DeviceLoginRunner
} from "./codex-device-login.js";

export interface CliDependencies {
  environment: Readonly<Record<string, string | undefined>>;
  stateDirectory?: string;
  credentialStore: CredentialStore;
  /** Legacy injection is accepted for in process callers, but init never prompts. */
  promptForSecret?: () => Promise<string>;
  now: () => string;
  payloads: Readonly<Record<string, unknown>>;
  /**
   * Standard input reader.
   *
   * The library default supplies nothing. The executable injects the real
   * reader, which keeps every command deterministic when it is called in
   * process by a test or another tool.
   */
  readStandardInput: (signal?: AbortSignal) => Promise<string | null>;
  /**
   * Whether output may carry terminal colour.
   *
   * The meter bars and the failure lines use it to choose between escape
   * codes and plain ASCII, so a capture redirected into a file carries no
   * control characters at all.
   */
  colorOutput: boolean;
  /**
   * The real terminal width, or null when none can be found.
   *
   * The executable injects the detector; a library or test caller leaves it
   * out and the statusline falls back to its configured width.
   */
  terminalColumns?: () => number | null;
  homeDirectory: string;
  openLimiterScript: string;
  nodeExecutable: string;
  platform: NodeJS.Platform;
  detectedAgentInstallations: Readonly<Partial<Record<AgentId, AgentInstallation | null>>>;
  launcherTimeoutMilliseconds?: number;
  hostedContextTrust?: HostedContextTrust;
  hostedContextPublicKeys?: HostedTrustLoadOptions["pinnedPublicKeys"];
  hostedTrustConfigRoot?: string;
  /**
   * How the Windows owner and permissions of the trust file are read.
   *
   * The library default asks the operating system. A test injects a recorded
   * answer instead, so a hostile ownership case can be proved without touching
   * the security of a real file.
   */
  hostedTrustWindowsSecurity?: HostedTrustLoadOptions["windowsSecurity"];
  /**
   * How acquisition requests leave this machine.
   *
   * Injected everywhere, so a test proves the whole path against recorded
   * responses and never opens a socket. The library default is the runtime's
   * own fetch behind the closed endpoint table in the core package.
   */
  acquisitionTransport: AcquisitionTransport;
  /**
   * How a refresh is started behind a render.
   *
   * The child outlives this process on purpose: a status line has to return in
   * milliseconds and a round of provider requests does not fit in that.
   */
  spawnDetached: DetachedSpawn;
  /**
   * How the Windows Credential Manager is asked for one entry.
   *
   * This remains injectable so terminal shell discovery never touches a real
   * user profile in tests.
   */
  windowsCredentialRunner?: CredentialCommandRunner;
  /**
   * Interactive prompt choice helper.
   */
  promptChoice?: (question: string) => Promise<string>;
  /** True only when both terminal input and output can answer a question. */
  interactive?: boolean;
  /**
   * How a hub request leaves this machine.
   *
   * Injected everywhere, exactly like `acquisitionTransport`, so a test proves
   * the whole sign in and sync path against recorded responses and never opens
   * a socket. The library default throws, and the real executable injects the
   * runtime's own fetch behind the closed endpoint table in `hub.ts`.
   */
  hubTransport: HubTransport;
  /**
   * Open a URL in the person's browser. Used only when `--open` is passed to
   * `login`, since the code and address are always printed either way.
   */
  openBrowser: (url: string) => void;
  /** An injectable delay, so a poll loop never makes a test wait in real time. */
  sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Progress a long running command wants seen before it returns.
   *
   * `login`, `sync` and `setup` can run for minutes at a time, and a person
   * watching a blank terminal for three minutes while a device code sits
   * unprinted is the whole flow failing in a way no exit code explains. This
   * is separate from the command's own `CliResult`, which still carries a
   * final one line summary once the command actually finishes.
   */
  emit: (line: string) => void;
  /** Set when Ctrl C should end a poll loop rather than the whole process. */
  interruptSignal?: AbortSignal;
  /**
   * How an owner only ACL is applied to the session file on Windows.
   *
   * Best effort and independent of `windowsCredentialRunner`: this one writes
   * an ACL rather than reading a credential, but the shape of "run this helper
   * with these arguments" is the same, so the two share a type.
   */
  windowsAclRunner?: CredentialCommandRunner;
  /**
   * How the Codex device sign in child process is started, keyed by the
   * executable this machine detected.
   *
   * The library default never spawns anything: it answers every login attempt
   * with a closed `spawn` failure, so a test or another tool that calls
   * `runCli` in process starts no child unless it asked for one.
   */
  codexDeviceLoginRunnerFactory: (executable: string) => DeviceLoginRunner;
}

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Exit codes. Enumerated so a script can tell these cases apart. */
export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
export const EXIT_NO_DATA = 3;

function defaults(): CliDependencies {
  return {
    environment: process.env,
    credentialStore: new UnavailableCredentialStore(),
    now: () => new Date().toISOString(),
    payloads: {},
    readStandardInput: async () => null,
    colorOutput: supportsColor(process.env, process.stdout.isTTY === true),
    homeDirectory: homedir(),
    openLimiterScript: process.argv[1] ?? "",
    nodeExecutable: process.execPath,
    platform: process.platform,
    detectedAgentInstallations: {},
    /*
     * The library defaults reach nothing outside this process, exactly as the
     * standard input reader above does. The executable injects the real
     * transport, the real spawner and the real credential helper, so a test or
     * another tool that calls runCli in process opens no socket, starts no
     * child and runs no shell unless it asked for one.
     */
    acquisitionTransport: async () => {
      throw new Error("No acquisition transport was injected");
    },
    spawnDetached: () => undefined,
    promptChoice: async () => "",
    interactive: false,
    hubTransport: async () => {
      throw new Error("No hub transport was injected");
    },
    openBrowser: () => undefined,
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    emit: () => undefined,
    codexDeviceLoginRunnerFactory: () => ({
      start: async () => {
        throw new DeviceLoginError("spawn");
      }
    })
  };
}

/** The line separator every multi line report in this file joins on. */
const NEWLINE = "\n";

/**
 * The dependencies that actually reach the world, built once for the executable.
 *
 * Exported rather than inlined in the executable because the executable has two
 * entry paths, the ordinary one and the wrapped status line, and the wrapped one
 * used to build its own smaller set. A wrapped status line therefore rendered
 * bars forever and never started the refresh that keeps them true, which is the
 * one configuration a person following the install instructions ends up with.
 * One factory, both paths, and a test can assert what is in it.
 */
/**
 * Run one helper executable with arguments and a timeout, and hand back its
 * standard output or a plain failure.
 *
 * Shared by two dependencies that otherwise have nothing to do with each
 * other: reading one Windows Credential Manager entry, and applying an owner
 * only ACL to the session file. Both are "run this helper, get its stdout or
 * nothing back", so both get the same runner rather than two copies of the
 * same `execFile` wrapper.
 */
const execFileRunner: CredentialCommandRunner = async (
  executable,
  helperArguments,
  timeoutMilliseconds
) =>
  await new Promise((resolve) => {
    execFile(
      executable,
      [...helperArguments],
      (() => {
        if (!executable.toLowerCase().endsWith("powershell.exe")) {
          return {
            cwd: trustedHelperWorkingDirectory(process.platform, process.env),
            timeout: timeoutMilliseconds,
            maxBuffer: 262_144,
            windowsHide: true
          };
        }
        const environment: NodeJS.ProcessEnv = { ...process.env };
        /* Windows environment names ignore case, but a copied process.env keeps
           the inherited spelling (PSMODULEPATH, Psmodulepath...); drop every
           variant so the child sees exactly one module path. */
        for (const key of Object.keys(environment)) {
          if (key.toLowerCase() === "psmodulepath") delete environment[key];
        }
        environment["PSModulePath"] = path.win32.join(
          process.env["SystemRoot"] ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "Modules"
        );
        return {
          cwd: trustedHelperWorkingDirectory(process.platform, environment),
          timeout: timeoutMilliseconds,
          maxBuffer: 262_144,
          windowsHide: true,
          env: environment
        };
      })(),
      (error, stdout) => {
        resolve(error === null ? { ok: true, stdout } : { ok: false });
      }
    );
  });

export interface BrowserOpenInvocation {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly cwd: string;
}

/** Build a direct browser opener invocation without a command shell. */
export function browserOpenInvocation(
  url: string,
  platform: NodeJS.Platform,
  environment: Readonly<Record<string, string | undefined>> = process.env
): BrowserOpenInvocation | null {
  if (url.length > 2_048) return null;
  try {
    if (new URL(url).protocol !== "https:") return null;
  } catch {
    return null;
  }
  if (platform === "win32") {
    return {
      executable: windowsSystemTool("rundll32.exe", environment),
      arguments: ["url.dll,FileProtocolHandler", url],
      cwd: trustedHelperWorkingDirectory(platform, environment)
    };
  }
  return platform === "darwin"
    ? {
        executable: "open",
        arguments: [url],
        cwd: trustedHelperWorkingDirectory(platform, environment)
      }
    : {
        executable: "xdg-open",
        arguments: [url],
        cwd: trustedHelperWorkingDirectory(platform, environment)
      };
}

/** Open a URL in the person's browser, best effort and never awaited. */
function openBrowserPlatform(url: string, platform: NodeJS.Platform): void {
  const invocation = browserOpenInvocation(url, platform);
  if (invocation === null) return;
  try {
    const child = spawn(invocation.executable, [...invocation.arguments], {
      cwd: invocation.cwd,
      stdio: "ignore",
      detached: true,
      shell: false
    });
    child.once("error", () => undefined);
    child.unref();
  } catch {
    /* The code and the address are already printed, which is enough on its
       own to sign in from. Opening a tab is a convenience, not the path. */
  }
}

export function runtimeDependencies(): Pick<
  CliDependencies,
  | "acquisitionTransport"
  | "spawnDetached"
  | "windowsCredentialRunner"
  | "hubTransport"
  | "openBrowser"
  | "emit"
  | "windowsAclRunner"
  | "codexDeviceLoginRunnerFactory"
  | "terminalColumns"
> {
  return {
    terminalColumns: () => detectTerminalColumns(),
    acquisitionTransport: createFetchTransport(),
    spawnDetached: (executable, argumentsList, options) => {
      const child = spawn(executable, [...argumentsList], {
        cwd: options.cwd,
        detached: true,
        stdio: "ignore",
        windowsHide: true
      });
      /*
       * A detached spawn reports a missing executable asynchronously, long
       * after this function returned and usually after the render has already
       * been printed. Without this listener that arrives as an unhandled error
       * event and takes the host process down with it, which for a status line
       * means taking down somebody's terminal prompt.
       */
      child.once("error", () => {
        options.onError?.();
      });
      /* Unreferenced so this process can exit while the refresh continues. */
      child.unref();
    },
    windowsCredentialRunner: execFileRunner,
    windowsAclRunner: execFileRunner,
    hubTransport: createFetchHubTransport(),
    openBrowser: (url) => openBrowserPlatform(url, process.platform),
    emit: (line) => {
      process.stdout.write(line + "\n");
    },
    codexDeviceLoginRunnerFactory: (executable) => new SystemDeviceLoginRunner(executable, process.platform)
  };
}

function succeed(stdout: string): CliResult {
  return { exitCode: EXIT_OK, stdout, stderr: "" };
}

async function resolvedHostedTrust(
  dependencies: CliDependencies,
  now: string,
  signal?: AbortSignal
): Promise<HostedContextTrust | undefined> {
  if (dependencies.hostedContextTrust !== undefined) {
    return dependencies.hostedContextTrust;
  }
  return await loadHostedContextTrust({
    homeDirectory: dependencies.homeDirectory,
    platform: dependencies.platform,
    now,
    ...(signal === undefined ? {} : { signal }),
    ...(dependencies.hostedContextPublicKeys === undefined
      ? {}
      : { pinnedPublicKeys: dependencies.hostedContextPublicKeys }),
    ...(dependencies.hostedTrustConfigRoot === undefined
      ? {}
      : { trustedPlatformConfigRoot: dependencies.hostedTrustConfigRoot }),
    ...(dependencies.hostedTrustWindowsSecurity === undefined
      ? {}
      : { windowsSecurity: dependencies.hostedTrustWindowsSecurity })
  });
}

function fail(exitCode: number, message: string, stdout = ""): CliResult {
  return { exitCode, stdout, stderr: message };
}

/** Fold red failure lines onto the end of a block of output. */
function withFailures(
  body: string,
  failures: readonly ProviderFailure[],
  color: boolean
): string {
  if (failures.length === 0) return body;
  return [body, ...failureLines(dedupeFailures(failures), color)].join("\n");
}

async function cachedSnapshots(directory?: string): Promise<Snapshot[]> {
  const cached = await readSnapshotCache(directory);
  return cached.ok ? cached.snapshots : [];
}

function flagValue(
  argumentsList: readonly string[],
  flag: string
): string | undefined {
  const index = argumentsList.indexOf(flag);
  return index < 0 ? undefined : argumentsList[index + 1];
}

export interface RefreshResult {
  snapshots: Snapshot[];
  /** Only genuine failures. A connector offered nothing is not one. */
  failures: readonly ProviderFailure[];
}

/**
 * Collect meters from every connector.
 *
 * Payloads stay caller supplied. The one local source this command reads on its
 * own is the manual document in the state directory, which is the documented
 * way to feed a provider that has no interface at all.
 *
 * A connector that was handed nothing is not a failure and is never reported as
 * one: nothing was offered, so nothing could fail. A connector that was handed
 * something and refused it is a failure, and so is a meter that a connector
 * recognised and the normalizer then threw out. Those two are the only things
 * the human surfaces ever claim went wrong, because they are the only two this
 * code can actually tell apart.
 */
async function refresh(dependencies: CliDependencies): Promise<RefreshResult> {
  const supplied = dependencies.payloads["manual"];
  const manual = supplied === undefined
    ? await readManualDocument(dependencies.stateDirectory)
    : supplied;
  /*
   * The manual connector is the only one this command reads from disk on its
   * own, so it is the only one whose provenance is the document. Everything
   * else here was handed in by a caller, which is an import by any other name.
   */
  const manualFromDisk = supplied === undefined;
  const environment = await environmentWithLocalMarkers(
    dependencies.environment,
    dependencies.stateDirectory
  );
  const raw: RawMeter[] = [];
  const failures: ProviderFailure[] = [];
  for (const connector of connectors) {
    const payload = connector.id === "manual"
      ? manual
      : dependencies.payloads[connector.id];
    const result = await connector.read({ payload, now: dependencies.now(), environment });
    if (result.ok) {
      const provenance = connector.id === "manual" && manualFromDisk
        ? MANUAL_PROVENANCE
        : INGEST_PROVENANCE;
      raw.push(...withProvenance(result.meters, provenance));
      continue;
    }
    if (payload === undefined) continue;
    failures.push({
      provider: connector.id.toUpperCase() as ProviderCode,
      category: failureFromConnectorReason(result.reason)
    });
  }
  const report = normalizeMetersReport(raw);
  for (const provider of report.rejected) {
    failures.push({ provider, category: "VALIDATION_REJECTED" });
  }
  if (report.snapshots.length === 0) return { snapshots: [], failures };
  const persisted = await persistSnapshots(
    report.snapshots,
    dependencies.stateDirectory,
    dependencies.now(),
    manualFromDisk ? manual : undefined
  );
  return { snapshots: persisted.merged, failures };
}

/* ---------------------------------------------------------- acquisition */

/**
 * How a terminal with no desktop app gets fresh bars.
 *
 * Everything below is wiring, and only wiring. Credential discovery, the closed
 * endpoint table, the cadence, the backoff and the lock all live in the core
 * package, and the parsers all live in the connector package; this is the one
 * place that knows both exist. That separation is why a test can prove a whole
 * round without a socket and without a real login.
 */

/**
 * The specifications this machine will run, wired to the real parsers.
 *
 * Claude is here whatever the switch says, because a row that is off still owes
 * a person the sentence explaining why its bar is older than the rest. Every
 * other provider is unconditional: a provider with no local login simply
 * reports that it has none.
 */
export function acquisitionSpecs(claudePoll: boolean): AcquisitionSpec[] {
  return [
    claudeSpec({
      parse: parseClaudePayload,
      complete: claudeWeeklySetComplete,
      enabled: claudePoll
    }),
    codexSpec(parseCodexPayload),
    cursorSpec(parseCursorPayload),
    geminiCliSpec(parseGeminiCliPayload),
    grokSpec(parseGrokPayload),
    kimiSpec(parseKimiPayload),
    openrouterSpec(parseOpenrouterPayload)
  ];
}

/**
 * Where each provider's credential is read from.
 *
 * Six of them belong to a vendor's own client and are read off disk, unchanged,
 * by the core. OpenRouter is the exception and always was: its key is one a
 * person typed into this tool, so it lives in the operating system credential
 * store under this product's own name and is read from there.
 */
function credentialReader(
  dependencies: CliDependencies
): (provider: AcquisitionProvider) => Promise<CredentialResult> {
  const runner = dependencies.windowsCredentialRunner;
  return async (provider) => {
    if (provider === "OPENROUTER") {
      let secret: string | null;
      try {
        secret = await dependencies.credentialStore.get("openlimiter", "openrouter");
      } catch {
        return { ok: false, reason: "unreadable" };
      }
      /*
       * The environment is the second place, and today it is the only one that
       * works in a published build: this package ships no credential store
       * driver, so the store above always answers nothing until one is wired.
       * A terminal person therefore has one documented way to supply the key,
       * and it is the same variable a shell profile already knows how to keep.
       */
      if (secret === null || secret === "") {
        secret = [dependencies.environment["OPENLIMITER_OPENROUTER_KEY"],
          dependencies.environment["OPENROUTER_API_KEY"]].find((value) => value !== undefined && value !== "") ?? null;
      }
      return secret === null || secret === ""
        ? { ok: false, reason: "absent" }
        : {
            ok: true,
            credential: {
              secret,
              accountId: null,
              expiresAtMilliseconds: null,
              origin: "user_key"
            }
          };
    }
    const result = await readAcquisitionCredential(provider, {
      ...(dependencies.stateDirectory === undefined ? {} : { stateDirectory: dependencies.stateDirectory }),
      platform: dependencies.platform,
      environment: dependencies.environment,
      homeDirectory: dependencies.homeDirectory,
      now: dependencies.now(),
      ...(runner === undefined || dependencies.platform !== "win32"
        ? {}
        : {
            readWindowsCredential: async (target) =>
              await readWindowsCredentialWith(target, { runCommand: runner })
          })
    });
    if (provider !== "CODEX" || !result.ok) return result;
    const installation = Object.prototype.hasOwnProperty.call(
      dependencies.detectedAgentInstallations,
      "codex"
    )
      ? dependencies.detectedAgentInstallations.codex ?? null
      : await detectAgentInstallation("codex", {
          environment: dependencies.environment,
          platform: dependencies.platform,
          runCommand: async (executable, argumentsList, timeoutMilliseconds) => {
            const command = await execFileRunner(executable, argumentsList, timeoutMilliseconds);
            return command.ok
              ? { ok: true, stdout: command.stdout, stderr: "" }
              : command;
          }
        });
    if (installation === null) return { ok: false, reason: "absent" };
    return {
      ok: true,
      credential: { ...result.credential, executable: installation.executable }
    };
  };
}

/**
 * What is written onto every acquired reading before it is validated.
 *
 * Two facts, both about this process rather than about the provider: the
 * reading arrived over the network just now, and this command is what wrote it.
 * The second is what stops two refreshers on one machine from both polling.
 */
function acquisitionStamp(
  meters: readonly RawMeter[],
  credential: AcquiredCredential
): RawMeter[] {
  void credential;
  return withProvenance(meters, ACQUISITION_PROVENANCE).map(
    (meter) => ({ ...meter, writer: "cli" as const })
  );
}

/**
 * What doctor can say about one provider without asking the provider anything.
 *
 * Doctor never touches the network, so this reads three local things and stops:
 * whether a credential exists, what the schedule says, and whether the cache
 * already holds a fresh row for this provider. That is enough to tell apart the
 * four states a person cares about, which are "not set up here", "waiting out a
 * backoff", "set up and current" and "set up and something is wrong".
 */
function acquisitionStatusRow(
  spec: AcquisitionSpec,
  schedule: AcquisitionSchedule,
  credential: CredentialResult | null,
  snapshots: readonly Snapshot[],
  now: string
): AcquisitionRow {
  const entry = schedule[spec.provider];
  const nextAttemptAt = entry?.nextAttemptAt ?? null;
  /* The same sentence the round itself printed. A provider that says something
     better than the shared vocabulary must say it in both places, or doctor
     quietly contradicts the command a person just ran. */
  const sentence = (outcome: NonNullable<typeof entry>["outcome"]): string =>
    spec.outcomeSentence?.[outcome] ?? ACQUISITION_OUTCOME_SENTENCE[outcome];
  if (credential === null) {
    return {
      provider: spec.provider,
      detected: false,
      status: "off",
      reason: spec.disabledReason ?? null,
      nextAttemptAt: null,
      disclosure: spec.disclosure
    };
  }
  if (!credential.ok) {
    const absent = credential.reason === "absent";
    return {
      provider: spec.provider,
      detected: !absent,
      status: absent ? "not_detected" : "stale",
      reason: CREDENTIAL_FAILURE_SENTENCE[credential.reason],
      nextAttemptAt,
      disclosure: spec.disclosure
    };
  }
  const held = credential.credential;
  const accountId = spec.accountIdFor?.(held) ?? null;
  const disclosure = spec.disclosureFor?.(held) ?? spec.disclosure;
  const identity = {
    provider: spec.provider,
    ...(accountId === null ? {} : { accountId }),
    detected: true,
    disclosure
  };
  if (!isProviderDue(entry, now)) {
    return {
      ...identity,
      status: "waiting",
      reason: entry === undefined ? null : sentence(entry.outcome),
      nextAttemptAt
    };
  }
  const fresh = snapshots.some(
    (snapshot) => snapshot.provider === spec.provider &&
      freshness(snapshot.observedAt, snapshot.expiresAt, now) === "fresh"
  );
  return {
    ...identity,
    status: fresh ? "read" : "stale",
    reason: fresh
      ? null
      : entry === undefined
        ? "this provider has not been read yet on this machine"
        : sentence(entry.outcome),
    nextAttemptAt
  };
}

/** What each status line write failure means, in words with no dashes. */
const STATUSLINE_FAILURE_SENTENCE: Readonly<Record<StatuslineFailureStage, string>> = {
  ingest: "the last status line payload could not be read",
  cache_write: "the last status line reading could not be saved to the cache",
  agent_context: "the last status line reading was saved, the agent context file could not be written"
};

async function doctorTables(
  dependencies: CliDependencies,
  snapshots: readonly Snapshot[],
  environment: Readonly<Record<string, string | undefined>>
): Promise<string> {
  const claudePoll = await readClaudePoll(dependencies.stateDirectory);
  const schedule = await readAcquisitionSchedule(dependencies.stateDirectory);
  const readCredential = credentialReader(dependencies);
  const checks = [];
  for (const spec of acquisitionSpecs(claudePoll)) {
    const credential = spec.enabled === false ? null : await readCredential(spec.credentialProvider);
    checks.push({ spec, credential });
  }
  const failedAt = await readRefreshSpawnFailure(dependencies.stateDirectory);
  const statusline = await readStatuslineFailure(dependencies.stateDirectory);
  const now = dependencies.now();
  const rows = checks.map(({ spec, credential }) =>
    acquisitionLine(acquisitionStatusRow(spec, schedule, credential, snapshots, now), snapshots));
  if (failedAt !== null) {
    rows.push("REFRESH SPAWN FAILED " + failedAt +
      " the background refresh could not be started on this machine");
  }
  if (statusline !== null) {
    rows.push(["STATUSLINE WRITE FAILED", statusline.at, statusline.stage, statusline.errorClass,
      STATUSLINE_FAILURE_SENTENCE[statusline.stage]].join(" "));
  }
  return [doctorRows(snapshots, environment, now), ACQUISITION_HEADER, ...rows].join(NEWLINE);
}

/** One row of the refresh report, in the space separated grammar doctor uses. */
function acquisitionLine(
  row: AcquisitionRow,
  _snapshots: readonly Snapshot[] = []
): string {
  const note = row.reason ?? row.disclosure ?? "";
  return [
    row.provider.toLowerCase(),
    row.detected ? "yes" : "no",
    row.status,
    row.nextAttemptAt ?? "NONE",
    note
  ].join(" ").trimEnd();
}

const ACQUISITION_HEADER = "PROVIDER DETECTED STATUS NEXT NOTE";

/**
 * Run one round of acquisition and fold what it found into the cache.
 *
 * The refresh lock serializes CLI rounds. The runner takes the shared machine
 * lease for each provider before acquisition and persists its retry deadline
 * before releasing ownership.
 *
 * Successful reads replace observations. Expiry and rate limits record
 * availability while preserving the original observation time.
 */
async function refreshCommand(dependencies: CliDependencies): Promise<CliResult> {
  const lock = await acquireRefreshLock(dependencies.stateDirectory);
  if (!lock.ok) {
    if (lock.reason === "unavailable") return fail(EXIT_FAILURE, "openlimiter refresh: the refresh did not complete.");
    return succeed([
      ACQUISITION_HEADER,
      "SKIPPED another refresh is already running on this machine"
    ].join(NEWLINE));
  }
  try {
    const claudePoll = await readClaudePoll(dependencies.stateDirectory);
    const settled = await readSnapshotCache(dependencies.stateDirectory, claudePoll);
    const now = dependencies.now();
    /* No desktop row stands this tool down for Claude: the shared lease and its
       persisted deadline, which both processes honour, decide who asks and
       when, so a desktop that exited is taken over at its deadline. */
    const specs = acquisitionSpecs(claudePoll).filter((spec) => spec.provider === "CLAUDE" || !desktopHoldsCache(
      settled.ok ? settled.snapshots.filter((row) => row.provider === spec.provider) : [], now
    ));
    if (specs.length === 0) {
      const notices = await triggerSyncAfterRefresh(dependencies);
      return succeed([
        ACQUISITION_HEADER,
        "SKIPPED the desktop app refreshed this cache inside the last interval",
        ...notices
      ].join(NEWLINE));
    }
    /* A round that got this far is proof a refresh can start on this machine. */
    await clearRefreshSpawnFailure(dependencies.stateDirectory);
    const schedule = await readAcquisitionSchedule(dependencies.stateDirectory);
    /*
     * Each provider's report is written while that provider's shared lease is
     * still held (hotfix 2.1.5 round 2 fix 3): written after the round, a
     * Claude read slowed by the providers after it could land after the
     * desktop's next read and bring back a weekly that read removed.
     *
     * Ownership of the refresh lock is checked before every write, not once
     * at the start. A round can outlive its lock if this machine was suspended
     * mid refresh, and a round that lost its lock must not write over the
     * round that took it.
     *
     * Native payloads can arrive during acquisition. `mergeAcquiredSnapshots`
     * arbitrates observations per row,
     * inside the cache lock both processes do share, keeping whichever row is
     * newer and leaving a tie with the row already there.
     */
    let lostLock = false;
    const persist = async (report: CollectionReport): Promise<void> => {
      // A lock that cannot be checked is treated as lost: nothing is written.
      if (lostLock || !(await lock.stillOwned().catch(() => false))) {
        lostLock = true;
        return;
      }
      if (!report.ok) return;
      try {
        await persistAcquiredReport(report, dependencies.stateDirectory, dependencies.now());
      } catch {
        /* One provider's write failing is that provider's problem. The rest of
           the round still has readings worth keeping. */
      }
    };
    const result = await runAcquisition(specs, {
      stateDirectory: dependencies.stateDirectory ?? resolveStateDirectory(),
      clock: () => Date.parse(dependencies.now()),
      transport: dependencies.acquisitionTransport,
      now: dependencies.now(),
      schedule,
      readCredential: credentialReader(dependencies),
      stamp: acquisitionStamp,
      persist
    });
    if (lostLock || !(await lock.stillOwned())) {
      return succeed([
        ACQUISITION_HEADER,
        "SKIPPED this refresh lost its lock before it could write"
      ].join(NEWLINE));
    }
    await writeAcquisitionSchedule(result.schedule, dependencies.stateDirectory);
    const merged = await cachedSnapshots(dependencies.stateDirectory);
    await writeAgentContextSnapshot(
      merged,
      dependencies.stateDirectory,
      dependencies.now(),
      PROVIDER_CODES
    ).catch(() => undefined);
    /*
     * A sync after a successful refresh, when a session exists. This round
     * already runs off the status line's own path (`startRefreshBehind` spawns
     * it detached and never waits), so nothing here can add to a render.
     */
    const notices = await triggerSyncAfterRefresh(dependencies);
    return succeed([
      ACQUISITION_HEADER,
      ...result.rows.map((row) => acquisitionLine(row, merged)),
      ...notices
    ].join(NEWLINE));
  } catch {
    return fail(EXIT_FAILURE, "openlimiter refresh: the refresh did not complete.");
  } finally {
    await lock.release();
  }
}

/**
 * Start a refresh behind a render, when one is worth starting.
 *
 * Every failure here is swallowed on purpose. This is called from a status line
 * and from a snapshot, and neither of them may fail because a refresh could not
 * be started: the bars this render already has are still true.
 */
async function startRefreshBehind(
  dependencies: CliDependencies,
  snapshots: readonly Snapshot[],
  selected?: boolean
): Promise<void> {
  try {
    const directory = dependencies.stateDirectory ?? resolveStateDirectory();
    const syncDue = await readSession(directory) !== null && await syncIsDue(directory, dependencies.now());
    const claudePoll = selected ?? await readClaudePoll(directory);
    await spawnDetachedRefresh({
      snapshots: syncDue ? [] : snapshots,
      now: dependencies.now(),
      claudePoll,
      ...(dependencies.stateDirectory === undefined
        ? {}
        : { stateDirectory: dependencies.stateDirectory }),
      nodeExecutable: dependencies.nodeExecutable,
      openLimiterScript: dependencies.openLimiterScript,
      spawn: dependencies.spawnDetached
    });
  } catch {
    /* Nothing to report and nothing a person could do about it. */
  }
}

function demoSnapshots(now: string): Snapshot[] {
  const raw = [
    ...(parseClaudePayload(claudeFixture(now), now) ?? []),
    ...(parseOpenrouterPayload(openrouterFixture(), now) ?? []),
    ...(parseCodexPayload(codexFixture(now), now) ?? []),
    ...(parseGrokPayload(grokFixture(now), now) ?? []),
    ...(parseKimiPayload(kimiFixture(now), now) ?? []),
    ...(parseAntigravityPayload(antigravityFixture(now), now) ?? []),
    ...(parseOpencodePayload(opencodeFixture(now), now) ?? []),
    ...(parseManualPayload(manualFixture(now), now) ?? [])
  ];
  return normalizeMeters(withProvenance(raw, INGEST_PROVENANCE));
}

function doctorRows(
  snapshots: readonly Snapshot[],
  environment: Readonly<Record<string, string | undefined>>,
  now: string
): string {
  /*
   * PAYLOAD, not DETECTED. This column has always meant "a payload for this
   * connector was pushed into this process", which is a different question from
   * the acquisition table's "a login for this provider exists on this machine",
   * and the two answered differently for the same provider under the same word.
   * One of them had to be renamed and this is the one whose word was wrong.
   */
  const lines = ["CONNECTOR PAYLOAD FRESHNESS DRIFT"];
  for (const connector of connectors) {
    const provider = connector.id.toUpperCase() as ProviderCode;
    const states = snapshots
      .filter((snapshot) => snapshot.provider === provider)
      .map((snapshot) => freshness(snapshot.observedAt, snapshot.expiresAt, now));
    const state = states.includes("fresh")
      ? "fresh"
      : states.includes("stale")
        ? "stale"
        : "unknown";
    lines.push([
      connector.id,
      connector.detect(environment) ? "yes" : "no",
      state,
      "UNVERIFIED"
    ].join(" "));
  }
  return lines.join("\n");
}

const help = [
  "openlimiter",
  "openlimiter --version | -v | version",
  "openlimiter setup",
  "openlimiter login [--open]",
  "openlimiter logout",
  "openlimiter whoami",
  "openlimiter sync [on|off]",
  "openlimiter init",
  "openlimiter snapshot [--refresh]",
  "openlimiter statusline [--host claude|antigravity|grok|codex|shell]",
  "openlimiter terminal [--yes] [--host <id>] [--wrap]",
  "openlimiter terminal status",
  "openlimiter terminal install <host> [--wrap]",
  "openlimiter terminal uninstall <host|all>",
  "openlimiter terminal show <segment|provider|window ...>",
  "openlimiter terminal hide <segment|provider|window ...>",
  "openlimiter refresh",
  "openlimiter hook [--dry-run]",
  "openlimiter hooks install <agent>",
  "openlimiter hooks uninstall <agent>",
  "openlimiter hooks status <agent>",
  "openlimiter hooks repair <agent>",
  "openlimiter status --agent-context",
  "openlimiter ingest [--provider <id>] [--payload <json>]",
  "openlimiter config get statusline[.<key>]",
  "openlimiter config set statusline.<key> <value>",
  "openlimiter config get providers[.<key>]",
  "openlimiter config set providers.<key> <value>",
  "openlimiter doctor",
  "openlimiter demo",
  "openlimiter export",
  "",
  "statusline keys: " + STATUSLINE_KEYS.join(", ") + ".",
  "providers keys: " + PROVIDER_KEYS.join(", ") + ".",
  "terminal hosts: " + STATUSLINE_HOSTS.join(", ") + ".",
  "statusline and ingest read JSON from standard input when it is piped in.",
  "openlimiter with no arguments runs setup: sign in, connect, show bars in.",
  "login opens the device code sign in; sync uploads one round to the hub when",
  "signed in with sync on. Refresh also syncs unless you run openlimiter sync off.",
  "refresh reads the logins your provider tools already stored on this machine",
  "and asks each provider for its own usage, at most once every 15 minutes, or",
  "about every 5 minutes for the Claude usage request once it is on. It stands",
  "down while the desktop app is running. statusline and snapshot start it in",
  "the background when the cache is older than a minute.",
  "Exit codes: 0 success, 1 failure, 2 usage, 3 no bounded quota data."
].join("\n");

/**
 * Keep only this call's input in memory. Even a diagnostic write has to
 * wait until the host has its line.
 *
 * Which parser runs, and which provenance the reading is stamped with, are
 * decided by the host. Codex names no scripting interface at all (its status
 * line draws only its own built in items) and shell prompts read the cache
 * only, so neither ever hands this anything to parse.
 */
async function ingestStandardInput(
  dependencies: CliDependencies,
  host: StatuslineHost,
  pollOn: boolean
): Promise<{ incoming: Snapshot[]; payload?: unknown; now: string; error?: unknown }> {
  if (host === "codex" || host === "shell") return { incoming: [], now: dependencies.now() };
  try {
    const pollOnly = host === "claude" && pollOn;
    const accountIdBeforePayload = host === "antigravity" || pollOnly ? null : await captureStatuslineAccount(host === "grok" ? "GROK" : "CLAUDE", {
      environment: dependencies.environment, homeDirectory: dependencies.homeDirectory, platform: dependencies.platform,
      ...(dependencies.stateDirectory ? { stateDirectory: dependencies.stateDirectory } : {}), now: dependencies.now()
    });
    const document = parseJsonText(await dependencies.readStandardInput());
    const now = dependencies.now();
    if (!document.ok) return { incoming: [], now };
    if (pollOnly) return { incoming: [], payload: document.value, now };
    const accountId = host === "antigravity"
      ? antigravityStatuslineAccount(document.value)
      : accountIdBeforePayload;
    const meters = host === "antigravity"
      ? parseAntigravityStatuslinePayload(document.value, now)
      : host === "grok"
        ? parseGrokStatuslinePayload(document.value, now)
        : parseClaudePayload(document.value, now);
    const provenance = host === "antigravity"
      ? ANTIGRAVITY_STATUSLINE_PROVENANCE
      : host === "grok"
        ? GROK_STATUSLINE_PROVENANCE
        : STATUSLINE_PROVENANCE;
    /* The host wrote this to our standard input in this session. It is a live
       reading, and it says so. */
    const incoming = normalizeMeters(withProvenance(meters ?? [], provenance).map(meter => ({ ...meter, ...(accountId ? { accountId } : {}) })));
    if (incoming.length === 0) {
      /* Antigravity buckets this build cannot read look, on every surface,
         like a closed Antigravity CLI: the bars only age. Include rows lost
         during normalisation. Doctor is told the payload drifted, the cache
         keeps its last reading, and the next readable payload clears it. */
      const quota = host === "antigravity" ? (document.value as { quota?: unknown } | null)?.quota : undefined;
      if (typeof quota === "object" && quota !== null && !Array.isArray(quota) && Object.keys(quota).length > 0) {
        return { incoming, payload: document.value, now, error: Object.assign(new Error(), { name: "SchemaDriftError" }) };
      }
    }
    return { incoming, payload: document.value, now };
  } catch (error) {
    return { incoming: [], now: dependencies.now(), error };
  }
}

async function initCommand(dependencies: CliDependencies): Promise<CliResult> {
  const environment = await environmentWithLocalMarkers(
    dependencies.environment,
    dependencies.stateDirectory
  );
  try {
    const result = await initialize(
      environment,
      dependencies.credentialStore,
      dependencies.stateDirectory
    );
    const detected = result.config.connectors
      .filter((connector) => connector.detected)
      .map((connector) => connector.id)
      .join(",");
    const openrouterNotice = environment["OPENLIMITER_OPENROUTER_KEY"] !== undefined &&
      !result.credentialStored
      ? " OpenRouter: set OPENLIMITER_OPENROUTER_KEY in your shell for the key allowance cell, or add the key in the desktop app."
      : "";
    return succeed(
      "Configuration saved. Detected: " + (detected === "" ? "none" : detected) + openrouterNotice
    );
  } catch {
    return fail(EXIT_FAILURE, "openlimiter init: configuration could not be written.");
  }
}

async function snapshotCommand(
  dependencies: CliDependencies,
  argumentsList: readonly string[]
): Promise<CliResult> {
  let failures: readonly ProviderFailure[] = [];
  if (argumentsList.includes("--refresh")) {
    try {
      failures = (await refresh(dependencies)).failures;
    } catch {
      return fail(EXIT_FAILURE, "openlimiter snapshot: the cache could not be written.");
    }
  }
  const cached = await readSnapshotCache(dependencies.stateDirectory);
  if (!cached.ok && cached.reason !== "missing") {
    await writeAgentContextSnapshot(
      [],
      dependencies.stateDirectory,
      dependencies.now(),
      PROVIDER_CODES
    ).catch(() => undefined);
    return fail(EXIT_FAILURE, "openlimiter snapshot: quota state could not be read.");
  }
  const snapshots = cached.ok ? cached.snapshots : [];
  if (argumentsList.includes("--refresh")) {
    await startRefreshBehind(dependencies, snapshots);
  }
  try {
    await writeAgentContextSnapshot(
      snapshots,
      dependencies.stateDirectory,
      dependencies.now(),
      PROVIDER_CODES
    );
  } catch {
    return fail(EXIT_FAILURE, "openlimiter snapshot: agent context could not be written.");
  }
  const stdout = withFailures(
    renderTable(snapshots, dependencies.now(), dependencies.colorOutput),
    failures,
    dependencies.colorOutput
  );
  return snapshots.length === 0
    ? fail(
        EXIT_NO_DATA,
        "openlimiter snapshot: no bounded quota data is available.",
        stdout
      )
    : succeed(stdout);
}

async function exportCommand(dependencies: CliDependencies): Promise<CliResult> {
  const cached = await readSnapshotCache(dependencies.stateDirectory);
  if (!cached.ok && cached.reason !== "missing") {
    return fail(EXIT_FAILURE, "openlimiter export: quota state could not be read.");
  }
  const snapshots = cached.ok ? cached.snapshots : [];
  const stdout = canonicalJson(snapshots);
  return snapshots.length === 0
    ? fail(
        EXIT_NO_DATA,
        "openlimiter export: no bounded quota data is available.",
        stdout
      )
    : succeed(stdout);
}

/** The label a cache level failure is printed against, in place of a provider. */
const CACHE_SUBJECT = "CACHE";

/**
 * What doctor can honestly say went wrong.
 *
 * The cache is the only thing this command reads, so it is the only thing it
 * reports on, and it reports against the cache rather than against a provider
 * because it cannot know which provider a corrupt file was going to name. A
 * cache that would not parse is unreadable, a cache that parsed with rows
 * thrown out is a validation rejection, and a cache that is simply not there
 * yet is neither: it is a tool that has not been given anything.
 */
function cacheFailureCategory(
  cached: CacheReadResult
): FailureCategory | null {
  if (!cached.ok) {
    return cached.reason === "missing" ? null : "PAYLOAD_UNREADABLE";
  }
  return cached.dropped === 0 ? null : "VALIDATION_REJECTED";
}

async function doctorCommand(dependencies: CliDependencies): Promise<CliResult> {
  const environment = await environmentWithLocalMarkers(
    dependencies.environment,
    dependencies.stateDirectory
  );
  const cached = await readSnapshotCache(dependencies.stateDirectory);
  const snapshots = cached.ok ? cached.snapshots : [];
  const status = cached.ok ? "ok" : cached.reason;
  const dropped = cached.ok ? cached.dropped : 0;
  const hooks = await checkInstalledHooks(dependencies, false);
  const lines = [
    await doctorTables(dependencies, snapshots, environment),
    ...hooks,
    "CACHE " + status + " DROPPED " + String(dropped),
    "SESSION " + SESSION_FILE_NAME
  ];
  const category = cacheFailureCategory(cached);
  if (category !== null) {
    lines.push(failureLine(CACHE_SUBJECT, category, dependencies.colorOutput));
  }
  const stdout = lines.join("\n");
  if (!cached.ok && cached.reason !== "missing") {
    return fail(EXIT_FAILURE, "openlimiter doctor: quota state could not be read.", stdout);
  }
  return succeed(stdout);
}

/**
 * Accept quota data from any script or agent.
 *
 * Without a provider flag the document is a manual quota document, the same
 * shape the manual connector reads from disk. With a provider flag the document
 * is handed to that connector's own parser, so the resulting snapshot keeps
 * that connector's honest labels. Nothing here reaches the network.
 */
async function ingestCommand(
  dependencies: CliDependencies,
  argumentsList: readonly string[]
): Promise<CliResult> {
  const provider = flagValue(argumentsList, "--provider");
  const inline = flagValue(argumentsList, "--payload");
  if (argumentsList.includes("--provider") && provider === undefined) {
    return fail(EXIT_USAGE, "openlimiter ingest: the provider flag needs a value.");
  }
  if (argumentsList.includes("--payload") && inline === undefined) {
    return fail(EXIT_USAGE, "openlimiter ingest: the payload flag needs a value.");
  }
  const text = inline ?? await dependencies.readStandardInput();
  const now = dependencies.now();
  if (text === null || text.trim() === "") {
    return fail(EXIT_USAGE, "openlimiter ingest: no input was supplied on standard input.");
  }
  let meters: readonly RawMeter[] | null;
  if (provider === undefined) {
    const document = parseJsonText(text);
    if (!document.ok) {
      return fail(EXIT_FAILURE, "openlimiter ingest: input is not valid JSON.");
    }
    meters = parseManualPayload(document.value, now);
  } else {
    const connector = connectors.find((candidate) => candidate.id === provider);
    if (connector === undefined) {
      return fail(EXIT_USAGE, "openlimiter ingest: unknown provider.");
    }
    const document = parseJsonText(text);
    if (!document.ok) {
      return fail(EXIT_FAILURE, "openlimiter ingest: input is not valid JSON.");
    }
    const result = await connector.read({
      payload: document.value,
      now,
      environment: dependencies.environment
    });
    meters = result.ok ? result.meters : null;
  }
  /*
   * However this document reached the command, a person handed it over. It is
   * an import, not a live reading, whichever connector parsed it, and a card
   * that showed it as live would be the exact claim this wave exists to stop.
   */
  const incoming = meters === null
    ? []
    : normalizeMeters(withProvenance(meters, INGEST_PROVENANCE));
  if (incoming.length === 0) {
    return fail(
      EXIT_FAILURE,
      "openlimiter ingest: no bounded meter survived validation."
    );
  }
  try {
    const persisted = await persistSnapshots(incoming, dependencies.stateDirectory, now);
    return succeed(
      "Ingested " + String(incoming.length) +
      " bounded meters. Cached meters: " + String(persisted.merged.length) + "."
    );
  } catch {
    return fail(EXIT_FAILURE, "openlimiter ingest: the cache could not be written.");
  }
}

/**
 * Draw the statusline.
 *
 * Standard input first, so a host's session payload is ingested and drawn in
 * the same call, then the cache. `--host` names which host is asking, which
 * decides both how standard input is parsed and which grammar the bar style
 * draws (a provider's own window carries no tag, every other window does).
 * Absent or unrecognised falls back to `claude`, which is what every
 * installation before this one already assumed. The layout comes from the
 * configuration file and the fallback is the layout's own default, so a
 * machine with no configuration still gets bars.
 *
 * `bars false` hands the whole job back to the adapter that produced the 0.1.0
 * line. That path is byte for byte what it always was, which is the point of
 * keeping it: it is the escape hatch for anything already parsing this output.
 */
async function statuslineCommand(
  dependencies: CliDependencies,
  argumentsList: readonly string[]
): Promise<CliResult> {
  const hostFlag = flagValue(argumentsList, "--host");
  const host: StatuslineHost = hostFlag !== undefined && isStatuslineHost(hostFlag)
    ? (hostFlag.toLowerCase() as StatuslineHost)
    : "claude";
  // One switch and one view for the whole render, including unsaved input.
  const directory = dependencies.stateDirectory ?? resolveStateDirectory();
  const pollOn = await readClaudePoll(directory);
  const { incoming, payload, now, error } = await ingestStandardInput(dependencies, host, pollOn);
  const [cached, stored, disabled, apiSpend] = await Promise.all([
    readSnapshotCache(directory, pollOn, incoming), readStatuslineConfig(directory),
    disabledProviders(directory), readApiSpend(directory)
  ]);
  const rows = cached.ok ? cached.snapshots : [];
  const visibility = { ...stored.visibility };
  // An unreadable list must not blank the line. Uploads refuse it on their own.
  for (const code of disabled ?? []) visibility[code.toLowerCase()] = false;
  const config = { ...stored, visibility, width: statuslineWidth(stored.width, dependencies.terminalColumns?.() ?? null) };
  const providers = statuslineProviders(config);
  const snapshots = rows.filter(row => providers.includes(row.provider) && windowVisible(row, visibility));
  const advice = buildAdvice(snapshots, now, PROVIDER_CODES.filter(code => providers.includes(code)));
  const pollHint = host === "claude" && visibility["7d"] !== false
    ? await claudeWeeklyHint(snapshots, now, directory, pollOn)
    : undefined;
  const line = !config.bars
    ? renderPlainStatusline(advice, snapshots, now, providers, config.meters, pollHint, HOST_PROVIDER[host])
    : renderStatuslineLayout({
      advice, snapshots, now, config, apiSpend, host,
      session: parseStatuslineSession(payload),
      color: statuslineColor(config.color, dependencies.environment, dependencies.colorOutput, host),
      wide: statuslineWide(dependencies.environment),
      unicode: statuslineUnicode(dependencies.environment),
      ...(pollHint === undefined ? {} : { pollHint })
    });
  await dependencies.emit(line);

  // The host can stop us here. No write or refresh decides what it saw.
  let stage: StatuslineFailureStage = "cache_write";
  try {
    if (error) await recordStatuslineFailure(directory, now, "ingest", error);
    if (incoming.length) await mergeSnapshotCache(incoming, directory, Date.parse(now), "statusline");
    stage = "agent_context";
    await writeAgentContextSnapshot(rows, directory, now);
    if (payload !== undefined && !error) await clearStatuslineFailure(directory);
  } catch (failure) {
    // Only a host that sent something can clear this record again.
    if (payload !== undefined) await recordStatuslineFailure(directory, now, stage, failure);
  }
  await startRefreshBehind(dependencies, rows, pollOn);
  return succeed("");
}

const agentAliases: Readonly<Record<string, AgentId>> = {
  agy: "antigravity",
  antigravity: "antigravity",
  claude: "claude",
  codex: "codex",
  cursor: "cursor",
  gemini: "gemini",
  grok: "grok",
  "grok-build": "grok",
  kimi: "kimi",
  muse: "muse",
  opencode: "opencode"
};

function agentArgument(value: string | undefined): AgentId | null {
  return value === undefined ? null : agentAliases[value.toLowerCase()] ?? null;
}

async function hookProtocolCommand(
  dependencies: CliDependencies,
  argumentsList: readonly string[]
): Promise<CliResult> {
  const agentFlag = flagValue(argumentsList, "--agent");
  if (agentFlag === undefined) {
    const now = dependencies.now();
    const hostedTrust = await resolvedHostedTrust(dependencies, now);
    return succeed(await agentContextFromCache(
      dependencies.stateDirectory,
      now,
      PROVIDER_CODES,
      hostedTrust === undefined ? {} : { hostedTrust }
    ));
  }
  const agent = agentArgument(agentFlag);
  const hostVersion = flagValue(argumentsList, "--host-version");
  if (agent === null || hostVersion === undefined) return succeed("");
  if (
    agent === "opencode" &&
    dependencies.environment["OPENLIMITER_EXPERIMENTAL_OPENCODE"] !== "1"
  ) return succeed("");
  const fallback = (): CliResult => succeed(runAgentHook({
    agent,
    hostVersion,
    rawInput: null,
    context: ""
  }).stdout);
  /*
   * The deadline both chooses the answer and cancels the work behind it.
   * Racing alone left the loser running, so a slow read could still reach the
   * context cache and rewrite a spill file long after the host had been given
   * its reply. Every step below sees the same signal and stops at it.
   */
  const deadline = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<CliResult>((resolve) => {
    timer = setTimeout(() => {
      deadline.abort();
      resolve(fallback());
    }, 450);
  });
  const work = (async (): Promise<CliResult> => {
    if (flagValue(argumentsList, "--managed-hook") === "openlimiter-v1") {
      const executable = flagValue(argumentsList, "--agent-executable");
      const fileSize = Number(flagValue(argumentsList, "--agent-file-size"));
      const mtime = Number(flagValue(argumentsList, "--agent-mtime-ms"));
      if (
        executable === undefined ||
        !(await validateAgentExecutableStamp(executable, fileSize, mtime))
      ) return fallback();
    }
    const rawInput = await dependencies.readStandardInput(deadline.signal);
    if (deadline.signal.aborted) return fallback();
    const now = dependencies.now();
    const hostedTrust = await resolvedHostedTrust(dependencies, now, deadline.signal);
    if (deadline.signal.aborted) return fallback();
    const context = await agentContextFromCache(
      dependencies.stateDirectory,
      now,
      PROVIDER_CODES,
      {
        ...(hostedTrust === undefined ? {} : { hostedTrust }),
        signal: deadline.signal
      }
    );
    return succeed(runAgentHook({ agent, hostVersion, rawInput, context }).stdout);
  })();
  /* The race still sees a failure that arrives in time. This second handler
     only keeps a failure that arrives too late from becoming an unhandled
     rejection in the host process. */
  void work.catch(() => undefined);
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    deadline.abort();
  }
}

async function hooksCommand(
  dependencies: CliDependencies,
  argumentsList: readonly string[]
): Promise<CliResult> {
  const requestedAction = argumentsList[1];
  const action = requestedAction === "repair" ? "install" : requestedAction;
  const agent = agentArgument(argumentsList[2]);
  if (
    (action !== "install" && action !== "uninstall" && action !== "status") ||
    agent === null
  ) {
    return fail(
      EXIT_USAGE,
      "openlimiter hooks: use install, uninstall, status, or repair with a known agent."
    );
  }
  if (action === "status") {
    const status = await readAgentHookStatus(agent, {
      homeDirectory: dependencies.homeDirectory
    });
    const hasKnownInstallation = Object.prototype.hasOwnProperty.call(
      dependencies.detectedAgentInstallations,
      agent
    );
    const installation = hasKnownInstallation
      ? dependencies.detectedAgentInstallations[agent] ?? null
      : await detectAgentInstallation(agent, {
          environment: dependencies.environment,
          platform: dependencies.platform
        });
    const gate = AGENT_COMPATIBILITY[agent];
    const compatibility = installation === null
      ? null
      : agentVersionCompatibility(agent, installation.version);
    const location = status.configPath ?? "NONE";
    return succeed([
      "agent=" + agent,
      "installed=" + (status.installed ? "yes" : "no"),
      "config=" + location,
      ...(compatibility === "newer" && gate.minimumTestedVersion !== null
        ? [
            "warning=detected version " + installation!.version +
              " is newer than minimum tested " + gate.minimumTestedVersion
          ]
        : [])
    ].join("\n"));
  }
  const result = await updateHook(dependencies, agent, action);
  const preview = [
    "agent=" + result.agent,
    "action=" + result.action,
    "changed=" + (result.changed ? "yes" : "no"),
    "config=" + (result.configPath ?? "NONE"),
    "backup=" + (result.backupPath ?? "NONE"),
    "version=" + (result.version ?? "NONE")
  ].join("\n");
  return result.supported
    ? succeed(preview)
    : fail(EXIT_FAILURE, "openlimiter hooks: " + result.message, preview);
}

async function updateHook(
  dependencies: CliDependencies, agent: AgentId, action: "install" | "uninstall", repair?: Launcher
) {
  const { installLauncher, launcherDirectory, launcherPaths } = await import("./terminal-launcher.js");
  const directory = launcherDirectory(dependencies);
  const launcher = repair ?? (action === "install" ? await installLauncher(directory) : launcherPaths(directory));
  const knownInstallation = Object.prototype.hasOwnProperty.call(
    dependencies.detectedAgentInstallations,
    agent
  ) ? dependencies.detectedAgentInstallations[agent] : undefined;
  return changeAgentHook(agent, action, {
    homeDirectory: dependencies.homeDirectory,
    openLimiterScript: launcher.entry,
    nodeExecutable: launcher.node,
    existingOnly: repair !== undefined,
    environment: dependencies.environment,
    platform: dependencies.platform,
    ...(knownInstallation === undefined
      ? {}
      : knownInstallation === null
        ? { detectedVersion: null }
        : {
            detectedVersion: knownInstallation.version,
            agentExecutable: knownInstallation.executable,
            agentFileSize: knownInstallation.fileSize,
            agentMtimeMilliseconds: knownInstallation.mtimeMilliseconds
          })
  });
}

async function checkInstalledHooks(dependencies: CliDependencies, repair: boolean): Promise<string[]> {
  const { installLauncher, launcherDirectory, launcherPaths } = await import("./terminal-launcher.js");
  const directory = launcherDirectory(dependencies);
  const launcher = launcherPaths(directory);
  const { homeDirectory, environment } = dependencies;
  const messages: string[] = [];
  let runtime: Launcher | undefined;
  for (const agent of Object.keys(AGENT_COMPATIBILITY) as AgentId[]) {
    const gate = AGENT_COMPATIBILITY[agent].launchState;
    if (gate !== "included" && !(gate === "experimental" && environment["OPENLIMITER_EXPERIMENTAL_OPENCODE"] === "1")) continue;
    const status = await readAgentHookStatus(agent, { homeDirectory, launcher });
    if (!status.installed) continue;
    if (repair) {
      try {
        runtime ??= await installLauncher(directory);
        if (!status.needsRepair || (await updateHook(dependencies, agent, "install", runtime)).supported) continue;
      } catch {
        // A failed repair must not prevent the remaining status lines from being installed.
      }
    } else if (!status.needsRepair) continue;
    messages.push(`Hook needs repair (${agent}). Run openlimiter hooks repair ${agent}`);
  }
  return messages;
}

async function explicitStatusCommand(
  dependencies: CliDependencies,
  argumentsList: readonly string[],
  now: string
): Promise<CliResult> {
  if (!argumentsList.includes("--agent-context")) {
    return fail(EXIT_USAGE, "openlimiter status: use --agent-context.");
  }
  const hostedTrust = await resolvedHostedTrust(dependencies, now);
  const context = await agentContextFromCache(
    dependencies.stateDirectory,
    now,
    PROVIDER_CODES,
    hostedTrust === undefined ? {} : { hostedTrust }
  );
  const spill = await agentContextSpillFromCache(dependencies.stateDirectory, now);
  const stdout = [context, spill].filter((value) => value !== "").join("\n");
  return stdout === ""
    ? fail(EXIT_NO_DATA, "openlimiter status: no current agent context is available.")
    : succeed(stdout);
}

/* --------------------------------------------------------------- config */

/** The two sections this command reads and writes. */
const CONFIG_SECTION = "statusline";
const PROVIDERS_SECTION = "providers";

const configUsage = [
  "openlimiter config: use one of",
  "  openlimiter config get statusline[.<key>]",
  "  openlimiter config set statusline.<key> <value>",
  "  openlimiter config get providers[.<key>]",
  "  openlimiter config set providers.<key> <value>",
  "Statusline keys: " + STATUSLINE_KEYS.join(", ") + ".",
  "Providers keys: " + PROVIDER_KEYS.join(", ") + "."
].join(NEWLINE);

/**
 * Split `statusline.width` into its section and its key.
 *
 * A bare section name is a request for every key in it. Anything that is not
 * the statusline section is refused rather than guessed at, because the config
 * file also records connector detection and that is written by init, not by
 * hand.
 */
function parseConfigPath(
  target: string | undefined
): { section: string; key: string | null } | null {
  if (target === undefined || target === "") return null;
  const separator = target.indexOf(".");
  if (separator < 0) return { section: target, key: null };
  return {
    section: target.slice(0, separator),
    key: target.slice(separator + 1)
  };
}

function configGet(
  keys: readonly StatuslineKey[],
  statusline: StatuslineConfig
): string {
  return keys
    .map((key) => CONFIG_SECTION + "." + key + "=" + statuslineValueText(statusline, key))
    .join(NEWLINE);
}

/** What a set says when the store of truth stands and its legacy copy could not be written. */
const CLAUDE_POLL_MIRROR_FAILED =
  "openlimiter config: saved, but the copy an older OpenLimiter on this computer reads could not be written, so an older version may keep your previous choice.";

/**
 * Read or change one provider switch.
 *
 * Split from the statusline path rather than folded into it because the two
 * sections mean different things: a statusline key changes what a person sees,
 * and a providers key changes what this machine asks a provider. Only the
 * second one has a network consequence, and it deserves its own words.
 */
async function providersConfigCommand(
  dependencies: CliDependencies,
  action: "get" | "set",
  key: string | null,
  value: string | undefined
): Promise<CliResult> {
  if (key !== null && !isProviderKey(key)) {
    return fail(
      EXIT_USAGE,
      "openlimiter config: unknown providers key. Known keys: " +
        PROVIDER_KEYS.join(", ") + "."
    );
  }
  /* The one key here is the Claude request switch, whose store of truth is
     claude-poll.json, the document the desktop's switch writes too. */
  const directory = dependencies.stateDirectory ?? resolveStateDirectory();
  if (action === "get") {
    return succeed(PROVIDERS_SECTION + "." + PROVIDER_KEYS[0] + "=" + await claudePollText(directory));
  }
  if (key === null) {
    return fail(
      EXIT_USAGE,
      "openlimiter config: set needs a key, as in providers.claude.poll."
    );
  }
  if (value === undefined) {
    return fail(EXIT_USAGE, "openlimiter config: set needs a value.");
  }
  const update = setProviderValue(key, value);
  if (!update.ok) return fail(EXIT_USAGE, "openlimiter config: " + update.message);
  let mirrored: boolean;
  try {
    ({ mirrored } = await setClaudePoll(update.enabled, dependencies.environment, directory));
  } catch {
    return fail(EXIT_FAILURE, "openlimiter config: configuration could not be written.");
  }
  const stdout = PROVIDERS_SECTION + "." + key + "=" + String(update.enabled);
  return mirrored ? succeed(stdout) : { exitCode: EXIT_OK, stdout, stderr: CLAUDE_POLL_MIRROR_FAILED };
}

/**
 * Read or change the statusline layout.
 *
 * The configuration file is the only thing this command touches, one key at a
 * time, and every value is validated before it is written. A rejected value
 * exits 2 and names what it would have accepted; nothing partial is ever
 * written, because the write replaces the whole document atomically.
 */
async function configCommand(
  dependencies: CliDependencies,
  argumentsList: readonly string[]
): Promise<CliResult> {
  const action = argumentsList[1];
  if (action !== "get" && action !== "set") {
    return fail(EXIT_USAGE, configUsage);
  }
  const target = parseConfigPath(argumentsList[2]);
  if (target === null) return fail(EXIT_USAGE, configUsage);
  if (target.section === PROVIDERS_SECTION) {
    return await providersConfigCommand(
      dependencies,
      action,
      target.key,
      argumentsList[3]
    );
  }
  if (target.section !== CONFIG_SECTION) {
    return fail(
      EXIT_USAGE,
      "openlimiter config: only the statusline and providers sections can be " +
        "read or written."
    );
  }
  if (target.key !== null && !isStatuslineKey(target.key)) {
    return fail(
      EXIT_USAGE,
      "openlimiter config: unknown statusline key. Known keys: " +
        STATUSLINE_KEYS.join(", ") + "."
    );
  }
  const stored = await readConfig(dependencies.stateDirectory);
  if (!stored.ok && stored.reason !== "missing") {
    return fail(EXIT_FAILURE, "openlimiter config: configuration could not be read.");
  }
  const config = stored.ok
    ? stored.config
    : defaultConfig(dependencies.environment);
  if (action === "get") {
    return succeed(configGet(
      target.key === null ? STATUSLINE_KEYS : [target.key],
      config.statusline
    ));
  }
  if (target.key === null) {
    return fail(
      EXIT_USAGE,
      "openlimiter config: set needs a key, as in statusline.width."
    );
  }
  const value = argumentsList[3];
  if (value === undefined) {
    return fail(EXIT_USAGE, "openlimiter config: set needs a value.");
  }
  const update = setStatuslineValue(config.statusline, target.key, value);
  if (!update.ok) return fail(EXIT_USAGE, "openlimiter config: " + update.message);
  try {
    await updateConfig(
      (latest) => {
        const next = setStatuslineValue(latest.statusline, target.key!, value);
        return { ...latest, statusline: next.ok ? next.statusline : update.statusline };
      },
      dependencies.environment,
      dependencies.stateDirectory
    );
  } catch {
    return fail(EXIT_FAILURE, "openlimiter config: configuration could not be written.");
  }
  return succeed(configGet([target.key], update.statusline));
}

const terminalUsage = [
  "openlimiter terminal [--yes] [--host <id>] [--wrap]",
  "openlimiter terminal status",
  "openlimiter terminal install <host> [--wrap]",
  "openlimiter terminal uninstall <host|all>",
  "openlimiter terminal show <segment|provider|window ...>",
  "openlimiter terminal hide <segment|provider|window ...>",
  "",
  "hosts: " + STATUSLINE_HOSTS.join(", ") + "."
].join("\n");

/** The provider ids this machine has a login or a key for, right now. */
async function detectedProviderIds(
  dependencies: CliDependencies
): Promise<readonly string[]> {
  const environment = await environmentWithLocalMarkers(
    dependencies.environment,
    dependencies.stateDirectory
  );
  const detected = new Set<string>(connectors
    .filter((connector) => connector.detect(environment))
    .map((connector) => connector.id));
  const reader = credentialReader(dependencies);
  for (const provider of ACQUISITION_PROVIDERS) {
    if ((await reader(provider)).ok) detected.add(provider.toLowerCase());
  }
  return [...detected];
}

function terminalContext(
  dependencies: CliDependencies,
  detected: readonly string[]
): TerminalHostContext {
  return {
    homeDirectory: dependencies.homeDirectory,
    environment: dependencies.environment,
    ...(dependencies.stateDirectory === undefined
      ? {}
      : { stateDirectory: dependencies.stateDirectory }),
    platform: dependencies.platform,
    detectedProviders: detected,
    ...(dependencies.launcherTimeoutMilliseconds === undefined
      ? {}
      : { launcherTimeoutMilliseconds: dependencies.launcherTimeoutMilliseconds }),
    ...(dependencies.windowsCredentialRunner === undefined
      ? {}
      : { shellRunner: dependencies.windowsCredentialRunner })
  };
}

/**
 * Wire, unwire and report on a status line host, and choose what a terminal
 * shows.
 *
 * A bare call is the checklist: every host this build knows, whether it is
 * already wired, and the one line that wires the rest. It never opens an
 * interactive prompt, because this command runs as often from a script as
 * from a person at a keyboard and a prompt neither can answer would hang one
 * of them. `--yes` is the unattended equivalent of answering yes to every
 * host in the checklist; `--host <id>` wires exactly one.
 */
async function terminalCommand(
  dependencies: CliDependencies,
  argumentsList: readonly string[]
): Promise<CliResult> {
  const { TERMINAL_HOST_NAMES, installHost, uninstallHost, terminalStatusTable, terminalShow, terminalHide } =
    await import("./terminal.js");
  const action = argumentsList[1];
  const detected = await detectedProviderIds(dependencies);
  const context = { ...terminalContext(dependencies, detected), wrap: argumentsList.includes("--wrap") };
  const knownHost = (value: string | undefined): value is string =>
    value !== undefined && TERMINAL_HOST_NAMES.includes(value.toLowerCase());
  const install = async (host: string): Promise<CliResult> => {
    const warnings = await checkInstalledHooks(dependencies, true);
    const result = await installHost(host, context);
    const message = [result.message, ...warnings].join(NEWLINE);
    return result.ok ? succeed(message) : fail(EXIT_FAILURE, message);
  };

  if (action === "status") {
    return succeed(await terminalStatusTable(context));
  }

  if (action === "install" || action === "uninstall") {
    const host = argumentsList[2];
    if (action === "uninstall" && (host === "all" || host === "--yes")) {
      const results = [];
      for (const target of TERMINAL_HOST_NAMES) {
        const result = await uninstallHost(target, context);
        results.push({ ...result, message: `${target}: ${result.message}` });
      }
      const message = results.map(result => result.message).join("\n");
      return results.every(result => result.ok) ? succeed(message) : fail(EXIT_FAILURE, message);
    }
    if (!knownHost(host)) {
      return fail(
        EXIT_USAGE,
        "openlimiter terminal: " + action + " needs a known host. hosts: " +
          TERMINAL_HOST_NAMES.join(", ") + "."
      );
    }
    if (action === "install") return install(host);
    const result = await uninstallHost(host, context);
    return result.ok ? succeed(result.message) : fail(EXIT_FAILURE, result.message);
  }

  if (action === "show" || action === "hide") {
    const providerIds = argumentsList.slice(2);
    if (providerIds.length === 0) {
      return fail(
        EXIT_USAGE,
        "openlimiter terminal: " + action + " needs at least one segment, provider or window."
      );
    }
    const result = action === "show"
      ? await terminalShow(providerIds, context)
      : await terminalHide(providerIds, context);
    return result.ok ? succeed(result.message) : fail(EXIT_USAGE, result.message);
  }

  if (action === undefined || action === "--yes" || action === "--host" || action === "--wrap") {
    const hostFlag = flagValue(argumentsList, "--host");
    if (argumentsList.includes("--host") && !knownHost(hostFlag)) {
      return fail(
        EXIT_USAGE,
        "openlimiter terminal: --host needs a known host. hosts: " +
          TERMINAL_HOST_NAMES.join(", ") + "."
      );
    }
    if (knownHost(hostFlag)) {
      return install(hostFlag);
    }
    if (argumentsList.includes("--yes")) {
      const lines = await checkInstalledHooks(dependencies, true);
      let allOk = true;
      for (const host of TERMINAL_HOST_NAMES) {
        const result = await installHost(host, context);
        if (!result.ok) allOk = false;
        lines.push(host + ": " + result.message);
      }
      return allOk ? succeed(lines.join("\n")) : fail(EXIT_FAILURE, lines.join("\n"));
    }
    const table = await terminalStatusTable(context);
    return succeed([
      table,
      "",
      "Wire one host: openlimiter terminal install <host>",
      "Wire every host this build supports: openlimiter terminal --yes",
      "hosts: " + TERMINAL_HOST_NAMES.join(", ") + "."
    ].join("\n"));
  }

  return fail(EXIT_USAGE, terminalUsage);
}

/* ------------------------------------------------------------------- hub */

async function persistLoginSession(dependencies: CliDependencies, session: HubSession): Promise<() => Promise<void>> {
  const directory = dependencies.stateDirectory ?? resolveStateDirectory();
  const previous = await withSessionLock(directory, async (owned) => {
    const saved = await readSession(directory, owned);
    await removeLegacySession(directory);
    await persistSession(dependencies, session, owned);
    return saved;
  });
  return () => withSessionLock(directory, async (owned) => {
    if (!await sessionMatches(directory, session, owned)) return;
    if (previous) await persistSession(dependencies, previous, owned);
    else await deleteSession(directory);
  });
}

/**
 * Sign in to the hub through the device code flow.
 *
 * The code and the address are shown the moment the hub hands them over,
 * through `dependencies.emit`, because the poll that follows can take up to
 * three minutes and a person watching a blank terminal for that long is the
 * whole flow failing in a way no exit code explains. `--open` additionally
 * opens a browser tab; the code and the address are printed either way.
 */
async function loginCommand(
  dependencies: CliDependencies,
  argumentsList: readonly string[]
): Promise<CliResult> {
  const { runDeviceLogin, DELIVERY_UNCONFIRMED_SENTENCE } = await import("./hub-auth.js");
  const outcome = await runDeviceLogin({
    environment: dependencies.environment,
    transport: dependencies.hubTransport,
    sleep: dependencies.sleep,
    emit: dependencies.emit,
    ...(dependencies.interruptSignal === undefined ? {} : { interruptSignal: dependencies.interruptSignal }),
    openBrowser: dependencies.openBrowser,
    open: argumentsList.includes("--open"),
    storeSession: async (session) => await persistLoginSession(dependencies, session)
  });
  if (outcome.kind === "signed_in") {
    if (!outcome.deliveryConfirmed) return fail(EXIT_FAILURE, DELIVERY_UNCONFIRMED_SENTENCE);
    const choice = await readSyncConsent(dependencies.stateDirectory ?? resolveStateDirectory());
    return succeed("Signed in as " + outcome.session.accountLabel + "." + (choice === undefined ? NEWLINE + SYNC_UNKNOWN : ""));
  }
  if (outcome.kind === "delivery_refused") return fail(EXIT_FAILURE, DELIVERY_UNCONFIRMED_SENTENCE);
  if (outcome.kind === "cancelled") return fail(EXIT_FAILURE, "openlimiter login: cancelled.");
  if (outcome.kind === "denied") {
    return fail(EXIT_FAILURE, outcome.message === undefined
      ? "openlimiter login: the sign in was denied."
      : "openlimiter login: " + outcome.message);
  }
  if (outcome.kind === "expired") {
    return fail(EXIT_FAILURE, outcome.message ?? "openlimiter login: the code expired before it was approved.");
  }
  if (outcome.kind === "not_configured") {
    return fail(EXIT_FAILURE, "openlimiter login: the hub is not configured on this build.");
  }
  if (outcome.kind === "storage_error") {
    return fail(EXIT_FAILURE, "openlimiter login: " + outcome.message);
  }
  return fail(EXIT_FAILURE, "openlimiter login: " + outcome.message + ".");
}

async function logoutCommand(dependencies: CliDependencies): Promise<CliResult> {
  const directory = dependencies.stateDirectory ?? resolveStateDirectory();
  const session = await withSessionLock(directory, async owned => {
    const saved = await readSession(directory, owned).catch(() => null);
    try {
      await removeLegacySession(directory);
    } finally {
      await deleteSession(directory);
    }
    return saved;
  });
  if (!session) return succeed("Signed out.");

  // Release the session lock before waiting for the hub. A new login has its own grant.
  const request = cliLogoutRequest(dependencies.environment, session.deviceId, session.refreshCredential);
  if (request) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const reply = await Promise.race([
        dependencies.hubTransport(request, controller.signal),
        new Promise<null>(resolve => controller.signal.addEventListener("abort", () => resolve(null), { once: true }))
      ]);
      if (reply?.status === 200 && parseHubJson(reply.body)?.["status"] === "revoked") {
        return succeed("Signed out.");
      }
    } catch {
      // The session is already gone. Do not print transport errors or credentials.
    } finally {
      clearTimeout(timer);
    }
  }
  return succeed("Signed out here. Remove this terminal under Devices in your account: https://openlimiter.com/app");
}

/** Print who is signed in, or say plainly that nobody is. */
async function whoamiCommand(dependencies: CliDependencies): Promise<CliResult> {
  const session = await readSession(dependencies.stateDirectory);
  if (session === null) return fail(EXIT_FAILURE, "openlimiter whoami: not signed in.");
  return succeed(["Account: " + session.accountLabel, "Device: " + session.deviceId].join(NEWLINE));
}

async function persistSession(
  dependencies: CliDependencies,
  session: HubSession,
  owned: () => Promise<boolean>
): Promise<void> {
  await writeSession(session, {
    owned,
    ...(dependencies.stateDirectory === undefined ? {} : { directory: dependencies.stateDirectory }),
    platform: dependencies.platform,
    ...(dependencies.windowsAclRunner === undefined ? {} : { windowsAclRunner: dependencies.windowsAclRunner })
  });
}

const SYNC_ON = "Sync is on.";
const SYNC_OFF = "Sync is off. To turn it on, run openlimiter sync on.";
const SYNC_UNREADABLE = "Could not read the sync setting.";
const SYNC_UNKNOWN = "Open the desktop app once or run openlimiter sync on.";
const PROVIDERS_UNREADABLE = "Could not read provider settings.";
const SYNC_SAVE_FAILED = "Could not save the sync setting.";

/**
 * Build and upload one sync envelope, from the CLI's own explicit command.
 *
 * Renewal happens here, before anything is uploaded, exactly as the
 * deliverable requires: a token within an hour of expiry or already expired
 * is refreshed first, and a hub side revocation ends the session rather than
 * being treated as an ordinary network failure.
 */
async function syncCommand(dependencies: CliDependencies, args: readonly string[] = []): Promise<CliResult> {
  const directory = dependencies.stateDirectory ?? resolveStateDirectory();
  if (args.length !== 0) {
    if (args.length !== 1 || (args[0] !== "on" && args[0] !== "off")) return fail(EXIT_USAGE, "openlimiter sync [on|off]");
    try {
      await setSyncConsent(directory, args[0] === "on");
      return succeed(args[0] === "on" ? SYNC_ON : SYNC_OFF);
    } catch (error) {
      if (error instanceof StorageDiagnosticError) return fail(EXIT_FAILURE, error.message);
      return fail(EXIT_FAILURE, SYNC_SAVE_FAILED);
    }
  }
  return await withSessionLock(directory, owned => syncCommandLocked(dependencies, owned));
}

async function syncCommandLocked(dependencies: CliDependencies, owned: () => Promise<boolean>): Promise<CliResult> {
  const { ensureFreshSession, REVOKED_SENTENCE } = await import("./hub-auth.js");
  const directory = dependencies.stateDirectory ?? resolveStateDirectory();
  const session = await readSession(directory, owned);
  const choice = await readSyncConsent(directory);
  if (choice === false) return succeed(SYNC_OFF);
  if (choice === undefined) return fail(EXIT_FAILURE, SYNC_UNKNOWN);
  if (choice === null) return fail(EXIT_FAILURE, SYNC_UNREADABLE);
  await recordSyncAttempt(directory, dependencies.now());
  if (session === null) {
    return fail(EXIT_FAILURE, "openlimiter sync: not signed in, run openlimiter login.");
  }
  const renewal = await ensureFreshSession(session, dependencies.now(), dependencies.environment, dependencies.hubTransport);
  if (renewal.kind === "revoked") {
    if (await sessionMatches(directory, session, owned)) await deleteSession(directory);
    return fail(EXIT_FAILURE, REVOKED_SENTENCE);
  }
  if (renewal.kind === "error") {
    return fail(EXIT_FAILURE, "openlimiter sync: could not renew the session, try again.");
  }
  if (renewal.kind === "renewed") await persistSession(dependencies, renewal.session, () => sessionMatches(directory, session, owned));
  const active = renewal.session;
  const snapshots = await cachedSnapshots(dependencies.stateDirectory);
  const result = await runSync({
    directory,
    environment: dependencies.environment,
    transport: dependencies.hubTransport,
    now: dependencies.now(),
    clock: dependencies.now,
    token: active.token,
    deviceId: active.deviceId,
    snapshots,
    sessionOwned: () => sessionMatches(directory, active, owned)
  });
  const local = "localCredits" in result && result.localCredits ? " Credits without a currency stay on this device." : "";
  if (result.kind === "accepted") {
    return succeed(
      "Synced: accepted, tier " + (result.tier ?? "free") + ", rows " + String(result.rows) + "." + local
    );
  }
  if (result.kind === "off") return succeed(SYNC_OFF);
  if (result.kind === "unreadable") return fail(EXIT_FAILURE, SYNC_UNREADABLE);
  if (result.kind === "providers_unreadable") return fail(EXIT_FAILURE, PROVIDERS_UNREADABLE);
  if (result.kind === "nothing_to_sync") return succeed("openlimiter sync: nothing to sync yet." + local);
  if (result.kind === "revoked") {
    if (await sessionMatches(directory, active, owned)) await deleteSession(directory);
    return fail(EXIT_FAILURE, REVOKED_SENTENCE);
  }
  if (result.kind === "rejected") {
    return fail(EXIT_FAILURE, "openlimiter sync: the hub rejected the upload.");
  }
  if (result.kind === "sequence_mismatch") {
    return fail(EXIT_FAILURE, "openlimiter sync: the hub returned a sequence mismatch.");
  }
  return fail(EXIT_FAILURE, "openlimiter sync: the hub could not be reached, try again.");
}

/**
 * Renew and upload behind an acquisition round, when a session exists.
 *
 * Called only from `refreshCommand`, which already runs off the status line's
 * own path (see `startRefreshBehind`): a round started from a status line
 * spawns this whole command detached and never waits on it, so nothing here
 * can add to the milliseconds a render takes. Report unreadable local choices
 * without failing the refresh or printing a hub error.
 */
async function triggerSyncAfterRefresh(dependencies: CliDependencies): Promise<string[]> {
  try {
    const result = await syncCommand(dependencies);
    if (result.stderr === SYNC_UNREADABLE || result.stderr === PROVIDERS_UNREADABLE) return [result.stderr];
  } catch {
    /* A refresh that could not sync still refreshed. */
  }
  return [];
}

/* -------------------------------------------------------------- setup */

const SETUP_SIGN_IN_PROMPT = "Sign in to sync your bars to the hub and your phone (free)";

async function promptOrSkip(dependencies: CliDependencies, question: string): Promise<boolean> {
  if (!dependencies.interactive) return false;
  const answer = await dependencies.promptChoice?.(question) ?? "";
  return !answer.trim().toLowerCase().startsWith("s");
}

/** Step one: sign in, or say plainly why this machine did not. */
async function setupSignInStep(dependencies: CliDependencies): Promise<string[]> {
  const lines: string[] = ["1. Sign in", SETUP_SIGN_IN_PROMPT];
  lines.forEach(dependencies.emit);
  const add = (line: string): void => {
    lines.push(line);
    dependencies.emit(line);
  };
  const existing = await readSession(dependencies.stateDirectory);
  if (existing !== null) {
    add("Already signed in as " + existing.accountLabel + ".");
    return lines;
  }
  if (!hubConfigured(dependencies.environment)) {
    add("Skipped: the hub is not configured on this build.");
    return lines;
  }
  const proceed = await promptOrSkip(dependencies, "Enter to sign in, S to skip: ");
  if (!proceed) {
    add("Skipped.");
    return lines;
  }
  const { runDeviceLogin, DELIVERY_UNCONFIRMED_SENTENCE } = await import("./hub-auth.js");
  const outcome = await runDeviceLogin({
    environment: dependencies.environment,
    transport: dependencies.hubTransport,
    sleep: dependencies.sleep,
    emit: dependencies.emit,
    ...(dependencies.interruptSignal === undefined ? {} : { interruptSignal: dependencies.interruptSignal }),
    openBrowser: dependencies.openBrowser,
    open: false,
    storeSession: async (session) => await persistLoginSession(dependencies, session)
  });
  if (outcome.kind === "signed_in" || outcome.kind === "delivery_refused") {
    add(outcome.kind === "signed_in" && outcome.deliveryConfirmed
      ? "Signed in as " + outcome.session.accountLabel + "."
      : DELIVERY_UNCONFIRMED_SENTENCE);
  } else if (outcome.kind === "cancelled") {
    add("Cancelled.");
  } else if (outcome.kind === "storage_error") {
    add(outcome.message);
  } else {
    add("Could not sign in this time. Run openlimiter login later.");
  }
  return lines;
}

/** Which acquisition provider reads this agent's own login, when one exists. */
const AGENT_CREDENTIAL_PROVIDER: Readonly<Partial<Record<AgentId, AcquisitionProvider>>> = {
  claude: "CLAUDE",
  codex: "CODEX",
  cursor: "CURSOR",
  gemini: "GEMINI_CLI",
  grok: "GROK",
  kimi: "KIMI"
};

/**
 * Agents whose device style sign in is untested on this build (decision D5):
 * shown as "verified on install" instead of a plain install nudge, and never
 * offered an interactive sign in of their own.
 */
const UNVERIFIED_DEVICE_LOGIN_AGENTS: ReadonlySet<AgentId> = new Set(["grok", "kimi"]);

type ConnectRowState = "use_current_login" | "sign_in" | "install" | "verified_on_install" | "status_line";

const CONNECT_ROW_LABEL: Readonly<Record<ConnectRowState, string>> = {
  use_current_login: "use current login",
  sign_in: "sign in",
  install: "install",
  verified_on_install: "verified on install",
  status_line: "reads its status line, wire it in step 3"
};

async function connectRowState(
  agent: AgentId,
  installed: AgentInstallation | null,
  readCredential: (provider: AcquisitionProvider) => Promise<CredentialResult>
): Promise<ConnectRowState> {
  if (agent === "antigravity") return "status_line";
  if (installed === null) {
    return UNVERIFIED_DEVICE_LOGIN_AGENTS.has(agent) ? "verified_on_install" : "install";
  }
  const provider = AGENT_CREDENTIAL_PROVIDER[agent];
  if (provider === undefined) return "sign_in";
  const credential = await readCredential(provider);
  return credential.ok ? "use_current_login" : "sign_in";
}

function codexFailureSentence(reason: DeviceLoginFailure): string {
  if (reason === "not_installed") return "not installed";
  if (reason === "too_old") return "this version is too old, upgrade Codex";
  if (reason === "storage") return "could not prepare a folder for this sign in";
  if (reason === "spawn") return "could not be started";
  return "printed no code to sign in with";
}

/**
 * Offer Codex's device sign in, watch it to an ending, and say which.
 *
 * `codex login --device-auth` runs with `CODEX_HOME` pointed at a folder this
 * product owns under its own state directory, so the person's own Codex
 * configuration is never touched. Ctrl C cancels the wait and kills the
 * child; the built in 180 second timeout does the same when nobody finishes.
 */
async function runCodexDeviceSignIn(
  dependencies: CliDependencies,
  installed: AgentInstallation
): Promise<string> {
  if (!codexVersionIsSupported(installed.version)) {
    return "Codex: " + codexFailureSentence("too_old") + ".";
  }
  const stateDirectory = dependencies.stateDirectory ?? resolveStateDirectory();
  const sessionId = randomUUID().replace(/-/gu, "");
  const home = managedCodexHome(stateDirectory, sessionId);
  if (home === null) return "Codex: " + codexFailureSentence("storage") + ".";
  const runner = dependencies.codexDeviceLoginRunnerFactory(installed.executable);
  let started;
  try {
    started = await startCodexDeviceLogin(runner, home, Date.now());
  } catch (error) {
    const reason = error instanceof DeviceLoginError ? error.reason : "spawn";
    return "Codex: " + codexFailureSentence(reason) + ".";
  }
  const { session, start } = started;
  dependencies.emit("Codex code: " + start.userCode);
  dependencies.emit("Codex at: " + start.verificationUrl);
  const deadline = Date.now() + LOGIN_TIMEOUT_MILLISECONDS;
  for (;;) {
    if (dependencies.interruptSignal?.aborted) {
      session.cancel();
      return "Codex: sign in cancelled.";
    }
    const state = await session.state(Date.now());
    if (state.kind === "complete") {
      if (!(await registerManagedCodexAccount(stateDirectory, sessionId, dependencies.now())) ||
          !(await credentialReader(dependencies)("CODEX")).ok) {
        return "Codex: " + codexFailureSentence("storage") + ".";
      }
      return "Codex: signed in.";
    }
    if (state.kind === "cancelled") return "Codex: sign in cancelled.";
    if (state.kind === "timed_out") return "Codex: sign in timed out.";
    if (state.kind === "failed") {
      return "Codex: " + codexFailureSentence(state.reason) + ".";
    }
    if (Date.now() >= deadline) {
      session.cancel();
      return "Codex: sign in timed out.";
    }
    await dependencies.sleep(1_000);
  }
}

/** Step two: detect installed agent CLIs and their logins, one row each. */
async function setupConnectStep(dependencies: CliDependencies): Promise<string[]> {
  const lines: string[] = ["2. Connect"];
  dependencies.emit(lines[0]!);
  const add = (line: string): void => {
    lines.push(line);
    dependencies.emit(line);
  };
  const environment = await environmentWithLocalMarkers(
    dependencies.environment,
    dependencies.stateDirectory
  );
  const readCredential = credentialReader(dependencies);
  let codexInstalled: AgentInstallation | null = null;
  let codexNeedsSignIn = false;
  for (const agent of CONNECT_AGENT_IDS) {
    const installed = Object.prototype.hasOwnProperty.call(dependencies.detectedAgentInstallations, agent)
      ? dependencies.detectedAgentInstallations[agent] ?? null
      : await detectAgentInstallation(agent, {
        environment,
        platform: dependencies.platform
      });
    const state = await connectRowState(agent, installed, readCredential);
    add(agent + ": " + CONNECT_ROW_LABEL[state]);
    if (agent === "codex") {
      codexInstalled = installed;
      codexNeedsSignIn = state === "sign_in";
    }
  }
  if (codexNeedsSignIn && codexInstalled !== null) {
    const proceed = await promptOrSkip(
      dependencies,
      "Codex has no login yet. Sign in now? Enter to start, S to skip: "
    );
    if (proceed) add(await runCodexDeviceSignIn(dependencies, codexInstalled));
  } else {
    await promptOrSkip(dependencies, "Enter to accept: ");
  }
  return lines;
}

const CONNECT_AGENT_IDS: readonly AgentId[] = [
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "grok",
  "kimi",
  "opencode"
];

/** Step three: show the checklist and install each host the person selects. */
async function setupShowBarsStep(dependencies: CliDependencies): Promise<string[]> {
  const { installHost, repairAntigravityCommand, hostStatus, TERMINAL_HOST_NAMES } = await import("./terminal.js");
  const { installLauncher, launcherDirectory } = await import("./terminal-launcher.js");
  const result = await terminalCommand(dependencies, ["terminal"]);
  const lines = ["3. Show bars in", result.stdout, ...await checkInstalledHooks(dependencies, true)];
  lines.forEach(dependencies.emit);
  const detected = await detectedProviderIds(dependencies);
  const context = terminalContext(dependencies, detected);
  for (const host of TERMINAL_HOST_NAMES) {
    if (host !== "codex" && await hostStatus(host, context) === "Wired") {
      await installLauncher(launcherDirectory(context));
      // Rewrite the managed prompt block so an old hook picks up hook fixes.
      const shell = host === "shell" ? await installHost("shell", context) : null;
      const repaired = host === "antigravity" ? await repairAntigravityCommand(context)
        : shell?.ok === false ? shell : null;
      const line = host + ": " + (repaired?.message ?? "already wired, status line runtime updated.");
      lines.push(line);
      dependencies.emit(line);
      continue;
    }
    if (await promptOrSkip(dependencies, host + ": Enter to install, S to skip: ")) {
      const installed = await installHost(host, context);
      lines.push(installed.message);
      dependencies.emit(lines[lines.length - 1]!);
    }
  }
  return lines;
}

/**
 * The three step first run: sign in, connect, show bars in, then the bars
 * themselves, once.
 */
async function setupCommand(dependencies: CliDependencies): Promise<CliResult> {
  await setupSignInStep(dependencies);
  await setupConnectStep(dependencies);
  const collected = await refreshCommand(dependencies);
  if (collected.exitCode !== 0 && collected.stderr !== "") dependencies.emit(collected.stderr);
  await setupShowBarsStep(dependencies);
  const snapshots = await cachedSnapshots(dependencies.stateDirectory);
  dependencies.emit(renderTable(snapshots, dependencies.now(), dependencies.colorOutput));
  return succeed("");
}

export async function runCli(
  argumentsList: readonly string[],
  overrides: Partial<CliDependencies> = {}
): Promise<CliResult> {
  const capturedOutput: string[] = [];
  const hasOutputSink = overrides.emit !== undefined;
  const interactive = overrides.interactive ?? overrides.promptChoice !== undefined;
  const dependencies = {
    ...defaults(),
    ...overrides,
    interactive,
    ...(hasOutputSink ? {} : { emit: (line: string) => capturedOutput.push(line) })
  };
  const command = argumentsList[0] ?? "setup";
  try {
    // Only quota commands and the detached refresh maintain the cache.
    if (["setup", "sync", "snapshot", "config", "hooks", "terminal", "status",
      "refresh", "doctor", "export", "ingest", "init"].includes(command)) {
      await migrateLegacyClaudePoll(dependencies.stateDirectory).catch(() => undefined);
      await pruneSnapshotCache(dependencies.stateDirectory, Date.parse(dependencies.now())).catch(() => 0);
    }
    if (command === "--version" || command === "-v" || command === "version") {
      return succeed(packageJson.version);
    }
    if (command === "setup" || command === "statusline") {
      const result = command === "setup" ? await setupCommand(dependencies)
        : await statuslineCommand(dependencies, argumentsList);
      if (hasOutputSink || capturedOutput.length === 0) return result;
      return { ...result, stdout: [capturedOutput.join(NEWLINE), result.stdout].filter(Boolean).join(NEWLINE) };
    }
    if (command === "login") return await loginCommand(dependencies, argumentsList);
    if (command === "logout") return await logoutCommand(dependencies);
    if (command === "whoami") return await whoamiCommand(dependencies);
    if (command === "sync") return await syncCommand(dependencies, argumentsList.slice(1));
    if (command === "init") return await initCommand(dependencies);
    if (command === "snapshot") {
      return await snapshotCommand(dependencies, argumentsList);
    }
    if (command === "terminal") {
      return await terminalCommand(dependencies, argumentsList);
    }
    if (command === "config") {
      return await configCommand(dependencies, argumentsList);
    }
    if (command === "hook") {
      return await hookProtocolCommand(dependencies, argumentsList);
    }
    if (command === "event") {
      const { eventCommand } = await import("./activity/event.js");
      return await eventCommand(argumentsList, {
        ...dependencies,
        protectWindowsDirectory: (directory) => applyWindowsOwnerOnlyAcl(directory, dependencies.windowsAclRunner)
      });
    }
    if (command === "hooks") return await hooksCommand(dependencies, argumentsList);
    if (command === "status") {
      return await explicitStatusCommand(dependencies, argumentsList, dependencies.now());
    }
    if (command === "refresh") return await refreshCommand(dependencies);
    if (command === "doctor") return await doctorCommand(dependencies);
    if (command === "demo") {
      const now = dependencies.now();
      return succeed(
        renderTable(demoSnapshots(now), now, dependencies.colorOutput)
      );
    }
    if (command === "export") return await exportCommand(dependencies);
    if (command === "ingest") {
      return await ingestCommand(dependencies, argumentsList);
    }
    if (command === "help" || command === "--help" || command === "-h") {
      return succeed(help);
    }
    return fail(EXIT_USAGE, "openlimiter: unknown command.", help);
  } catch (error) {
    /*
     * The hook and statusline paths are invoked by another tool. They report
     * nothing rather than breaking their host. Every other command surfaces the
     * failure with a redacted message so a script can react to it.
     */
    if (command === "hook" || command === "event") return { exitCode: EXIT_OK, stdout: "", stderr: "" };
    /* A detached refresh writes to a discarded stream and has nobody to tell,
       so it fails quietly rather than leaving an exit code nothing reads. */
    if (command === "refresh") return { exitCode: EXIT_OK, stdout: "", stderr: "" };
    if (command === "statusline") {
      return { exitCode: EXIT_OK, stdout: "OpenLimiter UNKNOWN", stderr: "" };
    }
    if (error instanceof StorageDiagnosticError) {
      return fail(EXIT_FAILURE, error.message);
    }
    return fail(EXIT_FAILURE, "openlimiter: the command did not complete.");
  }
}
