import type { SupabaseClient } from "@supabase/supabase-js";
import { reserveCredits, settleCredits } from "./credits";
import type { EmailCheck } from "./email-check";
import { FREE_MAILBOX_CHECKS, MAILBOX_CHECK_CREDITS } from "./email-verdicts";

/** Off until the customer-facing check is switched on. Each address checked uses one Bouncer credit. */
export const mailboxCheckEnabled = () => process.env.MAILBOX_CHECK_ENABLED === "true" && Boolean(process.env.BOUNCER_API_KEY);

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

export type Allowance = { claim: (userId: string, count: number) => Promise<number>; giveBack: (userId: string, count: number) => Promise<void> };
type Credits = { reserve: typeof reserveCredits; settle: typeof settleCredits };

const freeChecks = (admin: SupabaseClient): Allowance => ({
  claim: async (userId, count) => {
    const { data, error } = await admin.rpc("claim_free_mailbox_checks", { p_user_id: userId, p_count: count, p_allowance: FREE_MAILBOX_CHECKS });
    if (error) throw new Error(`Could not read the free mailbox checks: ${error.message}`);
    return Number(data ?? 0);
  },
  giveBack: async (userId, count) => {
    const { error } = await admin.rpc("return_free_mailbox_checks", { p_user_id: userId, p_count: count });
    if (error) console.error("Could not return free mailbox checks:", error.message);
  },
});

/** Free checks the customer still has. */
export async function freeChecksLeft(admin: SupabaseClient, userId: string) {
  const { data } = await admin.from("mailbox_check_allowance").select("used").eq("user_id", userId).maybeSingle();
  return Math.max(0, FREE_MAILBOX_CHECKS - Number(data?.used ?? 0));
}

/**
 * The optional paid layer, for addresses that passed the free checks. Free checks are used first, then email credits.
 * Without enough credits only the free ones run, and `warning` says so. Addresses Bouncer could not check
 * keep their free result and are not charged.
 */
export async function checkMailboxes(
  supabase: SupabaseClient, admin: SupabaseClient, userId: string, checks: EmailCheck[],
  { lookup = bouncerLookup, credits = { reserve: reserveCredits, settle: settleCredits }, allowance = freeChecks(admin), concurrency = 10, timeoutMs = 40_000 }: { lookup?: MailboxLookup; credits?: Credits; allowance?: Allowance; concurrency?: number; timeoutMs?: number } = {},
): Promise<{ results: EmailCheck[]; error: string | null; warning: string | null }> {
  let emails = [...new Set(checks.filter((check) => check.verdict !== "invalid").map((check) => check.email))];
  if (!emails.length) return { results: checks, error: null, warning: null };
  const free = await allowance.claim(userId, emails.length);
  const key = `mailbox-check:${userId}:${crypto.randomUUID()}`;
  let paid = emails.length - free;
  let warning: string | null = null;
  if (paid > 0) {
    const reservation = await credits.reserve(supabase, "email_sending", paid * MAILBOX_CHECK_CREDITS, key, `Mailbox check: ${paid} addresses`);
    if (reservation.error) {
      const message = /insufficient/i.test(reservation.error) ? `Not enough email credits: each mailbox check uses ${MAILBOX_CHECK_CREDITS}.` : reservation.error;
      if (!free) return { results: checks, error: message, warning: null };
      warning = `${free} mailbox${free === 1 ? " was" : "es were"} checked with your free checks. ${message}`;
      emails = emails.slice(0, free);
      paid = 0;
    }
  }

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
  const freeUsed = Math.min(free, found.size);
  if (freeUsed < free) await allowance.giveBack(userId, free - freeUsed);
  if (paid > 0) {
    const settleError = await credits.settle(userId, key, (found.size - freeUsed) * MAILBOX_CHECK_CREDITS);
    if (settleError) console.error("Could not settle mailbox check credits:", settleError);
  }
  if (!found.size) return { results: checks, error: "The mailbox check is unavailable right now. You were not charged.", warning: null };
  return { results: checks.map((check) => applyResult(check, found.get(check.email) ?? null)), error: null, warning };
}
