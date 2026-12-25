/**
 * The one hosted surface the CLI ever talks to: OpenLimiter's own hub.
 *
 * Closed the same way the acquisition transport in the core package is closed:
 * one function per endpoint, a fixed method and a fixed shape, and a transport
 * that is handed a request built from that list rather than a caller supplied
 * URL. Nothing here reaches a provider's own API; that is the acquisition
 * path's job. This is the sign in, the token renewal and the sync upload, and
 * nothing else.
 *
 * The hub's address is a public project reference, not a secret, and travels
 * as a constant. The anon key is a Supabase publishable key, which is meant to
 * ship inside a client, but this build was not handed a literal value for it,
 * so it is read from the environment at run time. A build with no key
 * configured answers every hub command with "not configured" rather than
 * sending a request with an empty credential.
 */
import { hostname } from "node:os";
import { OPENLIMITER_USER_AGENT, readBoundedResponse } from "@openlimiter/core";

/** The project this build talks to, absent a build time override. */
export const DEFAULT_HUB_URL = "https://dsaonzonizvxtxgclwud.supabase.co";

/** The hub's publishable key: public by design, shipped in every client, overridable through OPENLIMITER_SUPABASE_ANON_KEY. */
export const DEFAULT_HUB_PUBLISHABLE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRzYW9uem9uaXp2eHR4Z2Nsd3VkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODczMzQ2NjUsImV4cCI6MjEwMjkxMDY2NX0._HoDeczRScWuN5B_xXUlPFfxGbGj6Je3UodVgVsXjQA";

/** One request's total budget, connect to last body byte. */
export const HUB_TIMEOUT_MILLISECONDS = 15_000;

/** Largest response body accepted before this build stops reading it. */
export const MAX_HUB_RESPONSE_BYTES = 1_048_576;

/** Largest request body this build will ever send to the hub. */
export const MAX_HUB_REQUEST_BYTES = 131_072;

function envValue(
  environment: Readonly<Record<string, string | undefined>>,
  key: string
): string {
  const value = environment[key];
  return value === undefined ? "" : value;
}

/**
 * The hub's base address: the project host by default, or any address an
 * override explicitly names, https only either way.
 *
 * An unset override is the project host, always https because the constant
 * above is. A set override is honoured for whatever host it names, which is
 * what a non production build or a test needs, but never over plain http: a
 * device flow's code, a sync upload and a renewal's refresh credential all
 * travel here, and an override that quietly downgraded any one of those to
 * http would be a credential leak nobody asked for. An override that fails
 * this bar, http or simply unreadable as a URL, is treated the same as one
 * that was never set.
 */
export function hubBaseUrl(environment: Readonly<Record<string, string | undefined>>): string {
  const configured = envValue(environment, "OPENLIMITER_SUPABASE_URL");
  if (configured === "") return DEFAULT_HUB_URL;
  try {
    if (new URL(configured).protocol !== "https:") return DEFAULT_HUB_URL;
  } catch {
    return DEFAULT_HUB_URL;
  }
  return configured;
}

/** The publishable key: the environment override when set, the shipped default otherwise, and the literal off disables the hub. */
export function hubAnonKey(environment: Readonly<Record<string, string | undefined>>): string {
  const configured = envValue(environment, "OPENLIMITER_SUPABASE_ANON_KEY");
  if (configured === "off") return "";
  return configured === "" ? DEFAULT_HUB_PUBLISHABLE_KEY : configured;
}

/** Whether the hub has enough configuration to be asked anything at all. */
export function hubConfigured(environment: Readonly<Record<string, string | undefined>>): boolean {
  return hubAnonKey(environment).length > 0;
}

export type HubEndpointId = "cli_login" | "grant_renew" | "sync_snapshots";

const HUB_FUNCTION_PATHS: Readonly<Record<HubEndpointId, string>> = {
  cli_login: "/functions/v1/cli-login",
  grant_renew: "/functions/v1/pro-service",
  sync_snapshots: "/functions/v1/sync-snapshots"
};

export interface HubRequest {
  readonly endpoint: HubEndpointId;
  readonly url: string;
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface HubReply {
  readonly status: number;
  readonly body: string;
  readonly retryAfterSeconds?: number | null;
}

export type HubTransport = (request: HubRequest, signal?: AbortSignal) => Promise<HubReply>;

function baseHeaders(anonKey: string): Record<string, string> {
  return {
    apikey: anonKey,
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": OPENLIMITER_USER_AGENT
  };
}

function buildRequest(
  environment: Readonly<Record<string, string | undefined>>,
  endpoint: HubEndpointId,
  body: unknown,
  bearer?: string
): HubRequest | null {
  if (!hubConfigured(environment)) return null;
  const encoded = JSON.stringify(body);
  if (encoded.length > MAX_HUB_REQUEST_BYTES) return null;
  const headers = baseHeaders(hubAnonKey(environment));
  if (bearer !== undefined) headers["authorization"] = "Bearer " + bearer;
  return {
    endpoint,
    url: hubBaseUrl(environment).replace(/\/$/u, "") + HUB_FUNCTION_PATHS[endpoint],
    method: "POST",
    headers,
    body: encoded
  };
}

/** This computer's name, short and plain enough to print on the approval page. */
export function terminalLabel(name = hostname()): string {
  const clean = name.split(".")[0]!.normalize("NFC").replace(/[^\p{L}\p{N} _-]/gu, "").trim();
  return [...clean].slice(0, 40).join("").trimEnd();
}

/** The device flow's first call: mint a user code and a device code. */
export function cliLoginStartRequest(
  environment: Readonly<Record<string, string | undefined>>,
  clientProofHash?: string,
  label?: string
): HubRequest | null {
  if (clientProofHash !== undefined && !CLIENT_PROOF_PATTERN.test(clientProofHash)) return null;
  return buildRequest(environment, "cli_login", {
    action: "start",
    ...(clientProofHash === undefined ? {} : { client_proof_hash: clientProofHash }),
    ...(label ? { device_label: label } : {})
  });
}

/** Shape of a device code this build will still poll with. */
const DEVICE_CODE_PATTERN = /^[A-Za-z0-9_.-]{8,256}$/u;
const CLIENT_PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

/** The device flow's poll: ask whether somebody has approved the code yet. */
export function cliLoginPollRequest(
  environment: Readonly<Record<string, string | undefined>>,
  deviceCode: string,
  clientProof?: string
): HubRequest | null {
  if (!DEVICE_CODE_PATTERN.test(deviceCode) || (clientProof !== undefined && !CLIENT_PROOF_PATTERN.test(clientProof))) {
    return null;
  }
  return buildRequest(
    environment,
    "cli_login",
    clientProof === undefined
      ? { action: "poll", device_code: deviceCode }
      : { action: "poll", device_code: deviceCode, client_proof: clientProof }
  );
}

/** Shape of a refresh credential this build will still spend. */
const REFRESH_CREDENTIAL_PATTERN = /^[\x21-\x7E]{16,4096}$/u;

export function cliLogoutRequest(
  environment: Readonly<Record<string, string | undefined>>,
  deviceId: string,
  refreshCredential: string
): HubRequest | null {
  if (!REFRESH_CREDENTIAL_PATTERN.test(refreshCredential)) return null;
  return buildRequest(environment, "cli_login", {
    action: "logout",
    device_id: deviceId,
    refresh_credential: refreshCredential
  });
}

/** Trade a refresh credential for a new token, rotating the credential. */
export function grantRenewRequest(
  environment: Readonly<Record<string, string | undefined>>,
  refreshCredential: string
): HubRequest | null {
  if (!REFRESH_CREDENTIAL_PATTERN.test(refreshCredential)) return null;
  return buildRequest(environment, "grant_renew", {
    action: "grant_renew",
    refresh_credential: refreshCredential
  });
}

/** Shape of a bearer token this build will still send. */
const BEARER_TOKEN_PATTERN = /^[\x21-\x7E]{16,32768}$/u;

/** Acknowledge delivery of an approved grant without sending a bearer header. */
export function cliLoginAckRequest(
  environment: Readonly<Record<string, string | undefined>>,
  deviceCode: string,
  token: string,
  clientProof: string
): HubRequest | null {
  if (
    !DEVICE_CODE_PATTERN.test(deviceCode) ||
    !BEARER_TOKEN_PATTERN.test(token) ||
    !CLIENT_PROOF_PATTERN.test(clientProof)
  ) {
    return null;
  }
  return buildRequest(environment, "cli_login", {
    action: "ack",
    device_code: deviceCode,
    token,
    client_proof: clientProof
  });
}

/** Upload one sync envelope under the signed in account. */
export function syncSnapshotsRequest(
  environment: Readonly<Record<string, string | undefined>>,
  token: string,
  envelope: unknown
): HubRequest | null {
  if (!BEARER_TOKEN_PATTERN.test(token)) return null;
  return buildRequest(environment, "sync_snapshots", envelope, token);
}

/**
 * The transport the product uses, built on the runtime's own fetch.
 *
 * Redirects are refused, the body is bounded before it is decoded, and the
 * whole request lives under one deadline, exactly as the acquisition
 * transport in the core package does it.
 */
export function createFetchHubTransport(
  fetchImplementation: typeof globalThis.fetch = globalThis.fetch
): HubTransport {
  return async (request, signal) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HUB_TIMEOUT_MILLISECONDS);
    const forwardAbort = (): void => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    try {
      const response = await fetchImplementation(request.url, {
        method: request.method,
        headers: { ...request.headers },
        redirect: "error",
        signal: controller.signal,
        body: request.body
      });
      const retryAfter = parseRetryAfterSeconds(response.headers.get("retry-after"));
      const buffer = await readBoundedResponse(response, MAX_HUB_RESPONSE_BYTES, controller);
      if (buffer === null) {
        return { status: response.status, body: "", retryAfterSeconds: retryAfter };
      }
      return {
        status: response.status,
        body: new TextDecoder("utf-8", { fatal: false }).decode(buffer),
        retryAfterSeconds: retryAfter
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forwardAbort);
    }
  };
}

function parseRetryAfterSeconds(value: string | null): number | null {
  if (value === null) return null;
  const seconds = Number(value.trim());
  return Number.isFinite(seconds) && seconds >= 0 && seconds <= 86_400 ? seconds : null;
}

/** Parse a hub response body as JSON, or hand back nothing readable. */
export function parseHubJson(body: string): Record<string, unknown> | null {
  if (body.length === 0 || body.length > MAX_HUB_RESPONSE_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
