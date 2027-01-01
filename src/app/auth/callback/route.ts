import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { isPasswordRecovery } from "@/lib/password-recovery";

export async function GET(request: Request) {
  const requestUrl = new URL(request.url);
  // Behind the web server the app listens on 0.0.0.0, so request.url cannot be
  // trusted for redirects; use the configured public URL like the checkout routes.
  const origin = process.env.NEXT_PUBLIC_APP_URL || requestUrl.origin;
  const code = requestUrl.searchParams.get("code");
  if (code) {
    const supabase = await createClient();
    if (supabase) {
      const { data, error } = await supabase.auth.exchangeCodeForSession(code);
      if (error) return NextResponse.redirect(new URL(`/login?error=${encodeURIComponent(error.message)}`, origin));
      // Password-recovery link: send the user to choose a new password.
      if (isPasswordRecovery(data)) return NextResponse.redirect(new URL("/reset-password", origin));
      const { error: claimError } = await supabase.rpc("claim_guest_subscription_payments");
      if (claimError) {
        console.error("Could not claim verified guest package after email confirmation:", claimError.message);
        return NextResponse.redirect(new URL(`/pricing?claim_error=${encodeURIComponent("Your account is ready, but package activation is pending. Sign in and retry from pricing.")}`, origin));
      }
      return NextResponse.redirect(new URL("/dashboard", origin));
    }
  }
  return NextResponse.redirect(new URL("/login", origin));
}
