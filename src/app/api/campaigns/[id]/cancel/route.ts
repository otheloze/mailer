import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { activeSend, stopSend } from "@/lib/campaign-sends";

/** Cancels a scheduled campaign, or stops one that is being sent. Unsent emails are not charged. */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  const { id } = await params;
  const { data: campaign, error } = await supabase.from("campaigns").select("id").eq("id", id).eq("user_id", user.id).maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!campaign) return NextResponse.json({ error: "Campaign not found." }, { status: 404 });
  try {
    const admin = createAdminClient();
    const send = await activeSend(admin, id, user.id);
    if (!send || !(await stopSend(admin, send.id, "Canceled by the customer"))) return NextResponse.json({ error: "Only scheduled or sending campaigns can be canceled." }, { status: 409 });
  } catch (reason) {
    return NextResponse.json({ error: reason instanceof Error ? reason.message : "Could not cancel the campaign." }, { status: 500 });
  }
  return NextResponse.json({ canceled: true });
}
