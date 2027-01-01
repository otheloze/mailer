import type { EmailCheck, EmailVerdict } from "./email-check";

// Client-safe helpers for email check results (no node:dns import here).

export const VERDICTS: EmailVerdict[] = ["ok", "risky", "invalid", "unknown"];
export const VERDICT_LABELS: Record<EmailVerdict, string> = { ok: "Domain OK", risky: "Risky", invalid: "Undeliverable", unknown: "Unknown" };

/** What to add after a check: drop undeliverable, keep only "Domain OK" (plus unchecked "Unknown"), or keep everything. */
export type KeepPolicy = "skip_invalid" | "only_good" | "all";

/** Each customer's free mailbox checks, and the email credits (about $0.001 each) charged per check after that. */
export const FREE_MAILBOX_CHECKS = 50;
export const MAILBOX_CHECK_CREDITS = 20;

const normalize = (email: string) => email.trim().toLowerCase();

/** Returns the items whose email passes the policy. Items without a result are kept (they were not checked). */
export function keepByPolicy<T>(items: T[], emailOf: (item: T) => string, results: EmailCheck[], policy: KeepPolicy): T[] {
  if (policy === "all") return items;
  const verdicts = new Map(results.map((result) => [normalize(result.email), result.verdict]));
  return items.filter((item) => {
    const verdict = verdicts.get(normalize(emailOf(item)));
    if (!verdict || verdict === "ok" || verdict === "unknown") return true;
    if (verdict === "invalid") return false;
    return policy === "skip_invalid";
  });
}

/** Reads a Hunter verification. "undeliverable" and "invalid" contain "deliverable" and "valid", so the bad results are tested first. */
export function hunterLeadStatus(status?: string, result?: string) {
  const text = `${status ?? ""} ${result ?? ""}`.toLowerCase();
  if (/undeliverable|invalid/.test(text)) return "invalid";
  if (/deliverable|valid/.test(text)) return "valid";
  return /risky|accept_all|webmail|disposable/.test(text) ? "risky" : "unknown";
}

export function countVerdicts(results: EmailCheck[]) {
  const counts: Record<EmailVerdict, number> = { ok: 0, risky: 0, invalid: 0, unknown: 0 };
  results.forEach((item) => { counts[item.verdict]++; });
  return counts;
}
