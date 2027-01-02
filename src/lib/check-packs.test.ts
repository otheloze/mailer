import { describe, expect, it } from "vitest";
import { CHECK_PACKS } from "./check-packs";

describe("CHECK_PACKS", () => {
  it("charges Bouncer's price plus 50% for each size", () => {
    const bouncerCents: Record<number, number> = { 500: 400, 1000: 800, 5000: 3500, 10000: 6000 };
    for (const pack of CHECK_PACKS) {
      expect(pack.priceCents).toBe(bouncerCents[pack.checks] * 1.5);
      expect(pack.priceKobo).toBe(pack.priceCents * 1200);
    }
  });
});
