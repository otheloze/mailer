import type { SupabaseClient } from "@supabase/supabase-js";
import { getPayPalAccessToken, verifyPaystackTransaction } from "@/lib/payment-providers";
import { confirmPayPalLeadOrder } from "@/lib/lead-orders";
import { checkOrderCustomId } from "@/lib/check-packs";

/**
 * Asks the payment provider whether a check pack was paid (capturing an approved PayPal order), and adds the
 * checks if so. Safe to repeat. `userId` limits it to that customer's own order; webhooks pass none.
 */
export async function settleCheckOrder(admin: SupabaseClient, provider: "paypal" | "paystack", reference: string, userId?: string): Promise<"paid" | "pending" | "not_found" | "mismatch"> {
  let query = admin.from("mailbox_check_orders").select("id,status").eq("payment_provider", provider).eq("provider_reference", reference);
  if (userId) query = query.eq("user_id", userId);
  const { data: order, error } = await query.maybeSingle();
  if (error) throw new Error(error.message);
  if (!order) return "not_found";
  if (order.status === "paid") return "paid";

  let amountMinor: number | null;
  let currency: string | undefined;
  if (provider === "paystack") {
    const transaction = await verifyPaystackTransaction(reference);
    if (transaction.status !== "success" || transaction.reference !== reference) return "pending";
    amountMinor = transaction.amount ?? null;
    currency = transaction.currency;
  } else {
    const result = await confirmPayPalLeadOrder(await getPayPalAccessToken(), reference, order.id as string, checkOrderCustomId(order.id as string));
    if (result.status === "invalid") return "mismatch";
    if (result.status === "pending") return "pending";
    amountMinor = result.amountMinor;
    currency = result.currency;
  }
  const marked = await admin.rpc("mark_mailbox_order_paid", { p_provider: provider, p_reference: reference, p_amount_minor: amountMinor, p_currency: currency });
  if (marked.error) throw new Error(marked.error.message);
  return marked.data as "paid" | "not_found" | "mismatch";
}
