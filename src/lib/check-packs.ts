/** Paid mailbox check packs, priced 50% above what Bouncer charges us for the same number. Naira at ₦1,200 to the dollar. */
export const CHECK_PACKS = [
  { id: "checks-500", checks: 500, priceCents: 600, priceKobo: 720_000 },
  { id: "checks-1000", checks: 1000, priceCents: 1200, priceKobo: 1_440_000 },
  { id: "checks-5000", checks: 5000, priceCents: 5250, priceKobo: 6_300_000 },
  { id: "checks-10000", checks: 10000, priceCents: 9000, priceKobo: 10_800_000 },
] as const;

/** PayPal custom_id for check packs, so webhooks can tell them apart from other payments. */
export const checkOrderCustomId = (orderId: string) => `checks:${orderId}`;
