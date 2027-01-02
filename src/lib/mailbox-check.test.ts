import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EmailCheck } from "./email-check";
import { bouncerLookup, checkMailboxes, type MailboxResult } from "./mailbox-check";

const db = {} as SupabaseClient;
const checks: EmailCheck[] = [
  { email: "good@example.com", verdict: "ok", reason: "" },
  { email: "gone@example.com", verdict: "ok", reason: "" },
  { email: "info@example.com", verdict: "risky", reason: "Role address" },
  { email: "bad", verdict: "invalid", reason: "Not a valid email address" },
];
const answers: Record<string, MailboxResult> = { "good@example.com": "deliverable", "gone@example.com": "undeliverable", "info@example.com": "deliverable" };
const answer = async (email: string) => answers[email];
const allowance = { claim: vi.fn(), giveBack: vi.fn() };
const run = (lookup: (email: string) => Promise<MailboxResult> = answer) => checkMailboxes(db, "u1", checks, { lookup, allowance, concurrency: 1 });
beforeEach(() => {
  allowance.claim.mockReset().mockResolvedValue({ free: 0, paid: 3 });
  allowance.giveBack.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("checkMailboxes", () => {
  it("uses one check for each address that passed the free one", async () => {
    const { results, error, warning } = await run();
    expect([error, warning]).toEqual([null, null]);
    expect(results.map((item) => item.verdict)).toEqual(["ok", "invalid", "risky", "invalid"]);
    expect(allowance.claim).toHaveBeenCalledWith("u1", 3);
    expect(allowance.giveBack).not.toHaveBeenCalled();
  });
  it("gives back checks for addresses that could not be checked, using free ones first", async () => {
    allowance.claim.mockResolvedValue({ free: 1, paid: 2 });
    const { results, unchecked } = await run(async (email) => { if (email.startsWith("gone")) throw new Error("throttled"); return answers[email]; });
    expect(results[1].verdict).toBe("ok");
    expect(unchecked).toBe(1);
    expect(allowance.giveBack).toHaveBeenCalledWith("u1", { free: 0, paid: 1 });
  });
  it("gives everything back when the service is down", async () => {
    allowance.claim.mockResolvedValue({ free: 1, paid: 2 });
    expect((await run(async () => { throw new Error("denied"); })).error).toMatch(/not charged/);
    expect(allowance.giveBack).toHaveBeenCalledWith("u1", { free: 1, paid: 2 });
  });
  it("checks what the balance covers and says when it ran out", async () => {
    allowance.claim.mockResolvedValue({ free: 0, paid: 2 });
    const lookup = vi.fn(answer);
    expect((await run(lookup)).warning).toMatch(/ran out: 2 more addresses/);
    expect(lookup).toHaveBeenCalledTimes(2);
    allowance.claim.mockResolvedValue({ free: 0, paid: 0 });
    expect((await run(lookup)).error).toMatch(/no paid checks left/);
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});

describe("bouncerLookup", () => {
  const reply = (body: object, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
  afterEach(() => { vi.unstubAllGlobals(); });
  it("passes on Bouncer's answer and treats unknown as not checked", async () => {
    reply({ status: "undeliverable" });
    expect(await bouncerLookup("a@example.com")).toBe("undeliverable");
    reply({ status: "unknown" });
    expect(await bouncerLookup("a@example.com")).toBeNull();
  });
  it("fails, so nothing is charged, when Bouncer refuses the request", async () => {
    reply({ error: "no credits" }, 402);
    await expect(bouncerLookup("a@example.com")).rejects.toThrow("402");
  });
});
