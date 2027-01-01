import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EmailCheck } from "./email-check";
import { checkMailboxes, type Confidence } from "./mailbox-check";

const supabase = {} as SupabaseClient;
const checks: EmailCheck[] = [
  { email: "good@example.com", verdict: "ok", reason: "" },
  { email: "gone@example.com", verdict: "ok", reason: "" },
  { email: "info@example.com", verdict: "risky", reason: "Role address" },
  { email: "bad", verdict: "invalid", reason: "Not a valid email address" },
];
const answers: Record<string, Confidence> = { "good@example.com": "HIGH", "gone@example.com": "LOW", "info@example.com": "HIGH" };
const credits = { reserve: vi.fn(), settle: vi.fn() };
beforeEach(() => {
  credits.reserve.mockReset().mockResolvedValue({ error: null });
  credits.settle.mockReset().mockResolvedValue(null);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("checkMailboxes", () => {
  it("charges one credit per address that passed the free checks", async () => {
    const { results, error } = await checkMailboxes(supabase, "u1", checks, { lookup: async (email) => answers[email], credits });
    expect(error).toBeNull();
    expect(results.map((item) => item.verdict)).toEqual(["ok", "invalid", "risky", "invalid"]);
    expect(credits.reserve.mock.calls[0][2]).toBe(3);
    expect(credits.settle.mock.calls[0][2]).toBe(3);
  });
  it("does not charge for addresses that could not be checked", async () => {
    const lookup = async (email: string) => { if (email.startsWith("gone")) throw new Error("throttled"); return answers[email]; };
    const { results } = await checkMailboxes(supabase, "u1", checks, { lookup, credits });
    expect(results[1].verdict).toBe("ok");
    expect(credits.settle.mock.calls[0][2]).toBe(2);
  });
  it("returns every credit when the service is down", async () => {
    const { error } = await checkMailboxes(supabase, "u1", checks, { lookup: async () => { throw new Error("denied"); }, credits });
    expect(error).toMatch(/not charged/);
    expect(credits.settle.mock.calls[0][2]).toBe(0);
  });
  it("checks nothing without enough credits", async () => {
    credits.reserve.mockResolvedValue({ error: "Insufficient email_discovery credits." });
    const lookup = vi.fn();
    expect((await checkMailboxes(supabase, "u1", checks, { lookup, credits })).error).toMatch(/Insufficient/);
    expect(lookup).not.toHaveBeenCalled();
  });
});
