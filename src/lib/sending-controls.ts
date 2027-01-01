import type { SupabaseClient } from "@supabase/supabase-js";
import { checkEmails, dnsDomainLookup, type DomainLookup } from "@/lib/email-check";
import { stopSend } from "@/lib/campaign-sends";
import {
  campaignFingerprint, containsPrivateKey, healthProblem, HEALTH_WINDOW_DAYS, LIST_CHECK_MIN, listProblem, reviewReasons, sampleAddresses,
  type PolicyCampaign, type SenderHealth,
} from "@/lib/sending-policy";

export type SendBlock = { error: string; code: string; status: number };

const PAUSED = "Sending is paused on this account";
const unavailable = (detail: string): SendBlock => {
  console.error("Sending controls unavailable:", detail);
  return { error: "Campaign checks are unavailable right now, so nothing was sent. Please try again shortly.", code: "checks_unavailable", status: 503 };
};

/**
 * Pauses an account whose recent bounces or complaints are too high and stops its scheduled and
 * running campaigns. Returns the pause reason, or null when the account may send.
 */
export async function enforceSenderHealth(admin: SupabaseClient, userId: string, stop: typeof stopSend = stopSend): Promise<string | null> {
  const { data: control, error } = await admin.from("sending_controls").select("paused_at,pause_reason,stats_since").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(error.message);
  if (control?.paused_at) return control.pause_reason ?? "Paused by an administrator";

  const windowStart = Date.now() - HEALTH_WINDOW_DAYS * 86_400_000;
  const since = new Date(Math.max(windowStart, control?.stats_since ? Date.parse(control.stats_since) : 0)).toISOString();
  const { data, error: healthError } = await admin.rpc("sender_health", { p_user_id: userId, p_since: since });
  if (healthError) throw new Error(healthError.message);
  const row = (Array.isArray(data) ? data[0] : data) as Partial<SenderHealth> | null;
  const reason = healthProblem({ sent: Number(row?.sent ?? 0), delivered: Number(row?.delivered ?? 0), bounced: Number(row?.bounced ?? 0), complained: Number(row?.complained ?? 0) });
  if (!reason) return null;

  const now = new Date().toISOString();
  const { error: pauseError } = await admin.from("sending_controls").upsert({ user_id: userId, paused_at: now, pause_reason: reason, updated_by: null, updated_at: now }, { onConflict: "user_id" });
  if (pauseError) throw new Error(pauseError.message);
  const { data: sends, error: sendsError } = await admin.from("campaign_sends").select("id").eq("user_id", userId).in("status", ["queued", "sending"]);
  if (sendsError) console.error("Could not load the campaigns of a paused account:", sendsError.message);
  for (const send of (sends ?? []) as { id: string }[]) {
    try { await stop(admin, send.id, reason); }
    catch (error) { console.error(`Could not stop send ${send.id} of a paused account:`, error instanceof Error ? error.message : error); }
  }
  return reason;
}

/**
 * Every check a campaign must pass before it is sent or scheduled. Returns null when it may go out.
 * If the checks cannot run, the campaign is not sent.
 */
export async function checkCampaignSend(
  admin: SupabaseClient,
  input: { userId: string; campaignId: string; campaign: PolicyCampaign; emails: string[]; confirmedDomains: Iterable<string> },
  options: { lookup?: DomainLookup; stop?: typeof stopSend } = {},
): Promise<SendBlock | null> {
  const { userId, campaignId, campaign } = input;
  if (containsPrivateKey(campaign)) {
    return { error: "This message contains a private key. Remove it, and replace that key because it may already be exposed.", code: "private_key", status: 400 };
  }

  try {
    const paused = await enforceSenderHealth(admin, userId, options.stop);
    if (paused) return { error: `${PAUSED}: ${paused}. ${/bounced/.test(paused) ? "You can clean your contacts with Verify emails, then contact" : "Contact"} support to have it reviewed.`, code: "sending_paused", status: 403 };
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  }

  if (input.emails.length >= LIST_CHECK_MIN) {
    const problem = listProblem(await checkEmails(sampleAddresses(input.emails), options.lookup ?? dnsDomainLookup, 25));
    if (problem) return { error: problem, code: "poor_list", status: 400 };
  }

  const fingerprint = campaignFingerprint(campaign);
  const { data: review, error: reviewError } = await admin.from("campaign_reviews").select("status,note").eq("campaign_id", campaignId).eq("fingerprint", fingerprint).maybeSingle();
  if (reviewError) return unavailable(reviewError.message);
  if (review?.status === "approved") return null;
  if (review?.status === "rejected") {
    return { error: `This campaign was not approved.${review.note ? ` Reason: ${review.note}` : ""} Change it and send again to request a new review.`, code: "review_rejected", status: 403 };
  }
  const pending: SendBlock = { error: "This campaign is waiting for a quick review and has not been sent. No credits were used. Once it is approved, open it and press Send again. Editing it restarts the review.", code: "review_pending", status: 409 };
  if (review) return pending;

  const { data: approved, error: approvedError } = await admin.from("campaign_reviews").select("id").eq("user_id", userId).eq("status", "approved").limit(1);
  if (approvedError) return unavailable(approvedError.message);
  const reasons = reviewReasons(campaign, { hasApprovedCampaign: Boolean(approved?.length), confirmedDomains: input.confirmedDomains });
  if (!reasons.length) return null;
  // Two clicks at once must not reset a decision, so an existing row is left alone.
  const { error: insertError } = await admin.from("campaign_reviews").upsert(
    { campaign_id: campaignId, user_id: userId, fingerprint, reasons, recipients: input.emails.length },
    { onConflict: "campaign_id,fingerprint", ignoreDuplicates: true },
  );
  if (insertError) return unavailable(insertError.message);
  return pending;
}
