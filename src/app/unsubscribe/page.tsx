import Link from "next/link";
import { Mail } from "lucide-react";
import { UnsubscribeButton } from "@/components/unsubscribe-button";
import { readUnsubscribeToken } from "@/lib/unsubscribe";

export const dynamic = "force-dynamic";
export const metadata = { title: "Unsubscribe", referrer: "no-referrer" as const, robots: { index: false } };

export default async function UnsubscribePage({ searchParams }: { searchParams: Promise<{ t?: string | string[] }> }) {
  const { t } = await searchParams;
  const token = typeof t === "string" ? t : "";
  const target = token ? readUnsubscribeToken(token) : null;
  return <main className="grid min-h-screen place-items-center bg-[#f7f7f5] p-5 dark:bg-[#111110]">
    <div className="w-full max-w-[430px] rounded-2xl border border-line bg-white p-8 text-center shadow-soft dark:border-[#2a2a27] dark:bg-[#171716]">
      <div className="mx-auto grid size-12 place-items-center rounded-xl bg-[#eaf0fb] text-[#1d4ed8]"><Mail size={21} /></div>
      <h1 className="mt-5 text-[21px] font-semibold tracking-[-.04em]">Email preferences</h1>
      {target ? <UnsubscribeButton token={token} email={target.email} />
        : <p className="mt-2 text-sm leading-6 text-muted">{token ? "This unsubscribe link is not valid. Please open the link from your email again." : "To unsubscribe, use the personal unsubscribe link at the bottom of the email you received."}</p>}
      <div><Link href="/" className="mt-5 inline-flex h-9 items-center rounded-lg border border-line px-3 text-xs font-medium dark:border-[#30302d]">Back to MYMAILMARKET</Link></div>
    </div>
  </main>;
}
