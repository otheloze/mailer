import { PageHeading } from "@/components/app-shell";
import { VerifyEmails } from "@/components/verify-emails";
import { requireUser } from "@/lib/auth";
import { checkBalance, mailboxCheckEnabled } from "@/lib/mailbox-check";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

export default async function VerifyPage() {
  const { supabase, user } = await requireUser();
  if (!supabase || !user) return <PageHeading title="Verify emails" description="Connect Supabase to check email addresses." />;
  const admin = createAdminClient();
  const [{ data: audiences }, { count }, { data: control }, balance] = await Promise.all([
    supabase.from("audiences").select("id,name").eq("user_id", user.id).order("name"),
    supabase.from("contacts").select("id", { count: "exact", head: true }).eq("user_id", user.id),
    admin.from("sending_controls").select("pause_reason").eq("user_id", user.id).not("paused_at", "is", null).maybeSingle(),
    mailboxCheckEnabled() ? checkBalance(admin, user.id) : null,
  ]);
  const pausedReason = /bounced/.test(control?.pause_reason ?? "") ? control!.pause_reason as string : null;
  return <div>
    <PageHeading eyebrow="Audience" title="Verify emails" description="Check addresses before you add them, or clean up the contacts you already have." />
    <VerifyEmails audiences={audiences ?? []} savedCount={count ?? 0} balance={balance} pausedReason={pausedReason} />
  </div>;
}
