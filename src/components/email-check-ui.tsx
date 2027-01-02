"use client";

import { useState } from "react";
import { Download } from "lucide-react";
import { formatNumber } from "@/lib/utils";
import { CHECK_PACKS } from "@/lib/check-packs";
import type { EmailCheck, EmailVerdict } from "@/lib/email-check";
import { countVerdicts, FREE_MAILBOX_CHECKS, VERDICT_LABELS, VERDICTS, type KeepPolicy } from "@/lib/email-verdicts";

export const VERIFY_CHUNK = 100;

export const VERDICT_COLORS: Record<EmailVerdict, string> = {
  ok: "bg-[#eaf7f1] text-[#26815f] dark:bg-[#17302a] dark:text-[#8fd8b8]",
  risky: "bg-amber-50 text-amber-800 dark:bg-[#3a2f17] dark:text-[#f0cf8a]",
  invalid: "bg-[#fff0ef] text-[#c35a52] dark:bg-[#35201e] dark:text-[#f0a49c]",
  unknown: "bg-[#f3f3f0] text-[#73736c] dark:bg-[#282826] dark:text-[#c8c8c2]",
};

type Progress = (done: number, results: EmailCheck[]) => void;

/** Checks addresses that are not saved yet, 100 per request. Throws with a message saying how far it got. */
export async function checkAddresses(emails: string[], onProgress?: Progress, cancelled?: { current: boolean }, mailbox = false, onUnchecked?: (count: number) => void) {
  const all: EmailCheck[] = [];
  let unchecked = 0;
  for (let offset = 0; offset < emails.length; offset += VERIFY_CHUNK) {
    if (cancelled?.current) break;
    const chunk = emails.slice(offset, offset + VERIFY_CHUNK);
    const response = await fetch("/api/emails/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ emails: chunk, mailbox }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Checked ${formatNumber(offset)} before stopping: ${result.error ?? "the check failed."}`);
    all.push(...result.results);
    onProgress?.(Math.min(offset + chunk.length, emails.length), [...all]);
    unchecked += result.unchecked ?? 0;
    onUnchecked?.(unchecked);
    if (result.warning) throw new Error(result.warning);
  }
  return all;
}

export type Balance = { free: number; paid: number };

export const uncheckedNote = (count: number) => `${formatNumber(count)} address${count === 1 ? "" : "es"} could not be checked by the paid check and kept the free result. You were not charged for ${count === 1 ? "it" : "them"}.`;

const option = "flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-[14px] leading-5";
const badge = "rounded-full px-2 py-0.5 text-[11px] font-semibold";

/** Lets the customer pick the free check or the paid one, and buy more paid checks. */
export function CheckerChoice({ balance, checked, onChange, disabled }: { balance: Balance; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean }) {
  const [buying, setBuying] = useState("");
  const [error, setError] = useState("");
  async function buy(pack: string, provider: "paypal" | "paystack") {
    setBuying(`${pack}-${provider}`); setError("");
    try {
      const response = await fetch("/api/checks/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pack, provider }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.url) throw new Error(result.error ?? "Could not start the payment.");
      window.location.href = result.url;
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not start the payment."); setBuying(""); }
  }
  const choice = (paid: boolean) => `${option} ${checked === paid ? "border-[#1d4ed8] bg-[#eef3ff] dark:bg-[#1a2440]" : "border-line dark:border-[#30302d]"}`;
  const price = "h-8 rounded-lg border border-line bg-white px-3 text-xs font-medium hover:bg-[#fafaf8] disabled:opacity-50 dark:border-[#30302d] dark:bg-[#222220]";
  return <div className="mt-4 grid gap-2">
    <div className="grid gap-2 sm:grid-cols-2">
      <label className={choice(false)}><input type="radio" checked={!checked} disabled={disabled} onChange={() => onChange(false)} className="mt-1 accent-[#1d4ed8]" />
        <span><strong className="font-medium">Free check</strong> <span className={`${badge} bg-[#eaf7f1] text-[#26815f]`}>FREE</span><span className="mt-1 block text-muted">Format, domain, past bounces and throwaway addresses. Cannot tell whether a mailbox exists.</span></span></label>
      <label className={choice(true)}><input type="radio" checked={checked} disabled={disabled} onChange={() => onChange(true)} className="mt-1 accent-[#1d4ed8]" />
        <span><strong className="font-medium">Paid mailbox check</strong> <span className={`${badge} bg-amber-100 text-amber-900`}>PAID</span><span className="mt-1 block text-muted">Also checks whether the mailbox can receive email, which catches more bounces. You have {formatNumber(balance.paid)} paid and {formatNumber(balance.free)} of {FREE_MAILBOX_CHECKS} trial checks left. Each address uses one check, every time.</span></span></label>
    </div>
    {checked && <div className="rounded-lg border border-line p-3 dark:border-[#30302d]">
      <p className="text-[14px] font-medium">Buy paid checks</p>
      <ul className="mt-2 grid gap-2">
        {CHECK_PACKS.map((pack) => <li key={pack.id} className="flex flex-wrap items-center gap-2 text-[14px]">
          <span className="min-w-[110px] tabular-nums">{formatNumber(pack.checks)} checks</span>
          <button type="button" className={price} disabled={!!buying || disabled} onClick={() => void buy(pack.id, "paystack")}>{buying === `${pack.id}-paystack` ? "Opening…" : `Paystack ₦${formatNumber(pack.priceKobo / 100)}`}</button>
          <button type="button" className={price} disabled={!!buying || disabled} onClick={() => void buy(pack.id, "paypal")}>{buying === `${pack.id}-paypal` ? "Opening…" : `PayPal $${(pack.priceCents / 100).toFixed(2)}`}</button>
        </li>)}
      </ul>
      {error && <p role="alert" className="mt-2 text-xs text-red-600">{error}</p>}
    </div>}
  </div>;
}

export function CheckBadge({ check }: { check: EmailCheck }) {
  const title = `${check.reason}${check.suggestion ? ` (did you mean ${check.suggestion}?)` : ""}`;
  return <span title={title} className={`rounded-full px-2 py-1 text-[12px] ${VERDICT_COLORS[check.verdict]}`}>{VERDICT_LABELS[check.verdict]}</span>;
}

function csvCell(value: string) {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function downloadCheckReport(results: EmailCheck[]) {
  const rows = results.map((item) => [item.email, VERDICT_LABELS[item.verdict], item.reason, item.suggestion ?? ""].map(csvCell).join(","));
  const url = URL.createObjectURL(new Blob([["email,result,reason,suggestion", ...rows].join("\n")], { type: "text/csv" }));
  const link = document.createElement("a"); link.href = url; link.download = "mymailmarket-email-check.csv"; link.click(); URL.revokeObjectURL(url);
}

export function DownloadReportButton({ results }: { results: EmailCheck[] }) {
  return <button type="button" onClick={() => downloadCheckReport(results)} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-xs font-medium dark:border-[#30302d]"><Download size={13} /> Download report</button>;
}

/** Progress bar, verdict tiles and the list of flagged addresses. */
export function CheckSummary({ results, done, total, running, unit = "addresses" }: { results: EmailCheck[]; done: number; total: number; running: boolean; unit?: string }) {
  const counts = countVerdicts(results);
  const problems = results.filter((item) => item.verdict !== "ok");
  const percent = total ? Math.round((done / total) * 100) : 0;
  return <div className="mt-4">
    <div className="flex justify-between text-[13px] text-muted tabular-nums"><span>{running ? "Checking…" : "Checked"} {formatNumber(done)} of {formatNumber(total)} {unit}</span><span>{percent}%</span></div>
    <div role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-[#eef1f5] dark:bg-[#262624]"><div className="h-full rounded-full bg-[#1d4ed8] transition-[width] duration-500" style={{ width: `${percent}%` }} /></div>
    <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">{VERDICTS.map((verdict) => <div key={verdict} className={`rounded-lg px-3 py-2 ${VERDICT_COLORS[verdict]}`}><div className="text-[16px] font-semibold tabular-nums">{formatNumber(counts[verdict])}</div><div className="text-[12px]">{VERDICT_LABELS[verdict]}</div></div>)}</div>
    {problems.length > 0 && <ul className="mt-3 max-h-[200px] divide-y divide-line overflow-y-auto rounded-lg border border-line text-[13px] dark:divide-[#2a2a27] dark:border-[#30302d]">
      {problems.slice(0, 300).map((item, index) => <li key={`${index}:${item.email}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2"><span className="break-all font-medium">{item.email}</span><CheckBadge check={item} /><span className="text-muted">{item.reason}{item.suggestion ? `: did you mean ${item.suggestion}?` : ""}</span></li>)}
      {problems.length > 300 && <li className="px-3 py-2 text-muted">…and {formatNumber(problems.length - 300)} more. Download the report for the full list.</li>}
    </ul>}
  </div>;
}

/** The "some addresses were flagged, what now?" choice shown before anything is added. */
export function FlaggedChoice({ results, choose, verb = "Add", disabled = false }: { results: EmailCheck[]; choose: (policy: KeepPolicy) => void; verb?: string; disabled?: boolean }) {
  const counts = countVerdicts(results);
  const total = results.length;
  const withoutInvalid = total - counts.invalid;
  const onlyGood = total - counts.invalid - counts.risky;
  const plural = (n: number) => `${formatNumber(n)} address${n === 1 ? "" : "es"}`;
  return <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50/60 p-3 dark:border-[#5a4a26] dark:bg-[#2a2416]">
    <p className="text-[13px] text-amber-900 dark:text-[#f0cf8a]">{formatNumber(counts.invalid + counts.risky)} of {formatNumber(total)} addresses were flagged. What should be {verb === "Import" ? "imported" : "added"}?</p>
    <div className="mt-2.5 flex flex-wrap gap-2">
      <button type="button" disabled={disabled || !withoutInvalid} onClick={() => choose("skip_invalid")} className="h-8 rounded-lg bg-[#1d4ed8] px-3 text-xs font-medium text-white hover:bg-[#1e40af] disabled:opacity-50">Skip undeliverable · {verb} {plural(withoutInvalid)}</button>
      {counts.risky > 0 && <button type="button" disabled={disabled || !onlyGood} onClick={() => choose("only_good")} className="h-8 rounded-lg border border-line bg-white px-3 text-xs font-medium disabled:opacity-50 dark:border-[#30302d] dark:bg-[#191918]">Skip undeliverable and risky · {verb} {plural(onlyGood)}</button>}
      <button type="button" disabled={disabled} onClick={() => choose("all")} className="h-8 rounded-lg border border-line bg-white px-3 text-xs font-medium text-muted disabled:opacity-50 dark:border-[#30302d] dark:bg-[#191918]">{verb} all {plural(total)} anyway</button>
    </div>
  </div>;
}
