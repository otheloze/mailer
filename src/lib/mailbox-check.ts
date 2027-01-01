import type { SupabaseClient } from "@supabase/supabase-js";
import { GetEmailAddressInsightsCommand } from "@aws-sdk/client-sesv2";
import { reserveCredits, settleCredits } from "./credits";
import { getMailClient } from "./email";
import type { EmailCheck } from "./email-check";
import { FREE_MAILBOX_CHECKS, MAILBOX_CHECK_CREDITS } from "./email-verdicts";

/** Off until the server's AWS role allows ses:GetEmailAddressInsights. Amazon charges $0.01 for every address. */
export const mailboxCheckEnabled = () => process.env.MAILBOX_CHECK_ENABLED === "true";

export type Confidence = "LOW" | "MEDIUM" | "HIGH";
export type MailboxLookup = (email: string) => Promise<Confidence | null>;

/**
 * Amazon's confidence that the mailbox exists. Its overall "IsValid" score is no use here: tested on 2027-01-01
 * with 200 known addresses, it rated 98 of 100 bounced ones MEDIUM. MailboxExists was LOW for all 100 of them
 * and for 1 of 98 delivered ones.
 */
const sesLookup: MailboxLookup = async (email) => {
  const { MailboxValidation } = await getMailClient().send(new GetEmailAddressInsightsCommand({ EmailAddress: email }));
  return (MailboxValidation?.Evaluations?.MailboxExists?.ConfidenceVerdict as Confidence | undefined) ?? null;
};

export function applyConfidence(check: EmailCheck, exists: Confidence | null): EmailCheck {
  if (!exists) return check;
  if (exists === "LOW") return { ...check, verdict: "invalid", reason: "Mailbox check: this mailbox probably does not exist" };
  // A shared or throwaway inbox stays risky even when it exists.
  return check.verdict === "risky" ? check : { ...check, verdict: "ok", reason: "Mailbox check: mailbox found" };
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
 * Without enough credits only the free ones run, and `warning` says so. Addresses Amazon could not check
 * keep their free result and are not charged.
 */
export async function checkMailboxes(
  supabase: SupabaseClient, admin: SupabaseClient, userId: string, checks: EmailCheck[],
  { lookup = sesLookup, credits = { reserve: reserveCredits, settle: settleCredits }, allowance = freeChecks(admin), concurrency = 5, timeoutMs = 40_000 }: { lookup?: MailboxLookup; credits?: Credits; allowance?: Allowance; concurrency?: number; timeoutMs?: number } = {},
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

  const found = new Map<string, Confidence>();
  const deadline = Date.now() + timeoutMs;
  let next = 0;
  let failure = "";
  await Promise.all(Array.from({ length: Math.min(concurrency, emails.length) }, async () => {
    while (next < emails.length && Date.now() < deadline) {
      const email = emails[next++];
      try {
        const confidence = await lookup(email);
        if (confidence) found.set(email, confidence);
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
  return { results: checks.map((check) => applyConfidence(check, found.get(check.email) ?? null)), error: null, warning };
}
