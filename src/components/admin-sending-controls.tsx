"use client";

import { useEffect, useState } from "react";
import { LoaderCircle, ShieldAlert } from "lucide-react";
import { formatNumber } from "@/lib/utils";

type Review = {
  id: string; email: string; reasons: string[]; recipients: number; createdAt: string; subject: string;
  fromName: string; fromEmail: string; replyTo: string | null; text: string; plainText: string; links: string[];
};
type Paused = { userId: string; email: string; pausedAt: string; reason: string | null };

const button = "inline-flex h-9 items-center rounded-lg border border-line px-3 text-xs font-medium disabled:opacity-50 dark:border-[#30302d]";

/** Admin panel: campaigns held for review and accounts paused for poor results. */
export function AdminSendingControls() {
  const [data, setData] = useState<{ reviews: Review[]; paused: Paused[] } | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function request(body?: Record<string, unknown>) {
    setBusy(true); setError("");
    try {
      if (body) {
        const response = await fetch("/api/admin/sending-controls", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error ?? "Could not save the decision.");
      }
      const response = await fetch("/api/admin/sending-controls", { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Could not load sending controls.");
      setData(result);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not load sending controls."); }
    finally { setBusy(false); }
  }

  useEffect(() => { void request(); }, []);

  return <section className="mb-8 overflow-hidden rounded-2xl border border-line bg-white shadow-soft dark:border-[#2a3550] dark:bg-[#17233d]">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4 dark:border-[#2a3550]">
      <div className="flex items-center gap-3">
        <span className="grid size-9 place-items-center rounded-xl bg-[#fff6e5] text-[#b7791f]"><ShieldAlert size={16} /></span>
        <div><h2 className="text-[15px] font-semibold">Sending controls</h2><p className="text-[13px] text-muted">Campaigns waiting for your review, and accounts paused for too many bounces or complaints.</p></div>
      </div>
      <button type="button" onClick={() => void request()} disabled={busy} className={`${button} gap-1.5`}>{busy ? <LoaderCircle size={14} className="animate-spin" /> : null}Refresh</button>
    </div>
    <div className="space-y-5 px-5 py-4 text-[14px]">
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      {data && <div>
        <h3 className="font-semibold">Waiting for review ({formatNumber(data.reviews.length)})</h3>
        {!data.reviews.length && <p className="mt-1 text-muted">Nothing to review.</p>}
        <ul className="mt-2 space-y-3">{data.reviews.map((review) => <li key={review.id} className="rounded-xl border border-line p-4 dark:border-[#2a3550]">
          <p className="break-words font-medium">{review.subject}</p>
          <dl className="mt-1 space-y-0.5 break-words text-[13px] text-muted">
            <div><dt className="inline">Account: </dt><dd className="inline">{review.email}</dd></div>
            <div><dt className="inline">From: </dt><dd className="inline">{review.fromName || "(no name)"} &lt;{review.fromEmail}&gt;</dd></div>
            <div><dt className="inline">Replies go to: </dt><dd className="inline">{review.replyTo || "the sender address"}</dd></div>
            <div><dt className="inline">Recipients: </dt><dd className="inline tabular-nums">{formatNumber(review.recipients)}</dd></div>
            <div><dt className="inline">Requested: </dt><dd className="inline">{new Date(review.createdAt).toLocaleString()}</dd></div>
          </dl>
          <ul className="mt-2 list-disc pl-5 text-[13px]">{review.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
          <details className="mt-3"><summary className="cursor-pointer text-[13px] font-medium">Read the message</summary>
            <p className="mt-2 max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-[#f7f7f5] p-3 text-[13px] dark:bg-[#0f1930]">{review.text || "(no text; the email may be images only)"}</p>
            {review.plainText && <><p className="mt-2 text-[13px] font-medium">Plain-text version</p><p className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-[#f7f7f5] p-3 text-[13px] dark:bg-[#0f1930]">{review.plainText}</p></>}
            {review.links.length > 0 && <><p className="mt-2 text-[13px] font-medium">Links (shown as text)</p><ul className="mt-1 break-all font-mono text-[12px]">{review.links.map((link) => <li key={link}>{link}</li>)}</ul></>}
          </details>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy} onClick={() => void request({ action: "approve", reviewId: review.id })} className={button}>Approve</button>
            <input value={notes[review.id] ?? ""} onChange={(event) => setNotes({ ...notes, [review.id]: event.target.value })} maxLength={300} aria-label="Reason shown to the customer" placeholder="Reason shown to the customer" className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-transparent px-3 text-[13px] dark:border-[#30302d]" />
            <button type="button" disabled={busy} onClick={() => void request({ action: "reject", reviewId: review.id, note: notes[review.id] })} className={`${button} text-red-600`}>Reject</button>
          </div>
        </li>)}</ul>
      </div>}
      {data && <div>
        <h3 className="font-semibold">Paused accounts ({formatNumber(data.paused.length)})</h3>
        {!data.paused.length && <p className="mt-1 text-muted">No accounts are paused.</p>}
        <ul className="mt-2 space-y-2">{data.paused.map((account) => <li key={account.userId} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line p-3 dark:border-[#2a3550]">
          <div className="min-w-0"><p className="break-words font-medium">{account.email}</p><p className="text-[13px] text-muted">{account.reason} · {new Date(account.pausedAt).toLocaleString()}</p></div>
          <button type="button" disabled={busy} onClick={() => void request({ action: "resume", userId: account.userId })} className={button}>Resume sending</button>
        </li>)}</ul>
      </div>}
    </div>
  </section>;
}
