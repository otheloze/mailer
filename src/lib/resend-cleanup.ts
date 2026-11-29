import type { SupabaseClient } from "@supabase/supabase-js";
import { getResend } from "./resend";
import { createAdminClient } from "./supabase/admin";
import { isResendNotFound, withResendRetry } from "./segments";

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

// A deleted address with one of these statuses keeps its Resend contact, so a re-import still sees the opt-out there.
const KEEP_IN_RESEND = new Set(["unsubscribed", "complained"]);

/**
 * After a user deletes contacts: the addresses whose Resend contact can go too.
 * An address any app contact still has (any user, any status) is kept, and so is one that opted out.
 */
export function pickResendDeletions(deleted: AppAddress[], remaining: AppAddress[]): string[] {
  const stillUsed = new Set(remaining.map((address) => address.email.trim().toLowerCase()));
  const optedOut = new Set(deleted.filter((address) => KEEP_IN_RESEND.has(address.status)).map((address) => address.email.trim().toLowerCase()));
  const emails = new Set(deleted.map((address) => address.email.trim().toLowerCase()));
  return [...emails].filter((email) => email && !stillUsed.has(email) && !optedOut.has(email));
}

let resendDeletionQueue: Promise<unknown> = Promise.resolve();

/**
 * Deletes the Resend contacts of addresses the user just deleted from the app. Runs one job at a time,
 * so several deletes in a row stay under Resend's rate limit. Re-checks the app in small batches right
 * before deleting, in case the address was re-imported meanwhile.
 */
export function queueResendContactDeletion(deleted: AppAddress[], userId: string) {
  if (!process.env.RESEND_API_KEY || !deleted.length) return resendDeletionQueue;
  const job = resendDeletionQueue.then(async () => {
    const admin = createAdminClient();
    const resend = getResend();
    let removed = 0;
    const failed: { email: string; error: string }[] = [];
    for (let start = 0; start < deleted.length; start += 25) {
      const batch = deleted.slice(start, start + 25);
      const remaining = await loadAppAddresses(admin, batch.map((address) => address.email));
      for (const email of pickResendDeletions(batch, remaining)) {
        const { error } = await withResendRetry(() => resend.contacts.remove({ email }));
        if (error && !isResendNotFound(error)) failed.push({ email, error: error.message });
        else removed++;
      }
    }
    if (failed.length) console.error(`Resend contact deletion: ${failed.length} failed, first: ${failed[0].email}: ${failed[0].error}`);
    await admin.from("activity_logs").insert({
      user_id: userId, action: "resend.contacts_deleted", entity_type: "resend_contact",
      details: { deleted: removed, failed: failed.length, checked: deleted.length },
    });
  }).catch((error) => console.error("Resend contact deletion failed:", error instanceof Error ? error.message : error));
  resendDeletionQueue = job;
  return job;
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
