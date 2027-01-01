import { z } from "zod";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { planBouncedRemoval, type AddressRow } from "@/lib/bounced-contacts";

const BATCH = 100;

async function signedIn() {
  const supabase = await createClient();
  if (!supabase) return { failed: NextResponse.json({ error: "Supabase is not configured." }, { status: 503 }) };
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) return { failed: NextResponse.json({ error: "Authentication required." }, { status: 401 }) };
  return { supabase, user };
}

/** The customer's bounced addresses, most recent first, 100 at a time. */
export async function GET(request: Request) {
  const { supabase, user, failed } = await signedIn();
  if (failed) return failed;
  const offset = Math.max(0, Number(new URL(request.url).searchParams.get("offset")) || 0);
  const { data, error, count } = await supabase.from("contact_emails")
    .select("id,email,updated_at", { count: "exact" })
    .eq("user_id", user.id).eq("status", "bounced")
    .order("updated_at", { ascending: false }).order("id").range(offset, offset + BATCH - 1);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ addresses: data ?? [], total: count ?? 0 });
}

const schema = z.object({ ids: z.array(z.string().uuid()).min(1).max(BATCH).optional() });

/** Removes the given bounced addresses, or the next 100 when no ids are sent. They stay on the block list. */
export async function DELETE(request: Request) {
  const { supabase, user, failed } = await signedIn();
  if (failed) return failed;
  const input = schema.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Choose up to 100 addresses at a time." }, { status: 400 });
  const fail = (message: string) => NextResponse.json({ error: message }, { status: 500 });

  let chosen = supabase.from("contact_emails").select("id,contact_id").eq("user_id", user.id).eq("status", "bounced").limit(BATCH);
  if (input.data.ids) chosen = chosen.in("id", input.data.ids);
  const { data: targets, error: targetError } = await chosen;
  if (targetError) return fail(targetError.message);
  if (!targets?.length) return NextResponse.json({ removed: 0, contactsDeleted: 0 });

  const { data: addresses, error: addressError } = await supabase.from("contact_emails")
    .select("id,contact_id,email,status,is_primary,consent_at,consent_source")
    .eq("user_id", user.id).in("contact_id", [...new Set(targets.map((row) => row.contact_id as string))]);
  if (addressError) return fail(addressError.message);
  const plan = planBouncedRemoval((addresses ?? []) as AddressRow[], targets.map((row) => row.id as string));

  if (plan.deleteContactIds.length) {
    const { error } = await supabase.from("contacts").delete().eq("user_id", user.id).in("id", plan.deleteContactIds);
    if (error) return fail(error.message);
  }
  if (plan.deleteAddressIds.length) {
    const { error } = await supabase.from("contact_emails").delete().eq("user_id", user.id).in("id", plan.deleteAddressIds);
    if (error) return fail(error.message);
  }
  for (const next of plan.promote) {
    const main = await supabase.from("contact_emails").update({ is_primary: true }).eq("user_id", user.id).eq("id", next.id);
    if (main.error) return fail(main.error.message);
    const contact = await supabase.from("contacts").update({ email: next.email, status: next.status, consent_at: next.consent_at, consent_source: next.consent_source }).eq("user_id", user.id).eq("id", next.contact_id);
    if (contact.error) return fail(contact.error.message);
  }
  const removed = targets.length;
  await supabase.from("activity_logs").insert({ user_id: user.id, action: "contacts.bounced_removed", entity_type: "contact", details: { addresses: removed, contacts: plan.deleteContactIds.length } });
  return NextResponse.json({ removed, contactsDeleted: plan.deleteContactIds.length });
}
