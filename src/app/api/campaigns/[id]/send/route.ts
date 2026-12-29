import { z } from "zod";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendEmail } from "@/lib/email";
import { settleSend, stopSend } from "@/lib/campaign-sends";
import { personalizeCampaign, unsubscribeToken } from "@/lib/unsubscribe";
import { htmlToText } from "@/lib/sending-policy";
import { hasCampaignBodyContent, renderCampaignEmail } from "@/lib/render-email";
import { reserveCredits, settleCredits } from "@/lib/credits";
import { rateLimitResponse } from "@/lib/rate-limit";
import { getAllowedSenderDomains, isDomainAllowed, platformSender, senderDomainError } from "@/lib/sender-domains";
import { claimTrial, getTrialStatus, releaseTrial, trialFromAddress, TRIAL_USED_MESSAGE } from "@/lib/trial";
import { loadEligibleAddresses } from "@/lib/audience-addresses";
import { checkCampaignSend } from "@/lib/sending-controls";

const schema = z.object({
  scheduledAt: z.string().datetime().optional(),
  testEmail: z.string().trim().toLowerCase().email().optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  const input = schema.safeParse(await request.json().catch(() => ({})));
  if (!input.success) return NextResponse.json({ error: input.error.issues[0]?.message ?? "Invalid send request." }, { status: 400 });
  // Accounts without a subscription get one free test email.
  const trialStatus = input.data.testEmail ? await getTrialStatus(supabase) : null;
  const isTrialSend = Boolean(trialStatus && !trialStatus.has_full_access);
  const { id } = await params;
  const { data: campaign, error } = await supabase.from("campaigns").select("*").eq("id", id).eq("user_id", user.id).maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!campaign) return NextResponse.json({ error: "Campaign not found." }, { status: 404 });

  const { domains: senderDomains, error: domainLookupError } = await getAllowedSenderDomains(supabase, user.id);
  if (domainLookupError) return NextResponse.json({ error: domainLookupError }, { status: 500 });
  // Accounts without a confirmed domain send from the shared platform sender.
  const fromEmail = campaign.from_email || platformSender();

  if (input.data.testEmail && isTrialSend) {
    const limited = await rateLimitResponse(`test-send:${user.id}`, 10, 3600);
    if (limited) return limited;
    if (!trialStatus?.trial_eligible || !trialStatus.test_email_available) return NextResponse.json({ error: TRIAL_USED_MESSAGE, code: "trial_used" }, { status: 402 });
    const trialFrom = trialFromAddress();
    if (!trialFrom) return NextResponse.json({ error: "Trial test emails are not available right now. Please contact support." }, { status: 503 });
    if (!campaign.subject || !campaign.html) return NextResponse.json({ error: "Add a subject and email design before sending a test." }, { status: 400 });
    if (!hasCampaignBodyContent(campaign.html)) return NextResponse.json({ error: "Add visible content to the email body before sending a test." }, { status: 400 });
    // Trial tests may only go to the account's own address.
    const ownEmail = user.email?.toLowerCase();
    if (!ownEmail || input.data.testEmail !== ownEmail) return NextResponse.json({ error: `During the free trial, test emails can only be sent to your account email (${user.email}).` }, { status: 403 });
    const claim = await claimTrial(supabase, "test_email");
    if (claim.error) return NextResponse.json({ error: claim.error }, { status: 500 });
    if (!claim.granted) return NextResponse.json({ error: TRIAL_USED_MESSAGE, code: "trial_used" }, { status: 402 });
    try {
      const html = await renderCampaignEmail({ html: campaign.html, previewText: campaign.preview_text, companyName: null, mailingAddress: "" });
      // Sent from the sender chosen in the compose form when the account may use it
      // (the shared platform address, or a domain an administrator confirmed for this account);
      // otherwise from the platform's own verified address.
      const trialSender = campaign.from_email && !senderDomainError(campaign.from_email, senderDomains) ? campaign.from_email : trialFrom;
      const messageId = await sendTest(campaign, html, trialSender, ownEmail);
      return NextResponse.json({ accepted: true, id: messageId, trial: true });
    } catch (error) {
      await releaseTrial(user.id, "test_email");
      console.error("Trial test email failed:", error instanceof Error ? error.message : error);
      return NextResponse.json({ error: "The test email could not be sent. Your free test has not been used; please try again." }, { status: 502 });
    }
  }

  if (input.data.testEmail) {
    const limited = await rateLimitResponse(`test-send:${user.id}`, 10, 3600);
    if (limited) return limited;
    if (!campaign.subject || !campaign.html) return NextResponse.json({ error: "Add a subject and email design before sending a test." }, { status: 400 });
    const domainError = senderDomainError(fromEmail, senderDomains);
    if (domainError) return NextResponse.json({ error: domainError }, { status: 403 });
    // Test sends may only go to the account owner or to an address on the workspace's own approved domains.
    const testRecipient = input.data.testEmail;
    if (testRecipient !== user.email?.toLowerCase() && !isDomainAllowed(testRecipient, senderDomains)) {
      return NextResponse.json({ error: `Test emails can only be sent to your account email (${user.email}) or an address on your approved sender domain.` }, { status: 403 });
    }
    if (!hasCampaignBodyContent(campaign.html)) return NextResponse.json({ error: "Add visible content to the email body before sending a test." }, { status: 400 });
    const html = await renderCampaignEmail({
      html: campaign.html,
      previewText: campaign.preview_text,
      companyName: null,
      mailingAddress: "",
    });
    const reservationKey = `test-email:${user.id}:${crypto.randomUUID()}`;
    const reservation = await reserveCredits(supabase, "email_sending", 1, reservationKey, `Campaign test: ${campaign.name}`);
    if (reservation.error) return NextResponse.json({ error: reservation.error }, { status: /credit|subscription|account/i.test(reservation.error) ? 402 : 500 });
    let sentId: string | undefined;
    let sendErrorMessage: string | null = null;
    try {
      sentId = await sendTest(campaign, html, fromEmail, testRecipient);
    } catch (error) {
      sendErrorMessage = error instanceof Error ? error.message : "The test email could not be sent.";
    }
    if (sendErrorMessage) {
      const refundError = await settleCredits(user.id, reservationKey, 0);
      return NextResponse.json({ error: `${sendErrorMessage}${refundError ? ` Credit release failed: ${refundError}` : ""}` }, { status: refundError ? 500 : 502 });
    }
    const settlementError = await settleCredits(user.id, reservationKey, 1);
    return NextResponse.json({ accepted: true, id: sentId, warning: settlementError ? `Email accepted, but credit settlement failed: ${settlementError}` : undefined });
  }

  // Free-trial accounts can send one test email but not campaigns; say so instead of surfacing the credit check.
  const accessStatus = await getTrialStatus(supabase);
  if (accessStatus && !accessStatus.has_full_access) {
    return NextResponse.json({
      error: "Sending to your audience needs a subscription. Your free trial includes one test email and one discovery. Choose a plan to send campaigns.",
      code: "subscription_required",
    }, { status: 402 });
  }
  const limited = await rateLimitResponse(`campaign-send:${user.id}`, 20, 3600);
  if (limited) return limited;
  if (campaign.status !== "draft" && campaign.status !== "scheduled") return NextResponse.json({ error: "This campaign has already been sent or is being sent." }, { status: 409 });
  if (campaign.status === "scheduled" && !input.data.scheduledAt) return NextResponse.json({ error: "Choose a new future time to update a scheduled campaign." }, { status: 400 });
  if (!campaign.audience_id) return NextResponse.json({ error: "Choose an audience before sending." }, { status: 400 });
  if (!campaign.subject || !campaign.html) return NextResponse.json({ error: "Add a subject and email design before sending." }, { status: 400 });
  const domainError = senderDomainError(fromEmail, senderDomains);
  if (domainError) return NextResponse.json({ error: domainError }, { status: 403 });
  if (!hasCampaignBodyContent(campaign.html)) return NextResponse.json({ error: "Add visible content to the email body before sending." }, { status: 400 });
  if (input.data.scheduledAt && Date.parse(input.data.scheduledAt) <= Date.now()) return NextResponse.json({ error: "Choose a future schedule time." }, { status: 400 });
  const { data: profile, error: profileError } = await supabase.from("profiles").select("company_name,email_footer").eq("id", user.id).maybeSingle();
  if (profileError) return NextResponse.json({ error: profileError.message }, { status: 500 });
  if (!profile?.email_footer?.trim()) return NextResponse.json({ error: "Add your company mailing address in Settings before sending a marketing campaign." }, { status: 400 });
  const { emails: eligibleEmails, error: eligibleError } = await loadEligibleAddresses(supabase, user.id, campaign.audience_id);
  if (eligibleError) return NextResponse.json({ error: eligibleError }, { status: 500 });
  if (!eligibleEmails.length) return NextResponse.json({ error: "This audience has no subscribed email addresses with recorded consent." }, { status: 400 });
  let html: string;
  try {
    html = await renderCampaignEmail({
      html: campaign.html,
      previewText: campaign.preview_text,
      companyName: profile.company_name,
      mailingAddress: profile.email_footer,
    });
  } catch (error) {
    return NextResponse.json({ error: `Could not render the campaign email: ${error instanceof Error ? error.message : "Unknown rendering error."}` }, { status: 400 });
  }

  // Delivery state is written with the service role; clients cannot change campaign status.
  const admin = createAdminClient();
  const blocked = await checkCampaignSend(admin, {
    userId: user.id,
    campaignId: id,
    campaign: { ...campaign, from_email: fromEmail },
    emails: eligibleEmails,
    confirmedDomains: senderDomains,
  });
  if (blocked) return NextResponse.json({ error: blocked.error, code: blocked.code }, { status: blocked.status });

  // Unsubscribe links must work before anything is queued.
  try { unsubscribeToken(fromEmail); }
  catch (error) {
    console.error("Campaign not queued:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Sending is not set up yet, so nothing was sent. Please contact support." }, { status: 503 });
  }

  // Freezes this version of the campaign and its recipients in one database transaction. Nothing is
  // sent until it is activated, after the credits are reserved.
  const scheduledAt = input.data.scheduledAt ?? null;
  const { data: prepared, error: prepareError } = await admin.rpc("prepare_campaign_send", {
    p_campaign_id: id,
    p_user_id: user.id,
    p_run_at: scheduledAt ?? new Date().toISOString(),
    p_from_address: `${campaign.from_name || "MYMAILMARKET"} <${fromEmail}>`,
    p_reply_to: campaign.reply_to || null,
    p_subject: campaign.subject,
    p_html: html,
    p_text: campaign.text_content || htmlToText(campaign.html),
  });
  if (prepareError) {
    if (prepareError.message.includes("NO_RECIPIENTS")) return NextResponse.json({ error: "Everyone in this audience has unsubscribed, bounced or complained, so there is nobody to send to." }, { status: 400 });
    if (prepareError.message.includes("CAMPAIGN_BUSY") || prepareError.code === "23505") return NextResponse.json({ error: "This campaign is already being processed. Refresh before trying again." }, { status: 409 });
    return NextResponse.json({ error: `Could not queue the campaign: ${prepareError.message}` }, { status: 500 });
  }
  const { send_id: sendId, recipient_count: recipients, replaced_send_id: replacedSendId } = prepared[0] as { send_id: string; recipient_count: number; replaced_send_id: string | null };

  try {
    // Return the credits of the schedule this one replaces before taking new ones.
    if (replacedSendId) await settleSend(admin, replacedSendId);
    const reservation = await reserveCredits(supabase, "email_sending", recipients, `campaign-send:${sendId}`, `Campaign: ${campaign.name}`);
    if (reservation.error) {
      await stopSend(admin, sendId, reservation.error, { toDraft: true });
      return NextResponse.json({ error: reservation.error }, { status: /credit|subscription|account/i.test(reservation.error) ? 402 : 500 });
    }
    const { data: activated, error: activateError } = await admin.rpc("activate_campaign_send", { p_send_id: sendId, p_scheduled: Boolean(scheduledAt) });
    if (activateError) throw new Error(activateError.message);
    if (!activated) return NextResponse.json({ error: "The campaign was stopped while it was being queued. Refresh and check its status." }, { status: 409 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not queue the campaign.";
    // If this also fails, the background worker returns the campaign to draft and its credits within minutes.
    await stopSend(admin, sendId, message, { toDraft: true }).catch((reason) => console.error("Could not undo a failed send:", reason instanceof Error ? reason.message : reason));
    return NextResponse.json({ error: message }, { status: 500 });
  }

  const { error: activityError } = await supabase.from("activity_logs").insert({
    user_id: user.id,
    action: scheduledAt ? "campaigns.scheduled" : "campaigns.send_requested",
    entity_type: "campaign",
    entity_id: id,
    details: { send_id: sendId, eligible_contacts: eligibleEmails.length, recipients },
  });
  if (activityError) console.error("Could not log a campaign send:", activityError.message);
  const blockedCount = eligibleEmails.length - recipients;
  return NextResponse.json({
    accepted: true, sendId, eligibleContacts: recipients, scheduledAt,
    warning: blockedCount > 0 ? `${blockedCount} address(es) previously unsubscribed, bounced or complained and were skipped.` : undefined,
  });
}

function sendTest(campaign: { from_name: string; subject: string; text_content: string; html: string; reply_to: string | null }, html: string, fromEmail: string, to: string) {
  const content = personalizeCampaign({ html, text: campaign.text_content || htmlToText(campaign.html) }, to);
  return sendEmail({ fromName: campaign.from_name || "MYMAILMARKET", fromEmail, to, subject: `[Test] ${campaign.subject}`, replyTo: campaign.reply_to, ...content });
}
