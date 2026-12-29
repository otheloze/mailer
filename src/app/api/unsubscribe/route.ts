import { NextResponse } from "next/server";
import { recordMailEvent } from "@/lib/mail-events";
import { createAdminClient } from "@/lib/supabase/admin";
import { readUnsubscribeToken } from "@/lib/unsubscribe";

/**
 * One-click unsubscribe, used by mail apps (List-Unsubscribe-Post) and by the /unsubscribe page.
 * Only POST changes anything, because mail scanners open every link in a message.
 */
export async function POST(request: Request) {
  const target = readUnsubscribeToken(new URL(request.url).searchParams.get("t"));
  if (!target) return NextResponse.json({ error: "This unsubscribe link is not valid." }, { status: 400 });
  const admin = createAdminClient();
  const { error } = await admin.rpc("suppress_email", { p_email: target.email, p_reason: "unsubscribed", p_source: "unsubscribe" });
  if (error) {
    console.error("Unsubscribe failed:", error.message);
    return NextResponse.json({ error: "We could not unsubscribe you just now. Please try again." }, { status: 500 });
  }
  if (target.queueId) {
    // Only for the sender's statistics; the address is already blocked.
    await recordMailEvent(admin, { id: `unsubscribed:${target.queueId}`, type: "email.unsubscribed", occurredAt: new Date().toISOString(), emails: [target.email], queueId: target.queueId, suppress: null, payload: { to: [target.email] } })
      .catch((reason) => console.error("Could not record an unsubscribe event:", reason instanceof Error ? reason.message : reason));
  }
  return NextResponse.json({ unsubscribed: true });
}
