import { z } from "zod";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyEmails } from "@/lib/email-history";
import { checkMailboxes, mailboxCheckEnabled } from "@/lib/mailbox-check";

export const runtime = "nodejs";

const schema = z.object({ ids: z.array(z.string().uuid()).min(1).max(100), mailbox: z.boolean().optional() });

/** Free email check (syntax, DNS and past bounces) for up to 100 of the signed-in user's contacts. With `mailbox`, also runs the paid mailbox check. */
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
  try {
    const admin = createAdminClient();
    let warning: string | null = null;
    let unchecked = 0;
    let checks = await verifyEmails(admin, owners.map((owner) => owner.email));
    if (input.data.mailbox) {
      if (!mailboxCheckEnabled()) return NextResponse.json({ error: "The mailbox check is not available yet." }, { status: 503 });
      const deep = await checkMailboxes(admin, user.id, checks);
      if (deep.error) return NextResponse.json({ error: deep.error }, { status: /no paid checks/.test(deep.error) ? 402 : 503 });
      checks = deep.results;
      warning = deep.warning;
      unchecked = deep.unchecked;
    }
    return NextResponse.json({ results: checks.map((check, index) => ({ ...check, contactId: owners[index].contactId })), warning, unchecked });
  } catch (error) {
    console.error("Email check failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "The email check is unavailable right now. Please try again shortly." }, { status: 503 });
  }
}
