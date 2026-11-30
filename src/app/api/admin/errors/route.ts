import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { groupAppErrors } from "@/lib/app-errors";

export const dynamic = "force-dynamic";

/** Admin only: server errors from the last 7 days, grouped. Also drops rows older than 30 days. */
export async function GET() {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  if (user.app_metadata?.role !== "admin") return NextResponse.json({ error: "Admins only." }, { status: 403 });

  const admin = createAdminClient();
  const day = 24 * 60 * 60 * 1000;
  await admin.from("app_errors").delete().lt("created_at", new Date(Date.now() - 30 * day).toISOString());
  const { data, error } = await admin.from("app_errors")
    .select("message,route,created_at")
    .gte("created_at", new Date(Date.now() - 7 * day).toISOString())
    .order("created_at", { ascending: false })
    .limit(5000);
  if (error) {
    const missing = /app_errors/.test(error.message) && /does not exist|schema cache/i.test(error.message);
    return NextResponse.json({ error: missing ? "Apply supabase/migrations/202612010001_app_errors.sql to start recording errors." : error.message }, { status: missing ? 409 : 500 });
  }
  const rows = data ?? [];
  const since = Date.now() - day;
  return NextResponse.json({
    total: rows.length,
    last24h: rows.filter((row) => Date.parse(row.created_at) >= since).length,
    groups: groupAppErrors(rows).slice(0, 50),
  });
}
