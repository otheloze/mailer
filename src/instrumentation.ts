import type { Instrumentation } from "next";

/** Records unhandled server errors in app_errors. Never throws: logging must not break a request. */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const [{ createAdminClient }, { toAppErrorRow }] = await Promise.all([import("@/lib/supabase/admin"), import("@/lib/app-errors")]);
    const { error: insertError } = await createAdminClient().from("app_errors").insert(toAppErrorRow(error, request, context));
    if (insertError) console.error("Could not record server error:", insertError.message);
  } catch (logError) {
    console.error("Could not record server error:", logError instanceof Error ? logError.message : logError);
  }
};
