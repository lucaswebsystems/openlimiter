import { NextResponse, type NextRequest } from "next/server";
import { PHONE_COOKIE_PATH, PHONE_REFRESH_COOKIE, PHONE_TOKEN_COOKIE, phonePairOf } from "@/lib/phone-session";
import { freePhonePlace } from "@/lib/pro-device";

/**
 * Where the phone's two secrets stop being something JavaScript can read.
 *
 * Retrying a lost answer writes the same pair with the same absolute expiry.
 * Both cookies are HttpOnly, Secure and SameSite=Strict, scoped to this
 * path. The response body only confirms the write.
 *
 * DELETE tells the server first, because the credential it clears is the only
 * proof this phone has that the place is its own. It then clears both cookies
 * whatever the server answered: a phone can always forget. `freed` is true only
 * when the account is known to have the place back.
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
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return privateJson({ error: "invalid_body" }, { status: 400 });
  }
  const pair = phonePairOf(body);
  if (pair === null) return privateJson({ error: "invalid_body" }, { status: 400 });

  const now = Math.floor(Date.now() / 1_000);
  const response = privateJson({ ok: true });
  response.cookies.set(PHONE_TOKEN_COOKIE, pair.token, cookieOptions(pair.expiresAt - now));
  response.cookies.set(
    PHONE_REFRESH_COOKIE,
    pair.refreshCredential,
    cookieOptions(pair.refreshExpiresAt - now),
  );
  return response;
}

export async function DELETE(request: NextRequest): Promise<NextResponse> {
  const credential = request.cookies.get(PHONE_REFRESH_COOKIE)?.value;
  const response = privateJson({ ok: true, freed: credential ? await freePhonePlace(credential) : false });
  response.cookies.set(PHONE_TOKEN_COOKIE, "", cookieOptions(0));
  response.cookies.set(PHONE_REFRESH_COOKIE, "", cookieOptions(0));
  return response;
}
