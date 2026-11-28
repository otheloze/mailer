"use client";

import { useRef, useState } from "react";
import { Trash2, X } from "lucide-react";
import { formatNumber } from "@/lib/utils";

export type ContactEmail = { id: string; email: string; status: string; consent_at: string | null; consent_source: string | null; is_primary: boolean };
export type Contact = { id: string; email: string; first_name: string | null; last_name: string | null; status: string; tags: string[]; created_at: string; audience_id: string | null; consent_at?: string | null; consent_source?: string | null; contact_emails?: ContactEmail[] };
export type Audience = { id: string; name: string };

// Each request stays small because the server copies every new address to Resend before it answers.
const ADD_CHUNK = 50;

export type AddProgress = { done: number; total: number; created: number; skipped: number };

/** Adds each address as its own subscribed contact, 50 per request. Returns what was added, even when it stops early. */
export async function addContactsInChunks(emails: string[], options: { audienceId: string | null; tags: string[]; consentSource: string; onProgress?: (progress: AddProgress) => void; cancelled?: { current: boolean } }) {
  const created: Contact[] = []; const warnings: string[] = []; let skipped = 0; let error = "";
  for (let offset = 0; offset < emails.length; offset += ADD_CHUNK) {
    if (options.cancelled?.current) break;
    const chunk = emails.slice(offset, offset + ADD_CHUNK);
    try {
      const response = await fetch("/api/contacts", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ contacts: chunk.map((email) => ({ email, audienceId: options.audienceId || null, tags: options.tags })), consent: true, consentSource: options.consentSource }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Could not add these contacts.");
      created.push(...(result.contacts ?? [])); skipped += result.duplicates ?? 0;
      if (result.warning) warnings.push(result.warning);
    } catch (reason) {
      error = `Stopped after adding ${formatNumber(created.length)}: ${reason instanceof Error ? reason.message : "request failed."}`;
      break;
    }
    options.onProgress?.({ done: Math.min(offset + chunk.length, emails.length), total: emails.length, created: created.length, skipped });
  }
  const stopped = !!options.cancelled?.current;
  const summary = `Added ${formatNumber(created.length)} contact${created.length === 1 ? "" : "s"}.${skipped ? ` ${formatNumber(skipped)} already existed and were skipped.` : ""}${stopped ? " Stopped before the end." : ""}${warnings[0] ? ` ${warnings[0]}` : ""}`;
  return { created, skipped, error, stopped, complete: !error && !stopped && created.length + skipped >= emails.length, summary };
}

const DELETE_CHUNK = 50;

export function DeleteContactsModal({ ids, close, removed, finished }: { ids: string[]; close: () => void; removed: (ids: string[]) => void; finished: (summary: string) => void }) {
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<{ done: number; deleted: number; failed: number; running: boolean } | null>(null);
  const cancelled = useRef(false);
  const needsTyping = ids.length > 100;
  const running = !!progress?.running;

  async function start() {
    cancelled.current = false; setError("");
    let deleted = 0; let done = 0; let failedRequest = false;
    const failures: { email: string; error: string }[] = [];
    setProgress({ done: 0, deleted: 0, failed: 0, running: true });
    for (let offset = 0; offset < ids.length; offset += DELETE_CHUNK) {
      if (cancelled.current) break;
      const chunk = ids.slice(offset, offset + DELETE_CHUNK);
      try {
        const response = await fetch("/api/contacts/bulk-delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: chunk }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error ?? "Could not delete these contacts.");
        deleted += result.deleted ?? 0; failures.push(...(result.failed ?? []));
        if (result.deletedIds?.length) removed(result.deletedIds);
      } catch (reason) {
        failedRequest = true;
        setError(`Stopped after deleting ${formatNumber(deleted)}: ${reason instanceof Error ? reason.message : "request failed."}`);
        break;
      }
      done = Math.min(offset + chunk.length, ids.length);
      setProgress({ done, deleted, failed: failures.length, running: true });
    }
    setProgress({ done, deleted, failed: failures.length, running: false });
    const summary = `Deleted ${formatNumber(deleted)} contact${deleted === 1 ? "" : "s"}.${failures.length ? ` ${formatNumber(failures.length)} address${failures.length === 1 ? "" : "es"} could not leave their Resend Segment, so those contacts were kept (first: ${failures[0].email}, ${failures[0].error}).` : ""}${cancelled.current ? " Stopped before the end." : ""}`;
    finished(summary);
    if (!cancelled.current && !failedRequest && !failures.length) close();
  }

  const percent = progress ? Math.round((progress.done / ids.length) * 100) : 0;
  return <div className="fixed inset-0 z-50 grid place-items-center bg-black/35 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget && !running) close(); }}>
    <div role="dialog" aria-modal="true" aria-labelledby="delete-contacts-title" className="w-full max-w-[460px] rounded-2xl border border-line bg-white p-5 shadow-xl dark:border-[#30302d] dark:bg-[#191918]">
      <div className="flex items-start justify-between"><h2 id="delete-contacts-title" className="text-[16px] font-semibold">Delete {formatNumber(ids.length)} contact{ids.length === 1 ? "" : "s"}?</h2><button type="button" aria-label="Close" disabled={running} onClick={close} className="rounded-md p-1 text-muted disabled:opacity-40"><X size={17} /></button></div>
      <p className="mt-2 text-[14px] leading-6 text-muted">They are removed from your contact list and from any Resend Segment they belong to. This can&apos;t be undone, so export your contacts first if you might need them.</p>
      {needsTyping && !progress && <label className="mt-4 grid gap-1 text-[14px] font-medium text-[#686863]">Type DELETE to confirm<input value={typed} onChange={(event) => setTyped(event.target.value)} autoFocus className="h-9 rounded-lg border border-line bg-white px-3 font-mono text-xs outline-none focus:border-red-300 dark:border-[#30302d] dark:bg-[#222220]" /></label>}
      {progress && <div className="mt-4">
        <div className="flex justify-between text-[13px] text-muted tabular-nums"><span>{running ? "Deleting…" : "Finished"} {formatNumber(progress.done)} of {formatNumber(ids.length)}</span><span>{percent}%</span></div>
        <div role="progressbar" aria-valuemin={0} aria-valuemax={ids.length} aria-valuenow={progress.done} className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-[#eef1f5] dark:bg-[#262624]"><div className="h-full rounded-full bg-red-600 transition-[width] duration-500" style={{ width: `${percent}%` }} /></div>
        <div className="mt-1.5 text-[12px] text-muted tabular-nums">{formatNumber(progress.deleted)} deleted{progress.failed ? ` · ${formatNumber(progress.failed)} kept (Resend error)` : ""}</div>
      </div>}
      {error && <p role="alert" className="mt-3 text-xs text-red-600">{error}</p>}
      <div className="mt-5 flex justify-end gap-2">
        {running ? <button type="button" onClick={() => { cancelled.current = true; }} className="h-9 rounded-lg border border-red-200 px-3 text-xs font-medium text-red-600">Stop</button>
          : <button type="button" onClick={close} className="h-9 rounded-lg border border-line px-3 text-xs font-medium dark:border-[#30302d]">{progress ? "Close" : "Cancel"}</button>}
        {!progress && <button type="button" onClick={() => void start()} disabled={needsTyping && typed.trim() !== "DELETE"} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-red-600 px-4 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"><Trash2 size={13} /> Delete {formatNumber(ids.length)}</button>}
      </div>
    </div>
  </div>;
}
