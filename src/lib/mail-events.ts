import type { SupabaseClient } from "@supabase/supabase-js";
import { DeleteMessageBatchCommand, ReceiveMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { enforceSenderHealth } from "@/lib/sending-controls";

let client: SQSClient | undefined;
const getQueueClient = () => (client ??= new SQSClient({
  region: process.env.AWS_REGION || "eu-west-1",
  requestHandler: { connectionTimeout: 5000, requestTimeout: 20000, throwOnRequestTimeout: true },
}));

export type MailEvent = {
  id: string;
  type: string;
  occurredAt: string;
  emails: string[];
  queueId: string | null;
  suppress: "bounced" | "complained" | null;
  payload: Record<string, unknown>;
};

type Section = { timestamp?: string; bounceType?: string; bounceSubType?: string; complaintSubType?: string; complaintFeedbackType?: string; link?: string; reason?: string; delayType?: string; bouncedRecipients?: { emailAddress?: string; diagnosticCode?: string }[] };
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Turns one SES event into the app's own event, or null for types the app does not use. */
export function parseMailEvent(body: string): MailEvent | null {
  // AWS also posts plain-text notices, such as when tracking is first connected.
  if (!body.trimStart().startsWith("{")) return null;
  const raw = JSON.parse(body) as Record<string, unknown> & { mail?: { messageId?: string; timestamp?: string; destination?: string[]; tags?: Record<string, string[]> } };
  const kind = String(raw.eventType ?? raw.notificationType ?? "");
  const mail = raw.mail;
  if (!mail?.messageId) return null;
  const section = (raw[{ DeliveryDelay: "deliveryDelay" }[kind] ?? kind.toLowerCase()] ?? {}) as Section;

  let type: string;
  let suppress: MailEvent["suppress"] = null;
  if (kind === "Delivery") type = "email.delivered";
  else if (kind === "Open") type = "email.opened";
  else if (kind === "Click") type = "email.clicked";
  else if (kind === "DeliveryDelay") type = "email.delivery_delayed";
  else if (kind === "Reject") type = "email.failed";
  else if (kind === "Complaint") {
    type = section.complaintSubType === "OnAccountSuppressionList" ? "email.suppressed" : "email.complained";
    // "not-spam" is a recipient moving the message out of the junk folder.
    if (section.complaintFeedbackType === "not-spam") return null;
    suppress = "complained";
  } else if (kind === "Bounce") {
    // Only permanent bounces block the address; a full mailbox or an outage may clear up.
    const permanent = section.bounceType === "Permanent";
    // SES Auto Validation stopped it before sending. That is a prediction, not a bounce, so it neither
    // blocks the address for good nor counts against the sender.
    const predicted = section.bounceSubType === "EmailValidationSuppressed";
    type = !permanent ? "email.failed" : predicted || /SuppressionList|^Suppressed$/.test(section.bounceSubType ?? "") ? "email.suppressed" : "email.bounced";
    suppress = permanent && !predicted ? "bounced" : null;
  } else return null;

  const occurredAt = section.timestamp ?? mail.timestamp ?? "";
  const queueId = mail.tags?.queue_id?.[0] ?? null;
  const detail = section.bouncedRecipients?.[0]?.diagnosticCode;
  const emails = (mail.destination ?? []).map((email) => email.trim().toLowerCase()).filter(Boolean);
  return {
    // The same event may be delivered twice, so its id comes from its content.
    id: `${mail.messageId}:${type}:${occurredAt}`,
    type,
    occurredAt: Number.isNaN(Date.parse(occurredAt)) ? new Date().toISOString() : occurredAt,
    emails,
    queueId: queueId && UUID.test(queueId) ? queueId : null,
    suppress,
    payload: Object.fromEntries(Object.entries({ to: emails, message_id: mail.messageId, bounce_type: section.bounceType, bounce_subtype: section.bounceSubType, link: section.link, reason: section.reason ?? section.delayType, detail: detail?.slice(0, 500) }).filter(([, value]) => value !== undefined)),
  };
}

/** Stores an event and returns the campaign owner's id, or null for emails that are not from a campaign. */
export async function recordMailEvent(admin: SupabaseClient, event: MailEvent) {
  const { data, error } = await admin.rpc("record_email_event", {
    p_event_id: event.id, p_type: event.type, p_occurred_at: event.occurredAt, p_emails: event.emails,
    p_queue_id: event.queueId, p_suppress: event.suppress, p_payload: event.payload,
  });
  if (error) throw new Error(error.message);
  return (data as string | null) ?? null;
}

/** Reads waiting SES events from the queue. An event that cannot be stored stays there and is tried again. */
export async function runMailEvents(admin: SupabaseClient, deadline: number, health: typeof enforceSenderHealth = enforceSenderHealth) {
  const QueueUrl = process.env.SES_EVENTS_QUEUE_URL;
  if (!QueueUrl) return { events: 0, more: false };
  let events = 0;
  let more = true;
  const check = new Set<string>();
  while (more && Date.now() < deadline) {
    const { Messages = [] } = await getQueueClient().send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10 }));
    more = Messages.length > 0;
    if (!more) break;
    const done = await Promise.all(Messages.map(async (message, index) => {
      try {
        const event = parseMailEvent(message.Body ?? "");
        if (event) {
          const owner = await recordMailEvent(admin, event);
          if (owner && (event.type === "email.bounced" || event.type === "email.complained")) check.add(owner);
        }
        events++;
        return { Id: String(index), ReceiptHandle: message.ReceiptHandle! };
      } catch (error) {
        console.error("Could not store a mail event:", error instanceof Error ? error.message : error);
        return null;
      }
    }));
    const Entries = done.filter((entry) => entry !== null);
    if (Entries.length) await getQueueClient().send(new DeleteMessageBatchCommand({ QueueUrl, Entries }));
  }
  // Pause an account, and stop what it is sending, as soon as its results get too poor.
  for (const userId of check) await health(admin, userId);
  return { events, more };
}
