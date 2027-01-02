import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getPayPalAccessToken, paypalApiBase } from "@/lib/payment-providers";
import { CHECK_PACKS, checkOrderCustomId } from "@/lib/check-packs";
import { bouncerCredits, mailboxCheckEnabled } from "@/lib/mailbox-check";
import { rateLimitResponse } from "@/lib/rate-limit";

const schema = z.object({ pack: z.string().max(20), provider: z.enum(["paypal", "paystack"]) });
const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

/** Starts a Paystack or PayPal payment for a pack of paid mailbox checks. */
export async function POST(request: Request) {
  const supabase = await createClient();
  if (!supabase) return fail("Supabase is not configured.", 503);
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user?.email) return fail("Sign in before buying checks.", 401);
  const limited = await rateLimitResponse(`check-checkout:${user.id}`, 20, 3600);
  if (limited) return limited;
  const input = schema.safeParse(await request.json().catch(() => null));
  const pack = input.success ? CHECK_PACKS.find((item) => item.id === input.data.pack) : undefined;
  if (!input.success || !pack) return fail("Choose a valid pack and payment method.", 400);
  const { provider } = input.data;
  if (!mailboxCheckEnabled()) return fail("The paid check is not available yet.", 503);
  // Never sell checks that cannot be delivered.
  if ((await bouncerCredits()) < pack.checks) return fail("This pack is temporarily unavailable. Choose a smaller one or contact support.", 503);

  const admin = createAdminClient();
  const id = crypto.randomUUID();
  const currency = provider === "paypal" ? "USD" : "NGN";
  const amountMinor = provider === "paypal" ? pack.priceCents : pack.priceKobo;
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || new URL(request.url).origin;
  const register = (reference: string) => admin.from("mailbox_check_orders").insert({ id, user_id: user.id, checks: pack.checks, amount_minor: amountMinor, currency, payment_provider: provider, provider_reference: reference });
  try {
    if (provider === "paystack") {
      const reference = `paystack-checks-${id}`;
      const saved = await register(reference);
      if (saved.error) throw new Error(saved.error.message);
      const response = await fetch("https://api.paystack.co/transaction/initialize", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ email: user.email, amount: String(amountMinor), currency, reference, callback_url: `${appUrl}/verify?checkout=paystack&reference=${reference}`, metadata: { check_order_id: id, user_id: user.id } }),
        signal: AbortSignal.timeout(15000), cache: "no-store",
      });
      const result = await response.json().catch(() => null) as { status?: boolean; message?: string; data?: { authorization_url?: string } } | null;
      if (!response.ok || !result?.status || !result.data?.authorization_url) throw new Error(result?.message ?? "Paystack refused the request.");
      return NextResponse.json({ url: result.data.authorization_url });
    }
    const response = await fetch(`${paypalApiBase()}/v2/checkout/orders`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await getPayPalAccessToken()}`, "Content-Type": "application/json", "PayPal-Request-Id": id },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{ reference_id: id, custom_id: checkOrderCustomId(id), description: `${pack.checks.toLocaleString("en-US")} paid mailbox checks`, amount: { currency_code: currency, value: (amountMinor / 100).toFixed(2) } }],
        application_context: { return_url: `${appUrl}/verify?checkout=paypal`, cancel_url: `${appUrl}/verify`, user_action: "PAY_NOW" },
      }),
      signal: AbortSignal.timeout(15000), cache: "no-store",
    });
    const result = await response.json().catch(() => null) as { id?: string; message?: string; links?: { rel?: string; href?: string }[] } | null;
    const url = result?.links?.find((link) => link.rel === "approve")?.href;
    if (!response.ok || !result?.id || !url) throw new Error(result?.message ?? "PayPal refused the request.");
    const saved = await register(result.id);
    if (saved.error) throw new Error(saved.error.message);
    return NextResponse.json({ url });
  } catch (error) {
    console.error("Check pack checkout failed:", error instanceof Error ? error.message : error);
    return fail("Could not start the payment. Please try again later.", 502);
  }
}
