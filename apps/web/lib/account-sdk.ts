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
  const timed: typeof fetch = (input, init) =>
    send(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(25_000) });
  const auth = new GoTrueClient({
    ...options,
    url: base + "auth/v1",
    headers: { Authorization: `Bearer ${key}`, apikey: key },
    fetch: timed,
  });
  let renewal: ReturnType<typeof auth.refreshSession> | undefined;
  const functions = new FunctionsClient(base + "functions/v1", {
    customFetch: async (input, init) => {
      const { data } = await auth.getSession();
      // A key of the new kind is no token, so it never stands in for one.
      const bearer = data.session?.access_token ?? (/^sb_(publishable|secret)_/u.test(key) ? null : key);
      const headers = new Headers(init?.headers);
      if (!headers.has("apikey")) headers.set("apikey", key);
      // A caller naming its own token must never be switched to another one.
      if (!bearer || headers.has("Authorization")) return timed(input, { ...init, headers });
      headers.set("Authorization", `Bearer ${bearer}`);
      const response = await timed(input, { ...init, headers });
      if (response.status !== 401 || !data.session || init?.signal?.aborted) return response;
      // The server clock can expire a token before this computer would renew it.
      const owner = data.session.user.id;
      let { data: { session } } = await auth.getSession();
      if (session?.user.id !== owner) return response;
      if (session.access_token === bearer) {
        renewal ??= auth.refreshSession().finally(() => { renewal = undefined; });
        // Another tab may have renewed first. This renewal is then dropped, and the stored session is new all the same.
        await renewal;
        session = (await auth.getSession()).data.session;
      }
      if (session?.user.id !== owner || session.access_token === bearer || init?.signal?.aborted) return response;
      headers.set("Authorization", `Bearer ${session.access_token}`);
      return timed(input, { ...init, headers });
    },
  });
  return { auth, functions };
}
