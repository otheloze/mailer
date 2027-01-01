import { describe, expect, it } from "vitest";
import { planBouncedRemoval, type AddressRow } from "./bounced-contacts";

const row = (id: string, contact_id: string, status: string, is_primary = false): AddressRow => ({ id, contact_id, email: `${id}@example.com`, status, is_primary, consent_at: null, consent_source: null });

describe("planBouncedRemoval", () => {
  it("deletes a contact whose only addresses bounced", () => {
    expect(planBouncedRemoval([row("a", "c1", "bounced", true), row("b", "c1", "bounced")], ["a", "b"]))
      .toEqual({ deleteContactIds: ["c1"], deleteAddressIds: [], promote: [] });
  });
  it("keeps a contact with another address and makes a subscribed one the main address", () => {
    const plan = planBouncedRemoval([row("a", "c1", "bounced", true), row("b", "c1", "unsubscribed"), row("c", "c1", "subscribed")], ["a"]);
    expect(plan.deleteContactIds).toEqual([]);
    expect(plan.deleteAddressIds).toEqual(["a"]);
    expect(plan.promote.map((item) => item.id)).toEqual(["c"]);
  });
  it("leaves the main address alone when another one bounced", () => {
    expect(planBouncedRemoval([row("a", "c1", "subscribed", true), row("b", "c1", "bounced")], ["b"]))
      .toEqual({ deleteContactIds: [], deleteAddressIds: ["b"], promote: [] });
  });
  it("never removes an address that did not bounce", () => {
    expect(planBouncedRemoval([row("a", "c1", "subscribed", true)], ["a"])).toEqual({ deleteContactIds: [], deleteAddressIds: [], promote: [] });
  });
});
