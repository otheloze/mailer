import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { settleCheckOrder } from "@/lib/check-orders";

const schema = z.object({ provider: z.enum(["paypal", "paystack"]), reference: z.string().min(5).max(128) });

/** Called when the customer comes back from Paystack or PayPal. */
export async function POST(request: Request) {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  const input = schema.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Invalid payment reference." }, { status: 400 });
  try {
    const result = await settleCheckOrder(createAdminClient(), input.data.provider, input.data.reference, user.id);
    if (result === "not_found") return NextResponse.json({ error: "Payment not found for this account." }, { status: 404 });
    if (result === "mismatch") return NextResponse.json({ error: "The payment does not match this order. Contact support." }, { status: 400 });
    return NextResponse.json({ paid: result === "paid" });
  } catch (error) {
    console.error("Check pack confirmation failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Could not confirm the payment yet. Reload this page shortly." }, { status: 502 });
  }
}
