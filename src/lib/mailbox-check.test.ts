import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EmailCheck } from "./email-check";
import { checkMailboxes, type Confidence } from "./mailbox-check";

const db = {} as SupabaseClient;
const checks: EmailCheck[] = [
  { email: "good@example.com", verdict: "ok", reason: "" },
  { email: "gone@example.com", verdict: "ok", reason: "" },
  { email: "info@example.com", verdict: "risky", reason: "Role address" },
  { email: "bad", verdict: "invalid", reason: "Not a valid email address" },
];
const answers: Record<string, Confidence> = { "good@example.com": "MEDIUM", "gone@example.com": "LOW", "info@example.com": "MEDIUM" };
const answer = async (email: string) => answers[email];
const credits = { reserve: vi.fn(), settle: vi.fn() };
const allowance = { claim: vi.fn(), giveBack: vi.fn() };
const run = (lookup: (email: string) => Promise<Confidence> = answer) => checkMailboxes(db, db, "u1", checks, { lookup, credits, allowance, concurrency: 1 });
beforeEach(() => {
  credits.reserve.mockReset().mockResolvedValue({ error: null });
  credits.settle.mockReset().mockResolvedValue(null);
  allowance.claim.mockReset().mockResolvedValue(0);
  allowance.giveBack.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("checkMailboxes", () => {
  it("charges 20 email credits per address that passed the free checks", async () => {
    const { results, error } = await run();
    expect(error).toBeNull();
    expect(results.map((item) => item.verdict)).toEqual(["ok", "invalid", "risky", "invalid"]);
    expect(credits.reserve.mock.calls[0].slice(1, 3)).toEqual(["email_sending", 60]);
    expect(credits.settle.mock.calls[0][2]).toBe(60);
  });
  it("uses free checks before credits", async () => {
    allowance.claim.mockResolvedValue(2);
    await run();
    expect(credits.reserve.mock.calls[0][2]).toBe(20);
    expect(credits.settle.mock.calls[0][2]).toBe(20);
  });
  it("charges nothing while free checks cover everything", async () => {
    allowance.claim.mockResolvedValue(3);
    expect((await run()).results[1].verdict).toBe("invalid");
    expect(credits.reserve).not.toHaveBeenCalled();
    expect(credits.settle).not.toHaveBeenCalled();
  });
  it("does not charge for addresses that could not be checked", async () => {
    const { results } = await run(async (email) => { if (email.startsWith("gone")) throw new Error("throttled"); return answers[email]; });
    expect(results[1].verdict).toBe("ok");
    expect(credits.settle.mock.calls[0][2]).toBe(40);
  });
  it("returns free checks and credits when the service is down", async () => {
    allowance.claim.mockResolvedValue(1);
    expect((await run(async () => { throw new Error("denied"); })).error).toMatch(/not charged/);
    expect(allowance.giveBack).toHaveBeenCalledWith("u1", 1);
    expect(credits.settle.mock.calls[0][2]).toBe(0);
  });
  it("without credits, runs only the free checks and says so", async () => {
    credits.reserve.mockResolvedValue({ error: "Insufficient email_sending credits. Available: 0, required: 20." });
    allowance.claim.mockResolvedValue(2);
    const lookup = vi.fn(answer);
    expect((await run(lookup)).warning).toMatch(/2 mailboxes were checked.*Not enough email credits/);
    expect(lookup).toHaveBeenCalledTimes(2);
    allowance.claim.mockResolvedValue(0);
    expect((await run(lookup)).error).toMatch(/Not enough email credits/);
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
