"use client";

import { useState } from "react";

export function UnsubscribeButton({ token, email }: { token: string; email: string }) {
  const [state, setState] = useState<"ready" | "busy" | "done">("ready");
  const [error, setError] = useState("");
  async function unsubscribe() {
    setState("busy"); setError("");
    try {
      const response = await fetch(`/api/unsubscribe?t=${encodeURIComponent(token)}`, { method: "POST" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error ?? "We could not unsubscribe you just now. Please try again.");
      setState("done");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Please try again."); setState("ready"); }
  }
  if (state === "done") return <p role="status" className="mt-5 rounded-lg bg-[#f1faf5] p-3 text-sm leading-6 text-[#26714f]">{email} has been unsubscribed. You won&apos;t receive more marketing emails sent through MYMAILMARKET.</p>;
  return <>
    <p className="mt-2 text-sm leading-6 text-muted">Stop all marketing emails sent through MYMAILMARKET to <strong className="break-all">{email}</strong>?</p>
    <button type="button" onClick={() => void unsubscribe()} disabled={state === "busy"} className="mt-5 inline-flex h-10 items-center rounded-lg bg-[#1d4ed8] px-5 text-sm font-medium text-white disabled:opacity-60">{state === "busy" ? "Unsubscribing…" : "Unsubscribe"}</button>
    {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
  </>;
}
