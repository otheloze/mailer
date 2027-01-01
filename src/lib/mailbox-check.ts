import type { SupabaseClient } from "@supabase/supabase-js";
import { GetEmailAddressInsightsCommand } from "@aws-sdk/client-sesv2";
import { reserveCredits, settleCredits } from "./credits";
import { getMailClient } from "./email";
import type { EmailCheck } from "./email-check";

/** Off until the server's AWS role allows ses:GetEmailAddressInsights. Amazon charges for every address. */
export const mailboxCheckEnabled = () => process.env.MAILBOX_CHECK_ENABLED === "true";

export type Confidence = "LOW" | "MEDIUM" | "HIGH";
export type MailboxLookup = (email: string) => Promise<Confidence | null>;

const sesLookup: MailboxLookup = async (email) => {
  const { MailboxValidation } = await getMailClient().send(new GetEmailAddressInsightsCommand({ EmailAddress: email }));
  return (MailboxValidation?.IsValid?.ConfidenceVerdict as Confidence | undefined) ?? null;
};

export function applyConfidence(check: EmailCheck, confidence: Confidence | null): EmailCheck {
  if (confidence === "LOW") return { ...check, verdict: "invalid", reason: "Mailbox check: very unlikely to accept email" };
  if (confidence === "MEDIUM") return { ...check, verdict: "risky", reason: "Mailbox check: may not accept email" };
  // A shared inbox stays risky even when it exists.
  if (confidence === "HIGH" && check.verdict !== "risky") return { ...check, verdict: "ok", reason: "Mailbox check: likely to accept email" };
  return check;
}

type Credits = { reserve: typeof reserveCredits; settle: typeof settleCredits };

/**
 * The optional paid layer: one discovery credit per address that passed the free checks.
 * Addresses Amazon could not check keep their free result and are not charged.
 */
export async function checkMailboxes(
  supabase: SupabaseClient, userId: string, checks: EmailCheck[],
  { lookup = sesLookup, credits = { reserve: reserveCredits, settle: settleCredits }, concurrency = 8, timeoutMs = 40_000 }: { lookup?: MailboxLookup; credits?: Credits; concurrency?: number; timeoutMs?: number } = {},
): Promise<{ results: EmailCheck[]; error: string | null }> {
  const emails = [...new Set(checks.filter((check) => check.verdict !== "invalid").map((check) => check.email))];
  if (!emails.length) return { results: checks, error: null };
  const key = `mailbox-check:${userId}:${crypto.randomUUID()}`;
  const reservation = await credits.reserve(supabase, "email_discovery", emails.length, key, `Mailbox check: ${emails.length} addresses`);
  if (reservation.error) return { results: checks, error: reservation.error };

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
  const settleError = await credits.settle(userId, key, found.size);
  if (settleError) console.error("Could not settle mailbox check credits:", settleError);
  if (!found.size) return { results: checks, error: "The mailbox check is unavailable right now. You were not charged." };
  return { results: checks.map((check) => applyConfidence(check, found.get(check.email) ?? null)), error: null };
}
