import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { verifyEmails } from "./email-history";

const lookup = async () => "mail" as const;
function admin(bounced: string[], error: { message: string } | null = null) {
  const query = { select: () => query, eq: () => query, in: async (_: string, emails: string[]) => ({ data: error ? null : bounced.filter((email) => emails.includes(email)).map((email) => ({ email })), error }) };
  return { from: () => query } as unknown as SupabaseClient;
}

describe("verifyEmails", () => {
  it("marks an address that bounced before as undeliverable, whatever its case", async () => {
    const results = await verifyEmails(admin(["gone@yahoo.com"]), ["Gone@Yahoo.com", "fine@yahoo.com"], lookup);
    expect(results.map((item) => item.verdict)).toEqual(["invalid", "ok"]);
  });
  it("looks past the first hundred addresses", async () => {
    const emails = Array.from({ length: 150 }, (_, index) => `person${index}@example.com`);
    const results = await verifyEmails(admin(["person140@example.com"]), emails, lookup);
    expect(results.filter((item) => item.verdict === "invalid").map((item) => item.email)).toEqual(["person140@example.com"]);
  });
  it("fails rather than passing addresses it could not look up", async () => {
    await expect(verifyEmails(admin([], { message: "down" }), ["a@example.com"], lookup)).rejects.toThrow("bounce history");
  });
});
