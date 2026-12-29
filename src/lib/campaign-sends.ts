import type { SupabaseClient } from "@supabase/supabase-js";
import { settleCredits } from "@/lib/credits";

/**
 * Stops a queued or running send. Emails already handed to the mail service still arrive; the rest are not sent.
 * Returns false when it had already finished.
 */
export async function stopSend(admin: SupabaseClient, sendId: string, reason: string, options: { toDraft?: boolean } = {}) {
  const { data, error } = await admin.rpc("stop_campaign_send", { p_send_id: sendId, p_reason: reason, p_to_draft: options.toDraft ?? false });
  if (error) throw new Error(error.message);
  if (data) await settleSend(admin, sendId);
  return data === true;
}

/** Closes a send when nothing is left to do and returns the credits of emails that were not sent. */
export async function settleSend(admin: SupabaseClient, sendId: string, settle: typeof settleCredits = settleCredits) {
  const { data, error } = await admin.rpc("finish_campaign_send", { p_send_id: sendId });
  if (error) throw new Error(error.message);
  const row = data?.[0] as { user_id: string; credit_key: string; sent: number } | undefined;
  if (!row) return false;
  const settleError = await settle(row.user_id, row.credit_key, row.sent);
  // No reservation exists when the send was stopped before credits were taken.
  if (settleError && !/reservation was not found/i.test(settleError)) {
    console.error(`Could not settle credits of send ${sendId}:`, settleError);
    return false;
  }
  const { error: saveError } = await admin.from("campaign_sends").update({ settled_at: new Date().toISOString() }).eq("id", sendId);
  if (saveError) throw new Error(saveError.message);
  return true;
}

/** The send of a campaign that has not finished yet, if any. */
export async function activeSend(admin: SupabaseClient, campaignId: string, userId: string) {
  const { data, error } = await admin.from("campaign_sends").select("id,status").eq("campaign_id", campaignId).eq("user_id", userId)
    .in("status", ["preparing", "queued", "sending"]).maybeSingle();
  if (error) throw new Error(error.message);
  return data as { id: string; status: string } | null;
}
