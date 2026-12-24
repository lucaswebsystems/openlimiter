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
  return { made, last };
}

describe("the account client", () => {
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
