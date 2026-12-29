import type { SupabaseClient } from "@supabase/supabase-js";
import { getSendingAllowance, sendEmail } from "@/lib/email";
import { settleSend, stopSend } from "@/lib/campaign-sends";
import { enforceSenderHealth } from "@/lib/sending-controls";
import { personalizeCampaign } from "@/lib/unsubscribe";

type OpenSend = { id: string; user_id: string; status: string };
type Content = { from_address: string; reply_to: string | null; subject: string; html: string; text_content: string };
type Result = { id: string; status: "sent" | "failed" | "pending"; message_id?: string; error?: string };
export type QueueDeps = { send: typeof sendEmail; allowance: typeof getSendingAllowance; health: typeof enforceSenderHealth; settle: typeof settleSend; sleep: (ms: number) => Promise<unknown> };

const defaults: QueueDeps = { send: sendEmail, allowance: getSendingAllowance, health: enforceSenderHealth, settle: settleSend, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

/** What to do after the mail service refuses an email: give up on it, try it later, or stop sending for now. */
export function classifySendError(error: unknown): "reject" | "retry" | "halt" | "unclear" {
  const { name = "", message = "", code = "", $metadata } = (error ?? {}) as { name?: string; message?: string; code?: string; $metadata?: { httpStatusCode?: number } };
  if (/daily message quota|sending paused|account.*(paused|suspended)/i.test(message) || /AccountSuspended|SendingPaused|LimitExceeded|AccessDenied|Credentials|UnrecognizedClient|ExpiredToken/i.test(name)) return "halt";
  if (/Throttl|TooManyRequests/i.test(name) || $metadata?.httpStatusCode === 429) return "retry";
  // Never reached the mail service, or it failed on its side: wait and try again.
  if (/ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH/.test(`${code} ${message}`) || ($metadata?.httpStatusCode ?? 0) >= 500) return "halt";
  if ($metadata?.httpStatusCode) return "reject";
  // Cut off without an answer. It may have been sent, so it is not repeated.
  return "unclear";
}

/** Why an account may not send right now, or null. */
async function accountBlock(admin: SupabaseClient, userId: string, health: QueueDeps["health"]) {
  const { data, error } = await admin.from("client_account_controls").select("status").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(error.message);
  if (data && data.status !== "active") return `Account ${data.status}`;
  return health(admin, userId);
}

/**
 * One run of the campaign queue. Takes turns between campaigns, stays under the SES rate and daily limits,
 * and re-checks each account, so a campaign stops partway when its account is paused or suspended.
 */
export async function runSendQueue(admin: SupabaseClient, deadline: number, overrides: Partial<QueueDeps> = {}) {
  const deps = { ...defaults, ...overrides };
  const summary = { sent: 0, failed: 0, stopped: 0, finished: 0, halted: null as string | null, more: false };
  const { error: staleError } = await admin.rpc("fail_interrupted_emails");
  if (staleError) throw new Error(staleError.message);
  const { data, error } = await admin.rpc("open_campaign_sends");
  if (error) throw new Error(error.message);

  const due: OpenSend[] = [];
  const blocks = new Map<string, string | null>();
  for (const send of (data ?? []) as OpenSend[]) {
    if (send.status === "preparing") { await stopSend(admin, send.id, "Interrupted before it was queued", { toDraft: true }); continue; }
    if (["sent", "failed", "canceled"].includes(send.status)) { await deps.settle(admin, send.id); continue; }
    if (!blocks.has(send.user_id)) blocks.set(send.user_id, await accountBlock(admin, send.user_id, deps.health));
    const block = blocks.get(send.user_id);
    if (block) { if (await stopSend(admin, send.id, block)) summary.stopped++; continue; }
    due.push(send);
  }
  if (!due.length) return summary;

  const allowance = await deps.allowance();
  // Leave room for order, support and test emails.
  let remaining = Math.floor(allowance.remaining - (allowance.max > 0 ? Math.max(5, allowance.max * 0.02) : 0));
  const perSecond = Math.max(1, Math.min(50, Math.floor(allowance.perSecond * 0.9)));
  if (!allowance.enabled) { summary.halted = "SES sending is disabled"; return summary; }

  const contents = new Map<string, Content>();
  while (due.length && Date.now() < deadline) {
    if (remaining <= 0) { summary.halted = "Daily SES limit reached"; return summary; }
    const send = due.shift()!;
    const started = Date.now();
    let content = contents.get(send.id);
    if (!content) {
      const { data: row, error: contentError } = await admin.from("campaign_sends").select("from_address,reply_to,subject,html,text_content").eq("id", send.id).maybeSingle();
      if (contentError) throw new Error(contentError.message);
      if (!row) continue;
      content = row as Content;
      contents.set(send.id, content);
    }
    const { data: claimed, error: claimError } = await admin.rpc("claim_email_batch", { p_send_id: send.id, p_limit: Math.min(perSecond, remaining) });
    if (claimError) throw new Error(claimError.message);
    const batch = (claimed ?? []) as { id: string; email: string; status: string }[];
    if (!batch.length) { if (await deps.settle(admin, send.id)) summary.finished++; continue; }

    let halt: string | null = null;
    const results = await Promise.all(batch.filter((item) => item.status === "sending").map(async (item): Promise<Result> => {
      try {
        const { html, text, headers } = personalizeCampaign({ html: content.html, text: content.text_content }, item.email, item.id);
        const [, name, address] = content.from_address.match(/^([\s\S]*)<([^<>]+)>$/) ?? [null, "", content.from_address];
        const messageId = await deps.send({ fromName: name, fromEmail: address, to: item.email, subject: content.subject, html, text, replyTo: content.reply_to, headers, tags: { queue_id: item.id } });
        return { id: item.id, status: "sent", message_id: messageId };
      } catch (reason) {
        const message = reason instanceof Error ? reason.message : String(reason);
        const action = classifySendError(reason);
        if (action === "halt" || action === "unclear") halt = message;
        return { id: item.id, status: action === "reject" || action === "unclear" ? "failed" : "pending", error: message.slice(0, 500) };
      }
    }));
    if (results.length) {
      // Retried because losing this would leave emails that went out marked as unknown.
      for (let attempt = 1; ; attempt++) {
        const { error: recordError } = await admin.rpc("record_email_results", { p_results: results });
        if (!recordError) break;
        if (attempt === 5) throw new Error(`Could not record sent emails: ${recordError.message}`);
        await deps.sleep(500 * attempt);
      }
    }
    const sent = results.filter((result) => result.status === "sent").length;
    summary.sent += sent;
    summary.failed += results.filter((result) => result.status === "failed").length;
    remaining -= sent;
    if (halt) { summary.halted = halt; return summary; }
    due.push(send);
    const throttled = results.some((result) => result.status === "pending");
    if (results.length) await deps.sleep(Math.max(0, (throttled ? 3000 : 1000 * Math.max(1, results.length / perSecond)) - (Date.now() - started)));
  }
  summary.more = due.length > 0;
  return summary;
}
