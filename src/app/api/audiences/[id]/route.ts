import { z } from "zod";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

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
    .select("id,name").eq("id", id).eq("user_id", user.id).maybeSingle();
  if (audienceError) return NextResponse.json({ error: audienceError.message }, { status: 500 });
  if (!audience) return NextResponse.json({ error: "Audience not found." }, { status: 404 });

  const { data: busyCampaigns, error: campaignError } = await supabase.from("campaigns")
    .select("id,name,status").eq("user_id", user.id).eq("audience_id", id).in("status", ["scheduled", "sending"]).limit(1);
  if (campaignError) return NextResponse.json({ error: campaignError.message }, { status: 500 });
  const busyCampaign = busyCampaigns?.[0];
  if (busyCampaign) {
    return NextResponse.json({ error: `Campaign "${busyCampaign.name}" is ${busyCampaign.status} to this audience. Cancel it or let it finish before deleting the audience.` }, { status: 409 });
  }

  let deletedContacts = 0;
  if (input.data.deleteContacts) {
    const { error: contactsError, count } = await supabase.from("contacts")
      .delete({ count: "exact" }).eq("user_id", user.id).eq("audience_id", id);
    if (contactsError) return NextResponse.json({ error: `Could not delete this audience's contacts: ${contactsError.message}` }, { status: 500 });
    deletedContacts = count ?? 0;
  }

  const { error: deleteError } = await supabase.from("audiences").delete().eq("id", id).eq("user_id", user.id);
  if (deleteError) return NextResponse.json({ error: deleteError.message }, { status: 500 });

  await supabase.from("activity_logs").insert({
    user_id: user.id, action: "audiences.deleted", entity_type: "audience", entity_id: id,
    details: { name: audience.name, deleted_contacts: deletedContacts },
  });
  return NextResponse.json({ deleted: true, deletedContacts });
}
