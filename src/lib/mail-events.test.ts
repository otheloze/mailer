import { describe, expect, it } from "vitest";
import { parseMailEvent } from "./mail-events";

const id = "3f0e8b0c-2222-4333-8444-555566667777";
const event = (eventType: string, extra: object = {}) => JSON.stringify({ eventType, mail: { messageId: "m1", timestamp: "2026-12-29T10:00:00Z", destination: ["Ann@Example.com"], tags: { queue_id: [id] } }, ...extra });

describe("parseMailEvent", () => {
  it("reads deliveries, opens and clicks", () => {
    expect(parseMailEvent(event("Delivery", { delivery: { timestamp: "2026-12-29T10:00:05Z" } }))).toMatchObject({ id: "m1:email.delivered:2026-12-29T10:00:05Z", type: "email.delivered", emails: ["ann@example.com"], queueId: id, suppress: null });
    expect(parseMailEvent(event("Click", { click: { link: "https://x.com" } }))).toMatchObject({ type: "email.clicked", payload: { link: "https://x.com" } });
    expect(parseMailEvent(event("DeliveryDelay", { deliveryDelay: { delayType: "MailboxFull" } }))).toMatchObject({ type: "email.delivery_delayed", payload: { reason: "MailboxFull" } });
  });
  it("blocks an address only for permanent bounces and complaints", () => {
    expect(parseMailEvent(event("Bounce", { bounce: { bounceType: "Permanent", bounceSubType: "General" } }))).toMatchObject({ type: "email.bounced", suppress: "bounced" });
    expect(parseMailEvent(event("Bounce", { bounce: { bounceType: "Permanent", bounceSubType: "OnAccountSuppressionList" } }))).toMatchObject({ type: "email.suppressed", suppress: "bounced" });
    expect(parseMailEvent(event("Bounce", { bounce: { bounceType: "Permanent", bounceSubType: "EmailValidationSuppressed" } }))).toMatchObject({ type: "email.suppressed", suppress: null });
    expect(parseMailEvent(event("Bounce", { bounce: { bounceType: "Transient", bounceSubType: "MailboxFull" } }))).toMatchObject({ type: "email.failed", suppress: null });
    expect(parseMailEvent(event("Complaint", { complaint: { complaintFeedbackType: "abuse" } }))).toMatchObject({ type: "email.complained", suppress: "complained" });
    expect(parseMailEvent(event("Complaint", { complaint: { complaintFeedbackType: "not-spam" } }))).toBeNull();
  });
  it("ignores other messages", () => {
    expect(parseMailEvent(event("Send"))).toBeNull();
    expect(parseMailEvent("Successfully validated SNS topic for Amazon SES event publishing.")).toBeNull();
    expect(parseMailEvent('{"Type":"Notification"}')).toBeNull();
  });
});
