import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { runMailEvents } from "@/lib/mail-events";
import { runSendQueue } from "@/lib/send-queue";

export const dynamic = "force-dynamic";

const RUN_MS = 20_000;
const digest = (value: string) => createHash("sha256").update(value).digest();

/** One run of the background work, called in a loop by mymailmarket-worker.service on the server itself. */
export async function POST(request: Request) {
  const secret = process.env.WORKER_SECRET;
  if (!secret || secret.length < 32) return NextResponse.json({ error: "WORKER_SECRET is not configured." }, { status: 503 });
  const given = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!timingSafeEqual(digest(given), digest(secret))) return NextResponse.json({ error: "Not found." }, { status: 404 });

  const admin = createAdminClient();
  const deadline = Date.now() + RUN_MS;
  // Independent: a problem reading events must not hold up sending, and the other way round.
  const [events, queue] = await Promise.allSettled([runMailEvents(admin, deadline), runSendQueue(admin, deadline)]);
  const errors = [events, queue].flatMap((result) => (result.status === "rejected" ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []));
  errors.forEach((message) => console.error("Background worker:", message));
  return NextResponse.json({
    events: events.status === "fulfilled" ? events.value : null,
    queue: queue.status === "fulfilled" ? queue.value : null,
    more: (events.status === "fulfilled" && events.value.more) || (queue.status === "fulfilled" && queue.value.more),
    errors,
  }, { status: errors.length ? 500 : 200 });
}
