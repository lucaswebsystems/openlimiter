import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  unlink,
  type FileHandle
} from "node:fs/promises";
import path from "node:path";
import {
  PROVIDER_CODES,
  buildAdvice,
  canonicalJson,
  claudeRowCounts,
  readClaudePoll,
  readSnapshotCache,
  resolveStateDirectory,
  writeFileAtomically,
  type ProviderCode,
  type Snapshot
} from "@openlimiter/core";
import {
  SPILL_CONTEXT_NOTICE,
  UNTRUSTED_CONTEXT_CLOSE,
  UNTRUSTED_CONTEXT_NOTICE,
  UNTRUSTED_CONTEXT_OPEN,
  boundAgentContext,
  buildAgentContext
} from "./claude-code.js";
import {
  HOSTED_CONTEXT_MAX_BYTES,
  HOSTED_CONTEXT_LEVELS,
  HOSTED_CONTEXT_METERS,
  HOSTED_CONTEXT_PROVIDERS,
  HOSTED_CONTEXT_ROUTING_KINDS,
  HOSTED_CONTEXT_ROUTING_REASONS,
  hostedPayloadLines,
  validateHostedContextBytes,
  type HostedContextTrust
} from "./hosted-context.js";

export const AGENT_CONTEXT_FILE_NAME = "openlimiter-agent-context.json";
export const AGENT_CONTEXT_SCHEMA = "openlimiter.agent_context";
export const AGENT_CONTEXT_VERSION = 1;
export const AGENT_CONTEXT_MAX_BYTES = 16_384;
export const AGENT_CONTEXT_MAX_AGE_MILLISECONDS = 15 * 60_000;
export const AGENT_CONTEXT_SPILL_FILE_NAME = "openlimiter-agent-context-spill.json";
export const AGENT_CONTEXT_SPILL_MAX_BYTES = 32_768;
export const HOSTED_CONTEXT_FILE_NAME = "openlimiter-pro-agent-context.json";

/**
 * Which durable snapshot cache commit a derived context describes.
 *
 * The prompt context is a view of the snapshot cache, and two ingestions can
 * commit in one order and reach this file in the other. The digest names the
 * exact committed rows and the instant names how recently they were observed,
 * so a write that lost the race can be recognised and dropped instead of
 * putting the injected context behind the cache it came from.
 */
export interface AgentContextCacheStamp {
  digest: string;
  observedAt: string;
}

interface AgentContextStampDocument {
  digest: string;
  observed_at: string;
}

interface AgentContextDocument {
  schema: typeof AGENT_CONTEXT_SCHEMA;
  version: typeof AGENT_CONTEXT_VERSION;
  generated_at: string;
  expires_at: string;
  source: "cli_snapshot" | "validated_spill";
  untrusted_data: true;
  context: string;
  cache_stamp?: AgentContextStampDocument;
}

const stampDigestPattern = /^[0-9a-f]{32}$/u;

/** Summarise one committed snapshot set as the stamp above. */
export function agentContextCacheStamp(
  snapshots: readonly Snapshot[]
): AgentContextCacheStamp {
  const observed = snapshots
    .map((snapshot) => Date.parse(snapshot.observedAt))
    .filter((value) => Number.isFinite(value));
  return {
    digest: createHash("sha256")
      .update(canonicalJson(snapshots))
      .digest("hex")
      .slice(0, 32),
    observedAt: observed.length === 0
      ? "NONE"
      : new Date(Math.max(...observed)).toISOString()
  };
}

type SafeBytes =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: "missing" | "oversized" | "unsafe" };

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

const openFlags = constants.O_RDONLY |
  (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

async function pathContainsLink(target: string): Promise<boolean> {
  const resolved = path.resolve(target);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      return true;
    }
  }
  return false;
}

async function readAtMost(handle: FileHandle, maximumBytes: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(maximumBytes + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      buffer.length - offset,
      offset
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

async function readBytesSafely(file: string, maximumBytes: number): Promise<SafeBytes> {
  if (await pathContainsLink(file)) return { ok: false, reason: "unsafe" };
  let handle: FileHandle;
  try {
    handle = await open(file, openFlags);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "missing" };
    return { ok: false, reason: "unsafe" };
  }
  try {
    const opened = await handle.stat();
    if (await pathContainsLink(file)) return { ok: false, reason: "unsafe" };
    if (!opened.isFile()) return { ok: false, reason: "unsafe" };
    if (opened.size > maximumBytes) return { ok: false, reason: "oversized" };
    const linked = await lstat(file);
    if (
      linked.isSymbolicLink() ||
      linked.dev !== opened.dev ||
      linked.ino !== opened.ino
    ) return { ok: false, reason: "unsafe" };
    const bytes = await readAtMost(handle, maximumBytes);
    return bytes.byteLength > maximumBytes
      ? { ok: false, reason: "oversized" }
      : { ok: true, bytes };
  } catch {
    return { ok: false, reason: "unsafe" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function safeRemove(file: string): Promise<void> {
  try {
    if (await pathContainsLink(file)) return;
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    await unlink(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sorted = [...expected].sort();
  return actual.length === sorted.length && actual.every((key, index) => key === sorted[index]);
}

function exactInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

const localProvider = new Set<string>(PROVIDER_CODES);
const localReason = new Set(["HEALTHY", "NEAR_CAP", "AT_CAP"]);
const localRecommendation = new Set(["PREFER", "NONE"]);
const localRecommendationReason = new Set([
  "LOWEST_USAGE",
  "ORDERED_TIE_BREAK",
  "NO_KNOWN_PROVIDER",
  "NO_FRESH_DATA",
  "NO_HEALTHY_PROVIDER"
]);
const hostedProvider = new Set(HOSTED_CONTEXT_PROVIDERS.map((value) => value.toUpperCase()));
const hostedMeter = new Set<string>(HOSTED_CONTEXT_METERS);
const hostedLevel = new Set<string>(HOSTED_CONTEXT_LEVELS);
const hostedKind = new Set<string>(HOSTED_CONTEXT_ROUTING_KINDS);
const hostedReason = new Set<string>(HOSTED_CONTEXT_ROUTING_REASONS);

function validIsoOrNone(value: string): boolean {
  if (value === "NONE" || exactInstant(value)) return true;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().replace(".000Z", "Z") === value;
}

function pairs(line: string): Map<string, string> | null {
  const fields = line.split(" ");
  const result = new Map<string, string>();
  for (const field of fields) {
    const separator = field.indexOf("=");
    if (separator <= 0 || separator === field.length - 1) return null;
    const key = field.slice(0, separator);
    if (result.has(key)) return null;
    result.set(key, field.slice(separator + 1));
  }
  return result;
}

function validRenderedLine(line: string): boolean {
  if (line === "schema=2" || line === SPILL_CONTEXT_NOTICE) return true;
  if (line.startsWith("reason=")) return localReason.has(line.slice(7));
  if (line.startsWith("recommendation_code=")) {
    return localRecommendation.has(line.slice("recommendation_code=".length));
  }
  if (line.startsWith("recommendation_provider=")) {
    const provider = line.slice("recommendation_provider=".length);
    return provider === "NONE" || localProvider.has(provider);
  }
  if (line.startsWith("recommendation_reason=")) {
    return localRecommendationReason.has(line.slice("recommendation_reason=".length));
  }
  if (line.startsWith("unknown=")) {
    const names = line.slice(8).split(",");
    return names.length <= PROVIDER_CODES.length &&
      names.every((name) => name === "NONE" || localProvider.has(name)) &&
      new Set(names).size === names.length;
  }
  if (line.startsWith("provider=")) {
    const fields = pairs(line);
    if (fields === null || [...fields.keys()].join(",") !==
      "provider,meter,state,usage_percent,reset_at") return false;
    const usage = Number(fields.get("usage_percent"));
    return localProvider.has(fields.get("provider") ?? "") &&
      /^[A-Z][A-Z0-9_]{0,63}$/u.test(fields.get("meter") ?? "") &&
      (fields.get("state") === "fresh" || fields.get("state") === "stale") &&
      Number.isFinite(usage) && usage >= 0 && usage <= 100 &&
      validIsoOrNone(fields.get("reset_at") ?? "");
  }
  if (line.startsWith("hosted_status ")) {
    const fields = pairs(line.slice("hosted_status ".length));
    if (fields === null || [...fields.keys()].join(",") !==
      "provider,meter,level,reset_at") return false;
    return hostedProvider.has(fields.get("provider") ?? "") &&
      hostedMeter.has(fields.get("meter") ?? "") &&
      hostedLevel.has(fields.get("level") ?? "") &&
      validIsoOrNone(fields.get("reset_at") ?? "");
  }
  if (line.startsWith("hosted_routing_hint ")) {
    const fields = pairs(line.slice("hosted_routing_hint ".length));
    if (fields === null || [...fields.keys()].join(",") !== "kind,provider,reason") return false;
    return hostedKind.has(fields.get("kind") ?? "") &&
      hostedProvider.has(fields.get("provider") ?? "") &&
      hostedReason.has(fields.get("reason") ?? "");
  }
  return false;
}

export function validatedUntrustedLines(context: string): string[] | null {
  if (
    context.includes("\r") ||
    context.includes("\0") ||
    Buffer.byteLength(context, "utf8") > AGENT_CONTEXT_SPILL_MAX_BYTES
  ) return null;
  const lines = context.split("\n");
  if (
    lines[0] !== UNTRUSTED_CONTEXT_OPEN ||
    lines[1] !== UNTRUSTED_CONTEXT_NOTICE ||
    lines.at(-1) !== UNTRUSTED_CONTEXT_CLOSE
  ) return null;
  const body = lines.slice(2, -1);
  return body.length > 0 && body.every(validRenderedLine) ? body : null;
}

function validStamp(value: unknown): boolean {
  if (!isRecord(value) || !exactKeys(value, ["digest", "observed_at"])) return false;
  const observed = value["observed_at"];
  return typeof value["digest"] === "string" &&
    stampDigestPattern.test(value["digest"]) &&
    (observed === "NONE" || exactInstant(observed));
}

function parseDocument(bytes: Buffer, now: string): AgentContextDocument | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  const baseKeys = [
    "context", "expires_at", "generated_at", "schema", "source", "untrusted_data", "version"
  ];
  if (!isRecord(value)) return null;
  const stamped = value["cache_stamp"] !== undefined;
  if (!exactKeys(value, stamped ? [...baseKeys, "cache_stamp"] : baseKeys)) return null;
  if (stamped && !validStamp(value["cache_stamp"])) return null;
  if (
    value["schema"] !== AGENT_CONTEXT_SCHEMA ||
    value["version"] !== AGENT_CONTEXT_VERSION ||
    value["untrusted_data"] !== true ||
    (value["source"] !== "cli_snapshot" && value["source"] !== "validated_spill") ||
    !exactInstant(value["generated_at"]) ||
    !exactInstant(value["expires_at"]) ||
    typeof value["context"] !== "string" ||
    validatedUntrustedLines(value["context"]) === null
  ) return null;
  const generated = Date.parse(value["generated_at"]);
  const expires = Date.parse(value["expires_at"]);
  const current = Date.parse(now);
  if (
    !Number.isFinite(current) ||
    generated > current + 5 * 60_000 ||
    expires <= generated ||
    expires > generated + AGENT_CONTEXT_MAX_AGE_MILLISECONDS ||
    current >= expires
  ) return null;
  return value as unknown as AgentContextDocument;
}

async function writeDocument(
  file: string,
  source: AgentContextDocument["source"],
  context: string,
  generatedAt: string,
  expiresAt: string,
  maximumBytes: number,
  stamp?: AgentContextCacheStamp
): Promise<void> {
  if (await pathContainsLink(file)) throw new Error("Unsafe agent context path");
  const document: AgentContextDocument = {
    schema: AGENT_CONTEXT_SCHEMA,
    version: AGENT_CONTEXT_VERSION,
    generated_at: generatedAt,
    expires_at: expiresAt,
    source,
    untrusted_data: true,
    context,
    ...(stamp === undefined
      ? {}
      : { cache_stamp: { digest: stamp.digest, observed_at: stamp.observedAt } })
  };
  const serialized = canonicalJson(document);
  if (Buffer.byteLength(serialized, "utf8") > maximumBytes) {
    throw new Error("Agent context is larger than accepted");
  }
  await writeFileAtomically(file, serialized);
  if (await pathContainsLink(file)) {
    await safeRemove(file);
    throw new Error("Unsafe agent context path");
  }
  if (process.platform !== "win32") await chmod(file, 0o600);
}

/* The context expires with the first reading it describes, and at the first
   reset ahead: advice from before a reset describes no window after it. */
function futureExpiry(snapshots: readonly Snapshot[], generated: number): number {
  const ceiling = generated + AGENT_CONTEXT_MAX_AGE_MILLISECONDS;
  const expiries = snapshots
    .flatMap((snapshot) => [Date.parse(snapshot.expiresAt), Date.parse(snapshot.resetAt ?? "")])
    .filter((value) => Number.isFinite(value) && value > generated);
  return Math.min(ceiling, ...(expiries.length === 0 ? [ceiling] : expiries));
}

/*
 * Derived context writers take FIFO turns per state directory.
 *
 * The turn covers reading the durable cache as well as replacing the file, so
 * two ingestions in one process cannot read the same cache state and then
 * write their views in the opposite order.
 */
const contextWriteQueues = new Map<string, Promise<void>>();

async function withContextWriteTurn<Result>(
  directory: string,
  action: () => Promise<Result>
): Promise<Result> {
  const resolved = path.resolve(directory);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const previousTurn = contextWriteQueues.get(key);
  let finishTurn: () => void = () => undefined;
  const currentTurn = new Promise<void>((resolve) => {
    finishTurn = resolve;
  });
  contextWriteQueues.set(key, currentTurn);
  if (previousTurn !== undefined) await previousTurn;
  try {
    return await action();
  } finally {
    finishTurn();
    if (contextWriteQueues.get(key) === currentTurn) contextWriteQueues.delete(key);
  }
}

/** Read the live context document already on disk, when there is one. */
async function currentDocument(
  file: string,
  now: string
): Promise<AgentContextDocument | null> {
  const read = await readBytesSafely(file, AGENT_CONTEXT_MAX_BYTES);
  return read.ok ? parseDocument(read.bytes, now) : null;
}

/**
 * Whether the document on disk already says something this write cannot improve.
 *
 * The cache stamp is asked first and the clock only afterwards, because the
 * two answer different questions. Different stamps mean the two writers hold
 * different commits, and the later observation is the newer view no matter
 * whose clock ran ahead: a machine whose time drifted forward must not be able
 * to publish older rows over newer ones. Only when both writers hold the same
 * commit does the clock decide, and then the later drawing is simply the
 * fresher rendering of identical data. A document without a stamp says nothing
 * about the cache and never wins.
 */
function supersedes(
  existing: AgentContextDocument | null,
  stamp: AgentContextCacheStamp,
  generated: number
): boolean {
  const existingStamp = existing?.cache_stamp;
  if (existing === null || existingStamp === undefined) return false;
  if (existingStamp.digest === stamp.digest) {
    const drawnAt = Date.parse(existing.generated_at);
    return Number.isFinite(drawnAt) && drawnAt > generated;
  }
  if (existingStamp.observed_at === "NONE" || stamp.observedAt === "NONE") return false;
  const existingObserved = Date.parse(existingStamp.observed_at);
  const observed = Date.parse(stamp.observedAt);
  return Number.isFinite(existingObserved) &&
    Number.isFinite(observed) &&
    existingObserved > observed;
}

/**
 * Replace the derived prompt context from the durable snapshot cache.
 *
 * The context is a view of the cache, never an independent record, so the
 * committed rows are reread inside the write turn and used in preference to
 * the caller's own list. An ingestion whose derived write lands after a later
 * commit therefore publishes the later commit's rows rather than its own, and
 * the stamp it leaves behind says which commit that was. The caller's list is
 * the fallback for a cache that cannot be read at all, which is what lets a
 * corrupt cache still clear this file.
 */
export async function writeAgentContextSnapshot(
  snapshots: readonly Snapshot[],
  directory: string | undefined,
  now: string,
  expectedProviders: readonly ProviderCode[] = PROVIDER_CODES
): Promise<void> {
  const base = directory ?? resolveStateDirectory();
  if (await pathContainsLink(base)) throw new Error("Unsafe agent context directory");
  await mkdir(base, { recursive: true, mode: 0o700 });
  if (await pathContainsLink(base)) throw new Error("Unsafe agent context directory");
  const file = path.join(base, AGENT_CONTEXT_FILE_NAME);
  await withContextWriteTurn(base, async () => {
    const cached = await readSnapshotCache(base, undefined, [], Date.parse(now));
    /* A cache that cannot be read falls back to the caller's rows, through the
       same Claude source predicate the reader applies. */
    const committed = cached.ok
      ? cached.snapshots
      : await readClaudePoll(base).then((pollOn) => snapshots.filter((row) => claudeRowCounts(row, pollOn)));
    const stamp = agentContextCacheStamp(committed);
    const existing = await currentDocument(file, now);
    if (supersedes(existing, stamp, Date.parse(now))) return;
    const view = contextFor(committed, now, expectedProviders);
    // A later generation time alone does not improve a still valid context.
    if (existing?.source === "cli_snapshot" && existing.cache_stamp?.digest === stamp.digest &&
        existing.context === view?.context && Date.parse(existing.expires_at) <= view.expires) return;
    await replaceContext(file, view, stamp);
  });
}

/** The context a set of rows describes now, or null when it describes nothing current. */
function contextFor(
  committed: readonly Snapshot[],
  now: string,
  expectedProviders: readonly ProviderCode[]
): { context: string; generated: number; expires: number } | null {
  const context = buildAgentContext(buildAdvice(committed, now, expectedProviders));
  const generated = Date.parse(now);
  if (context === "" || !Number.isFinite(generated)) return null;
  const expires = futureExpiry(committed, generated);
  return expires <= generated ? null : { context, generated, expires };
}

async function replaceContext(
  file: string,
  view: ReturnType<typeof contextFor>,
  stamp: AgentContextCacheStamp
): Promise<void> {
  if (view === null) {
    await safeRemove(file);
    return;
  }
  await writeDocument(
    file,
    "cli_snapshot",
    view.context,
    new Date(view.generated).toISOString(),
    new Date(view.expires).toISOString(),
    AGENT_CONTEXT_MAX_BYTES,
    stamp
  );
}

/**
 * Whether this read is still allowed to change anything on disk.
 *
 * A hook answers on a hard deadline. Once that deadline has passed the caller
 * has already emitted its fallback, so work still in flight repairs nothing and
 * must not leave a file behind that nobody asked for.
 */
function stillWritable(signal: AbortSignal | undefined): boolean {
  return signal?.aborted !== true;
}

async function localLines(
  directory: string,
  now: string,
  expectedProviders: readonly ProviderCode[],
  signal?: AbortSignal
): Promise<string[]> {
  const file = path.join(directory, AGENT_CONTEXT_FILE_NAME);
  const read = await readBytesSafely(file, AGENT_CONTEXT_MAX_BYTES);
  if (!read.ok) {
    if (read.reason === "oversized" && stillWritable(signal)) {
      await safeRemove(file);
    }
    return [];
  }
  const document = parseDocument(read.bytes, now);
  if (document === null || document.source !== "cli_snapshot") {
    if (stillWritable(signal)) {
      await safeRemove(file);
    }
    return [];
  }
  /* The context is a view of the cache, and a 2.1.5 terminal still writes
     it from rows the Claude switch does not select. So every read checks it
     against the guarded cache, and rebuilds it when the two disagree. */
  const cached = await readSnapshotCache(directory, undefined, [], Date.parse(now));
  if (!cached.ok) return [];
  const stamp = agentContextCacheStamp(cached.snapshots);
  if (document.cache_stamp?.digest === stamp.digest) {
    return validatedUntrustedLines(document.context) ?? [];
  }
  const view = contextFor(cached.snapshots, now, expectedProviders);
  if (stillWritable(signal)) {
    await withContextWriteTurn(directory, async () => await replaceContext(file, view, stamp))
      .catch(() => undefined);
  }
  return view === null ? [] : validatedUntrustedLines(view.context) ?? [];
}

async function hostedLines(
  directory: string,
  now: string,
  trust: HostedContextTrust | undefined,
  signal?: AbortSignal
): Promise<string[]> {
  if (trust === undefined) return [];
  const file = path.join(directory, HOSTED_CONTEXT_FILE_NAME);
  const read = await readBytesSafely(file, HOSTED_CONTEXT_MAX_BYTES);
  if (!read.ok) {
    if (read.reason === "oversized" && stillWritable(signal)) await safeRemove(file);
    return [];
  }
  const validated = validateHostedContextBytes(read.bytes, { ...trust, now });
  if (!validated.ok) {
    if (stillWritable(signal)) await safeRemove(file);
    return [];
  }
  return hostedPayloadLines(validated.envelope).sort((left, right) => {
    const leftLevel = / level=(60|80|90|reset)/u.exec(left)?.[1];
    const rightLevel = / level=(60|80|90|reset)/u.exec(right)?.[1];
    if (leftLevel !== undefined || rightLevel !== undefined) {
      const severity = (level: string | undefined): number =>
        level === "reset" ? 0 : Number(level ?? -1);
      const difference = severity(rightLevel) - severity(leftLevel);
      if (difference !== 0) return difference;
      const reset = (line: string): number => {
        const value = / reset_at=([^ ]+)/u.exec(line)?.[1];
        if (value === undefined || value === "NONE") return Number.POSITIVE_INFINITY;
        const time = Date.parse(value);
        return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
      };
      const nearest = reset(left) - reset(right);
      if (nearest !== 0) return nearest;
    }
    return left.localeCompare(right);
  });
}

/**
 * Replace the overflow file that sits beside the injected context.
 *
 * This writer owns its own failures. The spill is a convenience a person can
 * read later, not the context itself, and the caller is usually a hook that
 * has already read good data and is holding it. Losing that data because a
 * side file could not be replaced would turn a cosmetic problem into a silent
 * one, and in a hook a rejection nobody is left to catch ends the process, so
 * a write that cannot land gives up here and says nothing.
 */
async function updateSpill(directory: string, context: string, now: string): Promise<void> {
  const file = path.join(directory, AGENT_CONTEXT_SPILL_FILE_NAME);
  if (context === "") {
    await safeRemove(file);
    return;
  }
  const generated = Date.parse(now);
  if (!Number.isFinite(generated)) return;
  try {
    await writeDocument(
      file,
      "validated_spill",
      context,
      new Date(generated).toISOString(),
      new Date(generated + AGENT_CONTEXT_MAX_AGE_MILLISECONDS).toISOString(),
      AGENT_CONTEXT_SPILL_MAX_BYTES
    );
  } catch {
    await safeRemove(file);
  }
}

function lineSeverity(line: string): number {
  const hosted = / level=(60|80|90|reset)(?: |$)/u.exec(line)?.[1];
  if (hosted !== undefined) return hosted === "reset" ? 0 : Number(hosted);
  const local = / usage_percent=(\d+(?:\.\d+)?)(?: |$)/u.exec(line)?.[1];
  return local === undefined ? -1 : Number(local);
}

function lineReset(line: string): number {
  const value = / reset_at=([^ ]+)(?: |$)/u.exec(line)?.[1];
  if (value === undefined || value === "NONE") return Number.POSITIVE_INFINITY;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
}

function prioritizeOverflow(lines: readonly string[]): string[] {
  if (boundAgentContext(lines).spill === "") return [...lines];
  const indexed = lines.map((line, index) => ({ line, index }));
  const headers = indexed.filter(({ line }) =>
    !line.startsWith("provider=") &&
    !line.startsWith("hosted_status ") &&
    !line.startsWith("hosted_routing_hint ")
  );
  const statuses = indexed.filter(({ line }) =>
    line.startsWith("provider=") || line.startsWith("hosted_status ")
  );
  const highest = [...statuses].sort((left, right) =>
    lineSeverity(right.line) - lineSeverity(left.line) ||
    lineReset(left.line) - lineReset(right.line) ||
    left.index - right.index
  )[0];
  const nearest = [...statuses].sort((left, right) =>
    lineReset(left.line) - lineReset(right.line) ||
    lineSeverity(right.line) - lineSeverity(left.line) ||
    left.index - right.index
  ).find(({ index }) => index !== highest?.index &&
    Number.isFinite(lineReset(lines[index]!)));
  const routing = indexed.find(({ line }) => line.startsWith("hosted_routing_hint "));
  const priority = [
    ...headers,
    ...(highest === undefined ? [] : [highest]),
    ...(nearest === undefined ? [] : [nearest]),
    ...(routing === undefined ? [] : [routing])
  ];
  const selected = new Set(priority.map(({ index }) => index));
  return [
    ...priority.map(({ line }) => line),
    ...indexed.filter(({ index }) => !selected.has(index)).map(({ line }) => line)
  ];
}

export interface AgentContextReadOptions {
  hostedTrust?: HostedContextTrust;
  /**
   * Deadline for the caller that asked for this context.
   *
   * Once it is aborted the answer is already gone, so the read stops short of
   * every file mutation instead of repairing a cache nobody will look at.
   */
  signal?: AbortSignal;
}

export async function clearHostedAgentContext(directory?: string): Promise<void> {
  const base = directory ?? resolveStateDirectory();
  await Promise.all([
    safeRemove(path.join(base, HOSTED_CONTEXT_FILE_NAME)),
    safeRemove(path.join(base, AGENT_CONTEXT_SPILL_FILE_NAME))
  ]);
}

export async function agentContextFromCache(
  directory: string | undefined,
  now: string,
  expectedProviders: readonly ProviderCode[] = PROVIDER_CODES,
  options: AgentContextReadOptions = {}
): Promise<string> {
  const base = directory ?? resolveStateDirectory();
  if (!stillWritable(options.signal)) return "";
  const [local, hosted] = await Promise.all([
    localLines(base, now, expectedProviders, options.signal),
    hostedLines(base, now, options.hostedTrust, options.signal)
  ]);
  if (local.length === 0 && hosted.length === 0) {
    if (stillWritable(options.signal)) await updateSpill(base, "", now);
    return "";
  }
  const bounded = boundAgentContext(prioritizeOverflow([...local, ...hosted]));
  if (!stillWritable(options.signal)) return "";
  await updateSpill(base, bounded.spill, now);
  return bounded.context;
}

export async function agentContextSpillFromCache(
  directory: string | undefined,
  now: string
): Promise<string> {
  const base = directory ?? resolveStateDirectory();
  const read = await readBytesSafely(
    path.join(base, AGENT_CONTEXT_SPILL_FILE_NAME),
    AGENT_CONTEXT_SPILL_MAX_BYTES
  );
  if (!read.ok) return "";
  const document = parseDocument(read.bytes, now);
  if (document?.source !== "validated_spill") {
    await safeRemove(path.join(base, AGENT_CONTEXT_SPILL_FILE_NAME));
    return "";
  }
  return document.context;
}
