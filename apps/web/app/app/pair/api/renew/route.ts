import { NextResponse, type NextRequest } from "next/server";
import { renewPhoneCredential } from "@/lib/pro-device";
import {
  PHONE_COOKIE_PATH,
  PHONE_REFRESH_COOKIE,
  PHONE_TOKEN_COOKIE,
  phoneTokenDeviceId,
  renewPhonePair,
} from "@/lib/phone-session";

/**
 * Trade the refresh cookie for a fresh pair, entirely on the server.
 *
 * The browser can name its device. The refresh credential travels only as the
 * HttpOnly cookie this same path already holds, so this route is the one
 * place it is ever read back out. A successful renewal rotates both cookies
 * and answers only the new expiry, never either secret. The one answer that
 * ends the pairing is the server's explicit revoked epoch signal
 * (`isRevokedEpochResponse`); every other failure, a dead credential, a
 * closed connection, a 5xx, leaves the cookies exactly as they were so the
 * next attempt can still succeed.
 */

export const runtime = "nodejs";

function privateJson(body: unknown, init: ResponseInit = {}): NextResponse {
  const headers = new Headers(init.headers);
  headers.set("Cache-Control", "private, no-store");
  return NextResponse.json(body, { ...init, headers });
}

function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true as const,
    secure: true as const,
    sameSite: "strict" as const,
    path: PHONE_COOKIE_PATH,
    maxAge: Math.max(0, Math.floor(maxAgeSeconds)),
  };
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const refreshCredential = request.cookies.get(PHONE_REFRESH_COOKIE)?.value ?? "";
  if (refreshCredential === "") {
    return privateJson({ error: "no_pair" }, { status: 401 });
  }

  // Older tabs send no body. An expired read cookie can also be absent.
  const cookieDevice = phoneTokenDeviceId(request.cookies.get(PHONE_TOKEN_COOKIE)?.value ?? "");
  let deviceId = cookieDevice;
  try {
    const raw = await request.text();
    if (raw !== "") {
      const id: unknown = JSON.parse(raw)?.device_id;
      if (typeof id !== "string" || !id) return privateJson({ error: "invalid_body" }, { status: 400 });
      if (cookieDevice && cookieDevice !== id) return privateJson({ error: "superseded" }, { status: 409 });
      deviceId = id;
    }
  } catch {
    return privateJson({ error: "invalid_body" }, { status: 400 });
  }

  const placeholder = { token: "", expiresAt: 0, refreshCredential, refreshExpiresAt: 0 };
  const outcome = await renewPhonePair(placeholder, async (credential) => {
    const response = await renewPhoneCredential(credential);
    /* The hosted service uses 401 for an expired refresh credential. Turn that
       server answer into the route's explicit permanent no_pair reason while
       leaving the pure renewal helper's generic 401 contract intact. */
    return response.status === 401 ? { ...response, body: { error: "no_pair" } } : response;
  });

  if (outcome.kind === "revoked") {
    const response = privateJson({ error: "revoked" }, { status: 403 });
    response.cookies.set(PHONE_TOKEN_COOKIE, "", cookieOptions(0));
    response.cookies.set(PHONE_REFRESH_COOKIE, "", cookieOptions(0));
    return response;
  }
  if (outcome.kind === "unpaired") {
    return privateJson({ error: "no_pair" }, { status: 401 });
  }
  if (outcome.kind !== "renewed") {
    return privateJson({ error: "unavailable" }, { status: 503 });
  }

  // The service has already rotated the credential, so a newer pairing in this
  // browser keeps working only if its new pair is stored here too.
  const superseded = deviceId !== undefined && phoneTokenDeviceId(outcome.pair.token) !== deviceId;
  const now = Math.floor(Date.now() / 1_000);
  const response = superseded
    ? privateJson({ error: "superseded" }, { status: 409 })
    : privateJson({ expires_at: outcome.pair.expiresAt });
  response.cookies.set(
    PHONE_TOKEN_COOKIE,
    outcome.pair.token,
    cookieOptions(outcome.pair.expiresAt - now),
  );
  response.cookies.set(
    PHONE_REFRESH_COOKIE,
    outcome.pair.refreshCredential,
    cookieOptions(outcome.pair.refreshExpiresAt - now),
  );
  return response;
}
