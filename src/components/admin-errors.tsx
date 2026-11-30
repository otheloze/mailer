"use client";

import { useEffect, useState } from "react";
import { Bug, LoaderCircle } from "lucide-react";
import { formatNumber } from "@/lib/utils";
import type { ErrorGroup } from "@/lib/app-errors";

type Report = { total: number; last24h: number; groups: ErrorGroup[] };

/** Admin panel: unhandled server errors from the last 7 days, grouped by route and message. */
export function AdminErrors() {
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function load() {
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/admin/errors", { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Could not load errors.");
      setReport(result);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not load errors."); }
    finally { setBusy(false); }
  }

  useEffect(() => { void load(); }, []);

  return <section className="mt-8 overflow-hidden rounded-2xl border border-line bg-white shadow-soft dark:border-[#2a3550] dark:bg-[#17233d]">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4 dark:border-[#2a3550]">
      <div className="flex items-center gap-3">
        <span className="grid size-9 place-items-center rounded-xl bg-[#fff1f0] text-[#c0392b]"><Bug size={16} /></span>
        <div><h2 className="text-[15px] font-semibold">Server errors</h2><p className="text-[13px] text-muted">Unhandled errors from the last 7 days, grouped. Kept for 30 days.</p></div>
      </div>
      <button type="button" onClick={() => void load()} disabled={busy} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-xs font-medium disabled:opacity-50 dark:border-[#30302d]">{busy ? <LoaderCircle size={14} className="animate-spin" /> : null}Refresh</button>
    </div>
    <div className="px-5 py-4 text-[14px]">
      {report && <p><span className="font-semibold tabular-nums">{formatNumber(report.last24h)}</span> in the last 24 hours · <span className="font-semibold tabular-nums">{formatNumber(report.total)}</span> in 7 days</p>}
      {report && report.groups.length === 0 && <p className="mt-2 text-muted">No server errors recorded.</p>}
      {report && report.groups.length > 0 && <div className="mt-3 overflow-x-auto">
        <table className="w-full text-left text-[13px]">
          <thead className="text-muted"><tr><th className="py-2 pr-3 font-medium">Count</th><th className="py-2 pr-3 font-medium">Route</th><th className="py-2 pr-3 font-medium">Error</th><th className="py-2 font-medium">Last seen</th></tr></thead>
          <tbody>{report.groups.map((group) => <tr key={`${group.route}|${group.message}`} className="border-t border-line align-top dark:border-[#2a3550]">
            <td className="py-2 pr-3 tabular-nums">{formatNumber(group.count)}</td>
            <td className="py-2 pr-3 font-mono text-[12px]">{group.route ?? "—"}</td>
            <td className="max-w-[420px] break-words py-2 pr-3">{group.message}</td>
            <td className="whitespace-nowrap py-2 tabular-nums text-muted">{new Date(group.lastSeen).toLocaleString()}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      {error && <p role="alert" className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  </section>;
}
