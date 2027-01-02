import { z } from "zod";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyEmails } from "@/lib/email-history";
import { checkMailboxes, mailboxCheckEnabled } from "@/lib/mailbox-check";

export const runtime = "nodejs";

const schema = z.object({ emails: z.array(z.string().trim().min(1).max(320)).min(1).max(100), mailbox: z.boolean().optional() });

/** Free email check (syntax, DNS and past bounces) for up to 100 addresses before they are added. Nothing is stored. With `mailbox`, also runs the paid mailbox check. */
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
  try {
    const admin = createAdminClient();
    let warning: string | null = null;
    let unchecked = 0;
    let checks = await verifyEmails(admin, input.data.emails);
    if (input.data.mailbox) {
      if (!mailboxCheckEnabled()) return NextResponse.json({ error: "The mailbox check is not available yet." }, { status: 503 });
      const deep = await checkMailboxes(admin, user.id, checks);
      if (deep.error) return NextResponse.json({ error: deep.error }, { status: /no paid checks/.test(deep.error) ? 402 : 503 });
      checks = deep.results;
      warning = deep.warning;
      unchecked = deep.unchecked;
    }
    return NextResponse.json({ results: checks, warning, unchecked });
  } catch (error) {
    console.error("Email check failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "The email check is unavailable right now. Please try again shortly." }, { status: 503 });
  }
}
