import type { SupabaseClient } from "@supabase/supabase-js";

/** Every address in an audience that may receive marketing email: subscribed, with recorded consent, owned by the user. */
export async function loadEligibleAddresses(supabase: SupabaseClient, userId: string, audienceId: string) {
  const emails: string[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase.from("contact_emails")
      .select("id,email,contacts!inner(user_id,audience_id)")
      .eq("user_id", userId)
      .eq("status", "subscribed")
      .not("consent_at", "is", null)
      .eq("contacts.user_id", userId)
      .eq("contacts.audience_id", audienceId)
      .order("id")
      .range(offset, offset + 999);
    if (error) return { emails, error: error.message };
    emails.push(...(data ?? []).map((row) => String(row.email).toLowerCase()));
    if (!data || data.length < 1000) break;
  }
  return { emails, error: null };
}
