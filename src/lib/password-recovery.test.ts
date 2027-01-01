import { beforeEach, describe, expect, it, vi } from "vitest";
import { createClient as createSupabase, type SupabaseClient } from "@supabase/supabase-js";

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => state.client }));

import { GET } from "@/app/auth/callback/route";

const user = { id: "00000000-0000-4000-8000-000000000001", email: "ann@example.com", aud: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" };
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/** The real Supabase library, with only the network replaced. */
function browser() {
  const store = new Map<string, string>();
  return createSupabase("https://test.supabase.co", "anon", {
    auth: {
      flowType: "pkce", autoRefreshToken: false, detectSessionInUrl: false, persistSession: true,
      storage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value), removeItem: (key) => void store.delete(key) },
    },
    global: {
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/token")) return reply({ access_token: "a.b.c", refresh_token: "r", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user });
        if (url.includes("/signup")) return reply(user);
        return reply({});
      },
    },
  }) as SupabaseClient;
}

const openLink = async () => new URL((await GET(new Request("https://mymailmarket.com/auth/callback?code=abc"))).headers.get("location")!).pathname;

describe("emailed links", () => {
  let client: SupabaseClient;
  beforeEach(() => { client = browser(); state.client = client; });

  it("asks for a new password after a reset link", async () => {
    expect((await client.auth.resetPasswordForEmail("ann@example.com")).error).toBeNull();
    expect(await openLink()).toBe("/reset-password");
  });

  it("opens the dashboard after a sign-up confirmation", async () => {
    expect((await client.auth.signUp({ email: "ann@example.com", password: "long-password" })).error).toBeNull();
    expect(await openLink()).toBe("/dashboard");
  });

  it("does not mistake a confirmation for an earlier, unused reset request", async () => {
    await client.auth.resetPasswordForEmail("ann@example.com");
    await client.auth.signUp({ email: "ann@example.com", password: "long-password" });
    expect(await openLink()).toBe("/dashboard");
  });
});
