import { z } from "zod";
import { NextResponse, after } from "next/server";
import { queueResendContactDeletion } from "@/lib/resend-cleanup";
import { createClient } from "@/lib/supabase/server";
import { removeSegment } from "@/lib/segments";
import { settleFinishedCampaigns } from "@/lib/campaign-status";

const schema = z.object({ deleteContacts: z.boolean().optional().default(false) });

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  const input = schema.safeParse(await request.json().catch(() => ({})));
  if (!input.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Audience not found." }, { status: 404 });
  const { data: audience, error: audienceError } = await supabase.from("audiences")
    .select("id,name,resend_segment_id").eq("id", id).eq("user_id", user.id).maybeSingle();
  if (audienceError) return NextResponse.json({ error: audienceError.message }, { status: 500 });
  if (!audience) return NextResponse.json({ error: "Audience not found." }, { status: 404 });

  const { data: busyRows, error: campaignError } = await supabase.from("campaigns")
    .select("id,name,status,resend_broadcast_id").eq("user_id", user.id).eq("audience_id", id).in("status", ["scheduled", "sending"]);
  if (campaignError) return NextResponse.json({ error: campaignError.message }, { status: 500 });
  const [busyCampaign] = await settleFinishedCampaigns(user.id, busyRows ?? []);
  if (busyCampaign) {
    return NextResponse.json({ error: `Campaign "${busyCampaign.name}" is ${busyCampaign.status} to this audience. Cancel it or let it finish before deleting the audience.` }, { status: 409 });
  }

  if (audience.resend_segment_id) {
    if (!process.env.RESEND_API_KEY) return NextResponse.json({ error: "Configure RESEND_API_KEY to delete the connected Resend Segment." }, { status: 503 });
    const segmentError = await removeSegment(audience.resend_segment_id);
    if (segmentError) return NextResponse.json({ error: `Resend could not delete the Segment: ${segmentError}. The audience was not deleted.` }, { status: 502 });
  }

  let deletedContacts = 0;
  if (input.data.deleteContacts) {
    // Note the addresses first, so their Resend contacts can be deleted once the rows are gone.
    const addresses: { email: string; status: string }[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase.from("contact_emails")
        .select("id,email,status,contacts!inner(user_id,audience_id)")
        .eq("user_id", user.id).eq("contacts.user_id", user.id).eq("contacts.audience_id", id)
        .order("id").range(from, from + 999);
      if (error) return NextResponse.json({ error: `Could not load this audience's contacts: ${error.message}` }, { status: 500 });
      addresses.push(...(data ?? []).map((row) => ({ email: row.email, status: row.status })));
      if (!data || data.length < 1000) break;
    }
    const { error: contactsError, count } = await supabase.from("contacts")
      .delete({ count: "exact" }).eq("user_id", user.id).eq("audience_id", id);
    if (contactsError) return NextResponse.json({ error: `Could not delete this audience's contacts: ${contactsError.message}` }, { status: 500 });
    deletedContacts = count ?? 0;
    after(() => queueResendContactDeletion(addresses, user.id));
  }

  const { error: deleteError } = await supabase.from("audiences").delete().eq("id", id).eq("user_id", user.id);
  if (deleteError) return NextResponse.json({ error: deleteError.message }, { status: 500 });

  await supabase.from("activity_logs").insert({
    user_id: user.id, action: "audiences.deleted", entity_type: "audience", entity_id: id,
    details: { name: audience.name, deleted_contacts: deletedContacts },
  });
  return NextResponse.json({ deleted: true, deletedContacts });
}
