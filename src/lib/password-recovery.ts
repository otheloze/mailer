/**
 * Whether the emailed link just exchanged for a session was a password-reset link.
 * Supabase stores this with the request that caused the email, so a sign-up confirmation
 * opened after an unused reset request is not mistaken for a reset. The field is missing
 * from the library's types; password-recovery.test.ts checks that it is still there.
 */
export function isPasswordRecovery(data: object) {
  return (data as { redirectType?: string | null }).redirectType === "recovery";
}
