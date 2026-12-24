import { GoTrueClient, type GoTrueClientOptions } from "@supabase/auth-js";
import { FunctionsClient } from "@supabase/functions-js";

export type { AuthChangeEvent, Session } from "@supabase/auth-js";

/**
 * The two parts of the hosted service this site speaks to: signing in, and its functions.
 *
 * The full Supabase library also brings live channels, file storage and a table client,
 * which no page here uses and every signed in page had to download. The parts below are
 * the same packages that library is made of, joined the way it joins them.
 */
export interface SupabaseClient {
  readonly auth: GoTrueClient;
  readonly functions: FunctionsClient;
}

export function createClient(
  url: string,
  key: string,
  { fetch: send, ...options }: GoTrueClientOptions & { fetch: typeof fetch },
): SupabaseClient {
  const base = url.endsWith("/") ? url : url + "/";
  const auth = new GoTrueClient({
    ...options,
    url: base + "auth/v1",
    headers: { Authorization: `Bearer ${key}`, apikey: key },
    fetch: send,
  });
  const functions = new FunctionsClient(base + "functions/v1", {
    customFetch: async (input, init) => {
      const { data } = await auth.getSession();
      // A key of the new kind is no token, so it never stands in for one.
      const bearer = data.session?.access_token ?? (/^sb_(publishable|secret)_/u.test(key) ? null : key);
      const headers = new Headers(init?.headers);
      if (!headers.has("apikey")) headers.set("apikey", key);
      if (bearer && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${bearer}`);
      return send(input, { ...init, headers });
    },
  });
  return { auth, functions };
}
