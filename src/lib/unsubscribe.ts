import { createHmac, timingSafeEqual } from "node:crypto";
import { escapeHtml } from "@/lib/compose-email";

// Older saved campaigns carry a prefixed form of the placeholder, so any prefix is accepted.
const PLACEHOLDER = /\{\{\{\s*\w*UNSUBSCRIBE_URL\s*\}\}\}/g;
const PLACEHOLDER_HREF = /href=(["'])\{\{\{\s*\w*UNSUBSCRIBE_URL\s*\}\}\}\1/g;
const EMPTY_ID = "0";

function signature(payload: string) {
  const secret = process.env.UNSUBSCRIBE_SECRET;
  if (!secret || secret.length < 32) throw new Error("UNSUBSCRIBE_SECRET is not configured (at least 32 characters).");
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/** Signed, so a link works for its own address only. It needs no database row and never expires. */
export function unsubscribeToken(email: string, queueId?: string) {
  const payload = `${Buffer.from(email.trim().toLowerCase()).toString("base64url")}.${queueId ?? EMPTY_ID}`;
  return `${payload}.${signature(payload)}`;
}

export function readUnsubscribeToken(token: string | null | undefined) {
  const parts = (token ?? "").split(".");
  if (parts.length !== 3) return null;
  const [encoded, queueId, given] = parts;
  const expected = Buffer.from(signature(`${encoded}.${queueId}`));
  const actual = Buffer.from(given);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return { email: Buffer.from(encoded, "base64url").toString("utf8"), queueId: queueId === EMPTY_ID ? null : queueId };
}

/** Puts one recipient's unsubscribe link into a rendered campaign, with the headers mail apps use for one-click. */
export function personalizeCampaign(content: { html: string; text: string }, email: string, queueId?: string) {
  const base = (process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000").replace(/\/+$/, "");
  const token = unsubscribeToken(email, queueId);
  const page = `${base}/unsubscribe?t=${token}`;
  const text = content.text.replace(PLACEHOLDER, page);
  return {
    // Without ses:no-track the link would be routed through SES click tracking.
    html: content.html.replace(PLACEHOLDER_HREF, `ses:no-track href="${escapeHtml(page)}"`).replace(PLACEHOLDER, escapeHtml(page)),
    text: text.includes(page) ? text : `${text}\n\nUnsubscribe: ${page}`.trim(),
    headers: { "List-Unsubscribe": `<${base}/api/unsubscribe?t=${token}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}
