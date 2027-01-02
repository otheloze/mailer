import type { SupabaseClient } from "@supabase/supabase-js";
import type { EmailCheck } from "./email-check";
import { FREE_MAILBOX_CHECKS } from "./email-verdicts";

/** Off until the customer-facing check is switched on. Each address checked uses one Bouncer credit. */
export const mailboxCheckEnabled = () => process.env.MAILBOX_CHECK_ENABLED === "true" && Boolean(process.env.BOUNCER_API_KEY);

/** Checks left on our Bouncer account; 0 if it cannot be read. */
export async function bouncerCredits() {
  try {
    const response = await fetch("https://api.usebouncer.com/v1.1/credits", { headers: { "x-api-key": process.env.BOUNCER_API_KEY ?? "" }, signal: AbortSignal.timeout(10_000), cache: "no-store" });
    return response.ok ? Number((await response.json() as { credits?: number }).credits ?? 0) : 0;
  } catch { return 0; }
}

export type MailboxResult = "deliverable" | "risky" | "undeliverable";
/** null means Bouncer could not tell; it does not charge for those, and neither do we. */
export type MailboxLookup = (email: string) => Promise<MailboxResult | null>;

/**
 * Bouncer's real-time check. Tested on 2027-01-01 with 100 addresses: 24 of 25 invented ones were undeliverable,
 * none of 25 delivered ones, and 32 of 50 that had bounced before. Amazon's own check could not spot invented ones.
 */
export const bouncerLookup: MailboxLookup = async (email) => {
  const response = await fetch(`https://api.usebouncer.com/v1.1/email/verify?${new URLSearchParams({ email, timeout: "10" })}`, {
    headers: { "x-api-key": process.env.BOUNCER_API_KEY ?? "" }, signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Bouncer answered ${response.status}`);
  const { status } = await response.json() as { status?: string };
  return status === "deliverable" || status === "risky" || status === "undeliverable" ? status : null;
};

export function applyResult(check: EmailCheck, result: MailboxResult | null): EmailCheck {
  if (!result) return check;
  if (result === "undeliverable") return { ...check, verdict: "invalid", reason: "Mailbox check: this address cannot receive email" };
  // A shared or throwaway inbox stays risky even when it exists.
  if (check.verdict === "risky") return check;
  if (result === "risky") return { ...check, verdict: "risky", reason: "Mailbox check: delivery to this address is uncertain" };
  return { ...check, verdict: "ok", reason: "Mailbox check: mailbox found" };
}

export type Claimed = { free: number; paid: number };
export type Allowance = { claim: (userId: string, count: number) => Promise<Claimed>; giveBack: (userId: string, unused: Claimed) => Promise<void> };

const allowanceFrom = (admin: SupabaseClient): Allowance => ({
  claim: async (userId, count) => {
    const { data, error } = await admin.rpc("claim_mailbox_checks", { p_user_id: userId, p_count: count, p_allowance: FREE_MAILBOX_CHECKS });
    if (error) throw new Error(`Could not read the mailbox check balance: ${error.message}`);
    return data as Claimed;
  },
  giveBack: async (userId, { free, paid }) => {
    const { error } = await admin.rpc("return_mailbox_checks", { p_user_id: userId, p_free: free, p_paid: paid });
    if (error) console.error("Could not return mailbox checks:", error.message);
  },
});

/** Free and bought checks the customer still has. */
export async function checkBalance(admin: SupabaseClient, userId: string) {
  const { data } = await admin.from("mailbox_check_allowance").select("*").eq("user_id", userId).maybeSingle();
  return { free: Math.max(0, FREE_MAILBOX_CHECKS - Number(data?.used ?? 0)), paid: Number(data?.paid ?? 0) };
}

/**
 * The optional paid check, for addresses that passed the free one. Free checks are used first, then bought ones.
 * `warning` says the balance ran out. `unchecked` counts addresses Bouncer could not check: they keep their
 * free result and are not charged.
 */
export async function checkMailboxes(
  admin: SupabaseClient, userId: string, checks: EmailCheck[],
  { lookup = bouncerLookup, allowance = allowanceFrom(admin), concurrency = 10, timeoutMs = 40_000 }: { lookup?: MailboxLookup; allowance?: Allowance; concurrency?: number; timeoutMs?: number } = {},
): Promise<{ results: EmailCheck[]; error: string | null; warning: string | null; unchecked: number }> {
  const all = [...new Set(checks.filter((check) => check.verdict !== "invalid").map((check) => check.email))];
  if (!all.length) return { results: checks, error: null, warning: null, unchecked: 0 };
  const claimed = await allowance.claim(userId, all.length);
  const total = claimed.free + claimed.paid;
  if (!total) return { results: checks, error: "You have no paid checks left. Buy a pack to continue.", warning: null, unchecked: 0 };
  const emails = all.slice(0, total);
  const warning = total < all.length ? `Your checks ran out: ${total} more address${total === 1 ? " was" : "es were"} checked. Buy a pack to check the rest.` : null;

  const found = new Map<string, MailboxResult>();
  const deadline = Date.now() + timeoutMs;
  let next = 0;
  let failure = "";
  await Promise.all(Array.from({ length: Math.min(concurrency, emails.length) }, async () => {
    while (next < emails.length && Date.now() < deadline) {
      const email = emails[next++];
      try {
        const result = await lookup(email);
        if (result) found.set(email, result);
      } catch (error) { failure = error instanceof Error ? error.message : String(error); }
    }
  }));
  if (failure) console.error("Some mailbox checks failed:", failure);
  const freeUsed = Math.min(claimed.free, found.size);
  const unused = { free: claimed.free - freeUsed, paid: claimed.paid - (found.size - freeUsed) };
  if (unused.free || unused.paid) await allowance.giveBack(userId, unused);
  if (!found.size) return { results: checks, error: "The paid check is unavailable right now. You were not charged.", warning: null, unchecked: 0 };
  return { results: checks.map((check) => applyResult(check, found.get(check.email) ?? null)), error: null, warning, unchecked: emails.length - found.size };
}
