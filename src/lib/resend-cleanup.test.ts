import { describe, expect, it } from "vitest";
import { planResendCleanup } from "./resend-cleanup";

const contacts = [
  { id: "1", email: "gone@example.com", unsubscribed: false },
  { id: "2", email: "Left@Example.com", unsubscribed: true },
  { id: "3", email: "active@example.com", unsubscribed: false },
  { id: "4", email: "shared@example.com", unsubscribed: false },
  { id: "5", email: "pending@example.com", unsubscribed: false },
  { id: "6", email: "bounced@example.com", unsubscribed: false },
];
const app = [
  { email: "left@example.com", status: "unsubscribed" },
  { email: "active@example.com", status: "subscribed" },
  { email: "shared@example.com", status: "unsubscribed" },
  { email: "shared@example.com", status: "subscribed" },
  { email: "pending@example.com", status: "pending_consent" },
  { email: "bounced@example.com", status: "bounced" },
  { email: "bounced@example.com", status: "complained" },
];

describe("planResendCleanup", () => {
  it("deletes contacts the app no longer has and ones every user has finished with", () => {
    expect(planResendCleanup(contacts, app)).toEqual([
      { id: "1", email: "gone@example.com", reason: "not_in_app" },
      { id: "2", email: "Left@Example.com", reason: "finished" },
      { id: "6", email: "bounced@example.com", reason: "finished" },
    ]);
  });

  it("keeps an address any user still has subscribed or pending consent", () => {
    const ids = planResendCleanup(contacts, app).map((item) => item.id);
    expect(ids).not.toContain("3");
    expect(ids).not.toContain("4");
    expect(ids).not.toContain("5");
  });
});
