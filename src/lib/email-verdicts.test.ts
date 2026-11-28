import { describe, expect, it } from "vitest";
import type { EmailCheck } from "./email-check";
import { countVerdicts, keepByPolicy } from "./email-verdicts";

const results: EmailCheck[] = [
  { email: "good@gmail.com", verdict: "ok", reason: "" },
  { email: "info@acme.com", verdict: "risky", reason: "" },
  { email: "a@gmial.com", verdict: "invalid", reason: "" },
  { email: "x@slow-dns.com", verdict: "unknown", reason: "" },
];
const emails = ["Good@Gmail.com ", "info@acme.com", "a@gmial.com", "x@slow-dns.com", "unchecked@example.com"];

describe("keepByPolicy", () => {
  it("skip_invalid drops only undeliverable addresses, matching case-insensitively", () => {
    expect(keepByPolicy(emails, (e) => e, results, "skip_invalid")).toEqual(["Good@Gmail.com ", "info@acme.com", "x@slow-dns.com", "unchecked@example.com"]);
  });
  it("only_good also drops risky addresses but keeps unknown and unchecked ones", () => {
    expect(keepByPolicy(emails, (e) => e, results, "only_good")).toEqual(["Good@Gmail.com ", "x@slow-dns.com", "unchecked@example.com"]);
  });
  it("all keeps everything", () => {
    expect(keepByPolicy(emails, (e) => e, results, "all")).toEqual(emails);
  });
  it("works on row objects", () => {
    const rows = emails.map((email) => ({ email }));
    expect(keepByPolicy(rows, (row) => row.email, results, "skip_invalid")).toHaveLength(4);
  });
});

describe("countVerdicts", () => {
  it("counts each verdict", () => {
    expect(countVerdicts(results)).toEqual({ ok: 1, risky: 1, invalid: 1, unknown: 1 });
  });
});
