import { z } from "zod";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getResend } from "@/lib/resend";
import { isResendNotFound, withResendRetry } from "@/lib/segments";
import { listAllResendContacts, loadAppAddresses, planResendCleanup } from "@/lib/resend-cleanup";

export const runtime = "nodejs";

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("scan") }),
  // Small batches: Resend allows about 2 requests a second, so each call stays well under the host's request timeout.
  z.object({ action: z.literal("delete"), contacts: z.array(z.object({ id: z.string().min(1).max(100), email: z.string().min(3).max(320) })).min(1).max(25) }),
]);

/** Admin only: find and delete Resend contacts the app will never mail again. */
export async function POST(request: Request) {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  if (user.app_metadata?.role !== "admin") return NextResponse.json({ error: "Admins only." }, { status: 403 });
  if (!process.env.RESEND_API_KEY) return NextResponse.json({ error: "RESEND_API_KEY is not configured." }, { status: 503 });
  const input = schema.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: input.error.issues[0]?.message ?? "Invalid request." }, { status: 400 });

  try {
    const admin = createAdminClient();
    if (input.data.action === "scan") {
      const [contacts, appAddresses] = await Promise.all([listAllResendContacts(), loadAppAddresses(admin)]);
      const candidates = planResendCleanup(contacts, appAddresses);
      return NextResponse.json({ total: contacts.length, candidates });
    }

    // Re-check against the app right before deleting, in case a contact was added since the scan.
    const batch = input.data.contacts;
    const current = await loadAppAddresses(admin, batch.map((item) => item.email));
    const safe = planResendCleanup(batch.map((item) => ({ ...item, unsubscribed: false })), current);
    const resend = getResend();
    const deleted: string[] = []; const failed: { email: string; error: string }[] = [];
    for (const contact of safe) {
      const { error } = await withResendRetry(() => resend.contacts.remove({ id: contact.id }));
      if (error && !isResendNotFound(error)) failed.push({ email: contact.email, error: error.message });
      else deleted.push(contact.id);
    }
    await supabase.from("activity_logs").insert({ user_id: user.id, action: "resend.contacts_cleaned", entity_type: "resend_contact", details: { deleted: deleted.length, failed: failed.length, kept: batch.length - safe.length } });
    return NextResponse.json({ deleted, failed, kept: batch.length - safe.length });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Resend cleanup failed." }, { status: 500 });
  }
}
