"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LoaderCircle, MailX, Trash2 } from "lucide-react";
import { formatNumber } from "@/lib/utils";

type Bounced = { id: string; email: string; updated_at: string };

const button = "inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium disabled:opacity-50";
const plain = `${button} border-line hover:bg-[#fafaf8] dark:border-[#30302d] dark:hover:bg-[#222220]`;

/** Bounced addresses in the customer's contacts, with a way to see and remove them. */
export function BouncedCard({ count }: { count: number }) {
  const router = useRouter();
  const [list, setList] = useState<Bounced[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  if (!count && !notice) return null;

  async function call(url: string, init?: RequestInit) {
    const response = await fetch(url, init);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "Something went wrong.");
    return result;
  }
  const remove = (ids?: string[]) => call("/api/contacts/bounced", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }) });
  async function run(task: () => Promise<void>) {
    setBusy(true); setNotice("");
    try { await task(); } catch (error) { setNotice(error instanceof Error ? error.message : "Something went wrong."); }
    finally { setBusy(false); }
  }
  const load = (offset: number) => run(async () => {
    const result = await call(`/api/contacts/bounced?offset=${offset}`);
    setList((previous) => [...(offset ? previous ?? [] : []), ...result.addresses]);
  });
  const removeOne = (item: Bounced) => run(async () => {
    await remove([item.id]);
    setList((previous) => previous?.filter((row) => row.id !== item.id) ?? null);
    setNotice(`Removed ${item.email}.`);
    router.refresh();
  });
  function removeAll() {
    if (!window.confirm(`Remove all ${formatNumber(count)} bounced addresses from your contacts? A contact with no other address is deleted. This can't be undone.`)) return;
    void run(async () => {
      let removed = 0; let contacts = 0;
      try {
        for (let round = 0, result = await remove(); result.removed && round <= count / 100 + 1; round++, result = await remove()) {
          removed += result.removed; contacts += result.contactsDeleted;
          setNotice(`Removing… ${formatNumber(removed)} of ${formatNumber(count)}`);
        }
        setList(null);
        setNotice(`Removed ${formatNumber(removed)} bounced address${removed === 1 ? "" : "es"} (${formatNumber(contacts)} contact${contacts === 1 ? "" : "s"} deleted).`);
      } finally { router.refresh(); }
    });
  }

  return <section className="mb-4 rounded-xl border border-line bg-white p-4 shadow-soft dark:border-[#2a2a27] dark:bg-[#171716]">
    <div className="flex flex-wrap items-center gap-3">
      <MailX size={18} className="text-[#c35a52]" />
      <div className="min-w-0 flex-1">
        <h2 className="text-[14px] font-semibold">{formatNumber(count)} bounced email{count === 1 ? "" : "s"}</h2>
        <p className="text-[13px] text-muted">These addresses could not receive your email. Removing them keeps your list clean; they stay blocked if you add them again.</p>
      </div>
      {count > 0 && <>
        <button className={plain} disabled={busy} onClick={() => (list ? setList(null) : void load(0))}>{list ? "Hide" : "View"}</button>
        <button className={`${button} border-red-200 text-red-600 hover:bg-red-50 dark:border-[#5a2a26] dark:text-[#f0a49c] dark:hover:bg-[#35201e]`} disabled={busy} onClick={removeAll}>{busy ? <LoaderCircle size={14} className="animate-spin" /> : <Trash2 size={14} />} Remove all</button>
      </>}
    </div>
    {notice && <p role="status" className="mt-2 text-[13px] text-[#1e40af] dark:text-[#bcd0ff]">{notice}</p>}
    {list && <ul className="mt-3 max-h-72 overflow-y-auto border-t border-line dark:border-[#2a2a27]">
      {list.map((item) => <li key={item.id} className="flex items-center gap-3 border-b border-line py-2 text-[13px] dark:border-[#2a2a27]">
        <span className="min-w-0 flex-1 truncate">{item.email}</span>
        <span className="text-muted">{new Date(item.updated_at).toLocaleDateString()}</span>
        <button aria-label={`Remove ${item.email}`} disabled={busy} onClick={() => void removeOne(item)} className="rounded-md p-1 text-red-600 hover:bg-red-50 disabled:opacity-50 dark:text-[#f0a49c] dark:hover:bg-[#35201e]"><Trash2 size={14} /></button>
      </li>)}
      {list.length < count && <li className="py-2"><button className={plain} disabled={busy} onClick={() => void load(list.length)}>Show more</button></li>}
    </ul>}
  </section>;
}
