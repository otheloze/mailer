import { expect, it } from "vitest";
import { isBoughtList } from "./sending-policy";

it("refuses sources that say the list was bought, without blocking real customers", () => {
  for (const source of ["Purchased list", "bought from a vendor", "lead data", "Scraped from LinkedIn", "rented database"]) expect(isBoughtList(source)).toBe(true);
  for (const source of ["Signup form", "Customer purchase at checkout", "Webinar registration", "Shop purchases 2026", "Lead form on our website"]) expect(isBoughtList(source)).toBe(false);
});
