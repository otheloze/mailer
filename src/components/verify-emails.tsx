"use client";

import Link from "next/link";
import { ChangeEvent, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { MailCheck, Trash2, UserPlus } from "lucide-react";
import { cn, formatNumber } from "@/lib/utils";
import { DESKTOP_MAX_BULK_CONTACTS, useIsDesktopApp } from "@/lib/desktop-app";
import { extractEmails } from "@/lib/email-list";
import type { EmailCheck } from "@/lib/email-check";
import { countVerdicts, keepByPolicy, type KeepPolicy } from "@/lib/email-verdicts";
import { addContactsInChunks, DeleteContactsModal, type AddProgress, type Audience } from "@/components/contact-actions";
import { CheckSummary, checkAddresses, CheckerChoice, DownloadReportButton, uncheckedNote, VERIFY_CHUNK, type Balance } from "@/components/email-check-ui";

/** The website checks up to 1,000 new addresses at a time; the desktop app up to its bulk limit. */
export const WEB_MAX_VERIFY = 1000;

const input = "h-9 rounded-lg border border-line bg-white px-3 text-xs outline-none focus:border-[#93c5fd] dark:border-[#30302d] dark:bg-[#222220]";
const label = "grid gap-1 text-[14px] font-medium text-[#686863]";
const card = "rounded-xl border border-line bg-white p-5 shadow-soft dark:border-[#2a2a27] dark:bg-[#171716]";

export function VerifyEmails({ audiences, savedCount, balance, pausedReason }: { audiences: Audience[]; savedCount: number; balance: Balance | null; pausedReason: string | null }) {
  const [tab, setTab] = useState<"new" | "saved">(pausedReason ? "saved" : "new");
  return <div>
    {pausedReason && <div role="status" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-[14px] leading-6 text-amber-900 dark:border-[#5a4a26] dark:bg-[#2a2416] dark:text-[#f0cf8a]"><strong className="font-semibold">Your sending is paused:</strong> {pausedReason}. If you like, check your saved contacts here and delete the undeliverable ones{balance ? ". The paid mailbox check finds the most" : ""}. Then contact support to have sending resumed.</div>}
    <PaymentReturn />
    <div role="tablist" className="mb-4 inline-flex rounded-lg border border-line bg-white p-1 dark:border-[#2a2a27] dark:bg-[#171716]">
      {([["new", "Check new addresses"], ["saved", "Check saved contacts"]] as const).map(([id, text]) => <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)} className={cn("h-8 rounded-md px-3 text-xs font-medium", tab === id ? "bg-[#1d4ed8] text-white" : "text-muted hover:text-ink")}>{text}</button>)}
    </div>
    {tab === "new" ? <CheckNew audiences={audiences} balance={balance} /> : <CheckSaved savedCount={savedCount} balance={balance} />}
  </div>;
}

/** Confirms a check pack payment when Paystack or PayPal sends the customer back. */
function PaymentReturn() {
  const router = useRouter();
  const [message, setMessage] = useState("");
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const provider = params.get("checkout");
    const reference = provider === "paypal" ? params.get("token") : params.get("reference");
    if ((provider !== "paypal" && provider !== "paystack") || !reference) return;
    setMessage("Confirming your payment…");
    void fetch("/api/checks/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider, reference }) })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        setMessage(result.paid ? "Payment received. Your paid checks are ready." : "Your payment has not completed yet. Reload this page shortly.");
        if (result.paid) { window.history.replaceState(null, "", "/verify"); router.refresh(); }
      })
      .catch((reason) => setMessage(reason instanceof Error ? reason.message : "Could not confirm the payment."));
  }, [router]);
  return message ? <p role="status" className="mb-4 rounded-xl border border-line bg-[#f7f6ff] px-4 py-3 text-[14px] text-[#1e40af] dark:border-[#2a2a27] dark:bg-[#211e30] dark:text-[#bcd0ff]">{message}</p> : null;
}

function CheckNew({ audiences, balance }: { audiences: Audience[]; balance: Balance | null }) {
  const [mailbox, setMailbox] = useState(false);
  const router = useRouter();
  const desktop = useIsDesktopApp();
  const limit = desktop ? DESKTOP_MAX_BULK_CONTACTS : WEB_MAX_VERIFY;
  const [text, setText] = useState("");
  const [checkedEmails, setCheckedEmails] = useState<string[]>([]);
  const [results, setResults] = useState<EmailCheck[]>([]);
  const [done, setDone] = useState(0);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [policy, setPolicy] = useState<KeepPolicy>("skip_invalid");
  const [audienceId, setAudienceId] = useState("");
  const [tags, setTags] = useState("");
  const [consentSource, setConsentSource] = useState("");
  const [consent, setConsent] = useState(false);
  const [progress, setProgress] = useState<AddProgress | null>(null);
  const [notice, setNotice] = useState("");
  const cancelled = useRef(false);
  const emails = useMemo(() => extractEmails(text), [text]);
  const overLimit = emails.length > limit;
  const adding = !!progress && progress.done < progress.total;
  const finishedCheck = !checking && results.length > 0 && results.length === checkedEmails.length;
  const toAdd = finishedCheck ? keepByPolicy(checkedEmails, (email) => email, results, policy) : [];
  const counts = countVerdicts(results);

  async function loadFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; if (!file) return;
    const content = (await file.text()).replace(/^﻿/, "");
    setText((previous) => previous ? `${previous}\n${content}` : content);
    event.target.value = "";
  }

  async function start() {
    setError(""); setNotice(""); setProgress(null);
    if (!emails.length) { setError("Paste or load at least one email address."); return; }
    if (overLimit) { setError(`You can check up to ${formatNumber(limit)} addresses at a time${desktop ? "" : " on the website (10,000 in the desktop app)"}.`); return; }
    cancelled.current = false;
    setCheckedEmails(emails); setResults([]); setDone(0); setChecking(true);
    try {
      await checkAddresses(emails, (count, all) => { setDone(count); setResults(all); }, cancelled, mailbox, (count) => setNotice(count ? uncheckedNote(count) : ""));
    } catch (reason) { setError(reason instanceof Error ? reason.message : "The check failed."); }
    finally { setChecking(false); if (mailbox) router.refresh(); }
  }

  async function addToContacts(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setNotice("");
    if (!toAdd.length) { setError("No addresses are left to add with this choice."); return; }
    cancelled.current = false;
    setProgress({ done: 0, total: toAdd.length, created: 0, skipped: 0 });
    const tagList = tags.split(",").map((tag) => tag.trim()).filter(Boolean).slice(0, 30);
    const result = await addContactsInChunks(toAdd, { audienceId: audienceId || null, tags: tagList, consentSource, onProgress: setProgress, cancelled });
    setProgress((previous) => previous ? { ...previous, done: previous.total } : previous);
    if (result.error) setError(result.error);
    const leftOut = checkedEmails.length - toAdd.length;
    setNotice(`${result.summary}${leftOut ? ` ${formatNumber(leftOut)} flagged address${leftOut === 1 ? " was" : "es were"} left out.` : ""}`);
  }

  const choices: { id: KeepPolicy; text: string; count: number }[] = [
    { id: "skip_invalid", text: "Skip undeliverable", count: checkedEmails.length - counts.invalid },
    { id: "only_good", text: "Skip undeliverable and risky", count: checkedEmails.length - counts.invalid - counts.risky },
    { id: "all", text: "Add all anyway", count: checkedEmails.length },
  ];

  return <div className="grid gap-4">
    <div className={card}>
      <h2 className="text-[15px] font-semibold">Check addresses before you add them</h2>
      <p className="mt-1 text-[14px] leading-6 text-muted">The free check uses no credits. It flags addresses that are badly formatted, have a misspelled or non-existent domain, or a domain that can&apos;t receive email, addresses that bounced before, plus throwaway and shared role addresses. &ldquo;Domain OK&rdquo; means nothing wrong was found, but it can&apos;t confirm that a particular mailbox exists.</p>
      <label className={`${label} mt-4`}>Email addresses
        <textarea value={text} onChange={(event) => setText(event.target.value)} disabled={checking || adding} rows={7} placeholder={"name@example.com\nother@example.com, third@example.com"} className="rounded-lg border border-line bg-white px-3 py-2 font-mono text-xs outline-none focus:border-[#93c5fd] dark:border-[#30302d] dark:bg-[#222220]" />
      </label>
      <div className="mt-1.5 flex items-center justify-between text-[13px]">
        <span className={overLimit ? "font-medium text-red-600" : "text-muted"}>{formatNumber(emails.length)} unique address{emails.length === 1 ? "" : "es"} found · limit {formatNumber(limit)}</span>
        <label className="cursor-pointer font-medium text-[#1e40af] hover:underline">Load file…<input type="file" accept=".txt,.csv,text/plain,text/csv" className="hidden" onChange={loadFile} disabled={checking || adding} /></label>
      </div>
      {balance && <CheckerChoice balance={balance} checked={mailbox} onChange={setMailbox} disabled={checking || adding} />}
      <div className="mt-4 flex flex-wrap gap-2">
        {checking ? <button type="button" onClick={() => { cancelled.current = true; }} className="h-9 rounded-lg border border-red-200 px-3 text-xs font-medium text-red-600">Stop</button>
          : <button type="button" onClick={() => void start()} disabled={!emails.length || overLimit || adding} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-4 text-xs font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"><MailCheck size={13} /> Check {formatNumber(emails.length)} address{emails.length === 1 ? "" : "es"}</button>}
        {!checking && results.length > 0 && <DownloadReportButton results={results} />}
      </div>
      {(checking || results.length > 0) && <CheckSummary results={results} done={done} total={checkedEmails.length} running={checking} />}
      {error && <p role="alert" className="mt-3 text-xs text-red-600">{error}</p>}
      {!finishedCheck && notice && <p role="status" className="mt-3 text-xs text-[#1e40af] dark:text-[#bcd0ff]">{notice}</p>}
    </div>

    {finishedCheck && <form onSubmit={addToContacts} className={card}>
      <h2 className="text-[15px] font-semibold">Add the checked addresses to Contacts</h2>
      <fieldset className="mt-3 grid gap-2" disabled={adding}>
        {choices.filter((choice) => choice.id !== "only_good" || counts.risky > 0).map((choice) => <label key={choice.id} className="flex cursor-pointer items-center gap-2 text-[14px]"><input type="radio" name="policy" checked={policy === choice.id} onChange={() => setPolicy(choice.id)} className="accent-[#1d4ed8]" />{choice.text}<span className="text-muted tabular-nums">· {formatNumber(choice.count)} address{choice.count === 1 ? "" : "es"}</span></label>)}
      </fieldset>
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className={label}>Audience<select value={audienceId} onChange={(event) => setAudienceId(event.target.value)} disabled={adding} className={input}><option value="">No audience</option>{audiences.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label className={label}>Tags (comma separated)<input value={tags} onChange={(event) => setTags(event.target.value)} disabled={adding} className={input} /></label>
        <label className={`${label} sm:col-span-2`}>Consent source (e.g. signup form)<input value={consentSource} onChange={(event) => setConsentSource(event.target.value)} required minLength={2} maxLength={200} disabled={adding} className={input} /></label>
      </div>
      <label className="mt-4 flex cursor-pointer items-start gap-2 text-[14px] leading-5 text-[#6e6e67]"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} required disabled={adding} className="mt-1 accent-[#1d4ed8]" />I confirm the owner of every address being added agreed to receive marketing emails from us. Purchased, rented or scraped lists are not allowed.</label>
      {progress && <div className="mt-4">
        <div className="flex justify-between text-[13px] text-muted tabular-nums"><span>{adding ? "Adding contacts…" : "Finished"} {formatNumber(progress.done)} of {formatNumber(progress.total)}</span><span>{Math.round((progress.done / progress.total) * 100)}%</span></div>
        <div role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done} className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-[#eef1f5] dark:bg-[#262624]"><div className="h-full rounded-full bg-[#1d4ed8] transition-[width] duration-500" style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }} /></div>
        <div className="mt-1.5 text-[12px] text-muted tabular-nums">{formatNumber(progress.created)} added · {formatNumber(progress.skipped)} already existed</div>
      </div>}
      {notice && <p role="status" className="mt-3 text-xs text-[#1e40af] dark:text-[#bcd0ff]">{notice} <Link href="/contacts" className="font-medium underline">Open Contacts</Link></p>}
      <div className="mt-5 flex justify-end gap-2">
        {adding && <button type="button" onClick={() => { cancelled.current = true; }} className="h-9 rounded-lg border border-red-200 px-3 text-xs font-medium text-red-600">Stop</button>}
        <button disabled={adding || !toAdd.length} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-4 text-xs font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"><UserPlus size={13} /> {adding ? "Adding…" : `Add ${formatNumber(toAdd.length)} contact${toAdd.length === 1 ? "" : "s"}`}</button>
      </div>
    </form>}
  </div>;
}

type SavedResult = EmailCheck & { contactId: string };

function CheckSaved({ savedCount, balance }: { savedCount: number; balance: Balance | null }) {
  const [mailbox, setMailbox] = useState(false);
  const router = useRouter();
  const [ids, setIds] = useState<string[]>([]);
  const [results, setResults] = useState<SavedResult[]>([]);
  const [done, setDone] = useState(0);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [deleteIds, setDeleteIds] = useState<string[] | null>(null);
  const cancelled = useRef(false);
  const badContacts = [...new Set(results.filter((item) => item.verdict === "invalid").map((item) => item.contactId))];

  async function start() {
    cancelled.current = false; setError(""); setNotice(""); setResults([]); setDone(0); setRunning(true);
    const all: SavedResult[] = [];
    let checkedContacts = 0;
    let unchecked = 0;
    try {
      const response = await fetch("/api/contacts/ids");
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Could not load your contacts.");
      const list = result.ids as string[];
      setIds(list);
      if (!list.length) { setNotice("You have no saved contacts to check."); return; }
      for (let offset = 0; offset < list.length; offset += VERIFY_CHUNK) {
        if (cancelled.current) break;
        const chunk = list.slice(offset, offset + VERIFY_CHUNK);
        const checkResponse = await fetch("/api/contacts/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: chunk, mailbox }) });
        const checked = await checkResponse.json();
        if (!checkResponse.ok) throw new Error(checked.error ?? "Could not check these contacts.");
        all.push(...checked.results); setResults([...all]);
        checkedContacts = Math.min(offset + chunk.length, list.length); setDone(checkedContacts);
        unchecked += checked.unchecked ?? 0;
        if (unchecked) setNotice(uncheckedNote(unchecked));
        if (checked.warning) throw new Error(checked.warning);
      }
    } catch (reason) {
      setError(`Stopped after ${formatNumber(checkedContacts)} contacts: ${reason instanceof Error ? reason.message : "request failed."}`);
    } finally { setRunning(false); if (mailbox) router.refresh(); }
  }

  function removed(gone: string[]) {
    const set = new Set(gone);
    setResults((previous) => previous.filter((item) => !set.has(item.contactId)));
  }

  return <div className={card}>
    <h2 className="text-[15px] font-semibold">Check the contacts you already saved</h2>
    <p className="mt-1 text-[14px] leading-6 text-muted">Checks all {formatNumber(savedCount)} saved contacts. Nothing is changed unless you choose to delete the undeliverable ones afterwards.</p>
    {balance && <CheckerChoice balance={balance} checked={mailbox} onChange={setMailbox} disabled={running} />}
    <div className="mt-4 flex flex-wrap gap-2">
      {running ? <button type="button" onClick={() => { cancelled.current = true; }} className="h-9 rounded-lg border border-red-200 px-3 text-xs font-medium text-red-600">Stop</button>
        : <button type="button" onClick={() => void start()} disabled={!savedCount} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#1d4ed8] px-4 text-xs font-medium text-white hover:bg-[#1e40af] disabled:opacity-50"><MailCheck size={13} /> {results.length ? "Check again" : `Check ${formatNumber(savedCount)} contact${savedCount === 1 ? "" : "s"}`}</button>}
      {!running && results.length > 0 && <DownloadReportButton results={results} />}
      {!running && badContacts.length > 0 && <button type="button" onClick={() => setDeleteIds(badContacts)} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-red-200 px-3 text-xs font-medium text-red-600 hover:bg-red-50 dark:border-[#5a2a26] dark:text-[#f0a49c] dark:hover:bg-[#35201e]"><Trash2 size={13} /> Delete {formatNumber(badContacts.length)} undeliverable</button>}
    </div>
    {(running || results.length > 0) && ids.length > 0 && <CheckSummary results={results} done={done} total={ids.length} running={running} unit="contacts" />}
    {error && <p role="alert" className="mt-3 text-xs text-red-600">{error}</p>}
    {notice && <p role="status" className="mt-3 text-xs text-[#1e40af] dark:text-[#bcd0ff]">{notice}</p>}
    {deleteIds && <DeleteContactsModal ids={deleteIds} close={() => setDeleteIds(null)} removed={removed} finished={setNotice} />}
  </div>;
}
