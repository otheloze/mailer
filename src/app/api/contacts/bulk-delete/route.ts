import { z } from "zod";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

const schema = z.object({ ids: z.array(z.string().uuid()).min(1).max(100) });

export async function POST(request: Request) {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  const input = schema.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: input.error.issues[0]?.message ?? "Choose up to 100 contacts at a time." }, { status: 400 });
  const ids = [...new Set(input.data.ids)];

  // Opt-outs are kept in email_suppressions, so deleting a contact never makes it mailable again.
  const { data: deleted, error: deleteError } = await supabase.from("contacts").delete().eq("user_id", user.id).in("id", ids).select("id");
  if (deleteError) return NextResponse.json({ error: deleteError.message }, { status: 500 });
  const deletedIds = (deleted ?? []).map((contact) => contact.id as string);
  if (deletedIds.length) {
    await supabase.from("activity_logs").insert({
      user_id: user.id, action: "contacts.deleted", entity_type: "contact", details: { count: deletedIds.length, bulk: true },
    });
  }
  return NextResponse.json({ deleted: deletedIds.length, deletedIds });
}
