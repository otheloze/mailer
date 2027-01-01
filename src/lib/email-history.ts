import type { SupabaseClient } from "@supabase/supabase-js";
import { checkEmails, type DomainLookup, type EmailCheck } from "./email-check";

const CHUNK = 100;

/**
 * The full free check: format, provider rules, domain and DNS, then our own sending history.
 * An address that already bounced, for any workspace, is undeliverable whatever its domain says.
 */
export async function verifyEmails(admin: SupabaseClient, emails: string[], lookup?: DomainLookup): Promise<EmailCheck[]> {
  const checks = await checkEmails(emails, lookup);
  const open = [...new Set(checks.filter((check) => check.verdict !== "invalid").map((check) => check.email))];
  const bounced = new Set<string>();
  for (let offset = 0; offset < open.length; offset += CHUNK) {
    const { data, error } = await admin.from("email_suppressions").select("email").eq("reason", "bounced").in("email", open.slice(offset, offset + CHUNK));
    if (error) throw new Error(`Could not read the bounce history: ${error.message}`);
    for (const row of data ?? []) bounced.add(String(row.email));
  }
  return checks.map((check) => bounced.has(check.email) ? { email: check.email, verdict: "invalid", reason: "An earlier email to this address bounced" } : check);
}
