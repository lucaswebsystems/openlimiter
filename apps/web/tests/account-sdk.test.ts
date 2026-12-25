import { describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/account-sdk";

const session = {
  access_token: "header.payload.signature", refresh_token: "r", token_type: "bearer",
  expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "u" },
};

function client(key: string, stored: object | null) {
  const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    void input; void init;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  const kept = new Map<string, string>(stored ? [["k", JSON.stringify(stored)]] : []);
  const made = createClient("https://ref.example.test", key, {
    fetch: send, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false, flowType: "pkce", storageKey: "k",
    storage: { getItem: (name) => kept.get(name) ?? null, setItem: (name, value) => void kept.set(name, value), removeItem: (name) => void kept.delete(name) },
  });
  const last = () => {
    const [input, init] = send.mock.lastCall!;
    const headers = new Headers(init?.headers);
    return { url: String(input), apikey: headers.get("apikey"), bearer: headers.get("authorization") };
  };
  return { made, last, send, kept };
}

describe("the account client", () => {
  it.each([200, 401])("shares one renewal and retries each request only once, even on %s", async status => {
    const { made, send } = client("sb_publishable_x", session);
    const renew = vi.spyOn(made.auth, "refreshSession");
    const bearers: (string | null)[] = [];
    send.mockImplementation(async (input, init) => {
      if (String(input).includes("/auth/v1/token")) return Response.json({ ...session, access_token: "renewed" });
      const bearer = new Headers(init?.headers).get("authorization");
      bearers.push(bearer);
      return Response.json({}, { status: bearer === "Bearer renewed" ? status : 401 });
    });
    const results = await Promise.all(["read_usage", "read_api_spend"].map(action =>
      made.functions.invoke("pro-service", { body: { action } })));
    expect(renew).toHaveBeenCalledTimes(1);
    expect(bearers).toEqual(["Bearer header.payload.signature", "Bearer header.payload.signature", "Bearer renewed", "Bearer renewed"]);
    for (const result of results) expect(result.error?.context.status ?? 200).toBe(status);
    await made.auth.dispose();
  });

  it("goes on with the session another tab renewed at the same moment", async () => {
    const { made, send, kept } = client("sb_publishable_x", session);
    send.mockImplementation(async (input, init) => {
      if (String(input).includes("/auth/v1/token")) {
        kept.set("k", JSON.stringify({ ...session, access_token: "theirs", refresh_token: "r2" }));
        return Response.json({ ...session, access_token: "ours" });
      }
      return Response.json({}, { status: new Headers(init?.headers).get("authorization") === "Bearer theirs" ? 200 : 401 });
    });
    const result = await made.functions.invoke("pro-service", { body: { action: "read_usage" } });
    expect(result.error).toBeNull();
    await made.auth.dispose();
  });

  it("never retries as a person who signed in during a refusal", async () => {
    const { made, send, kept } = client("sb_publishable_x", session);
    const renew = vi.spyOn(made.auth, "refreshSession");
    send.mockImplementation(async () => {
      kept.set("k", JSON.stringify({ ...session, user: { id: "other" }, access_token: "other" }));
      return Response.json({}, { status: 401 });
    });
    await made.functions.invoke("pro-service", { body: { action: "read_usage" } });
    expect(renew).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("calls a function as the person signed in", async () => {
    const { made, last } = client("sb_publishable_x", session);
    await made.functions.invoke("pro-service", { body: { action: "status" } });
    expect(last()).toEqual({
      url: "https://ref.example.test/functions/v1/pro-service", apikey: "sb_publishable_x", bearer: "Bearer header.payload.signature",
    });
  });

  it("never sends a new key as a token, and still sends an old one", async () => {
    const fresh = client("sb_publishable_x", null);
    await fresh.made.functions.invoke("cli-login", { body: {} });
    expect(fresh.last()).toMatchObject({ apikey: "sb_publishable_x", bearer: null });
    const old = client("eyJ.a.b", null);
    await old.made.functions.invoke("cli-login", { body: {} });
    expect(old.last()).toMatchObject({ apikey: "eyJ.a.b", bearer: "Bearer eyJ.a.b" });
  });

  it("asks the sign in service at its own address with the key", async () => {
    const { made, last } = client("sb_publishable_x", null);
    await made.auth.signInWithOtp({ email: "a@example.test" });
    expect(last()).toMatchObject({ apikey: "sb_publishable_x", bearer: "Bearer sb_publishable_x" });
    expect(last().url).toMatch(/^https:\/\/ref\.example\.test\/auth\/v1\/otp/u);
  });
});
