import { SUPABASE_ANON_KEY, SUPABASE_URL } from "./pro";

/**
 * The three calls a device with no account session makes.
 *
 * A paired phone holds no Supabase session, only a read scoped device token, so
 * these go out as plain requests rather than through the account client. Each
 * one returns the status and the parsed body untouched, because the decision
 * about what a response means belongs to the pure state machine in
 * lib/pairing.ts rather than to the transport.
 *
 * Nothing here logs, stores or prints a token or a code.
 */

export interface HostedResponse {
  status: number;
  body: unknown;
}

const UNREACHABLE: HostedResponse = { status: 0, body: null };

export function retryablePairingResponse(status: number): boolean {
  return status === 0 || status === 408 || status === 425 || status === 429 || (status >= 500 && status < 600);
}

async function post(
  fn: string,
  body: Record<string, unknown>,
  deviceToken?: string,
): Promise<HostedResponse> {
  if (SUPABASE_URL === "" || SUPABASE_ANON_KEY === "") return UNREACHABLE;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    apikey: SUPABASE_ANON_KEY,
    authorization: `Bearer ${SUPABASE_ANON_KEY}`,
  };
  if (deviceToken !== undefined && deviceToken !== "") {
    headers["x-openlimiter-entitlement"] = deviceToken;
  }
  try {
    const response = await fetch(`${SUPABASE_URL}/functions/v1/${fn}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      cache: "no-store",
      ...(body.action === "claim" || body.action === "poll" ? { signal: AbortSignal.timeout(10_000) } : {}),
      // Shorter than the ten seconds the phone itself waits for this route.
      ...(body.action === "phone_unpair" ? { signal: AbortSignal.timeout(5_000) } : {}),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { status: response.status, body: parsed };
  } catch {
    return UNREACHABLE;
  }
}

export interface ClaimDevice {
  name: string;
  platform: string;
  user_agent_hash: string;
}

/** Claim a pairing code. The code travels in the body and nowhere else. */
export function claimPairingCode(code: string, device: ClaimDevice, proof?: string): Promise<HostedResponse> {
  return post("pair-device", { action: "claim", code, device, claim_proof: proof });
}

/** A receipt confirms the saved answer without sending either credential back. */
export function pollPairingClaim(claimId: string, proof?: string, receipt?: string): Promise<HostedResponse> {
  return post("pair-device", {
    action: "poll", claim_id: claimId, claim_proof: proof, delivery_receipt: receipt,
  });
}

/** Read the account's current meters with a read scoped device token. */
export function readDeviceSnapshots(deviceToken: string): Promise<HostedResponse> {
  return post("pro-service", { action: "read_snapshots" }, deviceToken);
}

/**
 * Trade a refresh credential for the next read token.
 *
 * The credential is single use and travels only in the body of this call. The
 * server answers a fresh pair even when the old read token has expired, and
 * honours the credential this call replaces once more inside its grace, which
 * is what makes a lost answer recoverable. A revoked epoch answers 401, the
 * same shape as every other refusal here.
 */
export function renewPhoneCredential(refreshCredential: string): Promise<HostedResponse> {
  return post("pro-service", { action: "phone_renew", refresh_credential: refreshCredential });
}

/** Give the account its device place back. True only when the server says so. */
export async function freePhonePlace(refreshCredential: string): Promise<boolean> {
  const { status, body } = await post("pro-service", { action: "phone_unpair", refresh_credential: refreshCredential });
  return status === 200 && (body as { unpaired?: unknown } | null)?.unpaired === true;
}

/** Rotate a device token before it expires. Retried with the same request id. */
export function refreshDeviceToken(
  deviceToken: string,
  requestId: string,
): Promise<HostedResponse> {
  return post("entitlement", { action: "refresh", request_id: requestId }, deviceToken);
}
