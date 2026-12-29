import { z } from "zod";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { campaignFingerprint, extractLinks, htmlToText } from "@/lib/sending-policy";
import { platformSender } from "@/lib/sender-domains";

export const dynamic = "force-dynamic";

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), reviewId: z.string().uuid() }),
  z.object({ action: z.literal("reject"), reviewId: z.string().uuid(), note: z.string().trim().max(300).optional() }),
  z.object({ action: z.literal("resume"), userId: z.string().uuid() }),
]);

async function getAdministrator() {
  const supabase = await createClient();
  if (!supabase) return { response: NextResponse.json({ error: "Supabase is not configured." }, { status: 503 }) };
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) return { response: NextResponse.json({ error: "Authentication required." }, { status: 401 }) };
  if (user.app_metadata?.role !== "admin") return { response: NextResponse.json({ error: "Admins only." }, { status: 403 }) };
  return { user };
}

/** Admin only: campaigns waiting for review and accounts whose sending is paused. */
export async function GET() {
  const auth = await getAdministrator();
  if ("response" in auth) return auth.response;
  const admin = createAdminClient();
  const [reviews, paused] = await Promise.all([
    admin.from("campaign_reviews")
      .select("id,user_id,fingerprint,reasons,recipients,created_at,campaigns!inner(name,status,subject,preview_text,from_name,from_email,reply_to,audience_id,html,text_content)")
      .eq("status", "pending").order("created_at").limit(100),
    admin.from("sending_controls").select("user_id,paused_at,pause_reason").not("paused_at", "is", null).order("paused_at", { ascending: false }).limit(200),
  ]);
  const error = reviews.error ?? paused.error;
  if (error) {
    const missing = /does not exist|schema cache/i.test(error.message);
    return NextResponse.json({ error: missing ? "Apply supabase/migrations/202612290002_sending_controls.sql to use sending controls." : error.message }, { status: missing ? 409 : 500 });
  }
  const userIds = [...new Set([...(reviews.data ?? []), ...(paused.data ?? [])].map((row) => row.user_id))];
  const emails = new Map(await Promise.all(userIds.map(async (id) => [id, (await admin.auth.admin.getUserById(id)).data.user?.email ?? "Unknown account"] as const)));

  type Campaign = Parameters<typeof campaignFingerprint>[0] & { name: string; status: string };
  const waiting = (reviews.data ?? []).flatMap((row) => {
    const embedded = row.campaigns as unknown as Campaign | Campaign[];
    const campaign = Array.isArray(embedded) ? embedded[0] : embedded;
    const current = { ...campaign, from_email: campaign.from_email || platformSender() };
    // The campaign was edited after this request, so what we would show is not what was submitted.
    if (!["draft", "scheduled"].includes(campaign.status) || campaignFingerprint(current) !== row.fingerprint) return [];
    return [{
      id: row.id, email: emails.get(row.user_id), reasons: row.reasons, recipients: row.recipients, createdAt: row.created_at,
      subject: campaign.subject, fromName: campaign.from_name, fromEmail: current.from_email, replyTo: campaign.reply_to,
      text: htmlToText(campaign.html).slice(0, 5000), plainText: (campaign.text_content ?? "").slice(0, 5000), links: extractLinks(campaign.html).slice(0, 50),
    }];
  });
  return NextResponse.json({
    reviews: waiting,
    paused: (paused.data ?? []).map((row) => ({ userId: row.user_id, email: emails.get(row.user_id), pausedAt: row.paused_at, reason: row.pause_reason })),
  });
}

export async function POST(request: Request) {
  const auth = await getAdministrator();
  if ("response" in auth) return auth.response;
  const input = schema.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: input.error.issues[0]?.message ?? "Invalid request." }, { status: 400 });
  const admin = createAdminClient();
  const now = new Date().toISOString();

  let target: string;
  let details: Record<string, unknown>;
  if (input.data.action === "resume") {
    // Counting starts again from now; otherwise the old bounces would pause the account at once.
    const { data, error } = await admin.from("sending_controls")
      .update({ paused_at: null, pause_reason: null, stats_since: now, updated_by: auth.user.id, updated_at: now })
      .eq("user_id", input.data.userId).not("paused_at", "is", null).select("user_id").maybeSingle();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!data) return NextResponse.json({ error: "This account is not paused." }, { status: 409 });
    target = data.user_id; details = {};
  } else {
    const status = input.data.action === "approve" ? "approved" : "rejected";
    const note = input.data.action === "reject" ? input.data.note || null : null;
    const { data, error } = await admin.from("campaign_reviews")
      .update({ status, note, decided_by: auth.user.id, decided_at: now })
      .eq("id", input.data.reviewId).eq("status", "pending").select("user_id,campaign_id").maybeSingle();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!data) return NextResponse.json({ error: "This campaign has already been reviewed." }, { status: 409 });
    target = data.user_id; details = { campaign_id: data.campaign_id, note };
  }
  const { error: auditError } = await admin.from("subscription_admin_audit").insert({ actor_id: auth.user.id, target_user_id: target, action: `sending_${input.data.action}`, details });
  if (auditError) console.error("Could not record sending control action:", auditError.message);
  return NextResponse.json({ ok: true });
}
