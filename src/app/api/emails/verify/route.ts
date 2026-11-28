import { z } from "zod";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { checkEmails } from "@/lib/email-check";

export const runtime = "nodejs";

const schema = z.object({ emails: z.array(z.string().trim().min(1).max(320)).min(1).max(100) });

/** Free email check (syntax + DNS) for up to 100 addresses before they are added. Nothing is stored and no paid service is called. */
export async function POST(request: Request) {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  // Shares the saved-contacts check budget: 2,000 requests of 100 addresses an hour.
  const limited = await rateLimitResponse(`contacts-verify:${user.id}`, 2000, 3600);
  if (limited) return limited;
  const input = schema.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: input.error.issues[0]?.message ?? "Send up to 100 addresses at a time." }, { status: 400 });
  return NextResponse.json({ results: await checkEmails(input.data.emails) });
}
