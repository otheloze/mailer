import { z } from "zod";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { checkEmails } from "@/lib/email-check";

export const runtime = "nodejs";

const schema = z.object({ ids: z.array(z.string().uuid()).min(1).max(100) });

/** Free email check (syntax + DNS) for up to 100 of the signed-in user's contacts. No paid service is called. */
export async function POST(request: Request) {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  // 100 contacts per request, so this allows checking about 200,000 contacts an hour.
  const limited = await rateLimitResponse(`contacts-verify:${user.id}`, 2000, 3600);
  if (limited) return limited;
  const input = schema.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: input.error.issues[0]?.message ?? "Choose up to 100 contacts at a time." }, { status: 400 });

  const { data: contacts, error } = await supabase.from("contacts")
    .select("id,email,contact_emails(email)")
    .eq("user_id", user.id).in("id", [...new Set(input.data.ids)]);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const owners: { contactId: string; email: string }[] = [];
  for (const contact of contacts ?? []) {
    const addresses = contact.contact_emails?.length ? contact.contact_emails.map((item) => item.email) : [contact.email];
    for (const email of new Set(addresses)) owners.push({ contactId: contact.id, email });
  }
  const checks = await checkEmails(owners.map((owner) => owner.email));
  return NextResponse.json({ results: checks.map((check, index) => ({ ...check, contactId: owners[index].contactId })) });
}
