"use client";

import { useRef, useState } from "react";
import { Download, Eraser, LoaderCircle, Trash2 } from "lucide-react";
import { formatNumber } from "@/lib/utils";

type Candidate = { id: string; email: string; reason: "not_in_app" | "finished" };
const BATCH = 25;
const REASONS: Record<Candidate["reason"], string> = { not_in_app: "No longer in the app", finished: "Unsubscribed, bounced or complained" };

function downloadCsv(rows: Candidate[]) {
  const cell = (value: string) => (/[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  const url = URL.createObjectURL(new Blob([["resend_id,email,reason", ...rows.map((row) => [row.id, row.email, REASONS[row.reason]].map(cell).join(","))].join("\n")], { type: "text/csv" }));
  const link = document.createElement("a"); link.href = url; link.download = `resend-cleanup-${new Date().toISOString().slice(0, 10)}.csv`; link.click(); URL.revokeObjectURL(url);
}

/** Admin panel: removes Resend contacts the app will never mail again, after downloading a copy. */
export function AdminResendCleanup() {
  const [scan, setScan] = useState<{ total: number; candidates: Candidate[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [downloaded, setDownloaded] = useState(false);
  const [progress, setProgress] = useState<{ done: number; deleted: number; failed: number; kept: number } | null>(null);
  const cancelled = useRef(false);
  const running = !!progress && busy;

  async function runScan() {
    setBusy(true); setError(""); setNotice(""); setProgress(null); setDownloaded(false);
    try {
      const response = await fetch("/api/admin/resend-cleanup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "scan" }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Scan failed.");
      setScan(result);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Scan failed."); }
    finally { setBusy(false); }
  }

  async function runDelete() {
    if (!scan?.candidates.length) return;
    if (!window.confirm(`Delete ${formatNumber(scan.candidates.length)} contacts from Resend? The app keeps its own records, so unsubscribed and bounced addresses stay blocked.`)) return;
    cancelled.current = false; setBusy(true); setError(""); setNotice("");
    const list = scan.candidates; const gone = new Set<string>();
    let done = 0, deleted = 0, failed = 0, kept = 0; let firstFailure = "";
    setProgress({ done, deleted, failed, kept });
    try {
      for (let offset = 0; offset < list.length; offset += BATCH) {
        if (cancelled.current) break;
        const chunk = list.slice(offset, offset + BATCH);
        const response = await fetch("/api/admin/resend-cleanup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "delete", contacts: chunk.map(({ id, email }) => ({ id, email })) }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error ?? "Delete failed.");
        (result.deleted as string[]).forEach((id) => gone.add(id));
        deleted += result.deleted.length; failed += result.failed.length; kept += result.kept;
        if (!firstFailure && result.failed[0]) firstFailure = `${result.failed[0].email}: ${result.failed[0].error}`;
        done = Math.min(offset + chunk.length, list.length);
        setProgress({ done, deleted, failed, kept });
      }
    } catch (reason) { setError(`Stopped after ${formatNumber(done)}: ${reason instanceof Error ? reason.message : "request failed."}`); }
    finally {
      setBusy(false);
      setScan((previous) => previous ? { total: previous.total - gone.size, candidates: previous.candidates.filter((item) => !gone.has(item.id)) } : previous);
      setNotice(`Deleted ${formatNumber(deleted)} Resend contacts.${kept ? ` ${formatNumber(kept)} were kept because they are back in use.` : ""}${failed ? ` ${formatNumber(failed)} failed (first: ${firstFailure}).` : ""}${cancelled.current ? " Stopped before the end." : ""}`);
    }
  }

  const counts = { not_in_app: 0, finished: 0 };
  scan?.candidates.forEach((item) => { counts[item.reason]++; });

  return <section className="mt-8 overflow-hidden rounded-2xl border border-line bg-white shadow-soft dark:border-[#2a3550] dark:bg-[#17233d]">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4 dark:border-[#2a3550]">
      <div className="flex items-center gap-3">
        <span className="grid size-9 place-items-center rounded-xl bg-[#eef3ff] text-[#3554c8]"><Eraser size={16} /></span>
        <div><h2 className="text-[15px] font-semibold">Clean up Resend contacts</h2><p className="text-[13px] text-muted">Removes contacts the app will never mail again: ones no user has any more, and ones every user has unsubscribed, bounced or complained.</p></div>
      </div>
      <button type="button" onClick={() => void runScan()} disabled={busy} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-xs font-medium disabled:opacity-50 dark:border-[#30302d]">{busy && !progress ? <LoaderCircle size={14} className="animate-spin" /> : null}{scan ? "Scan again" : "Scan Resend"}</button>
    </div>
    <div className="px-5 py-4 text-[14px]">
      {!scan && !error && <p className="text-muted">Scan first to see what would be removed. Nothing is deleted until you confirm.</p>}
      {scan && <>
        <p><span className="font-semibold tabular-nums">{formatNumber(scan.total)}</span> contacts in Resend · <span className="font-semibold tabular-nums">{formatNumber(scan.candidates.length)}</span> can be removed ({formatNumber(counts.not_in_app)} no longer in the app, {formatNumber(counts.finished)} unsubscribed/bounced/complained) · {formatNumber(scan.total - scan.candidates.length)} stay.</p>
        {scan.candidates.length > 0 && <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={() => { downloadCsv(scan.candidates); setDownloaded(true); }} disabled={running} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-xs font-medium disabled:opacity-50 dark:border-[#30302d]"><Download size={13} /> Download list first</button>
          {running ? <button type="button" onClick={() => { cancelled.current = true; }} className="h-9 rounded-lg border border-red-200 px-3 text-xs font-medium text-red-600">Stop</button>
            : <button type="button" onClick={() => void runDelete()} disabled={!downloaded || busy} title={downloaded ? "" : "Download the list first"} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-red-600 px-3 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"><Trash2 size={13} /> Delete {formatNumber(scan.candidates.length)} from Resend</button>}
        </div>}
      </>}
      {progress && <p className="mt-3 text-[13px] text-muted tabular-nums">{running ? "Deleting…" : "Finished"} {formatNumber(progress.deleted)} deleted · {formatNumber(progress.kept)} kept · {formatNumber(progress.failed)} failed</p>}
      {notice && <p role="status" className="mt-3 text-xs text-[#1e40af] dark:text-[#bcd0ff]">{notice}</p>}
      {error && <p role="alert" className="mt-3 text-xs text-red-600">{error}</p>}
    </div>
  </section>;
}
