import type { SupabaseClient } from "@supabase/supabase-js";
import { getResend } from "./resend";
import { withResendRetry } from "./segments";

export type ResendContact = { id: string; email: string; unsubscribed: boolean };
export type AppAddress = { email: string; status: string };
export type CleanupReason = "not_in_app" | "finished";
export type CleanupCandidate = { id: string; email: string; reason: CleanupReason };

// Addresses the app will never mail again. The app keeps these rows, so the block stays even after Resend forgets them.
const FINISHED = new Set(["unsubscribed", "bounced", "complained"]);

/**
 * Picks the Resend contacts that are safe to delete: ones no app contact uses any more,
 * and ones where every app row for that address is unsubscribed, bounced or complained.
 * An address that any user still has as subscribed or pending consent is always kept.
 */
export function planResendCleanup(contacts: ResendContact[], appAddresses: AppAddress[]): CleanupCandidate[] {
  const statuses = new Map<string, Set<string>>();
  for (const address of appAddresses) {
    const key = address.email.trim().toLowerCase();
    if (!statuses.has(key)) statuses.set(key, new Set());
    statuses.get(key)!.add(address.status);
  }
  const candidates: CleanupCandidate[] = [];
  for (const contact of contacts) {
    const found = statuses.get(contact.email.trim().toLowerCase());
    if (!found) candidates.push({ id: contact.id, email: contact.email, reason: "not_in_app" });
    else if ([...found].every((status) => FINISHED.has(status))) candidates.push({ id: contact.id, email: contact.email, reason: "finished" });
  }
  return candidates;
}

export async function listAllResendContacts() {
  const resend = getResend();
  const contacts: ResendContact[] = [];
  let after: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const { data, error } = await withResendRetry(() => resend.contacts.list(after ? { limit: 100, after } : { limit: 100 }));
    if (error) throw new Error(`Could not list Resend contacts: ${error.message}`);
    const rows = data?.data ?? [];
    contacts.push(...rows.map((row) => ({ id: row.id, email: row.email, unsubscribed: row.unsubscribed })));
    if (!data?.has_more || !rows.length) break;
    after = rows[rows.length - 1].id;
  }
  return contacts;
}

/** Every address in the app, across all users (service-role client). Pass `emails` to load only those. */
export async function loadAppAddresses(admin: SupabaseClient, emails?: string[]) {
  const rows: AppAddress[] = [];
  if (emails) {
    if (!emails.length) return rows;
    // Stored addresses are lowercased on insert; compare in lowercase.
    const { data, error } = await admin.from("contact_emails").select("email,status").in("email", emails.map((email) => email.toLowerCase()));
    if (error) throw new Error(error.message);
    return data ?? [];
  }
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from("contact_emails").select("email,status").order("id").range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}
